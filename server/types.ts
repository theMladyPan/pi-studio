/**
 * The shapes that cross a boundary as plain JSON: what the daemon writes to disk and what it puts on
 * the wire. They are the contract the client and the on-disk format both depend on, so they live here
 * rather than beside whichever module happens to build them first.
 */

import { thinkingLevelsForHarness } from "./models.ts";

export type Harness = "pi" | "agy";

export type HarnessCapabilities = {
	images: boolean;
	steer: "live" | "queue";
	compact: boolean;
	transcript: boolean;
	duplicate: boolean;
	commandChips: boolean;
	quota: boolean;
	thinkingLevels: string[];
};

export function capabilitiesForHarness(harness: Harness, thinkingLevels = thinkingLevelsForHarness(harness)): HarnessCapabilities {
	const pi = harness === "pi";
	return {
		images: true,
		steer: pi ? "live" : "queue",
		compact: true,
		transcript: pi,
		duplicate: pi,
		commandChips: pi,
		quota: !pi,
		thinkingLevels: [...thinkingLevels],
	};
}

type CardRuntime = {
	harness: Harness;
	harnessLocked: boolean;
	capabilities: HarnessCapabilities;
	provider?: string;
	model?: string;
	thinking?: string;
	stats?: Record<string, unknown>;
};

/** Runtime shown on a plain card that has a thread answering for it. */
export type PlainCardAnswersWith = CardRuntime & {
	thread: string;
	running: boolean;
};

/** `daemon.json`: what the last run left behind, read back so a restarted daemon keeps its token. */
export type DaemonRecord = {
	token: string;
	port: number;
	at: string;
};

/**
 * A thread as the browser draws it. A thread's card is built from what the thread has, so most fields are
 * there only when the thread carries one: a card that says `modeAtRun` is a card whose run in flight follows
 * a mode other than the one chosen on it, which is how the head says a choice is waiting.
 */
export type ThreadCard = CardRuntime & {
	id: string;
	type: string;
	title: string;
	at: number;
	/** Empty on purpose: a thread's words live in its turns, so the card invents no message. */
	text: string;
	status: string;
	mode: string;
	/** The mode the run in flight follows, set only when it differs from the mode the card shows. */
	modeAtRun?: string;
	turns: unknown[];
	/** Absolute index of the first supplied turn. Omitted on full cards. */
	turnStart?: number;
	rect?: { x: number; y: number; w: number; h: number };
	stickers?: import("./card-stickers.ts").StickerKind[];
	mini?: boolean;
	threadRoot?: string;
	after?: string[];
	parentThread?: string;
	parentTitle?: string;
	/** Targets of active wait requests; omitted when the thread has none. */
	waitingOn?: { id: string; title: string; child: boolean }[];
	role?: string;
	path?: string;
	pathChosenBy?: string;
	worktree?: { base?: string; path: string; repo?: string };
};

/** What the Git Graph page is handed before it draws anything, beside the settings it draws itself from. */
export type { GitGraphInitPayload } from "./git/gitgraph/libre.ts";
