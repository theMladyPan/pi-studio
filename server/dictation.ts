import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { upgradeWebSocket } from "./http.ts";
import type { BoundedWebSocket } from "./http.ts";
import { STATE_DIR, STATE_FILE, readJsonFile, writeJsonFile } from "./paths.ts";

const MAX_ASSIGNMENT_CHARS = 256;
const MAX_KEY_BYTES = 4096;

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Keep provider wiring direct; extract a shared adapter only if real duplication warrants it.
function modelOf(assignment: unknown): string | undefined {
	if (typeof assignment !== "string" || assignment.length > MAX_ASSIGNMENT_CHARS || /[^\x21-\x7e]/.test(assignment)) return;
	const split = assignment.indexOf("/");
	if (split < 0 || assignment.slice(0, split) !== "openai") return;
	const model = assignment.slice(split + 1);
	if (/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*$/.test(model)) return model;
}

function transcriptionModel(): string {
	const saved = readJsonFile<unknown>(STATE_FILE, null);
	const assigned = recordOf(recordOf(saved)?.audio)?.transcriptionModel;
	return typeof assigned === "string" && modelOf(assigned) ? assigned : "";
}

export function saveTranscriptionModel(value: unknown): "saved" | "invalid" | "failed" {
	if (typeof value !== "string" || (value !== "" && !modelOf(value))) return "invalid";
	let saved: Record<string, unknown> | undefined;
	try {
		saved = recordOf(JSON.parse(readFileSync(STATE_FILE, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") saved = {};
	}
	if (!saved) return "failed";
	return writeJsonFile(STATE_FILE, { ...saved, audio: { transcriptionModel: value } }) ? "saved" : "failed";
}

function openAiKey(): string | undefined {
	const uid = process.getuid?.();
	if (uid === undefined) return;
	const dir = join(STATE_DIR, "audio");
	const path = join(dir, "openai.key");
	const safeFile = (file: Stats) => file.isFile() && file.uid === uid && file.nlink === 1 &&
		(file.mode & 0o7777) === 0o600 && file.size > 0 && file.size <= MAX_KEY_BYTES;
	let fd: number | undefined;
	try {
		// Check that another user cannot replace the private directory's entry under the state root.
		const root = statSync(STATE_DIR);
		const folder = lstatSync(dir);
		if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o022) !== 0 ||
			!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o077) !== 0) return;
		const entry = lstatSync(path);
		if (!safeFile(entry)) return;
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd);
		if (!safeFile(opened) || opened.dev !== entry.dev || opened.ino !== entry.ino) return;
		const buffer = Buffer.alloc(MAX_KEY_BYTES + 1);
		let size = 0;
		while (size < buffer.length) {
			const read = readSync(fd, buffer, size, buffer.length - size, null);
			if (read === 0) break;
			size += read;
		}
		if (size > MAX_KEY_BYTES) return;
		const key = buffer.toString("utf8", 0, size).replace(/\r?\n$/, "");
		if (/^[A-Za-z0-9._~+/-]+=*$/.test(key) && !/\s/.test(key)) return key;
	} catch {
		// Missing and unsafe credentials both leave the feature unavailable; never log their contents.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export type AudioSettings = { transcriptionModel: string; keyConfigured: boolean; dictationAvailable: boolean };

export function audioSettings(): AudioSettings {
	const model = transcriptionModel();
	const keyConfigured = Boolean(openAiKey());
	return { transcriptionModel: model, keyConfigured, dictationAvailable: Boolean(model) && keyConfigured };
}

export function dictationAvailable(): boolean {
	return Boolean(transcriptionModel() && openAiKey());
}

const OPENAI_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const SAMPLE_RATE = 24_000;
const AUDIO_SECONDS = 60;
const MAX_PCM_BYTES = SAMPLE_RATE * 2 * AUDIO_SECONDS;
const MIN_PCM_BYTES = SAMPLE_RATE * 2 / 10;
const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_QUEUED_BYTES = 128 * 1024;
const MAX_PROVIDER_MESSAGE_BYTES = 128 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024;
const MAX_EARLY_RESULTS = 8;
const MAX_ACTIVE = 4;
const STARTS_PER_MINUTE = 20;
const STARTUP_MS = 8_000;
const GAP_MS = 5_000;
const FINISH_MS = 10_000;
// The independent wall deadline leaves one second for transporting a 60-second capture and its tail.
const CAPTURE_MS = (AUDIO_SECONDS + 1) * 1000;

type ErrorCode = "not-configured" | "missing-key" | "network" | "invalid-audio" | "too-short" | "no-speech" | "timeout" | "provider" | "capacity";
type TerminalEvent = { type: "final"; text: string } | { type: "error"; code: ErrorCode };
type Phase = "starting" | "recording" | "finalizing" | "closed";

/** A test connector can return an EventTarget with native ready states, message and close events. */
export type DictationUpstream = Pick<WebSocket, "readyState" | "bufferedAmount" | "send" | "close" | "addEventListener" | "removeEventListener">;
export type DictationConnector = (url: string, options: { headers: { Authorization: string } }) => DictationUpstream;
const connectOpenAi: DictationConnector = (url, options) => new WebSocket(url, options);

function parsedObject(text: string): Record<string, unknown> | undefined {
	try {
		return recordOf(JSON.parse(text));
	} catch {
		return undefined;
	}
}

function pcmBytes(value: string): number {
	const pcm = Buffer.from(value, "base64");
	return pcm.length > 0 && pcm.length % 2 === 0 && pcm.toString("base64") === value ? pcm.length : 0;
}

/** One admission pool for the whole daemon. `attach` is called only after the upgrade's auth gate. */
export function createDictationRelay(connect: DictationConnector = connectOpenAi) {
	const active = new Set<() => void>();
	const starts: number[] = [];

	function attach(req: IncomingMessage, socket: Duplex, head: Buffer) {
		let phase: Phase = "starting";
		let browser: BoundedWebSocket | undefined;
		let upstream: DictationUpstream | undefined;
		let setupSent = false;
		let wait: NodeJS.Timeout | undefined;
		let captureDeadline: NodeJS.Timeout | undefined;
		let audioBytes = 0;
		let committed = "";
		const early = new Map<string, TerminalEvent>();

		function release() { active.delete(cancel); }
		function cancel() { settle(); }
		function fail(code: ErrorCode) { settle({ type: "error", code }); }

		function settle(event?: TerminalEvent) {
			if (phase === "closed") return;
			phase = "closed";
			clearTimeout(wait);
			clearTimeout(captureDeadline);
			early.clear();
			if (event && browser && !browser.write(JSON.stringify(event), event.type === "error") && event.type === "final") {
				browser.write(JSON.stringify({ type: "error", code: "capacity" }), true);
			}
			browser?.close();
			browser = undefined;
			const peer = upstream;
			upstream = undefined;
			if (!peer) return release();
			peer.removeEventListener("open", onOpen);
			peer.removeEventListener("message", onProviderMessage);
			peer.removeEventListener("error", onNetwork);
			peer.removeEventListener("close", onNetwork);
			// CONNECTING closes abort the handshake. For an established socket, keep the slot until
			// the native close handshake ends, so a nonresponsive peer cannot accumulate connections.
			if (setupSent && peer.readyState !== WebSocket.CLOSED) peer.addEventListener("close", release, { once: true });
			else release();
			try {
				peer.close();
			} catch {
				peer.removeEventListener("close", release);
				release();
			}
		}

		function arm(ms: number) {
			clearTimeout(wait);
			wait = setTimeout(() => fail("timeout"), ms).unref();
		}

		function sendProvider(event: object) {
			if (upstream?.readyState !== WebSocket.OPEN) return fail("network");
			const wire = JSON.stringify(event);
			if (upstream.bufferedAmount + Buffer.byteLength(wire) > MAX_QUEUED_BYTES) return fail("capacity");
			try {
				upstream.send(wire);
			} catch {
				fail("network");
			}
		}

		function onOpen() {
			if (phase !== "starting" || setupSent) return;
			setupSent = true;
			sendProvider({
				type: "session.update",
				session: {
					type: "transcription",
					audio: { input: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, transcription: { model }, turn_detection: null } },
				},
			});
		}

		function onNetwork() { fail("network"); }

		function onProviderMessage(event: MessageEvent) {
			if (phase === "closed") return;
			if (typeof event.data !== "string" || Buffer.byteLength(event.data) > MAX_PROVIDER_MESSAGE_BYTES) return fail("provider");
			const data = parsedObject(event.data);
			if (!data || typeof data.type !== "string") return fail("provider");
			if (data.type === "error") {
				return fail(phase === "finalizing" && recordOf(data.error)?.code === "input_audio_buffer_commit_empty" ? "too-short" : "provider");
			}
			if (phase === "starting" && setupSent && data.type === "session.updated") {
				phase = "recording";
				if (!browser?.write(JSON.stringify({ type: "ready", sampleRate: SAMPLE_RATE }))) return fail("capacity");
				arm(GAP_MS);
				captureDeadline = setTimeout(() => fail("timeout"), CAPTURE_MS).unref();
				return;
			}
			if (phase !== "finalizing") return;
			const item = data.item_id;
			if (typeof item !== "string" || !item || item.length > 256) return;
			if (data.type === "input_audio_buffer.committed") {
				if (committed) return;
				committed = item;
				const result = early.get(item);
				early.clear();
				if (result) settle(result);
				return;
			}
			if (committed && item !== committed) return;
			if (data.content_index !== undefined && data.content_index !== 0) return;
			let result: TerminalEvent;
			if (data.type === "conversation.item.input_audio_transcription.failed") result = { type: "error", code: "provider" };
			else if (data.type === "conversation.item.input_audio_transcription.completed") {
				const text = typeof data.transcript === "string" && Buffer.byteLength(data.transcript) <= MAX_TRANSCRIPT_BYTES ? data.transcript.trim() : null;
				result = text === null ? { type: "error", code: "provider" } : !text ? { type: "error", code: "no-speech" } : { type: "final", text };
			} else return;
			if (committed) return settle(result);
			if (early.has(item)) return;
			if (early.size >= MAX_EARLY_RESULTS) return fail("provider");
			early.set(item, result);
		}

		function onText(text: string) {
			if (phase !== "recording") return fail("invalid-audio");
			const data = parsedObject(text);
			if (data?.type === "finish" && Object.keys(data).length === 1) {
				if (audioBytes < MIN_PCM_BYTES) return fail("too-short");
				phase = "finalizing";
				clearTimeout(captureDeadline);
				arm(FINISH_MS);
				sendProvider({ type: "input_audio_buffer.commit" });
				return;
			}
			if (data?.type !== "audio" || typeof data.pcm !== "string" || Object.keys(data).length !== 2) return fail("invalid-audio");
			const bytes = pcmBytes(data.pcm);
			if (!bytes) return fail("invalid-audio");
			audioBytes += bytes;
			if (audioBytes > MAX_PCM_BYTES) return fail("capacity");
			arm(GAP_MS);
			sendProvider({ type: "input_audio_buffer.append", audio: data.pcm });
		}

		const model = modelOf(transcriptionModel());
		upgradeWebSocket(req, socket, head, {
			maxMessageBytes: MAX_MESSAGE_BYTES,
			maxQueuedBytes: MAX_QUEUED_BYTES,
			onOpen: (client) => { browser = client; },
			onClose: cancel,
			onText,
			onError: (reason) => fail(reason === "protocol" ? "invalid-audio" : "capacity"),
		});
		if (!browser || phase !== "starting") return;
		if (!model) return fail("not-configured");
		const now = performance.now();
		while (starts.length && starts[0] <= now - 60_000) starts.shift();
		if (active.size >= MAX_ACTIVE || starts.length >= STARTS_PER_MINUTE) return fail("capacity");
		const key = openAiKey();
		if (!key) return fail("missing-key");
		active.add(cancel);
		starts.push(now);
		arm(STARTUP_MS);
		try {
			upstream = connect(OPENAI_URL, { headers: { Authorization: `Bearer ${key}` } });
			upstream.addEventListener("open", onOpen);
			upstream.addEventListener("message", onProviderMessage);
			upstream.addEventListener("error", onNetwork);
			upstream.addEventListener("close", onNetwork);
			if (upstream.readyState === WebSocket.OPEN) onOpen();
		} catch {
			fail("network");
		}
	}

	return { attach, stop: () => { for (const cancel of active) cancel(); } };
}
