import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

const gitgraphHtml = read("public/gitgraph.html");
const gitgraphCss = read("public/client/gitgraph/gitgraph.css");
const unlockHtml = read("public/unlock.html");

test("the Git Graph page loads the shared tokens before its own sheet, in the one head that serves framed and standalone", () => {
	const tokens = gitgraphHtml.indexOf('href="/client/styles/tokens.css"');
	const local = gitgraphHtml.indexOf('href="/client/gitgraph/gitgraph.css"');
	assert.ok(tokens >= 0, "the shared tokens are linked");
	assert.ok(local >= 0, "the local sheet is still linked");
	assert.ok(tokens < local, "the tokens load first so the local compatibility aliases win");
	assert.match(gitgraphHtml, /<head>[\s\S]*?\/client\/styles\/tokens\.css[\s\S]*?\/client\/gitgraph\/gitgraph\.css/, "both links sit in the document head, which is the same document whether framed in the drawer or opened as a tab");
	assert.ok(!gitgraphHtml.includes("https://"), "every stylesheet stays same-origin");
});

test("Git Graph uses shared chrome styles without changing configured lane colors", () => {
	for (const alias of [
		"--bg: var(--studio-color-page, #0d1117)",
		"--card: var(--studio-color-panel, #161b22)",
		"--card-head: var(--studio-color-raised, #1c2128)",
		"--border: var(--studio-color-divider, #30363d)",
		"--border-bright: var(--studio-color-divider-emphasis, #3d444d)",
		"--text: var(--studio-color-text, #e6edf3)",
		"--muted: var(--studio-color-text-muted, #9da6b1)",
		"--accent: var(--studio-color-accent, #58a6ff)",
		"--green: var(--studio-color-success, #3fb950)",
		"--amber: var(--studio-color-warning, #d29922)",
		"--red: var(--studio-color-danger-text, #ff9189)",
	]) {
		assert.ok(gitgraphCss.includes(alias), `compatibility alias keeps its current value: ${alias}`);
	}

	assert.match(gitgraphCss, /--mono: var\(--studio-font-mono\)/);
	assert.match(gitgraphCss, /--shadow: var\(--studio-shadow-popover\)/);
	assert.match(gitgraphCss, /border: var\(--studio-border-width\) solid var\(--studio-color-control-border\)/);
	// The Codicon face now arrives from the shared tokens sheet linked above, byte-identical to the removed
	// local declaration, so the local sheet keeps only the class and glyphs that size the icons.
	assert.ok(!gitgraphCss.includes("@font-face"), "no local icon face duplicates the shared tokens face");
	assert.ok(!gitgraphCss.includes("/explorer/codicon.ttf"), "no local icon source duplicates the shared tokens face");
	assert.ok(gitgraphCss.includes(".codicon { display: inline-block; font: 15px/1 codicon; }"), "the local Codicon class keeps its 15px size");
	for (const glyph of ["codicon-search", "codicon-history", "codicon-chevron-up", "codicon-chevron-down", "codicon-close", "codicon-target", "codicon-arrow-down", "codicon-arrow-up", "codicon-gear", "codicon-refresh"]) {
		assert.ok(gitgraphCss.includes(`.${glyph}::before`), `the ${glyph} glyph stays local`);
	}
	// When the foundation sheet is staged (the coordinator's integration candidate), it carries the identical face.
	const sharedPath = join(root, "public/client/styles/tokens.css");
	if (existsSync(sharedPath)) {
		const shared = readFileSync(sharedPath, "utf8");
		assert.ok(shared.includes('@font-face { font-family: codicon; font-display: block; src: url("/explorer/codicon.ttf") format("truetype"); }'), "the shared tokens carry the identical Codicon face");
	}
	// Standalone check: the local sheet is referenced only by gitgraph.html, so every framed and standalone
	// document loads the shared face first; the sheet needs no url() of its own.
	assert.ok(!/url\(/.test(gitgraphCss), "the local sheet reaches for no asset once the shared face is linked");

	// The sheet reads the lane, it never gives the lane a color of its own.
	assert.ok(!/--lane\s*:/.test(gitgraphCss), "no --lane definition, only the configured reads");
	const host = read("public/client/gitgraph/host.js");
	assert.ok(host.includes("config.graphColors"), "lane strokes come from the server configuration");
	assert.ok(host.includes('setProperty("--lane"'), "each row sets its lane from that configuration");
	assert.ok(!gitgraphCss.includes("studio-control") && !gitgraphCss.includes("studio-panel"), "no opt-in primitive classes change parity");
});

test("Unlock uses the shared panel, field and blue action while retaining the 16px input", () => {
	const tokens = unlockHtml.indexOf('href="/client/styles/tokens.css"');
	const primitives = unlockHtml.indexOf('href="/client/styles/primitives.css"');
	assert.ok(tokens >= 0 && tokens < primitives && primitives < unlockHtml.indexOf("<style>"));
	assert.match(unlockHtml, /<main class="studio-panel">/);
	assert.match(unlockHtml, /<input class="studio-control"[^>]+type="password"/);
	assert.match(unlockHtml, /input \{[^}]*font-size:\s*16px;/);
	assert.match(unlockHtml, /button \{[^}]*background: var\(--studio-color-accent\); color: var\(--studio-color-on-solid\)/);
});

test("the shared stylesheet URL is reachable signed-out and allowed by both document policies", () => {
	const main = read("server/main.ts");
	assert.ok(main.includes("/^\\/client\\/[a-z0-9/_-]+\\.css$/"), "one /client CSS rule serves every first-party sheet");
	assert.ok(new RegExp("^/client/[a-z0-9/_-]+\\.css$").test("/client/styles/tokens.css"), "the tokens URL matches that rule");
	const getGuard = main.indexOf('if (req.method === "GET")');
	const cssRule = main.indexOf("/^\\/client\\/[a-z0-9/_-]+\\.css$/");
	const callerGate = main.indexOf("const caller = callerFor", getGuard);
	assert.ok(getGuard >= 0 && cssRule > getGuard && callerGate > cssRule, "the rule runs before the caller gate, so a signed-out browser can fetch the sheet");

	const gitgraphRoute = read("server/routes/gitgraph.ts");
	for (const rule of ["default-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self'"]) {
		assert.ok(gitgraphRoute.includes(rule), `the Git Graph policy needs no change for ${rule}`);
	}
	assert.ok(main.includes('serveStatic(res, "unlock.html"'), "the unlock page is served by the same gate-free static rule");
	assert.ok(main.includes('"Content-Security-Policy": "frame-ancestors \'none\'"'), "the unlock policy sets no style-src, so the linked sheet is allowed");
});
