import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { waitForListeningLine } from "../test-support/daemon.ts";
import { writeManagedPi } from "../test-support/pi-stub.ts";
import { removeTree } from "../test-support/temp.ts";

// The gate hashes the spawned daemon and the mode prompt it reads as files.
// import "../server.ts";
// import "../prompts/modes/boss.md";
const repo = fileURLToPath(new URL("../", import.meta.url));
const initial = { provider: "fixture-old", model: "model-old", mode: "agent" };
const nextModel = { provider: "fixture-new", model: "model-new" };
const changes = { model: nextModel, mode: { mode: "boss" } };
const table = [
	"provider  model  context  max-out  thinking  images",
	...[initial, nextModel].map(({ provider, model }) => `${provider}  ${model}  128K  16K  yes  no`),
].join("\n");

type Thread = { id: string } & typeof initial;
type State = { threads: Thread[]; meta: { config: Record<string, unknown> } };
type SavedBoard = { savedAt: number; threads: Thread[]; cards: unknown[] };

async function json<T>(response: Response): Promise<T> {
	const body = await response.text();
	assert.equal(response.status, 200, body);
	return JSON.parse(body);
}

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-studio-mobile-settings-"));
	const home = join(dir, "home");
	const folder = join(dir, "workspace");
	let child: ReturnType<typeof spawn> | undefined;
	t.after(async () => {
		try {
			if (child?.pid && child.exitCode === null && child.signalCode === null) {
				const exited = once(child, "exit", { signal: AbortSignal.timeout(2_000) });
				child.kill("SIGKILL");
				await exited;
			}
		} finally {
			await removeTree(dir);
		}
	});
	await Promise.all([mkdir(home), mkdir(folder)]);
	const pi = writeManagedPi(join(dir, "pi-install"), `if (process.argv.includes("--list-models")) console.log(${JSON.stringify(table)});`);
	// The fixture inherits neither provider credentials nor the live daemon's paths.
	const env = {
		PATH: "/usr/bin:/bin", HOME: home, TMPDIR: dir, XDG_CONFIG_HOME: join(home, ".config"),
		PI_MANAGED_INSTALL_ROOT: pi.root, PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_STUDIO_STATE: join(dir, "state"), PI_STUDIO_AGENT_SCRATCH_ROOT: join(dir, "scratch"),
		PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_PORT: "", PI_STUDIO_TLS: "0",
	};
	child = spawn(process.execPath, [join(repo, "server.ts"), "--no-open"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
	const noise: string[] = [];
	child.stderr?.on("data", (chunk) => noise.push(String(chunk)));
	const listening = new URL(await waitForListeningLine(child, noise));
	child.stdout?.resume();
	let workspace: string | undefined;
	const request = (path: string, body?: unknown) => {
		const url = new URL(path, listening);
		url.searchParams.set("token", listening.searchParams.get("token")!);
		if (workspace) url.searchParams.set("workspace", workspace);
		return fetch(url, {
			signal: AbortSignal.timeout(5_000),
			...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
	};
	workspace = (await json<{ board: { id: string } }>(await request("/workspace", { folder }))).board.id;
	return {
		request,
		state: async () => json<State>(await request("/state")),
		createThread: async () => (await json<{ threadId: string }>(await request("/thread", initial))).threadId,
		file: join(folder, ".pi-studio", "board.json"),
	};
}

async function savedWhen(file: string, ready: (saved: SavedBoard) => boolean) {
	const deadline = performance.now() + 3_000;
	let saved: SavedBoard | undefined;
	do {
		if (existsSync(file)) {
			saved = JSON.parse(await readFile(file, "utf8"));
			if (saved && ready(saved)) return saved;
		}
		await delay(25);
	} while (performance.now() < deadline);
	assert.ok(saved, "board.json was not written");
	return saved;
}

function settingsOf(threads: Thread[], id: string) {
	const thread = threads.find((one) => one.id === id);
	assert.ok(thread, `missing thread ${id}`);
	const { provider, model, mode } = thread;
	return { provider, model, mode };
}

for (const [setting, fields] of Object.entries(changes)) {
	test(`Quick ${setting} persists for a live thread without owned cards`, async (t) => {
		const { request, state, createThread, file } = await fixture(t);
		const cardId = await createThread();
		// Let the creation save finish first so it cannot hide a missing save for this setting.
		const baseline = await savedWhen(file, (saved) => saved.threads.some((one) => one.id === cardId));
		assert.deepEqual(settingsOf(baseline.threads, cardId), initial);
		assert.deepEqual(baseline.cards, []);
		const { meta: { config } } = await state();

		const { card } = await json<{ card: Thread }>(await request(`/${setting}`, { cardId, threadOnly: true, ...fields }));
		const expected = { ...initial, ...fields };
		assert.deepEqual(settingsOf([card], cardId), expected);
		const after = await state();
		assert.deepEqual(settingsOf(after.threads, cardId), expected);
		assert.deepEqual(after.meta.config, config);
		const saved = await savedWhen(file, (one) => one.savedAt > baseline.savedAt);
		assert.deepEqual(settingsOf(saved.threads, cardId), expected, `board.json did not save Quick ${setting}`);
	});
}

test("Quick refuses a stale thread ID and a card alias while Classic keeps its target rules", async (t) => {
	const { request, state, createThread } = await fixture(t);
	const stale = await createThread();
	await json(await request("/close", { cardId: stale }));
	const live = await createThread();
	const { cardId: alias } = await json<{ cardId: string }>(await request("/card/note", { threadRoot: live, markdown: "Owned note" }));
	const before = await state();
	assert.deepEqual(before.threads.map(({ id }) => id), [live]);

	for (const cardId of [stale, alias]) {
		for (const [setting, fields] of Object.entries(changes)) {
			const refused = await request(`/${setting}`, { cardId, threadOnly: true, ...fields });
			assert.equal(refused.status, 409);
			assert.equal(await refused.text(), "no live thread with that id");
		}
	}
	const after = await state();
	assert.deepEqual(after.threads, before.threads);
	assert.deepEqual(after.meta.config, before.meta.config);

	for (const [setting, fields] of Object.entries(changes)) {
		await json(await request(`/${setting}`, { cardId: alias, ...fields }));
	}
	assert.deepEqual(settingsOf((await state()).threads, live), { ...initial, ...nextModel, ...changes.mode });
	const { config } = await json<{ config: typeof nextModel }>(await request("/model", { cardId: stale, ...nextModel }));
	assert.deepEqual({ provider: config.provider, model: config.model }, nextModel);
});
