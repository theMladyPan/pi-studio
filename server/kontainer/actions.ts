/**
 * Kontainer actions: container lifecycle over the Engine API, compose / build /
 * pull / push / login through the runtime CLI (`execFile`, never a shell), and
 * the safe terminal commands the drawer opens in its terminal.
 */
import { execFile, spawn } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { discoverRuntimes, requestJson, resolveRuntime } from "./socket.ts";
import type { Runtime } from "./socket.ts";
import { asRecord, asString } from "./topology.ts";
import { log } from "../logs.ts";

export interface KontainerBoardLike {
	folder: string;
}

export interface ActionResult {
	ok: boolean;
	output?: string;
	error?: string;
	[key: string]: unknown;
}

export const ID_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
const IMAGE_ID_RE = /^[a-zA-Z0-9_.\-:@]{1,256}$/;
const IMAGE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/;
const TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/;

export function isValidId(value: unknown): boolean {
	return typeof value === "string" && ID_RE.test(value);
}

export function isValidImageId(value: unknown): boolean {
	return typeof value === "string" && IMAGE_ID_RE.test(value);
}

export function isValidImageRef(value: unknown): boolean {
	return typeof value === "string" && value.length <= 256 && IMAGE_REF_RE.test(value) && !value.startsWith("-") && !value.includes("..");
}

export function isValidTag(value: unknown): boolean {
	return typeof value === "string" && value.length <= 256 && TAG_RE.test(value) && !value.startsWith("-") && !value.includes("..");
}

/** Resolve `candidate` against the workspace folder; null when it escapes it. */
export function resolveInsideFolder(folder: string, candidate: string): string | null {
	if (!folder || !candidate) return null;
	const base = resolve(folder);
	const target = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate);
	const rel = relative(base, target);
	if (rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) return null;
	return target;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Podman Compose can reuse a container after its image tag moves. Explicit rebuilds replace it.
function composeUpFlags(opts: { build: boolean; detach: boolean; podman: boolean }): string[] {
	const flags: string[] = [];
	if (opts.detach) flags.push("-d");
	if (opts.build) {
		flags.push("--build");
		if (opts.podman) flags.push("--force-recreate");
	}
	return flags;
}

export interface ExecCommandOptions {
	cli?: string;
	folder?: string;
	podmanSocketPath?: string;
}

function unixUrl(socketPath: string): string {
	return `unix://${socketPath}`;
}

function pinnedEnv(socketPath: string): Record<string, string | undefined> {
	const url = unixUrl(socketPath);
	return { CONTAINER_HOST: url, DOCKER_HOST: url, CONTAINER_CONNECTION: undefined, DOCKER_CONTEXT: undefined };
}

/** The safe shell command the terminal drawer runs for `exec.cmd` actions. */
export function buildExecCommand(body: Record<string, unknown>, opts: ExecCommandOptions = {}): ActionResult {
	const cli = opts.cli ?? "docker";
	const mode = asString(body.mode);
	if (mode === "exec" || mode === "logs") {
		const id = body.id;
		if (!isValidId(id)) return { ok: false, error: "a valid container id is required" };
		const short = (id as string).slice(0, 12);
		const command = mode === "exec" ? `${cli} exec -it ${short} sh` : `${cli} logs -f --tail 100 ${short}`;
		return { ok: true, command };
	}
	if (mode === "run") {
		const image = body.image;
		if (typeof image !== "string" || image.startsWith("-") || (!isValidImageRef(image) && !isValidImageId(image))) return { ok: false, error: "a valid image reference is required" };
		return { ok: true, command: `${cli} run --rm -it ${shellQuote(image as string)} sh` };
	}
	if (mode === "compose-logs") {
		const composeFile = typeof body.composeFile === "string" ? body.composeFile : "";
		if (composeFile) {
			const inside = opts.folder ? resolveInsideFolder(opts.folder, composeFile) : null;
			if (!inside) return { ok: false, error: "compose file must be inside the workspace folder" };
			return { ok: true, command: `${cli} compose -f ${shellQuote(inside)} logs -f` };
		}
		return { ok: true, command: `${cli} compose logs -f` };
	}
	if (mode === "compose-up") {
		// Attached `up` blocks until the stack stops, so it belongs in the terminal
		// the user can interrupt, never in a server call with a timeout.
		const composeFile = typeof body.composeFile === "string" ? body.composeFile : "";
		let fileArg = "";
		if (composeFile) {
			const inside = opts.folder ? resolveInsideFolder(opts.folder, composeFile) : null;
			if (!inside) return { ok: false, error: "compose file must be inside the workspace folder" };
			fileArg = ` -f ${shellQuote(inside)}`;
		}
		const socket = cli === "podman" && body.build === true ? opts.podmanSocketPath : undefined;
		const flags = composeUpFlags({ detach: body.detach === true, build: body.build === true, podman: !!socket });
		const flagArg = flags.length > 0 ? ` ${flags.join(" ")}` : "";
		if (socket) {
			const url = unixUrl(socket);
			return { ok: true, command: `env -u CONTAINER_CONNECTION -u DOCKER_CONTEXT CONTAINER_HOST=${shellQuote(url)} DOCKER_HOST=${shellQuote(url)} ${cli} --url ${shellQuote(url)} compose${fileArg} up${flagArg}` };
		}
		return { ok: true, command: `${cli} compose${fileArg} up${flagArg}` };
	}
	return { ok: false, error: `unknown exec mode: ${mode || "(none)"}` };
}

// ---------- CLI execution ----------

export interface RunResult {
	code: number;
	output: string;
}

interface RunOptions { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }
export type Runner = (cli: string, args: string[], opts: RunOptions) => Promise<RunResult>;

export function execFileRunner(cli: string, args: string[], opts: RunOptions): Promise<RunResult> {
	const command = [cli, ...args].join(" ");
	const startedAt = Date.now();
	const env = opts.env ? { ...process.env, ...opts.env } : undefined;
	return new Promise((resolvePromise) => {
		execFile(cli, args, { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
			const output = [stdout, stderr].filter((part) => part && part.length > 0).join("");
			const code = error ? (typeof asRecord(error as unknown).code === "number" ? (asRecord(error as unknown).code as number) : 1) : 0;
			// What the human's Docker or Podman was asked and what it answered. A failure carries the
			// engine's own sentence, which is the whole reason to look in the drawer.
			log(code === 0 ? "info" : "error", cli, `${command}${code === 0 ? "" : ` · ${(output || command).trim().split("\n")[0]?.slice(0, 300) ?? ""}`}`, {
				cmd: command,
				cwd: opts.cwd,
				exit: code,
				dur: Date.now() - startedAt,
			}, output || undefined);
			resolvePromise({ code, output: code === 0 ? output : output || (error as Error).message });
		});
	});
}

/** `login` with the password on stdin only — never in argv, never in logs. */
function loginRunner(cli: string, args: string[], password: string, cwd: string, timeoutMs: number): Promise<RunResult> {
	// What the drawer shows is the command as it was written; the password rides stdin and never argv.
	const command = [cli, ...args].join(" ");
	const startedAt = Date.now();
	const answered = (code: number, output: string) => {
		log(code === 0 ? "info" : "error", cli, `${command}${code === 0 ? "" : ` · ${output.trim().split("\n")[0]?.slice(0, 300) ?? ""}`}`, {
			cmd: command,
			cwd,
			exit: code,
			dur: Date.now() - startedAt,
		}, output || undefined);
		return { code, output };
	};
	return new Promise((resolvePromise) => {
		const child = spawn(cli, args, { cwd, timeout: timeoutMs });
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
		child.on("error", (error) => resolvePromise(answered(1, output || error.message)));
		child.on("close", (code) => resolvePromise(answered(code ?? 1, output)));
		child.stdin.on("error", () => {});
		child.stdin.end(password);
	});
}

function cliResult(result: RunResult): ActionResult {
	if (result.code === 0) return { ok: true, output: result.output };
	return { ok: false, output: result.output, error: result.output.trim() || `command exited with code ${result.code}` };
}

// ---------- dispatch ----------

export interface HandleActionOptions {
	runtimes?: Runtime[];
	run?: Runner;
	/** Test seam: login runner override. */
	login?: (cli: string, args: string[], password: string, cwd: string, timeoutMs: number) => Promise<RunResult>;
}

const LIFECYCLE: Record<string, { method: string; suffix: string }> = {
	start: { method: "POST", suffix: "/start" },
	stop: { method: "POST", suffix: "/stop" },
	restart: { method: "POST", suffix: "/restart" },
	kill: { method: "POST", suffix: "/kill" },
	remove: { method: "DELETE", suffix: "" },
};

/** The container's name, so the daemon log can say `restart container chatbot (9935864b)` instead of an id. Best effort: a container already gone simply has no name to give. */
async function containerName(runtime: Runtime, id: string): Promise<string | null> {
	try {
		const inspected = asRecord(await requestJson(runtime, `/containers/${encodeURIComponent(id)}/json`));
		const name = asString(inspected.Name) || asString(inspected.name);
		return name ? name.replace(/^\//, "") : null;
	} catch {
		return null;
	}
}

/** An image's first tag, so the daemon log says `remove image app:latest` instead of a digest. Best effort, like the container name above. */
async function imageTag(runtime: Runtime, id: string): Promise<string | null> {
	try {
		const inspected = asRecord(await requestJson(runtime, `/images/${encodeURIComponent(id)}/json`));
		const tags = Array.isArray(inspected.RepoTags) ? inspected.RepoTags.filter((tag): tag is string => typeof tag === "string") : [];
		return tags.find((tag) => tag !== "<none>:<none>") ?? null;
	} catch {
		return null;
	}
}

// A custom Docker socket can forward to Podman without resolving to a known socket path.
async function unfilteredPruneError(runtime: Runtime): Promise<string | null> {
	const restricted = "unfiltered image prune is not allowed on Podman; select its Podman socket for age-based cleanup";
	if (runtime.kind === "podman") return restricted;
	try {
		const version = asRecord(await requestJson(runtime, "/version"));
		const components = Array.isArray(version.Components) ? version.Components : [];
		if (components.some((component) => /podman/i.test(asString(asRecord(component).Name)))) return restricted;
		if (asString(version.Version)) return null;
	} catch {}
	return "unfiltered prune refused: cannot verify runtime via /version";
}

export async function handleAction(board: KontainerBoardLike, rawBody: unknown, opts: HandleActionOptions = {}): Promise<ActionResult> {
	const body = asRecord(rawBody);
	const action = asString(body.action);
	if (!action) return { ok: false, error: "an action is required" };
	const folder = board.folder ?? "";

	const runtimes = opts.runtimes ?? discoverRuntimes();
	const runtime = resolveRuntime(runtimes, typeof body.runtime === "string" ? body.runtime : null);
	// Discovery IDs can be reassigned. A confirmed action must still name the same socket.
	const hasSocket = body.runtimeSocket !== undefined;
	if (hasSocket && (!runtime || body.runtime !== runtime.id || body.runtimeSocket !== runtime.socketPath)) {
		return { ok: false, error: "runtimeSocket does not match the selected runtime" };
	}
	const podmanSocketPath = hasSocket && runtime?.kind === "podman" ? runtime.socketPath : undefined;
	if (action === "exec.cmd") return buildExecCommand(body, { cli: runtime?.cli ?? "docker", folder, podmanSocketPath });
	if (!runtime) return { ok: false, error: "no Docker or Podman socket found" };
	const run = opts.run ?? execFileRunner;
	const cli = runtime.cli;

	if (action in LIFECYCLE) {
		const id = body.id;
		if (!isValidId(id)) return { ok: false, error: "a valid container id is required" };
		const spec = LIFECYCLE[action];
		const name = await containerName(runtime, id as string);
		try {
			const payload = await requestJson(runtime, `/containers/${encodeURIComponent(id as string)}${spec.suffix}`, { method: spec.method, label: name ?? undefined, cwd: folder || undefined });
			return { ok: true, output: typeof payload === "string" ? payload : payload === null ? "" : JSON.stringify(payload) };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	if (action === "recreate") {
		const id = body.id;
		if (!isValidId(id)) return { ok: false, error: "a valid container id is required" };
		let labels: Record<string, unknown>;
		try {
			const inspected = asRecord(await requestJson(runtime, `/containers/${encodeURIComponent(id as string)}/json`));
			labels = asRecord(asRecord(inspected.Config).Labels);
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		const workingDir = asString(labels["com.docker.compose.project.working_dir"]);
		const service = asString(labels["com.docker.compose.service"]);
		if (!workingDir || !service) {
			return { ok: false, error: "this container was not started by compose, so it cannot be recreated" };
		}
		if (!folder) return { ok: false, error: "this workspace has no folder" };
		// Recreating runs compose in the stack's own directory, so that directory has to be one this board owns.
		const inside = resolveInsideFolder(folder, workingDir);
		if (!inside) return { ok: false, error: "container compose working_dir is outside current workspace" };
		return cliResult(await run(cli, ["compose", "up", "-d", "--no-deps", "--force-recreate", service], { cwd: inside, timeoutMs: 120_000 }));
	}

	if (action === "compose.up" || action === "compose.restart" || action === "compose.down") {
		const args: string[] = ["compose"];
		const composeFile = typeof body.file === "string" ? body.file : typeof body.composeFile === "string" ? body.composeFile : "";
		if (composeFile) {
			const inside = resolveInsideFolder(folder, composeFile);
			if (!inside) return { ok: false, error: "compose file must be inside the workspace folder" };
			args.push("-f", inside);
		}
		const project = typeof body.project === "string" ? body.project : "";
		if (project) {
			if (!isValidId(project)) return { ok: false, error: "a valid compose project name is required" };
			args.push("-p", project);
		}
		const verb = action === "compose.up" ? "up" : action === "compose.restart" ? "restart" : "down";
		args.push(verb);
		if (verb === "up") {
			// Attached `up` blocks, so a server call must stay detached; the drawer's
			// attached variants go through the terminal (`exec.cmd` compose-up) instead.
			if (body.detach === false) return { ok: false, error: "attached compose up runs in the terminal, not here" };
			args.push(...composeUpFlags({ detach: true, build: body.build === true, podman: !!podmanSocketPath }));
		}
		if (verb === "down") {
			if (body.volumes === true) args.push("-v");
			if (body.rmi !== undefined && body.rmi !== "" && typeof body.rmi !== "string") return { ok: false, error: 'rmi must be "local" or "all"' };
			const rmi = typeof body.rmi === "string" ? body.rmi : "";
			if (rmi) {
				if (rmi !== "local" && rmi !== "all") return { ok: false, error: 'rmi must be "local" or "all"' };
				args.push("--rmi", rmi);
			}
		}
		if (!folder) return { ok: false, error: "this workspace has no folder" };
		// A build can legitimately run minutes; the plain verbs keep the short cap.
		const timeoutMs = verb === "up" && body.build === true ? 600_000 : 120_000;
		if (verb === "up" && body.build === true && podmanSocketPath) {
			const url = unixUrl(podmanSocketPath);
			return cliResult(await run(cli, ["--url", url, ...args], { cwd: folder, timeoutMs, env: pinnedEnv(podmanSocketPath) }));
		}
		return cliResult(await run(cli, args, { cwd: folder, timeoutMs }));
	}

	if (action === "build") {
		const tag = body.tag;
		if (!isValidTag(tag)) return { ok: false, error: "a valid image tag is required" };
		const args: string[] = ["build"];
		const dockerfile = typeof body.dockerfile === "string" ? body.dockerfile : "";
		if (dockerfile) {
			const inside = resolveInsideFolder(folder, dockerfile);
			if (!inside) return { ok: false, error: "dockerfile must be inside the workspace folder" };
			args.push("-f", inside);
		}
		if (body.noCache === true) args.push("--no-cache");
		let buildContext = ".";
		if (typeof body.context === "string" && body.context) {
			const insideContext = resolveInsideFolder(folder, body.context);
			if (!insideContext) return { ok: false, error: "build context must be inside the workspace folder" };
			buildContext = insideContext;
		}
		args.push("-t", tag as string, buildContext);
		if (!folder) return { ok: false, error: "this workspace has no folder" };
		return cliResult(await run(cli, args, { cwd: folder, timeoutMs: 120_000 }));
	}

	if (action === "image.pull" || action === "image.push") {
		const image = body.image;
		if (!isValidImageRef(image)) return { ok: false, error: "a valid image reference is required" };
		const verb = action === "image.pull" ? "pull" : "push";
		return cliResult(await run(cli, [verb, image as string], { cwd: folder || "/", timeoutMs: 120_000 }));
	}

	if (action === "image.search") {
		const term = asString(body.term);
		if (!term) return { ok: false, error: "a search term is required" };
		try {
			const results = await requestJson(runtime, `/images/search?term=${encodeURIComponent(term)}&limit=20`);
			return { ok: true, results };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	if (action === "image.remove") {
		const id = body.id;
		if (!isValidImageId(id)) return { ok: false, error: "a valid image id is required" };
		const query = body.force === true ? "?force=1" : "";
		const label = typeof body.image === "string" && body.image ? body.image : (await imageTag(runtime, id as string)) ?? undefined;
		try {
			const payload = await requestJson(runtime, `/images/${encodeURIComponent(id as string)}${query}`, { method: "DELETE", label, cwd: folder || undefined });
			return { ok: true, output: payload === null ? "" : JSON.stringify(payload) };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	if (action === "registry.login") {
		const username = asString(body.username);
		const password = asString(body.password);
		if (!username || username.startsWith("-")) return { ok: false, error: "a username is required" };
		if (!password) return { ok: false, error: "a password is required" };
		const server = asString(body.server);
		if (server && (server.startsWith("-") || server.includes(" "))) return { ok: false, error: "invalid registry server" };
		const args: string[] = ["login"];
		if (server) args.push(server);
		args.push("-u", username, "--password-stdin");
		const login = opts.login ?? loginRunner;
		const result = await login(cli, args, password, folder || "/", 30_000);
		if (result.code === 0) return { ok: true, output: result.output };
		return { ok: false, output: result.output, error: result.output.trim() || "login failed" };
	}

	if (action === "prune") {
		const target = asString(body.target);
		const targets: string[] = target === "all" ? ["images", "containers", "volumes"] : [target];
		if (!["images", "containers", "volumes", "all"].includes(target)) {
			return { ok: false, error: 'target must be "images", "containers", "volumes" or "all"' };
		}
		// Never let an engine-wide age-filtered prune fall back to another socket.
		let olderThanHours: number | null = null;
		if (body.olderThanHours !== undefined) {
			const raw = body.olderThanHours;
			if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 8760) {
				return { ok: false, error: "olderThanHours must be an integer between 1 and 8760" };
			}
			if (target !== "images") {
				return { ok: false, error: 'olderThanHours is only allowed with target "images"' };
			}
			if (!podmanSocketPath) {
				return { ok: false, error: "olderThanHours requires an explicitly requested Podman runtime and matching runtimeSocket" };
			}
			olderThanHours = raw;
		}
		if (olderThanHours === null && (target === "images" || target === "all")) {
			const pruneError = await unfilteredPruneError(runtime);
			if (pruneError) return { ok: false, error: pruneError };
		}
		let reclaimedBytes = 0;
		const parts: string[] = [];
		try {
			for (const name of targets) {
				const age = olderThanHours === null ? null : `${olderThanHours}h`;
				const query = age === null ? "" : `?filters=${encodeURIComponent(JSON.stringify({ dangling: ["true"], until: [age] }))}`;
				const payload = asRecord(await requestJson(runtime, `/${name}/prune${query}`, {
					method: "POST", body: "{}", cwd: folder || undefined,
					...(age === null ? {} : { timeoutMs: 120_000, label: `dangling images older than ${age}` }),
				}));
				const space = payload.SpaceReclaimed;
				if (typeof space === "number") reclaimedBytes += space;
				parts.push(`${name}: ${JSON.stringify(payload)}`);
			}
		} catch (error) {
			return { ok: false, reclaimedBytes, error: error instanceof Error ? error.message : String(error) };
		}
		return { ok: true, reclaimedBytes, output: parts.join("\n") };
	}

	return { ok: false, error: `unknown action: ${action}` };
}
