import type { IncomingMessage, ServerResponse } from "node:http";
import { broadcast } from "../../bus.ts";
import { linkEndpoint, MAX_CARD_LINKS, MAX_LINK_LABEL, retainedCardLinks } from "../../card-links.ts";
import { answer, fail, readJson } from "../../http.ts";
import { scheduleSave, type boardFor } from "../../store.ts";

/** Only the human route table can call this: agent-authored `after` arrows live separately. */
export async function onCardLink(req: IncomingMessage, res: ServerResponse, board: ReturnType<typeof boardFor>) {
	const body = await readJson(req, res);
	if (res.writableEnded) return;
	if (!body || typeof body !== "object" || Array.isArray(body)) return void fail(res, 400, "link details are required");
	const { from, to, label } = body;
	if (typeof from !== "string" || typeof to !== "string" || from === to) return void fail(res, 400, "two different card ids are required");
	if (!linkEndpoint(board, from) || !linkEndpoint(board, to)) return void fail(res, 409, "both cards must be on this board");
	if (label !== undefined && label !== null && typeof label !== "string") return void fail(res, 400, "label must be text");
	if (label?.length > MAX_LINK_LABEL) return void fail(res, 400, `label must be at most ${MAX_LINK_LABEL} characters`);
	const links = retainedCardLinks(board, board.cardLinks, true);
	const index = links.findIndex((link) => link.from === from && link.to === to);
	if (label === undefined && index !== -1) return void answer(res, 200, { ok: true });
	if (label === null && index !== -1) links.splice(index, 1);
	else if (label === null || (typeof label === "string" && index === -1)) return void fail(res, 409, "that link no longer exists");
	else if (index !== -1) links[index] = { from, to, label: label.replace(/[\r\n]/g, " ").trim() };
	else {
		if (links.length >= MAX_CARD_LINKS) return void fail(res, 409, "this board has reached its manual link limit");
		links.push({ from, to, label: "" });
	}
	board.cardLinks = links;
	broadcast(board, { type: "card-links", cardLinks: links });
	scheduleSave(board);
	answer(res, 200, { ok: true });
}
