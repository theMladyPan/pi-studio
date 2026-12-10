// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * The child itself: one `pi --mode rpc` per thread, the prompt that becomes a turn, and the stream a
 * turn answers with.
 */
import { childArgv, piCli } from "./argv.ts";
import { CARD_SHOWS, cardSettings } from "../card-settings.ts";
import { withCardLinks } from "../card-links.ts";
import { spawn } from "node:child_process";
import { ensureWorktree, shortId, workdirOf } from "../worktrees/make.ts";
import { handleChildLine, thinkingRuns } from "../thought.ts";
import { homeCard } from "../routes/board/message.ts";
import { childBaseUrl } from "../main.ts";
import { cardFor, plainCardFor, promptImages, threadError, thumbImages } from "../cards.ts";
import { StringDecoder } from "node:string_decoder";
import { lastLine, transientFailure } from "./describe.ts";
import { nameThread, titleFromRequest } from "../worktrees/name.ts";
import { broadcast, card, threadStream, update, updateCard } from "../bus.ts";
import { compacted } from "../waiters.ts";
import { modeChangeNote } from "./modes.ts";
import { MODEL_UNASSIGNED } from "../models.ts";
import { logChild } from "../logs.ts";
import { beginCommand, flushCommands, settleCommand } from "./command.ts";
import { cancelDialogs } from "./dialog.ts";
import { cancelAutoClose } from "../routes/board/lifecycle.ts";
import { randomUUID } from "node:crypto";
import { randomToken } from "../paths.ts";
import { join } from "node:path";
import { sessionFile } from "../session.ts";
import { scheduleSave } from "../store.ts";
import { agentScratch, isolateAgentProcessGroup } from "../agent-scratch.ts";

// A fresh child used only for standalone commands can have a session ID but no saved session.
const commandOnlyChildren = new WeakSet();

export function closeIdleChildForReload(board, thread) {
	const child = board.children.get(thread.id);
	if (!child?.stdin?.writable) return;
	if (commandOnlyChildren.has(child) && thread.sessionId && !sessionFile(board, thread.sessionId)) {
		// Never discard an established session ID: a missing transcript with history must stay an error.
		thread.sessionId = null;
		update(board, thread);
		scheduleSave(board);
	}
	child.stdin.end();
}



/** The thread's child, started on first use. One child per thread, reused until it exits. */
export function ensureChild(board, thread) {
	if (!thread.provider || !thread.model) throw new Error(MODEL_UNASSIGNED);
	// Every child starts with a tree of its own, whatever brought it here: a thread whose tree was retired
	// must never fall back to the folder the human works in.
	ensureWorktree(board, thread);
	const existing = board.children.get(thread.id);
	if (existing && existing.exitCode === null && existing.stdin?.writable) {
		// A mode reaches a thread as the prompt the process is started with and as the tools it is denied,
		// so a process started under another mode cannot serve the thread as it is now. Its input is ended
		// the way a settled run's is, and the next process starts under the mode the thread has now.
		if ((thread.runMode ?? thread.mode) === thread.mode) return existing;
		try {
			existing.stdin.end();
		} catch {
			// Already gone, which is what this wanted.
		}
		board.children.delete(thread.id);
	}
	const cli = piCli();
	// What this board asks of a card. The bridge reads these two, because a tool description is read at the
	// moment a model decides whether to call the tool, which is where a frequency rule earns its keep.
	const cards = cardSettings(board.config);
	const scratch = agentScratch().prepare(thread.id);
	const child = spawn(cli.command, [...cli.args, ...childArgv(board, thread, scratch)], {
		// A thread with a tree works in it: the child's whole notion of `here` is its own branch.
		cwd: workdirOf(board, thread),
		shell: false,
		// On POSIX, the group can still be checked after Pi exits if one of its tools outlives it.
		detached: isolateAgentProcessGroup,
		stdio: ["pipe", "pipe", "pipe"],
		// The bridge reads these: where the board is, what it may write to, whose card it is, and what the
		// board wants of a card.
		env: {
			...process.env,
			TMPDIR: scratch.tmp,
			TMP: scratch.tmp,
			TEMP: scratch.tmp,
			PI_STUDIO_LARGE_TMP: scratch.large,
			PI_STUDIO_URL: childBaseUrl(),
			// Its own token, not the daemon's: the daemon then knows which thread is calling instead of
			// trusting a field the caller wrote, and a child reaches only the routes a child may use.
			PI_STUDIO_TOKEN: (thread.token ??= randomToken()),
			PI_STUDIO_WORKSPACE: board.id,
			PI_STUDIO_THREAD: thread.id,
			PI_STUDIO_CARDS_VERBOSITY: cards.cardsVerbosity,
			PI_STUDIO_CARDS_OFF: CARD_SHOWS.filter((key) => cards[key] === "none").join(","),
		},
	});
	board.children.set(thread.id, child);
	if (!thread.sessionId && thread.status !== "running") commandOnlyChildren.add(child);
	// What this process was told to be. The next message compares it with the mode the thread has by then,
	// which is the only moment a change made mid-run can be seen and told to the model. A choice that was
	// waiting has landed here, and the board has to hear it now: nothing else speaks until the child's first
	// streamed event, and until then the card would still read the choice as on its way.
	const wasRunMode = thread.runMode;
	thread.runMode = thread.mode;
	if (wasRunMode !== thread.runMode) update(board, thread);
	// A child that died between two messages turns the next write into EPIPE. That is a card error,
	// not a daemon crash.
	child.stdin.on("error", (error) => threadError(board, thread, `child stdin failed: ${error.message}`));
	// A child replaced by a fresh one is not this thread's voice any more: its frames and exit are its own business.
	const mine = () => board.children.get(thread.id) === child;
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	child.stdout.on("data", (chunk) => {
		if (!mine()) return;
		buffer += decoder.write(chunk);
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) if (line.trim()) handleChildLine(board, thread, line);
	});
	// Stdout is protocol only; diagnostics arrive here. The tail is kept as well as logged, because a
	// child that dies at startup can say why in one line and the card should repeat it.
	child.stderr.on("data", (chunk) => {
		const text = String(chunk);
		thread.stderrTail = `${thread.stderrTail ?? ""}${text}`.slice(-1000);
		process.stderr.write(`[${board.name}/${thread.title}] ${text}`);
		// The same words in the daemon's log, under this thread's own source: a child's complaints are
		// what a stopped run is explained by, and they were only ever visible in the daemon's terminal.
		logChild(thread.id, text);
	});
	child.on("error", (error) => {
		flushCommands(child, `the child failed before it answered the command: ${error.message}`);
		if (!mine()) return;
		board.children.delete(thread.id);
		threadError(board, thread, `child failed to start: ${error.message}`);
	});
	child.on("close", (code, signal) => {
		scratch.closed();
		flushCommands(child, `the child exited before it answered the command (${signal ?? code})`);
		if (!mine()) return;
		board.children.delete(thread.id);
		// A compaction waits on this child's answer, and a child that exits first will never give one.
		// Nobody waiting means nothing happens, so this is said for every exit rather than guessed at.
		compacted(thread, { error: `the child exited before it answered (${signal ?? code})` });
		// A dialog this child was blocked on can never be answered now, so the question leaves the board.
		cancelDialogs(thread);
		// An exit after `agent_settled` is the orderly shutdown this daemon asked for. An exit while a
		// run is live is the child dying mid-answer.
		if (thread.status !== "running") return;
		const reason = /no session found/i.test(thread.stderrTail ?? "")
			? "the pi session behind this thread is gone — start a new thread"
			: /fork this session into current directory/i.test(thread.stderrTail ?? "")
				? "this thread's session was recorded in another folder and could not be carried into its worktree"
				: `child exited (${signal ?? code}) before it settled`;
		// A child that dies at startup says why on stderr, and that line is the whole explanation.
		const said = lastLine(thread.stderrTail);
		logChild(thread.id, said ? `${reason}: ${said}` : reason, "error", { exit: signal ?? code ?? "no code" });
		threadError(board, thread, said ? `${reason}: ${said}` : reason);
	});
	try {
		scratch.launched(child.pid);
	} catch (error) {
		// A failed lease write leaves the pending marker in place, so the sweeper cannot race this process.
		child.kill("SIGKILL");
		throw error;
	}
	// RPC mode emits no session header, so get_state is the only place a session id can come from.
	child.stdin.write(`${JSON.stringify({ id: "session", type: "get_state" })}\n`);
	return child;
}



/**
 * What is actually sent for a message: the note a mode change earns, then the words the card shows. Built
 * before the child is ensured, because ensuring it records the mode this run starts under, and the note is
 * about the mode the last one ran under.
 */
export function wireText(thread, text) {
	const note = thread.parentThread ? "" : modeChangeNote(thread.runMode, thread.mode);
	return note ? `${note}\n---\n${text}` : text;
}



/**
 * One prompt, either a new question or what was waiting behind the run in flight.
 *
 * `said` is what the human wrote, when the caller has it apart from what the child is sent: a message is
 * composed for the child — the card index, the chips' files, a labelled line above `[user message]` — and a
 * name taken from that composition is the label rather than the request. It defaults to `text`, because every
 * other caller sends words that are the request itself.
 */
export function prompt(board, thread, text, target = null, images = [], said = text) {
	// The tree is made here, before anything is spawned: this is the first moment the thread is going
	// to do something, and the child's working folder is decided by it.
	ensureWorktree(board, thread);
	// A thread with no name takes one from its first request: the request's own words at once, and a
	// better name from a fast model afterwards if it offers one.
	if (!thread.title) {
		thread.title = titleFromRequest(said) || shortId(thread);
		thread.namedBy = "request";
		update(board, thread);
		void nameThread(board, thread, said);
	}
	const message = wireText(thread, withCardLinks(board, text));
	// The turn this run answers, named here and not at the moment it is sent: a steer that joins the run
	// is kept on this turn, and a message sent again after a provider error has to land back on the words
	// that are being repeated.
	const answers = target ?? (thread.turns.length ? { turn: thread.turns.length - 1 } : null);
	// The pictures ride beside the words, as pi's RPC takes them: the base64 and the type it is.
	const pictures = promptImages(images);
	// What was sent, so the same words can go out again without being composed a second time.
	sentPrompts.set(thread.id, { message, images: pictures, target: answers, attempts: 0, timer: null });
	beginRun(board, thread, answers);
	try {
		const child = ensureChild(board, thread);
		child.stdin.write(
			`${JSON.stringify({ id: randomUUID(), type: "prompt", message, ...(pictures.length ? { images: pictures } : {}) })}\n`,
		);
	} catch (error) {
		threadError(board, thread, `could not send to the child: ${error.message}`);
	}
}



/**
 * Send the next message that is waiting behind whatever kept the thread busy, if there is one. A run
 * that settles and a compaction that ends both leave a queue behind them, and the message at its head
 * starts now: the two callers are one habit rather than two that have to be kept in step. It answers
 * whether a message was sent, so a caller with its own ending knows whether it still owes one.
 */
export function drainQueue(board, thread) {
	if (thread.status === "running" || thread.status === "dead") return false;
	const next = thread.queued?.shift();
	if (!next) return false;
	// An older board file queued plain strings; a card quote travels with the message now.
	const text = typeof next === "string" ? next : next.text;
	const target = typeof next === "string" ? null : (next.target ?? null);
	if (target) {
		// A card's turn and the thread's own turn differ only in where they are held.
		const held = target.cardId ? board.cards.get(target.cardId) : undefined;
		const waiting = held ? held.turns?.[target.turn] : thread.turns[target.turn];
		if (waiting) {
			waiting.status = "queued";
			if (held) updateCard(board, held);
			else update(board, thread);
		}
	} else {
		thread.turns.push({ text, status: "queued", mode: "queue", at: Date.now() });
		update(board, thread);
	}
	prompt(board, thread, typeof next === "string" ? next : next.message, target, typeof next === "string" ? [] : next.images);
	return true;
}



/**
 * The message last sent to a thread's child, and how many times it has been sent again since. It is kept
 * off the thread for two reasons: `/state` serialises whole threads, and the pictures ride with the message.
 */
const sentPrompts = new Map();


/** How many times one message is sent again after a failure the provider may not repeat. */
export const RETRY_LIMIT = 3;


/** A rate limit passes in seconds and an overloaded endpoint in a minute, so each wait is longer than the last. */
export const RETRY_DELAY_MS = [2_000, 5_000, 15_000];


/**
 * Send the same message again when the run died of something the provider may not repeat.
 *
 * It answers whether a retry was scheduled, and a scheduled retry means the run is not over: the thread keeps
 * reading as running, and the failed turn goes back to `sent` with the reason kept beside it. `whenSpent` is
 * called instead of the send when the retry is dropped in its wait — a stop pressed then, a kill, a thread
 * that moved on — because the caller still owes that run its ending.
 */
export function retryRun(board, thread, failed, whenSpent) {
	const pending = sentPrompts.get(thread.id);
	if (!pending || pending.timer) return false;
	// A run the human stopped or one that ran past its own clock is not sent again on its own.
	if (thread.timedOut) return false;
	if (!failed || failed.status !== "stopped" || !failed.error) return false;
	if (!transientFailure(failed.error)) return false;
	if (pending.attempts >= RETRY_LIMIT) return false;
	pending.attempts += 1;
	const wait = RETRY_DELAY_MS[Math.min(pending.attempts, RETRY_DELAY_MS.length) - 1];
	failed.status = "sent";
	failed.error = `provider error — sending the message again (${pending.attempts} of ${RETRY_LIMIT})`;
	// The failed attempt is not kept for the retry, the way `afterMessage` keeps no failed
	// text for it: the resend says it again, and both on the timeline would read twice.
	dropFailedTimelineEntry(thread, failed);
	thread.status = "running";
	update(board, thread);
	pending.timer = setTimeout(() => {
		pending.timer = null;
		// A message still wanted is one whose thread is still working and was not told to stop.
		if (thread.abortWanted || thread.status !== "running") {
			failed.status = "stopped";
			failed.streaming = false;
			failed.error = "stopped before the message could be sent again";
			update(board, thread);
			whenSpent();
			return;
		}
		resend(board, thread, pending, failed, whenSpent);
	}, wait);
	// A daemon going down with a retry waiting should not be held open by it.
	pending.timer.unref?.();
	return true;
}



/** The write a retry makes: the same words, on the same turn, through the child the failed run used. */
function resend(board, thread, pending, failed, whenSpent) {
	try {
		const child = ensureChild(board, thread);
		beginRun(board, thread, pending.target);
		failed.error = "sent again after a provider error";
		child.stdin.write(
			`${JSON.stringify({ id: randomUUID(), type: "prompt", message: pending.message, ...(pending.images.length ? { images: pending.images } : {}) })}\n`,
		);
	} catch (error) {
		threadError(board, thread, `could not send the message again: ${error.message}`);
		whenSpent();
	}
}



/**
 * The run a frame that begins one opens: whose turn it is writing, the caret on it, and the clock the card
 * counts.
 *
 * A message does this before it is sent. A command that pi answered `started` reaches it afterwards, because
 * at the moment of sending nobody knew whether a run would follow — and both end the same way, with a
 * `turn_end` that has to land on a named turn and an `agent_settled` that settles it, so the two paths are
 * one rather than two that have to be kept in step.
 */
export function beginRun(board, thread, target: { turn: number; cardId?: string } | null = null) {
	commandOnlyChildren.delete(board.children.get(thread.id));
	// A run cancels any put-away the previous answer queued: the previous clock would hide the
	// card while this run is answering, and a follow-up that is then stopped would be put away on
	// the old clock, since a stopped run queues nothing of its own. A follow-up that does answer
	// queues a fresh one when it settles, so nothing is lost here.
	cancelAutoClose(thread);;
	// The run in flight remembers which turn it is writing, so the reply lands under the words that
	// asked for it. That is a card's turn when a hidden child answers for a card, and one of the
	// thread's own turns otherwise — by index, because a queue can hold more than one message.
	// A caller that names no target means the turn it has just made, and it is pinned by index here: a
	// steer that joins the run while it is live is kept on this turn, and a run that followed the newest
	// would write its answer into the steer and leave the task's own turn with nothing.
	thread.answering = target ?? (thread.turns.length ? { turn: thread.turns.length - 1 } : null);
	const { turn, card: held } = liveTurn(board, thread);
	if (turn) {
		turn.status = "sent";
		// The caret says a run is writing this turn, from the moment it is asked: the first word can
		// take seconds, and a card that looks idle until then is a card that looks stuck.
		turn.streaming = true;
		if (held) updateCard(board, held);
	}
	thread.status = "running";
	thread.runStartedAt = Date.now();
	// A stop pressed before the child got going has nothing to abort yet; `onStop` remembers it and the
	// first event of the run repeats it.
	thread.abortWanted = false;
	// A timeout belongs to the run it cut. The flag is what keeps a cut run's answer from being put away,
	// and it is cleared with the rest of the per-run state so that one timeout does not disable the put-away
	// for the life of the daemon.
	thread.timedOut = false;
	// A new run starts with nothing said yet, whatever the last one left behind: no narration, no
	// answer, and no half-arrived block.
	thread.streamInterim = [];
	thread.streamLast = "";
	thread.streamParts = new Map();
	// The next message gets an entry of its own. The timeline itself is kept, though: a
	// retry answers the same turn again, and the entries before it are its history.
	clearTimelineAssistant(thread);
	thinkingRuns.delete(thread);
	update(board, thread);
}



/**
 * A command, sent as pi's own `/name args` and nothing else.
 *
 * A message is wrapped by the composer before it is sent — the card index, then `[user message]`, as
 * `boardSections` in `routes/board/message.ts` builds it — because a model has to be able to tell the
 * board's words from the human's. A command is not prose to be read: pi matches the first word against
 * the commands it knows and hands the rest to the extension. Wrapped, it would be a message about a
 * slash command instead of the slash command, so the frame carries the text raw.
 *
 * Nothing about the turn is touched when pi answers `handled`, which is what an extension command does: it
 * runs outside a run, no `agent_settled` follows, and a thread marked `running` here would keep a clock and
 * a caret for work that is already over. What the human gets is one activity row, patched when pi answers.
 *
 * A prompt template or a skill command is prose pi hands the model instead, and pi answers it `started`: a
 * run follows, so the turn it answers is opened when the answer arrives (see `settleCommand`), never here,
 * where it is not yet known whether a run will follow at all.
 */
export function sendCommand(board, thread, text) {
	let child, failure;
	try {
		child = ensureChild(board, thread);
	} catch (error) {
		failure = error;
	}
	const { id, outcome } = beginCommand(board, thread, text, child);
	try {
		if (!child) throw failure;
		child.stdin.write(`${JSON.stringify({ id, type: "prompt", message: text })}\n`);
	} catch (error) {
		// The row is written and the promise is pending: a write that failed is this command's answer.
		settleCommand(id, { error: `could not send the command: ${error.message}`, status: 409 });
	}
	return { id, outcome };
}



/**
 * How often a running answer reaches the browser. Deltas arrive far faster than anyone can read, and
 * every tick costs a whole card.
 */
export const STREAM_MS = 100;



/**
 * The turn a running answer is written into, and the card that holds it when there is one.
 *
 * `thread.answering` names the turn the run was asked about: `{ cardId, turn }` for a card a hidden
 * child answers for, and `{ turn }` for one of the thread's own. No target at all means the turn the
 * run was started on, which is the thread's newest.
 */
export function liveTurn(board, thread) {
	const named = thread.answering;
	if (named && !named.cardId) return { turn: thread.turns[named.turn], card: undefined };
	const asked = named ? board.cards.get(named.cardId) : undefined;
	const turn = named ? asked?.turns?.[named.turn] : thread.turns[thread.turns.length - 1];
	return { turn, card: asked };
}



/** The run as it reads this instant: what it said on the way, and the answer being written now. */
export function runText(thread) {
	const arriving = [...(thread.streamParts?.values() ?? [])].join("");
	return {
		interim: thread.streamInterim ?? [],
		reply: [thread.streamLast ?? "", arriving].filter((part) => part).join("\n\n"),
	};
}


/**
 * The assistant entry still streaming, kept off the thread itself for the same reason as the
 * flush timers below: it is the entry object inside the turn's timeline, and `/state`
 * serialises whole threads. One entry per assistant message, so a message that was streamed
 * and then reconciled at `turn_end` is one entry, never the same words twice.
 */
export const activeTimelineEntry = new WeakMap();


/**
 * The assistant entry a failed `turn_end` left on its turn, keyed by that turn: a retry (the
 * daemon's own, or pi's) drops exactly this entry, never the newest one that happens to read
 * the same. A failed message with no text tracked no entry, so a textless failure leaves the
 * earlier answer it retained alone. Kept off the thread like `activeTimelineEntry` above.
 */
export const failedTimelineEntry = new WeakMap();


/**
 * The timeline entry for the message now streaming, created at its first text and grown in
 * place until `turn_end` reconciles it. Its text is this message's alone, never the retained
 * final message (`streamLast`) still joined into the legacy `reply`, so a retained answer is
 * not drawn again inside the message that follows it.
 */
export function timelineAssistant(thread, turn, text) {
	if (!turn || typeof text !== "string" || !text.trim()) return null;
	turn.timeline ??= [];
	let entry = activeTimelineEntry.get(thread);
	if (!entry || !turn.timeline.includes(entry)) {
		entry = { kind: "assistant", text };
		turn.timeline.push(entry);
		activeTimelineEntry.set(thread, entry);
	} else {
		entry.text = text;
	}
	return entry;
}


/**
 * The authoritative text of a finished message, in place of what streamed. A tool-calling
 * message is marked `interim`; any other is the answer it says. An empty text leaves no
 * entry, so a tool-only message draws no blank block. The entry is no longer the streaming
 * one, whatever the text was.
 */
export function reconcileTimelineAssistant(thread, turn, text, interim) {
	const said = String(text ?? "").trim();
	const active = activeTimelineEntry.get(thread);
	if (!turn) {
		activeTimelineEntry.delete(thread);
		return null;
	}
	if (!said) {
		if (active && Array.isArray(turn.timeline)) {
			const at = turn.timeline.indexOf(active);
			if (at >= 0) turn.timeline.splice(at, 1);
		}
		activeTimelineEntry.delete(thread);
		return null;
	}
	const entry = timelineAssistant(thread, turn, said);
	if (!entry) return null;
	entry.text = said;
	if (interim) entry.interim = true;
	else delete entry.interim;
	activeTimelineEntry.delete(thread);
	return entry;
}


/** The next message starts clean: whatever streamed last is not the one growing now. */
export function clearTimelineAssistant(thread) {
	activeTimelineEntry.delete(thread);
}


/** A steer that joined the run, in the order it arrived, beside the legacy `steers` field. */
export function appendTimelineSteer(turn, steer) {
	if (!turn || typeof steer?.text !== "string") return null;
	turn.timeline ??= [];
	const images = thumbImages(steer.images);
	const entry = {
		kind: "steer",
		text: steer.text,
		at: Number.isFinite(steer.at) ? steer.at : Date.now(),
		...(images.length ? { images } : {}),
	};
	turn.timeline.push(entry);
	return entry;
}


/**
 * A failed attempt a retry is about to repeat takes its own entry with it: the exact entry
 * its failed `turn_end` left (`failedTimelineEntry`), never one matched by its words. The
 * retained legacy reply names that same failure, so it goes with the entry — left behind, it
 * would read as the answer the moment the timeline emptied and the client fell back to it.
 */
export function dropFailedTimelineEntry(thread, turn) {
	const entry = turn ? failedTimelineEntry.get(turn) : undefined;
	if (turn) failedTimelineEntry.delete(turn);
	if (!entry || !Array.isArray(turn?.timeline)) return false;
	const at = turn.timeline.indexOf(entry);
	if (at < 0) return false;
	turn.timeline.splice(at, 1);
	if (activeTimelineEntry.get(thread) === entry) activeTimelineEntry.delete(thread);
	if (turn.reply === entry.text) turn.reply = "";
	return true;
}



/**
 * What one finished message leaves behind. A message that asked for a tool is the run saying what it is
 * about to do, so its words join the narration and the answer starts again from nothing; the message
 * that asked for nothing is the answer. Nothing carries from one message into the next, so an answer is
 * never glued to the narration that led to it, and a message pi is about to retry is not kept at all —
 * keeping it would make the retry's text read twice.
 */
export function afterMessage(thread, text, asked, failed = false) {
	const said = String(text ?? "").trim();
	if (asked && said && !failed) thread.streamInterim = [...(thread.streamInterim ?? []), said];
	thread.streamLast = asked || failed ? "" : said;
}



/**
 * The flush a thread has pending, kept off the thread itself: `/state` serialises whole threads, and a
 * Node timer is a circular object that would make that request throw.
 */
export const streamTimers = new WeakMap();



/** A flush still pending belongs to a run that is over, and is worth nothing. */
export function stopStream(thread) {
	const pending = streamTimers.get(thread);
	if (pending) clearTimeout(pending);
	streamTimers.delete(thread);
}



/**
 * Put what the child has said so far on the turn and tell the browsers and whoever subscribed to the
 * running answer. The board file is not written: half a sentence is not a thing to reopen tomorrow.
 */
export function streamTick(board, thread) {
	streamTimers.delete(thread);
	// A child that has been written off is not producing an answer any more, whatever it still sends.
	if (thread.status !== "running") return;
	const { turn, card: held } = liveTurn(board, thread);
	if (!turn) return;
	const { interim, reply } = runText(thread);
	turn.reply = reply;
	turn.interim = interim;
	turn.streaming = true;
	// The card that holds the turn is the one to repaint: a run answering a note writes the note's
	// turn, and a run answering its own card writes the card. Falling back to `homeCard` while the
	// thread is drawn would repaint an unrelated note the thread once wrote.
	if (held) broadcast(board, { type: "update", card: plainCardFor(held, board), quiet: true });
	else if (!thread.hidden) broadcast(board, { type: "update", card: cardFor(thread, board), quiet: true });
	else {
		const shown = homeCard(board, thread);
		if (shown) broadcast(board, { type: "update", card: plainCardFor(shown, board), quiet: true });
	}
	// Whoever subscribed to a running answer hears the same flush the card was repainted with.
	threadStream(board, thread, { interim, reply });
}
