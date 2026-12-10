/**
 * The three routes that make the Git Graph page possible: the page itself, the view state it reads,
 * and the message it posts.
 *
 * They are one file because they are one surface, and they are separated from `server/main.ts` for
 * the same reason every other feature's routes are: the table there names a file, and the answers
 * live beside the thing they answer for. The page sits in front of the caller check on purpose — a
 * page is not data — and the other two sit behind it, so a command reaches git only for a caller the
 * daemon has already identified and a workspace it has already loaded.
 *
 * The page and the client modules it loads are pi-studio's own, served by the `/client` rule in
 * `main.ts`; nothing here looks for a copy of anybody's browser extension, and no route serves one.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildViewState } from "../git/gitgraph/config.ts";
import { runLibreAction } from "../git/gitgraph/actions.ts";
import { isHash, isRefName } from "../git/gitgraph/validate.ts";
import { libreBranches } from "../git/gitgraph/read.ts";
import { sourceControlCommit, sourceControlStage, sourceControlStatus } from "../git/source-control.ts";
import { respond } from "../git/gitgraph/dispatch.ts";
import type { DispatchBoard } from "../git/gitgraph/dispatch.ts";
import { reposFor } from "../git/gitgraph/repos.ts";
import { DEFAULT_REPO_STATE, stateFor } from "../git/gitgraph/state.ts";
import type { GitRepoState } from "../git/gitgraph/libre.ts";
import { answer, readJson, serveStatic } from "../http.ts";
import type { GitGraphInitPayload } from "../git/gitgraph/libre.ts";

// ---------- the page ----------

const PAGE_CSP =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'self'";

export function onGitPage(res: ServerResponse): void {
	serveStatic(res, "gitgraph.html", "text/html; charset=utf-8", {
		"X-Frame-Options": "SAMEORIGIN",
		"Referrer-Policy": "no-referrer",
		"Cache-Control": "no-store",
		"Content-Security-Policy": PAGE_CSP,
	});
}

// ---------- what the page is handed ----------

function stateOf(stored: GitRepoState | undefined, label: string): GitRepoState {
	return stored ? { ...stored, displayName: stored.displayName ?? label } : { ...DEFAULT_REPO_STATE, displayName: label };
}

/**
 * The three globals the page reads before it draws, and whether it may draw at all.
 *
 * A board whose folder is no repository is the one refusal left: there is nothing to draw and the
 * sentence says which folder was looked at. `version` is the page's own version slot and this daemon
 * has no second copy to name, so it answers `null`; a tab that reads it gets one value forever.
 */
export async function onGitInit(res: ServerResponse, board: DispatchBoard): Promise<void> {
	const repos = await reposFor(board);
	const paths = [...repos.keys()];
	const state = stateFor(board);
	const unavailable = (reason: string): GitGraphInitPayload => ({ available: false, reason, viewState: null, version: null });
	if (paths.length === 0) {
		answer(res, 200, unavailable(`this workspace has no repository to show: ${board.folder} is not one, and none of its trees is`));
		return;
	}
	const stored = state.repos;
	const repoStates: Record<string, GitRepoState> = {};
	for (const path of paths) {
		const entry = repos.get(path);
		repoStates[path] = stateOf(stored[path], entry?.label ?? path);
	}
	const lastActiveRepo = state.lastActiveRepo !== null && paths.includes(state.lastActiveRepo) ? state.lastActiveRepo : paths[0];
	const viewState = buildViewState(undefined, { repos: repoStates, lastActiveRepo, repoLayout: { worktrees: {}, outside: [] } });
	answer(res, 200, { available: true, reason: null, viewState, version: null } satisfies GitGraphInitPayload);
}

// ---------- the message ----------

export async function onGitMsg(req: IncomingMessage, res: ServerResponse, board: DispatchBoard): Promise<void> {
	const body = await readJson(req, res);
	if (body === null) return;
	answer(res, 200, await respond(board, body));
}

// Mobile sends the worktree and the checkout it showed. Classic keeps its existing routes.
const mobileWrites = new Set<string>();

export async function onMobileGitChanges(req: IncomingMessage, res: ServerResponse, board: DispatchBoard): Promise<void> {
	const url = new URL(req.url ?? "/", "http://localhost");
	const repo = url.searchParams.get("repo");
	const entry = repo ? (await reposFor(board)).get(repo) : undefined;
	const refuse = (error: string) => answer(res, 409, { ok: false, error });
	if (!repo || !entry) return void refuse("This worktree is no longer available.");
	if (req.method === "GET") {
		const result = await sourceControlStatus(repo);
		if (!result.ok) return void refuse(result.error);
		return void answer(res, 200, { ok: true, ...result.status, busy: entry.live });
	}
	const body = await readJson(req, res);
	if (body === null) return;
	if (mobileWrites.has(repo)) return void refuse("Another Git action is still running in this worktree.");
	mobileWrites.add(repo);
	try {
		const current = (await reposFor(board)).get(repo);
		if (!current || current.live) return void refuse("This worktree is unavailable or still in use by an agent.");
		const result = await sourceControlStatus(repo);
		if (!result.ok) return void refuse(result.error);
		const status = result.status;
		if (status.checkoutId !== body.checkoutId || status.head !== body.head || status.branch !== body.currentBranch) return void refuse("The checkout changed. Review the current branch and try again.");
		if (status.operation || status.conflicts.length) return void refuse("Finish or abort the current Git operation before making another change.");
		const command = body.command;
		if (command === "stage" || command === "unstage") {
			if (typeof body.snapshot !== "string") return void refuse("Refresh Changes before staging files.");
			const moved = await sourceControlStage(repo, { paths: body.paths, snapshot: body.snapshot }, command === "stage");
			return void answer(res, 200, moved);
		}
		if (command === "commit") {
			const made = await sourceControlCommit(repo, body.message, { checkoutId: body.checkoutId, stagedSnapshot: body.stagedSnapshot, head: body.head, branch: body.currentBranch });
			if (!made.ok) return void refuse(made.error);
			return void answer(res, 200, made);
		}
		let fields: Record<string, unknown>;
		if (command === "createBranch" || command === "addTag") {
			if (!isRefName(body.name) || !isHash(body.hash) || ![40, 64].includes(body.hash.length)) return void refuse("Enter a valid name and select a commit.");
			fields = command === "createBranch" ? { branchName: body.name, commitHash: body.hash }
				: { tagName: body.name, commitHash: body.hash, lightweight: true };
		} else if (command === "checkoutBranch" || command === "mergeBranch" || command === "mergeCommit" || command === "rebaseCurrentBranch") {
			if (status.staged.length || status.changes.length) return void refuse("Commit or set aside local changes before switching, merging, or rebasing.");
			if (command !== "checkoutBranch" && (status.detached || !status.head)) return void refuse("Check out a local branch before merging or rebasing.");
			if (command === "mergeCommit") {
				const hash = body.hash;
				if (!isHash(hash) || hash.length !== status.head?.length || hash.toLowerCase() === status.head) return void refuse("Select a different commit.");
				fields = { commitHash: hash };
			} else {
				const selected = body.branch;
				if (!isRefName(selected) || selected === status.branch) return void refuse("Select a different local branch.");
				const listed = await libreBranches(repo, false, []);
				if (!listed.branches.includes(selected)) return void refuse("That local branch is no longer available.");
				fields = command === "checkoutBranch" ? { branchName: selected }
					: command === "mergeBranch" ? { branchName: `refs/heads/${selected}` } : { target: `refs/heads/${selected}` };
			}
		} else return void refuse("This Git action is not available on Mobile.");
		const error = await runLibreAction(repo, { command, ...fields }, current);
		return void answer(res, 200, error ? { ok: false, error } : { ok: true });
	} finally {
		mobileWrites.delete(repo);
	}
}
