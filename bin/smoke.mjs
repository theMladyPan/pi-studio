#!/usr/bin/env node
/**
 * Boots daemons against scratch state folders and hits the routes a change is most likely to break.
 *
 * The point is isolation: with the state folder moved, this runs beside the human's own daemon without
 * touching its token, its workspaces, its boards or its sessions, and picks a free port because a
 * fresh folder holds no port to reuse. Nothing is spawned here: no thread is prompted, so no `pi` child
 * starts and no model is called.
 *
 * What it proves is that the server starts, serves the page, opens a workspace, writes that workspace
 * down, and answers for its board — and that two of them can run at once, which is what a development
 * instance beside a stable one is. A refactor that breaks a route fails here in about a second.
 *
 *   node bin/smoke.mjs          # one line per check, exit 1 on the first failure
 *   node bin/smoke.mjs --keep   # leave the scratch folders behind, named in the output
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const keep = process.argv.includes("--keep");
const scratches = [];
const children = new Set();

function said(ok, what, note = "") {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${note ? ` — ${note}` : ""}`);
	if (!ok) throw new Error(`smoke: ${what}`);
}

function scratchFolder() {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-smoke-"));
	scratches.push(folder);
	return folder;
}

/** The daemon answers on an ephemeral port and says so; that line is the only address there is. */
function waitForUrl(child, noise) {
	return new Promise((resolve, reject) => {
		let seen = "";
		const timer = setTimeout(() => reject(new Error(`no listening line in 20s: ${seen.slice(-400)} ${noise.join("")}`)), 20_000);
		const onData = (chunk) => {
			seen += String(chunk);
			const match = seen.match(/listening on (http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+)/);
			if (!match) return;
			clearTimeout(timer);
			child.stdout.off("data", onData);
			resolve(match[1]);
		};
		child.stdout.on("data", onData);
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`the daemon exited with ${code} before listening: ${seen.slice(-400)} ${noise.join("")}`));
		});
	});
}

/**
 * One daemon. `via` picks how it is told where its state goes: the environment, which is what a couple
 * of scratch commands use, or the flag, which is what a human types to run a second instance.
 */
async function boot(folder, via) {
	const args = [join(repo, "server.ts"), "--no-open"];
	const env = { ...process.env, PI_STUDIO_STATE: "", PI_STUDIO_PORT: "" };
	if (via === "flag") args.push(`--state=${folder}`);
	else env.PI_STUDIO_STATE = folder;
	const child = spawn(process.execPath, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
	children.add(child);
	const noise = [];
	child.stderr.on("data", (chunk) => noise.push(String(chunk)));
	const url = await waitForUrl(child, noise);
	return { child, noise, url, token: new URL(url).searchParams.get("token"), base: url.replace(/\?.*$/, ""), folder };
}

// Joined by hand rather than with `new URL`, so a path that starts with `//` stays a path instead of
// turning into a host.
async function get(daemon, path, init) {
	const res = await fetch(daemon.base + path, init);
	const body = await res.text();
	return { status: res.status, type: res.headers.get("content-type") ?? "", body };
}

/** A POST with a JSON body, answered as text like every other call here. */
async function post(daemon, path, body) {
	return get(daemon, path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** The workspace both daemons open: the same folder, which is the case that has to stay separate. */
async function openWorkspace(daemon, folder) {
	const opened = await get(daemon, `/workspace?token=${daemon.token}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ folder }),
	});
	return { status: opened.status, ...JSON.parse(opened.body || "{}") };
}

/** `daemon.json` exists as soon as a daemon listens; `workspaces.json` only once one was opened. */
function daemonFile(folder) {
	return JSON.parse(readFileSync(join(folder, "daemon.json"), "utf8"));
}

function recorded(folder) {
	return { daemon: daemonFile(folder), workspaces: JSON.parse(readFileSync(join(folder, "workspaces.json"), "utf8")) };
}

/** The rows a human opened: every studio writes down a scratch row of its own, named for what it is. */
function projectRows(saved) {
	return (saved.workspaces ?? []).filter((each) => each.name !== "scratch");
}

async function main() {
	const first = scratchFolder();
	const second = scratchFolder();
	const one = await boot(first, "env");
	said(Boolean(one.token), "the daemon boots against a scratch folder", first);

	const page = await get(one, "/");
	said(
		page.status === 200 && page.type.includes("text/html") && page.body.includes("pi-studio"),
		"GET / serves the crossroads",
		`${page.status} ${page.type}`,
	);
	said(page.body.includes('<script type="module" src="/welcome.js">'), "the crossroads loads its client as a module", `${page.status}`);

	const opened = await openWorkspace(one, first);
	said(
		opened.status === 200 && Boolean(opened.board?.id),
		"POST /workspace opens one",
		`${opened.status} board ${String(opened.board?.id ?? "").slice(0, 8)}`,
	);
	said(existsSync(join(first, "workspaces.json")), "the workspace is written down inside the scratch folder");

	const state = JSON.parse((await get(one, `/state?token=${one.token}&workspace=${opened.board.id}`)).body || "{}");
	said(
		Array.isArray(state.threads) && state.workspace?.id === opened.board.id,
		"GET /state answers for that board",
		`${state.threads?.length ?? "?"} threads`,
	);
	// Read back through the API rather than the file: a board is only written down when it changes, so
	// what a fresh boot proves is that the workspace it was told about is the one it serves.
	const list = await get(one, `/workspaces?token=${one.token}`);
	const saved = recorded(first);
	said(
		list.status === 200 && list.body.includes(opened.board.id) && saved.workspaces.workspaces?.some((each) => each.id === opened.board.id),
		"GET /workspaces reads it back from the scratch folder",
		`${list.status}`,
	);
	said(
		saved.daemon.token === one.token && Number(saved.daemon.port) > 0,
		"the token and port are its own",
		`port ${saved.daemon.port}`,
	);
	// The throwaway row: first on the crossroads, and its folder is the daemon's own, so two daemons side
	// by side cannot empty each other's mess.
	const rows = JSON.parse((await get(one, `/workspaces?token=${one.token}`)).body || "{}").workspaces ?? [];
	said(
		rows[0]?.scratch === true && rows[0]?.name === "scratch" && rows.some((row) => row.id === opened.board.id),
		"the crossroads puts the scratch row first",
		`${rows.map((row) => row.name).join(", ")}`,
	);
	said(
		state.meta?.instance === basename(first),
		"a daemon off the usual folder names itself",
		`instance ${state.meta?.instance}`,
	);

	// A path with a doubled or a trailing slash is what a hand typed URL looks like, and it used to fall
	// through the route table into an answer that was neither.
	const doubled = await get(one, `//state/?token=${one.token}&workspace=${opened.board.id}`);
	said(doubled.status === 200 && doubled.body.includes(opened.board.id), "a doubled or trailing slash still finds its route", `${doubled.status}`);
	const root = await get(one, "//");
	said(root.status === 200 && root.type.includes("text/html"), "and the crossroads answers at //", `${root.status}`);

	const script = await get(one, "/client/board.js");
	said(script.status === 200 && script.type.includes("javascript"), "GET /client/board.js serves the client", `${script.status} ${script.type}`);
	// The crossroads entry and the settings-tree module it shares with the board. They are static, so
	// they are reached without the token; a 404 here is a blank shelf and a blank config panel.
	const welcomeScript = await get(one, "/welcome.js");
	said(welcomeScript.status === 200 && welcomeScript.type.includes("javascript"), "GET /welcome.js serves the crossroads client", `${welcomeScript.status} ${welcomeScript.type}`);
	const settingsTree = await get(one, "/client/settings-tree.js");
	said(settingsTree.status === 200 && settingsTree.type.includes("javascript"), "GET /client/settings-tree.js serves the shared settings tree", `${settingsTree.status} ${settingsTree.type}`);
	// The mermaid bundle a diagram fence fetches. Its name has no dot in it because the static rule
	// only takes /client/[a-z0-9/_-]+\.js, and a 404 here is a card that silently stays empty.
	const diagram = await get(one, "/client/mermaid-min.js");
	said(diagram.status === 200 && diagram.type.includes("javascript"), "GET /client/mermaid-min.js serves the diagram renderer", `${diagram.status} ${diagram.type}`);
	// The Git Graph view: a page, its own client modules, the three globals behind it and the message
	// route. The page and the modules are static, so they are reached without the token; the two data
	// routes are behind it like every other route that reads this machine. Nothing on this machine has
	// to be installed for the page to draw, so there is no bundle to look for and no bundle route.
	const gitGraph = await get(one, `/git/${opened.board.id}`);
	said(
		gitGraph.status === 200 && gitGraph.type.includes("text/html") && gitGraph.body.includes('id="topBar"'),
		"GET /git/<id> serves the Git Graph page",
		`${gitGraph.status} ${gitGraph.type}`,
	);
	const gitHost = await get(one, "/client/gitgraph/host.js");
	said(gitHost.status === 200 && gitHost.type.includes("javascript"), "and the page's own client module is served", `${gitHost.status} ${gitHost.type}`);
	const gitInit = await get(one, `/git/init?token=${one.token}&workspace=${opened.board.id}`);
	const gitInitBody = JSON.parse(gitInit.body || "{}");
	said(
		gitInit.status === 200 && typeof gitInitBody.available === "boolean" && (gitInitBody.available ? gitInitBody.viewState !== null : Boolean(gitInitBody.reason)),
		"GET /git/init says whether a tab can draw a graph, and why not when it cannot",
		`${gitInit.status} ${gitInitBody.available ? "available" : String(gitInitBody.reason).slice(0, 70)}`,
	);
	// The route that served a borrowed extension's files is retired, so nothing answers under it: a 404
	// with a token is the route table saying it does not know the path.
	const retiredVendor = await get(one, `/gitgraph/vendor/web.min.js?token=${one.token}`);
	said(retiredVendor.status === 404, "GET /gitgraph/vendor/ is no route at all any more", `${retiredVendor.status}`);
	// One message from the page, answered with an array of replies. `loadRepos` needs no repository, so
	// this passes on a board whose folder is the smoke run's own state folder.
	const message = await get(one, `/git/msg?token=${one.token}&workspace=${opened.board.id}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ command: "loadRepos", check: false }),
	});
	const replies = JSON.parse(message.body || "[]");
	said(
		message.status === 200 && Array.isArray(replies) && replies[0]?.command === "loadRepos",
		"POST /git/msg answers a message with its replies",
		`${message.status} ${Array.isArray(replies) ? `${replies.length} reply` : message.body.slice(0, 60)}`,
	);

	const refused = await get(one, "/state");
	said(refused.status === 403, "a route without the token is refused", `${refused.status}`);
	const forged = await get(one, `/state?token=deadbeef&workspace=${opened.board.id}`);
	said(forged.status === 403, "and so is a token nobody minted", `${forged.status}`);

	// A spawned thread on the board. The row says who made it, the card says what arrow is drawn, and a
	// child of a child is refused: the rule is one level, and it lives on the row rather than the body.
	const board = `?token=${one.token}&workspace=${opened.board.id}`;
	const parent = JSON.parse((await post(one, `/thread${board}`, { title: "master" })).body || "{}");
	const child = await post(one, `/thread${board}`, { title: "child", parentThread: parent.threadId, after: [parent.threadId], role: "scout" });
	const spawned = JSON.parse(child.body || "{}");
	said(
		child.status === 200 && spawned.card?.threadRoot === parent.threadId && spawned.card?.after?.[0] === parent.threadId,
		"a child thread cascades under its master and carries its arrow",
		`${child.status} root ${String(spawned.card?.threadRoot ?? "").slice(0, 8)}`,
	);
	const grandchild = await post(one, `/thread${board}`, { title: "grandchild", parentThread: spawned.threadId });
	said(grandchild.status === 409, "a child of a child is refused", `${grandchild.status} ${grandchild.body.slice(0, 60)}`);
	const stray = await post(one, `/thread${board}`, { title: "stray", after: ["no-such-card"] });
	said(stray.status === 409, "an unknown predecessor is refused rather than dropped", `${stray.status}`);
	const noTask = await post(one, `/thread/spawn${board}`, { title: "nothing" });
	said(noTask.status === 409, "a spawned thread without a task is refused", `${noTask.status}`);
	// A mode is what a human's thread is for, and a path belongs to a boss: the two refusals that keep a
	// spawned thread from being told what it is for twice, and an agent from carrying a flow nothing runs.
	const boss = JSON.parse((await post(one, `/thread${board}`, { title: "boss", mode: "boss", path: "advanced" })).body || "{}");
	said(
		boss.card?.mode === "boss" && boss.card?.path === "advanced" && boss.card?.pathChosenBy === "human",
		"a boss thread carries its mode and the flow the human pinned",
		`mode ${boss.card?.mode} path ${boss.card?.path} by ${boss.card?.pathChosenBy}`,
	);
	const autoBoss = JSON.parse((await post(one, `/thread${board}`, { title: "auto boss", mode: "boss" })).body || "{}");
	said(
		autoBoss.card?.path === "auto" && autoBoss.card?.pathChosenBy === "auto",
		"and one with no flow named starts on auto",
		`path ${autoBoss.card?.path} by ${autoBoss.card?.pathChosenBy}`,
	);
	const badMode = await post(one, `/thread${board}`, { title: "odd", mode: "wizard" });
	said(badMode.status === 409, "an unknown mode is refused", `${badMode.status} ${badMode.body.slice(0, 40)}`);
	const badPath = await post(one, `/thread${board}`, { title: "odd", mode: "boss", path: "quick" });
	said(badPath.status === 409, "an unknown path is refused", `${badPath.status} ${badPath.body.slice(0, 40)}`);
	const agentPath = await post(one, `/thread${board}`, { title: "odd", mode: "agent", path: "simple" });
	said(agentPath.status === 409, "a path on an agent is refused", `${agentPath.status} ${agentPath.body.slice(0, 60)}`);
	const childMode = await post(one, `/thread${board}`, { title: "odd", parentThread: parent.threadId, mode: "boss" });
	said(childMode.status === 409, "a spawned thread may not be given a mode", `${childMode.status} ${childMode.body.slice(0, 60)}`);
	const rootRole = await post(one, `/thread${board}`, { title: "odd", role: "scout" });
	said(rootRole.status === 409, "and a thread the human started may not be given a role", `${rootRole.status} ${rootRole.body.slice(0, 60)}`);
	const moved = JSON.parse((await post(one, `/thread/path${board}`, { cardId: boss.threadId, path: "complex" })).body || "{}");
	said(
		moved.card?.path === "complex" && moved.card?.pathChosenBy === "human",
		"a pinned flow can be changed from the composer",
		`path ${moved.card?.path}`,
	);
	// The prompt files the settings page edits. Only reading and refusals here: a smoke run that wrote
	// one would leave the repository it is testing with a modified file.
	const listed = JSON.parse((await get(one, `/prompts?token=${one.token}&workspace=${opened.board.id}`)).body || "{}");
	const names = (listed.prompts || []).map((one) => one.name);
	said(
		names.includes("roles/scout.md") && names.includes("modes/boss.md") && names.includes("flows/advanced.md"),
		"the prompts list names the roles, the modes and the flows",
		`${names.length} files`,
	);
	const one_prompt = await get(one, `/prompt?token=${one.token}&workspace=${opened.board.id}&name=roles/scout.md`);
	said(one_prompt.status === 200 && one_prompt.body.includes("scout"), "and one of them can be read whole", `${one_prompt.status}`);
	const escape = await get(one, `/prompt?token=${one.token}&workspace=${opened.board.id}&name=../../etc/passwd`);
	said(escape.status === 400, "a name outside the prompts folder is refused", `${escape.status}`);
	const writeEscape = await post(one, `/prompt?token=${one.token}&workspace=${opened.board.id}`, { name: "../evil.md", text: "x" });
	said(writeEscape.status === 400, "and so is a write to one", `${writeEscape.status}`);
	const boardPath = JSON.parse((await post(one, `/config${board}`, { path: "complex" })).body || "{}");
	said(boardPath.config?.path === "complex", "the board can prefer a flow for new bosses", `path ${boardPath.config?.path}`);
	const badBoardPath = await post(one, `/config${board}`, { path: "quick" });
	said(badBoardPath.status === 400, "and an unknown one is refused", `${badBoardPath.status}`);
	// Written down, not only answered: a board file that forgot the mode would come back as an agent that
	// does the work itself, and the tool rules would follow it.
	await new Promise((resolve) => setTimeout(resolve, 1200));
	const savedBoard = JSON.parse(readFileSync(join(first, ".pi-studio", "board.json"), "utf8"));
	const savedBoss = (savedBoard.threads || []).find((thread) => thread.id === boss.threadId);
	said(
		savedBoss?.mode === "boss" && savedBoss?.path === "complex",
		"the mode and the flow are written into the board file",
		`mode ${savedBoss?.mode} path ${savedBoss?.path}`,
	);

	const toAgent = JSON.parse((await post(one, `/mode${board}`, { cardId: boss.threadId, mode: "agent" })).body || "{}");
	said(
		toAgent.card?.mode === "agent" && !toAgent.card?.path,
		"and a thread turned back into an agent drops the flow",
		`mode ${toAgent.card?.mode} path ${String(toAgent.card?.path ?? "")}`,
	);
	const afterState = JSON.parse((await get(one, `/state${board}`)).body || "{}");
	const childRow = afterState.threads?.find((thread) => thread.id === spawned.threadId);
	said(
		childRow?.depth === 1 && childRow?.parentThread === parent.threadId && childRow?.role === "scout",
		"the child row keeps its depth, parent and role",
		`depth ${childRow?.depth} role ${childRow?.role}`,
	);
	said(!afterState.threads?.some((thread) => "token" in thread), "and /state does not spread a child's token");
	// A child the caller did not hang off anything is still drawn under the thread that spawned it: the
	// arrow comes from the parent rather than from a list the spawner had to remember to write.
	const bare = JSON.parse((await post(one, `/thread${board}`, { title: "bare", parentThread: parent.threadId })).body || "{}");
	said(
		bare.card?.after?.length === 1 && bare.card.after[0] === parent.threadId,
		"a child with no named predecessor still follows from its master",
		`after ${JSON.stringify(bare.card?.after ?? [])}`,
	);
	const alone = JSON.parse((await post(one, `/thread${board}`, { title: "alone" })).body || "{}");
	said(!alone.card?.after?.length, "and a thread the human made follows from nothing", `after ${JSON.stringify(alone.card?.after ?? [])}`);

	// The point of the whole exercise: a second daemon answering at the same time, told where to put
	// its state by the flag, on a distinct project folder. One opened folder holds one `.pi-studio`
	// state, so two daemons never write the same project at once.
	const two = await boot(second, "flag");
	said(Boolean(two.token) && two.base !== one.base, "a second daemon boots beside the first", two.base);
	said(two.token !== one.token, "each instance has its own token");
	said(daemonFile(second).port !== saved.daemon.port, "and its own port", `${saved.daemon.port} and ${daemonFile(second).port}`);

	const otherProject = scratchFolder();
	const alsoOpened = await openWorkspace(two, otherProject);
	const theirs = JSON.parse((await get(two, `/state?token=${two.token}&workspace=${alsoOpened.board.id}`)).body || "{}");
	said(
		alsoOpened.status === 200 && alsoOpened.board.id !== opened.board.id && Array.isArray(theirs.threads) && theirs.threads.length === 0,
		"a distinct project folder is its own board on the second instance",
		`board ${String(alsoOpened.board?.id ?? "").slice(0, 8)}, ${theirs.threads?.length} threads on the second`,
	);
	said(theirs.meta?.instance !== state.meta?.instance, "and each board says which instance it is", `${state.meta?.instance} | ${theirs.meta?.instance}`);
	const stillThere = await get(one, `/state?token=${one.token}&workspace=${opened.board.id}`);
	said(stillThere.status === 200, "the first instance is still answering");
	// Nothing of the second daemon leaked into the first one's folder: its token file is the one it
	// wrote, and the only folder recorded there beside the scratch row is the one its own board was
	// opened with.
	const again = recorded(first);
	said(
		again.daemon.token === one.token && again.workspaces.workspaces.length === 2 && projectRows(again.workspaces).length === 1,
		"the second instance left the first one's folder alone",
		`${projectRows(again.workspaces).length} folder(s) beside the scratch row`,
	);
	// Each instance's throwaway row is its own folder. Emptying one must not take the other's work: two
	// daemons of the same account share nothing but the account.
	const mineRow = (JSON.parse((await get(one, `/workspaces?token=${one.token}`)).body || "{}").workspaces ?? []).find((row) => row.scratch);
	const theirRow = (JSON.parse((await get(two, `/workspaces?token=${two.token}`)).body || "{}").workspaces ?? []).find((row) => row.scratch);
	if (theirRow?.folder) writeFileSync(join(theirRow.folder, "marker.txt"), "theirs\n");
	const emptied = await get(one, `/scratch/empty?token=${one.token}`, { method: "POST" });
	said(
		Boolean(mineRow?.folder) &&
			mineRow.folder !== theirRow?.folder &&
			emptied.status === 200 &&
			existsSync(join(theirRow?.folder ?? "/nonexistent", "marker.txt")),
		"emptying one instance's scratch row leaves the other's alone",
		`${mineRow?.folder} | ${theirRow?.folder}`,
	);
	// Persistence is sequential, never concurrent: stop the first daemon, boot it again against the
	// same global folder, and reopen the same project. The board it reads back is the one written
	// under the project's own `.pi-studio`.
	await new Promise((resolve) => setTimeout(resolve, 1200));
	one.child.kill();
	await new Promise((resolve) => one.child.once("exit", resolve));
	const againDaemon = await boot(first, "env");
	const reopened = await openWorkspace(againDaemon, first);
	const reopenedState = JSON.parse((await get(againDaemon, `/state?token=${againDaemon.token}&workspace=${reopened.board.id}`)).body || "{}");
	said(
		reopened.status === 200 && reopened.board.id === opened.board.id && reopenedState.threads?.some((thread) => thread.id === boss.threadId),
		"a sequential reopen reads the same project board back",
		`board ${String(reopened.board?.id ?? "").slice(0, 8)}, ${reopenedState.threads?.length} threads`,
	);
	for (const daemon of [one, two, againDaemon]) {
		if (daemon.noise.length) console.log(`     stderr: ${daemon.noise.join("").trim().split("\n").slice(-1)[0]}`);
	}
}

main()
	.then(() => {
		console.log(`all checks passed${keep ? `, scratch folders kept at ${scratches.join(" ")}` : ""}`);
	})
	.catch((error) => {
		console.error(String(error?.message ?? error));
		console.log(`scratch folders were ${scratches.join(" ")}${keep ? "" : " (removed)"}`);
		process.exitCode = 1;
	})
	.finally(async () => {
		for (const child of children) child.kill();
		if (!keep) for (const folder of scratches) rmSync(folder, { recursive: true, force: true });
	});
