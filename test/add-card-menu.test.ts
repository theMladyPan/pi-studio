/**
 * The `+` menu: a thread, an empty card, or a shell command.
 *
 * The daemon half is exercised two ways: the route handler with each caller the routing dispatch
 * can hand it, and one booted daemon for the human's blank note end to end. The client half has no
 * module to import — the menu lives in `public/client/board.js` beside the header menus it reuses —
 * so its block is read out and run with fake anchors where behaviour is the point (placement), and
 * the rest is pinned by structure: the menu's order, the routes it posts, and the `t` shortcut that
 * must still start a thread directly. The paint is checked by eye, as in the other client suites.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { bootDaemon } from "../test-support/daemon.ts";
import { removeTree } from "../test-support/temp.ts";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), "pi-studio-add-card-menu-"));
process.env.PI_STUDIO_STATE = join(root, "state");

const { onNote, noteOnBoard } = await import("../server/routes/board/content.ts");
const { boardFor } = await import("../server/store.ts");

after(async () => {
	await removeTree(root);
});

const workFolder = mkdtempSync(join(tmpdir(), "pi-studio-add-card-menu-work-"));
after(async () => {
	await removeTree(workFolder);
});

const board = boardFor({ id: "add-card-menu-board", folder: workFolder, name: "add-card-menu" }) as any;

/** One request body on a fake request, and the answer written beside it. */
function fakeReq(body: unknown): any {
	return Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
}

function fakeRes(): { res: any } {
	const res: any = { status: 0, body: "" };
	res.writeHead = (status: number) => {
		res.status = status;
	};
	res.end = (body: string) => {
		res.body = String(body ?? "");
	};
	return { res };
}

// ------------------------------------------------------------------ the route

test("the human at the keyboard may leave a note blank, and it is stored blank", async () => {
	const { res } = fakeRes();
	await onNote(fakeReq({ markdown: "" }), res, board, { human: true });
	assert.equal(res.status, 200, res.body);
	const card = JSON.parse(res.body).card;
	assert.equal(card.type, "note");
	assert.equal(card.markdown, "");
	assert.equal(board.cards.get(card.id).markdown, "");
});

test("a thread's token keeps the old refusal, even when the body asks to opt in", async () => {
	const caller = { human: false, board: { id: board.id }, thread: {} };
	for (const body of [{ markdown: "" }, { markdown: "   " }, { markdown: "", allowEmpty: true }]) {
		const { res } = fakeRes();
		await onNote(fakeReq(body), res, board, caller);
		assert.equal(res.status, 400, JSON.stringify(body));
		assert.equal(res.body, "empty note");
	}
});

test("no caller on the route refuses a blank note", async () => {
	const { res } = fakeRes();
	await onNote(fakeReq({ markdown: "" }), res, board, undefined);
	assert.equal(res.status, 400);
	assert.equal(res.body, "empty note");
});

// ------------------------------------------------------------ the plugin contract

test("the plugin contract still refuses an empty note from the body alone", () => {
	for (const body of [{ markdown: "" }, { markdown: "   " }, { markdown: "", allowEmpty: true }]) {
		assert.throws(
			() => noteOnBoard(board, body),
			(error: any) => error.status === 400 && error.message === "empty note",
			JSON.stringify(body),
		);
	}
	const written = noteOnBoard(board, { markdown: "a real sentence" });
	assert.ok(written.cardId);
	assert.equal((written.card as any).markdown, "a real sentence");
});

test("only the internal option, never the body, leaves a note blank at the service", () => {
	const written = noteOnBoard(board, { markdown: "" }, { allowEmpty: true });
	assert.ok(written.cardId);
	assert.equal((written.card as any).markdown, "");
});

// --------------------------------------------------------------- end to end

test("a booted daemon leaves a human blank note on the board", async () => {
	const state = mkdtempSync(join(tmpdir(), "pi-studio-add-card-menu-state-"));
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-add-card-menu-folder-"));
	const daemon = await bootDaemon({ repo, state });
	const get = async (path: string, init?: RequestInit) => {
		const res = await fetch(daemon.base + path, init);
		return { status: res.status, body: await res.text() };
	};
	const post = (path: string, body?: unknown) =>
		get(`${path}?token=${daemon.token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
	try {
		const opened = await post("/workspace", { folder });
		assert.equal(opened.status, 200, opened.body);
		const boardId = JSON.parse(opened.body).board.id as string;
		const postTo = (path: string, body?: unknown) =>
			get(`${path}?token=${daemon.token}&workspace=${boardId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
		const made = await postTo("/card/note", { markdown: "" });
		assert.equal(made.status, 200, made.body);
		const cardId = JSON.parse(made.body).cardId as string;
		assert.ok(cardId);
		const stateOut = await get(`/state?token=${daemon.token}&workspace=${boardId}`);
		assert.equal(stateOut.status, 200, stateOut.body);
		const held = (JSON.parse(stateOut.body).cards as any[]).find((one) => one.id === cardId);
		assert.ok(held, "the blank note is not on the board");
		assert.equal(held.markdown, "");
	} finally {
		daemon.child.kill();
		await removeTree(state);
		await removeTree(folder);
	}
});

// ---------------------------------------------------------------- the client

const BOARD_SOURCE = readFileSync(new URL("../public/client/board.js", import.meta.url), "utf8");
const HTML_SOURCE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const CSS_SOURCE = readFileSync(new URL("../public/client/styles/board.css", import.meta.url), "utf8");

test("the menu stands in the page in the order the spec names", () => {
	assert.match(HTML_SOURCE, /id="newMenu"[^>]*role="menu"/, "the + button has no menu");
	const order = ["Create new thread", "Create empty card", "Run command"].map((label) => HTML_SOURCE.indexOf(label));
	for (const at of order) assert.ok(at >= 0, "a menu item is missing");
	assert.deepEqual([...order].sort((a, b) => a - b), order, "the menu items are out of order");
	assert.ok(HTML_SOURCE.indexOf('id="shellBox"') > order[2], "the command row is not after the items");
	assert.ok(HTML_SOURCE.includes("runs in the board folder"), "the command row does not say where it runs");
	assert.ok(HTML_SOURCE.includes('id="shellInput"'), "the command has no input");
	assert.ok(HTML_SOURCE.includes('id="shellRun"'), "the command has no explicit run press");
	assert.match(HTML_SOURCE, /id="newThread"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/, "the + button does not open a menu");
});

test("the menu reuses the header-menus machinery, placed upward", () => {
	assert.ok(BOARD_SOURCE.includes("{ btn: newThreadBtn, menu: newMenu, up: true }"), "the menu is not in headerMenus");
	assert.ok(BOARD_SOURCE.includes('newThreadBtn.addEventListener("click", () => toggleHeaderMenu(newThreadBtn, newMenu, true))'), "+ does not open the menu");
	assert.ok(BOARD_SOURCE.includes("if (menu === newMenu) shellBox.hidden = true;"), "closing does not put the command row away");
	assert.ok(BOARD_SOURCE.includes('event.target.closest("#runtimePick, #cmdPick, .composer, #boardConfig, #configBtn, #promptEditor, .header-menu, #viewBtn, #housekeepingBtn, #toolboxBtn, #newThread")'), "a press on + would shut the menu before it opened");
	assert.ok(BOARD_SOURCE.includes('if (event.target.closest("input, textarea")) return;'), "arrow travel would steal the command words");
	assert.ok(CSS_SOURCE.includes(".header-menu .new-shell"), "the command row carries no menu styling");
	assert.ok(CSS_SOURCE.includes("var(--muted)") && CSS_SOURCE.includes("var(--border)"), "the command row does not use the shared tokens");
});

test("each item does what it names, with the shell in the board folder", () => {
	assert.ok(BOARD_SOURCE.includes('document.getElementById("createThreadBtn").addEventListener("click"'), "the first item does not start a thread");
	assert.ok(BOARD_SOURCE.includes("void startThread();"), "the first item does not call startThread");
	assert.ok(BOARD_SOURCE.includes('document.getElementById("createEmptyCardBtn").addEventListener("click"'), "the second item creates no card");
	assert.ok(BOARD_SOURCE.includes("body: JSON.stringify({ markdown: \"\" })"), "the empty card is not blank");
	assert.ok(BOARD_SOURCE.includes("startEditing(entry);"), "the empty card is not opened for editing");
	assert.ok(BOARD_SOURCE.includes("body: JSON.stringify({ command })"), "the shell is not run from the board folder alone");
	assert.ok(BOARD_SOURCE.includes("focusCardWhenDrawn(ran.cardId)"), "the shell output is not centred");
	assert.ok(BOARD_SOURCE.includes('shellInput.addEventListener("keydown"'), "Enter does not submit the command");
});

test("t still starts a thread directly, without opening the menu", () => {
	const at = BOARD_SOURCE.indexOf('} else if (event.key === "t") {');
	assert.ok(at >= 0, "the t shortcut is gone");
	const block = BOARD_SOURCE.slice(at, at + 400);
	assert.ok(block.includes("void startThread();"), "t does not start a thread");
	assert.ok(!block.includes("toggleHeaderMenu"), "t opens the menu");
});

test("upward placement keeps the menu above the corner button and on screen", () => {
	const start = BOARD_SOURCE.indexOf("function placeHeaderMenu(");
	const end = BOARD_SOURCE.indexOf("function closeHeaderMenus()");
	assert.ok(start >= 0 && end > start, "placement is not marked off");
	const source = BOARD_SOURCE.slice(start, end);
	const window = { innerWidth: 1000, innerHeight: 800 };
	const place = (new Function("window", `${source}\nreturn placeHeaderMenu;`) as any)(window) as (menu: any, anchor: any, up?: boolean) => void;
	const anchor = (rect: Record<string, number>) => ({ getBoundingClientRect: () => rect });
	const menu = () => ({ offsetWidth: 200, offsetHeight: 120, style: {} as Record<string, string> });

	const down = menu();
	place(down, anchor({ left: 50, top: 40, bottom: 80 }), false);
	assert.equal(down.style.top, "84px");
	assert.equal(down.style.left, "50px");

	const up = menu();
	place(up, anchor({ left: 800, top: 600, bottom: 646 }), true);
	assert.equal(up.style.top, "476px");
	assert.equal(up.style.left, "788px");

	// A short viewport: the menu is held on screen rather than placed off the top.
	const clipped = menu();
	place(clipped, anchor({ left: 50, top: 80, bottom: 120 }), true);
	assert.equal(clipped.style.top, "12px");
});
