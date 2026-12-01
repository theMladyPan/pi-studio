import { Readable } from "node:stream";

/**
 * A board, a response and a request a route can answer on, shared by the suites that drive routes
 * against a board no file backs. This file imports nothing from the server, so a suite that has to set
 * `PI_STUDIO_STATE` before importing production code can still import it statically: the env is read
 * only when the production modules load, and nothing here loads them.
 */

/** A board no file backs, so nothing a route writes has a place to land. */
export function scratchBoard(repo: string) {
	return {
		id: "scratch",
		folder: repo,
		name: "scratch",
		children: new Map(),
		threads: new Map(),
		cards: new Map(),
		activity: [] as any[],
		askers: new Map(),
		trees: [] as any[],
		trash: [] as any[],
		saveTimer: null as any,
		// No tab is listening: a route's broadcast goes to nobody rather than to undefined.
		clients: new Set(),
	};
}

/** A response a route can answer on, holding what it said so a test can read the status back. */
export function scratchRes() {
	const res: { status: number; body: string; writeHead: (status: number, headers?: unknown) => void; end: (body: string) => void } = {
		status: 0,
		body: "",
		writeHead(status) {
			res.status = status;
		},
		end(body) {
			res.body = body;
		},
	};
	return res;
}

/** A request carrying the JSON body a route reads, as the wire would hand it over. */
export const jsonRequest = (body: unknown) => Readable.from([Buffer.from(JSON.stringify(body))]);

/** The save a route schedules is dropped: this board is a literal, not a folder of JSON. */
export function unschedule(board: { saveTimer: any }) {
	if (board.saveTimer) clearTimeout(board.saveTimer);
	board.saveTimer = null;
}
