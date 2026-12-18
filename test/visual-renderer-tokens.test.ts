import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * The JS renderers' token adapter, without a browser.
 *
 * `public/client/styles/resolve-tokens.js` is the one place the board's canvas, SVG and terminal
 * defaults turn scoped CSS roles into the concrete strings those libraries accept. The two page
 * scripts themselves touch the whole DOM, so they cannot be imported here; this file pins the
 * adapter's contract (fallback to the legacy literal, studio role before the legacy variable
 * where the approved value matches, legacy board variable before the approved value where it
 * does not, scoped element before the page root, one computed style per scope, nothing
 * unresolved or wrongly shaped handed to a library) and pins the scripts' side of it by source.
 */

const adapter = (await import(new URL("../public/client/styles/resolve-tokens.js", import.meta.url).href)) as {
	tokensFor: (el: unknown) => {
		paint: (names: string[], fallback: string) => string;
		font: (names: string[], fallback: string) => string;
		length: (names: string[], fallback: string) => string;
	};
	rgbaOf: (colour: string, alpha: number, fallback: string) => string;
};

const { tokensFor, rgbaOf } = adapter;

const BOARD = new URL("../public/client/board.js", import.meta.url);
const BOARD_CHARTS = new URL("../public/client/board/charts-and-diagrams.js", import.meta.url);
const DRAWER = new URL("../public/client/terminal-drawer.js", import.meta.url);
const ADAPTER = new URL("../public/client/styles/resolve-tokens.js", import.meta.url);
const boardCss = readFileSync(new URL("../public/client/styles/board.css", import.meta.url), "utf8");
const boardSource = `${readFileSync(BOARD, "utf8")}\n${readFileSync(BOARD_CHARTS, "utf8")}`;
const drawerSource = readFileSync(DRAWER, "utf8");
const adapterSource = readFileSync(ADAPTER, "utf8");

type Fake = { __values: Record<string, string>; isConnected: boolean };

/** One element as far as the adapter touches it: a bag of custom property values, attached. */
function fakeElement(values: Record<string, string> = {}, isConnected = true): Fake {
	return { __values: values, isConnected };
}

/** The page, as much of it as the adapter looks at: computed values per element, counted. */
function standInPage() {
	let reads = 0;
	const root = fakeElement({
		"--studio-color-accent": "#58a6ff",
		"--accent": "#58a6ff",
		"--studio-color-text-muted": "#9da6b1",
		"--muted": "#7d8590",
		"--studio-font-mono": 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
		"--mono": 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace',
	});
	(globalThis as Record<string, unknown>).getComputedStyle = (el: Fake) => {
		reads += 1;
		return {
			getPropertyValue: (name: string) => el.__values?.[name] ?? "",
		};
	};
	(globalThis as Record<string, unknown>).document = { documentElement: root };
	return { root, reads: () => reads };
}

test("with no token defined the legacy literal stands, so the old paint is what draws", () => {
	standInPage();
	assert.equal(tokensFor(fakeElement({})).paint(["--studio-color-accent", "--accent"], "#58a6ff"), "#58a6ff");
});

test("the legacy variable answers where the studio role is not defined yet", () => {
	standInPage();
	const el = fakeElement({ "--accent": "#58a6ff" });
	assert.equal(tokensFor(el).paint(["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
});

test("the studio role wins over the legacy variable where the approved value matches", () => {
	standInPage();
	const el = fakeElement({ "--studio-color-accent": "#58a6ff", "--accent": "#111111" });
	assert.equal(tokensFor(el).paint(["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
});

test("when foundations have loaded, the board's legacy muted and mono still stand", () => {
	// The approved muted (#9da6b1) and mono (with DejaVu) differ from the board's, so the
	// board chains its own variables first; the approved values must not move the drawing.
	standInPage();
	const el = fakeElement({
		"--studio-color-text-muted": "#9da6b1",
		"--muted": "#7d8590",
		"--studio-font-mono": 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
		"--mono": 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace',
	});
	assert.equal(tokensFor(el).paint(["--muted", "--studio-color-text-muted"], "#333"), "#7d8590");
	assert.equal(tokensFor(el).font(["--mono", "--studio-font-mono"], "fallback"), 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace');
});

test("a value scoped to the card answers, not the page root — the theme is location-sensitive", () => {
	const { root } = standInPage();
	const card = fakeElement({ "--studio-color-accent": "#ff0000" });
	assert.equal(tokensFor(card).paint(["--studio-color-accent", "--accent"], "#58a6ff"), "#ff0000");
	assert.equal(tokensFor(root).paint(["--studio-color-accent", "--accent"], "#58a6ff"), "#58a6ff");
});

test("a null element reads the document root", () => {
	standInPage();
	assert.equal(tokensFor(null).paint(["--studio-color-accent", "--accent"], "#333"), "#58a6ff");
});

test("a detached element is not read: it inherits nothing, so the fallback stands", () => {
	const { reads } = standInPage();
	const detached = fakeElement({ "--studio-color-accent": "#ff0000" }, false);
	assert.equal(tokensFor(detached).paint(["--studio-color-accent"], "#58a6ff"), "#58a6ff");
	assert.equal(reads(), 0, "no computed style is taken from a detached element");
});

test("one scope reads the computed style once, however many roles it answers", () => {
	const { reads } = standInPage();
	const scope = tokensFor(fakeElement({
		"--studio-color-accent": "#58a6ff",
		"--studio-font-ui": "system-ui, sans-serif",
		"--studio-type-ui": "14px",
	}));
	assert.equal(scope.paint(["--studio-color-accent"], "#000"), "#58a6ff");
	assert.equal(scope.font(["--studio-font-ui"], "fallback"), "system-ui, sans-serif");
	assert.equal(scope.length(["--studio-type-ui"], "12px"), "14px");
	assert.equal(scope.paint(["--studio-color-accent"], "#000"), "#58a6ff");
	assert.equal(reads(), 1, "one scope, one computed style");
});

test("paint only answers hex and rgb() colours: names, garbage and expressions fall through", () => {
	standInPage();
	const scope = (values: Record<string, string>) => tokensFor(fakeElement(values));
	assert.equal(scope({ "--c": "#58a6ff" }).paint(["--c"], "#000"), "#58a6ff");
	assert.equal(scope({ "--c": "rgba(88, 166, 255, .12)" }).paint(["--c"], "#000"), "rgba(88, 166, 255, .12)");
	assert.equal(scope({ "--c": "rgb(88 166 255 / 50%)" }).paint(["--c"], "#000"), "rgb(88 166 255 / 50%)");
	assert.equal(scope({ "--c": "rgb(100%, 0%, 0%)" }).paint(["--c"], "#000"), "rgb(100%, 0%, 0%)");
	for (const bad of ["red", "banana", "#12", "#gggggg", "rgb(999, 0, 0)", "rgb(88,166,255", "rgb(88, 166 255)", "var(--accent)", "color-mix(in srgb, #58a6ff 14%, transparent)", "color(display-p3 0.35 0.65 1)", "14px", "system-ui, sans-serif", ""]) {
		assert.equal(scope({ "--c": bad }).paint(["--c"], "#58a6ff"), "#58a6ff", `${JSON.stringify(bad)} must not reach a library as paint`);
	}
});

test("font only answers a stack: paint, a size and expressions fall through", () => {
	standInPage();
	const scope = (values: Record<string, string>) => tokensFor(fakeElement(values));
	assert.equal(scope({ "--f": "system-ui, -apple-system, \"Segoe UI\", sans-serif" }).font(["--f"], "fallback"), "system-ui, -apple-system, \"Segoe UI\", sans-serif");
	assert.equal(scope({ "--f": "ui-monospace, monospace" }).font(["--f"], "fallback"), "ui-monospace, monospace");
	for (const bad of ["#58a6ff", "rgb(88, 166, 255)", "14px", "1.5", "var(--mono)", "inherit", ""]) {
		assert.equal(scope({ "--f": bad }).font(["--f"], "fallback"), "fallback", `${JSON.stringify(bad)} must not reach a library as a font`);
	}
});

test("length only answers a CSS length with a unit", () => {
	standInPage();
	const scope = (values: Record<string, string>) => tokensFor(fakeElement(values));
	assert.equal(scope({ "--s": "14px" }).length(["--s"], "12px"), "14px");
	for (const bad of ["#58a6ff", "red", "1.5", "system-ui, sans-serif", "var(--studio-type-ui)", ""]) {
		assert.equal(scope({ "--s": bad }).length(["--s"], "12px"), "12px", `${JSON.stringify(bad)} must not reach a library as a size`);
	}
});

test("no computed-style engine at all still answers the legacy literal", () => {
	delete (globalThis as Record<string, unknown>).getComputedStyle;
	delete (globalThis as Record<string, unknown>).document;
	assert.equal(tokensFor(null).paint(["--studio-color-accent"], "#58a6ff"), "#58a6ff");
	assert.equal(tokensFor(fakeElement({})).paint(["--studio-color-accent"], "#58a6ff"), "#58a6ff");
	assert.equal(tokensFor(fakeElement({})).font(["--studio-font-ui"], "fallback"), "fallback");
});

test("rgbaOf thins a hex or rgb() colour the way the old faded() did", () => {
	assert.equal(rgbaOf("#58a6ff", 0.22, "rgba(0, 0, 0, 0.22)"), "rgba(88, 166, 255, 0.22)");
	assert.equal(rgbaOf("#fff", 0.5, "rgba(0, 0, 0, 0.5)"), "rgba(255, 255, 255, 0.5)");
	assert.equal(rgbaOf("rgb(88, 166, 255)", 0.14, "rgba(0, 0, 0, 0.14)"), "rgba(88, 166, 255, 0.14)");
	assert.equal(rgbaOf("rgb(88 166 255 / .5)", 0.14, "rgba(0, 0, 0, 0.14)"), "rgba(88, 166, 255, 0.14)");
	assert.equal(rgbaOf("rgb(100%, 0%, 0%)", 0.5, "rgba(0, 0, 0, 0.5)"), "rgba(255, 0, 0, 0.5)");
});

test("rgbaOf rejects a malformed rgb() prefix instead of thinning its first three numbers", () => {
	for (const bad of ["rgb(88,166,255", "rgb(88,166,255) junk", "rgb(999,0,0)", "rgb(88,166 255)", "rgb(88;166;255)", "rgb(88,166)", "not-a-colour", "red", "var(--accent)", ""]) {
		assert.equal(rgbaOf(bad, 0.22, "rgba(1, 2, 3, 0.22)"), "rgba(1, 2, 3, 0.22)", `${JSON.stringify(bad)} must fall back`);
	}
	for (const alpha of [Number.NaN, -0.1, 1.5]) {
		assert.equal(rgbaOf("#58a6ff", alpha, "rgba(1, 2, 3, 0.22)"), "rgba(1, 2, 3, 0.22)", `alpha ${alpha} must fall back`);
	}
});

test("both renderer scripts go through the scoped adapter rather than naming the tokens themselves", () => {
	assert.match(boardSource, /from "\.\/styles\/resolve-tokens\.js"/);
	assert.match(drawerSource, /from "\.\/styles\/resolve-tokens\.js"/);
	assert.doesNotMatch(boardSource, /resolveConcrete/);
	assert.doesNotMatch(drawerSource, /resolveConcrete/);
	assert.doesNotMatch(adapterSource, /resolveConcrete/);
});

test("chart plugins and the minimap draw from one scope per chart or per paint", () => {
	// The chart's canvas is never in the document, so the plugins must draw from the scope
	// snapshotted from the attached holder at chart creation, not read the canvas themselves.
	assert.match(boardSource, /canvas\._studioTokens = scope/);
	assert.match(boardSource, /chart\.canvas\._studioTokens \?\? tokensFor\(chart\.canvas\)/);
	assert.match(boardSource, /const scope = tokensFor\(mapCanvas\)/);
	assert.equal(boardSource.match(/tokensFor\(chart\.canvas\)/g)?.length ?? 0, 2, "each plugin falls back to a scope only when no snapshot was stashed");
});

test("the board's muted chain puts the legacy variable first at every call site", () => {
	assert.equal(boardSource.match(/\["--muted", "--studio-color-text-muted"\]/g)?.length ?? 0, 3, "diagram, chart label and minimap note all keep the legacy muted");
});

test("a generic chart series is not the needs-answer role; only the question kind is", () => {
	// The needs-human role is read exactly once on the board (the minimap's question square);
	// the chart's fourth series hue stands as its recorded literal instead.
	assert.equal(boardSource.match(/--studio-color-needs-human/g)?.length ?? 0, 1);
	assert.ok(boardSource.includes('"#db61a2"'), "the generic series keeps its literal");
});

test("the renderer-only colours with no approved role stay as literals, recorded, not remapped", () => {
	// The predecessor arrow ink, the chart default ink (which is not --text), the purples in
	// the series palette and the minimap's code colour: outside the approved contract, so they stand.
	for (const literal of ["#94a3b8", "#c9d1d9", "#a371f7", "#d2a8ff"]) {
		assert.ok(boardSource.includes(`"${literal}"`), `board.js keeps ${literal}`);
	}
});

test("the terminal uses the host-scoped font role without changing its stack during extraction", () => {
	assert.match(boardCss, /#termHost\s*\{\s*--studio-font-mono:\s*ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;/);
	assert.ok(drawerSource.includes('"ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"'), "the terminal's own stack stands as the fallback");
	assert.match(drawerSource, /tokensFor\(host\)\.font\(\["--studio-font-mono"\]/);
});

test("runtime geometry is not a token: the zoom, the drawer height and the chart size stand", () => {
	assert.match(boardSource, /setProperty\("--zoom",/);
	assert.match(boardSource, /const CHART_WIDTH = 400/);
	assert.match(boardSource, /const MAP_W = 208/);
	assert.match(drawerSource, /fontSize: 13/);
});
