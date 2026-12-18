import { diffKindOf } from "../diff-table.js";
import { btn, copyText, dateOf, elt, repoLabel, short } from "../gitgraph/dom.js";
import { drawLanes, graphWidth, layoutGraph } from "../gitgraph/graph.js";
import { createGitWrites } from "./git-writes.js";
import { mountItemWheel } from "./item-wheel.js";

const PAGE_SIZE = 50;
const MAX_COMMITS = 300;
const MAX_DIFF_LINES = 1500;
const MAX_DIFF_CHARS = 128 * 1024;
const LANES = ["accent", "needs-human", "success", "warning", "danger-text"].map((name) => `var(--studio-color-${name})`);
const FILE_TYPES = { A: "Added", D: "Deleted", M: "Modified", R: "Renamed", T: "Type changed" };
const FULL_HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const ROUTE_HASH = /^[a-f0-9]{4,64}$/i;
const pathOf = (file) => file.newFilePath || file.oldFilePath;

function screen(label, title, subtitle) {
	return elt("section", { className: "mobile-git" }, elt("header", {},
		elt("p", { className: "mg-kicker" }, label), elt("h1", {}, title),
		subtitle && elt("p", { className: "mg-meta" }, subtitle)));
}

function notice(text) {
	return elt("p", { className: "mg-note" }, text);
}

function describeError(error, fallback) {
	return (typeof error === "string" ? error : error?.message) || fallback;
}

// loadCommits always includes HEAD and tags, even when given a branch. Keep only the
// selected tip's ancestors from the topologically ordered window, including merge parents.
function branchHistory(commits, branch, type) {
	if (!branch) return commits;
	const tip = commits.find((commit) => commit.refs.some((ref) => ref.name === branch && ref.type === type));
	if (!tip) return [];
	const ancestors = new Set([tip.hash]);
	return commits.filter((commit) => {
		if (!ancestors.has(commit.hash)) return false;
		for (const parent of commit.parentHashes) ancestors.add(parent);
		return true;
	});
}

function actionsButton(id, label) {
	return elt("button", { type: "button", className: "mg-actions", "data-wheel-for": id,
		"aria-label": label, title: label }, "⋯");
}

function refBadge(ref, current = false) {
	return elt("span", { className: "mg-ref" }, elt("code", {}, ref.name),
		current && elt("span", { className: "mg-head" }, "HEAD"));
}

function historyRefs(refs, currentBranch, upstream, filter) {
	const primary = refs.find((ref) => ref.type === "head" && ref.name === currentBranch)
		?? refs.find((ref) => ref.type === filter.type && ref.name === filter.name)
		?? refs.find((ref) => ref.type !== "tag") ?? refs[0];
	if (!primary) return null;
	const current = primary.type === "head" && primary.name === currentBranch;
	const tracked = current && refs.find((ref) => ref.type === "remote" && ref.name === upstream);
	const hidden = refs.length - (tracked ? 2 : 1);
	return elt("span", { className: "mg-refs" }, refBadge(primary, current), tracked && refBadge(tracked),
		hidden > 0 && elt("span", { className: "mg-ref-count" }, `+${hidden} ${hidden === 1 ? "ref" : "refs"}`));
}

function renderHistory(commits, head, more, openCommit, branches, filter) {
	const { rows, width } = layoutGraph(commits, { more });
	const laneWidth = Math.max(44, graphWidth(width));
	return elt("div", { className: "mg-stack" }, commits.map((commit, i) => {
		const { hash, parentHashes, refs, message } = commit;
		const current = hash === head;
		const lanes = drawLanes(rows[i], laneWidth, LANES, { current });
		// Stretch links to fill variable-height rows, but keep the node centered at its original height.
		const node = lanes.cloneNode(false);
		node.append(lanes.lastChild);
		const graph = elt("span", { className: "mg-lanes", style: `inline-size: ${laneWidth}px` }, lanes, node);
		const currentBranch = current ? branches.head : null;
		const upstream = currentBranch ? branches.upstreams?.[currentBranch] : null;
		const id = `git-commit:${hash}:${i}`;
		const row = btn([graph, elt("span", { className: "mg-copy" },
			elt("span", { className: "mg-subject" }, message || "Untitled commit"),
			elt("span", { className: "mg-summary" }, elt("code", {}, short(hash)),
				parentHashes.length > 1 && elt("span", {}, "Merge"),
				current && !currentBranch && elt("span", { className: "mg-head" }, "HEAD")),
			historyRefs(refs, currentBranch, upstream, filter))],
			() => openCommit(hash), { className: "mg-row mg-commit", "data-item-wheel": id, "data-commit-hash": hash });
		return elt("div", { className: "mg-commit-row" }, row, actionsButton(id, `Actions for commit ${short(hash)}`));
	}));
}

function renderCommit(detail, repoName, openDiff) {
	const [subject, ...body] = detail.body.trim().split("\n");
	const panel = screen("Git / Commit", subject || "Untitled commit", [repoName, detail.author, dateOf(detail.authorDate)].filter(Boolean).join(" · "));
	panel.append(elt("div", { className: "mg-detail" },
		elt("p", {}, elt("strong", {}, "Commit "), elt("code", {}, detail.hash)),
		elt("p", {}, elt("strong", {}, "Parents "), elt("code", {}, detail.parents.map((hash) => short(hash)).join(", ") || "Initial commit")),
		body.length > 0 && elt("p", { className: "mg-message" }, body.join("\n").trimStart())));
	if (detail.refs?.length) panel.append(elt("section", { className: "mg-detail mg-detail-refs" },
		elt("h2", { className: "mg-kicker" }, "Refs"),
		detail.refs.map((ref) => elt("div", { className: "mg-refs" }, refBadge(ref),
			elt("span", { className: "mg-meta" }, { head: "Branch", remote: "Remote branch", tag: "Tag" }[ref.type])))));
	panel.append(elt("h2", { className: "mg-kicker" }, detail.parents.length > 1 ? "Changes from first parent" : "Changed files"));
	panel.append(detail.fileChanges.length ? elt("div", { className: "mg-stack" }, detail.fileChanges.map((file, i) => {
		const name = file.oldFilePath && file.oldFilePath !== pathOf(file) ? `${file.oldFilePath} → ${pathOf(file)}` : pathOf(file);
		const kind = FILE_TYPES[file.type] ?? "Changed";
		const counts = file.additions !== null && file.deletions !== null ? ` · +${file.additions} −${file.deletions}` : "";
		return btn([elt("span", { className: "mg-copy" }, elt("span", { className: "mg-file" }, name),
			elt("span", { className: "mg-meta" }, kind + counts)),
			elt("span", { className: "mg-chevron", "aria-hidden": true }, "›")],
			() => openDiff(String(i)), { className: "mg-row" });
	})) : notice("No changed files in this commit."));
	return panel;
}

function renderDiff(panel, view) {
	const content = view.content.slice(0, MAX_DIFF_CHARS);
	const lines = content.split("\n", MAX_DIFF_LINES + 1);
	const cut = content.length < view.content.length || lines.length > MAX_DIFF_LINES;
	if (lines.at(-1) === "" || lines.length > MAX_DIFF_LINES) lines.pop();
	if (view.truncated || cut) panel.append(notice("Diff truncated. The preview shows the beginning."));
	// git diff can report a binary change as text instead of setting view.binary.
	if (view.binary || /^(?:Binary files .* differ|GIT binary patch)$/m.test(content)) {
		panel.append(notice("Binary file. No text diff is available."));
	} else if (!content) {
		panel.append(notice("No text changes in this file."));
	} else {
		panel.append(elt("pre", { className: "mg-diff", tabindex: 0, "aria-label": "Unified diff" },
			elt("code", {}, lines.map((line) => elt("span", { "data-line": diffKindOf(line) }, line)))));
	}
}

// Keep literal filenames from being read as Git pathspec patterns. Most paths need no prefix.
const diffPath = (path) => /^:|[?*\[\]]/.test(path) ? `:(literal)${path}` : path;

export function mountGit({ root, request, navigate }) {
	const graph = elt("section", { className: "mobile-git mg-overview", "aria-label": "Source control" });
	const repoInput = elt("select", { "aria-label": "Repository" });
	const branchInput = elt("select", { "aria-label": "Branch" });
	const branchActions = elt("div", { className: "mg-branch-actions", hidden: true });
	const filters = elt("div", { className: "mg-filters", hidden: true },
		elt("label", {}, "Repository", repoInput), elt("label", {}, "Branch", branchInput), branchActions);
	const history = elt("div", {});
	const changes = elt("div", { hidden: true });
	const historyTab = btn("History", () => showChanges(false), { className: "mg-control", "aria-pressed": "true" });
	const changesTab = btn("Changes", () => showChanges(true), { className: "mg-control", "aria-pressed": "false" });
	const newBranch = btn("New branch", () => writes.confirm("createBranch"), { className: "mg-control", hidden: true, disabled: true });
	const views = elt("div", { className: "mg-views", hidden: true }, historyTab, changesTab, newBranch);
	const actionStatus = elt("p", { className: "mg-action-status", role: "status" });
	const progress = elt("div", { className: "mg-progress", role: "status" });
	graph.append(views, filters, actionStatus, history, progress, changes);

	let routeKey = "";
	let routeType = "";
	let pending = null;
	let destroyed = false;
	let init = null;
	let repo = "";
	let branch = "";
	let branches = null;
	let page = null;
	let needsRefresh = true;
	let lastCommit = null;
	let lastDiff = null;
	let showingChanges = false;
	let connected = false;
	const writes = createGitWrites({ root: changes, request, canWrite: () => connected,
		onChanged() {
			branches = lastCommit = lastDiff = null;
			needsRefresh = true;
			if (routeType === "git" && !showingChanges) loadGraph();
		},
	});

	function showChanges(show) {
		if (!repo || showingChanges === show) return;
		dismissWheels();
		stopRead();
		showingChanges = show;
		historyTab.setAttribute("aria-pressed", String(!show));
		changesTab.setAttribute("aria-pressed", String(show));
		history.hidden = progress.hidden = show;
		changes.hidden = !show;
		for (const part of [branchInput.closest("label"), branchActions, newBranch]) part.classList.toggle("mg-hide-history", show);
		if (show) writes.refresh();
		else loadGraph();
	}

	function notify(message) {
		if (routeType === "git" && !destroyed) actionStatus.textContent = message;
	}

	async function copyValue(label, value) {
		try {
			await copyText(value);
			notify(`${label} copied.`);
		} catch {
			notify(`Could not copy ${label.toLowerCase()}: ${value}`);
		}
	}

	const openCommit = (hash) => navigate({ kind: "commit", repo, hash });
	// History can be replaced while the branch target stays mounted.
	const branchWheel = mountItemWheel({
		root: branchActions, notify,
		actionsFor(row) {
			const name = row.dataset.branchName;
			if (routeType !== "git" || !name || !branches?.branches.includes(name)) return [];
			commitWheel.dismiss();
			return [
				{ label: "Filter history", run: () => selectBranch(name) },
				{ label: "Copy branch name", run: () => copyValue("Branch name", name) },
				...(connected && name !== branches.head && Object.hasOwn(branches.upstreams ?? {}, name) ? [
					{ label: "Switch branch", run: () => writes.confirm("checkoutBranch", { branch: name }) },
					{ label: "Merge into current", run: () => writes.confirm("mergeBranch", { branch: name }) },
					{ label: "Rebase current here", run: () => writes.confirm("rebaseCurrentBranch", { branch: name }) },
				] : []),
			];
		},
	});
	const commitWheel = mountItemWheel({
		root: history, notify,
		actionsFor(row) {
			const hash = row.dataset.commitHash;
			if (routeType !== "git" || !hash) return [];
			branchWheel.dismiss();
			return [
				{ label: "Open details", run: () => openCommit(hash) },
				{ label: "Copy full hash", run: () => copyValue("Commit hash", hash) },
				...(connected ? [
					{ label: "Add tag", run: () => writes.confirm("addTag", { hash }) },
					{ label: "Create branch here", run: () => writes.confirm("createBranch", { hash }) },
					{ label: "Merge…", run: () => writes.confirm("mergeCommit", { hash }) },
				] : []),
			];
		},
	});

	function dismissWheels() {
		branchWheel.dismiss();
		commitWheel.dismiss();
	}

	function stopRead() {
		pending?.abort();
		pending = null;
	}

	async function run(status, label, work, retry) {
		stopRead();
		const controller = new AbortController();
		const { signal } = controller;
		pending = controller;
		status.replaceChildren(notice(label));
		try {
			await work(signal);
			if (!signal.aborted) status.replaceChildren();
		} catch (error) {
			if (!signal.aborted) status.replaceChildren(notice(describeError(error, "Git could not finish this read.")),
				btn("Retry", retry, { className: "mg-control" }));
		} finally {
			if (pending === controller) pending = null;
		}
	}

	async function read(path, options, signal) {
		const result = await request(path, { ...options, signal, mutation: false });
		// Check after the await even when the transport ignored the abort.
		signal.throwIfAborted();
		if (result.outcome !== "ok") throw new Error(describeError(result.error,
			result.status === 401 || result.status === 403 ? "Sign in to read Git history." : "Git could not finish this read."));
		return result.data;
	}

	async function command(command, repo, fields, signal) {
		const answers = await read("/git/msg", { method: "POST", body: { command, repo, ...fields } }, signal);
		signal.throwIfAborted();
		const reply = Array.isArray(answers) ? answers.find((message) => message?.command === command) : null;
		if (!reply || reply.error || typeof reply.status === "string" || reply.success === false) {
			throw new Error(describeError(reply?.error || reply?.status, "Git did not return the requested data."));
		}
		return reply;
	}

	async function repositories(signal) {
		if (!init) {
			const data = await read("/git/init", { method: "GET" }, signal);
			signal.throwIfAborted();
			const repos = data?.viewState?.repos;
			if (data?.available !== false && (!repos || typeof repos !== "object" || Array.isArray(repos))) {
				throw new Error("Git did not return a repository list.");
			}
			init = data.available === false ? { repos: {}, reason: data.reason } : data.viewState;
		}
		return init.repos;
	}

	function renderBranchActions() {
		const name = branches && (branch || branches.head);
		const row = branchActions.firstElementChild;
		branchActions.hidden = !name;
		if (!name) {
			branchWheel.dismiss();
			branchActions.replaceChildren();
			return;
		}
		const id = `git-branch:${name}`;
		const label = branch ? name : `Current branch: ${name}`;
		if (row?.dataset.itemWheel === id && row.textContent === label) return;
		branchWheel.dismiss();
		branchActions.replaceChildren(elt("span", { className: "mg-branch-name", "data-item-wheel": id,
			"data-branch-name": name, title: label }, label), actionsButton(id, `Actions for branch ${name}`));
	}

	function setBranches() {
		branchInput.replaceChildren(elt("option", { value: "" }, "All branches"),
			...(branches?.branches ?? []).map((name) => elt("option", { value: name }, name)));
		branchInput.value = branch;
		branchInput.disabled = !branches?.branches.length;
		renderBranchActions();
	}

	const moreButton = btn("Load more commits", () => {
		if (!pending && page?.more && page.limit < MAX_COMMITS) loadGraph(Math.min(page.limit + PAGE_SIZE, MAX_COMMITS));
	}, { className: "mg-control" });

	function loadGraph(limit = page?.limit ?? PAGE_SIZE) {
		if (routeType !== "git") return;
		moreButton.disabled = true;
		repoInput.disabled = !init;
		branchInput.disabled = !branches?.branches.length;
		renderBranchActions();
		void run(progress, page && limit > page.limit ? "Loading more commits…" : "Loading Git history…", async (signal) => {
			if (!branches) {
				const repos = await repositories(signal);
				signal.throwIfAborted();
				const paths = Object.keys(repos);
				if (!Object.hasOwn(repos, repo)) {
					repo = paths.includes(init.lastActiveRepo) ? init.lastActiveRepo : paths[0] ?? "";
					branch = "";
					clearHistory();
					limit = PAGE_SIZE;
				}
				views.hidden = filters.hidden = !repo;
				newBranch.hidden = !repo;
				writes.select(repo);
				if (!repo) {
					history.replaceChildren(notice(init.reason || "No Git repositories are available in this workspace."));
					page = { more: false, limit };
					needsRefresh = false;
					return;
				}
				repoInput.replaceChildren(...paths.map((path) => elt("option", { value: path, title: path }, repoLabel(path, repos[path]))));
				repoInput.value = repo;
				repoInput.disabled = false;
				const listed = await command("loadBranches", repo, { showRemoteBranches: true }, signal);
				signal.throwIfAborted();
				if (!listed.isRepo || !Array.isArray(listed.branches)) throw new Error("Git could not read branches for this repository.");
				branches = listed;
				if (branch && !branches.branches.includes(branch)) {
					branch = "";
					clearHistory();
					limit = PAGE_SIZE;
				}
				setBranches();
			}
			const local = Object.hasOwn(branches.upstreams ?? {}, branch) || branch === branches.head;
			const ref = local ? `refs/heads/${branch}` : `refs/remotes/${branch}`;
			const reply = await command("loadCommits", repo, {
				branches: branch ? [ref] : null, maxCommits: limit, commitOrdering: "topo",
				onlyFollowFirstParent: false, showStashes: false, showRemoteBranches: !branch || !local,
			}, signal);
			signal.throwIfAborted();
			if (!Array.isArray(reply.commits)) throw new Error("Git did not return commit history.");
			const loadedCommits = reply.commits.filter((commit) => FULL_HASH.test(commit.hash)).slice(0, limit);
			const commits = branchHistory(loadedCommits, branch, local ? "head" : "remote");
			const more = reply.moreCommitsAvailable === true;
			const offset = root.scrollTop;
			commitWheel.dismiss();
			history.replaceChildren(elt("h2", { className: "mg-kicker" }, "Commit history"), commits.length
				? renderHistory(commits, reply.head, more, openCommit, branches, { name: branch, type: local ? "head" : "remote" })
				: notice(branch ? "No commits for this branch in the loaded history." : "No commits in this repository."),
				...(more ? [limit < MAX_COMMITS ? moreButton : notice(`Mobile can load up to ${MAX_COMMITS} commits. Open Classic for more history.`)] : []));
			root.scrollTop = offset;
			page = { more, limit };
			needsRefresh = false;
			moreButton.disabled = false;
		}, () => loadGraph(limit));
	}

	function clearHistory() {
		dismissWheels();
		actionStatus.textContent = "";
		page = null;
		history.replaceChildren();
	}

	repoInput.onchange = () => {
		const next = repoInput.value;
		if (routeType !== "git" || next === repo || !init || !Object.hasOwn(init.repos, next)) return;
		repo = next;
		branch = "";
		branches = null;
		clearHistory();
		setBranches();
		writes.select(repo);
		if (showingChanges) writes.refresh();
		else loadGraph();
	};
	function selectBranch(next) {
		if (routeType !== "git" || !branches || next === branch || (next && !branches.branches.includes(next))) return;
		branch = next;
		branchInput.value = next;
		clearHistory();
		loadGraph();
	}
	branchInput.onchange = () => selectBranch(branchInput.value);

	async function commitFor(repo, hash, signal) {
		const repos = await repositories(signal);
		signal.throwIfAborted();
		if (!Object.hasOwn(repos, repo)) throw new Error("This repository is no longer available in this workspace.");
		const reply = await command("commitDetails", repo, { commitHash: hash, includeRefs: true }, signal);
		signal.throwIfAborted();
		const detail = reply.commitDetails;
		if (!FULL_HASH.test(detail?.hash) || !detail.hash.toLowerCase().startsWith(hash) || !Array.isArray(detail.fileChanges)) {
			throw new Error("This commit is no longer available.");
		}
		return detail;
	}

	function openDetail({ repo, hash: rawHash, change }, type) {
		const hash = rawHash?.toLowerCase();
		const key = routeKey;
		const cached = () => lastCommit?.repo === repo && lastCommit.hash === hash ? lastCommit : null;
		if (type === "diff" && lastDiff?.key === key) {
			root.replaceChildren(lastDiff.panel);
			return;
		}
		if (type === "commit" && cached()?.panel) {
			root.replaceChildren(cached().panel);
			return;
		}
		const panel = screen("Source control", type === "commit" ? "Commit" : "File diff");
		const status = elt("div", { className: "mg-progress", role: "status" });
		panel.append(status);
		root.replaceChildren(panel);
		if (!ROUTE_HASH.test(hash)) {
			status.append(notice("This commit is no longer available."));
			return;
		}
		const load = () => void run(status, type === "commit" ? "Loading commit…" : "Loading file diff…", async (signal) => {
			const detail = cached()?.detail ?? await commitFor(repo, hash, signal);
			signal.throwIfAborted();
			const name = repoLabel(repo, init.repos[repo]);
			const commitPanel = cached()?.panel ?? renderCommit(detail, name, (change) => navigate({ kind: "diff", repo, hash, change }));
			lastCommit = { repo, hash, detail, panel: commitPanel };
			if (type === "commit") {
				root.replaceChildren(commitPanel);
				return;
			}
			// A fragment selects an entry, never a path or change type to pass directly to Git.
			const index = Number(change);
			const file = String(index) === change && Number.isSafeInteger(index) && index >= 0 ? detail.fileChanges[index] : null;
			if (!file || !pathOf(file) || !Object.hasOwn(FILE_TYPES, file.type) || file.untracked) {
				panel.append(notice("This file change has no recorded diff in this commit."));
				return;
			}
			const reply = await command("viewDiff", repo, { commitHash: detail.hash, oldFilePath: diffPath(file.oldFilePath),
				newFilePath: diffPath(file.newFilePath), type: file.type }, signal);
			signal.throwIfAborted();
			const view = reply.view;
			if (view?.kind !== "diff" || typeof view.content !== "string") throw new Error("Git did not return a diff for this file.");
			const diff = screen("Git / File diff", pathOf(file), `${name} · ${short(hash)}`);
			renderDiff(diff, view);
			lastDiff = { key, panel: diff };
			root.replaceChildren(diff);
		}, load);
		load();
	}

	return {
		update(route, board) {
			if (destroyed) return;
			const fresh = board?.status === "fresh";
			if (connected !== fresh) {
				connected = fresh;
				newBranch.disabled = !fresh;
				writes.update();
			}
			if (board?.status === "signed-out") writes.clearDrafts();
			const type = route?.kind;
			const key = board?.status === "signed-out" || board?.status === "unavailable" ? ""
				: type === "git" ? "git" : type === "commit" || type === "diff" ? JSON.stringify([type, route.repo, route.hash, route.change]) : "";
			if (routeKey === key) return;
			dismissWheels();
			writes.dismiss();
			actionStatus.textContent = "";
			stopRead();
			routeKey = key;
			routeType = key ? type : "";
			if (!key) {
				// Keep the rendered graph for scroll restoration, but revalidate on the next visit.
				init = branches = lastCommit = lastDiff = null;
				needsRefresh = true;
				root.replaceChildren();
			} else if (type === "git") {
				root.replaceChildren(graph);
				if (showingChanges && repo) writes.refresh();
				else if (needsRefresh || !page) loadGraph();
				else {
					moreButton.disabled = false;
					progress.replaceChildren();
				}
			} else openDetail(route, type);
		},
		destroy() {
			destroyed = true;
			branchWheel.destroy();
			commitWheel.destroy();
			writes.destroy();
			stopRead();
			repoInput.onchange = branchInput.onchange = null;
			lastCommit = lastDiff = null;
			history.replaceChildren();
			progress.replaceChildren();
			root.replaceChildren();
		},
	};
}
