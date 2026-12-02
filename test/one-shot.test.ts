import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOneShot } from "../server/child/one-shot.ts";
import { EXPLAIN_BYTES, EXPLAIN_TIMEOUT_MS, runExplain } from "../server/git/gitgraph/explain.ts";

/**
 * The shared one-shot run, against inert node fixtures only: no model, no network, no real `pi`.
 * The fixture is a small script file this node runs, handed over as the cli, so each test proves
 * the flag list, the working folder or the failure words without ever starting pi. A script file
 * rather than `-e`, because node would read the flags after `-e` as its own options.
 *
 * The byte cap is deliberately not pinned here: how a pipe splits a write is the kernel's
 * timing, so where the cap falls is timing-dependent by nature. The chunk-handling limitation
 * is marked in the module, not asserted as a new claim.
 */

function scratchFolder(): { folder: string; cleanup: () => void } {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-oneshot-"));
	return { folder, cleanup: () => rmSync(folder, { recursive: true, force: true }) };
}

/** The inert cli: this very node, running the body written to a file in the folder. */
function fixtureCli(folder: string, body: string): { command: string; args: string[] } {
	const fixture = join(folder, "fixture.mjs");
	writeFileSync(fixture, body + String.fromCharCode(10));
	return { command: process.execPath, args: [fixture] };
}

test("a successful call answers with the fixture stdout, under the explanation's own limits", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		const answer = await runOneShot(fixtureCli(folder, 'process.stdout.write("hello from the fixture")'), folder, "the prompt", "test-model", {
			timeoutMs: EXPLAIN_TIMEOUT_MS,
			maxBytes: EXPLAIN_BYTES,
		});
		assert.equal(answer, "hello from the fixture");
	} finally {
		cleanup();
	}
});

test("the flags, the model and the working folder reach the child", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		const answer = await runOneShot(fixtureCli(folder, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))"), folder, "the prompt", "test-model", {
			timeoutMs: 10_000,
			maxBytes: 4 * 1024,
		});
		const seen = JSON.parse(answer) as { argv: string[]; cwd: string };
		assert.deepEqual(seen.argv, ["-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--model", "test-model", "--thinking", "off", "the prompt"]);
		assert.equal(seen.cwd, realpathSync(folder));
	} finally {
		cleanup();
	}
});

test("a child that fails answers with its own stderr words", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		await assert.rejects(
			runOneShot(fixtureCli(folder, 'process.stderr.write("the fixture refused"); process.exitCode = 3'), folder, "the prompt", "test-model", { timeoutMs: 10_000, maxBytes: 4 * 1024 }),
			/the fixture refused/,
		);
	} finally {
		cleanup();
	}
});

test("a silent failure answers with the exit code", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		await assert.rejects(
			runOneShot(fixtureCli(folder, "process.exitCode = 2"), folder, "the prompt", "test-model", { timeoutMs: 10_000, maxBytes: 4 * 1024 }),
			/pi stopped with 2/,
		);
	} finally {
		cleanup();
	}
});

test("a command that cannot start rejects instead of hanging", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		await assert.rejects(runOneShot({ command: "pi-studio-no-such-binary", args: [] }, folder, "the prompt", "test-model", { timeoutMs: 10_000, maxBytes: 4 * 1024 }), /ENOENT/);
	} finally {
		cleanup();
	}
});

test("a child that never answers is killed, and the kill answers as a failure", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		// The fixture cannot exit on its own, so the SIGKILL is the only way out: the outcome
		// does not depend on how long the timeout is, only on the kill landing.
		await assert.rejects(runOneShot(fixtureCli(folder, "setInterval(() => {}, 1000)"), folder, "the prompt", "test-model", { timeoutMs: 200, maxBytes: 4 * 1024 }), /pi stopped with null/);
	} finally {
		cleanup();
	}
});

test("the explanation adapter runs through the shared runner", async () => {
	const { folder, cleanup } = scratchFolder();
	try {
		const answer = await runExplain(fixtureCli(folder, 'process.stdout.write("Use -u to set the upstream.")'), folder, "the prompt", "test-model", 10_000);
		assert.equal(answer, "Use -u to set the upstream.");
	} finally {
		cleanup();
	}
});
