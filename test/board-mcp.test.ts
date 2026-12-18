import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { IncomingMessage, RequestListener } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createBoardMcpHandler } from "../server/routes/mcp.ts";

const token = "root-token";
const caller = { board: { id: "local board" }, thread: { id: "authenticated-thread", token } };
const auth = { authorization: `Bearer ${token}` };
const rpc = (method: string, params?: unknown, id: string | number = 1) => ({ jsonrpc: "2.0", id, method, params });
const notify = (method: string, params?: unknown) => ({ jsonrpc: "2.0", method, params });
const call = (name: string, args: unknown, id?: string | number) => rpc("tools/call", { name, arguments: args }, id);

function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

async function errorCode(response: Response) {
	return ((await response.json()) as { error?: { code: number } }).error?.code;
}

async function listen(t: TestContext, handler: RequestListener) {
	const server = createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext, boardHandler: RequestListener = (_req, res) => {
	res.writeHead(500).end("unexpected board call");
}) {
	const boardUrl = await listen(t, boardHandler);
	const handle = createBoardMcpHandler({
		resolveCaller(value) {
			if (value === token) return caller;
			if (value === "other-root") return { ...caller, thread: { id: "other-thread", token: value } };
			if (value === "delegated") return { ...caller, thread: { id: "child", token: value, parentThread: "authenticated-thread" } };
			if (value === "daemon-token") return caller; // A resolver mistake must not authorize the wrong token.
			return null;
		},
		childBaseUrl: () => boardUrl,
		cardRulesFor: () => ({ verbosity: "quiet", off: ["showCharts"] }),
		heartbeatMs: 10,
	});
	const origin = await listen(t, (req, res) => {
		if (req.url === "/non-loopback-peer") {
			// Simulate the peer independently of Host and headers, without relying on a host network interface.
			Object.defineProperty(req.socket, "remoteAddress", { value: "192.0.2.1" });
		}
		void handle(req, res).catch((error) => res.destroy(error));
	});
	const url = `${origin}/mcp/board`;
	function post(payload: unknown, headers: Record<string, string> = auth, target = url) {
		return fetch(target, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(payload),
		});
	}
	return { url, post, origin };
}

async function bodyOf(req: IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
	return JSON.parse(Buffer.concat(chunks).toString());
}

test("MCP sends AGY through initialize and lists the shared tool schemas", { timeout: 5000 }, async (t) => {
	const { post } = await fixture(t);
	const discover = await post(rpc("server/discover", {}, "probe"));
	assert.deepEqual(await discover.json(), { jsonrpc: "2.0", id: "probe", error: { code: -32601, message: "Method not found" } });
	for (const version of ["2025-11-25", "2025-06-18", "2099-01-01"]) {
		const initialized = await post(rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "agy", version: "1.6.0" } }, 0));
		assert.deepEqual(await initialized.json(), { jsonrpc: "2.0", id: 0, result: {
			protocolVersion: version === "2099-01-01" ? "2025-11-25" : version,
			capabilities: { tools: {} }, serverInfo: { name: "pi-studio-board", version: "1.0.0" },
		} });
	}
	const ready = await post(notify("notifications/initialized", {}));
	assert.equal(ready.status, 202);
	assert.equal(await ready.text(), "");
	assert.deepEqual(await (await post(rpc("ping"))).json(), { jsonrpc: "2.0", id: 1, result: {} });
	type ListedTool = { name: string; description: string; inputSchema: { type: string; required?: string[] }; _meta: Record<string, unknown> };
	const { result: { tools } } = await (await post(rpc("tools/list"))).json() as { result: { tools: ListedTool[] } };
	assert.deepEqual(tools.map((one) => one.name), ["board_note", "board_html", "board_ask", "board_thread", "board_skill", "board_close", "board_collect", "board_wait", "report_status", "get_board_status"]);
	assert.deepEqual(tools[0].inputSchema.required, ["markdown"]);
	assert.match(tools[0].description, /only when the human asked.*Off for this board.*charts and tables of numbers/);
	assert.equal(tools[0]._meta["antigravity/alwaysLoad"], true);
	assert.ok(tools.every((one) => one.inputSchema.type === "object"));
});

test("tool dispatch uses only its fixed route and the authenticated caller scope", { timeout: 5000 }, async (t) => {
	const seen: unknown[] = [];
	const { post } = await fixture(t, async (req, res) => {
		const url = new URL(req.url ?? "", "http://127.0.0.1");
		seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: await bodyOf(req) });
		if (url.pathname === "/close") return void res.writeHead(409).end("that card is pinned");
		if (url.pathname === "/card/ask") return void res.writeHead(409).end("nobody answered this question");
		res.end(JSON.stringify({ cardId: "note-id", card: { key: "plan" } }));
	});
	const response = await post(call("board_note", { markdown: "A plan", threadRoot: "forged", workspace: "elsewhere", token: "forged" }, "note"));
	assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
	assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: "note", result: { content: [{ type: "text", text: "Added board note (key [[plan]])." }] } });
	assert.deepEqual(seen, [{ method: "POST", path: "/card/note", query: { token, workspace: "local board" }, body: { markdown: "A plan", threadRoot: "authenticated-thread" } }]);
	const refusal = await post(call("board_close", { card: "pinned" }));
	assert.deepEqual(await refusal.json(), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "The board refused that: /close answered 409: that card is pinned" }], isError: true } });
	const expiry = await post(call("board_ask", { question: "Proceed?", options: ["Yes", "No"] }));
	assert.deepEqual(await expiry.json(), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Nobody answered that question in time. Decide sensibly and say what you assumed." }], isError: true } });
	for (const invalid of [call("/card/note", { markdown: "bad" }), call("board_note", { markdown: false }), call("board_collect", null), call("board_thread", { title: "Child", task: "Test", harness: "wrong" })]) {
		assert.equal(await errorCode(await post(invalid)), -32602);
	}
	assert.equal(seen.length, 3);
});

test("only loopback peers and Host with a root thread bearer can reach MCP", { timeout: 5000 }, async (t) => {
	const { post, origin, url } = await fixture(t);
	for (const method of ["GET", "DELETE", "OPTIONS"]) {
		const response = await fetch(url, { method });
		assert.equal(response.status, 405);
		assert.equal(response.headers.get("allow"), "POST");
	}
	for (const [headers, expected] of [
		[{}, 401], [{ authorization: "Bearer daemon-token" }, 401], [{ authorization: token }, 401],
		[{ cookie: `token=${token}` }, 401], [{ ...auth, cookie: "session=anything" }, 401],
		[{ authorization: "Bearer delegated" }, 403],
		[{ ...auth, origin: "https://foreign.example" }, 403], [{ ...auth, origin: "http://127.0.0.1:1" }, 403],
		[{ ...auth, origin: "null" }, 403], [{ ...auth, forwarded: "for=127.0.0.1" }, 403],
		[{ ...auth, "x-forwarded-unknown": "anything" }, 403],
	] as [Record<string, string>, number][]) {
		const response = await post(rpc("tools/list"), headers);
		assert.equal(response.status, expected, JSON.stringify(headers));
		assert.doesNotMatch(await response.text(), /board_note/);
	}
	// Fetch chooses its own Host header. Use raw HTTP to send the exact header on the wire.
	const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
		const client = request(url, { method: "POST", headers: { ...auth, host: "foreign.example" } }, (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		client.once("error", reject);
		client.end(JSON.stringify(rpc("ping")));
	});
	assert.equal(foreignHost, 403);
	const query = `${url}?token=${token}`;
	assert.equal((await post(rpc("initialize"), {}, query)).status, 401);
	assert.equal((await post(rpc("ping"), auth, query)).status, 401);
	assert.equal((await post(rpc("ping"), auth, `${origin}/non-loopback-peer`)).status, 403);
	assert.equal((await post(rpc("ping"), { ...auth, origin })).status, 200);
});

test("malformed and oversized requests never dispatch", { timeout: 5000 }, async (t) => {
	const { post, url } = await fixture(t);
	for (const invalid of [[], null, {}, { ...rpc("ping"), id: {} }, { ...rpc("ping"), jsonrpc: "1.0" }]) {
		assert.equal(await errorCode(await post(invalid)), -32600);
	}
	const badJson = await fetch(url, { method: "POST", headers: auth, body: "{" });
	assert.equal(await errorCode(badJson), -32700);
	assert.equal((await post("x".repeat(2_000_000))).status, 413);
	const chunked = await fetch(url, {
		method: "POST", headers: auth, duplex: "half",
		body: (async function* () { for (let i = 0; i < 4; i++) yield Buffer.alloc(600_000, 120); })(),
	});
	assert.equal(chunked.status, 413);
});

test("long calls send a heartbeat and finish with one JSON-RPC SSE event", { timeout: 5000 }, async (t) => {
	const pending = latch<() => void>();
	const { post } = await fixture(t, async (req, res) => {
		await bodyOf(req);
		pending.resolve(() => res.end(JSON.stringify({ threadId: "child", status: "done", waitedMs: 1000 })));
	});
	const response = await post(call("board_wait", { threadId: "child" }), { ...auth, accept: "application/json, text/event-stream" });
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let received = "";
	while (!received.includes(": ping\n\n")) {
		const chunk = await reader.read();
		assert.equal(chunk.done, false);
		received += decoder.decode(chunk.value, { stream: true });
	}
	(await pending.promise)();
	for (;;) {
		const chunk = await reader.read();
		received += decoder.decode(chunk.value, { stream: !chunk.done });
		if (chunk.done) break;
	}
	assert.equal(received.match(/^event: message$/gm)?.length, 1);
	const data = /^data: (.*)$/m.exec(received);
	assert.ok(data);
	assert.deepEqual(JSON.parse(data[1]), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Thread child done — waited 1s." }] } });
});

test("a real client socket disconnect closes the held loopback request", { timeout: 5000 }, async (t) => {
	for (const [name, args, route, accept] of [
		["board_ask", { question: "Proceed?", options: ["Yes", "No"] }, "/card/ask", "application/json"],
		["board_thread", { title: "Child", task: "Test" }, "/thread/spawn", "text/event-stream"],
		["board_wait", { threadId: "child" }, "/thread/wait", "application/json"],
	] as const) {
		const received = latch<string>();
		const closed = latch<boolean>();
		const { url } = await fixture(t, async (req, res) => {
			res.once("close", () => closed.resolve(res.writableFinished));
			await bodyOf(req);
			if (name === "board_thread") res.write(" "); // Abort even after fetch has received response headers.
			received.resolve(new URL(req.url!, url).pathname);
		});
		const outer = request(url, { method: "POST", headers: { ...auth, accept } });
		outer.on("error", () => {});
		t.after(() => outer.destroy());
		outer.end(JSON.stringify(call(name, args)));
		assert.equal(await received.promise, route);
		outer.destroy();
		assert.equal(await closed.promise, false);
	}
});

test("cancellation notifications are scoped to the token and request ID", { timeout: 5000 }, async (t) => {
	const received = latch<void>();
	const closed = latch<boolean>();
	const { post } = await fixture(t, async (req, res) => {
		res.once("close", () => closed.resolve(res.writableFinished));
		await bodyOf(req);
		received.resolve();
	});
	const pending = post(call("board_wait", { threadId: "child" }, "wait"));
	await received.promise;
	const cancel = notify("notifications/cancelled", { requestId: "wait" });
	assert.equal((await post(cancel, { authorization: "Bearer other-root" })).status, 202);
	assert.equal((await post(notify("notifications/cancelled", { requestId: "another" }))).status, 202);
	assert.equal(await errorCode(await post(call("board_wait", { threadId: "child" }, "wait"))), -32600);
	assert.equal((await post(cancel)).status, 202);
	const cancelled = await pending;
	assert.equal(((await cancelled.json()) as { result: { isError: boolean } }).result.isError, true);
	assert.equal(await closed.promise, false);
});
