// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * The crossroads: the workspaces that exist, the defaults a new one starts with, and the folder and file
 * pickers.
 */
import { answer, fail, readBody, readJson } from "../http.ts";
import { audioSettings, MAX_KEY_BYTES, openAiKeyStatus, saveOpenAiKey, saveTranscriptionModel, transcriptionModelOptions } from "../dictation.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CONTROL_CHARS, MAX_EDITOR_CHARS, SCRATCH_SETTLE_MS } from "../limits.ts";
import { join, resolve } from "node:path";
import { isScratchFolder } from "../paths.ts";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { activeHomeDefaults, describeWorkspace, emptyScratchFolder, ensureScratch, forgetWorkspace, homeDefaults, rememberWorkspace, setHomeDefaults, workspaceById } from "../workspaces.ts";
import { ensureProjectStateDir } from "../state-storage.ts";
import { ensureStateExcludes } from "../worktrees/make.ts";
import { boardFor } from "../store.ts";
import { nudgeWelcome, resync } from "../bus.ts";
import { cardFor, clearBoard } from "../cards.ts";
import { AGY_PROVIDER, BUILTIN_TOOLS, CHILD_EXTENSIONS, modelCatalog, normalizeHarness } from "../models.ts";
import { readRuntimePatch, runtimeChoice, runtimeFields, validateRuntimeModel } from "./board/config.ts";
import { CARD_AUDIENCE, CARD_LEVELS, CARD_SHOWS, CARD_VERBOSITY } from "../card-settings.ts";
import { CHILD_INTEGRATION } from "../integration.ts";
import { PATH_NAMES } from "../child/modes.ts";
import { settingsDocument } from "../settings-document.ts";
import { bindHosts, generateTlsPair, publishConfig, savePublishConfig, validatePublishHosts } from "../listen.ts";
import { spawn } from "node:child_process";



// ---------- routes: the crossroads -----------------------------------------

export async function onOpenWorkspace(req, res) {
	const body = await readJson(req, res);
	if (!body) return;
	let folder = typeof body.folder === "string" ? body.folder.trim() : "";
	if (folder.startsWith("~/")) folder = join(homedir(), folder.slice(2));
	if (!folder) return void fail(res, 400, "a folder is required");
	const absolute = resolve(folder);
	// The one folder the app promises to have: a path typed into the box may be the scratch root, which the
	// daemon makes on demand, and refusing it as missing would break that promise. Compared by real path,
	// so a link spelling of the scratch folder is the scratch row too.
	if (isScratchFolder(absolute)) ensureScratch();
	if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
		// A typo fails here rather than creating a tree somewhere the human did not look.
		return void fail(res, 404, `no such folder: ${absolute}`);
	}
	let workspace;
	try {
		// The scratch row keeps its temporary global state; every other folder gets a checked
		// project home and, in a repository, the local excludes, before it is remembered. An
		// unwritable or unsafe home is a clear refusal here, never an unsaved board.
		if (!isScratchFolder(absolute)) {
			ensureProjectStateDir(absolute);
			ensureStateExcludes(absolute);
		}
		workspace = rememberWorkspace(absolute);
	} catch (error) {
		return void fail(res, 503, `project state could not be opened: ${error.message}`);
	}
	const board = boardFor(workspace);
	nudgeWelcome();
	answer(res, 200, { workspace: describeWorkspace(workspace), board: { id: board.id }, cards: [...board.threads.values()].map(cardFor) });
}



/**
 * Forget a workspace from the crossroads list. Only the list entry goes: the folder and its board
 * files stay on disk untouched, so the same folder opened again brings the same board back. The
 * scratch row is refused (it is made again on every read), and so is a board with a thread still
 * running — forgetting it would strand the child and its work outside every list.
 */
export async function onForgetWorkspace(req, res) {
	const body = await readJson(req, res);
	if (!body) return;
	const id = typeof body.id === "string" ? body.id.trim() : "";
	if (!id) return void fail(res, 400, "a workspace id is required");
	const workspace = workspaceById(id);
	if (!workspace) return void fail(res, 404, "no such workspace");
	const described = describeWorkspace(workspace);
	if (described.scratch) return void fail(res, 403, "the scratch workspace cannot be removed");
	if (described.running) return void fail(res, 409, `${described.running} thread${described.running === 1 ? "" : "s"} still running on ${workspace.name}`);
	const forgotten = forgetWorkspace(id);
	if (!forgotten) return void fail(res, 404, "no such workspace");
	nudgeWelcome();
	answer(res, 200, { removed: true, workspace: { id: forgotten.id, name: forgotten.name, folder: forgotten.folder } });
}


/**
 * The scratch row's one press. The writers go first: a pi child killed by the clear cannot write again, and
 * `clearBoard` takes the board's running `!` commands with it, so nothing puts a file back after the delete.
 * The board is cleared twice around a short wait, because a killed command still handles its own `close` and
 * the note it writes then would land on the board this press just emptied. The settings stay: the next
 * question is asked on the same board, so only the mess and the cards are what "throwaway" means.
 */
export async function onScratchEmpty(req, res) {
	req.resume();
	const workspace = ensureScratch();
	// The folder could not be made at all — a temp area that is not writable, a path a file already holds.
	// Saying so is the honest answer; deleting "everything" in a folder that is not ours is not.
	if (!workspace) return void fail(res, 503, "the scratch folder could not be made");
	const board = boardFor(workspace);
	clearBoard(board);
	await new Promise((done) => setTimeout(done, SCRATCH_SETTLE_MS));
	clearBoard(board);
	let removed = 0;
	let failure = null;
	try {
		removed = emptyScratchFolder();
	} catch (error) {
		failure = error;
	}
	// A tab is told either way: the cards are already gone from memory, so a tab that hears nothing would
	// keep drawing a board that no longer exists.
	resync(board);
	nudgeWelcome();
	if (failure) return void fail(res, 500, `the files were not deleted: ${failure.message || failure}`);
	answer(res, 200, { emptied: true, removed });
}



/**
 * The crossroads' defaults. A model has to exist on this machine, because a default that cannot run is
 * a board that cannot start a thread.
 */
export async function onDefaults(req, res) {
	const body = await readJson(req, res);
	if (!body) return;
	const next = {};
	if (typeof body.dimOthers === "boolean") next.dimOthers = body.dimOthers;
	// The six card settings a new board is born with, checked the way the board's own route checks them:
	// an id no list names is a mistake, not a preference.
	if (body.cardsVerbosity !== undefined) {
		if (!CARD_VERBOSITY.includes(body.cardsVerbosity))
			return void fail(res, 400, `a verbosity is one of ${CARD_VERBOSITY.join(", ")}`);
		next.cardsVerbosity = body.cardsVerbosity;
	}
	if (body.cardsAudience !== undefined) {
		if (!CARD_AUDIENCE.includes(body.cardsAudience)) return void fail(res, 400, `an audience is one of ${CARD_AUDIENCE.join(", ")}`);
		next.cardsAudience = body.cardsAudience;
	}
	for (const key of CARD_SHOWS) {
		if (body[key] === undefined) continue;
		if (!CARD_LEVELS.includes(body[key])) return void fail(res, 400, `${key} is one of ${CARD_LEVELS.join(", ")}`);
		next[key] = body[key];
	}
	// The built-in tools a new board's threads are not given, by the names pi itself uses. A name this pi
	// does not have is dropped rather than refused, exactly as the board's own `/config` drops it.
	if (body.toolsOff !== undefined) {
		if (!Array.isArray(body.toolsOff)) return void fail(res, 400, "toolsOff must be a list of tool names");
		next.toolsOff = body.toolsOff.filter((name) => BUILTIN_TOOLS.includes(name));
	}
	// The extensions a new board's threads do not load, by folder name. An unknown name is a mistake in the
	// request, so it is refused instead of quietly accepted as a no-op.
	if (body.extensionsOff !== undefined) {
		if (!Array.isArray(body.extensionsOff)) return void fail(res, 400, "extensionsOff must be a list of extension names");
		const known = new Set(CHILD_EXTENSIONS.map((one) => one.name));
		const unknown = body.extensionsOff.filter((name) => !known.has(name));
		if (unknown.length) return void fail(res, 400, `no such extension: ${unknown.join(", ")}`);
		next.extensionsOff = body.extensionsOff;
	}
	// The flow a new board's boss starts on.
	if (body.path !== undefined) {
		if (!PATH_NAMES.includes(body.path)) return void fail(res, 400, `a path is one of ${PATH_NAMES.join(", ")}`);
		next.path = body.path;
	}
	// How a new board brings a child's work back onto its own branch, checked the way its own route checks it.
	if (body.childIntegration !== undefined) {
		if (!CHILD_INTEGRATION.includes(body.childIntegration))
			return void fail(res, 400, `a child's work comes back by one of ${CHILD_INTEGRATION.join(", ")}`);
		next.childIntegration = body.childIntegration;
	}
	// The program a code card's file opens in: one program found on PATH or the path to the binary, spawned
	// as `editor file`. An argument list in the value is the mistake this refuses, because `code --wait`
	// would be spawned as a file of that name; a path may hold a space only where it is a file that exists,
	// which is what the file dialog hands back. Empty clears it.
	if (body.editor !== undefined) {
		if (typeof body.editor !== "string") return void fail(res, 400, "an editor is a program name or the path to one");
		const editor = body.editor.trim();
		if (CONTROL_CHARS.test(editor)) return void fail(res, 400, "an editor is a program name or the path to one");
		if (editor.length > MAX_EDITOR_CHARS) return void fail(res, 400, `an editor is at most ${MAX_EDITOR_CHARS} characters`);
		if (/\s/.test(editor) && !(editor.includes("/") && existsSync(editor)))
			return void fail(res, 400, "an editor is one program, not a command line with arguments");
		next.editor = editor;
	}
	// Naming and commit helpers still run on Pi, independently of the default harness.
	if (typeof body.helperProvider === "string" && typeof body.helperModel === "string") {
		if (body.helperProvider === AGY_PROVIDER) return void fail(res, 400, "the helper model must belong to Pi");
		const { models } = await modelCatalog();
		if (!models.some((one) => one.provider === body.helperProvider && one.model === body.helperModel)) {
			return void fail(res, 409, "this machine cannot run that model");
		}
		next.helperProvider = body.helperProvider;
		next.helperModel = body.helperModel;
	}
	try {
		const patch = readRuntimePatch(body);
		if (Object.keys(patch).length) {
			const before = normalizeHarness(homeDefaults.harness);
			const runtime = runtimeChoice(homeDefaults, patch);
			if (patch.model) await validateRuntimeModel(runtime, true);
			if (!patch.harness && normalizeHarness(homeDefaults.harness) !== before) return void fail(res, 409, "the harness changed; retry the setting");
			Object.assign(next, runtimeFields(runtimeChoice(homeDefaults, patch)));
		}
	} catch (error) {
		return void fail(res, error.status ?? 409, error.message);
	}
	setHomeDefaults({ ...homeDefaults, ...next });
	answer(res, 200, { defaults: activeHomeDefaults() });
}



/**
 * The daemon's publish choice: which address to answer on and whether plain http may be spoken there.
 * It is daemon-level state, so it lives in `daemon.json` beside the token and is read at the next start,
 * never in a board's config. The caller gate and the origin check in `server/main.ts` already keep
 * threads and other sites out; this route only checks the words.
 */
export async function onSettingsGeneral(req, res) {
	const body = await readJson(req, res);
	if (!body) return;
	const next = { ...publishConfig() };
	let asked = false;
	// `hosts` is what the page sends; `host` is the older single-address spelling, still answered.
	if (body.hosts !== undefined || body.host !== undefined) {
		try {
			next.hosts = validatePublishHosts(body.hosts !== undefined ? body.hosts : [body.host]);
		} catch (error) {
			return void fail(res, 400, (error as Error).message);
		}
		asked = true;
	}
	if (body.allowPlainHttp !== undefined) {
		if (typeof body.allowPlainHttp !== "boolean") return void fail(res, 400, "allowPlainHttp must be true or false");
		next.allowPlainHttp = body.allowPlainHttp;
		asked = true;
	}
	if (!asked) return void fail(res, 400, "nothing to save");
	savePublishConfig(next);
	answer(res, 200, { publish: next });
}



/**
 * The crossroads' settings as one document: the same values as GET /defaults, as the tree a page draws.
 * A board keeps its own copy from the moment it is opened, which is what the foot says.
 */
/**
 * The settings page's certificate button: a self-signed pair for the addresses the daemon publishes
 * on, written under the state folder for the next start. The key never leaves the daemon; the answer
 * carries only the paths and the names it covers.
 */
export async function onSettingsTlsGenerate(req, res) {
	req.resume();
	const publish = publishConfig();
	let names;
	try {
		names = bindHosts(process.argv.slice(2), process.env, publish.hosts);
	} catch {
		names = publish.hosts;
	}
	try {
		const made = generateTlsPair(undefined, names);
		answer(res, 200, { tls: { cert: made.cert, key: made.key, names: made.names } });
	} catch (error) {
		return void fail(res, 500, (error as Error).message);
	}
}



export async function onSettingsOpenAiKey(req: IncomingMessage, res: ServerResponse) {
	if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
		req.resume();
		return fail(res, 415, "expected application/json");
	}
	const raw = await readBody(req, MAX_KEY_BYTES + 128);
	if (raw === undefined) return fail(res, 413, "body too large");
	let body: unknown;
	try { body = JSON.parse(raw); } catch { return fail(res, 400, "bad json"); }
	if (!body || typeof body !== "object" || !Object.hasOwn(body, "key") || Object.keys(body).length !== 1) {
		return fail(res, 400, "expected an OpenAI key or null");
	}
	const result = saveOpenAiKey((body as { key: unknown }).key);
	if (result === "invalid") return fail(res, 400, "invalid OpenAI key format");
	if (result === "failed") return fail(res, 500, "could not update the private OpenAI key file");
	answer(res, 200, openAiKeyStatus());
}

export async function onSettingsAudio(req: IncomingMessage, res: ServerResponse) {
	const raw = await readBody(req, 2048);
	if (raw === undefined) return void fail(res, 413, "body too large");
	let body: { transcriptionModel?: unknown } | null;
	try {
		body = JSON.parse(raw);
	} catch {
		return void fail(res, 400, "bad json");
	}
	if (!body || typeof body !== "object" || Object.keys(body).length !== 1) return void fail(res, 400, "expected one transcriptionModel field");
	const result = saveTranscriptionModel(body.transcriptionModel);
	if (result === "invalid") return void fail(res, 400, "choose Off or a listed transcription model");
	if (result === "failed") return void fail(res, 500, "audio settings could not be saved");
	answer(res, 200, { audio: audioSettings() });
}

export async function onSettingsDefaults(res, includeKeyHint: boolean) {
	const publish = publishConfig();
	// The control shows the address the daemon is actually on, flag and environment included, so a
	// choice made outside the page never reads as a blank. A hand-edited stored address that the bind
	// would refuse falls back to loopback rather than taking the whole document down with it.
	let effective;
	try {
		effective = bindHosts(process.argv.slice(2), process.env, publish.hosts);
	} catch {
		effective = publish.hosts.length ? publish.hosts : ["127.0.0.1"];
	}
	answer(
		res,
		200,
		settingsDocument({
			scope: "defaults",
			values: {
				...activeHomeDefaults(),
				publish: { hosts: effective, allowPlainHttp: publish.allowPlainHttp },
				audio: audioSettings(),
				transcriptionModelOptions: transcriptionModelOptions(),
				openAiKeyHint: includeKeyHint ? openAiKeyStatus().hint : undefined,
			},
			title: "every new board",
			subtitle: "what every board is born with",
			foot: "a board keeps its own copy from the moment it is opened",
		}),
	);
}



/**
 * One answer per dialog. A program that is not installed answers on `error` and then again on `close` with a
 * non-zero code, and a second `writeHead` on an ended response throws `ERR_HTTP_HEADERS_SENT`, which nothing
 * catches: one press would take the daemon, and every board and child with it, down.
 */
function answeredOnce(res) {
	let answered = false;
	return (say) => {
		if (answered) return;
		answered = true;
		say();
	};
}



/** A real folder dialog, because a browser cannot be told an absolute path any other way. */
export function onPickFolder(res) {
	let child;
	try {
		child = spawn("zenity", ["--file-selection", "--directory", "--title=Open a workspace"], {
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return void fail(res, 501, "no folder dialog on this machine");
	}
	const once = answeredOnce(res);
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += String(chunk);
	});
	child.on("error", () => once(() => fail(res, 501, "no folder dialog on this machine")));
	child.on("close", (code) => {
		const folder = out.trim().split("\n")[0];
		// Cancelling a dialog is a decision, not a failure.
		if (code !== 0 || !folder) return once(() => answer(res, 200, { cancelled: true }));
		once(() => answer(res, 200, { folder }));
	});
}



/** The same dialog, opened on a file: the path to a program is the one thing a human cannot type twice. */
export function onPickFile(res) {
	let child;
	try {
		child = spawn("zenity", ["--file-selection", "--title=Choose a text editor"], { stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return void fail(res, 501, "no file dialog on this machine");
	}
	const once = answeredOnce(res);
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += String(chunk);
	});
	child.on("error", () => once(() => fail(res, 501, "no file dialog on this machine")));
	child.on("close", (code) => {
		const file = out.trim().split("\n")[0];
		// Cancelling a dialog is a decision, not a failure.
		if (code !== 0 || !file) return once(() => answer(res, 200, { cancelled: true }));
		once(() => answer(res, 200, { file }));
	});
}
