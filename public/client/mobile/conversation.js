import { copyText } from "../clipboard.js";
import { createDictation } from "../dictation.js";
import { htmlFrame } from "../html-card-frame.js";
import { mountCardStickers } from "../card-stickers.js";
import { renderMarkdown } from "../markdown.js";
import { formatQuotaSummary, harnessLabel, usageUrl } from "../model-picker.js";
import { createPlayback } from "./playback.js";
import { mountBoardCardActions } from "./card-actions.js";
import { mountItemWheel } from "./item-wheel.js";

const ROUTES = new Set(["threads", "cards", "new-thread", "thread", "card"]);
const STORAGE_PREFIX = "pi-studio.mobile.conversation.v1:";
const THREAD_SLOT = "thread:";
const SEND_UNKNOWN = "Send not confirmed. Check the conversation before sending again.";
const CREATE_UNKNOWN = "Creation not confirmed. Check Threads before creating another thread.";
const ANSWER_UNKNOWN = "Answer not confirmed. Check the question before answering again.";
const MAX_ATTACHMENTS = 10;
const MAX_COMMAND_CHIPS = 5;
const labelFor = (card) => harnessLabel(card?.answersWith?.harness ?? card?.harness ?? "pi");
const isThread = (card) => card?.type === "sticky";
const needsAnswer = (card) => card.type === "question" && card.status === "open";
const titleOf = (card) => card.title || (isThread(card) ? "Untitled thread" : "Untitled card");
const kindOf = (card) => ({ question: "Question", note: "Note", html: "HTML card" })[card.type] ?? "Card";
const turnsOf = (card) => Array.isArray(card.turns) ? card.turns : [];
const choicesOf = (card) => !card.multiple && !card.questions?.length && Array.isArray(card.options) &&
  card.options.length >= 2 && card.options.every((choice) => typeof choice === "string" && choice.trim()) ? card.options : [];
const threadState = (card) => ({ sent: "Running", stopped: "Ended", answered: "Done" })[card.status] ?? "Ready";

function boardThreadState(card, waits) {
  if (waits.length) return ["waiting", waits.every((target) => target.child) ? "Waiting on child" : "Waiting on thread", "Ⅱ"];
  if (card.status === "sent") return ["running", "Running", "●"];
  const last = turnsOf(card).at(-1);
  if (last?.status === "stopped") return last.error ? ["failed", "Failed", "!"] : ["stopped", "Stopped", "■"];
  if (card.status === "stopped") return ["stopped", "Stopped", "■"];
  if (card.status === "answered") return ["finished", "Finished", "✓"];
  return ["ready", "Ready", "○"];
}
const stamp = (card) => Math.max(card.updatedAt || card.at || 0, turnsOf(card).at(-1)?.at || 0);
const recentFirst = (a, b) => stamp(b) - stamp(a) || a.id.localeCompare(b.id);
const canMessage = (target) => target && target.status !== "stopped" && target.status !== "dead";
const isAttachment = (file) => typeof file?.path === "string" && file.path && typeof file.name === "string" && file.name;

// Like Classic, the message carries the paths the agent's tools can read.
function draftMessage(value = "", attachments = []) {
  if (!attachments.length) return value;
  return [value.trim(), `Files and folders:\n${attachments.map(({ path }) => path).join("\n")}`].filter(Boolean).join("\n\n");
}

function el(tag, cls, value) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (value) node.textContent = value;
  return node;
}

function text(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function button(label, action, cls = "mc-control") {
  const node = el("button", `${cls} studio-focus`, label);
  node.type = "button";
  if (action) node.addEventListener("click", action);
  return node;
}

function icon(path) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const shape = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

function mast(host, kicker, heading, description = "") {
  const node = el("header", "mc-mast");
  const label = el("p", "mc-kicker", kicker);
  const title = el("h1", "", heading);
  const sub = el("p", "mc-muted", description);
  node.append(label, title, sub);
  host.append(node);
  return { node, label, title, sub };
}

// Move or change only affected nodes. Snapshot replay must not remount editors or settled replies.
function keyed(host, records, create, paint) {
  const old = new Map(Array.from(host.children, (node) => [node.dataset.key, node]));
  let next = host.firstElementChild;
  for (const record of records) {
    const node = old.get(record.key) ?? create(record);
    node.dataset.key = record.key;
    if (node !== next) host.insertBefore(node, next);
    next = node.nextElementSibling;
    old.delete(record.key);
    paint(node, record);
  }
  for (const node of old.values()) node.remove();
}

function group() {
  const node = el("section", "mc-group");
  node.append(el("h2", "mc-kicker"), el("div", "mc-stack"));
  return node;
}

function rowFor(card, sub, warm = false) {
  return { key: card.id, kind: isThread(card) ? "thread" : "card", mark: isThread(card) ? "thread" : card.type,
    title: titleOf(card), sub, warm };
}

function replyParts(card) {
  const parts = [];
  const label = labelFor(card);
  turnsOf(card).forEach((turn, index) => {
    const key = `${index}:${turn.at ?? ""}`;
    const add = (suffix, speaker, body, listen = false, hint = "") => {
      if (body || hint) parts.push({ key: `${key}:${suffix}`, speaker, body: body || "", listen, hint });
    };
    const hint = turn.status === "queued" ? "Queued" : turn.status === "stopped" ? turn.error || "Stopped" : "";
    add("prompt", "You", turn.text || (turn.images?.length ? "Image sent. View it in Classic." : ""), false, hint);
    const settled = turn.status === "answered" && !turn.streaming && Boolean(turn.reply?.trim());
    const timeline = turn.timeline?.filter((entry) => entry?.text && (entry.kind === "assistant" || entry.kind === "steer"));
    if (timeline?.length) {
      const final = timeline.findLastIndex((entry) => entry.kind === "assistant" && !entry.interim);
      timeline.forEach((entry, at) => add(`timeline:${at}`, entry.kind === "steer" ? "You · steer" : entry.interim ? `${label} · progress` : label,
        entry.text, settled && at === final && entry.text === turn.reply));
      if (timeline[final]?.text !== turn.reply) add("reply", label, turn.reply, settled);
    } else {
      turn.steers?.forEach((entry, at) => add(`steer:${at}`, "You · steer", entry.text));
      turn.interim?.forEach((note, at) => add(`progress:${at}`, `${label} · progress`, note));
      add("reply", label, turn.reply, settled);
    }
  });
  return parts;
}

/** Mount the conversation surfaces. Board projection and route history belong to the shell. */
export function mountConversation({ root, workspace, request, navigate, classicHref }) {
  const storageKey = STORAGE_PREFIX + workspace;
  const paintedMarkdown = new WeakMap();
  const markdownOptions = {
    hostname: location.hostname,
    cardLink: key => ({ class: "xref", href: "#", "data-key": key, title: `Open ${key}` }),
    fileLink: path => ({
      href: `/files/raw?${new URLSearchParams({ workspace, path, download: "1" })}`,
      target: "_blank", rel: "noopener noreferrer", referrerpolicy: "no-referrer", title: "Download workspace file",
    }),
  };
  const slots = new Map();
  const writes = new Map();
  const uploads = new Map();
  let view = null;
  let board = null;
  const stickers = mountCardStickers({
    root,
    stickersFor: id => {
      const card = record(id);
      return card && (isThread(card) || card.type === "note") ? card.stickers ?? [] : null;
    },
    async save(cardId, sticker, enabled) {
      if (view?.stickerError) text(view.stickerError, "");
      const result = await request("/card/sticker", { method: "POST", body: { cardId, sticker, enabled } });
      if (result.outcome !== "ok") throw new Error(result.error || "Could not save the sticker.");
    },
    notify: message => { if (view?.stickerError) text(view.stickerError, message); },
  });

  function paintStickers(v, card) {
    if (!card || !(isThread(card) || card.type === "note")) return;
    if (!v.stickerError) {
      const strip = el("div", "card-stickers");
      v.stickerError = el("p", "card-sticker-error");
      v.head.node.append(strip, v.stickerError);
      stickers.bind(card.id, v.head.node, strip);
    }
    stickers.paint(v.head.node);
  }
  let sawSnapshot = false;
  let destroyed = false;
  let acceptedExit = false;
  let exitTimer;
  const expanded = { threads: new Map(), cards: new Map() };
  const expandedMapFor = (routeKind) => expanded[routeKind] ?? expanded.threads;
  let treeCounter = 0;
  try {
    for (const [key, value] of Object.entries(JSON.parse(sessionStorage.getItem(storageKey) || "{}"))) {
      if (!value || typeof value !== "object") continue;
      slots.set(key, {
        text: typeof value.text === "string" ? value.text : "",
        title: typeof value.title === "string" ? value.title : "",
        attachments: Array.isArray(value.attachments) ? value.attachments.filter(isAttachment).slice(0, MAX_ATTACHMENTS) : [],
        commands: Array.isArray(value.commands) ? value.commands.filter(name => typeof name === "string").slice(0, MAX_COMMAND_CHIPS) : [],
        uncertain: typeof value.uncertain?.text === "string" ? { text: value.uncertain.text } : null,
        created: typeof value.created === "string" ? value.created : "",
        answered: value.answered === true,
      });
    }
  } catch { /* The tab still keeps drafts when storage is disabled. */ }

  function slotFor(key) {
    if (!slots.has(key)) slots.set(key, {});
    return slots.get(key);
  }

  function hasDrafts() {
    return uploads.size > 0 || Array.from(slots.values()).some((slot) => slot.text?.trim() || slot.title?.trim() || slot.attachments?.length || slot.commands?.length);
  }

  function beforeUnload(event) {
    if (!acceptedExit && hasDrafts()) {
      event.preventDefault();
      event.returnValue = true;
    }
  }

  function persist() {
    window[hasDrafts() ? "addEventListener" : "removeEventListener"]("beforeunload", beforeUnload);
    try {
      const saved = Array.from(slots, ([key, { text, title, attachments, commands, uncertain, created, answered, pending }]) =>
        [key, { text, title, attachments: attachments?.length ? attachments : undefined,
          commands: commands?.length ? commands : undefined, uncertain: pending ?? uncertain, created, answered }]);
      const kept = saved.filter(([, slot]) => Object.values(slot).some(Boolean));
      if (kept.length) sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(kept)));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Keep the in-memory draft if storage is blocked or full. */ }
  }

  function abortPending() {
    for (const pending of [writes, uploads]) {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    }
  }

  function clearDrafts() {
    abortPending();
    slots.clear();
    persist();
    // The session covers all workspaces in this tab.
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith(STORAGE_PREFIX)) sessionStorage.removeItem(key);
      }
    } catch { /* No storage access. */ }
  }

  function classicExit(event) {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !hasDrafts()) return;
    const link = event.target.closest?.("a[href]");
    if (!link || link.target === "_blank" || link.href !== new URL(classicHref, location.href).href) return;
    if (!window.confirm("Leave for Classic with unsent drafts in Mobile?")) {
      event.preventDefault();
      return;
    }
    acceptedExit = true;
    clearTimeout(exitTimer);
    exitTimer = setTimeout(() => { acceptedExit = false; }, 2000);
  }

  function paintMarkdown(host, source) {
    if (paintedMarkdown.get(host) === source) return;
    const fragment = document.createDocumentFragment();
    renderMarkdown(fragment, source, markdownOptions);
    host.replaceChildren(fragment);
    paintedMarkdown.set(host, source);
  }

  function openCardReference(event) {
    const link = event.target.closest?.(".mc-markdown a.xref");
    if (!link || event.defaultPrevented) return;
    event.preventDefault();
    const wanted = link.dataset.key.toLowerCase();
    const cards = Array.from(board?.cards.values() ?? []);
    const card = cards.find(card => card.key?.toLowerCase() === wanted)
      ?? cards.find(card => titleOf(card).trim().toLowerCase() === wanted);
    if (card) navigate({ kind: isThread(card) ? "thread" : "card", id: card.id });
    else if (!link.classList.contains("stale")) {
      link.classList.add("stale");
      link.append(" (card not on this board)");
    }
  }

  root.addEventListener("click", openCardReference);

  function fresh() { return board?.status === "fresh"; }
  function record(id) { return board?.cards.get(id); }
  function thread(id) { const card = record(id); return isThread(card) ? card : null; }
  function ownerOf(card, source) {
    for (const id of [card.ownerThread, card.threadRoot, card.answersWith?.thread]) {
      const candidate = source ? source.cards.get(id) : thread(id);
      if (isThread(candidate)) return candidate;
    }
    return null;
  }

  function pager(route, nextBoard) {
    const source = nextBoard ?? board;
    if (!route || !source?.cards || (route.kind !== "thread" && route.kind !== "card")) return null;
    const cards = Array.from(source.cards.values()).sort(recentFirst);
    let owner = null;
    if (route.kind === "thread") {
      const card = source.cards.get(route.id);
      owner = isThread(card) ? card : null;
    } else {
      const card = source.cards.get(route.id);
      if (!card || isThread(card)) return null;
      owner = ownerOf(card, source);
    }
    if (!owner) return null;
    const sequence = [{ kind: "thread", id: owner.id },
      ...cards.filter((card) => !isThread(card) && ownerOf(card, source)?.id === owner.id).map((card) => ({ kind: "card", id: card.id }))];
    const at = sequence.findIndex((item) => item.kind === route.kind && item.id === route.id);
    if (at < 0) return null;
    return { prev: sequence[at - 1] ?? null, next: sequence[at + 1] ?? null, title: titleOf(owner),
      position: at, count: sequence.length - 1 };
  }

  const playback = createPlayback((row, active, hint) => {
    text(row.listen, active ? "Stop" : "Listen");
    text(row.voice, hint);
  });

  function canDictate(owner) {
    return view === owner && fresh() && !document.hidden && !owner.composing && !owner.composingTitle && !owner.slot.pending &&
      board.meta?.dictationAvailable === true && (owner.route.kind === "new-thread" ? !owner.slot.created :
        Boolean(thread(owner.route.id) && thread(owner.route.id).status !== "stopped"));
  }

  const dictation = createDictation({
    workspace,
    canStart: canDictate,
    onStatus(owner, phase, hint) {
      if (owner !== view) return;
      if (phase === "starting") playback.stop();
      owner.mic.setAttribute("aria-pressed", String(phase !== "idle"));
      owner.mic.dataset.state = phase;
      text(owner.voice, hint);
      paintComposer(owner);
      for (const row of owner.messages?.children ?? []) row.listen.disabled = phase !== "idle";
    },
    onFinal(owner, transcript) {
      if (!canDictate(owner)) return false;
      const field = owner.field;
      const at = field.value.length;
      const atEnd = document.activeElement === field && field.selectionStart === at && field.selectionEnd === at;
      const separator = field.value && !/\s$/.test(field.value) ? " " : "";
      field.setRangeText(separator + transcript, at, at, "preserve");
      if (atEnd) field.setSelectionRange(field.value.length, field.value.length);
      editDraft(owner);
      return true;
    },
  });

  function stopVoice() {
    playback.stop();
    dictation.cancel();
  }
  function visibility() { if (document.hidden) stopVoice(); }
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", stopVoice);
  document.addEventListener("click", classicExit, true);
  persist();

  async function write(owner, path, body, submitted, settle) {
    const { slot } = owner;
    const prior = slot.uncertain;
    const controller = new AbortController();
    writes.set(slot, controller);
    slot.pending = submitted;
    slot.notice = "";
    slot.reviewed = false;
    // If the tab reloads before a response, the in-flight write is an uncertain write.
    persist();
    paint();
    let result;
    try {
      result = await request(path, { method: "POST", body, signal: controller.signal, mutation: true });
    } catch {
      result = { outcome: "unknown" };
    }
    // Sign-out, discard and teardown detach writes before their callbacks can restore text.
    if (writes.get(slot) !== controller) return;
    writes.delete(slot);
    slot.pending = null;
    if (result?.outcome === "ok" && settle(result.data) !== false) slot.uncertain = null;
    else if (result?.outcome === "rejected" || result?.outcome === "cancelled") {
      slot.uncertain = prior;
      slot.notice = result.error || "Action was not sent. Try again when the board is connected.";
    } else slot.uncertain = submitted;
    persist();
    if (view?.slot === slot) paint();
  }

  function addActionStatus(host, v, warning, reviewLabel, duplicate) {
    const panel = el("div", "mc-action-status");
    const status = el("p", "mc-notice");
    status.setAttribute("role", "status");
    const review = el("label", "mc-review");
    const checkbox = el("input", "");
    checkbox.type = "checkbox";
    checkbox.addEventListener("change", () => { v.slot.reviewed = checkbox.checked; paint(); });
    review.append(checkbox, el("span", "", reviewLabel));
    const details = el("details", "mc-submitted");
    const original = el("p", "mc-prose");
    details.append(el("summary", "", "Previously submitted"), original);
    panel.append(status);
    if (v.chips) panel.append(v.chips);
    panel.append(details, review);
    if (v.attachmentPanel) panel.append(v.attachmentPanel);
    host.append(panel);
    return (notice) => {
      const { slot } = v;
      text(status, [slot.uncertain && warning, slot.notice || notice].filter(Boolean).join(" "));
      status.hidden = !status.textContent;
      review.hidden = !(slot.uncertain && duplicate && !slot.pending);
      checkbox.checked = Boolean(slot.reviewed);
      text(original, slot.uncertain?.text ?? "");
      details.hidden = !original.textContent;
      panel.hidden = status.hidden && review.hidden && details.hidden && (!v.attachmentPanel || v.attachmentPanel.hidden)
        && (!v.chips || v.chips.hidden);
    };
  }

  function editDraft(v) {
    v.slot.text = v.field.value;
    v.slot.revision = (v.slot.revision ?? 0) + 1;
    persist();
    paintComposer(v);
  }

  function attachmentBlock(v) {
    if (!fresh()) return "Wait for the live board before attaching files.";
    if (v.slot.pending || uploads.has(v.slot)) return "Wait for the current send or upload to finish.";
    if (v.slot.attachments?.length >= MAX_ATTACHMENTS) return `A draft can hold up to ${MAX_ATTACHMENTS} files.`;
    return "";
  }

  function pickAttachments() {
    const v = view;
    if (!v?.picker || !canMessage(thread(v.route.id))) return;
    v.slot.attachmentNotice = attachmentBlock(v);
    paintComposer(v);
    if (!v.slot.attachmentNotice) v.picker.click();
  }

  async function attachFiles(v, files) {
    if (!files.length || view !== v || !canMessage(thread(v.route.id))) return;
    const { slot } = v;
    slot.attachmentNotice = attachmentBlock(v);
    if (slot.attachmentNotice) { paintComposer(v); return; }
    const controller = new AbortController();
    const available = MAX_ATTACHMENTS - (slot.attachments?.length ?? 0);
    const errors = files.length > available ? [`A draft can hold up to ${MAX_ATTACHMENTS} files. Some files were skipped.`] : [];
    uploads.set(slot, controller);
    persist();
    for (const file of files.slice(0, available)) {
      slot.attachmentNotice = `Attaching ${file.name}…`;
      if (view?.slot === slot) paintComposer(view);
      let result;
      try {
        result = await request("/drop", { method: "POST", query: { name: file.name }, body: file, signal: controller.signal });
      } catch { /* Treat a lost response as a failed attachment, without retrying the upload. */ }
      if (controller.signal.aborted) return;
      if (result?.outcome === "ok" && isAttachment(result.data)) {
        const { path, name } = result.data;
        (slot.attachments ??= []).push({ path, name });
        persist();
      } else errors.push(`Could not attach ${file.name}: ${result?.error || "no saved file was confirmed"}.`);
    }
    uploads.delete(slot);
    slot.attachmentNotice = errors.join(" ");
    persist();
    if (view?.slot === slot || view?.route.kind === "threads") paint();
  }

  function addAttachmentControls(v, form) {
    v.picker = el("input", "");
    v.picker.type = "file";
    v.picker.multiple = true;
    v.picker.hidden = true;
    v.picker.addEventListener("change", () => {
      const files = Array.from(v.picker.files);
      v.picker.value = "";
      void attachFiles(v, files);
    });
    v.attachmentPanel = el("div", "mc-attachments");
    v.attachmentStatus = el("p", "mc-notice");
    v.attachmentStatus.setAttribute("role", "status");
    v.attachmentList = el("div", "mc-attachment-list");
    v.attachmentPanel.append(v.attachmentStatus, v.attachmentList);
    form.append(v.picker);
  }

  function paintAttachments(v) {
    const { slot } = v;
    const files = slot.attachments ?? [];
    keyed(v.attachmentList, files.map((file) => ({ ...file, key: file.path })), ({ name, path }) => {
      const remove = button(`× ${name}`, () => {
        slot.attachments = slot.attachments.filter((file) => file.path !== path);
        slot.attachmentNotice = "";
        persist();
        paintComposer(v);
      }, "mc-control mc-attachment");
      remove.setAttribute("aria-label", `Remove ${name}`);
      remove.title = name;
      return remove;
    }, (remove) => { remove.disabled = Boolean(slot.pending || uploads.has(slot)); });
    text(v.attachmentStatus, slot.attachmentNotice ?? "");
    v.attachmentStatus.hidden = !v.attachmentStatus.textContent;
    v.attachmentPanel.hidden = !files.length && v.attachmentStatus.hidden;
  }

  function addComposer(v) {
    const isNew = v.route.kind === "new-thread";
    const form = v.composer = el("form", "mc-composer");
    const row = el("div", "mc-composer-row");
    v.field = el("textarea", "studio-control");
    v.field.value = v.slot.text ?? "";
    v.field.rows = 2;
    if (isNew) v.field.placeholder = "Draft your first message…";
    v.field.setAttribute("aria-label", "Message draft");
    v.field.addEventListener("input", () => editDraft(v));
    v.field.addEventListener("compositionstart", () => {
      v.composing = true;
      v.slot.revision = (v.slot.revision ?? 0) + 1;
      dictation.cancel(v);
      paintComposer(v);
    });
    v.field.addEventListener("compositionend", () => {
      v.composing = false;
      editDraft(v);
      if (isNew && view === v && v.slot.created) paintNew(v);
    });
    v.mic = button("", null, "mc-mic");
    v.mic.append(icon("M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zm-3 5v1a6 6 0 0 0 12 0v-1m-6 7v4m-3 0h6"));
    v.mic.title = "Hold to dictate";
    v.mic.setAttribute("aria-label", "Hold to dictate");
    v.mic.setAttribute("aria-pressed", "false");
    dictation.bindButton(v, v.mic, () => true);
    v.submit = button(isNew ? "Create" : "Send", null, "mc-control mc-primary");
    v.submit.type = "submit";
    v.submit.addEventListener("click", () => {
      if (v.submit.type === "button") void stop(v);
    });
    v.stop = button("Stop", () => void stop(v), "mc-control mc-stop");
    v.stop.hidden = true;
    v.submit.addEventListener("pointerdown", (event) => {
      if (document.activeElement === v.field) event.preventDefault();
    });
    v.voice = el("p", "mc-muted mc-voice");
    v.voice.setAttribute("role", "status");
    if (!isNew) {
      addAttachmentControls(v, form);
      addCommandChips(v);
    }
    v.actionStatus = addActionStatus(form, v, isNew ? CREATE_UNKNOWN : SEND_UNKNOWN, isNew
      ? "I checked Threads. Creating again could make a duplicate thread."
      : "I checked the conversation. Sending again could duplicate the message.", true);
    row.append(v.field, v.mic, v.submit, v.stop);
    v.quota = el("p", "mc-context-quota");
    v.quota.hidden = true;
    v.contextMeter = el("progress", "mc-context-meter");
    v.contextMeter.setAttribute("aria-label", "Context window used");
    v.contextMeter.hidden = true;
    form.append(row, v.voice, v.quota, v.contextMeter);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (view !== v || v.submit.type !== "submit" || v.submit.disabled || !fresh() || v.composing || v.composingTitle || dictation.owns(v)) return;
      if (isNew) createThread(v);
      else send(v);
    });
    return form;
  }

  function addCommandChips(v) {
    v.chips = el("div", "mc-command-chips");
    v.chipList = el("div", "mc-command-list");
    v.chipPicker = el("details", "mc-command-picker");
    v.chipChoices = el("select", "studio-control");
    v.chipChoices.setAttribute("aria-label", "Choose a command to attach");
    v.chipNote = el("p", "mc-muted");
    v.chipPicker.append(el("summary", "", "Attach command"), v.chipChoices, v.chipNote);
    v.chips.append(v.chipList, v.chipPicker);
    v.chipPicker.addEventListener("toggle", async () => {
      if (!v.chipPicker.open || view !== v || !fresh() || !thread(v.route.id)?.capabilities?.commandChips) return;
      v.chipChoices.replaceChildren(new Option("Choose a command…", ""));
      text(v.chipNote, "Loading commands…");
      const result = await request("/commands", { query: { cardId: v.route.id } });
      if (view !== v || !thread(v.route.id)?.capabilities?.commandChips) return;
      const rows = result.data?.commands?.filter(command => command.source !== "studio") ?? [];
      const options = rows.map(({ name }) => new Option(`/${name}`, name));
      v.chipChoices.replaceChildren(new Option("Choose a command…", ""), ...options);
      text(v.chipNote, result.error || result.data?.trouble || (rows.length ? "" : "No commands available."));
    });
    v.chipChoices.addEventListener("change", () => {
      const name = v.chipChoices.value;
      const commands = v.slot.commands ??= [];
      if (view !== v || v.chipChoices.disabled || !thread(v.route.id)?.capabilities?.commandChips || !name ||
          commands.includes(name) || commands.length >= MAX_COMMAND_CHIPS) return;
      commands.push(name);
      v.chipPicker.open = false;
      persist();
      paintComposer(v);
    });
  }

  function paintCommandChips(v, target, blocked) {
    if (!v.chips) return;
    const supported = target?.capabilities?.commandChips === true;
    v.chips.hidden = !supported || !canMessage(target);
    if (v.chips.hidden) {
      v.chipPicker.open = false;
      return;
    }
    const commands = v.slot.commands ?? [];
    v.chipChoices.disabled = Boolean(blocked || commands.length >= MAX_COMMAND_CHIPS);
    v.chipPicker.hidden = commands.length >= MAX_COMMAND_CHIPS;
    keyed(v.chipList, commands.map(name => ({ key: name })), ({ key }) => button(`× /${key}`, () => {
      if (v.slot.pending || !thread(v.route.id)?.capabilities?.commandChips) return;
      v.slot.commands = v.slot.commands.filter(name => name !== key);
      persist();
      paintComposer(v);
    }), chip => { chip.disabled = Boolean(v.slot.pending); });
  }

  function paintQuota(v, target) {
    const show = target?.harness === "agy" && target.capabilities?.quota;
    v.quota.hidden = !show;
    if (!show) {
      v.quotaRead?.abort();
      v.quotaRead = null;
      return;
    }
    if (!fresh() || v.quotaRead) return;
    const controller = v.quotaRead = new AbortController();
    text(v.quota, "Loading agy quota…");
    void request(usageUrl({ harness: "agy" }), { signal: controller.signal }).then(result => {
      if (view !== v || controller.signal.aborted) return;
      text(v.quota, result.outcome === "ok" ? formatQuotaSummary(result.data) || "No agy quota reported."
        : result.error || "Could not load agy quota.");
    });
  }

  function paintComposer(v) {
    const { slot, route } = v;
    const isNew = route.kind === "new-thread";
    const target = isNew ? null : thread(route.id);
    const writable = board?.status !== "signed-out" && (isNew ? !slot.created : canMessage(target));
    const model = target?.provider && target.model;
    const recording = dictation.owns(v);
    const blocked = slot.pending || uploads.has(slot) || (slot.uncertain && !slot.reviewed) || !fresh() || !writable || v.composing || v.composingTitle || recording;
    const { context, contextMax } = target?.stats ?? {};
    const measured = fresh() && Number.isFinite(context) && context >= 0 && Number.isFinite(contextMax) && contextMax > 0;
    v.contextMeter.hidden = !measured;
    if (measured) {
      if (v.contextMeter.max !== contextMax) v.contextMeter.max = contextMax;
      const amount = Math.min(context, contextMax);
      if (!v.contextMeter.hasAttribute("value") || v.contextMeter.value !== amount) v.contextMeter.value = amount;
    }
    v.composer.hidden = !isNew && !target;
    if (!isNew) v.field.placeholder = `Message ${labelFor(target)}…`;
    paintQuota(v, target);
    v.field.readOnly = !writable && !v.composing;
    v.mic.hidden = !writable || !dictation.available || !(recording || board?.meta?.dictationAvailable === true);
    v.mic.disabled = !recording && !canDictate(v);
    const running = target?.status === "sent";
    if (!running && slot.stopRequested === "sent") slot.stopRequested = null;
    const working = fresh() && running;
    const ready = Boolean(slot.text?.trim() || slot.attachments?.length || (target?.capabilities?.commandChips && slot.commands?.length));
    const usage = isUsage(target, slot.text);
    const compact = !isNew && isCompact(slot.text);
    const compactBlock = compact && (!target?.capabilities?.compact ? "Compact is unavailable for this thread."
      : running ? "Compact is available when the thread is idle." : "");
    const followup = running && !compact && (ready || slot.pending) && (model || usage) && target.capabilities?.steer === "queue";
    const stopOnly = running && !followup;
    const stopLabel = slot.stopRequested ? "Stopping…" : "Stop";
    v.submit.type = stopOnly ? "button" : "submit";
    v.submit.disabled = stopOnly ? !working || Boolean(slot.stopRequested) : Boolean(blocked || compactBlock || (!isNew && ((!model && !usage && !compact) || !ready)));
    v.stop.hidden = !followup;
    v.stop.disabled = !working || Boolean(slot.stopRequested);
    text(v.stop, stopLabel);
    text(v.submit, stopOnly ? stopLabel : slot.pending ? (isNew ? "Creating…" : compact ? "Compacting…" : "Sending…") : isNew ? "Create"
      : compact ? "Compact" : usage ? "Run" : followup ? "Queue next" : "Send");
    paintCommandChips(v, target, blocked);
    if (v.attachmentPanel) paintAttachments(v);
    v.actionStatus(target && !canMessage(target) ? "This thread has ended." : compactBlock ||
      (fresh() && !isNew && !model && !usage && !compact && !running ? "Choose a model in Quick before sending." : ""));
  }

  async function stop(v) {
    const { slot } = v;
    const target = thread(v.route.id);
    if (view !== v || !fresh() || target?.status !== "sent" || slot.stopRequested) return;
    slot.stopRequested = "pending";
    slot.notice = "";
    paintComposer(v);
    let result;
    try {
      result = await request("/stop", { method: "POST", body: { cardId: target.id, threadOnly: true } });
    } catch { /* Treat an interrupted response as unconfirmed. */ }
    if (slot.stopRequested !== "pending") return;
    const stillRunning = thread(target.id)?.status === "sent";
    const accepted = result?.outcome === "ok" && result.data?.stopped?.includes(target.id);
    slot.stopRequested = stillRunning && accepted ? "sent" : null;
    if (stillRunning && !accepted && board?.status !== "signed-out") {
      slot.notice = result?.outcome === "rejected" ? result.error : "Stop not confirmed. Check whether the thread is still running.";
    }
    if (view?.slot === slot) paintComposer(view);
  }

  function isUsage(target, draft) {
    return target?.harness === "agy" && target.capabilities?.quota && /^\/usage(?:\s|$)/.test(draft?.trim() ?? "");
  }

  function isCompact(draft) {
    return draft?.trim() === "/compact";
  }

  function send(v) {
    const target = thread(v.route.id);
    const { slot } = v;
    if (!canMessage(target)) return;
    const draft = slot.text;
    const revision = slot.revision;
    const clearDraft = () => {
      if (slot.text === draft && slot.revision === revision && !(view?.slot === slot && view.composing)) {
        slot.text = "";
        if (view?.slot === slot) view.field.value = "";
      }
    };
    if (isCompact(draft)) {
      void write(v, "/compact", { cardId: target.id, threadOnly: true }, { text: draft }, data => {
        if (data?.threadId !== target.id) return false;
        slot.notice = "Context compacted.";
        clearDraft();
      });
      return;
    }
    if (isUsage(target, draft)) {
      void write(v, "/command", { cardId: target.id, name: "usage", args: draft.trim().slice(6).trim() }, { text: draft }, data => {
        if (data?.id !== target.id || data.name !== "usage" || typeof data.text !== "string") return false;
        slot.notice = data.text;
        if (view?.slot === slot && data.usage) {
          view.quotaRead?.abort();
          view.quotaRead ??= new AbortController();
          text(view.quota, formatQuotaSummary(data.usage) || "No agy quota reported.");
        }
        clearDraft();
      });
      return;
    }
    const message = draftMessage(draft, slot.attachments).trim();
    const commands = target.capabilities?.commandChips ? slot.commands ?? [] : [];
    if (!target.provider || !target.model || !(message || commands.length)) return;
    const steer = target.status === "sent" && target.capabilities?.steer === "queue";
    const body = { cardId: target.id, text: message, ...(steer ? { mode: "steer" } : {}), ...(commands.length ? { commands } : {}) };
    void write(v, "/message", body, { text: [message, ...commands.map(name => `/${name}`)].filter(Boolean).join("\n") }, (data) => {
      if (data?.id !== target.id || !Number.isInteger(data.turn) || data.turn < 0) return false;
      if (data.disposition === "queued_next") slot.notice = "queued next";
      else if (data.disposition === "steered") slot.notice = "Steered";
      slot.attachments = [];
      if (commands.length) slot.commands = [];
      slot.attachmentNotice = "";
      clearDraft();
    });
  }

  function createThread(v) {
    const { slot } = v;
    const draft = slot.text ?? "";
    const title = slot.title ?? "";
    const revision = slot.revision;
    const titleRevision = slot.titleRevision;
    void write(v, "/thread", { title: title.trim() }, { text: draft || title }, (data) => {
      if (typeof data?.threadId !== "string" || !data.threadId) return false;
      slot.created = data.threadId;
      const next = slotFor(THREAD_SLOT + slot.created);
      if (!next.text && view?.slot !== next) {
        next.text = draft;
        if (slot.text === draft && slot.revision === revision && !(view?.slot === slot && view.composing)) {
          slot.text = "";
          if (view?.slot === slot) view.field.value = "";
        }
      }
      if (slot.title === title && slot.titleRevision === titleRevision) {
        slot.title = "";
        if (view?.slot === slot) view.name.value = "";
      }
      if (view === v) v.openCreated = true;
    });
  }

  function makeRow(item, tree = false, boardRow = tree) {
    const row = button("", () => navigate({ kind: item.kind, id: item.key }), "mc-row");
    if (boardRow) row.dataset.itemWheel = item.key;
    if (!tree) {
      const mark = el("span", "mc-mark");
      mark.append(icon(item.mark === "thread" ? "M20 11a8 8 0 0 1-8 8H5l1-3a8 8 0 1 1 14-5ZM9 10h6m-6 4h4" :
        item.mark === "question" ? "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-11.5-2a2.5 2.5 0 1 1 4.3 1.6c-1.1 1.2-1.8 1.4-1.8 2.7m0 2.5h.01" :
          "M6 5h12v15H6zm3 5h6m-6 4h6"));
      row.append(mark);
    }
    const copy = el("span", "mc-row-copy");
    row.caption = el("span", "mc-row-title");
    row.sub = el("span", "mc-muted");
    if (tree && item.kind === "thread") {
      const meta = el("span", "mc-tree-meta");
      row.badge = el("span", "mc-thread-badge");
      row.badgeIcon = el("span");
      row.badgeIcon.setAttribute("aria-hidden", "true");
      row.badgeLabel = el("span");
      row.badge.append(row.badgeIcon, row.badgeLabel);
      meta.append(row.badge, row.sub);
      row.waitReason = el("span", "mc-muted mc-wait-reason");
      copy.append(row.caption, meta, row.waitReason);
    } else copy.append(row.caption, row.sub);
    const chevron = icon("m9 6 6 6-6 6");
    chevron.classList.add("mc-chevron");
    row.append(copy, chevron);
    return row;
  }

  function paintGroups(host, groups) {
    keyed(host, groups.filter(({ rows }) => rows.length), group, (node, item) => {
      text(node.firstElementChild, item.label);
      keyed(node.lastElementChild, item.rows, makeRow, (row, info) => {
        text(row.caption, info.title);
        text(row.sub, info.sub);
        row.classList.toggle("mc-warm", info.warm);
      });
    });
  }

  function cardRow(card) {
    return rowFor(card, [kindOf(card), card.type === "question" && ({ open: "Needs a reply", answered: "Answered", expired: "Expired" })[card.status]].filter(Boolean).join(" · "), needsAnswer(card));
  }

  function paintTreeGroups(host, groups, routeKind) {
    keyed(host, groups, (item) => {
      if (!item.kind) return group();
      if (item.kind === "card") return makeRow(item, true);
      const node = el("section", "mc-tree-group");
      if (item.kind === "board") {
        node.append(el("h2", "mc-tree-label", item.label));
        node.cardsHost = el("div", "mc-tree-loose");
        node.append(node.cardsHost);
        return node;
      }
      const head = el("div", "mc-tree-head");
      node.threadRow = makeRow({ key: item.thread.id, kind: "thread" }, true);
      node.toggle = button("", null, "mc-tree-toggle");
      node.toggle.type = "button";
      const chevron = icon("m9 6 6 6-6 6");
      chevron.classList.add("mc-chevron");
      node.toggle.append(chevron);
      node.toggle.addEventListener("click", () => {
        const wasOpen = !node.cardsHost.hidden;
        expandedMapFor(routeKind).set(item.key, !wasOpen);
        node.cardsHost.hidden = wasOpen;
        node.toggle.setAttribute("aria-expanded", String(!wasOpen));
      });
      head.append(node.toggle, node.threadRow);
      node.cardsHost = el("div", "mc-tree-cards");
      node.cardsHost.id = `mc-tree-cards-${++treeCounter}`;
      node.append(head, node.cardsHost);
      return node;
    }, (node, item) => {
      if (!item.kind || item.kind === "board") {
        text(node.firstElementChild, item.label);
        keyed(node.lastElementChild, item.rows, (info) => makeRow(info, false, item.key !== "recovery"), (row, info) => {
          text(row.caption, info.title);
          text(row.sub, info.sub);
          row.classList.toggle("mc-warm", info.warm);
        });
        return;
      }
      const row = node.threadRow ?? node;
      text(row.caption, item.title);
      text(row.sub, item.sub);
      row.classList.toggle("mc-warm", item.warm);
      if (!node.threadRow) return;
      const [state, label, glyph] = item.state;
      row.badge.dataset.state = state;
      text(row.badgeIcon, glyph);
      text(row.badgeLabel, label);
      text(row.waitReason, item.waitReason);
      row.waitReason.hidden = !item.waitReason;
      const open = Boolean(item.rows.length && (expandedMapFor(routeKind).get(item.key) ?? (routeKind === "cards" || item.initiallyOpen)));
      node.cardsHost.hidden = !open;
      node.toggle.setAttribute("aria-expanded", String(open));
      node.toggle.setAttribute("aria-controls", node.cardsHost.id);
      node.toggle.disabled = !item.rows.length;
      node.toggle.setAttribute("aria-label", `${item.hasChildren ? "Children and cards" : "Cards"} for ${item.title}`);
      paintTreeGroups(node.cardsHost, item.rows, routeKind);
    });
  }

  function paintBoard(v, cards) {
    const waiting = new Map();
    const ownedCards = new Map();
    const needs = [];
    const boardRows = [];
    for (const card of cards) {
      if (isThread(card)) continue;
      const owner = ownerOf(card);
      const row = cardRow(card);
      if (needsAnswer(card)) {
        needs.push(row);
        if (owner) waiting.set(owner.id, (waiting.get(owner.id) ?? 0) + 1);
      }
      if (owner) {
        const rows = ownedCards.get(owner.id) ?? [];
        rows.push(row);
        ownedCards.set(owner.id, rows);
      } else {
        boardRows.push(row);
      }
    }
    const rank = (card) => waiting.has(card.id) ? 0 : card.status === "sent" ? 1 : 2;
    const threads = cards.filter(isThread).sort((a, b) => rank(a) - rank(b) || recentFirst(a, b));
    const children = new Map();
    const roots = [];
    for (const card of threads) {
      const parent = thread(card.parentThread);
      // The daemon allows one child level. Keep orphans visible at the top level.
      if (parent && !thread(parent.parentThread)) {
        const branch = children.get(parent.id) ?? [];
        branch.push(card);
        children.set(parent.id, branch);
      } else roots.push(card);
    }
    const branchRank = (card) => Math.min(rank(card), ...(children.get(card.id) ?? []).map(rank));
    roots.sort((a, b) => branchRank(a) - branchRank(b) || recentFirst(a, b));
    const groups = [];
    if (needs.length) groups.push({ key: "needs", label: "Needs you", rows: needs });
    const firstWithCards = roots.find((card) => ownedCards.has(card.id));
    const threadGroup = (card) => {
      const rows = ownedCards.get(card.id) ?? [];
      const branch = children.get(card.id) ?? [];
      const waits = card.status === "sent" && Array.isArray(card.waitingOn) ? card.waitingOn : [];
      return { key: `thread:${card.id}`, kind: "thread", thread: card, title: titleOf(card),
        rows: [...branch.map(threadGroup), ...rows], hasChildren: branch.length > 0,
        sub: `${rows.length} ${rows.length === 1 ? "card" : "cards"}`,
        state: boardThreadState(card, waits),
        waitReason: waits.length ? `Waiting for ${waits.map(({ id, title }) => thread(id)?.title || title || "Untitled thread").join(", ")}` : "",
        initiallyOpen: card === firstWithCards || branch.some((child) => rank(child) === 0 || (!waits.length && rank(child) === 1)),
        warm: waiting.has(card.id) };
    };
    groups.push(...roots.map(threadGroup));
    if (boardRows.length) groups.push({ key: "board", kind: "board", label: "Board cards", rows: boardRows });
    let recoveryRows = [];
    if (sawSnapshot && board.status !== "signed-out") {
      for (const [key, slot] of slots) {
        if (!key.startsWith(THREAD_SLOT)) continue;
        const id = key.slice(THREAD_SLOT.length);
        const retained = draftMessage(slot.text, slot.attachments) || submittedText(slot);
        if (retained && !thread(id)) recoveryRows.push({ key: id, kind: "thread", mark: "thread",
          title: "Unavailable thread", sub: retained.replace(/\s+/g, " ").trim().slice(0, 110) });
      }
      if (recoveryRows.length) groups.push({ key: "recovery", label: "Draft recovery", rows: recoveryRows });
    }
    paintTreeGroups(v.groups, groups, v.route.kind);
    text(v.empty, listEmpty("No threads yet."));
    v.empty.hidden = Boolean(needs.length || threads.length || boardRows.length || recoveryRows.length);
    v.cardActions.sync();
  }

  function listEmpty(message) {
    if (board?.status === "loading") return "Loading the board…";
    if (board?.status === "signed-out") return "Sign in again to see this board.";
    if (board?.status === "unavailable") return "The board is unavailable.";
    return message;
  }

  function paintMessages(v, card) {
    const parts = replyParts(card);
    for (const row of v.messages.children) {
      if (playback.owns(row) && !parts.some((part) => part.key === row.dataset.key && part.listen && part.body === row.source)) playback.stop();
    }
    keyed(v.messages, parts, (part) => {
      const row = el("article", `mc-bubble ${part.speaker.startsWith("You") ? "mc-you" : "mc-pi"}`);
      row.body = el("div", "mc-markdown");
      row.hint = el("p", "mc-muted mc-turn-state");
      row.voice = el("p", "mc-muted mc-voice");
      row.voice.setAttribute("role", "status");
      row.listen = button("Listen", () => {
        if (view === v && !document.hidden && !dictation.owns(v) && !row.listen.hidden) playback.toggle(row, row.source);
      });
      row.speaker = el("p", "mc-speaker");
      row.append(row.speaker, row.body, row.hint, row.listen, row.voice);
      return row;
    }, (row, part) => {
      row.source = part.body;
      text(row.speaker, part.speaker);
      paintMarkdown(row.body, part.body);
      text(row.hint, part.hint);
      row.listen.hidden = !part.listen;
      row.listen.disabled = dictation.owns(v);
      if (!part.listen) text(row.voice, "");
    });
  }

  function submittedText(slot) { return slot.pending?.text ?? slot.uncertain?.text ?? ""; }

  function addRecovery(v) {
    const recovery = v.recovery = el("section", "mc-recovery");
    const notice = v.recoveryNotice = el("p", "mc-muted", "A previous send may have reached the agent.");
    const status = el("p", "mc-muted");
    status.setAttribute("role", "status");
    function copy(label) {
      const value = el("p", "mc-prose");
      const control = button(label, async () => {
        try {
          await copyText(value.textContent);
          text(status, "Copied.");
        } catch { text(status, "Copy failed. Select the text to copy it manually."); }
      });
      return { value, control };
    }
    v.recoveryDraft = copy("Copy draft");
    v.recoverySubmitted = copy("Copy submitted text");
    recovery.append(el("h2", "mc-kicker", "Draft recovery"), v.recoveryDraft.value, v.recoveryDraft.control,
      notice, v.recoverySubmitted.value, v.recoverySubmitted.control, button("Discard recovery", () => {
        if (!window.confirm("Discard the retained draft for this thread?")) return;
        const key = THREAD_SLOT + v.route.id;
        for (const pending of [writes, uploads]) {
          pending.get(v.slot)?.abort();
          pending.delete(v.slot);
        }
        slots.delete(key);
        v.slot = slotFor(key);
        v.field.value = "";
        text(status, "");
        persist();
        paint();
      }), status);
    v.missing.append(recovery);
  }

  function paintMissing(v, missing) {
    v.detail.hidden = missing;
    v.missing.hidden = !missing;
    if (!missing) return;
    const confirmed = sawSnapshot && board.status !== "signed-out";
    text(v.missingTitle, confirmed ? (v.route.kind === "thread" ? "Thread not found" : "Card not on this board") : listEmpty("Waiting for the board…"));
    if (!v.recovery) return;
    const draft = draftMessage(v.slot.text, v.slot.attachments);
    const submitted = submittedText(v.slot);
    v.missingNote.hidden = !confirmed;
    v.recovery.hidden = !confirmed || !(draft || submitted);
    v.recoveryNotice.hidden = !submitted;
    text(v.recoveryDraft.value, draft);
    text(v.recoverySubmitted.value, submitted === draft ? "" : submitted);
    v.recoveryDraft.control.hidden = !draft;
    v.recoverySubmitted.control.hidden = !v.recoverySubmitted.value.textContent;
  }

  function distanceFromLatest(v) {
    return v.scroll.scrollHeight - v.scroll.clientHeight - v.scroll.scrollTop;
  }

  function readPosition(v) {
    // A scroll we already applied while following the tail or restoring a route is not reader intent.
    if (v.threadReady && v.scroll.scrollTop !== v.scrollTop) {
      v.reading = distanceFromLatest(v) > 1;
      v.scrollTop = v.scroll.scrollTop;
    }
  }

  function syncLatest(v) {
    if (!v.threadReady) return;
    if (v.restoreOffset !== undefined) {
      v.scroll.scrollTop = v.restoreOffset;
      v.restoreOffset = undefined;
    } else if (!v.reading) v.scroll.scrollTop = v.scroll.scrollHeight;
    v.scrollTop = v.scroll.scrollTop;
    v.jump.hidden = !v.reading || distanceFromLatest(v) <= 1;
  }

  function readingOffset() {
    if (view?.route.kind !== "thread") return;
    readPosition(view);
    if (view.reading) return view.restoreOffset ?? view.scrollTop;
  }

  function mountThreadActions(v, node) {
    const notice = el("p", "mc-muted");
    notice.setAttribute("role", "status");
    v.detail.append(notice);
    let dialog;
    let transcript;
    let transcriptRead;
    let duplicating = false;
    function allowed(capability) {
      return view === v && fresh() && thread(v.route.id)?.capabilities?.[capability] === true;
    }
    function tell(message) {
      text(notice, message);
      notice.hidden = !message;
    }
    tell("");
    async function readTranscript() {
      if (!allowed("transcript")) return;
      if (!dialog) {
        dialog = el("dialog", "mc-transcript");
        transcript = el("pre", "mc-transcript-text");
        dialog.append(el("h2", "", "Transcript"), button("Close", () => dialog.close()), transcript);
        dialog.addEventListener("close", () => { if (!dialog.open) transcriptRead?.abort(); });
        v.detail.append(dialog);
      }
      transcriptRead?.abort();
      const controller = transcriptRead = new AbortController();
      text(transcript, "Loading transcript…");
      dialog.showModal();
      const result = await request(`/transcript/${encodeURIComponent(v.route.id)}`, { signal: controller.signal });
      if (controller.signal.aborted || !allowed("transcript") || !dialog.open) return;
      const entries = result.data?.entries;
      text(transcript, Array.isArray(entries) ? entries.map(({ kind, text }) =>
        kind === "image" ? "[Image]" : `${kind}: ${text}`).join("\n\n") || "No transcript entries."
        : result.error || "Could not read the transcript.");
    }
    async function duplicate() {
      if (!allowed("duplicate") || duplicating) return;
      duplicating = true;
      tell("Duplicating conversation…");
      const result = await request("/duplicate", { method: "POST", body: { cardId: v.route.id } });
      duplicating = false;
      if (view !== v) return;
      if (result.outcome === "ok" && result.data?.cardId) navigate({ kind: "thread", id: result.data.cardId });
      else tell(result.error || "Duplication not confirmed. Check the board before trying again.");
    }
    const wheel = mountItemWheel({
      root: node, notify: tell,
      allowHold: (_, row) => row === v.badge,
      actionsFor: row => row !== v.badge ? [] : [
        ...(allowed("transcript") ? [{ label: "Transcript", run: readTranscript }] : []),
        ...(allowed("duplicate") && !duplicating ? [{ label: "Duplicate conversation", run: duplicate }] : []),
      ],
    });
    v.paintThreadActions = () => {
      const canRead = allowed("transcript");
      const canDuplicate = allowed("duplicate");
      if (canRead || canDuplicate) {
        v.badge.dataset.itemWheel = v.route.id;
        v.badge.title = "Hold for thread actions";
      } else {
        delete v.badge.dataset.itemWheel;
        v.badge.title = "";
        wheel.dismiss();
      }
      if (!canRead && dialog?.open) dialog.close();
    };
    v.destroyThreadActions = () => {
      transcriptRead?.abort();
      wheel.destroy();
    };
  }

  function paintThread(v, cards) {
    const card = thread(v.route.id);
    readPosition(v);
    if (!card && v.threadReady && v.reading) v.restoreOffset = v.scrollTop;
    v.threadReady = Boolean(card);
    paintMissing(v, !card);
    v.controls.hidden = !card;
    v.paintThreadActions();
    if (!card) v.dots.hidden = true;
    if (card) {
      text(v.head.title, titleOf(card));
      paintStickers(v, card);
      text(v.head.sub, [labelFor(card), card.provider && card.model ? `${card.provider}/${card.model}` : "No model assigned", card.role || card.mode].filter(Boolean).join(" · "));
      text(v.badge, threadState(card));
      paintMessages(v, card);
      // A sent turn can still be waiting on the provider. Only live work in this thread gets dots.
      const active = fresh() && card.status === "sent" && [...(board.activity?.values() ?? [])].some((row) =>
        row.thread?.id === card.id && row.status === "running" && (row.kind === "thinking" || row.kind === "tool"));
      v.dots.setAttribute("aria-label", `${labelFor(card)} is working`);
      v.dots.hidden = !active;
      v.empty.hidden = active || Boolean(v.messages.childElementCount);
      paintGroups(v.groups, [{ key: "related", label: "Thread cards", rows: cards.filter((item) => !isThread(item) && ownerOf(item)?.id === card.id).map(cardRow) }]);
    }
    paintComposer(v);
    syncLatest(v);
  }

  function paintCardFrame(v, card) {
    const html = board.status !== "signed-out" && card?.type === "html" && typeof card.html === "string" && card.html.trim() ? card.html : null;
    if ((v.frame?.srcdoc ?? null) !== html) {
      v.frame?.remove();
      v.frame = html === null ? null : htmlFrame(html, titleOf(card));
      if (v.frame) {
        v.frame.className = "mc-html-frame";
        v.body.before(v.frame);
      }
    }
    if (v.frame) v.frame.title = titleOf(card);
  }

  function paintCard(v) {
    const card = record(v.route.id);
    paintMissing(v, !card || isThread(card));
    paintCardFrame(v, card);
    if (!card || isThread(card)) return;
    const owner = ownerOf(card);
    const isQuestion = card.type === "question";
    const options = isQuestion ? choicesOf(card) : [];
    const waiting = needsAnswer(card);
    const { slot } = v;
    text(v.head.title, titleOf(card));
    paintStickers(v, card);
    text(v.head.label, owner ? `${kindOf(card)} / ${titleOf(owner)}` : kindOf(card));
    text(v.head.sub, isQuestion ? ({ open: "Needs a reply", answered: "Answered", expired: "Expired" })[card.status] ?? "" : "");
    const content = isQuestion ? card.question || card.questions?.map(({ question }) => question).join("\n\n") || "" : card.markdown ?? "";
    const html = card.type === "html";
    paintMarkdown(v.markdown, html ? "" : content);
    text(v.fallback, html && !v.frame && board.status !== "signed-out" ? content : "");
    text(v.answer, isQuestion && card.answer ? `Answer: ${card.answer}` : "");
    const show = waiting && Boolean(options.length);
    v.classic.hidden = card.type === "note" || (isQuestion && options.length > 0 && !(show && card.allowFreeText));
    text(v.classic, show && card.allowFreeText ? "Write an answer in Classic" : "Open in Classic");
    if (fresh() && isQuestion && !waiting && !slot.pending && (slot.uncertain || slot.answered)) {
      slot.uncertain = null;
      slot.answered = false;
      persist();
    }
    keyed(v.choices, show ? options.map((choice, index) => ({ key: `${index}:${choice}`, choice })) : [],
      ({ choice }) => button(choice, () => answer(v, choice), "mc-control mc-choice"), (choice) => {
        choice.disabled = !fresh() || Boolean(slot.pending || slot.answered || (slot.uncertain && !slot.reviewed));
      });
    v.actionPanel.hidden = !show;
    v.actionStatus(slot.pending ? "Sending answer…" : slot.answered ? "Answer accepted. Waiting for the board to update." :
      !fresh() ? "Waiting for a fresh board connection." : "");
    paintMessages(v, html ? {} : card);
    paintGroups(v.groups, [{ key: "owner", label: "Related thread", rows: owner ? [rowFor(owner, threadState(owner))] : [] }]);
  }

  function answer(v, choice) {
    const card = record(v.route.id);
    const { slot } = v;
    if (view !== v || !fresh() || !card || !needsAnswer(card) || !choicesOf(card).includes(choice) || slot.pending || slot.answered ||
      (slot.uncertain && !slot.reviewed)) return;
    void write(v, "/answer", { cardId: card.id, answer: choice }, { text: choice }, (data) => {
      if (data?.cardId !== card.id) return false;
      slot.answered = true;
    });
  }

  function openThread(v) {
    if (!v.slot.created || !thread(v.slot.created)) return;
    const id = v.slot.created;
    v.slot.created = "";
    v.openCreated = false;
    persist();
    navigate({ kind: "thread", id });
  }

  function paintNew(v) {
    const created = v.slot.created;
    if (created && v.openCreated && !v.composing && !v.composingTitle && fresh() && thread(created)) {
      queueMicrotask(() => {
        if (view === v && v.openCreated && !v.composing && !v.composingTitle && fresh()) openThread(v);
      });
    }
    text(v.created, created ? (thread(created) ? "Thread created." : "Thread created. Waiting for it to appear on the board.") : "");
    v.open.hidden = !created || !thread(created);
    v.another.hidden = !created;
    v.name.readOnly = (board.status === "signed-out" || Boolean(created)) && !v.composingTitle;
    paintComposer(v);
  }

  function mount(route, restoreOffset) {
    const node = el("section", "mc-screen");
    const scroll = el("div", "mc-scroll mobile-scroll");
    scroll.dataset.mobileScroll = "";
    node.append(scroll);
    const v = { route, scroll };
    if (route.kind === "threads" || route.kind === "cards") {
      scroll.classList.add("mc-board-scroll");
      scroll.append(el("h1", "mc-board-title", "Board"));
      v.groups = el("div", "");
      v.empty = el("p", "mc-muted");
      scroll.append(v.groups, v.empty);
      v.cardActions = mountBoardCardActions({ root: node, request, record, fresh });
    } else if (route.kind === "new-thread") {
      v.slot = slotFor("new-thread");
      mast(scroll, "Workspace", "New thread", "Create a thread first, then choose its settings in Quick and send your draft.");
      const label = el("label", "mc-label", "Thread title (optional)");
      v.name = el("input", "studio-control mc-thread-name");
      v.name.maxLength = 200;
      v.name.value = v.slot.title ?? "";
      const touchTitle = () => { v.slot.titleRevision = (v.slot.titleRevision ?? 0) + 1; };
      v.name.addEventListener("compositionstart", () => {
        touchTitle();
        v.composingTitle = true;
        dictation.cancel(v);
        paintComposer(v);
      });
      const editTitle = () => { touchTitle(); v.slot.title = v.name.value; persist(); };
      v.name.addEventListener("compositionend", () => {
        v.composingTitle = false;
        editTitle();
        if (view === v) paintNew(v);
      });
      v.name.addEventListener("input", editTitle);
      label.append(v.name);
      v.created = el("p", "mc-muted");
      v.open = button("Open thread", () => openThread(v));
      v.another = button("Start another thread", () => { v.slot.created = ""; v.openCreated = false; persist(); paint(); });
      scroll.append(label, v.created, v.open, v.another);
      node.append(addComposer(v));
    } else {
      const inThread = route.kind === "thread";
      v.slot = slotFor(`${route.kind}:${route.id}`);
      v.missing = el("div", "mc-mast");
      v.missingTitle = el("h1", "");
      v.missing.append(v.missingTitle);
      if (inThread) {
        v.missingNote = el("p", "mc-muted", "It may have been closed or removed from this workspace.");
        v.missing.append(v.missingNote);
        addRecovery(v);
      }
      v.missing.append(button(inThread ? "Back to Threads" : "Back to Cards",
        () => navigate({ kind: inThread ? "threads" : "cards" })));
      v.detail = el("div", "mc-detail");
      scroll.append(v.missing, v.detail);
      if (inThread) {
        v.badge = el("p", "mc-pill");
        v.detail.append(v.badge);
      }
      v.head = mast(v.detail, inThread ? "Thread" : "Card", "");
      if (inThread) {
        v.empty = el("p", "mc-muted", "No messages yet.");
        v.detail.append(v.empty);
        v.controls = el("div", "mc-thread-controls");
        v.reading = restoreOffset !== undefined;
        v.restoreOffset = restoreOffset;
        v.jump = button("Jump to latest", () => { v.reading = false; syncLatest(v); }, "mc-control mc-jump");
        v.jump.hidden = true;
        v.controls.append(v.jump, addComposer(v));
        node.append(v.controls);
        mountThreadActions(v, node);
        const reconcile = () => { readPosition(v); syncLatest(v); };
        scroll.addEventListener("scroll", reconcile);
        v.resize = new ResizeObserver(reconcile);
        v.resize.observe(scroll);
      } else {
        const body = v.body = el("div", "mc-body");
        v.markdown = el("div", "mc-markdown");
        v.fallback = el("p", "mc-prose");
        v.answer = el("p", "mc-prose");
        v.classic = el("a", "mc-control studio-focus", "Open in Classic");
        v.classic.href = classicHref;
        v.choices = el("div", "mc-choices");
        v.actionPanel = el("div", "");
        v.actionStatus = addActionStatus(v.actionPanel, v, ANSWER_UNKNOWN, "I checked the question and want to try again.", true);
        body.append(v.markdown, v.fallback, v.answer, v.classic, v.choices, v.actionPanel);
        v.detail.append(body);
      }
      v.messages = el("div", "mc-messages");
      v.groups = el("div", "mc-related");
      v.detail.append(...(inThread ? [v.groups, v.messages] : [v.messages, v.groups]));
      if (inThread) {
        v.dots = el("div", "mc-bubble mc-pi mc-typing-dots");
        v.dots.hidden = true;
        v.dots.setAttribute("role", "img");
        v.dots.append(...Array.from({ length: 3 }, () => el("span", "")));
        v.detail.append(v.dots);
      }
    }
    root.replaceChildren(node);
    return v;
  }

  function paint() {
    if (!view) return;
    if (dictation.owns(view) && !canDictate(view)) dictation.cancel(view);
    const route = view.route;
    if ((route.kind === "thread" && !thread(route.id)) || (route.kind === "card" && (!record(route.id) || isThread(record(route.id))))) playback.stop();
    if (route.kind === "new-thread") paintNew(view);
    else if (route.kind === "card") paintCard(view);
    else {
      const cards = Array.from(board?.cards.values() ?? []).sort(recentFirst);
      if (route.kind === "thread") paintThread(view, cards);
      else paintBoard(view, cards);
    }
  }

  return {
    readingOffset,
    pager,
    pickAttachments,
    update(route, nextBoard, restoreOffset) {
      if (destroyed) return;
      const signedOut = nextBoard.status === "signed-out" && board?.status !== "signed-out";
      const changedRoute = view?.route.kind !== route?.kind || view?.route.id !== route?.id;
      if (signedOut) {
        if (!changedRoute) restoreOffset = readingOffset();
        clearDrafts();
      }
      board = nextBoard;
      if (fresh()) sawSnapshot = true;
      if (changedRoute || signedOut) {
        view?.cardActions?.destroy();
        view?.destroyThreadActions?.();
        view?.quotaRead?.abort();
        stickers.dismiss();
        stopVoice();
        view?.resize?.disconnect();
        view = ROUTES.has(route?.kind) ? mount(route, restoreOffset) : null;
        if (!view) root.replaceChildren();
      }
      paint();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view?.cardActions?.destroy();
      view?.destroyThreadActions?.();
      view?.quotaRead?.abort();
      stickers.destroy();
      stopVoice();
      view?.resize?.disconnect();
      abortPending();
      clearTimeout(exitTimer);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("click", classicExit, true);
      root.removeEventListener("click", openCardReference);
      window.removeEventListener("pagehide", stopVoice);
      window.removeEventListener("beforeunload", beforeUnload);
      view = null;
      root.replaceChildren();
    },
  };
}
