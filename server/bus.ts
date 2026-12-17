// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * Everything the board pushes at its tabs: the one broadcast, the resync a new tab asks for, and the
 * row helpers every route writes through.
 */
import { send } from "./http.ts";
import { boardMeta, cardFor, cardsFor, plainCardFor } from "./cards.ts";
import { homeCard } from "./routes/board/message.ts";
import { describeWorkspace, welcomeClients, workspaceList } from "./workspaces.ts";
import { MAX_ACTIVITY, scheduleSave } from "./store.ts";
import { capabilitiesForHarness } from "./types.ts";



export function broadcast(board, payload) {
	send(board.clients, payload);
}



/**
 * Whoever hears that a thread's run has ended, besides the tab that redraws its card. A run ends in one
 * place, so it is announced in one place, and a plugin's own events are built from that announcement
 * rather than from a second reading of the child's lines.
 */
const settleListeners = new Set();



/** Listen for a settled run. The returned function stops the listening. */
export function onThreadSettled(listener) {
	settleListeners.add(listener);
	return () => settleListeners.delete(listener);
}



/** A run has ended: `turn` is the turn it ended on, or nothing when it answered none. */
export function threadSettled(board, thread, turn) {
	for (const listener of [...settleListeners]) {
		try {
			listener(board, thread, turn);
		} catch (error) {
			// One listener that throws is that subscriber's problem, never the board's.
			console.error(`pi-studio: a settled listener failed: ${error.message}`);
		}
	}
}



/**
 * Whoever hears a running answer as it is written, besides the tab that repaints its card. A flush
 * already carries what the run has said so far, so a subscriber reads the same words the card shows
 * rather than a second reading of the child's lines.
 */
const streamListeners = new Set();



/** Listen for what a running answer says on its way. The returned function stops the listening. */
export function onThreadStream(listener) {
	streamListeners.add(listener);
	return () => streamListeners.delete(listener);
}



/** A running answer was flushed: `said` is the reply so far and the narration that led to it. */
export function threadStream(board, thread, said) {
	for (const listener of [...streamListeners]) {
		try {
			listener(board, thread, said);
		} catch (error) {
			// One listener that throws is that subscriber's problem, never the board's.
			console.error(`pi-studio: a stream listener failed: ${error.message}`);
		}
	}
}



/** Rebuild every open tab from the board as it stands, after something large changed at once. */
export function resync(board) {
	// A snapshot is everything a tab draws. The closed cards go in for the other half of the reason: a link to a
	// card this pass closed is stale, and a tab that hears no `closed` would offer to jump to a card that is gone.
	broadcast(board, {
		type: "snapshot",
		cards: cardsFor(board),
		cardLinks: board.cardLinks,
		closed: closedCards(board),
		activity: board.activity,
		meta: boardMeta(board),
	});
}



/** The activity rows of a thread that is still here and still alive. */
export function liveThreadIds(board) {
	const ids = new Set();
	for (const thread of board.threads.values()) if (thread.status !== "dead") ids.add(thread.id);
	return ids;
}



/** The crossroads shows counts, so it hears about every change that alters one. */
export function nudgeWelcome() {
	if (!welcomeClients.size) return;
	send(welcomeClients, { type: "workspaces", workspaces: workspaceList().map(describeWorkspace) });
}



export const card = (board, thread, extra = {}) => {
	broadcast(board, { type: "card", card: cardFor(thread, board), ...extra });
	scheduleSave(board);
	nudgeWelcome();
};


export const update = (board, thread) => {
	// A thread that answers for a card is not drawn: what changes is that card, and broadcasting the
	// thread would put a second card on the board for the same conversation.
	if (!thread.hidden) {
		broadcast(board, { type: "update", card: cardFor(thread, board) });
		return;
	}
	// A hidden thread is read through a card it answers for, so that card carries its state instead.
	const shown = homeCard(board, thread);
	if (shown) broadcast(board, { type: "update", card: plainCardFor(shown, board) });
	scheduleSave(board);
	nudgeWelcome();
};


/** A card without a child changes the same way, and is broadcast in its own shape. */
export const updateCard = (board, held) => {
	broadcast(board, { type: "update", card: plainCardFor(held, board) });
	scheduleSave(board);
	nudgeWelcome();
};



/** A row says which thread wrote it, so the rail can group a thread's work into one section. */
export const threadRef = (thread) => ({ id: thread.id, title: thread.title });



/**
 * Drop `over` rows, oldest first, from the ones that have already ended. A row still being written has
 * its end coming, and `patchRow` can only settle a row that is still in the list: a spawn that runs for
 * minutes while its children fill the rail used to lose the very row that reports it, so the tab kept a
 * clock on a call nothing was doing. Running rows go only when there is nothing else left to drop.
 */
function dropOldestRows(activity, over) {
	for (let at = 0; at < activity.length && over > 0; ) {
		if (activity[at].status === "running") {
			at += 1;
			continue;
		}
		activity.splice(at, 1);
		over -= 1;
	}
	if (over > 0) activity.splice(0, over);
}


export function addRow(board, row) {
	board.activity.push(row);
	if (board.activity.length > MAX_ACTIVITY) dropOldestRows(board.activity, board.activity.length - MAX_ACTIVITY);
	broadcast(board, { type: "activity", row });
}



export function patchRow(board, id, patch) {
	const row = board.activity.find((candidate) => candidate.id === id);
	if (!row) return;
	// A row learns what was cut in two steps, so a later patch adds to that list rather than replacing it.
	if (Array.isArray(patch.cut)) patch.cut = [...new Set([...(row.cut || []), ...patch.cut])];
	Object.assign(row, patch);
	broadcast(board, { type: "activity", row });
}



/**
 * A row as the board file keeps it. A picture a screenshot returned is worth the memory it takes while
 * the daemon runs, and not worth writing a megabyte of base64 into the state file every time, so the
 * file remembers only that there was one.
 */
export function diskRow(row) {
	if (!Array.isArray(row.images) || !row.images.length) return row;
	return { ...row, images: row.images.map(({ mime }) => ({ mime, dropped: true })) };
}



/**
 * The cards the human closed while they still held a conversation. They are not drawn, but the board
 * keeps them, so the rail can offer them back: a click that closed the wrong card costs one more click
 * rather than a session. A thread that is hidden because a card is where it is read was never closed
 * by anyone, so it is not here.
 */
export function closedCards(board) {
	return [...board.threads.values()]
		.filter((thread) => thread.hidden && thread.closedAt)
		.sort((a, b) => b.closedAt - a.closedAt)
		.map((thread) => ({
			id: thread.id,
			title: thread.title,
			closedAt: thread.closedAt,
			turns: thread.turns.length,
			harness: thread.harness ?? "pi",
			capabilities: { transcript: capabilitiesForHarness(thread.harness ?? "pi").transcript },
		}));
}
