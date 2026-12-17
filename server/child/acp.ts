import { spawn } from "node:child_process";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { isolateAgentProcessGroup } from "../agent-scratch.ts";

export type AcpConfigChoice = { value: string; name: string; description?: string };
export type AcpConfigOption = {
	id: string;
	name: string;
	type: "select";
	category?: string;
	description?: string;
	currentValue: string;
	options: AcpConfigChoice[];
};
export type AcpCommand = { name: string; description: string; input?: { hint: string } | null };
export type AcpUsage = {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	thoughtTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
};
export type AcpImage = { mimeType: string; data: string };
export type AcpContent = { type: "text"; text: string } | ({ type: "image" } & AcpImage) | {
	type: "audio" | "resource" | "resource_link"; [key: string]: unknown;
};
export type AcpToolCallUpdate = {
	toolCallId: string;
	title?: string;
	kind?: string;
	status?: "pending" | "in_progress" | "completed" | "failed";
	content?: (
		{ type: "content"; content: AcpContent }
		| { type: "diff"; path: string; oldText?: string | null; newText: string }
		| { type: "terminal"; terminalId: string }
	)[];
	locations?: { path: string; line?: number }[];
	rawInput?: unknown;
	rawOutput?: unknown;
	_meta?: Record<string, unknown>;
};
export type AcpSessionUpdate =
	| { sessionUpdate: "user_message_chunk" | "agent_thought_chunk" | "agent_message_chunk"; content: AcpContent }
	| ({ sessionUpdate: "tool_call" | "tool_call_update" } & AcpToolCallUpdate)
	| { sessionUpdate: "config_option_update"; configOptions: AcpConfigOption[] }
	| { sessionUpdate: "available_commands_update"; availableCommands: AcpCommand[] }
	| { sessionUpdate: "usage_update"; used: number; size: number; cost?: { amount: number; currency: string }; _meta?: Record<string, unknown> }
	| { sessionUpdate: "current_mode_update"; currentModeId: string };
export type AcpModel = { modelId: string; name: string; description?: string };
export type AcpTier = { id: string; name: string; upgradeUri?: string };
export type AcpSessionResult = {
	sessionId: string;
	models?: { currentModelId: string; availableModels: AcpModel[] };
	modes?: { currentModeId: string; availableModes: { id: string; name: string; description?: string }[] };
	configOptions?: AcpConfigOption[];
	tier?: AcpTier;
};
export type AcpMcpServerConfig =
	| { name: string; type: "http" | "sse"; url: string; headers: { name: string; value: string }[] }
	| { name: string; type?: "stdio"; command: string; args: string[]; env: { name: string; value: string }[] };
export type AcpClientOptions = {
	onUpdate?: (update: AcpSessionUpdate, sessionId: string) => void;
	initializeTimeoutMs?: number;
	sessionTimeoutMs?: number;
	configTimeoutMs?: number;
	closeTimeoutMs?: number;
	maxFrameBytes?: number;
};
type OpenSessionOptions = {
	sessionId?: string;
	cwd: string;
	mcpServers: readonly AcpMcpServerConfig[];
	eagerMcpServers?: readonly string[];
	systemPromptAppend?: string;
};
type WireSession = Partial<Omit<AcpSessionResult, "tier">> & { _meta?: { antigravity?: { tier?: AcpTier } } };
type InitializeResult = { protocolVersion: number; agentCapabilities?: unknown; agentInfo?: { name: string; version?: string } };
type PromptResult = { stopReason: string; usage?: AcpUsage };
type RpcResponse = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
type Pending = { respond: (response: RpcResponse) => void; reject: (error: Error) => void };

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_CHARS = 4_096;
const SHUTDOWN_GRACE_MS = 250;
const replayUpdates = new Set(["user_message_chunk", "agent_thought_chunk", "agent_message_chunk", "tool_call", "tool_call_update"]);
const liveUpdates = new Set(["config_option_update", "available_commands_update", "usage_update", "current_mode_update"]);
const detached = new WeakSet<ChildProcess>();

export function spawnAcpProcess({ cwd, env }: { cwd: string; env?: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
	const bin = process.env.PI_STUDIO_AGY_BIN || process.env.AGY_BIN || "agy";
	const child = spawn(bin, ["acp", "--dangerously-skip-permissions"], {
		cwd, env, shell: false, detached: isolateAgentProcessGroup, stdio: ["pipe", "pipe", "pipe"],
	});
	if (isolateAgentProcessGroup) detached.add(child);
	return child;
}

export class AcpRpcError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(method: string, code: number, message: string, data?: unknown) {
		super(`${method}: ${message}`);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Owns the pipes and lifetime of one ACP process. Always close or terminate it when done. */
export class AcpClient {
	private readonly child: ChildProcess;
	private readonly input: NonNullable<ChildProcess["stdin"]>;
	private readonly options: AcpClientOptions;
	private readonly maxFrameBytes: number;
	private readonly pending = new Map<number, Pending>();
	private readonly replaying = new Set<string>();
	private nextId = 0;
	private parts: Buffer[] = [];
	private bytes = 0;
	private stderr = "";
	private failure?: Error;
	private closed = false;
	private shutdown?: Promise<void>;

	constructor(child: ChildProcess, options: AcpClientOptions = {}) {
		if (!child.stdin || !child.stdout || !child.stderr) throw new Error("ACP requires piped stdin, stdout and stderr");
		this.child = child;
		this.input = child.stdin;
		this.options = options;
		this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
		child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			this.stderr = (this.stderr + text).slice(-STDERR_TAIL_CHARS);
		});
		for (const stream of [child.stdin, child.stdout, child.stderr]) {
			stream.on("error", error => this.fail(this.diagnostic(`agy ACP stream failed: ${error.message}`, error)));
		}
		child.on("error", error => this.fail(this.diagnostic(`agy ACP could not start: ${error.message}`, error)));
		let exitTimer: NodeJS.Timeout | undefined;
		child.once("exit", (code, signal) => {
			// Drain final frames and stderr before failing. Inherited pipes can outlive agy, so don't
			// depend on them closing to settle a request whose child has already exited.
			exitTimer = setTimeout(() => this.fail(this.diagnostic(`agy ACP exited (${signal ?? code})`)), SHUTDOWN_GRACE_MS);
		});
		child.once("close", (code, signal) => {
			this.closed = true;
			clearTimeout(exitTimer);
			this.fail(this.diagnostic(`agy ACP exited (${signal ?? code})`));
		});
	}

	private diagnostic(message: string, cause?: Error): Error {
		const tail = this.stderr.trim();
		return new Error(tail ? `${message}\n${tail}` : message, { cause });
	}

	private fail(error: Error): void {
		if (this.failure) return;
		this.failure = error;
		this.parts = [];
		this.bytes = 0;
		for (const pending of this.pending.values()) pending.reject(error);
	}

	private read(chunk: Buffer): void {
		for (let offset = 0; offset < chunk.length && !this.failure;) {
			const newline = chunk.indexOf(10, offset);
			const end = newline < 0 ? chunk.length : newline;
			this.bytes += end - offset;
			if (this.bytes > this.maxFrameBytes) {
				this.fail(this.diagnostic(`agy ACP frame exceeds ${this.maxFrameBytes} bytes`));
				void this.terminate();
				return;
			}
			if (end > offset) this.parts.push(chunk.subarray(offset, end));
			if (newline < 0) return;
			const line = (this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.bytes)).toString("utf8");
			this.parts = [];
			this.bytes = 0;
			this.receive(line);
			offset = newline + 1;
		}
	}

	private receive(line: string): void {
		if (!line.trim()) return;
		let frame: unknown;
		try { frame = JSON.parse(line); }
		catch {
			this.fail(this.diagnostic("agy ACP sent invalid JSON on stdout"));
			void this.terminate();
			return;
		}
		if (!object(frame) || frame.jsonrpc !== "2.0") return;
		if (typeof frame.method === "string") {
			if (typeof frame.id === "number" || typeof frame.id === "string" || frame.id === null) {
				// No client capabilities were advertised. Reply to unsupported requests so agy cannot hang on one.
				void this.write({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not found" } }).catch(() => {});
				return;
			}
			const params = frame.params;
			if (frame.method !== "session/update" || !object(params) || typeof params.sessionId !== "string" || !object(params.update)) return;
			const kind = params.update.sessionUpdate;
			if (typeof kind !== "string") return;
			if (liveUpdates.has(kind) || (replayUpdates.has(kind) && !this.replaying.has(params.sessionId))) {
				try { this.options.onUpdate?.(params.update as AcpSessionUpdate, params.sessionId); }
				catch (error) {
					this.fail(this.diagnostic(`agy ACP update handler failed: ${String(error)}`));
					void this.terminate();
				}
			}
			return;
		}
		if (typeof frame.id !== "number") return;
		const pending = this.pending.get(frame.id);
		if (!pending) return;
		if (object(frame.error) && typeof frame.error.code === "number" && typeof frame.error.message === "string") {
			pending.respond({ error: { code: frame.error.code, message: frame.error.message, data: frame.error.data } });
		} else if (Object.hasOwn(frame, "result")) {
			pending.respond({ result: frame.result });
		} else {
			pending.reject(this.diagnostic("agy ACP sent an invalid response"));
		}
	}

	private write(frame: object): Promise<void> {
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => {
			this.input.write(`${JSON.stringify(frame)}\n`, error => {
				if (error) reject(this.diagnostic(`agy ACP write failed: ${error.message}`, error));
				else resolve();
			});
		});
	}

	private request<T>(method: string, params: object, timeoutMs?: number, onResponse?: () => void): Promise<T> {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
				pending.reject(this.diagnostic(`agy ACP ${method} timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			const settle = () => {
				if (!this.pending.delete(id)) return false;
				clearTimeout(timer);
				return true;
			};
			const pending: Pending = {
				respond: frame => {
					if (!settle()) return;
					onResponse?.();
					if ("error" in frame) reject(new AcpRpcError(method, frame.error.code, frame.error.message, frame.error.data));
					else resolve(frame.result as T);
				},
				reject: error => { if (settle()) reject(error); },
			};
			this.pending.set(id, pending);
			void this.write({ jsonrpc: "2.0", id, method, params }).catch(pending.reject);
		});
	}

	async initialize(): Promise<InitializeResult> {
		const result = await this.request<InitializeResult>("initialize", { protocolVersion: 1, clientCapabilities: {} }, this.options.initializeTimeoutMs ?? 10_000);
		if (result?.protocolVersion !== 1) throw new Error("agy ACP did not negotiate protocol version 1");
		return result;
	}

	async openSession({ sessionId, cwd, mcpServers, eagerMcpServers, systemPromptAppend }: OpenSessionOptions): Promise<AcpSessionResult> {
		const antigravity = {
			...(eagerMcpServers?.length ? { eagerMcpServers } : {}),
			...(systemPromptAppend ? { systemPrompt: { append: systemPromptAppend } } : {}),
		};
		const params = { cwd, mcpServers, ...(Object.keys(antigravity).length ? { _meta: { antigravity } } : {}) };
		const timeout = this.options.sessionTimeoutMs ?? 20_000;
		let result: WireSession;
		if (sessionId === undefined) {
			result = await this.request<WireSession>("session/new", params, timeout);
		} else {
			if (!sessionId) throw new Error("An ACP session ID cannot be empty");
			const attached = { sessionId, ...params };
			try {
				result = await this.request<WireSession>("session/resume", attached, timeout);
			} catch (error) {
				if (!(error instanceof AcpRpcError) || (error.code !== -32603 && error.code !== -32601)) throw error;
				this.replaying.add(sessionId);
				try {
					// Clear in the response handler, before any subsequent update in the same stdout chunk.
					result = await this.request<WireSession>("session/load", attached, timeout, () => this.replaying.delete(sessionId));
				} catch (loadError) {
					// If agy never replied, don't let an abandoned replay leak into a later turn.
					if (this.replaying.has(sessionId)) void this.terminate();
					throw loadError;
				}
			}
		}
		if (!object(result)) throw this.diagnostic("agy ACP returned an invalid session response");
		const id = sessionId ?? result.sessionId;
		if (typeof id !== "string" || !id || (sessionId && result.sessionId !== undefined && result.sessionId !== sessionId)) {
			throw this.diagnostic("agy ACP returned an invalid session ID");
		}
		return { sessionId: id, models: result.models, modes: result.modes, configOptions: result.configOptions, tier: result._meta?.antigravity?.tier };
	}

	async applyConfig({ sessionId, model, thinking, configOptions }: {
		sessionId: string; model?: string; thinking?: string; configOptions?: AcpConfigOption[];
	}): Promise<AcpConfigOption[] | undefined> {
		const timeout = this.options.configTimeoutMs ?? 5_000;
		const verify = (options: AcpConfigOption[], configId: string, value: string) => {
			if (options.find(option => option.id === configId)?.currentValue !== value) {
				throw new Error(`agy ACP did not apply ${configId}=${value}`);
			}
		};
		const setOption = async (configId: string, value: string) => {
			const result = await this.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", { sessionId, configId, value }, timeout);
			if (result?.configOptions !== undefined) {
				verify(result.configOptions, configId, value);
				configOptions = result.configOptions;
			}
		};
		let modelViaConfig = false;
		if (model !== undefined) {
			if (!configOptions || configOptions.some(option => option.id === "model")) {
				try {
					await setOption("model", model);
					modelViaConfig = true;
				} catch (error) {
					if (configOptions || !(error instanceof AcpRpcError) || error.code !== -32601) throw error;
				}
			}
			if (!modelViaConfig) {
				const result = await this.request<{ configOptions?: AcpConfigOption[] }>("session/set_model", { sessionId, modelId: model }, timeout);
				if (result?.configOptions !== undefined) {
					if (result.configOptions.some(option => option.id === "model")) verify(result.configOptions, "model", model);
					configOptions = result.configOptions;
				}
			}
		}
		if (thinking !== undefined) {
			const before = configOptions;
			await setOption("thought_level", thinking);
			if (modelViaConfig && model !== undefined && configOptions && configOptions !== before) verify(configOptions, "model", model);
		}
		return configOptions;
	}

	async prompt({ sessionId, text, images = [] }: { sessionId: string; text: string; images?: readonly AcpImage[] }): Promise<PromptResult> {
		const result = await this.request<PromptResult>("session/prompt", {
			sessionId, prompt: [{ type: "text", text }, ...images.map(({ mimeType, data }) => ({ type: "image", mimeType, data }))],
		});
		if (typeof result?.stopReason !== "string") throw this.diagnostic("agy ACP returned a prompt response without a stop reason");
		return { stopReason: result.stopReason, ...(result.usage === undefined ? {} : { usage: result.usage }) };
	}

	cancel(sessionId: string): Promise<void> {
		return this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	async close(sessionId: string, timeoutMs = this.options.closeTimeoutMs ?? 2_000): Promise<void> {
		try { await this.request("session/close", { sessionId }, timeoutMs); }
		finally { await this.terminate(); }
	}

	/** Shut down even if startup failed before a session ID existed. */
	terminate(): Promise<void> {
		return this.shutdown ??= this.stop();
	}

	private waitForClose(ms: number): Promise<boolean> {
		if (this.closed) return Promise.resolve(true);
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.child.off("close", close);
				resolve(false);
			}, ms);
			const close = () => { clearTimeout(timer); resolve(true); };
			this.child.once("close", close);
		});
	}

	private signal(signal: NodeJS.Signals): boolean {
		if (!this.child.pid) return false;
		try {
			if (detached.has(this.child)) return process.kill(-this.child.pid, signal);
			return this.child.kill(signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
			return this.child.kill(signal);
		}
	}

	private async stop(): Promise<void> {
		this.fail(this.diagnostic("agy ACP connection closed"));
		this.input.end();
		await this.waitForClose(SHUTDOWN_GRACE_MS);
		if (this.signal("SIGTERM")) {
			// A detached descendant may keep running even after agy's own pipes close.
			if (detached.has(this.child)) await delay(SHUTDOWN_GRACE_MS);
			else await this.waitForClose(SHUTDOWN_GRACE_MS);
			this.signal("SIGKILL");
		}
		if (!await this.waitForClose(SHUTDOWN_GRACE_MS)) {
			this.input.destroy();
			this.child.stdout?.destroy();
			this.child.stderr?.destroy();
		}
	}
}
