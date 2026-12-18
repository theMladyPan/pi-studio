export const THEME_PREFERENCES = Object.freeze(["system", "dark", "light"]);
export const THEME_KEY = "pi-studio.theme";
export const LEGACY_MOBILE_KEY = "pi-studio.mobile-board.theme";
const CHANGED_EVENT = "studio-theme-preference";

function storageOf() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function systemPrefersDark() {
  try {
    if (typeof globalThis.matchMedia === "function") {
      return globalThis.matchMedia("(prefers-color-scheme: dark)").matches;
    }
  } catch {}
  return true;
}

export function readThemePreference() {
  const storage = storageOf();
  if (!storage) return "system";
  try {
    const primary = storage.getItem(THEME_KEY);
    if (THEME_PREFERENCES.includes(primary)) return primary;
    const legacy = storage.getItem(LEGACY_MOBILE_KEY);
    if (THEME_PREFERENCES.includes(legacy)) return legacy;
  } catch {}
  return "system";
}

export function resolveTheme(preference = readThemePreference()) {
  if (preference === "light" || preference === "dark") return preference;
  return systemPrefersDark() ? "dark" : "light";
}

export function cycleTheme(preference = readThemePreference()) {
  const choices = systemPrefersDark() ? ["system", "light", "dark"] : ["system", "dark", "light"];
  const index = choices.indexOf(preference);
  return choices[(index >= 0 ? index + 1 : 0) % choices.length];
}

export function themeLabel(preference = readThemePreference()) {
  const pref = THEME_PREFERENCES.includes(preference) ? preference : "system";
  return `Theme: ${pref[0].toUpperCase()}${pref.slice(1)}`;
}

export function themeShortText(preference = readThemePreference()) {
  if (preference === "light") return "light";
  if (preference === "dark") return "dark";
  return "auto";
}

export function themeGlyph(preference = readThemePreference()) {
  if (preference === "light") return "☀";
  if (preference === "dark") return "☾";
  return "◐";
}

export function applyDocumentTheme(targetDoc = globalThis.document, preference = readThemePreference()) {
  const pref = THEME_PREFERENCES.includes(preference) ? preference : "system";
  const resolved = resolveTheme(pref);
  if (targetDoc?.documentElement) {
    const root = targetDoc.documentElement;
    if (root.dataset) {
      root.dataset.theme = resolved;
      root.dataset.themePreference = pref;
    }
    if (root.style) {
      root.style.colorScheme = resolved;
    }
  }
  if (typeof targetDoc?.querySelectorAll === "function") {
    for (const frame of targetDoc.querySelectorAll("iframe")) {
      try {
        const frameDoc = frame.contentDocument;
        if (frameDoc?.documentElement) {
          applyDocumentTheme(frameDoc, pref);
        }
      } catch {}
    }
  }
  return { preference: pref, resolved };
}

export function writeThemePreference(preference) {
  if (!THEME_PREFERENCES.includes(preference)) return false;
  const storage = storageOf();
  if (storage) {
    try {
      storage.setItem(THEME_KEY, preference);
      storage.setItem(LEGACY_MOBILE_KEY, preference);
    } catch {
      return false;
    }
  }
  applyDocumentTheme(globalThis.document, preference);
  if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.CustomEvent === "function") {
    globalThis.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: preference }));
  }
  return true;
}

export function watchTheme(apply, { targetDoc = globalThis.document } = {}) {
  let previousKey = "";
  const sync = () => {
    const state = applyDocumentTheme(targetDoc, readThemePreference());
    const nextKey = `${state.preference}:${state.resolved}`;
    if (nextKey === previousKey) return;
    previousKey = nextKey;
    if (typeof apply === "function") apply(state);
  };
  const onPreferenceEvent = () => sync();
  const onStorage = (event) => {
    if (!event || (event.key !== THEME_KEY && event.key !== LEGACY_MOBILE_KEY && event.key !== null)) return;
    sync();
  };
  const onPageShow = () => sync();
  const addWin = typeof globalThis.addEventListener === "function" ? globalThis.addEventListener.bind(globalThis) : null;
  const remWin = typeof globalThis.removeEventListener === "function" ? globalThis.removeEventListener.bind(globalThis) : null;
  addWin?.(CHANGED_EVENT, onPreferenceEvent);
  addWin?.("storage", onStorage);
  addWin?.("pageshow", onPageShow);

  let media = null;
  try {
    if (typeof globalThis.matchMedia === "function") {
      media = globalThis.matchMedia("(prefers-color-scheme: dark)");
      if (typeof media.addEventListener === "function") media.addEventListener("change", sync);
      else if (typeof media.addListener === "function") media.addListener(sync);
    }
  } catch {}

  sync();

  return () => {
    remWin?.(CHANGED_EVENT, onPreferenceEvent);
    remWin?.("storage", onStorage);
    remWin?.("pageshow", onPageShow);
    if (media) {
      if (typeof media.removeEventListener === "function") media.removeEventListener("change", sync);
      else if (typeof media.removeListener === "function") media.removeListener(sync);
    }
  };
}

export function bindThemeButton(button, { showText = false, targetDoc = globalThis.document } = {}) {
  if (!button) return () => {};
  const paintButton = ({ preference, resolved }) => {
    const label = themeLabel(preference);
    button.title = label;
    button.setAttribute("aria-label", label);
    if (button.dataset) {
      button.dataset.preference = preference;
      button.dataset.resolved = resolved;
    }
    if (showText) {
      const iconEl = button.querySelector?.("[data-theme-icon]");
      const textEl = button.querySelector?.("[data-theme-text]");
      if (iconEl && textEl) {
        iconEl.textContent = themeGlyph(preference);
        textEl.textContent = themeShortText(preference);
      } else {
        button.textContent = `${themeGlyph(preference)} ${themeShortText(preference)}`;
      }
    }
  };
  const onClick = () => {
    writeThemePreference(cycleTheme());
  };
  button.addEventListener("click", onClick);
  const unwatch = watchTheme(paintButton, { targetDoc });
  return () => {
    button.removeEventListener("click", onClick);
    unwatch();
  };
}
