// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * Settings for a card or for the whole board: the model, the thinking level, the tools, and where the
 * cards sit.
 */
import { answer, fail, readJson } from "../../http.ts";
import { liveThreadById, refusal } from "./thread.ts";
import { AGY_PROVIDER, BUILTIN_TOOLS, CHILD_EXTENSIONS, modelCatalog, normalizeHarness, thinkingLevelsForHarness, updateRuntime } from "../../models.ts";
import { agyCatalog } from "../../child/agy-catalog.ts";
import { CARD_AUDIENCE, CARD_LEVELS, CARD_SHOWS, CARD_VERBOSITY } from "../../card-settings.ts";
import { CHILD_INTEGRATION } from "../../integration.ts";
import { PATH_NAMES } from "../../child/modes.ts";
import { threadForRuntime } from "./lifecycle.ts";
import { scheduleSave } from "../../store.ts";
import { broadcast } from "../../bus.ts";
import { activeConfig } from "../../workspaces.ts";
import { applyRuntimeConfig, compactThread } from "../../child/run.ts";
import { hasThreadInput, isCompacting } from "../../waiters.ts";
import { homeCard } from "./message.ts";
import { cardFor, plainCardFor } from "../../cards.ts";
import { isStickerKind } from "../../card-stickers.ts";



export function readRuntimePatch(body) {
	const patch = {};
	if (body.harness !== undefined) {
		if (body.harness !== "pi" && body.harness !== "agy") throw refusal(400, "a harness is pi or agy");
		patch.harness = body.harness;
	}
	if (body.provider !== undefined || body.model !== undefined) {
		const provider = typeof body.provider === "string" ? body.provider.trim() : "";
		const model = typeof body.model === "string" ? body.model.trim() : "";
		if (!provider || provider.length > 80 || !model || model.length > 120) throw refusal(400, "a valid provider and model are required");
		Object.assign(patch, { provider, model });
	}
	if (body.thinking !== undefined) patch.thinking = body.thinking;
	return patch;
}

export function runtimeChoice(current, patch) {
	const harness = normalizeHarness(patch.harness ?? current?.harness);
	if (patch.provider && (harness === "agy") !== (patch.provider === AGY_PROVIDER)) throw refusal(400, `the model must belong to the ${harness} harness`);
	const levels = thinkingLevelsForHarness(harness);
	if ("thinking" in patch && !levels.includes(patch.thinking)) throw refusal(400, `a level is one of ${levels.join(", ")}`);
	return updateRuntime(current ?? {}, patch);
}

export async function validateRuntimeModel({ harness, provider, model }, strictPi = false) {
	if (harness === "agy") {
		const { models, trouble } = await agyCatalog();
		if (!models.some(one => one.id === model)) throw refusal(409, trouble || `agy does not advertise ${model}`);
	} else {
		const { models } = await modelCatalog();
		if ((strictPi || models.length) && !models.some(one => one.provider === provider && one.model === model)) {
			throw refusal(409, `${provider}/${model} is not a model this machine has`);
		}
	}
}

function checkHarnessLock(board, thread, harness) {
	if (!thread || normalizeHarness(thread.harness) === harness) return;
	if (thread.harnessLocked || thread.sessionId || thread.turns?.length || thread.status === "running"
		|| board.children.has(thread.id) || isCompacting(thread) || hasThreadInput(thread)
		|| [...board.cards.values()].some(card => card.ownerThread === thread.id && card.turns?.length)) {
		throw refusal(409, "this thread's harness is locked; start a new thread to change it");
	}
}

function chosenThread(board, body) {
	const thread = body.threadOnly === true ? liveThreadById(board, body.cardId) : threadForRuntime(board, body.cardId);
	if (thread?.status === "dead") throw refusal(409, "this thread has ended");
	if (!thread && body.threadOnly === true) throw refusal(409, "no live thread with that id");
	return thread;
}

function saveBoardConfig(res, board, config) {
	board.config = config;
	scheduleSave(board);
	broadcast(board, { type: "config", config: activeConfig(board) });
	answer(res, 200, { config: activeConfig(board) });
}

export function runtimeFields({ harness, provider, model, thinking }) {
	return { harness, provider, model, thinking };
}

async function configureRuntime(req, res, board, setting) {
	const body = await readJson(req, res);
	if (!body) return;
	try {
		const patch = readRuntimePatch(setting === "thinking" ? { thinking: body.level } : body);
		if (setting === "model" && !patch.model && !patch.harness) throw refusal(400, "provider and model are required");
		if (setting === "thinking" && body.level === undefined) throw refusal(400, "a thinking level is required");
		const thread = chosenThread(board, body);
		const current = thread ?? board.config;
		const before = normalizeHarness(current?.harness);
		checkHarnessLock(board, thread, patch.harness ?? before);
		let next = runtimeChoice(current, patch);
		if (patch.model) {
			await validateRuntimeModel(next);
			// Do not retarget a card after a thread started, ended or changed while validation was pending.
			if (chosenThread(board, body) !== thread) throw refusal(409, "the thread answering this card changed; retry the setting");
			checkHarnessLock(board, thread, next.harness);
			const latest = thread ?? board.config;
			if (!patch.harness && normalizeHarness(latest?.harness) !== before) throw refusal(409, "the harness changed; retry the setting");
			next = runtimeChoice(latest, patch);
		}
		if (!thread) return saveBoardConfig(res, board, { ...board.config, ...runtimeFields(next) });
		const switched = normalizeHarness(thread.harness) !== next.harness;
		thread.harness = next.harness;
		thread.provider = next.provider;
		if (switched) {
			delete thread.model;
			delete thread.thinking;
		}
		const inFlight = thread.status === "running" || isCompacting(thread);
		const result = await applyRuntimeConfig(board, thread, { model: patch.model, thinking: patch.thinking });
		const home = thread.hidden ? homeCard(board, thread) : undefined;
		answer(res, 200, { card: home ? plainCardFor(home, board) : cardFor(thread, board),
			...(inFlight && result.pendingNextTurn ? { pendingNextTurn: true } : {}) });
	} catch (error) {
		fail(res, error.status ?? 409, error.message);
	}
}

export function onModel(req, res, board) {
	return configureRuntime(req, res, board, "model");
}

export function onThinking(req, res, board) {
	return configureRuntime(req, res, board, "thinking");
}

/** Both the button and the agy slash command compact the same idle session. */
export async function compactForRoute(board, thread) {
	if (thread.status === "dead") throw refusal(409, "this thread has ended");
	if (thread.status === "running") throw refusal(409, "this thread is answering: compact when it is idle");
	if (!thread.sessionId) throw refusal(409, "this thread has not run yet, so there is nothing to compact");
	if (thread.pendingClose) throw refusal(409, "this thread is finishing its run: try again in a moment");
	if (isCompacting(thread)) throw refusal(409, "a compaction is already running for this thread");
	const { ok, ...result } = await compactThread(board, thread);
	if (!ok) throw refusal(result.error === "the child has not answered the compaction yet" ? 504 : 409, result.error);
	return result;
}

export async function onCompact(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const thread = body.threadOnly === true ? liveThreadById(board, body.cardId) : threadForRuntime(board, body.cardId);
	if (!thread) return void fail(res, 409, "no thread answers this card");
	try {
		answer(res, 200, { threadId: thread.id, ...await compactForRoute(board, thread) });
	} catch (error) {
		fail(res, error.status ?? 409, error.message);
	}
}



export async function onSticker(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const { cardId, sticker, enabled } = body;
	if (!isStickerKind(sticker) || typeof enabled !== "boolean") return void fail(res, 400, "invalid sticker change");
	const thread = board.threads.get(cardId);
	const note = board.cards.get(cardId);
	const held = thread && !thread.hidden ? thread : note?.type === "note" ? note : null;
	if (!held) return void fail(res, 404, "no such thread or note");
	const stickers = new Set(held.stickers);
	if (enabled) stickers.add(sticker);
	else stickers.delete(sticker);
	held.stickers = [...stickers];
	broadcast(board, { type: "stickers", id: held.id, stickers: held.stickers });
	scheduleSave(board);
	answer(res, 200, { stickers: held.stickers });
}

export async function onLayout(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const id = String(body.cardId ?? "");
	// A plain card is dragged and resized like a thread, and its place is kept the same way.
	const held = board.threads.get(id) ?? board.cards.get(id);
	const rect = body.rect;
	if (!held || !rect) return void fail(res, 409, "no such card");
	const round = (value) => Math.round(Number.isFinite(Number(value)) ? Number(value) : 0);
	// A place is somewhere on an endless board, so it may be west or north of the origin; a size is not.
	const at = (value) => Math.max(-40000, Math.min(40000, round(value)));
	const size = (value) => Math.max(1, Math.min(40000, round(value)));
	held.rect = { x: at(rect.x), y: at(rect.y), w: size(rect.w), h: size(rect.h) };
	if (typeof body.mini === "boolean") held.mini = body.mini;
	// A pin is the human's: the card stays when the board has to make room for a new one.
	if (typeof body.pinned === "boolean") held.pinned = body.pinned;
	broadcast(board, { type: "move", id: held.id, rect: held.rect, mini: held.mini === true, pinned: held.pinned === true });
	scheduleSave(board);
	answer(res, 200, { placed: held.id });
}



/** Change board defaults without altering the runtime of existing threads. */
export async function onConfig(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	let runtime;
	try {
		const patch = readRuntimePatch(body);
		if (Object.keys(patch).length) {
			const before = normalizeHarness(board.config?.harness);
			runtime = runtimeChoice(board.config, patch);
			if (patch.model) {
				await validateRuntimeModel(runtime);
				if (!patch.harness && normalizeHarness(board.config?.harness) !== before) throw refusal(409, "the harness changed; retry the setting");
				runtime = runtimeChoice(board.config, patch);
			}
		}
	} catch (error) {
		return void fail(res, error.status ?? 409, error.message);
	}
	const next = { ...board.config, ...(runtime ? runtimeFields(runtime) : {}) };
	let changed = Boolean(runtime);
	if (typeof body.dimOthers === "boolean") {
		next.dimOthers = body.dimOthers;
		changed = true;
	}
	// The built-in tools a new thread is not given, by the names pi itself uses. A name this pi does
	// not have is dropped rather than refused: the panel cannot offer one, and an old board file may
	// hold a tool a later pi stopped shipping.
	if (body.toolsOff !== undefined) {
		if (!Array.isArray(body.toolsOff)) return void fail(res, 400, "toolsOff must be a list of tool names");
		next.toolsOff = body.toolsOff.filter((name) => BUILTIN_TOOLS.includes(name));
		changed = true;
	}
	// The extensions a new thread does not load, by folder name. An unknown name is a mistake in the
	// request, so it is refused instead of quietly accepted as a no-op.
	if (body.extensionsOff !== undefined) {
		if (!Array.isArray(body.extensionsOff)) return void fail(res, 400, "extensionsOff must be a list of extension names");
		const known = new Set(CHILD_EXTENSIONS.map((one) => one.name));
		const unknown = body.extensionsOff.filter((name) => !known.has(name));
		if (unknown.length) return void fail(res, 400, `no such extension: ${unknown.join(", ")}`);
		next.extensionsOff = body.extensionsOff;
		changed = true;
	}
	// The flow a new boss starts on, so a board that always works the same way says it once.
	if (body.path !== undefined) {
		if (!PATH_NAMES.includes(body.path)) return void fail(res, 400, `a path is one of ${PATH_NAMES.join(", ")}`);
		next.path = body.path;
		changed = true;
	}
	// How often a thread here writes a card, who it is written for, and what may be inside one. An id no
	// list names is a mistake rather than a preference, so it is refused the way an unknown extension is.
	if (body.cardsVerbosity !== undefined) {
		if (!CARD_VERBOSITY.includes(body.cardsVerbosity))
			return void fail(res, 400, `a verbosity is one of ${CARD_VERBOSITY.join(", ")}`);
		next.cardsVerbosity = body.cardsVerbosity;
		changed = true;
	}
	if (body.cardsAudience !== undefined) {
		if (!CARD_AUDIENCE.includes(body.cardsAudience)) return void fail(res, 400, `an audience is one of ${CARD_AUDIENCE.join(", ")}`);
		next.cardsAudience = body.cardsAudience;
		changed = true;
	}
	for (const key of CARD_SHOWS) {
		if (body[key] === undefined) continue;
		if (!CARD_LEVELS.includes(body[key])) return void fail(res, 400, `${key} is one of ${CARD_LEVELS.join(", ")}`);
		next[key] = body[key];
		changed = true;
	}
	// How the work a child does comes back onto this board's own branch. An id no list names is a mistake
	// rather than a preference, so it is refused the way an unknown card switch is.
	if (body.childIntegration !== undefined) {
		if (!CHILD_INTEGRATION.includes(body.childIntegration))
			return void fail(res, 400, `a child's work comes back by one of ${CHILD_INTEGRATION.join(", ")}`);
		next.childIntegration = body.childIntegration;
		changed = true;
	}
	if (!changed)
		return void fail(
			res,
			400,
			"nothing to change: runtime, dimOthers, toolsOff, extensionsOff, path, cardsVerbosity, cardsAudience, a card switch or childIntegration",
		);
	saveBoardConfig(res, board, next);
}
