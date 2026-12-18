import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bootDaemon } from "../test-support/daemon.ts";
import { removeTree } from "../test-support/temp.ts";
import { fileURLToPath } from "node:url";

/**
 * Packet 1 foundations: the shared token sheet and its opt-in primitives, and the route that
 * serves them. Nothing here restyles a consumer — no app page links these sheets yet — so the
 * assertions are about the contract itself: the approved names and values, the shared icon
 * faces at the same-origin paths the daemon already serves, the absence of blanket rules in
 * tokens.css, the opt-in-only selectors in primitives.css, and a signed-out GET that proves
 * both sheets and both fonts are reachable from a browser with no session.
 */
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const tokensUrl = new URL("../public/client/styles/tokens.css", import.meta.url);
const primitivesUrl = new URL("../public/client/styles/primitives.css", import.meta.url);
const tokens = (() => {
	try {
		return readFileSync(tokensUrl, "utf8");
	} catch {
		return "";
	}
})();
const primitives = (() => {
	try {
		return readFileSync(primitivesUrl, "utf8");
	} catch {
		return "";
	}
})();

function stripComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Every custom property declared inside `:root`, as a name -> trimmed value map. */
function rootVars(css: string): Map<string, string> {
	const body = stripComments(css).match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
	const vars = new Map<string, string>();
	for (const match of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) vars.set(`--${match[1]}`, match[2].trim());
	return vars;
}

/** Every selector that opens a rule, comments and declaration bodies aside. */
function selectors(css: string): string[] {
	const clean = stripComments(css);
	return [...clean.matchAll(/([^{}\n]+?)\s*\{/g)].map((match) => match[1].trim()).filter(Boolean);
}

const EXPECTED_TOKENS: Record<string, string> = {
	"--studio-color-page": "#0d1117",
	"--studio-color-panel": "#161b22",
	"--studio-color-raised": "#1c2128",
	"--studio-color-inset": "#090d13",
	"--studio-color-surface-hover": "#21262d",
	"--studio-color-scrim": "rgb(1 4 9 / .66)",
	"--studio-color-canvas-dot": "#1a212e",
	"--studio-color-header-bg": "rgb(22 27 34 / .88)",
	"--studio-color-divider": "#30363d",
	"--studio-color-divider-emphasis": "#3d444d",
	"--studio-color-control-border": "#657285",
	"--studio-color-text": "#e6edf3",
	"--studio-color-text-muted": "#9da6b1",
	"--studio-color-on-solid": "var(--studio-color-page)",
	"--studio-color-accent": "#58a6ff",
	"--studio-color-accent-strong": "#1f6feb",
	"--studio-color-on-accent-strong": "#ffffff",
	"--studio-color-success": "#3fb950",
	"--studio-color-warning": "#d29922",
	"--studio-color-danger-text": "#ff9189",
	"--studio-color-danger-strong": "#f85149",
	"--studio-color-needs-human": "#db61a2",
	"--studio-color-code-ink": "#d2a8ff",
	"--studio-color-code-accent": "#a371f7",
	"--studio-color-sticker-edge": "#fff9ec",
	"--studio-color-sticker-ink": "#192034",
	"--studio-color-sticker-test": "#a6e9cc",
	"--studio-color-sticker-merge": "#c9baff",
	"--studio-color-sticker-later": "#b6dbff",
	"--studio-color-sticker-review": "#b8e3f1",
	"--studio-color-sticker-star": "#ffde87",
	"--studio-color-sticker-blocked": "#ffbab0",
	"--studio-color-sticker-discuss": "#ffcce2",
	"--studio-color-sticker-docs": "#e0e9b0",
	"--studio-color-accent-subtle": "color-mix(in srgb, var(--studio-color-accent) 12%, transparent)",
	"--studio-color-warning-subtle": "color-mix(in srgb, var(--studio-color-warning) 12%, transparent)",
	"--studio-color-danger-subtle": "color-mix(in srgb, var(--studio-color-danger-strong) 12%, transparent)",
	"--studio-color-needs-human-subtle": "color-mix(in srgb, var(--studio-color-needs-human) 12%, transparent)",
	"--studio-border-width": "1px",
	"--studio-focus-width": "2px",
	"--studio-focus-offset": "2px",
	"--studio-disabled-opacity": ".45",
	"--studio-shadow-card": "0 8px 24px rgb(1 4 9 / .5)",
	"--studio-shadow-popover": "0 18px 40px rgb(0 0 0 / .55)",
	"--studio-shadow-status-running": "0 0 0 3px color-mix(in srgb, var(--studio-color-warning) 16%, transparent)",
	"--studio-z-canvas": "1",
	"--studio-z-header": "20",
	"--studio-z-drawer": "25",
	"--studio-z-minimap": "28",
	"--studio-z-fab": "30",
	"--studio-z-menu": "40",
	"--studio-z-tooltip": "50",
	"--studio-z-toast": "60",
	"--studio-z-modal": "80",
	"--studio-radius-small": "4px",
	"--studio-radius-control": "6px",
	"--studio-radius-panel": "10px",
	"--studio-radius-pill": "999px",
	"--studio-space-xs": "4px",
	"--studio-space-s": "8px",
	"--studio-space-m": "12px",
	"--studio-space-l": "16px",
	"--studio-space-xl": "24px",
	"--studio-type-label": "12px",
	"--studio-type-dense": "13px",
	"--studio-type-ui": "14px",
	"--studio-type-title": "16px",
	"--studio-leading-ui": "1.5",
	"--studio-leading-code": "1.45",
	"--studio-font-ui": 'system-ui, -apple-system, "Segoe UI", sans-serif',
	"--studio-font-mono": 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
};

test("tokens.css carries every approved token with its approved value", () => {
	assert.ok(tokens, "public/client/styles/tokens.css is missing");
	const vars = rootVars(tokens);
	for (const [name, value] of Object.entries(EXPECTED_TOKENS)) {
		assert.equal(vars.get(name), value, `${name} must be ${value}`);
	}
	assert.deepEqual([...vars.keys()].sort(), Object.keys(EXPECTED_TOKENS).sort(), "no extra or missing tokens");
	assert.match(stripComments(tokens), /:root\[data-theme="light"\]\s*\{[\s\S]*--studio-color-page:\s*#f5f8fb;/, "tokens.css centralizes light theme overrides");
});

test("tokens.css shares the codicon and seti faces at the same-origin paths already served", () => {
	const clean = stripComments(tokens);
	assert.match(clean, /@font-face\s*\{\s*font-family:\s*codicon;\s*font-display:\s*block;\s*src:\s*url\("\/explorer\/codicon\.ttf"\)\s*format\("truetype"\);\s*\}/, "the codicon face keeps its family, display and source");
	assert.match(clean, /@font-face\s*\{\s*font-family:\s*seti;\s*font-display:\s*block;\s*src:\s*url\("\/explorer\/seti\.woff"\)\s*format\("woff"\);\s*\}/, "the seti face keeps its family, display and source");
	const urls = [...clean.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((match) => match[1]);
	assert.deepEqual(urls.sort(), ["/explorer/codicon.ttf", "/explorer/seti.woff"], "every url in the sheet is a same-origin /explorer path");
	for (const url of urls) {
		assert.ok(url.startsWith("/explorer/"), `${url} is not a same-origin path`);
		assert.ok(existsSync(join(repo, "public", url.slice(1))), `${url} must be a file under public/ for the release to carry`);
	}
});

test("tokens.css has no blanket element rules", () => {
	for (const selector of selectors(tokens)) {
		assert.ok(
			selector === ":root" || selector === ':root[data-theme="light"]' || selector === "@font-face",
			`tokens.css must only hold :root, :root[data-theme="light"], and @font-face, saw: ${selector}`,
		);
	}
	assert.doesNotMatch(stripComments(tokens), /\.studio-|(?:^|\{\s*)\s*(?:\*|html|body|button|a|input|select|textarea)\b/, "no primitive or element selector may hide in the token sheet");
});

test("primitives.css is opt-in only and draws every value from the tokens", () => {
	assert.ok(primitives, "public/client/styles/primitives.css is missing");
	for (const selector of selectors(primitives)) {
		assert.doesNotMatch(selector, /:root|@font-face/, `primitives.css must not declare tokens or faces: ${selector}`);
		for (const part of selector.split(",").map((piece) => piece.trim())) {
			assert.match(part, /^\.studio-(control|panel|badge|focus|status-dot)\b/, `every selector must open with an opt-in class, saw: ${part}`);
		}
	}
	for (const name of ["studio-control", "studio-panel", "studio-badge", "studio-focus", "studio-status-dot"]) {
		assert.ok(primitives.includes(`.${name}`), `primitives.css must define .${name}`);
	}
	assert.doesNotMatch(stripComments(primitives), /#[0-9a-fA-F]{3,8}\b/, "primitives must not carry raw hex; every color comes from a token");
	assert.ok(!/\.codicon/.test(primitives), "the icon class stays with its consumer");
	// The recipes the plan names: control edge, panel elevation, shared ring.
	assert.ok(primitives.includes("var(--studio-color-control-border)"), "the control edge uses the visible field edge, not a decorative divider");
	assert.ok(primitives.includes("var(--studio-shadow-card)"), "the panel carries the card shadow");
	assert.ok(primitives.includes("var(--studio-color-accent)"), "the focus ring uses the action color");
	assert.ok(primitives.includes("var(--studio-disabled-opacity)"), "the disabled state uses the shared opacity");
	const hover = stripComments(primitives).match(/\.studio-control:hover[^{]*\{([\s\S]*?)\}/)?.[1] ?? "";
	assert.ok(hover, "the control hover rule must exist");
	assert.doesNotMatch(hover, /--studio-color-divider-emphasis/, "hover must not switch the field edge to the decorative divider");
	assert.doesNotMatch(hover, /border-color/, "hover must keep the strong field edge from the base rule");
});

test("the packaged tree copies public/client/styles with the rest of public/", () => {
	const build = readFileSync(join(repo, "bin/build-release.mjs"), "utf8");
	assert.match(build, /for \(const dir of \["public", "bridge", "prompts"\]\) cpSync\(join\(root, dir\), join\(out, dir\), \{ recursive: true \}\);/, "the release staging copies public recursively, so new sheets ship with no build change");
	assert.ok(existsSync(join(repo, "public/client/styles/tokens.css")));
	assert.ok(existsSync(join(repo, "public/client/styles/primitives.css")));
});

async function boot() {
	const state = mkdtempSync(join(tmpdir(), "pi-studio-visual-tokens-"));
	return { ...await bootDaemon({ repo, state }), state };
}

test("the daemon serves both sheets and both fonts with no session", async () => {
	const daemon = await boot();
	try {
		for (const path of ["/client/styles/tokens.css", "/client/styles/primitives.css"]) {
			const res = await fetch(daemon.base + path);
			assert.equal(res.status, 200, `${path} must be served without a token or cookie`);
			assert.match(res.headers.get("content-type") ?? "", /text\/css/, `${path} must be CSS`);
			const body = await res.text();
			assert.ok(body.includes("--studio-"), `${path} must carry the token names`);
		}
		for (const path of ["/explorer/codicon.ttf", "/explorer/seti.woff"]) {
			const res = await fetch(daemon.base + path);
			assert.equal(res.status, 200, `${path} must be served without a token or cookie`);
			const buffer = Buffer.from(await res.arrayBuffer());
			assert.ok(buffer.length > 0, `${path} must not be empty`);
		}
	} finally {
		daemon.child.kill();
		await removeTree(daemon.state);
	}
});
