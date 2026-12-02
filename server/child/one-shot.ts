/**
 * One single-answer pi run: no tools, no session, thinking off, one call, hard ceiling.
 *
 * Shared by the git error explanation (`git/gitgraph/explain.ts`) and the commit message draft
 * (`git/source-control.ts`), which each keep their own prompt, their own limits and their own way
 * of reading the answer. Only the run is shared, so the flag list, the working folder and the
 * failure words cannot drift apart between the two callers.
 *
 * The command is handed in and resolved by the caller, never looked up here: both originals took
 * `piCli()` from their own call site, and that seam is what a test hands an inert fixture through.
 * Only its shape is borrowed, as the `PiCli` type from `./pi-cli.ts`, which imports nothing but
 * node builtins, so the borrow cannot cycle.
 *
 * Known limitation, kept rather than fixed by this extraction: stdout is capped per chunk, not
 * per byte of answer. A chunk that carries the running total past the cap is dropped whole
 * instead of being cut to the cap, and because the total keeps counting it, nothing after it is
 * kept either; stderr has no cap at all and is held whole in memory until the child closes. Both
 * are the originals' habits, unchanged; changing either is its own careful commit, not a side
 * effect of sharing the run.
 */
import { spawn } from "node:child_process";
import type { PiCli } from "./pi-cli.ts";

/** What one call may spend: the timeout is the SIGKILL ceiling, the byte cap is how much of the answer is kept. */
export type OneShotLimits = { timeoutMs: number; maxBytes: number };

/** Ask pi one question and answer with everything it said, or reject with the words this call always rejected with. */
export function runOneShot(cli: PiCli, folder: string, prompt: string, model: string, limits: OneShotLimits): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			cli.command,
			[...cli.args, "-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--model", model, "--thinking", "off", prompt],
			{ cwd: folder, stdio: ["ignore", "pipe", "pipe"] },
		);
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let bytes = 0;
		const timer = setTimeout(() => child.kill("SIGKILL"), limits.timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes <= limits.maxBytes) out.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) return reject(new Error(Buffer.concat(err).toString().trim() || `pi stopped with ${code}`));
			resolve(Buffer.concat(out).toString());
		});
	});
}
