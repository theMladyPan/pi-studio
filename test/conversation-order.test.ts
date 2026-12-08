import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { dropFailedTimelineEntry, streamTick } from "../server/child/run.ts";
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
	const turn = freshTurn();
	turn.reply = "broken half";
	turn.timeline = [
		{ kind: "assistant", text: "earlier", interim: true },
		{ kind: "steer", text: "steer words", at: 1_700_000_000_001 },
		{ kind: "assistant", text: "broken half" },
	];
	const thread = fakeThread(turn);
	// The drop the retry path makes when it schedules the resend: the failed attempt's
	// own entry goes, so the retry's answer is not drawn twice, and nothing before it moves.
	dropFailedTimelineEntry(thread, turn);
	assert.deepEqual(
		turn.timeline.map((entry: any) => entry.text),
		["earlier", "steer words"],
	);
	// A tool-only failure retained no text, so there is no earlier entry to drop.
	const quiet = freshTurn();
	quiet.reply = "";
	quiet.timeline = [{ kind: "assistant", text: "earlier", interim: true }];
	dropFailedTimelineEntry(thread, quiet);
	assert.equal(quiet.timeline.length, 1, "a textless failure dropped an earlier message");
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
	constructor(tag: string) {
		this.tag = tag;
	}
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
		this.children.push(child);
		return child;
	}
	append(...children: Element[]) {
		this.children.push(...children);
	}
	replaceChildren(...children: Element[]) {
		this.children = [...children];
	}
	addEventListener(event: string, handler: unknown) {
		this.listeners[event] = handler;
	}
	setAttribute(_name: string, _value: string) {}
	set textContent(text: string) {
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
	const end = source.indexOf("function queuedActs(");
	assert.ok(start >= 0 && end > start, "the turn paint block is marked off in public/client/board.js");
	const shapeStart = source.indexOf("function turnShape(");
	const shapeEnd = source.indexOf("\n}", shapeStart);
	assert.ok(shapeStart >= 0 && shapeEnd > shapeStart, "turnShape is in public/client/board.js");
	const block = `${source.slice(start, end)}\n${source.slice(shapeStart, shapeEnd + 2)}`;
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
	const core = new Function("el", "renderMarkdown", "document", `${block}\nreturn { turnNode, paintAnswer, turnShape };`)(
		el,
		renderMarkdown,
		documentStub,
	) as {
		turnNode: (entry: any, turn: any, index: number) => Element;
		paintAnswer: (wrap: Element, turn: any) => void;
		turnShape: (turn: any) => string;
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
			["turn-steer", "steered into the runsteer words"],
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
		["turn-q", "turn-status answered", "turn-interim", "turn-steer", "turn-a note-body"],
		"the legacy turn's drawing changed",
	);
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
