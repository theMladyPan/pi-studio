import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { connectDictationUpstream, MAX_PROVIDER_MESSAGE_BYTES, MAX_UPSTREAM_QUEUE_BYTES } from "./dictation-upstream.ts";
import type { DictationConnector, DictationUpstream } from "./dictation-upstream.ts";
import { rejectUpgrade, upgradeWebSocket } from "./http.ts";
import type { BoundedWebSocket } from "./http.ts";
import { log } from "./logs.ts";
import { STATE_DIR, STATE_FILE, readJsonFile, writeJsonFile } from "./paths.ts";

const MAX_ASSIGNMENT_CHARS = 256;
export const MAX_KEY_BYTES = 4096;
const KEY_DIR = join(STATE_DIR, "audio");
const KEY_PATH = join(KEY_DIR, "openai.key");

function validKey(key: unknown): key is string {
	return typeof key === "string" && key.length <= MAX_KEY_BYTES &&
		/^[A-Za-z0-9._~+/-]+=*$/.test(key) && !/\s/.test(key);
}

function privateStateRoot(uid: number): boolean {
	const root = statSync(STATE_DIR);
	return root.isDirectory() && root.uid === uid && (root.mode & 0o022) === 0;
}

function privateKeyDirectory(uid: number): boolean {
	const folder = lstatSync(KEY_DIR);
	return folder.isDirectory() && folder.uid === uid && (folder.mode & 0o077) === 0;
}

export function saveOpenAiKey(key: unknown): "saved" | "invalid" | "failed" {
	if (key !== null && !validKey(key)) return "invalid";
	const uid = process.getuid?.();
	if (uid === undefined) return "failed";
	try {
		if (!privateStateRoot(uid)) return "failed";
		try {
			if (key !== null) mkdirSync(KEY_DIR, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (!privateKeyDirectory(uid)) return "failed";
		if (key === null) {
			unlinkSync(KEY_PATH);
		} else {
			const tmp = join(KEY_DIR, `.openai.key.${randomUUID()}`);
			const fd = openSync(tmp, "wx", 0o600);
			try {
				try { writeFileSync(fd, key); } finally { closeSync(fd); }
				renameSync(tmp, KEY_PATH);
			} catch (error) {
				unlinkSync(tmp);
				throw error;
			}
		}
		return "saved";
	} catch (error) {
		return key === null && (error as NodeJS.ErrnoException).code === "ENOENT" ? "saved" : "failed";
	}
}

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

// Compatibility choices for the manual-commit Realtime protocol, not an assignment.
// https://developers.openai.com/api/docs/guides/realtime-transcription
const OPENAI_LIVE_TRANSCRIPTION_MODELS = ["openai/gpt-live-transcribe"];

/** The provider language codes a dictation attempt may name, and nothing else. */
export const DICTATION_LANGUAGES = ["sk", "en"] as const;

/**
 * The allowlist for the browser's `languages` query parameter: a comma list of
 * known codes without repeats. An absent or empty value is no preference (`[]`),
 * an unknown code is a refusal (`undefined`), never a guess.
 */
export function parseDictationLanguages(value: string | null): string[] | undefined {
	if (value === null || value === "") return [];
	const parts = value.split(",");
	if (parts.length > DICTATION_LANGUAGES.length) return undefined;
	if (parts.some((part) => !(DICTATION_LANGUAGES as readonly string[]).includes(part))) return undefined;
	if (new Set(parts).size !== parts.length) return undefined;
	return parts;
}

function localTranscriptionModelOptions(): string[] {
	const uid = process.getuid?.();
	if (uid === undefined) return [];
	const path = join(KEY_DIR, "models.json");
	try {
		if (!privateStateRoot(uid) || !privateKeyDirectory(uid)) return [];
		const file = lstatSync(path);
		if (!file.isFile() || file.uid !== uid || (file.mode & 0o022) !== 0 || file.size > 16 * 1024) return [];
		const entries = readJsonFile<unknown>(path, null);
		if (Array.isArray(entries)) {
			return entries.filter((entry): entry is string => typeof entry === "string" && Boolean(modelOf(entry)));
		}
	} catch {
		// Missing or unsafe files add no choices.
	}
	return [];
}

export function transcriptionModelOptions(): string[] {
	return [...new Set([...OPENAI_LIVE_TRANSCRIPTION_MODELS, ...localTranscriptionModelOptions()])];
}

function transcriptionModel(): string {
	const saved = readJsonFile<unknown>(STATE_FILE, null);
	const assigned = recordOf(recordOf(saved)?.audio)?.transcriptionModel;
	return typeof assigned === "string" && modelOf(assigned) ? assigned : "";
}

export function saveTranscriptionModel(value: unknown): "saved" | "invalid" | "failed" {
	if (typeof value !== "string" || (value !== "" && !transcriptionModelOptions().includes(value))) return "invalid";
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
	const safeFile = (file: Stats) => file.isFile() && file.uid === uid && file.nlink === 1 &&
		(file.mode & 0o7777) === 0o600 && file.size > 0 && file.size <= MAX_KEY_BYTES;
	let fd: number | undefined;
	try {
		// Check that another user cannot replace the private directory's entry under the state root.
		if (!privateStateRoot(uid) || !privateKeyDirectory(uid)) return;
		const entry = lstatSync(KEY_PATH);
		if (!safeFile(entry)) return;
		fd = openSync(KEY_PATH, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
		if (validKey(key)) return key;
	} catch {
		// Missing and unsafe credentials both leave the feature unavailable; never log their contents.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Display only known prefixes; leave at least four characters hidden between prefix and suffix. */
export function openAiKeyStatus(): { configured: boolean; hint?: string } {
	const key = openAiKey();
	if (!key) return { configured: false };
	const prefix = ["sk-proj-", "sk-svcacct-", "sk-"].find((candidate) => key.startsWith(candidate));
	if (!prefix || key.length < prefix.length + 8) return { configured: true };
	return { configured: true, hint: `${prefix}••••${key.slice(-4)}` };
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
const MAX_TRANSCRIPT_BYTES = 16 * 1024;
const MAX_EARLY_RESULTS = 8;
const MAX_ACTIVE = 4;
const STARTS_PER_MINUTE = 20;
const REJECT_LOG_INTERVAL_MS = 10_000;
const STARTUP_MS = 8_000;
const GAP_MS = 5_000;
const FINISH_MS = 10_000;
// The independent wall deadline leaves one second for transporting a 60-second capture and its tail.
const CAPTURE_MS = (AUDIO_SECONDS + 1) * 1000;

type ErrorCode = "not-configured" | "missing-key" | "network" | "invalid-audio" | "too-short" | "no-speech" | "timeout" | "provider" | "capacity";
type TerminalEvent = { type: "final"; text: string } | { type: "error"; code: ErrorCode };
type Phase = "starting" | "recording" | "finalizing" | "closed";

export type { DictationConnector, DictationUpstream } from "./dictation-upstream.ts";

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
export function createDictationRelay(connect: DictationConnector = connectDictationUpstream) {
	const active = new Set<() => void>();
	const starts: number[] = [];
	const lastRejectedLog = new Map<ErrorCode, number>();
	let nextSession = 1;

	function attach(req: IncomingMessage, socket: Duplex, head: Buffer) {
		let phase: Phase = "starting";
		let browser: BoundedWebSocket | undefined;
		let upstream: DictationUpstream | undefined;
		let setupSent = false;
		let wait: NodeJS.Timeout | undefined;
		let captureDeadline: NodeJS.Timeout | undefined;
		let audioBytes = 0;
		let session: number | undefined;
		let startedAt = 0;
		let readyAt: number | undefined;
		let finishAt: number | undefined;
		let committed = "";
		const early = new Map<string, TerminalEvent>();

		function release() {
			upstream = undefined;
			active.delete(shutdown);
		}
		function cancel() { settle(); }
		function shutdown() { settle(undefined, true); }
		function fail(code: ErrorCode) { settle({ type: "error", code }); }

		function settle(event?: TerminalEvent, immediate = false) {
			if (phase === "closed") {
				if (immediate) upstream?.close(true);
				return;
			}
			const settledPhase = phase;
			phase = "closed";
			clearTimeout(wait);
			clearTimeout(captureDeadline);
			early.clear();
			if (event && browser && !browser.write(JSON.stringify(event), event.type === "error") && event.type === "final") {
				event = { type: "error", code: "capacity" };
				browser.write(JSON.stringify(event), true);
			}
			// Use only fixed outcome categories and measured timings, never event payloads.
			const now = performance.now();
			const reason = event?.type === "error" ? event.code : undefined;
			if (session !== undefined) {
				const outcome = reason ? `failed: ${reason}` : event ? "completed" : immediate ? "stopped at shutdown" : "canceled";
				log(reason ? "warning" : "info", "dictation", `Session ${session} ${outcome}`, {
					session, phase: settledPhase, reason,
					durationMs: Math.round(now - startedAt),
					setupMs: readyAt === undefined ? undefined : Math.round(readyAt - startedAt),
					audioMs: Math.round(audioBytes * 1000 / (SAMPLE_RATE * 2)),
					finalizeMs: finishAt === undefined ? undefined : Math.round(now - finishAt),
				});
			} else if (reason && browser && now - (lastRejectedLog.get(reason) ?? -Infinity) >= REJECT_LOG_INTERVAL_MS) {
				// Rejected attempts are not covered by the provider start budget; avoid flooding the log ring.
				lastRejectedLog.set(reason, now);
				log("warning", "dictation", `Session rejected: ${reason}`, { phase: settledPhase, reason });
			}
			browser?.close();
			browser = undefined;
			if (!upstream) return release();
			upstream.removeEventListener("open", onOpen);
			upstream.removeEventListener("message", onProviderMessage);
			upstream.removeEventListener("error", onNetwork);
			upstream.removeEventListener("close", onNetwork);
			upstream.removeEventListener("capacity", onCapacity);
			upstream.removeEventListener("provider", onProviderFault);
			upstream.close(immediate || settledPhase === "starting");
		}

		function arm(ms: number) {
			clearTimeout(wait);
			wait = setTimeout(() => fail("timeout"), ms).unref();
		}

		function sendProvider(event: object) {
			if (upstream?.readyState !== WebSocket.OPEN) return fail("network");
			const wire = JSON.stringify(event);
			if (upstream.bufferedAmount + Buffer.byteLength(wire) > MAX_UPSTREAM_QUEUE_BYTES) return fail("capacity");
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
					audio: { input: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, transcription: { model, ...(model === "gpt-live-transcribe" && languages.length ? { languages } : {}) }, turn_detection: null } },
				},
			});
		}

		function onNetwork() { fail("network"); }
		function onCapacity() { fail("capacity"); }
		function onProviderFault() { fail("provider"); }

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
				readyAt = performance.now();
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
				finishAt = performance.now();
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
		let languages: string[];
		try {
			const parsed = parseDictationLanguages(new URL(req.url ?? "", "http://internal").searchParams.get("languages"));
			if (parsed === undefined) {
				rejectUpgrade(socket, 400, "invalid dictation language");
				return;
			}
			languages = parsed;
		} catch {
			rejectUpgrade(socket, 400, "invalid dictation language");
			return;
		}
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
		active.add(shutdown);
		starts.push(now);
		startedAt = now;
		session = nextSession++;
		log("info", "dictation", `Session ${session} started`, { session, provider: "openai" });
		arm(STARTUP_MS);
		try {
			upstream = connect(OPENAI_URL, { headers: { Authorization: `Bearer ${key}` } });
			// Browser teardown and native close are not proof that the upstream worker has exited.
			void upstream.exited.then(release);
			upstream.addEventListener("open", onOpen);
			upstream.addEventListener("message", onProviderMessage);
			upstream.addEventListener("error", onNetwork);
			upstream.addEventListener("close", onNetwork);
			upstream.addEventListener("capacity", onCapacity);
			upstream.addEventListener("provider", onProviderFault);
			if (upstream.readyState === WebSocket.OPEN) onOpen();
			else if (upstream.readyState !== WebSocket.CONNECTING) onNetwork();
		} catch {
			fail("network");
		}
	}

	return { attach, stop: () => { for (const shutdown of active) shutdown(); } };
}
