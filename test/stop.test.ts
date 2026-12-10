import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { onStop } from "../server/routes/board/lifecycle.ts";
import { MAX_BODY_BYTES } from "../server/limits.ts";

/**
 * POST /stop body handling, in memory only: the handler is called with a fake request, response and
 * board, so no daemon is started and no live request is sent. A body readJson refuses (malformed,
 * oversized, or a literal `null`) must end there — one error response, no abort — while an explicit
 * empty or object body still stops all runs or the named run.
 */

function rawRequest(raw: string | Buffer): any {
	const data = typeof raw === "string" ? Buffer.from(raw) : raw;
	const req: any = Readable.from([data]);
	req.method = "POST";
	return req;
}

/** A response that counts its writes and mirrors Node's headersSent on the first head. */
function fakeRes() {
	const res: any = {
		status: 0,
		body: "",
		headersSent: false,
		writeCount: 0,
		endCount: 0,
		writeHead(status: number) {
			res.writeCount += 1;
			res.status = status;
			res.headersSent = true;
		},
		end(body?: string) {
			res.endCount += 1;
			res.body = body ?? "";
		},
	};
	return res;
}

function boardWithRunning(ids: string[]) {
	const board: any = { threads: new Map(), cards: new Map(), children: new Map() };
	const writtenById = new Map<string, string[]>();
	for (const id of ids) {
		board.threads.set(id, { id, status: "running", abortWanted: false });
		const lines: string[] = [];
		writtenById.set(id, lines);
		board.children.set(id, {
			stdin: {
				write(line: string) {
					lines.push(line);
				},
			},
		});
	}
	return { board, writtenById };
}

test("a malformed body is answered 400 once and aborts nothing", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1"]);
	const res = fakeRes();
	await onStop(rawRequest("{not json"), res, board);
	assert.equal(res.status, 400, res.body);
	assert.equal(res.writeCount, 1, "exactly one response");
	assert.equal(res.endCount, 1, "exactly one response body");
	assert.equal(board.threads.get("thread-1").abortWanted, false, "no run was asked to stop");
	assert.deepEqual(writtenById.get("thread-1"), [], "no abort was written");
});

test("an oversized body is answered 413 once and aborts nothing", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1"]);
	const res = fakeRes();
	await onStop(rawRequest(Buffer.alloc(MAX_BODY_BYTES + 1, "a")), res, board);
	assert.equal(res.status, 413, res.body);
	assert.equal(res.writeCount, 1, "exactly one response");
	assert.equal(res.endCount, 1, "exactly one response body");
	assert.equal(board.threads.get("thread-1").abortWanted, false, "no run was asked to stop");
	assert.deepEqual(writtenById.get("thread-1"), [], "no abort was written");
});

test("a literal null body is answered 400 once and aborts nothing", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1"]);
	const res = fakeRes();
	await onStop(rawRequest("null"), res, board);
	assert.equal(res.status, 400, res.body);
	assert.equal(res.writeCount, 1, "exactly one response");
	assert.equal(res.endCount, 1, "exactly one response body");
	assert.equal(board.threads.get("thread-1").abortWanted, false, "no run was asked to stop");
	assert.deepEqual(writtenById.get("thread-1"), [], "no abort was written");
});

test("an empty body still stops every running thread", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1", "thread-2"]);
	const res = fakeRes();
	await onStop(rawRequest(""), res, board);
	assert.equal(res.status, 200, res.body);
	assert.equal(res.writeCount, 1, "exactly one response");
	assert.deepEqual(JSON.parse(res.body), { stopped: ["thread-1", "thread-2"] });
	for (const id of ["thread-1", "thread-2"]) {
		assert.equal(board.threads.get(id).abortWanted, true);
		assert.equal(writtenById.get(id)?.length, 1);
		assert.equal(JSON.parse(writtenById.get(id)![0]).type, "abort");
	}
});

test("an empty object body still stops every running thread", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1"]);
	const res = fakeRes();
	await onStop(rawRequest("{}"), res, board);
	assert.equal(res.status, 200, res.body);
	assert.deepEqual(JSON.parse(res.body), { stopped: ["thread-1"] });
	assert.equal(board.threads.get("thread-1").abortWanted, true);
	assert.equal(writtenById.get("thread-1")?.length, 1);
});

test("a cardId body still stops only the named running thread", async () => {
	const { board, writtenById } = boardWithRunning(["thread-1", "thread-2"]);
	const res = fakeRes();
	await onStop(rawRequest(JSON.stringify({ cardId: "thread-1" })), res, board);
	assert.equal(res.status, 200, res.body);
	assert.deepEqual(JSON.parse(res.body), { stopped: ["thread-1"] });
	assert.equal(board.threads.get("thread-1").abortWanted, true);
	assert.equal(writtenById.get("thread-1")?.length, 1);
	assert.equal(board.threads.get("thread-2").abortWanted, false);
	assert.deepEqual(writtenById.get("thread-2"), []);
});


test("thread-only Stop refuses a missing or stale target without falling back to other runs", async () => {
	const { writtenById, board } = boardWithRunning(["thread-1", "thread-2"]);
	for (const cardId of [undefined, "", "old-thread"]) {
		const res = fakeRes();
		await onStop(rawRequest(JSON.stringify({ cardId, threadOnly: true })), res, board);
		assert.equal(res.status, 409, res.body);
	}
	assert.deepEqual([...writtenById.values()], [[], []]);
	const res = fakeRes();
	await onStop(rawRequest(JSON.stringify({ cardId: "thread-2", threadOnly: true })), res, board);
	assert.equal(res.status, 200, res.body);
	assert.deepEqual(JSON.parse(res.body), { stopped: ["thread-2"] });
	assert.equal(writtenById.get("thread-1")?.length, 0);
	assert.equal(writtenById.get("thread-2")?.length, 1);
});
