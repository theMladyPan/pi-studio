import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bootDaemon } from "../test-support/daemon.ts";
import { STATE_VERSION } from "../server/paths.ts";
import { git, scratchRepo } from "../test-support/git.ts";
import { writeManagedPi } from "../test-support/pi-stub.ts";
import { removeTree } from "../test-support/temp.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const pi = { harness: "pi", provider: "fictional-pi", model: "fictional-star" };
const agy = { harness: "agy", provider: "agy", model: "fictional-moon" };

async function until<T>(check: () => T | undefined | Promise<T | undefined>): Promise<T> {
	for (let i = 0; i < 250; i++) {
		const got = await check();
		if (got !== undefined) return got;
		await delay(20);
	}
	assert.fail("the daemon did not reach the expected state");
}

async function fixture(t: TestContext, env: Record<string, string> = {}, repoFolder?: string, savedRuntime?: typeof agy) {
	const root = mkdtempSync(join(tmpdir(), "studio-agy-routes-"));
	const folder = repoFolder ?? join(root, "board");
	const acpLog = join(root, "agy.jsonl");
	const piDir = join(root, "pi");
	const piSession = join(root, "pi-session.json");
	const probeStarted = join(root, "probe-started");
	const releaseProbe = join(root, "release-probe");
	if (!repoFolder) mkdirSync(folder);
	if (savedRuntime) {
		mkdirSync(join(folder, ".pi-studio"));
		writeFileSync(join(folder, ".pi-studio", "board.json"), JSON.stringify({ version: STATE_VERSION, config: savedRuntime, threads: [] }));
	}
	mkdirSync(piDir);
	writeFileSync(join(piDir, "settings.json"), JSON.stringify({ enabledModels: [`${pi.provider}/${pi.model}`] }));
	const stub = writeManagedPi(join(root, "managed-pi"), `
const fs = require('node:fs');
if (process.argv.includes('--list-models')) {
  const list = () => console.log('provider  model  context\\n${pi.provider}  ${pi.model}  128k');
  if (process.env.SLOW_PI === '1') {
    fs.writeFileSync(${JSON.stringify(probeStarted)}, '');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(releaseProbe)})) return;
      clearInterval(timer);
      list();
    }, 10);
  } else list();
} else {
  if (process.env.PI_STUDIO_TOKEN) fs.writeFileSync(${JSON.stringify(piSession)}, JSON.stringify({ token: process.env.PI_STUDIO_TOKEN }));
  const send = frame => console.log(JSON.stringify(frame));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { type, id } = JSON.parse(line);
    if (type === 'get_state') send({ type: 'response', command: type, id, success: true, data: { sessionId: 'pi-stub' } });
    if (type === 'prompt') {
      send({ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Pi stub answered.' }] } });
      send({ type: 'agent_settled' });
    }
    if (type === 'get_session_stats') send({ type: 'response', command: type, id, success: true, data: { tokens: { input: 1, output: 1, total: 2 } } });
  });
}
`);
	let daemon: Awaited<ReturnType<typeof bootDaemon>> | undefined;
	t.after(async () => {
		writeFileSync(releaseProbe, "");
		try {
			if (daemon?.child.exitCode === null && daemon.child.signalCode === null) {
				const closed = once(daemon.child, "exit");
				const force = setTimeout(() => daemon?.child.kill("SIGKILL"), 4_000);
				daemon.child.kill("SIGTERM");
				try { await closed; } finally { clearTimeout(force); }
			}
		} finally {
			await removeTree(root);
			if (repoFolder) await removeTree(repoFolder);
		}
	});
	daemon = await bootDaemon({ repo, state: join(root, "state"), env: {
		PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_TLS: "0", PI_STUDIO_AGENT_SCRATCH_ROOT: join(root, "scratch"),
		PI_STUDIO_AGY_BIN: join(repo, "test-support/agy-stub.ts"), PI_MANAGED_INSTALL_ROOT: stub.root,
		PI_CODING_AGENT_DIR: piDir,
		AGY_STUB_MODE: "normal", AGY_STUB_LOG_FILE: acpLog, AGY_STUB_DELAY_MS: "0",
		AGY_STUB_CALL_MCP: "", AGY_STUB_FAIL_RESUME: "", AGY_STUB_REPLAY: "", ...env,
	} });
	const { base, token, child } = daemon;
	let workspace = "";
	const api = async (path: string, body?: unknown, status = 200, credential = token) => {
		const url = new URL(path, base);
		url.searchParams.set("token", credential);
		if (workspace) url.searchParams.set("workspace", workspace);
		const res = await fetch(url, body === undefined ? undefined : {
			method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
		});
		const text = await res.text();
		assert.equal(res.status, status, `${path}: ${text}`);
		return status === 200 ? JSON.parse(text) : text;
	};
	workspace = (await api("/workspace", { folder })).board.id;
	const frames = (): { method: string; params: any }[] => existsSync(acpLog)
		? readFileSync(acpLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
	const mcp = (credential: string, rpc: object, accept = "application/json") => fetch(`${base}/mcp/board`, {
		method: "POST", signal: AbortSignal.timeout(8_000),
		headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json", Accept: accept },
		body: JSON.stringify({ jsonrpc: "2.0", ...rpc }),
	});
	const state = () => api("/state");
	const thread = async (id: string) => (await state()).threads.find((row: any) => row.id === id);
	const agyToken = () => until(() => frames().find(frame => frame.method === "session/new" && frame.params.mcpServers.length)
		?.params.mcpServers[0].headers[0].value.replace(/^Bearer /, "") as string | undefined);
	return { api, mcp, base, token, child, state, thread, frames, agyToken, piSession, probeStarted, releaseProbe };
}

test("the daemon mounts agy MCP, exposes quota and live options, and closes ACP on shutdown", { timeout: 15_000 }, async t => {
	const markdown = "A note written through loopback MCP.";
	const { api, mcp, base, token, child, state, thread, frames, agyToken } = await fixture(t, {
		AGY_STUB_CALL_MCP: JSON.stringify({ name: "board_note", arguments: { title: "ACP note", markdown } }),
	});
	const catalogue = await api("/models?harness=agy");
	assert.deepEqual(catalogue.models.map(({ provider, id }: any) => [provider, id]), [
		["agy", "fictional-spark"], ["agy", "fictional-moon"], ["agy", "fictional-plain"],
	]);
	assert.equal(catalogue.trouble, "");
	assert.equal(catalogue.scope, undefined);
	const piCatalogue = await api("/models");
	assert.deepEqual(await api("/models?harness=pi"), piCatalogue);
	assert.deepEqual(piCatalogue.scope, [`${pi.provider}/${pi.model}`]);
	const quota = await api("/usage?harness=agy&fresh=1");
	assert.equal(quota.stale, false);
	assert.equal(quota.windows.find(({ id }: any) => id === "fictional-weekly").remainingPercent, 75);
	assert.deepEqual(await api("/usage?harness=agy"), quota);

	await api("/config", { ...agy, thinking: "xhigh", cardsVerbosity: "quiet", showCharts: "none" });
	const { card, threadId } = await api("/thread", { title: "Agy thread" });
	assert.deepEqual([card.harness, card.provider, card.model, card.harnessLocked], ["agy", "agy", agy.model, false]);
	assert.match(await api("/thread", { harness: "agy", model: "fictional-unknown" }, 409), /does not advertise/);
	assert.match(await api("/message", { cardId: threadId, commands: ["skill:probe"] }, 409), /command chips.*Pi/i);
	await api("/message", { cardId: threadId, text: "Write a note" });
	const answered = await until(async () => {
		const row = await thread(threadId);
		return row.status === "idle" ? row : undefined;
	});
	assert.equal(answered.turns[0].reply, "A stub reply 🌙.");
	assert.equal(answered.harnessLocked, true);
	const note = (await state()).cards.find((row: any) => row.markdown === markdown);
	assert.equal(note.ownerThread, threadId);
	const credential = await agyToken();
	const tools = await (await mcp(credential, { id: 1, method: "tools/list" })).json() as {
		result: { tools: { name: string; description: string }[] };
	};
	assert.match(tools.result.tools.find(({ name }) => name === "board_note")?.description ?? "", /on quiet:.*Off for this board.*charts/s);
	await api("/usage?harness=agy", undefined, 403, credential);
	assert.equal((await fetch(`${base}/mcp/board`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status, 401);
	assert.equal((await fetch(`${base}/mcp/board?token=${credential}`, { method: "POST", headers: { Authorization: `Bearer ${credential}` } })).status, 401);
	assert.match(await api("/model", { cardId: threadId, harness: "pi" }, 409), /harness is locked/);
	for (const path of [`/transcript/${threadId}`, `/transcript/${threadId}/image/0`]) {
		assert.match(await api(path, undefined, 409), /transcript.*agy/i);
	}
	const live = await api(`/models?harness=agy&card=${note.id}`);
	assert.deepEqual(live.models, catalogue.models);
	assert.equal(live.configOptions.find(({ id }: any) => id === "thought_level").currentValue, "xhigh");
	const menu = await api(`/commands?cardId=${note.id}`);
	assert.deepEqual(menu.commands.map(({ name }: any) => name), ["compact", "usage"]);
	const unowned = (await api("/card/note", { title: "Unowned", markdown: "No owner yet" })).card;
	const hidden = await api("/message", { cardId: unowned.id, text: "Start a hidden responder" });
	const responder = await until(async () => {
		const row = await thread(hidden.id);
		return row.status === "idle" ? row : undefined;
	});
	assert.deepEqual([responder.hidden, responder.harness, responder.harnessLocked], [true, "agy", true]);
	await api("/config", pi);
	assert.equal((await api("/message", { cardId: note.id, text: "Reply to the owner" })).id, threadId);
	const fork = await api("/message", { cardId: note.id, text: "Start a new thread", fork: true });
	assert.notEqual(fork.id, threadId);
	assert.equal((await thread(fork.id)).harness, "pi");
	const exited = once(child, "exit");
	child.kill("SIGTERM");
	assert.deepEqual(await exited, [0, null]);
	assert.equal(frames().at(-1)?.method, "session/close");
});

test("agy steers run next in arrival order, with their own turns", { timeout: 15_000 }, async t => {
	const { api, thread, frames } = await fixture(t, { AGY_STUB_DELAY_MS: "600" });
	await api("/config", agy);
	const first = await api("/message", { text: "first" });
	const send = (text: string, mode: string) => api("/message", { cardId: first.id, text, mode });
	await send("ordinary", "queue");
	assert.equal((await send("steer one", "steer")).disposition, "queued_next");
	assert.equal((await send("steer two", "steer")).disposition, "queued_next");
	const finished = await until(async () => {
		const row = await thread(first.id);
		return row.status === "idle" ? row : undefined;
	});
	assert.equal(finished.harness, "agy");
	assert.deepEqual(finished.turns.map(({ status, steers }: any) => [status, steers]), Array.from({ length: 4 }, () => ["answered", undefined]));
	assert.deepEqual(frames().filter(frame => frame.method === "session/prompt")
		.map(frame => frame.params.prompt[0].text.split("[user message]\n").at(-1)), ["first", "steer one", "steer two", "ordinary"]);
});

test("agy queued message nudged via /message/steer runs ahead of ordinary queued messages", { timeout: 15_000 }, async t => {
	const { api, thread, frames } = await fixture(t, { AGY_STUB_DELAY_MS: "600" });
	await api("/config", agy);
	const first = await api("/message", { text: "first" });
	const ordinary = await api("/message", { cardId: first.id, text: "ordinary", mode: "queue" });
	const promoted = await api("/message", { cardId: first.id, text: "promote me", mode: "queue" });
	const secondPromoted = await api("/message", { cardId: first.id, text: "promote second", mode: "queue" });
	const nudged = await api("/message/steer", { cardId: first.id, turn: promoted.turn });
	assert.deepEqual(nudged, { steered: promoted.turn, turn: promoted.turn, disposition: "queued_next" });
	assert.deepEqual(await api("/message/steer", { cardId: first.id, turn: secondPromoted.turn }), {
		steered: secondPromoted.turn, turn: secondPromoted.turn, disposition: "queued_next",
	});
	// Promoting an already-promoted turn is idempotent and does not demote it behind later steers.
	assert.deepEqual(await api("/message/steer", { cardId: first.id, turn: promoted.turn }), {
		steered: promoted.turn, turn: promoted.turn, disposition: "queued_next",
	});
	const finished = await until(async () => {
		const row = await thread(first.id);
		return row.status === "idle" ? row : undefined;
	});
	assert.equal(finished.turns[ordinary.turn].mode, "queue");
	assert.equal(finished.turns[promoted.turn].mode, "steer");
	assert.equal(finished.turns[secondPromoted.turn].mode, "steer");
	assert.deepEqual(frames().filter(frame => frame.method === "session/prompt")
		.map(frame => frame.params.prompt[0].text.split("[user message]\n").at(-1)), ["first", "promote me", "promote second", "ordinary"]);
});

test("mixed delegation checks the target harness and refuses cross-harness defaults", { timeout: 15_000 }, async t => {
	const { api, mcp, state, thread, agyToken, piSession } = await fixture(t);
	await api("/config", pi);
	const { threadId: piBoss } = await api("/thread", { title: "Pi boss" });
	await api("/message", { cardId: piBoss, text: "Start Pi" });
	const piToken = await until(() => existsSync(piSession) ? JSON.parse(readFileSync(piSession, "utf8")).token as string : undefined);
	const spawn = (token: string, fields: object, status = 200) => api("/thread/spawn", { title: "Child", task: "One task", ...fields }, status, token);
	const agyChild = await spawn(piToken, { provider: "agy", model: agy.model });
	assert.deepEqual([agyChild.status, agyChild.output], ["done", "A stub reply 🌙."]);
	assert.equal((await thread(agyChild.cardId)).harness, "agy");
	const { threadId: agyBoss } = await api("/thread", { harness: "agy", model: agy.model });
	await api("/message", { cardId: agyBoss, text: "Start agy" });
	const token = await agyToken();
	const reply = await (await mcp(token, { id: 1, method: "tools/call", params: {
		name: "board_thread", arguments: { ...pi, title: "Pi child", task: "One task" },
	} })).json() as { result: { content: { text: string }[] } };
	assert.match(reply.result.content[0].text, /Child .* done.*\n\nPi stub answered\./);
	const piChild = (await state()).threads.find(({ title }: any) => title === "Pi child");
	assert.deepEqual([piChild.harness, piChild.parentThread], ["pi", agyBoss]);
	const before = await state();
	assert.match(await spawn(token, {}, 400), /no model assigned/);
	assert.match(await spawn(piToken, { harness: "agy" }, 400), /no model assigned/);
	assert.match(await spawn(piToken, { ...pi, harness: "agy" }, 400), /model must belong/);
	assert.match(await spawn(token, { ...agy, harness: "pi" }, 400), /model must belong/);
	assert.match(await spawn(token, { harness: "pi", model: pi.model }, 409), /provider and model belong together/);
	assert.match(await spawn(token, { ...pi, model: "fictional-unknown" }, 409), /not a model/);
	assert.match(await spawn(piToken, { harness: "agy", model: "fictional-unknown" }, 409), /does not advertise/);
	const after = await state();
	assert.deepEqual(after.threads.map(({ id }: any) => id), before.threads.map(({ id }: any) => id));
	assert.deepEqual(after.cards.map(({ id }: any) => id), before.cards.map(({ id }: any) => id));
});

test("cancelling board_thread during catalogue lookup leaves no child card", { timeout: 15_000 }, async t => {
	const folder = scratchRepo();
	const { api, mcp, agyToken, state, probeStarted, releaseProbe, piSession } = await fixture(t, { SLOW_PI: "1" }, folder);
	const { threadId } = await api("/thread", agy);
	await api("/message", { cardId: threadId, text: "Start agy" });
	const token = await agyToken();
	const worktrees = git(folder, "worktree", "list", "--porcelain");
	assert.equal(worktrees.split("\n").filter(line => line.startsWith("worktree ")).length, 2);
	const pending = await mcp(token, { id: 1, method: "tools/call", params: {
		name: "board_thread", arguments: { ...pi, title: "Cancelled child", task: "Must never start" },
	} }, "text/event-stream");
	assert.equal(pending.status, 200);
	assert.match(pending.headers.get("content-type") ?? "", /text\/event-stream/);
	await until(() => existsSync(probeStarted) ? true : undefined);
	try {
		const cancelled = await mcp(token, { method: "notifications/cancelled", params: { requestId: 1 } });
		assert.equal(cancelled.status, 202);
		assert.match(await pending.text(), /cancel|abort/i);
	} finally { writeFileSync(releaseProbe, ""); }
	// Let the cancelled server-side lookup finish. It may still populate the catalogue cache.
	assert.equal((await api("/models")).models[0].model, pi.model);
	const after = await state();
	assert.deepEqual(after.threads.map(({ id }: any) => id), [threadId]);
	assert.deepEqual(after.cards.map(({ id }: any) => id), [threadId]);
	assert.equal(existsSync(piSession), false);
	assert.equal(git(folder, "worktree", "list", "--porcelain"), worktrees);
});

test("board_thread validates an inherited agy assignment before publishing a child", { timeout: 15_000 }, async t => {
	const { api, state, piSession, frames } = await fixture(t, {}, undefined, { ...agy, model: "fictional-retired" });
	const { threadId } = await api("/thread", pi);
	await api("/message", { cardId: threadId, text: "Start Pi" });
	const token = await until(() => existsSync(piSession) ? JSON.parse(readFileSync(piSession, "utf8")).token as string : undefined);
	assert.match(await api("/thread/spawn", { harness: "agy", title: "Child", task: "Must never start" }, 409, token), /does not advertise fictional-retired/);
	assert.deepEqual((await state()).threads.map(({ id }: any) => id), [threadId]);
	assert.equal(frames().some(frame => frame.method === "session/prompt"), false);
});

for (const dirty of [false, true]) {
	test(`cancelling board_thread during an ACP prompt ${dirty ? "keeps unfinished work" : "retires a clean child"}`, { timeout: 15_000 }, async t => {
		const folder = scratchRepo();
		const { api, mcp, state, thread, frames, piSession } = await fixture(t, { AGY_STUB_DELAY_MS: "8000" }, folder);
		const { threadId } = await api("/thread", pi);
		await api("/message", { cardId: threadId, text: "Start Pi" });
		const token = await until(() => existsSync(piSession) ? JSON.parse(readFileSync(piSession, "utf8")).token as string : undefined);
		const worktrees = git(folder, "worktree", "list", "--porcelain");
		const pending = await mcp(token, { id: 1, method: "tools/call", params: {
			name: "board_thread", arguments: { ...agy, title: "Cancelled child", task: "Wait for cancellation" },
		} }, "text/event-stream");
		assert.equal(pending.status, 200);
		await until(() => frames().some(frame => frame.method === "session/prompt") ? true : undefined);
		const child = (await state()).threads.find(({ parentThread }: any) => parentThread === threadId);
		assert.equal(child.live, true);
		assert.ok(existsSync(child.worktree.path));
		const unfinished = join(child.worktree.path, "unfinished.txt");
		let commit: string | undefined;
		if (dirty) {
			writeFileSync(join(child.worktree.path, "committed.txt"), "Keep this commit\n");
			git(child.worktree.path, "add", "committed.txt");
			git(child.worktree.path, "commit", "-m", "unfinished work");
			commit = git(child.worktree.path, "rev-parse", "HEAD");
			writeFileSync(unfinished, "Keep this work\n");
		}
		assert.equal((await mcp(token, { method: "notifications/cancelled", params: { requestId: 1 } })).status, 202);
		assert.match(await pending.text(), /cancel|abort/i);
		await until(() => frames().filter(frame => frame.method === "session/close").length === 2 ? true : undefined);
		if (dirty) {
			const kept = await until(async () => {
				const row = await thread(child.id);
				return row?.live === false && row.worktree.branch ? row : undefined;
			});
			assert.equal(git(folder, "rev-parse", kept.worktree.branch), commit);
			assert.equal(readFileSync(unfinished, "utf8"), "Keep this work\n");
			assert.ok((await state()).cards.some(({ id }: any) => id === child.id));
		} else {
			await until(async () => (await thread(child.id)) ? undefined : true);
			assert.equal(existsSync(child.worktree.path), false);
			assert.deepEqual((await state()).cards.map(({ id }: any) => id), [threadId]);
			assert.equal(git(folder, "worktree", "list", "--porcelain"), worktrees);
		}
	});
}
