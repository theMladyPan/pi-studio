import assert from "node:assert/strict";
import { test } from "node:test";
import { addRow, patchRow } from "../server/bus.ts";
import { accumulateTurnUsage, handleChildLine, settleRows } from "../server/thought.ts";
import { MAX_ACTIVITY } from "../server/store.ts";

/**
 * One activity row as the tests hand it to the reader and read back: the fields the rail, the store and a
 * settle touch. Narrow on purpose, so a row missing its tool or holding a stringly duration fails to check.
 */
type ActivityRow = {
	id: string;
	kind: string;
	tool: string;
	status: string;
	startedAt: number;
	durationMs?: number;
	thread: { id: string; title: string };
};

/**
 * The smallest board the line reader will accept. It is a plain object on purpose: the reader is a
 * state machine over the child's JSON, and everything it touches is passed in.
 */
function fakeBoard() {
	return {
		id: "b1",
		name: "board",
		folder: "/tmp/board",
		children: new Map(),
		// Nothing to broadcast to, but the reader still walks the set.
		clients: new Set(),
		trees: [],
		cards: [],
		// The rows the reader settles, pushed onto by the tests that give it calls to settle.
		activity: [] as ActivityRow[],
		config: { model: "m", provider: "p", thinking: "off" },
	};
}

// A fake the tests poke at freely: they set fields on it and read back what the child's lines did, so
// its shape is whatever that particular test needs rather than one the reader has to keep in step.
function fakeThread(): any {
	return { id: "abcdef123456", title: "a thread", status: "running", turns: [], queued: [], folder: "/tmp/board" };
}

/**
 * Only the guard is tested here. Everything past it lands in `update`, `scheduleSave` and
 * `settleThoughts`, which reach the whole board; a fake for that would be testing the fake. Reaching
 * the rest means one board object built by the routes rather than by hand, which is the next step.
 */
test("a line that is not JSON is reported and dropped", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	// A child that writes half a line must not take the daemon down with it.
	assert.doesNotThrow(() => handleChildLine(board, thread, "this is not json"));
	assert.equal(thread.sessionId, undefined);
});

/** A child as the compaction branch touches it: a writable stdin and a record of what it was sent. */
function fakeChild(sent: any[]) {
	return {
		stdin: {
			writable: true,
			write: (frame: string) => sent.push(JSON.parse(frame)),
			end: () => sent.push({ type: "end" }),
		},
	};
}

const COMPACTED = JSON.stringify({ type: "response", command: "compact", success: true, data: { tokensBefore: 150000, estimatedTokensAfter: 32000 } });

test("a compaction on an idle thread reads the figures before the child goes", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "idle";
	const sent: any[] = [];
	board.children.set(thread.id, fakeChild(sent));
	handleChildLine(board, thread, COMPACTED);
	// The numbers the button shows are asked for again, and the child is closed once they arrive.
	assert.equal(thread.pendingClose, true);
	assert.equal(sent[0]?.type, "get_session_stats");
});

test("a compaction that lands during a run leaves that run's child alone", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	// A message typed while the summary was being written: the turn owns the child now.
	const sent: any[] = [];
	board.children.set(thread.id, fakeChild(sent));
	handleChildLine(board, thread, COMPACTED);
	assert.deepEqual(sent, [], "a live run's child was written to or closed by the compaction");
	assert.equal(thread.pendingClose, undefined);
});

/** The stats answer as pi really writes it, which is the shape the meter divides by. */
const STATS = (usage: unknown) =>
	JSON.stringify({ type: "response", command: "get_session_stats", success: true, data: { tokens: { input: 1, output: 1, total: 2 }, contextUsage: usage } });

test("the window pi reports is kept as the denominator of the meter", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "idle";
	board.children.set(thread.id, fakeChild([]));
	handleChildLine(board, thread, STATS({ tokens: 60000, contextWindow: 200000, percent: 30 }));
	assert.equal(thread.stats.context, 60000);
	assert.equal(thread.stats.contextMax, 200000);
	assert.equal(thread.stats.contextPercent, 30);
});

test("a context pi cannot measure yet keeps the estimate the compaction gave", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "idle";
	board.children.set(thread.id, fakeChild([]));
	// After a compaction pi reports null until an answer is measured, and the button that was just
	// pressed would otherwise go blank.
	handleChildLine(board, thread, COMPACTED.replace("32000", "32000"));
	handleChildLine(board, thread, STATS({ tokens: null, contextWindow: 200000, percent: null }));
	assert.equal(thread.stats.context, 32000);
	assert.equal(thread.stats.contextPercent, 16);
});

/** A finished assistant message as pi reports it, with the usage its own turn folds in. */
const TURN_END = (message: unknown) => JSON.stringify({ type: "turn_end", message });

/** A tab that records what the daemon broadcasts: `send` writes plain SSE framing to it. */
function fakeClient(frames: string[]) {
	return {
		writableEnded: false,
		destroyed: false,
		closed: false,
		write(frame: string) {
			frames.push(frame);
		},
	};
}

const USAGE = { input: 1000, output: 250, cacheRead: 500, cacheWrite: 50, totalTokens: 1800, cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.001, total: 0.032 } };

test("a finished turn folds its usage into the totals and the context, before the settle asks", () => {
	const thread = fakeThread();
	thread.stats = { input: 10, output: 5, cacheRead: 0, total: 15, cost: 0.001, messages: 3, tools: 1, contextMax: 200000 };
	assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason: "stop", usage: USAGE }), true);
	assert.equal(thread.stats.input, 1010);
	assert.equal(thread.stats.output, 255);
	assert.equal(thread.stats.cacheRead, 500);
	assert.equal(thread.stats.total, 1815);
	assert.ok(Math.abs(thread.stats.cost - 0.033) < 1e-9);
	assert.equal(thread.stats.context, 1800);
	assert.equal(thread.stats.contextPercent, 1);
	// The counts pi's session totals own are not a per-turn count, so a turn never moves them.
	assert.equal(thread.stats.messages, 3);
	assert.equal(thread.stats.tools, 1);
});

test("a turn with no window yet sets the context size and invents no percentage", () => {
	const thread = fakeThread();
	// totalTokens absent: the sum of the parts is the context pi would report.
	assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason: "toolUse", usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, cost: { total: 0.005 } } }), true);
	assert.equal(thread.stats.context, 160);
	assert.equal(thread.stats.contextMax, undefined);
	assert.equal(thread.stats.contextPercent, undefined);
});

test("the totals step by the sum of the parts, the context by pi's own total", () => {
	const thread = fakeThread();
	thread.stats = { input: 0, output: 0, cacheRead: 0, total: 0, cost: 0, messages: 0, tools: 0 };
	// totalTokens disagrees with the parts here: the session total pi computes at the settle is the
	// part sum, so only the context follows pi's `totalTokens`.
	assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason: "stop", usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 999, cost: { total: 0.005 } } }), true);
	assert.equal(thread.stats.total, 160);
	assert.equal(thread.stats.context, 999);
});

test("a turn pi reports nothing for leaves the totals exactly as they stand", () => {
	const thread = fakeThread();
	assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason: "stop" }), false);
	assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } }), false);
	assert.equal(thread.stats, undefined, "a zero usage must not create a zeroed figure");
});

test("an aborted or failed turn spent its tokens but says nothing about the context", () => {
	for (const stopReason of ["aborted", "error"]) {
		const thread = fakeThread();
		thread.stats = { input: 0, output: 0, cacheRead: 0, total: 0, cost: 0, messages: 0, tools: 0, context: 500, contextMax: 200000, contextPercent: 0 };
		assert.equal(accumulateTurnUsage(thread, { role: "assistant", stopReason, usage: USAGE }), true);
		assert.equal(thread.stats.input, 1000);
		assert.equal(thread.stats.total, 1800);
		assert.equal(thread.stats.context, 500);
	}
});

test("a tool-only turn steps the meter: the words are absent but the usage is not", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "running";
	// Not streaming: without the usage the turn alone would not be repainted at all.
	thread.turns = [{ text: "do it", status: "sent", mode: "queue", at: Date.now(), streaming: false }];
	handleChildLine(board, thread, TURN_END({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], usage: USAGE }));
	assert.equal(thread.stats.input, 1000);
	assert.equal(thread.stats.output, 250);
	assert.equal(thread.stats.context, 1800);
});

test("a text turn steps the meter on its way to the reply", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "running";
	thread.turns = [{ text: "hi", status: "sent", mode: "queue", at: Date.now(), streaming: true }];
	handleChildLine(board, thread, TURN_END({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hello" }], usage: USAGE }));
	assert.equal(thread.stats.input, 1000);
	assert.equal(thread.stats.context, 1800);
	assert.equal(thread.turns[0]?.status, "answered");
});

test("a tool-only turn with no live turn still steps the meter", () => {
	const board = fakeBoard();
	const frames: string[] = [];
	board.clients.add(fakeClient(frames));
	const thread = fakeThread();
	thread.status = "running";
	thread.turns = [];
	// Nobody named this turn and nobody is streaming into it: the meter is the only thing being said,
	// so the card has to be told about it in the broadcast itself.
	handleChildLine(board, thread, TURN_END({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], usage: USAGE }));
	assert.equal(thread.stats.input, 1000);
	assert.equal(thread.stats.context, 1800);
	assert.ok(frames.some((frame) => frame.includes('"type":"update"') && frame.includes("1000")), `the meter step was never broadcast: ${frames.join(" | ")}`);
});

test("a text turn answering a card with no live turn still steps that card's meter", () => {
	const board: any = fakeBoard();
	const frames: string[] = [];
	board.clients.add(fakeClient(frames));
	const thread = fakeThread();
	thread.status = "running";
	thread.answering = { cardId: "c1", turn: 0 };
	board.cards = new Map([["c1", { id: "c1", type: "note", title: "a note", at: 1, turns: [], markdown: "hi", ownerThread: thread.id }]]);
	board.threads = new Map([[thread.id, thread]]);
	handleChildLine(board, thread, TURN_END({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hello" }], usage: USAGE }));
	assert.equal(thread.stats.input, 1000);
	assert.equal(thread.stats.context, 1800);
	assert.ok(frames.some((frame) => frame.includes('"type":"update"') && frame.includes("1000")), `the answering card was never told: ${frames.join(" | ")}`);
});

test("the settle read replaces the per-turn totals instead of adding to them", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	thread.status = "idle";
	board.children.set(thread.id, fakeChild([]));
	thread.stats = { input: 1000, output: 250, cacheRead: 500, total: 1800, cost: 0.032, messages: 0, tools: 0, context: 1800 };
	// pi's session totals already include the turn folded in above, so adding would count it twice.
	handleChildLine(board, thread, STATS({ tokens: 1800, contextWindow: 200000, percent: 1 }));
	assert.equal(thread.stats.input, 1);
	assert.equal(thread.stats.output, 1);
	assert.equal(thread.stats.total, 2);
	assert.equal(thread.stats.context, 1800);
});

/**
 * The bug this covers: the rail said `activity 1` over a board where nothing was running, because a
 * call whose child was killed never sent its end line and its row kept a clock for ever.
 */
test("a thread that stops closes the calls it was in, and nobody else's", () => {
	const board = fakeBoard();
	const thread = fakeThread();
	const before = Date.now() - 5000;
	board.activity.push(
		{ id: "call-in-flight", kind: "tool", tool: "bash", status: "running", startedAt: before, thread: { id: thread.id, title: thread.title } },
		{ id: "call-done", kind: "tool", tool: "read", status: "ok", startedAt: before, durationMs: 12, thread: { id: thread.id, title: thread.title } },
		{ id: "other-thread-call", kind: "tool", tool: "bash", status: "running", startedAt: before, thread: { id: "another", title: "a busy neighbour" } },
	);
	settleRows(board, thread);
	const rows = new Map(board.activity.map((row) => [row.id, row] as const));
	const inFlight = rows.get("call-in-flight");
	assert.ok(inFlight, "the call that was running was dropped from the board");
	assert.equal(inFlight.status, "stopped");
	assert.ok(typeof inFlight.durationMs === "number" && inFlight.durationMs >= 4000);
	// A row that has already reported its own end is not touched, and neither is another thread's work.
	assert.equal(rows.get("call-done")?.status, "ok");
	assert.equal(rows.get("call-done")?.durationMs, 12);
	assert.equal(rows.get("other-thread-call")?.status, "running");
});


/**
 * The bug this covers: a `board_thread` row stayed `running` in the card it was spawned from for half an
 * hour after its child had answered. The row was the oldest one on the board when three children at once
 * filled the rail past its cap, so the cap dropped a row that was still being written — and the end that
 * would have settled it landed on a row the board no longer held.
 */
test("the activity cap drops what has ended, and never a row still being written", () => {
	const board = fakeBoard();
	const inFlight = {
		id: "spawn-in-flight",
		kind: "tool",
		tool: "board_thread",
		status: "running",
		startedAt: Date.now() - 300_000,
		thread: { id: "boss", title: "a boss" },
	};
	addRow(board, inFlight);
	// What three children do to the rail while the spawn that started them is still waiting.
	for (let at = 0; at < MAX_ACTIVITY + 20; at += 1) {
		addRow(board, {
			id: `row-${at}`,
			kind: "tool",
			tool: "bash",
			status: "ok",
			startedAt: Date.now(),
			durationMs: 1,
			thread: { id: "child", title: "a child" },
		});
	}
	assert.equal(board.activity.length, MAX_ACTIVITY);
	assert.ok(board.activity.includes(inFlight), "the running row was dropped while it was still in flight");
	// The end of that call still reaches its row, which is the whole point of keeping it.
	patchRow(board, "spawn-in-flight", { status: "ok", summary: "Child 0f55f4be done" });
	assert.equal(board.activity.find((row) => row.id === "spawn-in-flight")?.status, "ok");
	// Nothing left to drop but running rows: the cap still holds, and the oldest goes.
	const full = fakeBoard();
	for (let at = 0; at < MAX_ACTIVITY + 1; at += 1) {
		addRow(full, {
			id: `r${at}`,
			kind: "tool",
			tool: "bash",
			status: "running",
			startedAt: Date.now(),
			thread: { id: "child", title: "a child" },
		});
	}
	assert.equal(full.activity.length, MAX_ACTIVITY);
	assert.equal(full.activity[0]?.id, "r1");
	assert.equal(full.activity[MAX_ACTIVITY - 1]?.id, `r${MAX_ACTIVITY}`);
});
