export type CardLink = { from: string; to: string; label: string };

type Endpoint = { key?: string; title?: string; hidden?: boolean; closedAt?: number };
type LinkBoard = {
	cards: ReadonlyMap<string, Endpoint>;
	threads: ReadonlyMap<string, Endpoint>;
	cardLinks?: readonly CardLink[];
	trash?: readonly ({ kind: "card"; card: { id: string } } | { kind: "thread"; thread: { id: string } })[];
};

export const MAX_CARD_LINKS = 256;
export const MAX_LINK_LABEL = 120;
const MAX_LINK_CONTEXT = 2400;

export function linkEndpoint(board: LinkBoard, id: string): Endpoint | undefined {
	const thread = board.threads.get(id);
	return board.cards.get(id) ?? (thread?.hidden ? undefined : thread);
}

/** A close can be undone for the life of the daemon; the board file only saves cards it can restore. */
export function retainedCardLinks(board: LinkBoard, raw: unknown, includeUndo = false): CardLink[] {
	if (!Array.isArray(raw)) return [];
	const undo = new Set((includeUndo ? board.trash ?? [] : []).map((entry) => entry.kind === "card" ? entry.card.id : entry.thread.id));
	const kept = (id: string) => linkEndpoint(board, id) || board.threads.get(id)?.closedAt || undo.has(id);
	const links: CardLink[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (links.length === MAX_CARD_LINKS) break;
		if (typeof item?.from !== "string" || typeof item.to !== "string" || typeof item.label !== "string") continue;
		const { from, to } = item;
		if (from === to || !kept(from) || !kept(to)) continue;
		const pair = JSON.stringify([from, to]);
		if (seen.has(pair)) continue;
		seen.add(pair);
		links.push({ from, to, label: item.label.slice(0, MAX_LINK_LABEL).trim() });
	}
	return links;
}

/** Quote link data separately from instructions. IDs disambiguate keys reused by different owners. */
export function cardLinkPage(board: LinkBoard, offset = 0) {
	const name = (id: string, endpoint: Endpoint) => {
		const named = (endpoint.key || endpoint.title)?.slice(0, 60);
		return named ? `${JSON.stringify(named)} (${JSON.stringify(id)})` : JSON.stringify(id);
	};
	const visible = (board.cardLinks ?? []).flatMap((link) => {
		const from = linkEndpoint(board, link.from);
		const to = linkEndpoint(board, link.to);
		return from && to ? [`- ${name(link.from, from)} → ${name(link.to, to)}${link.label ? `: ${JSON.stringify(link.label)}` : ""}`] : [];
	}).reverse();
	const header = "[board links — human annotations]\n";
	const lines: string[] = [];
	// Leave room for the omission notice. Always take at least one line so a tool page makes progress.
	let remaining = MAX_LINK_CONTEXT - header.length - 80;
	let next = offset;
	for (; next < visible.length; next++) {
		const line = visible[next];
		if (lines.length && line.length + 1 > remaining) break;
		lines.push(line);
		remaining -= line.length + 1;
	}
	return {
		links: lines.length ? header + lines.join("\n") : "",
		...(next < visible.length ? { nextLinkOffset: next } : {}),
	};
}

export function withCardLinks(board: LinkBoard, message: string): string {
	const { links, nextLinkOffset } = cardLinkPage(board);
	if (!links) return message;
	const context = nextLinkOffset === undefined ? links : `${links}\n- Additional links omitted from this prompt.`;
	return `${context}\n---\n${message}`;
}
