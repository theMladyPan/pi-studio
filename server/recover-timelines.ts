/**
 * Read-time reconstruction of a missing turn timeline for legacy saved turns.
 *
 * A turn saved before the ordered timeline existed keeps what the run said (`interim`,
 * `reply`) and what was steered into it (`steers`), but not how they interleaved. This
 * helper recovers that order from the thread's original session JSONL, but only under
 * the readings that make one answer unambiguous:
 *
 * - The transcript is read whole or not at all. A single malformed line rejects it
 *   for every turn; blank lines (the trailing newline included) carry nothing.
 * - Each turn is anchored to the one user record that extracted, through the
 *   `[user message]` wrapper, to its saved `text`. A repeated prompt is left alone.
 * - Every saved word must match exactly one record of its kind in the whole file —
 *   failed and aborted assistant records count toward that tally, so an older
 *   same-text success cannot lend its uniqueness to a later failed attempt, and a
 *   word said only by a failed or aborted attempt never matches — and that record
 *   must sit after the anchor and before the next top-level turn's anchor.
 * - The assistant records must keep the saved order, interim first and reply last.
 *
 * Anything else leaves the turn exactly as it was. A turn that already carries a
 * timeline is never overwritten, no session word the turn did not save is ever
 * added, and this module never throws.
 */
import { readFileSync } from "node:fs";

type TimelineImages = { thumb: string; mimeType: string }[];
type AssistantEntry = { kind: "assistant"; text: string; interim?: true };
type SteerEntry = { kind: "steer"; text: string; at: number; images?: TimelineImages };
type TimelineEntry = AssistantEntry | SteerEntry;

/**
 * A restored turn, as `restoredTurns` in the store hands it over: steers already
 * cleaned (thumbnails only), interim and reply as saved. Recovery trusts that
 * cleaning; it does not repeat the thumbnail gate here.
 */
type RestoredTurn = {
	text: string;
	mode?: unknown;
	error?: unknown;
	interim?: string[];
	reply?: string;
	steers?: { text: string; at: number; images?: TimelineImages }[];
	timeline?: TimelineEntry[];
};

type Candidate = {
	turn: RestoredTurn;
	anchorText: string;
	entries: TimelineEntry[];
};

const USER_MARKER = "[user message]\n";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyOf(kind: "user" | "assistant", text: string): string {
	return `${kind}\u0000${text}`;
}

/**
 * The one boundary validation: what a turn must look like before recovery may
 * touch it, or null when it must stay as it is. Every later step works only from
 * the typed shape this returns, so untrusted fields are narrowed exactly once.
 */
function candidateOf(turn: unknown): Candidate | null {
	if (!isRecord(turn)) return null;
	// A withdrawn turn was taken back before the child was told, so its saved
	// words never started a run and no anchor of its own can be trusted. An
	// unanswered steer turn likewise never started one: a spent steer was
	// read inside another turn's run. An answered steer turn was sent while
	// the child was idle, so it did start a run of its own and anchors like
	// any other turn.
	if (turn.error === "withdrawn") return null;
	if (turn.mode === "steer" && turn.status !== "answered") return null;
	if (typeof turn.text !== "string" || !turn.text.trim()) return null;
	if (turn.timeline !== undefined && (!Array.isArray(turn.timeline) || turn.timeline.length)) return null;
	if (!Array.isArray(turn.steers) || !turn.steers.length) return null;
	if (turn.interim !== undefined && !Array.isArray(turn.interim)) return null;
	if (turn.reply !== undefined && turn.reply !== null && typeof turn.reply !== "string") return null;

	const entries: TimelineEntry[] = [];
	if (Array.isArray(turn.interim)) {
		for (const note of turn.interim) {
			if (typeof note !== "string") return null;
			// An empty narration draws no entry (see the timeline cleaning in the
			// store), so it asks for no record and cannot block the rest.
			const said = note.trim();
			if (said) entries.push({ kind: "assistant", text: said, interim: true });
		}
	}
	if (typeof turn.reply === "string" && turn.reply.trim()) {
		entries.push({ kind: "assistant", text: turn.reply.trim() });
	}
	for (const steer of turn.steers) {
		if (!isRecord(steer) || typeof steer.text !== "string" || !steer.text.trim()) return null;
		if (typeof steer.at !== "number" || !Number.isFinite(steer.at)) return null;
		if (steer.images !== undefined && !Array.isArray(steer.images)) return null;
		entries.push({
			kind: "steer",
			text: steer.text.trim(),
			at: steer.at,
			// Already cleaned thumbnails from `restoredTurns`; carried, not re-gated.
			...(Array.isArray(steer.images) && steer.images.length ? { images: steer.images as TimelineImages } : {}),
		});
	}
	if (!entries.length) return null;
	// The same saved word twice in one turn cannot be told apart in the
	// transcript, so neither copy may be placed.
	const seen = new Set<string>();
	for (const entry of entries) {
		const key = keyOf(entry.kind === "assistant" ? "assistant" : "user", entry.text);
		if (seen.has(key)) return null;
		seen.add(key);
	}
	return { turn: turn as RestoredTurn, anchorText: turn.text.trim(), entries };
}

/**
 * Whether any turn in the list is worth reading a session for. The store asks
 * this before it looks a session file up at all, and recovery asks it before it
 * reads one, so a board with no recoverable turn does no session I/O.
 */
export function hasRecoverableTurn(turns: unknown): boolean {
	return Array.isArray(turns) && turns.some((turn) => candidateOf(turn) !== null);
}

type SessionRecord = { index: number; kind: "user" | "assistant"; text: string; usable: boolean };

/**
 * Every user and assistant record of the transcript, in record order, or null
 * when the transcript is malformed. Other record kinds (session headers, model
 * changes, tool results) are part of the format and are ignored; a message whose
 * shape cannot be read is not.
 */
function parseSession(raw: string): SessionRecord[] | null {
	const records: SessionRecord[] = [];
	const lines = raw.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return null;
		}
		if (!isRecord(parsed)) return null;
		if (parsed.type !== "message") continue;
		if (!isRecord(parsed.message)) return null;
		const message = parsed.message;
		if (typeof message.role !== "string") return null;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (!Array.isArray(message.content)) return null;
		if (message.stopReason !== undefined && typeof message.stopReason !== "string") return null;
		const parts: string[] = [];
		for (const block of message.content) {
			if (!isRecord(block)) return null;
			if (block.type !== "text") continue;
			if (typeof block.text !== "string") return null;
			parts.push(block.text);
		}
		const joined = parts.join("");
		const after = joined.lastIndexOf(USER_MARKER);
		const text = (message.role === "user" && after >= 0 ? joined.slice(after + USER_MARKER.length) : joined).trim();
		if (!text) continue;
		records.push({
			index,
			kind: message.role,
			text,
			// A failed or aborted attempt is counted like any other record, so it
			// can spoil uniqueness, but its words never count as a match: drawn as
			// a timeline entry they would read as narration or an answer.
			usable: message.role === "user" || (message.stopReason !== "error" && message.stopReason !== "aborted"),
		});
	}
	return records;
}

function indexOf(records: SessionRecord[]): Map<string, SessionRecord[]> {
	const byKey = new Map<string, SessionRecord[]>();
	for (const record of records) {
		const key = keyOf(record.kind, record.text);
		const hits = byKey.get(key);
		if (hits) hits.push(record);
		else byKey.set(key, [record]);
	}
	return byKey;
}

/** The saved steer texts of every turn, and the texts every turn claims as a prompt, for telling a steer record from a new request. */
function turnTexts(turns: unknown[]): { steerTexts: Set<string>; anchorClaims: Map<string, number> } {
	const steerTexts = new Set<string>();
	for (const turn of turns) {
		if (!isRecord(turn) || !Array.isArray(turn.steers)) continue;
		for (const steer of turn.steers) {
			if (isRecord(steer) && typeof steer.text === "string" && steer.text.trim()) steerTexts.add(steer.text.trim());
		}
	}
	const anchorClaims = new Map<string, number>();
	for (const turn of turns) {
		if (!isRecord(turn) || typeof turn.text !== "string" || !turn.text.trim()) continue;
		// Every non-withdrawn turn's text plausibly starts a run, whatever its
		// mode: an idle steer starts one, and a spent steer that `restoredTurns`
		// could not fold onto an answered turn is kept as a possible boundary
		// too. Including a text can only narrow an earlier turn's window; a
		// withdrawn turn was never told to the child, so it bounds nothing.
		if (turn.error === "withdrawn") continue;
		const text = turn.text.trim();
		anchorClaims.set(text, (anchorClaims.get(text) ?? 0) + 1);
	}
	return { steerTexts, anchorClaims };
}

/**
 * Indices of every user record matching a claimed prompt text, in record order. Each
 * occurrence plausibly starts a run — a repeated prompt, a text two turns both
 * claim, or a text also saved as a steer cannot be told apart — so every one of
 * them bounds an earlier turn's window. Ambiguity still prevents a turn from
 * anchoring on its own text (`recoverOne` decides that); here it only narrows
 * what an earlier turn may claim, never widens it.
 */
function nextAnchors(byKey: Map<string, SessionRecord[]>, anchorClaims: Map<string, number>): number[] {
	const indices: number[] = [];
	for (const text of anchorClaims.keys()) {
		for (const hit of byKey.get(keyOf("user", text)) ?? []) indices.push(hit.index);
	}
	return indices.sort((a, b) => a - b);
}

function recoverOne(
	candidate: Candidate,
	byKey: Map<string, SessionRecord[]>,
	steerTexts: Set<string>,
	anchorClaims: Map<string, number>,
	bounds: number[],
): void {
	const turn = candidate.turn;
	if (Array.isArray(turn.timeline) && turn.timeline.length) return;
	// The anchor must be this turn's alone: a text another turn steered, or two
	// turns both claim, makes the one user record ambiguous between them.
	if (steerTexts.has(candidate.anchorText) || anchorClaims.get(candidate.anchorText) !== 1) return;
	const anchors = byKey.get(keyOf("user", candidate.anchorText)) ?? [];
	if (anchors.length !== 1) return;
	const anchor = anchors[0].index;
	const bound = bounds.find((index) => index > anchor) ?? Number.POSITIVE_INFINITY;
	const placed: { entry: TimelineEntry; index: number }[] = [];
	const used = new Set<number>();
	for (const entry of candidate.entries) {
		const kind = entry.kind === "assistant" ? "assistant" : "user";
		// A steer word that a top-level turn also claims is that turn's request
		// at least as plausibly as this turn's steer, so it is not placed.
		if (kind === "user" && anchorClaims.has(entry.text)) return;
		const hits = byKey.get(keyOf(kind, entry.text)) ?? [];
		if (hits.length !== 1) return;
		const hit = hits[0];
		if (!hit.usable || hit.index <= anchor || hit.index >= bound || used.has(hit.index)) return;
		used.add(hit.index);
		placed.push({ entry, index: hit.index });
	}
	// The assistant records, in the order the turn saved them (interim, then
	// reply), must appear that way in the transcript; any other order means the
	// matches are not this run's, however unique their words are.
	const assistants = placed.filter((one) => one.entry.kind === "assistant");
	for (let at = 1; at < assistants.length; at += 1) {
		if (assistants[at].index <= assistants[at - 1].index) return;
	}
	placed.sort((a, b) => a.index - b.index);
	turn.timeline = placed.map((one) => one.entry);
}

/**
 * Put each steered legacy turn without a timeline into record order, in place.
 *
 * Candidates are built before the session is read, so a list with nothing
 * recoverable does no I/O at all. One read then serves every turn, and a turn
 * recovers only under the anchor and uniqueness rules above; anything missing,
 * repeated, shared, out of window or out of saved order leaves that turn
 * untouched. A missing, unreadable or malformed file likewise leaves every
 * turn untouched.
 */
export function recoverTurnTimelines(turns: unknown, file: unknown): void {
	if (!Array.isArray(turns) || typeof file !== "string" || !file) return;
	try {
		const candidates = turns
			.map((turn) => candidateOf(turn))
			.filter((candidate): candidate is Candidate => candidate !== null);
		if (!candidates.length) return;
		let raw: string;
		try {
			raw = readFileSync(file, "utf8");
		} catch {
			return;
		}
		const records = parseSession(raw);
		if (!records) return;
		const byKey = indexOf(records);
		const { steerTexts, anchorClaims } = turnTexts(turns);
		const bounds = nextAnchors(byKey, anchorClaims);
		for (const candidate of candidates) {
			try {
				recoverOne(candidate, byKey, steerTexts, anchorClaims, bounds);
			} catch {
				// One unrecovered turn never blocks the next.
			}
		}
	} catch {
		// Recovery is opportunistic; a load must never fail for it.
	}
}
