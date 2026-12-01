import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * The JS renderers' token adapter, without a browser.
 *
 * `public/client/styles/resolve-tokens.js` is the one place the board's canvas, SVG and terminal
 * defaults turn scoped CSS roles into the concrete strings those libraries accept. The two page
 * scripts themselves touch the whole DOM, so they cannot be imported here; this file pins the
 * adapter's contract (fallback to the legacy literal, studio role before the legacy variable,
 * scoped element before the page root, and nothing unresolved handed to a library) and pins the
 * scripts' side of it by source: both import the adapter, the renderer-only literals stay, and
 * runtime geometry is untouched.
 */

const adapter = (await import(new URL("../public/client/styles/resolve-tokens.js", import.meta.url).href)) as {
	resolveConcrete: (el: unknown, names: string[], fallback: string) => string;
	rgbaOf: (colour: string, alpha: number, fallback: string) => string;
};

const { resolveConcrete, rgbaOf } = adapter;

const BOARD = new URL("../public/client/board.js", import.meta.url);
const DRAWER = new URL("../public/client/terminal-drawer.js", import.meta.url);
const boardSource = readFileSync(BOARD, "utf8");
const drawerSource = readFileSync(DRAWER, "utf8");

/** One element as far as the adapter touches it: a bag of custom property values. */
function fakeElement(values: Record<string, string> = {}) {
	return { __values: values };
}

/** The page, as much of it as the adapter looks at: computed values per element. */
function standInPage() {
	const root = fakeElement({
		"--studio-color-accent": "#58a6ff",
		"--accent": "#58a6ff",
		"--studio-color-text-muted": "#9da6b1",
		"--muted": "#7d8590",
	});
	(globalThis as Record<string, unknown>).getComputedStyle = (el: { __values?: Record<string, string> }) => ({
		getPropertyValue: (name: string) => el.__values?.[name] ?? "",
	});
	(globalThis as Record<string, unknown>).document = { documentElement: root };
	return { root };
}

test("with no token defined the legacy literal stands, so the old paint is what draws", () => {
	standInPage();
	assert.equal(resolveConcrete(fakeElement({}), ["--studio-color-accent", "--accent"], "#58a6ff"), "#58a6ff");
});

test("the legacy variable answers where the studio role is not defined yet", () => {
	standInPage();
	const el = fakeElement({ "--accent": "#58a6ff" });
	assert.equal(resolveConcrete(el, ["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
});

test("the studio role wins over the legacy variable once it is defined", () => {
	standInPage();
	const el = fakeElement({ "--studio-color-text-muted": "#9da6b1", "--muted": "#7d8590" });
	assert.equal(resolveConcrete(el, ["--studio-color-text-muted", "--muted"], "#7d8590"), "#9da6b1");
});

test("a value scoped to the card answers, not the page root — the theme is location-sensitive", () => {
	const { root } = standInPage();
	const card = fakeElement({ "--studio-color-accent": "#ff0000" });
	assert.equal(resolveConcrete(card, ["--studio-color-accent", "--accent"], "#58a6ff"), "#ff0000");
	assert.equal(resolveConcrete(root, ["--studio-color-accent", "--accent"], "#58a6ff"), "#58a6ff");
});

test("a null element reads the document root", () => {
	standInPage();
	assert.equal(resolveConcrete(null, ["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
});

test("an unresolved expression is never handed to a library: var(), color() and color-mix() fall through", () => {
	standInPage();
	const indirect = fakeElement({ "--studio-color-accent": "var(--accent)", "--accent": "#58a6ff" });
	assert.equal(resolveConcrete(indirect, ["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
	const computed = fakeElement({ "--studio-color-accent": "color-mix(in srgb, #58a6ff 14%, transparent)" });
	assert.equal(resolveConcrete(computed, ["--studio-color-accent"], "#58a6ff"), "#58a6ff");
	const modern = fakeElement({ "--studio-color-accent": "color(display-p3 0.35 0.65 1)" });
	assert.equal(resolveConcrete(modern, ["--studio-color-accent"], "#58a6ff"), "#58a6ff");
});

test("no computed-style engine at all still answers the legacy literal", () => {
	delete (globalThis as Record<string, unknown>).getComputedStyle;
	delete (globalThis as Record<string, unknown>).document;
	assert.equal(resolveConcrete(null, ["--studio-color-accent"], "#58a6ff"), "#58a6ff");
	assert.equal(resolveConcrete(fakeElement({}), ["--studio-color-accent"], "#58a6ff"), "#58a6ff");
});

test("rgbaOf thins a hex colour the way the old faded() did", () => {
	assert.equal(rgbaOf("#58a6ff", 0.22, "rgba(0, 0, 0, 0.22)"), "rgba(88, 166, 255, 0.22)");
	assert.equal(rgbaOf("#fff", 0.5, "rgba(0, 0, 0, 0.5)"), "rgba(255, 255, 255, 0.5)");
	assert.equal(rgbaOf("rgb(88, 166, 255)", 0.14, "rgba(0, 0, 0, 0.14)"), "rgba(88, 166, 255, 0.14)");
	assert.equal(rgbaOf("not-a-colour", 0.22, "rgba(1, 2, 3, 0.22)"), "rgba(1, 2, 3, 0.22)");
});

test("both renderer scripts go through the adapter rather than naming the tokens themselves", () => {
	assert.match(boardSource, /from "\.\/styles\/resolve-tokens\.js"/);
	assert.match(drawerSource, /from "\.\/styles\/resolve-tokens\.js"/);
});

test("the renderer-only colours with no approved role stay as literals, recorded, not remapped", () => {
	// The predecessor arrow ink, the chart default ink (which is not --text), the purple in the
	// series palette and the minimap's code colour: outside the approved contract, so they stand.
	for (const literal of ["#94a3b8", "#c9d1d9", "#a371f7", "#d2a8ff"]) {
		assert.ok(boardSource.includes(`"${literal}"`), `board.js keeps ${literal}`);
	}
});

test("runtime geometry is not a token: the zoom, the drawer height and the chart size stand", () => {
	assert.match(boardSource, /setProperty\("--zoom",/);
	assert.match(boardSource, /const CHART_WIDTH = 400/);
	assert.match(boardSource, /const MAP_W = 208/);
	assert.match(drawerSource, /fontSize: 13/);
});
