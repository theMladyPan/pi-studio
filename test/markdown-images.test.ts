import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { renderMarkdown as renderBoardMarkdown } from "../public/client/markdown.js";

const { exCleanPath, exJoin, exParentOf, exPreviewKind } = (await import(
	new URL("../public/client/board/explorer-core.js", import.meta.url).href
)) as {
	exCleanPath: (value: unknown) => string | null;
	exJoin: (dir: string, name: string) => string;
	exParentOf: (path: string) => string;
	exPreviewKind: (path: string) => string | null;
};
const { sanitizeSvg } = (await import(
	new URL("../public/client/board/sanitize-svg.js", import.meta.url).href
)) as {
	sanitizeSvg: (raw: string) => string;
};

const board = readFileSync(new URL("../public/client/board.js", import.meta.url), "utf8");

// Exercise the real renderer and drawer URL builder with a small stand-in for the DOM.
function functionSource(name: string) {
	const from = board.indexOf(`function ${name}(`);
	const to = board.indexOf("\n}", from);
	assert.ok(from >= 0 && to > from, `Missing renderer function: ${name}`);
	return board.slice(from, to + 2);
}

class Element {
	children: Element[] = [];
	listeners: Record<string, () => void> = {};
	attributes = new Map<string, string>();
	alt = "";
	src = "";
	draggable = true;
	#text = "";
	tag: string;
	constructor(tag: string) { this.tag = tag; }
	get ownerDocument() { return { createElement: (tag: string) => new Element(tag) }; }
	appendChild(child: Element) { this.children.push(child); }
	append(...children: (Element | string)[]) {
		for (const child of children) {
			if (typeof child !== "string") this.appendChild(child);
			else {
				const leaf = new Element("#text");
				leaf.textContent = child;
				this.appendChild(leaf);
			}
		}
	}
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	addEventListener(event: string, handler: () => void) { this.listeners[event] = handler; }
	set textContent(text: string) { this.children = []; this.#text = text; }
	get textContent(): string { return this.#text + this.children.map(child => child.textContent).join(""); }
}

const renderMarkdown: (text: string, rich?: boolean, previewPath?: string) => Element = new Function(
	"el", "auth", "location", "renderBoardMarkdown", "drawChart", "drawDiagram",
	"exJoin", "exParentOf", "exCleanPath", "exPreviewKind", "sanitizeSvg", `
	${["exRawUrl", "markdownImageSource", "markdownImage", "markdownFence", "renderMarkdown"].map(functionSource).join("\n")}
	return renderMarkdown;
`)(
	(tag: string) => new Element(tag),
	"workspace=board-id",
	{ hostname: "studio.test" },
	renderBoardMarkdown,
	(node: Element, body: string) => { node.textContent = `Chart: ${body}`; },
	(node: Element, body: string) => { node.textContent = `Diagram: ${body}`; },
	exJoin,
	exParentOf,
	exCleanPath,
	exPreviewKind,
	sanitizeSvg,
);

test("Markdown draws base64 SVG and workspace PNG/JPEG as images alongside text", () => {
	const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64");
	const result = renderMarkdown([
		"Pictures:",
		`![Vector](data:image/svg+xml;base64,${svg})`,
		'![An "image"](file:assets/first%20%26%20second.PNG)',
		"![Photo](file:assets/crop (1).jpeg)",
	].join("\n"));
	assert.equal(result.children[0].textContent, "Pictures:");
	const images = result.children.slice(1).map((child) => child.children[0]);
	assert.deepEqual(images.map(({ tag, alt, src, draggable }) => [tag, alt, src, draggable]), [
		["img", "Vector", `data:image/svg+xml;base64,${svg}`, false],
		["img", 'An "image"', "/files/raw?workspace=board-id&path=assets%2Ffirst%20%26%20second.PNG", false],
		["img", "Photo", "/files/raw?workspace=board-id&path=assets%2Fcrop%20(1).jpeg", false],
	]);
	images[2].listeners.error();
	assert.equal(result.children[3].children.length, 0);
	assert.equal(result.children[3].textContent, "Image unavailable: Photo");
});

test("Markdown image lines do not load remote URLs, non-images, or invalid workspace paths", () => {
	for (const source of ["https://example.test/x.png", "data:text/html;base64,WA==", "data:image/svg+xml,<svg/>", "file:assets/music.mp3", "file:%2e%2e/other.png", "file:%2Ftmp/photo.jpg", "file:broken%.jpg"]) {
		const [line] = renderMarkdown(`![Picture](${source})`).children;
		assert.equal(line.children.length, 0, source);
		assert.equal(line.textContent, "Image unavailable: Picture", source);
	}
});

test("ordinary Markdown file links still use the drawer", () => {
	const [line] = renderMarkdown("[Photo](file:photo%202.jpg)").children;
	const [link] = line.children;
	assert.deepEqual(Object.fromEntries(link.attributes), { class: "file-link", href: "#", "data-path": "photo 2.jpg" });
});

test("only file previews resolve relative Markdown links inside the workspace", () => {
	const preview = (href: string, path = "docs/guide.md") => renderMarkdown(`[Read](${href})`, true, path).children[0].children[0];
	assert.equal(preview("TODO.md", "README.md").attributes.get("data-path"), "TODO.md");
	assert.equal(preview("../README.md#overview").attributes.get("data-path"), "README.md");
	assert.equal(preview("./a%20%231.md").attributes.get("data-path"), "docs/a #1.md");
	assert.equal(preview("file:root.md").attributes.get("data-path"), "root.md");
	assert.equal(preview("https://example.test/").attributes.get("href"), "https://example.test/");
	assert.equal(preview("TODO.md", "").tag, "#text");
	for (const href of ["/logout", "//example.test", "https://studio.test/x", "javascript:alert(1)", "../../x", "%2e%2e/%2e%2e/x", "%2Fetc", ".git/config", "bad%", "a%5cb", "#section"]) {
		assert.equal(preview(href).tag, "#text", href);
	}
});

test("clicking a sibling in Markdown preview opens it in preview mode unless edits are unsaved", () => {
	const opened: string[][] = [];
	let dirty = false;
	const view = {
		wrapper: new Element("div"),
		replaceChildren(wrapper: Element) { this.wrapper = wrapper; },
		querySelectorAll: () => [],
	};
	const body = new Function("el", "renderMarkdown", "exViewBody", "exEditorPreview", "exEditorDoc", "exEditOpen", "exEditorDirty", "exEditorSay", `
		${functionSource("exFollowPreviewLink")}
		${functionSource("exRenderMarkdownPreview")}
		exRenderMarkdownPreview();
		return exViewBody.wrapper.children[0];
	`)(
		(tag: string) => new Element(tag), renderMarkdown, view,
		{ getText: () => "[Next](next.md)" }, { path: "docs/guide.md" }, (...args: string[]) => opened.push(args), () => dirty, () => {},
	);
	const link = body.children[0].children[0].children[0];
	assert.equal(link.tag, "a");
	const event = { preventDefault() {}, target: { closest: () => ({ dataset: { path: link.attributes.get("data-path") } }) } };
	dirty = true;
	body.listeners.click(event);
	assert.deepEqual(opened, []);
	dirty = false;
	body.listeners.click(event);
	assert.deepEqual(opened, [["docs/next.md", "edit", "preview"]]);
});

test("Classic retains its chart and diagram hooks, and questions use passive blocks", () => {
	const source = ["```chart", '{"type":"pie"}', "```", "```mermaid", "graph LR; A-->B", "```"].join("\n");
	assert.deepEqual(renderMarkdown(source).children.map(node => node.textContent), ['Chart: {"type":"pie"}', "Diagram: graph LR; A-->B"]);
	assert.deepEqual(renderMarkdown(source, false).children.map(node => [node.tag, node.textContent]), [
		["pre", '{"type":"pie"}'], ["pre", "graph LR; A-->B"],
	]);
});
