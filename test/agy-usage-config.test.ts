import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Harness } from "../server/types.ts";
import { jsonRequest, scratchBoard, scratchRes, unschedule } from "../test-support/board.ts";

const root = mkdtempSync(join(tmpdir(), "studio-agy-usage-config-"));
const stub = fileURLToPath(new URL("../test-support/agy-stub.ts", import.meta.url));
process.env.PI_STUDIO_STATE = join(root, "state");
process.env.PI_STUDIO_AGENT_SCRATCH_ROOT = join(root, "scratch");
process.env.PI_STUDIO_AGY_BIN = stub;
after(() => rmSync(root, { recursive: true, force: true }));

const { closeThreadChild, prompt } = await import("../server/child/run.ts");
const { commandListForThread } = await import("../server/commands.ts");
const { onCommand } = await import("../server/routes/board/command.ts");
const { onConfig, onModel, onThinking } = await import("../server/routes/board/config.ts");
const { onDefaults } = await import("../server/routes/crossroads.ts");
const { onDuplicate, onKill, onStop, onThreadCollect } = await import("../server/routes/board/lifecycle.ts");
const { whenFinished } = await import("../server/waiters.ts");

async function route(handler: Function, board: ReturnType<typeof scratchBoard>, body: unknown) {
	const res = scratchRes();
	await handler(jsonRequest(body), res, board);
	return res;
}

function fixture() {
	const board = scratchBoard(mkdtempSync(join(root, "board-")));
	const thread = { id: "test-thread", harness: "agy" as Harness, provider: "agy", model: "fictional-spark", title: "Agy thread", status: "idle", turns: [] as any[], queued: [], at: 1 };
	board.threads.set(thread.id, thread);
	return { board, thread };
}

test("account quota uses the agy usage command, coalesces refreshes and retains a stale sample on failure", async t => {
	const { getAgyUsage } = await import("../server/child/agy-usage.ts");
	const wrapper = join(root, "quota-probe.mjs");
	const calls = join(root, "quota-calls");
	// Use the real stub response and remove optional fields on one bucket; the fixture always supplies both.
	writeFileSync(wrapper, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
const output = JSON.parse(execFileSync(${JSON.stringify(stub)}, args, { encoding: 'utf8' }));
const bucket = output.command.data.groups[0].buckets[1];
delete bucket.remaining_fraction;
delete bucket.reset_time;
console.log(JSON.stringify(output));
`, { mode: 0o755 });
	process.env.PI_STUDIO_AGY_BIN = wrapper;
	t.after(() => { process.env.PI_STUDIO_AGY_BIN = stub; });
	const read = () => readFileSync(calls, "utf8").trim().split("\n");
	const [first, concurrent] = await Promise.all([getAgyUsage(), getAgyUsage(true)]);
	assert.deepEqual(concurrent, first);
	assert.equal(first.stale, false);
	assert.equal(typeof first.sampledAt, "number");
	assert.equal(first.windows.length, 4);
	assert.deepEqual(first.windows.slice(0, 2), [
		{ group: "Fictional Models", id: "fictional-weekly", label: "weekly", window: "weekly", remainingPercent: 75, resetsAt: "2035-01-02T03:04:05Z" },
		{ group: "Fictional Models", id: "fictional-5h", label: "5h", window: "5h" },
	]);
	assert.deepEqual(await getAgyUsage(), first);
	assert.deepEqual(read(), ["usage --json"]);
	assert.equal((await getAgyUsage(true)).stale, false);
	assert.deepEqual(read(), ["usage --json", "usage --json"]);
	process.env.PI_STUDIO_AGY_BIN = join(root, "missing-agy");
	const stale = await getAgyUsage(true);
	assert.equal(stale.stale, true);
	assert.match(stale.trouble ?? "", /agy binary not found/i);
	assert.deepEqual(stale.windows, first.windows);
});

test("locked and starting threads refuse harness changes", async t => {
	const { board, thread } = fixture();
	t.after(() => unschedule(board));
	const toPi = { cardId: thread.id, harness: "pi", provider: "example", model: "example-model" };
	Object.assign(thread, { harnessLocked: true });
	const locked = await route(onModel, board, toPi);
	assert.equal(locked.status, 409);
	assert.match(locked.body, /harness.*locked/i);
	Object.assign(thread, { harnessLocked: false, status: "running" });
	const starting = await route(onModel, board, toPi);
	assert.equal(starting.status, 409);
	assert.match(starting.body, /harness.*locked/i);
	assert.equal(thread.harness, "agy");
});

test("a thread can lock while the agy catalogue is reading", { timeout: 8000 }, async t => {
	const { board, thread } = fixture();
	Object.assign(thread, { harness: "pi", provider: "example", model: "example-model" });
	const marker = join(board.folder, "probe-started");
	const release = join(board.folder, "probe-released");
	const wrapper = join(board.folder, "delayed-agy.mjs");
	writeFileSync(wrapper, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
writeFileSync(${JSON.stringify(marker)}, '');
while (!existsSync(${JSON.stringify(release)})) await delay(5);
await import(${JSON.stringify(new URL("../test-support/agy-stub.ts", import.meta.url).href)});
`, { mode: 0o755 });
	process.env.PI_STUDIO_AGY_BIN = wrapper;
	t.after(() => {
		writeFileSync(release, "");
		process.env.PI_STUDIO_AGY_BIN = stub;
		unschedule(board);
	});
	const switching = route(onModel, board, { cardId: thread.id, harness: "agy", provider: "agy", model: "fictional-moon" });
	for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(5);
	assert.ok(existsSync(marker), "the catalogue subprocess did not start");
	thread.status = "running";
	writeFileSync(release, "");
	const result = await switching;
	assert.equal(result.status, 409);
	assert.match(result.body, /harness.*locked/i);
	assert.equal(thread.harness, "pi");
});

test("thread, board and Home settings validate and switch agy model and harness together", async t => {
	const { board, thread } = fixture();
	t.after(() => unschedule(board));
	Object.assign(thread, { harness: "pi", provider: "example", model: "example-model", thinking: "max" });
	const assignment = { harness: "agy", provider: "agy", model: "fictional-moon" };
	const invalid = await route(onModel, board, { cardId: thread.id, ...assignment, model: "fictional-missing" });
	assert.equal(invalid.status, 409);
	assert.equal(thread.harness, "pi");
	const updated = await route(onModel, board, { cardId: thread.id, ...assignment });
	assert.equal(updated.status, 200, updated.body);
	const { card } = JSON.parse(updated.body);
	assert.deepEqual([card.harness, card.provider, card.model, card.thinking], ["agy", "agy", "fictional-moon", undefined]);
	const settings = await route(onModel, board, { ...assignment, thinking: "xhigh" });
	assert.equal(settings.status, 200, settings.body);
	assert.equal(JSON.parse(settings.body).config.harness, "agy");
	assert.equal(JSON.parse(settings.body).config.thinking, "xhigh");
	const defaults = await route(onDefaults, board, assignment);
	assert.equal(defaults.status, 200, defaults.body);
	assert.equal(JSON.parse(defaults.body).defaults.model, "fictional-moon");
	const unassigned = await route(onConfig, board, { harness: "pi" });
	assert.equal(unassigned.status, 200, unassigned.body);
	assert.equal(JSON.parse(unassigned.body).config.model, undefined);
});

test("listing and refreshing agy quota need no thread session or worktree", async t => {
	const { board, thread } = fixture();
	t.after(() => unschedule(board));
	const { commands } = await commandListForThread(board, thread, true);
	assert.deepEqual(commands.map(one => one.name), ["compact", "usage"]);
	const asked = (name: string) => route(onCommand, board, { cardId: thread.id, name });
	assert.equal((await asked("/reload")).status, 409);
	assert.equal((await asked("/unknown")).status, 409);
	assert.equal((await asked("/compact")).status, 409);
	const refreshed = await asked("/usage");
	assert.equal(refreshed.status, 200, refreshed.body);
	assert.match(JSON.parse(refreshed.body).text, /75% remaining/);
	assert.equal(board.children.size, 0);
	assert.equal(board.trees.length, 0);
	assert.equal(thread.turns.length, 0);
});

test("an agy model and thinking change reach the idle session and defer during a turn", { timeout: 8000 }, async t => {
	const { board, thread } = fixture();
	const log = join(board.folder, "acp.jsonl");
	process.env.AGY_STUB_LOG_FILE = log;
	process.env.AGY_STUB_DELAY_MS = "400";
	process.env.AGY_STUB_FAIL_RESUME = "-32601";
	process.env.AGY_STUB_REPLAY = "1";
	Object.assign(thread, { sessionId: "stub-session", harnessLocked: true });
	t.after(async () => {
		await closeThreadChild(board, thread);
		unschedule(board);
		delete process.env.AGY_STUB_LOG_FILE;
		delete process.env.AGY_STUB_DELAY_MS;
		delete process.env.AGY_STUB_FAIL_RESUME;
		delete process.env.AGY_STUB_REPLAY;
	});
	const ask = () => {
		thread.turns.push({ text: "hello", status: "queued", at: 2 });
		const done = whenFinished(thread);
		prompt(board, thread, "hello");
		return done;
	};
	const frames = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
	await ask();
	const model = await route(onModel, board, { cardId: thread.id, harness: "agy", provider: "agy", model: "fictional-moon" });
	assert.equal(model.status, 200, model.body);
	assert.equal(JSON.parse(model.body).card.model, "fictional-moon");
	assert.equal(frames().at(-1).params.value, "fictional-moon");
	const thinking = await route(onThinking, board, { cardId: thread.id, level: "xhigh" });
	assert.equal(thinking.status, 200, thinking.body);
	assert.equal(frames().at(-1).params.value, "xhigh");
	const done = ask();
	for (let i = 0; i < 100 && frames().filter(frame => frame.method === "session/prompt").length < 2; i++) await delay(5);
	assert.equal(frames().at(-1).method, "session/prompt");
	const pending = await route(onThinking, board, { cardId: thread.id, level: "high" });
	assert.equal(pending.status, 200, pending.body);
	assert.equal(JSON.parse(pending.body).pendingNextTurn, true);
	assert.equal(frames().at(-1).method, "session/prompt");
	const stopped = await route(onStop, board, { cardId: thread.id });
	assert.equal(stopped.status, 200, stopped.body);
	await done;
	assert.ok(frames().some(frame => frame.method === "session/cancel"));
	const compacted = await route(onCommand, board, { cardId: thread.id, name: "/compact" });
	assert.equal(compacted.status, 200, compacted.body);
	assert.equal(frames().filter(frame => frame.method === "session/prompt").at(-1).params.prompt[0].text, "/compact");
	const { commands } = await commandListForThread(board, thread);
	assert.ok(commands.some(one => one.name === "fictional_command"));
	const raw = await route(onCommand, board, { cardId: thread.id, name: "/fictional_command", args: "example" });
	assert.equal(raw.status, 200, raw.body);
	assert.equal(frames().filter(frame => frame.method === "session/prompt").at(-1).params.prompt[0].text, "/fictional_command example");
	const killed = await route(onKill, board, { cardId: thread.id });
	assert.equal(killed.status, 200, killed.body);
	assert.equal(frames().at(-1).method, "session/close");
	assert.equal(board.children.size, 0);
});

test("agy conversation duplication is refused and its artifact cards can still be duplicated", async t => {
	const { board, thread } = fixture();
	t.after(() => unschedule(board));
	const conversation = await route(onDuplicate, board, { cardId: thread.id });
	assert.equal(conversation.status, 409);
	assert.match(conversation.body, /cannot duplicate.*agy/i);
	board.cards.set("note", { id: "note", type: "note", title: "Example", markdown: "Useful note", ownerThread: thread.id });
	const artifact = await route(onDuplicate, board, { cardId: "note" });
	assert.equal(artifact.status, 200, artifact.body);
	assert.equal(JSON.parse(artifact.body).card.markdown, "Useful note");
});

test("collect removes the agy thread and reports that provider session data remains", async t => {
	const { board, thread } = fixture();
	t.after(() => unschedule(board));
	const parent = { id: "parent", status: "idle", turns: [], title: "Parent", at: 2 };
	board.threads.set(parent.id, parent);
	Object.assign(thread, { collectParent: parent.id, hidden: true, closedAt: 1, sessionId: "agy-session" });
	const res = scratchRes();
	await onThreadCollect(jsonRequest({ childId: thread.id }) as any, res as any, board, { human: false, thread: parent });
	assert.equal(res.status, 200, res.body);
	assert.match(JSON.parse(res.body).removed[0].note, /agy retains provider-managed session data/);
	assert.equal(board.threads.has(thread.id), false);
});
