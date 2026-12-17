import { copyText } from "../clipboard.js";
import { createHarnessTabs, formatModelPayload, formatQuotaSummary, harnessLabel, modelsUrl, thinkingLabel, usageUrl } from "../model-picker.js";
import { mountItemWheel } from "./item-wheel.js";

const TOOLS = [
	["model", "Model", '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3m-8-4h4v4h-4z"/>'],
	["context", "Context", '<path d="M4 20V4m0 16h16M8 16v-4m4 4V8m4 8V5"/>'],
	["mode", "Mode", '<path d="M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>'],
	["attach", "Attach files", '<path d="m9 13 6-6a2 2 0 0 1 3 3l-8 8a4 4 0 0 1-6-6l8-8"/>'],
	["activity", "Activity", '<path d="M3 12h5l2-6 4 12 2-6h5"/>'],
	["files", "Files", '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'],
	["git", "Git", '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10c0-7 12-3 12-9"/>'],
];
const MODES = [
	["agent", "Agent", "Work directly in this thread"],
	["plan", "Plan", "Plan an approach and run small checks"],
	["boss", "Boss", "Delegate work to child threads"],
	["discuss", "Discuss", "Read, check and discuss the work"],
];
const THREAD_TOOLS = new Set(["model", "context", "mode", "attach"]);
const MODEL_PAGE = 40;
const FILE_PAGE = 60;
const ACTIVITY_LIMIT = 40;
const numbers = new Intl.NumberFormat();
const times = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function node(tag, name, text) {
	const el = document.createElement(tag);
	if (name) el.className = `mobile-quick-${name}`;
	if (text !== undefined) el.textContent = text;
	return el;
}

function button(text, name, click) {
	const el = node("button", name, text);
	el.type = "button";
	el.addEventListener("click", click);
	return el;
}

function row(title, detail, click) {
	const el = button("", "row", click);
	el.append(node("strong", "row-title", title));
	if (detail) el.append(node("span", "muted", detail));
	return el;
}

function text(el, value) {
	if (el.textContent !== value) el.textContent = value;
}

function threadName(thread) {
	return thread?.title?.trim() || (thread ? `Untitled thread · ${thread.id.slice(0, 8)}` : "Thread unavailable");
}

function modelName(card) {
	return card?.provider && card.model ? `${card.provider}/${card.model}` : "";
}

function modeName(card) {
	return MODES.find(([id]) => id === card?.mode)?.[0] ?? "agent";
}

const harnessOf = (card) => card?.harness ?? "pi";
const modelKey = (card) => modelName(card) ? `${harnessOf(card)}:${modelName(card)}` : "";

export function mountQuick({ launcher, wheel, sheet, inertRoots, workspace, request, navigate, pickAttachments }) {
	const compacting = new Set();
	const listeners = new AbortController();
	const { signal } = listeners;
	const inert = new Map();
	const writes = new Map();
	let route;
	let board;
	let panel;
	let gesture;
	let layout;
	let armed = -1;
	let backdropPress = false;
	let fileRowId = 0;

	launcher.classList.add("mobile-quick-launcher");
	launcher.setAttribute("aria-controls", wheel.id);
	launcher.setAttribute("aria-expanded", "false");
	wheel.classList.add("mobile-quick-wheel");
	wheel.hidden = true;
	sheet.classList.add("mobile-quick-sheet");
	const guide = node("div", "guide");
	const guideTitle = node("strong", "guide-title", "Quick tools");
	guide.append(guideTitle, node("span", "guide-hint", "Slide and release, or tap a tool."));
	const tools = TOOLS.map(([id, label, shape]) => {
		const el = button("", "tool", () => { if (!wheel.hidden && !gesture && !el.hidden) openTool(tool); });
		el.dataset.tool = id;
		const icon = `<svg viewBox="0 0 24 24" aria-hidden="true">${shape}</svg>`;
		el.innerHTML = icon + label;
		const tool = { id, label, el, icon };
		return tool;
	});
	wheel.replaceChildren(guide, ...tools.map(({ el }) => el));
	const git = tools.find(({ id }) => id === "git");

	function liveThread() {
		if ((route?.kind !== "thread" && route?.kind !== "card") || board.status === "signed-out" || board.status === "unavailable") return;
		const card = threadFor(route.id);
		if (route.kind === "card" && !card?.answersWith) return;
		if (card && card.status !== "stopped" && card.status !== "dead") return card;
	}

	function setArmed(index) {
		if (armed === index) return;
		layout.targets[armed]?.el.classList.remove("is-target");
		layout.targets[index]?.el.classList.add("is-target");
		armed = index;
		text(guideTitle, layout.targets[index]?.label ?? "Quick tools");
	}

	function placeWheel() {
		const trigger = launcher.getBoundingClientRect();
		const bounds = wheel.getBoundingClientRect();
		const zoom = Number(getComputedStyle(wheel).getPropertyValue("--mobile-ui-scale")) || 1;
		const x = (trigger.left + trigger.width / 2 - bounds.left) / zoom;
		const y = (trigger.top + trigger.height / 2 - bounds.top) / zoom;
		const radius = Math.max(0, Math.min(126, x - 30, bounds.width / zoom - x - 30, y - 34));
		const targets = tools.filter(({ el }) => !el.hidden);
		const sector = Math.PI / targets.length;
		const compact = zoom > 1 && (y < 160 || 2 * radius * Math.sin(sector / 2) < 56);
		wheel.classList.toggle("is-compact", compact);
		layout = { x, y, radius, bounds, targets, sector, zoom, compact };
		wheel.style.setProperty("--quick-x", `${x}px`);
		wheel.style.setProperty("--quick-y", `${y}px`);
		wheel.style.setProperty("--quick-radius", `${radius}px`);
		targets.forEach(({ el }, index) => {
			const angle = -Math.PI + (index + 0.5) * sector;
			el.style.left = `${x + Math.cos(angle) * radius}px`;
			el.style.top = `${y + Math.sin(angle) * radius}px`;
		});
	}

	function blockBackground(root) {
		if (root === launcher || root === wheel) return;
		// The shell may hand us the whole tab bar; keep the launcher available for capture and focus.
		if (root.contains(launcher) || root.contains(wheel)) {
			for (const child of root.children) blockBackground(child);
		} else if (!inert.has(root)) {
			inert.set(root, root.inert);
			root.inert = true;
		}
	}

	function showWheel() {
		const thread = liveThread();
		for (const { id, el } of tools) el.hidden = id === "git" ? route?.kind === "git" : THREAD_TOOLS.has(id) && (!thread || (route.kind === "card" && (id === "mode" || id === "attach")));
		const gitLabel = route?.kind === "commit" || route?.kind === "diff" ? "Git graph" : "Git";
		if (git.label !== gitLabel) {
			git.label = gitLabel;
			git.el.innerHTML = git.icon + gitLabel;
		}
		for (const root of inertRoots) blockBackground(root);
		wheel.hidden = false;
		launcher.setAttribute("aria-expanded", "true");
		placeWheel();
	}

	function hideWheel() {
		if (wheel.hidden) return false;
		const pointer = gesture?.pointer;
		setArmed(-1);
		gesture = layout = undefined;
		if (pointer !== undefined && launcher.hasPointerCapture(pointer)) launcher.releasePointerCapture(pointer);
		wheel.hidden = true;
		launcher.setAttribute("aria-expanded", "false");
		for (const [root, previous] of inert) root.inert = previous;
		inert.clear();
		return true;
	}

	function point(event) {
		const { x, y, radius, bounds, sector, zoom, compact, targets } = layout;
		if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 24 * zoom) gesture.moved = true;
		if (compact) {
			const hit = document.elementFromPoint(event.clientX, event.clientY);
			setArmed(gesture.moved ? targets.findIndex(({ el }) => el.contains(hit)) : -1);
			return;
		}
		const dx = (event.clientX - bounds.left) / zoom - x;
		const dy = (event.clientY - bounds.top) / zoom - y;
		const distance = Math.hypot(dx, dy);
		const inside = event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top;
		setArmed(gesture.moved && inside && dy < 0 && distance >= 32 && distance <= radius + 44
			? Math.floor((Math.atan2(dy, dx) + Math.PI) / sector) : -1);
	}

	function dismiss() {
		const wasOpen = hideWheel() || Boolean(panel);
		panel?.read?.abort();
		panel?.quotaRead?.abort();
		panel?.itemWheel?.destroy();
		panel = undefined;
		backdropPress = false;
		if (sheet.open) sheet.close();
		if (wasOpen) launcher.focus({ preventScroll: true });
	}

	function threadFor(threadId) {
		const card = board?.cards.get(threadId);
		return card?.type === "sticky" ? card : card?.answersWith ? {
			...card, ...card.answersWith, status: card.answersWith.running ? "sent" : "answered",
		} : undefined;
	}

	function writeBlock(p, thread) {
		if (!p.threadId) return "Open a thread to change its settings.";
		if (!thread) return "This thread is unavailable.";
		if (thread.status === "stopped" || thread.status === "dead") return "This thread has ended.";
		if (p.id === "mode" && thread.parentThread) return "A spawned thread takes a role instead of a mode.";
		if (board.status !== "fresh") return "Wait for a fresh board connection to change this thread.";
		return "";
	}

	function refresh() {
		if (!panel) return;
		const p = panel;
		const thread = threadFor(p.threadId);
		text(p.scope, p.id === "files" ? "Workspace · Read-only" : p.threadId ? `Thread · ${threadName(thread)}` : "Workspace");
		p.refresh?.(thread);
	}

	async function read(p, path, query, receive, channel = "read") {
		p[channel]?.abort();
		const controller = new AbortController();
		p[channel] = controller;
		const result = await request(path, { method: "GET", query, signal: controller.signal, mutation: false });
		if (panel !== p || controller.signal.aborted) return;
		p[channel] = undefined;
		receive(result);
	}

	function readQuota(p, quota, harness) {
		p.quotaRead?.abort();
		quota.hidden = harness !== "agy";
		if (quota.hidden) return;
		text(quota, "Loading agy quota…");
		void read(p, usageUrl({ harness }), undefined, (result) => {
			text(quota, result.outcome === "ok" ? formatQuotaSummary(result.data) || "No agy quota reported."
				: result.error || "Could not load agy quota.");
		}, "quotaRead");
	}

	function settingsPanel(p) {
		const model = p.id === "model";
		const key = `${p.id}/${p.threadId}`;
		const valueOf = model ? modelKey : modeName;
		const thinkingKey = `thinking/${p.threadId}`;
		const tabs = node("div");
		const quota = node("p", "quota");
		const thinking = node("div", "thinking");
		const effort = (thread) => thread?.thinking ?? "";
		let browsed;
		let tabState;
		let renderedEffort;
		let thinkingButtons = [];
		const current = node("p", "current");
		const notice = node("p", "muted");
		notice.setAttribute("role", "status");
		const list = node("div", "list");
		const filter = node("input", "filter");
		filter.type = "search";
		filter.placeholder = "Find a model";
		filter.setAttribute("aria-label", "Find a model");
		const catalogNote = node("p", "muted");
		const retry = button("Retry model list", "control", () => browse(browsed));
		const more = button("More models", "control", () => {
			limit += MODEL_PAGE;
			drawOptions();
			options[limit - MODEL_PAGE]?.el.focus({ preventScroll: true });
		});
		const review = button("Review and enable changes", "control", () => {
			writes.delete(key);
			if (model) writes.delete(thinkingKey);
			refresh();
		});
		let catalog;
		let options = [];
		let limit = MODEL_PAGE;
		filter.hidden = retry.hidden = more.hidden = review.hidden = true;
		if (model) p.body.append(tabs, filter, current, notice, review, quota, thinking, catalogNote, retry);
		else p.body.append(node("p", "muted", "Changes apply only to the open thread."), current, notice, review);
		p.body.append(list, more);

		function drawOptions() {
			const needle = filter.value.trim().toLowerCase();
			const matches = model && needle ? catalog.filter((option) => option.value.toLowerCase().includes(needle)) : catalog;
			options = matches.slice(0, limit).map((option) => ({
				...option,
				el: row(option.label, option.detail, () => save(option.body)),
			}));
			list.replaceChildren(...options.map(({ el }) => el));
			if (model) {
				more.hidden = matches.length <= limit;
				text(catalogNote, matches.length ? (p.catalogNote ?? "") : catalog.length ? "No matching models." : (p.catalogNote || "No models are available."));
			}
			refresh();
		}

		function browse(harness) {
			browsed = harness;
			limit = MODEL_PAGE;
			filter.value = "";
			catalog = options = [];
			list.replaceChildren();
			filter.hidden = more.hidden = retry.hidden = true;
			text(catalogNote, "Loading models…");
			readQuota(p, quota, harness);
			void read(p, modelsUrl({ harness, workspace, card: p.threadId }), undefined, (result) => {
				if (result.outcome !== "ok" || !Array.isArray(result.data?.models)) {
					text(catalogNote, result.error || "Could not load models.");
					retry.hidden = false;
					return;
				}
				p.catalogNote = result.data.trouble;
				catalog = result.data.models.map(({ provider, model, id, name, context }) => {
					const body = formatModelPayload({ harness, provider, model: model ?? id });
					return { value: modelKey(body), label: name ?? body.model, detail: context ? `${provider} · ${context} context` : provider, body };
				});
				filter.hidden = catalog.length === 0;
				drawOptions();
			});
			refresh();
		}

		function settingBlock(thread) {
			const held = writes.get(key);
			const thought = model && writes.get(thinkingKey);
			return writeBlock(p, thread) || held?.pending || held?.unknown || thought?.pending || thought?.unknown;
		}

		async function save(fields, isThinking = false) {
			const thread = threadFor(p.threadId);
			if (panel !== p || settingBlock(thread)) return;
			if (model && (isThinking ? browsed !== harnessOf(thread) || !thread.capabilities?.thinkingLevels?.includes(fields.level)
				: fields.harness !== browsed || (thread.harnessLocked && fields.harness !== harnessOf(thread)))) return;
			const readValue = isThinking ? effort : valueOf;
			const writeKey = isThinking ? thinkingKey : key;
			const held = writes.get(writeKey);
			const before = readValue(thread);
			const wanted = isThinking ? fields.level : model ? modelKey(fields) : fields.mode;
			if ((held?.confirmed && held.before === before ? held.confirmed : before) === wanted) return;
			const state = { pending: true, message: "" };
			const label = isThinking ? "Thinking effort" : p.label;
			writes.set(writeKey, state);
			const other = writes.get(isThinking ? key : thinkingKey);
			if (other) other.message = "";
			refresh();
			const result = await request(isThinking ? "/thinking" : `/${p.id}`, { method: "POST", mutation: true,
				body: { cardId: p.threadId, threadOnly: thread.type === "sticky", ...fields } });
			state.pending = false;
			if (result.outcome === "ok" && result.data?.card?.id === p.threadId) {
				state.before = before;
				state.confirmed = readValue(result.data.card.answersWith ?? result.data.card);
				state.message = result.data.pendingNextTurn ? `${label} applies on the next turn.` : `${label} updated.`;
			} else if (result.outcome === "unknown" || result.outcome === "ok") {
				state.unknown = true;
				state.message = `${label} change not confirmed. Review the current setting before trying again.`;
			} else state.message = result.error || `${label} change was not applied.`;
			// A later visit still sees a pending or uncertain write, but its callback never paints a different tool.
			if (panel?.id === p.id && panel.threadId === p.threadId) refresh();
		}

		function paintModelControls(thread) {
			const active = harnessOf(thread);
			const locked = Boolean(thread?.harnessLocked);
			const next = locked || !browsed ? active : browsed;
			const state = `${locked}:${next}`;
			if (tabState !== state) {
				tabState = state;
				tabs.replaceChildren(createHarnessTabs({ activeHarness: next, locked, onSelect: (harness) => {
						tabState = `${locked}:${harness}`;
						browse(harness);
					}, lockedReason: "Start a new thread to change harness." }));
			}
			if (thread && next !== browsed) browse(next);
			const thought = writes.get(thinkingKey);
			const actual = effort(thread);
			if (thought?.confirmed && thought.before !== actual) delete thought.confirmed;
			const levels = browsed === active ? thread?.capabilities?.thinkingLevels ?? [] : [];
			const levelKey = JSON.stringify(levels);
			if (levelKey !== renderedEffort) {
				renderedEffort = levelKey;
				thinkingButtons = levels.map((level) => [level, button(thinkingLabel(level), "control", () => save({ level }, true))]);
				thinking.replaceChildren(node("span", "muted", "Thinking effort"), ...thinkingButtons.map(([, el]) => el));
			}
			thinking.hidden = !levels.length;
			for (const [level, el] of thinkingButtons) {
				el.disabled = Boolean(settingBlock(thread));
				el.setAttribute("aria-pressed", String(level === (thought?.confirmed || actual)));
			}
		}

		p.refresh = (thread) => {
			if (model) paintModelControls(thread);
			const block = writeBlock(p, thread);
			const held = writes.get(key);
			const actual = valueOf(thread);
			if (held?.confirmed && (held.before !== actual || !thread)) delete held.confirmed;
			const selected = held?.confirmed || actual;
			const modeLabel = MODES.find(([id]) => id === selected)?.[1];
			const waiting = !model && thread?.status === "sent" && thread.modeAtRun && thread.modeAtRun !== selected;
			list.hidden = !thread || (!model && Boolean(thread.parentThread));
			text(current, !thread ? "" : model ? `Current model: ${harnessLabel(selected.split(":", 1)[0] || harnessOf(thread))} · ${selected.slice(selected.indexOf(":") + 1) || "Unassigned"}` : thread.parentThread
				? `Role: ${thread.role || "Spawned thread"}` : `Current mode: ${modeLabel}${waiting ? " · Applies on the next run" : ""}`);
			const thought = model && writes.get(thinkingKey);
			text(notice, held?.pending || thought?.pending ? "Saving…" : [held?.message, thought?.message, block].filter(Boolean).join(" "));
			review.hidden = !(held?.unknown || thought?.unknown) || Boolean(block);
			for (const { el, value } of options) {
				const pressed = String(Boolean(thread) && value === selected);
				const disabled = String(Boolean(settingBlock(thread)));
				if (el.getAttribute("aria-pressed") !== pressed) el.setAttribute("aria-pressed", pressed);
				if (el.getAttribute("aria-disabled") !== disabled) el.setAttribute("aria-disabled", disabled);
			}
		};
		filter.addEventListener("input", () => { limit = MODEL_PAGE; drawOptions(); });
		if (!model) {
			catalog = MODES.map(([mode, label, detail]) => ({ value: mode, label, detail, body: { mode } }));
			drawOptions();
		}
	}

	function contextPanel(p) {
		const figure = node("strong", "context-value");
		const meter = node("progress", "meter");
		meter.setAttribute("aria-label", "Context window used");
		const note = node("p", "muted");
		const quota = node("p", "quota");
		const feedback = node("p", "muted");
		feedback.setAttribute("role", "status");
		const blocked = (thread) => writeBlock(p, thread) || (!thread.capabilities?.compact ? "Compact is unavailable for this thread."
			: thread.status === "sent" ? "Compact is available when the thread is idle."
			: !thread.stats?.context && !thread.turns?.some((turn) => turn.status === "answered" || turn.status === "stopped")
				? "Run the thread before compacting its context." : "");
		const compact = button("Compact", "control", async () => {
			if (panel !== p || blocked(threadFor(p.threadId)) || compacting.has(p.threadId)) return;
			compacting.add(p.threadId);
			p.compactNotice = "Compacting…";
			refresh();
			let result;
			try {
				result = await request("/compact", { method: "POST", body: { cardId: p.threadId, threadOnly: threadFor(p.threadId).type === "sticky" } });
			} catch { /* A missing response does not prove compaction failed. */ }
			compacting.delete(p.threadId);
			const { threadId, tokensBefore, estimatedTokensAfter } = result?.data ?? {};
			p.compactNotice = result?.outcome === "ok" && threadId === (threadFor(p.threadId)?.answersWith?.thread ?? p.threadId)
				? Number.isFinite(tokensBefore) && Number.isFinite(estimatedTokensAfter)
					? `Compacted: ${numbers.format(tokensBefore)} → about ${numbers.format(estimatedTokensAfter)} tokens.` : "Context compacted."
				: result?.outcome === "rejected" ? result.error || "Compact was refused."
					: "Compaction not confirmed. Check context usage before trying again.";
			if (panel?.id === "context" && panel.threadId === p.threadId) {
				panel.compactNotice = p.compactNotice;
				refresh();
			}
		});
		p.body.append(figure, meter, note, quota, compact, feedback);
		let quotaHarness;
		p.refresh = (thread) => {
			const harness = thread?.capabilities?.quota ? harnessOf(thread) : "";
			if (quotaHarness !== harness) {
				quotaHarness = harness;
				readQuota(p, quota, harness);
			}
			compact.hidden = !thread?.capabilities?.compact;
			const reason = blocked(thread);
			const pending = compacting.has(p.threadId);
			compact.disabled = Boolean(reason || pending);
			text(compact, pending ? "Compacting…" : "Compact");
			text(feedback, pending ? "Summarizing older context for the model." : [p.compactNotice, reason].filter(Boolean).join(" "));
			feedback.hidden = !feedback.textContent;
			const { context, contextMax } = thread?.stats ?? {};
			const used = Number.isFinite(context) && context >= 0;
			const max = Number.isFinite(contextMax) && contextMax > 0;
			figure.hidden = !used;
			meter.hidden = !used || !max;
			text(figure, used ? `${numbers.format(context)}${max ? ` / ${numbers.format(contextMax)}` : ""} tokens` : "");
			if (used && max) {
				if (meter.max !== contextMax) meter.max = contextMax;
				const amount = Math.min(contextMax, context);
				if (meter.value !== amount || !meter.hasAttribute("value")) meter.value = amount;
			}
			text(note, used ? (max ? "Last reported context usage" : "Context window size unavailable.")
				: !p.threadId ? "Open a thread to see its context usage." : "Context usage is unavailable for this thread.");
		};
	}

	function activityPanel(p) {
		const list = node("ol", "activity");
		const note = node("p", "muted");
		p.body.append(note, list);
		let previous;
		p.refresh = () => {
			const rows = [...(board?.activity.values() ?? [])]
				.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, ACTIVITY_LIMIT)
				.map((row) => [row.label || row.tool || (row.kind === "reply" ? "Reply" : row.kind === "thinking" ? "Thinking" : "Activity"),
					[row.thread?.title, row.status, Number.isFinite(row.startedAt) ? times.format(row.startedAt) : ""].filter(Boolean).join(" · "),
					String(row.summary || row.target || (row.kind === "reply" ? row.text || "" : "")).slice(0, 180)]);
			text(note, rows.length ? (board.status === "fresh" ? "" : "Showing the latest activity available on this tab.") : "No activity to show.");
			const rendered = JSON.stringify(rows);
			if (previous === rendered) return;
			previous = rendered;
			list.replaceChildren(...rows.map(([title, detail, summary]) => {
				const li = node("li");
				li.append(node("strong", "row-title", title), node("span", "muted", detail));
				if (summary) li.append(node("span", "activity-detail", summary));
				return li;
			}));
		};
	}

	function filesPanel(p) {
		const pathLabel = node("p", "current");
		const note = node("p", "muted");
		const feedback = node("p", "feedback");
		feedback.setAttribute("role", "status");
		sheet.append(feedback);
		const list = node("div", "list");
		const entriesFor = new WeakMap();
		const notify = (message) => text(feedback, message instanceof Error ? message.message : String(message));
		const itemWheel = p.itemWheel = mountItemWheel({
			root: sheet,
			actionsFor(el) {
				const entry = entriesFor.get(el);
				return entry ? [
					{ label: entry.dir ? "Open folder" : "Preview", run: () => openEntry(entry) },
					{ label: "Copy relative path", async run() {
						await copyText(entry.path, { deniedMessage: "Could not copy the relative path.", fallbackContainer: sheet });
						notify("Relative path copied.");
					} },
				] : [];
			},
			notify,
		});
		const up = button("‹ Back to folder", "control", () => {
			openFolder(folders.pop());
			if (up.hidden) p.close.focus({ preventScroll: true });
		});
		const more = button("More files", "control", () => listFolder(cursor));
		const retry = button("Retry", "control", () => retryRead());
		const folders = [];
		let folder = "";
		let cursor;
		let retryRead;
		p.body.append(up, pathLabel, note, retry, list, more);

		function fileRow(entry) {
			const key = `${sheet.id}-file-${++fileRowId}`;
			const pair = node("div", "file-row");
			const primary = row(entry.name, entry.dir ? "Folder" : "Text preview", () => openEntry(entry));
			primary.dataset.itemWheel = key;
			entriesFor.set(primary, entry);
			const menu = node("button", "row-menu", "⋯");
			menu.type = "button";
			menu.dataset.wheelFor = key;
			menu.setAttribute("aria-label", `Actions for ${entry.name}`);
			pair.append(primary, menu);
			return pair;
		}

		function openEntry(entry) {
			folders.push(folder);
			if (entry.dir) openFolder(entry.path);
			else preview(entry.path);
			up.focus({ preventScroll: true });
		}

		function begin(path, again) {
			text(feedback, "");
			text(pathLabel, path || "Workspace files");
			text(note, "Loading…");
			up.hidden = folders.length === 0;
			more.hidden = retry.hidden = true;
			retryRead = again;
		}

		function failure(result, message) {
			text(note, result.error || message);
			retry.hidden = false;
		}

		function openFolder(path) {
			itemWheel.dismiss();
			folder = path;
			list.replaceChildren();
			listFolder();
		}

		function listFolder(after) {
			begin(folder, () => listFolder(after));
			void read(p, "/files", { path: folder, limit: FILE_PAGE, ...(after ? { after } : {}) }, (result) => {
				if (result.outcome !== "ok" || !Array.isArray(result.data?.entries)) return failure(result, "Could not list this folder.");
				const { entries, next, settingsWarnings } = result.data;
				text(note, entries.length || after ? (settingsWarnings ?? []).join(" ") : "This folder is empty.");
				list.append(...entries.map(fileRow));
				cursor = next;
				more.hidden = !cursor;
			});
		}

		function preview(path) {
			itemWheel.dismiss();
			list.replaceChildren();
			begin(path, () => preview(path));
			void read(p, "/files/read", { path }, (result) => {
				if (result.outcome !== "ok" || typeof result.data?.content !== "string") return failure(result, "Could not preview this file.");
				text(note, result.data.content ? "" : "This file is empty.");
				const content = node("pre", "preview", result.data.content);
				content.tabIndex = 0;
				list.replaceChildren(content);
			});
		}

		openFolder("");
	}

	function openTool({ id, label }) {
		hideWheel();
		if (id === "attach") {
			// The native picker needs the tap or slide-release activation in this same event.
			launcher.focus({ preventScroll: true });
			pickAttachments();
			return;
		}
		if (id === "git") {
			navigate({ kind: "git" });
			return;
		}
		const scope = node("p", "scope");
		const title = node("h2", "title", label);
		title.id = `${sheet.id}-title`;
		sheet.setAttribute("aria-labelledby", title.id);
		const close = button("×", "close", dismiss);
		close.setAttribute("aria-label", `Close ${label}`);
		const header = node("header", "header");
		const heading = node("div");
		heading.append(scope, title);
		header.append(heading, close);
		const body = node("div", "body");
		if (id === "files") {
			const scroll = node("div", "files-scroll");
			scroll.append(header, body);
			sheet.replaceChildren(scroll);
		} else sheet.replaceChildren(header, body);
		panel = { id, label, scope, body, close, threadId: THREAD_TOOLS.has(id) ? route.id : undefined };
		if (id === "model" || id === "mode") settingsPanel(panel);
		else if (id === "context") contextPanel(panel);
		else if (id === "activity") activityPanel(panel);
		else filesPanel(panel);
		refresh();
		sheet.showModal();
		sheet.scrollTop = 0;
		close.focus({ preventScroll: true });
	}

	launcher.addEventListener("pointerdown", (event) => {
		if (!event.isPrimary || event.button !== 0 || gesture) return;
		event.preventDefault();
		const wasOpen = !wheel.hidden;
		launcher.setPointerCapture(event.pointerId);
		gesture = { pointer: event.pointerId, x: event.clientX, y: event.clientY, wasOpen, moved: false };
		if (!wasOpen) showWheel();
	}, { signal });
	launcher.addEventListener("pointermove", (event) => { if (gesture?.pointer === event.pointerId) point(event); }, { signal });
	launcher.addEventListener("pointerup", (event) => {
		if (gesture?.pointer !== event.pointerId) return;
		point(event);
		const tap = !gesture.wasOpen && !gesture.moved;
		gesture = undefined;
		if (armed !== -1) openTool(layout.targets[armed]);
		else if (tap) layout.targets[0].el.focus({ preventScroll: true });
		else dismiss();
	}, { signal });
	for (const event of ["pointercancel", "lostpointercapture"]) {
		launcher.addEventListener(event, (event) => { if (gesture?.pointer === event.pointerId) dismiss(); }, { signal });
	}
	launcher.addEventListener("click", (event) => {
		if (event.detail !== 0) return;
		if (!wheel.hidden) dismiss();
		else {
			showWheel();
			layout.targets[0].el.focus({ preventScroll: true });
		}
	}, { signal });
	launcher.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
	wheel.addEventListener("click", (event) => { if (event.target === wheel && !gesture) dismiss(); }, { signal });
	function outsideSheet(event) {
		if (event.target !== sheet) return false;
		const { left, right, top, bottom } = sheet.getBoundingClientRect();
		return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
	}
	sheet.addEventListener("pointerdown", (event) => { backdropPress = outsideSheet(event); }, { signal });
	sheet.addEventListener("click", (event) => { if (backdropPress && outsideSheet(event)) dismiss(); backdropPress = false; }, { signal });
	sheet.addEventListener("cancel", (event) => { event.preventDefault(); dismiss(); }, { signal });
	sheet.addEventListener("close", () => { if (!sheet.open) dismiss(); }, { signal });
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !wheel.hidden) { event.preventDefault(); dismiss(); }
	}, { signal });
	document.addEventListener("visibilitychange", () => { if (document.hidden && !wheel.hidden) dismiss(); }, { signal });
	window.addEventListener("blur", () => { if (gesture) dismiss(); }, { signal });
	window.addEventListener("mobile-ui-scale-change", dismiss, { signal });
	window.addEventListener("resize", () => {
		if (gesture) dismiss();
		else if (!wheel.hidden) placeWheel();
	}, { signal });

	return {
		update(nextRoute, nextBoard) {
			const moved = nextRoute.kind !== route?.kind || nextRoute.id !== route?.id || nextRoute.repo !== route?.repo ||
				nextRoute.hash !== route?.hash || nextRoute.change !== route?.change;
			const hadThread = Boolean(liveThread());
			route = nextRoute;
			board = nextBoard;
			if (moved || board.status === "signed-out" || board.status === "unavailable" ||
				(hadThread !== Boolean(liveThread()) && (!wheel.hidden || panel?.threadId))) dismiss();
			refresh();
		},
		dismiss,
		destroy() {
			dismiss();
			listeners.abort();
			writes.clear();
			wheel.replaceChildren();
			sheet.replaceChildren();
		},
	};
}
