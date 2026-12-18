import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

type ThemeState = { preference: string; resolved: string };

const {
	LEGACY_MOBILE_KEY,
	THEME_KEY,
	THEME_PREFERENCES,
	applyDocumentTheme,
	cycleTheme,
	readThemePreference,
	resolveTheme,
	watchTheme,
	writeThemePreference,
} = (await import(new URL("../public/client/theme.js", import.meta.url).href)) as {
	LEGACY_MOBILE_KEY: string;
	THEME_KEY: string;
	THEME_PREFERENCES: string[];
	applyDocumentTheme: (doc?: unknown, pref?: string) => ThemeState;
	cycleTheme: (pref?: string) => string;
	readThemePreference: () => string;
	resolveTheme: (pref?: string) => string;
	watchTheme: (listener: (state: ThemeState) => void, opts?: { targetDoc?: unknown }) => () => void;
	writeThemePreference: (pref: string) => boolean;
};

const g = globalThis as Record<string, unknown>;
const origLocalStorage = g.localStorage;
const origMatchMedia = g.matchMedia;
const origDocument = g.document;
const origDispatch = g.dispatchEvent;
const origAddListener = g.addEventListener;
const origRemoveListener = g.removeEventListener;

afterEach(() => {
	g.localStorage = origLocalStorage;
	g.matchMedia = origMatchMedia;
	g.document = origDocument;
	g.dispatchEvent = origDispatch;
	g.addEventListener = origAddListener;
	g.removeEventListener = origRemoveListener;
});

function installEnv({ prefersDark = true, stored = {} } = {}) {
	const map = new Map<string, string>(Object.entries(stored));
	const listeners = new Map<string, Set<(ev: unknown) => void>>();
	const mediaListeners = new Set<() => void>();
	let dark = prefersDark;

	g.localStorage = {
		get length() { return map.size; },
		clear: () => map.clear(),
		getItem: (key: string) => map.get(key) ?? null,
		key: (i: number) => [...map.keys()][i] ?? null,
		removeItem: (key: string) => { map.delete(key); },
		setItem: (key: string, val: string) => { map.set(key, String(val)); },
	};

	g.matchMedia = (query: string) => ({
		get matches() { return query.includes("dark") ? dark : !dark; },
		media: query,
		onchange: null,
		addEventListener: (_type: string, fn: () => void) => mediaListeners.add(fn),
		removeEventListener: (_type: string, fn: () => void) => mediaListeners.delete(fn),
		addListener: (fn: () => void) => mediaListeners.add(fn),
		removeListener: (fn: () => void) => mediaListeners.delete(fn),
		dispatchEvent: () => true,
	});

	const frameDoc = {
		documentElement: { dataset: {} as Record<string, string>, style: { colorScheme: "" } },
		querySelectorAll: () => [],
	};
	const rootDoc = {
		documentElement: { dataset: {} as Record<string, string>, style: { colorScheme: "" } },
		querySelectorAll: (sel: string) => (sel === "iframe" ? [{ contentDocument: frameDoc }] : []),
	};
	g.document = rootDoc;

	g.addEventListener = (type: string, fn: (ev: unknown) => void) => {
		if (!listeners.has(type)) listeners.set(type, new Set());
		listeners.get(type)!.add(fn);
	};
	g.removeEventListener = (type: string, fn: (ev: unknown) => void) => {
		listeners.get(type)?.delete(fn);
	};
	g.dispatchEvent = (event: { type: string }) => {
		for (const fn of listeners.get(event.type) ?? []) {
			if (typeof fn === "function") fn(event);
		}
		return true;
	};

	return {
		map,
		rootDoc,
		frameDoc,
		flipSystem(nextDark: boolean) {
			dark = nextDark;
			for (const fn of mediaListeners) fn();
		},
	};
}

test("readThemePreference defaults to system and falls back to legacy mobile key", () => {
	installEnv();
	assert.equal(readThemePreference(), "system");
	assert.deepEqual(THEME_PREFERENCES, ["system", "dark", "light"]);

	installEnv({ stored: { [LEGACY_MOBILE_KEY]: "light" } });
	assert.equal(readThemePreference(), "light");
	assert.equal(resolveTheme(), "light");
});

test("writeThemePreference writes both storage keys, updates document & iframe theme, and notifies watchers", () => {
	const env = installEnv({ prefersDark: true });
	const seen: Array<{ preference: string; resolved: string }> = [];
	const unwatch = watchTheme((state) => seen.push(state), { targetDoc: env.rootDoc });

	assert.deepEqual(seen, [{ preference: "system", resolved: "dark" }]);
	assert.equal(env.rootDoc.documentElement.dataset.theme, "dark");
	assert.equal(env.frameDoc.documentElement.dataset.theme, "dark");

	assert.equal(writeThemePreference("light"), true);
	assert.equal(env.map.get(THEME_KEY), "light");
	assert.equal(env.map.get(LEGACY_MOBILE_KEY), "light");
	assert.equal(env.rootDoc.documentElement.dataset.theme, "light");
	assert.equal(env.rootDoc.documentElement.style.colorScheme, "light");
	assert.equal(env.frameDoc.documentElement.dataset.theme, "light");
	assert.deepEqual(seen[seen.length - 1], { preference: "light", resolved: "light" });

	// Writing invalid preference fails safely.
	assert.equal(writeThemePreference("sepia"), false);
	unwatch();
});

test("cycleTheme flips away from current OS scheme on first click and watches system change", () => {
	const env = installEnv({ prefersDark: true });
	assert.equal(cycleTheme("system"), "light");
	assert.equal(cycleTheme("light"), "dark");
	assert.equal(cycleTheme("dark"), "system");

	const seen: string[] = [];
	const unwatch = watchTheme(({ resolved }) => seen.push(resolved), { targetDoc: env.rootDoc });
	assert.deepEqual(seen, ["dark"]);

	env.flipSystem(false);
	assert.deepEqual(seen, ["dark", "light"]);
	assert.equal(cycleTheme("system"), "dark");
	assert.equal(applyDocumentTheme(env.rootDoc, "system").resolved, "light");
	unwatch();
});
