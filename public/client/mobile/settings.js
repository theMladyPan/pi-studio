import { dictationLanguageField, readDictationLanguage, subscribeToDictationLanguage, writeDictationLanguage } from "../dictation-preference.js";

const scaleKey = "pi-studio.mobile-board.ui-scale";
const scaleOptions = ["50", "66", "75", "100", "125", "150", "200"];

function readUiScale() {
  try {
    const value = localStorage.getItem(scaleKey);
    if (scaleOptions.includes(value)) return value;
  } catch {}
  return "100";
}

function mountUiScale(root) {
  const section = document.createElement("section");
  section.className = "mobile-settings-section studio-panel";
  const heading = document.createElement("h2");
  heading.textContent = "Display";
  const label = document.createElement("label");
  label.htmlFor = "mobile-ui-scale";
  label.textContent = "UI Scale";
  const select = document.createElement("select");
  select.id = label.htmlFor;
  select.className = "studio-control";
  scaleOptions.forEach(value => select.add(new Option(`${value}%`, value)));
  const status = document.createElement("p");
  status.className = "mobile-settings-error";
  status.setAttribute("role", "status");
  status.textContent = "This browser could not save the choice.";
  status.hidden = true;
  section.append(heading, label, select, status);
  root.append(section);

  function apply() {
    select.value = readUiScale();
    const style = document.documentElement.style;
    const scale = String(Number(select.value) / 100);
    if (scale === style.getPropertyValue("--mobile-ui-scale")) return;
    style.setProperty("--mobile-ui-scale", scale);
    window.dispatchEvent(new Event("mobile-ui-scale-change"));
  }
  select.addEventListener("change", () => {
    if (!scaleOptions.includes(select.value)) return apply();
    try {
      localStorage.setItem(scaleKey, select.value);
      status.hidden = true;
    } catch { status.hidden = false; }
    apply();
  });
  window.addEventListener("storage", event => {
    if (event.storageArea === localStorage && (event.key === scaleKey || event.key === null)) apply();
  });
  window.addEventListener("pageshow", apply);
  apply();
}

export function mountMobileSettings({ root }) {
  const heading = document.createElement("h1");
  heading.textContent = "Settings";
  root.append(heading);
  mountUiScale(root);

  const field = dictationLanguageField;
  if (!field.mobile) return { update() {} };
  const audio = document.createElement("section");
  audio.className = "mobile-settings-section studio-panel";
  const title = document.createElement("h2");
  title.textContent = "Audio";
  const label = document.createElement("label");
  label.textContent = field.label;
  label.htmlFor = field.id;
  const select = document.createElement("select");
  select.id = field.id;
  select.className = "studio-control";
  field.options.forEach((value, i) => select.add(new Option(field.labels[i], value)));
  const help = document.createElement("p");
  help.id = `${field.id}-help`;
  help.textContent = field.help;
  select.setAttribute("aria-describedby", help.id);
  const error = document.createElement("p");
  error.className = "mobile-settings-error";
  error.setAttribute("role", "status");
  error.hidden = true;
  error.textContent = "This browser could not save the choice.";
  select.addEventListener("change", () => {
    error.hidden = writeDictationLanguage(select.value);
    if (!error.hidden) select.value = readDictationLanguage();
  });
  subscribeToDictationLanguage((value) => {
    if (select.value !== value) select.value = value;
    error.hidden = true;
  });
  audio.append(title, label, select, help, error);
  root.append(audio);

  let wasActive = false;
  return {
    update(active) {
      if (active && !wasActive) {
        select.value = readDictationLanguage();
        error.hidden = true;
      }
      wasActive = active;
    },
  };
}
