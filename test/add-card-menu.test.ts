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

test("the internal option leaves only an exactly empty, unkeyed note blank", () => {
	// A missing or non-string body, and whitespace alone, keep the old refusal even with the option.
	for (const body of [{}, { markdown: 42 }, { markdown: null }, { markdown: "   " }]) {
		assert.throws(
			() => noteOnBoard(board, body, { allowEmpty: true }),
			(error: any) => error.status === 400 && error.message === "empty note",
			JSON.stringify(body),
		);
	}
	// A keyed blank would clear the card it names, so it is refused and the card keeps its words.
	const keyed = noteOnBoard(board, { markdown: "held words", key: "blank-guard" });
	assert.throws(
		() => noteOnBoard(board, { markdown: "", key: "blank-guard" }, { allowEmpty: true }),
		(error: any) => error.status === 400 && error.message === "empty note",
	);
	assert.equal(board.cards.get(keyed.cardId).markdown, "held words");
	// The human route is bound the same way: no markdown at all is not an empty card.
	return (async () => {
		const { res } = fakeRes();
		await onNote(fakeReq({}), res, board, { human: true });
		assert.equal(res.status, 400);
		assert.equal(res.body, "empty note");
	})();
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
	const place = new Function("uiWidth", "uiRect", `${source}\nreturn placeHeaderMenu;`)(
		() => 1000, (anchor: { getBoundingClientRect(): Record<string, number> }) => anchor.getBoundingClientRect(),
	) as (menu: any, anchor: any, up?: boolean) => void;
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

test("menu travel skips hidden and disabled buttons, including the put-away shell run", () => {
	const start = BOARD_SOURCE.indexOf("function focusableMenuItems(");
	const end = BOARD_SOURCE.indexOf("for (const { menu } of headerMenus)");
	assert.ok(start >= 0 && end > start, "the travel list is not marked off");
	const focusable = (new Function(`${BOARD_SOURCE.slice(start, end)}\nreturn focusableMenuItems;`) as any)() as (menu: any) => any[];
	const button = (extra: Record<string, unknown> = {}) => ({ disabled: false, hidden: false, closest: () => null, ...extra });
	// The run press sits in the shell row: while the row is hidden its closest hidden ancestor holds it.
	let shellShown = false;
	const shellRun = button({ closest: (selector: string) => (selector === "[hidden]" && !shellShown ? { hidden: true } : null) });
	const items = [button(), button({ hidden: true }), button({ disabled: true }), shellRun, button()];
	const menu = { querySelectorAll: () => items };
	assert.deepEqual(focusable(menu), [items[0], items[4]], "a hidden row's run press is a travel stop");
	shellShown = true;
	assert.deepEqual(focusable(menu), [items[0], shellRun, items[4]], "the shown run press is not a travel stop");
	assert.ok(BOARD_SOURCE.includes("const items = focusableMenuItems(menu);"), "menu travel does not use the filtered list");
});

test("Enter in the shell field does not submit while the IME is composing", () => {
	const start = BOARD_SOURCE.indexOf('shellInput.addEventListener("keydown"');
	const end = BOARD_SOURCE.indexOf("/**\n * The sheet that is up");
	assert.ok(start >= 0 && end > start, "the shell key handler is not marked off");
	let handler: ((event: any) => void) | undefined;
	const input = { addEventListener: (_kind: string, fn: (event: any) => void) => { handler = fn; } };
	let runs = 0;
	(new Function("shellInput", "runShellCommand", BOARD_SOURCE.slice(start, end)) as any)(input, () => { runs++; });
	assert.ok(handler, "the shell field listens for no keys");
	const press = (event: Record<string, unknown>) => {
		let prevented = 0;
		handler!({ preventDefault: () => prevented++, ...event });
		return prevented;
	};
	assert.equal(press({ key: "Enter", isComposing: true }), 0, "a composing Enter is prevented");
	assert.equal(press({ key: "Enter", keyCode: 229 }), 0, "a 229 Enter is prevented");
	assert.equal(runs, 0, "the IME submitted the command");
	assert.equal(press({ key: "Enter" }), 1, "a plain Enter does not submit");
	assert.equal(runs, 1, "a plain Enter does not submit the command");
	assert.equal(press({ key: "a" }), 0, "another key is prevented");
	assert.equal(runs, 1, "another key submitted the command");
});

test("a finished shell run settles only its own draft and its own menu", async () => {
	const runStart = BOARD_SOURCE.indexOf("let newMenuGeneration");
	const runEnd = BOARD_SOURCE.indexOf("function focusCardWhenDrawn");
	const toggleStart = BOARD_SOURCE.indexOf("function toggleHeaderMenu(");
	const toggleEnd = BOARD_SOURCE.indexOf('viewBtn.addEventListener("click"');
	assert.ok(runStart >= 0 && runEnd > runStart && toggleStart >= 0 && toggleEnd > toggleStart, "the shell run is not marked off");
	const setup = (ran: Record<string, unknown>) => {
		const input = { value: "ls -la" };
		const runBtn = { disabled: false };
		const shellBox = { hidden: true };
		const expiry = { value: false };
		const shown: string[] = [];
		const newMenu: any = {
			hidden: true,
			querySelector: () => ({ focus() {} }),
			contains: () => true,
			setAttribute() {},
		};
		const corner: any = { setAttribute() {}, focus() { expiry.value = true; } };
		let resolveFetch!: (value: any) => void;
		let closedAll = 0;
		const api = (new Function(
			"shellInput", "shellRunBtn", "newMenu", "shellBox", "newThreadBtn", "document", "fetch", "checkResponse", "hintLine", "focusCardWhenDrawn", "lastSaid", "auth", "closeHeaderMenus", "shownConfig", "closePick", "placeHeaderMenu",
			`${BOARD_SOURCE.slice(runStart, runEnd)}\n${BOARD_SOURCE.slice(toggleStart, toggleEnd)}\nreturn { runShellCommand, toggleHeaderMenu };`,
		) as any)(
			input, runBtn, newMenu, shellBox, corner,
			{ activeElement: {} },
			() => new Promise((resolve) => { resolveFetch = resolve; }),
			async () => {},
			(line: string) => shown.push(line),
			() => {},
			(output: unknown) => String(output ?? ""),
			"token=fake",
			() => { closedAll++; newMenu.hidden = true; shellBox.hidden = true; },
			() => {}, () => {}, () => {},
		) as { runShellCommand: () => Promise<void>; toggleHeaderMenu: (btn: any, menu: any, up?: boolean) => void };
		return {
			api, input, runBtn, shellBox, newMenu, corner,
			finish: () => resolveFetch({ json: async () => ran }),
			closedAll: () => closedAll,
			resetClosedAll: () => { closedAll = 0; },
		};
	};

	// The run's own interaction: the draft is cleared and only the `+` menu shuts.
	{
		const { api, input, shellBox, newMenu, finish, closedAll, resetClosedAll } = setup({ exitCode: 0, cardId: "card-1", output: "ok" });
		api.toggleHeaderMenu({ setAttribute() {} }, newMenu, true);
		assert.equal(newMenu.hidden, false, "the + menu did not open");
		const pending = api.runShellCommand();
		resetClosedAll();
		finish();
		await pending;
		assert.equal(input.value, "", "the submitted draft was not cleared");
		assert.equal(newMenu.hidden, true, "the + menu was not shut");
		assert.equal(shellBox.hidden, true, "the shell row was not put away");
		assert.equal(closedAll(), 0, "completion shut every header menu");
	}

	// A draft rewritten while the run was in flight is neither cleared nor shut away.
	{
		const { api, input, newMenu, finish } = setup({ exitCode: 0, cardId: "card-1", output: "ok" });
		api.toggleHeaderMenu({ setAttribute() {} }, newMenu, true);
		const pending = api.runShellCommand();
		input.value = "pwd";
		finish();
		await pending;
		assert.equal(input.value, "pwd", "a newer draft was erased");
		assert.equal(newMenu.hidden, false, "the + menu was shut under a newer draft");
	}

	// Closing and reopening the `+` menu while pending is a new interaction: it stays open.
	{
		const { api, input, newMenu, finish } = setup({ exitCode: 0, cardId: "card-1", output: "ok" });
		const corner = { setAttribute() {} };
		api.toggleHeaderMenu(corner, newMenu, true);
		const pending = api.runShellCommand();
		api.toggleHeaderMenu(corner, newMenu, true); // shut
		assert.equal(newMenu.hidden, true, "the + menu did not shut");
		api.toggleHeaderMenu(corner, newMenu, true); // the human's new opening
		assert.equal(newMenu.hidden, false, "the + menu did not reopen");
		finish();
		await pending;
		assert.equal(newMenu.hidden, false, "completion shut a reopened menu");
		assert.equal(input.value, "ls -la", "completion cleared a reopened menu's draft");
	}
});
