import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeAgentScratch } from "../server/agent-scratch.ts";

const DAY = 24 * 60 * 60 * 1000;

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "studio-agent-scratch-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	let time = DAY;
	const living = new Set<number>([process.pid]);
	const options = { now: () => time, processGone: (id: number) => !living.has(id), canSweep: true };
	return { root, living, options, advance: (amount: number) => { time += amount; } };
}

test("agents and daemon boots own separate directories; reopening cancels expiry", async (t) => {
	const { root, living, options, advance } = fixture(t);
	const studio = makeAgentScratch(root, options);
	const another = makeAgentScratch(root, options);
	const first = studio.prepare("a-1");
	const second = studio.prepare("a-2");
	const peer = another.prepare("a-1");
	assert.equal(basename(dirname(first.tmp)), "a-1");
	assert.equal(first.large, join(dirname(first.tmp), "large"));
	assert.notEqual(first.tmp, second.tmp);
	assert.notEqual(first.tmp, peer.tmp);
	assert.throws(() => studio.prepare("../a-2"), /invalid Studio thread ID/);
	first.launched(123);
	second.launched();
	peer.launched();
	living.add(-123);
	first.closed();
	second.closed();
	peer.closed();
	advance(DAY - 1);
	await studio.sweep();
	assert.ok(existsSync(second.tmp));
	advance(1);
	await studio.sweep();
	assert.ok(existsSync(first.tmp), "descendants of the first agent still have a live process group");
	assert.ok(!existsSync(second.tmp));
	assert.ok(existsSync(peer.tmp), "another live daemon manages its own directories");
	living.delete(-123);
	first.closed();
	advance(DAY - 1);
	const resumed = studio.prepare("a-1");
	resumed.launched(124);
	living.add(-124);
	advance(DAY);
	await studio.sweep();
	assert.ok(existsSync(resumed.tmp));
	studio.retire("a-1");
	assert.ok(existsSync(resumed.tmp), "retirement must wait until the process group stops");
	living.delete(-124);
	resumed.closed();
	await studio.sweep();
	assert.ok(!existsSync(resumed.tmp));
});

test("crash recovery waits for verified writers and skips an interrupted launch", async (t) => {
	const { root, living, options, advance } = fixture(t);
	const crashed = makeAgentScratch(root, options);
	const orphan = crashed.prepare("orphan");
	orphan.launched(156);
	const pending = crashed.prepare("pending");
	living.add(-156);
	living.delete(process.pid);
	const studio = makeAgentScratch(root, options);
	advance(DAY);
	await studio.sweep();
	assert.ok(existsSync(orphan.tmp));
	living.delete(-156);
	await studio.sweep();
	assert.ok(existsSync(orphan.tmp), "the idle clock starts when the last writer is known gone");
	advance(DAY);
	await studio.sweep();
	assert.ok(!existsSync(orphan.tmp));
	assert.ok(existsSync(pending.tmp));
});

test("scratch creation and sweeping do not follow planted directory links", { skip: process.platform === "win32" }, async (t) => {
	const { root, options, advance } = fixture(t);
	const studio = makeAgentScratch(root, options);
	const scratch = studio.prepare("leaf");
	scratch.launched();
	scratch.closed();
	const outside = join(root, "keep");
	mkdirSync(outside, { mode: 0o700 });
	const kept = join(outside, "keep.txt");
	writeFileSync(kept, "keep");
	rmSync(scratch.tmp, { recursive: true });
	symlinkSync(outside, scratch.tmp);
	assert.throws(() => studio.prepare("leaf"), /private directory/);
	const boot = dirname(dirname(scratch.tmp));
	symlinkSync(outside, join(boot, "imposter"));
	assert.throws(() => studio.prepare("imposter"), /private directory/);
	advance(DAY);
	await studio.sweep();
	assert.ok(!existsSync(scratch.tmp));
	assert.ok(existsSync(kept));
});
