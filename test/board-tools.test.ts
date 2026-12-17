import assert from "node:assert/strict";
import { test } from "node:test";
import { boardTools, readBoardResponse, runBoardTool, validBoardToolArguments } from "../bridge/board-tools.mjs";
import type { BoardToolName } from "../bridge/board-tools.mjs";

const tools = boardTools();
function tool(name: BoardToolName) {
	const found = tools.find((one) => one.name === name);
	assert.ok(found);
	return found;
}

const cases = [
	["board_note", "/card/note", ["markdown"], ["markdown", "title", "key", "size", "after"], { markdown: "body" }, { markdown: 1 }],
	["board_html", "/card/html", [], ["html", "path", "title", "key", "size", "after"], { path: "preview.html" }, { size: "oversize" }],
	["board_ask", "/card/ask", [], ["question", "options", "questions", "title", "allowFreeText", "multiple"], { questions: [{ question: "Proceed?", options: ["Yes", "No"] }] }, { questions: [{ question: "Proceed?", options: [false] }] }],
	["board_thread", "/thread/spawn", ["title", "task"], ["title", "task", "role", "after", "harness", "provider", "model", "thinking", "timeoutSeconds", "maxTurns", "maxCostUsd"], { title: "Child", task: "Test", harness: "agy" }, { title: "Child", task: "Test", harness: "other" }],
	["board_skill", "/skill", ["name"], ["name"], { name: "chart" }, { name: "other" }],
	["board_close", "/close", ["card"], ["card"], { card: "plan" }, {}],
	["board_collect", "/thread/collect", [], ["childId", "force"], {}, { unexpected: true }],
	["board_wait", "/thread/wait", ["threadId"], ["threadId", "timeoutSeconds"], { threadId: "child" }, { threadId: "child", timeoutSeconds: "30" }],
	["report_status", "/thread/status", ["status"], ["status", "note"], { status: "writing" }, { status: "done" }],
	["get_board_status", "/thread/board-status", [], ["linkOffset"], { linkOffset: 0 }, { linkOffset: -1 }],
] as const;

test("all ten tools have JSON Schemas and fixed board routes", () => {
	assert.deepEqual(tools.map((one) => one.name), cases.map(([name]) => name));
	for (const [name, path, required, fields, valid, invalid] of cases) {
		const definition = tool(name);
		const schema = definition.inputSchema;
		assert.equal(definition.route, path);
		assert.equal(schema.type, "object");
		assert.deepEqual(schema.required ?? [], required);
		assert.deepEqual(Object.keys(schema.properties), fields);
		assert.deepEqual(JSON.parse(JSON.stringify(schema)), schema);
		assert.equal(validBoardToolArguments(definition, valid), true, name);
		assert.equal(validBoardToolArguments(definition, invalid), false, name);
	}
	assert.deepEqual(tool("board_thread").inputSchema.properties.harness.anyOf?.map((one) => one.const), ["pi", "agy"]);
});

test("board_thread preserves each explicitly supplied override", async () => {
	const base = { title: "Child", task: "Run the check" };
	for (const overrides of [
		{ harness: "agy", thinking: "off" }, { provider: "example" }, { model: "local-test" },
		{ harness: "pi", provider: "example", model: "local-test", thinking: "high" }, { provider: "" },
	]) {
		const args = { ...base, ...overrides };
		const { isError } = await runBoardTool(tool("board_thread"), args, async (path, body) => {
			assert.equal(path, "/thread/spawn");
			assert.deepEqual(body, args);
			return { cardId: "child" };
		});
		assert.equal(isError, undefined);
	}
});

test("card descriptions include verbosity and OFF rules only for note and HTML", () => {
	const off = ["showCodeFragments", "showMathFormulas", "showCharts", "showReferences", "unknown"];
	for (const [verbosity, rule] of [["quiet", /only when the human asked/], ["normal", /artifacts worth revisiting or keeping visible; answer in the thread/]]) {
		for (const definition of boardTools({ verbosity: String(verbosity), off })) {
			if (definition.name !== "board_note" && definition.name !== "board_html") {
				assert.equal(definition.description, tool(definition.name).description);
				continue;
			}
			assert.match(definition.description, rule as RegExp);
			assert.match(definition.description, /Off for this board, say it in words instead: code fragments, math formulas, charts and tables of numbers, references\. A human asking for one of those by name outranks this\.$/);
		}
	}
	assert.match(tool("board_note").description, /One-shot answers belong in the thread/);
	assert.doesNotMatch(tool("board_note").description, /This board is on|Off for this board|board_source|\/card\/reveal|three-line answer/);
});

test("board tool receipts keep Pi's text and details", async () => {
	const samples: [BoardToolName, Record<string, unknown>, unknown, string, unknown?][] = [
		["board_note", { title: "Plan", key: "ignored" }, { cardId: "note-id", card: { key: "plan" }, updated: true, report: "Chart needs labels." }, "Revised board note: Plan (key [[plan]]). Chart needs labels.", { cardId: "note-id" }],
		["board_html", { key: "preview" }, { cardId: "html-id" }, "Added board html (key [[preview]]).", { cardId: "html-id" }],
		["board_ask", { question: "Pick?" }, { cardId: "ask-id", answer: "One", answers: ["One", "Two"] }, "The human chose: One, Two", { cardId: "ask-id", answer: "One", answers: ["One", "Two"] }],
		["board_ask", { questions: [{ question: "One?" }, { question: "Two?" }] }, { answers: ["A", "B"] }, "The human answered all 2 questions: 1) A · 2) B"],
		["board_thread", {}, { cardId: "child", status: "stopped", breached: { timeout: true }, usage: { cost: 0.1, turns: 2 } }, "Child child stopped — $0.10, 2 turns (timed out)\n\n(the child said nothing)"],
		["board_skill", { name: "chart" }, { text: "Grammar" }, "Grammar"],
		["board_close", { card: "plan" }, { closed: "real-id" }, "Closed plan.", { cardId: "real-id" }],
		["board_collect", {}, { removed: [{ title: "Child", discardedChanges: 3, warning: "branch kept" }], kept: [{ id: "pending", reason: "still running" }] }, "Freed 1 of this thread's children: Child.\nKept pending [pending]: still running.\nDiscarded 3 uncommitted change(s) in Child.\nCleanup incomplete for Child: branch kept"],
		["board_wait", {}, { threadId: "child", status: "timeout", timedOut: true, waitedMs: 2001 }, "Thread child timeout — waited 2s. It is still running; wait again, alert the human, or take the safe route."],
		["report_status", {}, { status: "reading", note: "Checking tests" }, "Reported reading — Checking tests."],
		["get_board_status", {}, { threads: [{ threadId: "123456789", status: "reading", title: "Worker", note: "Check\nfiles" }], links: "Links", nextLinkOffset: 50 }, "The board's phases:\n- 12345678 — Worker (reading) (default) — Check files\n\nLinks\n\nMore board links: call get_board_status with linkOffset: 50."],
	];
	for (const [name, args, response, text, details] of samples) {
		const actual = await runBoardTool(tool(name), args, async () => response);
		assert.deepEqual(actual.result.content, [{ type: "text", text }], name);
		assert.equal(actual.isError, undefined);
		if (details) assert.deepEqual(actual.result.details, details);
	}
	const cancelled = await runBoardTool(tool("board_ask"), { question: "Proceed?" }, (path) => readBoardResponse(path, new Response("expired", { status: 409 })));
	assert.deepEqual(cancelled, { result: { content: [{ type: "text", text: "Nobody answered that question in time. Decide sensibly and say what you assumed." }] }, isError: true });
});
