import { dictationLanguageField, readDictationLanguage, subscribeToDictationLanguage, writeDictationLanguage } from "../dictation-preference.js";

export function mountMobileSettings({ root }) {
  const heading = document.createElement("h1");
  heading.textContent = "Settings";
  root.append(heading);

  const field = dictationLanguageField;
  if (!field.mobile) return { update() {} };
  const audio = document.createElement("section");
  audio.className = "mobile-settings-audio studio-panel";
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
