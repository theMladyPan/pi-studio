import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ScStatus } from "../server/git/source-control.ts";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { waitForListeningLine } from "../test-support/daemon.ts";
import { writeManagedPi } from "../test-support/pi-stub.ts";
import { removeTree } from "../test-support/temp.ts";

// The gate hashes these dependencies too: the daemon is spawned and serves the HTML as files.
// import "../server.ts";
// import "../public/index.html";
// import "../public/mobile-board.html";
const repo = fileURLToPath(new URL("../", import.meta.url));
const model = { provider: "fixture-provider", model: "fixture-model" };
const reply = "Reply from the isolated Pi stub.";
const stub = `
if (process.argv.includes("--list-models")) {
	console.log("provider  model  context  max-out  thinking  images");
	console.log("${model.provider}  ${model.model}  128K  16K  yes  no");
} else if (process.env.PI_STUDIO_TOKEN) {
	const say = (frame) => console.log(JSON.stringify(frame));
	let used = 42;
	require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
		const { type, id, message } = JSON.parse(line);
		if (type === "get_state") {
			say({ type: "response", id, command: type, success: true, data: { sessionId: "fixture-session" } });
		} else if (type === "get_session_stats") {
			say({ type: "response", id, command: type, success: true, data: { tokens: {}, contextUsage: { tokens: used, contextWindow: 100 } } });
		} else if (type === "compact") {
			used = 12;
			say({ type: "response", id, command: type, success: true, data: { tokensBefore: 42, estimatedTokensAfter: used } });
		} else if (type === "abort") {
			say({ type: "response", id, command: type, success: true });
			say({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
			say({ type: "agent_settled" });
		} else if (type === "prompt") {
			if (typeof message === "string" && message.includes("Hold for Stop fixture")) return;
			say({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: ${JSON.stringify(reply)} }] } });
			say({ type: "agent_settled" });
		}
	});
}
`;

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-studio-mobile-"));
	const home = join(dir, "home");
	const folder = join(dir, "fixture-workspace");
	let child: ReturnType<typeof spawn> | undefined;
	t.after(async () => {
		try {
			if (child?.pid && child.exitCode === null && child.signalCode === null) {
				for (const signal of ["SIGTERM", "SIGKILL"] as const) {
					const exit = once(child, "exit", { signal: AbortSignal.timeout(2_000) });
					child.kill(signal);
					try { await exit; break; }
					catch (error) { if ((error as Error).name !== "AbortError" || signal === "SIGKILL") throw error; }
				}
			}
		} finally {
			await removeTree(dir);
		}
	});
	await Promise.all([mkdir(home), mkdir(folder)]);
	const pi = writeManagedPi(join(dir, "pi-install"), stub);
	// Use an allowlist: no inherited provider keys, Studio state, or Pi profile.
	const env = {
		PATH: "/usr/bin:/bin", HOME: home, TMPDIR: dir, XDG_CONFIG_HOME: join(home, ".config"),
		PI_MANAGED_INSTALL_ROOT: pi.root, PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_STUDIO_STATE: join(dir, "state"), PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_PORT: "", PI_STUDIO_TLS: "0",
	};
	child = spawn(process.execPath, [join(repo, "server.ts"), "--no-open"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
	const noise: string[] = [];
	child.stderr?.on("data", (chunk) => noise.push(String(chunk)));
	const url = new URL(await waitForListeningLine(child, noise));
	child.stdout?.resume();
	const base = url.origin;
	const token = url.searchParams.get("token")!;
	const get = (path: string, init?: RequestInit) => fetch(base + path, { signal: AbortSignal.timeout(5_000), ...init });
	const post = (path: string, body: unknown, headers: Record<string, string> = {}) => get(path, {
		method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
	});
	const opened = await post(`/workspace?token=${token}`, { folder });
	assert.equal(opened.status, 200);
	const { board: { id: workspace } } = await opened.json() as { board: { id: string } };
	assert.match(workspace, /^[a-f0-9]{6,64}$/);
	return { base, token, dir, env, folder, workspace, get, post };
}

async function firstSnapshot(response: Response) {
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/);
	assert.ok(response.body);
	const reader = response.body.getReader();
	try {
		const decoder = new TextDecoder();
		let buffered = "";
		while (!buffered.includes("\n\n")) {
			const { value, done } = await reader.read();
			assert.equal(done, false, "SSE ended before the first event");
			buffered += decoder.decode(value, { stream: true });
		}
		const data = buffered.split("\n\n")[0].split("\n").find((line) => line.startsWith("data: "));
		assert.ok(data);
		return JSON.parse(data.slice("data: ".length));
	} finally {
		await reader.cancel();
	}
}

test("Mobile defaults on handheld browsers; explicit views and bootstrap preserve the same board and auth", async (t) => {
	const { base, token, workspace, get, post } = await fixture(t);
	const path = `/w/${workspace}`;
	const [classic, mobile] = await Promise.all(["index.html", "mobile-board.html"].map((file) => readFile(join(repo, "public", file), "utf8")));
	const desktop = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" };
	const android = { "user-agent": "Mozilla/5.0 (Linux; Android 15; Mobile)" };
	const safari = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" };
	const tablet = { "user-agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" };
	async function expectView(suffix: string, expected: string, headers: Record<string, string>) {
		const page = await get(path + suffix, { headers });
		assert.equal(page.status, 200, suffix);
		assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/);
		assert.equal(page.headers.get("vary"), "User-Agent, Sec-CH-UA-Mobile");
		assert.equal((await page.text()) === expected, true, `wrong document for ${suffix || "the default route"}`);
	}
	await expectView("", classic, desktop);
	await expectView("?view=Mobile", classic, desktop);
	await expectView("/?view=mobile", mobile, desktop);
	await expectView("", mobile, android);
	await expectView("?other=mobile", mobile, safari);
	await expectView("", mobile, tablet);
	await expectView("", mobile, { ...desktop, "sec-ch-ua-mobile": "?1" });
	await expectView("", classic, { ...desktop, "sec-ch-ua-mobile": "?0" });
	await expectView("?view=classic", classic, android);
	await expectView("?view=classic", classic, { ...desktop, "sec-ch-ua-mobile": "?1" });

	const wrong = await get(`${path}?view=mobile&token=not-a-session`, { redirect: "manual" });
	assert.equal(wrong.status, 200);
	assert.equal(wrong.headers.get("set-cookie"), null);
	await wrong.body?.cancel();
	const boot = await get(`${path}?view=mobile&token=${token}&keep=1`, { redirect: "manual" });
	assert.equal(boot.status, 303);
	assert.equal(boot.headers.get("location"), `${path}?view=mobile&keep=1`);
	assert.equal(boot.headers.get("referrer-policy"), "no-referrer");
	const session = boot.headers.get("set-cookie");
	assert.ok(session);
	for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(session.includes(attribute));
	const cookie = session.split(";")[0];
	const landing = await get(boot.headers.get("location")!, { headers: { cookie } });
	assert.equal(landing.headers.get("referrer-policy"), "no-referrer");
	assert.equal((await landing.text()) === mobile, true, "the cookie redirect must still land on Mobile");

	const events = `/events?workspace=${workspace}`;
	const state = `/state?workspace=${workspace}`;
	const thread = `/thread?workspace=${workspace}`;
	assert.equal((await get(events)).status, 403);
	assert.equal((await get(state)).status, 403);
	const refused = await post(thread, { title: "Cross-site" }, { cookie, origin: "https://elsewhere.test" });
	assert.equal(refused.status, 403);
	assert.equal(await refused.text(), "cross-site request");
	const missing = await get("/state?workspace=000000", { headers: { cookie } });
	assert.equal(missing.status, 409);
	assert.equal(await missing.text(), "no such workspace");
	const seed = await post(thread, { title: "Fixture thread" }, { cookie, origin: base });
	assert.equal(seed.status, 200);
	const { threadId } = await seed.json() as { threadId: string };
	const initial = await firstSnapshot(await get(events, { headers: { cookie } }));
	assert.equal(initial.type, "snapshot");
	assert.equal(initial.meta.workspace.id, workspace);
	assert.deepEqual(initial.cards.map(({ id }: { id: string }) => id), [threadId]);
	assert.equal((await post("/logout", {}, { cookie, origin: base })).status, 200);
	assert.equal((await get(events, { headers: { cookie } })).status, 403);
	assert.equal((await get(state, { headers: { cookie } })).status, 403);
});

test("authenticated SSE rejects an unknown workspace before opening the stream", async (t) => {
	const { token, get } = await fixture(t);
	const response = await get(`/events?workspace=000000&token=${token}`);
	assert.equal(response.status, 409);
	assert.match(response.headers.get("content-type") ?? "", /^text\/plain\b/);
	assert.equal(await response.text(), "no such workspace");
});

async function seedGit(folder: string, env: Record<string, string>) {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, env, encoding: "utf8" }).trim();
	git("init", "-b", "main");
	git("config", "user.name", "Mobile Fixture");
	git("config", "user.email", "fixture@example.test");
	await writeFile(join(folder, ".git", "info", "exclude"), "/.pi-studio/\n");
	await writeFile(join(folder, "base.txt"), "base\n");
	git("add", "base.txt");
	git("commit", "-m", "Seed Git");
	return git;
}

test("Mobile Git writes apply only to the reviewed checkout and staged files", async (t) => {
	const fx = await fixture(t);
	const git = await seedGit(fx.folder, fx.env);
	const root = await realpath(fx.folder);
	const route = (repo: string) => `/git/mobile-changes?workspace=${fx.workspace}&repo=${encodeURIComponent(repo)}`;
	const auth = `&token=${fx.token}`;
	const ref = route(root) + auth;
	const status = async () => {
		const res = await fx.get(ref);
		assert.equal(res.status, 200, await res.clone().text());
		return res.json() as Promise<ScStatus>;
	};
	const write = async (command: string, fields: Record<string, unknown> = {}, now?: Awaited<ReturnType<typeof status>>) => {
		const state = now ?? await status();
		return fx.post(ref, { currentBranch: state.branch, checkoutId: state.checkoutId, head: state.head, command, ...fields });
	};
	const ok = async (res: Response) => {
		const text = await res.text();
		assert.equal(JSON.parse(text).ok, true, `Git action returned ${res.status}: ${text}`);
	};
	assert.equal((await fx.get(route(root))).status, 403);
	assert.equal((await fx.get(route(fx.dir) + auth)).status, 409);
	assert.equal((await write("push")).status, 409);
	const initial = await status();
	await ok(await write("createBranch", { name: "topic", hash: initial.head }));
	await ok(await write("addTag", { name: "marker", hash: initial.head }));
	assert.equal(git("rev-parse", "marker"), initial.head);
	await ok(await write("checkoutBranch", { branch: "topic" }));
	assert.equal(git("branch", "--show-current"), "topic");
	assert.equal((await write("mergeBranch", { branch: "topic" }, initial)).status, 409);
	assert.equal((await write("mergeCommit", { hash: initial.head }, initial)).status, 409);
	await writeFile(join(root, "only-staged.txt"), "included\n");
	await writeFile(join(root, "later.txt"), "excluded\n");
	assert.equal((await write("checkoutBranch", { branch: "main" })).status, 409);
	assert.match(await (await write("mergeCommit", { hash: initial.head })).text(), /set aside local changes/);
	let current = await status();
	await ok(await write("stage", { paths: ["only-staged.txt"], snapshot: current.changesSnapshot }, current));
	current = await status();
	await ok(await write("unstage", { paths: ["only-staged.txt"], snapshot: current.stagedSnapshot }, current));
	current = await status();
	await ok(await write("stage", { paths: ["only-staged.txt"], snapshot: current.changesSnapshot }, current));
	current = await status();
	assert.equal((await write("commit", { message: "Wrong snapshot", stagedSnapshot: initial.stagedSnapshot }, current)).status, 409);
	await ok(await write("commit", { message: "Mobile commit", stagedSnapshot: current.stagedSnapshot }, current));
	assert.equal(git("log", "-1", "--format=%s"), "Mobile commit");
	assert.equal(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"), "only-staged.txt");
	assert.match(git("status", "--short"), /\?\? later.txt/);
	// Move the unrelated untracked file out of Git's checkout before branch operations.
	await unlink(join(root, "later.txt"));
	await ok(await write("checkoutBranch", { branch: "main" }));
	await writeFile(join(root, "advance.txt"), "advance\n");
	git("add", "advance.txt");
	git("commit", "-m", "Advance main");
	const main = git("rev-parse", "HEAD");
	await ok(await write("checkoutBranch", { branch: "topic" }));
	await ok(await write("rebaseCurrentBranch", { branch: "main" }));
	assert.equal(git("rev-parse", "HEAD^"), main);
	await ok(await write("checkoutBranch", { branch: "main" }));
	const topic = git("rev-parse", "topic");
	for (const hash of ["--no-verify", topic.slice(0, 7), main]) {
		assert.equal((await write("mergeCommit", { hash })).status, 409);
	}
	git("switch", "--detach");
	assert.match(await (await write("mergeCommit", { hash: topic })).text(), /Check out a local branch/);
	git("switch", "main");
	await ok(await write("mergeBranch", { branch: "topic" }));
	assert.equal(git("rev-parse", "HEAD"), topic);
	git("switch", "-c", "merge-target", main);
	await ok(await write("mergeCommit", { hash: topic }));
	assert.equal(git("rev-parse", "HEAD"), topic);
	assert.equal(git("branch", "--show-current"), "merge-target");
});

test("Firefox exercises the served mobile shell and conversation on an isolated daemon", {
	skip: process.env.PI_STUDIO_MOBILE_FIREFOX_TEST !== "1" && "opt in with PI_STUDIO_MOBILE_FIREFOX_TEST=1",
	timeout: 50_000,
}, async (t) => {
	const fx = await fixture(t);
	const git = await seedGit(fx.folder, fx.env);
	git("switch", "-c", "topic");
	await writeFile(join(fx.folder, "topic.txt"), "topic\n");
	git("add", "topic.txt");
	git("commit", "-m", "Topic commit");
	const selectedCommit = git("rev-parse", "HEAD");
	const longBranch = "docs/keep-the-full-branch-name-readable-in-mobile-git-history";
	git("branch", longBranch);
	git("branch", "topic-marker");
	git("tag", "-am", "Tagged by the mobile history fixture", "selected-tag");
	await writeFile(join(fx.folder, "topic-latest.txt"), "later on topic\n");
	git("add", "topic-latest.txt");
	git("commit", "-m", "Later topic commit");
	git("switch", "main");
	await writeFile(join(fx.folder, "phone.txt"), "from the phone\n");
	const made = await fx.post(`/thread?workspace=${fx.workspace}&token=${fx.token}`, { title: "Fixture thread", ...model });
	assert.equal(made.status, 200, await made.clone().text());
	const { threadId } = await made.json() as { threadId: string };
	// @ts-expect-error The optional Firefox runner is plain JavaScript.
	const { exerciseMobile } = await import("./mobile-board.firefox.mjs");
	await exerciseMobile({ ...fx, threadId, reply, selectedCommit, longBranch });
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(git("rev-parse", "HEAD^2"), selectedCommit);
	assert.notEqual(git("rev-parse", "topic"), selectedCommit);
});


test("Firefox shows working and stops only the open mobile thread", {
	skip: process.env.PI_STUDIO_MOBILE_FIREFOX_TEST !== "1" && "opt in with PI_STUDIO_MOBILE_FIREFOX_TEST=1",
	timeout: 30_000,
}, async (t) => {
	const fx = await fixture(t);
	const made = await fx.post(`/thread?workspace=${fx.workspace}&token=${fx.token}`, { title: "Fixture thread", ...model });
	assert.equal(made.status, 200);
	const { threadId } = await made.json() as { threadId: string };
	// @ts-expect-error The optional Firefox runner is plain JavaScript.
	const { exerciseMobile } = await import("./mobile-board.firefox.mjs");
	await exerciseMobile({ ...fx, threadId, reply, stopOnly: true });
});
