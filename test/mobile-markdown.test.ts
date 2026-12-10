import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { mountConversation } from "../public/client/mobile/conversation.js";

// The renderer must use nodes and text, never an HTML parsing sink.
class Element extends EventTarget {
	children: Element[] = [];
	parent?: Element;
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	style = { textAlign: "" };
	className = "";
	classList = { add: (name: string) => { this.className = `${this.className} ${name}`.trim(); } };
	hidden = false;
	start = 1;
	#text = "";
	readonly tag: string;
	constructor(tag: string) { super(); this.tag = tag; }
	get ownerDocument() { return Reflect.get(globalThis, "document"); }
	get firstElementChild(): Element | undefined { return this.children[0]; }
	get nextElementSibling(): Element | undefined { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
	get childElementCount() { return this.children.length; }
	get textContent(): string { return this.#text + this.children.map(node => node.textContent).join(""); }
	set textContent(value: string) { this.replaceChildren(); this.#text = value; }
	set innerHTML(_value: string) { assert.fail("Markdown must not parse HTML"); }
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	insertBefore(child: Element, sibling?: Element) {
		child.remove();
		this.children.splice(sibling ? this.children.indexOf(sibling) : this.children.length, 0, child);
		child.parent = this;
	}
	append(...children: (Element | string)[]) {
		for (const child of children) {
			if (typeof child !== "string") {
				if (child.tag === "#fragment") this.append(...child.children);
				else this.insertBefore(child);
			} else {
				const leaf = new Element("#text");
				leaf.textContent = child;
				this.insertBefore(leaf);
			}
		}
	}
	replaceChildren(...children: (Element | string)[]) {
		for (const child of [...this.children]) child.remove();
		this.#text = "";
		this.append(...children);
	}
	remove() {
		if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
		this.parent = undefined;
	}
	all(predicate: (node: Element) => boolean): Element[] {
		return [...(predicate(this) ? [this] : []), ...this.children.flatMap(child => child.all(predicate))];
	}
}

function fixture(t: TestContext) {
	const root = new Element("main");
	const window = new EventTarget();
	const document = Object.assign(new EventTarget(), {
		defaultView: window,
		createElement: (tag: string) => new Element(tag), createElementNS: (_ns: string, tag: string) => new Element(tag),
		createDocumentFragment: () => new Element("#fragment"),
		documentElement: { lang: "en" },
	});
	const location = new URL("https://studio.example/w/abc123?view=mobile&token=fixture-only");
	const synth = {
		getVoices: () => [{ lang: "en", localService: true }],
		speak: t.mock.fn((_utterance: { text: string }) => {}), cancel: t.mock.fn(),
	};
	const restore: (() => void)[] = [];
	for (const [key, value] of Object.entries({
		document, location, window, ResizeObserver: class { observe() {} disconnect() {} },
		speechSynthesis: synth, SpeechSynthesisUtterance: class { text: string; constructor(text: string) { this.text = text; } },
	})) {
		const before = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		restore.push(() => {
			if (before) Object.defineProperty(globalThis, key, before);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
	const request = t.mock.fn();
	const view = mountConversation({ root, workspace: "abc123", request, navigate: () => {}, classicHref: "/w/abc123" });
	t.after(() => { try { view.destroy(); } finally { restore.forEach(fn => fn()); } });
	return {
		synth, request,
		show(kind: "thread" | "card", card: Record<string, unknown>, rows: Record<string, unknown>[] = [], status = "fresh") {
			view.update({ kind, id: "record" }, { status, meta: {}, activity: new Map(rows.map((row, i) => [i, row])), cards: new Map([["record", { id: "record", ...card }]]) });
		},
		tags: (tag: string) => root.all(node => node.tag === tag),
	};
}

test("Mobile renders reply and prompt Markdown, retaining settled nodes and the original voice source", t => {
	const { show, tags, synth } = fixture(t);
	const reply = [
		"## Result", "", "**Pass** and _ready_, with `a < b`.", "",
		"- First", "- [x] Second", "", "3. Third", "", "> Quoted", "", "---", "",
		"| Name | State |", "| --- | :---: |", "| Test | **Passed** |", "",
		"````js", 'console.log("``` and <value>");', "````",
	].join("\n");
	const turn = { at: 1, status: "answered", text: "**Prompt**", reply };
	const card = { type: "sticky", turns: [turn] };
	show("thread", card);
	assert.deepEqual(tags("strong").map(node => node.textContent), ["Prompt", "Pass", "Passed"]);
	assert.equal(tags("h2").at(-1)?.textContent, "Result");
	assert.equal(tags("em")[0].textContent, "ready");
	assert.equal(tags("code")[0].textContent, "a < b");
	assert.equal(tags("ol")[0].start, 3);
	assert.equal(tags("li")[1].textContent, "☑ Second");
	assert.equal(tags("blockquote")[0].textContent, "Quoted");
	assert.equal(tags("hr").length, 1);
	assert.deepEqual(tags("th").map(node => node.textContent), ["Name", "State"]);
	assert.equal(tags("pre")[0].textContent, 'console.log("``` and <value>");');
	const bold = tags("strong")[1];
	tags("button").find(node => !node.hidden && node.textContent === "Listen")?.dispatchEvent(new Event("click"));
	assert.equal(synth.speak.mock.calls[0]?.arguments[0].text, reply);
	show("thread", { ...card, turns: [{ ...turn }] });
	assert.equal(tags("strong")[1], bold);
	assert.equal(synth.cancel.mock.callCount(), 0);
	show("thread", { ...card, turns: [{ ...turn, reply: "**Changed**" }] });
	assert.equal(tags("strong")[1].textContent, "Changed");
	assert.equal(synth.cancel.mock.callCount(), 1);
});

test("Mobile cards keep HTML fallback and question choices literal", t => {
	const { show, tags } = fixture(t);
	show("card", { type: "note", markdown: "A **note**" });
	const bold = tags("strong")[0];
	assert.equal(bold?.textContent, "note");
	show("card", { type: "note", markdown: "A **note**", title: "Retitled" });
	assert.equal(tags("strong")[0], bold);
	show("card", { type: "question", question: "Can we **continue**?", status: "open", options: ["**Yes**", "No"] });
	assert.equal(tags("strong")[0].textContent, "continue");
	assert.ok(tags("button").some(node => node.textContent === "**Yes**"));
	show("card", { type: "html", markdown: "<article>**Fallback**</article>" });
	assert.equal(tags("strong").length, 0);
	assert.ok(tags("p").some(node => node.textContent === "<article>**Fallback**</article>"));
	assert.ok(tags("a").some(node => node.textContent === "Open in Classic" && !node.hidden));
});

test("Mobile card notes render references and numbered footnotes in reading order", t => {
	const { show, tags } = fixture(t);
	show("card", { type: "note", markdown: [
		"[[mobile-board-settings-mocks|Mobile mockups]]", "",
		"1. Open the frame.[^frame]",
		"2. Keep the pager.[^wire] Reuse the frame.[^frame] Keep `[^wire]` literal and leave [^missing] as written.",
		"[^wire]: `server/cards.ts:154`",
		"[^frame]: `public/client/board.js:2623`", "  Extra detail.",
		"[^unused]: Hidden.",
		"```md", "[^missing]: This is inside a code block.", "```",
	].join("\r\n") });
	const [xref] = tags("a").filter(node => node.attributes.get("class") === "xref");
	assert.equal(xref.textContent, "Mobile mockups");
	assert.equal(xref.attributes.get("data-key"), "mobile-board-settings-mocks");
	assert.deepEqual(tags("sup").map(node => node.textContent), ["1", "2", "1"]);
	const [steps, references] = tags("ol");
	assert.match(steps.textContent, /Keep \[\^wire\] literal and leave \[\^missing\] as written\./);
	assert.equal(references.className, "fn-list");
	assert.deepEqual(references.children.map(node => node.textContent), ["public/client/board.js:2623 Extra detail.", "server/cards.ts:154"]);
	assert.equal(tags("pre")[0].textContent, "[^missing]: This is inside a code block.");
});

test("Mobile Markdown creates only validated links and never loads images or rich fences", t => {
	const { show, tags, request } = fixture(t);
	const blocked = ["javascript:alert(1)", "data:text/html,Hello", "vbscript:noop", "blob:https://example.test/x",
		"mailto:user@example.test", "//example.test/x", "/logout", "https://studio.example/logout", "http://studio.example:3000/logout",
		"https://studio.example./logout", "file:///etc/hosts", "file:%2e%2e/example", "file:docs%5cname", "file:bad%", "file:.git/config", "file:docs/%00name",
		"https://name:password@example.test/", "https:\\example.test", "java&#x73;cript:example"];
	show("card", { type: "note", markdown: [
		'<img src="https://example.test/trace" onerror="noop"> <a href="javascript:noop">raw</a>',
		'![Alt](https://example.test/image.png) <img\n title="> [attribute](https://example.test/)" src="x">',
		...blocked.map((href, i) => `[Blocked ${i}](${href})`),
		"[External](https://example.test/a_(b)?q=1&x=2)",
		"[Workspace](file:docs/report%20%231.md)",
		"```svg", '<svg onload="noop"/>', "```", "~~~mermaid", "graph LR; A-->B", "~~~",
		"```chart", '{"type":"pie"}', "```", "```html", "<script>noop</script>",
		"[in unfinished code](https://example.test/)",
	].join("\n") });
	const links = tags("a").filter(node => node.textContent !== "Open in Classic");
	assert.deepEqual(links.map(node => [node.textContent, node.attributes.get("href")]), [
		["External", "https://example.test/a_(b)?q=1&x=2"],
		["Workspace", "/files/raw?workspace=abc123&path=docs%2Freport+%231.md&download=1"],
	]);
	for (const link of links) {
		assert.equal(link.attributes.get("target"), "_blank");
		assert.equal(link.attributes.get("rel"), "noopener noreferrer");
		assert.equal(link.attributes.get("referrerpolicy"), "no-referrer");
	}
	for (const tag of ["img", "svg", "script", "canvas", "iframe", "input"]) {
		assert.equal(tags("div").find(node => node.className === "mc-markdown")?.all(node => node.tag === tag).length, 0, tag);
	}
	assert.deepEqual(tags("pre").map(node => node.textContent), [
		'<svg onload="noop"/>', "graph LR; A-->B", '{"type":"pie"}', "<script>noop</script>\n[in unfinished code](https://example.test/)",
	]);
	assert.equal(request.mock.callCount(), 0);
});


test("Mobile typing dots follow live thinking and tools for the open thread only", t => {
	const { show, tags } = fixture(t);
	const card = { type: "sticky", status: "sent", turns: [] };
	const thinking = { kind: "thinking", status: "running", thread: { id: "record" } };
	const tool = { ...thinking, kind: "tool" };
	show("thread", card);
	const dots = tags("div").find(node => node.className.includes("mc-typing-dots"));
	assert.ok(dots);
	assert.equal(dots.children.length, 3);
	assert.equal(dots.hidden, true, "waiting for the first event is not activity");
	show("thread", card, [thinking]);
	assert.equal(dots.hidden, false);
	show("thread", card, [tool]);
	assert.equal(dots.hidden, false);
	show("thread", card, [{ ...tool, thread: { id: "other" } }, { ...thinking, status: "ok" }]);
	assert.equal(dots.hidden, true);
	show("thread", card, [thinking], "stale");
	assert.equal(dots.hidden, true);
	show("thread", { ...card, status: "answered" }, [tool]);
	assert.equal(dots.hidden, true);
});
