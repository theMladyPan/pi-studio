export const uiScaleOptions = Object.freeze(["50", "66", "75", "100", "125", "150", "200"]);
const keys = {
  desktop: "pi-studio.desktop-board.ui-scale",
  mobile: "pi-studio.mobile-board.ui-scale",
};
const changed = "studio-ui-scale-preference";

export function readUiScale(surface) {
  try {
    const value = localStorage.getItem(keys[surface]);
    if (uiScaleOptions.includes(value)) return value;
  } catch {}
  return "100";
}

export function writeUiScale(surface, value) {
  if (!Object.hasOwn(keys, surface) || !uiScaleOptions.includes(value)) return false;
  try { localStorage.setItem(keys[surface], value); }
  catch { return false; }
  window.dispatchEvent(new CustomEvent(changed, { detail: surface }));
  return true;
}

export function watchUiScale(surface, apply) {
  let previous;
  const sync = () => {
    const value = readUiScale(surface);
    if (value === previous) return;
    previous = value;
    apply(value);
  };
  window.addEventListener(changed, event => { if (event.detail === surface) sync(); });
  window.addEventListener("storage", event => {
    if (event.storageArea === localStorage && (event.key === keys[surface] || event.key === null)) sync();
  });
  window.addEventListener("pageshow", sync);
  sync();
}

export function addUiScaleOptions(select) {
  for (const value of uiScaleOptions) select.add(new Option(`${value}%`, value));
}
