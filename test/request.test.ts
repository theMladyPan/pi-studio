import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const BOARD = new URL("../public/client/board.js", import.meta.url);
const REQUEST = new URL("../public/client/request.js", import.meta.url);

/**
 * The board's checked response, without a browser or a daemon.
 *
 * `public/client/request.js` owns one behaviour only: a refusal throws its body cut to 80
 * characters, or the status text when the body is empty, and a good reply is handed back
 * untouched. The fakes are the platform's own `Response`, so `ok`, `statusText` and the
 * one-time body read are the browser's meanings, not a hand-rolled stand-in's. What is
 * left out on purpose is just as checked: the helper fetches nothing, and a refusal that
 * is spoken instead of thrown, cut to another length, or read back as text stays inline.
 */

const { checkResponse } = (await import(new URL("../public/client/request.js", import.meta.url).href)) as {
	checkResponse: (response: Response) => Promise<Response>;
};

test("a good reply answers as the same response, with its body still unread", async () => {
	const response = new Response(JSON.stringify({ workspaces: [] }), { status: 200, statusText: "OK" });
	const answered = await checkResponse(response);
	assert.equal(answered, response, "the good reply is the same object, not a copy");
	assert.equal(response.bodyUsed, false, "the check read nothing of a good reply");
	assert.deepEqual(await response.json(), { workspaces: [] }, "the body still reads as JSON after the check");
});

test("a refusal throws its body cut to 80 characters", async () => {
	const body = "the daemon said no, and then kept talking well past eighty characters to prove the cut";
	const response = new Response(body, { status: 500, statusText: "Server Broken" });
	await assert.rejects(
		() => checkResponse(response),
		(error: unknown) => {
			assert.ok(error instanceof Error, "a refusal throws an Error, not a string");
			assert.equal((error as Error).message, body.slice(0, 80), "the words stop at eighty characters");
			assert.equal((error as Error).message.length, 80);
			return true;
		},
	);
});

test("a short refusal throws its body whole", async () => {
	const response = new Response("no such board", { status: 404, statusText: "Not Found" });
	await assert.rejects(() => checkResponse(response), { name: "Error", message: "no such board" });
});

test("a refusal with an empty body throws the status text", async () => {
	const response = new Response("", { status: 503, statusText: "Service Unavailable" });
	await assert.rejects(() => checkResponse(response), { name: "Error", message: "Service Unavailable" });
});

test("a refusal with neither body nor status text still throws an Error", async () => {
	const response = new Response(null, { status: 500, statusText: "" });
	await assert.rejects(
		() => checkResponse(response),
		(error: unknown) => {
			assert.ok(error instanceof Error, "an empty refusal is still an Error");
			assert.equal((error as Error).message, "");
			return true;
		},
	);
});

test("the board checks its ordinary JSON replies through the shared helper, and only those", () => {
	const board = readFileSync(BOARD, "utf8");
	const cardDownload = readFileSync(new URL("../public/client/board/card-download.js", import.meta.url), "utf8");
	const combined = `${board}\n${cardDownload}`;
	assert.ok(board.includes('import { checkResponse } from "./request.js";'), "the board imports the shared check");
	assert.ok(!combined.includes("if (!response.ok) throw new Error((await response.text()).slice(0, 80) || response.statusText);"), "no inline copy of the shared throw is left");
	// Includes the model and quota reads and the two writes that only check for success.
	assert.equal(board.match(/await checkResponse\(response\);/g)?.length ?? 0, 23, "the ordinary replies all check the same way");

	// The near-misses keep their own words: a footer line instead of a throw, a trimmed
	// cut, another length, a body read back as text. Shared or not, their answers differ.
	for (const distinct of [
		"hintLine((await response.text()).slice(0, 80) || response.statusText, true, inst);",
		"if (!response.ok) throw new Error((await response.text()).trim().slice(0, 80) || response.statusText);",
		"if (!response.ok) throw new Error((await response.text()).slice(0, 120) || response.statusText);",
		"if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);",
		"if (!response.ok) throw new Error(await response.text());",
	]) {
		assert.ok(combined.includes(distinct), `the distinct refusal stays inline: ${distinct.slice(0, 40)}…`);
	}
});

test("the helper fetches nothing and names no credential, so it cannot become a fetch policy", () => {
	const source = readFileSync(REQUEST, "utf8");
	assert.ok(!source.includes("fetch("), "the helper checks a response; it makes no request of its own");
	assert.ok(!source.includes("credentials:"), "no credential rides on the check");
	assert.ok(!source.includes("workspace="), "no query rides on the check");
});
