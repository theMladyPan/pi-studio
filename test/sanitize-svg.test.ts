import assert from "node:assert/strict";
import { test } from "node:test";

const { sanitizeSvg } = (await import(new URL("../public/client/board/sanitize-svg.js", import.meta.url).href)) as {
	sanitizeSvg: (raw: string) => string;
};

test("sanitizeSvg strips dangerous payloads via fallback sanitizer when DOMParser is absent", () => {
	const clean = sanitizeSvg(
		`<svg viewBox="0 0 100 100" onload="alert(1)">` +
		`<script>alert('xss')</script>` +
		`<foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(2)></body></foreignObject>` +
		`<animate attributeName="href" to="javascript:alert(3)"/>` +
		`<use href="https://evil.test/sprite.svg#icon"/>` +
		`<use xlink:href="javascript:alert(4)"/>` +
		`<use href="#safe-symbol"/>` +
		`<path d="M0 0 L10 10" onclick="alert(5)" stroke="#58a6ff"/>` +
		`</svg>`,
	);
	assert.match(clean, /^<svg\b/);
	assert.doesNotMatch(clean, /<script/i);
	assert.doesNotMatch(clean, /foreignObject/i);
	assert.doesNotMatch(clean, /<animate/i);
	assert.doesNotMatch(clean, /on(?:load|error|click)\s*=/i);
	assert.doesNotMatch(clean, /javascript:/i);
	assert.doesNotMatch(clean, /https:\/\/evil\.test/i);
	assert.match(clean, /href="#safe-symbol"/);
	assert.match(clean, /<path d="M0 0 L10 10"/);
});

test("sanitizeSvg uses DOMParser when provided and allows clean vector shapes + internal #fragment refs", () => {
	const g = globalThis as Record<string, unknown>;
	const origParser = g.DOMParser;
	try {
		const fakeAttrs = (entries: Array<[string, string]>) => entries.map(([name, value]) => ({ name, value }));
		const removedAttrs: string[] = [];
		const removedNodes: string[] = [];

		function makeNode(tagName: string, attrs: Array<[string, string]> = [], children: any[] = [], textContent = "") {
			const attrList = fakeAttrs(attrs);
			const node: any = {
				tagName,
				textContent,
				children,
				get attributes() { return attrList; },
				removeAttribute(name: string) {
					removedAttrs.push(`${tagName}:${name}`);
					const idx = attrList.findIndex((a) => a.name === name);
					if (idx >= 0) attrList.splice(idx, 1);
				},
				setAttribute(name: string, val: string) {
					const found = attrList.find((a) => a.name === name);
					if (found) found.value = val;
					else attrList.push({ name, value: val });
				},
				remove() {
					removedNodes.push(tagName);
				},
				get outerHTML() {
					const a = attrList.map((entry) => ` ${entry.name}="${entry.value}"`).join("");
					const inner = children.filter((c) => !removedNodes.includes(c.tagName)).map((c) => c.outerHTML).join("") + node.textContent;
					return `<${tagName}${a}>${inner}</${tagName}>`;
				},
			};
			return node;
		}

		const svgNode = makeNode("svg", [["viewBox", "0 0 10 10"], ["onload", "boom()"]], [
			makeNode("foreignObject", [], [makeNode("iframe", [["src", "https://evil.test"]])]),
			makeNode("use", [["href", "https://evil.test/x#a"]]),
			makeNode("use", [["href", "#good-id"]]),
			makeNode("style", [], [], "@import 'evil.css'; path { fill: #58a6ff; background: url(https://evil.test/bg); }"),
			makeNode("rect", [["width", "10"], ["height", "10"], ["onbegin", "evil()"]]),
		]);

		g.DOMParser = class {
			parseFromString() {
				return {
					documentElement: svgNode,
					getElementsByTagName: () => [],
				};
			}
		};

		const out = sanitizeSvg("<svg></svg>");
		assert.ok(removedNodes.includes("foreignObject"));
		assert.ok(removedAttrs.includes("svg:onload"));
		assert.ok(removedAttrs.includes("use:href"));
		assert.ok(removedAttrs.includes("rect:onbegin"));
		assert.match(out, /href="#good-id"/);
		assert.doesNotMatch(out, /@import/);
		assert.doesNotMatch(out, /https:\/\/evil\.test/);
	} finally {
		g.DOMParser = origParser;
	}
});

test("sanitizeSvg rejects non-svg payloads", () => {
	assert.equal(sanitizeSvg("<div><script>alert(1)</script></div>"), "");
	assert.equal(sanitizeSvg(""), "");
});
