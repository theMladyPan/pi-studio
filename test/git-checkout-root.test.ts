import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitCheckoutRoot } from "../server/git/exec.ts";
import { git, scratchRepo } from "../test-support/git.ts";

test("the root of a checkout answers with the checkout itself", async () => {
	const repo = scratchRepo();
	try {
		assert.equal(realpathSync(await gitCheckoutRoot(repo, 5000)), realpathSync(repo));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a subfolder answers with the root above it", async () => {
	const repo = scratchRepo();
	try {
		mkdirSync(join(repo, "src", "deep"), { recursive: true });
		assert.equal(realpathSync(await gitCheckoutRoot(join(repo, "src", "deep"), 5000)), realpathSync(repo));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a linked checkout answers with its own root, not the main one", async () => {
	const repo = scratchRepo();
	try {
		const linked = join(mkdtempSync(join(tmpdir(), "pi-studio-checkout-linked-")), "linked");
		try {
			git(repo, "worktree", "add", "-b", "feat/linked", linked);
			const root = await gitCheckoutRoot(linked, 5000);
			assert.equal(realpathSync(root), realpathSync(linked));
			assert.notEqual(realpathSync(root), realpathSync(repo));
		} finally {
			rmSync(join(linked, ".."), { recursive: true, force: true });
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a symlink to a checkout answers with the checkout it points at", async () => {
	const repo = scratchRepo();
	const holder = mkdtempSync(join(tmpdir(), "pi-studio-checkout-link-"));
	try {
		const link = join(holder, "linked-repo");
		symlinkSync(repo, link, "dir");
		assert.equal(realpathSync(await gitCheckoutRoot(link, 5000)), realpathSync(repo));
	} finally {
		rmSync(holder, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a folder that is not a repository, and a folder that is gone, answer with nothing", async () => {
	const plain = mkdtempSync(join(tmpdir(), "pi-studio-checkout-plain-"));
	try {
		assert.equal(await gitCheckoutRoot(plain, 5000), "");
		assert.equal(await gitCheckoutRoot(join(plain, "not-there"), 5000), "");
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});
