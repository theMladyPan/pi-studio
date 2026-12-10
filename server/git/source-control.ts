/**
 * The source control drawer's backend: reading staged, changed and conflicted files, moving a file
 * between the two lists, committing the staged files, drafting a commit message with the fast
 * model that names threads, and concluding a merge once its conflicts are resolved.
 *
 * It is not the Git Graph page. That page keeps its own dispatch and its own verbs (branches, tags,
 * stashes, merges); this file owns only what a source control panel asks of git, and it asks through
 * the same `runGit` every other git surface uses, so a read cannot prompt, a write cannot hang
 * forever, and a command that would talk to a remote never runs here at all — publishing and pulling
 * stay where they already live.
 *
 * Paths a request names are folded by `cleanPaths` before git ever sees them: no absolute path, no
 * `..`, no `.git`, and the name exactly as given, because a file may end in a space. Every write
 * passes `--literal-pathspecs` and `--`, so a file named `*.txt` or `-x` is one file and not a
 * pattern or an option.
 *
 * A conflict is resolved by editing the working file and staging it, never by checking out a whole
 * side over the file, because a whole-side checkout would throw away the parts of the merge that
 * already agreed. Continue then commits the index as it stands, even when the resolved tree matches
 * HEAD, because a merge commit with two parents is the record that the merge happened.
 *
 * Writes in this file are serialised per repository by a small guard: one git change at a time, and
 * a second press while one is in flight is refused with a reason rather than queued behind it.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, open, unlink, writeFile, rename } from "node:fs/promises";
import type { Stats } from "node:fs";
import { fileAtHead, sourceDiff } from "./gitgraph/view.ts";
import { isAbsolute, join, relative, sep } from "node:path";
import { runGit } from "./exec.ts";
import { piCli } from "../child/argv.ts";
import { runOneShot } from "../child/one-shot.ts";
import { helperModel } from "../workspaces.ts";

/** One file as the panel draws it: its path from the repository root and the letter on its right. */
export type ScFile = { path: string; kind: string; oldPath?: string };

/** One unmerged path, with the three index stages git holds for it (base, ours, theirs). */
export type ScConflict = { path: string; stages: { base: string | null; ours: string | null; theirs: string | null } };

/** What the panel is handed: the branch, the two lists, the conflicts, and any merge in flight. */
export type ScStatus = {
	/** The workspace folder's path inside the repository, "" at its root: how a repository path
	 * becomes the workspace-relative path the files drawer and editor speak. */
	prefix: string;
	branch: string;
	detached: boolean;
	checkoutId: string;
	head: string | null;
	stagedSnapshot: string;
	changesSnapshot: string;
	staged: ScFile[];
	changes: ScFile[];
	conflicts: ScConflict[];
	operation: "merge" | "rebase" | "cherry-pick" | "revert" | "am" | null;
	merge: { id: string; message: string } | null;
};

/** A call that can fail in a sentence a human can act on. */
export type ScOutcome = { ok: true; status: ScStatus } | { ok: false; error: string };
export type ScBatchResult =
	| { ok: true; count: number; status: ScStatus; paths: string[] }
	| { ok: false; error: string; state: "refused" | "incomplete" | "refresh-failed"; status?: ScStatus; count?: number; completed?: string[]; uncertain?: string[]; unattempted?: string[] };
export type ScCommitOutcome = { ok: true; message: string } | { ok: false; error: string };
export type ScConflictRead = { ok: true; path: string; mergeId: string; content: string; version: string } | { ok: false; error: string };

/** How much of a diff a draft may carry: enough to name the change, not enough to bill for the repo. */
const DRAFT_DIFF_CHARS = 4000;
/** How many files a draft may name before it starts naming folders instead. */
const DRAFT_FILE_NAMES = 40;
/** Bound the input, preview, and work, not the operating system's command line. */
const MAX_BATCH = 10_000;
const MAX_PATH_BYTES = 512 * 1024;
const MAX_DISCARD_BYTES = 8 * 1024 ** 3;
const DISCARD_CHECK_MS = 30_000;
const DISCARD_WRITE_MS = 60_000;
const DISCARD_TTL_MS = 5 * 60_000;
const MAX_DISCARD_PLANS = 32;
const PATHS_FROM_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];
/** A draft that takes longer than this is not a draft, it is a wait. */
const DRAFT_TIMEOUT_MS = 60_000;
/** A draft's answer is one line; anything past this is not one line. */
const DRAFT_BYTES = 64 * 1024;
/** The editor ceiling a resolved file must fit under, the same one the files editor holds. */
const MAX_FILE_BYTES = 512 * 1024;

/** Repositories with a git change in flight in this process, keyed by their root. */
const inFlight = new Set<string>();

/** Take the repository's write lock, or name the press that holds it. Released by the caller. */
function holdWrite(root: string): { ok: true } | { ok: false; error: string } {
	if (inFlight.has(root)) return { ok: false, error: "another git change is already in flight in this repository" };
	inFlight.add(root);
	return { ok: true };
}

function probe(root: string, args: string[], expectedExit?: number) {
	return runGit(root, args, { kind: "read", probe: { expectedExit } });
}

/** The repository root for a folder, or null when the folder is not in one. */
async function toplevel(folder: string): Promise<string | null> {
	const found = await probe(folder, ["rev-parse", "--show-toplevel"]);
	if (!found.ok) return null;
	try { return realpathSync(found.stdout.toString().replace(/\r?\n$/, "")); } catch { return null; }
}

/**
 * A request's paths, folded into the only shape git is handed: repository-relative, no escapes, no
 * absolute names, no `.git`, and the name exactly as given. Anything else is an error naming the
 * path, so one bad name refuses the batch rather than quietly staging half of it.
 */
export function cleanPaths(input: unknown): { ok: true; paths: string[] } | { ok: false; error: string } {
	if (!Array.isArray(input)) return { ok: false, error: "a list of files is needed" };
	if (!input.length) return { ok: false, error: "no files were picked" };
	if (input.length > MAX_BATCH) return { ok: false, error: `too many files in one press: ${MAX_BATCH} at most` };
	const paths = new Set<string>();
	let bytes = 0;
	for (const path of input) {
		if (typeof path !== "string" || !path.trim()) return { ok: false, error: "a file name is not a name" };
		const segments = path.split("/");
		if (/[\0-\x1f\x7f]/.test(path) || isAbsolute(path) || /^[A-Za-z]:/.test(path) || (sep !== "/" && path.includes(sep)) || segments.some((part) => part === ".." || part === "." || part === ".git" || part === "")) {
			return { ok: false, error: `that is not a file in this repository: ${path}` };
		}
		if (!paths.has(path)) {
			bytes += Buffer.byteLength(path) + 1;
			if (bytes > MAX_PATH_BYTES) return { ok: false, error: "file paths exceed the batch size limit" };
			paths.add(path);
		}
	}
	return { ok: true, paths: [...paths] };
}

/** Whether a porcelain row is an unmerged one: a `U` anywhere, or both sides added/deleted it. */
function unmergedOf(x: string, y: string): boolean {
	return x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
}

/** The conflicts as the index holds them: one entry per unmerged path, stages 1 (base), 2, 3. */
async function conflictsOf(root: string): Promise<{ ok: true; conflicts: ScConflict[] } | { ok: false; error: string }> {
	const listed = await probe(root, ["ls-files", "-u", "-z"]);
	const rows = listed.ok ? nulRecords(listed.stdout) : null;
	if (!rows) return { ok: false, error: listed.stderr || "git could not read the conflicts" };
	const byPath = new Map<string, ScConflict>();
	for (const entry of rows) {
		const tab = entry.indexOf("\t");
		if (tab < 0) return { ok: false, error: "git returned an unreadable conflict entry" };
		const [mode, oid, stage] = entry.slice(0, tab).split(" ");
		const path = entry.slice(tab + 1);
		let conflict = byPath.get(path);
		if (!conflict) {
			conflict = { path, stages: { base: null, ours: null, theirs: null } };
			byPath.set(path, conflict);
		}
		if (stage === "1") conflict.stages.base = oid;
		else if (stage === "2") conflict.stages.ours = oid;
		else if (stage === "3") conflict.stages.theirs = oid;
		void mode;
	}
	return { ok: true, conflicts: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Never mistake a failed repository read for an idle checkout. */
async function operationOf(root: string): Promise<{ operation: ScStatus["operation"]; merge: ScStatus["merge"]; error?: string }> {
	const names = ["MERGE_HEAD", "MERGE_MSG", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"];
	const there = (path: string) => {
		try { return Boolean(lstatSync(path)); } catch (error) { if (missing(error)) return false; throw error; }
	};
	try {
		const found = await probe(root, ["rev-parse", "--path-format=absolute", ...names.flatMap((name) => ["--git-path", name])]);
		const paths = found.stdout.toString().replace(/\r?\n$/, "").split(/\r?\n/);
		if (!found.ok || paths.length !== names.length || paths.some((path) => !isAbsolute(path))) throw new Error(found.stderr || "git could not check for an operation in progress");
		const [mergeHead, mergeMsg, rebaseMerge, rebaseApply, cherryPick, revert, sequencer] = paths;
		if (there(mergeHead)) {
			const head = readFileSync(mergeHead, "utf8").trim();
			const message = there(mergeMsg) ? readFileSync(mergeMsg, "utf8").trim() : "";
			return { operation: "merge", merge: { id: createHash("sha256").update(head).digest("hex").slice(0, 16), message } };
		}
		if (there(rebaseMerge) || there(rebaseApply)) return { operation: there(join(rebaseApply, "applying")) ? "am" : "rebase", merge: null };
		if (there(revert)) return { operation: "revert", merge: null };
		if (there(cherryPick) || there(sequencer)) return { operation: "cherry-pick", merge: null };
		return { operation: null, merge: null };
	} catch (error) {
		return { operation: null, merge: null, error: (error as Error).message };
	}
}

async function checkoutHead(root: string) {
	const [ref, commit] = await Promise.all([
		probe(root, ["symbolic-ref", "--quiet", "HEAD"], 1),
		probe(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1),
	]);
	const name = ref.ok ? ref.stdout.toString().trim() : "";
	if ((name.startsWith("refs/") || ref.code === 1) && commit.ok) {
		return { head: commit.stdout.toString().trim(), branch: name ? name.replace(/^refs\/heads\//, "") : "HEAD", ref: name };
	}
	if (name.startsWith("refs/heads/") && commit.code === 1 && !commit.timedOut && !commit.truncated) {
		const found = await probe(root, ["show-ref", "--verify", "--quiet", name], 1);
		if (found.code === 1 && !found.timedOut && !found.truncated) return { head: null, branch: name.slice(11), ref: name };
	}
	return null;
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Git emits raw path bytes with -z. Refuse an undecodable path rather than mutate another name. */
function nulRecords(bytes: Buffer): string[] | null {
	const text = bytes.toString("utf8");
	return Buffer.from(text).equals(bytes) && (!text || text.endsWith("\0")) ? text.split("\0").slice(0, -1) : null;
}

/** Read the two lists, the conflicts, the branch, and any merge in flight. */
export async function sourceControlStatus(folder: string): Promise<ScOutcome> {
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	return statusAt(folder, root);
}

async function statusAt(folder: string, root: string): Promise<ScOutcome> {
	const [porcelain, head, conflicts, operation] = await Promise.all([
		probe(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
		checkoutHead(root),
		conflictsOf(root),
		operationOf(root),
	]);
	if (!porcelain.ok) return { ok: false, error: porcelain.stderr || "git could not read this repository" };
	if (!conflicts.ok) return conflicts;
	if (operation.error) return { ok: false, error: operation.error };
	if (!head) return { ok: false, error: "git could not verify HEAD" };
	const conflicted = new Set(conflicts.conflicts.map((one) => one.path));
	const staged: ScFile[] = [];
	const changes: ScFile[] = [];
	const rows = nulRecords(porcelain.stdout);
	if (!rows) return { ok: false, error: "git status contains a file name that cannot be read as UTF-8" };
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!row) continue;
		const x = row[0] ?? " ";
		const y = row[1] ?? " ";
		const path = row.slice(3);
		const renamed = (kind: string) => kind === "R" || kind === "C";
		const oldPath = renamed(x) || renamed(y) ? rows[++i] : undefined;
		if (unmergedOf(x, y) || conflicted.has(path)) continue;
		// With a worktree rename, the index still names the source. For a worktree copy, it
		// likewise owns only the source; the copy's destination is new in the worktree.
		if (x !== " " && x !== "?") staged.push({ path: oldPath && renamed(y) && !renamed(x) ? oldPath : path, kind: x, ...(oldPath && renamed(x) ? { oldPath } : {}) });
		if (y !== " " || x === "?") changes.push({ path, kind: x === "?" ? "U" : y, ...(oldPath && renamed(y) ? { oldPath } : {}) });
	}
	let prefix: string;
	try { prefix = relative(root, realpathSync(folder)).split(sep).join("/"); }
	catch { return { ok: false, error: "the board folder could not be read" }; }
	const snapshot = (rows: ScFile[]) => digest([root, head, rows.map((row) => JSON.stringify(row)).sort()]);
	return {
		ok: true,
		status: {
			prefix,
			branch: head.branch,
			detached: !head.ref,
			checkoutId: digest(root),
			head: head.head,
			stagedSnapshot: snapshot(staged),
			changesSnapshot: snapshot(changes),
			staged,
			changes,
			conflicts: conflicts.conflicts,
			operation: operation.operation,
			merge: operation.merge,
		},
	};
}

type Selector = { paths: string[] } | { all: true };
type BatchRefusal = Extract<ScBatchResult, { ok: false }>;

function refused(error: string, status?: ScStatus): BatchRefusal {
	return { ok: false, state: "refused", error, ...(status ? { status } : {}) };
}

function selectorOf(input: unknown): Selector {
	// The internal stage caller also accepts the existing array form.
	if (Array.isArray(input)) input = { paths: input };
	if (!input || typeof input !== "object") throw new Error("pick files or ask for all files");
	const body = input as { paths?: unknown; all?: unknown };
	if (Object.hasOwn(body, "all")) {
		if (body.all !== true || Object.hasOwn(body, "paths")) throw new Error("pick files or ask for all, not both");
		return { all: true };
	}
	return { paths: checkedPaths(body.paths) };
}

function checkedPaths(input: unknown): string[] {
	const result = cleanPaths(input);
	if (!result.ok) throw new Error(result.error);
	return result.paths;
}

function rowsFor(selector: Selector, rows: ScFile[]): ScFile[] {
	const byPath = new Map<string, ScFile[]>();
	for (const row of rows) {
		const entries = byPath.get(row.path);
		if (entries) entries.push(row);
		else byPath.set(row.path, [row]);
	}
	const paths = "all" in selector ? checkedPaths([...byPath.keys()]) : selector.paths;
	return paths.flatMap((path) => {
		const found = byPath.get(path);
		if (!found) throw new Error(`that file is no longer in the applicable changes: ${path}`);
		return found;
	});
}

function batchBlocked(status: ScStatus): string {
	if (status.operation === "merge") return "during a merge the index changes in the merge editor: resolve a file or press Continue";
	if (status.operation) return `finish the ${status.operation} before changing files here`;
	if (status.conflicts.length) return "resolve the conflicted files before changing files here";
	return "";
}

function renameSource(row: ScFile): string[] {
	return row.kind === "R" && row.oldPath ? [row.oldPath] : [];
}

/** A literal pathspec can still mean a directory. Check both Git layers for that case. */
async function checkoutEntries(root: string, head: string | null) {
	const [index, tree] = await Promise.all([
		probe(root, ["ls-files", "--stage", "-z"]),
		head ? probe(root, ["ls-tree", "-r", "--full-tree", "-z", head]) : null,
	]);
	const parse = (result: typeof index | null, kind: string) => {
		const rows = result?.ok ? nulRecords(result.stdout) : result ? null : [];
		if (!rows) throw new Error(result?.stderr || `git could not read the ${kind}`);
		const entries = new Map<string, string>();
		for (const row of rows) {
			const tab = row.indexOf("\t");
			if (tab < 0) throw new Error(`git returned an unreadable ${kind} entry`);
			const path = row.slice(tab + 1);
			if (entries.has(path)) throw new Error("the index has unmerged files");
			entries.set(path, row.slice(0, tab));
		}
		return entries;
	};
	const indexed = parse(index, "index");
	const committed = parse(tree, "committed tree");
	const dirs = new Set<string>();
	for (const paths of [indexed.keys(), committed.keys()]) for (const path of paths) {
		for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
			const parent = path.slice(0, slash);
			if (dirs.has(parent)) break;
			dirs.add(parent);
		}
	}
	return { indexed, committed, dirs };
}

type CheckoutEntries = Awaited<ReturnType<typeof checkoutEntries>>;

function exactLeaf(root: string, path: string, entries: CheckoutEntries, discard = false): Stats | null {
	const mode = (entry?: string) => entry?.split(" ", 1)[0];
	if (entries.dirs.has(path)) throw new Error(`that path also names a directory in Git: ${path}`);
	for (const layer of [entries.indexed, entries.committed]) {
		const kind = mode(layer.get(path));
		if (kind && kind !== "100644" && kind !== "100755" && (discard || kind !== "120000")) throw new Error(`unsupported Git file type: ${path}`);
	}
	const parts = path.split("/");
	let abs = root;
	let key = "";
	for (let i = 0; i < parts.length; i++) {
		abs = join(abs, parts[i]);
		key = key ? `${key}/${parts[i]}` : parts[i];
		if (i < parts.length - 1 && (entries.indexed.has(key) || entries.committed.has(key))) throw new Error(`a parent is not a directory in Git: ${path}`);
		let leaf: Stats;
		try { leaf = lstatSync(abs); } catch (error) { if (missing(error)) continue; throw error; }
		if (i === parts.length - 1 && (leaf.isFile() || (!discard && leaf.isSymbolicLink()))) return leaf;
		if (i === parts.length - 1 || !leaf.isDirectory()) throw new Error(`not a safe file path: ${path}`);
	}
	return null;
}

function writeExact(root: string, args: string[], paths: string[], timeoutMs?: number) {
	return runGit(root, ["--literal-pathspecs", ...args, ...PATHS_FROM_STDIN], { kind: "write", timeoutMs, input: Buffer.from(paths.join("\0") + "\0") });
}

async function refreshed(folder: string, root: string, completed: string[], error?: string, uncertain: string[] = [], unattempted: string[] = []): Promise<ScBatchResult> {
	const read = await statusAt(folder, root);
	if (error) return { ok: false, state: "incomplete", error, count: completed.length, completed, uncertain, unattempted, ...(read.ok ? { status: read.status } : {}) };
	if (!read.ok) return { ok: false, state: "refresh-failed", error: `files changed, but status could not refresh: ${read.error}`, count: completed.length, completed };
	return { ...read, count: completed.length, paths: completed };
}

/** Stage or unstage exact members of one section. All uses the section the human saw. */
export async function sourceControlStage(folder: string, input: unknown, stage: boolean): Promise<ScBatchResult> {
	const root = await toplevel(folder);
	if (!root) return refused("this folder is not a git repository");
	const held = holdWrite(root);
	if (!held.ok) return refused(held.error);
	try {
		const selector = selectorOf(input);
		const read = await statusAt(folder, root);
		if (!read.ok) return refused(read.error);
		const status = read.status;
		const blocked = batchBlocked(status);
		if (blocked) return refused(blocked, status);
		const snapshot = (input as { snapshot?: unknown }).snapshot;
		if (("all" in selector || snapshot !== undefined) && snapshot !== (stage ? status.changesSnapshot : status.stagedSnapshot)) {
			return refused("the changes shown have changed; review the refreshed list and try again", status);
		}
		let paths: string[];
		let writePaths: string[];
		try {
			const rows = rowsFor(selector, stage ? status.changes : status.staged);
			paths = [...new Set(rows.map((one) => one.path))];
			writePaths = checkedPaths([...new Set(rows.flatMap((one) => [one.path, ...renameSource(one)]))]);
			const entries = await checkoutEntries(root, status.head);
			for (const path of writePaths) exactLeaf(root, path, entries);
		} catch (error) { return refused((error as Error).message, status); }
		const args = stage ? ["add"] : status.head ? ["restore", "--staged", `--source=${status.head}`] : ["rm", "--cached", "--force"];
		const wrote = await writeExact(root, args, writePaths);
		return wrote.ok ? await refreshed(folder, root, paths) : await refreshed(folder, root, [], wrote.stderr || "git could not change the staged files", writePaths);
	} catch (error) {
		return refused((error as Error).message);
	} finally {
		inFlight.delete(root);
	}
}

/** Commit the staged files under a message. Nothing staged, or no message, is a refusal with a reason. */
export async function sourceControlCommit(folder: string, message: unknown, expected?: { checkoutId: unknown; stagedSnapshot: unknown; head: unknown; branch: unknown }): Promise<ScCommitOutcome> {
	const text = typeof message === "string" ? message.trim() : "";
	if (!text) return { ok: false, error: "a commit message is needed" };
	if (text.length > 1000) return { ok: false, error: "that message is too long for one commit" };
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const operation = await operationOf(root);
	if (operation.error) return { ok: false, error: operation.error };
	if (operation.operation === "merge") return { ok: false, error: "a merge is in flight: resolve its conflicts and press Continue" };
	const staged = await runGit(root, ["diff", "--cached", "--name-only", "-z"], { kind: "read" });
	if (!staged.ok) return { ok: false, error: staged.stderr || "git could not read the staged files" };
	if (!staged.stdout.toString().split("\0").some(Boolean)) return { ok: false, error: "nothing is staged: stage a file first" };
	const held = holdWrite(root);
	if (!held.ok) return held;
	try {
		if (expected) {
			const read = await statusAt(folder, root);
			if (!read.ok) return read;
			const blocked = batchBlocked(read.status);
			if (blocked) return { ok: false, error: blocked };
			if (read.status.checkoutId !== expected.checkoutId || read.status.stagedSnapshot !== expected.stagedSnapshot ||
				read.status.head !== expected.head || read.status.branch !== expected.branch) {
				return { ok: false, error: "The checkout or staged files changed. Review Changes before committing." };
			}
		}
		const committed = await runGit(root, ["commit", "-m", text], { kind: "write" });
		if (!committed.ok) return { ok: false, error: committed.stderr || "git could not make the commit" };
		return { ok: true, message: text };
	} finally {
		inFlight.delete(root);
	}
}

/** One single-answer pi run: no tools, no session, no extensions, and a hard ceiling on time. The run itself is shared in `child/one-shot.ts` with the git error explanation; this adapter only carries the draft's own timeout and byte cap. */
function runDraft(cli: { command: string; args: string[] }, folder: string, prompt: string, model: string): Promise<string> {
	return runOneShot(cli, folder, prompt, model, { timeoutMs: DRAFT_TIMEOUT_MS, maxBytes: DRAFT_BYTES });
}

/** The capped summary of the staged diff a draft is allowed to read. */
export async function draftSummary(folder: string): Promise<string> {
	const root = (await toplevel(folder)) ?? folder;
	const [names, stat, diff] = await Promise.all([
		runGit(root, ["diff", "--cached", "--name-only", "-z"], { kind: "read" }),
		runGit(root, ["diff", "--cached", "--stat"], { kind: "read", maxBytes: 4096 }),
		runGit(root, ["diff", "--cached"], { kind: "read", maxBytes: DRAFT_DIFF_CHARS * 4 }),
	]);
	const files = names.ok ? names.stdout.toString().split("\0").filter(Boolean) : [];
	const shown = files.slice(0, DRAFT_FILE_NAMES);
	const more = files.length > shown.length ? `\n…and ${files.length - shown.length} more files` : "";
	// A truncated diff still carries its beginning: dropping it entirely would leave the draft
	// with names and no change at all, which is worse than a capped excerpt that says it is capped.
	const diffText = diff.stdout.toString().slice(0, DRAFT_DIFF_CHARS);
	const diffNote = diff.truncated ? "\n(diff excerpt is capped)" : "";
	return [
		`Staged files (${files.length}):`,
		shown.join("\n"),
		more,
		stat.stdout.toString().trim().slice(0, 1024),
		"Diff (capped):",
		diffText + diffNote,
	]
		.filter(Boolean)
		.join("\n");
}

export type ScDraftDeps = {
	run?: typeof runDraft;
};

/** Draft one commit message for the staged files with the helper model. Never commits, and never invents one on failure. */
export async function sourceControlMessage(folder: string, deps: ScDraftDeps = {}): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
	const status = await sourceControlStatus(folder);
	if (!status.ok) return status;
	if (status.status.operation === "merge") return { ok: false, error: "a merge is in flight: its message is already written" };
	if (!status.status.staged.length) return { ok: false, error: "nothing is staged: stage a file first" };
	const model = helperModel();
	if (!model) return { ok: false, error: "no helper model assigned — choose one in settings" };
	const summary = await draftSummary(folder);
	const prompt = [
		"Write exactly one line of a git commit message in conventional style: type(scope): summary.",
		"Use a type from feat, fix, docs, refactor, test, chore. Keep it under 80 characters.",
		"Reply with the message only: no quotes, no code fence, no explanation.",
		"",
		summary,
	].join("\n");
	let answer: string;
	try {
		answer = await (deps.run ?? runDraft)(piCli(), folder, prompt, model);
	} catch (error) {
		return { ok: false, error: `the model could not draft a message: ${(error as Error).message}` };
	}
	const message = answer
		.split("\n")
		.map((line) => line.trim().replace(/^[`"'*>\s]+|[`"'*\s]+$/g, ""))
		.find(Boolean);
	if (!message) return { ok: false, error: "the model answered with no message" };
	return { ok: true, message: message.slice(0, 200) };
}

// ---------- conflicts ----------

/** Whether text still carries an unresolved conflict marker, in any of the shapes git writes. */
export function hasConflictMarkers(text: string): boolean {
	// Seven or more: a repository may widen its markers, and a wider marker is still a marker.
	return /^<{7,}( |$)|^\|{7,}( |$)|^={7,}$|^>{7,}( |$)/m.test(text);
}

/** The merge identity a resolve or continue must still match, so a stale editor cannot win a race. */
async function mergeIdOf(root: string): Promise<string | null> {
	const operation = await operationOf(root);
	return operation.merge ? operation.merge.id : null;
}

/** A conflicted path as a real file inside the repository, or the reason it is not one. */
function safeFile(root: string, path: string): { ok: true; abs: string } | { ok: false; error: string } {
	let leaf;
	try {
		leaf = lstatSync(join(root, path));
	} catch {
		return { ok: false, error: `that file could not be read: ${path}` };
	}
	if (leaf.isSymbolicLink()) return { ok: false, error: `that file is a link, and a link is not resolved here: ${path}` };
	if (!leaf.isFile()) return { ok: false, error: `that is not a file: ${path}` };
	let realRoot: string;
	let realAbs: string;
	try {
		realRoot = realpathSync(root);
		realAbs = realpathSync(join(root, path));
	} catch {
		return { ok: false, error: `that file could not be read: ${path}` };
	}
	if (realAbs !== realRoot && !realAbs.startsWith(realRoot + "/")) return { ok: false, error: `that file lives outside the repository: ${path}` };
	return { ok: true, abs: realAbs };
}

/** A conflicted file's text, if it is a plain text file small enough to edit. */
export async function sourceControlConflict(folder: string, path: unknown): Promise<ScConflictRead> {
	if (typeof path !== "string" || !path.trim()) return { ok: false, error: "a file is needed" };
	const cleaned = cleanPaths([path]);
	if (!cleaned.ok) return cleaned;
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const mergeId = await mergeIdOf(root);
	if (!mergeId) return { ok: false, error: "no merge is in flight in this repository" };
	const conflicts = await conflictsOf(root);
	if (!conflicts.ok) return conflicts;
	if (!conflicts.conflicts.some((one) => one.path === path)) return { ok: false, error: `that file has no conflict: ${path}` };
	const safe = safeFile(root, path);
	if (!safe.ok) return safe;
	let bytes: Buffer;
	try {
		bytes = readFileSync(safe.abs);
	} catch {
		return { ok: false, error: `that file could not be read: ${path}` };
	}
	if (bytes.length > MAX_FILE_BYTES) return { ok: false, error: "that file is too large for the merge editor" };
	if (bytes.includes(0)) return { ok: false, error: "that file is not text, so resolve it outside the editor" };
	return { ok: true, path, mergeId, content: bytes.toString("utf8"), version: createHash("sha256").update(bytes).digest("hex") };
}

/** Save a resolved file and stage exactly it. The text must carry no markers and must be current. */
export async function sourceControlResolve(folder: string, input: { path?: unknown; mergeId?: unknown; version?: unknown; content?: unknown }): Promise<ScOutcome> {
	const cleaned = cleanPaths([input?.path]);
	if (!cleaned.ok) return cleaned;
	const path = cleaned.paths[0];
	if (typeof input?.content !== "string") return { ok: false, error: "the resolved text is needed" };
	if (typeof input?.version !== "string" || typeof input?.mergeId !== "string") return { ok: false, error: "the editor's version is needed" };
	if (hasConflictMarkers(input.content)) return { ok: false, error: "conflict markers remain: accept or remove every hunk first" };
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const held = holdWrite(root);
	if (!held.ok) return held;
	try {
		const mergeId = await mergeIdOf(root);
		if (!mergeId || mergeId !== input.mergeId) return { ok: false, error: "the merge changed while the editor was open: reopen the file" };
		const current = await sourceControlConflict(folder, path);
		if (!current.ok) return current;
		if (current.version !== input.version) return { ok: false, error: "the file changed on disk since it was opened: reopen it" };
		const safe = safeFile(root, path);
		if (!safe.ok) return safe;
		const target = safe.abs;
		const mode = statSync(target).mode;
		const temp = join(root, `.pi-studio-resolve-${randomUUID()}`);
		await writeFile(temp, input.content, "utf8");
		await chmod(temp, mode);
		await rename(temp, target);
		const staged = await runGit(root, ["--literal-pathspecs", "add", "--", path], { kind: "write" });
		if (!staged.ok) return { ok: false, error: `the text was saved but not staged: ${staged.stderr || "git could not stage it"}` };
		return await sourceControlStatus(folder);
	} finally {
		inFlight.delete(root);
	}
}

/** Conclude the merge: commit the index as it stands, with the message the field holds. */
export async function sourceControlContinue(folder: string, input: { message?: unknown; mergeId?: unknown }): Promise<ScOutcome> {
	const text = typeof input?.message === "string" ? input.message.trim() : "";
	if (!text) return { ok: false, error: "a merge message is needed" };
	if (text.length > 4096) return { ok: false, error: "that message is too long for one commit" };
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const held = holdWrite(root);
	if (!held.ok) return held;
	try {
		const operation = await operationOf(root);
		if (operation.operation !== "merge" || !operation.merge) return { ok: false, error: "no merge is in flight in this repository" };
		if (typeof input?.mergeId !== "string" || input.mergeId !== operation.merge.id)
			return { ok: false, error: "the merge changed while the drawer was open: read it again before continuing" };
		const conflicts = await conflictsOf(root);
		if (!conflicts.ok) return conflicts;
		if (conflicts.conflicts.length) return { ok: false, error: `conflicts remain: ${conflicts.conflicts.map((one) => one.path).join(", ")}` };
		const committed = await runGit(root, ["commit", "--cleanup=strip", "-m", text], { kind: "write" });
		if (!committed.ok) return { ok: false, error: committed.stderr || "git could not conclude the merge" };
		return await sourceControlStatus(folder);
	} finally {
		inFlight.delete(root);
	}
}

// ---------- diff and discard ----------


/** One file's diff for the drawer: the text, and whether it was cut or binary. */
export type ScDiff = { ok: true; title: string; content: string; truncated: boolean; binary: boolean } | { ok: false; error: string };

/**
 * One file's diff, staged or working, for the panel's diff modal. An untracked file is drawn as
 * the diff that would add it, which `git diff` will not produce on its own. A conflicted file
 * has no diff to show here: it opens in the merge editor instead.
 */
export async function sourceControlDiff(folder: string, path: unknown, scope: unknown): Promise<ScDiff> {
	const cleaned = cleanPaths([path]);
	if (!cleaned.ok) return cleaned;
	const file = cleaned.paths[0];
	if (scope !== "staged" && scope !== "changes") return { ok: false, error: "a diff scope is needed: staged or changes" };
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const conflicts = await conflictsOf(root);
	if (!conflicts.ok) return conflicts;
	if (conflicts.conflicts.some((one) => one.path === file)) return { ok: false, error: "a conflicted file opens in the merge editor, not as a diff" };
	const status = await sourceControlStatus(folder);
	if (!status.ok) return status;
	const listed = scope === "staged" ? status.status.staged : status.status.changes;
	const entry = listed.find((one) => one.path === file);
	if (!entry) return { ok: false, error: `that file is not in the ${scope === "staged" ? "staged" : "changed"} list: ${file}` };
	// A rename needs both pathspecs to draw as a rename rather than an unrelated add.
	const diff = await sourceDiff(root, scope, entry.oldPath ? [entry.oldPath, file] : [file], entry.kind === "U");
	if (!diff.ok) return diff;
	return {
		ok: true,
		title: `${file} (${scope === "staged" ? "staged" : "working tree"})`,
		content: diff.binary ? "" : diff.text,
		truncated: diff.truncated,
		binary: diff.binary,
	};
}

type DiscardTarget = { path: string; effect: "restore" | "remove-added" | "delete-untracked" };
type DiscardPlan = { board: string; root: string; selector: Selector; fingerprint: string; expires: number };
const discardPlans = new Map<string, DiscardPlan>();
type DiscardPreview = { ok: true; planId: string; count: number; targets: DiscardTarget[] } | BatchRefusal;

function fileStamp(stat: Stats | null) {
	return stat ? [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : null;
}

/** Hash the bytes, not just status letters or mtimes. Check identity before and after the read. */
async function fileDigest(root: string, path: string, stamp: string, budget: { remaining: number; deadline: number }) {
	const file = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		if (!before.isFile() || fileStamp(before) !== stamp) throw new Error(`file changed while reading it: ${path}`);
		if (before.size > budget.remaining) throw new Error("too much file data to verify in one discard; pick a smaller batch");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(Math.min(before.size || 1, 256 * 1024));
		let size = 0;
		while (true) {
			if (Date.now() > budget.deadline) throw new Error("checking the files took too long; pick a smaller batch");
			const { bytesRead } = await file.read(buffer);
			if (!bytesRead) break;
			size += bytesRead;
			if (size > before.size) throw new Error(`file grew while reading it: ${path}`);
			hash.update(buffer.subarray(0, bytesRead));
		}
		if (size !== before.size || fileStamp(await file.stat()) !== stamp) throw new Error(`file changed while reading it: ${path}`);
		budget.remaining -= size;
		return hash.digest("hex");
	} finally { await file.close(); }
}

async function planDiscard(root: string, status: ScStatus, selector: Selector) {
	const rows = rowsFor(selector, [...status.staged, ...status.changes]);
	const sources = new Set(rows.flatMap(renameSource));
	const paths = checkedPaths([...new Set([...rows.map((row) => row.path), ...sources])].sort());
	const untracked = new Set(status.changes.filter((row) => row.kind === "U").map((row) => row.path));
	const entries = await checkoutEntries(root, status.head);
	const budget = { remaining: MAX_DISCARD_BYTES, deadline: Date.now() + DISCARD_CHECK_MS };
	const targets = [];
	for (const path of paths) {
		if (Date.now() > budget.deadline) throw new Error("checking the files took too long; pick a smaller batch");
		const leaf = exactLeaf(root, path, entries, true);
		const indexed = entries.indexed.get(path);
		const committed = entries.committed.get(path);
		// A recreated staged deletion may be ignored and therefore absent from status's U rows.
		if ((leaf && (sources.has(path) || committed && !indexed)) || (untracked.has(path) && (indexed || committed))) {
			throw new Error(`ambiguous file replacement; keep or move it before discarding: ${path}`);
		}
		const effect: DiscardTarget["effect"] = committed ? "restore" : indexed ? "remove-added" : "delete-untracked";
		if (!leaf && !indexed && !committed) throw new Error(`the file is no longer there: ${path}`);
		const stamp = fileStamp(leaf);
		targets.push({ path, effect, indexed, committed, stamp, hash: stamp ? await fileDigest(root, path, stamp, budget) : null });
	}
	return { entries, targets, fingerprint: digest([root, status.head, status.branch, status.detached, targets]) };
}

/** Preparing a discard never writes. Only the exact preview, from the same board, can be applied. */
export async function sourceControlDiscardPreview(folder: string, board: string, input: unknown): Promise<DiscardPreview> {
	const root = await toplevel(folder);
	if (!root) return refused("this folder is not a git repository");
	const held = holdWrite(root);
	if (!held.ok) return refused(held.error);
	try {
		const selector = selectorOf(input);
		const read = await statusAt(folder, root);
		if (!read.ok) return refused(read.error);
		const blocked = batchBlocked(read.status);
		if (blocked) return refused(blocked, read.status);
		const { stagedSnapshot, changesSnapshot } = input as { stagedSnapshot?: unknown; changesSnapshot?: unknown };
		if (("all" in selector || stagedSnapshot !== undefined || changesSnapshot !== undefined) && (stagedSnapshot !== read.status.stagedSnapshot || changesSnapshot !== read.status.changesSnapshot)) {
			return refused("the changes shown have changed; review the refreshed list and try again", read.status);
		}
		const plan = await planDiscard(root, read.status, selector);
		const now = Date.now();
		for (const [id, pending] of discardPlans) if (pending.expires <= now) discardPlans.delete(id);
		while (discardPlans.size >= MAX_DISCARD_PLANS) discardPlans.delete(discardPlans.keys().next().value!);
		const planId = randomUUID();
		discardPlans.set(planId, { board, root, selector, fingerprint: plan.fingerprint, expires: now + DISCARD_TTL_MS });
		return { ok: true, planId, count: plan.targets.length, targets: plan.targets.map(({ path, effect }) => ({ path, effect })) };
	} catch (error) {
		return refused((error as Error).message);
	} finally { inFlight.delete(root); }
}

export async function sourceControlDiscard(folder: string, board: string, planId: unknown): Promise<ScBatchResult> {
	if (typeof planId !== "string") return refused("preview the discard before confirming");
	const pending = discardPlans.get(planId);
	if (!pending || pending.board !== board || pending.expires <= Date.now()) return refused("the discard preview has expired or is no longer available; preview again");
	const root = await toplevel(folder);
	if (!root || root !== pending.root) return refused("the checkout changed; preview the discard again");
	const held = holdWrite(root);
	if (!held.ok) return refused(held.error);
	try {
		if (discardPlans.get(planId) !== pending || pending.expires <= Date.now()) return refused("the discard preview is no longer available; preview again");
		discardPlans.delete(planId);
		const read = await statusAt(folder, root);
		if (!read.ok) return refused(read.error);
		const status = read.status;
		const blocked = batchBlocked(status);
		if (blocked) return refused(blocked, status);
		let plan: Awaited<ReturnType<typeof planDiscard>>;
		try {
			plan = await planDiscard(root, status, pending.selector);
			if (plan.fingerprint !== pending.fingerprint) return refused("the discard targets changed; preview again", status);
			// Recheck the index, checkout and file identities after the potentially long content scan.
			const [latest, entries] = await Promise.all([statusAt(folder, root), checkoutEntries(root, status.head)]);
			if (!latest.ok) return refused(latest.error);
			if (batchBlocked(latest.status) || latest.status.changesSnapshot !== status.changesSnapshot || latest.status.stagedSnapshot !== status.stagedSnapshot || plan.targets.some((target) =>
				entries.indexed.get(target.path) !== target.indexed || fileStamp(exactLeaf(root, target.path, entries, true)) !== target.stamp)) {
				return refused("the discard targets or checkout changed; preview again", latest.status);
			}
		} catch (error) { return refused(`could not verify the discard; preview again: ${(error as Error).message}`, status); }

		const trackedTargets = plan.targets.filter((one) => one.indexed || one.committed);
		const tracked = trackedTargets.map((one) => one.path);
		const remove = plan.targets.filter((one) => one.stamp && (one.effect === "delete-untracked" || !status.head));
		const completed: string[] = [];
		const deadline = Date.now() + DISCARD_WRITE_MS;
		const checkWorking = (one: (typeof plan.targets)[number], entries: CheckoutEntries) => {
			if (Date.now() >= deadline) throw new Error("the discard reached its time limit; review the remaining changes");
			if (fileStamp(exactLeaf(root, one.path, entries, true)) !== one.stamp) throw new Error(`file changed after confirmation: ${one.path}`);
		};
		const removePaths = remove.map((one) => one.path);
		const inIndexOnly = new Set<string>();
		if (status.head) {
			// Check each file just before Git overwrites it: a save during an earlier restore is
			// not covered by the preview. Neither this nor the lock can exclude external writers.
			const args = ["restore", `--source=${status.head}`, "--staged", "--worktree"];
			for (const [i, one] of trackedTargets.entries()) {
				try { checkWorking(one, plan.entries); }
				catch (error) {
					const reason = (error as Error).message;
					if (!completed.length) {
						const current = await statusAt(folder, root);
						return refused(reason, current.ok ? current.status : undefined);
					}
					return await refreshed(folder, root, completed, reason, [], [...tracked.slice(i), ...removePaths]);
				}
				const wrote = await writeExact(root, args, [one.path], Math.max(1, Math.min(30_000, deadline - Date.now())));
				if (!wrote.ok) return await refreshed(folder, root, completed, wrote.stderr || `git could not discard ${one.path}`, [one.path], [...tracked.slice(i + 1), ...removePaths]);
				completed.push(one.path);
			}
		} else if (tracked.length) {
			const wrote = await writeExact(root, ["rm", "--cached", "--force"], tracked);
			const trackedSet = new Set(tracked);
			if (!wrote.ok) return await refreshed(folder, root, completed, wrote.stderr || "git could not remove staged additions", tracked, removePaths.filter((path) => !trackedSet.has(path)));
			const toRemove = new Set(removePaths);
			for (const path of tracked) {
				if (toRemove.has(path)) inIndexOnly.add(path);
				else completed.push(path);
			}
		}
		const removeFailure = (error: unknown, from: number, failed: string[] = []) => {
			const remaining = removePaths.slice(from);
			return refreshed(folder, root, completed, (error as Error).message, [...failed, ...remaining.filter((path) => inIndexOnly.has(path))], remaining.filter((path) => !inIndexOnly.has(path)));
		};
		let entries = plan.entries;
		if (tracked.length && remove.length) {
			try {
				// Git or a filter may have changed the index while restoring the tracked paths.
				entries = await checkoutEntries(root, status.head);
			} catch (error) { return await removeFailure(error, 0); }
		}
		for (let i = 0; i < remove.length; i++) {
			const one = remove[i];
			try {
				checkWorking(one, entries);
				if (entries.indexed.has(one.path)) throw new Error(`file was staged after confirmation: ${one.path}`);
				await unlink(join(root, one.path));
				completed.push(one.path);
			} catch (error) {
				return await removeFailure(error, i + 1, [one.path]);
			}
		}
		return await refreshed(folder, root, completed);
	} finally { inFlight.delete(root); }
}

// ---------- file at HEAD and .gitignore ----------

/** One file's text at HEAD, for "Open File (HEAD)". */
export type ScFileAtHead = { ok: true; content: string; truncated: boolean; binary: boolean } | { ok: false; error: string };

/** A file as HEAD held it, bounded and binary-checked like every view. Nothing is checked out. */
export async function sourceControlFileAtHead(folder: string, path: unknown): Promise<ScFileAtHead> {
	const cleaned = cleanPaths([path]);
	if (!cleaned.ok) return cleaned;
	const file = cleaned.paths[0];
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const shown = await fileAtHead(root, file);
	if (!shown.ok) return { ok: false, error: shown.error || "that file is not in HEAD" };
	return { ok: true, content: shown.binary ? "" : shown.text, truncated: shown.truncated, binary: shown.binary };
}

/** A root-anchored literal .gitignore pattern for one path: a `#` starts a comment and `*`
 * matches everything in gitignore syntax, so the name is escaped and pinned to the root. */
function gitignorePattern(path: string): string {
	const escaped = path.replace(/\\/g, "\\\\").replace(/([*?#[!]|[ \t])/g, "\\$1");
	return `/${escaped}`;
}

/**
 * Add one untracked file to the repository's .gitignore, so it leaves the changed list for good.
 * Only an untracked file qualifies: ignoring a tracked one would not untrack it, and the panel
 * would be promising what git will not do.
 */
export async function sourceControlIgnore(folder: string, path: unknown): Promise<ScOutcome> {
	const cleaned = cleanPaths([path]);
	if (!cleaned.ok) return cleaned;
	const file = cleaned.paths[0];
	const root = await toplevel(folder);
	if (!root) return { ok: false, error: "this folder is not a git repository" };
	const status = await sourceControlStatus(folder);
	if (!status.ok) return status;
	const entry = status.status.changes.find((one) => one.path === file);
	if (!entry || entry.kind !== "U") return { ok: false, error: `only an untracked file can be added to .gitignore: ${file}` };
	const held = holdWrite(root);
	if (!held.ok) return held;
	try {
		const target = join(root, ".gitignore");
		let existing = "";
		try {
			const leaf = lstatSync(target);
			// A link or a non-file at this name is not this repository's ignore file to rewrite.
			if (leaf.isSymbolicLink() || !leaf.isFile()) return { ok: false, error: ".gitignore is a link or not a file, so it was not edited" };
			existing = readFileSync(target, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: ".gitignore could not be read" };
		}
		if (existing.split("\n").some((line) => line.trim() === file)) return await sourceControlStatus(folder);
		const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
		await writeFile(target, existing + prefix + gitignorePattern(file) + "\n", "utf8");
		return await sourceControlStatus(folder);
	} finally {
		inFlight.delete(root);
	}
}
