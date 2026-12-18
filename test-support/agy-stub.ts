#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Standalone agy 1.6.0 fixture. AGY_STUB_CALL_MCP accepts a tool name, 1 for get_board_status,
// or a tools/call params object as JSON. Logs include the incoming ACP messages when requested.
const env = process.env;
const mode = env.AGY_STUB_MODE ?? "normal";
const [command, flag] = process.argv.slice(2);

function quota() {
	const group = (name: string, id: string) => ({
		name, description: `${name} quota`, buckets: ["weekly", "5h"].map((window, index) => ({
			id: `${id}-${window}`, name: window, description: `${window} quota`, window,
			remaining_fraction: index ? 0.6 : 0.75, reset_time: "2035-01-02T03:04:05Z",
		})),
	});
	return {
		conversation_id: "stub-quota", status: "SUCCESS", response: "", duration_seconds: 0, num_turns: 0,
		usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
		command: { name: "usage", data: { description: "Account quota", groups: [group("Fictional Models", "fictional"), group("Other Models", "other")] } },
	};
}

if (command === "usage" && flag === "--json") {
	if (mode === "auth-failure" || mode === "startup-failure") {
		console.error("AGY stub: authentication required");
		process.exit(1);
	}
	console.log(JSON.stringify(quota()));
	process.exit(0);
}
if (command !== "acp" || flag !== "--dangerously-skip-permissions") {
	console.error("Expected acp --dangerously-skip-permissions or usage --json");
	process.exit(2);
}
if (mode === "startup-failure") {
	console.error("AGY stub could not start");
	process.exit(1);
}
if (mode === "hang-close") {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 60_000);
}

const families = [
	{ value: "fictional-spark", name: "Fictional Spark", levels: ["low", "high"] },
	{ value: "fictional-moon", name: "Fictional Moon", levels: ["high", "xhigh"] },
	{ value: "fictional-plain", name: "Fictional Plain", levels: [] },
];
const levels = ["low", "medium", "high", "xhigh"];
let family = "fictional-spark";
let thinking = "high";
let modelId = `${family}-${thinking}`;
let servers: McpServer[] = [];
const commands = [{ name: "fictional_command", description: "A stub command", input: { hint: "text" } }];
const usage = { inputTokens: 10, outputTokens: 3, totalTokens: 13 };
const usageUpdate = { sessionUpdate: "usage_update", used: 13, size: 100 };

function configOptions() {
	if (mode === "empty") return [];
	return [
		...(mode === "legacy-model" ? [] : [{ id: "model", type: "select", name: "Model", category: "model", currentValue: family,
			options: families.map(({ value, name }) => ({ value, name })) }]),
		{ id: "thought_level", type: "select", name: "Thinking Level", category: "thought_level", currentValue: thinking,
			options: levels.map(value => ({ value, name: value })) },
	];
}

function sessionResult() {
	return {
		models: { currentModelId: modelId, availableModels: mode === "empty" ? [] : families.flatMap(({ value, name, levels }) => levels.length
			? levels.map(level => ({ modelId: `${value}-${level}`, name: `${name} (${level})` }))
			: [{ modelId: value, name }]) },
		modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
		configOptions: configOptions(),
		_meta: { antigravity: { tier: { id: "stub-tier", name: "Stub tier" } } },
	};
}

type Id = number | string;
type McpServer = { type?: string; url?: string; headers?: { name: string; value: string }[] };
type Message = {
	id?: Id; method: string;
	params: { sessionId: string; mcpServers?: McpServer[]; configId?: string; value?: string; modelId?: string };
};
const frame = (fields: object) => `${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`;
const send = (fields: object) => process.stdout.write(frame(fields));
const ok = (id: Id | undefined, result: unknown) => send({ id, result });
const error = (id: Id | undefined, code: number, message: string) => send({ id, error: { code, message } });
const updateFrame = (sessionId: string, update: object) => ({ method: "session/update", params: { sessionId, update } });
const update = (sessionId: string, payload: object) => send(updateFrame(sessionId, payload));
const messageChunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } });
const toolCall = { sessionUpdate: "tool_call", toolCallId: "stub-tool", title: "Stub tool", kind: "other", status: "in_progress" };
const toolUpdate = { sessionUpdate: "tool_call_update", toolCallId: "stub-tool", status: "completed" };

async function callMcp(setting: string, signal: AbortSignal) {
	const server = servers.find(server => server.type === "http" && server.url);
	if (!server?.url) throw new Error("AGY stub requires an HTTP MCP server");
	const url = new URL(server.url);
	if (!/^https?:$/.test(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) {
		throw new Error("AGY stub requires a loopback MCP URL");
	}
	const params = setting.startsWith("{") ? JSON.parse(setting) : { name: setting === "1" ? "get_board_status" : setting, arguments: {} };
	const response = await fetch(url, {
		method: "POST", redirect: "error", signal,
		headers: { ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])), "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
	});
	if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
	const body = await response.json();
	if (body.error || body.result?.isError) throw new Error(body.error?.message ?? "MCP tool failed");
	return body.result;
}

const turns = new Map<string, { id: Id; timer: NodeJS.Timeout; abort: AbortController }>();
function cancel(sessionId: string) {
	const turn = turns.get(sessionId);
	if (!turn) return;
	turns.delete(sessionId);
	clearTimeout(turn.timer);
	turn.abort.abort();
	ok(turn.id, { stopReason: "cancelled" });
}

function prompt(id: Id, sessionId: string) {
	const abort = new AbortController();
	const timer = setTimeout(async () => {
		if (mode === "crash") {
			console.error("agy stub crashed during prompt");
			process.exit(7);
		}
		if (mode === "oversized") {
			process.stdout.write("x".repeat(17 * 1024 * 1024));
			return;
		}
		update(sessionId, toolCall);
		try {
			const setting = env.AGY_STUB_CALL_MCP;
			const result = setting ? await callMcp(setting, abort.signal) : undefined;
			if (abort.signal.aborted) return;
			update(sessionId, result === undefined ? toolUpdate : { ...toolUpdate, rawOutput: result });
			// Write the UTF-8 character across two chunks, then coalesce the remaining frames.
			const message = Buffer.from(frame(updateFrame(sessionId, messageChunk("agent_message_chunk", "A stub reply 🌙."))));
			const split = message.indexOf(Buffer.from("🌙")) + 1;
			process.stdout.write(message.subarray(0, split));
			process.stdout.write(Buffer.concat([message.subarray(split), Buffer.from(
				frame(updateFrame(sessionId, usageUpdate)) + frame({ id, result: { stopReason: "end_turn", usage } }),
			)]));
		} catch (cause) {
			if (abort.signal.aborted) return;
			update(sessionId, { ...toolUpdate, status: "failed" });
			error(id, -32603, cause instanceof Error ? cause.message : "MCP failed");
		} finally {
			turns.delete(sessionId);
		}
	}, Number(env.AGY_STUB_DELAY_MS ?? 0));
	turns.set(sessionId, { id, timer, abort });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
	let message: Message;
	try { message = JSON.parse(line); } catch { return; }
	if (env.AGY_STUB_LOG_FILE) appendFileSync(env.AGY_STUB_LOG_FILE, `${line}\n`);
	const { id, method, params } = message;
	if (id === undefined) {
		if (method === "session/cancel") cancel(params.sessionId);
		return;
	}
	switch (method) {
		case "initialize":
			if (mode !== "hang-initialize") ok(id, {
				protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.0" },
				agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {}, load: {} } },
			});
			break;
		case "session/new":
			if (mode === "auth-failure") error(id, -32000, "Authentication required");
			else {
				servers = params.mcpServers ?? [];
				ok(id, { sessionId: "stub-session", ...sessionResult() });
			}
			break;
		case "session/resume":
			if (env.AGY_STUB_FAIL_RESUME) {
				const code = Number(env.AGY_STUB_FAIL_RESUME);
				error(id, code < 0 ? code : -32603, "Stub resume failed");
			} else {
				servers = params.mcpServers ?? [];
				ok(id, sessionResult());
			}
			break;
		case "session/load": {
			if (mode === "hang-load") break;
			if (mode === "reject-load") { error(id, -32603, "saved session not found"); break; }
			servers = params.mcpServers ?? [];
			const replay = env.AGY_STUB_REPLAY === "1" ? [
				messageChunk("user_message_chunk", "Earlier user text"),
				messageChunk("agent_thought_chunk", "Earlier thought"),
				messageChunk("agent_message_chunk", "Earlier reply"), toolCall, toolUpdate,
				{ sessionUpdate: "config_option_update", configOptions: configOptions() },
				{ sessionUpdate: "available_commands_update", availableCommands: commands }, usageUpdate,
				{ sessionUpdate: "current_mode_update", currentModeId: "default" },
			] : [];
			const loaded = frame({ id, result: sessionResult() });
			const after = replay.length ? frame(updateFrame(params.sessionId, messageChunk("agent_message_chunk", "After load"))) : "";
			process.stdout.write(replay.map(payload => frame(updateFrame(params.sessionId, payload))).join("") + loaded + after);
			break;
		}
		case "session/set_config_option":
			if (params.configId === "model" && mode === "legacy-model") { error(id, -32601, "Model option not available"); break; }
			if (params.configId === "model" && params.value && families.some(option => option.value === params.value)) family = params.value;
			if (params.configId === "thought_level" && params.value && levels.includes(params.value)) thinking = params.value;
			modelId = `${family}-${thinking}`;
			ok(id, { configOptions: configOptions() });
			break;
		case "session/set_model":
			if (params.modelId) modelId = params.modelId;
			ok(id, {});
			break;
		case "session/prompt": prompt(id, params.sessionId); break;
		case "session/close":
			if (mode !== "hang-close") {
				cancel(params.sessionId);
				ok(id, {});
			}
			break;
		default: error(id, -32601, "Method not found");
	}
});
input.on("close", () => {
	for (const { timer, abort } of turns.values()) {
		clearTimeout(timer);
		abort.abort();
	}
});
