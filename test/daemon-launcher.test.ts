import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { bootDaemon, diagnosticTail, launchDaemon, waitForListeningLine } from "../test-support/daemon.ts";
import { removeTree } from "../test-support/temp.ts";

/**
 * The shared launcher, proven without a real daemon: fake children first (readiness, early exit,
 * spawn error, timeout, bounded tail), then a real spawn of a fake `server.ts` so the env the
 * daemon inherits and the reaping of a failed start are covered too.
 */

type FakeStream = EventEmitter & { write: (chunk: string) => void };

function fakeChild(options: { exitOn?: string[] } = {}) {
	const stdout = new EventEmitter() as FakeStream;
	stdout.write = (chunk: string) => stdout.emit("data", Buffer.from(chunk));
	const stderr = new EventEmitter() as FakeStream;
	stderr.write = (chunk: string) => stderr.emit("data", Buffer.from(chunk));
	const signals: string[] = [];
	const exitOn = new Set(options.exitOn ?? ["SIGTERM", "SIGKILL"]);
	const child = new EventEmitter() as EventEmitter & {
		stdout: FakeStream;
		stderr: FakeStream;
		exitCode: number | null;
		signalCode: string | null;
		killed: boolean;
		kill: (signal?: string) => boolean;
	};
	child.stdout = stdout;
	child.stderr = stderr;
	child.exitCode = null;
	child.signalCode = null;
	child.killed = false;
	child.kill = (signal = "SIGTERM") => {
		const sig = String(signal);
		signals.push(sig);
		if (exitOn.has(sig)) {
			child.signalCode = sig;
			child.killed = true;
			queueMicrotask(() => child.emit("exit", null, sig));
		}
		return true;
	};
	return { child, stdout, stderr, signals };
}

const asChild = (child: unknown) => child as never;

function feedNoise(child: ReturnType<typeof fakeChild>, noise: string[]) {
	child.stderr.on("data", (chunk: Buffer) => noise.push(String(chunk)));
}

async function exits(child: unknown, timeoutMs = 2_000): Promise<void> {
	const childProcess = child as { exitCode: number | null; killed: boolean; once: (event: string, done: () => void) => void };
	if (childProcess.exitCode !== null || childProcess.killed) return;
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, timeoutMs);
		childProcess.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

/** A temp folder holding a `server.ts` that runs the given script, so the real spawn path is used. */
function fakeRepo(script: string) {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-daemon-fake-"));
	writeFileSync(join(folder, "server.ts"), script);
	return folder;
}

describe("the shared test launcher", () => {
	test("the diagnostic tail is bounded however much the daemon said", () => {
		const tail = diagnosticTail([`stderr start: ${"x".repeat(10_000)}`]);
		assert.equal(tail.length, 400);
		assert.ok(!tail.includes("stderr start"), "the oldest noise is the first to go");
	});

	test("a listening line resolves with the daemon's own url", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 5_000);
		fake.stdout.write("booting\nlistening on http://127.0.0.1:43210/?token=abcdef1234567890\n");
		assert.equal(await ready, "http://127.0.0.1:43210/?token=abcdef1234567890");
	});

	test("a token split across chunks resolves only at the newline, with the whole token", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 5_000);
		let settled = false;
		void ready.then(() => (settled = true), () => (settled = true));
		fake.stdout.write("listening on http://127.0.0.1:43210/?token=abcd");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(settled, false, "an incomplete line never resolves, even when its prefix already matches");
		fake.stdout.write("ef1234567890\n");
		assert.equal(await ready, "http://127.0.0.1:43210/?token=abcdef1234567890");
	});

	test("a listening line without its newline never resolves", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 50, 20);
		fake.stdout.write("listening on http://127.0.0.1:43210/?token=abcdef1234567890");
		await assert.rejects(ready, /no listening line in 0\.05s/);
		assert.deepEqual(fake.signals, ["SIGTERM"]);
	});

	test("an early exit rejects with the tail, not everything the daemon said", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 5_000);
		fake.stderr.write(`${"y".repeat(1_000)} fatal user error at the end`);
		fake.child.emit("exit", 3);
		await assert.rejects(ready, /the daemon exited with 3: .*fatal user error at the end/);
	});

	test("a spawn error rejects instead of hanging until the timeout", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 5_000);
		fake.child.emit("error", new Error("spawn ENOENT"));
		await assert.rejects(ready, /the daemon could not start: spawn ENOENT/);
	});

	test("a timeout asks the child to end and reports only the tail", async () => {
		const fake = fakeChild();
		const noise: string[] = [];
		feedNoise(fake, noise);
		fake.stderr.write(`${"z".repeat(1_000)} still starting at the end`);
		const ready = waitForListeningLine(asChild(fake.child), noise, 50, 20);
		await assert.rejects(ready, /no listening line in 0\.05s: .*still starting at the end/);
		assert.deepEqual(fake.signals, ["SIGTERM"], "the timed-out child gets one SIGTERM, and no SIGKILL once it exits");
		assert.equal(fake.child.signalCode, "SIGTERM", "the reject waits for the child to actually exit");
		assert.ok(diagnosticTail(noise).length <= 400);
	});

	test("a timeout escalates to SIGKILL when SIGTERM is ignored", async () => {
		const fake = fakeChild({ exitOn: ["SIGKILL"] });
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 30, 20);
		await assert.rejects(ready, /no listening line in 0\.03s/);
		assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(fake.child.signalCode, "SIGKILL", "the reject waits for the SIGKILL exit");
	});

	test("a timeout still rejects in bounded time when the child never exits", async () => {
		const fake = fakeChild({ exitOn: [] });
		const noise: string[] = [];
		feedNoise(fake, noise);
		const ready = waitForListeningLine(asChild(fake.child), noise, 30, 20);
		await assert.rejects(ready, /no listening line in 0\.03s/);
		assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(fake.child.signalCode, null, "the child never exited, yet the reject did not hang");
	});

	test("the daemon inherits its state folder and the caller's env", async () => {
		const repo = fakeRepo([
			"import { mkdirSync, writeFileSync } from \"node:fs\";",
			"import { join } from \"node:path\";",
			"const state = process.env.PI_STUDIO_STATE;",
			"mkdirSync(state, { recursive: true });",
			"writeFileSync(join(state, \"env.txt\"), [state, process.env.PI_STUDIO_PORT ?? \"unset\", process.env.FIXTURE_HOME ?? \"unset\"].join(\"\\n\"));",
			"console.log(\"listening on http://127.0.0.1:43999/?token=abcdef1234567890\");",
			"setInterval(() => {}, 1_000);",
		].join("\n") + "\n");
		const state = mkdtempSync(join(tmpdir(), "pi-studio-daemon-state-"));
		const daemon = await bootDaemon({ repo, state, env: { FIXTURE_HOME: "/fixture/home" } });
		try {
			assert.equal(daemon.base, "http://127.0.0.1:43999");
			assert.equal(daemon.token, "abcdef1234567890");
			const { readFileSync } = await import("node:fs");
			assert.equal(readFileSync(join(state, "env.txt"), "utf8"), `${state}\n\n/fixture/home`);
		} finally {
			daemon.child.kill();
			await exits(daemon.child);
			await removeTree(repo);
			await removeTree(state);
		}
	});

	test("a failed start reaps the child instead of leaving it running", async () => {
		const repo = fakeRepo([
			"console.error(\"q\".repeat(1_000), \"boom\");",
			"process.exit(1);",
		].join("\n") + "\n");
		const state = mkdtempSync(join(tmpdir(), "pi-studio-daemon-state-"));
		try {
			await assert.rejects(bootDaemon({ repo, state }), /the daemon exited with 1: .*boom/);
		} finally {
			await removeTree(repo);
			await removeTree(state);
		}
	});

	test("a hanging fake daemon is killed when its readiness times out", async () => {
		const repo = fakeRepo("console.error(\"too slow\");\nsetInterval(() => {}, 1_000);\n");
		const state = mkdtempSync(join(tmpdir(), "pi-studio-daemon-state-"));
		const { child, ready } = launchDaemon({ repo, state, timeoutMs: 200, stopGraceMs: 500 });
		try {
			await assert.rejects(ready, /no listening line/);
			assert.ok(child.exitCode !== null || child.signalCode !== null, "the timeout reject waits for the child to actually exit, not just signals it");
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exits(child);
			await removeTree(repo);
			await removeTree(state);
		}
	});
});
