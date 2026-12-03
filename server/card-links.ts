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

/** Current links are board data, quoted separately from the request and its instructions. */
export function cardLinkContext(board: LinkBoard): string {
	if (!board.cardLinks?.length) return "";
	const lines: string[] = [];
	const header = "[board links — human annotations]\n";
	const omitted = "- Additional links omitted.";
	let remaining = MAX_LINK_CONTEXT - header.length - omitted.length - 1;
	const name = (id: string, endpoint: Endpoint) => endpoint.key || (endpoint.title ? `${endpoint.title.slice(0, 60)} (${id})` : id);
	for (const link of [...board.cardLinks].reverse()) {
		const from = linkEndpoint(board, link.from);
		const to = linkEndpoint(board, link.to);
		if (!from || !to) continue;
		const line = `- ${JSON.stringify(name(link.from, from))} → ${JSON.stringify(name(link.to, to))}${link.label ? `: ${JSON.stringify(link.label)}` : ""}`;
		if (line.length + 1 > remaining) {
			lines.push(omitted);
			break;
		}
		remaining -= line.length + 1;
		lines.push(line);
	}
	return lines.length ? header + lines.join("\n") : "";
}

export function withCardLinks(board: LinkBoard, message: string): string {
	const context = cardLinkContext(board);
	return context ? `${context}\n---\n${message}` : message;
}
