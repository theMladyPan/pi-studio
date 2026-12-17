import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { mountQuick } from "../public/client/mobile/quick.js";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { mountConversation } from "../public/client/mobile/conversation.js";

/**
 * The mobile picker's decisions, exercised.
 *
 * The picker lives in the board's page, so there is no module to import. Instead the block the client
 * marks as the picker's own — from its opening banner to the one that closes it — is read out of
 * `public/client/board.js` and run here. It is written to call nothing of the board's while it is being
 * defined, so the functions the picker runs are the ones under test rather than a copy of them.
 *
 * What that leaves uncovered is the paint: the tile grid, the open card's presentation override and the
 * bar. Those are checked by eye and by the structural assertions at the foot of this file, and this file
 * says so rather than pretending otherwise.
 */

class QuickElement extends EventTarget {
	id = "quick-fixture";
	className = "";
	children: QuickElement[] = [];
	classList = { add() {}, remove() {}, toggle() {} };
	dataset: Record<string, string> = {};
	style = { setProperty() {}, left: "", top: "" };
	attributes = new Map<string, string>();
	hidden = false;
	disabled = false;
	open = false;
	textContent = "";
	value = "";
	placeholder = "";
	parent?: QuickElement;
	scrollHeight = 100;
	clientHeight = 100;
	scrollTop = 0;
	get ownerDocument() { return Reflect.get(globalThis, "document"); }
	get childElementCount() { return this.children.length; }
	get firstElementChild() { return this.children[0]; }
	get nextElementSibling(): QuickElement | undefined { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
	append(...children: QuickElement[]) { for (const child of children) this.insertBefore(child, undefined); }
	replaceChildren(...children: QuickElement[]) { this.children = []; this.append(...children); }
	insertBefore(child: QuickElement, next: QuickElement | undefined) {
		child.remove();
		child.parent = this;
		const at = next ? this.children.indexOf(next) : this.children.length;
		this.children.splice(at, 0, child);
	}
	remove() {
		if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
		this.parent = undefined;
	}
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	getAttribute(name: string) { return this.attributes.get(name); }
	hasAttribute(name: string) { return this.attributes.has(name); }
	focus() {}
	showModal() { this.open = true; }
	close() { this.open = false; }
	getBoundingClientRect() { return { left: 0, right: 360, top: 0, bottom: 620, width: 360, height: 620 }; }
	click() { this.dispatchEvent(Object.assign(new Event("click"), { detail: 0 })); }
	find(match: (el: QuickElement) => boolean): QuickElement | undefined {
		if (match(this)) return this;
		for (const child of this.children) {
			const hit = child.find(match);
			if (hit) return hit;
		}
	}
}

function fakePage(t: TestContext, destroy?: () => void) {
	if (destroy) t.after(destroy);
	const window = new EventTarget();
	const createElement = () => new QuickElement();
	for (const [key, value] of Object.entries({
		document: Object.assign(new EventTarget(), { createElement, createElementNS: createElement, defaultView: window }),
		window, getComputedStyle: () => ({ getPropertyValue: () => "" }),
		location: new URL("https://studio.test/"),
		ResizeObserver: class { observe() {} disconnect() {} },
	})) {
		const before = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => before ? Object.defineProperty(globalThis, key, before) : Reflect.deleteProperty(globalThis, key));
	}
}

function quickFixture(t: TestContext) {
	fakePage(t);
	const launcher = new QuickElement();
	const wheel = new QuickElement();
	const sheet = new QuickElement();
	const attached = t.mock.fn();
	const pi = { id: "live", title: "Test", type: "sticky", status: "sent", harness: "pi", provider: "fixture",
		model: "old", capabilities: { compact: false, images: false, thinkingLevels: ["high", "xhigh"] } };
	const quota = { windows: [{ group: "Ultra", label: "weekly", window: "weekly", remainingPercent: 0 }] };
	const request = t.mock.fn(async (path: string, { method, body }: { method: string; body: Record<string, unknown> }) => {
		if (method === "POST") return { outcome: "ok", data: { card: { ...pi, ...body, thinking: body.level } } };
		const url = new URL(path, "https://studio.test");
		const agy = url.searchParams.get("harness") === "agy";
		const data = url.pathname === "/usage" ? quota : agy
			? { models: [{ provider: "agy", id: "fixture/new", name: "Fixture agy" }], trouble: "agy probe warning" }
			: { models: [{ provider: "fixture", model: "new" }] };
		return { outcome: "ok", data };
	});
	const quick = mountQuick({ launcher, wheel, sheet, inertRoots: [], workspace: "board", request,
		navigate() {}, pickAttachments: attached });
	t.after(() => quick.destroy());
	const update = (card: Record<string, unknown> = pi) => quick.update({ kind: card.type === "sticky" ? "thread" : "card", id: card.id },
		{ status: "fresh", cards: new Map([[card.id, card]]) });
	const open = (id: string) => {
		launcher.click();
		wheel.find(el => el.dataset.tool === id && !el.hidden)!.click();
	};
	return { pi, quick, sheet, update, open, attached, request,
		writes: () => request.mock.calls.map(call => call.arguments).filter(([, opts]) => opts.method === "POST") };
}

const afterReads = () => new Promise(resolve => setImmediate(resolve));

test("Mobile Quick browses harnesses without saving; a model assigns all three fields", async (t) => {
	const f = quickFixture(t);
	f.update();
	f.open("model");
	const tabs = f.sheet.find(el => el.className === "harness-tabs")!;
	assert.deepEqual(tabs?.children.map(el => el.textContent), ["Pi", "agy"]);
	tabs.children[1].click();
	await afterReads();
	assert.deepEqual(f.writes(), []);
	assert.ok(f.sheet.find(el => el.textContent === "Ultra weekly 0%"));
	assert.ok(f.sheet.find(el => el.textContent === "agy probe warning"));
	f.sheet.find(el => el.children[0]?.textContent === "Fixture agy")!.click();
	await afterReads();
	assert.deepEqual(f.writes().map(([path, opts]) => [path, opts.body]), [["/model", {
		cardId: "live", threadOnly: true, harness: "agy", provider: "agy", model: "fixture/new",
	}]]);
});

test("Mobile Quick locks the opposite harness while live model and Extra thinking remain available", async (t) => {
	const f = quickFixture(t);
	f.update({ ...f.pi, harnessLocked: true });
	f.open("model");
	await afterReads();
	const tabs = f.sheet.find(el => el.className === "harness-tabs")!;
	assert.deepEqual(tabs?.children.map(el => el.disabled), [false, true]);
	tabs.children[1].click();
	assert.equal(f.request.mock.calls.some(call => call.arguments[0].includes("harness=agy")), false);
	f.sheet.find(el => el.children[0]?.textContent === "new")!.click();
	await afterReads();
	f.sheet.find(el => el.textContent === "Extra")!.click();
	await afterReads();
	assert.deepEqual(f.writes().map(([path, opts]) => [path, opts.body]), [
		["/model", { cardId: "live", threadOnly: true, harness: "pi", provider: "fixture", model: "new" }],
		["/thinking", { cardId: "live", threadOnly: true, level: "xhigh" }],
	]);
});

test("Mobile Quick reads answersWith locks and gates compact independently of path attachments", async (t) => {
	const f = quickFixture(t);
	f.update({ ...f.pi, status: "answered", stats: { context: 5 } });
	f.open("context");
	assert.equal(f.sheet.find(el => el.textContent === "Compact")?.hidden, true);
	f.quick.dismiss();
	f.open("attach");
	assert.equal(f.attached.mock.callCount(), 1);
	f.update({ id: "note", type: "note", title: "Answer surface", answersWith: { ...f.pi, harness: "agy", harnessLocked: true } });
	f.open("model");
	await afterReads();
	assert.deepEqual(f.sheet.find(el => el.className === "harness-tabs")?.children.map(el => el.disabled), [true, false]);
});

test("Mobile agy conversation queues next, keeps rejected drafts, and renders /usage text", async (t) => {
	fakePage(t, () => conversation?.destroy());
	const root = new QuickElement();
	const card = { type: "sticky", id: "live", title: "Fixture", harness: "agy", provider: "agy", model: "fixture",
		status: "sent", capabilities: { steer: "queue", images: false, quota: true, commandChips: false, transcript: false, duplicate: false } };
	const quota = { windows: [{ label: "Ultra weekly", window: "weekly", remainingPercent: 70 }] };
	const usageText = "Ultra: 70% remaining\nResets Friday";
	let reject = true;
	const request = t.mock.fn(async (path: string, _opts?: { body?: Record<string, unknown> }) => {
		if (path.startsWith("/usage?")) return { outcome: "ok", data: quota };
		if (path === "/command") return { outcome: "ok", data: { id: card.id, name: "usage", text: usageText, usage: quota } };
		assert.equal(path, "/message");
		return reject ? { outcome: "rejected", error: "Not sent" }
			: { outcome: "ok", data: { id: card.id, turn: 1, disposition: "queued_next" } };
	});
	const conversation = mountConversation({ root, workspace: "board", request, navigate() {}, classicHref: "/classic" });
	const route = { kind: "thread", id: card.id };
	const update = () => conversation.update(route, { status: "fresh", cards: new Map([[card.id, card]]) });
	update();
	const form = root.find(el => el.className === "mc-composer")!;
	const field = form.find(el => el.placeholder === "Message agy…")!;
	assert.ok(field);
	assert.equal(form.find(el => el.className === "mc-command-chips")?.hidden, true);
	assert.equal(root.find(el => el.className === "mc-pill")?.dataset.itemWheel, undefined);
	assert.ok(form.find(el => el.getAttribute("aria-label") === "Context window used"));
	const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
	const edit = (value: string) => { field.value = value; field.dispatchEvent(new Event("input")); };
	const notice = form.find(el => el.className === "mc-notice")!;
	edit("Follow up");
	assert.ok(form.find(el => el.textContent === "Queue next"));
	submit();
	await afterReads();
	assert.equal(field.value, "Follow up");
	assert.equal(notice.textContent, "Not sent");
	reject = false;
	submit();
	await afterReads();
	assert.equal(field.value, "");
	assert.equal(notice.textContent, "queued next");
	assert.deepEqual(request.mock.calls.filter(call => call.arguments[0] === "/message").map(call => call.arguments[1]?.body), [
		{ cardId: card.id, text: "Follow up", mode: "steer" }, { cardId: card.id, text: "Follow up", mode: "steer" },
	]);
	edit("/usage");
	submit();
	await afterReads();
	assert.equal(notice.textContent, usageText);
	assert.equal(form.find(el => el.className === "mc-context-quota")?.textContent, "Ultra weekly 70%");
	card.harness = "pi";
	Object.assign(card.capabilities, { commandChips: true, transcript: true, duplicate: true });
	update();
	assert.equal(field.placeholder, "Message Pi…");
	assert.equal(form.find(el => el.className === "mc-command-chips")?.hidden, false);
	assert.equal(root.find(el => el.className === "mc-pill")?.dataset.itemWheel, card.id);
});

test("Mobile typed /compact uses Quick's compaction route and preserves a refused draft", async (t) => {
	fakePage(t, () => conversation?.destroy());
	const root = new QuickElement();
	const card = { type: "sticky", id: "live", title: "Fixture", harness: "pi", provider: "fixture", model: "fixture",
		status: "answered", capabilities: { compact: true }, stats: { context: 5 } };
	let reject = true;
	const request = t.mock.fn(async (_path: string, _opts: { method: string; body: Record<string, unknown> }) =>
		reject ? { outcome: "rejected", error: "Compact was refused." } : { outcome: "ok", data: { threadId: card.id } });
	const conversation = mountConversation({ root, workspace: "board", request, navigate() {}, classicHref: "/classic" });
	const update = () => conversation.update({ kind: "thread", id: card.id }, { status: "fresh", cards: new Map([[card.id, card]]) });
	update();
	const form = root.find(el => el.className === "mc-composer")!;
	const field = form.find(el => el.placeholder === "Message Pi…")!;
	const notice = form.find(el => el.className === "mc-notice")!;
	const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
	field.value = " /compact ";
	field.dispatchEvent(new Event("input"));
	submit();
	await afterReads();
	const compactRequest = ["/compact", "POST", { cardId: card.id, threadOnly: true }];
	const calls = () => request.mock.calls.map(({ arguments: [path, opts] }) => [path, opts.method, opts.body]);
	assert.deepEqual(calls(), [compactRequest]);
	assert.equal(field.value, " /compact ");
	assert.equal(notice.textContent, "Compact was refused.");

	reject = false;
	submit();
	await afterReads();
	assert.deepEqual(calls(), [compactRequest, compactRequest]);
	assert.equal(field.value, "");
	assert.equal(notice.textContent, "Context compacted.");

	field.value = "/compact";
	field.dispatchEvent(new Event("input"));
	card.harness = "agy";
	Object.assign(card.capabilities, { steer: "queue" });
	card.status = "sent";
	update();
	submit();
	card.status = "answered";
	card.capabilities.compact = false;
	update();
	submit();
	assert.deepEqual(calls(), [compactRequest, compactRequest]);
	assert.equal(field.value, "/compact");
});

const BOARD = new URL("../public/client/board.js", import.meta.url);
const HTML = new URL("../public/index.html", import.meta.url);
const BOARD_CSS = new URL("../public/client/styles/board.css", import.meta.url);

test("Desktop closed rows hide Debug when the row disallows transcripts", () => {
	const source = readFileSync(BOARD, "utf8");
	const menu = source.slice(source.indexOf("function actOpenMenu("), source.indexOf('actMenuEl.addEventListener("keydown"'));
	const openMenu = new Function("row", `${menu}
		const railClosedData = new Map([["closed", { row }]]);
		const byId = new Map(), threadMeta = new Map();
		let actMenuPrior;
		const runtimeOf = () => null, actMenuItem = label => ({ label, focus() {} });
		const actMenuEl = { style: {}, replaceChildren(...items) { this.labels = items.map(item => item.label); } };
		const uiPx = n => n, uiWidth = () => 1000, uiHeight = uiWidth;
		const document = {}, HTMLElement = class {};
		actOpenMenu({ preventDefault() {} }, { dataset: { id: "closed" }, querySelector: () => ({}) });
		return actMenuEl.labels;
	`);
	assert.deepEqual(openMenu({ harness: "agy" }), ["reopen"]);
	assert.deepEqual(openMenu({ capabilities: { transcript: false } }), ["reopen"]);
	assert.deepEqual(openMenu({ harness: "pi", capabilities: { transcript: true } }), ["reopen", "debug"]);
});

test("Desktop thinking picker reads the Pi catalogue and uses live agy levels", async () => {
	const source = readFileSync(BOARD, "utf8");
	const draw = source.slice(source.indexOf("function drawLevels("), source.indexOf("function syncModelTabs("));
	const open = source.slice(source.indexOf("async function openPick("), source.indexOf("/** Hand the choice to the daemon:"));
	const pick = new Function("runtime", "readModels", `${draw}\n${open}
		let picking, pickRevision = 0, pickTarget, pickBoard, pickInst, pickField;
		let pickAnchor, pickHarness, pickTabState, pickLevelState;
		const runtimeTabs = {}, runtimeQuota = {}, runtimeError = {}, runtimeSearch = {}, runtimePick = {};
		const runtimeList = { replaceChildren(...rows) { this.rows = rows; } };
		const CARD_LEVEL_KEYS = {}, hideFlowPeek = () => {}, placeRuntimePick = () => {};
		const pickRuntime = () => runtime, pickNote = () => null, thinkingLabel = level => level;
		const pickRow = (label, _, selected) => ({ label, selected });
		return openPick("thinking", null, false, null, null, { id: "live" }).then(() => runtimeList.rows.filter(Boolean));
	`);
	const pi = { provider: "fixture", model: "plain", capabilities: { thinkingLevels: ["off", "high"] } };
	const readModels = async (harness: string, id: string) => {
		assert.equal(harness, "pi");
		assert.equal(id, "live");
		return { models: [
			{ provider: pi.provider, model: pi.model, thinking: false },
			{ provider: pi.provider, model: "reasoning", thinking: true },
		], levels: ["off", "high"] };
	};
	assert.deepEqual(await pick(pi, readModels), [{ label: "off", selected: true }]);
	assert.deepEqual(await pick({ ...pi, model: "reasoning" }, readModels), [{ label: "off", selected: true }, { label: "high", selected: false }]);
	assert.deepEqual(await pick({ harness: "agy", thinking: "high", capabilities: { thinkingLevels: ["high"] } },
		() => assert.fail("agy live levels do not require a catalogue")), [{ label: "high", selected: true }]);
});

/** One card as the decisions read it: cards-array order is caller's order. */
type Card = { id: string; type: string; title: string; data: Record<string, unknown> };
/** One group as the picker lays it out: cards in reading order, surface first. */
type Group = { key: string; board: boolean; surface: string; label: string; cards: string[] };
type State = { text: string; wants: boolean; updated: boolean };

type MobileCore = {
	ownerOf(id: string, type: string, data: Record<string, unknown>): string;
	snippet(data: Record<string, unknown>): string;
	groups(entries: Card[], exists: (key: string) => boolean): Group[];
	step(group: Group | null, currentId: string, delta: number): string | null;
	status(entry: unknown, stateOf: (entry: unknown) => State): { text: string; wants: boolean; dot: string; tooltip: string };
	BOARD_GROUP: string;
};

/** The picker's own block, as the page loads it. */
function loadCore(): MobileCore {
	const source = readFileSync(BOARD, "utf8");
	const start = source.indexOf("// ---------- mobile picker: the decisions ---");
	const end = source.indexOf("// ---------- mobile picker: the decisions end ---");
	assert.ok(start >= 0 && end > start, "the picker core is marked off in public/client/board.js");
	const body = source.slice(start, end);
	return new Function(`${body}\nreturn mobileCore;`)() as MobileCore;
}

const core = loadCore();
const card = (id: string, type: string, title: string, data: Record<string, unknown> = {}): Card => ({
	id,
	type,
	title,
	data: { id, type, title, ...data },
});

test("ownership: a thread card is its own group, the wire owns the rest", () => {
	assert.equal(core.ownerOf("t1", "sticky", {}), "t1");
	// A thread decides for itself: the wire does not move it into the thread it answers for.
	assert.equal(core.ownerOf("t1", "sticky", { ownerThread: "t2" }), "t1");
	// ownerThread wins, then threadRoot, then the thread a card answers for.
	assert.equal(core.ownerOf("n1", "note", { ownerThread: "t1", threadRoot: "t9" }), "t1");
	assert.equal(core.ownerOf("n1", "note", { threadRoot: "t1", answersWith: { thread: "t9" } }), "t1");
	assert.equal(core.ownerOf("n1", "note", { answersWith: { thread: "t1" } }), "t1");
	assert.equal(core.ownerOf("n1", "note", {}), "");
	// A card is not its own owner.
	assert.equal(core.ownerOf("n1", "note", { ownerThread: "n1" }), "");
});

test("a child thread is its own group: lineage is not ownership", () => {
	const groups = core.groups(
		[
			card("boss", "sticky", "boss"),
			card("child", "sticky", "child", { parentThread: "boss" }),
		],
		(key) => key === "boss" || key === "child",
	);
	assert.deepEqual(groups.map((g) => g.key), ["boss", "child"]);
	assert.deepEqual(groups[1].cards, ["child"]);
});

test("groups: a thread's cards gather under the thread card, surface first", () => {
	const groups = core.groups(
		[
			card("n1", "note", "the note", { ownerThread: "t1" }),
			card("t1", "sticky", "the thread"),
			card("n2", "note", "the second note", { threadRoot: "t1" }),
		],
		(key) => key === "t1",
	);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].key, "t1");
	assert.equal(groups[0].surface, "t1");
	assert.equal(groups[0].label, "the thread");
	assert.deepEqual(groups[0].cards, ["t1", "n1", "n2"]);
});

test("groups: a hidden thread gathers under the card that answers for it", () => {
	const groups = core.groups(
		[
			card("n2", "note", "second", { answersWith: { thread: "hidden-1" } }),
			card("n1", "note", "first surface", { answersWith: { thread: "hidden-1" } }),
		],
		() => false,
	);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].key, "hidden-1");
	assert.equal(groups[0].surface, "n2");
	assert.equal(groups[0].label, "second");
	assert.deepEqual(groups[0].cards, ["n2", "n1"]);
});

test("groups: cards cascading under a note gather under the note", () => {
	const groups = core.groups(
		[
			card("note-a", "note", "the anchor"),
			card("note-b", "note", "the child", { threadRoot: "note-a" }),
		],
		(key) => key === "note-a" || key === "note-b",
	);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].surface, "note-a");
	assert.deepEqual(groups[0].cards, ["note-a", "note-b"]);
});

test("groups: a cascade head another thread owns stays with its thread", () => {
	const groups = core.groups(
		[
			card("t1", "sticky", "the thread"),
			card("note-a", "note", "the anchor", { ownerThread: "t1" }),
			card("note-b", "note", "the child", { threadRoot: "note-a" }),
		],
		(key) => key === "t1" || key === "note-a",
	);
	assert.deepEqual(groups.map((g) => g.key), ["t1", "note-a"]);
	assert.deepEqual(groups[0].cards, ["t1", "note-a"]);
	assert.deepEqual(groups[1].cards, ["note-b"]);
	assert.equal(groups[1].surface, "note-b");
});

test("groups: an unattached card is the Board group, and it comes last", () => {
	const groups = core.groups(
		[
			card("n1", "note", "loose"),
			card("t1", "sticky", "the thread"),
		],
		(key) => key === "t1",
	);
	assert.deepEqual(groups.map((g) => g.key), ["t1", core.BOARD_GROUP]);
	const board = groups[1];
	assert.equal(board.board, true);
	assert.equal(board.surface, "");
	assert.equal(board.label, "Board");
	assert.deepEqual(board.cards, ["n1"]);
});

test("groups: the grid never re-ranks for the card being read", () => {
	const entries = [
		card("t2", "sticky", "later"),
		card("n9", "note", "owned by t1", { ownerThread: "t1" }),
		card("t1", "sticky", "the one being read"),
	];
	const exists = (key: string) => key === "t1" || key === "t2";
	// Arrival order decides: there is no active-card argument left to re-rank by, so a rebuild
	// cannot promote a tapped group.
	assert.deepEqual(core.groups(entries, exists).map((g) => g.key), ["t2", "t1"]);
});

test("groups: reading an unattached card never lifts Board first", () => {
	const entries = [
		card("t1", "sticky", "the thread"),
		card("n1", "note", "loose"),
	];
	const exists = (key: string) => key === "t1";
	assert.deepEqual(core.groups(entries, exists).map((g) => g.key), ["t1", core.BOARD_GROUP]);
});

test("groups: the same cards in the same order give the same groups", () => {
	const entries = [
		card("t1", "sticky", "the thread"),
		card("n1", "note", "the note", { ownerThread: "t1" }),
	];
	const exists = (key: string) => key === "t1";
	assert.deepEqual(core.groups(entries, exists), core.groups(entries, exists));
});

test("groups: a fresh thread with no name yet still groups", () => {
	const groups = core.groups([card("t1", "sticky", "")], (key) => key === "t1");
	assert.equal(groups.length, 1);
	assert.equal(groups[0].label, "new thread");
});

test("step: previous and next stay inside one group", () => {
	const group = { key: "t1", board: false, surface: "t1", label: "t", cards: ["t1", "n1", "n2"] } as Group;
	assert.equal(core.step(group, "t1", 1), "n1");
	assert.equal(core.step(group, "n1", 1), "n2");
	assert.equal(core.step(group, "n1", -1), "t1");
	// The ends are ends: no wrap, and no hop into the next group.
	assert.equal(core.step(group, "t1", -1), null);
	assert.equal(core.step(group, "n2", 1), null);
	assert.equal(core.step(group, "missing", 1), null);
	assert.equal(core.step(null, "t1", 1), null);
});

test("snippet: the newest words the card says, plain and short", () => {
	assert.equal(
		core.snippet({ type: "sticky", turns: [{ text: "asked" }, { text: "asked again", reply: "answered here" }] }),
		"answered here",
	);
	assert.equal(core.snippet({ type: "sticky", turns: [{ text: "asked" }] }), "asked");
	assert.equal(core.snippet({ type: "sticky", turns: [] }), "thread");
	assert.equal(core.snippet({ type: "note", markdown: "\n\n# Heading\n\nfirst words here" }), "Heading");
	assert.equal(core.snippet({ type: "note", markdown: "> quoted words" }), "quoted words");
	assert.equal(core.snippet({ type: "note", markdown: "" }), "note");
	assert.equal(
		core.snippet({ type: "question", questions: [{ question: "which one?" }] }),
		"which one?",
	);
	assert.equal(core.snippet({ type: "html", html: "<p>page words</p>" }), "page words");
	assert.equal(core.snippet({ type: "html", html: "" }), "html page");
	const long = `words ${"x".repeat(300)}`;
	const cut = core.snippet({ type: "note", markdown: long });
	assert.ok(cut.length <= 140, `snippet is ${cut.length} characters`);
	assert.ok(cut.endsWith("…"));
});

test("status: sent and answered use the Crossroads running and idle dots", () => {
	for (const [text, dot] of [["sent", "running"], ["answered", "idle"]]) {
		assert.deepEqual(core.status({}, () => ({ text, wants: false, updated: false })), {
			text: "", wants: false, dot, tooltip: text,
		});
	}
});

test("status: other statuses and their attention styling stay unchanged", () => {
	for (const text of ["answer needed", "expired", "updated", "queued", "failed", "3h"]) {
		const wants = text === "answer needed";
		assert.deepEqual(core.status({}, () => ({ text, wants, updated: text === "updated" })), {
			text, wants, dot: "", tooltip: "",
		});
	}
});

test("structural: the picker is scoped to the narrow presentation and the desktop path is shared", () => {
	const source = readFileSync(BOARD, "utf8");
	const html = readFileSync(HTML, "utf8");
	const css = readFileSync(BOARD_CSS, "utf8");
	assert.ok(source.includes("(max-width: 720px)"), "board.js names the <=720px breakpoint");
	assert.ok(source.includes("function openMobileCard("), "board.js opens the existing card");
	assert.ok(source.includes("function backMobile("), "board.js returns to all cards");
	assert.ok(source.includes("function stepMobile("), "board.js steps inside the group");
	assert.ok(source.includes("syncMobileTile(entry)"), "a repaint refreshes the tile it paints");
	const centre = source.slice(source.indexOf("function centerOn("), source.indexOf("function centreQuestion("));
	assert.ok(centre.includes("mobileOn()"), "explicit jumps share the mobile path through centerOn");
	assert.ok(!centre.includes("fitAll("), "boot auto-fit does not open a card");
	assert.ok(css.includes("@media(max-width:720px)"), "the picker CSS is scoped to the same breakpoint");
	for (const name of ["mobile-tiles", "mobile-tile", "mobile-preview", "mobile-scroll", "mobile-control"]) {
		assert.ok(css.includes(`.${name}`), `board.css styles .${name}`);
	}
	assert.ok(html.includes('id="mobilePicker"'), "the picker stands beside the board, not inside a card");
	assert.ok(html.includes('id="mobileBar"'), "the open card carries its bar");
});

test("structural: the desktop layout is never written from the narrow presentation", () => {
	const source = readFileSync(BOARD, "utf8");
	const block = (name: string) => {
		const start = source.indexOf(`function ${name}(`);
		assert.ok(start >= 0, `board.js defines ${name}`);
		// To the next top-level function is far; the first 2500 characters hold the whole body here.
		return source.slice(start, start + 2500);
	};
	assert.ok(block("stack").includes("if (mobileOn()) return;"), "stack refuses the narrow presentation");
	assert.ok(block("tidy").includes("if (mobileOn()) return;"), "tidy refuses the narrow presentation");
	assert.ok(block("fitAll").includes("if (mobileOn()) return;"), "fitAll refuses the narrow presentation");
	assert.ok(block("reveal").includes("if (mobileOn()) return;"), "reveal never pans the hidden desktop");
	const fit = block("fitContent");
	assert.ok(fit.includes("if (mobileOn()) return;"), "fitContent refuses the narrow presentation");
	assert.ok(
		fit.indexOf("if (mobileOn()) return;") !== fit.lastIndexOf("if (mobileOn()) return;"),
		"fitContent guards its queued frames as well as its schedule",
	);
});

test("structural: the narrow presentation reads and leaves through its own state", () => {
	const source = readFileSync(BOARD, "utf8");
	const block = (name: string) => {
		const start = source.indexOf(`function ${name}(`);
		assert.ok(start >= 0, `board.js defines ${name}`);
		return source.slice(start, start + 2500);
	};
	// The open card is the visible question: desktop geometry must not answer that.
	assert.ok(block("openQuestion").includes("record.id === mobileId"), "openQuestion refers to the open card");
	// A field asked for in a hidden card opens its card instead of focusing the dark.
	assert.ok(block("showComposer").includes("openMobileCard(entry.id)"), "showComposer opens its target");
	// "All cards" gives up the card being read and hands the keyboard to its tile.
	const back = block("backMobile");
	assert.ok(back.includes("selectCard(null)"), "backMobile deselects the card left behind");
	assert.ok(back.includes(".focus("), "backMobile restores the tile focus");
	// Escape with nothing over the reader goes back to all cards.
	assert.ok(source.includes("backMobile();"), "an Escape press can return to all cards");
	// A removed id never reads as an open card, either way across the breakpoint.
	assert.ok(block("reconcileMobile").includes("!byId.has(mobileId)"), "reconcile drops a removed open card");
	assert.ok(block("mobileBreakpoint").includes("!byId.has(mobileId)"), "the breakpoint drops a removed open card");
	// The grid stands in arrival order: no rebuild promotes the group being read.
	assert.ok(!source.includes("activeKey"), "no group is re-ranked for the card being read");
});

test("structural: the picker hot paths stay cheap and a replay reconciles once", () => {
	const source = readFileSync(BOARD, "utf8");
	const block = (name: string) => {
		const start = source.indexOf(`function ${name}(`);
		assert.ok(start >= 0, `board.js defines ${name}`);
		return source.slice(start, start + 2500);
	};
	// The per-second tick ages only the status word: no group rebuild, no preview rewrite.
	const tick = block("tick");
	assert.ok(tick.includes("paintMobileTileStatus(held, entry)"), "tick paints tile status only");
	assert.ok(!tick.includes("syncMobileTile("), "tick never syncs a tile");
	assert.ok(block("paintMobileTileStatus").includes("held.status.textContent"), "status painter reads the state word");
	// A snapshot replay skips the per-card sync; reconcile after the replay draws the picker once.
	assert.ok(block("syncMobileTile").includes("if (replaying) return;"), "replay skips per-card picker sync");
	const reconcile = block("reconcileMobile");
	assert.ok(reconcile.includes("pickerVisible"), "reconcile keeps the visible picker scroll");
	assert.ok(reconcile.includes("!mobileId && !pickerVisible"), "saved scroll only returns when the picker was hidden");
	// Grouping takes no active-card argument any more.
	assert.ok(!source.includes("void activeId"), "no unused activeId argument remains");
	assert.ok(!source.includes("mobileCore.groups(mobileEntries(), (key) => byId.has(key),"), "groups is called without an active id");
	// A rename reaches the bar from the group already read, not a second rebuild.
	assert.ok(block("syncMobileBar").includes("group === undefined"), "syncMobileBar accepts a precomputed group");
	assert.ok(block("syncMobileTile").includes("syncMobileBar(group)"), "a same-group rename updates the bar from that group");
	assert.ok(block("renderMobilePicker").includes("syncMobileBar(groups.find"), "the full rebuild hands its groups to the bar");
});

test("structural: opening a question by tile or step rings a choice, centreQuestion does not double it", () => {
	const source = readFileSync(BOARD, "utf8");
	const block = (name: string) => {
		const start = source.indexOf(`function ${name}(`);
		assert.ok(start >= 0, `board.js defines ${name}`);
		return source.slice(start, start + 2500);
	};
	assert.ok(block("openMobileCard").includes("ringChoice(entry)"), "openMobileCard rings the open question's first choice");
	const centre = block("centreQuestion");
	assert.ok(centre.includes("hadRing"), "centreQuestion skips the mark ringChoice already placed");
	assert.ok(centre.includes("if (hadRing) markChoice(record, 0)"), "centreQuestion still resets a ring placed elsewhere");
});

test("structural: the narrow CSS keeps every control reachable", () => {
	const css = readFileSync(BOARD_CSS, "utf8");
	const media = css.slice(css.indexOf("@media(max-width:720px)"));
	// The picker stands over the thread starter's old stacking: the starter rises above it, and the
	// grid keeps the space under it so the last tile stays tappable.
	assert.ok(media.includes("body.threads #newThread"), "the thread starter is restacked on narrow widths");
	assert.ok(media.includes("body.threads #mobilePicker"), "the grid keeps space for the thread starter");
	// A one-session board keeps its bottom bar: above the grid and out of the picker's measure.
	assert.ok(media.includes("body:not(.threads) #composerHome"), "the bottom bar stays usable narrow");
	assert.ok(media.includes("--composer-h"), "the narrow heights clear the bottom bar");
});
