import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const BOARD_JS = new URL("../public/client/board.js", import.meta.url);
const BOARD_CSS = new URL("../public/client/styles/board.css", import.meta.url);

type Sub = { text: string; title: string };
type Core = {
	worktreeLabel: (tree: any) => string;
	worktreeTitle: (tree: any) => string;
	stickySub: (data: any) => Sub;
	bossSub: (data: any, entry: { id: string }) => Sub;
};

function loadHeaderHelpers(stubs: { runningChild?: (id: string) => string; masterTitle?: (id: string) => string } = {}): Core {
	const source = readFileSync(BOARD_JS, "utf8");
	const wtStart = source.indexOf("function worktreeLabel(");
	const wtEnd = source.indexOf("function worktreeLine(");
	assert.ok(wtStart >= 0 && wtEnd > wtStart, "worktree helpers are present in public/client/board.js");

	const subStart = source.indexOf("function stickySub(");
	const subEnd = source.indexOf("function noteSub(");
	assert.ok(subStart >= 0 && subEnd > subStart, "stickySub and bossSub are present in public/client/board.js");

	const code = `${source.slice(wtStart, wtEnd)}\n${source.slice(subStart, subEnd)}\nreturn { worktreeLabel, worktreeTitle, stickySub, bossSub };`;
	return new Function("runningChild", "masterTitle", code)(
		stubs.runningChild ?? (() => ""),
		stubs.masterTitle ?? (() => ""),
	) as Core;
}

test("thread card headers show the working branch and tooltip instead of sent", () => {
	const { stickySub } = loadHeaderHelpers();

	const branched = stickySub({
		status: "sent",
		worktree: {
			path: "/repo/.agents/c527b45b",
			base: "dev",
			branch: "feat/steer-queued-message-c527b45b",
		},
	});
	assert.equal(branched.text, "feat/steer-queued-message-c527b45b");
	assert.equal(branched.title, "feat/steer-queued-message-c527b45b\n/repo/.agents/c527b45b\ncut from dev");

	const detached = stickySub({
		status: "sent",
		worktree: { path: "/repo/.agents/6ffeb761", base: "dev" },
	});
	assert.equal(detached.text, "detached on dev");
	assert.equal(detached.title, "/repo/.agents/6ffeb761\ncut from dev");

	const skipped = stickySub({
		status: "sent",
		worktree: { skipped: "this folder is not a git repository" },
	});
	assert.equal(skipped.text, "no worktree");
	assert.equal(skipped.title, "no worktree: this folder is not a git repository");

	const fresh = stickySub({ status: "queued" });
	assert.equal(fresh.text, "queued");
	assert.equal(fresh.title, "");

	const sentWithoutTree = stickySub({ status: "sent" });
	assert.equal(sentWithoutTree.text, "");
});

test("spawned children and waiting bosses preserve context alongside branch info", () => {
	const { stickySub, bossSub } = loadHeaderHelpers({
		masterTitle: (id) => (id === "parent-1" ? "Boss thread" : ""),
		runningChild: (id) => (id === "boss-1" ? "Scout worker" : ""),
	});

	const child = stickySub({
		status: "sent",
		parentThread: "parent-1",
		worktree: { path: "/repo/.agents/child123", base: "dev", branch: "feat/child-child123" },
	});
	assert.equal(child.text, "feat/child-child123 · spawned by Boss thread");
	assert.equal(child.title, "spawned by Boss thread\nfeat/child-child123\n/repo/.agents/child123\ncut from dev");

	const waitingBoss = bossSub(
		{ mode: "boss", status: "sent", worktree: { path: "/repo/.agents/boss1", base: "dev", branch: "feat/boss-1" } },
		{ id: "boss-1" },
	);
	assert.equal(waitingBoss.text, "waiting on Scout worker");
	assert.equal(waitingBoss.title, "waiting on Scout worker\nfeat/boss-1\n/repo/.agents/boss1\ncut from dev");

	const idleBoss = bossSub(
		{ mode: "boss", status: "answered", worktree: { path: "/repo/.agents/boss2", base: "dev", branch: "feat/boss-2" } },
		{ id: "boss-2" },
	);
	assert.equal(idleBoss.text, "feat/boss-2");
});

test("agy quota renders as its own bounded row in the composer and cards clip overflow", () => {
	const js = readFileSync(BOARD_JS, "utf8");
	assert.match(js, /inst\.quota = el\("span", "quota-summary"\);\s*inst\.quota\.hidden = true;\s*root\.append\(inst\.quota\);/);
	assert.doesNotMatch(js, /inst\.ctxBtn\.after\(inst\.quota\)/);

	const css = readFileSync(BOARD_CSS, "utf8");
	assert.match(css, /\.card\s*\{[^}]*overflow:\s*hidden;\s*overflow:\s*clip;/);
	assert.match(css, /\.composer \.side\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
	assert.match(css, /\.composer \.modes\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
	assert.match(css, /\.composer \.quota-summary\s*\{[^}]*order:\s*3;[^}]*flex:\s*1 1 100%;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
	assert.doesNotMatch(css, /\.composer \.quota-summary\s*\{[^}]*min\(100%,\s*48ch\)/);
});
