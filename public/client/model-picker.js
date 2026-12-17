/** The shared browser contract for browsing and assigning models. */
export const HARNESSES = Object.freeze(["pi", "agy"]);

export function harnessLabel(harness) {
	return harness === "pi" ? "Pi" : harness;
}

function pickerUrl(path, context, auth) {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(context)) {
		if (value !== undefined && value !== null && value !== "") params.set(key, value);
	}
	// Board callers can pass their existing query string; explicit picker context wins.
	for (const [key, value] of new URLSearchParams(auth)) {
		if (!params.has(key)) params.set(key, value);
	}
	return `${path}?${params}`;
}

export function modelsUrl({ harness, workspace, card, scope, auth }) {
	return pickerUrl("/models", { harness, workspace, card, scope }, auth);
}

/** Only agy exposes account quota. `fresh` bypasses the daemon's quota cache. */
export function usageUrl({ harness, fresh, auth }) {
	return pickerUrl("/usage", { harness, fresh: fresh ? "1" : undefined }, auth);
}

const resetTime = new Intl.DateTimeFormat(undefined, {
	month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

export function formatQuotaSummary(usage) {
	const parts = [];
	const groups = new Set();
	for (const { group, label, window, remainingPercent, resetsAt } of usage?.windows ?? []) {
		const percent = Number.isFinite(remainingPercent) ? `${Number(remainingPercent.toFixed(2))}%` : "";
		const reset = Date.parse(resetsAt);
		if (!percent && !Number.isFinite(reset)) continue;
		const name = label || window;
		const generic = name?.toLowerCase() === window?.toLowerCase();
		const heading = generic && group && !groups.has(group) ? `${group} ${name}` : name;
		groups.add(group);
		parts.push([
			heading?.replace(/^weekly$/i, "Weekly"), percent,
			Number.isFinite(reset) ? `(resets ${resetTime.format(reset)})` : "",
		].filter(Boolean).join(" "));
	}
	if (usage?.trouble) parts.push(usage.trouble);
	return parts.join(" · ");
}

/** Render the current browse choice. Only a different, enabled tab calls onSelect. */
export function createHarnessTabs({ allowedHarnesses = HARNESSES, activeHarness, locked = false, lockedReason, onSelect }) {
	const tabs = document.createElement("div");
	tabs.className = "harness-tabs";
	tabs.setAttribute("role", "group");
	tabs.setAttribute("aria-label", "Harness");
	const buttons = new Map();
	for (const harness of HARNESSES) {
		if (!allowedHarnesses.includes(harness)) continue;
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = harnessLabel(harness);
		button.setAttribute("aria-pressed", String(harness === activeHarness));
		button.disabled = locked && harness !== activeHarness;
		if (button.disabled) button.title = lockedReason || "This harness is locked.";
		button.addEventListener("click", () => {
			if (button.disabled || harness === activeHarness) return;
			activeHarness = harness;
			for (const [other, tab] of buttons) tab.setAttribute("aria-pressed", String(other === harness));
			onSelect(harness);
		});
		buttons.set(harness, button);
		tabs.append(button);
	}
	return tabs;
}

/** Parse the settings display value at its first slash; the daemon's model ID is opaque. */
export function parseModelValue(value) {
	const text = String(value ?? "");
	const at = text.indexOf("/");
	return at > 0 && at < text.length - 1 ? { provider: text.slice(0, at), model: text.slice(at + 1) } : null;
}

export function formatModelPayload({ harness, provider, model }) {
	return { harness, provider, model };
}

export function thinkingLabel(level) {
	return level === "xhigh" ? "Extra" : level;
}

async function pickerJson(url) {
	const response = await fetch(url);
	if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
	return response.json();
}

// The thread and helper fields can ask for Pi's list at the same time.
const pendingCatalogues = new Map();
function readCatalogue(url) {
	if (!pendingCatalogues.has(url)) {
		pendingCatalogues.set(url, pickerJson(url).finally(() => pendingCatalogues.delete(url)));
	}
	return pendingCatalogues.get(url);
}

/** An inline settings picker. onSave writes the assignment and reflects success in the field. */
export function createSettingsModelPicker(field, { onSave, workspace, auth }) {
	const allowedHarnesses = field.allowedHarnesses ?? ["pi"];
	const element = document.createElement("div");
	element.className = "settings-model-picker";
	const tabs = document.createElement("div");
	const select = document.createElement("select");
	select.className = "cfg-select";
	select.id = `field-${field.id}`;
	const trouble = document.createElement("div");
	trouble.className = "settings-model-note is-trouble";
	const quota = document.createElement("div");
	quota.className = "settings-model-note";
	let harness;
	let request = 0;
	let choices = [];
	let loading = false;
	let saving = false;

	function paint() {
		const current = harness === (field.harness ?? "pi") ? field.value : "";
		const offered = current && !choices.includes(current) ? [current, ...choices] : choices;
		const label = loading ? "reading models…" : choices.length ? field.placeholder || "choose a model" : "no models available";
		const placeholder = new Option(label, "");
		placeholder.disabled = true;
		select.replaceChildren(placeholder, ...offered.map(choice => new Option(choice, choice)));
		select.value = current || "";
		select.disabled = Boolean(field.disabled || loading || saving || !choices.length);
	}

	function browse(next) {
		harness = next;
		const revision = ++request;
		choices = [];
		loading = true;
		trouble.hidden = quota.hidden = true;
		paint();
		void readCatalogue(modelsUrl({ harness: next, workspace, auth })).then(catalogue => {
			if (revision !== request) return;
			const rows = catalogue.scoped?.length ? catalogue.scoped : catalogue.models ?? [];
			// Pi's catalogue uses `model`; the agy catalogue exposes the ACP `id`.
			choices = rows.map(row => `${row.provider}/${row.model ?? row.id}`);
			trouble.textContent = catalogue.trouble ?? "";
		}).catch(error => {
			if (revision === request) trouble.textContent = `Could not read ${harnessLabel(next)} models: ${error.message}`;
		}).finally(() => {
			if (revision !== request) return;
			trouble.hidden = !trouble.textContent;
			loading = false;
			paint();
		});
		if (next === "agy") {
			void pickerJson(usageUrl({ harness: next, auth })).then(usage => formatQuotaSummary(usage) || "No agy quota reported.")
				.catch(error => `Could not read agy quota: ${error.message}`).then(summary => {
					if (revision !== request) return;
					quota.textContent = summary;
					quota.hidden = false;
				});
		}
	}

	select.addEventListener("change", async () => {
		if (select.disabled || !choices.includes(select.value)) return;
		const model = parseModelValue(select.value);
		if (!model) return;
		saving = true;
		select.disabled = true;
		try {
			await onSave(formatModelPayload({ harness, ...model }));
		} finally {
			saving = false;
			paint();
		}
	});

	function reset() {
		const activeHarness = allowedHarnesses.includes(field.harness) ? field.harness : allowedHarnesses[0];
		if (!activeHarness) return;
		if (allowedHarnesses.length > 1) {
			tabs.replaceChildren(createHarnessTabs({ allowedHarnesses, activeHarness, locked: Boolean(field.disabled), onSelect: browse }));
		}
		browse(activeHarness);
	}

	if (allowedHarnesses.length > 1) element.append(tabs);
	element.append(select, trouble, quota);
	reset();
	return { element, reset };
}
