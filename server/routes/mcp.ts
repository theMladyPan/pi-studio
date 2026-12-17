import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { boardTools, readBoardResponse, runBoardTool, validBoardToolArguments } from "../../bridge/board-tools.mjs";
import type { BoardCardRules, BoardTool } from "../../bridge/board-tools.mjs";
import { answer, fail } from "../http.ts";

const MAX_BODY_BYTES = 2_000_000;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|\[::ffff:(?:127\.0\.0\.1|7f00:1)\])(?::\d{1,5})?$/i;
const CURRENT_PROTOCOL = "2025-11-25";
const PROTOCOLS = new Set([CURRENT_PROTOCOL, "2025-06-18", "2025-03-26", "2024-11-05"]);

type Caller = { board: { id: string }; thread: { id: string; token: string; parentThread?: string } };
type RequestId = string | number;
type Options<C extends Caller> = {
	resolveCaller: (token: string) => C | null;
	childBaseUrl: () => string;
	cardRulesFor?: (caller: C) => BoardCardRules;
	heartbeatMs?: number;
};

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestId(value: unknown): value is RequestId {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function safePeer(req: IncomingMessage): boolean {
	if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? "")) return false;
	if (Object.keys(req.headers).some((name) => name === "forwarded" || name.startsWith("x-forwarded-"))) return false;
	const host = req.headers.host ?? "";
	if (req.headersDistinct.host?.length !== 1 || !LOOPBACK_HOST.test(host)) return false;
	try {
		const url = new URL(`${(req.socket as TLSSocket).encrypted ? "https" : "http"}://${host}`);
		return req.headers.origin === undefined || (req.headersDistinct.origin?.length === 1 && req.headers.origin === url.origin);
	} catch {
		return false;
	}
}

async function readRequest(req: IncomingMessage): Promise<Buffer | undefined> {
	if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return undefined;
	const chunks: Buffer[] = [];
	let size = 0;
	// Let the handler send 413 before the socket closes when a chunk crosses the limit.
	for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, size);
}

function acceptsEvents(header = ""): boolean {
	return header.split(",").some((entry) => {
		const [media, ...params] = entry.toLowerCase().split(";").map((part) => part.trim());
		return media === "text/event-stream" && !params.some((part) => /^q\s*=\s*0(?:\.0*)?$/.test(part));
	});
}

/** A dedicated loopback MCP endpoint. Mount before general board auth, HTTPS redirects and static routes. */
export function createBoardMcpHandler<C extends Caller>({ resolveCaller, childBaseUrl, cardRulesFor, heartbeatMs = 15_000 }: Options<C>) {
	// Cancellation may arrive on a different HTTP connection, but only the authenticated token owns its IDs.
	const active = new Map<string, Map<RequestId, AbortController>>();
	const tools = new Map<string, BoardTool>(boardTools().map((tool) => [tool.name, tool]));

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (req.method !== "POST") {
			res.setHeader("Allow", "POST");
			return fail(res, 405, "MCP requires POST");
		}
		if (!safePeer(req)) return fail(res, 403, "MCP requires an unproxied loopback request");
		const bearer = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? "");
		if (req.url?.includes("?") || req.headers.cookie !== undefined || req.headersDistinct.authorization?.length !== 1 || !bearer) {
			return fail(res, 401, "MCP requires a thread bearer token");
		}
		const token = bearer[1];
		const caller = resolveCaller(token);
		if (!caller?.board?.id || !caller.thread?.id || caller.thread.token !== token) return fail(res, 401, "invalid thread bearer token");
		if (caller.thread.parentThread !== undefined) return fail(res, 403, "a spawned child has no board tools");

		const error = (id: RequestId | null, code: number, message: string, status = 200) =>
			answer(res, status, { jsonrpc: "2.0", id, error: { code, message } });
		const ok = (id: RequestId, result: unknown) => answer(res, 200, { jsonrpc: "2.0", id, result });
		let raw: Buffer | undefined;
		try {
			raw = await readRequest(req);
		} catch {
			if (!res.destroyed) fail(res, 400, "could not read MCP request");
			return;
		}
		if (!raw) {
			res.setHeader("Connection", "close");
			return fail(res, 413, "MCP body too large");
		}
		if (res.destroyed) return;
		let rpc: unknown;
		try {
			rpc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
		} catch {
			return error(null, -32700, "Parse error", 400);
		}
		if (!object(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string"
			|| (Object.hasOwn(rpc, "id") && !requestId(rpc.id))) {
			return error(null, -32600, "Invalid Request", 400);
		}
		const { id, method, params } = rpc;
		if (!requestId(id)) {
			if (method === "notifications/cancelled" && object(params) && requestId(params.requestId)) {
				active.get(token)?.get(params.requestId)?.abort();
			}
			res.writeHead(202, { "Cache-Control": "no-store" });
			res.end();
			return;
		}
		if (params !== undefined && !object(params)) return error(id, -32602, "Invalid params");

		switch (method) {
			case "initialize": {
				const requested = params?.protocolVersion;
				if (typeof requested !== "string") return error(id, -32602, "Missing protocolVersion");
				return ok(id, {
					protocolVersion: PROTOCOLS.has(requested) ? requested : CURRENT_PROTOCOL,
					capabilities: { tools: {} },
					serverInfo: { name: "pi-studio-board", version: "1.0.0" },
				});
			}
			case "ping": return ok(id, {});
			case "tools/list": return ok(id, {
				tools: boardTools(cardRulesFor?.(caller)).map(({ name, description, inputSchema }) => ({
					name, description, inputSchema, _meta: { "antigravity/alwaysLoad": true },
				})),
			});
			case "tools/call": break;
			// Antigravity 1.6.0 probes server/discover before falling back to initialize.
			default: return error(id, -32601, "Method not found");
		}

		const tool = typeof params?.name === "string" ? tools.get(params.name) : undefined;
		if (!tool) return error(id, -32602, "Unknown board tool");
		const args = params?.arguments === undefined ? {} : params.arguments;
		if (!validBoardToolArguments(tool, args)) return error(id, -32602, "Invalid tool arguments");
		const calls = active.get(token) ?? new Map<RequestId, AbortController>();
		if (calls.has(id)) return error(id, -32600, "Request ID already in use");
		const controller = new AbortController();
		calls.set(id, controller);
		active.set(token, calls);
		const disconnect = () => { if (!res.writableFinished) controller.abort(); };
		const incompleteRequest = () => { if (!req.complete) disconnect(); };
		req.once("close", incompleteRequest);
		res.once("close", disconnect);
		const sse = tool.longRunning && acceptsEvents(req.headers.accept);
		let heartbeat: NodeJS.Timeout | undefined;
		try {
			if (sse) {
				res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
				res.flushHeaders();
				heartbeat = setInterval(() => {
					if (!res.writableNeedDrain && !res.destroyed) res.write(": ping\n\n");
				}, heartbeatMs);
				heartbeat.unref();
			}
			const { result: { content }, isError } = await runBoardTool(tool, args, async (path, body) => {
				const base = new URL(childBaseUrl());
				if (!/^https?:$/.test(base.protocol) || !LOOPBACK_HOST.test(base.host) || base.username || base.password) {
					throw new Error("invalid board loopback URL");
				}
				const url = new URL(path, base);
				url.searchParams.set("token", token);
				url.searchParams.set("workspace", caller.board.id);
				const response = await fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...body, threadRoot: caller.thread.id }),
					signal: controller.signal,
					redirect: "error",
				});
				return readBoardResponse(path, response);
			});
			if (res.destroyed) return;
			const result = { content, ...(isError ? { isError } : {}) };
			if (sse) res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
			else ok(id, result);
		} finally {
			clearInterval(heartbeat);
			req.off("close", incompleteRequest);
			res.off("close", disconnect);
			calls.delete(id);
			if (!calls.size) active.delete(token);
		}
	};
}
