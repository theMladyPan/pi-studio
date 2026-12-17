import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pi-studio-runtime-state-"));
process.env.PI_STUDIO_STATE = join(root, "state");
after(() => rmSync(root, { recursive: true, force: true }));

const { boardFile, STATE_VERSION, workspaceId, WORKSPACES_FILE } = await import("../server/paths.ts");
const { boardFor, boards, restoredThread, saveBoard } = await import("../server/store.ts");
const { activeHomeDefaults, reloadWorkspaces, runtimeDefaults, setHomeDefaults, helperModel } = await import("../server/workspaces.ts");
const { sessionDir, sessionFile, sessionCwd } = await import("../server/session.ts");
const { settingsDocument } = await import("../server/settings-document.ts");
const { capabilitiesForHarness } = await import("../server/types.ts");
const { updateRuntime } = await import("../server/models.ts");
const { settingsWriteBody } = (await import(new URL("../public/client/settings-tree.js", import.meta.url).href)) as {
	settingsWriteBody: (field: unknown, value: string) => Record<string, unknown>;
};

const agyModel = { harness: "agy" as const, provider: "agy", model: "fake-family/variant" };
const piModel = { harness: "pi" as const, provider: "fake-provider", model: "fake-family/variant" };
const answered = { text: "question", status: "answered", mode: "queue", at: 4, reply: "answer" };
const interrupted = { text: "running", status: "sent", mode: "steer", at: 5 };
const queued = { text: "waiting", status: "queued", mode: "queue", at: 6 };

function workspace(name: string, saved?: object) {
	const folder = join(root, name);
	mkdirSync(folder);
	const ws = { id: workspaceId(folder), folder, name };
	if (saved) {
		const file = boardFile(ws);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ version: STATE_VERSION, threads: [], ...saved }));
	}
	return ws;
}

function readJson(file: string) {
	return JSON.parse(readFileSync(file, "utf8"));
}

test("legacy rows are Pi; session IDs, turn history and a saved lock each lock the harness", () => {
	for (const [fields, locked] of [
		[{}, false],
		[{ sessionId: "pi-session" }, true],
		[{ turns: [answered] }, true],
		[{ harnessLocked: true }, true],
		[{ sessionId: "pi-session", harnessLocked: false }, true],
	] as const) {
		const row = restoredThread({ id: "legacy", ...fields }, "")!;
		assert.equal(row.harness, "pi");
		assert.equal(row.harnessLocked, locked);
	}
});

test("agy runtime round trips and interrupted turns stay stopped on threads and owned cards", () => {
	const sessionId = "81dff8be-99b0-4222-84ac-194efdaa8f25";
	const recorded = { id: "agy", title: "thread", ...agyModel, harnessLocked: true, thinking: "xhigh", sessionId, at: 1 };
	const stopped = [answered, { ...interrupted, status: "stopped" }, { ...queued, status: "stopped" }];
	const ws = workspace("agy-round-trip", {
		config: agyModel,
		threads: [{ ...recorded, status: "running", queued: ["never replay"], turns: [answered, interrupted, queued] }],
		cards: [{ id: "note", type: "note", markdown: "body", ownerThread: "agy", turns: [answered, interrupted, queued] }],
	});
	const board = boardFor(ws);
	const thread = board.threads.get("agy")!;
	assert.equal(thread.status, "idle");
	assert.deepEqual(thread.queued, []);
	assert.deepEqual(thread.turns, stopped);
	const note = board.cards.get("note")!;
	assert.deepEqual(note.turns, stopped);
	thread.turns.splice(1, 2, interrupted, queued);
	note.turns.splice(1, 2, interrupted, queued);
	Object.assign(thread, { token: "token", acp: { id: 2 }, capabilities: {}, commands: [], quota: {}, queued: ["later"], stats: { input: 42 } });
	saveBoard(board);
	const payload = readJson(boardFile(ws));
	assert.equal(payload.version, STATE_VERSION);
	assert.deepEqual(payload.threads, [{ ...recorded, turns: stopped }]);
	assert.deepEqual(payload.cards[0].turns, stopped);
	assert.equal(payload.config.harness, "agy");

	boards.delete(ws.id);
	const reopened = boardFor(ws).threads.get("agy")!;
	assert.deepEqual(reopened, { ...recorded, status: "idle", turns: stopped, queued: [], folder: ws.folder });
});

test("owned-card turn history locks the owner's harness even without its own turns or session", () => {
	const ws = workspace("owned-history", {
		threads: [{ id: "owner", ...agyModel, harnessLocked: false }],
		cards: [{ id: "note", type: "note", markdown: "body", ownerThread: "owner", turns: [queued] }],
	});
	const board = boardFor(ws);
	assert.equal(board.threads.get("owner")!.harnessLocked, true);
	saveBoard(board);
	assert.equal(readJson(boardFile(ws)).threads[0].harnessLocked, true);
});

test("fresh boards have no model, and saved runtime fields never inherit from Home", () => {
	// ADR 004: the default harness does not imply a model assignment.
	assert.deepEqual(runtimeDefaults(boardFor(workspace("fresh"))), { harness: "pi" });
	assert.equal(activeHomeDefaults().model, undefined);

	setHomeDefaults({ ...agyModel, thinking: "high", dimOthers: false });
	reloadWorkspaces();
	assert.deepEqual(readJson(WORKSPACES_FILE).defaults, { ...agyModel, thinking: "high", dimOthers: false });
	assert.deepEqual(runtimeDefaults(boardFor(workspace("new"))), { ...agyModel, thinking: "high" });
	assert.deepEqual(runtimeDefaults(boardFor(workspace("legacy", { defaults: { model: "partial" } }))), { harness: "pi" });
	assert.deepEqual(runtimeDefaults(boardFor(workspace("legacy-empty", {}))), { harness: "pi" });
	assert.deepEqual(runtimeDefaults(boardFor(workspace("legacy-model", {
		config: { provider: piModel.provider, model: piModel.model },
	}))), piModel);
	assert.deepEqual(runtimeDefaults(boardFor(workspace("unassigned-agy", { config: { harness: "agy" } }))), { harness: "agy" });
});

test("Home validates thinking and keeps the helper model Pi-only", () => {
	setHomeDefaults({ ...agyModel, thinking: "max", helperProvider: "agy", helperModel: "fake-family" });
	assert.deepEqual(readJson(WORKSPACES_FILE).defaults, agyModel);
	reloadWorkspaces();
	assert.equal(activeHomeDefaults().thinking, undefined);
	assert.equal(helperModel(), undefined);

	setHomeDefaults({ ...piModel, thinking: "max", helperProvider: piModel.provider, helperModel: piModel.model });
	assert.equal(activeHomeDefaults().thinking, "max");
	assert.equal(helperModel(), `${piModel.provider}/${piModel.model}`);
});

test("a runtime update clears inherited thinking when the harness changes", () => {
	const current = { ...piModel, thinking: "high" };
	assert.deepEqual(updateRuntime(current, agyModel), agyModel);
	assert.deepEqual(updateRuntime(current, { ...agyModel, thinking: "high" }), { ...agyModel, thinking: "high" });
	assert.deepEqual(updateRuntime(current, { ...agyModel, thinking: "max" }), agyModel);
	assert.deepEqual(updateRuntime(current, { harness: "agy" }), { harness: "agy" });
	assert.deepEqual(updateRuntime(current, { model: "partial" }), { harness: "pi", thinking: "high" });
	assert.deepEqual(updateRuntime(current, { model: agyModel.model, provider: agyModel.provider }), { harness: "pi", thinking: "high" });
});

test("capabilities describe each harness and report its thinking levels", () => {
	assert.deepEqual(capabilitiesForHarness("pi", ["off"]), {
		images: true, steer: "live", compact: true, transcript: true, duplicate: true, commandChips: true, quota: false,
		thinkingLevels: ["off"],
	});
	assert.deepEqual(capabilitiesForHarness("agy"), {
		images: true, steer: "queue", compact: true, transcript: false, duplicate: false, commandChips: false, quota: true,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
	});
});

test("Pi session file and timeline lookups ignore an agy ID even when a Pi file matches it", () => {
	const ws = workspace("pi-session");
	const sessionId = "81dff8be-99b0-4222-84ac-194efdaa8f25";
	const file = join(sessionDir(ws), `date_${sessionId}.jsonl`);
	mkdirSync(dirname(file), { recursive: true });
	const message = (role: string, text: string, stopReason?: string) => ({
		type: "message", message: { role, content: [{ type: "text", text }], stopReason },
	});
	writeFileSync(file, [
		{ type: "session", cwd: ws.folder },
		message("user", "[user message]\nquestion"),
		message("assistant", "interim", "toolUse"),
		message("user", "[user message]\nsteer"),
		message("assistant", "answer", "stop"),
	].map((line) => JSON.stringify(line)).join("\n") + "\n");
	const raw = { id: "session", sessionId, turns: [{ ...answered, interim: ["interim"], steers: [{ text: "steer", at: 5 }] }] };
	const pi = restoredThread(raw, ws.folder)!;
	const agy = restoredThread({ ...raw, ...agyModel }, ws.folder)!;
	assert.equal(sessionFile(ws, pi), file);
	assert.equal(sessionCwd(sessionDir(ws), pi), ws.folder);
	assert.equal(pi.turns[0].timeline?.length, 3);
	assert.equal(sessionFile(ws, agy), "");
	assert.equal(sessionCwd(sessionDir(ws), agy), "");
	assert.equal(agy.turns[0].timeline, undefined);
});

test("Home and Board settings carry harness metadata and write model assignments atomically", () => {
	for (const scope of ["defaults", "board"] as const) {
		for (const assignment of [piModel, agyModel]) {
			const values = { ...assignment, helperProvider: "agy", helperModel: "not-a-helper" };
			const doc = settingsDocument({ scope, values, title: "", subtitle: "", foot: "" });
			const fields = doc.groups.find((group) => group.id === "thread")!.fields!;
			const model = fields.find((field) => field.id === "model")!;
			const helper = fields.find((field) => field.id === "helperModel")!;
			assert.equal(model.harness, assignment.harness);
			assert.deepEqual(model.allowedHarnesses, ["pi", "agy"]);
			assert.equal(model.write?.route, scope === "board" ? "/model" : "/defaults");
			assert.deepEqual(settingsWriteBody(model, String(model.value)), assignment);
			assert.equal(helper.harness, "pi");
			assert.deepEqual(helper.allowedHarnesses, ["pi"]);
			assert.equal(helper.value, "");
		}
	}
});
