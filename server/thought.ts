// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * The streaming thought: the text a turn is thinking with, folded into rows a rail can tick, and the
 * one line reader that turns a child's JSON into those rows.
 */
import { refreshOwned } from "./routes/board/message.ts";
import { autoCloseChild } from "./routes/board/lifecycle.ts";
import { start } from "./main.ts";
import { addRow, card, patchRow, threadRef, threadSettled, update, updateCard } from "./bus.ts";
import { createHash, randomUUID } from "node:crypto";
import type { AcpToolCallUpdate, AcpUsage } from "./child/acp.ts";
import { MAX_ROW_CHARS } from "./limits.ts";
import { scheduleSave } from "./store.ts";
import { threadError } from "./cards.ts";
import { STREAM_MS, afterMessage, clearTimelineAssistant, closeThreadChild, drainQueue, dropFailedTimelineEntry, failedTimelineEntry, liveTurn, reconcileTimelineAssistant, retryRun, runText, stopStream, streamTick, streamTimers, timelineAssistant } from "./child/run.ts";
import { keptArgs } from "./child/argv.ts";
import { ceiling, describeTool, firstLine, headline, rowResult } from "./child/describe.ts";
import { join } from "node:path";
import { settleTreeBranch } from "./worktrees/name.ts";
import { finished, compacted, statsArrived } from "./waiters.ts";
import { COMMAND_PREFIX, settleCommand } from "./child/command.ts";
import { onExtensionUi } from "./child/dialog.ts";
import { reportText } from "./child/report.ts";
import { log } from "./logs.ts";



// ---------- the thought ----------------------------------------------------

/**
 * A thought is not the answer and does not belong on the card, but it is the only thing a run says
 * while it is looking something up. So each thinking block gets a row of its own: four tails a second
 * while it streams, the whole block kept for the panel where it is actually read.
 */
export const THOUGHT_PUSH_MS = 250;


/** A few lines is all the rail can show, so the row carries the tail and no more. */
export const THOUGHT_TAIL = 400;


/** A few seconds of samples read as a rate, and cost nothing to keep. */
export const THOUGHT_WINDOW_MS = 5000;


/** Providers count thinking their own way; four characters each is the usual estimate. */
export const CHARS_PER_TOKEN = 4;



/**
 * The thinking blocks of the run in progress, off the thread itself: `/state` serialises whole threads,
 * and a Map is not part of a thread's shape.
 */
export const thinkingRuns = new WeakMap();


/**
 * The text of every block still streaming, by row id. A row carries only its tail while it runs, so
 * the panel reads the whole thought from here through `GET /activity/<id>`.
 */
export const liveThoughts = new Map();



/** The newest characters, without splitting a surrogate pair, so no emoji turns into a box. */
export function tailOf(text, keep) {
	const start = Math.max(0, text.length - keep);
	return /[\uDC00-\uDFFF]/.test(text[start] ?? "") ? text.slice(start + 1) : text.slice(start);
}



/** Tokens a second over the newest samples, which the rail labels as the estimate it is. */
export function thoughtRate(block) {
	const first = block.samples[0];
	const last = block.samples[block.samples.length - 1];
	const seconds = first && last ? (last.at - first.at) / 1000 : 0;
	return seconds > 0 ? Math.round((last.chars - first.chars) / seconds / CHARS_PER_TOKEN) : 0;
}



/** What a row carries while its block streams: the tail, the estimate, and the rate. */
export function pushThought(board, block) {
	patchRow(board, block.id, {
		status: "running",
		text: `${block.cut ? "…" : ""}${block.tail}`,
		rate: thoughtRate(block),
		tokens: Math.round(block.chars / CHARS_PER_TOKEN),
		tokensEstimated: true,
	});
}



export function thoughtState(thread) {
	let state = thinkingRuns.get(thread);
	if (!state) {
		state = { message: 0, blocks: new Map() };
		thinkingRuns.set(thread, state);
	}
	return state;
}



/** A block's own row, from its first delta to the end that carries the whole of it. */
export function thoughtEvent(board, thread, update, at) {
	const state = thoughtState(thread);
	const key = `${state.message}:${at}`;
	const now = Date.now();
	if (update.type === "thinking_start") {
		// The id is random rather than counted: a board keeps its rows, and the second run of a thread
		// must not take the id of the first run's block.
		const block = { id: `think-${randomUUID()}`, startedAt: now, chars: 0, tail: "", cut: false, samples: [], pushedAt: now, text: "" };
		state.blocks.set(key, block);
		liveThoughts.set(block.id, "");
		addRow(board, {
			id: block.id,
			kind: "thinking",
			label: "thinking",
			status: "running",
			startedAt: now,
			text: "",
			tokens: 0,
			tokensEstimated: true,
			thread: threadRef(thread),
		});
		return;
	}
	const block = state.blocks.get(key);
	if (!block) return;
	if (update.type === "thinking_delta") {
		const delta = String(update.delta ?? "");
		block.chars += delta.length;
		block.text += delta;
		block.tail += delta;
		if (block.tail.length > THOUGHT_TAIL) {
			block.tail = tailOf(block.tail, THOUGHT_TAIL);
			block.cut = true;
		}
		// The row keeps a tail, the panel the whole thought, and only that is worth a ceiling: a
		// thought this long is served on request rather than pushed with every tail.
		liveThoughts.set(block.id, block.text.slice(0, MAX_ROW_CHARS));
		// One sample per delta would cost more than the rate is worth, so a sample lands with each push.
		const last = block.samples[block.samples.length - 1];
		if (!last || now - last.at >= THOUGHT_PUSH_MS) {
			block.samples.push({ at: now, chars: block.chars });
			while (block.samples.length > 2 && block.samples[0].at < now - THOUGHT_WINDOW_MS) block.samples.shift();
		}
		// A fast provider would flood the stream, so a delta reaches the board four times a second.
		if (now - block.pushedAt >= THOUGHT_PUSH_MS) {
			block.pushedAt = now;
			pushThought(board, block);
		}
		return;
	}

	// The end carries the authoritative text, so the row follows it and stops with its total.
	const content = typeof update.content === "string" && update.content ? update.content : block.text;
	const over = content.length > THOUGHT_TAIL;
	patchRow(board, block.id, {
		status: "ok",
		durationMs: now - block.startedAt,
		text: `${over ? "…" : ""}${over ? tailOf(content, THOUGHT_TAIL) : content}`,
		thinking: content.slice(0, MAX_ROW_CHARS),
		...(content.length > MAX_ROW_CHARS ? { cut: ["thinking"] } : {}),
		rate: undefined,
		tokens: Math.round(Math.max(block.chars, content.length) / CHARS_PER_TOKEN),
		tokensEstimated: true,
	});
	liveThoughts.delete(block.id);
	state.blocks.delete(key);
}



/** A block that never got its end — an abort, a failure — stops where it stands and keeps what it said. */
export function settleThoughts(board, thread) {
	const state = thinkingRuns.get(thread);
	if (!state) return;
	for (const block of state.blocks.values()) {
		patchRow(board, block.id, {
			status: "stopped",
			durationMs: Date.now() - block.startedAt,
			...(block.text ? { thinking: block.text.slice(0, MAX_ROW_CHARS) } : {}),
			rate: undefined,
			tokens: Math.round(block.chars / CHARS_PER_TOKEN),
			tokensEstimated: true,
		});
		liveThoughts.delete(block.id);
	}
	state.blocks.clear();
	thinkingRuns.delete(thread);
}



/**
 * Every row of a thread that is still running once the thread has stopped.
 *
 * A tool call ends with a line the child sends, and a child that is killed, that dies mid-call or that
 * never gets its end through leaves that line unsent. The row then keeps a clock and the rail keeps
 * counting it for as long as the daemon runs: one activity that nothing is doing. A thread that has
 * stopped has nothing running by definition, so what is left is closed here.
 */
export function settleRows(board, thread) {
	const now = Date.now();
	for (const row of board.activity) {
		if (row.status !== "running" || row.thread?.id !== thread.id) continue;
		patchRow(board, row.id, { status: "stopped", durationMs: now - (Number(row.startedAt) || now) });
	}
}



/** A row as the panel reads it: the whole thought while it streams, the row's own text once it ends. */
export function rowWithThought(row) {
	const live = liveThoughts.get(row.id);
	return row.kind === "thinking" && typeof live === "string" ? { ...row, thinking: live } : row;
}


/**
 * Fold one finished turn's provider-reported usage into the thread's totals, so the composer's meter
 * steps between turns instead of waiting for the settle to ask pi for the session. The totals are what
 * this thread has spent since it started, the same shape the settle read writes; `messages` and `tools`
 * stay with that read, since pi's `totalMessages` counts every session message and a per-turn count
 * would not match it. The settle read still reconciles at the end, which is what corrects for tool and
 * compaction usage this path never sees. The fold's total is the sum of the parts, the way pi's session
 * totals add them, while the context is what this request carried — pi's `totalTokens`, falling back to
 * that sum — against the window a previous settle reported. That context is estimated between settles:
 * pi's projected context also counts the tool results appended since, so the next settle may move it.
 * An aborted or failed turn spent its tokens but says nothing about the context, so it moves the totals
 * only. Returns whether anything moved, so the caller knows a repaint is owed even when the turn had no
 * words to say.
 */
export function accumulateTurnUsage(thread, message) {
	const usage = message?.usage;
	if (!usage || typeof usage !== "object") return false;
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const spent = input + output + cacheRead + cacheWrite;
	const carried = usage.totalTokens || spent;
	const costTotal = typeof usage.cost?.total === "number" ? usage.cost.total : 0;
	// A provider that reports nothing yet has no numbers to fold in, and a zero context would hide the
	// meter the settle already drew, so an all-zero usage leaves the totals exactly as they stand.
	if (!(carried > 0 || costTotal > 0)) return false;
	thread.stats ??= { input: 0, output: 0, cacheRead: 0, total: 0, cost: 0, messages: 0, tools: 0 };
	const stats = thread.stats;
	stats.input = (stats.input ?? 0) + input;
	stats.output = (stats.output ?? 0) + output;
	stats.cacheRead = (stats.cacheRead ?? 0) + cacheRead;
	stats.total = (stats.total ?? 0) + spent;
	stats.cost = (stats.cost ?? 0) + costTotal;
	if (message.stopReason !== "aborted" && message.stopReason !== "error" && carried > 0) {
		stats.context = carried;
		const window = stats.contextMax ?? 0;
		if (window > 0) stats.contextPercent = Math.round((carried / window) * 100);
	}
	return true;
}



/** Both harnesses feed the same text stream and assistant timeline. */
export function assistantText(board, thread, index, text, append = true) {
	if (thread.status !== "running") return;
	thread.streamParts ??= new Map();
	const said = append ? `${thread.streamParts.get(index) ?? ""}${text}` : text;
	thread.streamParts.set(index, said);
	// The entry lands before the throttled flush, in time to keep any steer in order.
	timelineAssistant(thread, liveTurn(board, thread).turn, [...thread.streamParts.values()].join(""));
	if (streamTimers.has(thread)) return;
	const pending = setTimeout(() => streamTick(board, thread), STREAM_MS);
	pending.unref?.();
	streamTimers.set(thread, pending);
}

/** ACP streams one thought at a time; the next message or tool ends that block. */
export function acpThought(board, thread, text?: string) {
	const open = thinkingRuns.get(thread)?.blocks.has("0:0");
	if (text === undefined) {
		if (open) thoughtEvent(board, thread, { type: "thinking_end" }, 0);
		return;
	}
	if (!open) thoughtEvent(board, thread, { type: "thinking_start" }, 0);
	thoughtEvent(board, thread, { type: "thinking_delta", delta: text }, 0);
}

/** Fold successive ACP snapshots as deltas; the final usage can report the same tokens again. */
export function acpUsage(thread, previous: AcpUsage, usage?: AcpUsage) {
	if (!usage || typeof usage !== "object") return;
	const fields = { inputTokens: "input", outputTokens: "output", thoughtTokens: "thought", cachedReadTokens: "cacheRead", cachedWriteTokens: "cacheWrite" } as const;
	const total = (value: AcpUsage) => value.totalTokens ?? Object.keys(fields).reduce((sum, key) => sum + (value[key] ?? 0), 0);
	const before = total(previous);
	for (const [key, stat] of Object.entries(fields)) {
		const tokens = usage[key];
		if (!Number.isFinite(tokens) || tokens < 0) continue;
		thread.stats ??= {};
		thread.stats[stat] = (thread.stats[stat] ?? 0) + tokens - (previous[key] ?? 0);
		previous[key] = tokens;
	}
	if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) previous.totalTokens = usage.totalTokens;
	const change = total(previous) - before;
	if (change) {
		thread.stats ??= {};
		thread.stats.total = (thread.stats.total ?? 0) + change;
	}
}

export function acpToolActivity(board, thread, generation: string, event: AcpToolCallUpdate) {
	if (typeof event.toolCallId !== "string") return;
	const id = `${generation}-${createHash("sha256").update(event.toolCallId).digest("hex")}`;
	const row = board.activity.find(candidate => candidate.id === id);
	const patch = {};
	if (typeof event.title === "string") patch.label = event.title.slice(0, 160);
	if (event.rawInput !== undefined) {
		const args = ceiling(typeof event.rawInput === "string" ? event.rawInput : JSON.stringify(event.rawInput));
		patch.args = { input: args.text };
		if (args.cut) patch.cut = ["args"];
	}
	const contentText = Array.isArray(event.content) ? event.content
		.filter(part => part?.type === "content" && part.content?.type === "text")
		.map(part => part.content.text).join("\n") : "";
	const output = event.rawOutput ?? (contentText || event.content);
	if (output !== undefined) {
		const held = ceiling(typeof output === "string" ? output : JSON.stringify(output));
		patch.output = held.text;
		patch.summary = held.text.split("\n", 1)[0].slice(0, 140);
		if (held.cut) patch.cut = [...(patch.cut ?? []), "output"];
	}
	if (event.status === "completed" || event.status === "failed") {
		patch.status = event.status === "failed" ? "error" : "ok";
		patch.durationMs = row ? Date.now() - row.startedAt : 0;
	} else if (event.status) {
		patch.status = "running";
	}
	if (row) patchRow(board, id, patch);
	else addRow(board, {
		id, kind: "tool", tool: typeof event.kind === "string" ? event.kind.slice(0, 120) : "tool",
		label: "tool", status: "running", startedAt: Date.now(), thread: threadRef(thread), ...patch,
	});
}

/** Keep ACP narration before a tool separate from the answer that follows it. */
export function acpInterim(board, thread) {
	const text = [...thread.streamParts.values()].join("");
	if (!text.trim()) return;
	reconcileTimelineAssistant(thread, liveTurn(board, thread).turn, text, true);
	afterMessage(thread, text, true);
	thread.streamParts.clear();
}

export function settleAcpTurn(board, thread, { stopped, error }) {
	if (thread.status !== "running") return;
	const { turn } = liveTurn(board, thread);
	const { reply, interim } = runText(thread);
	reconcileTimelineAssistant(thread, turn, reply, false);
	if (!stopped) acpThought(board, thread);
	if (turn) Object.assign(turn, { reply, interim, status: stopped || !reply.trim() ? "stopped" : "answered", error });
	if (reply || error) addRow(board, {
		id: randomUUID(), kind: "reply", status: error ? "error" : stopped ? "stopped" : "ok", startedAt: Date.now(),
		text: (error || reply).slice(0, 4000), thread: threadRef(thread),
	});
	settleRun(board, thread);
	scheduleSave(board);
}

export function handleChildLine(board, thread, line) {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		process.stderr.write(`[${board.name}/${thread.title}] unparsed child line: ${line.slice(0, 200)}\n`);
		return;
	}
	if (event.type === "extension_ui_request") {
		// What an extension asks the human through `ctx.ui`. It arrives outside any turn, and a dialog left
		// unanswered blocks the child, so it is answered here rather than dropped.
		onExtensionUi(board, thread, event);
		return;
	}
	if (event.type === "entry_appended") {
		// What an extension reports it did. `notify` reaches the human as a reply row through the branch
		// above; an entry was read as nothing, so a command that scanned a codebase left the board with no
		// trace of what it found. The entry's own numbers are the row.
		const report = reportText(event.entry);
		if (report) addRow(board, { id: randomUUID(), kind: "reply", status: "ok", startedAt: Date.now(), text: report, thread: threadRef(thread) });
		return;
	}
	if (event.type === "response") {
		// A command's answer, settled before the prompt branches below: they read `handled` as a thread that
		// never ran, which is right for a message and wrong for the extension command every command answers
		// that way. The row the human is watching is closed with what pi said, and nothing else happens.
		if (typeof event.id === "string" && event.id.startsWith(COMMAND_PREFIX)) {
			settleCommand(
				event.id,
				event.success === false
					? { error: `pi refused the command: ${event.error ?? "unknown reason"}`, status: 409 }
					: { disposition: String(event.data?.disposition ?? "started") },
			);
			return;
		}
		if (event.command === "get_session_stats" && event.data?.tokens) {
			const data = event.data;
			// pi names the window `contextWindow`. `maxTokens` is the older name a few builds used, and
			// reading only that left the figure without a denominator, so no percentage could be drawn.
			const usage = data.contextUsage ?? null;
			const window = usage?.contextWindow ?? usage?.maxTokens ?? 0;
			// pi's own estimate is null until an answer lands after a compaction, and the compaction said
			// how big the result is: that estimate stands in until a run can measure it properly.
			const carried = usage?.tokens ?? usage?.used ?? thread.compactedTo ?? 0;
			thread.compactedTo = 0;
			// Context is what the last request carried, so it is the number a compaction turns on; the
			// totals are what this thread has spent since it started. This read replaces the whole
			// figure the per-turn fold in `accumulateTurnUsage` stepped during the run, so the two
			// writers can never add to the same turn twice.
			thread.stats = {
				input: data.tokens.input ?? 0,
				output: data.tokens.output ?? 0,
				cacheRead: data.tokens.cacheRead ?? 0,
				total: data.tokens.total ?? 0,
				cost: typeof data.cost === "number" ? data.cost : 0,
				messages: data.totalMessages ?? 0,
				tools: data.toolCalls ?? 0,
				...(carried ? { context: carried } : {}),
				...(window ? { contextMax: window } : {}),
				...(carried && window ? { contextPercent: Math.round((carried / window) * 100) } : {}),
			};
			if (thread.pendingClose) {
				thread.pendingClose = false;
				// A run that started while these numbers were on their way owns the child now, so the
				// close it was waiting for is its own settle's business and not this answer's.
				if (thread.status !== "running") board.children.get(thread.id)?.stdin?.end();
			}
			update(board, thread);
			scheduleSave(board);
			// The numbers a spawn is waiting for have arrived.
			statsArrived(thread);
		} else if (event.command === "compact") {
			// The one command the human presses that this child answers on its own account. The context the
			// next request carries is smaller now, so the numbers are read again before it goes, and the
			// route that asked for the compaction hears what came back.
			const child = board.children.get(thread.id);
			// A run can start between the press and this answer: the turn owns the child then, and closing
			// its stdin would take the answer with it, so the close waits for that run's own settle.
			const free = thread.status !== "running";
			if (event.success === false) {
				// A child started only to compact has nothing else to do, so it goes the way a settled run's does.
				if (free && child?.stdin?.writable) child.stdin.end();
				compacted(thread, { error: String(event.error ?? "the child refused the compaction") });
			} else {
				const data = event.data ?? {};
				const before = Number(data.tokensBefore);
				const after = Number(data.estimatedTokensAfter);
				// What the summary left behind, for the stats read that follows: pi reports nothing until a
				// real answer is measured, and the button that was just pressed should not go blank.
				if (Number.isFinite(after) && after > 0) thread.compactedTo = after;
				compacted(thread, {
					...(Number.isFinite(before) ? { tokensBefore: before } : {}),
					...(Number.isFinite(after) ? { estimatedTokensAfter: after } : {}),
				});
				if (free && child?.stdin?.writable) {
					thread.pendingClose = true;
					try {
						child.stdin.write(`${JSON.stringify({ id: randomUUID(), type: "get_session_stats" })}\n`);
					} catch {
						thread.pendingClose = false;
						child.stdin.end();
					}
				}
			}
		} else if (event.command === "get_state" && typeof event.data?.sessionId === "string") {
			thread.sessionId = event.data.sessionId;
			update(board, thread);
		} else if (event.command === "prompt" && event.success === false) {
			// A rejected prompt starts no run, so no agent_settled would ever arrive.
			threadError(board, thread, `prompt rejected: ${event.error ?? "unknown reason"}`);
		} else if (event.command === "prompt" && event.data?.disposition === "handled") {
			threadError(board, thread, "the message was handled as a command, so no run started");
		} else if ((event.command === "set_model" || event.command === "set_thinking_level") && event.success === false) {
			// The chip already shows the choice, so a refusal has to be said out loud.
			addRow(board, {
				id: randomUUID(),
				kind: "reply",
				status: "error",
				startedAt: Date.now(),
				text: `${event.command} refused: ${event.error ?? "unknown reason"}`,
				thread: threadRef(thread),
			});
		}
		return;
	}
	if (thread.abortWanted && (event.type === "turn_start" || event.type === "message_start")) {
		thread.abortWanted = false;
		try {
			board.children.get(thread.id)?.stdin?.write(`${JSON.stringify({ id: randomUUID(), type: "abort" })}\n`);
		} catch {
			// The child is gone; its exit says so.
		}
	}
	if (event.type === "message_start" && event.message?.role === "assistant") {
		// `contentIndex` counts from zero in every message, so a message is what keeps two blocks apart.
		thoughtState(thread).message += 1;
		// The previous message, if it ended without `turn_end`, is not the one streaming now.
		clearTimelineAssistant(thread);
		return;
	}
	if (event.type === "message_update") {
		const next = event.assistantMessageEvent;
		const at = Number.isInteger(next?.contentIndex) ? next.contentIndex : 0;
		// A thought is what the run is doing while it says nothing, so it gets a row of its own.
		if (next?.type === "thinking_start" || next?.type === "thinking_delta" || next?.type === "thinking_end") {
			thoughtEvent(board, thread, next, at);
			return;
		}
		// A finished block is authoritative, so a delta dropped on the way cannot leave a hole. Tool
		// arguments ride the same stream and stay off the card.
		if (next?.type === "text_delta" || next?.type === "text_end") {
			// A late delta of a run that already ended names no turn: `liveTurn` with no run
			// answering falls back to the newest turn, which is a queued prompt, and the words
			// would land on it. A run that is not running streams nothing; the guard stands
			// before `liveTurn` is ever resolved.
			const append = next.type === "text_delta";
			assistantText(board, thread, at, String((append ? next.delta : next.content) ?? ""), append);
		}
		return;
	}
	if (event.type === "tool_execution_start") {
		const cut = new Set();
		const args = keptArgs(event.args, cut);
		addRow(board, {
			id: String(event.toolCallId),
			kind: "tool",
			tool: String(event.toolName ?? "tool"),
			label: describeTool(event.toolName, args ?? {}),
			status: "running",
			startedAt: Date.now(),
			thread: threadRef(thread),
			args,
			...(cut.size ? { cut: [...cut] } : {}),
		});
		return;
	}
	if (event.type === "tool_execution_end") {
		patchRow(board, String(event.toolCallId), {
			status: event.isError ? "error" : "ok",
			durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
			summary: firstLine(event.result),
			...rowResult(event.result),
		});
		return;
	}
	if (event.type === "turn_end" && event.message?.role === "assistant") {
		const message = event.message;
		// Update the meter without scheduling a separate save. The settle read reconciles the
		// session totals, including usage this turn doesn't report. A late turn_end may still fold
		// its usage in here: the tokens were spent, even if the turn they belong to is gone.
		const usageMoved = accumulateTurnUsage(thread, message);
		// A late turn_end of a run that already ended names no turn: `liveTurn` with no run answering
		// falls back to the newest turn, which is a queued prompt that was never read, and the words
		// would land on it. A run that is not running ends nothing; the guard stands before `liveTurn`
		// is ever resolved and before any timeline or legacy mutation, and before the turn ceiling
		// counts a turn that ended nothing.
		if (thread.status !== "running") return;
		// One assistant turn, which is what a spawn's turn ceiling counts.
		thread.runTurns = (thread.runTurns ?? 0) + 1;
		// A thought whose message ended without its end event stops where it stands.
		settleThoughts(board, thread);
		const blocks = Array.isArray(message.content) ? message.content : [];
		const text = blocks
			.filter((block) => block?.type === "text")
			.map((block) => String(block.text ?? ""))
			.join("")
			.trim();
		const thinking = blocks
			.filter((block) => block?.type === "thinking")
			.map((block) => String(block.thinking ?? ""))
			.join("")
			.trim();
		// A message that asked for a tool is the run saying what it is about to do, and the message that
		// asked for nothing is what the human is waiting for. Read apart here, they can be drawn apart:
		// the answer stops being the tail of one long paragraph.
		const wantedTool = blocks.some((block) => block?.type === "toolCall");
		// When the run was answering for a card, only that card may receive the reply. Falling back to
		// the thread's own turn would overwrite an older answer with a card's answer. A turn the thread
		// keeps is named by its index, so the reply lands under the message that asked for it even when
		// several were queued behind one run.
		const { turn, card: asked } = liveTurn(board, thread);
		const aborted = message.stopReason === "aborted";
		const failed = message.stopReason === "error";
		// Why a run stopped belongs on the turn. A card that reads only "stopped" sends the human looking
		// through session files for the reason, and a connection error is the common case.
		const reason = failed ? headline(message.errorMessage) : undefined;
		// The card carries one line of a failure; the drawer carries what the provider actually said, so a
		// refused model, a spent quota or a context over its window is read rather than guessed at.
		if (failed) log("error", "llm", String(message.errorMessage ?? reason ?? "the run failed"), { thread: thread.id, provider: thread.provider, model: thread.model });
		afterMessage(thread, text, wantedTool, failed);
		thread.streamParts = new Map();
		stopStream(thread);
		// The authoritative text, in the entry that streamed (or a new one when no delta
		// arrived). A failed message reads as the reply it is retained as, not as narration.
		const failedEntry = reconcileTimelineAssistant(thread, turn, text, wantedTool && !failed);
		if (failed && turn) {
			// The exact entry a retry will drop. A textless failure tracked nothing, so no
			// later drop can take an earlier answer for this failure's.
			if (failedEntry) failedTimelineEntry.set(turn, failedEntry);
			else failedTimelineEntry.delete(turn);
		}
		if (!text) {
			// A message of nothing but tool calls settles nothing: the turn keeps what has arrived and
			// the caret stays until a message has words in it. A failed one has no words coming, so it
			// ends here, carrying the reason.
			if (turn) {
				// The words of the previous messages have moved into the narration, and the answer is empty
				// until the next message speaks, so the card is told about both.
				turn.interim = [...(thread.streamInterim ?? [])];
				turn.error = reason;
				if (reason) turn.status = "stopped";
				if (reason || turn.streaming || usageMoved) {
					if (asked) updateCard(board, asked);
					else update(board, thread);
				}
			} else if (usageMoved) {
				// No turn to carry the narration, but the meter moved: the card still has to hear it,
				// or a tool-only turn would step the numbers in silence.
				if (asked) updateCard(board, asked);
				else update(board, thread);
			}
			return;
		}
		if (turn) {
			// A failed message is shown as what arrived but not kept: pi may retry it, and the retry says
			// the same thing again.
			turn.reply = failed ? text : thread.streamLast;
			turn.interim = [...(thread.streamInterim ?? [])];
			// An aborted or failed message is not an answer, however much of it arrived before it was
			// cut. Saying `answered` over half a sentence would be a card that lies.
			turn.status = aborted || failed ? "stopped" : "answered";
			turn.error = reason;
		}
		addRow(board, {
			id: randomUUID(),
			kind: "reply",
			status: "ok",
			startedAt: Date.now(),
			text: text.slice(0, 4000),
			...(thinking ? { thinking: thinking.slice(0, 4000) } : {}),
			thread: threadRef(thread),
		});
		if (turn && asked) updateCard(board, asked);
		// No turn to carry the words, but the meter moved: the card it answers for still has to hear
		// it, the way a tool-only turn is repainted above.
		else if (asked && usageMoved) updateCard(board, asked);
		else if (!thread.answering?.cardId) update(board, thread);
		return;
	}
	if (event.type === "auto_retry_start") {
		// pi is retrying the failed message inside this same run, before `agent_settled`:
		// the failed attempt is not kept for the retried one, exactly as a daemon-level retry
		// drops it, and the turn's error stays. A final failure is never followed by a start,
		// so a terminal failure keeps its entry and its reason. `auto_retry_end` is read as
		// nothing: it only closes the retry the start already answered.
		if (thread.status === "running") {
			const { turn, card: asked } = liveTurn(board, thread);
			if (turn && dropFailedTimelineEntry(thread, turn)) {
				if (asked) updateCard(board, asked);
				else update(board, thread);
			}
		}
		return;
	}
	if (event.type === "agent_settled") settleRun(board, thread);
}



function settleRun(board, thread) {
	thread.status = "idle";
	thread.abortWanted = false;
	stopStream(thread);
	clearTimelineAssistant(thread);
	settleThoughts(board, thread);
	settleRows(board, thread);
	// A run that edited has either cut its own branch or committed on the detached base, and this is
	// the moment the board learns which and puts a name on the work.
	settleTreeBranch(board, thread);
	// A turn whose run was stopped, or whose message was redirected, never gets a reply of its own. It
	// reads as stopped rather than as a message still being worked on, and the caret goes because
	// nothing is being written any more.
	//
	// One turn keeps its words: the one this run was answering, when it is a steer of its own. The
	// composer sends `steer` whether a run is live or not, so a steer on an idle thread is the run's
	// own turn and is swept like any other. A steer that joined a live run is kept on that run's
	// turn, ahead of its reply, so there is no turn of its own to sweep; the same exception below
	// still covers a steer turn written before that, or one with no run naming a turn. The run's
	// own turn is the one `thread.answering` names, read here before the pointer is cleared.
	const { turn: reached } = liveTurn(board, thread);
	for (const turn of thread.turns) {
		turn.streaming = false;
		if (turn.status === "sent" && !(turn.mode === "steer" && turn !== reached)) turn.status = "stopped";
	}
	const parked = thread.answering?.cardId ? board.cards.get(thread.answering.cardId) : undefined;
	if (parked) {
		for (const turn of parked.turns ?? []) {
			turn.streaming = false;
			if (turn.status === "sent" && !(turn.mode === "steer" && turn !== reached)) turn.status = "stopped";
		}
		updateCard(board, parked);
	}
	thread.answering = null;
	update(board, thread);
	// The cards this thread answers through carried `answersWith.running` while it ran, and a card
	// still offering a stop for a run that has finished is a button that cannot work.
	refreshOwned(board, thread);
	// A run that settles with a message waiting behind it is not the end of the thread: the next
	// message starts at once, so the thread keeps running and keeps its phase and its waiters until
	// it is truly idle — finished() would settle a report a follower is still working under.
	if (drainQueue(board, thread)) return;
	// Only Pi retries provider failures. ACP cannot confirm whether a rejected request ran.
	if (thread.harness !== "agy" && retryRun(board, thread, reached, () => endRun(board, thread, reached))) return;
	endRun(board, thread, reached);
}



/**
 * Everything a run leaves behind once nothing more will be sent for it.
 */
function endRun(board, thread, reached) {
	// A retry dropped in its wait leaves the thread reading as running with nothing behind it, and the
	// stop that dropped it must not reach the next run.
	if (thread.status === "running" && !thread.answering) {
		thread.status = "idle";
		thread.abortWanted = false;
		update(board, thread);
	}
	// The run is over for anyone waiting on it.
	finished(thread, reached);
	// And for whoever subscribed to the board's events: a settled run is the one moment a plugin that
	// asked for work is told about.
	threadSettled(board, thread, reached);
	// The answer is in its reader's hands the moment this run resolves, so a child whose run ended as an
	// answer is a spent card and the board puts it away a moment later — hidden, never killed, so the
	// tree it worked in is still there to assemble. A turn that was stopped or failed is not an answer,
	// however much of it arrived: an abort, a timeout and an error all leave the turn reading `stopped`,
	// which is the distinction the spawn route drew with `result.status === "done"`. The turn read is the
	// one captured above, before the answering pointer went: a message taken back after the answer is
	// the newest turn, and it is not the turn that ended this run.
	if (reached?.status === "answered") autoCloseChild(board, thread);
	if (thread.harness === "agy") {
		// Collection waits for the process to leave before it can touch a delegated child's tree.
		if (thread.parentThread && thread.status === "idle") void closeThreadChild(board, thread);
		return;
	}
	// What the run spent is only known to the child, so it is asked before stdin closes. The close
	// waits for the answer.
	const child = board.children.get(thread.id);
	if (child?.stdin?.writable) {
		thread.pendingClose = true;
		try {
			child.stdin.write(`${JSON.stringify({ id: randomUUID(), type: "get_session_stats" })}\n`);
		} catch {
			thread.pendingClose = false;
			child.stdin.end();
		}
	}
}
