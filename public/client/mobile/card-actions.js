import { mountItemWheel } from "./item-wheel.js";

function el(tag, cls, content) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (content) node.textContent = content;
  return node;
}

function button(label, action, cls = "") {
  const node = el("button", `mc-control studio-focus ${cls}`, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

const counted = (count, label) => `${count} ${label}${count === 1 ? "" : "s"}`;

function previewContent(preview) {
  const list = el("ul", "mc-delete-impact");
  const add = line => list.append(el("li", "", line));
  add(`Conversation and ${counted(preview.cards, "owned card")}`);
  if (preview.closedCards) add(`${counted(preview.closedCards, "closed card")} will no longer be recoverable`);
  if (preview.path) add(`Working folder: ${preview.path}`);
  if (preview.branch) add(`Local branch: ${preview.branch}`);
  if (preview.running) add("The running thread will be stopped.");
  if (preview.dirty) add(counted(preview.dirty, "uncommitted file"));
  if (preview.commits) add(`${counted(preview.commits, "commit")} beyond ${preview.base || "the base branch"}`);
  if (preview.ignored) add(`${counted(preview.ignored, "ignored item")} in the working folder`);
  const details = el("details", "mc-delete-work");
  details.append(el("summary", "", "Show files and changes"));
  const named = (label, names) => {
    if (!names?.length) return;
    details.append(el("p", "", label));
    const items = el("ul", "");
    for (const name of names) items.append(el("li", "", name));
    details.append(items);
  };
  if (Array.isArray(preview.new)) named("New files and folders", preview.new);
  else if (preview.new) details.append(el("p", "", counted(preview.new, "new item")));
  named("Ignored files and folders", preview.ignoredNames);
  if (preview.diff) details.append(el("pre", "", preview.diff));
  if (preview.trunc) details.append(el("p", "", "The diff was shortened. More changes may be removed."));
  return [el("p", "mc-delete-warning", "You can’t undo this."), list,
    ...(preview.note ? [el("p", "mc-muted", preview.note)] : []), ...(details.childElementCount > 1 ? [details] : [])];
}

/** Actions for the Board list. The event stream, not the write response, owns the rows. */
export function mountBoardCardActions({ root, request, record, fresh }) {
  let busy = false;
  let destroyed = false;
  let lastClosed;
  let pending;

  const notice = el("div", "mc-board-notice");
  const status = el("p", "");
  status.setAttribute("role", "status");
  const undo = button("Undo", undoClose);
  notice.append(status, undo);
  notice.hidden = true;
  const dialog = el("dialog", "mc-delete-sheet");
  const title = el("h2", "", "Delete thread permanently?");
  title.id = "mc-delete-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const name = el("p", "mc-muted");
  const body = el("div", "mc-delete-body");
  const error = el("p", "mc-delete-error");
  error.setAttribute("role", "status");
  const footer = el("div", "mc-delete-footer");
  const cancel = button("Cancel", () => { if (!busy) dialog.close(); });
  const confirm = button("Delete permanently", deleteThread, "mc-delete-confirm");
  footer.append(cancel, confirm);
  dialog.append(title, name, body, error, footer);
  root.append(notice, dialog);
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => { if (!dialog.open) pending = undefined; });

  function sync() {
    const live = fresh();
    undo.disabled = !live || busy;
    cancel.disabled = busy;
    confirm.disabled = !live || busy || !pending?.key || !record(pending.id);
    if (!live) wheel.dismiss();
  }

  function notify(message, undoId) {
    lastClosed = undoId;
    status.textContent = message;
    undo.hidden = !undoId;
    notice.hidden = !message;
  }

  async function write(path, options) {
    busy = true;
    sync();
    try {
      return await request(path, { method: "POST", ...options });
    } finally {
      busy = false;
      if (!destroyed) sync();
    }
  }

  async function closeItem(id, isThread) {
    const result = await write("/close", { body: { cardId: id } });
    if (destroyed) return;
    if (result.outcome === "ok" && result.data?.closed === id) {
      const message = isThread ? (result.data.kept ? "Thread card closed. Its cards are still on the board." : "Thread card closed.") : "Card closed.";
      notify(message, id);
    } else notify(result.outcome === "rejected" ? result.error : "Close not confirmed. Check the board before trying again.");
  }

  async function undoClose() {
    if (!lastClosed || !fresh() || busy) return;
    const id = lastClosed;
    const result = await write("/undo", { query: { expected: id } });
    if (destroyed) return;
    notify(result.outcome === "ok" && result.data?.restored === id ? "Card restored." : result.outcome === "rejected"
      ? result.status === 409 ? "That close is no longer available to undo." : result.error
      : "Undo not confirmed. Check the board.");
  }

  async function previewThread(card) {
    const target = pending = { id: card.id };
    name.textContent = card.title || "Untitled thread";
    body.replaceChildren(el("p", "mc-muted", "Checking what will be removed…"));
    error.textContent = "";
    sync();
    dialog.showModal();
    cancel.focus();
    const result = await request("/remove/preview", { method: "POST", body: { card: card.id } });
    if (destroyed || pending !== target || !dialog.open) return;
    const preview = result.data;
    if (result.outcome !== "ok" || preview?.thread?.id !== card.id || !preview.previewKey) {
      body.replaceChildren(el("p", "mc-delete-error", result.error || "Could not verify what would be removed."));
      return;
    }
    target.key = preview.previewKey;
    name.textContent = preview.thread.title || name.textContent;
    body.replaceChildren(...previewContent(preview));
    sync();
  }

  async function deleteThread() {
    if (confirm.disabled) return;
    const { id, key } = pending;
    pending.key = undefined;
    const result = await write("/remove", { body: { card: id, previewKey: key } });
    if (destroyed) return;
    if (result.outcome === "ok" && result.data?.thread?.id === id && Array.isArray(result.data.steps)) {
      const failures = result.data.steps.filter(step => !step.ok);
      dialog.close();
      notify(failures.length ? `Thread removed. Cleanup incomplete: ${failures.map(step => step.note || step.what).join("; ")}` : "Thread permanently deleted.");
      return;
    }
    error.textContent = result.outcome === "rejected" ? result.error : "Deletion not confirmed. Check the board and working folder before trying again.";
    cancel.focus();
  }

  function canOpen(row) {
    return fresh() && !busy && !dialog.open && Boolean(record(row.dataset.itemWheel));
  }

  const wheel = mountItemWheel({
    root,
    allowHold: (_event, row) => canOpen(row),
    notify,
    actionsFor(row) {
      if (!canOpen(row)) return [];
      const card = record(row.dataset.itemWheel);
      const isThread = card.type === "sticky";
      const actions = [{ label: isThread ? "Close thread card" : "Close card", run: () => { if (canOpen(row)) return closeItem(card.id, isThread); } }];
      if (isThread) actions.push({ label: "Delete thread…", run: () => { if (canOpen(row)) return previewThread(card); } });
      return actions;
    },
  });
  root.addEventListener("keydown", event => {
    const row = event.target.closest?.("[data-item-wheel]");
    if (row && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) && canOpen(row)) {
      event.preventDefault();
      wheel.openFor(row);
    }
  });
  return {
    sync,
    destroy() {
      destroyed = true;
      wheel.destroy();
      if (dialog.open) dialog.close();
    },
  };
}
