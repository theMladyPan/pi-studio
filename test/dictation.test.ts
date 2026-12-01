import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { SettingsDocument } from "../server/settings-document.ts";
import { waitForListeningLine } from "../test-support/daemon.ts";
import type { ProviderCommand, ProviderEvent } from "../test-support/dictation-daemon.ts";
import { removeTree } from "../test-support/temp.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const model = "openai/example-family/example-transcriber";
const key = "fixture-not-an-api-key";
const rate = 24_000;
const ready = { type: "ready", sampleRate: rate };
const pcm = Buffer.alloc(rate * 2 / 10).toString("base64");
const tail = Buffer.from([1, 2, 3, 4]).toString("base64");
const commit = { type: "input_audio_buffer.commit" };
const finish = { type: "finish" };
const audio = (data = pcm) => ({ type: "audio", pcm: data });
const append = (data = pcm) => ({ type: "input_audio_buffer.append", audio: data });
const error = (code: string) => ({ type: "error", code });
const ack = (item_id = "turn") => ({ type: "input_audio_buffer.committed", item_id });
const completed = (transcript: string, item_id = "turn") => ({ type: "conversation.item.input_audio_transcription.completed", item_id, transcript });
const setup = (id: string) => ({
	type: "session.update",
	session: {
		type: "transcription",
		audio: { input: { format: { type: "audio/pcm", rate }, transcription: { model: id }, turn_detection: null } },
	},
});

async function until<T>(label: string, read: () => T | undefined): Promise<T> {
	const end = performance.now() + 10_000;
	do {
		const value = read();
		if (value !== undefined) return value;
		await delay(10);
	} while (performance.now() < end);
	throw new Error(`timed out waiting for ${label}`);
}

function fixture(t: TestContext) {
	const state = mkdtempSync(join(tmpdir(), "pi-studio-dictation-"));
	const file = join(state, "daemon.json");
	const keyDir = join(state, "audio");
	const keyFile = join(keyDir, "openai.key");
	const project = join(state, "workspace");
	mkdirSync(project);
	const stops: (() => Promise<void>)[] = [];
	t.after(async () => {
		try {
			await Promise.all(stops.map((stop) => stop()));
		} finally {
			await removeTree(state);
		}
	});
	const installKey = () => {
		mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
	};

	async function boot() {
		const child = fork(join(repo, "test-support/dictation-daemon.ts"), ["--no-open"], {
			cwd: repo,
			// Use the daemon fixture's isolated state and ephemeral-port convention. The child entry
			// always injects a fake connector, so even an unexpected admission can't dial a paid session.
			env: { ...process.env, PI_STUDIO_STATE: state, PI_STUDIO_PORT: "", PI_STUDIO_HOST: "127.0.0.1" },
			execArgv: [],
			silent: true,
		});
		const seen: ProviderEvent[] = [];
		const noise: string[] = [];
		child.on("message", (message: ProviderEvent) => seen.push(message));
		child.stderr?.on("data", (chunk) => noise.push(String(chunk)));
		const stop = async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
			child.kill("SIGTERM");
			try {
				await exited;
			} catch (error) {
				child.kill("SIGKILL");
				throw error;
			}
		};
		stops.push(stop);
		const url = new URL(await waitForListeningLine(child, noise));
		child.stdout?.resume();
		const base = url.origin;
		const token = url.searchParams.get("token")!;
		const signIn = await fetch(url, { redirect: "manual" });
		assert.equal(signIn.status, 303);
		const cookie = signIn.headers.get("set-cookie")?.split(";")[0];
		assert.ok(cookie);
		const headers = { cookie, origin: base };
		const opened = await fetch(`${base}/workspace`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ folder: project }),
		});
		assert.equal(opened.status, 200);
		const { board } = await opened.json() as { board: { id: string } };
		assert.ok(board.id);
		const workspace = `workspace=${board.id}`;
		const path = `/dictation?${workspace}`;
		const get = (path: string) => fetch(base + path, { headers });
		const post = (body: unknown, auth: Record<string, string> = headers) => fetch(`${base}/settings/audio`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const save = async (transcriptionModel: string, keyConfigured: boolean) => {
			const res = await post({ transcriptionModel });
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { audio: { transcriptionModel, keyConfigured, dictationAvailable: !!transcriptionModel && keyConfigured } });
		};
		const connect = () => browserSocket(base, path, headers);
		const dials = () => seen.filter((event) => event.type === "connect");
		const frames = (id: number) => seen.flatMap((event) => event.type === "sent" && event.id === id ? [event.frame] : []);
		const select = async (id: number, type: ProviderEvent["type"]) => until(`provider ${id} ${type}`, () => seen.find((event) => event.id === id && event.type === type));
		const provider = (command: ProviderCommand) => new Promise<void>((resolve, reject) => child.send(command, (err) => err ? reject(err) : resolve()));
		const emit = (id: number, ...events: object[]) => provider({ type: "messages", id, frames: events });
		const open = async (id: number) => {
			await select(id, "connect");
			await provider({ type: "open", id });
			await select(id, "sent");
			await emit(id, { type: "session.updated" });
		};
		const closed = (id: number) => select(id, "closed");
		const committed = (id: number) => until(`provider ${id} commit`, () => frames(id).find((frame) => frame.type === commit.type));
		return { base, token, headers, workspace, path, get, post, save, connect, stop, dials, frames, select, provider, emit, open, closed, committed, noise };
	}
	return { state, file, keyDir, keyFile, installKey, boot };
}

function browserSocket(base: string, path: string, headers: Record<string, string>) {
	const ws = new WebSocket(base.replace(/^http:/, "ws:") + path, { headers });
	const messages: unknown[] = [];
	ws.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
	return {
		ws,
		send: (...frames: object[]) => { for (const frame of frames) ws.send(JSON.stringify(frame)); },
		waitOpen: async () => assert.equal(await until("browser handshake", () => ws.readyState === WebSocket.CONNECTING ? undefined : ws.readyState), WebSocket.OPEN),
		expectReady: async () => assert.deepEqual(await until("browser ready", () => messages[0]), ready),
		expectClosed: async (...expected: unknown[]) => {
			await until("browser close", () => ws.readyState === WebSocket.CLOSED ? true : undefined);
			assert.deepEqual(messages, expected);
		},
	};
}

function upgradeStatus(base: string, path: string, headers: Record<string, string>): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = request(new URL(path, base), { agent: false, headers: {
			Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
			"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers,
		} }, (res) => {
			res.resume();
			resolve(res.statusCode!);
		});
		req.once("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode!); });
		req.once("error", reject);
		req.setTimeout(5_000, () => req.destroy(new Error("upgrade timed out")));
		req.end();
	});
}

function maskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
	const header = payload.length < 126 ? Buffer.alloc(2) : Buffer.alloc(4);
	header[0] = opcode | (fin ? 0x80 : 0);
	header[1] = 0x80 | (payload.length < 126 ? payload.length : 126);
	if (header.length === 4) header.writeUInt16BE(payload.length, 2);
	const mask = Buffer.from([1, 2, 3, 4]);
	return Buffer.concat([header, mask, payload.map((byte, i) => byte ^ mask[i % 4])]);
}

// Native WebSocket cannot choose fragmentation, schedule a ping, or attach a frame to the HTTP upgrade.
function rawSocket(t: TestContext, daemon: DictationDaemon, head: Buffer = Buffer.alloc(0)) {
	const origin = new URL(daemon.base);
	const socket = createConnection({ host: origin.hostname, port: Number(origin.port) });
	t.after(() => { socket.destroy(); });
	let input = Buffer.alloc(0);
	let status: string | undefined;
	const frames: { opcode: number; body: Buffer }[] = [];
	socket.on("data", (chunk) => {
		input = Buffer.concat([input, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
		if (status === undefined) {
			const end = input.indexOf("\r\n\r\n");
			if (end < 0) return;
			status = input.toString("ascii", 0, input.indexOf("\r\n"));
			input = input.subarray(end + 4);
		}
		while (input.length >= 2) {
			const marker = input[1];
			assert.ok(marker <= 126, "expected a short, unmasked server frame");
			const offset = marker === 126 ? 4 : 2;
			if (input.length < offset) return;
			const bytes = marker === 126 ? input.readUInt16BE(2) : marker;
			if (input.length < offset + bytes) return;
			frames.push({ opcode: input[0], body: input.subarray(offset, offset + bytes) });
			input = input.subarray(offset + bytes);
		}
	});
	const upgrade = Buffer.from([
		`GET ${daemon.path} HTTP/1.1`, `Host: ${origin.host}`, `Origin: ${origin.origin}`, `Cookie: ${daemon.headers.cookie}`,
		"Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", "",
	].join("\r\n"));
	socket.write(Buffer.concat([upgrade, head]));
	async function next(opcode: number) {
		assert.equal(await until("raw upgrade", () => status), "HTTP/1.1 101 Switching Protocols");
		const frame = await until(`raw frame ${opcode}`, () => frames.shift());
		assert.equal(frame.opcode, 0x80 | opcode);
		return frame.body;
	}
	return { send: (...frames: Buffer[]) => socket.write(Buffer.concat(frames)), next, json: async () => JSON.parse((await next(1)).toString()) };
}

async function configured(t: TestContext) {
	const f = fixture(t);
	f.installKey();
	const daemon = await f.boot();
	await daemon.save(model, true);
	return daemon;
}

type DictationDaemon = Awaited<ReturnType<ReturnType<typeof fixture>["boot"]>>;

async function audioGroup(daemon: DictationDaemon) {
	const res = await daemon.get("/settings/defaults");
	assert.equal(res.status, 200);
	const text = await res.text();
	assert.ok(!text.includes(key));
	const group = (JSON.parse(text) as SettingsDocument).groups.find((one) => one.id === "audio");
	assert.ok(group);
	return group;
}

async function available(daemon: DictationDaemon) {
	const res = await daemon.get(`/state?${daemon.workspace}`);
	assert.equal(res.status, 200);
	return (await res.json() as { meta: { dictationAvailable: boolean } }).meta.dictationAvailable;
}

test("audio settings are opt-in, authenticated, validated and preserved across daemon restarts", async (t) => {
	const f = fixture(t);
	const initial = { unrelated: { kept: true }, publish: { hosts: ["127.0.0.1"], allowPlainHttp: true } };
	writeFileSync(f.file, JSON.stringify(initial));
	let daemon = await f.boot();
	assert.equal((await audioGroup(daemon)).fields?.[0].value, "");
	assert.equal(await available(daemon), false);
	await daemon.connect().expectClosed(error("not-configured"));
	assert.equal((await daemon.post({ transcriptionModel: model }, {})).status, 403);
	assert.equal((await daemon.post({ transcriptionModel: model }, { ...daemon.headers, origin: "http://other.invalid" })).status, 403);

	const previous = JSON.parse(readFileSync(f.file, "utf8"));
	assert.equal(previous.audio, undefined);
	await daemon.save(model, false);
	assert.equal((await audioGroup(daemon)).fields?.[0].value, model);
	assert.equal(await available(daemon), false);
	await daemon.connect().expectClosed(error("missing-key"));
	const saved = readFileSync(f.file, "utf8");
	assert.deepEqual(JSON.parse(saved), { ...previous, audio: { transcriptionModel: model } });
	for (const transcriptionModel of ["example-model", "openai/", "openai/a b", "openai/model\nextra", "openai/../model", "gemini/example-transcriber", `openai/${"a".repeat(256)}`, 42]) {
		assert.equal((await daemon.post({ transcriptionModel })).status, 400, JSON.stringify(transcriptionModel));
	}
	assert.equal((await daemon.post({ transcriptionModel: model, key })).status, 400);
	assert.equal((await daemon.post({ transcriptionModel: "a".repeat(2048) })).status, 413);
	assert.equal(readFileSync(f.file, "utf8"), saved);

	// A damaged state document must not be overwritten as if a save had succeeded.
	writeFileSync(f.file, "{\"unrelated\":");
	const failed = await daemon.post({ transcriptionModel: "" });
	assert.equal(failed.status, 500);
	assert.match(await failed.text(), /could not be saved/);
	assert.equal(readFileSync(f.file, "utf8"), "{\"unrelated\":");
	writeFileSync(f.file, saved);
	assert.deepEqual(daemon.dials(), []);
	await daemon.stop();

	f.installKey();
	daemon = await f.boot();
	const group = await audioGroup(daemon);
	assert.equal(group.fields?.[0].value, model);
	assert.match(group.help ?? "", /credential present/);
	assert.equal(await available(daemon), true);
	const board = await daemon.get(`/settings/board?${daemon.workspace}`);
	assert.equal(board.status, 200);
	assert.ok(!(await board.json() as SettingsDocument).groups.some((one) => one.id === "audio"));
	assert.ok(!readFileSync(join(f.state, "workspaces.json"), "utf8").includes(model));
	assert.ok(!readFileSync(f.file, "utf8").includes(key));
	await daemon.save("", true);
	assert.equal((await audioGroup(daemon)).fields?.[0].value, "");
	assert.equal(await available(daemon), false);
	await daemon.connect().expectClosed(error("not-configured"));
	assert.deepEqual(daemon.dials(), [], "settings and availability probes do not dial the provider");
});

test("an upgrade requires the human cookie, same origin and one known workspace before dialing", async (t) => {
	const daemon = await configured(t);
	const { base, path, headers } = daemon;
	for (const [target, request, status] of [
		[path, { origin: base }, 403],
		[path, { cookie: headers.cookie }, 403],
		[`${path}&token=${daemon.token}`, { origin: base }, 403],
		[`${path}&token=${daemon.token}`, headers, 403],
		[path, { ...headers, origin: "http://other.invalid" }, 403],
		[path, { ...headers, origin: base.replace(/^http:/, "https:") }, 403],
		[path, { ...headers, "x-forwarded-proto": "https" }, 403],
		["/dictation?workspace=unknown", headers, 409],
		[`${path}&${daemon.workspace}`, headers, 400],
		[`${path}&model=other%2Fmodel`, headers, 400],
		[`${path}&url=wss%3A%2F%2Fother.invalid`, headers, 400],
	] as const) assert.equal(await upgradeStatus(base, target, request), status, target);
	assert.deepEqual(daemon.dials(), []);

	const client = daemon.connect();
	await daemon.open(1);
	await client.expectReady();
	assert.deepEqual(daemon.dials(), [{
		type: "connect", id: 1,
		url: "wss://api.openai.com/v1/realtime?intent=transcription",
		options: { headers: { Authorization: `Bearer ${key}` } },
	}]);
	client.ws.close();
	await client.expectClosed(ready);
	await daemon.closed(1);
});

test("dictation compares strict browser and proxy origins using the effective scheme", async (t) => {
	// Leave dictation unconfigured: the upgrade status tests admission without opening a session.
	const { base, path, headers, dials } = await fixture(t).boot();
	const proxy = { ...headers, "x-forwarded-proto": "https", "x-forwarded-host": "studio.example.invalid" };
	const origin = "https://studio.example.invalid";
	for (const [label, browserOrigin, overrides, status] of [
		["implicit HTTPS port", origin, {}, 101],
		["explicit HTTPS port at the proxy", origin, { "x-forwarded-host": "studio.example.invalid:443" }, 101],
		["explicit HTTP port at the proxy", "http://studio.example.invalid", { "x-forwarded-proto": "http", "x-forwarded-host": "studio.example.invalid:80" }, 101],
		["matching nondefault port", `${origin}:8443`, { "x-forwarded-host": "STUDIO.EXAMPLE.INVALID:8443" }, 101],
		["mismatched nondefault port", origin, { "x-forwarded-host": "studio.example.invalid:8443" }, 403],
		["HTTP origin on HTTPS proxy", "http://studio.example.invalid", {}, 403],
		["HTTPS origin on HTTP proxy", origin, { "x-forwarded-proto": "http" }, 403],
		["different authority", "https://other.invalid", { host: "other.invalid" }, 403],
		["empty port in forwarded authority", origin, { "x-forwarded-host": "studio.example.invalid:" }, 403],
		["out-of-range port in forwarded authority", origin, { "x-forwarded-host": "studio.example.invalid:99999" }, 403],
		["empty forwarded authority", base, { "x-forwarded-proto": "http", "x-forwarded-host": "" }, 403],
		["origin with a path", `${origin}/`, {}, 403],
		["malformed origin authority", `${origin}:`, {}, 403],
		["opaque origin despite fetch metadata", "null", { "sec-fetch-site": "same-origin" }, 403],
	] as const) await t.test(label, async () => {
		assert.equal(await upgradeStatus(base, path, { ...proxy, origin: browserOrigin, ...overrides }), status);
	});
	assert.deepEqual(dials(), []);
});

test("unsafe key files leave dictation unavailable without dialing", async (t) => {
	const f = fixture(t);
	f.installKey();
	const daemon = await f.boot();
	await daemon.save(model, true);
	const unavailable = async () => {
		assert.equal(await available(daemon), false);
		await daemon.connect().expectClosed(error("missing-key"));
	};
	chmodSync(f.keyFile, 0o644);
	await unavailable();
	chmodSync(f.keyFile, 0o600);
	const linked = join(f.keyDir, "linked");
	linkSync(f.keyFile, linked);
	await unavailable();
	unlinkSync(f.keyFile);
	symlinkSync(linked, f.keyFile);
	await unavailable();
	unlinkSync(f.keyFile);
	writeFileSync(f.keyFile, "x".repeat(4097), { mode: 0o600 });
	await unavailable();
	assert.deepEqual(daemon.dials(), []);
});

test("finish forwards the tail before one commit and matches exactly one final to the acknowledged item", async (t) => {
	const daemon = await configured(t);
	const client = daemon.connect();
	await daemon.select(1, "connect");
	const next = "openai/example-next-transcriber";
	await daemon.save(next, true);
	await daemon.open(1);
	await client.expectReady();
	client.send(audio(), audio(tail), finish);
	await daemon.committed(1);
	assert.deepEqual(daemon.frames(1), [setup("example-family/example-transcriber"), append(), append(tail), commit]);
	await daemon.emit(1,
		{ type: "conversation.item.input_audio_transcription.delta", item_id: "turn", delta: "not a final" },
		completed("wrong item", "other"),
		completed("  draft text \n"),
		completed("duplicate before ack"),
		ack(),
		completed("duplicate after ack"),
	);
	await client.expectClosed(ready, { type: "final", text: "draft text" });
	await daemon.closed(1);
	assert.deepEqual(daemon.frames(1), [setup("example-family/example-transcriber"), append(), append(tail), commit]);

	const second = daemon.connect();
	await daemon.open(2);
	await second.expectReady();
	second.send(audio(), finish);
	await daemon.committed(2);
	assert.deepEqual(daemon.frames(2), [setup("example-next-transcriber"), append(), commit]);
	await daemon.emit(2, ack(), completed("wrong item", "other"), completed("second draft"));
	await second.expectClosed(ready, { type: "final", text: "second draft" });
	await daemon.closed(2);
});

test("provider errors and blank results produce only a fixed terminal code", async (t) => {
	const daemon = await configured(t);
	const vendorDetail = "private vendor diagnostic";
	for (const [at, result, code] of [
		["before ack", { type: "conversation.item.input_audio_transcription.failed", item_id: "turn", error: { message: vendorDetail } }, "provider"],
		["after ack", completed("  \n "), "no-speech"],
	] as const) {
		const id = daemon.dials().length + 1;
		const client = daemon.connect();
		await daemon.open(id);
		await client.expectReady();
		client.send(audio(), finish);
		await daemon.committed(id);
		await daemon.emit(id, ...(at === "before ack" ? [result, ack()] : [ack(), result]));
		await client.expectClosed(ready, error(code));
		await daemon.closed(id);
	}
	const disconnected = daemon.connect();
	await daemon.select(3, "connect");
	await daemon.provider({ type: "error", id: 3 });
	await disconnected.expectClosed(error("network"));
	await daemon.closed(3);
	assert.ok(!daemon.noise.join("").includes(vendorDetail));
});

test("invalid audio, a short finish, or any message after finish closes without a second commit", async (t) => {
	const daemon = await configured(t);
	const cases: [string, (client: ReturnType<typeof browserSocket>) => void, string, object[]][] = [
		["malformed JSON", (client) => client.ws.send("{"), "invalid-audio", []],
		["unpadded base64", (client) => client.send(audio("AQI")), "invalid-audio", []],
		["odd byte count", (client) => client.send(audio("AQ==")), "invalid-audio", []],
		["binary frame", (client) => client.ws.send(new Uint8Array([0, 0])), "invalid-audio", []],
		["extra control fields", (client) => client.send({ ...audio(), model }), "invalid-audio", []],
		["provider command", (client) => client.send(ack()), "invalid-audio", []],
		["too short", (client) => client.send(audio(tail), finish), "too-short", [append(tail)]],
		["second finish", (client) => client.send(audio(), finish, finish), "invalid-audio", [append(), commit]],
		["audio after finish", (client) => client.send(audio(), finish, audio(tail)), "invalid-audio", [append(), commit]],
	];
	for (const [name, send, code, forwarded] of cases) await t.test(name, async () => {
		const id = daemon.dials().length + 1;
		const client = daemon.connect();
		await daemon.open(id);
		await client.expectReady();
		send(client);
		await client.expectClosed(ready, error(code));
		await daemon.closed(id);
		assert.deepEqual(daemon.frames(id).slice(1), forwarded);
	});
});

test("the PCM byte cap and upstream send-queue cap refuse excess audio instead of committing it", async (t) => {
	const daemon = await configured(t);
	const client = daemon.connect();
	await daemon.open(1);
	await client.expectReady();
	// Each frame encodes 100 ms of PCM. Counting encoded bytes would reject the stream too early.
	const frame = JSON.stringify(audio());
	const chunksAtLimit = 60 * 10;
	for (let i = 0; i < chunksAtLimit; i++) client.ws.send(frame);
	client.send(audio(tail));
	await client.expectClosed(ready, error("capacity"));
	await daemon.closed(1);
	const forwarded = daemon.frames(1).slice(1);
	assert.equal(forwarded.length, chunksAtLimit);
	for (const one of forwarded) assert.deepEqual(one, append());

	const backedUp = daemon.connect();
	await daemon.open(2);
	await backedUp.expectReady();
	await daemon.provider({ type: "buffer", id: 2, bytes: 128 * 1024 });
	await daemon.select(2, "buffered");
	backedUp.send(audio(), finish);
	await backedUp.expectClosed(ready, error("capacity"));
	await daemon.closed(2);
	assert.equal(daemon.frames(2).length, 1, "only session setup was sent");
});

test("cancel during setup frees an active slot but not the daemon's start budget", async (t) => {
	const daemon = await configured(t);
	const pending = [];
	for (let id = 1; id <= 4; id++) {
		pending.push(daemon.connect());
		await daemon.select(id, "connect");
	}
	await daemon.connect().expectClosed(error("capacity"));
	assert.equal(daemon.dials().length, 4);
	for (const [i, client] of pending.entries()) {
		await client.waitOpen();
		client.ws.close();
		await client.expectClosed();
		await daemon.closed(i + 1);
	}
	await daemon.provider({ type: "open", id: 1 });
	await daemon.emit(1, { type: "session.updated" }, ack(), completed("late final"));
	for (let id = 5; id <= 20; id++) {
		const client = daemon.connect();
		await daemon.select(id, "connect");
		await client.waitOpen();
		client.ws.close();
		await client.expectClosed();
		await daemon.closed(id);
	}
	await daemon.connect().expectClosed(error("capacity"));
	assert.equal(daemon.dials().length, 20);
	assert.deepEqual(daemon.frames(1), [], "late setup must not send anything after cancel");
});

test("bounded text assembles fragments across a ping, and rejects oversized and pre-ready messages", async (t) => {
	const daemon = await configured(t);
	const early = rawSocket(t, daemon, maskedFrame(1, Buffer.from(JSON.stringify(audio(tail)))));
	assert.deepEqual(await early.json(), error("invalid-audio"));
	await early.next(8);
	assert.deepEqual(daemon.dials(), [], "upgrade head is handled before opening the provider");

	const wire = rawSocket(t, daemon);
	await daemon.open(1);
	assert.deepEqual(await wire.json(), ready);
	const payload = Buffer.from(JSON.stringify(audio()));
	const ping = Buffer.from("dictation-test-ping");
	wire.send(maskedFrame(1, payload.subarray(0, 29), false), maskedFrame(9, ping));
	assert.deepEqual(await wire.next(10), ping);
	assert.deepEqual(daemon.frames(1), [setup("example-family/example-transcriber")]);
	wire.send(maskedFrame(0, payload.subarray(29)), maskedFrame(1, Buffer.from(JSON.stringify(finish))));
	await daemon.committed(1);
	assert.deepEqual(daemon.frames(1).slice(1), [append(), commit]);
	await daemon.emit(1, ack(), completed("fragmented audio"));
	assert.deepEqual(await wire.json(), { type: "final", text: "fragmented audio" });
	await wire.next(8);
	await daemon.closed(1);

	for (const [id, send] of [
		[2, (wire: ReturnType<typeof rawSocket>) => wire.send(maskedFrame(1, Buffer.from([0xc3, 0x28])))],
		[3, (wire: ReturnType<typeof rawSocket>) => wire.send(maskedFrame(1, Buffer.alloc(8193)).subarray(0, 8))],
		[4, (wire: ReturnType<typeof rawSocket>) => wire.send(maskedFrame(1, Buffer.alloc(4096), false), maskedFrame(0, Buffer.alloc(4097)).subarray(0, 8))],
	] as const) {
		const invalid = rawSocket(t, daemon);
		await daemon.open(id);
		assert.deepEqual(await invalid.json(), ready);
		// The oversize cases send just the offending header: no out-of-budget payload should be needed.
		send(invalid);
		assert.deepEqual(await invalid.json(), error("invalid-audio"));
		await invalid.next(8);
		await daemon.closed(id);
		assert.equal(daemon.frames(id).length, 1);
	}
});

test("recording inactivity and daemon shutdown close both legs without a final", async (t) => {
	const daemon = await configured(t);
	const idle = daemon.connect();
	await daemon.open(1);
	await idle.expectReady();
	await idle.expectClosed(ready, error("timeout"));
	await daemon.closed(1);
	assert.equal(daemon.frames(1).length, 1);

	const pending = daemon.connect();
	await daemon.select(2, "connect");
	const finalizing = daemon.connect();
	await daemon.open(3);
	await finalizing.expectReady();
	finalizing.send(audio(), finish);
	await daemon.committed(3);
	await daemon.stop();
	await daemon.closed(2);
	await daemon.closed(3);
	await pending.expectClosed();
	await finalizing.expectClosed(ready);
});
