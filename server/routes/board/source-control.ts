/**
 * The source control drawer's routes: the status it reads, the staging it asks for, the commit it
 * makes, the message it drafts, and the conflict read, resolve and continue that conclude a merge.
 *
 * They are one file because they are one surface, and they read `board.folder` and nothing else,
 * the way the Explorer does: never a thread's tree, never a path a request names above the
 * repository. None of them is in THREAD_ROUTES: a child reports in its last message instead of
 * staging, committing or resolving in the human's checkout, the way it may not rename or delete
 * its files. Failures answer JSON, so the panel can show git's own reason — a hook refusal or a
 * missing identity is not the same sentence as "the daemon answered 409".
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sourceControlCommit, sourceControlConflict, sourceControlContinue, sourceControlDiff, sourceControlDiscard, sourceControlDiscardPreview, sourceControlFileAtHead, sourceControlIgnore, sourceControlMessage, sourceControlResolve, sourceControlStage, sourceControlStatus } from "../../git/source-control.ts";
import type { ScBatchResult } from "../../git/source-control.ts";
import { answer, readJson } from "../../http.ts";
import { log } from "../../logs.ts";

/** The board's folder is the whole of this surface's world; nothing else is read from a board. */
type BoardFolder = { id: string; folder: string };

/** A refusal as JSON, so the panel reads the reason rather than a status code. */
function refuse(res: ServerResponse, error: string): void {
	answer(res, 409, { ok: false, error });
}

type ActionOutcome = { ok: true; count?: number; paths?: string[] } | { ok: false; error: string; state?: string; count?: number; completed?: string[]; uncertain?: string[]; unattempted?: string[] };

/** An action is one readable Logs entry, in addition to the lower-level Git command traces. */
async function record<T extends ActionOutcome>(board: BoardFolder, action: string, run: () => Promise<T>): Promise<T> {
	const started = Date.now();
	const meta = { action, workspace: board.id, cwd: board.folder };
	try {
		const outcome = await run();
		const count = outcome.count;
		const state = outcome.ok ? "done" : outcome.state ?? "refused";
		const result = outcome.ok ? (count === undefined ? "done" : `${count} ${count === 1 ? "path" : "paths"}`) : `${state}: ${outcome.error}`;
		const sample = (paths?: string[]) => paths && { count: paths.length, paths: paths.slice(0, 8) };
		log(outcome.ok ? "info" : state === "refused" ? "warning" : "error", "source-control", `${action}: ${result}`, {
			...meta, state, dur: Date.now() - started, ...(count === undefined ? {} : { count }),
			...(outcome.ok && outcome.paths ? { paths: sample(outcome.paths) } : {}),
			...(!outcome.ok && outcome.completed ? { completed: sample(outcome.completed) } : {}),
			...(!outcome.ok && outcome.state === "incomplete" ? { uncertain: sample(outcome.uncertain), unattempted: sample(outcome.unattempted) } : {}),
		});
		return outcome;
	} catch (error) {
		log("error", "source-control", `${action} failed unexpectedly`, { ...meta, dur: Date.now() - started }, (error as Error).message);
		throw error;
	}
}

function answerBatch(res: ServerResponse, outcome: ScBatchResult, failureStatus: number): void {
	if (!outcome.ok) return void answer(res, failureStatus, outcome);
	answer(res, 200, { ok: true, count: outcome.count, ...outcome.status });
}

/** The two lists, the conflicts, and any merge in flight, as they stand now. */
export async function onSourceControlStatus(_req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const outcome = await sourceControlStatus(board.folder);
	if (!outcome.ok) return void answer(res, 200, { ok: false, error: outcome.error });
	answer(res, 200, { ok: true, ...outcome.status });
}

/** Stage the files a press picked, and answer with the lists as they now stand. */
export async function onSourceControlStage(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, body.all === true ? "Stage all" : "Stage", () => sourceControlStage(board.folder, body, true));
	answerBatch(res, outcome, 200);
}

/** Unstage the files a press picked, and answer with the lists as they now stand. */
export async function onSourceControlUnstage(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, body.all === true ? "Unstage all" : "Unstage", () => sourceControlStage(board.folder, body, false));
	answerBatch(res, outcome, 200);
}

/** Commit the staged files under the message the field holds. */
export async function onSourceControlCommit(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, "Commit", () => sourceControlCommit(board.folder, body.message));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, message: outcome.message });
}

/** Draft a message for the staged files with the model that names threads. */
export async function onSourceControlMessage(_req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const outcome = await record(board, "Draft commit message", () => sourceControlMessage(board.folder));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, message: outcome.message });
}

/** One conflicted file's text and the version it was read at, for the merge editor. */
export async function onSourceControlConflict(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const outcome = await record(board, "Open conflict", () => sourceControlConflict(board.folder, url.searchParams.get("path")));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, path: outcome.path, mergeId: outcome.mergeId, content: outcome.content, version: outcome.version });
}

/** Save a resolved file and stage exactly it, answering with the lists as they now stand. */
export async function onSourceControlResolve(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, "Resolve conflict", () => sourceControlResolve(board.folder, body));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, ...outcome.status });
}

/** Conclude the merge: commit the index as it stands under the merge message. */
export async function onSourceControlContinue(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, "Continue merge", () => sourceControlContinue(board.folder, body));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, ...outcome.status });
}

/** One file's diff, staged or working, for the drawer's diff modal. */
export async function onSourceControlDiff(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const outcome = await record(board, "Open diff", () => sourceControlDiff(board.folder, url.searchParams.get("path"), url.searchParams.get("scope")));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, title: outcome.title, content: outcome.content, truncated: outcome.truncated, binary: outcome.binary });
}

/** Preview exact discard effects without making any writes. */
export async function onSourceControlDiscardPreview(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, body.all === true ? "Preview discard all" : "Preview discard", () => sourceControlDiscardPreview(board.folder, board.id, body));
	answer(res, outcome.ok ? 200 : 409, outcome);
}

/** Apply only an exact, confirmed, single-use preview. */
export async function onSourceControlDiscard(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, "Discard", () => sourceControlDiscard(board.folder, board.id, body.planId));
	answerBatch(res, outcome, 409);
}

/** One file as HEAD held it, read-only, for the menu's Open File (HEAD). */
export async function onSourceControlFileAtHead(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const outcome = await record(board, "Open committed file", () => sourceControlFileAtHead(board.folder, url.searchParams.get("path")));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, content: outcome.content, truncated: outcome.truncated, binary: outcome.binary });
}

/** Add one untracked file to the repository's .gitignore. */
export async function onSourceControlIgnore(req: IncomingMessage, res: ServerResponse, board: BoardFolder): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	const outcome = await record(board, "Add to .gitignore", () => sourceControlIgnore(board.folder, body.path));
	if (!outcome.ok) return void refuse(res, outcome.error);
	answer(res, 200, { ok: true, ...outcome.status });
}
