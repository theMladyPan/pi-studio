import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootDaemon } from "../test-support/daemon.ts";
import { removeTree } from "../test-support/temp.ts";

// The gate hashes the daemon entrypoint even though the fixture spawns it.
// import "../server.ts";
const repo = fileURLToPath(new URL("../", import.meta.url));

test("logout closes only the revoked session's existing board streams", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-studio-mobile-logout-"));
	const home = join(dir, "home");
	const folder = join(dir, "workspace");
	const streams = new AbortController();
	let daemon: Awaited<ReturnType<typeof bootDaemon>> | undefined;
	t.after(async () => {
		streams.abort();
		try {
			if (daemon && daemon.child.exitCode === null && daemon.child.signalCode === null) {
				const stopped = once(daemon.child, "exit", { signal: AbortSignal.timeout(5_000) });
				daemon.child.kill();
				await stopped;
			}
		} finally {
			await removeTree(dir);
		}
	});
	await Promise.all([mkdir(home), mkdir(folder)]);
	daemon = await bootDaemon({ repo, state: join(dir, "state"), env: {
		HOME: home, TMPDIR: dir, XDG_CONFIG_HOME: join(home, ".config"), PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_TLS: "0",
	} });
	const { base, token } = daemon;
	const get = (path: string, init?: RequestInit) => fetch(base + path, { signal: AbortSignal.timeout(5_000), ...init });
	const post = (path: string, body: unknown, cookie?: string) => get(path, {
		method: "POST",
		headers: { "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}) },
		body: JSON.stringify(body),
	});
	const opened = await post(`/workspace?token=${token}`, { folder });
	assert.equal(opened.status, 200);
	const { board: { id: workspace } } = await opened.json() as { board: { id: string } };
	async function signIn(view: string) {
		const response = await get(`/w/${workspace}?token=${token}${view}`, { redirect: "manual" });
		assert.equal(response.status, 303);
		const header = response.headers.get("set-cookie");
		assert.ok(header);
		return header.split(";")[0];
	}
	const [revoked, other] = await Promise.all([signIn("&view=mobile"), signIn("")]);
	assert.notEqual(revoked, other);
	const events = `/events?workspace=${workspace}`;
	const streamSignal = AbortSignal.any([streams.signal, AbortSignal.timeout(5_000)]);
	function socketEvents(path: string, cookie: string) {
		const socket = new WebSocket(base.replace(/^http:/, "ws:") + path, { headers: { cookie, origin: base } });
		t.after(() => socket.close());
		return on(socket, "message", { close: ["close"], signal: streamSignal });
	}
	const revokedSocket = socketEvents(events, revoked);
	const otherSocket = socketEvents(events, other);
	const tokenSocket = socketEvents(`${events}&token=${token}`, revoked);
	const sse = await get(events, { headers: { cookie: revoked }, signal: streamSignal });
	assert.equal(sse.status, 200);
	assert.match(sse.headers.get("content-type") ?? "", /^text\/event-stream\b/);
	assert.ok(sse.body);
	const reader = sse.body.getReader();
	const decoder = new TextDecoder();
	let sseText = "";
	while (!sseText.includes("\n\n")) {
		const { value, done } = await reader.read();
		assert.equal(done, false, "the Mobile stream closed before its snapshot");
		sseText += decoder.decode(value, { stream: true });
	}
	assert.match(sseText, /^data: \{"type":"snapshot",/);
	for (const socket of [revokedSocket, otherSocket, tokenSocket]) {
		const snapshot = await socket.next();
		assert.equal(snapshot.done, false, "the socket closed before its snapshot");
		assert.equal(JSON.parse(snapshot.value[0].data).type, "snapshot");
	}

	assert.equal((await post("/logout", {}, `unrelated=1; ${revoked}`)).status, 200);
	assert.equal((await get(`/state?workspace=${workspace}`, { headers: { cookie: revoked } })).status, 403);
	const created = await post(`/card/note?workspace=${workspace}`, { title: "After logout", markdown: "New board data." }, other);
	assert.equal(created.status, 200);
	const { cardId } = await created.json() as { cardId: string };
	for (const socket of [otherSocket, tokenSocket]) {
		const update = await socket.next();
		assert.equal(update.done, false, "an unrelated socket closed on logout");
		const payload = JSON.parse(update.value[0].data);
		assert.equal(payload.type, "card");
		assert.equal(payload.card.id, cardId);
	}
	const [sseEnd, socketEnd] = await Promise.all([reader.read(), revokedSocket.next()]);
	assert.deepEqual([sseEnd.done, socketEnd.done], [true, true], "revoked SSE and WebSocket must end without delivering the new card");
});
