import assert from "node:assert/strict";
import { test } from "node:test";

import { settingsDocument } from "../server/settings-document.ts";
import { PROMPT_FOLDERS, promptFiles } from "../server/child/modes.ts";
import { THINKING_LEVELS } from "../server/models.ts";

/**
 * The crossroads' settings document is a view of the defaults object the caller hands in, so it is read
 * here from a plain object: no daemon, no state folder, no child. The prompt leaves are the one thing
 * read off the disk, because a prompt file that exists is a leaf the panel has to offer, and counting
 * them from `promptFiles()` keeps this test from knowing how many there are.
 */

/** The defaults a human set on the crossroads: the choices this test asserts, and the rest at theirs. */
const defaults = {
	provider: "provider-c",
	model: "family/model-c",
	helperProvider: "provider-d",
	helperModel: "family/model-d",
	thinking: "high",
	editor: "/usr/bin/code",
	path: "simple",
	childIntegration: "cherry-pick",
	dimOthers: false,
	toolsOff: ["bash"],
	extensionsOff: [],
	cardsVerbosity: "quiet",
	cardsAudience: "designer",
	showCodeFragments: "none",
	showMathFormulas: "some",
	showCharts: "many",
	showReferences: "some",
};

/** The three lines only the route knows, which is why they are the caller's to write. */
const LINES = {
	title: "every new board",
	subtitle: "what every board is born with",
	foot: "a board keeps its own copy from the moment it is opened",
};

const document = settingsDocument({ scope: "defaults", values: defaults, ...LINES });

/** The same values through the board's scope, so the two trees can be compared leaf for leaf. */
const boardDocument = settingsDocument({ scope: "board", values: defaults, ...LINES });

/** Every leaf of the tree, at any depth, which is how the panel finds the controls it draws. */
function leavesOf(groups: any[]): any[] {
	const found: any[] = [];
	const walk = (group: any) => {
		for (const field of group.fields ?? []) found.push(field);
		for (const child of group.groups ?? []) walk(child);
	};
	for (const group of groups) walk(group);
	return found;
}

/** The leaves that are a setting, in tree order: what the prompts group holds is a file, not a value. */
const settingLeaves = leavesOf(document.groups.filter((group) => group.id !== "prompts"));

const byId = Object.fromEntries(leavesOf(document.groups).map((field) => [field.id, field]));

/**
 * The leaves a change goes back through. The overview map is the one with no route in either scope: it is a
 * session's choice in the browser, so the page answers for it rather than the daemon.
 */
const writtenLeaves = settingLeaves.filter((field) => field.id !== "overviewMap");

/** A copy of the shared groups without their scope-specific write routes. */
function withoutWrites(groups: any[]): any[] {
	return groups.map((group) => ({
		...group,
		fields: (group.fields ?? []).map(({ write: _write, ...field }: any) => field),
		...(group.groups ? { groups: withoutWrites(group.groups) } : {}),
	}));
}

test("the defaults document lists groups in the order the panel draws them", () => {
	assert.equal(document.version, 1);
	assert.equal(document.scope, "defaults");
	assert.deepEqual([document.title, document.subtitle, document.foot], [LINES.title, LINES.subtitle, LINES.foot]);
	assert.deepEqual(
		document.groups.map((group) => group.id),
		["general", "apiKeys", "audio", "thread", "tools", "cards", "canvas", "prompts"],
	);
	// Folded or not, and what the group is for, travels with it: the panel has no copy of these words.
	assert.deepEqual(
		document.groups.map((group) => [group.label, group.open, group.help]),
		[
			["general", true, "applies the next time the daemon starts"],
			["API keys", undefined, undefined],
			["audio", undefined, "OpenAI only · manage the credential under API keys"],
			["thread", true, "the argv a new child starts with"],
			["tools", true, "what a new child may touch"],
			["cards", false, "cardsBlock(config) → the prompt"],
			["canvas", false, "painted by the browser"],
			["prompts", false, "files read when a run starts"],
		],
	);
	assert.deepEqual(
		(document.groups.find((group) => group.id === "cards")?.groups ?? []).map((group) => [group.id, group.label, group.open]),
		[["contents", "contents", false]],
	);
});

test("the two scopes share settings for boards, but have different prompt files", () => {
	assert.equal(boardDocument.version, document.version);
	const sharedSettings = (doc: typeof document) => doc.groups.filter((group) => !["prompts", "general", "apiKeys", "audio"].includes(group.id));
	assert.deepEqual(withoutWrites(sharedSettings(boardDocument)), withoutWrites(sharedSettings(document)));
	// The studio's files are on the crossroads, and a board lists the two files its workspace carries.
	assert.deepEqual(
		boardDocument.groups.map((group) => group.id),
		["thread", "tools", "cards", "canvas", "prompts"],
	);
	// The publish choice is daemon-level, so the board's page never carries it.
	assert.equal(document.groups.find((group: any) => group.id === "general")?.fields?.length, 3);
	assert.equal(boardDocument.groups.find((group: any) => group.id === "general"), undefined);
	const promptGroup = (doc: any) => doc.groups.find((group: any) => group.id === "prompts");
	assert.deepEqual(
		promptGroup(document).groups.map((group: any) => group.id),
		PROMPT_FOLDERS,
	);
	// A board offers its own two files in the group itself, so there is nothing to fold inside it.
	assert.deepEqual(
		(promptGroup(boardDocument).fields ?? []).map((field: any) => field.label),
		["STUDIO.md", "AGENTS.md"],
	);
	assert.equal(promptGroup(boardDocument).groups, undefined);
	// The crossroads offers the publish choices, the certificate button, and audio before the board settings.
	assert.deepEqual(
		settingLeaves.map((field) => field.id),
		[
			"publishAddress",
			"publishAllowPlainHttp",
			"tlsGenerate",
			"openAiKey",
			"transcriptionModel",
			"model",
			"helperModel",
			"thinking",
			"editor",
			"path",
			"childIntegration",
			"toolsOff",
			"extensionsOff",
			"cardsVerbosity",
			"cardsAudience",
			"showCodeFragments",
			"showMathFormulas",
			"showCharts",
			"showReferences",
			"dimOthers",
			"overviewMap",
		],
	);
	assert.equal(settingLeaves.length, 21);
	assert.deepEqual(
		settingLeaves.map((field) => field.label),
		[
			"publish address",
			"allow plain http",
			"generate certificate",
			"OpenAI dictation key",
			"transcription model",
			"model",
			"helper model",
			"thinking",
			"text editor",
			"boss flow",
			"a child's work comes back by",
			"built-in (Pi only)",
			"extensions (Pi only)",
			"how often",
			"written for",
			"code",
			"math",
			"charts",
			"references",
			"dim others",
			"overview map",
		],
	);
	// A setting a later build dropped is not quietly back, and neither is a group nobody draws.
	const whole = JSON.stringify([document, boardDocument]);
	for (const gone of ["timeoutSeconds", "per-board-overrides"]) assert.ok(!whole.includes(gone), `${gone} is back`);
});

test("the defaults leaves write to /defaults or their dedicated daemon route", () => {
	// The overview map writes nowhere in either scope: it is the browser's own switch, drawn as a row like
	// any other and answered by the page.
	for (const field of writtenLeaves) {
		assert.ok(field.write, `${field.id} has no write`);
		const expected = field.id === "openAiKey" ? "/settings/api-keys/openai" : field.id === "transcriptionModel" ? "/settings/audio" : field.id === "tlsGenerate" ? "/settings/tls/generate" : field.id === "publishAddress" || field.id === "publishAllowPlainHttp" ? "/settings/general" : "/defaults";
		assert.equal(field.write.route, expected, `${field.id} writes to ${field.write.route}`);
		// The editor accepts typing, with a file dialog (`browse`).
		if (field.type === "toggle" || field.type === "credential" || field.type === "button" || field.browse) continue;
		assert.ok(
			["model", "thinking", "path", "childIntegration", "tools", "verbosity", "audience", "code", "math", "charts", "refs", "options"].includes(
				field.pick,
			),
			`${field.id} opens no picker`,
		);
	}
	// A list leaf reads its rows from a route rather than being handed them here.
	assert.equal(byId.model.source, "/models");
	assert.equal(byId.helperModel.source, "/models");
	assert.equal(byId.toolsOff.source, "/tools");
	assert.equal(byId.extensionsOff.source, "/tools");
	// The editor opens no picker of the daemon's own: it is typed, and the machine's dialog fills it in.
	assert.equal(byId.editor.pick, undefined);
	assert.equal(byId.editor.browse, "/pick-file");
});

test("the model leaf splits at the first slash, and one key carries the value everywhere else", () => {
	assert.equal(byId.model.split, "/");
	assert.equal(byId.model.value, "provider-c/family/model-c");
	// A model id holds slashes of its own, so a split over every one of them would leave `@rest` a tail.
	const [head, ...rest] = String(byId.model.value).split(byId.model.split);
	assert.equal(head, "provider-c");
	assert.equal(rest.join("/"), "family/model-c");
	assert.deepEqual(byId.model.write.body, { harness: "pi", provider: "@head", model: "@rest" });
	assert.deepEqual(byId.helperModel.write.body, { helperProvider: "@head", helperModel: "@rest" });
	assert.equal(byId.helperModel.split, "/");
	assert.equal(byId.helperModel.value, "provider-d/family/model-d");
	assert.equal(byId.helperModel.help, "the model that names a thread and drafts a commit message");
	// `/defaults` reads `thinking`, which is the key the defaults object holds.
	assert.deepEqual(byId.thinking.write.body, { thinking: "@value" });
	for (const field of writtenLeaves) {
		const keys = Object.keys(field.write.body);
		if (keys.length !== 1) continue;
		assert.equal(field.write.body[keys[0]], "@value", `${field.id} sends ${field.write.body[keys[0]]}`);
	}
	// The two model leaves are the only leaves that write two keys, so they are the only ones that need the halves.
	assert.deepEqual(
		writtenLeaves.filter((field) => Object.keys(field.write.body).length > 1).map((field) => field.id),
		["model", "helperModel"],
	);
});

test("the board's document differs from the defaults' in the route a change goes back through", () => {
	const boardById = Object.fromEntries(leavesOf(boardDocument.groups).map((field) => [field.id, field]));
	assert.equal(boardDocument.scope, "board");
	// Two leaves keep a route of their own on a board, because a live child can be told about them.
	assert.equal(boardById.model.write.route, "/model");
	assert.equal(boardById.thinking.write.route, "/thinking");
	// A board's `/thinking` reads `level`; the value is the same one, under the key its route reads.
	assert.deepEqual(boardById.thinking.write.body, { level: "@value" });
	// The editor is one program for the whole studio, so a board's page writes it where it is kept: a board
	// has no copy of it, and its own `/config` would answer without the key.
	assert.equal(boardById.editor.write.route, "/defaults");
	assert.deepEqual(boardById.editor.write.body, { editor: "@value" });
	// The helper model is studio-wide too, so a board's page writes it where it is kept.
	assert.equal(boardById.helperModel.write.route, "/defaults");
	assert.deepEqual(boardById.helperModel.write.body, { helperProvider: "@head", helperModel: "@rest" });
	for (const field of writtenLeaves.filter((one) => !["model", "thinking", "editor", "helperModel", "publishAddress", "publishAllowPlainHttp", "tlsGenerate", "transcriptionModel", "openAiKey"].includes(one.id))) {
		assert.equal(boardById[field.id].write.route, "/config", `${field.id} writes to ${boardById[field.id].write.route}`);
		assert.deepEqual(boardById[field.id].write.body, field.write.body, `${field.id} changed its body with its route`);
	}
});

test("the prompts group is one subgroup per folder, one leaf per file, and one route back", () => {
	const prompts = document.groups.find((group) => group.id === "prompts");
	assert.ok(prompts);
	assert.deepEqual(
		(prompts.groups ?? []).map((group) => group.id),
		PROMPT_FOLDERS,
	);
	const seen: string[] = [];
	for (const folder of prompts.groups ?? []) {
		assert.ok((folder.fields ?? []).length > 0, `no prompt leaf in prompts/${folder.id}`);
		for (const leaf of folder.fields ?? []) {
			assert.equal(leaf.type, "prompt");
			// A prompt is a file, so the leaf carries the path and the first line rather than the text.
			assert.equal(leaf.value, "");
			assert.equal(leaf.pick, undefined, `${leaf.id} opens a picker`);
			const name = `${folder.id}/${leaf.id.slice(`prompt-${folder.id}-`.length)}.md`;
			assert.equal(leaf.file, name);
			assert.equal(leaf.label, leaf.file.slice(folder.id.length + 1));
			assert.ok(typeof leaf.help === "string" && leaf.help.length > 0, `${leaf.id} has no help`);
			assert.deepEqual(leaf.write, { route: "/prompt", body: { name, text: "@value" } });
			seen.push(leaf.file);
		}
	}
	// Whatever is in `prompts/` is a leaf, so a new file needs no change here.
	assert.deepEqual(
		seen.sort(),
		promptFiles()
			.map((one) => one.name)
			.sort(),
	);
});

test("every leaf carries a value, and the defaults object the caller passed is where they come from", () => {
	for (const leaf of leavesOf(document.groups)) assert.notEqual(leaf.value, undefined, `${leaf.id} has no value`);
	assert.equal(byId.model.value, `${defaults.provider}/${defaults.model}`);
	assert.equal(byId.helperModel.value, `${defaults.helperProvider}/${defaults.helperModel}`);
	assert.equal(byId.thinking.value, "high");
	assert.equal(byId.editor.value, "/usr/bin/code");
	assert.equal(byId.path.value, "simple");
	assert.equal(byId.childIntegration.value, "merge", "the retired cherry-pick default falls back to merge");
	assert.deepEqual(byId.childIntegration.options, ["merge", "rebase"]);
	assert.equal(byId.dimOthers.value, false);
	assert.deepEqual(byId.toolsOff.value, ["bash"]);
	assert.deepEqual(byId.extensionsOff.value, []);
	assert.equal(byId.cardsVerbosity.value, "quiet");
	assert.equal(byId.cardsAudience.value, "designer");
	assert.equal(byId.showCodeFragments.value, "none");
	assert.equal(byId.showCharts.value, "many");
	// The lists are the daemon's own, not a copy written out here.
	assert.deepEqual(byId.thinking.options, THINKING_LEVELS);
	// `dim others` and the overview map sit under the canvas in both documents, because the canvas is where
	// they are drawn: the map is a switch like its neighbour, and only its route is missing.
	for (const one of [document, boardDocument]) {
		const canvas = one.groups.find((group) => group.id === "canvas");
		assert.deepEqual((canvas?.fields ?? []).map((field) => field.id), ["dimOthers", "overviewMap"]);
		assert.equal((canvas?.fields ?? [])[1].write, undefined);
	}
});

test("fresh settings distinguish unassigned models from built-in non-model defaults", () => {
	const fresh = settingsDocument({ scope: "defaults", values: {}, ...LINES });
	const freshById = Object.fromEntries(leavesOf(fresh.groups).map((field) => [field.id, field]));
	assert.equal(freshById.thinking.value, "off");
	// Nobody has chosen an editor yet, and an empty control with a placeholder is how that reads.
	assert.equal(freshById.editor.value, "");
	assert.equal(freshById.model.value, "");
	assert.equal(freshById.helperModel.value, "");
	assert.equal(freshById.path.value, "auto");
	assert.equal(freshById.childIntegration.value, "merge");
	assert.equal(freshById.dimOthers.value, true);
	assert.deepEqual(freshById.toolsOff.value, []);
	assert.deepEqual(freshById.extensionsOff.value, []);
	assert.equal(freshById.cardsVerbosity.value, "normal");
	assert.equal(freshById.cardsAudience.value, "programmer");
	assert.equal(freshById.showCodeFragments.value, "some");
});

test("the defaults-only transcription dropdown starts Off and renders supplied model choices", () => {
	const field = byId.transcriptionModel;
	assert.equal(field.type, "select");
	assert.equal(field.pick, "options");
	assert.equal(field.nativeSelect, true);
	assert.equal(field.value, "");
	assert.deepEqual(field.options, [""]);
	assert.deepEqual(field.labels, ["Off"]);
	assert.equal(field.source, undefined);
	assert.deepEqual(field.write, { route: "/settings/audio", body: { transcriptionModel: "@value" } });
	const transcriptionModel = "openai/example-family/example-transcriber";
	const audio = { transcriptionModel, keyConfigured: true, dictationAvailable: true };
	const configured = settingsDocument({ scope: "defaults", values: { audio, openAiKeyHint: "sk-proj-••••abcd", transcriptionModelOptions: [transcriptionModel] }, ...LINES });
	const group = configured.groups.find((one) => one.id === "audio");
	assert.match(group?.help ?? "", /API keys/);
	assert.equal(byId.openAiKey.value, false);
	const credential = configured.groups.find((one) => one.id === "apiKeys")?.fields?.[0];
	assert.equal(credential?.type, "credential");
	assert.equal(credential?.value, true);
	assert.equal(credential?.credentialHint, "sk-proj-••••abcd");
	assert.equal(group?.fields?.[0].value, transcriptionModel);
	assert.deepEqual(group?.fields?.[0].options, ["", transcriptionModel]);
	const board = settingsDocument({ scope: "board", values: { audio }, ...LINES });
	assert.equal(board.groups.some((one) => one.id === "audio" || one.id === "apiKeys"), false);
});

test("the general group carries the publish choice and the current address", () => {
	const doc = settingsDocument({ scope: "defaults", values: { publish: { hosts: ["192.168.1.20"], allowPlainHttp: false } }, ...LINES });
	const general = doc.groups.find((group) => group.id === "general");
	assert.ok(general);
	assert.deepEqual((general.fields ?? []).map((field) => field.id), ["publishAddress", "publishAllowPlainHttp", "tlsGenerate"]);
	const byField = Object.fromEntries((general.fields ?? []).map((field) => [field.id, field]));
	assert.equal(byField.publishAddress.type, "multi");
	assert.deepEqual(byField.publishAddress.value, ["192.168.1.20"]);
	const offered = byField.publishAddress.options!;
	assert.ok(offered.includes("192.168.1.20"));
	assert.ok(offered.includes("127.0.0.1"));
	assert.ok(offered.includes("0.0.0.0"));
	assert.equal(byField.publishAddress.labels![offered.indexOf("127.0.0.1")], "this machine only");
	assert.equal(byField.publishAddress.labels![offered.indexOf("0.0.0.0")], "all interfaces");
	assert.deepEqual(byField.publishAddress.write, { route: "/settings/general", body: { hosts: "@value" } });
	assert.equal(byField.publishAllowPlainHttp.value, false);
	assert.deepEqual(byField.publishAllowPlainHttp.write, { route: "/settings/general", body: { allowPlainHttp: "@value" } });
	const button = (general.fields ?? []).find((field) => field.id === "tlsGenerate");
	assert.ok(button);
	assert.equal(button.type, "button");
	assert.deepEqual(button.write, { route: "/settings/tls/generate", body: {} });
	// Nobody chose yet: loopback and plain http, the behaviour every old install had.
	const fresh = settingsDocument({ scope: "defaults", values: {}, ...LINES });
	const freshGeneral = Object.fromEntries((fresh.groups.find((group) => group.id === "general")?.fields ?? []).map((field) => [field.id, field]));
	assert.deepEqual(freshGeneral.publishAddress.value, ["127.0.0.1"]);
	assert.equal(freshGeneral.publishAllowPlainHttp.value, true);
});
