/**
 * The browser-local dictation language preference, shared by every surface that
 * draws it: the desktop Crossroads audio group and the mobile settings screen.
 *
 * The value lives in `localStorage` for this origin only, so the phone and the
 * desktop tab a human opens at the same address hold the same choice, and the
 * daemon never sees it as a setting. One read per dictation attempt turns it
 * into the provider's language list: `auto` omits the list entirely and leaves
 * detection to the provider, the others name the languages to listen for.
 */

/** One origin, one preference: mobile and desktop at the same address share this key. */
const STORAGE_KEY = "pi-studio.dictation.language.v1";

/** Every choice the preference offers, with the provider languages it names. */
const PREFERENCES = [
	{ value: "auto", label: "Auto", languages: [] },
	{ value: "sk", label: "Slovak (SK)", languages: ["sk"] },
	{ value: "en", label: "English (EN)", languages: ["en"] },
	{ value: "sk-en", label: "Slovak + English (SK+EN)", languages: ["sk", "en"] },
];

const VALUES = new Set(PREFERENCES.map((entry) => entry.value));

/**
 * The settings-tree field for this preference. `mobile: true` is the marker the
 * mobile renderer reads to show it; `browserLocal: true` is the marker the
 * desktop tree reads to keep the change in the browser instead of posting it to
 * the daemon. `value` is the default until a surface reads the stored choice.
 */
export const dictationLanguageField = {
	id: "dictationLanguage",
	label: "dictation language",
	type: "select",
	value: "auto",
	nativeSelect: true,
	mobile: true,
	browserLocal: true,
	options: PREFERENCES.map((entry) => entry.value),
	labels: PREFERENCES.map((entry) => entry.label),
	help: "this browser only · applies to the next dictation attempt · auto leaves detection to the provider",
};

/** The stored choice, or `auto` when nothing valid is stored. */
export function readDictationLanguage() {
	try {
		const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
		return VALUES.has(saved) ? saved : "auto";
	} catch {
		return "auto";
	}
}

/**
 * Store a choice and say whether it landed. An unknown value is refused
 * without touching the stored one, so a bad write can never move the preference.
 */
export function writeDictationLanguage(value) {
	if (!VALUES.has(value)) return false;
	try {
		if (!globalThis.localStorage) return false;
		globalThis.localStorage.setItem(STORAGE_KEY, value);
		return true;
	} catch {
		return false;
	}
}

/** The provider language list a choice names; empty for auto, fresh for every caller. */
export function dictationLanguagesFor(value) {
	return [...(PREFERENCES.find((entry) => entry.value === value)?.languages ?? [])];
}

/**
 * Follow choices written by other tabs at the same origin. `storage` reaches
 * every open tab but not the writer, so a surface that is already open can
 * repaint without a reload. The returned function stops the follow.
 */
export function subscribeToDictationLanguage(listener) {
	if (typeof listener !== "function") return () => {};
	const follow = (event) => {
		if (event?.key !== null && event?.key !== STORAGE_KEY) return;
		listener(readDictationLanguage());
	};
	try {
		globalThis.addEventListener?.("storage", follow);
		if (typeof globalThis.addEventListener !== "function") return () => {};
	} catch {
		return () => {};
	}
	return () => {
		try {
			globalThis.removeEventListener?.("storage", follow);
		} catch {}
	};
}
