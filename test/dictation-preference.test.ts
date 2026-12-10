import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { dictationLanguageField, dictationLanguagesFor, readDictationLanguage, writeDictationLanguage } from "../public/client/dictation-preference.js";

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
