import { btn, elt, short } from "../gitgraph/dom.js";

const PATH = "/git/mobile-changes";
const LABEL = {
	checkoutBranch: "Switch branch", mergeBranch: "Merge", rebaseCurrentBranch: "Rebase",
	createBranch: "Create branch", addTag: "Add tag", commit: "Commit staged files",
};

function errorText(result) {
	if (result.outcome === "unknown") return "Git may have changed. Check the refreshed status and history before trying again.";
	if (result.data?.error) return result.data.error;
	try { return JSON.parse(result.error)?.error || result.error; } catch { return result.error || "Git could not finish this action."; }
}

export function createGitWrites({ root, request, canWrite, onChanged }) {
	const statusLine = elt("p", { className: "mg-note mg-write-status", role: "status" });
	const body = elt("div", {});
	const dialog = elt("dialog", { className: "mobile-git mg-write-dialog", "aria-labelledby": "mobile-git-confirm" });
	const input = elt("textarea", { maxlength: 1000, rows: 3, placeholder: "Commit message", "aria-label": "Commit message" });
	const commit = btn("Commit staged files", () => confirm("commit"), { className: "mg-control" });
	const drafts = new Map();
	root.append(statusLine, body);
	root.ownerDocument.body.append(dialog);
	let repo = "";
	let state = null;
	let reading = null;
	let busy = false;
	let destroyed = false;
	let confirmSequence = 0;

	const say = (text) => { statusLine.textContent = text; };
	function blocked() {
		return !canWrite() || busy || !state || state.busy || state.operation || state.conflicts.length;
	}

	function update() {
		commit.disabled = Boolean(blocked() || !state?.staged.length || !input.value.trim());
		for (const button of body.querySelectorAll("[data-stage]")) button.disabled = Boolean(blocked());
	}

	input.oninput = () => { drafts.set(repo, input.value); update(); };

	function paint() {
		if (!state) return;
		const section = (rows, staged) => [elt("h2", { className: "mg-kicker" }, `${staged ? "Staged" : "Unstaged"} · ${rows.length}`),
			rows.length ? elt("div", { className: "mg-stack" }, rows.map((file) => elt("div", { className: "mg-change" },
				elt("span", { className: "mg-copy" }, elt("span", { className: "mg-file" }, file.oldPath ? `${file.oldPath} → ${file.path}` : file.path),
					elt("span", { className: "mg-meta" }, file.kind)),
				btn(staged ? "Unstage" : "Stage", () => move(file.path, staged), { className: "mg-control", "data-stage": "" }))))
				: elt("p", { className: "mg-meta" }, staged ? "Nothing staged." : "No unstaged changes.")];
		body.replaceChildren(elt("div", { className: "mg-change" },
			elt("p", { className: "mg-meta" }, state.detached ? `Detached HEAD · ${short(state.head)}` : `Current branch · ${state.branch}`),
			btn("Refresh", () => refresh(), { className: "mg-control" })),
			...(state.busy ? [elt("p", { className: "mg-note" }, "This worktree is in use by an agent.")] : []),
			...((state.operation || state.conflicts.length) ? [elt("p", { className: "mg-note" },
				`Finish or abort the ${state.operation || "conflicting Git operation"} in Classic or a terminal, then refresh.`)] : []),
			...section(state.staged, true), elt("div", { className: "mg-commit-form" }, input, commit), ...section(state.changes, false));
		update();
	}

	async function refresh(message = "") {
		if (!repo || destroyed) return null;
		reading?.abort();
		const controller = new AbortController();
		reading = controller;
		const target = repo;
		if (!state) say(message || "Loading local changes…");
		const result = await request(PATH, { query: { repo: target }, signal: controller.signal });
		if (controller.signal.aborted || target !== repo || destroyed) return null;
		reading = null;
		if (result.outcome !== "ok" || !result.data?.ok) {
			state = null;
			body.replaceChildren(btn("Refresh Changes", () => refresh(), { className: "mg-control" }));
			say([message, errorText(result)].filter(Boolean).join(" "));
			return null;
		}
		state = result.data;
		paint();
		say(message);
		return state;
	}

	async function write(command, fields, observed) {
		if (!observed || blocked()) return;
		const target = repo;
		busy = true;
		update();
		say("Running Git action…");
		const result = await request(PATH, { method: "POST", query: { repo: target }, body: {
			command, ...fields, checkoutId: observed.checkoutId, head: observed.head, currentBranch: observed.branch,
		} });
		busy = false;
		if (destroyed) return;
		const ok = result.outcome === "ok" && result.data?.ok;
		if (ok && command === "commit" && drafts.get(target)?.trim() === fields.message) {
			drafts.delete(target);
			if (target === repo) input.value = "";
		}
		if (target === repo) await refresh(ok ? ({ stage: "File staged.", unstage: "File unstaged.", commit: "Commit created." }[command] || "Git action completed.") : errorText(result));
		if (!["stage", "unstage"].includes(command)) onChanged();
		return ok ? "Git action completed." : errorText(result);
	}

	function move(path, staged) {
		if (!state) return;
		void write(staged ? "unstage" : "stage", { paths: [path], snapshot: staged ? state.stagedSnapshot : state.changesSnapshot }, state);
	}

	function chooseMergeBranch(sources) {
		if (!repo || busy || !canWrite() || !sources.length) return;
		const picker = elt("select", { required: true, "aria-label": "Source branch" },
			elt("option", { value: "" }, "Choose a source branch"),
			sources.map((branch) => elt("option", { value: branch }, branch)));
		const form = elt("form", { className: "mg-confirm-form" }, picker,
			elt("div", { className: "mg-views" }, btn("Close", () => dialog.close(), { className: "mg-control" }),
				elt("button", { className: "mg-control", type: "submit" }, "Review merge")));
		form.onsubmit = (event) => {
			event.preventDefault();
			if (sources.includes(picker.value)) void confirm("mergeBranch", { branch: picker.value });
		};
		dialog.replaceChildren(elt("h2", { id: "mobile-git-confirm" }, "Merge branch"),
			elt("p", { className: "mg-meta" }, repo), form);
		dialog.showModal();
	}

	async function confirm(command, fields = {}) {
		if (!repo || busy || !canWrite()) return;
		const sequence = ++confirmSequence;
		const selected = repo;
		const title = elt("h2", { id: "mobile-git-confirm" }, LABEL[command]);
		const line = elt("p", { role: "status", className: "mg-note" }, "Checking the worktree…");
		const cancel = btn("Close", () => dialog.close(), { className: "mg-control" });
		dialog.replaceChildren(title, elt("p", { className: "mg-meta" }, selected), line, cancel);
		if (!dialog.open) dialog.showModal();
		const observed = await refresh();
		if (!dialog.open || sequence !== confirmSequence || selected !== repo) return;
		const { branch, hash = observed?.head } = fields;
		const current = observed?.detached ? `detached HEAD (${short(observed.head)})` : observed?.branch;
		const moving = Boolean(branch);
		if (!observed || blocked() || (moving && branch === observed.branch) ||
			(moving && (observed.staged.length || observed.changes.length)) ||
			(branch && command !== "checkoutBranch" && (observed.detached || !observed.head)) ||
			(!moving && command !== "commit" && !hash)) {
			line.textContent = !observed ? statusLine.textContent
				: moving && (observed.staged.length || observed.changes.length) ? "Commit or set aside local changes first."
					: "This action is unavailable for the current worktree or branch.";
			return;
		}
		const naming = command === "createBranch" || command === "addTag";
		const name = naming ? elt("input", { required: true, maxlength: 255, placeholder: command === "addTag" ? "Tag name" : "Branch name", "aria-label": command === "addTag" ? "Tag name" : "Branch name" }) : null;
		const message = input.value.trim();
		line.textContent = command === "checkoutBranch" ? `Switch from ${current} to ${branch}.`
			: command === "mergeBranch" ? `Merge ${branch} into ${current}.`
				: command === "rebaseCurrentBranch" ? `Replay commits from ${current} onto ${branch}. This rewrites local commit history.`
					: command === "commit" ? `Commit ${observed.staged.length} staged file(s) on ${current}. Unstaged files stay out.`
						: `Use commit ${short(hash)}. Your current branch stays checked out.`;
		const form = elt("form", { className: "mg-confirm-form" }, name,
			command === "commit" && elt("div", { className: "mg-detail" },
				elt("p", { className: "mg-message" }, message),
				elt("details", {}, elt("summary", {}, "Review staged files"),
					elt("ul", {}, observed.staged.map(({ path }) => elt("li", {}, path))))),
			elt("div", { className: "mg-views" }, cancel, elt("button", { className: "mg-control", type: "submit" }, LABEL[command])));
		dialog.replaceChildren(title, elt("p", { className: "mg-meta" }, selected), line, form);
		form.onsubmit = async (event) => {
			event.preventDefault();
			if (blocked()) { line.textContent = "Wait for the live board or refresh Git before trying again."; return; }
			const args = name ? { hash, name: name.value.trim() } : command === "commit" ? { message, stagedSnapshot: observed.stagedSnapshot } : fields;
			if (name && !args.name) { name.focus(); return; }
			form.remove();
			dialog.append(cancel);
			line.textContent = "Running Git action…";
			const result = await write(command, args, observed);
			if (sequence === confirmSequence && dialog.open) line.textContent = result || "Git action was not sent.";
		};
	}

	function dismiss() {
		confirmSequence++;
		if (dialog.open) dialog.close();
	}

	return { update, refresh, confirm, chooseMergeBranch, dismiss, clearDrafts() { drafts.clear(); input.value = ""; update(); }, select(next) {
		if (repo === next) return;
		dismiss();
		reading?.abort();
		repo = next;
		state = null;
		input.value = drafts.get(repo) || "";
		body.replaceChildren();
		say("");
	}, destroy() { destroyed = true; dismiss(); reading?.abort(); dialog.remove(); } };
}
