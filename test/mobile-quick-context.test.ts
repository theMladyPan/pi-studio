import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { mountQuick } from "../public/client/mobile/quick.js";

class Element extends EventTarget {
	id = "fixture";
	children: Element[] = [];
	classList = { add() {}, remove() {}, toggle() {} };
	dataset: Record<string, string> = {};
	style = { setProperty() {}, left: "", top: "" };
	attributes = new Map<string, string>();
	hidden = false;
	open = false;
	textContent = "";
	innerHTML = "";
	append(...children: Element[]) { this.children.push(...children); }
	replaceChildren(...children: Element[]) { this.children = children; }
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	focus() {}
	showModal() { this.open = true; }
	close() { this.open = false; }
	setPointerCapture() {}
	hasPointerCapture() { return false; }
	getBoundingClientRect() { return { left: 0, right: 360, top: 0, bottom: 620, width: 360, height: 620 }; }
}

function fixture(t: TestContext) {
	const document = Object.assign(new EventTarget(), { createElement: () => new Element() });
	const getComputedStyle = () => ({ getPropertyValue: () => "" });
	for (const [key, value] of Object.entries({ document, window: new EventTarget(), getComputedStyle })) {
		const before = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => {
			if (before) Object.defineProperty(globalThis, key, before);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
	const launcher = new Element();
	const wheel = new Element();
	const sheet = new Element();
	const navigate = t.mock.fn();
	const pickAttachments = t.mock.fn();
	const request = t.mock.fn(() => { throw new Error("Unexpected request"); });
	const quick = mountQuick({ launcher, wheel, sheet, inertRoots: [], request, navigate, pickAttachments });
	t.after(() => quick.destroy());
	const visible = () => wheel.children.filter(el => el.dataset.tool && !el.hidden);
	const click = (el: Element) => el.dispatchEvent(Object.assign(new Event("click"), { detail: 0 }));
	const pointer = (kind: string, x: number, y: number) => launcher.dispatchEvent(Object.assign(new Event(kind), {
		pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y,
	}));
	return { quick, launcher, wheel, sheet, navigate, pickAttachments, visible, click, pointer };
}

const living = { id: "live", type: "sticky", status: "answered" };
const ended = { id: "ended", type: "sticky", status: "stopped" };
const dead = { id: "dead", type: "sticky", status: "dead" };
const note = { id: "note", type: "note" };
const board = {
	status: "fresh", cards: new Map([living, ended, dead, note].map(card => [card.id, card])),
	activity: new Map([
		["a", { label: "In open thread", thread: { id: "live" } }],
		["b", { label: "In another thread", thread: { id: "other" } }],
	]),
};

const workspaceTools = ["activity", "files", "git"];

test("Quick only shows thread tools for a live thread on the thread route", (t) => {
	const { quick, launcher, click, visible } = fixture(t);
	for (const route of [
		{ kind: "threads" }, { kind: "cards" }, { kind: "new-thread" }, { kind: "card", id: "live" },
		{ kind: "thread", id: "missing" }, { kind: "thread", id: "ended" },
		{ kind: "thread", id: "dead" }, { kind: "thread", id: "note" },
	]) {
		quick.update(route, board);
		click(launcher);
		assert.deepEqual(visible().map(el => el.dataset.tool), workspaceTools, JSON.stringify(route));
		quick.dismiss();
	}
	quick.update({ kind: "thread", id: "live" }, board);
	click(launcher);
	assert.deepEqual(visible().map(el => el.dataset.tool), ["model", "context", "mode", "attach", ...workspaceTools]);
});

test("Quick opens the file picker directly on a tap or slide release", (t) => {
	const { quick, launcher, wheel, sheet, pickAttachments, click, pointer, visible } = fixture(t);
	quick.update({ kind: "thread", id: "live" }, board);
	const attach = () => visible().find(el => el.dataset.tool === "attach")!;
	click(launcher);
	click(attach());
	assert.equal(pickAttachments.mock.callCount(), 1);
	assert.equal(wheel.hidden, true);
	assert.equal(sheet.open, false);
	pointer("pointerdown", 180, 310);
	pointer("pointerup", parseFloat(attach().style.left), parseFloat(attach().style.top));
	assert.equal(pickAttachments.mock.callCount(), 2);
	assert.equal(wheel.hidden, true);
	assert.equal(sheet.open, false);
});

test("Quick puts workspace activity in a workspace sheet even inside a thread", (t) => {
	const { quick, launcher, sheet, click, visible } = fixture(t);
	quick.update({ kind: "thread", id: "live" }, board);
	click(launcher);
	click(visible().find(el => el.dataset.tool === "activity")!);
	assert.equal(sheet.children[0].children[0].children[0].textContent, "Workspace");
	assert.deepEqual(sheet.children[1].children[1].children.map(el => el.children[0].textContent), ["In open thread", "In another thread"]);
});

test("Quick omits Git on the graph and a swipe to the drawn Git graph tool opens it from details", (t) => {
	const { quick, launcher, navigate, click, pointer, visible } = fixture(t);
	quick.update({ kind: "git" }, board);
	click(launcher);
	assert.deepEqual(visible().map(el => el.dataset.tool), ["activity", "files"]);
	quick.update({ kind: "commit", repo: "repo", hash: "hash" }, board);
	pointer("pointerdown", 180, 310);
	const git = visible().find(el => el.dataset.tool === "git")!;
	assert.match(git.innerHTML, /Git graph/);
	pointer("pointerup", parseFloat(git.style.left), parseFloat(git.style.top));
	assert.deepEqual(navigate.mock.calls.map(call => call.arguments), [[{ kind: "git" }]]);
	quick.update({ kind: "diff", repo: "repo", hash: "hash", change: "0" }, board);
	click(launcher);
	assert.match(visible().find(el => el.dataset.tool === "git")!.innerHTML, /Git graph/);
});

test("Quick cancels a held wheel when its live thread disappears", (t) => {
	const { quick, wheel, sheet, pointer } = fixture(t);
	quick.update({ kind: "thread", id: "live" }, board);
	pointer("pointerdown", 180, 310);
	assert.equal(wheel.hidden, false);
	quick.update({ kind: "thread", id: "live" }, { ...board, cards: new Map() });
	assert.equal(wheel.hidden, true);
	pointer("pointerup", 180, 184);
	assert.equal(sheet.open, false);
});
