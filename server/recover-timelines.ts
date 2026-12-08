/**
 * Read-time reconstruction of a missing turn timeline for legacy saved turns.
 *
 * A turn saved before the ordered timeline existed keeps what the run said (`interim`,
 * `reply`) and what was steered into it (`steers`), but not how they interleaved. This
 * helper recovers that order by matching only those saved words against the thread's
 * original session JSONL, in record order. It never invents a timestamp or a message:
 * unless every saved word matches exactly one transcript record, the turn is left as it
 * was, and a turn that already carries a timeline is never touched.
 */
import { readFileSync } from "node:fs";

type TimelineImages = { thumb: string; mimeType: string }[];
type AssistantEntry = { kind: "assistant"; text: string; interim?: true };
type SteerEntry = { kind: "steer"; text: string; at: number; images?: TimelineImages };
type TimelineEntry = AssistantEntry | SteerEntry;

type Expected = {
	kind: "assistant" | "steer";
	text: string;
	interim: boolean;
	at?: number;
	images?: TimelineImages;
	order: number;
};

const USER_MARKER = "[user message]\n";

function keyOf(kind: string, text: string): string {
	return `${kind}\u0000${text}`;
}

function thumbsOf(raw: unknown): TimelineImages {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter(
			(entry): entry is { thumb: string; mimeType: string } =>
				Boolean(entry) &&
				typeof entry === "object" &&
				typeof (entry as { thumb?: unknown }).thumb === "string" &&
				String((entry as { thumb?: unknown }).thumb).startsWith("data:image/") &&
				typeof (entry as { mimeType?: unknown }).mimeType === "string" &&
				String((entry as { mimeType?: unknown }).mimeType).startsWith("image/"),
		)
		.map((entry) => ({ thumb: String(entry.thumb), mimeType: String(entry.mimeType) }))
		.slice(0, 4);
}

/** Every matchable word of the session, by kind and text, in record order. */
function indexOfSession(file: string): Map<string, number[]> | null {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const index = new Map<string, number[]>();
	const lines = raw.split("\n");
	for (let at = 0; at < lines.length; at += 1) {
		const line = lines[at];
		if (!line.trim()) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			// A line half-written by a crash is not a record; dropping it only ever
			// costs this session its recovery for the turn that needed it.
			continue;
		}
		if (!record || typeof record !== "object" || (record as { type?: unknown }).type !== "message") continue;
		const message = (record as { message?: unknown }).message;
		if (!message || typeof message !== "object") continue;
		const role = (message as { role?: unknown }).role;
		if (role !== "assistant" && role !== "user") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		const text = content
			.filter((block) => Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "text")
			.map((block) => String((block as { text?: unknown }).text ?? ""))
			.join("");
		if (role === "assistant") {
			// A failed or aborted attempt is not evidence for an order: its words are
			// retained as the failure itself, never as narration, so a turn whose saved
			// words come only from one is left alone rather than drawn as if it answered.
			const stop = (message as { stopReason?: unknown }).stopReason;
			if (stop === "error" || stop === "aborted") continue;
			const said = text.trim();
			if (!said) continue;
			const key = keyOf("assistant", said);
			const hits = index.get(key);
			if (hits) hits.push(at);
			else index.set(key, [at]);
		} else {
			const after = text.lastIndexOf(USER_MARKER);
			const said = (after >= 0 ? text.slice(after + USER_MARKER.length) : text).trim();
			if (!said) continue;
			const key = keyOf("steer", said);
			const hits = index.get(key);
			if (hits) hits.push(at);
			else index.set(key, [at]);
		}
	}
	return index;
}

/** The words a turn may interleave, or null when the turn must stay as it is. */
function expectedOf(turn: unknown): Array<Omit<Expected, "order">> | null {
	if (!turn || typeof turn !== "object") return null;
	const held = turn as Record<string, unknown>;
	if (Array.isArray(held.timeline) && held.timeline.length) return null;
	if (!Array.isArray(held.steers) || !held.steers.length) return null;
	if (held.interim !== undefined && !Array.isArray(held.interim)) return null;
	if (held.reply !== undefined && held.reply !== null && typeof held.reply !== "string") return null;

	const expected: Array<Omit<Expected, "order">> = [];
	if (Array.isArray(held.interim)) {
		for (const note of held.interim) {
			if (typeof note !== "string") return null;
			const said = note.trim();
			// An empty narration draws no entry (see the timeline cleaning in the
			// store), so it asks for no record and cannot block the rest.
			if (!said) continue;
			expected.push({ kind: "assistant", text: said, interim: true });
		}
	}
	if (typeof held.reply === "string") {
		const said = held.reply.trim();
		if (said) expected.push({ kind: "assistant", text: said, interim: false });
	}
	for (const steer of held.steers) {
		if (!steer || typeof steer !== "object") return null;
		const raw = steer as Record<string, unknown>;
		if (typeof raw.text !== "string") return null;
		const said = String(raw.text).trim();
		if (!said) return null;
		if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
		if (raw.images !== undefined && !Array.isArray(raw.images)) return null;
		const images = thumbsOf(raw.images);
		expected.push({
			kind: "steer",
			text: said,
			interim: false,
			at: raw.at,
			...(images.length ? { images } : {}),
		});
	}
	if (!expected.length) return null;
	const seen = new Set<string>();
	for (const entry of expected) {
		const key = keyOf(entry.kind, entry.text);
		if (seen.has(key)) return null;
		seen.add(key);
	}
	return expected;
}

/**
 * Put each steered legacy turn without a timeline into record order, in place.
 *
 * One session read serves every turn of the thread. A turn recovers only when every
 * saved word (its interim, its reply and each steer) matches exactly one session record
 * across the whole file; anything missing, repeated or shared leaves that turn
 * untouched, and extra session words are never added. A missing or unreadable file
 * likewise leaves every turn untouched. This function never throws.
 */
export function recoverTurnTimelines(turns: unknown, file: unknown): void {
	if (!Array.isArray(turns) || typeof file !== "string" || !file) return;
	try {
		const index = indexOfSession(file);
		if (!index) return;
		for (const turn of turns) {
			try {
				const held = turn as Record<string, unknown> | null;
				if (!held || typeof held !== "object") continue;
				const expected = expectedOf(held);
				if (!expected) continue;
				const placed: Expected[] = [];
				const used = new Set<number>();
				for (const entry of expected) {
					const hits = index.get(keyOf(entry.kind, entry.text)) ?? [];
					if (hits.length !== 1) {
						placed.length = 0;
						break;
					}
					if (used.has(hits[0])) {
						placed.length = 0;
						break;
					}
					used.add(hits[0]);
					placed.push({ ...entry, order: hits[0] });
				}
				if (!placed.length || placed.length !== expected.length) continue;
				placed.sort((a, b) => a.order - b.order);
				const timeline: TimelineEntry[] = placed.map((entry) =>
					entry.kind === "assistant"
						? entry.interim
							? { kind: "assistant", text: entry.text, interim: true as const }
							: { kind: "assistant", text: entry.text }
						: {
								kind: "steer",
								text: entry.text,
								at: entry.at as number,
								...(entry.images?.length ? { images: entry.images } : {}),
							},
				);
				if (timeline.length) held.timeline = timeline;
			} catch {
				// One unrecovered turn never blocks the next.
			}
		}
	} catch {
		// Recovery is opportunistic; a load must never fail for it.
	}
}
