import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { dictationLanguageField, dictationLanguagesFor, readDictationLanguage, subscribeToDictationLanguage, writeDictationLanguage } from "../public/client/dictation-preference.js";

function memoryStore() {
	const entries = new Map<string, string>();
	return {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => void entries.set(key, value),
		removeItem: (key: string) => void entries.delete(key),
	};
}

test("the dictation language field names auto, Slovak, English and both, for mobile too", () => {
	assert.deepEqual(dictationLanguageField, {
		id: "dictationLanguage",
		label: "dictation language",
		type: "select",
		value: "auto",
		nativeSelect: true,
		mobile: true,
		browserLocal: true,
		options: ["auto", "sk", "en", "sk-en"],
		labels: ["Auto", "Slovak (SK)", "English (EN)", "Slovak + English (SK+EN)"],
		help: "this browser only · applies to the next dictation attempt · auto leaves detection to the provider",
	});
});

test("the preference reads back what was written and defaults to auto", (t) => {
	const store = memoryStore();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
	t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));

	assert.equal(readDictationLanguage(), "auto");
	assert.equal(writeDictationLanguage("sk"), true);
	assert.equal(readDictationLanguage(), "sk");
	assert.equal(writeDictationLanguage("en"), true);
	assert.equal(readDictationLanguage(), "en");
	assert.equal(writeDictationLanguage("sk-en"), true);
	assert.equal(readDictationLanguage(), "sk-en");
	assert.equal(writeDictationLanguage("auto"), true);
	assert.equal(readDictationLanguage(), "auto");
});

test("an invalid write is refused and leaves the stored choice alone", (t) => {
	const store = memoryStore();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
	t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));

	assert.equal(writeDictationLanguage("sk"), true);
	for (const bad of ["fr", "SK", "", "sk,en", "auto ", 42, null, undefined]) {
		assert.equal(writeDictationLanguage(bad), false, JSON.stringify(bad));
		assert.equal(readDictationLanguage(), "sk");
	}
});

test("a stored value outside the allowlist reads as auto", (t) => {
	const store = memoryStore();
	store.setItem("pi-studio.dictation.language.v1", "de");
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
	t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
	assert.equal(readDictationLanguage(), "auto");
});

test("without a store the preference reads auto and refuses writes", (t) => {
	t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
	Reflect.deleteProperty(globalThis, "localStorage");
	assert.equal(readDictationLanguage(), "auto");
	assert.equal(writeDictationLanguage("sk"), false);
});

test("each choice names its provider languages, auto naming none", () => {
	assert.deepEqual(dictationLanguagesFor("auto"), []);
	assert.deepEqual(dictationLanguagesFor("sk"), ["sk"]);
	assert.deepEqual(dictationLanguagesFor("en"), ["en"]);
	assert.deepEqual(dictationLanguagesFor("sk-en"), ["sk", "en"]);
	assert.deepEqual(dictationLanguagesFor("fr"), []);
	const first = dictationLanguagesFor("sk-en");
	first.push("de");
	assert.deepEqual(dictationLanguagesFor("sk-en"), ["sk", "en"], "callers get a fresh list");
});

test("a subscription follows other tabs on storage and stops when unsubscribed", (t) => {
	const store = memoryStore();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
	const listeners = new Map<string, Set<(event: { key: string | null }) => void>>();
	Object.defineProperty(globalThis, "addEventListener", {
		configurable: true,
		value: (type: string, listener: (event: { key: string | null }) => void) => {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
		},
	});
	Object.defineProperty(globalThis, "removeEventListener", {
		configurable: true,
		value: (type: string, listener: (event: { key: string | null }) => void) => {
			listeners.get(type)?.delete(listener);
		},
	});
	t.after(() => {
		Reflect.deleteProperty(globalThis, "localStorage");
		Reflect.deleteProperty(globalThis, "addEventListener");
		Reflect.deleteProperty(globalThis, "removeEventListener");
	});
	const seen: string[] = [];
	const stop = subscribeToDictationLanguage((value: string) => seen.push(value));
	const fire = (key: string | null) => {
		for (const listener of listeners.get("storage") ?? []) listener({ key });
	};
	store.setItem("pi-studio.dictation.language.v1", "sk");
	fire("pi-studio.dictation.language.v1");
	assert.deepEqual(seen, ["sk"]);
	fire("pi-studio.other");
	assert.deepEqual(seen, ["sk"], "other keys do not follow");
	store.setItem("pi-studio.dictation.language.v1", "de");
	fire("pi-studio.dictation.language.v1");
	assert.deepEqual(seen, ["sk", "auto"], "an invalid stored value reads as auto");
	stop();
	store.setItem("pi-studio.dictation.language.v1", "en");
	fire("pi-studio.dictation.language.v1");
	assert.deepEqual(seen, ["sk", "auto"], "unsubscribed does not follow");
});
