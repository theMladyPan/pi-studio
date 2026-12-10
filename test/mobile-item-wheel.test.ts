import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { mountItemWheel } from "../public/client/mobile/item-wheel.js";

class Page extends EventTarget {
	defaultView = Object.assign(new EventTarget(), {
		getComputedStyle: () => ({ getPropertyValue: () => "", zoom: "1" }),
	});
	body = new Element(this, "body");
	activeElement = this.body;
	hidden = false;
	hit?: Element;
	createElement(tag: string) { return new Element(this, tag); }
	elementFromPoint() { return this.hit; }
}

class Element extends EventTarget {
	ownerDocument: Page;
	tag: string;
	parentElement?: Element;
	children: Element[] = [];
	className = "";
	classList = { add: (value: string) => this.classes.add(value), remove: (value: string) => this.classes.delete(value) };
	classes = new Set<string>();
	attributes = new Map<string, string>();
	style = { setProperty() {} };
	pointer?: number;
	textContent = "";

	constructor(doc: Page, tag: string) { super(); this.ownerDocument = doc; this.tag = tag; }
	append(...children: Element[]) {
		for (const child of children) { this.children.push(child); child.parentElement = this; }
	}
	remove() {
		if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
		this.parentElement = undefined;
	}
	get isConnected() { return this.ownerDocument.body.contains(this); }
	contains(child: Element): boolean { return child === this || Boolean(child.parentElement && this.contains(child.parentElement)); }
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	getAttribute(name: string) { return this.attributes.get(name) ?? null; }
	matches(selector: string) {
		if (selector.startsWith(".")) return this.className === selector.slice(1);
		const [tag, attribute] = selector.split("[");
		return (!tag || this.tag === tag) && (!attribute || this.attributes.has(attribute.slice(0, -1)));
	}
	closest(selector: string): Element | undefined { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
	focus() { if (this.tag === "button" && this.isConnected) this.ownerDocument.activeElement = this; }
	setPointerCapture(id: number) { this.pointer = id; }
	hasPointerCapture(id: number) { return this.pointer === id; }
	releasePointerCapture() { this.pointer = undefined; }
	getBoundingClientRect() { return this.tag === "button" ? { left: 40, top: 50, width: 84, height: 44 } : { left: 0, top: 0, width: 360, height: 600 }; }
}

function fixture(t: TestContext, inDialog = false) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const doc = new Page();
	const host = inDialog ? doc.createElement("dialog") : doc.body;
	if (inDialog) doc.body.append(host);
	const root = doc.createElement("section");
	const outside = doc.createElement("button");
	doc.body.append(outside);
	host.append(root);
	const addRow = (id: string) => {
		const parent = doc.createElement("div");
		const row = doc.createElement("button");
		const child = doc.createElement("span");
		const trigger = doc.createElement("button");
		row.setAttribute("data-item-wheel", id);
		trigger.setAttribute("data-wheel-for", id);
		row.append(child);
		parent.append(row, trigger);
		root.append(parent);
		return { row, child, trigger };
	};
	const calls: (string | null)[] = [];
	const ran: string[] = [];
	const notices: string[] = [];
	const wheel = mountItemWheel({
		root,
		actionsFor(row: Element) {
			const id = row.getAttribute("data-item-wheel");
			calls.push(id);
			if (id === "empty") return [];
			if (id === "broken") throw new Error("Unavailable");
			return [
				{ label: "Open", run: () => ran.push(`open ${id}`) },
				{ label: "Copy", run: async () => { throw new Error("Clipboard denied"); } },
			];
		},
		notify: (message: string) => notices.push(message),
	});
	t.after(() => wheel.destroy());
	const layer = () => host.children.find((el) => el.className === "mobile-item-wheel");
	return { doc, root, outside, addRow, calls, ran, notices, wheel, layer, host };
}

// Deliver events at the registered delegation points; browser hit testing and native pan are separate checks.
function send(receiver: EventTarget, name: string, target: EventTarget, fields = {}) {
	const event = new Event(name, { cancelable: true });
	Object.defineProperty(event, "target", { value: target });
	Object.assign(event, { isPrimary: true, button: 0, pointerId: 7, clientX: 80, clientY: 72, detail: 1 }, fields);
	receiver.dispatchEvent(event);
	return event;
}

const waitHold = (t: TestContext) => t.mock.timers.tick(450);

test("short tap and pre-hold movement preserve the row's click and native pan", (t) => {
	const { doc, root, outside, addRow, calls, layer } = fixture(t);
	const { child } = addRow("first");
	assert.equal(send(root, "pointerdown", child).defaultPrevented, false);
	t.mock.timers.tick(150);
	send(doc, "pointerup", child);
	waitHold(t);
	assert.equal(send(doc, "click", child).defaultPrevented, false);

	send(root, "pointerdown", child);
	assert.equal(send(root, "touchmove", child).defaultPrevented, false);
	send(doc, "pointermove", child, { clientY: 120 });
	waitHold(t);
	assert.equal(layer(), undefined);
	assert.deepEqual(calls, []);
	assert.equal(send(root, "contextmenu", child).defaultPrevented, true);
	assert.equal(send(root, "contextmenu", outside).defaultPrevented, false);
});

test("a stationary hold stays open after release and suppresses only the hold's click", (t) => {
	const { doc, root, addRow, layer, ran } = fixture(t);
	const { row, child } = addRow("new row");
	send(root, "pointerdown", child);
	t.mock.timers.tick(300);
	assert.equal(layer(), undefined);
	waitHold(t);
	const opened = layer()!;
	assert.deepEqual(opened.children.map((el) => el.textContent), ["Open", "Copy"]);
	assert.equal(child.pointer, 7);
	send(doc, "pointerup", child);
	assert.equal(child.pointer, undefined);
	assert.equal(doc.activeElement, opened.children[0]);
	assert.equal(send(doc, "mousedown", opened).defaultPrevented, true);
	assert.equal(send(doc, "click", child).defaultPrevented, true);
	assert.equal(send(doc, "click", child).defaultPrevented, false);
	send(opened, "click", opened.children[0]);
	assert.deepEqual(ran, ["open new row"]);
	assert.equal(layer(), undefined);
	assert.equal(doc.activeElement, row);
});

test("slide highlights and runs the release target; sliding away dismisses", (t) => {
	const { doc, root, addRow, layer, ran } = fixture(t);
	const { child } = addRow("a");
	send(root, "pointerdown", child);
	waitHold(t);
	const choice = layer()!.children[0];
	doc.hit = choice;
	assert.equal(send(root, "touchmove", child).defaultPrevented, true);
	send(doc, "pointermove", child, { clientX: 180 });
	assert.equal(choice.classes.has("is-target"), true);
	send(doc, "pointerup", child, { clientX: 180 });
	assert.deepEqual(ran, ["open a"]);
	assert.equal(layer(), undefined);
	send(doc, "click", child);

	send(root, "pointerdown", child);
	waitHold(t);
	doc.hit = undefined;
	send(doc, "pointerup", child, { clientY: 190 });
	assert.equal(layer(), undefined);
	assert.deepEqual(ran, ["open a"]);
});

test("explicit sibling trigger uses the nearest dialog, handles failure, and restores focus", async (t) => {
	const { doc, root, host, addRow, calls, notices, layer } = fixture(t, true);
	const other = addRow("different");
	const { trigger } = addRow('item / "quoted"');
	other.trigger.setAttribute("data-wheel-for", 'item / "quoted"');
	assert.equal(send(root, "click", other.trigger).defaultPrevented, false);
	assert.deepEqual(calls, []);
	assert.equal(send(root, "click", trigger, { detail: 0, pointerId: -1 }).defaultPrevented, true);
	const opened = layer()!;
	assert.equal(opened.parentElement, host);
	assert.equal(doc.activeElement, opened.children[0]);
	send(doc, "keydown", opened.children[0], { key: "Tab", shiftKey: true });
	assert.equal(doc.activeElement, opened.children[1]);
	send(opened, "click", opened.children[1]);
	await Promise.resolve();
	assert.deepEqual(notices, ["Clipboard denied"]);
	assert.equal(doc.activeElement, trigger);

	send(root, "click", addRow("empty").trigger);
	send(root, "click", addRow("broken").trigger);
	assert.equal(layer(), undefined);
	assert.deepEqual(notices, ["Clipboard denied", "Unavailable"]);
});

test("cancellation closes the wheel without activating a choice, and destroy removes delegation", (t) => {
	const { doc, root, host, addRow, ran, layer, wheel } = fixture(t, true);
	const { child, trigger } = addRow("x");
	send(root, "pointerdown", child);
	assert.equal(send(doc, "keydown", child, { key: "Escape" }).defaultPrevented, false);
	waitHold(t);
	assert.equal(layer(), undefined);
	for (const name of ["pointercancel", "lostpointercapture"]) {
		send(doc, "pointerdown", child);
		send(root, "pointerdown", child);
		waitHold(t);
		assert.ok(layer());
		send(doc, name, child);
		assert.equal(layer(), undefined);
		assert.equal(send(doc, "click", child).defaultPrevented, true);
	}
	send(root, "click", trigger);
	assert.equal(send(doc, "keydown", layer()!, { key: "Escape" }).defaultPrevented, true);
	assert.equal(layer(), undefined);
	assert.equal(doc.activeElement, trigger);
	send(root, "click", trigger);
	send(layer()!, "click", layer()!);
	assert.equal(layer(), undefined);
	send(root, "click", trigger);
	send(doc, "close", host);
	assert.equal(layer(), undefined);
	send(root, "click", trigger);
	wheel.dismiss();
	assert.equal(layer(), undefined);
	wheel.destroy();
	send(root, "pointerdown", child);
	send(root, "click", trigger);
	waitHold(t);
	assert.equal(layer(), undefined);
	assert.deepEqual(ran, []);
});
