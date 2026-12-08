// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * What a card is made of: a note, an html page, a drawer reveal, an edited body, a rename, and the
 * folder browser that attaches paths to a message.
 */
import { auditMarkdown } from "../../chart-audit.ts";
import { answer, fail, readJson } from "../../http.ts";
import { BROWSE_LIMIT, CONTROL_CHARS, MAX_HTML_CHARS, MAX_NOTE_CHARS, MAX_TITLE_CHARS, SHELL_OUTPUT_CHARS } from "../../limits.ts";
import { anchorOf, cardByKey, field, placedRect, rootOf } from "./thread.ts";
import { broadcast, card, update, updateCard } from "../../bus.ts";
import { cardFor, plainCardFor } from "../../cards.ts";
import { boardFor, scheduleSave } from "../../store.ts";
import { makeRoom, threadForRuntime } from "./lifecycle.ts";
import { randomUUID } from "node:crypto";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { workdirOf } from "../../worktrees/make.ts";
import { workspaceById } from "../../workspaces.ts";
import { start } from "../../main.ts";
import { homedir } from "node:os";
import { commandShell } from "../../command-shell.ts";



/** The sizes a card may be drawn in. Anything else in a body is ignored, not refused. */
const CARD_SIZES = ["compact", "normal", "wide", "tall"];

/** How wide a `wide` card is drawn, which is what decides whether its labels are elided. */
const WIDE_CARD = 700;

/** How many cards one card may name as what it builds on: the board draws an arrow from each. */
const MAX_PREDECESSORS = 8;

/**
 * One entry of a card's `after`, as an id. A key resolves the way a `[[key]]` does — against a card's
 * key and against a thread's — so an agent can name `load-shape` instead of an id nobody showed it.
 */
export function predecessorId(board, name) {
	const wanted = typeof name === "string" ? name.trim() : "";
	if (!wanted) return "";
	const plain = board.cards.get(wanted) ?? [...board.cards.values()].find((held) => held.key === wanted);
	if (plain) return plain.id;
	const thread = board.threads.get(wanted) ?? [...board.threads.values()].find((held) => held.key === wanted);
	return thread?.id ?? "";
}

/**
 * What a new card builds on: the ids it named that this board knows, keys and ids both, at most eight.
 * An entry that names nothing is dropped rather than refused: the card is worth drawing even when the
 * arrow it asked for points at something a sweep has since taken away.
 */
export function predecessors(board, list) {
	const ids = [];
	for (const one of Array.isArray(list) ? list : []) {
		const id = predecessorId(board, one);
		if (!id || ids.includes(id)) continue;
		ids.push(id);
		if (ids.length >= MAX_PREDECESSORS) break;
	}
	return ids;
}



/**
 * How the card will read, in one line: the shape of each chart, then what to change about it. Empty
 * when the note holds no chart, so a note the board draws as written says nothing extra on the wire.
 */
function noteReport(markdown, width) {
	const { warnings, summary } = auditMarkdown(markdown, width);
	return [summary, ...warnings].filter(Boolean).join(" · ");
}



/**
 * What a note body says, or why the board will not draw it. Both callers read it, so the size rule and
 * the emptiness rule are one rule rather than one per way in. `allowEmpty` is an internal option, never
 * a body field: only the human route passes it, and only for a note that is exactly an empty string, so
 * a missing or non-string body, or one that is only whitespace, keeps the old refusal.
 */
function noteText(body, allowEmpty = false) {
	if (typeof body.markdown !== "string") return { status: 400, message: "empty note" };
	const markdown = body.markdown;
	if (markdown === "") {
		if (!allowEmpty) return { status: 400, message: "empty note" };
	} else if (!markdown.trim()) return { status: 400, message: "empty note" };
	if (markdown.length > MAX_NOTE_CHARS) return { status: 413, message: `a note holds at most ${MAX_NOTE_CHARS} characters` };
	return { markdown };
}



/**
 * Write a note on a board: a fresh card, or a revision of the one its `key` names.
 *
 * It is the service behind `POST /card/note`, and behind the `cards.note` a plugin calls, so an agent
 * stepping through a job revises one note instead of stacking a copy of it, whichever way it came in.
 * The answer is the route's payload. A note the board will not draw throws, with the status the route
 * would have answered, so a caller with no response to write still says what went wrong. A blank note
 * is written only with the internal `allowEmpty` option the human route passes, and only for a new,
 * unkeyed note: a keyed revision keeps the old refusal rather than clearing the card it names. The JSON
 * body is never read for it, so the plugin and thread contracts keep refusing an empty note.
 */
export function noteOnBoard(board, body, options = {}) {
	const key = field(body.key);
	const text = noteText(body, options?.allowEmpty === true && !key);
	if (text.status) {
		const refused = new Error(text.message);
		refused.status = text.status;
		throw refused;
	}
	const markdown = text.markdown;
	const title = field(body.title);
	// The form the card is drawn in and what it builds on: a size nobody names is ignored, and an `after`
	// of ids and keys that name nothing on this board is no arrow at all.
	const size = CARD_SIZES.includes(body.size) ? body.size : "";
	const after = predecessors(board, body.after);
	const root = rootOf(board, body);
	// A wide card holds more labels than a narrow one, so the audit is told the width the card is drawn
	// at: telling a model to go wide when it already did is a warning it cannot act on.
	const report = noteReport(markdown, size === "wide" ? WIDE_CARD : undefined);
	// A key makes the card stable: saying the same thing twice revises one note instead of stacking
	// a second copy of it on the board, which is what a running agent stepping through a job does.
	const held = cardByKey(board, key, "note");
	if (held) {
		held.markdown = markdown;
		held.updatedAt = Date.now();
		if (title) held.title = title;
		// A revision that says nothing about the size or the lineage leaves what the card already carries.
		if (size) held.size = size;
		if (after.length) held.after = after;
		// Ownership moves only when a fork takes the card or a new thread starts answering it, so a
		// revision never changes who is responsible for the card it revises.
		if (root && !held.ownerThread) held.ownerThread = root;
		const rect = placedRect(body);
		if (rect) held.rect = rect;
		broadcast(board, { type: "update", card: plainCardFor(held, board) });
		scheduleSave(board);
		return { cardId: held.id, card: plainCardFor(held, board), updated: true, ...(report ? { report } : {}) };
	}
	makeRoom(board);
	const note = {
		id: randomUUID(),
		type: "note",
		title: title || "note",
		markdown,
		at: Date.now(),
		...(key ? { key } : {}),
		...(after.length ? { after } : {}),
		...(size ? { size } : {}),
		...(root ? { threadRoot: anchorOf(board, root), ownerThread: root } : {}),
	};
	const rect = placedRect(body);
	if (rect) note.rect = rect;
	board.cards.set(note.id, note);
	broadcast(board, { type: "card", card: plainCardFor(note, board) });
	scheduleSave(board);
	return { cardId: note.id, card: plainCardFor(note, board), ...(report ? { report } : {}) };
}



export async function onNote(req, res, board, caller) {
	const body = await readJson(req, res);
	if (!body) return;
	let written;
	try {
		// A blank note is the human's empty card: `caller` is the routing dispatch's decision beside
		// `callerOf`, so a thread token on this THREAD_ROUTES path keeps the old refusal while the
		// human at the keyboard may leave a note blank to edit it. The body cannot opt in on its own.
		written = noteOnBoard(board, body, { allowEmpty: Boolean(caller && caller.human) });
	} catch (error) {
		return void fail(res, error.status ?? 500, error.message);
	}
	answer(res, 200, written);
}



/** Whether a resolved path is the folder itself or something under it. */
function insideFolder(root, target) {
	return target === root || target.startsWith(`${root}/`);
}


/** Read a file inside the workspace, refusing anything that leaves it. */
export function readInsideWorkspace(folder, wanted) {
	const target = resolve(folder, String(wanted ?? ""));
	const root = resolve(folder);
	if (!insideFolder(root, target)) {
		throw new Error(`${wanted} is outside the workspace`);
	}
	const stat = statSync(target, { throwIfNoEntry: false });
	if (!stat) throw new Error(`${wanted} does not exist`);
	if (!stat.isFile()) throw new Error(`${wanted} is not a file`);
	if (stat.size > MAX_HTML_CHARS) throw new Error(`${wanted} is larger than ${MAX_HTML_CHARS} bytes`);
	const content = readFileSync(target, "utf8");
	// A binary file read as text is a card full of replacement characters, so say so instead.
	if (content.includes("\u0000")) throw new Error(`${wanted} is not a text file`);
	return content;
}



/** The folder a card's paths are read against: its owner's tree, or the board's own folder. */
function folderFor(board, body) {
	const owner = board.threads.get(field(body?.threadRoot ?? body?.ownerThread, 100));
	return owner ? workdirOf(board, owner) : board.folder;
}

/** A file inside the workspace, named as the drawer knows it, or a refusal naming what was asked. */
function fileInWorkspace(board, body, wanted) {
	const folder = folderFor(board, body);
	const target = resolve(folder, String(wanted ?? ""));
	if (!insideFolder(resolve(folder), target)) throw new Error(`${wanted} is outside the workspace`);
	const stat = statSync(target, { throwIfNoEntry: false });
	if (!stat) throw new Error(`${wanted} does not exist`);
	if (!stat.isFile()) throw new Error(`${wanted} is not a file`);
	return relative(folder, target) || basename(wanted) || wanted;
}

/**
 * Write an html card on a board: a fresh card, or a revision of the one its `key` names. The page
 * travels inline in `html`, or is read from a workspace file named by `path` — both are one card,
 * because what the human sees is the rendered page either way. The service behind `POST /card/html`,
 * behind the `cards.html` a plugin calls, and behind `board_html`.
 */
export function htmlOnBoard(board, body) {
	const folder = folderFor(board, body);
	let html = "";
	if (typeof body?.html === "string" && body.html.trim()) html = body.html;
	else if (field(body?.path, 400)) {
		try {
			html = readInsideWorkspace(folder, field(body.path, 400));
		} catch (error) {
			const refused = new Error(error.message);
			refused.status = 409;
			throw refused;
		}
	} else {
		const refused = new Error("html or path is required");
		refused.status = 400;
		throw refused;
	}
	if (!html.trim()) {
		const refused = new Error("empty html");
		refused.status = 400;
		throw refused;
	}
	if (html.length > MAX_HTML_CHARS) {
		const refused = new Error(`an html card holds at most ${MAX_HTML_CHARS} characters`);
		refused.status = 413;
		throw refused;
	}
	const title = field(body.title) || "html";
	const key = field(body.key);
	const size = CARD_SIZES.includes(body.size) ? body.size : "";
	const after = predecessors(board, body.after);
	const root = rootOf(board, body);
	const held = cardByKey(board, key, "html");
	if (held) {
		held.html = html;
		held.updatedAt = Date.now();
		if (title) held.title = title;
		if (size) held.size = size;
		if (after.length) held.after = after;
		if (root && !held.ownerThread) held.ownerThread = root;
		broadcast(board, { type: "update", card: plainCardFor(held, board) });
		scheduleSave(board);
		return { cardId: held.id, card: plainCardFor(held, board), updated: true };
	}
	makeRoom(board);
	const card = {
		id: randomUUID(),
		type: "html",
		title,
		html,
		at: Date.now(),
		...(key ? { key } : {}),
		...(after.length ? { after } : {}),
		...(size ? { size } : {}),
		...(root ? { threadRoot: anchorOf(board, root), ownerThread: root } : {}),
	};
	board.cards.set(card.id, card);
	broadcast(board, { type: "card", card: plainCardFor(card, board) });
	scheduleSave(board);
	return { cardId: card.id, card: plainCardFor(card, board) };
}

export async function onHtml(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	let written;
	try {
		written = htmlOnBoard(board, body);
	} catch (error) {
		return void fail(res, error.status ?? 500, error.message);
	}
	answer(res, 200, written);
}

/** A markdown link to a file, segment-encoded so a space or a bracket in the name cannot break it. */
function fileLink(rel) {
	const href = rel.split("/").map(encodeURIComponent).join("/");
	return `[${basename(rel)}](file:${href})`;
}

/**
 * Reveal a file in the files drawer, and leave a small artefact behind: a note whose one link, when
 * clicked, reveals the file again. The drawer is the board's file viewer; a card never copies it.
 */
function revealOnBoard(board, body) {
	const wanted = field(body?.path, 400);
	if (!wanted) {
		const refused = new Error("path is required");
		refused.status = 400;
		throw refused;
	}
	const rel = fileInWorkspace(board, body, wanted);
	broadcast(board, { type: "reveal", path: rel });
	const held = noteOnBoard(board, {
		markdown: fileLink(rel),
		title: field(body.title) || basename(rel),
		key: field(body.key) || `file:${rel}`,
		size: CARD_SIZES.includes(body.size) ? body.size : "compact",
		after: body.after,
		threadRoot: body.threadRoot,
	});
	return { revealed: true, path: rel, cardId: held.cardId, card: held.card, updated: Boolean(held.updated) };
}

/**
 * What an html card may ask of the board through its frame: a ping, a drawer reveal, a note. The
 * frame is sandboxed with an opaque origin, so it cannot call this route itself — the board page
 * relays its messages here with the human's session, and nothing else is offered: no token, no
 * cookie, no shell, no editor. This route is not in `THREAD_ROUTES`: it belongs to the page.
 */
export async function onHtmlBridge(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const method = typeof body.method === "string" ? body.method : "";
	const params = body.params && typeof body.params === "object" ? body.params : {};
	const held = body.cardId ? board.cards.get(String(body.cardId)) : undefined;
	const from = held ? { threadRoot: held.ownerThread ?? held.threadRoot } : {};
	try {
		if (method === "ping") return answer(res, 200, { ok: true });
		if (method === "reveal") return answer(res, 200, revealOnBoard(board, { ...from, path: params.path }));
		if (method === "note") {
			if (typeof params.markdown !== "string" || !params.markdown.trim()) return void fail(res, 400, "markdown is required");
			const written = noteOnBoard(board, { ...from, markdown: params.markdown, title: params.title, key: params.key });
			return answer(res, 200, { cardId: written.cardId, card: written.card });
		}
		return void fail(res, 400, `unknown method ${method || "(none)"}: a card may ping, reveal or note`);
	} catch (error) {
		return void fail(res, error.status ?? 409, error.message);
	}
}



/** The note the human edited: the text is theirs, so it is stored as written. */
export async function onEdit(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const held = board.cards.get(String(body.cardId ?? ""));
	const note = held && held.type === "note" ? held : undefined;
	if (!note) return void fail(res, 409, "not an editable note");
	if (typeof body.markdown !== "string") return void fail(res, 400, "markdown is required");
	if (body.markdown.length > MAX_NOTE_CHARS) return void fail(res, 413, `a note holds at most ${MAX_NOTE_CHARS} characters`);
	note.markdown = body.markdown;
	note.updatedAt = Date.now();
	broadcast(board, { type: "update", card: plainCardFor(note, board) });
	scheduleSave(board);
	answer(res, 200, { card: plainCardFor(note, board) });
}



/**
 * The human names a card. A thread is drawn as a card of its own, so its name lives on the thread;
 * every other card carries its own title. A name the human typed is theirs, kept as written.
 */
export async function onRename(req, res, board) {
	const body = await readJson(req, res);
	if (!body) return;
	const title = field(body.title, MAX_TITLE_CHARS);
	if (!title) return void fail(res, 400, "title is required");
	const id = String(body.cardId ?? "");
	const card = board.cards.get(id);
	if (card) {
		card.title = title;
		card.updatedAt = Date.now();
		updateCard(board, card);
		answer(res, 200, { cardId: card.id, card: plainCardFor(card, board) });
		return;
	}
	const thread = board.threads.get(id);
	if (!thread) return void fail(res, 409, "no such card");
	thread.title = title;
	update(board, thread);
	answer(res, 200, { cardId: thread.id, card: cardFor(thread, board) });
}



/**
 * Where a workspace-scoped listing may stand: `asked` read against `folder` and only against it, so an
 * empty or `/` path is the folder itself. The check is made on what the path resolves to rather than on
 * what was typed, because a link inside the folder can still point out of it. `null` is a refusal.
 */
function folderInsideWorkspace(folder, asked) {
	try {
		const root = realpathSync(folder);
		let dir = realpathSync(resolve(root, String(asked ?? "").replace(/^\/+/, "")));
		if (!insideFolder(root, dir)) return null;
		let named = "";
		if (!statSync(dir).isDirectory()) {
			named = basename(dir);
			dir = dirname(dir);
		}
		return { root, dir, named };
	} catch {
		return null;
	}
}


/**
 * The composer's file picker walks folders and answers with paths, never with file contents. With a
 * `workspace` it walks that board's folder alone, so what it offers is what the board can attach.
 *
 * A `card` names the card the field answers for: a `!` command runs in that thread's tree, so its
 * completion is listed from the tree itself rather than from the folder the daemon was launched in.
 * `dots` offers the entries the picker keeps out of sight — `.agents`, `.env` — which are the ones a
 * command names most often. Neither changes what a listing without them says.
 */
export function onBrowse(url, res) {
	const start = process.cwd();
	const scoped = url.searchParams.has("workspace");
	const asked = url.searchParams.get("path") ?? "";
	const dots = url.searchParams.has("dots");
	let root = start;
	let dir = start;
	let named = "";
	if (scoped) {
		const workspace = workspaceById(url.searchParams.get("workspace") ?? "");
		if (!workspace) return void fail(res, 409, "no such workspace");
		// Where a `!` command would stand, read the way the shell route reads it: the thread's own tree, or
		// the board's folder for a thread that works in place. The sandbox is the same check on that root.
		const board = url.searchParams.has("card") ? boardFor(workspace) : null;
		const card = url.searchParams.get("card") ?? "";
		const thread = board ? threadForRuntime(board, card) : undefined;
		const inside = folderInsideWorkspace(thread ? workdirOf(board, thread) : workspace.folder, asked);
		if (!inside) return void fail(res, 404, `no such folder: ${asked}`);
		root = inside.root;
		dir = inside.dir;
		named = inside.named;
	} else if (asked) {
		const expanded = asked === "~" ? homedir() : asked.startsWith("~/") ? join(homedir(), asked.slice(2)) : resolve(start, asked);
		try {
			dir = realpathSync(expanded);
			if (!statSync(dir).isDirectory()) {
				named = basename(dir);
				dir = dirname(dir);
			}
		} catch {
			return void fail(res, 404, `no such folder: ${asked}`);
		}
	}
	const query = (url.searchParams.get("q") ?? named).trim().toLowerCase();
	const entries = [];
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".") && !dots) continue;
			if (CONTROL_CHARS.test(entry.name)) continue;
			if (query && !entry.name.toLowerCase().includes(query)) continue;
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDir = statSync(join(dir, entry.name)).isDirectory();
				} catch {
					continue; // a link to nothing would only fail after it was picked
				}
			}
			entries.push({ name: entry.name, path: join(dir, entry.name), dir: isDir });
		}
	} catch {
		return void fail(res, 403, `cannot list ${dir}`);
	}
	entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
	answer(res, 200, {
		path: dir,
		parent: dirname(dir),
		home: homedir(),
		cwd: root,
		entries: entries.slice(0, BROWSE_LIMIT),
		total: entries.length,
		truncated: entries.length > BROWSE_LIMIT,
	});
}


/**
 * How long the shell may take to name its commands. The plain shell answers in about 10ms here, so this is a
 * deadline no ordinary answer meets, and the one thing a suggestion must never do is wait: a Tab that reaches
 * it answers with the search path alone.
 */
const COMPGEN_DEADLINE_MS = 300;

/** What a printed line must look like to be a program name: a bare word, never a path or a sentence. */
const PROGRAM_NAME = /^[\w.+-]+$/;

/** The names in a printed listing that start with the prefix, which is what a `!` word may be written over with. */
function printedNames(out, prefix) {
	return out
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => PROGRAM_NAME.test(line) && line.toLowerCase().startsWith(prefix));
}

/**
 * How each shell is asked for the names of its own: the script, run as `-c`, with the prefix as `$1`.
 *
 * bash answers with `compgen -b` and not `-A command`, because the latter prints the language's keywords too
 * and `fi` is a syntax error rather than a command to complete. zsh has no `compgen`, and its builtins live in
 * `$builtins`. `$commands` is not printed: it is the search path again — 3744 of its 3749 names here are ones
 * the walk below already reports — and the five it adds are `local`, which `$builtins` holds too, and four
 * names zsh cannot run: a link to a directory (`/usr/bin/X11`), a file this user cannot execute (`dumpcap`),
 * a link to nothing and a directory. `zsh -c X11` answers `permission denied`, rc 126.
 * The pattern is `${p}*` without `${~p}`, so a word holding a metacharacter is matched as characters;
 * whichever line the shell still prints that does not start with the word is dropped below.
 *
 * A shell not named here has no such table to ask: `/bin/sh`, which on this host is dash, is walked and
 * nothing else, which is what it had before there was anything to ask.
 */
const OWN_NAMES = {
	bash: 'compgen -b -- "$1"',
	zsh: 'p="$1"; print -l ${(M)${(ko)builtins}:#${p}*}',
};

/**
 * The names the shell that runs a `!` line reports for a prefix: the ones no search path holds.
 *
 * The search path is a directory listing, so a name the shell keeps for itself is not in it — bash's builtins
 * nowhere, zsh's builtins nowhere, zsh's own `echo` shadowed by `/usr/bin/echo` in the listing. The one
 * interpreter that runs the line is therefore the one asked, so every name it reports is a name it can run and
 * no name it can run is left out: `printf` and `source` under zsh, `compgen` and `readonly` under bash.
 *
 * The shell is asked with `-c` rather than `-lc`. The prefix-filtered login shell was measured here at a
 * median of 111ms, most of it its own startup (about 105ms for `echo hi`), which is past the point a
 * keystroke may wait; the plain shell answers the same prefix in about 17ms under zsh and 7ms under bash. A
 * function a profile defines is therefore not completed — it is bought with every Tab waiting a tenth of a
 * second.
 *
 * The word goes to the shell as an argument, so a word that reads like shell syntax stays a word, the answer
 * is capped where the shell route caps its own output, and the spawn is asynchronous and killed at the
 * deadline. A shell that cannot start at all, or has no table to report, answers with nothing: every one of
 * those roads leaves the search path's own listing to speak for itself.
 */
function shellNames(prefix) {
	const shell = commandShell();
	// The name of the shell that really runs, so `/bin/sh` being a link to bash finds bash's own table.
	const asks = OWN_NAMES[basename(realpathSync(shell))];
	if (!asks) return Promise.resolve([]);
	return new Promise((done) => {
		let settled = false;
		const finish = (names) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			// Whatever the shell is still doing, the answer is on its way out and this is its only pid.
			try {
				child.kill();
			} catch {
				// Already gone, which is what this wanted.
			}
			done(names);
		};
		const child = spawn(shell, ["-c", asks, shell, prefix], { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		const deadline = setTimeout(() => finish([]), COMPGEN_DEADLINE_MS);
		child.stdout.on("data", (chunk) => {
			const room = SHELL_OUTPUT_CHARS - out.length;
			if (room > 0) out += String(chunk).slice(0, room);
		});
		child.on("error", () => finish([]));
		child.on("close", () => finish(printedNames(out, prefix)));
	});
}

/**
 * The programs a `!` command can name: the first word of a command is looked up on the shell's search
 * path, so that is where the names come from. The shell route spawns with no `env` of its own, which
 * makes the daemon's own `PATH` exactly what a command resolves against.
 *
 * The search path is not the whole story, because the shell that runs the line knows names of its own — its
 * builtins — so what it reports for the same prefix is merged in. A name on both lists is one candidate, and
 * the shell asked is that same one (`commandShell`), so the listing is neither wider nor narrower than what a
 * `!` line can run.
 *
 * `prefix` is the word the human has typed so far, and the listing is narrowed by it before it is
 * capped, so a short word sees every program that starts with it. Only a real file that runs counts: a
 * folder on the path, a file nobody made executable, and a search-path entry that is not there are all
 * skipped rather than reported.
 */
export async function onPrograms(url, res) {
	const prefix = (url.searchParams.get("prefix") ?? "").trim().toLowerCase();
	const seen = new Set();
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		let names;
		try {
			names = readdirSync(dir);
		} catch {
			continue; // a search-path entry that is not there is ordinary, not an error
		}
		for (const name of names) {
			if (seen.has(name)) continue;
			if (CONTROL_CHARS.test(name)) continue;
			if (prefix && !name.toLowerCase().startsWith(prefix)) continue;
			const full = join(dir, name);
			try {
				// A link to a program is a program, and the mode that matters is the one it resolves to.
				if (!statSync(full).isFile()) continue;
				accessSync(full, constants.X_OK);
			} catch {
				continue;
			}
			seen.add(name);
			// The listing is capped, so the walk stops one name past the cap rather than stat every name
			// on the path: an empty prefix would otherwise look at every program there is, to throw the
			// surplus away. `total` is then at least the cap plus one, which is what `truncated` says.
			if (seen.size > BROWSE_LIMIT) break;
		}
		if (seen.size > BROWSE_LIMIT) break;
	}
	// The shell's own names are merged in after the walk, so `total`, `truncated` and the cap count one list: the
	// answer is the merged names in order, up to the cap. A shell with nothing to add leaves the search path's
	// own listing, which is what this answers with rather than a failure.
	let fromShell = [];
	try {
		fromShell = await shellNames(prefix);
	} catch {
		// Nothing to add, and nothing to report: the listing is still an answer.
	}
	for (const name of fromShell) {
		if (seen.has(name)) continue;
		seen.add(name);
	}
	const programs = [...seen].sort((a, b) => a.localeCompare(b));
	answer(res, 200, {
		programs: programs.slice(0, BROWSE_LIMIT),
		total: programs.length,
		truncated: programs.length > BROWSE_LIMIT,
	});
}
