// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * What the client draws: the wire shape of a card, the board's own meta, and the two sweeps that empty
 * it again.
 */
import { addRow, card, liveThreadIds, threadRef, update, updateCard } from "./bus.ts";
import { answer } from "./http.ts";
import { liveThoughts, settleRows, settleThoughts } from "./thought.ts";
import { port } from "./main.ts";
import { retireWorktree } from "./worktrees/retire.ts";
import { stopStream, liveTurn, threadLiveOptions } from "./child/run.ts";
import { capabilitiesForHarness } from "./types.ts";
import { INSTANCE } from "./paths.ts";
import { stopShells } from "./command-shell.ts";
import { stopTerminal } from "./terminal.ts";
import { activeConfig } from "./workspaces.ts";
import { dictationAvailable } from "./dictation.ts";
import { scheduleSave } from "./store.ts";
import { randomUUID } from "node:crypto";
import { finished, hasThreadInput, isCompacting, threadWaitTargets } from "./waiters.ts";
import type { ThreadCard } from "./types.ts";
import { retireAgentScratch } from "./agent-scratch.ts";



// ---------- the pictures a message carries ---------------------------------

/** How many pictures one message may carry: a screenshot and a crop or two, not a gallery. */
export const MAX_IMAGES = 4;

/** Base64 as a browser writes it: no `data:` prefix, no whitespace, the padding optional. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;



/**
 * One picture a message carries: the bytes as base64, the type they are, and the thumbnail the turn
 * keeps. Anything else is not a picture, and is dropped below rather than refused: a browser that sends
 * four and mangles one has still asked to look at three.
 */
function oneImage(raw) {
	if (!raw || typeof raw !== "object") return null;
	const { data, mimeType, thumb } = raw;
	// A base64 string is never one character longer than a multiple of four, padded or not.
	if (typeof data !== "string" || !data || data.length % 4 === 1 || !BASE64.test(data)) return null;
	if (typeof mimeType !== "string" || !mimeType.startsWith("image/")) return null;
	if (typeof thumb !== "string" || !thumb.startsWith("data:image/")) return null;
	return { data, mimeType, thumb };
}



/** The pictures a message carries, as far as the board accepts them: at most `MAX_IMAGES`, junk dropped. */
export function acceptedImages(raw) {
	return (Array.isArray(raw) ? raw : []).map(oneImage).filter(Boolean).slice(0, MAX_IMAGES);
}



/**
 * What a turn keeps of them, and what the browser draws: the thumbnail and its type, never the bytes.
 * The board file is written on every turn, so a picture on a card is the small one or none at all.
 */
export function thumbImages(raw) {
	return (Array.isArray(raw) ? raw : [])
		.filter((one) => one && typeof one.thumb === "string" && one.thumb.startsWith("data:image/"))
		.filter((one) => typeof one.mimeType === "string" && one.mimeType.startsWith("image/"))
		.map(({ thumb, mimeType }) => ({ thumb, mimeType }))
		.slice(0, MAX_IMAGES);
}



/** The pictures as pi's RPC takes them, which is the same bytes without the `data:` prefix. */
export function promptImages(images) {
	return (Array.isArray(images) ? images : []).map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
}



// ---------- the board the client draws -------------------------------------

export const HISTORY_PAGE_SIZE = 10;

/** Keep unfinished turns visible even when the queue extends past the recent history window. */
function recentTurnStart(turns: { status?: string; streaming?: boolean }[]) {
	const unfinished = turns.findIndex((turn) => turn.streaming || turn.status === "queued" || turn.status === "sent");
	const recent = Math.max(0, turns.length - HISTORY_PAGE_SIZE);
	return unfinished < 0 ? recent : Math.min(recent, unfinished);
}

function cardRuntime(thread, board: CardBoard | null) {
	const harness = thread.harness ?? "pi";
	const levels = threadLiveOptions(thread)?.find(option => option.id === "thought_level")?.options.map(option => option.value);
	return {
		harness,
		// Keep in step with the write guard in routes/board/config.ts.
		harnessLocked: Boolean(thread.harnessLocked || thread.sessionId || thread.turns?.length || thread.status === "running"
			|| board?.children?.has(thread.id) || isCompacting(thread) || hasThreadInput(thread)
			|| (board?.cards && [...board.cards.values()].some(card => card.ownerThread === thread.id && card.turns?.length))),
		capabilities: capabilitiesForHarness(harness, levels),
	};
}

type CardBoard = {
	threads: ReadonlyMap<string, any>;
	children?: ReadonlyMap<string, unknown>;
	cards?: ReadonlyMap<string, any>;
};

/** A thread as the card the browser draws: a title, and the conversation under it. */
export function cardFor(thread, board: CardBoard | null = null, recent = false): ThreadCard {
	const turnStart = recent ? recentTurnStart(thread.turns) : 0;
	const answered = thread.turns.some((turn) => turn.status === "answered");
	const status =
		thread.status === "dead" ? "stopped" : thread.status === "running" ? "sent" : answered ? "answered" : "queued";
	const card = {
		id: thread.id,
		type: "sticky",
		title: thread.title,
		at: thread.at,
		// The conversation lives in the turns; the card's own `text` stays empty so no message is
		// invented for a thread nobody has typed into yet.
		text: "",
		status,
		mode: "queue",
		// The pictures travel on the turn that carried them, so the card itself counts nothing.
		turns: thread.turns.slice(turnStart).map((turn) => ({ ...turn })),
		...(turnStart ? { turnStart } : {}),
		...cardRuntime(thread, board),
	};
	if (thread.rect) card.rect = thread.rect;
	if (thread.mini) card.mini = true;
	if (thread.stickers?.length) card.stickers = thread.stickers;
	// The client cascades a card under the one its reply was asked on, and a note can be that one.
	if (thread.threadRoot) card.threadRoot = thread.threadRoot;
	// Where this card sits in the work: the threads and cards a spawning thread named as its
	// predecessors. The board draws one arrow per id, which is the visible reason it is here.
	if (thread.after?.length) card.after = thread.after;
	if (thread.parentThread) card.parentThread = thread.parentThread;
	if (thread.status === "running") {
		const targets = threadWaitTargets(thread);
		if (targets.length) card.waitingOn = targets.map((target) => ({
			id: target.id, title: target.title, child: target.parentThread === thread.id,
		}));
	}
	if (thread.mode) card.mode = thread.mode;
	// A mode reaches a thread when its process starts, so a change made while a run is going lands on the
	// next message. The card names the mode the run in flight is actually following, and the head says the
	// choice waits rather than showing a mode nothing is obeying yet. A thread with no mode of its own is the
	// agent the board always had, so the run in flight is compared against that baseline rather than an absent
	// field: a `plan` picked on such a thread while it answers is a choice waiting on an agent, and it has to
	// say so. Nothing chosen and nothing running still names nothing, because that card wears no mode chip.
	const atRun = thread.runMode ?? "agent";
	if (atRun !== (thread.mode ?? "agent")) card.modeAtRun = atRun;
	if (thread.path) card.path = thread.path;
	if (thread.pathChosenBy) card.pathChosenBy = thread.pathChosenBy;
	// A hidden thread has no card of its own, so the child carries the name its arrow points from:
	// without it the sub line can only say `spawned` and the rail cannot nest it.
	const master = thread.parentThread ? board?.threads?.get(thread.parentThread) : null;
	if (master?.title) card.parentTitle = master.title;
	if (thread.role) card.role = thread.role;
	// What this card answers with, so the composer can show the truth instead of the daemon's hope.
	card.provider = thread.provider;
	card.model = thread.model;
	if (thread.thinking) card.thinking = thread.thinking;
	if (thread.stats) card.stats = thread.stats;
	// Where the thread's work is, so the human can find the tree without reading its prompt.
	if (thread.worktree) card.worktree = thread.worktree;
	return card;
}



/** A plain card as the browser draws it: markdown under a title, or a page, with no run behind it. */
export function plainCardFor(card, board: CardBoard | null = null, recent = false) {
	const turnStart = recent && card.turns ? recentTurnStart(card.turns) : 0;
	const shown = {
		id: card.id,
		type: card.type,
		title: card.title,
		at: card.at,
		text: "",
		status: "answered",
		mode: "queue",
		// A question the human has touched has no clock on it any more, and the browser draws the
		// countdown from this: a settled card is never waiting on one. Every card carries it rather than the
		// question cards alone, so the browser reads one shape.
		paused: card.type === "question" && card.status === "open" && card.paused === true,
		...(card.turns?.length ? { turns: turnStart ? card.turns.slice(turnStart) : card.turns } : {}),
		...(turnStart ? { turnStart } : {}),
		...(card.type === "note"
			? { markdown: card.markdown }
			: card.type === "html"
				? { html: card.html }
				: {
						question: card.question,
						options: card.options,
						allowFreeText: card.allowFreeText !== false,
						multiple: card.multiple === true,
						// A card that asks several questions carries them as a list of tabs; one question keeps the
						// flat fields, which is what every reader of a question card already knows.
						...(Array.isArray(card.questions) && card.questions.length ? { questions: card.questions } : {}),
						status: card.status ?? "expired",
						...(card.answer ? { answer: card.answer } : {}),
						...(card.answers?.length ? { answers: card.answers } : {}),
						...(Number.isFinite(card.expiresAt) ? { expiresAt: card.expiresAt } : {}),
					}),
	};
	if (card.updatedAt) shown.updatedAt = card.updatedAt;
	// The key is what a `[[key]]` in another card or in a reply points at, so the browser needs it to
	// make the cross-reference clickable. Without it the link falls back to a title that never matches.
	if (card.key) shown.key = card.key;
	if (card.rect) shown.rect = card.rect;
	if (card.mini) shown.mini = true;
	// What this card builds on, the form it was asked for, and whether the human keeps it in sight: the
	// client draws one arrow per predecessor and the shape the size names.
	if (Array.isArray(card.after) && card.after.length) shown.after = card.after;
	if (typeof card.size === "string") shown.size = card.size;
	if (card.pinned) shown.pinned = true;
	if (card.type === "note" && card.stickers?.length) shown.stickers = card.stickers;
	if (card.threadRoot) shown.threadRoot = card.threadRoot;
	if (card.ownerThread) shown.ownerThread = card.ownerThread;
	// The card carries the runtime of whoever answers it, so the composer's pickers can name and change
	// it without the thread that serves the card ever being drawn.
	// Boards written before ownership was its own field have only the thread that made the card, and a
	// thread that has ended answers nothing: the next child will, and that is what the pickers show.
	const ownerId = card.ownerThread ?? card.threadRoot;
	const owner = board && ownerId ? board.threads.get(ownerId) : undefined;
	if (owner && owner.status !== "dead") {
		shown.answersWith = {
			...cardRuntime(owner, board),
			provider: owner.provider,
			model: owner.model,
			...(owner.thinking ? { thinking: owner.thinking } : {}),
			// Stop and kill are per thread, and a plain card is where its thread is read.
			running: owner.status === "running",
			thread: owner.id,
			...(owner.stats ? { stats: owner.stats } : {}),
		};
	}
	return shown;
}



/** Every card on a board: the threads, then the cards the human and the agents put there. */
export function cardsFor(board, recent = false) {
	// A thread that answers for a card is not a card of its own: that card is the surface, and drawing
	// both would show one conversation on two cards.
	return [...board.threads.values()]
		.filter((thread) => !thread.hidden)
		.map((thread) => cardFor(thread, board, recent))
		.concat([...board.cards.values()].map((card) => plainCardFor(card, board, recent)));
}

/** Page backwards by persisted turn index. Withdrawn turns retain their indices. */
export function cardHistory(board, id: string, before: number) {
	const thread = board.threads.get(id);
	const card = board.cards.get(id) ?? (thread && !thread.hidden ? thread : null);
	if (!card) return null;
	const turns = card.turns ?? [];
	const end = Math.min(before, turns.length);
	const turnStart = Math.max(0, end - HISTORY_PAGE_SIZE);
	return { turnStart, turns: turns.slice(turnStart, end) };
}



export function boardMeta(board) {
	const working = [...board.threads.values()].filter((thread) => thread.status === "running");
	return {
		folder: board.name,
		cwd: board.folder,
		port,
		// Empty for the one daemon most machines run; the name of its state folder for a second one,
		// which the tab title carries so two boards are told apart at a glance.
		instance: INSTANCE,
		// The board's configuration: what the next thread starts with, and which features are on.
		config: activeConfig(board),
		dictationAvailable: dictationAvailable(),
		// The board's own totals, summed from every thread: what this workspace has spent, which is the
		// number the header shows while a section shows one thread's share.
		...(() => {
			let input = 0;
			let output = 0;
			let cost = 0;
			for (const thread of board.threads.values()) {
				if (!thread.stats) continue;
				input += thread.stats.input ?? 0;
				output += thread.stats.output ?? 0;
				cost += thread.stats.cost ?? 0;
			}
			return { tokensIn: input, tokensOut: output, cost };
		})(),
		// The client draws a board of threads: no bottom composer, a + that starts one, and the field
		// inside the card being answered.
		mode: "threads",
		workspace: { id: board.id, folder: board.folder, name: board.name },
		contextPercent: null,
		running: working.length > 0,
		runStartedAt: working.length ? Math.min(...working.map((thread) => thread.runStartedAt ?? thread.at)) : null,
	};
}



/**
 * Every path a thread still on the board is working in. A loaded record can lose its `thread` field — the
 * loader takes one without it and still links it to a restored thread — so a live tree must never depend
 * on that field being there.
 */
function liveTreePaths(board) {
	const paths = new Set();
	for (const thread of board.threads.values()) {
		if (thread.worktree?.path) paths.add(thread.worktree.path);
	}
	return paths;
}



/**
 * Retire every tree no live thread is working in, and report the ones that were kept. The record is the
 * board's, not the thread's, so a closed or cleared thread is swept too; a tree whose thread is still on
 * the board is left alone, because its child may be running in it right now and a sweep must never run
 * beside a child.
 */
export function sweepTrees(board) {
	const trees = [];
	const live = liveTreePaths(board);
	// A tree whose thread is gone is retired only when it holds nothing unmerged; the rest is reported.
	for (const tree of [...board.trees]) {
		if (tree.thread && board.threads.has(tree.thread)) continue;
		// The thread's own worktree field is the proof that outlives a record: a thread still on the board
		// is working in this tree whether or not the record still names it.
		if (live.has(tree.path)) continue;
		const retired = retireWorktree(board, tree);
		if (retired) trees.push(retired);
	}
	return trees;
}



/**
 * Clean: forget what belongs to threads that are gone or dead. A dead thread's card goes too — it
 * cannot answer again, and its logs are the part of the rail nobody reads twice. What such a thread
 * owned stays on the board, owned by nobody, so its next comment starts a fresh child.
 */
export function cleanBoard(board) {
	const alive = liveThreadIds(board);
	const removed = [];
	for (const thread of [...board.threads.values()]) {
		if (thread.status !== "dead") continue;
		removed.push(thread.id);
		board.threads.delete(thread.id);
		board.children.get(thread.id)?.kill("SIGKILL");
		board.children.delete(thread.id);
		retireAgentScratch(thread.id);
	}
	const trees = sweepTrees(board);
	for (const card of board.cards.values()) {
		if (card.ownerThread && !alive.has(card.ownerThread)) delete card.ownerThread;
	}
	const before = board.activity.length;
	const dropped = [];
	board.activity = board.activity.filter((row) => {
		const id = row.thread?.id;
		if (id && alive.has(id)) return true;
		dropped.push(row.id);
		return false;
	});
	// A thought still streaming belongs to a row that is still here; one whose row is gone is worth nothing.
	for (const id of dropped) liveThoughts.delete(id);
	// What undo would put back is exactly what this sweep retires: a killed thread's tree may already be
	// gone, so the entries go with it rather than restoring a card that points at nothing.
	board.trash = [];
	scheduleSave(board);
	return { removed, rows: before - board.activity.length, trees };
}



/** New: the same workspace and the same settings, with nothing on the board. The trees go with the threads, but only a tree whose work is provably elsewhere is retired: a kept tree stays where leftovers can name it, rather than vanishing with the board. */
export function clearBoard(board) {
	// A `!` command running in this board's folder is part of what is being thrown away: left running, it
	// writes its output file back where the file was and its note onto the board nobody is looking at.
	stopShells(board.id);
	// The board's terminal is part of what is being thrown away for the same reason: a shell left
	// running writes into the folder that was just emptied.
	stopTerminal(board.id);
	for (const thread of [...board.threads.values()]) {
		board.children.get(thread.id)?.kill("SIGKILL");
		board.children.delete(thread.id);
		board.threads.delete(thread.id);
		retireAgentScratch(thread.id);
	}
	board.cards.clear();
	board.cardLinks = [];
	for (const row of board.activity) liveThoughts.delete(row.id);
	board.activity = [];
	board.askers.clear();
	board.trash = [];
	// Every thread is gone, so no tree is live any more: the sweep retires the spent ones in place and
	// leaves a tree holding unmerged work standing, which is what leftovers reads. Without this, emptying
	// the board left every folder on disk with no thread left to sweep it.
	sweepTrees(board);
	scheduleSave(board);
}



/**
 * What a run that ends without draining its queue leaves behind. A message still marked `queued` beside a
 * thread nothing will run keeps offering to be edited, and names a turn no child is going to read.
 */
export function stopQueue(board, thread, reason = "") {
	for (const next of thread.queued ?? []) {
		// A queued message names the turn it was written to: a card's, or the thread's own.
		const held = typeof next === "string" || !next.target?.cardId ? undefined : board.cards.get(next.target.cardId);
		const parked = typeof next === "string" || !next.target ? undefined : (held ? held.turns?.[next.target.turn] : thread.turns[next.target.turn]);
		if (parked && parked.status === "queued") {
			parked.status = "stopped";
			// The child's dying words explain a queue that went nowhere; a run a human ended has nothing to add.
			if (reason) parked.error = reason;
			if (held) updateCard(board, held);
		}
	}
	thread.queued = [];
}



/** Something the daemon cannot paper over: the card shows it as stopped and the console says why. */
export function threadError(board, thread, message) {
	console.error(`pi-studio: ${board.name}/${thread.title}: ${message}`);
	thread.status = "dead";
	stopStream(thread);
	settleThoughts(board, thread);
	// The call the child was in when it died will never report its end, so it is closed here.
	settleRows(board, thread);
	const { turn: last, card: asked } = liveTurn(board, thread);
	if (last) {
		// What was being written stays as the child left it, but nothing is writing it now.
		last.streaming = false;
		if (last.status !== "answered") {
			last.status = "stopped";
			// A turn that reads only "stopped" hides the one line the child managed to say.
			last.error = message;
		}
	}
	// A question that was written on a card is stuck in the same way the thread's own turn is.
	if (asked) {
		// Unconditional: a caret cleared on the daemon and not on the browser blinks for ever.
		updateCard(board, asked);
	}
	// A queue behind a child that is gone has nothing left to drain it, so what was waiting stops here.
	stopQueue(board, thread, message);
	thread.answering = null;
	addRow(board, {
		id: randomUUID(),
		kind: "reply",
		status: "error",
		startedAt: Date.now(),
		text: message,
		thread: threadRef(thread),
	});
	update(board, thread);
	board.children.get(thread.id)?.stdin?.end();
	// A dead thread is an ended run too: the caller waiting on it must not wait for a settle that will
	// never come.
	finished(thread, last);
}
