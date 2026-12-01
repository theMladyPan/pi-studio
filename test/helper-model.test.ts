import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * The helper model is one studio-wide choice that both quick jobs read at call time: naming a thread
 * and drafting a commit message. With no saved pair, both skip the model call.
 */

// The state folder is resolved once, when the modules below load, so it is set first.
const state = mkdtempSync(join(tmpdir(), "pi-studio-helper-state-"));
process.env.PI_STUDIO_STATE = state;

const { helperModel, reloadWorkspaces, activeHomeDefaults } = await import("../server/workspaces.ts");
const { sourceControlMessage } = await import("../server/git/source-control.ts");
const { scratchRepo } = await import("../test-support/git.ts");

const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Write the workspaces file the daemon reloads its defaults from, the way `/defaults` would. */
function writeDefaults(defaults: Record<string, unknown>) {
	writeFileSync(join(state, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [], defaults }));
	reloadWorkspaces();
}

test("the helper model is the saved pair, or unassigned", () => {
	writeDefaults({ helperProvider: "provider-b", helperModel: "model-b" });
	assert.equal(helperModel(), "provider-b/model-b");
	assert.equal(activeHomeDefaults().helperProvider, "provider-b");
	assert.equal(activeHomeDefaults().helperModel, "model-b");

	writeDefaults({});
	assert.equal(helperModel(), undefined);
	assert.equal(activeHomeDefaults().helperModel, undefined);
});

test("commit drafting requires the saved helper and returns one line", async () => {
	writeDefaults({});
	const repo = scratchRepo();
	try {
		writeFileSync(join(repo, "note.txt"), "hello\n");
		git(repo, "add", "note.txt");
		const missing = await sourceControlMessage(repo, {
			run: async () => assert.fail("draft ran without a helper assignment"),
		});
		assert.match(!missing.ok ? missing.error : "", /no helper model assigned/);

		writeDefaults({ helperProvider: "provider-b", helperModel: "model-b" });
		const drafted = await sourceControlMessage(repo, {
			run: async (_cli, _folder, prompt, model) => {
				assert.equal(model, "provider-b/model-b");
				assert.match(prompt, /note\.txt/);
				return "```\nfeat(note): add a note\nsecond thoughts\n```\n";
			},
		});
		assert.deepEqual(drafted, { ok: true, message: "feat(note): add a note" });
		const silent = await sourceControlMessage(repo, { run: async () => "   \n" });
		assert.match(!silent.ok ? silent.error : "", /no message/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(state, { recursive: true, force: true });
	}
});
