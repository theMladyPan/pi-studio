import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const BOARD = new URL("../public/client/board.js", import.meta.url);
const WELCOME = new URL("../public/welcome.js", import.meta.url);
const WELCOME_HTML = new URL("../public/welcome.html", import.meta.url);
const SETTINGS_TREE = new URL("../public/client/settings-tree.js", import.meta.url);
const CHECK = new URL("../bin/check.mjs", import.meta.url);
const CHECK_IMPORTS = new URL("../bin/check-imports.mjs", import.meta.url);
const SMOKE = new URL("../bin/smoke.mjs", import.meta.url);

/**
 * The settings-tree contract, without a browser or a daemon.
 *
 * `public/client/settings-tree.js` owns two flat behaviours shared by the board
 * and the crossroads shelf: the dotted path a nested group is remembered by, and
 * the request body a field's own `write` template asks for. The path is one dot
 * join, top first; the body splits the control's value at the first separator
 * only, so a model id that holds slashes of its own keeps its tail in `@rest`,
 * and `@value` is the control's value as it is. Nothing here knows a route, a
 * method, a collapse default or a label: those stay with the caller.
 */

const { groupPath, settingsWriteBody } = (await import(SETTINGS_TREE.href)) as {
	groupPath: (parentPath: string, id: string) => string;
	settingsWriteBody: (field: Record<string, unknown>, value: unknown) => Record<string, unknown>;
};

test("groupPath joins one dot per nesting level, top first", () => {
	assert.equal(groupPath("", "thread"), "thread", "a top group is its own id");
	assert.equal(groupPath("thread", "model"), "thread.model", "a child adds one dot");
	assert.equal(groupPath("thread.model", "picker"), "thread.model.picker", "a grandchild adds one more");
	// The same walk the recursion performs at any depth: each level appends its own id.
	assert.equal(groupPath(groupPath(groupPath("", "a"), "b"), "c"), "a.b.c");
});

test("the model leaf splits at the first slash only", () => {
	const field = { split: "/", write: { body: { provider: "@head", model: "@rest" } } };
	assert.deepEqual(settingsWriteBody(field, "klotilda/deepseek-ai/DeepSeek-V4.1-Flash-1017"), {
		provider: "klotilda",
		model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
	});
});

test("a one-key body carries the control value as it is", () => {
	const field = { write: { body: { level: "@value" } } };
	assert.deepEqual(settingsWriteBody(field, "high"), { level: "high" });
	assert.deepEqual(settingsWriteBody(field, true), { level: true });
	assert.deepEqual(settingsWriteBody(field, false), { level: false });
	assert.deepEqual(settingsWriteBody(field, 0), { level: 0 });
});

test("a value with no separator gives the whole text to @head and nothing to @rest", () => {
	const field = { split: "/", write: { body: { provider: "@head", model: "@rest" } } };
	assert.deepEqual(settingsWriteBody(field, "klotilda"), { provider: "klotilda", model: "" });
	assert.deepEqual(settingsWriteBody(field, ""), { provider: "", model: "" });
	assert.deepEqual(settingsWriteBody(field, null), { provider: "", model: "" });
	assert.deepEqual(settingsWriteBody(field, undefined), { provider: "", model: "" });
});

test("a custom separator is honoured, and a missing one defaults to a slash", () => {
	const colon = { split: ":", write: { body: { first: "@head", rest: "@rest" } } };
	assert.deepEqual(settingsWriteBody(colon, "a:b:c"), { first: "a", rest: "b:c" });
	const multi = { split: "::", write: { body: { first: "@head", rest: "@rest" } } };
	assert.deepEqual(settingsWriteBody(multi, "a::b::c"), { first: "a", rest: "b::c" });
	const slash = { write: { body: { first: "@head", rest: "@rest" } } };
	assert.deepEqual(settingsWriteBody(slash, "a/b"), { first: "a", rest: "b" });
});

test("a literal slot passes through unchanged", () => {
	const field = { write: { body: { name: "roles/scout.md", text: "@value" } } };
	assert.deepEqual(settingsWriteBody(field, "hello"), { name: "roles/scout.md", text: "hello" });
});

test("a field with no write body answers with an empty body", () => {
	assert.deepEqual(settingsWriteBody({}, "x"), {});
	assert.deepEqual(settingsWriteBody({ write: {} }, "x"), {});
	assert.deepEqual(settingsWriteBody({ write: { body: {} } }, "x"), {});
});

test("the shared helper fetches nothing and names no route, so it cannot become a fetch policy", () => {
	const source = readFileSync(SETTINGS_TREE, "utf8");
	assert.ok(!source.includes("fetch("), "the helper builds a body; it makes no request of its own");
	assert.ok(!source.includes("workspace="), "no query rides on the helper");
	assert.ok(!source.includes("Content-Type"), "no header rides on the helper");
});

test("both surfaces wire the shared helper and keep their own traversal, render and save", () => {
	const board = readFileSync(BOARD, "utf8");
	const welcome = readFileSync(WELCOME, "utf8");
	assert.ok(board.includes('import { groupPath, settingsWriteBody } from "./settings-tree.js";'), "the board imports the shared helper");
	assert.ok(welcome.includes('import { groupPath, settingsWriteBody } from "./client/settings-tree.js";'), "the crossroads imports the shared helper");
	// No inline copy of either behaviour is left behind on either surface.
	for (const [name, source] of [
		["board", board],
		["crossroads", welcome],
	] as const) {
		assert.ok(!source.includes("parentPath ? `${parentPath}.${group.id}` : group.id"), `${name} keeps no inline dotted path`);
		assert.ok(!source.includes("const split = field.split ?? \"/\";"), `${name} keeps no inline split`);
		assert.ok(!source.includes("text.indexOf(split)"), `${name} keeps no inline first-separator read`);
	}
	// The recursion and its path argument are unchanged: only the one join moved.
	assert.ok(board.includes("function renderGroup(group, parentPath)"), "the board still recurses by group");
	assert.ok(board.includes("const path = groupPath(parentPath, group.id);"), "the board joins the path in one place");
	assert.ok(board.includes("renderGroup(child, path)"), "the board still walks its children by the joined path");
	assert.ok(welcome.includes("function walkGroup(group, depth, parentPath, collapseMap)"), "the crossroads still walks by group with depth and collapse map");
	assert.ok(welcome.includes("const path = groupPath(parentPath, group.id);"), "the crossroads joins the path in one place");
	assert.ok(welcome.includes("walkGroup(child, depth + 1, path, collapseMap)"), "the crossroads still walks its children by the joined path");
	// Collapse defaults, keys and polarity stay with the caller.
	assert.ok(board.includes("fold.open = foldOpen(path, group);"), "the board still opens by its remembered fold, else the document default");
	assert.ok(board.includes("fold.addEventListener(\"toggle\", () => foldRemember(path, fold.open));"), "the board still remembers its fold by path");
	assert.ok(welcome.includes("const collapsed = path in collapseMap ? Boolean(collapseMap[path]) : Boolean(group.collapsed);"), "the crossroads still reads its collapse map by path");
	assert.ok(welcome.includes("details.open = !collapsed;"), "the crossroads still opens against the collapsed flag");
	assert.ok(welcome.includes("writeCollapse(path, !details.open);"), "the crossroads still remembers its fold by path");
	// The write itself stays with the caller: route, method, auth and feedback.
	assert.ok(board.includes("async function writeLeaf(field, value)"), "the board still writes one leaf");
	assert.ok(board.includes("const body = settingsWriteBody(field, value);"), "the board builds its body through the shared helper");
	assert.ok(board.includes("const response = await fetch(`${write.route}?${auth}`, {"), "the board still posts to the field route with its workspace auth");
	assert.ok(board.includes("method: \"POST\""), "the board still posts");
	assert.ok(welcome.includes("const body = settingsWriteBody(field, value);"), "the crossroads builds its body through the shared helper");
	assert.ok(welcome.includes("const response = await fetch(route, {"), "the crossroads still writes through the field route");
	assert.ok(welcome.includes("const method = write.method || \"POST\";"), "the crossroads still honours the field method, default POST");
	// The crossroads keeps its save feedback and draft handling at the same call.
	assert.ok(welcome.includes("function commitWrite(entry, value, paint = () => {})"), "the crossroads still commits one field");
	assert.ok(welcome.includes("setSaved(\"saved\", `saved · ${field.label}`);"), "the crossroads still badges a save");
	assert.ok(welcome.includes("setSaved(\"error\", `not saved · ${field.label}`);"), "the crossroads still badges a refusal");
	// The crossroads is still one file and one IIFE: the import sits at the top and the body still runs inside it.
	assert.ok(welcome.startsWith('"use strict";'), "the crossroads still reads as one strict file");
	assert.ok(welcome.includes("(() => {"), "the crossroads still runs as one IIFE");
	assert.ok(welcome.trimEnd().endsWith("})();"), "the crossroads still ends its IIFE");
});

test("the crossroads loads as a module and the gate knows both files", () => {
	const html = readFileSync(WELCOME_HTML, "utf8");
	assert.ok(html.includes('<script type="module" src="/welcome.js"></script>'), "the crossroads script is a module");
	const check = readFileSync(CHECK, "utf8");
	assert.ok(check.includes('"public/client/settings-tree.js",'), "the syntax gate checks the shared module");
	assert.ok(check.includes('"public/welcome.js",'), "the syntax gate checks the crossroads entry");
	const checker = readFileSync(CHECK_IMPORTS, "utf8");
	assert.ok(checker.includes('join(publicDir, "welcome.js")'), "the import check knows the crossroads entry");
	const smoke = readFileSync(SMOKE, "utf8");
	assert.ok(smoke.includes('"/client/settings-tree.js"'), "the smoke fetches the shared module");
	assert.ok(smoke.includes('"/welcome.js"'), "the smoke fetches the crossroads entry");
});
