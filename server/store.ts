// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * The boards themselves: one per workspace, held in memory, written down on a debounce, and read back
 * across three generations of on-disk shape that must keep loading.
 */
import { join } from "node:path";
import { STATE_VERSION, boardFile, isScratchFolder, readJsonFile, workspaceId, writeJsonFile } from "./paths.ts";
import { card, diskRow } from "./bus.ts";
import { retainedCardLinks } from "./card-links.ts";
import { savedStickers } from "./card-stickers.ts";
import { ownedCards } from "./routes/board/message.ts";
import { activeConfig, homeDefaults, workspaceById } from "./workspaces.ts";
import { answer, fail } from "./http.ts";
import { normalizeRuntime } from "./models.ts";
import type { Harness } from "./types.ts";
import { ROLE_NAMES } from "./child/roles.ts";
import { MODE_NAMES, PATH_NAMES } from "./child/modes.ts";
import { sweepTrees, thumbImages } from "./cards.ts";
import { MAX_PUT_AWAY_CHILDREN } from "./limits.ts";
import { ensureProjectStateDir, importLegacyProjectState, projectFolderGone } from "./state-storage.ts";
import { ensureStateExcludes } from "./worktrees/make.ts";
import { isPiSession, sessionFile } from "./session.ts";
import { hasRecoverableTurn, recoverTurnTimelines } from "./recover-timelines.ts";
import { existsSync, statSync } from "node:fs";



/** @type {Map<string, Board>} boards that this daemon has loaded, one per workspace. */
export const boards = new Map();




/** Words steered into a run, as they are written and read back: the words, when they arrived, and the thumbnail alone. */
function cleanedSteers(raw) {
	return (Array.isArray(raw) ? raw : [])
		.filter((steer) => steer && typeof steer.text === "string")
		.map((steer) => ({
			text: String(steer.text),
			at: Number.isFinite(steer.at) ? steer.at : Date.now(),
			...(() => {
				const images = thumbImages(steer.images);
				return images.length ? { images } : {};
			})(),
		}));
}

/** The ordered timeline as it is written and read back: assistant entries and steers, thumbnails only. */
function cleanedTimeline(raw) {
	return (Array.isArray(raw) ? raw : [])
		.map((entry) => {
			if (!entry || typeof entry.text !== "string") return null;
			if (entry.kind === "assistant") {
				if (!entry.text.trim()) return null;
				return { kind: "assistant", text: String(entry.text), ...(entry.interim === true ? { interim: true } : {}) };
			}
			if (entry.kind === "steer") {
				const images = thumbImages(entry.images);
				return {
					kind: "steer",
					text: String(entry.text),
					at: Number.isFinite(entry.at) ? entry.at : Date.now(),
					...(images.length ? { images } : {}),
				};
			}
			return null;
		})
		.filter(Boolean);
}

/** Everything a `Turn` needs and nothing that dies with the process. */
export function savedTurn(turn, harness: Harness = "pi") {
	return {
		text: turn.text,
		// A turn is written as `answered` or as one of the two ends nothing is waiting on any more: a steer
		// the run has spent keeps `sent`, so a restart cannot relabel words it read as words that stopped,
		// and everything else — a turn still streaming, one waiting behind a run — is nobody's work now.
		status:
			turn.status === "answered"
				? "answered"
				: harness === "pi" && turn.status === "sent" && turn.mode === "steer" && !turn.streaming
					? "sent"
					: "stopped",
		mode: turn.mode,
		at: turn.at,
		...(turn.reply ? { reply: turn.reply } : {}),
		// A steer that joined the run is kept on the turn it joined, ahead of the reply it helped
		// shape, thumbnails only like a turn's pictures.
		...(() => {
			const steers = cleanedSteers(turn.steers);
			return steers.length ? { steers } : {};
		})(),
		// What the run said on the way is kept with the answer: a card that reopens without it reads as
		// a run that answered out of nowhere.
		...(turn.interim?.length ? { interim: turn.interim } : {}),
		// The arrival order of what the run said and what was steered into it, beside the
		// legacy fields above: a reload draws the conversation as it was read.
		...(() => {
			const timeline = cleanedTimeline(turn.timeline);
			return timeline.length ? { timeline } : {};
		})(),
		...(turn.error ? { error: turn.error } : {}),
		// A picture is written as its thumbnail: the bytes are the pages the turn was read on, and a board
		// file carrying whole screenshots would grow by a megabyte each.
		...(() => {
			const images = thumbImages(turn.images);
			return images.length ? { images } : {};
		})(),
	};
}



/** A saved card position, or undefined when the file holds something that is not one. */
export function cleanRect(rect) {
	return rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.w > 0 && rect.h > 0
		? { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
		: undefined;
}



/** Write one board: its threads, their turns, their layout and their session ids, and its notes. */
export function saveBoard(board) {
	// The board file lives inside the project folder, and a debounced write would make that folder again if
	// the human deleted it: a deleted project comes back holding a board and nothing else. Refused, loudly,
	// rather than written into a folder nobody asked for.
	if (projectFolderGone(board)) {
		console.error(`pi-studio: not saving the board of ${board.folder}: the project folder is gone`);
		return;
	}
	const cardLinks = retainedCardLinks(board, board.cardLinks);
	const ownersWithTurns = new Set([...board.cards.values()].filter((card) => card.ownerThread && card.turns?.length).map((card) => card.ownerThread));
	for (const thread of board.threads.values()) {
		if (hasHarnessLock(thread) || ownersWithTurns.has(thread.id)) thread.harnessLocked = true;
	}
	const payload = {
		version: STATE_VERSION,
		...(cardLinks.length ? { cardLinks } : {}),
		workspace: { id: board.id, folder: board.folder, name: board.name },
		savedAt: Date.now(),
		activity: board.activity.slice(-MAX_ACTIVITY).map(diskRow),
		config: activeConfig(board),
		trees: board.trees,
		threads: [...board.threads.values()].map((thread) => ({
			id: thread.id,
			title: thread.title,
			sessionId: thread.sessionId,
			...normalizeRuntime(thread),
			harnessLocked: thread.harnessLocked === true,
			...(isPiSession(thread) && thread.stats ? { stats: thread.stats } : {}),
			at: thread.at,
			turns: thread.turns.map((turn) => savedTurn(turn, thread.harness)),
			...(thread.rect ? { rect: thread.rect } : {}),
			...savedStickers(thread.stickers),
			...(thread.namedBy ? { namedBy: thread.namedBy } : {}),
			...(thread.mini ? { mini: true } : {}),
			...(thread.threadRoot ? { threadRoot: thread.threadRoot } : {}),
			...(thread.parentThread ? { parentThread: thread.parentThread } : {}),
			...(thread.collectParent ? { collectParent: thread.collectParent } : {}),
			...(Number.isFinite(thread.depth) ? { depth: thread.depth } : {}),
			...(thread.after?.length ? { after: thread.after } : {}),
			...(thread.role ? { role: thread.role } : {}),
			// A mode and a flow are decisions the human made about this thread, so they are written with it:
			// a restart that forgot them would turn a boss back into an agent that does the work itself.
			...(thread.mode ? { mode: thread.mode } : {}),
			// What the thread's last process was told to be, so a change made between runs still carries its
			// note across a daemon restart: the conversation outlives the process that wrote it.
			...(thread.runMode ? { runMode: thread.runMode } : {}),
			...(thread.path ? { path: thread.path } : {}),
			...(thread.pathChosenBy ? { pathChosenBy: thread.pathChosenBy } : {}),
			...(thread.hidden ? { hidden: true } : {}),
			...(thread.closedAt ? { closedAt: thread.closedAt } : {}),
			...(thread.type ? { type: thread.type } : {}),
			...(thread.worktree ? { worktree: thread.worktree } : {}),
		})),
		cards: [...board.cards.values()].map((card) => ({
			id: card.id,
			type: card.type,
			title: card.title,
			at: card.at,
			...(typeof card.markdown === "string" ? { markdown: card.markdown } : {}),
			...(typeof card.path === "string" ? { path: card.path } : {}),
			// The absolute path the body was read from, so a board reloaded opens the file the card shows
			// rather than whatever the relative path means in the tree it is resolved against.
			...(typeof card.file === "string" ? { file: card.file } : {}),
			...(typeof card.content === "string" ? { content: card.content } : {}),
			...(Number.isFinite(card.line) ? { line: card.line } : {}),
			...(typeof card.question === "string" ? { question: card.question } : {}),
			...(Array.isArray(card.options) ? { options: card.options } : {}),
			// The tabs of a card that asks several questions, so a restart reads the same card back.
			...(Array.isArray(card.questions) && card.questions.length ? { questions: card.questions } : {}),
			...(card.type === "question" ? { allowFreeText: card.allowFreeText !== false } : {}),
			...(typeof card.status === "string" ? { status: card.status } : {}),
			...(typeof card.answer === "string" ? { answer: card.answer } : {}),
			...(Array.isArray(card.answers) && card.answers.length ? { answers: card.answers } : {}),
			...(Number.isFinite(card.expiresAt) ? { expiresAt: card.expiresAt } : {}),
			...(card.updatedAt ? { updatedAt: card.updatedAt } : {}),
			...(card.key ? { key: card.key } : {}),
			...(card.threadRoot ? { threadRoot: card.threadRoot } : {}),
			...(card.ownerThread ? { ownerThread: card.ownerThread } : {}),
			...(card.turns?.length ? { turns: card.turns.map((turn) => savedTurn(turn, board.threads.get(card.ownerThread)?.harness)) } : {}),
			...(card.rect ? { rect: card.rect } : {}),
			...savedStickers(card.stickers),
			...(card.mini ? { mini: true } : {}),
			...(Array.isArray(card.after) && card.after.length ? { after: card.after } : {}),
			...(typeof card.size === "string" ? { size: card.size } : {}),
			...(card.pinned ? { pinned: true } : {}),
		})),
	};
	writeJsonFile(boardFile(board), payload);
}



/** A burst of turns and moves costs one write per board. */
export function scheduleSave(board) {
	if (board.saveTimer) return;
	board.saveTimer = setTimeout(() => {
		board.saveTimer = null;
		saveBoard(board);
	}, 500);
	board.saveTimer.unref();
}



export function flushBoard(board) {
	if (board.saveTimer) clearTimeout(board.saveTimer);
	board.saveTimer = null;
	saveBoard(board);
}



/** The three statuses a turn is written with; any other word in a file is one this version cannot vouch for. */
const STORED_STATUSES = ["answered", "sent", "stopped"];



/** Rebuild a thread from its file, never as something that is still running. */
export function restoredTurns(raw, harness: Harness = "pi") {
	const turns = [];
	for (const turn of Array.isArray(raw) ? raw : []) {
		if (!turn || typeof turn.text !== "string") continue;
		const restored = {
			text: String(turn.text),
			// A turn comes back as the file says, except anything this version cannot vouch for reads as
			// stopped, because a turn in flight when the daemon died is nobody's work.
			status: STORED_STATUSES.includes(turn.status) && (harness === "pi" || turn.status !== "sent") ? turn.status : "stopped",
			mode: turn.mode === "steer" ? "steer" : "queue",
			at: Number.isFinite(turn.at) ? turn.at : Date.now(),
			...(typeof turn.reply === "string" ? { reply: turn.reply } : {}),
			...(() => {
				const steers = cleanedSteers(turn.steers);
				return steers.length ? { steers } : {};
			})(),
			...(Array.isArray(turn.interim) && turn.interim.length ? { interim: turn.interim.map(String) } : {}),
			// As saved, cleaned the same way: an older file with no timeline stays without one.
			...(() => {
				const timeline = cleanedTimeline(turn.timeline);
				return timeline.length ? { timeline } : {};
			})(),
			...(typeof turn.error === "string" && turn.error ? { error: turn.error } : {}),
			// The same gate the message came through: a thumbnail the file cannot vouch for is dropped.
			...(() => {
				const images = thumbImages(turn.images);
				return images.length ? { images } : {};
			})(),
		};
		// Boards written before a joined steer lived on its turn kept it as a turn of its own after
		// the turn it joined, so it was drawn below that turn's reply. A spent steer — `sent`, never
		// streaming at rest — folds back onto the turn before it, where it was read, but only when
		// that turn answered: a steer with no answer under it (a retry window, a cut run) keeps its
		// own turn, exactly as the route still writes one. One with no turn before it keeps its own
		// too, because there is nothing to fold it onto.
		const before = turns[turns.length - 1];
		if (restored.status === "sent" && restored.mode === "steer" && !restored.reply && before?.status === "answered") {
			before.steers = [
				...(before.steers ?? []),
				{ text: restored.text, at: restored.at, ...(restored.images ? { images: restored.images } : {}) },
			];
			// A turn that already carries a timeline keeps the folded steer on it too.
			if (Array.isArray(before.timeline)) {
				before.timeline.push({ kind: "steer", text: restored.text, at: restored.at, ...(restored.images ? { images: restored.images } : {}) });
			}
			continue;
		}
		turns.push(restored);
	}
	return turns;
}



function hasHarnessLock(thread) {
	return Boolean(thread.harnessLocked || thread.sessionId || (thread.turns?.length ?? 0) > 0);
}

export function restoredThread(raw, folder) {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null;
	const runtime = normalizeRuntime(raw);
	const turns = restoredTurns(raw.turns, runtime.harness);
	const rect = cleanRect(raw.rect);
	/** The thread as its file describes it, before the one repair a legacy file needs. */
	const thread = {
		id: raw.id,
		title: typeof raw.title === "string" && raw.title ? raw.title : "thread",
		sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null,
		status: "idle",
		...runtime,
		harnessLocked: hasHarnessLock(raw),
		...(runtime.harness === "pi" && raw.stats && typeof raw.stats === "object" ? { stats: raw.stats } : {}),
		at: Number.isFinite(raw.at) ? raw.at : Date.now(),
		turns,
		queued: [],
		...(rect ? { rect } : {}),
		...savedStickers(raw.stickers),
		...(typeof raw.namedBy === "string" && raw.namedBy ? { namedBy: raw.namedBy } : {}),
		...(raw.mini ? { mini: true } : {}),
		...(typeof raw.threadRoot === "string" && raw.threadRoot ? { threadRoot: raw.threadRoot } : {}),
		...(typeof raw.parentThread === "string" && raw.parentThread ? { parentThread: raw.parentThread } : {}),
		...(raw.collectParent && raw.collectParent === raw.parentThread ? { collectParent: raw.collectParent } : {}),
		...(Number.isFinite(raw.depth) ? { depth: raw.depth } : {}),
		...(Array.isArray(raw.after) ? { after: raw.after.filter((id) => typeof id === "string") } : {}),
		...(ROLE_NAMES.includes(raw.role) ? { role: raw.role } : {}),
		...(MODE_NAMES.includes(raw.mode) ? { mode: raw.mode } : {}),
		...(MODE_NAMES.includes(raw.runMode) ? { runMode: raw.runMode } : {}),
		...(PATH_NAMES.includes(raw.path) ? { path: raw.path } : {}),
		...(raw.pathChosenBy === "human" || raw.pathChosenBy === "auto" || raw.pathChosenBy === "board"
			? { pathChosenBy: raw.pathChosenBy }
			: {}),
		...(typeof raw.type === "string" && raw.type ? { type: raw.type } : {}),
		// The tree is not made again after a restart: it is on disk, and its branch is where the work is.
		...(raw.worktree && typeof raw.worktree === "object" && typeof raw.worktree.path === "string"
			? { worktree: raw.worktree }
			: {}),
		// Boards saved before this was a plain flag said `behind: <cardId>`; the id is not needed now that
		// ownership decides which cards a thread answers for.
		...(raw.hidden === true || (typeof raw.behind === "string" && raw.behind) ? { hidden: true } : {}),
		// When the human put its card away, so the rail can offer it back. A thread that is only hidden
		// because a card is where it is read was never closed by anyone.
		...(Number.isFinite(raw.closedAt) ? { closedAt: raw.closedAt } : {}),
		folder,
	};
	// A board written before a closed card carried a mark said only `hidden`, which a child that answers
	// for a card also says. A hidden thread with no card behind it was put away by the human, so it is
	// offered back like one rather than staying lost in a file nobody can reach.
	if (thread.hidden && !thread.threadRoot && !thread.closedAt) thread.closedAt = thread.at;
	// A legacy turn with steered words and no timeline recovers their order from the
	// session transcript once, here after restoration (and after the fold inside it):
	// only when every saved word matches one record, and never over a timeline the file
	// already carries. A missing transcript leaves the turn as the file wrote it.
	// Eligibility is decided before any session lookup, so a thread with nothing
	// recoverable does no session I/O.
	if (typeof folder === "string" && folder && isPiSession(thread) && thread.sessionId && hasRecoverableTurn(thread.turns)) {
		try {
			const file = sessionFile({ id: workspaceId(folder), folder }, thread);
			if (file) recoverTurnTimelines(thread.turns, file);
		} catch {
			// Recovery is opportunistic; a board must still load.
		}
	}
	return thread;
}



/** The tabs of a card that asked several questions, kept as far as the file makes sense. */
function restoredQuestions(raw) {
	return raw
		.filter((one) => one && typeof one === "object" && typeof one.question === "string" && Array.isArray(one.options))
		.map((one) => ({
			question: one.question,
			options: one.options.filter((option) => typeof option === "string"),
			...(one.multiple === true ? { multiple: true } : {}),
			allowFreeText: one.allowFreeText !== false,
		}));
}



/** The sizes a card may be drawn in. A file naming anything else is read as a card of no size. */
const CARD_SIZES = ["compact", "normal", "wide", "tall"];

/** Rebuild a plain card from its file. One without the body its type needs is nothing, so it goes. */
export function restoredPlainCard(raw, harness: Harness = "pi") {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null;
	// Source cards are retired: a saved one is dropped on load, its file lives in the drawer now.
	if (raw.type === "source") return null;
	// Files written before html cards existed carried notes under their own key and no type.
	const type = raw.type === "html" || raw.type === "question" ? raw.type : "note";
	if (type === "note" && typeof raw.markdown !== "string") return null;
	if (type === "html" && typeof raw.html !== "string") return null;
	// A question is a card with words on it: several of them, or the one the flat fields carry.
	const asked = Array.isArray(raw.questions) ? restoredQuestions(raw.questions) : [];
	if (type === "question" && typeof raw.question !== "string" && !asked.length) return null;
	const rect = cleanRect(raw.rect);
	const card = {
		id: raw.id,
		type,
		title: typeof raw.title === "string" && raw.title ? raw.title : type,
		at: Number.isFinite(raw.at) ? raw.at : Date.now(),
		...(type === "note"
			? { markdown: raw.markdown }
			: type === "html"
				? { html: raw.html }
				: asked.length
					? { questions: asked }
					: { question: raw.question, options: Array.isArray(raw.options) ? raw.options.filter((one) => typeof one === "string") : [] }),
		// A question is answered by an agent that was waiting for it, and that agent is gone: whatever
		// the file says, a restored question is settled.
		...(type === "question"
			? {
					status: "expired",
					allowFreeText: raw.allowFreeText !== false,
					...(raw.multiple === true ? { multiple: true } : {}),
					...(Array.isArray(raw.answers) ? { answers: raw.answers.filter((one) => typeof one === "string") } : {}),
				}
			: {}),
		...(typeof raw.answer === "string" ? { answer: raw.answer } : {}),
		...(Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
		...(Number.isFinite(raw.line) ? { line: raw.line } : {}),
		...(typeof raw.key === "string" && raw.key ? { key: raw.key } : {}),
		...(typeof raw.threadRoot === "string" && raw.threadRoot ? { threadRoot: raw.threadRoot } : {}),
		...(typeof raw.ownerThread === "string" && raw.ownerThread ? { ownerThread: raw.ownerThread } : {}),
		...(() => {
			const turns = restoredTurns(raw.turns, harness);
			return turns.length ? { turns } : {};
		})(),
		...(rect ? { rect } : {}),
		...savedStickers(type === "note" ? raw.stickers : undefined),
		...(raw.mini ? { mini: true } : {}),
		...(Array.isArray(raw.after) ? { after: raw.after.filter((id) => typeof id === "string") } : {}),
		...(CARD_SIZES.includes(raw.size) ? { size: raw.size } : {}),
		...(raw.pinned === true ? { pinned: true } : {}),
	};
	return card;
}



/**
 * The shape the board files away: a spawned child's thread, hidden and carrying `closedAt`, kept for the
 * rail to offer back. A thread the human started and one they closed by hand carry `hidden` and `closedAt`
 * too, and are neither counted against `MAX_PUT_AWAY_CHILDREN` nor dropped by it — `parentThread` is what
 * tells the two apart. It is written once because the cap a session enforces and the cap a load enforces
 * have to count the same rows: a thread counted but not droppable is a thread and its turns lost.
 */
export function putAwayByBoard(thread) {
	return Boolean(thread?.hidden && thread?.closedAt && thread?.parentThread);
}



/**
 * A hidden thread with nothing left to draw it through is dropped, and one the rail still lists is not.
 *
 * A card and the child that answers for it belong together, and a saved file can part them, so a hidden
 * thread that owned no card would come back to a board that can never show it. A thread carrying
 * `closedAt` is the exception: it is in the rail's closed list, which is the one place the human can
 * bring it back from, and a child the board put away by itself has no cards and no other record.
 */
export function pruneHiddenThreads(board) {
	for (const thread of [...board.threads.values()]) {
		if (thread.hidden && !thread.closedAt && !ownedCards(board, thread.id).length) board.threads.delete(thread.id);
	}
}



/** Load a workspace's board into memory, or hand back the one already there. */
export function boardFor(workspace) {
	const existing = boards.get(workspace.id);
	if (existing) {
		// A workspace that has simply been opened again keeps its place in the recent list.
		existing.folder = workspace.folder;
		existing.name = workspace.name;
		return existing;
	}
	/** @type {Board} */
	const board = {
		id: workspace.id,
		folder: workspace.folder,
		name: workspace.name,
		threads: new Map(),
		cards: new Map(),
		cardLinks: [],
		askers: new Map(),
		activity: [],
		children: new Map(),
		clients: new Set(),
		trees: [],
		// What `ctrl+z` puts back: the last cards a close took off the board. It lives while the daemon
		// does, because a card restored after a restart would come back to a board that never missed it.
		trash: [],
		saveTimer: null,
	};
	// An unwritable or unsafe project home is a clear error here, never an unsaved in-memory board
	// that only looks real until the first save is dropped. A folder that is gone is reported
	// stale by the crossroads (`describeWorkspace`) rather than created as a side effect here.
	if (workspace.folder && !isScratchFolder(workspace.folder) && existsSync(workspace.folder) && statSync(workspace.folder).isDirectory()) {
		ensureProjectStateDir(workspace.folder);
		// A restored board reaches here without the explicit open route, so the local excludes are
		// ensured on this path too: both `.agents/` and `.pi-studio/` stay out of git status.
		ensureStateExcludes(workspace.folder);
		importLegacyProjectState(workspace);
	}
	const saved = readJsonFile(boardFile(workspace), null);
	// A board is born with the crossroads' defaults; its own file takes over from there. Boards saved
	// before this was called `config` kept the same three fields under `defaults`.
	const storedConfig = saved?.config && typeof saved.config === "object" ? saved.config : saved?.defaults;
	const born = storedConfig && typeof storedConfig === "object" ? storedConfig : {};
	const { harness, provider, model, thinking, ...settings } = { ...homeDefaults, ...born };
	// The runtime is one choice. Missing fields on a saved board never inherit from Home.
	board.config = { ...settings, ...normalizeRuntime(saved ? born : homeDefaults) };
	if (Array.isArray(saved?.trees)) {
		board.trees = saved.trees.filter(
			(tree) =>
				tree &&
				typeof tree.path === "string" &&
				// A tree still on its detached base was never given a branch, and is a tree all the same.
				(tree.branch === undefined || typeof tree.branch === "string") &&
				typeof tree.base === "string" &&
				tree.base.length > 0,
		);
	}
	if (saved && saved.version === STATE_VERSION && Array.isArray(saved.threads)) {
		// A child the board put away is filed with the board it was put away on: it carries `closedAt`, owns no
		// cards and is only there for the rail to offer back. Its own cap keeps the newest of them, and keeping
		// them out of the board's ceiling is what stops them from pushing the human's threads out of the file
		// as they accumulate. What counts is the one shape `putAwayByBoard` describes, so the human's own closed
		// threads are neither cut by this cap nor taken from the file with their turns.
		const filed = [
			...saved.threads.filter((raw) => !putAwayByBoard(raw)).slice(-MAX_THREADS),
			// Newest by close, which is what the cap promises: a child spawned early and put away last is not the
			// first to go just because it was written to the file first.
			...saved.threads.filter(putAwayByBoard).sort((a, b) => a.closedAt - b.closedAt).slice(-MAX_PUT_AWAY_CHILDREN),
		];
		for (const raw of filed) {
			const thread = restoredThread(raw, workspace.folder);
			if (thread && !board.threads.has(thread.id)) board.threads.set(thread.id, thread);
		}
		// A board written before source cards existed kept its notes under `notes`.
		const plain = Array.isArray(saved.cards) ? saved.cards : Array.isArray(saved.notes) ? saved.notes : [];
		for (const raw of plain.slice(-MAX_PLAIN_CARDS)) {
			const owner = board.threads.get(raw?.ownerThread);
			const card = restoredPlainCard(raw, owner?.harness);
			if (card && !board.cards.has(card.id)) {
				board.cards.set(card.id, card);
				if (owner && card.turns?.length) owner.harnessLocked = true;
			}
		}
		for (const row of (Array.isArray(saved.activity) ? saved.activity : []).slice(-MAX_ACTIVITY)) {
			if (row && typeof row.id === "string" && row.status !== "running") board.activity.push(row);
		}
		// A card and the child that answers for it belong together, and pruning can part them. Repair it
		// here rather than let a card quietly re-fork because a thread id in it means nothing.
		pruneHiddenThreads(board);
		board.cardLinks = retainedCardLinks(board, saved.cardLinks);
		// The tree is the board's record, so a thread points at that object rather than a copy of it.
		for (const thread of board.threads.values()) {
			const held = thread.worktree?.path ? board.trees.find((tree) => tree.path === thread.worktree.path) : null;
			if (held) thread.worktree = held;
		}
		for (const card of board.cards.values()) {
			if (card.ownerThread && !board.threads.has(card.ownerThread)) delete card.ownerThread;
		}
	}
	boards.set(board.id, board);
	// The startup sweep. A board is built the first time something opens it, and no child of it exists
	// yet, so every tree its file still names is one no live thread is working in. A sweep that throws
	// must not cost the board its load, so the board is handed back either way. It runs once the response
	// that opened the board can be drawn: a sweep is a git call per tree and the first paint must not wait
	// for git.
	setImmediate(() => {
		try {
			if (sweepTrees(board).length) scheduleSave(board);
		} catch (error) {
			// The sweep may already have spliced records out of `board.trees` before it threw, so the board in
			// memory is no longer what the file says. A save is scheduled to bring the two back together.
			scheduleSave(board);
			console.error(`pi-studio: the startup sweep of ${board.name} failed: ${error.message}`);
		}
	});
	return board;
}



/** The board a request is about, from `?workspace=`; answers 409 itself when there is none. */
export function boardFrom(url, res) {
	const id = url.searchParams.get("workspace") ?? "";
	const workspace = workspaceById(id);
	if (!workspace) {
		fail(res, 409, "no such workspace");
		return null;
	}
	try {
		return boardFor(workspace);
	} catch (error) {
		fail(res, 503, `project state could not be opened: ${error.message}`);
		return null;
	}
}


export const MAX_ACTIVITY = 300;


export const MAX_THREADS = 200;


export const MAX_PLAIN_CARDS = 200;
