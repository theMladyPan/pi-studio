import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { connectDictationUpstream, MAX_PROVIDER_MESSAGE_BYTES, MAX_UPSTREAM_QUEUE_BYTES } from "../server/dictation-upstream.ts";
import { parseDictationLanguages } from "../server/dictation.ts";
import type { LogEntry } from "../server/logs.ts";
import type { SettingsDocument } from "../server/settings-document.ts";
import { waitForListeningLine } from "../test-support/daemon.ts";
import type { ProviderCommand, ProviderEvent } from "../test-support/dictation-daemon.ts";
import { removeTree } from "../test-support/temp.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const model = "openai/example-family/example-transcriber";
const nextModel = "openai/example-next-transcriber";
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

async function until<T>(label: string, read: () => T | undefined, timeout = 10_000): Promise<T> {
	const end = performance.now() + timeout;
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

	const modelFile = join(keyDir, "models.json");
	const installModels = (entries: unknown = [model, nextModel]) => {
		mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		writeFileSync(modelFile, JSON.stringify(entries), { mode: 0o600 });
	};

	async function boot(loopback?: string) {
		const child = fork(join(repo, "test-support/dictation-daemon.ts"), ["--no-open"], {
			cwd: repo,
			// Only a fake or a loopback test peer can be reached by this daemon.
			env: { ...process.env, PI_STUDIO_STATE: state, PI_STUDIO_PORT: "", PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_TEST_DICTATION_UPSTREAM: loopback },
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
		const select = async (id: number, type: ProviderEvent["type"], match = (_: ProviderEvent) => true) =>
			until(`provider ${id} ${type}`, () => seen.find((event) => event.id === id && event.type === type && match(event)));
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
	return { state, file, keyDir, keyFile, modelFile, installKey, installModels, boot };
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

async function configured(t: TestContext, loopback?: string) {
	const f = fixture(t);
	f.installKey();
	f.installModels();
	const daemon = await f.boot(loopback);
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

async function dictationLogs(daemon: DictationDaemon): Promise<LogEntry[]> {
	const res = await daemon.get("/logs");
	assert.equal(res.status, 200);
	const { entries } = await res.json() as { entries: LogEntry[] };
	return entries.filter((entry) => entry.source === "dictation");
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
	await daemon.connect().expectClosed(error("not-configured"));
	const rejected = await dictationLogs(daemon);
	assert.deepEqual(rejected.map(({ message }) => message), ["Session rejected: not-configured"], "spam is throttled");
	assert.equal((await daemon.post({ transcriptionModel: model }, {})).status, 403);
	assert.equal((await daemon.post({ transcriptionModel: model }, { ...daemon.headers, origin: "http://other.invalid" })).status, 403);

	const previous = JSON.parse(readFileSync(f.file, "utf8"));
	assert.equal(previous.audio, undefined);
	f.installModels();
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
	assert.match(group.help ?? "", /API keys/);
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

test("transcription dropdown offers a bundled choice without a file and starts Off", async (t) => {
	const f = fixture(t);
	const daemon = await f.boot();
	const field = async () => (await audioGroup(daemon)).fields?.[0];
	assert.equal(existsSync(f.keyDir), false, "first run has no audio directory");
	const options = (await field())?.options ?? [];
	const [off, bundled] = options;
	assert.equal(off, "");
	assert.ok(bundled?.startsWith("openai/"));
	assert.equal((await field())?.value, "", "available options must not assign one");
	assert.equal(await available(daemon), false);
	await daemon.save(bundled, false);
	assert.equal((await field())?.value, bundled);
	f.installKey();
	assert.equal(await available(daemon), true);

	assert.equal((await daemon.post({ transcriptionModel: model })).status, 400);
	f.installModels([model, "gemini/unsupported", bundled, model, 42, "openai/invalid assignment", nextModel]);
	assert.deepEqual((await field())?.options, [...options, model, nextModel]);
	assert.equal((await daemon.post({ transcriptionModel: "openai/not-on-list" })).status, 400);
	await daemon.save(model, true);

	f.installModels([nextModel]);
	assert.equal((await field())?.value, model, "an existing assignment is preserved");
	assert.deepEqual((await field())?.options, [...options, nextModel]);
	assert.equal(await available(daemon), true);
	await daemon.save("", true);
	assert.equal((await daemon.post({ transcriptionModel: model })).status, 400);
	await daemon.save(nextModel, true);

	chmodSync(f.modelFile, 0o666);
	assert.deepEqual((await field())?.options, options);
	assert.equal((await daemon.post({ transcriptionModel: nextModel })).status, 400);
	chmodSync(f.modelFile, 0o600);
	writeFileSync(f.modelFile, "{invalid json");
	assert.deepEqual((await field())?.options, options);
	await daemon.save("", true);
	assert.equal(await available(daemon), false);
	assert.deepEqual(daemon.dials(), []);
});

test("key management requires a same-origin cookie on a safe transport and never returns the secret", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, JSON.stringify({ audio: { transcriptionModel: model } }));
	const daemon = await f.boot();
	const path = "/settings/api-keys/openai";
	const post = (body: unknown, headers = daemon.headers, query = "", type = "application/json") => fetch(daemon.base + path + query, {
		method: "POST",
		headers: { "content-type": type, ...headers },
		body: JSON.stringify(body),
	});
	const { cookie, origin } = daemon.headers;
	assert.equal((await post({ key }, { cookie: "", origin })).status, 403);
	assert.equal((await post({ key }, daemon.headers, `?token=${daemon.token}`)).status, 403);
	assert.equal((await post({ key }, { cookie, origin: "" })).status, 403);
	const crossSite = { cookie, origin: "http://other.invalid", "sec-fetch-site": "same-origin" };
	assert.equal((await post({ key }, crossSite)).status, 403);
	const proxy = { cookie, origin, "x-forwarded-proto": "https" };
	assert.equal((await post({ key }, proxy)).status, 403);
	assert.equal((await post({ key }, daemon.headers, "", "text/plain")).status, 415);
	for (const body of [null, {}, { key: "" }, { key: "spaces are invalid" }, { key, extra: true }]) {
		assert.equal((await post(body)).status, 400);
	}
	assert.equal((await post({ key: "x".repeat(5000) })).status, 413);
	assert.equal(existsSync(f.keyDir), false);

	const replace = async (value: string | null, configured: boolean) => {
		const res = await post({ key: value });
		assert.equal(res.status, 200);
		assert.match(res.headers.get("cache-control") ?? "", /no-store/);
		assert.deepEqual(await res.json(), { configured });
	};
	const replacement = `${key}-replacement`;
	await replace(key, true);
	assert.equal(await available(daemon), true);
	assert.equal(statSync(f.keyDir).mode & 0o777, 0o700);
	assert.equal(statSync(f.keyFile).mode & 0o777, 0o600);
	await replace(replacement, true);
	assert.equal(readFileSync(f.keyFile, "utf8"), replacement);
	const defaults = await (await daemon.get("/settings/defaults")).text();
	assert.equal(defaults.includes(key), false);
	assert.equal((JSON.parse(defaults) as SettingsDocument).groups.find((one) => one.id === "apiKeys")?.fields?.[0].value, true);
	assert.equal((await (await daemon.get("/logs")).text()).includes(key), false);
	assert.equal(readFileSync(f.file, "utf8").includes(key), false);
	await replace(null, false);
	assert.equal(await available(daemon), false);
	assert.equal(existsSync(f.keyFile), false);
	await replace(null, false);

	// Never write through an unsafe directory; replacing a key entry must not follow symlinks.
	const untouched = join(f.state, "untouched");
	writeFileSync(untouched, "untouched");
	symlinkSync(untouched, f.keyFile);
	await replace(key, true);
	assert.equal(readFileSync(untouched, "utf8"), "untouched");
	await replace(null, false);
	chmodSync(f.keyDir, 0o750);
	assert.equal((await post({ key })).status, 500);
	assert.equal(existsSync(f.keyFile), false);
	assert.deepEqual(daemon.dials(), []);
});

test("the key hint shows only a recognized prefix and four trailing characters on the key settings surface", async (t) => {
	const f = fixture(t);
	f.installModels();
	const daemon = await f.boot();
	const route = "/settings/api-keys/openai";
	const first = "sk-proj-middle-private-A1b2";
	const second = "sk-svcacct-another-private-Z9y0";
	const save = async (value: string | null, status: { configured: boolean; hint?: string }) => {
		const res = await fetch(daemon.base + route, {
			method: "POST",
			headers: { ...daemon.headers, "content-type": "application/json" },
			body: JSON.stringify({ key: value }),
		});
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), status);
	};
	const defaults = async (headers: Record<string, string>, suffix = "") => {
		const res = await fetch(daemon.base + "/settings/defaults" + suffix, { headers });
		assert.equal(res.status, 200);
		assert.match(res.headers.get("cache-control") ?? "", /no-store/);
		const text = await res.text();
		assert.ok(!text.includes(first) && !text.includes(second));
		const doc = JSON.parse(text) as SettingsDocument;
		return doc.groups.find((group) => group.id === "apiKeys")?.fields?.[0];
	};
	await save(first, { configured: true, hint: "sk-proj-••••A1b2" });
	const { cookie, origin } = daemon.headers;
	assert.equal((await defaults({ cookie, "sec-fetch-site": "same-origin" }))?.credentialHint, "sk-proj-••••A1b2");
	assert.equal((await defaults({ cookie, origin }))?.credentialHint, "sk-proj-••••A1b2");
	const privateFrom: Record<string, string>[] = [
		{ cookie },
		{ cookie, origin: "http://other.invalid", "sec-fetch-site": "same-origin" },
		{ cookie, "sec-fetch-site": "cross-site" },
		{ cookie, origin, "x-forwarded-proto": "https" },
	];
	for (const headers of privateFrom) {
		const field = await defaults(headers);
		assert.equal(field?.value, true);
		assert.equal(field?.credentialHint, undefined);
	}
	assert.equal((await defaults(daemon.headers, `?token=${daemon.token}`))?.credentialHint, undefined);
	for (const outside of [
		await daemon.get(`/settings/board?${daemon.workspace}`),
		await daemon.get(`/state?${daemon.workspace}`),
		await daemon.get("/logs"),
		await daemon.post({ transcriptionModel: model }),
	]) {
		assert.equal(outside.status, 200);
		const text = await outside.text();
		assert.ok(!text.includes("A1b2") && !text.includes(first));
	}
	await save(second, { configured: true, hint: "sk-svcacct-••••Z9y0" });
	assert.equal((await defaults(daemon.headers))?.credentialHint, "sk-svcacct-••••Z9y0");
	await save("sk-1234A1b2", { configured: true, hint: "sk-••••A1b2" });
	await save("sk-proj-short12", { configured: true });
	assert.equal((await defaults(daemon.headers))?.credentialHint, undefined);
	await save("unrecognized-key-value", { configured: true });
	assert.equal((await defaults(daemon.headers))?.credentialHint, undefined);
	await save(null, { configured: false });
	const removed = await defaults(daemon.headers);
	assert.equal(removed?.value, false);
	assert.equal(removed?.credentialHint, undefined);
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
	f.installModels();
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
	const next = nextModel;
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

	const logs = await dictationLogs(daemon);
	assert.deepEqual(logs.map(({ message }) => message), [
		"Session 1 started", "Session 1 completed", "Session 2 started", "Session 2 completed",
	]);
	assert.deepEqual(logs[0].meta, { session: 1, provider: "openai" });
	assert.equal(logs[1].meta?.phase, "finalizing");
	assert.equal(logs[1].meta?.audioMs, 100);
	for (const timing of ["durationMs", "setupMs", "finalizeMs"]) {
		assert.ok(Number.isInteger(logs[1].meta?.[timing]) && Number(logs[1].meta?.[timing]) >= 0, timing);
	}
	const serialized = JSON.stringify(logs);
	for (const secret of ["draft text", "second draft", "not a final", pcm, key]) assert.ok(!serialized.includes(secret));
});

test("provider errors and blank results produce only a fixed terminal code", async (t) => {
	const daemon = await configured(t);
	const vendorDetail = "private vendor diagnostic";
	for (const [at, result, code] of [
		["before ack", { type: "conversation.item.input_audio_transcription.failed", item_id: "turn", error: { message: vendorDetail, code: "private-vendor-code", key } }, "provider"],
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
	const logs = await dictationLogs(daemon);
	assert.deepEqual(logs.filter(({ level }) => level === "warning").map(({ meta }) => [meta?.phase, meta?.reason]), [
		["finalizing", "provider"], ["finalizing", "no-speech"], ["starting", "network"],
	]);
	const serialized = JSON.stringify(logs);
	for (const secret of [vendorDetail, "private-vendor-code", key]) assert.ok(!serialized.includes(secret));
});

test("the Logs panel stream receives dictation session diagnostics as they happen", async (t) => {
	const daemon = await configured(t);
	const stream = await fetch(`${daemon.base}/logs/stream`, {
		headers: daemon.headers,
		signal: AbortSignal.timeout(8_000),
	});
	assert.equal(stream.status, 200);
	const reader = stream.body!.getReader();
	const decoder = new TextDecoder();
	let contents = "";
	const see = async (text: string) => {
		while (!contents.includes(text)) {
			const chunk = await reader.read();
			assert.equal(chunk.done, false);
			contents += decoder.decode(chunk.value, { stream: true });
		}
	};
	try {
		await see("event: snapshot");
		const client = daemon.connect();
		await daemon.open(1);
		await client.expectReady();
		await see('"message":"Session 1 started"');
		client.ws.close();
		await see('"message":"Session 1 canceled"');
		assert.match(contents, /event: entry\n/);
	} finally {
		await reader.cancel();
	}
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

test("four closing upstreams still occupy admission until exit, and shutdown forces a closing upstream", async (t) => {
	const daemon = await configured(t);
	const clients = [];
	for (let id = 1; id <= 4; id++) {
		const client = daemon.connect();
		clients.push(client);
		await daemon.open(id);
		await client.expectReady();
		await daemon.provider({ type: "hold-exit", id });
	}
	for (const client of clients) client.ws.close();
	await Promise.all(clients.map(async (client, i) => {
		await client.expectClosed(ready);
		await daemon.closed(i + 1);
		assert.deepEqual(await daemon.select(i + 1, "closing"), { type: "closing", id: i + 1, immediate: false });
	}));
	await delay(275); // Even after the nominal grace period, a worker that has not exited still counts.
	await daemon.connect().expectClosed(error("capacity"));
	assert.equal(daemon.dials().length, 4, "native close without worker exit does not free admission");

	await daemon.provider({ type: "exit", id: 1 });
	await daemon.select(1, "exited");
	const next = daemon.connect();
	await daemon.select(5, "connect");
	await next.waitOpen();
	await daemon.connect().expectClosed(error("capacity"));
	assert.equal(daemon.dials().length, 5, "only the worker that exited frees a slot");

	await daemon.stop();
	for (let id = 2; id <= 4; id++) {
		await daemon.select(id, "closing", (event) => event.type === "closing" && event.immediate);
		await daemon.select(id, "exited");
	}
	await next.expectClosed();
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

// This upstream deliberately never responds to WebSocket close frames.
async function unresponsivePeer(t: TestContext, phase: "http" | "session" | "ready") {
	const attempts: { socket: Duplex; authorization: string | undefined; closeFrame: boolean; textFrame: boolean; ended: boolean }[] = [];
	const sockets = new Set<Duplex>();
	const server = createServer();
	server.on("upgrade", (req, socket, head) => {
		const attempt = { socket, authorization: req.headers.authorization, closeFrame: false, textFrame: false, ended: false };
		attempts.push(attempt);
		sockets.add(socket);
		socket.once("end", () => { attempt.ended = true; socket.destroy(); });
		socket.once("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		let input = head;
		socket.on("data", (chunk: Buffer) => {
			input = Buffer.concat([input, chunk]);
			while (input.length >= 2) {
				const marker = input[1] & 127;
				if (marker === 127 || (marker === 126 && input.length < 4)) return;
				const size = marker === 126 ? 8 + input.readUInt16BE(2) : 6 + marker;
				if (input.length < size) return;
				if ((input[0] & 15) === 8) attempt.closeFrame = true;
				if ((input[0] & 15) === 1 && !attempt.textFrame) {
					attempt.textFrame = true;
					if (phase === "ready") {
						const session = Buffer.from(JSON.stringify({ type: "session.updated" }));
						socket.write(Buffer.concat([Buffer.from([0x81, session.length]), session]));
					}
				}
				input = input.subarray(size);
			}
		});
		if (phase === "http") return;
		const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		for (const socket of sockets) socket.destroy();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { url: `ws://127.0.0.1:${address.port}/upstream`, next: () => until("upstream attempt", () => attempts.shift()) };
}

test("the daemon disconnects a real upstream even if it never acknowledges close", async (t) => {
	const peer = await unresponsivePeer(t, "ready");
	const daemon = await configured(t, peer.url);
	const client = daemon.connect();
	const attempt = await peer.next();
	assert.equal(attempt.authorization, `Bearer ${key}`);
	await client.expectReady();
	const canceledAt = performance.now();
	client.ws.close();
	await client.expectClosed(ready);
	await until("upstream close frame", () => attempt.closeFrame || undefined, 2_000);
	await until("upstream TCP EOF", () => attempt.ended || undefined, 2_000);
	assert.ok(performance.now() - canceledAt >= 225, "the worker allows a close handshake before termination");
});

test("startup cancellation disconnects real upstreams without a close handshake", async (t) => {
	for (const phase of ["http", "session"] as const) await t.test(phase, async (t) => {
		const peer = await unresponsivePeer(t, phase);
		const daemon = await configured(t, peer.url);
		const client = daemon.connect();
		const attempt = await peer.next();
		if (phase === "session") await until("upstream session setup", () => attempt.textFrame || undefined);
		await client.waitOpen();
		client.ws.close();
		await client.expectClosed();
		await until("upstream TCP EOF", () => attempt.ended || undefined, 2_000);
		assert.equal(attempt.closeFrame, false);
	});
});

test("daemon shutdown disconnects a real established upstream without a close handshake", async (t) => {
	const peer = await unresponsivePeer(t, "ready");
	const daemon = await configured(t, peer.url);
	const client = daemon.connect();
	const attempt = await peer.next();
	await client.expectReady();
	await daemon.stop();
	await client.expectClosed(ready);
	await until("upstream TCP EOF", () => attempt.ended || undefined, 2_000);
	assert.equal(attempt.closeFrame, false);
});

const transportOptions = { headers: { Authorization: `Bearer ${key}` } };

function backgroundUpstream(t: TestContext, url: string) {
	const upstream = connectDictationUpstream(url, transportOptions);
	t.after(async () => {
		upstream.close(true);
		await upstream.exited;
	});
	return upstream;
}

function providerFrame(bytes: number, opcode = 1) {
	const wide = bytes > 0xffff;
	const header = Buffer.alloc(wide ? 10 : 4);
	header[0] = 0x80 | opcode;
	header[1] = wide ? 127 : 126;
	if (wide) header.writeBigUInt64BE(BigInt(bytes), 2);
	else header.writeUInt16BE(bytes, 2);
	return Buffer.concat([header, Buffer.alloc(bytes, 0x61)]);
}

test("the upstream worker only credits sends after the native queue drains", async (t) => {
	const peer = await unresponsivePeer(t, "session");
	const upstream = backgroundUpstream(t, peer.url);
	assert.equal(upstream.readyState, WebSocket.CONNECTING);
	const { socket } = await peer.next();
	await until("worker open", () => upstream.readyState === WebSocket.OPEN || undefined);
	socket.pause();
	const frame = "a".repeat(0xffff);
	const batch = 2 * Buffer.byteLength(frame);
	// Fill the kernel buffers without relying on a particular TCP window size. Each batch
	// fits under the IPC cap; the first batch still charged after the peer stalls must drain on resume.
	let stalled = false;
	for (let i = 0; i < 256; i++) {
		upstream.send(frame);
		upstream.send(frame);
		assert.equal(upstream.bufferedAmount, batch, "posted writes still count");
		const end = performance.now() + 100;
		while (upstream.bufferedAmount && performance.now() < end) await delay(5);
		if (upstream.bufferedAmount) { stalled = true; break; }
	}
	assert.ok(stalled, "the paused peer must eventually back up the native send queue");
	assert.equal(upstream.bufferedAmount, batch, "the worker has no drain credit to return while blocked");
	socket.resume();
	await until("native drain and worker credit", () => upstream.bufferedAmount === 0 || undefined, 2_000);

	const full = once(upstream, "capacity");
	upstream.send(frame);
	upstream.send(frame);
	upstream.send("");
	await full;
	assert.ok(upstream.bufferedAmount <= MAX_UPSTREAM_QUEUE_BYTES, "even empty sends consume queue budget");
	assert.equal(upstream.readyState, WebSocket.CLOSING);
});

test("the upstream worker bounds provider payload size, queued bytes and message count", async (t) => {
	for (const [label, expected, frame, count] of [
		["oversize", "provider", providerFrame(MAX_PROVIDER_MESSAGE_BYTES + 1), 1],
		["binary", "provider", providerFrame(126, 2), 1],
		["burst of large text frames", "capacity", providerFrame(64 * 1024), 4],
		["burst of empty text frames", "capacity", Buffer.from([0x81, 0]), 4096],
	] as const) await t.test(label, async (t) => {
		const peer = await unresponsivePeer(t, "session");
		const upstream = backgroundUpstream(t, peer.url);
		const failed = once(upstream, expected, { signal: AbortSignal.timeout(2_000) });
		let received = 0;
		upstream.addEventListener("message", () => received++);
		const { socket } = await peer.next();
		await until("worker open", () => upstream.readyState === WebSocket.OPEN || undefined);
		socket.write(count === 1 ? frame : Buffer.concat(Array(count).fill(frame)));
		// Withhold relay credits while the worker gets the burst, as if the daemon were busy.
		if (count > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
		await failed;
		if (count === 1) assert.equal(received, 0, "oversize or binary payload stays out of IPC");
		else assert.ok(received > 0 && received < count, "the worker stops forwarding at the queue cap");
	});
});

test("upstream worker initialization and network failure surface only generic events", async (t) => {
	const server = createServer((_req, res) => res.writeHead(401).end());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	for (const url of ["invalid URL", `ws://127.0.0.1:${address.port}`]) {
		const upstream = backgroundUpstream(t, url);
		const errors: Event[] = [];
		upstream.addEventListener("error", (event) => errors.push(event));
		await upstream.exited;
		assert.deepEqual(errors.map((event) => event.constructor), [Event]);
		assert.equal(upstream.readyState, WebSocket.CLOSED);
	}
});

test("the dictation language parameter allowlist", () => {
	assert.deepEqual(parseDictationLanguages(null), []);
	assert.deepEqual(parseDictationLanguages(""), []);
	assert.deepEqual(parseDictationLanguages("sk"), ["sk"]);
	assert.deepEqual(parseDictationLanguages("en"), ["en"]);
	assert.deepEqual(parseDictationLanguages("sk,en"), ["sk", "en"]);
	assert.deepEqual(parseDictationLanguages("en,sk"), ["en", "sk"]);
	for (const bad of ["fr", "SK", "sk,sk", "sk,en,sk", "sk,,en", ",", "sk,", "en "]) {
		assert.equal(parseDictationLanguages(bad), undefined, bad);
	}
});

test("an explicit language preference reaches only the live model, in provider shape", async (t) => {
	const liveModel = "openai/gpt-live-transcribe";
	const liveSetup = (languages?: string[]) => ({
		type: "session.update",
		session: {
			type: "transcription",
			audio: { input: { format: { type: "audio/pcm", rate }, transcription: languages ? { model: "gpt-live-transcribe", languages } : { model: "gpt-live-transcribe" }, turn_detection: null } },
		},
	});
	const f = fixture(t);
	f.installKey();
	const daemon = await f.boot();
	await daemon.save(liveModel, true);
	const attempt = async (id: number, target: string, expected: object) => {
		const client = browserSocket(daemon.base, target, daemon.headers);
		await daemon.open(id);
		await client.expectReady();
		assert.deepEqual(daemon.frames(id), [expected]);
		client.ws.close();
		await client.expectClosed(ready);
		await daemon.closed(id);
	};
	// Auto omits the languages key entirely; an explicit choice names its list.
	await attempt(1, daemon.path, liveSetup());
	await attempt(2, `${daemon.path}&languages=sk,en`, liveSetup(["sk", "en"]));
	await attempt(3, `${daemon.path}&languages=sk`, liveSetup(["sk"]));
	await attempt(4, `${daemon.path}&languages=en`, liveSetup(["en"]));
	// An optional non-live model never receives the plural key, even when one is offered.
	f.installModels([model]);
	await daemon.save(model, true);
	await attempt(5, `${daemon.path}&languages=sk,en`, setup("example-family/example-transcriber"));
	for (const bad of ["fr", "sk,sk", "sk,en,sk", "sk,,en", "SK"]) {
		assert.equal(await upgradeStatus(daemon.base, `${daemon.path}&languages=${bad}`, daemon.headers), 400, bad);
	}
	assert.equal(await upgradeStatus(daemon.base, `${daemon.path}&languages=sk&languages=en`, daemon.headers), 400);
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
