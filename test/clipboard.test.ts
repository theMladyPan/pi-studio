import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const BOARD = new URL("../public/client/board.js", import.meta.url);
const DOM = new URL("../public/client/gitgraph/dom.js", import.meta.url);

/**
 * The shared plain-text clipboard, without a browser.
 *
 * The modern call comes first. The selection trick is used only when the modern call is absent.
 * The fakes below stand in for `navigator` and `document`, so each case decides exactly what the
 * page offers: a clipboard that answers, one that refuses, or none at all.
 */

type CopyOptions = string | { deniedMessage?: string; fallbackContainer?: FakeBody };
const { copyText, selectCopy } = (await import(new URL("../public/client/clipboard.js", import.meta.url).href)) as {
	copyText: (text: string, options?: CopyOptions) => Promise<unknown>;
	selectCopy: (text: string, options?: CopyOptions) => boolean;
};

/** One element as far as the clipboard touches it. */
class FakeElement {
	value = "";
	readOnly = false;
	style: Record<string, string> = {};
	selectionStart = 0;
	selectionEnd = 0;
	selectionDirection: string | undefined = undefined;
	isConnected = true;
	removed = false;
	selected = false;
	focused = false;
	selectionRange: [number, number, string | undefined] | null = null;
	throwOnFocus = false;
	parent: FakeBody | null = null;

	select() {
		this.selected = true;
		// Selecting the temporary box is what moves the page's selection onto it.
		this.selectionStart = 0;
		this.selectionEnd = this.value.length;
	}

	setSelectionRange(start: number, end: number, direction?: string) {
		this.selectionRange = [start, end, direction];
		this.selectionStart = start;
		this.selectionEnd = end;
		if (direction !== undefined) this.selectionDirection = direction;
	}

	focus(..._args: unknown[]) {
		if (this.throwOnFocus) throw new Error("focus refused");
		this.focused = true;
	}

	remove() {
		this.removed = true;
		this.parent?.children.delete(this);
		this.isConnected = false;
	}
}

class FakeBody {
	children = new Set<FakeElement>();
	appendChild(node: FakeElement) {
		node.parent = this;
		this.children.add(node);
		return node;
	}
}

/** The fake page: the body, the focused element, and what `execCommand` answers. */
function fakePage(options: {
	execResult?: boolean | Error;
	active?: FakeElement | null;
	execCalls?: string[];
	created?: FakeElement[];
} = {}) {
	const created: FakeElement[] = options.created ?? [];
	const execCalls: string[] = options.execCalls ?? [];
	const body = new FakeBody();
	const document = {
		body,
		activeElement: options.active ?? null,
		createElement: (_tag: string) => {
			const node = new FakeElement();
			created.push(node);
			// A temporary box starts unconnected until the page appends it.
			node.isConnected = false;
			const originalAppend = body.appendChild.bind(body);
			// Mark appended boxes connected through the body's own bookkeeping.
			(created as unknown as { _body: FakeBody })._body = body;
			void originalAppend;
			return node;
		},
		appendChild: (node: FakeElement) => {
			node.isConnected = true;
			return body.appendChild(node);
		},
		execCommand: (command: string) => {
			execCalls.push(command);
			if (options.execResult instanceof Error) throw options.execResult;
			return options.execResult ?? true;
		},
		getSelection: () => null,
	};
	// The module appends through `document.body`, so a box the module appends becomes connected.
	const fakeBodyAppend = body.appendChild.bind(body);
	body.appendChild = (node: FakeElement) => {
		node.isConnected = true;
		return fakeBodyAppend(node);
	};
	return { document, body, created, execCalls };
}

/** Run one case with the fake page and clipboard installed, then put the real globals back. */
async function withGlobals<T>(
	globals: { navigator?: unknown; document?: unknown },
	work: () => Promise<T> | T,
): Promise<T> {
	const g = globalThis as Record<string, unknown>;
	const saved = new Map<string, PropertyDescriptor | undefined>(["navigator", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(g, key)]));
	const install = (key: string, value: unknown) => Object.defineProperty(g, key, { value, configurable: true, writable: true, enumerable: true });
	const restore = (key: string) => {
		const descriptor = saved.get(key);
		if (descriptor) Object.defineProperty(g, key, descriptor);
		else delete g[key];
	};
	try {
		if ("navigator" in globals) install("navigator", globals.navigator);
		if ("document" in globals) install("document", globals.document);
		return await work();
	} finally {
		if ("navigator" in globals) restore("navigator");
		if ("document" in globals) restore("document");
	}
}

function navigatorWith(writeText?: (text: string) => Promise<unknown>) {
	return { clipboard: writeText ? { writeText } : {} };
}

test("the modern clipboard answers first, and the selection trick is not touched", async () => {
	const written: string[] = [];
	const page = fakePage();
	await withGlobals({ navigator: navigatorWith(async (text) => { written.push(text); }), document: page.document }, async () => {
		await copyText("hello", { fallbackContainer: new FakeBody() });
	});
	assert.deepEqual(written, ["hello"]);
	assert.deepEqual(page.execCalls, [], "no execCommand when the modern call answers");
	assert.equal(page.created.length, 0, "no temporary box when the modern call answers");
});

test("an absent modern clipboard falls back to a selected temporary box", async () => {
	const page = fakePage();
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		await copyText("src/a.ts");
	});
	assert.deepEqual(page.execCalls, ["copy"]);
	assert.equal(page.created.length, 1, "one temporary box");
	const box = page.created[0];
	assert.equal(box.value, "src/a.ts");
	assert.equal(box.selected, true, "the box is selected before the copy is asked");
	assert.equal(box.parent, page.body, "the body is the default fallback container");
	assert.equal(box.removed, true, "the box is taken off the page after");
	assert.equal(page.body.children.size, 0, "nothing is left in the body");
});

test("the fallback copies the selection inside the supplied modal, where the body is inert", async () => {
	const page = fakePage();
	const dialog = new FakeBody();
	let copied = "";
	page.document.execCommand = (command) => {
		assert.equal(command, "copy");
		const selection = [...dialog.children].find((box) => box.selected);
		copied = selection?.value ?? "";
		// Firefox can report success even with no selection in the active dialog.
		return true;
	};
	await withGlobals({ navigator: {}, document: page.document }, async () => {
		await copyText("src/a.ts", { fallbackContainer: dialog });
	});
	assert.equal(copied, "src/a.ts");
	assert.equal(dialog.children.size, 0, "nothing is left in the dialog");
});

test("a missing clipboard object is absent too, not a refusal", async () => {
	const page = fakePage();
	await withGlobals({ navigator: {}, document: page.document }, async () => {
		await copyText("path");
	});
	assert.deepEqual(page.execCalls, ["copy"]);
});

test("a refusal from the modern clipboard stays a refusal, with no fallback", async () => {
	const refusal = new Error("permission denied");
	let fallbackAttempts = 0;
	const page = fakePage();
	page.document.execCommand = () => { fallbackAttempts += 1; return true; };
	await withGlobals({ navigator: navigatorWith(async () => { throw refusal; }), document: page.document }, async () => {
		await assert.rejects(() => copyText("secret"), (error: unknown) => error === refusal);
	});
	assert.equal(fallbackAttempts, 0, "a refused modern call is not retried through the selection");
	assert.equal(page.created.length, 0, "no temporary box is made after a refusal");
});

test("a refused selection copy rejects with the caller's words", async () => {
	const page = fakePage({ execResult: false });
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		await assert.rejects(() => copyText("x"), /copy refused/);
	});
	const gitgraphPage = fakePage({ execResult: false });
	await withGlobals({ navigator: navigatorWith(), document: gitgraphPage.document }, async () => {
		await assert.rejects(
			() => copyText("x", { deniedMessage: "The browser denied clipboard access." }),
			/The browser denied clipboard access\./,
		);
	});
	assert.equal(page.created[0].removed, true, "the box is taken off even when the copy is refused");
	assert.equal(gitgraphPage.created[0].removed, true, "and the same for the git graph's words");
});

test("the prior focus and text selection come back after the temporary box is gone", async () => {
	const active = new FakeElement();
	active.value = "original text";
	active.selectionStart = 2;
	active.selectionEnd = 7;
	const page = fakePage({ active });
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		await copyText("copied");
	});
	assert.equal(active.focused, true, "the prior element is focused again");
	assert.deepEqual(active.selectionRange, [2, 7, undefined], "its selection is put back");
});

test("a focused button with no text selection is focused again and nothing else is forced", async () => {
	const active = new FakeElement();
	// A button carries no selection numbers, so there is no selection to restore.
	(active as { selectionStart: unknown }).selectionStart = undefined;
	(active as { selectionEnd: unknown }).selectionEnd = undefined;
	const page = fakePage({ active });
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		await copyText("copied");
	});
	assert.equal(active.focused, true);
	assert.equal(active.selectionRange, null, "no selection call is made on a button");
});

test("an unfocusable prior element does not spoil a copy that already landed", async () => {
	const active = new FakeElement();
	active.throwOnFocus = true;
	const page = fakePage({ active });
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		await copyText("copied");
	});
	assert.deepEqual(page.execCalls, ["copy"], "the copy was asked before the restore was attempted");
});

test("the selection trick on its own answers true and takes its box off", async () => {
	const page = fakePage();
	let answer: unknown;
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		answer = selectCopy("direct");
	});
	assert.equal(answer, true);
	assert.equal(page.created[0].value, "direct");
	assert.equal(page.created[0].removed, true);
});

test("the selection trick takes its box off even when the browser throws", async () => {
	const boom = new Error("execCommand threw");
	const page = fakePage({ execResult: boom });
	await withGlobals({ navigator: navigatorWith(), document: page.document }, async () => {
		assert.throws(() => selectCopy("x"), (error: unknown) => error === boom);
	});
	assert.equal(page.created[0].removed, true, "the box is taken off in the finally, not only on success");
	assert.equal(page.body.children.size, 0);
});

test("the board and the git graph copy through the shared module, and nowhere else keeps its own trick", () => {
	const board = readFileSync(BOARD, "utf8");
	const dom = readFileSync(DOM, "utf8");
	assert.ok(board.includes('import { copyText, selectCopy } from "./clipboard.js";'), "the board imports the shared copy");
	assert.ok(!board.includes("function copyText("), "the board keeps no copy of its own");
	assert.ok(!board.includes("execCommand"), "the board's trick is the shared one");
	assert.ok(board.includes("function exSelectCopy(text) {\n  return selectCopy(text);"), "the Explorer's trick is the shared one too");
	assert.ok(dom.includes('import { copyText as sharedCopyText } from "../clipboard.js";'), "the git graph imports the shared copy");
	assert.ok(dom.includes('deniedMessage: "The browser denied clipboard access."'), "and keeps its own refusal words");
	assert.ok(!dom.includes("execCommand"), "the git graph's trick is the shared one");
});
