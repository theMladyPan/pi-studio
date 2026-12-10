import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { createDictation } from "../public/client/dictation.js";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { writeDictationLanguage } from "../public/client/dictation-preference.js";

// Evaluated as an AudioWorklet global rather than loaded as an ES module:
// import "../public/client/dictation-worklet.js";
const workletSource = readFileSync(new URL("../public/client/dictation-worklet.js", import.meta.url), "utf8");
type WorkletMessage = { type: "pcm"; buffer: ArrayBuffer } | { type: "flushed" };

function worklet(sampleRate: number, targetRate: number, maxSeconds = 60) {
	const messages: WorkletMessage[] = [];
	class AudioWorkletProcessor {
		port = { onmessage: (_event: { data: string }) => {}, postMessage: (data: WorkletMessage) => messages.push(data) };
	}
	type Processor = AudioWorkletProcessor & { process: (input: Float32Array[][], output: Float32Array[][]) => boolean };
	let node!: Processor;
	runInNewContext(workletSource, {
		AudioWorkletProcessor, sampleRate,
		registerProcessor(name: string, Ctor: new (options: object) => Processor) {
			assert.equal(name, "studio-dictation");
			node = new Ctor({ processorOptions: { targetRate, maxSeconds } });
		},
	}, { filename: "dictation-worklet.js" });
	return { node, messages, flush: () => node.port.onmessage({ data: "flush" }) };
}

for (const sampleRate of [44_100, 48_000]) {
	for (const target of [16_000, 24_000]) {
		test(`worklet converts ${sampleRate} Hz stereo to ${target} Hz PCM across blocks and flushes the tail`, () => {
			const { node, messages, flush } = worklet(sampleRate, target);
			const length = sampleRate / 10 + 21;
			// Analytical piecewise-constant signal: clipping, asymmetric stereo, a block boundary,
			// and a nonzero partial bin at the end. Only the left channel carries a signal.
			const spans = [[0, 8, 2], [8, 16, -2], [127, 128, 0.5], [128, 129, -0.25], [length - 4, length, 0.5]];
			const left = new Float32Array(length);
			const right = new Float32Array(length);
			for (const [from, to, mono] of spans) left.fill(2 * mono, from, to);
			for (let start = 0; start < length; start += 128) {
				const output = new Float32Array(128);
				assert.equal(node.process([[left.subarray(start, start + 128), right.subarray(start, start + 128)]], [[output]]), true);
				assert.ok(output.every((value) => value === 0), "captured audio must not play back");
			}
			assert.deepEqual(messages.map(({ type }) => type), ["pcm"], "send the first full chunk during capture");
			flush();
			flush();
			assert.deepEqual(messages.map(({ type }) => type), ["pcm", "pcm", "flushed"]);
			const chunks = messages.flatMap((message) => message.type === "pcm" ? [Buffer.from(message.buffer)] : []);
			const expectedSamples = Math.ceil(length * target / sampleRate);
			assert.deepEqual(chunks.map((chunk) => chunk.length), [target / 5, (expectedSamples - target / 10) * 2]);
			const pcm = Buffer.concat(chunks);
			for (let i = 0; i < expectedSamples; i += 1) {
				// Compare each output interval to the integral of the fixture's known spans,
				// independent of browser render blocks. Time here is in input-sample units.
				const start = i * sampleRate / target;
				const end = Math.min((i + 1) * sampleRate / target, length);
				const area = spans.reduce((sum, [from, to, value]) => sum + value * Math.max(0, Math.min(end, to) - Math.max(start, from)), 0);
				const mono = Math.max(-1, Math.min(1, area / (end - start)));
				const expected = Math.round(mono * (mono < 0 ? 32768 : 32767));
				assert.ok(Math.abs(pcm.readInt16LE(i * 2) - expected) <= 1, `PCM sample ${i} differs from the reference`);
			}
			assert.equal(node.process([[left]], []), false);
		});
	}
}

test("worklet caps the sample count and acknowledges flush only once", () => {
	const { node, messages, flush } = worklet(48_000, 24_000, 0.1);
	assert.equal(node.process([[new Float32Array(5000)]], []), false);
	flush();
	assert.deepEqual(messages.map((message) => message.type === "pcm" ? message.buffer.byteLength : message.type), [4800, "flushed"]);
});

class Track extends EventTarget {
	stops = 0;
	stop() { this.stops++; }
}

class Socket extends EventTarget {
	static OPEN = 1;
	static CLOSING = 2;
	readyState = Socket.OPEN;
	bufferedAmount = 0;
	frames: unknown[] = [];
	readonly url: URL;
	constructor(url: URL) { super(); this.url = url; }
	send(text: string) { this.frames.push(JSON.parse(text)); }
	close() {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}
	reply(data: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
	ready() { this.reply({ type: "ready", sampleRate: 24_000 }); }
}

class CaptureNode extends EventTarget {
	connected = false;
	port = {
		onmessage: (_message: { data: object }) => {},
		outbound: [] as string[],
		closed: false,
		postMessage: (data: string) => this.port.outbound.push(data),
		close: () => { this.port.closed = true; },
	};
	connect() { this.connected = true; }
	disconnect() { this.connected = false; }
	pcm() { this.port.onmessage({ data: { type: "pcm", buffer: Uint8Array.of(0x34, 0x12).buffer } }); }
	flushed() { this.port.onmessage({ data: { type: "flushed" } }); }
}

type Stream = { getTracks(): Track[]; getAudioTracks(): Track[] };
function browser(t: TestContext, resume = async (context: { state: string }) => { context.state = "running"; }) {
	const sockets: Socket[] = [];
	const nodes: CaptureNode[] = [];
	const tracks: Track[] = [];
	const contexts: Context[] = [];
	const statuses: { owner: string; phase: string; hint: string; bad?: boolean }[] = [];
	const finals: { owner: string; text: string }[] = [];
	const grants: (() => void)[] = [];
	class Context {
		constructor() { contexts.push(this); }
		get audioWorklet() { return { addModule: async () => {} }; }
		state = "suspended";
		resumes = 0;
		resume = () => { this.resumes++; return resume(this); };
		closes = 0;
		close = async () => { this.closes++; this.state = "closed"; };
		source = {
			connected: false,
			connect: () => { this.source.connected = true; },
			disconnect: () => { this.source.connected = false; },
		};
		createMediaStreamSource() { return this.source; }
	}
	const globals = {
		isSecureContext: true,
		location: { href: "https://studio.example/w/board/" },
		navigator: { mediaDevices: { getUserMedia: () => new Promise<Stream>((resolve) => {
			const track = new Track();
			tracks.push(track);
			grants.push(() => resolve({ getTracks: () => [track], getAudioTracks: () => [track] }));
		}) } },
		AudioContext: Context,
		AudioWorkletNode: class extends CaptureNode { constructor() { super(); nodes.push(this); } },
		WebSocket: class extends Socket { constructor(url: URL) { super(url); sockets.push(this); } },
	};
	for (const [key, value] of Object.entries(globals)) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
	}
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const dictation = createDictation({
		workspace: "board", canStart: () => true,
		onStatus: (owner: string, phase: string, hint: string, bad?: boolean) => statuses.push({ owner, phase, hint, bad }),
		onFinal: (owner: string, text: string) => { finals.push({ owner, text }); return true; },
	});
	assert.equal(dictation.available, true);
	async function start() {
		assert.equal(dictation.pressKey("one", "KeyM"), true);
		grants.at(-1)!();
		await setImmediate();
		return sockets.at(-1)!;
	}
	return { dictation, start, contexts, tracks, sockets, nodes, grants, statuses, finals };
}

class MicButton extends EventTarget {
	captured: number | null = null;
	setPointerCapture(id: number) { this.captured = id; }
	hasPointerCapture(id: number) { return this.captured === id; }
	releasePointerCapture(id: number) {
		this.captured = null;
		this.pointer("lostpointercapture", 0, { pointerId: id });
	}
	getBoundingClientRect() { return { left: 0, top: 0, right: 44, bottom: 44 }; }
	pointer(type: string, timeStamp: number, patch: object = {}) {
		const event = new Event(type, { cancelable: true });
		for (const [key, value] of Object.entries({
			timeStamp, pointerId: 1, pointerType: "touch", isPrimary: true, button: 0,
			clientX: 22, clientY: 22, ...patch,
		})) Object.defineProperty(event, key, { value });
		this.dispatchEvent(event);
	}
}

for (const [event, time, patch] of [
	["pointerup", 400, {}],
	["pointerup", 100, { clientX: 60 }],
	["pointercancel", 100, {}],
	["lostpointercapture", 100, {}],
] as const) {
	test(`mobile ${event} at ${time} ms (${JSON.stringify(patch)}) does not latch a pending hold`, async (t) => {
		const { dictation, tracks, sockets, grants, statuses } = browser(t);
		const mic = new MicButton();
		dictation.bindButton("one", mic, () => true);
		mic.pointer("pointerdown", 0);
		assert.equal(statuses.at(-1)?.phase, "starting");
		mic.pointer(event, time, patch);
		assert.equal(statuses.at(-1)?.phase, "idle");
		mic.pointer("click", time);
		grants[0]();
		await setImmediate();
		assert.equal(tracks[0].stops, 1);
		assert.equal(tracks.length, 1);
		assert.equal(sockets.length, 0);
	});
}

test("a mobile tap retries suspended audio on release, before permission resolves", (t) => {
	const { dictation, contexts } = browser(t, async () => {});
	const mic = new MicButton();
	dictation.bindButton("one", mic, () => true);
	mic.pointer("pointerdown", 0);
	assert.equal(contexts[0].resumes, 1);
	mic.pointer("pointerup", 100);
	assert.equal(contexts[0].resumes, 2);
	dictation.cancel();
});

test("a quick mobile release changes the stop hint when the mic is already recording", async (t) => {
	const { dictation, sockets, grants, statuses } = browser(t);
	const mic = new MicButton();
	dictation.bindButton("one", mic, () => true);
	mic.pointer("pointerdown", 0);
	grants[0]();
	await setImmediate();
	sockets[0].ready();
	assert.match(statuses.at(-1)!.hint, /release the mic/);
	mic.pointer("pointerup", 100);
	assert.equal(mic.captured, null);
	assert.match(statuses.at(-1)!.hint, /tap the mic/);
	mic.pointer("pointerdown", 500);
	mic.pointer("pointerup", 900);
	assert.equal(statuses.at(-1)?.phase, "recording", "a long press does not toggle off");
	mic.pointer("pointerdown", 1000);
	mic.pointer("pointerup", 1100);
	assert.equal(statuses.at(-1)?.phase, "finalizing");
	dictation.cancel();
});

test("a pending gesture-time resume is retried once permission grants a stream", async (t) => {
	const { dictation, contexts, sockets, grants, statuses, tracks } = browser(t, async (context) => {
		if (contexts[0].resumes === 1) return new Promise(() => {});
		context.state = "running";
	});
	assert.equal(dictation.pressKey("one", "KeyM"), true);
	assert.equal(contexts[0].resumes, 1, "resume is first requested from the gesture");
	await setImmediate();
	assert.equal(sockets.length, 0, "permission is still pending");
	grants[0]();
	await setImmediate();
	assert.equal(contexts[0].resumes, 2, "resume is retried after permission");
	assert.equal(sockets.length, 1, "the first promise may still be pending");
	sockets[0].ready();
	assert.equal(statuses.at(-1)?.phase, "recording");
	dictation.cancel();
	assert.equal(tracks[0].stops, 1);
});

test("release before permission or relay readiness cannot commit, even if a new owner starts", async (t) => {
	const { dictation, tracks, sockets, contexts, grants, statuses, finals } = browser(t);
	assert.equal(dictation.pressKey("one", "KeyM"), true);
	assert.equal(dictation.releaseKey("Other"), false);
	assert.equal(dictation.releaseKey("KeyM"), true);
	assert.equal(contexts[0].closes, 1);
	assert.equal(dictation.pressKey("two", "KeyM"), true);
	grants[0]();
	await setImmediate();
	assert.equal(tracks[0].stops, 1);
	assert.equal(contexts[0].resumes, 1, "late permission must not resume a cancelled context");
	assert.equal(sockets.length, 0, "pending permission never dials");
	assert.equal(dictation.owns("two"), true);
	grants[1]();
	await setImmediate();
	assert.equal(sockets[0].url.href, "wss://studio.example/dictation?workspace=board");
	assert.equal(contexts[1].resumes, 1, "a running context does not need a retry");
	assert.equal(tracks[1].stops, 0);
	assert.equal(dictation.releaseKey("KeyM"), true);
	sockets[0].ready();
	sockets[0].reply({ type: "final", text: "too late" });
	assert.deepEqual(sockets[0].frames, []);
	assert.deepEqual(finals, []);
	assert.equal(sockets[0].readyState, 3);
	assert.equal(tracks[1].stops, 1);
	assert.equal(contexts[1].closes, 1);
	assert.deepEqual(statuses.map(({ owner, phase }) => [owner, phase]), [
		["one", "starting"], ["one", "idle"], ["two", "starting"], ["two", "idle"],
	]);
});

test("an attempt carries the browser language preference, snapshotted at its start", async (t) => {
	const held = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
		getItem: (key: string) => held.get(key) ?? null,
		setItem: (key: string, value: string) => void held.set(key, value),
	} });
	t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
	const { dictation, start } = browser(t);
	assert.equal(writeDictationLanguage("sk-en"), true);
	const first = await start();
	assert.equal(first.url.searchParams.get("languages"), "sk,en");
	writeDictationLanguage("en");
	assert.equal(first.url.searchParams.get("languages"), "sk,en", "a mid-attempt change waits for the next attempt");
	dictation.cancel();
	const second = await start();
	assert.equal(second.url.searchParams.get("languages"), "en");
	dictation.cancel();
	writeDictationLanguage("auto");
	const third = await start();
	assert.equal(third.url.searchParams.get("languages"), null, "auto omits the parameter");
	assert.equal(third.url.href, "wss://studio.example/dictation?workspace=board");
	dictation.cancel();
});

test("stop drops the mic immediately but sends queued PCM and tail before exactly one finish", async (t) => {
	const { dictation, start, tracks, contexts, nodes, statuses, finals } = browser(t);
	const socket = await start();
	assert.deepEqual(socket.frames, []);
	assert.equal(nodes.length, 0, "no capture graph or PCM before ready");
	socket.ready();
	assert.equal(dictation.pressKey("two", "KeyM"), false);
	const [node] = nodes;
	node.pcm();
	assert.equal(dictation.releaseKey("KeyM"), true);
	assert.equal(dictation.releaseKey("KeyM"), false);
	assert.equal(tracks[0].stops, 1);
	assert.equal(contexts[0].source.connected, false);
	assert.equal(node.port.closed, false, "port is still draining");
	assert.deepEqual(node.port.outbound, ["flush"]);
	node.pcm();
	node.flushed();
	node.flushed();
	node.pcm();
	assert.deepEqual(socket.frames, [
		{ type: "audio", pcm: "NBI=" }, { type: "audio", pcm: "NBI=" }, { type: "finish" },
	]);
	assert.equal(contexts[0].closes, 1);
	assert.equal(node.port.closed, true);
	assert.equal(node.connected, false);
	assert.deepEqual(finals, [], "no result before final");
	socket.reply({ type: "final", text: "  review me \n" });
	socket.reply({ type: "final", text: "duplicate" });
	assert.deepEqual(finals, [{ owner: "one", text: "review me" }]);
	assert.deepEqual(statuses.map(({ phase }) => phase), ["starting", "recording", "finalizing", "idle"]);
	assert.equal(socket.readyState, 3);
});

test("cancel during tail drain drops late worklet and relay callbacks, including on the next attempt", async (t) => {
	const { dictation, start, tracks, nodes, finals } = browser(t);
	const previous = await start();
	previous.ready();
	nodes[0].pcm();
	assert.equal(dictation.releaseKey("KeyM"), true);
	dictation.cancel("other");
	assert.equal(dictation.owns("one"), true);
	dictation.cancel("one");
	const current = await start();
	nodes[0].pcm();
	nodes[0].flushed();
	previous.reply({ type: "final", text: "stale" });
	assert.deepEqual(previous.frames, [{ type: "audio", pcm: "NBI=" }]);
	assert.equal(previous.readyState, 3);
	assert.equal(tracks[0].stops, 1);
	assert.deepEqual(finals, []);
	assert.equal(dictation.owns("one"), true);
	assert.equal(current.readyState, Socket.OPEN);
	dictation.cancel();
});

for (const [name, hint] of [
	["missing flush acknowledgment", "could not finish reading the microphone"],
	["backpressure", "dictation connection lost or too slow"],
	["premature final", "unexpected dictation response"],
	["disconnect", "dictation connection lost"],
	["track ends", "microphone disconnected"],
] as const) {
	test(`${name} fails closed and never inserts a transcript`, async (t) => {
		const { dictation, start, tracks, contexts, nodes, statuses, finals } = browser(t);
		const socket = await start();
		socket.ready();
		const [node] = nodes;
		if (name === "missing flush acknowledgment") {
			assert.equal(dictation.releaseKey("KeyM"), true);
			t.mock.timers.tick(1000);
		} else if (name === "backpressure") {
			socket.bufferedAmount = 128 * 1024;
			node.pcm();
		} else if (name === "premature final") {
			socket.reply({ type: "final", text: "unsolicited" });
		} else if (name === "disconnect") {
			socket.close();
		} else {
			tracks[0].dispatchEvent(new Event("ended"));
		}
		assert.deepEqual(statuses.at(-1), { owner: "one", phase: "idle", hint, bad: true });
		assert.equal(dictation.owns("one"), false);
		assert.equal(node.port.closed, true);
		assert.equal(tracks[0].stops, 1);
		assert.equal(contexts[0].closes, 1);
		assert.equal(socket.readyState, 3);
		assert.deepEqual(socket.frames, []);
		assert.deepEqual(finals, []);
	});
}
