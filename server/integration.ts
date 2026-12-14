/**
 * The one thing a board says about how the work a child does comes back onto the board's own branch: one
 * of three git strategies, `merge` unless a human chose otherwise.
 *
 * This module is the only place the ids are written down. A board file may hold anything; what reaches a
 * prompt or a git command is one of these ids or the default.
 */



/** How a child's branch is brought back onto the branch the boss works on. */
export const CHILD_INTEGRATION: readonly string[] = ["merge", "cherry-pick", "rebase"];



/** What a board holds before anybody chooses, and what an older board file is read as. */
export const INTEGRATION_DEFAULT = "merge";



/** Only the chosen strategy is shown to the parent. IDs stay stable in saved settings. */
export const INTEGRATION_PROMPT: Record<string, string> = {
	merge: "merge — git merge --no-ff <branch>.",
	"cherry-pick": [
		"cherry-pick — bring back only explicitly approved commits. Run `git cherry-pick <sha>` on your own branch for each selected commit, in dependency order.",
		"Example: the child found a standalone fix during a larger experiment. If only the fix was approved, pick its commit and leave the experiment in the child branch. If no commits were selected, ask which to take. Do not treat a partial pick as proof that all child work landed.",
	].join(" "),
	rebase: [
		"rebase + fast-forward — once the child is finished, review its committed work and confirm both worktrees are clean and on their respective work branches.",
		'If your branch is not already an ancestor of the child branch, run `git -C "<child-worktree>" rebase --no-update-refs <parent-branch>` to replay the child’s work onto your branch. Ask before rewriting shared history or proceeding if the branch point is unclear. Never rebase your own branch onto the child.',
		"Check the result and run the relevant tests at the child tip before running `git merge --ff-only <child-branch>` from your own worktree. If you cannot complete the rebase safely, abort it. If the fast-forward fails, stop and recheck the branch tips; do not fall back to a merge commit.",
		"Example: if you made no commits while the child worked directly ahead of you, skip the rebase and fast-forward to the verified child tip.",
	].join(" "),
};



/**
 * The strategy a board holds. Something nobody recognises is not a choice, so it reads as the default:
 * a board file written before this setting existed is a `merge` board.
 */
export function integrationOf(config: unknown): string {
	const chosen = (config ?? {}) as { childIntegration?: unknown };
	return typeof chosen.childIntegration === "string" && CHILD_INTEGRATION.includes(chosen.childIntegration)
		? chosen.childIntegration
		: INTEGRATION_DEFAULT;
}
