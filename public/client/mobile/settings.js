import { dictationLanguageField, readDictationLanguage, subscribeToDictationLanguage, writeDictationLanguage } from "../dictation-preference.js";

import { addUiScaleOptions, readUiScale, watchUiScale, writeUiScale } from "../ui-scale.js";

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
  addUiScaleOptions(select);
  const status = document.createElement("p");
  status.className = "mobile-settings-error";
  status.setAttribute("role", "status");
  status.textContent = "This browser could not save the choice.";
  status.hidden = true;
  section.append(heading, label, select, status);
  root.append(section);

  select.addEventListener("change", () => {
    status.hidden = writeUiScale("mobile", select.value);
    if (!status.hidden) select.value = readUiScale("mobile");
  });
  watchUiScale("mobile", value => {
    select.value = value;
    status.hidden = true;
    document.documentElement.style.setProperty("--mobile-ui-scale", String(Number(value) / 100));
    window.dispatchEvent(new Event("mobile-ui-scale-change"));
  });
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
