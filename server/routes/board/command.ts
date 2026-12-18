/**
 * `/command`: a slash command run inside a Pi or agy thread.
 *
 * The name and the arguments are pi's, never rewritten here — `scan_codebase src` is the whole of what
 * an extension reads — so the route's work is the three things around it. It refuses a name neither
 * the menu nor pi knows, it refuses a card that is not a living thread, and it waits for pi's answer
 * so the human is told which of the three things happened: `handled` (an extension command ran itself),
 * `started` (the frame began a run) or `queued` (it joined one already going).
 *
 * The one spelling it does resolve is a skill's: pi names a skill `skill:name` and the menu shows `name`,
 * so the field can only send the short one. A short name that is pi's prefixed name with the prefix off
 * is that command, which is why `python-best-practices` runs `skill:python-best-practices`.
 *
 * Not in `THREAD_ROUTES`: a command may run an extension that writes files or dumps a codebase, and
 * `threadRefusal` is where a child is kept out of it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { answer, fail, readJson } from "../../http.ts";
import { workdirOf } from "../../worktrees/make.ts";
import { commandList, commandListForThread, COMPACT_COMMAND, NAME, RELOAD_COMMAND, USAGE_COMMAND, refusal, resolve } from "../../commands.ts";
import { hasPendingCommands } from "../../child/command.ts";
import { closeIdleChildForReload, sendCommand, sendRawCommand } from "../../child/run.ts";
import { getAgyUsage } from "../../child/agy-usage.ts";
import { compactForRoute } from "./config.ts";
import { holdThreadInput, isCompacting } from "../../waiters.ts";
import { cancelAutoClose } from "./lifecycle.ts";

async function reload(res: ServerResponse, board: any, thread: any, args: string): Promise<void> {
	if (args) return void fail(res, 400, "/reload takes no arguments");
	const busy = () => {
		const child = board.children.get(thread.id);
		return thread.status === "running" || isCompacting(thread) || hasPendingCommands(child)
			|| (thread.pendingClose && child?.stdin?.writable);
	};
	const wait = "Wait for the current Pi work to finish, then retry /reload.";
	if (busy()) return void fail(res, 409, wait);
	const workdir = workdirOf(board, thread);
	const { trouble } = await commandList(board, workdir, true);
	// A message or a command from a different tab can start while the probe is running.
	if (thread.status === "dead" || board.threads.get(thread.id) !== thread) return void fail(res, 409, "thread ended");
	if (thread.harness === "agy") return void fail(res, 409, "/reload is only available in Pi threads");
	if (busy()) return void fail(res, 409, wait);
	if (workdirOf(board, thread) !== workdir) return void fail(res, 409, "The thread folder changed. Retry /reload.");
	if (trouble) return void fail(res, 502, `Reload failed: ${trouble}`);

	// Pi RPC does not dispatch the terminal's /reload. A settled run normally closes its Pi already;
	// an idle Pi left by a standalone command goes the same way. The next use resumes the same session
	// with fresh resources, without sending a reload prompt to the model.
	closeIdleChildForReload(board, thread);
	answer(res, 200, { id: thread.id, name: RELOAD_COMMAND, disposition: "reloaded" });
}

async function agyCommand(res: ServerResponse, board: any, thread: any, name: string, args: string): Promise<void> {
	const handled = { id: thread.id, name, disposition: "handled" };
	if (name === RELOAD_COMMAND) return void fail(res, 409, "/reload is only available in Pi threads");
	if (name === COMPACT_COMMAND || name === USAGE_COMMAND) {
		if (args) return void fail(res, 400, `/${name} takes no arguments`);
		if (name === COMPACT_COMMAND) {
			try {
				answer(res, 200, { ...handled, ...await compactForRoute(board, thread) });
			} catch (error) {
				const failure = error as Error & { status?: number };
				fail(res, failure.status ?? 409, failure.message);
			}
		} else {
			const usage = await getAgyUsage(true);
			const rows = usage.windows.map(({ group, label, window, remainingPercent, resetsAt }) =>
				[`${group} · ${label}${window !== label ? ` (${window})` : ""}`,
					remainingPercent === undefined ? undefined : `${Number(remainingPercent.toFixed(2))}% remaining`,
					resetsAt ? `resets ${resetsAt}` : undefined].filter(Boolean).join(" · "));
			if (usage.trouble) rows.unshift(usage.trouble);
			if (usage.stale && usage.windows.length) rows.unshift("Showing the last quota sample.");
			answer(res, 200, { ...handled, usage, text: rows.join("\n") || "agy did not report any quota windows." });
		}
		return;
	}
	const { commands } = await commandListForThread(board, thread);
	if (!commands.some(one => one.name === name)) return void fail(res, 409, refusal(commands, name));
	if (thread.status === "dead" || board.threads.get(thread.id) !== thread) return void fail(res, 409, "thread ended");
	if (thread.harness !== "agy") return void fail(res, 409, "the harness changed; retry the command");
	cancelAutoClose(thread);
	const result = await sendRawCommand(board, thread, `/${name}${args ? ` ${args}` : ""}`);
	if ("error" in result) return void fail(res, 409, result.error);
	answer(res, 200, handled);
}

export async function onCommand(req: IncomingMessage, res: ServerResponse, board: any): Promise<void> {
	const body = await readJson(req, res);
	if (!body) return;
	const cardId = typeof body.cardId === "string" ? body.cardId.trim() : "";
	const name = typeof body.name === "string" ? body.name.trim().replace(/^\//, "") : "";
	const args = typeof body.args === "string" ? body.args.trim() : "";
	if (!cardId) return void fail(res, 400, "which thread? a command names its card");
	if (!name) return void fail(res, 400, "empty command");
	if (!NAME.test(name)) return void fail(res, 400, `${name} is not a command name`);
	// A command runs inside a thread, not beside one: the folder it reads, the extensions it may use and
	// the child that answers for it all come from the thread the card names.
	const thread = board.threads.get(cardId);
	if (!thread) return void fail(res, 409, "no thread answers this card");
	if (thread.status === "dead") return void fail(res, 409, "thread ended");
	if (thread.harness === "agy") return agyCommand(res, board, thread, name, args);
	if (name === RELOAD_COMMAND) return reload(res, board, thread, args);
	// Hold the thread open if the previous run settles while the command list is read.
	cancelAutoClose(thread);
	const releaseInput = holdThreadInput(thread);
	let probe;
	try {
		probe = await commandList(board, workdirOf(board, thread));
	} finally {
		releaseInput();
	}
	const { commands, trouble } = probe;
	// What pi is asked to run, which is the typed name unless the typed name is a skill's short one.
	let known = name;
	if (!trouble && commands.length) {
		known = resolve(commands, name);
		if (!known) return void fail(res, 409, refusal(commands, name));
	}
	// The probe awaited: the thread may have been collected in that window, and dispatching on the
	// stale object would bring its worktree back.
	if (thread.status === "dead" || board.threads.get(thread.id) !== thread) return void fail(res, 409, "thread ended");
	if (thread.harness === "agy") return void fail(res, 409, "the harness changed; retry the command");
	const sent = sendCommand(board, thread, `/${known}${args ? ` ${args}` : ""}`);
	const outcome = await sent.outcome;
	if ("error" in outcome) return void fail(res, outcome.status, outcome.error);
	answer(res, 200, { id: thread.id, name: known, disposition: outcome.disposition });
}
