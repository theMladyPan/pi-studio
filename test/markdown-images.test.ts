import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { escapeHtml } from "../public/client/text-preview.js";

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
	innerHTML = "";
	alt = "";
	src = "";
	draggable = true;
	#text = "";
	tag: string;
	constructor(tag: string) { this.tag = tag; }
	appendChild(child: Element) { this.children.push(child); }
	addEventListener(event: string, handler: () => void) { this.listeners[event] = handler; }
	set textContent(text: string) { this.children = []; this.#text = text; }
	get textContent() { return this.#text; }
}

const renderMarkdown: (text: string) => Element = new Function("el", "auth", "escapeHtml", `
	${["exPreviewKind", "exRawUrl", "footnoteState", "inlineMd", "markdownImageSource", "markdownImage", "renderMarkdown"].map(functionSource).join("\n")}
	return renderMarkdown;
`)((tag: string) => new Element(tag), "workspace=board-id", escapeHtml);

test("Markdown draws base64 SVG and workspace PNG/JPEG as images alongside text", () => {
	const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64");
	const result = renderMarkdown([
		"Pictures:",
		`![Vector](data:image/svg+xml;base64,${svg})`,
		'![An "image"](file:assets/first%20%26%20second.PNG)',
		"![Photo](file:assets/crop (1).jpeg)",
	].join("\n"));
	assert.equal(result.children[0].innerHTML, "Pictures:");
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
	const [line] = renderMarkdown("[Photo](file:photo.jpg)").children;
	assert.match(line.innerHTML, /class="file-link" href="#" data-path="photo\.jpg"/);
});
