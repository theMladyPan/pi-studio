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

test("Git Graph token aliases keep every current computed value, and the diverging values and lane colors stay untouched", () => {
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

	// Values whose approved token differs: remapping them would change what is drawn, so each stays a literal.
	for (const kept of [
		"--accent-dim: #1f6feb",
		'--mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;',
		"--shadow: 0 8px 24px #010409bb;",
	]) {
		assert.ok(gitgraphCss.includes(kept), `diverging value stays literal: ${kept}`);
	}
	assert.ok(!gitgraphCss.includes("var(--studio-font-mono"), "the mono stack keeps its current order");
	assert.ok(!gitgraphCss.includes("var(--studio-shadow"), "the shadow keeps its current alpha");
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

test("Unlock consumes only the roles it exactly matches, keeping its green submit and other divergences local", () => {
	const tokens = unlockHtml.indexOf('href="/client/styles/tokens.css"');
	const inline = unlockHtml.indexOf("<style>");
	assert.ok(tokens >= 0, "the shared tokens are linked");
	assert.ok(tokens < inline, "the inline palette still loads last, so every current value still wins");

	// Exact matches: the system UI stack and the control/panel radii resolve through the shared roles,
	// each with its current literal as the fallback, so the computed values move only if the approved
	// contract itself moves.
	assert.ok(unlockHtml.includes('font: 16px/1.5 var(--studio-font-ui, system-ui, -apple-system, "Segoe UI", sans-serif);'), "the body text uses the shared UI stack at its current 16px size");
	assert.ok(unlockHtml.includes("border-radius: var(--studio-radius-panel, 10px);"), "the panel corner uses the shared panel radius");
	assert.ok(unlockHtml.includes("border-radius: var(--studio-radius-control, 6px);"), "the control corners use the shared control radius");
	const input = unlockHtml.match(/input \{[^}]*\}/)?.[0] ?? "";
	const button = unlockHtml.match(/button \{[^}]*\}/)?.[0] ?? "";
	assert.ok(input.includes("var(--studio-radius-control, 6px)"), "the password field uses the shared control radius");
	assert.ok(button.includes("var(--studio-radius-control, 6px)"), "the submit uses the shared control radius");
	assert.match(input, /font-size:\s*16px;/, "the password field keeps its 16px size");

	// Divergences: the green submit and every other sign-in value whose approved role differs stays a local
	// literal in this extraction phase, so the password prompt paints exactly as before.
	assert.ok(button.includes("background: #2f6f4f"), "the submit keeps its green fill in the extraction phase");
	assert.ok(button.includes("color: #fff"), "the submit keeps its white text in the extraction phase");
	assert.ok(!button.includes("#58a6ff") && !button.includes("--studio-color-accent"), "the approved blue submit is not smuggled into extraction");
	for (const kept of ["background: #111418", "color: #e8eaed", "border: 1px solid #2b3038", "background: #171b21", "background: #0d1013", "border: 1px solid #3a4048", "color: #ffb86b"]) {
		assert.ok(unlockHtml.includes(kept), `diverging sign-in value stays local: ${kept}`);
	}
	assert.ok(!unlockHtml.includes("--studio-color-"), "no color role is consumed while the sign-in palette diverges");
	assert.ok(!unlockHtml.includes("studio-control") && !unlockHtml.includes("studio-panel"), "no opt-in primitive classes change parity");

	// When the foundation sheet is staged, its roles carry exactly the fallback values above.
	const sharedPath = join(root, "public/client/styles/tokens.css");
	if (existsSync(sharedPath)) {
		const shared = readFileSync(sharedPath, "utf8");
		assert.ok(shared.includes('--studio-font-ui: system-ui, -apple-system, "Segoe UI", sans-serif;'), "the shared UI stack is the fallback stack");
		assert.ok(shared.includes("--studio-radius-control: 6px;"), "the shared control radius is the fallback radius");
		assert.ok(shared.includes("--studio-radius-panel: 10px;"), "the shared panel radius is the fallback radius");
	}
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
