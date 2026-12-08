import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recoverTurnTimelines } from "../server/recover-timelines.ts";
import { restoredThread, restoredTurns, savedTurn } from "../server/store.ts";

/**
 * Read-time reconstruction of a missing turn timeline.
 *
 * A legacy turn keeps `interim`, `reply` and `steers` but not their interleaving. The
 * session JSONL is the only place that order survives, so recovery matches the saved
 * words — and only those — against its records in record order: every word must match
 * exactly one record, and anything missing, repeated or already timed leaves the turn
 * exactly as the file wrote it.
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

test("a missing session and a malformed line are safe, never fatal", () => {
	const { dir, file } = sessionFileOf([
		assistant("first note.", "toolUse"),
		user("steer one"),
		assistant("the final answer", "stop"),
	]);
	try {
		const failed: any = legacyTurn();
		recoverTurnTimelines([failed], join(dir, "no-such-session.jsonl"));
		assert.equal(failed.timeline, undefined);
		recoverTurnTimelines([failed], "");
		assert.equal(failed.timeline, undefined);

		// A line cut in half beside the needed records costs nothing.
		writeFileSync(file, `${JSON.stringify(assistant("first note.", "toolUse"))}\n{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"the final` + "\n" +
			`${JSON.stringify(user("steer one"))}\n${JSON.stringify(assistant("the final answer", "stop"))}\n`);
		const kept: any = {
			text: "q",
			status: "answered",
			mode: "queue",
			at: now,
			reply: "the final answer",
			interim: ["first note."],
			steers: [{ text: "steer one", at: now + 1 }],
		};
		recoverTurnTimelines([kept], file);
		assert.deepEqual(
			kept.timeline.map((entry: any) => entry.text),
			["first note.", "steer one", "the final answer"],
		);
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

test("a steer keeps its pictures as thumbnails in the recovered order", () => {
	const { dir, file } = sessionFileOf([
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
		};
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

test("the legacy fold still runs before recovery", () => {
	const sessionId = "01a1ac1a-6bc5-746e-ad81-800dc587082c";
	const folder = threadFolder(sessionId, [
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
