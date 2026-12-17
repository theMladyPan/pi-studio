/**
 * One settings document in two scopes: the tree a settings page draws, the value each control holds, and
 * the one route a change goes back through.
 *
 * There used to be a document per page — the crossroads' defaults in `settings.defaults.json` with a
 * builder beside it, and this board's in `board-settings.ts` — and the two drifted apart, because the
 * page a human edits is the same page twice: the argv a new thread starts with, the tools it may touch,
 * what a card may carry, the canvas, and the prompt files a run reads. So the tree is built once, and a
 * scope says only where a leaf's value comes from and which route it goes back to.
 *
 * Nothing is stored here. `workspaces.json#defaults` holds the crossroads' choices and `board.config`
 * holds a board's, so this is a view of whichever object the caller hands in as `values`.
 */
import { CARD_AUDIENCE, CARD_DEFAULTS, CARD_LEVELS, CARD_VERBOSITY } from "./card-settings.ts";
import { PATH_NAMES, PROMPT_FOLDERS, promptFiles } from "./child/modes.ts";
import { AGENTS_FILE, STUDIO_FILE } from "./workspace-prompt.ts";
import { CHILD_INTEGRATION, integrationOf } from "./integration.ts";
import { assignedModelForHarness, normalizeRuntime, thinkingLevelsForHarness } from "./models.ts";
import { programOnPath } from "./paths.ts";
import { LOOPBACK, localAddresses } from "./listen.ts";
import type { AudioSettings } from "./dictation.ts";
import type { Harness } from "./types.ts";

/**
 * The picker a leaf opens. A `select` says a value is one of a list, not what the list means, so the panel
 * needs the name of the picker to open the right one, and the set of them is closed here. `options` is for
 * a control whose rows arrive with the document; a leaf that names a `source` reads them from that route.
 */
export type SettingsPick =
	| "model"
	| "thinking"
	| "path"
	| "tools"
	| "verbosity"
	| "audience"
	| "code"
	| "math"
	| "charts"
	| "refs"
	| "childIntegration"
	| "options";

/**
 * One control the panel draws. `value` is a string, a switch, the names a list has off, or `""` for a
 * prompt, which is a file rather than a value.
 *
 * `write` is how a change goes back: the route, and a body written as a template. `@value` is the
 * control's value, `@head` and `@rest` are the two halves of `String(value).split(split)` taken at the
 * first occurrence only (`provider/family/model` is a provider and a model, and the model keeps its
 * slash), and any other string in the body is a literal. One client function sends every leaf because of
 * that.
 */
export type SettingsField = {
	id: string;
	label: string;
	type: "combo" | "select" | "toggle" | "list" | "prompt" | "prose" | "multi" | "button" | "credential";
	value: string | boolean | string[];
	pick?: SettingsPick;
	/** The model picker's current harness and the harnesses this assignment may use. */
	harness?: Harness;
	allowedHarnesses?: Harness[];
	/** The ids a picker offers, where the daemon already knows them. */
	options?: string[];
	/** Keep a dropdown even when there are few options. */
	nativeSelect?: boolean;
	/** The words a picker shows beside those ids, where an id alone says too little. */
	labels?: string[];
	/** A route the field reads from instead: the model catalogue, this machine's tools, a prompt's file. */
	source?: string;
	/**
	 * Which of the route's lists a `list` leaf keeps names out of. `/tools` answers pi's own tools and the
	 * installed extension folders side by side, so a leaf has to say which of the two it is; without it the
	 * client would have to read the key its `write.body` fills and guess.
	 */
	from?: "builtin" | "extensions";
	/** The character a composite value such as `provider/model` is split at, once, for `write.body`. */
	split?: string;
	/** The prompt file a `prompt` leaf edits, as `${folder}/${name}` relative to `prompts/`. */
	file?: string;
	/**
	 * A route that opens the machine's own dialog for a value a browser cannot see: a folder, or the path to
	 * a program. The page posts to it with no body and puts the path it answers with into the control.
	 */
	browse?: string;
	help?: string;
	placeholder?: string;
	/** Masked suffix preview for a credential; never a value to prefill the input. */
	credentialHint?: string;
	write?: { route: string; method?: "POST"; body: Record<string, string> };
};

/** A fold in the tree: fields, groups, or both, to any depth. */
export type SettingsGroup = {
	id: string;
	label: string;
	/** Drawn unfolded the first time the panel opens. */
	open?: boolean;
	help?: string;
	fields?: SettingsField[];
	groups?: SettingsGroup[];
};

/**
 * What a scope is: the defaults every new board is born with, or the settings of one board. The two
 * documents answer with the same version, so a page never has to guess which shape it was given.
 */
export type SettingsDocument = {
	version: number;
	scope: "defaults" | "board";
	title: string;
	/** One line saying which document this is: the folder behind a board, or what a default is for. */
	subtitle: string;
	/** The one sentence under the panel about when a change lands. */
	foot: string;
	groups: SettingsGroup[];
};

/**
 * The leaves' current values, as both scopes already hold them: `activeHomeDefaults()` for the crossroads
 * and `activeConfig(board)` for a board. Every key is optional, because a control with nothing in it is a
 * control that lies; where a scope leaves one out, the builder names the default.
 */
type SettingsValues = Partial<{
	harness: Harness;
	provider: string;
	model: string;
	helperProvider: string;
	helperModel: string;
	thinking: string;
	editor: string;
	path: string;
	childIntegration: string;
	dimOthers: boolean;
	toolsOff: string[];
	extensionsOff: string[];
	cardsVerbosity: string;
	cardsAudience: string;
	showCodeFragments: string;
	showMathFormulas: string;
	showCharts: string;
	showReferences: string;
	publish?: { hosts: string[]; allowPlainHttp: boolean };
	audio?: AudioSettings;
	transcriptionModelOptions?: string[];
	openAiKeyHint?: string;
}>;

/**
 * The values a board's page draws: its own config, with the one studio-wide value filled in. `editor` is
 * kept on the crossroads' defaults and has no home on a board, so it is read from there at the moment the
 * document is built; copied into the board's config it would be a copy that goes stale the day the default
 * changes. `""` is "nobody chose one yet", which is what the control's placeholder is for.
 */
export function boardSettingsValues(chosen: SettingsValues, studio: SettingsValues): SettingsValues {
	// The helper model is studio-wide too, read from the defaults rather than copied into a board's config.
	return { ...chosen, editor: studio.editor ?? "", helperProvider: studio.helperProvider ?? "", helperModel: studio.helperModel ?? "" };
}

/** What a caller knows and the document has to say: which scope, which values, and the three lines. */
type SettingsInput = {
	scope: "defaults" | "board";
	values: SettingsValues;
	title: string;
	subtitle: string;
	foot: string;
};

/**
 * The four content switches of a card: the board's key, what a human calls it, and its picker.
 *
 * Each `id` stays the key it names rather than widening to every key of `SettingsValues`, because these
 * four are the ones both scopes always answer with a level, and `CARD_DEFAULTS` names what stands in
 * where one is missing, so a leaf here always carries a defined value.
 */
const CARD_CONTENT = [
	{ id: "showCodeFragments", label: "code", pick: "code" },
	{ id: "showMathFormulas", label: "math", pick: "math" },
	{ id: "showCharts", label: "charts", pick: "charts" },
	{ id: "showReferences", label: "references", pick: "refs" },
] as const satisfies readonly { id: keyof SettingsValues & string; label: string; pick: SettingsPick }[];

/**
 * Where a change goes back. This and the route names it reads are the whole difference between the
 * scopes: the crossroads answers every leaf on `/defaults`, while a board keeps `/model` and `/thinking`
 * for the two choices a live child can be told about, and sends the rest to `/config`.
 */
function routeFor(scope: SettingsInput["scope"], id: string): string {
	if (id === "publishAddress" || id === "publishAllowPlainHttp") return "/settings/general";
	if (scope === "defaults") return "/defaults";
	// `editor` is one program for the whole studio, so a board's page writes it where it is kept too: a board
	// has no copy of it in its config, and `/config` would drop the key. The helper model is the same.
	if (id === "editor" || id === "helperModel") return "/defaults";
	if (id === "model") return "/model";
	if (id === "thinking") return "/thinking";
	return "/config";
}

/**
 * The body a leaf sends, keyed the way the route it goes to reads it. The thinking leaf is the one place
 * a key follows the route rather than the setting: a board's `/thinking` reads `level`, and `/defaults`
 * reads `thinking`.
 */
function writeFor(scope: SettingsInput["scope"], id: string, harness: Harness): { route: string; body: Record<string, string> } {
	const route = routeFor(scope, id);
	if (id === "publishAddress") return { route, body: { hosts: "@value" } };
	if (id === "publishAllowPlainHttp") return { route, body: { allowPlainHttp: "@value" } };
	if (id === "model") return { route, body: { harness, provider: "@head", model: "@rest" } };
	if (id === "helperModel") return { route, body: { helperProvider: "@head", helperModel: "@rest" } };
	if (id === "thinking") return { route, body: scope === "board" ? { level: "@value" } : { thinking: "@value" } };
	return { route, body: { [id]: "@value" } };
}

/**
 * The programs worth offering as the text editor, in the order they are tried. Only the ones this machine
 * has are offered, and a name that is not here is still typable, so this is a shortcut rather than a wall.
 */
const EDITOR_CANDIDATES = [
	"code",
	"codium",
	"cursor",
	"zed",
	"subl",
	"kate",
	"gedit",
	"gnome-text-editor",
	"xed",
	"emacs",
	"vim",
	"nano",
];

/** The editors found on this machine's search path, under the names a human would type. */
function editorOptions(): string[] {
	return EDITOR_CANDIDATES.filter((name) => Boolean(programOnPath(name)));
}

/**
 * The prompt files, one subgroup per folder and one leaf per file. Read per call, because a prompt a
 * human added is a prompt the panel has to offer; the file's first line is the help, so a leaf says what
 * it is without the editor being opened.
 */
function promptGroups(): SettingsGroup[] {
	const files = promptFiles();
	return PROMPT_FOLDERS.map((folder) => ({
		id: folder,
		label: folder,
		fields: files
			.filter((one) => one.folder === folder)
			.map((one): SettingsField => {
				const file = `${folder}/${one.file}`;
				return {
					id: `prompt-${folder}-${one.file.replace(/\.md$/, "")}`,
					label: one.file,
					type: "prompt",
					// A prompt is a file rather than a value: the page reads it from `/prompt` and writes it back.
					value: "",
					file,
					source: `/prompt?name=${encodeURIComponent(file)}`,
					help: one.firstLine,
					write: { route: "/prompt", body: { name: file, text: "@value" } },
				};
			}),
	}));
}

/**
 * The two files a workspace may carry, which is all a workspace's page offers: the studio's own file and
 * the project's. Every other prompt is one copy for the whole studio, read the same way by every board, so
 * it is edited on the crossroads page alone.
 *
 * These are files in the workspace folder rather than under `prompts/`, which is why a leaf carries a
 * `prose` box reading its own route: the text is a whole file and is saved by a press, not on a keystroke.
 */
function workspacePromptFields(): SettingsField[] {
	const files = [
		{ name: STUDIO_FILE, help: "the studio's own instructions: read by every thread on this board, at the start of each run" },
		{ name: AGENTS_FILE, help: "the project's instructions: read by pi in this folder and in every copy of it, with or without the studio" },
	];
	return files.map((file) => ({
		id: `workspace-${file.name.replace(/\.md$/, "").toLowerCase()}`,
		label: file.name,
		type: "prose",
		value: "",
		source: `/workspace-prompt?name=${encodeURIComponent(file.name)}`,
		help: file.help,
		write: { route: "/workspace-prompt", body: { name: file.name, text: "@value" } },
	}));
}

/**
 * The document a settings page renders, for the scope it was asked about. Read fresh on every call,
 * because the prompt leaves are whatever is in `prompts/` right now and the values are the object the
 * caller just read; a cached copy would answer yesterday's tree.
 */
/**
 * The daemon's own publish choice, on the crossroads alone: which address the daemon answers on and
 * whether it may speak plain http there. The values are read by the caller from `daemon.json`, not from
 * a board's config, because a publish address belongs to the machine and not to one workspace. The
 * option list carries the current address even when a flag or the environment put it there, so the
 * control never shows a blank for a choice the page did not make.
 */
function generalGroup(values: SettingsValues): SettingsGroup {
	const current = values.publish?.hosts?.length ? values.publish.hosts : [LOOPBACK];
	const own = localAddresses();
	const options = [LOOPBACK, ...own, "0.0.0.0"];
	for (const one of current) if (!options.includes(one)) options.push(one);
	const labels = options.map((option) =>
		option === LOOPBACK ? "this machine only" : option === "0.0.0.0" ? "all interfaces" : current.includes(option) && !own.includes(option) ? `${option} (current)` : option,
	);
	return {
		id: "general",
		label: "general",
		open: true,
		help: "applies the next time the daemon starts",
		fields: [
			{
				id: "publishAddress",
				label: "publish address",
				type: "multi",
				pick: "options",
				options,
				labels,
				value: current,
				help: "tick each address the daemon answers on after the next start",
				write: { route: "/settings/general", body: { hosts: "@value" } },
			},
			{
				id: "publishAllowPlainHttp",
				label: "allow plain http",
				type: "toggle",
				value: values.publish?.allowPlainHttp ?? true,
				help: "plain http beyond this machine is refused when this is off and no TLS is configured",
				write: { route: "/settings/general", body: { allowPlainHttp: "@value" } },
			},
			{
				id: "tlsGenerate",
				label: "generate certificate",
				type: "button",
				value: "",
				help: "writes a self-signed certificate and key for this machine's addresses (replacing any generated pair); the daemon uses it after the next start, and a browser may ask to trust it",
				write: { route: "/settings/tls/generate", body: {} },
			},
		],
	};
}

function audioGroup({ audio, transcriptionModelOptions: models = [] }: SettingsValues): SettingsGroup {
	return {
		id: "audio",
		label: "audio",
		help: "OpenAI only · manage the credential under API keys",
		fields: [{
			id: "transcriptionModel",
			label: "transcription model",
			type: "select",
			pick: "options",
			nativeSelect: true,
			value: audio?.transcriptionModel ?? "",
			options: ["", ...models],
			labels: ["Off", ...models],
			help: "Choose an OpenAI live transcription model, or Off to disable dictation.",
			write: { route: "/settings/audio", body: { transcriptionModel: "@value" } },
		}],
	};
}

function apiKeysGroup({ audio, openAiKeyHint }: SettingsValues): SettingsGroup {
	return {
		id: "apiKeys",
		label: "API keys",
		fields: [{
			id: "openAiKey",
			label: "OpenAI dictation key",
			type: "credential",
			value: audio?.keyConfigured ?? false,
			credentialHint: audio?.keyConfigured ? openAiKeyHint : undefined,
			help: "Used by Studio for dictation only. The saved key is never displayed.",
			write: { route: "/settings/api-keys/openai", body: { key: "@value" } },
		}],
	};
}

export function settingsDocument({ scope, values, title, subtitle, foot }: SettingsInput): SettingsDocument {
	const runtime = normalizeRuntime(values);
	const helper = assignedModelForHarness("pi", values.helperProvider, values.helperModel);
	const write = (id: string) => writeFor(scope, id, runtime.harness);
	const modelValue = (provider?: string, model?: string) => provider && model ? `${provider}/${model}` : "";
	return {
		version: 1,
		scope,
		title,
		subtitle,
		foot,
		groups: [
			...(scope === "defaults" ? [generalGroup(values), apiKeysGroup(values), audioGroup(values)] : []),
			{
				id: "thread",
				label: "thread",
				open: true,
				help: "the argv a new child starts with",
				fields: [
					{
						id: "model",
						label: "model",
						type: "combo",
						pick: "model",
						source: "/models",
						split: "/",
						harness: runtime.harness,
						allowedHarnesses: ["pi", "agy"],
						value: modelValue(runtime.provider, runtime.model),
						placeholder: "choose a model",
						write: write("model"),
					},
					{
						id: "helperModel",
						label: "helper model",
						type: "combo",
						pick: "model",
						source: "/models",
						split: "/",
						harness: "pi",
						allowedHarnesses: ["pi"],
						value: modelValue(helper?.provider, helper?.model),
						placeholder: "not assigned",
						help: "the model that names a thread and drafts a commit message",
						write: write("helperModel"),
					},
					{
						id: "thinking",
						label: "thinking",
						type: "select",
						pick: "thinking",
						options: thinkingLevelsForHarness(runtime.harness),
						// No level is stored until one is chosen. Pi's unset level reads as off.
						value: runtime.thinking ?? (runtime.harness === "pi" ? "off" : ""),
						write: write("thinking"),
					},
					{
						id: "editor",
						label: "text editor",
						type: "combo",
						// The editors this machine actually has, so the list is a choice rather than a guess; a name it
						// does not hold is still typable, and `browse` picks the binary wherever it lives.
						options: editorOptions(),
						placeholder: "code",
						browse: "/pick-file",
						value: values.editor ?? "",
						help: "the program that opens a code card's file: a name found on PATH such as code, or the full path to the binary",
						write: write("editor"),
					},
					{
						id: "path",
						label: "boss flow",
						type: "select",
						pick: "path",
						options: PATH_NAMES,
						value: values.path ?? "auto",
						write: write("path"),
					},
					{
						id: "childIntegration",
						label: "a child's work comes back by",
						type: "select",
						pick: "childIntegration",
						options: [...CHILD_INTEGRATION],
						value: integrationOf(values),
						write: write("childIntegration"),
					},
				],
			},
			{
				id: "tools",
				label: "tools",
				open: true,
				help: "what a new child may touch",
				fields: [
					{
						id: "toolsOff",
						label: "built-in (Pi only)",
						type: "list",
						pick: "tools",
						source: "/tools",
						from: "builtin",
						value: values.toolsOff ?? [],
						write: write("toolsOff"),
					},
					{
						id: "extensionsOff",
						label: "extensions (Pi only)",
						type: "list",
						pick: "tools",
						source: "/tools",
						from: "extensions",
						value: values.extensionsOff ?? [],
						write: write("extensionsOff"),
					},
				],
			},
			{
				id: "cards",
				label: "cards",
				open: false,
				help: "cardsBlock(config) → the prompt",
				fields: [
					{
						id: "cardsVerbosity",
						label: "how often",
						type: "select",
						pick: "verbosity",
						options: CARD_VERBOSITY,
						value: values.cardsVerbosity ?? CARD_DEFAULTS.cardsVerbosity,
						write: write("cardsVerbosity"),
					},
					{
						id: "cardsAudience",
						label: "written for",
						type: "select",
						pick: "audience",
						options: CARD_AUDIENCE,
						value: values.cardsAudience ?? CARD_DEFAULTS.cardsAudience,
						write: write("cardsAudience"),
					},
				],
				groups: [
					{
						id: "contents",
						label: "contents",
						open: false,
						help: "what may sit on a card",
						fields: CARD_CONTENT.map((one) => ({
							id: one.id,
							label: one.label,
							type: "select" as const,
							pick: one.pick,
							options: CARD_LEVELS,
							value: values[one.id] ?? CARD_DEFAULTS[one.id],
							write: write(one.id),
						})),
					},
				],
			},
			{
				id: "canvas",
				label: "canvas",
				open: false,
				help: "painted by the browser",
				fields: [
					{
						id: "dimOthers",
						label: "dim others",
						type: "toggle",
						value: values.dimOthers !== false,
						write: write("dimOthers"),
					},
					{
						id: "overviewMap",
						label: "overview map",
						type: "toggle",
						// Nothing is kept here: the map is the browser's own choice for the session, so the leaf
						// carries no route to write and the page answers what it is doing. It still arrives as a
						// leaf, so the row is the same switch as `dim others` beside it.
						value: true,
						help: "the small map of the whole board, with the window you are looking through on it",
					},
				],
			},
			{
				id: "prompts",
				label: "prompts",
				open: false,
				// A workspace's page offers the two files that belong to it, and the studio's page offers the
				// files that belong to every board: one copy of each, edited where it lives.
				help: scope === "board" ? "the two files this workspace may carry" : "files read when a run starts",
				// A board's page offers two files and no folders, so they sit in the group itself.
				...(scope === "board" ? { fields: workspacePromptFields() } : { groups: promptGroups() }),
			},
		],
	};
}
