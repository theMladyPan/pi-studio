import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";

/**
 * The one launcher every route test used to carry as its own copy of: start the daemon the way a
 * human starts it, on its own state folder, and wait for the line that says it listens. `launchDaemon`
 * hands the child back at once for suites that need it before readiness; `bootDaemon` waits for the line.
 */
export type Daemon = { child: ChildProcess; noise: string[]; base: string; token: string };

export const LISTENING_PATTERN = /listening on (http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+)/;

/** How much stderr a failed start reports, so a noisy daemon cannot flood a test failure. */
export const DAEMON_DIAGNOSTIC_TAIL = 400;

export function diagnosticTail(noise: string[]): string {
	return noise.join("").slice(-DAEMON_DIAGNOSTIC_TAIL);
}

/**
 * Wait for the line that says the daemon listens, on a child whose stderr the caller already feeds
 * into `noise`. The timer always goes away with the outcome; a timeout asks the child to end, so
 * a failed start never leaves a daemon behind, and an early exit or a spawn error reports the
 * bounded tail rather than everything the daemon said.
 */
export function waitForListeningLine(child: ChildProcess, noise: string[], timeoutMs = 20_000): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		let seen = "";
		let settled = false;
		const onData = (chunk: Buffer | string) => {
			seen += String(chunk);
			const match = LISTENING_PATTERN.exec(seen);
			if (match) settle(() => resolve(match[1]));
		};
		const onExit = (code: number | null) => settle(() => reject(new Error(`the daemon exited with ${code}: ${diagnosticTail(noise)}`)));
		const onError = (error: Error) => settle(() => reject(new Error(`the daemon could not start: ${error.message}: ${diagnosticTail(noise)}`)));
		const cleanup = () => {
			clearTimeout(timer);
			child.stdout?.removeListener("data", onData);
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
		};
		function settle(after: () => void) {
			if (settled) return;
			settled = true;
			cleanup();
			after();
		}
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// The child is already gone; the rejection below is the outcome that matters.
			}
			settle(() => reject(new Error(`no listening line in ${timeoutMs / 1000}s: ${diagnosticTail(noise)}`)));
		}, timeoutMs);
		child.stdout?.on("data", onData);
		child.on("exit", onExit);
		child.on("error", onError);
	});
}

export type BootDaemonOptions = {
	repo: string;
	state: string;
	env?: Record<string, string>;
	timeoutMs?: number;
};

/**
 * Start a daemon the way a human starts it, and hand the child back at once: `ready` settles with
 * the listening url, or rejects when the start failed. `bootDaemon` below is this with the wait
 * folded in; suites that need the handle before readiness keep this form.
 */
export function launchDaemon({ repo, state, env = {}, timeoutMs }: BootDaemonOptions) {
	const child = spawn(process.execPath, [join(repo, "server.ts"), "--no-open"], {
		cwd: repo,
		env: { ...process.env, PI_STUDIO_STATE: state, PI_STUDIO_PORT: "", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const noise: string[] = [];
	child.stderr?.on("data", (chunk) => noise.push(String(chunk)));
	const ready = waitForListeningLine(child, noise, timeoutMs).catch((error) => {
		try {
			child.kill();
		} catch {
			// Already gone; the original failure is the one to report.
		}
		throw error;
	});
	return { child, noise, ready };
}

/**
 * One daemon on its own state folder, started the way a human starts it. Nothing here is spawned
 * from a thread, so no `pi` child ever runs and no model is called — except where a test passes
 * `env` to put a stub `pi` in the daemon's way. `PI_STUDIO_PORT: ""` pins the ephemeral port and
 * `env` wins over it; fixture folders such as a throwaway HOME are passed through `env` by the
 * caller, who owns them.
 */
export async function bootDaemon(options: BootDaemonOptions): Promise<Daemon> {
	const { child, noise, ready } = launchDaemon(options);
	const url = await ready;
	const parsed = new URL(url);
	return { child, noise, base: parsed.origin, token: parsed.searchParams.get("token") ?? "" };
}
