import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanPaths, hasConflictMarkers, sourceControlCommit, sourceControlConflict, sourceControlContinue, sourceControlDiscard, sourceControlDiscardPreview, sourceControlMessage, sourceControlResolve, sourceControlStage, sourceControlStatus } from "../server/git/source-control.ts";
import { git, scratchRepo } from "../test-support/git.ts";

/**
 * The source control drawer's backend, against throwaway repositories.
 *
 * The draft is never called for real here: the pi run is handed in as a stub, so the test proves the
 * shape of the question and the reading of the answer without spending a model call on it.
 */

async function statusOf(folder: string) {
	const outcome = await sourceControlStatus(folder);
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	return outcome.status;
}

const previewBoard = "board-a";
const discardPaths = async (repo: string, ...paths: string[]) => {
	const preview = await sourceControlDiscardPreview(repo, previewBoard, { paths });
	assert.ok(preview.ok, !preview.ok && preview.error || "");
	return sourceControlDiscard(repo, previewBoard, preview.planId);
};

const allDiscard = async (repo: string) => {
	const { stagedSnapshot, changesSnapshot } = await statusOf(repo);
	return sourceControlDiscardPreview(repo, previewBoard, { all: true, stagedSnapshot, changesSnapshot });
};

const file = (repo: string, path: string) => readFileSync(join(repo, path), "utf8");

test("a changed, a staged and a new file land in their own lists", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "changed\n");
		writeFileSync(join(repo, "new.txt"), "new\n");
		const status = await statusOf(repo);
		assert.equal(status.branch, "dev");
		assert.equal(status.detached, false);
		assert.deepEqual(status.staged, []);
		assert.deepEqual(status.changes.map((f) => f.path).sort(), ["new.txt", "readme.md"]);
		assert.equal(status.changes.find((f) => f.path === "new.txt")?.kind, "U");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("staging moves a file across, unstaging moves it back, and the commit clears the lists", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "changed\n");
		const staged = await sourceControlStage(repo, ["readme.md"], true);
		assert.equal(staged.ok, true);
		let status = await statusOf(repo);
		assert.deepEqual(status.staged.map((f) => f.path), ["readme.md"]);
		assert.deepEqual(status.changes, []);

		const unstaged = await sourceControlStage(repo, ["readme.md"], false);
		assert.equal(unstaged.ok, true);
		status = await statusOf(repo);
		assert.deepEqual(status.staged, []);
		assert.deepEqual(status.changes.map((f) => f.path), ["readme.md"]);

		await sourceControlStage(repo, ["readme.md"], true);
		const committed = await sourceControlCommit(repo, "docs: change the readme");
		assert.equal(committed.ok, true);
		assert.equal(git(repo, "log", "--format=%s", "-1"), "docs: change the readme");
		status = await statusOf(repo);
		assert.deepEqual(status.staged, []);
		assert.deepEqual(status.changes, []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("an empty message, nothing staged, and a path outside the repository are refusals with reasons", async () => {
	const repo = scratchRepo();
	try {
		const empty = await sourceControlCommit(repo, "   ");
		assert.equal(empty.ok, false);
		assert.match(!empty.ok ? empty.error : "", /message/);

		const nothing = await sourceControlCommit(repo, "feat: nothing staged");
		assert.equal(nothing.ok, false);
		assert.match(!nothing.ok ? nothing.error : "", /nothing is staged/);

		const outside = await sourceControlStage(repo, ["../outside.txt"], true);
		assert.equal(outside.ok, false);
		assert.match(!outside.ok ? outside.error : "", /not a file/);

		const dash = cleanPaths(["-x"]);
		assert.equal(dash.ok, true, "a dashed name is still a file name");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a folder that is not a repository says so", async () => {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-notrepo-"));
	try {
		const outcome = await sourceControlStatus(folder);
		assert.equal(outcome.ok, false);
		assert.match(!outcome.ok ? outcome.error : "", /not a git repository/);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("a draft with nothing staged asks nobody", async () => {
	const repo = scratchRepo();
	try {
		let called = false;
		const outcome = await sourceControlMessage(repo, {
			run: async () => {
				called = true;
				return "feat: never asked";
			},
		});
		assert.equal(outcome.ok, false);
		assert.match(!outcome.ok ? outcome.error : "", /nothing is staged/);
		assert.equal(called, false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a renamed file is listed by the name it has now, once", async () => {
	const repo = scratchRepo();
	try {
		git(repo, "mv", "readme.md", "renamed.md");
		const status = await statusOf(repo);
		assert.deepEqual(status.staged.map((f) => f.path), ["renamed.md"]);
		assert.deepEqual(status.changes, []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("unstaging works before the first commit, and a glob-named file stages only itself", async () => {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-unborn-"));
	try {
		git(folder, "init", "-b", "main");
		git(folder, "config", "user.email", "test@example.invalid");
		git(folder, "config", "user.name", "test");
		writeFileSync(join(folder, "a.txt"), "a\n");
		writeFileSync(join(folder, "*.txt"), "literal\n");
		writeFileSync(join(folder, "b.txt"), "b\n");
		const staged = await sourceControlStage(folder, ["*.txt"], true);
		assert.equal(staged.ok, true);
		let status = await statusOf(folder);
		assert.deepEqual(status.staged.map((f) => f.path), ["*.txt"]);
		const unstaged = await sourceControlStage(folder, ["*.txt"], false);
		assert.equal(unstaged.ok, true, unstaged.ok ? "" : unstaged.error);
		status = await statusOf(folder);
		assert.deepEqual(status.staged, []);
		assert.equal(status.changes.length, 3);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

/** A repository mid-merge: both sides changed the same line, so git left a conflict. */
async function conflictedRepo(): Promise<{ repo: string; cleanup: () => void }> {
	const repo = scratchRepo();
	git(repo, "checkout", "-q", "-b", "side");
	writeFileSync(join(repo, "readme.md"), "side\n");
	git(repo, "commit", "-qam", "side change");
	git(repo, "checkout", "-q", "dev");
	writeFileSync(join(repo, "readme.md"), "main\n");
	git(repo, "commit", "-qam", "main change");
	try {
		git(repo, "merge", "side");
	} catch {
		// A conflicted merge exits non-zero; the conflict is what the test is about.
	}
	return { repo, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

test("a conflicted merge is listed once, out of both ordinary lists", async () => {
	const { repo, cleanup } = await conflictedRepo();
	try {
		const status = await statusOf(repo);
		assert.equal(status.operation, "merge");
		assert.ok(status.merge?.message.includes("Merge branch 'side'"), status.merge?.message ?? "no merge message");
		assert.deepEqual(status.conflicts.map((c) => c.path), ["readme.md"]);
		assert.ok(status.conflicts[0].stages.base && status.conflicts[0].stages.ours && status.conflicts[0].stages.theirs);
		assert.deepEqual(status.staged, []);
		assert.deepEqual(status.changes, []);
	} finally {
		cleanup();
	}
});

test("a conflicted file cannot be staged by the ordinary press, and a plain commit is refused", async () => {
	const { repo, cleanup } = await conflictedRepo();
	try {
		const staged = await sourceControlStage(repo, ["readme.md"], true);
		assert.equal(staged.ok, false);
		assert.match(!staged.ok ? staged.error : "", /merge editor/);
		const committed = await sourceControlCommit(repo, "feat: nope");
		assert.equal(committed.ok, false);
		assert.match(!committed.ok ? committed.error : "", /Continue/);
	} finally {
		cleanup();
	}
});

test("resolving a conflict stages exactly it, and Continue makes a two-parent commit", async () => {
	const { repo, cleanup } = await conflictedRepo();
	try {
		const read = await sourceControlConflict(repo, "readme.md");
		assert.equal(read.ok, true, read.ok ? "" : read.error);
		const text = read.ok ? read.content : "";
		assert.match(text, /<<<<<<< HEAD/);
		assert.match(text, />>>>>>> side/);

		const resolved = await sourceControlResolve(repo, { path: "readme.md", mergeId: read.ok ? read.mergeId : "", version: read.ok ? read.version : "", content: "main\nside\n" });
		assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.error);
		let status = await statusOf(repo);
		assert.deepEqual(status.conflicts, []);
		assert.deepEqual(status.staged.map((f) => f.path), ["readme.md"]);

		const continued = await sourceControlContinue(repo, { message: "Merge branch 'side' into dev", mergeId: status.merge?.id });
		assert.equal(continued.ok, true, continued.ok ? "" : continued.error);
		assert.equal(git(repo, "log", "--format=%s", "-1"), "Merge branch 'side' into dev");
		const parents = git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length - 1;
		assert.equal(parents, 2, "the merge commit has two parents");
		status = await statusOf(repo);
		assert.equal(status.operation, null);
	} finally {
		cleanup();
	}
});

test("Continue refuses while a conflict remains, and a stale editor cannot overwrite", async () => {
	const { repo, cleanup } = await conflictedRepo();
	try {
		const before = await statusOf(repo);
		const early = await sourceControlContinue(repo, { message: "Merge branch 'side' into dev", mergeId: before.merge?.id });
		assert.equal(early.ok, false);
		assert.match(!early.ok ? early.error : "", /conflicts remain/);

		const read = await sourceControlConflict(repo, "readme.md");
		assert.equal(read.ok, true);
		writeFileSync(join(repo, "readme.md"), "changed elsewhere\n");
		const stale = await sourceControlResolve(repo, { path: "readme.md", mergeId: read.ok ? read.mergeId : "", version: read.ok ? read.version : "", content: "resolved\n" });
		assert.equal(stale.ok, false);
		assert.match(!stale.ok ? stale.error : "", /changed on disk/);
	} finally {
		cleanup();
	}
});

test("unstaging a rename undoes both halves", async () => {
	const repo = scratchRepo();
	try {
		git(repo, "mv", "readme.md", "renamed.md");
		const unstaged = await sourceControlStage(repo, ["renamed.md"], false);
		assert.equal(unstaged.ok, true, unstaged.ok ? "" : unstaged.error);
		const status = await statusOf(repo);
		assert.deepEqual(status.staged, [], "no staged deletion is left behind");
		// The rename undone means HEAD's readme.md is back in the index and missing from disk,
		// and renamed.md is an untracked file: both are changes, neither is staged.
		assert.deepEqual(status.changes.map((f) => f.path).sort(), ["readme.md", "renamed.md"]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("ordinary staging is refused for the whole merge, not just conflicted names", async () => {
	const { repo, cleanup } = await conflictedRepo();
	try {
		writeFileSync(join(repo, "other.txt"), "other\n");
		const staged = await sourceControlStage(repo, ["other.txt"], true);
		assert.equal(staged.ok, false);
		assert.match(!staged.ok ? staged.error : "", /during a merge/);
	} finally {
		cleanup();
	}
});

test("wide conflict markers are still markers, with ten of them", async () => {
	assert.equal(hasConflictMarkers("<".repeat(10) + " HEAD\nours\n" + "=".repeat(10) + "\ntheirs\n" + ">".repeat(10) + " side\n"), true);
	assert.equal(hasConflictMarkers("no markers here\n"), false);
});

test("a staged file's diff is what the commit would carry, and the working diff is the rest", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "staged line\n");
		await sourceControlStage(repo, ["readme.md"], true);
		writeFileSync(join(repo, "readme.md"), "staged line\nworking line\n");
		const { sourceControlDiff } = await import("../server/git/source-control.ts");
		const staged = await sourceControlDiff(repo, "readme.md", "staged");
		assert.equal(staged.ok, true, staged.ok ? "" : staged.error);
		assert.match(staged.ok ? staged.content : "", /\+staged line/);
		assert.doesNotMatch(staged.ok ? staged.content : "", /working line/);
		const working = await sourceControlDiff(repo, "readme.md", "changes");
		assert.equal(working.ok, true, working.ok ? "" : working.error);
		assert.match(working.ok ? working.content : "", /\+working line/);
		const wrong = await sourceControlDiff(repo, "readme.md", "nope");
		assert.equal(wrong.ok, false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("an untracked file's diff is the diff that would add it", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "new.txt"), "brand new\n");
		const { sourceControlDiff } = await import("../server/git/source-control.ts");
		const diff = await sourceControlDiff(repo, "new.txt", "changes");
		assert.equal(diff.ok, true, diff.ok ? "" : diff.error);
		assert.match(diff.ok ? diff.content : "", /new file mode/);
		assert.match(diff.ok ? diff.content : "", /\+brand new/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("discarding a tracked file returns it to HEAD, staged and unstaged alike", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "staged\n");
		await sourceControlStage(repo, ["readme.md"], true);
		writeFileSync(join(repo, "readme.md"), "working\n");
		const outcome = await discardPaths(repo, "readme.md");
		assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
		const status = await statusOf(repo);
		assert.deepEqual(status.staged, []);
		assert.deepEqual(status.changes, []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("discarding an untracked file removes it", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "scratch.txt"), "scratch\n");
		const outcome = await discardPaths(repo, "scratch.txt");
		assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
		const status = await statusOf(repo);
		assert.deepEqual(status.changes, []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("discarding a directory or the repository itself is refused", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "changed\n");
		for (const path of [".", "docs"]) {
			const outcome = await sourceControlDiscardPreview(repo, previewBoard, { paths: [path] });
			assert.equal(outcome.ok, false, path);
		}
		const status = await statusOf(repo);
		assert.deepEqual(status.changes.map((f) => f.path), ["readme.md"], "nothing else was discarded");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("discarding a rename restores the original name too", async () => {
	const repo = scratchRepo();
	try {
		git(repo, "mv", "readme.md", "renamed.md");
		const outcome = await discardPaths(repo, "renamed.md");
		assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
		const status = await statusOf(repo);
		assert.deepEqual(status.staged, [], "no staged deletion of the original is left behind");
		assert.deepEqual(status.changes, []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("selected stage/unstage preserve other paths and project each layer's status", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	mkdirSync(join(repo, "data"));
	writeFileSync(join(repo, "data/a"), "first\n");
	writeFileSync(join(repo, "data/b"), "unchanged by staging other paths\n");
	writeFileSync(join(repo, "readme.md"), "changed\n");
	assert.equal((await sourceControlStage(repo, { paths: ["data/a", "readme.md"] }, true)).ok, true);
	writeFileSync(join(repo, "data/a"), "later\n");
	const status = await statusOf(repo);
	assert.equal(status.staged.find((one) => one.path === "data/a")?.kind, "A");
	assert.equal(status.changes.find((one) => one.path === "data/a")?.kind, "M");
	assert.equal(git(repo, "show", ":data/a"), "first");
	assert.equal((await sourceControlStage(repo, { paths: ["data", "data/a"] }, true)).ok, false);
	assert.equal((await sourceControlStage(repo, { paths: ["data/a", "readme.md"] }, false)).ok, true);
	assert.deepEqual((await statusOf(repo)).staged, []);
	assert.equal(file(repo, "data/a"), "later\n");
	assert.equal(file(repo, "readme.md"), "changed\n");
});

test("stage a worktree rename by both names, without treating edits to a staged rename as a second rename", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	git(repo, "config", "status.renames", "true");
	const original = file(repo, "readme.md");
	renameSync(join(repo, "readme.md"), join(repo, "moved.md"));
	git(repo, "add", "-N", "moved.md");
	const status = await statusOf(repo);
	assert.deepEqual(status.changes, [{ path: "moved.md", kind: "R", oldPath: "readme.md" }]);
	const staged = await sourceControlStage(repo, ["moved.md"], true);
	assert.ok(staged.ok, !staged.ok && staged.error || "");
	assert.deepEqual(staged.status.staged, [{ path: "moved.md", kind: "R", oldPath: "readme.md" }]);
	assert.equal(git(repo, "show", ":moved.md"), original.trimEnd());
	writeFileSync(join(repo, "moved.md"), original + "later edit\n");
	assert.deepEqual((await statusOf(repo)).changes, [{ path: "moved.md", kind: "M" }]);
	assert.equal((await sourceControlStage(repo, ["moved.md"], true)).ok, true);
	assert.equal(git(repo, "show", ":moved.md"), `${original}later edit`.trimEnd());
});

test("unstaging a copy does not unstage independent changes to the copy source", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	git(repo, "config", "status.renames", "copies");
	const original = Array.from({ length: 60 }, (_, i) => `paragraph ${i}\n`).join("");
	writeFileSync(join(repo, "readme.md"), original);
	git(repo, "add", "readme.md");
	git(repo, "commit", "-m", "seed copy source");
	writeFileSync(join(repo, "copy.md"), original);
	writeFileSync(join(repo, "readme.md"), original + "later edit\n");
	git(repo, "add", "readme.md", "copy.md");
	assert.deepEqual((await statusOf(repo)).staged, [
		{ path: "copy.md", kind: "C", oldPath: "readme.md" }, { path: "readme.md", kind: "M" },
	]);
	const unstaged = await sourceControlStage(repo, ["copy.md"], false);
	assert.ok(unstaged.ok, !unstaged.ok && unstaged.error || "");
	assert.deepEqual(unstaged.status.staged, [{ path: "readme.md", kind: "M" }]);
	assert.equal(git(repo, "show", ":readme.md"), `${original}later edit`.trimEnd());
	assert.equal(file(repo, "copy.md"), original);
});

test("all is checkout-wide, rejects stale snapshots, and handles more than 500 files", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const folder = join(repo, "data");
	mkdirSync(folder);
	for (let i = 0; i < 510; i++) writeFileSync(join(folder, `sample-${i}`), "one\n");
	const before = await statusOf(folder);
	assert.equal(before.prefix, "data");
	writeFileSync(join(repo, "outside-board"), "outside\n");
	const stale = await sourceControlStage(folder, { all: true, snapshot: before.changesSnapshot }, true);
	assert.ok(!stale.ok);
	assert.equal(stale.state, "refused");
	assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
	const fresh = await statusOf(folder);
	const staged = await sourceControlStage(folder, { all: true, snapshot: fresh.changesSnapshot }, true);
	assert.ok(staged.ok, !staged.ok && staged.error || "");
	assert.equal(staged.count, 511);
	assert.equal(git(repo, "show", ":outside-board"), "outside");
	const unstaged = await sourceControlStage(folder, { all: true, snapshot: staged.status.stagedSnapshot }, false);
	assert.ok(unstaged.ok, !unstaged.ok && unstaged.error || "");
	assert.equal(unstaged.count, 511);
	assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
	assert.equal(file(repo, "outside-board"), "outside\n");
});

test("discard all previews exact effects, deduplicates both layers, and leaves ignored neighbors", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	mkdirSync(join(repo, "data"));
	writeFileSync(join(repo, ".git/info/exclude"), "data/keep\n");
	writeFileSync(join(repo, "data/keep"), "ignored\n");
	const original = file(repo, "readme.md");
	writeFileSync(join(repo, "readme.md"), "staged\n");
	writeFileSync(join(repo, "data/added"), "added\n");
	git(repo, "add", "readme.md", "data/added");
	writeFileSync(join(repo, "readme.md"), "unstaged\n");
	writeFileSync(join(repo, "data/untracked"), "untracked\n");
	const preview = await allDiscard(join(repo, "data"));
	assert.ok(preview.ok, !preview.ok && preview.error || "");
	assert.deepEqual(preview.targets, [
		{ path: "data/added", effect: "remove-added" }, { path: "data/untracked", effect: "delete-untracked" }, { path: "readme.md", effect: "restore" },
	]);
	assert.equal(file(repo, "readme.md"), "unstaged\n");
	assert.equal((await sourceControlDiscard(repo, "another-board", preview.planId)).ok, false);
	const confirmed = await sourceControlDiscard(repo, previewBoard, preview.planId);
	assert.ok(confirmed.ok, !confirmed.ok && confirmed.error || "");
	assert.equal(confirmed.count, 3);
	assert.equal(file(repo, "readme.md"), original);
	assert.equal(file(repo, "data/keep"), "ignored\n");
	assert.equal(existsSync(join(repo, "data/added")), false);
	assert.equal(existsSync(join(repo, "data/untracked")), false);
	assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
	assert.equal((await sourceControlDiscard(repo, previewBoard, preview.planId)).ok, false);
});

test("discard refuses content edits with the same status, or paths added after an All preview", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	writeFileSync(join(repo, "readme.md"), "a\n");
	const preview = await allDiscard(repo);
	assert.ok(preview.ok);
	const before = await statusOf(repo);
	writeFileSync(join(repo, "readme.md"), "b\n");
	assert.equal((await statusOf(repo)).changesSnapshot, before.changesSnapshot);
	const changed = await sourceControlDiscard(repo, previewBoard, preview.planId);
	assert.ok(!changed.ok);
	assert.equal(changed.state, "refused");
	assert.match(changed.error, /changed/);
	assert.equal(file(repo, "readme.md"), "b\n");
	const again = await allDiscard(repo);
	assert.ok(again.ok);
	writeFileSync(join(repo, "new"), "no surprise\n");
	assert.equal((await sourceControlDiscard(repo, previewBoard, again.planId)).ok, false);
	assert.equal(file(repo, "readme.md"), "b\n");
	assert.equal(file(repo, "new"), "no surprise\n");
});

test("discard preflights unsafe neighbors, including ignored replacements and symlink ancestors", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	git(repo, "rm", "readme.md");
	writeFileSync(join(repo, ".git/info/exclude"), "readme.md\n");
	writeFileSync(join(repo, "readme.md"), "ignored replacement\n");
	writeFileSync(join(repo, "other"), "leave me\n");
	const refused = await allDiscard(repo);
	assert.ok(!refused.ok);
	assert.match(refused.error, /ambiguous file replacement/);
	assert.equal(file(repo, "readme.md"), "ignored replacement\n");
	assert.equal(file(repo, "other"), "leave me\n");
	assert.equal(git(repo, "diff", "--cached", "--name-status"), "D\treadme.md");
	rmSync(join(repo, "readme.md"));
	mkdirSync(join(repo, "folder"));
	writeFileSync(join(repo, "folder/leaf"), "tracked\n");
	git(repo, "add", "folder/leaf");
	git(repo, "commit", "-m", "add tracked folder");
	mkdirSync(join(repo, "other-folder"));
	writeFileSync(join(repo, "other-folder/leaf"), "untracked neighbor\n");
	rmSync(join(repo, "folder"), { recursive: true });
	symlinkSync("other-folder", join(repo, "folder"));
	const linked = await sourceControlDiscardPreview(repo, previewBoard, { paths: ["folder/leaf"] });
	assert.ok(!linked.ok);
	assert.match(linked.error, /not a safe file path/);
	assert.equal(file(repo, "other-folder/leaf"), "untracked neighbor\n");
});

test("discard and unstage in a repository without a first commit do not depend on SHA-1", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "pi-studio-sha256-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	git(repo, "init", "--object-format=sha256", "-b", "dev");
	for (const path of ["added", "keep", "untracked"]) writeFileSync(join(repo, path), path);
	git(repo, "add", "added", "keep");
	assert.equal((await sourceControlStage(repo, ["keep"], false)).ok, true);
	assert.equal(file(repo, "keep"), "keep");
	const confirmed = await discardPaths(repo, "added", "untracked");
	assert.ok(confirmed.ok, !confirmed.ok && confirmed.error || "");
	assert.equal(existsSync(join(repo, "added")), false);
	assert.equal(existsSync(join(repo, "untracked")), false);
	assert.equal(file(repo, "keep"), "keep");
	assert.equal(git(repo, "ls-files"), "");
});

test("discard reports a partial outcome if another file changes during the tracked restore", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const original = file(repo, "readme.md");
	writeFileSync(join(repo, ".gitattributes"), "readme.md filter=simulate\n");
	git(repo, "add", ".gitattributes");
	git(repo, "commit", "-m", "set up restore fixture");
	git(repo, "config", "filter.simulate.smudge", "printf replaced > b.tmp; cat");
	writeFileSync(join(repo, "readme.md"), "changed\n");
	writeFileSync(join(repo, "b.tmp"), "previewed\n");
	writeFileSync(join(repo, "c.tmp"), "not attempted\n");
	const after = await discardPaths(repo, "readme.md", "b.tmp", "c.tmp");
	assert.ok(!after.ok);
	assert.equal(after.state, "incomplete");
	assert.deepEqual(after.completed, ["readme.md"]);
	assert.deepEqual(after.uncertain, ["b.tmp"]);
	assert.deepEqual(after.unattempted, ["c.tmp"]);
	assert.equal(file(repo, "readme.md"), original);
	assert.equal(file(repo, "b.tmp"), "replaced");
	assert.equal(file(repo, "c.tmp"), "not attempted\n");
});

test("discard checks each tracked file again before restoring it", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const original = file(repo, "readme.md");
	writeFileSync(join(repo, ".gitattributes"), "readme.md filter=simulate\n");
	writeFileSync(join(repo, "z.txt"), "committed\n");
	git(repo, "add", ".gitattributes", "z.txt");
	git(repo, "commit", "-m", "set up tracked restore fixture");
	git(repo, "config", "filter.simulate.smudge", "printf 'late edit' > z.txt; cat");
	writeFileSync(join(repo, "readme.md"), "changed\n");
	writeFileSync(join(repo, "z.txt"), "previewed\n");
	const after = await discardPaths(repo, "readme.md", "z.txt");
	assert.ok(!after.ok);
	assert.equal(after.state, "incomplete");
	assert.deepEqual(after.completed, ["readme.md"]);
	assert.deepEqual(after.uncertain, []);
	assert.deepEqual(after.unattempted, ["z.txt"]);
	assert.equal(file(repo, "readme.md"), original);
	assert.equal(file(repo, "z.txt"), "late edit");
});

test("a successful discard with an unreadable refresh still reports that it wrote", async (t) => {
	const repo = scratchRepo();
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const original = file(repo, "readme.md");
	writeFileSync(join(repo, ".gitattributes"), "readme.md filter=simulate\n");
	git(repo, "add", ".gitattributes");
	git(repo, "commit", "-m", "set up refresh fixture");
	git(repo, "config", "filter.simulate.smudge", "touch \"$(printf '\\377')\"; cat");
	writeFileSync(join(repo, "readme.md"), "changed\n");
	const after = await discardPaths(repo, "readme.md");
	assert.ok(!after.ok);
	assert.equal(after.state, "refresh-failed");
	assert.equal(after.count, 1);
	assert.equal(file(repo, "readme.md"), original);
});

test("a staged rename's diff draws as a rename", async () => {
	const repo = scratchRepo();
	try {
		git(repo, "mv", "readme.md", "renamed.md");
		const { sourceControlDiff } = await import("../server/git/source-control.ts");
		const diff = await sourceControlDiff(repo, "renamed.md", "staged");
		assert.equal(diff.ok, true, diff.ok ? "" : diff.error);
		assert.match(diff.ok ? diff.content : "", /rename from readme\.md/);
		assert.match(diff.ok ? diff.content : "", /rename to renamed\.md/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("a file at HEAD is read as HEAD held it, and an untracked file can be ignored", async () => {
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "readme.md"), "working\n");
		const { sourceControlFileAtHead, sourceControlIgnore } = await import("../server/git/source-control.ts");
		const head = await sourceControlFileAtHead(repo, "readme.md");
		assert.equal(head.ok, true, head.ok ? "" : head.error);
		assert.equal(head.ok ? head.content : "", "hello\n");

		writeFileSync(join(repo, "scratch.txt"), "scratch\n");
		const ignored = await sourceControlIgnore(repo, "scratch.txt");
		assert.equal(ignored.ok, true, ignored.ok ? "" : ignored.error);
		const status = await statusOf(repo);
		assert.deepEqual(status.changes.map((f) => f.path), ["readme.md", ".gitignore"]);

		const tracked = await sourceControlIgnore(repo, "readme.md");
		assert.equal(tracked.ok, false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
