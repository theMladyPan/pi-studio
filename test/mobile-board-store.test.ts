import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { createBoardStore } from "../public/client/mobile/board-store.js";

const origin = "http://studio.test";
const workspace = "board & two";
const scope = "workspace=board%20%26%20two";
const snapshot = (id: string) => ({
	type: "snapshot", cards: [{ id }], activity: [{ id: `${id}-activity` }], closed: [`${id}-closed`], meta: { folder: id },
});

function fixture(t: TestContext, fetch: typeof globalThis.fetch) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const streams: Stream[] = [];
	class Stream {
		closed = false;
		onopen?: () => void;
		onerror?: () => void;
		onmessage?: (event: { data: string }) => void;
		readonly url: string;
		constructor(url: string) { this.url = url; streams.push(this); }
		open() { this.onopen?.(); }
		close() { this.closed = true; }
		fail() { this.onerror?.(); }
		receive(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) }); }
	}
	const store = createBoardStore({ origin, workspace, fetch, EventSource: Stream, requestTimeout: 250 });
	t.after(() => store.stop());
	return { store, streams };
}

test("only a valid snapshot from the current SSE stream makes the mobile board fresh", async (t) => {
	const fetch = t.mock.fn<typeof globalThis.fetch>(async () => Response.json(snapshot("probe")));
	const { store, streams } = fixture(t, fetch);
	const projections: unknown[] = [];
	const unsubscribe = store.subscribe((board: ReturnType<typeof store.get>) => {
		projections.push([board.status, [...board.cards.keys()], [...board.activity.keys()], board.closed, board.meta]);
	});
	store.start();
	store.start();
	assert.equal(streams.length, 1);
	const [first] = streams;
	assert.equal(first.url, `/events?${scope}`);
	first.open();
	first.receive({ ...snapshot("bad"), cards: [{}] });
	first.receive({ type: "card", card: { id: "early" } });
	assert.equal(store.get().status, "loading");
	assert.equal(store.get().cards.size, 0);
	first.receive(snapshot("first"));
	first.receive({ type: "update", card: { id: "first", title: "Changed" } });
	first.receive({ type: "card", card: { id: "temporary" } });
	first.receive({ type: "remove", id: "temporary" });
	first.receive({ type: "stickers", id: "temporary", stickers: ["merge"] });
	first.receive({ type: "stickers", id: "first", stickers: ["star", "test"] });
	assert.deepEqual([...store.get().cards.values()], [{ id: "first", title: "Changed", stickers: ["star", "test"] }]);
	first.receive({ type: "stickers", id: "first", stickers: [] });
	assert.deepEqual(store.get().cards.get("first")?.stickers, []);
	first.fail();
	first.fail();
	assert.equal(first.closed, true);
	assert.equal(store.get().status, "stale");
	assert.deepEqual([...store.get().cards.keys()], ["first"]);
	assert.equal((await store.request("/message", { method: "POST", body: { text: "do not send" } })).outcome, "rejected");
	await setImmediate();
	assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [`/state?${scope}`]);
	assert.equal(store.get().status, "stale", "the signed-in probe cannot refresh the board");
	t.mock.timers.tick(500);
	assert.equal(streams.length, 2);
	const second = streams[1];
	second.open();
	second.receive({ type: "update", card: { id: "premature" } });
	first.receive(snapshot("obsolete"));
	assert.equal(store.get().status, "stale");
	assert.deepEqual([...store.get().cards.keys()], ["first"]);
	const beforeSnapshot = projections.length;
	second.receive(snapshot("second"));
	assert.deepEqual(projections.slice(beforeSnapshot), [["fresh", ["second"], ["second-activity"], ["second-closed"], { folder: "second" }]]);
	unsubscribe();
	second.receive({ type: "closed", closed: [] });
	assert.equal(projections.length, beforeSnapshot + 1);
	store.stop();
	store.stop();
	assert.equal(second.closed, true);
	assert.equal(store.get().status, "stale");
	second.receive(snapshot("after-stop"));
	assert.deepEqual([...store.get().cards.keys()], ["second"]);
});

test("a dispatched write is ambiguous on timeout or lost response and never gets replayed", async (t) => {
	const fetch = t.mock.fn<typeof globalThis.fetch>(async (url, init) => {
		if (String(url).startsWith("/state")) return Response.json(snapshot("probe"));
		const text = JSON.parse(String(init?.body)).text;
		if (text === "refused") return new Response("Choose a model", { status: 409 });
		if (text === "response lost") throw new TypeError("NetworkError");
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
		});
	});
	const { store, streams } = fixture(t, fetch);
	const send = (text: string, signal?: AbortSignal) => store.request("/message?token=wrong&workspace=wrong&scope=welcome", {
		method: "POST", body: { cardId: "thread", text }, signal,
	});
	store.start();
	streams[0].receive(snapshot("thread"));
	assert.deepEqual(await send("not dispatched", AbortSignal.abort()), { outcome: "cancelled", status: null, error: "Request cancelled." });
	assert.deepEqual(await send("refused"), { outcome: "rejected", status: 409, error: "Choose a model" });
	assert.equal((await send("response lost")).outcome, "unknown");
	const pending = send("timed out");
	t.mock.timers.tick(250);
	assert.equal((await pending).outcome, "unknown");
	const aborter = new AbortController();
	const aborted = send("aborted after dispatch", aborter.signal);
	aborter.abort();
	assert.equal((await aborted).outcome, "unknown");
	streams[0].fail();
	await setImmediate();
	t.mock.timers.tick(500);
	streams[1].receive(snapshot("thread"));
	t.mock.timers.tick(30_000);
	const calls = fetch.mock.calls.flatMap(({ arguments: [input, init] }) => {
		if (init?.method !== "POST") return [];
		const url = new URL(String(input));
		assert.equal(url.origin, origin);
		assert.equal(url.pathname, "/message");
		assert.deepEqual([...url.searchParams], [["workspace", workspace]]);
		assert.equal(init.credentials, "same-origin");
		assert.equal(init.redirect, "error");
		return [JSON.parse(String(init.body))];
	});
	assert.deepEqual(calls, ["refused", "response lost", "timed out", "aborted after dispatch"].map((text) => ({ cardId: "thread", text })));
});

test("Mobile sends file bytes only to the scoped drop route and only on a fresh board", async (t) => {
	const fetch = t.mock.fn<typeof globalThis.fetch>(async () => Response.json({ path: "/fixture/file.txt", name: "file.txt" }));
	const { store, streams } = fixture(t, fetch);
	const body = new File(["fixture bytes"], "file #1.txt", { type: "text/plain" });
	const drop = () => store.request("/drop?workspace=wrong&token=wrong", { method: "POST", query: { name: body.name }, body });
	store.start();
	assert.equal((await drop()).outcome, "rejected");
	assert.equal(fetch.mock.callCount(), 0);
	streams[0].receive(snapshot("thread"));
	assert.equal((await drop()).outcome, "ok");
	assert.equal((await store.request("/drop", { method: "POST", body: { text: "not a file" } })).outcome, "rejected");
	assert.equal(fetch.mock.callCount(), 1);
	const [input, init] = fetch.mock.calls[0].arguments;
	const url = new URL(String(input));
	assert.equal(url.origin + url.pathname, `${origin}/drop`);
	assert.deepEqual([...url.searchParams], [["workspace", workspace], ["name", body.name]]);
	assert.equal(init?.credentials, "same-origin");
	assert.equal(new Headers(init?.headers).get("content-type"), "application/octet-stream");
	assert.equal(init?.body, body);
});

for (const [status, error, expected] of [[403, "forbidden", "signed-out"], [409, "No such workspace.", "unavailable"]] as const) {
	test(`the mobile SSE recovery probe handles ${status} without starting another stream`, async (t) => {
		const fetch = t.mock.fn<typeof globalThis.fetch>(async () => new Response(error, {
			status, headers: status === 403 ? { "X-Pi-Studio-Unlock": "1" } : {},
		}));
		const { store, streams } = fixture(t, fetch);
		store.start();
		streams[0].fail();
		await setImmediate();
		assert.equal(store.get().status, expected);
		assert.equal(store.get().unlockOffered, status === 403);
		assert.equal(store.get().error, status === 409 ? error : "");
		t.mock.timers.tick(30_000);
		assert.equal(streams.length, 1);
		assert.equal(fetch.mock.callCount(), 1);
	});
}

test("stopping the mobile store aborts its probe and prevents recovery", async (t) => {
	let probeSignal: AbortSignal | null | undefined;
	const { store, streams } = fixture(t, async (_url, init) => {
		probeSignal = init?.signal;
		return new Promise((_resolve, reject) => probeSignal?.addEventListener("abort", () => reject(probeSignal?.reason)));
	});
	store.start();
	streams[0].fail();
	assert.ok(probeSignal);
	store.stop();
	assert.equal(probeSignal.aborted, true);
	await setImmediate();
	t.mock.timers.tick(30_000);
	assert.equal(streams.length, 1);
});
