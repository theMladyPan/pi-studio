import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { childArgv } from "../server/child/argv.ts";
import { removeTree } from "../test-support/temp.ts";
import { scratchRepo } from "../test-support/git.ts";
import { writeManagedPi } from "../test-support/pi-stub.ts";
import { ensureChild, prompt, wireText } from "../server/child/run.ts";
import { beginCommand, COMMAND_WAIT_MS, flushCommands, hasPendingCommands, settleCommand } from "../server/child/command.ts";
import { handleChildLine } from "../server/thought.ts";
import { settleQuestion } from "../server/routes/board/answer.ts";
import { MODE_NAMES, modeChangeNote } from "../server/child/modes.ts";
import { ROLE_NAMES } from "../server/child/roles.ts";
import { describeTool, firstLine, headline, resultText, transientFailure } from "../server/child/describe.ts";
import { boardPrompt, worktreePrompt } from "../server/child/prompts.ts";
import { BRIDGE } from "../server/paths.ts";

const board = { id: "b1", folder: "/tmp/board", name: "board", config: {} };
const thread = { id: "abcdef123456", title: "a thread", folder: "/tmp/board", worktree: { path: "/tmp/board/.agents/abcdef12", base: "dev", repo: "/tmp/board" } };

test("a child is started with the board bridge attached", () => {
	const argv = childArgv(board, thread);
	// The bridge is what gives a thread board_note, board_html and board_ask. Losing it is silent:
	// the child still runs, and every tool that reaches the board is simply not there.
	assert.ok(argv.includes("-e"), "no extension flag in argv");
	assert.ok(argv.includes(BRIDGE), "the board bridge is not in argv");
	assert.ok(argv.some((arg) => arg.includes("rpc")), "the child is not started in rpc mode");
});

test("a spawned child is not given the bridge at all", () => {
	// It draws nothing, so the tools it would register are the ones the guard refuses. Loading them and
	// refusing the route is two places to keep in step; not loading them is one.
	const argv = childArgv(board, { ...thread, parentThread: "master-1" });
	assert.ok(!argv.includes(BRIDGE), "a spawned child was handed the board bridge");
});

test("a child keeps its sessions in the board's own folder, not pi's list", () => {
	const argv = childArgv(board, thread);
	// The app owns these conversations, so a thread that restarts resumes the same one.
	const at = argv.indexOf("--session-dir");
	assert.ok(at > -1, "no session dir in argv");
	assert.ok(argv[at + 1].includes("sessions"), `the session dir is ${argv[at + 1]}`);
	assert.ok(argv.includes("--mode") && argv[argv.indexOf("--mode") + 1] === "rpc");
});

test("the tool list narrows only when the human asked for it", () => {
	const wide = childArgv(board, thread);
	const narrow = childArgv({ ...board, config: { toolsOff: ["ytrack"] } }, thread);
	assert.ok(wide.length > 0);
	assert.ok(narrow.length >= wide.length, "narrowing a tool list should not grow it");
});

test("a boss may not write, and neither may a planner or a discuss thread", () => {
	// The mode is behaviour, not advice: a boss that can edit is a boss doing the work it was meant to
	// hand out, and a planner that can edit has stopped planning.
	const boss = childArgv(board, { ...thread, mode: "boss", path: "advanced" });
	const at = boss.indexOf("--exclude-tools");
	assert.ok(at > -1, "a boss got no excluded tools");
	assert.ok(boss[at + 1].includes("write") && boss[at + 1].includes("edit"), `a boss may still write: ${boss[at + 1]}`);
	const planner = childArgv(board, { ...thread, mode: "plan" });
	const planned = planner[planner.indexOf("--exclude-tools") + 1];
	assert.ok(planned.includes("write") && planned.includes("edit"), `a planner may still write: ${planned}`);
	// A discuss thread reads and runs its quick checks, and the tree it is asked about is not its to edit.
	const discuss = childArgv(board, { ...thread, mode: "discuss" });
	const discussed = discuss[discuss.indexOf("--exclude-tools") + 1];
	assert.ok(discussed.includes("write") && discussed.includes("edit"), `a discuss thread may still write: ${discussed}`);
	assert.ok(!discussed.includes("bash") && !discussed.includes("read"), `a discuss thread lost its checks or its reading: ${discussed}`);
	// An agent is the baseline: it keeps the tools every thread had before modes existed.
	const agent = childArgv(board, { ...thread, mode: "agent" });
	const plain = agent.indexOf("--exclude-tools");
	assert.ok(plain === -1 || !agent[plain + 1].includes("write"), `an agent lost its write tool: ${agent[plain + 1]}`);
});

test("a boss carries the flow it runs, and an agent carries nothing", () => {
	const text = (argv: string[]) => argv[argv.indexOf("--append-system-prompt") + 1];
	assert.match(text(childArgv(board, { ...thread, mode: "boss", path: "simple" })), /scout/);
	assert.match(text(childArgv(board, { ...thread, mode: "plan" })), /no `write`/);
	assert.doesNotMatch(text(childArgv(board, { ...thread, mode: "agent" })), /You are the boss/);
});

test("every Studio thread gets guidance to clean up its own temporary files", () => {
	const variants = [
		...MODE_NAMES.map((mode) => ({ mode })),
		...ROLE_NAMES.map((role) => ({ role, parentThread: "master-1" })),
	];
	for (const variant of variants) {
		const scratch = { tmp: "/agent-scratch/fake-id/tmp", large: "/agent-scratch/fake-id/large" };
		const argv = childArgv(board, { ...thread, worktree: undefined, ...variant }, scratch);
		const text = argv[argv.indexOf("--append-system-prompt") + 1];
		const label = JSON.stringify(variant);
		assert.ok(text.includes(`TMPDIR=${JSON.stringify(scratch.tmp)}`), label);
		assert.ok(text.includes(`PI_STUDIO_LARGE_TMP=${JSON.stringify(scratch.large)}`), label);
		assert.match(text, /clean up temporary files you created/, label);
		assert.match(text, /before your final reply/, label);
		assert.match(text, /Leave shared caches and other threads’ files alone/, label);
	}
});

test("a mode change is announced, and only when the mode really changed", () => {
	// The new mode's own words arrive through the system prompt the next process is started with. This
	// note is the other half: the conversation keeps the turns the old mode wrote, so the model has to be
	// told that they stopped being instructions.
	const note = modeChangeNote("boss", "agent");
	assert.match(note, /mode has changed/);
	assert.match(note, /started as a boss/);
	assert.match(note, /You are an agent now/);
	// The same mode twice is nothing to say, and neither is a thread that never ran or one with no mode.
	assert.equal(modeChangeNote("boss", "boss"), "");
	assert.equal(modeChangeNote(undefined, "agent"), "");
	assert.equal(modeChangeNote("agent", ""), "");
	// A mode that is not the baseline is pointed at its own instructions rather than told it is an agent.
	assert.match(modeChangeNote("agent", "plan"), /the plan instructions in your system prompt/);
});

test("a message on a thread whose mode changed carries the note, and every other is sent as typed", () => {
	const changed = wireText({ id: "t1", mode: "agent", runMode: "boss" }, "hello");
	assert.ok(changed.startsWith("[board note · this thread's mode has changed]"), changed.slice(0, 60));
	assert.ok(changed.endsWith("---\nhello"), "the human's own words are not last, under their own name");
	assert.equal(wireText({ id: "t2", mode: "boss", runMode: "boss" }, "hello"), "hello");
	assert.equal(wireText({ id: "t3", mode: "agent" }, "hello"), "hello");
	// A spawned child carries a role instead of a mode, so there is no mode change it could be told about.
	assert.equal(wireText({ id: "t4", mode: "agent", runMode: "boss", parentThread: "p" }, "hello"), "hello");
});

test("the provider's bad weather is sent again, and its own bad request is not", () => {
	// What the human sees when a model call fails is one line, so this is what the decision reads.
	assert.equal(transientFailure('429: {"message":"Provider returned error","code":429}'), true);
	assert.equal(transientFailure("provider-b/model-b is temporarily rate-limited upstream"), true);
	assert.equal(transientFailure("502 Bad Gateway"), true);
	assert.equal(transientFailure("the request timed out"), true);
	assert.equal(transientFailure("read ECONNRESET"), true);
	// A refusal of the request itself earns the same answer whatever is sent again.
	assert.equal(transientFailure("401: invalid api key"), false);
	assert.equal(transientFailure("400: unknown model fake/model-1"), false);
	assert.equal(transientFailure("403: this key is not allowed to use that model"), false);
	assert.equal(transientFailure(""), false);
	assert.equal(transientFailure(undefined), false);
});

test("a tool call is described by its name and its most useful argument", () => {
	const line = describeTool("read", { path: "/tmp/a.ts", offset: 3 });
	assert.match(line, /read/);
	assert.match(line, /a\.ts/);
});

test("a headline is the first line that says something", () => {
	assert.equal(headline("\n  one  \ntwo"), "one");
	assert.equal(headline(""), "the run failed");
	assert.equal(headline("  hello  "), "hello");
	assert.ok(headline("x".repeat(400)).length <= 160);
});

test("a tool's text is gathered in the order it was said", () => {
	assert.equal(resultText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }), "a\nb");
	assert.equal(resultText({}), "");
});



test("the prompts tell the child which board it is drawing on", () => {
	const worktree = worktreePrompt(board, thread);
	const plain = boardPrompt(board, thread);
	// The board prompt is what a thread is told about the cards it draws on.
	assert.ok(plain.includes("board_note"), "the board prompt does not mention board_note");
	assert.doesNotMatch(plain, /board_source/);
	assert.ok(plain.includes("board_html"), "the board prompt does not mention board_html");
	// The card draws mermaid itself, so a thread that is never told leaves the cheaper drawing on the
	// table and hand-places an svg instead: both words belong in the prompt, mermaid first.
	assert.ok(plain.includes("mermaid") && plain.indexOf("mermaid") < plain.indexOf("svg"), "the board prompt does not put mermaid ahead of svg");
	// The worktree prompt only has something to say when there is a tree.
	// The board prompt is the worktree prompt plus what the cards are for, so it is the longer one.
	assert.ok(plain.length > worktree.length, "the board prompt should carry the worktree prompt inside it");
	assert.ok(plain.includes(board.folder), "a thread is not told which folder it works in");
	assert.ok(worktree.includes(thread.worktree.path), "the worktree prompt does not name the tree");
});

test("the parent prompt gives the board's default and allows one-off cherry-picks", () => {
	const promptFor = (childIntegration?: string) => boardPrompt({ ...board, config: { childIntegration } }, thread);
	for (const value of [undefined, "merge", "cherry-pick"]) {
		const plain = promptFor(value);
		assert.match(plain, /The board brings a child's work back with: merge — git merge --no-ff <branch>/);
		assert.doesNotMatch(plain, /git merge --ff-only/);
	}

	const linear = promptFor("rebase"); // The saved strategy ID stays compatible with existing boards.
	assert.match(linear, /The board brings a child's work back with: rebase \+ fast-forward/);
	assert.match(linear, /git -C "<child-worktree>" rebase --no-update-refs <parent-branch>/);
	assert.match(linear, /git merge --ff-only <child-branch>/);
	assert.doesNotMatch(linear, /git merge --no-ff/);

	for (const text of [promptFor("merge"), linear]) {
		assert.match(text, /individual handoff.*git cherry-pick <sha>.*explicitly selected commits/);
	}
	assert.doesNotMatch(
		boardPrompt({ ...board, config: { childIntegration: "rebase" } }, { ...thread, parentThread: "parent" }),
		/git merge --ff-only/,
	);
});

test("the board's conventions are the file a human edits, whole, and only once", () => {
	const plain = boardPrompt(board, thread);
	const file = readFileSync(new URL("../prompts/board/conventions.md", import.meta.url), "utf8").trim();
	assert.ok(file.length > 0, "the conventions file is empty");
	// Verbatim: the settings page saves these bytes and the prompt is built from them, so an edit there
	// reaches the next thread with no second copy in code to disagree with it.
	assert.ok(plain.includes(file), "the conventions file is not the text the thread reads");
	// One copy only. Advice written in both the file and the prompt is advice a human's edit half reaches.
	assert.equal(plain.match(/Do not narrate/g)?.length, 1, "the no-narration rule is said twice");
	// The mechanics stay in code, where the file cannot take them away.
	assert.match(plain, /pass a short key to board_note/);
	// A reference is one colon away from dead prose: a thread that copies the placeholder without the
	// colon writes a card whose markers print as typed and whose sources stay in the body.
	assert.match(plain, /\[\^label\]: /, "the conventions never show a reference with its colon");
	assert.match(plain, /one unbroken word/, "the conventions do not say a label takes no space");
});

test("a workspace's own instruction file is read where it sits, for the human's thread and not for a child", async () => {
	const folder = mkdtempSync(join(tmpdir(), "pi-studio-studio-md-"));
	try {
		const own = { ...board, folder };
		const before = boardPrompt(own, thread);
		const said = "This project numbers its builds, and a card quotes the number it is about.";
		writeFileSync(join(folder, "STUDIO.md"), said);
		const after = boardPrompt(own, thread);
		// Read off the disk when the prompt is built, not when the board was born: an edit lands on the next
		// run of a thread that is already on the board.
		assert.doesNotMatch(before, /numbers its builds/);
		assert.match(after, /numbers its builds/);
		// One paragraph, right after the conventions and before the mechanics: a workspace's own rule is the
		// last thing the shared advice says rather than something a later block talks over.
		const conventions = readFileSync(new URL("../prompts/board/conventions.md", import.meta.url), "utf8").trim();
		const at = before.indexOf(conventions);
		assert.ok(at >= 0, "the conventions are not in the prompt");
		const cut = at + conventions.length;
		assert.equal(after, `${before.slice(0, cut)}\n${said}${before.slice(cut)}`);
		// A spawned child is given its own frame instead, so the studio's file is not part of what it reads.
		assert.doesNotMatch(boardPrompt(own, { ...thread, parentThread: "master-1" }), /numbers its builds/);
	} finally {
		await removeTree(folder);
	}
});

test("a spawned child is told it draws nothing, and the pointer convention is not said to it", () => {
	const said = boardPrompt(board, { ...thread, parentThread: "master-1" });
	assert.match(said, /draw nothing/);
	assert.doesNotMatch(said, /board_note/, "a spawned child was told to write a card");
	assert.doesNotMatch(said, /\[\[/, "a spawned child was given the pointer convention");
	// Its folder is still its own, because that is where it reads and edits.
	assert.ok(said.includes(thread.worktree.path), "the child prompt does not name its tree");
});

test("the board's card settings reach the prompt, and a default board reads as normal for a programmer", () => {
	const plain = boardPrompt(board, thread);
	assert.match(plain, /Cards on this board: normal\./);
	assert.match(plain, /Cards are written for: programmer\./);
	// A board that stored nothing brings a child's work back by merging, and it says so where the prompt
	// can be read rather than leaving the boss to guess.
	assert.match(plain, /brings a child's work back with: merge/);
	for (const line of [/code fragments: some/, /math formulas: some/, /charts: some/, /references: some/]) assert.match(plain, line);
	// A mermaid diagram is not one of the four things a switch limits: it shows structure, and it says so.
	assert.match(plain, /mermaid block is fine at every level/);
	// A level is a default: the human asking for the thing by name outranks it, and the prompt says which
	// words do that, because a model told "none" and nothing else will refuse a direct request.
	assert.match(plain, /a default, not a refusal/);
	for (const ask of ["show me the function", "show me the formula", "show me the chart", "show me the source"]) {
		assert.ok(plain.includes(ask), `the prompt does not name the ask "${ask}"`);
	}
	const quiet = boardPrompt(
		{ ...board, config: { cardsVerbosity: "quiet", cardsAudience: "vibecoder", showCodeFragments: "none", showReferences: "none" } },
		thread,
	);
	assert.match(quiet, /Cards on this board: quiet\./);
	assert.match(quiet, /Cards are written for: vibecoder\./);
	assert.match(quiet, /code fragments: none/);
	assert.match(quiet, /references: none/);
	// A level is read rather than thrown away when the board file is older than three levels.
	const legacy = boardPrompt({ ...board, config: { showCodeFragments: false, showCharts: true } }, thread);
	assert.match(legacy, /code fragments: none/);
	assert.match(legacy, /charts: some/);
	// A board on the defaults says the same thing as a board that stored nothing, so an old board file is
	// the same prompt as a new one.
	assert.equal(boardPrompt({ ...board, config: {} }, thread), plain);
});

/**
 * A `pi` that is not pi: it writes down the folder it was started in, then waits on stdin so the daemon
 * never sees a child that died mid-write. It is a string rather than a file of its own because
 * `node --test` runs every file it finds under `test/`.
 */
const STUB_PI = String.raw`
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
writeFileSync(join(__dirname, "scratch.json"), JSON.stringify({ tmp: process.env.TMPDIR, large: process.env.PI_STUDIO_LARGE_TMP }));
writeFileSync(join(__dirname, "cwd.txt"), process.cwd());
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

/** Write that stub where the daemon looks for pi, so no real child is ever started. */
function stubPi(root: string) {
	const pi = writeManagedPi(root, STUB_PI);
	return { root, cwdFile: join(pi.bundle, "cwd.txt") };
}

/** The folder the child was started in, once it has written it down. */
async function startedIn(file: string) {
	for (let tries = 0; tries < 100; tries++) {
		if (existsSync(file)) return readFileSync(file, "utf8");
		await new Promise((done) => setTimeout(done, 50));
	}
	throw new Error(`the stub child never wrote ${file}`);
}

test("a child with no tree of its own is given one before it starts", async () => {
	const repo = scratchRepo();
	const stub = stubPi(mkdtempSync(join(tmpdir(), "pi-studio-stub-child-")));
	// The only pi this process may start is the stub.
	const was: string | undefined = process.env.PI_MANAGED_INSTALL_ROOT;
	process.env.PI_MANAGED_INSTALL_ROOT = stub.root;
	let started: any;
	try {
		const board: any = { id: "b1", folder: repo, name: "scratch", config: {}, children: new Map(), trees: [], threads: new Map() };
		// A thread back from undo: its tree was retired, so the record it works from is gone.
		const thread: any = { id: "abcdef123456", title: "a thread", folder: repo, provider: "p", model: "m" };
		board.threads.set(thread.id, thread);
		started = ensureChild(board, thread);
		const cwd = await startedIn(stub.cwdFile);
		assert.notEqual(cwd, repo, "the child was started in the folder the human works in");
		// The folder it was started in is the tree the thread now records, in the board's own tree folder.
		assert.equal(cwd, thread.worktree?.path, `the child was started in ${cwd}, not its tree`);
		assert.match(cwd, /\.agents[\\/]abcdef12$/);
		const scratch = JSON.parse(readFileSync(join(stub.cwdFile, "..", "scratch.json"), "utf8"));
		assert.ok(scratch.tmp.endsWith(join(thread.id, "tmp")) && existsSync(scratch.tmp));
		assert.ok(scratch.large.endsWith(join(thread.id, "large")) && existsSync(scratch.large));
		if (process.platform !== "win32") assert.equal(process.kill(-started.pid, 0), true);
		const at = started.spawnargs.indexOf("--append-system-prompt");
		assert.ok(started.spawnargs[at + 1].includes(`TMPDIR=${JSON.stringify(scratch.tmp)}`));
	} finally {
		started?.stdin?.end();
		started?.kill();
		if (was === undefined) delete process.env.PI_MANAGED_INSTALL_ROOT;
		else process.env.PI_MANAGED_INSTALL_ROOT = was;
		for (const gone of [repo, stub.root]) await removeTree(gone);
	}
});

test("a thread whose mode changed is not served by the process started under the old one", async () => {
	// A mode is in the prompt and in the tool list a process is started with, so a boss that was made an
	// agent mid-run cannot keep answering as the boss: the next message starts a new process instead.
	const repo = scratchRepo();
	const stub = stubPi(mkdtempSync(join(tmpdir(), "pi-studio-stub-mode-")));
	const was: string | undefined = process.env.PI_MANAGED_INSTALL_ROOT;
	process.env.PI_MANAGED_INSTALL_ROOT = stub.root;
	const started: any[] = [];
	try {
		const board: any = { id: "b1", folder: repo, name: "scratch", config: {}, children: new Map(), trees: [], threads: new Map(), clients: new Set() };
		const thread: any = { id: "abcdef123456", title: "a boss", folder: repo, provider: "p", model: "m", mode: "boss", path: "simple", turns: [] };
		board.threads.set(thread.id, thread);
		const boss = ensureChild(board, thread);
		started.push(boss);
		assert.equal(thread.runMode, "boss", "the mode the process was started with was not recorded");
		thread.mode = "agent";
		const agent = ensureChild(board, thread);
		started.push(agent);
		assert.notEqual(agent, boss, "the boss's own process was kept to answer as an agent");
		assert.equal(thread.runMode, "agent");
		assert.equal(board.children.get(thread.id), agent);
		// A mode that did not change is the same process: this is a change, not a restart on every message.
		assert.equal(ensureChild(board, thread), agent);
	} finally {
		for (const child of started) {
			child?.stdin?.end();
			child?.kill();
		}
		if (was === undefined) delete process.env.PI_MANAGED_INSTALL_ROOT;
		else process.env.PI_MANAGED_INSTALL_ROOT = was;
		for (const gone of [repo, stub.root]) await removeTree(gone);
	}
});

test("a message on a thread whose mode changed tells the board the choice has landed", async () => {
	// The mode lands when the child is started under it, and nothing the daemon says afterwards carries it
	// until the first streamed event. Without a broadcast from there the head keeps the waiting colour for
	// the whole run, so the card is announced twice: once with the choice waiting, once with it in force.
	const repo = scratchRepo();
	const stub = stubPi(mkdtempSync(join(tmpdir(), "pi-studio-stub-landed-")));
	const was: string | undefined = process.env.PI_MANAGED_INSTALL_ROOT;
	process.env.PI_MANAGED_INSTALL_ROOT = stub.root;
	const started: any[] = [];
	// The run is over as far as this test is concerned once the frames are read, so a child that stops in
	// the teardown is not a run that died mid-answer.
	let run: any = null;
	try {
		const frames: any[] = [];
		const board: any = {
			id: "b1",
			folder: repo,
			name: "scratch",
			config: {},
			children: new Map(),
			trees: [],
			threads: new Map(),
			cards: new Map(),
			activity: [],
			// A tab that writes every frame down: what this test reads is what the browser would draw.
			clients: new Set([{ webSocket: true, writableEnded: false, destroyed: false, write: (frame: string) => frames.push(JSON.parse(frame)) }]),
		};
		// A process already running under the old mode is the state a change made mid-run leaves, and what
		// the choice has to be pending against.
		run = { id: "abcdef123456", title: "a boss", folder: repo, provider: "p", model: "m", mode: "agent", runMode: "boss", path: "simple", turns: [] };
		board.threads.set(run.id, run);
		prompt(board, run, "hello");
		started.push(board.children.get(run.id));
		// The board write is the daemon's, and this board has no file of its own to write.
		clearTimeout(board.saveTimer);
		board.saveTimer = null;
		const cards = frames.filter((frame) => frame.type === "update").map((frame) => frame.card);
		assert.ok(
			cards.some((held) => held.modeAtRun === "boss" && held.mode === "agent"),
			`the board was never told the choice was waiting: ${JSON.stringify(cards)}`,
		);
		const last = cards[cards.length - 1];
		assert.equal(last.mode, "agent");
		assert.equal(last.modeAtRun, undefined, "the card still says the mode is waiting after the new process started");
	} finally {
		if (run) run.status = "idle";
		for (const child of started) {
			child?.stdin?.end();
			child?.kill();
		}
		if (was === undefined) delete process.env.PI_MANAGED_INSTALL_ROOT;
		else process.env.PI_MANAGED_INSTALL_ROOT = was;
		for (const gone of [repo, stub.root]) await removeTree(gone);
	}
});

test("a command's `handled` is settled, and a message's is still fatal", async () => {
	// Every extension command answers `handled`, and for a message that means the thread never ran: the card
	// is marked dead. A command's frame carries the `cmd:` prefix so the two are told apart, which is what
	// keeps `/scan_codebase` from killing the thread it ran in.
	const board: any = {
		id: "b1",
		folder: "/tmp/board",
		name: "board",
		config: {},
		children: new Map(),
		threads: new Map(),
		cards: new Map(),
		activity: [],
		clients: new Set(),
	};
	const thread: any = { id: "abcdef123456", title: "a thread", status: "idle", turns: [], queued: [], folder: "/tmp/board" };
	board.threads.set(thread.id, thread);
	const { id, outcome } = beginCommand(board, thread, "/ext_cmd a b");
	handleChildLine(board, thread, JSON.stringify({ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } }));
	assert.deepEqual(await outcome, { disposition: "handled" });
	// The row the rail drew says what ran and how it ended, and no reply row pretends a turn ran.
	const row = board.activity.find((one: any) => one.tool === "command");
	assert.equal(row?.label, "/ext_cmd a b");
	assert.equal(row?.status, "ok");
	assert.equal(board.activity.length, 1, `a command left more rows than its own: ${JSON.stringify(board.activity)}`);
	assert.equal(thread.status, "idle", "a handled command ended the thread");
	// The same answer to a frame that is not a command: the daemon's own prompt ids are random, so none of
	// them carries the prefix, and this stays the end it always was.
	handleChildLine(board, thread, JSON.stringify({ id: "a-random-uuid", type: "response", command: "prompt", success: true, data: { disposition: "handled" } }));
	assert.equal(thread.status, "dead");
	// The board write is the daemon's, and this board has no file of its own to write.
	clearTimeout(board.saveTimer);
	board.saveTimer = null;
});

test("a command keeps its child busy after its HTTP timeout until Pi answers or exits", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const board = { id: "command-timeout", activity: [], clients: new Set() };
	const thread = { id: "abcdef123456", title: "a thread", status: "idle", turns: [] };
	const child = {};
	const { id, outcome } = beginCommand(board, thread, "/slow", child);
	t.mock.timers.tick(COMMAND_WAIT_MS);
	const timedOut = await outcome;
	assert.ok("error" in timedOut && timedOut.status === 504);
	assert.equal(hasPendingCommands(child), true);
	assert.equal(hasPendingCommands({}), false);
	assert.equal(settleCommand(id, { disposition: "handled" }), true);
	assert.equal(hasPendingCommands(child), false);

	const leaving = beginCommand(board, thread, "/slow", child);
	flushCommands(child, "child exited");
	assert.deepEqual(await leaving.outcome, { error: "child exited", status: 409 });
	assert.equal(hasPendingCommands(child), false);
});

test("a dialog pi asks through ctx.ui becomes a question card, and the answer goes back to the child", async () => {
	// `/dump_codebase` asks which files to dump before it reads one, through a dialog that blocks the child
	// until an `extension_ui_response` arrives. A board has one way of asking the human, so the dialog is a
	// question card and its answer travels back on the stdin of the child that asked.
	const frames: any[] = [];
	const board: any = {
		id: "b1",
		folder: "/tmp/board",
		name: "board",
		config: {},
		children: new Map([["abcdef123456", { stdin: { writable: true, write: (frame: string) => frames.push(JSON.parse(frame)) } }]]),
		threads: new Map(),
		cards: new Map(),
		// What a question card waits on, so the answer can be handed back to whoever asked.
		askers: new Map(),
		activity: [],
		clients: new Set(),
	};
	const thread: any = { id: "abcdef123456", title: "a thread", status: "idle", turns: [], queued: [], folder: "/tmp/board" };
	board.threads.set(thread.id, thread);
	const dialog = (frame: any) => handleChildLine(board, thread, JSON.stringify(frame));
	const settle = () => new Promise((done) => setTimeout(done, 0));

	dialog({ type: "extension_ui_request", id: "ui-1", method: "select", title: "dump_codebase .", options: ["Dump 3 files", "Cancel"] });
	const asked = [...board.cards.values()].find((one: any) => one.type === "question") as any;
	assert.ok(asked, "the select dialog was not put on the board as a question");
	assert.deepEqual(asked.options, ["Dump 3 files", "Cancel"]);
	assert.equal(asked.status, "open");
	// Nothing goes back to the child until the human answers: that wait is what a dialog is.
	assert.deepEqual(frames, []);
	settleQuestion(board, asked, "answered", "Dump 3 files");
	await settle();
	assert.deepEqual(frames, [{ type: "extension_ui_response", id: "ui-1", value: "Dump 3 files" }]);

	// A confirmation comes back as the yes or no pi asked for, not as the words of the button.
	dialog({ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "clear the session?", message: "all messages will be lost" });
	const again = [...board.cards.values()].find((one: any) => one.type === "question" && one.status === "open") as any;
	settleQuestion(board, again, "answered", "No");
	await settle();
	assert.deepEqual(frames[1], { type: "extension_ui_response", id: "ui-2", confirmed: false });

	// A notification expects no answer and is a line on the rail; a dialog the board cannot draw is
	// cancelled, so the extension gets its `undefined` instead of a child waiting for ever.
	dialog({ type: "extension_ui_request", id: "ui-3", method: "notify", message: "dumped 3 files" });
	const said = board.activity.find((one: any) => one.kind === "reply");
	assert.equal(said.text, "dumped 3 files");
	dialog({ type: "extension_ui_request", id: "ui-4", method: "editor", title: "edit the text" });
	assert.deepEqual(frames[2], { type: "extension_ui_response", id: "ui-4", cancelled: true });
	assert.equal(thread.status, "idle", "a dialog ended the thread");
	clearTimeout(board.saveTimer);
	board.saveTimer = null;
});

test("the report an extension appends reaches the rail as a row of numbers", () => {
	// `/scan_codebase` counts files, sizes and lines and appends them as a `custom` entry, which pi's own TUI
	// draws with the renderer the extension registered. The daemon has no renderer and dropped the frame, so
	// a human who pressed the command saw the board say nothing about what had been scanned.
	const board: any = { id: "b1", folder: "/tmp/board", name: "board", config: {}, children: new Map(), threads: new Map(), cards: new Map(), activity: [], clients: new Set() };
	const thread: any = { id: "abcdef123456", title: "a thread", status: "idle", turns: [], queued: [], folder: "/tmp/board" };
	board.threads.set(thread.id, thread);
	const line = (entry: any) => handleChildLine(board, thread, JSON.stringify({ type: "entry_appended", entry }));
	line({
		id: "entry-1",
		type: "custom",
		customType: "scan-codebase-report",
		data: { root: "src", files: 42, size: "1.2 MB", loc: 5100, ignoredFiles: 3, ignoredDirs: 1, preview: "src/\n├── index.ts   1.2 kB   40" },
	});
	const row = board.activity.find((one: any) => one.kind === "reply");
	assert.ok(row, `the report left no row: ${JSON.stringify(board.activity)}`);
	assert.equal(row.thread.id, thread.id, "the row was filed against another thread");
	// The row is read rather than counted: every number the extension sent is in it, and the few rows of the
	// tree are what say what was scanned. The whole tree went to the model, and the row says so.
	for (const said of ["scan codebase report", "root src", "files 42", "size 1.2 MB", "loc 5100", "ignored files 3", "├── index.ts"])
		assert.ok(row.text.includes(said), `the row does not say "${said}": ${row.text}`);
	assert.match(row.text, /agent with the next message/);
	// The message the extension sends the model is the tree itself, with `display: false`: it is context and
	// not a report, and a row of it would be a megabyte of code in front of whoever asked for a file count.
	line({ id: "entry-2", type: "custom_message", customType: "scan-codebase", content: "the whole tree", display: false });
	// An entry with nothing to count says nothing.
	line({ id: "entry-3", type: "custom", customType: "nothing-to-say" });
	assert.equal(board.activity.length, 1, `an entry that is not a report drew a row: ${JSON.stringify(board.activity)}`);
	assert.equal(thread.status, "idle", "a report started a run");
	clearTimeout(board.saveTimer);
	board.saveTimer = null;
});
