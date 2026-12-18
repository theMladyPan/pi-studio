import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { dropFailedTimelineEntry, streamTick } from "../server/child/run.ts";
import { threadError } from "../server/cards.ts";
import { handleChildLine } from "../server/thought.ts";
import { messageOnBoard } from "../server/routes/board/message.ts";
import { restoredTurns, savedTurn } from "../server/store.ts";

/**
 * The ordered timeline on a turn: assistant messages and joined steers in arrival order.
 *
 * The legacy fields (`reply`, `interim`, `steers`) keep what existing callers read. The timeline
 * is the only place the interleaving survives: a steer that arrives between two assistant
 * messages must be drawn between them, during the live stream and after a save/reload, and a
 * completed non-tool message that a later message supersedes in `reply` must stay on the
 * timeline in its place.
 */

function fakeBoard(): any {
	return {
		id: "b1",
		name: "board",
		folder: "/tmp/board-that-does-not-exist-pi-studio-order",
		children: new Map(),
		cards: new Map(),
		threads: new Map(),
		clients: new Set(),
		trees: [],
		activity: [],
		cardLinks: [],
		config: { model: "m", provider: "p", thinking: "off" },
		saveTimer: null,
	};
}

function fakeThread(turn: any): any {
	return {
		id: "t-order",
		title: "a thread",
		status: "running",
		provider: "p",
		model: "m",
		at: 1_700_000_000_000,
		turns: [turn],
		queued: [],
		answering: { turn: 0 },
		opening: "",
		folder: "/tmp/board-that-does-not-exist-pi-studio-order",
		streamInterim: [],
		streamLast: "",
		streamParts: new Map(),
	};
}

function freshTurn(): any {
	return { text: "the question", status: "sent", mode: "queue", at: 1_700_000_000_000, streaming: true };
}

const line = (event: unknown) => JSON.stringify(event);
const messageStart = () => line({ type: "message_start", message: { role: "assistant" } });
const textDelta = (delta: string, contentIndex = 0) =>
	line({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex, delta } });
const turnEnd = (content: unknown[], stopReason = "stop", extra: Record<string, unknown> = {}) =>
	line({ type: "turn_end", message: { role: "assistant", stopReason, content, ...extra } });
const failedTurnEnd = (text: string) =>
	turnEnd([{ type: "text", text }], "error", { errorMessage: "529 overloaded" });
const autoRetryStart = (attempt = 1) =>
	line({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
const autoRetryEnd = (success: boolean, attempt = 1) =>
	line({ type: "auto_retry_end", success, attempt, ...(success ? {} : { finalError: "529 overloaded" }) });

test("a steer between two assistant messages lands between them, live and at turn_end", async () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	const sent: any[] = [];
	board.children.set(thread.id, {
		stdin: { writable: true, write: (frame: string) => sent.push(JSON.parse(frame)), end: () => {} },
	});

	// The first assistant message starts streaming; its timeline entry exists before the
	// throttled flush (100ms) would have painted it.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("first "));
	assert.deepEqual(turn.timeline, [{ kind: "assistant", text: "first " }], "no timeline entry before the first tick");

	// The steer joins the live run through the message route, at arrival.
	const steered = await messageOnBoard(board, { cardId: thread.id, text: "steer words", mode: "steer" });
	assert.equal(steered.turn, 0);
	assert.equal(turn.steers?.[0]?.text, "steer words", "the legacy steers field was lost");
	assert.equal(turn.timeline?.length, 2);
	assert.equal(turn.timeline[0]?.kind, "assistant");
	assert.equal(turn.timeline[1]?.kind, "steer");
	assert.equal(turn.timeline[1]?.text, "steer words");
	assert.equal(typeof turn.timeline[1]?.at, "number");

	// The same assistant message keeps growing in its own entry; the steer stays after it.
	handleChildLine(board, thread, textDelta("message"));
	assert.equal(turn.timeline.length, 2, "a delta added a second entry for one message");
	assert.equal(turn.timeline[0]?.text, "first message");

	// The authoritative turn_end text replaces the streamed text in place (one entry per
	// message), and a tool-calling message is marked interim.
	handleChildLine(
		board,
		thread,
		turnEnd(
			[
				{ type: "text", text: "first message." },
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
			],
			"toolUse",
		),
	);
	assert.deepEqual(turn.timeline[0], { kind: "assistant", text: "first message.", interim: true });
	assert.equal(turn.timeline.length, 2);
	assert.deepEqual(turn.interim, ["first message."], "the legacy interim field changed");

	// A second assistant message appends after the steer, and the final legacy reply is
	// only this message while the timeline keeps both in order.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("final "));
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "final answer" }]));
	assert.deepEqual(
		turn.timeline.map((entry: any) => [entry.kind, entry.text]),
		[
			["assistant", "first message."],
			["steer", "steer words"],
			["assistant", "final answer"],
		],
	);
	assert.equal(turn.timeline[2]?.interim, undefined, "a final message reads as interim");
	assert.equal(turn.reply, "final answer", "the legacy reply field changed");

	// A third, also final, message: `reply` moves on to it, the timeline keeps the
	// completed final message before it instead of dropping it.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("second final"));
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "second final" }]));
	assert.deepEqual(
		turn.timeline.map((entry: any) => entry.text),
		["first message.", "steer words", "final answer", "second final"],
	);
	assert.equal(turn.reply, "second final");
});

test("turn_end alone creates the entry, and a tool-only message creates none", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);

	// No deltas at all: the authoritative text still reaches the timeline.
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "authoritative" }]));
	assert.deepEqual(turn.timeline, [{ kind: "assistant", text: "authoritative" }]);

	const quietTurn = freshTurn();
	const quietThread = fakeThread(quietTurn);
	quietThread.id = "t-quiet";
	board.threads.set(quietThread.id, quietThread);
	handleChildLine(board, quietThread, turnEnd([{ type: "toolCall", id: "c9", name: "read", arguments: {} }], "toolUse"));
	assert.ok(!quietTurn.timeline?.length, "a tool-only message left a blank timeline entry");
});

test("the throttled flush carries the timeline without clearing it", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("hi"));
	streamTick(board, thread);
	assert.equal(turn.reply, "hi", "the legacy reply was not painted by the flush");
	assert.deepEqual(turn.timeline, [{ kind: "assistant", text: "hi" }]);
});

test("a retryable failed attempt is dropped from the timeline, earlier entries stay", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	// An earlier message that called a tool, then a failed attempt with partial text.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("earlier"));
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "earlier" }, { type: "toolCall", id: "c1", name: "read", arguments: {} }], "toolUse"));
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("broken half"));
	handleChildLine(board, thread, failedTurnEnd("broken half"));
	assert.equal(turn.reply, "broken half", "the failed text was not retained as the reply");
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["earlier", "broken half"]);
	// The drop the retry path makes when it schedules the resend: the failed attempt's own
	// entry and its retained reply go, so the retry's answer is not drawn twice and the turn
	// does not fall back to the failed words once the timeline is empty. The failure's error
	// is not the entry's business and stays.
	dropFailedTimelineEntry(thread, turn);
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["earlier"]);
	assert.equal(turn.reply, "", "the failed reply survived the drop and would read as the answer");
	assert.ok(String(turn.error).includes("529"), "dropping the entry discarded the failure");
});

test("a textless failure after a final answer keeps that answer on a drop", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	// A successful final message first, retained as the reply.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("final answer"));
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "final answer" }]));
	assert.equal(turn.reply, "final answer");
	// A tool-only failure: no text, so no failed entry is tracked and nothing may be dropped.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, turnEnd([{ type: "toolCall", id: "c2", name: "read", arguments: {} }], "error", { errorMessage: "529 overloaded" }));
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["final answer"], "a textless failure left no entry of its own");
	dropFailedTimelineEntry(thread, turn);
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["final answer"], "a textless failure dropped an earlier answer");
	assert.equal(turn.reply, "final answer", "a textless failure cleared the earlier answer");
});

test("a late delta after the thread died writes nothing", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("live"));
	threadError(board, thread, "child died");
	assert.equal(thread.answering, null);
	// A queued prompt behind the dead run is what a late delta would fall back to.
	const queued = freshTurn();
	queued.status = "queued";
	queued.streaming = false;
	thread.turns.push(queued);
	const before = [...(thread.streamParts?.values() ?? [])];
	handleChildLine(board, thread, textDelta("late words"));
	assert.equal(queued.timeline, undefined, "late text landed on the queued turn");
	assert.deepEqual([...(thread.streamParts?.values() ?? [])], before, "late text joined the stream");
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["live"]);
});

test("pi's own auto-retry drops the failed entry when it begins, and keeps a terminal failure", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	// The first attempt fails with partial text, then pi retries inside the same run.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("broken half"));
	handleChildLine(board, thread, failedTurnEnd("broken half"));
	handleChildLine(board, thread, autoRetryStart(1));
	assert.deepEqual(turn.timeline, [], "the failed entry survived until the recovery");
	assert.equal(turn.reply, "", "the failed reply survived until the recovery");
	assert.ok(String(turn.error).includes("529"), "the retry discarded the failure's reason");
	// The recovery answers; only it remains, in the failed entry's place.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("recovered"));
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "recovered" }]));
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["recovered"]);
	// A second failure that no retry follows is terminal: its entry and its error stay.
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("broken again"));
	handleChildLine(board, thread, failedTurnEnd("broken again"));
	handleChildLine(board, thread, autoRetryEnd(false, 1));
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["recovered", "broken again"], "a terminal failure's entry was discarded");
	assert.equal(turn.reply, "broken again");
	assert.ok(String(turn.error).includes("529"), "a terminal failure lost its reason");
});

test("the timeline survives a save and a reload, thumbnails only, and legacy turns stay legacy", () => {
	const now = 1_700_000_000_000;
	const turn = {
		text: "the question",
		status: "answered",
		mode: "queue",
		at: now,
		reply: "final answer",
		interim: ["first message."],
		steers: [{ text: "steer words", at: now + 1, images: [{ thumb: "data:image/png;base64,AA==", mimeType: "image/png" }] }],
		timeline: [
			{ kind: "assistant", text: "first message.", interim: true },
			{
				kind: "steer",
				text: "steer words",
				at: now + 1,
				images: [{ thumb: "data:image/png;base64,AA==", mimeType: "image/png", data: "BYTES-THAT-MUST-NOT-BE-SAVED" }],
			},
			{ kind: "assistant", text: "final answer" },
			{ kind: "assistant", text: "   " },
			{ kind: "mystery", text: "dropped" },
		],
	};
	const saved = savedTurn(turn as any);
	assert.equal(JSON.stringify(saved).includes("BYTES-THAT-MUST-NOT-BE-SAVED"), false, "steer bytes reached the board file");
	assert.deepEqual(saved.timeline, [
		{ kind: "assistant", text: "first message.", interim: true },
		{ kind: "steer", text: "steer words", at: now + 1, images: [{ thumb: "data:image/png;base64,AA==", mimeType: "image/png" }] },
		{ kind: "assistant", text: "final answer" },
	]);
	const [restored] = restoredTurns([saved]);
	assert.deepEqual(restored.timeline, saved.timeline);
	assert.equal(restored.reply, "final answer");
	assert.deepEqual(restored.interim, ["first message."]);
	assert.equal(restored.steers?.[0]?.text, "steer words");

	// A turn written before the timeline existed reloads with no timeline invented for
	// it: its order was never recorded, so nothing is fabricated now.
	const legacy = restoredTurns([{ text: "old", status: "answered", mode: "queue", at: now, reply: "an answer", interim: ["a note"] }])[0];
	assert.equal(legacy.timeline, undefined);
	assert.equal(savedTurn(legacy as any).timeline, undefined);
});

// ------------------------------------------------------------------ the client

const BOARD = new URL("../public/client/board.js", import.meta.url);

class Element {
	children: Element[] = [];
	dataset: Record<string, string> = {};
	listeners: Record<string, unknown> = {};
	#text = "";
	tag: string;
	className = "";
	title = "";
	parent: Element | null = null;
	offsetHeight = 0;
	scrollHeight = 0;
	scrollTop = 0;
	clientHeight = 0;
	style: Record<string, string> = {};
	constructor(tag: string) {
		this.tag = tag;
	}
	get childElementCount(): number {
		return this.children.length;
	}
	replaceWith(node: Element) {
		const at = this.parent ? this.parent.children.indexOf(this) : -1;
		if (!this.parent || at < 0) return;
		this.parent.children[at] = node;
		node.parent = this.parent;
		this.parent = null;
	}
	remove() {
		if (!this.parent) return;
		const at = this.parent.children.indexOf(this);
		if (at >= 0) this.parent.children.splice(at, 1);
		this.parent = null;
	}
	focus() {}
	setSelectionRange(_start: number, _end: number) {}
	get classList() {
		const classes = new Set(this.className.split(/\s+/).filter(Boolean));
		return {
			add: (...names: string[]) => classes.forEach((name) => classes.add(name)),
			remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
			contains: (name: string) => classes.has(name),
		};
	}
	set classList(_value: unknown) {}
	get lastElementChild(): Element | null {
		return this.children[this.children.length - 1] ?? null;
	}
	get tagName(): string {
		return this.tag.toUpperCase();
	}
	appendChild(child: Element) {
		child.parent = this;
		this.children.push(child);
		return child;
	}
	append(...children: Element[]) {
		for (const child of children) {
			child.parent = this;
			this.children.push(child);
		}
	}
	replaceChildren(...children: Element[]) {
		for (const child of this.children) child.parent = null;
		for (const child of children) child.parent = this;
		this.children = [...children];
	}
	addEventListener(event: string, handler: unknown) {
		this.listeners[event] = handler;
	}
	setAttribute(_name: string, _value: string) {}
	set textContent(text: string) {
		for (const child of this.children) child.parent = null;
		this.children = [];
		this.#text = text;
	}
	get textContent(): string {
		return this.#text + this.children.map((child) => child.textContent).join("");
	}
	querySelector(selector: string): Element | null {
		const wanted = selector.replace(/^\./, "");
		for (const child of this.children) {
			if (child.className.split(/\s+/).includes(wanted)) return child;
			const found = child.querySelector(selector);
			if (found) return found;
		}
		return null;
	}
}

function loadClient() {
	const source = readFileSync(BOARD, "utf8");
	const start = source.indexOf("function paintInterim(");
	const end = source.indexOf("function stickyBody(");
	const changedStart = source.indexOf("function cardChanged(");
	const changedEnd = source.indexOf("function markUpdated(");
	assert.ok(start >= 0 && end > start, "the turn paint block is marked off in public/client/board.js");
	assert.ok(changedStart >= 0 && changedEnd > changedStart, "cardChanged is marked off in public/client/board.js");
	const block = `${source.slice(start, end)}\n${source.slice(changedStart, changedEnd)}`;
	const el = (tag: string, cls?: string) => {
		const node = new Element(tag);
		if (cls) node.className = cls;
		return node;
	};
	const renderMarkdown = (text: string) => {
		const body = new Element("div");
		const paragraph = new Element("p");
		paragraph.textContent = text;
		body.appendChild(paragraph);
		return body;
	};
	const documentStub = { createElement: (tag: string) => new Element(tag) };
	const mobileOn = () => false;
	const requestAnimationFrame = (fn: () => void) => {
		fn();
		return 1;
	};
	const cancelAnimationFrame = (_frame?: number) => {};
	class ResizeObserverStub {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const core = new Function(
		"el",
		"renderMarkdown",
		"document",
		"mobileOn",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"ResizeObserver",
		`${block}\nreturn { turnNode, paintAnswer, turnShape, paintThread, cardChanged };`,
	)(
		el,
		renderMarkdown,
		documentStub,
		mobileOn,
		requestAnimationFrame,
		cancelAnimationFrame,
		ResizeObserverStub,
	) as {
		turnNode: (entry: any, turn: any, index: number) => Element;
		paintAnswer: (wrap: Element, turn: any) => void;
		turnShape: (turn: any) => string;
		paintThread: (entry: any, data: any) => void;
		cardChanged: (before: any, after: any) => boolean;
	};
	return core;
}

test("the client draws timeline entries in order, and legacy turns as before", () => {
	const { turnNode } = loadClient();
	const entry = { id: "t-order" };

	const timelineTurn = {
		text: "the question",
		status: "answered",
		mode: "queue",
		streaming: false,
		timeline: [
			{ kind: "assistant", text: "first message.", interim: true },
			{ kind: "steer", text: "steer words", at: 1 },
			{ kind: "assistant", text: "final answer" },
		],
	};
	const wrap = turnNode(entry, timelineTurn, 0);
	const timeline = wrap.querySelector(".turn-timeline");
	assert.ok(timeline, "a timeline turn drew no timeline container");
	assert.deepEqual(
		(timeline?.children ?? []).map((child) => [child.className, child.textContent]),
		[
			["turn-note note-body", "first message."],
			["turn-steer", "steer words"],
			["turn-a note-body", "final answer"],
		],
	);

	const legacyTurn = {
		text: "the question",
		status: "answered",
		mode: "queue",
		streaming: false,
		interim: ["a note"],
		steers: [{ text: "steer words", at: 1 }],
		reply: "an answer",
	};
	const legacy = turnNode(entry, legacyTurn, 0);
	assert.equal(legacy.querySelector(".turn-timeline"), null, "a legacy turn drew a timeline");
	assert.deepEqual(
		legacy.children.map((child) => child.className),
		["turn-q", "turn-interim", "turn-steer", "turn-a note-body"],
		"the legacy turn's drawing changed",
	);
});

test("quiet message states: sent, answered and steer draw no label, stopped keeps its reason", () => {
	const { turnNode } = loadClient();
	const entry = { id: "t-order" };
	const draw = (turn: any) => turnNode(entry, turn, 0);

	const sent = draw({ text: "a question", status: "sent", mode: "queue", streaming: true, reply: "hel" });
	assert.equal(sent.querySelector(".turn-status"), null, "a sent turn drew a status row");
	assert.ok(!sent.textContent.includes("sent to the agent"), "a sent turn still said sent to the agent");

	const steered = draw({ text: "a question", status: "sent", mode: "steer", streaming: true, reply: "hel" });
	assert.equal(steered.querySelector(".turn-status"), null, "a steered turn drew a status row");
	assert.ok(!steered.textContent.includes("steered into the run"), "a steered turn still said steered into the run");

	const answered = draw({ text: "a question", status: "answered", mode: "queue", streaming: false, reply: "an answer" });
	assert.equal(answered.querySelector(".turn-status"), null, "an answered turn drew a status row");
	assert.ok(!answered.textContent.includes("answered"), "an answered turn still said answered");

	const timeline = draw({
		text: "a question",
		status: "answered",
		mode: "queue",
		streaming: false,
		timeline: [{ kind: "steer", text: "steer words", at: 1 }],
	});
	assert.equal(timeline.querySelector(".turn-steer-label"), null, "a steer entry drew its label");
	assert.equal(timeline.querySelector(".turn-steer")?.textContent, "steer words");

	const queued = draw({ text: "queued words", status: "queued", mode: "queue", streaming: false });
	const queuedStatus = queued.querySelector(".turn-status");
	assert.ok(queuedStatus, "a queued turn drew no status row for its controls");
	assert.equal(queued.querySelector(".turn-label"), null, "a queued turn drew waiting copy");
	assert.deepEqual(queuedStatus.children.map((child) => child.className), ["turn-acts"], "the queued row holds more than its controls");
	assert.deepEqual(queuedStatus.children[0].children.map((child) => child.textContent), ["steer", "edit", "\u00d7"], "the queued controls changed");
	assert.ok(!queued.textContent.includes("waits for the run"), "a queued turn still said it waits for the run");

	const stopped = draw({ text: "a question", status: "stopped", mode: "queue", streaming: false, error: "boom" });
	const stoppedStatus = stopped.querySelector(".turn-status");
	assert.ok(stoppedStatus, "a stopped turn drew no status row");
	assert.equal(stoppedStatus.textContent, "stopped \u00b7 boom", "a stopped turn lost its reason");
	assert.equal(stoppedStatus.title, "boom");

	const stoppedBare = draw({ text: "a question", status: "stopped", mode: "queue", streaming: false });
	assert.equal(stoppedBare.querySelector(".turn-status")?.textContent, "stopped");
});

test("a provider retry error stays visible on a sent turn, without a generic label", () => {
	const { turnNode } = loadClient();
	const entry = { id: "t-order" };
	const draw = (turn: any) => turnNode(entry, turn, 0);
	// server/child/run.ts retryRun puts this on a `sent` turn while the run is still going.
	const retryError = "provider error \u2014 sending the message again (1 of 3)";
	const retry = draw({ text: "a question", status: "sent", mode: "queue", streaming: true, reply: "hel", error: retryError });
	const retryStatus = retry.querySelector(".turn-status");
	assert.ok(retryStatus, "a sent turn with a retry error drew no status row");
	assert.equal(retryStatus.textContent, retryError, "a retry error was not shown on its own");
	assert.equal(retryStatus.title, retryError, "a retry error lost its tooltip");
	for (const generic of ["sent to the agent", "steered into the run", "answered", "stopped", "waits for the run"]) {
		assert.ok(!retry.textContent.includes(generic), `the retry turn invented the label ${generic}`);
	}
	// Any other error-bearing turn keeps its error too, not only a stopped one.
	const answered = draw({ text: "a question", status: "answered", mode: "queue", streaming: false, reply: "an answer", error: "boom" });
	assert.equal(answered.querySelector(".turn-status")?.textContent, "boom", "an answered turn with an error drew no error");
	assert.equal(answered.querySelector(".turn-status")?.title, "boom");
	// A queued turn keeps its controls and adds the error beside them.
	const queued = draw({ text: "queued words", status: "queued", mode: "queue", streaming: false, error: retryError });
	const queuedStatus = queued.querySelector(".turn-status");
	assert.ok(queuedStatus, "a queued turn with an error drew no status row");
	assert.ok(queuedStatus.textContent.includes(retryError), "a queued turn lost its error");
	assert.equal(queuedStatus.title, retryError, "a queued turn lost its error tooltip");
	assert.deepEqual(queuedStatus.querySelector(".turn-acts")?.children.map((child: any) => child.textContent), ["steer", "edit", "\u00d7"], "a queued turn lost its controls beside the error");
	assert.ok(!queued.textContent.includes("waits for the run"), "a queued turn with an error said it waits for the run");
});

test("queued steer, edit, and withdraw act on the daemon index, not the screen row", async () => {
	const { entry, paint } = paintSetup();
	paint([withdrawn(queuedTurn("A words")), queuedTurn("B words"), queuedTurn("C words")]);
	assert.deepEqual(entry.turnNodes.map((one: any) => one.index), [1, 2]);
	const [bRow, cRow] = entry.thread.children;
	const acts = (row: any) => row.querySelector(".turn-acts").children;
	const click = (button: any) => (button.listeners.click as any)({ stopPropagation: () => {} });

	const calls: any[] = [];
	const holder = globalThis as any;
	const realFetch = holder.fetch;
	let failNext = false;
	holder.fetch = async (url: string, init: any) => {
		calls.push({ url, body: JSON.parse(init.body) });
		if (failNext) {
			failNext = false;
			return { ok: false, statusText: "Conflict", text: async () => "no run in flight to steer" };
		}
		return { ok: true, text: async () => "" };
	};
	holder.footNote = () => {};
	holder.auth = "";
	try {
		const bSteer = acts(bRow)[0];
		failNext = true;
		click(bSteer);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(bSteer.disabled, false, "a failed steer left the steer button disabled");

		click(bSteer);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(bSteer.disabled, true, "a succeeded steer did not guard against double clicks");

		click(acts(bRow)[2]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(
			calls.map((call) => [call.url.replace(/\?.*$/, ""), call.body]),
			[
				["/message/steer", { cardId: "t-order", turn: 1 }],
				["/message/steer", { cardId: "t-order", turn: 1 }],
				["/message/drop", { cardId: "t-order", turn: 1 }],
			],
			"steer or withdraw submitted the screen row instead of the daemon turn",
		);
	} finally {
		holder.fetch = realFetch;
		delete holder.footNote;
		delete holder.auth;
	}

	click(acts(cRow)[1]);
	const editor = cRow.querySelector(".turn-edit");
	assert.ok(editor, "edit on the C row opened no editor");
	assert.equal(editor.value, "C words", "edit opened the wrong turn's words");
	assert.equal(cRow.dataset.editing, "1");
	assert.equal(bRow.querySelector(".turn-edit"), null, "edit opened an editor on the B row");
});

test("the composer omits the queue/steer mode toggle button", () => {
	const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
	assert.equal(html.includes("mode-toggle"), false, "index.html still renders the mode-toggle button");
});

test("queued controls adapt to queue-next steering on agy threads", () => {
	const { turnNode, cardChanged } = loadClient();
	const entry = { id: "t-agy", data: { capabilities: { steer: "queue" } } };
	const ordinaryTurn = { text: "ordinary", status: "queued", mode: "queue", streaming: false };
	const promotedTurn = { text: "ordinary", status: "queued", mode: "steer", streaming: false };
	const ordinary = turnNode(entry, ordinaryTurn, 1);
	assert.deepEqual(
		ordinary.querySelector(".turn-acts")?.children.map((child: any) => child.textContent),
		["queue next", "edit", "\u00d7"],
	);
	assert.equal(ordinary.querySelector(".turn-label"), null);
	const promoted = turnNode(entry, promotedTurn, 2);
	assert.deepEqual(
		promoted.querySelector(".turn-acts")?.children.map((child: any) => child.textContent),
		["edit", "\u00d7"],
	);
	assert.equal(promoted.querySelector(".queued-next")?.textContent, "queued next");
	const promotedWithError = turnNode(entry, { ...promotedTurn, error: "retrying" }, 2);
	assert.equal(promotedWithError.querySelector(".queued-next")?.textContent, "queued next \u00b7 retrying");
	const card = { id: "t-agy", status: "sent", mode: "queue", turns: [ordinaryTurn] };
	assert.equal(cardChanged(card, { ...card, turns: [{ ...ordinaryTurn }] }), false);
	assert.equal(
		cardChanged(card, { ...card, turns: [promotedTurn] }),
		true,
		"promoting an agy queued turn to steer must trigger a card repaint",
	);
});

test("an answer-only tick keeps the queued bubble node, so its sweep does not restart", () => {
	const { entry, paint } = paintSetup();
	const streaming = { text: "first question", status: "sent", mode: "queue", streaming: true, reply: "v1" };
	paint([streaming, queuedTurn("queued words")]);
	const streamingNode = entry.thread.children[0];
	const queuedNode = entry.thread.children[1];
	paint([{ ...streaming, reply: "v2" }, queuedTurn("queued words")]);
	assert.equal(entry.thread.children[0], streamingNode, "an answer-only tick rebuilt the streaming turn");
	assert.equal(entry.thread.children[1], queuedNode, "an answer-only tick rebuilt the queued bubble and reset its sweep");
	assert.ok(streamingNode.querySelector(".turn-a")?.textContent.includes("v2"));
});

test("the queued sweep is a background-only rule, off while editing and off under reduced motion", () => {
	const css = readFileSync(new URL("../public/client/styles/board.css", import.meta.url), "utf8");
	const queuedRule = css.match(/\.turn\.queued \.turn-q \{([^}]*)\}/)?.[1] ?? "";
	assert.ok(queuedRule, "no .turn.queued .turn-q rule");
	assert.ok(queuedRule.includes("color: var(--muted)"), "the queued bubble does not wear the muted text token");
	assert.ok(queuedRule.includes("border-left: 3px solid"), "the queued border is not a solid one");
	assert.ok(!queuedRule.includes("dashed"), "the queued border is still dashed");
	assert.ok(!queuedRule.includes("opacity"), "the queued rule dims more than the bubble itself");
	assert.ok(queuedRule.includes("var(--studio-color-warning-subtle)"), "the sweep does not wear the shared warning tint token");
	const cycle = Number(queuedRule.match(/animation:\s*queued-sweep\s+(\d+(?:\.\d+)?)s/)?.[1]);
	assert.ok(Number.isFinite(cycle) && cycle > 0, "the sweep does not repeat on a timed cycle");

	// The gradient must be a narrow band with transparent outer areas, not a tint across the bubble.
	const gradient = queuedRule.match(/background-image:\s*linear-gradient\(([^;]+)\);/)?.[1] ?? "";
	assert.ok(gradient, "the sweep is not a background gradient");
	assert.equal(Number(gradient.match(/^(\d+(?:\.\d+)?)deg/)?.[1]), 90, "the sweep angle can spill the band vertically");
	const stops = [...gradient.matchAll(/([a-z-]+(?:\([^)]*\))?)\s+(\d+(?:\.\d+)?)%/g)].map((match) => ({ color: match[1], at: Number(match[2]) }));
	assert.ok(stops.length >= 4, "the gradient does not isolate a band");
	assert.equal(stops[0].color, "transparent", "the gradient starts tinted");
	assert.equal(stops[stops.length - 1].color, "transparent", "the gradient ends tinted");
	const tinted = stops.filter((stop) => stop.color !== "transparent");
	assert.ok(tinted.length >= 1 && tinted.every((stop) => stop.color === "var(--studio-color-warning-subtle)"), "the band does not wear the shared warning tint token");
	assert.ok(stops[0].at < tinted[0].at && tinted[tinted.length - 1].at < stops[stops.length - 1].at, "the band is not isolated between transparent areas");
	const size = queuedRule.match(/background-size:\s*(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%/) ?? [];
	const imageWidth = Number(size[1]) / 100; // bubble width = 1
	assert.ok(Number.isFinite(imageWidth) && imageWidth > 0, "unknown sweep background size");
	const bandWidth = ((stops[stops.length - 1].at - stops[0].at) / 100) * imageWidth;
	assert.ok(bandWidth > 0 && bandWidth < 0.6, `the tinted band is ${bandWidth} bubble widths, not a narrow highlight`);

	const keyframes = css.match(/@keyframes queued-sweep \{([\s\S]*?)\n  \}/)?.[1] ?? "";
	assert.ok(keyframes, "no queued-sweep keyframes");
	assert.ok(!/opacity|color|border/.test(keyframes), "the keyframes move more than the background");
	const frames = [...keyframes.matchAll(/(\d+(?:\.\d+)?)%\s*\{\s*background-position:\s*(-?\d+(?:\.\d+)?)%/g)].map((match) => ({ at: Number(match[1]), pos: Number(match[2]) }));
	assert.ok(frames.length >= 3, "the sweep does not hold still after its pass");
	assert.equal(frames[0].at, 0, "the sweep does not start at the cycle start");
	assert.equal(frames[frames.length - 1].at, 100, "the sweep does not end at the cycle end");
	assert.ok(frames[0].pos > frames[frames.length - 1].pos, "the band does not travel left to right");
	const rest = frames[frames.length - 1];
	const passEnd = frames.find((frame) => frame.at > 0 && frame.at < 100 && frame.pos === rest.pos);
	assert.ok(passEnd, "the sweep does not settle into its rest position");
	const passSeconds = (passEnd.at / 100) * cycle;
	assert.ok(passSeconds >= cycle * 0.2 && passSeconds <= cycle * 0.4, `the pass takes ${passSeconds}s of a ${cycle}s cycle, not roughly a quarter to a third of it`);
	assert.ok(frames.slice(frames.indexOf(passEnd)).every((frame) => frame.pos === rest.pos), "the sweep still moves during its rest");
	// Geometry: offset = (bubble - image) * pos%, band = offset + stop% * image. At both ends the
	// whole band must sit outside the bubble, so the rest and the loop jump show no highlight.
	for (const frame of [frames[0], rest]) {
		const offset = (1 - imageWidth) * (frame.pos / 100);
		const bandStart = offset + (stops[0].at / 100) * imageWidth;
		const bandEnd = offset + (stops[stops.length - 1].at / 100) * imageWidth;
		assert.ok(bandEnd <= 0 || bandStart >= 1, `held at ${frame.pos}% the band spans ${bandStart}..${bandEnd} of the bubble, not outside it`);
	}
	// Mid-pass the same band does cross the bubble: the midpoint position puts its centre inside.
	const midPos = (frames[0].pos + rest.pos) / 2;
	const midOffset = (1 - imageWidth) * (midPos / 100);
	const midCentre = midOffset + (((stops[0].at + stops[stops.length - 1].at) / 2 / 100) * imageWidth);
	assert.ok(midCentre > 0 && midCentre < 1, "the band does not cross the bubble mid-pass");

	const editingRule = css.match(/\.turn\.queued\[data-editing\] \.turn-q \{([^}]*)\}/)?.[1] ?? "";
	assert.ok(editingRule.includes("animation: none"), "the sweep still runs under the open editor");
	assert.ok(editingRule.includes("background-image: none"), "the editor state can leave a frozen band");
	const reducedRule = css.match(/@media \(prefers-reduced-motion: reduce\) \{ \.turn\.queued \.turn-q \{([^}]*)\} \}/)?.[1] ?? "";
	assert.ok(reducedRule.includes("animation: none"), "reduced motion does not leave the queued bubble still");
	assert.ok(reducedRule.includes("background-image: none"), "reduced motion can leave a frozen band");
	assert.ok(!/\.turn\.queued \.turn-q::/.test(css), "the sweep is a pseudo-element over the text");
	assert.ok(!/\.turn\.(sent|answered)[^{]*\{[^}]*animation:/.test(css), "a sent or answered turn animates");
	assert.ok(!/\.turn-steer[^{]*\{[^}]*animation:/.test(css), "a steer animates");
	assert.ok(!/\.turn\.queued \{[^}]*opacity/.test(css), "the whole queued turn is dimmed");
});

test("paintThread redraws only the changed turn, keeping the rest and an open editor", () => {
	const { paintThread } = loadClient();
	const entry: any = {
		id: "t-order",
		thread: new Element("div"),
		scroll: new Element("div"),
		body: new Element("div"),
		data: null,
	};
	const answered = { text: "first question", status: "answered", mode: "queue", streaming: false, reply: "an answer" };
	const queued = { text: "queued words", status: "queued", mode: "queue", streaming: false };
	const paint = (turns: any[]) => {
		const data = { turns };
		entry.data = data;
		paintThread(entry, data);
	};
	paint([answered, queued]);
	assert.equal(entry.thread.children.length, 2);
	const answeredNode = entry.thread.children[0];
	const queuedNode = entry.thread.children[1];
	// The queued message is being rewritten: the editor sits inside its turn node.
	const editor = new Element("textarea");
	editor.className = "turn-edit";
	queuedNode.appendChild(editor);
	// The first turn's shape changes (its first timeline entry lands) while the editor is open.
	const streaming = { ...answered, status: "sent", streaming: true, timeline: [{ kind: "assistant", text: "first" }] };
	paint([streaming, queued]);
	assert.ok(entry.thread.children[0].querySelector(".turn-timeline"), "the changed turn drew no timeline");
	assert.notEqual(entry.thread.children[0], answeredNode, "the changed turn was not redrawn on its own");
	assert.equal(entry.thread.children[1], queuedNode, "an unchanged turn was rebuilt under the editor");
	assert.ok(queuedNode.querySelector(".turn-edit"), "the open editor was taken by the repaint");
	// A turn taken back is removed without rebuilding what stays.
	paint([streaming, { ...queued, status: "stopped", error: "withdrawn" }]);
	assert.equal(entry.thread.children.length, 1);
	assert.equal(entry.thread.children[0].querySelector(".turn-timeline")?.textContent.includes("first"), true);
});

test("a streaming delta repaints only the growing entry, and the shape ignores its text", () => {
	const { turnNode, paintAnswer, turnShape } = loadClient();
	const entry = { id: "t-order" };
	const turn = {
		text: "the question",
		status: "sent",
		mode: "queue",
		streaming: true,
		timeline: [
			{ kind: "assistant", text: "hel", interim: true },
			{ kind: "steer", text: "steer words", at: 1 },
			{ kind: "assistant", text: "wor" },
		],
	};
	assert.equal(turnShape(turn), turnShape({ ...turn, timeline: turn.timeline.map((one: any, at: number) => (at === 2 ? { ...one, text: "world" } : one)) }), "the shape rebuilds on every delta");
	const wrap = turnNode(entry, turn, 0);
	const timeline = wrap.querySelector(".turn-timeline")!;
	const steerNode = timeline.children[1];
	const growingNode = timeline.children[2];

	const grown = { ...turn, timeline: turn.timeline.map((one: any, at: number) => (at === 2 ? { ...one, text: "world" } : one)) };
	paintAnswer(wrap, grown);
	assert.equal(timeline.children.length, 3, "the delta rebuilt the timeline entries");
	assert.equal(timeline.children[1], steerNode, "the delta rebuilt the steer entry");
	assert.equal(timeline.children[2], growingNode, "the delta replaced the growing entry node");
	assert.equal(growingNode.textContent.includes("world"), true);
});

test("a late turn_end after the thread died writes nothing to the queued turn", () => {
	const board = fakeBoard();
	const turn = freshTurn();
	const thread = fakeThread(turn);
	board.threads.set(thread.id, thread);
	handleChildLine(board, thread, messageStart());
	handleChildLine(board, thread, textDelta("live"));
	threadError(board, thread, "child died");
	assert.equal(thread.answering, null);
	assert.equal(thread.status, "dead");
	// A queued prompt behind the dead run is what a late turn_end would fall back to.
	const queued = freshTurn();
	queued.status = "queued";
	queued.streaming = false;
	thread.turns.push(queued);
	const activityBefore = board.activity.length;
	handleChildLine(board, thread, turnEnd([{ type: "text", text: "late answer" }], "stop", { usage: { input: 10, output: 5, totalTokens: 15 } }));
	assert.equal(queued.status, "queued", "the late turn_end marked the never-read queued prompt answered");
	assert.equal(queued.reply, undefined, "the late turn_end wrote a reply onto the queued turn");
	assert.equal(queued.timeline, undefined, "the late turn_end wrote a timeline entry onto the queued turn");
	assert.equal(board.activity.length, activityBefore, "the late turn_end added a reply row");
	assert.notEqual(thread.streamLast, "late answer", "the late turn_end moved the legacy stream text");
	assert.deepEqual(turn.timeline.map((entry: any) => entry.text), ["live"], "the late turn_end rewrote the dead run's timeline");
});

function paintSetup() {
	const { paintThread } = loadClient();
	const entry: any = {
		id: "t-order",
		thread: new Element("div"),
		scroll: new Element("div"),
		body: new Element("div"),
		data: null,
	};
	const paint = (turns: any[]) => {
		const data = { turns };
		entry.data = data;
		paintThread(entry, data);
	};
	return { entry, paint };
}

const queuedTurn = (text: string) => ({ text, status: "queued", mode: "queue", streaming: false });
const withdrawn = (turn: any) => ({ ...turn, status: "stopped", error: "withdrawn" });

test("paintThread keys rows by daemon index after the first turn is withdrawn", () => {
	const { entry, paint } = paintSetup();
	paint([queuedTurn("same"), queuedTurn("same"), queuedTurn("same")]);
	assert.equal(entry.thread.children.length, 3);
	const [first, second, third] = entry.thread.children;
	paint([withdrawn(queuedTurn("same")), queuedTurn("same"), queuedTurn("same")]);
	assert.deepEqual(entry.turnNodes.map((one: any) => one.index), [1, 2], "the cache is not keyed by daemon turn index");
	assert.equal(entry.thread.children.length, 2, "the withdrawn turn still drew a row");
	assert.equal(entry.thread.children[0], second, "the first visible row is not the daemon turn 1 node, so its acts submit turn 0");
	assert.equal(entry.thread.children[1], third, "the last visible row is not the daemon turn 2 node, so its acts submit turn 1 instead of 2");
});

test("paintThread keeps the open editor on its own turn when an earlier turn is withdrawn", () => {
	const { entry, paint } = paintSetup();
	paint([queuedTurn("A words"), queuedTurn("B words"), queuedTurn("C words")]);
	const [, bNode, cNode] = entry.thread.children;
	const editor = new Element("textarea");
	editor.className = "turn-edit";
	bNode.appendChild(editor);
	paint([withdrawn(queuedTurn("A words")), queuedTurn("B words"), queuedTurn("C words")]);
	assert.deepEqual(entry.turnNodes.map((one: any) => one.index), [1, 2]);
	assert.equal(entry.thread.children[0], bNode, "turn B was rebuilt instead of keeping its node");
	assert.equal(entry.thread.children[1], cNode, "the editor's node was reused as turn C's row");
	assert.equal(bNode.querySelector(".turn-edit"), editor, "the open editor left turn B");
	assert.equal(cNode.querySelector(".turn-edit"), null, "the open editor was preserved in turn C's row");
	assert.equal(entry.thread.children[0].querySelector(".turn-q")?.textContent, "B words");
	assert.equal(entry.thread.children[1].querySelector(".turn-q")?.textContent, "C words");
});

test("paintThread removes a withdrawn middle turn and keeps the surviving order", () => {
	const { entry, paint } = paintSetup();
	paint([queuedTurn("A words"), queuedTurn("B words"), queuedTurn("C words")]);
	const [aNode, bNode, cNode] = entry.thread.children;
	paint([queuedTurn("A words"), withdrawn(queuedTurn("B words")), queuedTurn("C words")]);
	assert.deepEqual(entry.turnNodes.map((one: any) => one.index), [0, 2]);
	assert.deepEqual(entry.thread.children, [aNode, cNode], "the withdrawn middle node was not removed or the order moved");
	assert.equal(bNode.parent, null, "the withdrawn node is still attached");
});

test("paintThread paints an answer-only delta even when another turn's shape changes", () => {
	const { entry, paint } = paintSetup();
	const streaming = { text: "first question", status: "sent", mode: "queue", streaming: true, reply: "v1", interim: [] as string[] };
	paint([streaming, queuedTurn("queued words")]);
	const streamingNode = entry.thread.children[0];
	const grown = { ...streaming, reply: "v2" };
	const nowSent = { ...queuedTurn("queued words"), status: "sent", streaming: true, timeline: [{ kind: "assistant", text: "first" }] };
	paint([grown, nowSent]);
	assert.equal(entry.thread.children[0], streamingNode, "a shape-same turn was rebuilt for an answer delta");
	assert.ok(streamingNode.querySelector(".turn-a")?.textContent.includes("v2"), "the answer delta was skipped while another turn changed shape, leaving stale DOM");
	assert.ok(entry.thread.children[1].querySelector(".turn-timeline"), "the shape-changed turn drew no timeline");
	const grownAgain = { ...streaming, reply: "v3" };
	paint([grownAgain, nowSent]);
	assert.ok(streamingNode.querySelector(".turn-a")?.textContent.includes("v3"), "the cached snapshot advanced past an unpainted answer, so the next delta also stayed stale");
});

test("paintThread keeps unchanged nodes while the first timeline entry streams", () => {
	const { entry, paint } = paintSetup();
	const answered = { text: "first question", status: "answered", mode: "queue", streaming: false, reply: "an answer" };
	paint([answered, queuedTurn("queued words")]);
	const queuedNode = entry.thread.children[1];
	const streaming = { ...answered, status: "sent", streaming: true, reply: "hel", timeline: [{ kind: "assistant", text: "hel" }] };
	paint([streaming, queuedTurn("queued words")]);
	assert.equal(entry.thread.children[1], queuedNode, "an unchanged turn was rebuilt while the first timeline entry streamed");
	assert.ok(entry.thread.children[0].querySelector(".turn-timeline"), "the streaming turn drew no timeline");
	const more = { ...streaming, timeline: [{ kind: "assistant", text: "hello" }] };
	paint([more, queuedTurn("queued words")]);
	assert.equal(entry.thread.children[1], queuedNode, "an unchanged turn was rebuilt on a timeline delta");
	assert.ok(entry.thread.children[0].querySelector(".turn-timeline")?.textContent.includes("hello"), "the timeline delta did not paint");
});

test("paintThread honors an explicit cache reset by replacing all rows once", () => {
	const { entry, paint } = paintSetup();
	paint([queuedTurn("A words"), queuedTurn("B words")]);
	const old = [...entry.thread.children];
	entry.turnNodes = undefined;
	paint([queuedTurn("A words"), queuedTurn("B words")]);
	assert.equal(entry.thread.children.length, 2, "a cache reset appended duplicate rows instead of clearing the old DOM");
	assert.notEqual(entry.thread.children[0], old[0], "a cache reset kept the old first row");
	assert.notEqual(entry.thread.children[1], old[1], "a cache reset kept the old second row");
	assert.equal(entry.thread.children[0].querySelector(".turn-q")?.textContent, "A words");
	assert.equal(entry.thread.children[1].querySelector(".turn-q")?.textContent, "B words");
	assert.deepEqual(entry.turnNodes.map((one: any) => one.index), [0, 1]);
});

test("paintThread holds an edited turn without advancing its snapshot, and updates other turns", () => {
	const { entry, paint } = paintSetup();
	const answered = { text: "first question", status: "answered", mode: "queue", streaming: false, reply: "v1" };
	paint([answered, queuedTurn("B words")]);
	const answeredNode = entry.thread.children[0];
	const bNode = entry.thread.children[1];
	const editor = new Element("textarea");
	editor.className = "turn-edit";
	bNode.appendChild(editor);
	const answeredV2 = { ...answered, reply: "v2" };
	paint([answeredV2, queuedTurn("B changed")]);
	assert.equal(entry.thread.children[1], bNode, "the edited turn was rebuilt under the editor");
	assert.equal(entry.threadHeldBack, true, "a held edited turn did not mark the paint held back");
	assert.ok(answeredNode.querySelector(".turn-a")?.textContent.includes("v2"), "an answer elsewhere was held behind the queued edit");
	const cachedB = entry.turnNodes.find((one: any) => one.index === 1);
	assert.equal(cachedB.turn.text, "B words", "the snapshot advanced for the held edited turn, so the editor-close replay cannot catch the change");
	editor.remove();
	paint([answeredV2, queuedTurn("B changed")]);
	assert.notEqual(entry.thread.children[1], bNode, "the held change was never repainted after the editor closed");
	assert.equal(entry.thread.children[1].querySelector(".turn-q")?.textContent, "B changed");
});
