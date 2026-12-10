import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { hasRecoverableTurn, recoverTurnTimelines } from "../server/recover-timelines.ts";
import { restoredThread, restoredTurns, savedTurn } from "../server/store.ts";

/**
 * Read-time reconstruction of a missing turn timeline.
 *
 * A legacy turn keeps `interim`, `reply` and `steers` but not their interleaving. The
 * session JSONL is the only place that order survives, so recovery matches the saved
 * words — and only those — against its records in record order, anchored to the one
 * user record that is this turn's own request: every word must match exactly one
 * record (failed and aborted records count toward that tally) after the anchor and
 * before the next top-level request, the assistant records must keep the saved
 * order, and anything else leaves the turn exactly as the file wrote it.
 */

const now = 1_700_000_000_000;

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-studio-recover-"));
}

function sessionFileOf(lines: unknown[]): { dir: string; file: string } {
	const dir = tempDir();
	const file = join(dir, "session.jsonl");
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return { dir, file };
}

const message = (role: string, content: unknown[], stopReason?: string) => ({
	type: "message",
	message: { role, content, ...(stopReason ? { stopReason } : {}) },
});
const text = (said: string) => ({ type: "text", text: said });
const assistant = (said: string, stopReason = "toolUse", extra: unknown[] = []) =>
	message("assistant", [{ type: "thinking", thinking: "hidden" }, text(said), ...extra], stopReason);
const user = (said: string, wrapped = true) =>
	message("user", [text(wrapped ? `[board state]\n- a note (note)\n---\n[user message]\n${said}` : said)]);

function legacyTurn(): any {
	return {
		text: "the question",
		status: "answered",
		mode: "queue",
		at: now,
		reply: "the final answer",
		interim: ["first note.", "second note."],
		steers: [
			{ text: "steer one", at: now + 1 },
			{ text: "steer two", at: now + 2 },
		],
	};
}

function interleavedSession(): unknown[] {
	return [
		user("the question"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("second note.", "toolUse"),
		user("steer two"),
		assistant("the final answer", "stop"),
		// An extra record the saved turn never kept: it must not enter the timeline.
		assistant("a message the saved turn dropped", "stop"),
	];
}

test("steered legacy words are interleaved in transcript record order", () => {
	const { dir, file } = sessionFileOf(interleavedSession());
	try {
		const turn = legacyTurn();
		const kept = structuredClone(turn);
		recoverTurnTimelines([turn], file);
		assert.deepEqual(turn.timeline, [
			{ kind: "assistant", text: "first note.", interim: true },
			{ kind: "steer", text: "steer one", at: now + 1 },
			{ kind: "assistant", text: "second note.", interim: true },
			{ kind: "steer", text: "steer two", at: now + 2 },
			{ kind: "assistant", text: "the final answer" },
		]);
		// Recovery adds only the order: the legacy fields it read are untouched.
		assert.deepEqual(turn.interim, kept.interim);
		assert.equal(turn.reply, kept.reply);
		assert.deepEqual(turn.steers, kept.steers);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the order comes from record order, not the saved clocks or list order", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		assistant("second note.", "toolUse"),
		user("steer one"),
		user("steer two"),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note.", "second note."],
			// Listed backwards and clocked backwards: record order still wins.
			steers: [
				{ text: "steer two", at: now + 2 },
				{ text: "steer one", at: now + 1 },
			],
		};
		recoverTurnTimelines([turn], file);
		assert.deepEqual(
			turn.timeline.map((entry: any) => entry.text),
			["first note.", "second note.", "steer one", "steer two", "the final answer"],
		);
		// The saved steer clocks travel with the steer, not its new position.
		assert.deepEqual(
			turn.timeline.filter((entry: any) => entry.kind === "steer").map((entry: any) => entry.at),
			[now + 1, now + 2],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("matching is exact and trimmed, across joined blocks and wrappers", () => {
	// The steer sits after the last marker, with padding that trimming strips.
	const { dir, file } = sessionFileOf([
		user("q"),
		message("assistant", [text("first "), text("note.")], "toolUse"),
		message("user", [text(`preamble\n[user message]\nprologue\n[user message]\n  steer one \n`)]),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "  the final answer  ",
			interim: [" first note. "],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.deepEqual(turn.timeline, [
			{ kind: "assistant", text: "first note.", interim: true },
			{ kind: "steer", text: "steer one", at: now + 1 },
			{ kind: "assistant", text: "the final answer" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a raw user record without a wrapper matches a steer too", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one", false),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.deepEqual(
			turn.timeline.map((entry: any) => entry.text),
			["first note.", "steer one", "the final answer"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a duplicate, missing or ambiguous word leaves the whole turn alone", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		assistant("first note.", "toolUse"),
		assistant("second note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		// The same narration twice in the transcript: the saved one could be either.
		const ambiguous: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([ambiguous], file);
		assert.equal(ambiguous.timeline, undefined);

		// A saved word the transcript never said: nothing may be invented for it.
		const missing: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note.", "second note."],
			steers: [{ text: "a steer that was never sent", at: now + 1 }],
		};
		recoverTurnTimelines([missing], file);
		assert.equal(missing.timeline, undefined);

		// The same saved word twice in one turn: neither copy can be told from the other.
		const doubled: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["second note.", "second note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([doubled], file);
		assert.equal(doubled.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing session is safe, and blank trailing lines are not malformed", () => {
	const { dir, file } = sessionFileOf(interleavedSession());
	try {
		const failed: any = legacyTurn();
		recoverTurnTimelines([failed], join(dir, "no-such-session.jsonl"));
		assert.equal(failed.timeline, undefined);
		recoverTurnTimelines([failed], "");
		assert.equal(failed.timeline, undefined);

		// Blank lines after the last record (the usual trailing newline and more)
		// carry nothing and reject nothing.
		writeFileSync(file, `${interleavedSession().map((line) => JSON.stringify(line)).join("\n")}\n\n\n`);
		const kept: any = legacyTurn();
		recoverTurnTimelines([kept], file);
		assert.deepEqual(
			kept.timeline.map((entry: any) => entry.text),
			["first note.", "steer one", "second note.", "steer two", "the final answer"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("one corrupt line rejects the whole transcript for every turn", () => {
	const { dir, file } = sessionFileOf(interleavedSession());
	try {
		// A line cut in half beside otherwise complete records: the records after it
		// cannot vouch that nothing was lost before them, so no turn recovers.
		const lines = interleavedSession().map((line) => JSON.stringify(line));
		lines.splice(3, 0, '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"the final');
		writeFileSync(file, `${lines.join("\n")}\n`);
		const turn: any = legacyTurn();
		recoverTurnTimelines([turn], file);
		assert.equal(turn.timeline, undefined);

		// A valid-JSON line that is not a record is malformed too, not skipped.
		const clean = interleavedSession().map((line) => JSON.stringify(line));
		writeFileSync(file, `${clean.join("\n")}\n42\n`);
		const other: any = legacyTurn();
		recoverTurnTimelines([other], file);
		assert.equal(other.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rules that must not fire stay quiet", () => {
	const { dir, file } = sessionFileOf(interleavedSession());
	try {
		// A timeline the file already carries is never overwritten, however the
		// transcript disagrees with it.
		const timed: any = legacyTurn();
		timed.timeline = [{ kind: "assistant", text: "as saved" }];
		recoverTurnTimelines([timed], file);
		assert.deepEqual(timed.timeline, [{ kind: "assistant", text: "as saved" }]);

		// Without a steer there is nothing to interleave.
		const unsteered: any = legacyTurn();
		delete unsteered.steers;
		recoverTurnTimelines([unsteered], file);
		assert.equal(unsteered.timeline, undefined);

		// A second pass over a recovered thread is a no-op: the timeline now exists.
		const turn = legacyTurn();
		recoverTurnTimelines([turn], file);
		const once = structuredClone(turn.timeline);
		recoverTurnTimelines([turn], file);
		assert.deepEqual(turn.timeline, once);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("failed and aborted records are not ordering evidence", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		assistant("the final answer", "error"),
		user("steer one"),
		assistant("aborted note.", "aborted"),
		assistant("second note.", "toolUse"),
	]);
	try {
		// The reply is the failed attempt's words: drawn as a timeline entry it would
		// read as an answer, so the turn keeps the failure where it was.
		const failed: any = {
			text: "q",
			status: "stopped",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([failed], file);
		assert.equal(failed.timeline, undefined);

		// The aborted narration likewise leaves its turn alone.
		const aborted: any = {
			text: "q",
			status: "stopped",
			mode: "queue",
			at: now,
			interim: ["aborted note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([aborted], file);
		assert.equal(aborted.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an older same-text success plus a failed current reply leaves the turn alone", () => {
	// The reply words were answered once in an older run, and the current run's
	// only attempt at them failed. Counting the failed record, the words occur
	// twice, so no unique match exists; skipping the failure first would have
	// lent the older success to this turn and persisted its wrong order.
	const { dir, file } = sessionFileOf([
		assistant("the final answer", "stop"),
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "error"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "stopped",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.equal(turn.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed record beside a successful one spoils uniqueness too", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		assistant("the final answer", "error"),
		assistant("the final answer", "stop"),
		user("steer one"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.equal(turn.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a word said only before the anchor does not place the turn", () => {
	// The first note was said in an older run, before this turn's own request.
	const { dir, file } = sessionFileOf([
		assistant("first note.", "toolUse"),
		user("q"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.equal(turn.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a word said only after the next top-level request does not place the turn", () => {
	// The second turn's request starts a new run; this turn's words are not in
	// its window, even though they are unique in the file as a whole.
	const { dir, file } = sessionFileOf([
		user("q"),
		user("the next question"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		const next: any = {
			text: "the next question",
			status: "answered",
			mode: "queue",
			at: now + 10,
			reply: "the next answer",
		};
		recoverTurnTimelines([turn, next], file);
		assert.equal(turn.timeline, undefined);
		assert.equal(next.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a repeated next prompt still bounds the previous turn", () => {
	// The next turn's text was asked twice in the transcript. Either record
	// plausibly starts its run, so the first one bounds the previous turn:
	// that turn's words sit after it and belong to the later run, not to it.
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		user("the next question"),
		assistant("the final answer", "stop"),
		user("the next question"),
		assistant("the next answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		const next: any = {
			text: "the next question",
			status: "answered",
			mode: "queue",
			at: now + 10,
			reply: "the next answer",
		};
		recoverTurnTimelines([turn, next], file);
		assert.equal(turn.timeline, undefined);
		// The next turn's own anchor is repeated, so it stays alone too.
		assert.equal(next.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a duplicate claim on the next prompt still narrows the previous window", () => {
	// Two saved turns both claim the next prompt's text, so neither can be
	// anchored from it. Their shared records still plausibly start a later
	// run, so the first of them bounds the previous turn rather than the
	// ambiguity widening its window into that run.
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		user("the next question"),
		assistant("the final answer", "stop"),
		user("the next question"),
		assistant("the next answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		const makeNext = (): any => ({
			text: "the next question",
			status: "answered",
			mode: "queue",
			at: now + 10,
			reply: "the next answer",
		});
		const first = makeNext();
		const second = makeNext();
		recoverTurnTimelines([turn, first, second], file);
		assert.equal(turn.timeline, undefined);
		assert.equal(first.timeline, undefined);
		assert.equal(second.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an idle steer run bounds a previous turn and cannot serve its undelivered steer", () => {
	// The steer was sent while the child was idle, so it started a run of
	// its own (an answered steer turn). Its record is that run's start, not
	// a delivery inside the previous run: the previous turn's steer was
	// never delivered there, and its saved answer is not its window either.
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		assistant("the final answer", "stop"),
		user("idle steer"),
		assistant("b note.", "toolUse"),
		user("b steer"),
		assistant("idle answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "idle steer", at: now + 1 }],
		};
		const idle: any = {
			text: "idle steer",
			status: "answered",
			mode: "steer",
			at: now + 5,
			reply: "idle answer",
			interim: ["b note."],
			steers: [{ text: "b steer", at: now + 6 }],
		};
		recoverTurnTimelines([turn, idle], file);
		assert.equal(turn.timeline, undefined);
		// The idle turn's own text is also the earlier turn's steer text,
		// so its anchor is ambiguous and it is left alone as well.
		assert.equal(idle.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an answered idle steer recovers its own run", () => {
	const { dir, file } = sessionFileOf([
		user("idle steer"),
		assistant("b note.", "toolUse"),
		user("b steer"),
		assistant("idle answer", "stop"),
	]);
	try {
		const idle: any = {
			text: "idle steer",
			status: "answered",
			mode: "steer",
			at: now,
			reply: "idle answer",
			interim: ["b note."],
			steers: [{ text: "b steer", at: now + 1 }],
		};
		recoverTurnTimelines([idle], file);
		assert.deepEqual(
			idle.timeline.map((entry: any) => entry.text),
			["b note.", "b steer", "idle answer"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a duplicated initiating prompt leaves both turns alone", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		const make = (): any => ({
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		});
		const first = make();
		const second = make();
		recoverTurnTimelines([first, second], file);
		assert.equal(first.timeline, undefined);
		assert.equal(second.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assistant records out of saved order leave the turn alone", () => {
	// The transcript said the notes the other way round from the saved interim
	// list, so the unique records are not this run's in this run's order.
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("second note.", "toolUse"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note.", "second note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([turn], file);
		assert.equal(turn.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a withdrawn turn whose text is a steer inside the run does not bound it", () => {
	// The withdrawn turn was taken back before the child was told; its text in
	// the session is the steer delivery inside this run, not a new top-level
	// request, so the run's later words are still in window.
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("second note.", "toolUse"),
		assistant("the final answer", "stop"),
	]);
	try {
		const turn: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note.", "second note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		const withdrawn: any = {
			text: "steer one",
			status: "stopped",
			mode: "queue",
			at: now + 1,
			error: "withdrawn",
		};
		recoverTurnTimelines([turn, withdrawn], file);
		assert.deepEqual(
			turn.timeline.map((entry: any) => entry.text),
			["first note.", "steer one", "second note.", "the final answer"],
		);
		assert.equal(withdrawn.timeline, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a steer keeps its pictures as thumbnails in the recovered order", () => {
	const { dir, file } = sessionFileOf([
		user("q"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		// The thumbnails arrive cleaned by `restoredTurns`, as they do on a real
		// load: the bytes and the bad thumb are already gone, and recovery
		// carries what is left rather than gating it again.
		const [turn] = restoredTurns([
			{
				text: "q",
				status: "answered",
				mode: "queue",
				at: now,
				reply: "the final answer",
				interim: ["first note."],
				steers: [
					{
						text: "steer one",
						at: now + 7,
						images: [
							{ thumb: "data:image/png;base64,AA==", mimeType: "image/png", data: "BYTES" },
							{ thumb: "nope", mimeType: "image/png" },
						],
					},
				],
			},
		]);
		recoverTurnTimelines([turn], file);
		assert.deepEqual(turn.timeline, [
			{ kind: "assistant", text: "first note.", interim: true },
			{
				kind: "steer",
				text: "steer one",
				at: now + 7,
				images: [{ thumb: "data:image/png;base64,AA==", mimeType: "image/png" }],
			},
			{ kind: "assistant", text: "the final answer" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("no candidate means no session read", { timeout: 5000 }, () => {
	assert.equal(hasRecoverableTurn([]), false);
	assert.equal(hasRecoverableTurn([{ text: "q", status: "answered", mode: "queue", at: now }]), false);
	assert.equal(hasRecoverableTurn([legacyTurn()]), true);
	const timed: any = legacyTurn();
	timed.timeline = [{ kind: "assistant", text: "as saved" }];
	assert.equal(hasRecoverableTurn([timed]), false);

	// A FIFO blocks any reader until a writer arrives. A call with nothing
	// recoverable returns at once, so it never tried to read it; a call with a
	// candidate would block here and time out instead.
	const dir = tempDir();
	const fifo = join(dir, "session.jsonl");
	try {
		// `node:fs` has no mkfifo, so the fixture goes through the system tool.
		execFileSync("mkfifo", [fifo]);
		const ineligible: any = legacyTurn();
		delete ineligible.steers;
		recoverTurnTimelines([ineligible], fifo);
		recoverTurnTimelines([], fifo);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a recovered timeline survives a round trip through the store", () => {
	const { dir, file } = sessionFileOf(interleavedSession());
	try {
		const turn = legacyTurn();
		recoverTurnTimelines([turn], file);
		assert.ok(turn.timeline?.length);
		const saved = savedTurn(turn as any);
		const [restored] = restoredTurns([saved]);
		assert.deepEqual(restored.timeline, saved.timeline);
		assert.deepEqual(restored.steers, turn.steers);
		assert.deepEqual(restored.interim, turn.interim);
		assert.equal(restored.reply, turn.reply);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function threadFolder(sessionId: string, lines: unknown[]): string {
	const folder = tempDir();
	const dir = join(folder, ".pi-studio", "sessions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return folder;
}

test("restoredThread recovers a legacy turn from its session, once", () => {
	const sessionId = "01a1ac1a-6bc5-746e-ad81-800dc587082c";
	const folder = threadFolder(sessionId, interleavedSession());
	try {
		const turn = legacyTurn();
		const thread = restoredThread({ id: "t-recover", title: "x", at: now, sessionId, turns: [turn] }, folder)!;
		assert.deepEqual(
			thread.turns[0].timeline?.map((entry: any) => entry.text),
			["first note.", "steer one", "second note.", "steer two", "the final answer"],
		);
		// A thread whose session is gone still loads, with its turn as the file wrote it.
		const orphan = restoredThread({ id: "t-orphan", title: "x", at: now, sessionId: "missing-session", turns: [legacyTurn()] }, folder)!;
		assert.equal(orphan.turns[0].timeline, undefined);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("restoredThread with nothing recoverable does no session lookup", { timeout: 5000 }, () => {
	// The session file is a FIFO: any lookup that went on to read it would
	// block. An ineligible thread returns at once, so neither the lookup nor
	// the read happened.
	const sessionId = "01a1ac1a-6bc5-746e-ad81-800dc587082c";
	const folder = tempDir();
	const dir = join(folder, ".pi-studio", "sessions");
	mkdirSync(dir, { recursive: true });
	execFileSync("mkfifo", [join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`)]);
	try {
		const thread = restoredThread(
			{ id: "t-quiet", title: "x", at: now, sessionId, turns: [{ text: "q", status: "answered", mode: "queue", at: now, reply: "the final answer" }] },
			folder,
	)!;
		assert.equal(thread.turns[0].timeline, undefined);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("the legacy fold still runs before recovery", () => {
	const sessionId = "01a1ac1a-6bc5-746e-ad81-800dc587082c";
	const folder = threadFolder(sessionId, [
		user("the question"),
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		// The steer was saved as a turn of its own after the answer, so the fold moves
		// it onto the answered turn — and only then is its place recovered.
		const thread = restoredThread(
			{
				id: "t-fold",
				title: "x",
				at: now,
				sessionId,
				turns: [
					{ text: "the question", status: "answered", mode: "queue", at: now, reply: "the final answer", interim: ["first note."] },
					{ text: "steer one", status: "sent", mode: "steer", at: now + 1 },
				],
			},
			folder,
	)!;
		assert.equal(thread.turns.length, 1);
		assert.deepEqual(
			thread.turns[0].timeline?.map((entry: any) => entry.text),
			["first note.", "steer one", "the final answer"],
		);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
