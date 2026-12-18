import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { PlainCardAnswersWith } from "../server/types.ts";
import { scratchBoard, unschedule } from "../test-support/board.ts";

const root = mkdtempSync(join(tmpdir(), "studio-agy-runtime-"));
process.env.PI_STUDIO_STATE = join(root, "state");
process.env.PI_STUDIO_AGENT_SCRATCH_ROOT = join(root, "scratch");
process.env.PI_STUDIO_AGY_BIN = fileURLToPath(new URL("../test-support/agy-stub.ts", import.meta.url));
after(() => rmSync(root, { recursive: true, force: true }));

const { applyRuntimeConfig, cancelThread, closeThreadChild, compactThread, ensureChild, prompt, steerThread, threadCommands, threadLiveOptions } = await import("../server/child/run.ts");
const { closedCards, onThreadSettled, onThreadStream } = await import("../server/bus.ts");
const { cardFor, plainCardFor } = await import("../server/cards.ts");
const { runSpawn } = await import("../server/child/spawn.ts");
const { killChild } = await import("../server/routes/board/lifecycle.ts");
const { childBaseUrl } = await import("../server/main.ts");
const { boardFile } = await import("../server/paths.ts");
const { onModel } = await import("../server/routes/board/config.ts");
const { isCompacting, whenFinished } = await import("../server/waiters.ts");

function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
	const folder = mkdtempSync(join(root, "board-"));
	const log = join(folder, "acp.jsonl");
	const vars = { AGY_STUB_LOG_FILE: log, AGY_STUB_MODE: "normal", AGY_STUB_DELAY_MS: "0", AGY_STUB_FAIL_RESUME: undefined, AGY_STUB_REPLAY: undefined, AGY_STUB_CALL_MCP: undefined, ...env };
	const old = { ...process.env };
	for (const [key, value] of Object.entries(vars)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	const board = scratchBoard(folder);
	const thread: any = { id: "agy-thread", title: "Agy thread", at: 1, status: "idle", harness: "agy", provider: "agy", model: "fictional-moon", thinking: "xhigh", turns: [], queued: [], token: "test-token" };
	board.threads.set(thread.id, thread);
	t.after(async () => {
		await closeThreadChild(board, thread);
		unschedule(board);
		for (const key of Object.keys(vars)) {
			if (old[key] === undefined) delete process.env[key];
			else process.env[key] = old[key];
		}
	});
	const frames = (): { method: string; params: any }[] => {
		try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	};
	const ask = (text = "Please answer") => {
		const turn = { text, status: "queued", mode: "queue", at: 2 };
		thread.turns.push(turn);
		const done = whenFinished(thread);
		prompt(board, thread, text);
		return { turn, done };
	};
	return { board, thread, frames, ask };
}

async function until(check: () => boolean) {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await delay(10);
	}
	assert.fail("ACP fixture did not reach the expected state");
}

test("ACP opens with board tools, persists the lock before prompting, and settles once", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_DELAY_MS: "300" });
	const reached: unknown[] = [];
	t.after(onThreadSettled((_board: unknown, one: unknown, turn: unknown) => { if (one === thread) reached.push(turn); }));
	const { turn, done } = ask();
	await until(() => frames().some(frame => frame.method === "session/prompt"));
	const saved = JSON.parse(readFileSync(boardFile(board), "utf8")).threads[0];
	assert.equal(saved.sessionId, "stub-session");
	assert.equal(saved.harnessLocked, true);
	assert.deepEqual(frames().map(frame => frame.method), ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
	const opened = frames()[1].params;
	assert.equal(opened.cwd, board.folder);
	assert.deepEqual(opened.mcpServers, [{ type: "http", name: "studio-board", url: `${childBaseUrl()}/mcp/board`, headers: [{ name: "Authorization", value: "Bearer test-token" }] }]);
	assert.deepEqual(opened._meta.antigravity.eagerMcpServers, ["studio-board"]);
	assert.match(opened._meta.antigravity.systemPrompt.append, /You are thread "Agy thread"[\s\S]*TMPDIR=/);
	await done;
	assert.deepEqual(reached, [turn]);
	assert.equal(thread.status, "idle");
	assert.equal(turn.status, "answered");
	assert.equal(thread.turns[0].reply, "A stub reply 🌙.");
	assert.deepEqual(thread.turns[0].timeline, [{ kind: "assistant", text: "A stub reply 🌙." }]);
	assert.deepEqual(board.activity.filter(row => row.kind === "tool").map(({ label, status }) => ({ label, status })), [{ label: "Stub tool", status: "ok" }]);
	assert.deepEqual([thread.stats.input, thread.stats.output, thread.stats.total, thread.stats.context, thread.stats.contextMax, thread.stats.cost], [10, 3, 13, 13, 100, undefined]);
	const shown = cardFor(thread, board);
	assert.deepEqual([shown.harness, shown.harnessLocked, shown.capabilities.steer], ["agy", true, "queue"]);
	const note = plainCardFor({ id: "note", type: "note", ownerThread: thread.id }, board);
	assert.ok("answersWith" in note);
	const answersWith = note.answersWith as PlainCardAnswersWith;
	assert.deepEqual([answersWith.harness, answersWith.harnessLocked, answersWith.capabilities], ["agy", true, shown.capabilities]);
	assert.deepEqual(shown.capabilities.thinkingLevels, threadLiveOptions(thread)?.find(option => option.id === "thought_level")?.options.map(option => option.value));
	await closeThreadChild(board, thread);
	assert.equal(frames().at(-1)?.method, "session/close");
	assert.equal(board.children.has(thread.id), false);
});

test("killing an idle ACP child does not settle its last turn again", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t);
	const reached: unknown[] = [];
	t.after(onThreadSettled((_board: unknown, one: unknown, turn: unknown) => { if (one === thread) reached.push(turn); }));
	const { turn, done } = ask();
	await done;
	assert.equal(killChild(board, thread), true);
	await until(() => frames().at(-1)?.method === "session/close");
	assert.equal(turn.status, "answered");
	assert.deepEqual(reached, [turn]);
});

test("ACP steers queue in arrival order ahead of normal prompts, carrying their own turns and images", async t => {
	const { board, thread } = fixture(t);
	const ordinary = { message: "ordinary", text: "ordinary" };
	thread.queued.push(ordinary);
	const images = [{ mimeType: "image/png", data: "AAAA", thumb: "data:image/png;base64,AAAA" }];
	assert.deepEqual(steerThread(board, thread, "first", images), { disposition: "queued_next" });
	assert.deepEqual(steerThread(board, thread, "second", []), { disposition: "queued_next" });
	assert.deepEqual(thread.queued.map((entry: any) => entry.message), ["first", "second", "ordinary"]);
	assert.deepEqual(thread.queued[0].images, images);
	assert.deepEqual(thread.queued.slice(0, 2).map((entry: any) => entry.target), [{ turn: 0 }, { turn: 1 }]);
	assert.deepEqual(thread.turns.map((turn: any) => [turn.text, turn.status]), [["first", "queued"], ["second", "queued"]]);
});

test("ACP cancellation during a prompt notifies the session and leaves the turn stopped", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_DELAY_MS: "1000" });
	const { turn, done } = ask();
	await until(() => frames().some(frame => frame.method === "session/prompt"));
	liveUpdate(board, thread, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Stopped mid-sentence" } });
	await cancelThread(board, thread);
	await done;
	assert.equal(turn.status, "stopped");
	assert.equal(thread.turns[0].reply, "Stopped mid-sentence");
	assert.equal(thread.status, "idle");
	assert.deepEqual(frames().at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "stub-session" } });
});

test("ACP cancellation during initialization settles without sending user input", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_MODE: "hang-initialize" });
	const { turn, done } = ask();
	await until(() => frames().some(frame => frame.method === "initialize"));
	await cancelThread(board, thread);
	await done;
	assert.equal(turn.status, "stopped");
	assert.equal(thread.status, "idle");
	assert.deepEqual(frames().map(frame => frame.method), ["initialize"]);
});

test("ACP resumes delegated sessions without board tools and compacts under the queue barrier", { timeout: 5000 }, async t => {
	const { board, thread, frames } = fixture(t, { AGY_STUB_FAIL_RESUME: "-32601", AGY_STUB_REPLAY: "1", AGY_STUB_DELAY_MS: "50" });
	thread.parentThread = "parent";
	thread.sessionId = "saved-session";
	const compacting = compactThread(board, thread);
	assert.equal(isCompacting(thread), true);
	assert.equal((await compactThread(board, thread)).ok, false);
	assert.deepEqual(await compacting, { ok: true });
	assert.equal(isCompacting(thread), false);
	assert.deepEqual(thread.turns, []);
	assert.deepEqual([thread.stats.total, thread.stats.context, thread.stats.contextMax], [13, 13, 100]);
	assert.deepEqual(threadCommands(thread).map(command => command.name), ["fictional_command"]);
	const loaded = frames().find(frame => frame.method === "session/load")!.params;
	assert.deepEqual(loaded.mcpServers, []);
	assert.equal(loaded._meta.antigravity.eagerMcpServers, undefined);
	assert.match(loaded._meta.antigravity.systemPrompt.append, /You draw nothing on that board/);
	assert.deepEqual(frames().filter(frame => frame.method === "session/prompt").map(frame => frame.params.prompt), [[{ type: "text", text: "/compact" }]]);
	assert.deepEqual(await applyRuntimeConfig(board, thread, { thinking: "high" }), { applied: true });
	assert.equal(threadLiveOptions(thread)?.find(option => option.id === "thought_level")?.currentValue, "high");
});

// The standalone stub emits a short final reply. Inject extra live updates on the real ACP pipe
// to exercise the runtime's streaming and snapshot logic without changing that shared fixture.
function liveUpdate(board: ReturnType<typeof scratchBoard>, thread: any, update: object) {
	board.children.get(thread.id).stdout.emit("data", Buffer.from(`${JSON.stringify({
		jsonrpc: "2.0", method: "session/update", params: { sessionId: thread.sessionId, update },
	})}\n`));
}

test("ACP live updates stream thoughts and partial replies, and a crash neither answers nor retries", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_MODE: "crash", AGY_STUB_DELAY_MS: "350" });
	const streamed: unknown[] = [];
	const reached: unknown[] = [];
	t.after(onThreadStream((_board: unknown, one: unknown, said: unknown) => { if (one === thread) streamed.push(said); }));
	t.after(onThreadSettled((_board: unknown, one: unknown, turn: unknown) => { if (one === thread) reached.push(turn); }));
	const { turn, done } = ask();
	await until(() => frames().some(frame => frame.method === "session/prompt"));
	liveUpdate(board, thread, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "A thought" } });
	liveUpdate(board, thread, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A partial answer" } });
	await until(() => streamed.length > 0);
	assert.deepEqual(streamed, [{ interim: [], reply: "A partial answer" }]);
	await done;
	assert.deepEqual(reached, [turn]);
	assert.equal(turn.status, "stopped");
	assert.equal(thread.turns[0].reply, "A partial answer");
	assert.match(thread.turns[0].error, /agy ACP exited/);
	assert.equal(board.activity.find(row => row.kind === "thinking").thinking, "A thought");
	assert.equal(frames().filter(frame => frame.method === "session/prompt").length, 1);
});

test("ACP changes live capabilities and defers config while a turn is running", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_DELAY_MS: "200" });
	const first = ask();
	await until(() => frames().some(frame => frame.method === "session/prompt"));
	liveUpdate(board, thread, {
		sessionUpdate: "usage_update", used: 13, size: 100,
		_meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } } },
	});
	assert.equal(thread.stats.total, 13);
	const options = threadLiveOptions(thread)!.map(option => option.id === "thought_level"
		? { ...option, options: option.options.filter(choice => choice.value === "high" || choice.value === "xhigh") } : option);
	liveUpdate(board, thread, { sessionUpdate: "config_option_update", configOptions: options });
	assert.deepEqual(cardFor(thread).capabilities.thinkingLevels, ["high", "xhigh"]);
	assert.deepEqual(await applyRuntimeConfig(board, thread, { thinking: "high" }), { applied: false, pendingNextTurn: true });
	await first.done;
	assert.equal(thread.stats.total, 13);
	assert.equal(frames().filter(frame => frame.params.value === "high").length, 0);
	await ask("Next question").done;
	assert.equal(thread.thinking, "high");
	assert.deepEqual(frames().slice(-2).map(frame => [frame.method, frame.params.value]), [["session/set_config_option", "high"], ["session/prompt", undefined]]);
	assert.equal(thread.stats.total, 26);
});

for (const deferred of [false, true]) {
	test(`ACP keeps the last working settings when a ${deferred ? "deferred" : "live idle"} change is rejected`, { timeout: 5000 }, async t => {
		const { board, thread, frames, ask } = fixture(t, { AGY_STUB_DELAY_MS: "150" });
		thread.thinking = "high";
		const first = ask();
		await until(() => frames().some(frame => frame.method === "session/prompt"));
		if (!deferred) await first.done;
		const child = board.children.get(thread.id);
		const write = child.stdin.write.bind(child.stdin);
		let rejected = 0;
		t.mock.method(child.stdin, "write", (chunk: string, callback: (error?: Error) => void) => {
			const frame = JSON.parse(String(chunk));
			if (frame.method !== "session/set_config_option" || frame.params.value !== "xhigh") return write(chunk, callback);
			rejected++;
			queueMicrotask(() => {
				callback();
				child.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "xhigh refused" } })}\n`));
			});
			return true;
		});
		const change = applyRuntimeConfig(board, thread, { thinking: "xhigh" });
		if (deferred) assert.deepEqual(await change, { applied: false, pendingNextTurn: true });
		else await assert.rejects(change, /xhigh refused/);
		assert.equal(cardFor(thread, board).thinking, "high");
		await first.done;
		for (const text of ["Second question", "Third question"]) {
			const next = ask(text);
			await next.done;
			assert.equal(next.turn.status, "answered");
		}
		assert.equal(thread.thinking, "high");
		assert.equal(rejected, 1);
		await until(() => !board.saveTimer);
		assert.equal(JSON.parse(readFileSync(boardFile(board), "utf8")).threads[0].thinking, "high");
	});
}

test("both card shapes report the same harness lock as the write route during ACP startup", async t => {
	const { board, thread, frames } = fixture(t, { AGY_STUB_MODE: "hang-initialize" });
	const note = { id: "note", type: "note", ownerThread: thread.id };
	const plainLocked = () => {
		const shown = plainCardFor(note, board);
		assert.ok("answersWith" in shown);
		return (shown.answersWith as PlainCardAnswersWith).harnessLocked;
	};
	assert.equal(cardFor(thread, board).harnessLocked, false);
	assert.equal(plainLocked(), false);
	ensureChild(board, thread);
	await until(() => frames().some(frame => frame.method === "initialize"));
	assert.equal(thread.sessionId, undefined);
	const request = Readable.from([Buffer.from(JSON.stringify({ cardId: thread.id, harness: "pi" }))]);
	const writeHead = t.mock.fn();
	await onModel(request, { writeHead, end() {} }, board);
	assert.equal(writeHead.mock.calls[0].arguments[0], 409);
	assert.equal(cardFor(thread, board).harnessLocked, true);
	assert.equal(plainLocked(), true);
});

test("closed rows include transcript capability before a client contacts the transcript route", async t => {
	const { board, thread } = fixture(t);
	thread.hidden = true;
	thread.closedAt = 2;
	board.threads.set("legacy-pi", { id: "legacy-pi", hidden: true, closedAt: 1, turns: [] });
	assert.deepEqual(closedCards(board).map(row => [row.harness, row.capabilities.transcript]), [["agy", false], ["pi", true]]);
});

test("ACP compaction releases queued input only after the raw prompt finishes", { timeout: 5000 }, async t => {
	const { board, thread, frames, ask } = fixture(t, { AGY_STUB_DELAY_MS: "100" });
	const compacting = compactThread(board, thread);
	const waiting = ask("After compaction");
	assert.equal(thread.queued.length, 1);
	assert.deepEqual(await compacting, { ok: true });
	await waiting.done;
	assert.equal(waiting.turn.status, "answered");
	assert.equal(thread.turns.length, 1);
	assert.deepEqual(frames().filter(frame => frame.method === "session/prompt").map(frame => frame.params.prompt[0].text), ["/compact", "After compaction"]);
});

test("ACP spawn reports its own usage and releases its child for collection", { timeout: 5000 }, async t => {
	const { board, thread, frames } = fixture(t);
	thread.parentThread = "parent";
	const result = await runSpawn(board, thread, "A delegated task", { timeoutMs: 2000 }, () => assert.fail("spawn timed out"));
	assert.equal(result.status, "done");
	assert.equal(result.output, "A stub reply 🌙.");
	assert.deepEqual(result.usage, { cost: 0, turns: 1, total: 13 });
	await until(() => !board.children.has(thread.id));
	assert.equal(frames().at(-1)?.method, "session/close");
	assert.equal(frames().some(frame => frame.method === "get_session_stats"), false);
});
