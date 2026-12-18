import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient, AcpRpcError, spawnAcpProcess } from "../server/child/acp.ts";
import type { AcpClientOptions, AcpSessionUpdate } from "../server/child/acp.ts";
import { agyCatalog, refreshAgyCatalogFromSession } from "../server/child/agy-catalog.ts";

const stub = fileURLToPath(new URL("../test-support/agy-stub.ts", import.meta.url));
function setEnv(t: TestContext, vars: NodeJS.ProcessEnv) {
	for (const [key, value] of Object.entries(vars)) {
		const previous = process.env[key];
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function sandbox(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "studio-agy-test-"));
	const log = join(cwd, "rpc.jsonl");
	return { cwd, log, readLog: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

function fixture(t: TestContext, vars: NodeJS.ProcessEnv = {}, options: AcpClientOptions = {}, bin = stub) {
	const place = sandbox(t);
	setEnv(t, { PI_STUDIO_AGY_BIN: bin, AGY_BIN: "must-not-be-picked" });
	const env = { ...process.env, AGY_STUB_LOG_FILE: place.log, AGY_STUB_MODE: "normal", ...vars };
	const child = spawnAcpProcess({ cwd: place.cwd, env });
	const client = new AcpClient(child, options);
	t.after(async () => {
		await client.terminate();
		rmSync(place.cwd, { recursive: true, force: true });
	});
	const open = () => client.openSession({ cwd: place.cwd, mcpServers: [] });
	return { ...place, client, child, open };
}

test("initialize, open and close use the agy 1.6.0 wire contract", async t => {
	const { client, child, cwd, readLog } = fixture(t);
	assert.deepEqual(child.spawnargs, [stub, "acp", "--dangerously-skip-permissions"]);
	assert.equal((await client.initialize()).protocolVersion, 1);
	const mcpServers = [{ type: "http" as const, name: "studio", url: "http://127.0.0.1:8000/mcp", headers: [{ name: "Authorization", value: "Bearer fictional" }] }];
	const session = await client.openSession({ cwd, mcpServers, eagerMcpServers: ["studio"], systemPromptAppend: "Keep the board up to date." });
	assert.equal(session.sessionId, "stub-session");
	assert.equal(session.models?.currentModelId, "fictional-spark-high");
	assert.equal(session.modes?.currentModeId, "default");
	assert.equal(session.tier?.id, "stub-tier");
	await client.close(session.sessionId);
	assert.ok(child.exitCode !== null || child.signalCode !== null);
	assert.deepEqual(readLog(), [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
		{ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers, _meta: { antigravity: {
			eagerMcpServers: ["studio"], systemPrompt: { append: "Keep the board up to date." },
		} } } },
		{ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: "stub-session" } },
	]);
});

test("attach falls back to load, filtering only streamed history until the load response", async t => {
	const seen: string[][] = [];
	const { client, cwd, readLog } = fixture(t, { AGY_STUB_FAIL_RESUME: "-32603", AGY_STUB_REPLAY: "1" }, {
		onUpdate: (update, id) => seen.push([id, update.sessionUpdate]),
	});
	await client.initialize();
	const result = await client.openSession({ sessionId: "saved", cwd, mcpServers: [], systemPromptAppend: "Keep working." });
	assert.equal(result.sessionId, "saved");
	assert.deepEqual(readLog().slice(1).map(({ method, params }) => [method, params]),
		["session/resume", "session/load"].map(method => [method, { sessionId: "saved", cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "Keep working." } } } }]));
	assert.deepEqual(seen, ["config_option_update", "available_commands_update", "usage_update", "current_mode_update", "agent_message_chunk"].map(kind => ["saved", kind]));
});

test("a successful resume keeps the supplied session ID without loading", async t => {
	const { client, cwd, readLog } = fixture(t);
	await client.initialize();
	const result = await client.openSession({ sessionId: "saved", cwd, mcpServers: [] });
	assert.equal(result.sessionId, "saved");
	assert.deepEqual(readLog().slice(1).map(({ method, params }) => [method, params]), [
		["session/resume", { sessionId: "saved", cwd, mcpServers: [] }],
	]);
});

test("attach leaves the saved session alone when load fails", async t => {
	const { client, cwd, readLog } = fixture(t, { AGY_STUB_FAIL_RESUME: "-32601", AGY_STUB_MODE: "reject-load" });
	await client.initialize();
	await assert.rejects(client.openSession({ sessionId: "saved", cwd, mcpServers: [] }), /saved session not found/);
	assert.deepEqual(readLog().map(frame => frame.method), ["initialize", "session/resume", "session/load"]);
});

test("only the specified resume errors trigger load", async t => {
	const { client, cwd, readLog } = fixture(t, { AGY_STUB_FAIL_RESUME: "-32602" });
	await client.initialize();
	await assert.rejects(client.openSession({ sessionId: "saved", cwd, mcpServers: [] }), (error: unknown) => error instanceof AcpRpcError && error.code === -32602);
	assert.deepEqual(readLog().map(frame => frame.method), ["initialize", "session/resume"]);
});

test("config applies the family and xhigh, and verifies the returned selections", async t => {
	const { client, open, readLog } = fixture(t);
	await client.initialize();
	const { sessionId, configOptions } = await open();
	const applied = await client.applyConfig({ sessionId, model: "fictional-moon", thinking: "xhigh", configOptions });
	assert.deepEqual(applied?.map(option => [option.id, option.currentValue]), [["model", "fictional-moon"], ["thought_level", "xhigh"]]);
	assert.deepEqual(readLog().slice(2).map(({ method, params }) => [method, params]), [
		["session/set_config_option", { sessionId, configId: "model", value: "fictional-moon" }],
		["session/set_config_option", { sessionId, configId: "thought_level", value: "xhigh" }],
	]);
	await assert.rejects(client.applyConfig({ sessionId, thinking: "invalid", configOptions: applied }), /thought_level.*invalid/);
	await assert.rejects(client.applyConfig({ sessionId, model: "fictional-rejected", configOptions: applied }), /model.*fictional-rejected/);
	assert.ok(readLog().every(frame => frame.method !== "session/set_model"));
});

test("legacy model setter is used only when the model option is unavailable", async t => {
	const { client, open, readLog } = fixture(t, { AGY_STUB_MODE: "legacy-model" });
	await client.initialize();
	const { sessionId, configOptions } = await open();
	await client.applyConfig({ sessionId, model: "fictional-moon-high", configOptions });
	assert.deepEqual(readLog().slice(2).map(({ method, params }) => [method, params]), [
		["session/set_model", { sessionId, modelId: "fictional-moon-high" }],
	]);
});

test("prompt forwards inline images and receives tool, text and usage updates", { timeout: 5_000 }, async t => {
	const updates: AcpSessionUpdate[] = [];
	const { client, open, readLog } = fixture(t, {}, { onUpdate: update => updates.push(update) });
	await client.initialize();
	const { sessionId } = await open();
	const image = { mimeType: "image/png", data: "dGVzdA==" };
	assert.deepEqual(await client.prompt({ sessionId, text: "Describe it.", images: [image] }), {
		stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
	});
	assert.deepEqual(readLog().at(-1).params, { sessionId, prompt: [{ type: "text", text: "Describe it." }, { type: "image", ...image }] });
	assert.deepEqual(updates.map(update => update.sessionUpdate), ["tool_call", "tool_call_update", "agent_message_chunk", "usage_update"]);
	assert.deepEqual(updates[2], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A stub reply 🌙." } });
});

test("cancel is a notification; other responses can arrive while a prompt is pending", { timeout: 5_000 }, async t => {
	const { client, open, readLog } = fixture(t, { AGY_STUB_DELAY_MS: "60000" });
	await client.initialize();
	const { sessionId, configOptions } = await open();
	const turn = client.prompt({ sessionId, text: "Wait." });
	const applied = await client.applyConfig({ sessionId, configOptions, thinking: "xhigh" });
	assert.equal(applied?.find(option => option.id === "thought_level")?.currentValue, "xhigh");
	await client.cancel(sessionId);
	assert.equal((await turn).stopReason, "cancelled");
	assert.deepEqual(readLog().at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
});

test("startup failure supplies stderr diagnostics", async t => {
	const { client } = fixture(t, { AGY_STUB_MODE: "startup-failure" });
	await assert.rejects(client.initialize(), /AGY stub could not start/);
});

test("a crash rejects every pending request and future requests", async t => {
	const { client, open } = fixture(t, { AGY_STUB_MODE: "crash" });
	await client.initialize();
	const { sessionId } = await open();
	const prompt = () => client.prompt({ sessionId, text: "Crash." });
	const results = await Promise.allSettled([prompt(), prompt()]);
	for (const result of results) {
		assert.equal(result.status, "rejected");
		if (result.status === "rejected") assert.match(result.reason.message, /stub crashed/);
	}
	await assert.rejects(prompt(), /stub crashed/);
});

test("request deadlines and stdout frame bounds work, and timed-out close stops the child", async t => {
	await t.test("initialization has a deadline", async t => {
		const { client } = fixture(t, { AGY_STUB_MODE: "hang-initialize" }, { initializeTimeoutMs: 200 });
		await assert.rejects(client.initialize(), /initialize timed out/);
	});
	await t.test("a timed-out load retires the connection instead of allowing late replay", async t => {
		const { client, cwd } = fixture(t, { AGY_STUB_MODE: "hang-load", AGY_STUB_FAIL_RESUME: "1" }, { sessionTimeoutMs: 200 });
		await client.initialize();
		await assert.rejects(client.openSession({ sessionId: "saved", cwd, mcpServers: [] }), /session\/load timed out/);
		await assert.rejects(client.prompt({ sessionId: "saved", text: "Late turn." }), /ACP connection closed/);
	});
	await t.test("an oversized stdout frame fails instead of growing the input buffer", async t => {
		const { client, open } = fixture(t, { AGY_STUB_MODE: "oversized" }, { maxFrameBytes: 4096 });
		await client.initialize();
		const { sessionId } = await open();
		await assert.rejects(client.prompt({ sessionId, text: "Oversized." }), /frame exceeds 4096 bytes/);
	});
	await t.test("close escalates if the child ignores EOF and SIGTERM", async t => {
		const { client, open, child } = fixture(t, { AGY_STUB_MODE: "hang-close" });
		await client.initialize();
		const { sessionId } = await open();
		await assert.rejects(client.close(sessionId, 50), /session\/close timed out/);
		if (process.platform !== "win32") assert.equal(child.signalCode, "SIGKILL");
		else assert.ok(child.exitCode !== null || child.signalCode !== null);
	});
});

test("catalogue is single-flight, cached, refreshable from sessions, and leaves no probe directory", async t => {
	const { cwd, log, readLog } = sandbox(t);
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	setEnv(t, { PI_STUDIO_AGY_BIN: stub, TMPDIR: cwd, AGY_STUB_LOG_FILE: log, AGY_STUB_MODE: "normal" });
	const probe = agyCatalog({ force: true });
	assert.equal(agyCatalog({ force: true }), probe);
	assert.equal(agyCatalog(), probe);
	const result = await probe;
	assert.deepEqual(result, {
		models: [
			{ provider: "agy", id: "fictional-spark", name: "Fictional Spark", thinkingLevels: ["low", "high"] },
			{ provider: "agy", id: "fictional-moon", name: "Fictional Moon", thinkingLevels: ["high", "xhigh"] },
			{ provider: "agy", id: "fictional-plain", name: "Fictional Plain", thinkingLevels: ["low", "medium", "high", "xhigh"] },
		],
		thinkingLevels: ["low", "medium", "high", "xhigh"], trouble: "",
	});
	assert.equal(await agyCatalog(), result);
	const frames = readLog();
	assert.deepEqual(frames.map(frame => frame.method), ["initialize", "session/new", "session/close"]);
	assert.deepEqual(frames[1].params.mcpServers, []);
	assert.deepEqual(readdirSync(cwd), ["rpc.jsonl"]);
	refreshAgyCatalogFromSession([{ id: "model", type: "select", name: "Model", currentValue: "fictional-new", options: [{ value: "fictional-new", name: "New" }] }]);
	assert.equal((await agyCatalog()).models[0].id, "fictional-new");
	assert.equal(readLog().length, 3);
	assert.deepEqual(await agyCatalog({ force: true }), result);
	assert.equal(readLog().length, 6);
	const now = Date.now();
	t.mock.method(Date, "now", () => now + 5 * 60_000 + 1);
	assert.deepEqual(await agyCatalog(), result);
	assert.equal(readLog().length, 9);
	const pendingProbe = agyCatalog({ force: true });
	refreshAgyCatalogFromSession(undefined, [{ modelId: "fictional-fresh-xhigh", name: "Fresh (XHigh)" }]);
	assert.deepEqual((await pendingProbe).models, [{ provider: "agy", id: "fictional-fresh", name: "Fresh", thinkingLevels: ["xhigh"] }]);
});

test("catalogue failures return trouble without a model list or a leftover directory", async t => {
	const { cwd } = sandbox(t);
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	setEnv(t, { PI_STUDIO_AGY_BIN: join(cwd, "missing-agy"), TMPDIR: cwd, AGY_STUB_MODE: undefined });
	const check = async (message: RegExp) => {
		const result = await agyCatalog({ force: true, timeoutMs: 500 });
		assert.deepEqual(result.models, []);
		assert.deepEqual(result.thinkingLevels, []);
		assert.match(result.trouble, message);
		assert.deepEqual(readdirSync(cwd), []);
	};
	await check(/agy binary.*not found/i);
	process.env.PI_STUDIO_AGY_BIN = stub;
	for (const [mode, message] of [["auth-failure", /authentication required/i], ["empty", /no models/], ["hang-initialize", /timed out/]] as const) {
		process.env.AGY_STUB_MODE = mode;
		await check(message);
	}
});

test("stub forwards an MCP tool call to a loopback server and has a usage command", { timeout: 5_000 }, async t => {
	const calls: unknown[] = [];
	const server = createServer(async (req, res) => {
		assert.equal(req.headers.authorization, "Bearer fictional");
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const frame = JSON.parse(raw);
		calls.push(frame);
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: "MCP reply" }] } }));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const updates: AcpSessionUpdate[] = [];
	const { client, cwd } = fixture(t, { AGY_STUB_CALL_MCP: '{"name":"fictional_tool","arguments":{"text":"hello"}}' }, { onUpdate: update => updates.push(update) });
	await client.initialize();
	const { sessionId } = await client.openSession({ cwd, mcpServers: [{ type: "http", name: "studio", url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: "Authorization", value: "Bearer fictional" }] }] });
	await client.prompt({ sessionId, text: "Call." });
	assert.deepEqual(calls, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fictional_tool", arguments: { text: "hello" } } }]);
	assert.ok(updates.some(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"));
	const quota = JSON.parse(execFileSync(stub, ["usage", "--json"], { encoding: "utf8" }));
	assert.equal(quota.command.name, "usage");
	assert.deepEqual(Object.keys(quota.command.data.groups[0].buckets[0]).sort(), ["description", "id", "name", "remaining_fraction", "reset_time", "window"]);
});
