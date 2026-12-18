/**
 * The one thing a board says about how the work a child does comes back onto the board's own branch: one
 * of two default Git strategies. Cherry-pick is available for individual handoffs.
 */



/** How a child's branch is brought back onto the branch the boss works on. */
export const CHILD_INTEGRATION: readonly string[] = ["merge", "rebase"];



/** What a board holds before anybody chooses, and what an older board file is read as. */
export const INTEGRATION_DEFAULT = "merge";



/** Only the chosen strategy is shown to the parent. IDs stay stable in saved settings. */
export const INTEGRATION_PROMPT: Record<string, string> = {
	merge: "merge — git merge --no-ff <branch>.",
	rebase: [
		"rebase + fast-forward — once the child is finished, review its committed work and confirm both worktrees are clean and on their respective work branches.",
		'If your branch is not already an ancestor of the child branch, run `git -C "<child-worktree>" rebase --no-update-refs <parent-branch>` to replay the child’s work onto your branch. Ask before rewriting shared history or proceeding if the branch point is unclear. Never rebase your own branch onto the child.',
		"Check the result and run the relevant tests at the child tip before running `git merge --ff-only <child-branch>` from your own worktree. If you cannot complete the rebase safely, abort it. If the fast-forward fails, stop and recheck the branch tips; do not fall back to a merge commit.",
		"Example: if you made no commits while the child worked directly ahead of you, skip the rebase and fast-forward to the verified child tip.",
	].join(" "),
};



export const CHERRY_PICK_GUIDANCE = [
	"For an individual handoff, you may use `git cherry-pick <sha>` on your own branch for explicitly selected commits, in dependency order.",
	"Example: if only a standalone fix from a larger experiment was approved, cherry-pick the fix and leave the experiment in the child branch. A partial pick does not mean all child work landed.",
].join(" ");

/** Missing and retired choices (including `cherry-pick`) use the default. */
export function integrationOf(config: unknown): string {
	const chosen = (config ?? {}) as { childIntegration?: unknown };
	return typeof chosen.childIntegration === "string" && CHILD_INTEGRATION.includes(chosen.childIntegration)
		? chosen.childIntegration
		: INTEGRATION_DEFAULT;
}
