// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * A message into a thread, and the bookkeeping that decides which cards a turn owns.
 */
import { answer, fail, readJson } from "../../http.ts";
import { cardIndex } from "./index.ts";
import { boardStatusBlock } from "./status.ts";
import { cardPreamble, field, refusal, threadPreamble } from "./thread.ts";
import { randomUUID } from "node:crypto";
import { runtimeDefaults } from "../../workspaces.ts";
import { MODEL_UNASSIGNED, normalizeRuntime } from "../../models.ts";
import { card, update, updateCard } from "../../bus.ts";
import { acceptedImages, thumbImages } from "../../cards.ts";
import { appendTimelineSteer, liveTurn, prompt, steerThread } from "../../child/run.ts";
import { holdThreadInput, isCompacting } from "../../waiters.ts";
import { cancelAutoClose } from "./lifecycle.ts";
import { chipSections, MAX_CHIPS } from "./chips.ts";



/**
 * One turn as the child reads it: what the board has to say, the commands the human picked, then a named
 * line where the human's words begin. Each section is bracketed by whoever made it and the sections are
 * divided by `---`, so a model never reads the human's request as one more thing the board said, a quoted
 * card as an order, or a skill as something the human wrote.
 *
 * The human's section is always named, even when nothing precedes it: the same shape on every turn is
 * what makes the name mean something, and a turn that changed shape would be the one read as an order.
 */
function boardSections(board, preamble, naming, text, commands = "", threads = "") {
	const sections = [cardIndex(board), threads, preamble, naming]
		.map((one) => String(one ?? "").replace(/\s+$/, ""))
		.filter(Boolean);
	// The chips sit closest above the words: the message is the pair, and a skill's instructions were written
	// to be read against what the human then asked for.
	return [...sections, commands, `[user message]\n${text}`].filter(Boolean).join("\n---\n");
}



/**
 * The chip names a message carries, in the order the human arranged them, or the sentence it is refused
 * with. A list longer than the composer draws was built by something other than the composer, and trimming
 * it would run commands the human never saw. A leading slash goes as `/command` drops it, so a chip and a
 * typed name are read the same way.
 */
function pickedNames(held) {
	if (held === undefined || held === null) return [];
	if (!Array.isArray(held)) return "commands must be a list of command names";
	if (held.length > MAX_CHIPS) return `a message carries at most ${MAX_CHIPS} commands`;
	const names = [];
	for (const one of held) {
		const name = typeof one === "string" ? one.trim().replace(/^\//, "") : "";
		if (!name) return "a chip with no command name";
		names.push(name);
	}
	return names;
}



export async function onMessage(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	let sent;
	try {
		sent = await messageOnBoard(board, body);
	} catch (error) {
		return void fail(res, error.status ?? 500, error.message);
	}
	answer(res, 200, sent);
}



/**
 * A message into a thread, and the turn it was written on.
 *
 * It is the service behind `POST /message` and behind the `threads.prompt` a plugin calls, so a plugin's
 * words reach the thread the way the human's do: the board's sections above the human's own line, the
 * turn drawn on the card, and a thread already answering queues the message behind its run unless the
 * caller steers it into the one in flight. A refusal throws with the status the route would have
 * answered.
 */
export async function messageOnBoard(board, body) {
	const text = typeof body.text === "string" ? body.text.trim() : "";
	// A message may be pictures alone: the words are what a turn says, and a screenshot says something.
	const images = acceptedImages(body.images);
	// The commands the human arranged as chips beside the words, in their order: names the menu offered, and
	// the whole list rides this one message.
	const picked = pickedNames(body.commands);
	if (typeof picked === "string") throw refusal(400, picked);
	// Chips alone are still something to say: a skill's file and the instruction to read it are the request.
	if (!text && !images.length && !picked.length) throw refusal(400, "empty message");
	// What the turn remembers of them, which is the thumbnail and not the bytes.
	const thumbs = thumbImages(images);
	const mode = body.mode === "steer" ? "steer" : "queue";
	const asked = typeof body.cardId === "string" ? body.cardId : "";
	const fork = body.fork === true;
	// What a message names beside the one it answers. Each is quoted into the prompt below, so one message
	// can put several things in front of the agent at once: a note it wrote, a source it read, a question
	// it is answering, and a thread whose last turns matter. A thread that already answered on this card
	// holds its conversation in its own session, so it only needs the card; a named thread is quoted last
	// turns and all, bounded, so a message can point at it.
	const named = [
		...(new Set(Array.isArray(body.refs) ? body.refs.filter((id) => typeof id === "string" && id) : [])),
	]
		.filter((id) => id !== asked)
		.slice(0, 8);
	// A thread answers about itself. A card without a child — a note, a source, a question — is asked
	// of the thread that made it, quoted, so the agent that wrote it is the one that answers. A fork,
	// or a thread that has since ended, starts a thread of its own under the card instead.
	const askedCard = asked ? board.cards.get(asked) : undefined;
	let thread = asked && !askedCard ? board.threads.get(asked) : undefined;
	if (asked && !askedCard && !thread) throw refusal(409, "no such card");
	// Only the thread that already answers for a card keeps the question on that card. A fork, or a card
	// nobody answers for, gets a thread of its own, and a thread card is where its turns belong.
	let answeredByOwner = false;
	let owner;
	if (askedCard && !fork) {
		// Boards written before ownership was its own field have only the thread that made the card.
		const ownerId = askedCard.ownerThread ?? askedCard.threadRoot;
		owner = ownerId ? board.threads.get(ownerId) : undefined;
		if (owner && owner.status !== "dead") {
			thread = owner;
			answeredByOwner = true;
		}
	}
	if (thread?.status === "dead") throw refusal(409, "thread ended");
	const runtime = thread ?? (owner ? normalizeRuntime(owner) : runtimeDefaults(board));
	if (runtime.harness === "agy" && picked.length) throw refusal(409, "command chips are only available in Pi threads");
	if (!runtime.provider || !runtime.model) throw refusal(409, MODEL_UNASSIGNED);
	const preamble = askedCard ? cardPreamble(askedCard, !answeredByOwner) : "";
	// What the message names, in the order the human named it: the agent reads the same words the board
	// shows, and the card it is asked about comes first.
	const naming = named
		.map((id) => {
			const held = board.cards.get(id);
			if (held) return cardPreamble(held, false);
			const heldThread = board.threads.get(id);
			return heldThread ? threadPreamble(heldThread) : "";
		})
		.filter(Boolean)
		.join("");
	if (!thread) {
		// Two shapes, and only one of them is drawn. A card nobody answers for gets a hidden child: the
		// child answers for the card and is not drawn, because the card already is the surface this
		// conversation is read on. A fork asks for the opposite — a new thread beside that card — so it
		// is drawn as a card of its own, cascades under the card it was asked about, and leaves that card
		// to its owner.
		const title = askedCard?.title ?? text;
		thread = {
			id: randomUUID(),
			title: title.slice(0, 60),
			sessionId: null,
			status: "idle",
			...runtime,
			at: Date.now(),
			turns: [],
			queued: [],
			...(askedCard ? { threadRoot: askedCard.id } : {}),
			...(askedCard && !fork ? { hidden: true } : {}),
			folder: board.folder,
		};
		board.threads.set(thread.id, thread);
		if (thread.hidden) {
			// The thread that answers for a card owns it, so every later comment on the card is answered
			// by this child, which is what makes it the card's thread.
			askedCard.ownerThread = thread.id;
			updateCard(board, askedCard);
		} else {
			// A thread with a card of its own is drawn; a child behind a card is announced through it.
			card(board, thread);
		}
	}
	// Preparing chips can overlap the previous run finishing. Keep the thread open until dispatch.
	cancelAutoClose(thread);
	const releaseInput = holdThreadInput(thread);
	let chipped;
	try {
		chipped = picked.length ? await chipSections(board, thread, picked) : { sections: "" };
	} finally {
		releaseInput();
	}
	if ("error" in chipped) throw refusal(chipped.status, chipped.error);
	// Preparing the chips awaited: the thread may have been collected in that window, and dispatching
	// on the stale object would bring its worktree back.
	if (board.threads.get(thread.id) !== thread || thread.status === "dead") throw refusal(409, "thread ended");

	// The card shows what the human typed; the child is told what card it is about. The answer is kept
	// where it will be read: a thread that is drawn has a card of its own, the field is docked in that
	// card, and the answer belongs under the words that asked for it. So a note, source or question is
	// only quoted, never written on — the entry stays the artifact the child made, and the question and
	// the answer are read on the card of the thread that answered. A fork is such a thread now. Only a
	// child a card nobody answers for got has no card of its own, so the card is the only place its turn
	// can be read, and it keeps the turn there.
	// A message may be chips alone. The card shows what the human picked, and the agent is told in words,
	// because a human section holding a bare `/name` reads as a command to run a second time.
	const words = text || "(the human sent no words; the commands above are the request)";
	const said = text || picked.map((one) => `/${one}`).join(" ");
	// The board's phases are orientation for a thread's first words only: stale by the time the thread
	// answers, so freshness has to come from pulling get_board_status before a cooperative act. The first
	// compose takes them and remembers, because a hidden thread never grows its own turns — its turns
	// sit on the card it answers for — so turn counts cannot say which message is the first.
	let opening = "";
	if (!thread.parentThread && thread.opening === undefined) {
		opening = boardStatusBlock(board, thread.id);
		thread.opening = opening;
	}
	const message = boardSections(board, preamble, naming, words, chipped.sections, opening);
	const holding = askedCard && thread.hidden ? askedCard : null;
	let target = null;
	let index;
	// A compaction in flight is a busy thread too, even though no run is answering: the child is
	// summarising and would refuse a prompt, so a message in that window waits in the queue and goes
	// when the summary ends, the way one behind a run waits for it to settle.
	const running = thread.status === "running";
	const compactingNow = isCompacting(thread);
	// A steer that joins the run in flight is part of the turn that run is answering, not a turn of
	// its own: the run's reply is written onto that turn, so a steer appended after it would be drawn
	// below the very answer it helped shape and read as a follow-up nobody answered. The words are
	// kept on the answering turn instead, ahead of its reply. `liveTurn` alone is not the test — with
	// no answering turn named it falls back to the newest turn — so this asks for the run's own turn
	// by name, and a steer with no run naming one keeps a turn of its own below rather than lose its
	// words onto a turn no run is answering.
	const steersLive = running && mode === "steer" && thread.harness !== "agy";
	const joined = steersLive && thread.answering ? liveTurn(board, thread) : null;
	if (joined?.turn) {
		const answering = joined.turn;
		const steer = { text: said.slice(0, 4000), at: Date.now(), ...(thumbs.length ? { images: thumbs } : {}) };
		answering.steers = [...(answering.steers ?? []), steer];
		// At arrival, beside the legacy list: a steer between two assistant messages is
		// between them on the timeline, not ahead of every answer the run wrote.
		appendTimelineSteer(answering, steer);
		index = thread.answering.turn;
		if (joined.card) updateCard(board, joined.card);
		else update(board, thread);
	} else if (holding) {
		holding.turns = holding.turns ?? [];
		// A steer during a compaction has no run to join, so it waits like any queued message.
		holding.turns.push({
			text: said.slice(0, 4000),
			status: steersLive ? "sent" : "queued",
			mode,
			at: Date.now(),
			...(thumbs.length ? { images: thumbs } : {}),
		});
		index = holding.turns.length - 1;
		target = { cardId: holding.id, turn: index };
		updateCard(board, holding);
	} else {
		thread.turns.push({
			text: said.slice(0, 4000),
			status: steersLive ? "sent" : "queued",
			mode,
			at: Date.now(),
			...(thumbs.length ? { images: thumbs } : {}),
		});
		index = thread.turns.length - 1;
		// The thread's own turn is named by its index alone: there is no card holding it.
		target = { turn: index };
		update(board, thread);
	}
	if (steersLive || (thread.harness === "agy" && mode === "steer" && (running || compactingNow))) {
		const { disposition } = steerThread(board, thread, message, images, { text: said, preamble, naming, threads: opening, skills: chipped.sections, target });
		return { id: thread.id, turn: index, disposition };
	} else if (running || compactingNow) {
		// The card quote is kept beside the words the human typed, so a message still waiting can be
		// rewritten without losing what the child needs to know about the card it is about.
		// The pictures wait with the words: a run that has not read them yet is not told about them twice.
		thread.queued.push({ message, text: said, preamble, naming, threads: opening, skills: chipped.sections, target, ...(images.length ? { images } : {}) });
	} else {
		prompt(board, thread, message, target, images, said);
	}
	return { id: thread.id, turn: index };
}



/**
 * A message that is still waiting behind a run, named the way the browser has it: the card the turn is
 * drawn on, and its place in that card's conversation. A thread's own card names the thread, a card a
 * hidden child answers for names the card; the two differ only in which turn list holds the turn.
 */
function waitingMessage(board, body) {
	const cardId = field(body.cardId, 100);
	const at = Number(body.turn);
	if (!cardId || !Number.isInteger(at) || at < 0) return {};
	// Not `threadForRuntime`: it lives in lifecycle.ts, which imports this file, and a cycle is a poor
	// trade for four lines of lookup.
	const held = board.cards.get(cardId);
	const owner = held ? (held.ownerThread ?? held.threadRoot) : cardId;
	const thread = owner ? board.threads.get(owner) : undefined;
	if (!thread) return {};
	const target = held ? { cardId, turn: at } : { turn: at };
	const entry = (thread.queued ?? []).find(
		(next) => typeof next !== "string" && next.target?.turn === at && (next.target.cardId ?? "") === (target.cardId ?? ""),
	);
	return { thread, target, entry };
}



/** The turn a queued message is drawn in, wherever it is held. */
function queuedTurn(board, thread, target) {
	if (!target.cardId) return thread.turns[target.turn];
	return board.cards.get(target.cardId)?.turns?.[target.turn];
}



/** The surface the queue changed on: the card that holds the turn, or the thread's own card. */
function showQueue(board, thread, target) {
	const held = target.cardId ? board.cards.get(target.cardId) : undefined;
	if (held) updateCard(board, held);
	else update(board, thread);
}



/**
 * Rewriting a message the child has not been told yet. The words go into the queue and into the turn the
 * card draws, so the two never disagree about what is about to be sent.
 */
export async function onMessageEdit(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const text = typeof body.text === "string" ? body.text.trim() : "";
	if (!text) return void fail(res, 400, "empty message");
	const { thread, target, entry } = waitingMessage(board, body);
	if (!thread) return void fail(res, 409, "no such thread");
	if (!entry) return void fail(res, 409, "that message is not waiting: the child has it");
	entry.text = text.slice(0, 4000);
	// Only the human's own words change: the card and thread quotes the message was queued with stay as
	// they were. The board section is built again, so the message keeps what it named until the child
	// reads it.
	entry.message = boardSections(board, entry.preamble ?? "", entry.naming ?? "", entry.text, entry.skills ?? "", entry.threads ?? "");
	const turn = queuedTurn(board, thread, target);
	if (turn) turn.text = entry.text;
	showQueue(board, thread, target);
	answer(res, 200, { text: entry.text });
}



/**
 * Taking a message back before the child is told it. The turn is not drawn: the client skips it, because
 * the human who took the message back asked for it to go. It stays on the daemon's side, marked `stopped`
 * with `error: "withdrawn"`, because that mark is what the client reads to skip it, and because every
 * other row is still addressed by the index it was given.
 */
export async function onMessageDrop(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const { thread, target, entry } = waitingMessage(board, body);
	if (!thread) return void fail(res, 409, "no such thread");
	if (!entry) return void fail(res, 409, "that message is not waiting: the child has it");
	thread.queued.splice(thread.queued.indexOf(entry), 1);
	const turn = queuedTurn(board, thread, target);
	if (turn) {
		turn.status = "stopped";
		turn.error = "withdrawn";
	}
	showQueue(board, thread, target);
	answer(res, 200, { withdrawn: target.turn });
}



/**
 * Promoting a message that is still waiting behind a live run into a steer on that run. On Pi the
 * message leaves the queue and joins the run's answering turn, the same way a steer sent directly
 * does; its old queued turn is marked `withdrawn` so the client hides it without shifting any later
 * queued turn's index. On agy, which cannot steer a live prompt, it moves ahead of ordinary queued
 * messages as `queued_next`.
 */
export async function onMessageSteer(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const { thread, target, entry } = waitingMessage(board, body);
	if (!thread) return void fail(res, 409, "no such thread");
	if (!entry) return void fail(res, 409, "that message is not waiting: the child has it");
	const images = Array.isArray(entry.images) ? entry.images : [];
	if (thread.harness === "agy") {
		if (thread.status !== "running" && !isCompacting(thread)) {
			return void fail(res, 409, "no run in flight to steer");
		}
		const turn = queuedTurn(board, thread, target);
		if (turn?.mode === "steer") {
			showQueue(board, thread, target);
			answer(res, 200, { steered: target.turn, turn: target.turn, disposition: "queued_next" });
			return;
		}
		thread.queued.splice(thread.queued.indexOf(entry), 1);
		if (turn) turn.mode = "steer";
		const { disposition } = steerThread(board, thread, entry.message, images, {
			text: entry.text,
			preamble: entry.preamble,
			naming: entry.naming,
			threads: entry.threads,
			skills: entry.skills,
			target,
		});
		answer(res, 200, { steered: target.turn, turn: target.turn, disposition });
		return;
	}
	if (thread.status !== "running") {
		return void fail(res, 409, isCompacting(thread) ? "cannot steer while compacting" : "no run in flight to steer");
	}
	const child = board.children.get(thread.id);
	if (!child?.stdin?.writable) {
		return void fail(res, 409, "no live child to steer");
	}
	const { disposition } = steerThread(board, thread, entry.message, images);
	thread.queued.splice(thread.queued.indexOf(entry), 1);
	const turn = queuedTurn(board, thread, target);
	const thumbs = thumbImages(images);
	const joined = thread.answering ? liveTurn(board, thread) : null;
	let steeredTurn = target.turn;
	if (joined?.turn) {
		const answering = joined.turn;
		const steer = {
			text: String(entry.text ?? "").slice(0, 4000),
			at: Date.now(),
			...(thumbs.length ? { images: thumbs } : {}),
		};
		answering.steers = [...(answering.steers ?? []), steer];
		appendTimelineSteer(answering, steer);
		steeredTurn = thread.answering.turn;
		if (turn) {
			turn.status = "stopped";
			turn.error = "withdrawn";
		}
		if (joined.card) updateCard(board, joined.card);
		else update(board, thread);
		if ((joined.card?.id ?? "") !== (target.cardId ?? "")) showQueue(board, thread, target);
	} else {
		if (turn) {
			turn.status = "sent";
			turn.mode = "steer";
		}
		showQueue(board, thread, target);
	}
	answer(res, 200, { steered: target.turn, turn: steeredTurn, disposition });
}



/**
 * Every card this thread answers for carries its runtime, so a model or level change has to reach those
 * cards as well as the thread's own card. A card that is not told keeps showing the old model.
 */
/** The cards a thread answers for. In creation order, so the newest is last. */
export function ownedCards(board, threadId) {
	return [...board.cards.values()].filter((card) => card.ownerThread === threadId);
}



/** The card a hidden thread is read through: the newest one it answers for. */
export function homeCard(board, thread) {
	const owned = ownedCards(board, thread.id);
	return owned[owned.length - 1];
}



export function refreshOwned(board, thread) {
	for (const held of board.cards.values()) {
		if (held.ownerThread === thread.id) updateCard(board, held);
	}
}
