"use strict";
import { groupPath, settingsWriteBody } from "./client/settings-tree.js";
import { dictationLanguageField, readDictationLanguage, subscribeToDictationLanguage, writeDictationLanguage } from "./client/dictation-preference.js";
/**
 * The shelf: one column of workspaces, one dual-purpose omnibar, and a settings page rendered from the
 * JSON document the daemon serves at /settings/defaults. It never becomes a board — a workspace is a
 * page, not a state. The settings tree's dotted path and write body are this page's and the board's
 * one helper, so the two surfaces cannot drift on either.
 */
(() => {
  // No token rides on a request: the browser's session cookie is the credential, and the daemon
  // set it when the link pi printed was first opened.

  /** Where the human left the settings tree, one entry per dotted group path. */
  const COLLAPSE_KEY = "pi-studio.settings.collapsed.v1";
  /** How the shelf orders its rows: recent, oldest, name-asc or name-desc. */
  const SORT_KEY = "pi-studio.welcome.sort.v1";
  /** Unsaved prompt text, one entry per field id: the page is reloaded far more often than it is closed. */
  const DRAFTS_KEY = "pi-studio.welcome.drafts.v1";
  /** How long a keystroke's draft waits before the store is written; a human types next faster than this. */
  const DRAFT_WRITE_MS = 400;
  /** A prompt box grows with its text to this height and scrolls after it: ten whole files are not a page. */
  const PROMPT_MAX_H = 26 * 17 + 12;

  const nodes = {
    brand: document.getElementById("mastheadContext"),
    sep: document.getElementById("mastheadSep"),
    back: document.getElementById("backToShelfBtn"),
    door: document.getElementById("openSettingsBtn"),
    shelfView: document.getElementById("shelfView"),
    settingsView: document.getElementById("settingsView"),
    omni: document.getElementById("omniInput"),
    modeBadge: document.getElementById("omniModeBadge"),
    browse: document.getElementById("browseBtn"),
    folderPicker: document.getElementById("folderPicker"),
    folderPickerBackdrop: document.getElementById("folderPickerBackdrop"),
    folderPickerClose: document.getElementById("folderPickerClose"),
    folderPickerUp: document.getElementById("folderPickerUp"),
    folderPickerHome: document.getElementById("folderPickerHome"),
    folderPickerPath: document.getElementById("folderPickerPath"),
    folderPickerFilter: document.getElementById("folderPickerFilter"),
    folderPickerDots: document.getElementById("folderPickerDots"),
    folderPickerStatus: document.getElementById("folderPickerStatus"),
    folderPickerList: document.getElementById("folderPickerList"),
    folderPickerEmpty: document.getElementById("folderPickerEmpty"),
    folderPickerCancel: document.getElementById("folderPickerCancel"),
    folderPickerSelect: document.getElementById("folderPickerSelect"),
    sort: document.getElementById("sortSelect"),
    pathRow: document.getElementById("pathActionRow"),
    pathLabel: document.getElementById("pathActionLabel"),
    pathText: document.getElementById("pathActionText"),
    list: document.getElementById("wsList"),
    empty: document.getElementById("emptyShelf"),
    emptyTitle: document.getElementById("emptyTitle"),
    emptyCopy: document.getElementById("emptyCopy"),
    readout: document.getElementById("selectedPathReadout"),
    docTitle: document.getElementById("docTitle"),
    docVersion: document.getElementById("docVersion"),
    docHelp: document.getElementById("docHelp"),
    saveStatus: document.getElementById("saveStatus"),
    foldAll: document.getElementById("toggleAllGroupsBtn"),
    tree: document.getElementById("settingsTree"),
    settingsReadout: document.getElementById("settingsFootReadout"),
    pluginRows: document.getElementById("pluginRows"),
    pluginCount: document.getElementById("pluginCount"),
    pluginNote: document.getElementById("plNote"),
  };

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // ---------- markdown in the prompt box -----------------------------------
  //
  // A prompt is markdown and its box shows it as markdown with the markers still on show: `**bold**`
  // reads bold and keeps its asterisks, `## Title` reads as a heading and keeps its hashes. One textarea
  // holds the caret; a mirror behind it draws the same characters styled. Every character is escaped
  // before a span goes round it, so a prompt can never add an element of its own.

  /** The four characters a prompt may type that html would otherwise read. */
  function escaped(text) {
    return text.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]);
  }

  /** Bold, italics, a card key and a link, inside text already escaped. */
  function markWords(text) {
    return text
      .replace(/(\*\*[^*\n]+\*\*)/g, '<span class="md-strong">$1</span>')
      .replace(/(^|[\s(])(\*[^*\n]+\*)(?![*])/g, '$1<span class="md-em">$2</span>')
      .replace(/(\[\[[^\]\n]+\]\])/g, '<span class="md-key">$1</span>')
      .replace(/(\[[^\]\n]+\]\([^)\s]+\))/g, '<span class="md-link">$1</span>');
  }

  /** Inline code is drawn as code and holds nothing else: a `**` inside backticks stays two asterisks. */
  function markInline(text) {
    return text
      .split(/(`[^`\n]+`)/g)
      .map((piece) => (piece.startsWith("`") ? `<span class="md-code">${piece}</span>` : markWords(piece)))
      .join("");
  }

  /** One line: a fence, a heading, a list item or a quote keeps its marker and tints what follows. */
  function markLine(line) {
    const safe = escaped(line);
    if (/^\s*```/.test(safe)) return `<span class="md-fence">${safe}</span>`;
    const head = /^(#{1,6})(\s+)([\s\S]*)$/.exec(safe);
    if (head) {
      const level = Math.min(head[1].length, 3);
      return `<span class="md-h md-h${level}"><span class="md-mark">${head[1]}</span>${head[2]}${markInline(head[3])}</span>`;
    }
    const item = /^(\s*)([-*+]|\d+[.)])(\s+)([\s\S]*)$/.exec(safe);
    if (item) return `${item[1]}<span class="md-mark">${item[2]}</span>${item[3]}${markInline(item[4])}`;
    const quote = /^(\s*)(&gt;\s?)([\s\S]*)$/.exec(safe);
    if (quote) return `${quote[1]}<span class="md-mark">${quote[2]}</span><span class="md-quote">${markInline(quote[3])}</span>`;
    return markInline(safe);
  }

  /** The mirror's html. The closing newline keeps a last empty line, which html would otherwise drop. */
  function markPrompt(text) {
    return `${text.split("\n").map(markLine).join("\n")}\n`;
  }

  /** `1,487 B · 38 lines`: a prompt is a file a thread reads whole, so its size is worth seeing. */
  function sizeLine(text) {
    const bytes = new TextEncoder().encode(text).length;
    const lines = text ? text.split("\n").length : 0;
    return `${bytes.toLocaleString()} B · ${lines} line${lines === 1 ? "" : "s"}`;
  }

  /**
   * Insert at the caret through the editing command, so one press of a key stays one step of undo; a
   * plain splice into `value` would throw the browser's undo stack away. The fallback fires the same
   * `input` event, because every reader of this box — drafts, dirty state, the mirror — listens for it.
   */
  function insertAt(area, text) {
    if (document.execCommand && document.execCommand("insertText", false, text)) return;
    area.setRangeText(text, area.selectionStart, area.selectionEnd, "end");
    area.dispatchEvent(new Event("input"));
  }

  /**
   * The keys that keep a hand on the keyboard in a markdown box: Tab indents instead of leaving the
   * field, Enter carries a list on, and ⌘B/⌘I wrap the selection in the markers the mirror then draws.
   */
  function markdownKeys(area) {
    area.addEventListener("keydown", (event) => {
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
      if (event.key === "Tab" && plain) {
        event.preventDefault();
        if (event.shiftKey) outdentLine(area);
        else insertAt(area, "  ");
        return;
      }
      if (event.key === "Enter" && plain && !event.shiftKey) {
        const from = area.value.lastIndexOf("\n", area.selectionStart - 1) + 1;
        const item = /^(\s*)([-*+]|(\d+)[.)])(\s+)(\S?)/.exec(area.value.slice(from, area.selectionStart));
        if (!item) return;
        event.preventDefault();
        if (!item[4]) {
          // Enter on an item with nothing after its marker ends the list rather than adding another.
          area.setRangeText("", from, area.selectionStart, "end");
          area.dispatchEvent(new Event("input"));
          return;
        }
        const next = item[3] ? `${Number(item[3]) + 1}.` : item[2];
        insertAt(area, `\n${item[1]}${next} `);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const marker = event.key.toLowerCase() === "b" ? "**" : event.key.toLowerCase() === "i" ? "*" : "";
        if (!marker) return;
        event.preventDefault();
        const from = area.selectionStart;
        const to = area.selectionEnd;
        area.setRangeText(`${marker}${area.value.slice(from, to)}${marker}`, from, to, "end");
        // The words stay selected, so the next look at them is the marker going round them.
        area.setSelectionRange(from + marker.length, to + marker.length);
        area.dispatchEvent(new Event("input"));
      }
    });
  }

  /** Shift+Tab in a single-level list: the two spaces the caret sits behind go, and the caret follows. */
  function outdentLine(area) {
    const from = area.value.lastIndexOf("\n", area.selectionStart - 1) + 1;
    const head = /^ {1,2}/.exec(area.value.slice(from, area.selectionStart));
    if (!head) return;
    area.setRangeText("", from, from + head[0].length, "end");
    area.dispatchEvent(new Event("input"));
  }

  /** Every prompt box drawn in the tree, so a narrower window can re-wrap them all at once. */  const repaintPrompts = new Set();
  window.addEventListener("resize", () => {
    for (const repaint of repaintPrompts) repaint();
  });
  // A group that opens gives its prompts a layout for the first time. `toggle` does not bubble, but it
  // still reaches a listener in the capture phase, and that is where the boxes measure themselves.
  nodes.tree.addEventListener("toggle", () => {
    for (const repaint of repaintPrompts) repaint();
  }, true);

  // ---------- the shelf ----------------------------------------------------

  /** @type {any[]} */
  let workspaces = [];
  let selectedId = null;
  /** How the shelf orders its rows, kept between visits like the settings tree. */
  const SORT_MODES = ["recent", "oldest", "name-asc", "name-desc"];
  let sortMode = (() => {
    try {
      const saved = localStorage.getItem(SORT_KEY);
      return SORT_MODES.includes(saved) ? saved : "recent";
    } catch {
      return "recent";
    }
  })();

  /** When a row was last touched: its last activity, else when its folder was opened — the row's own age. */
  function lastTouched(workspace) {
    return workspace.lastActivity?.at ?? workspace.openedAt ?? 0;
  }

  /**
   * The rows in the chosen order. Scratch stays first in every order: it is the throwaway row, not
   * one of the projects being sorted. Name ties break by folder, so the order is stable.
   */
  function sortedWorkspaces() {
    const scratch = workspaces.filter((workspace) => workspace.scratch);
    const rest = workspaces.filter((workspace) => !workspace.scratch);
    if (sortMode === "name-asc" || sortMode === "name-desc") {
      const direction = sortMode === "name-asc" ? 1 : -1;
      rest.sort((a, b) => direction * a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.folder.localeCompare(b.folder));
    } else {
      const direction = sortMode === "recent" ? -1 : 1;
      rest.sort((a, b) => direction * (lastTouched(a) - lastTouched(b)) || a.folder.localeCompare(b.folder));
    }
    return [...scratch, ...rest];
  }
  /** The daemon's own words for the last refusal, shown on the path line until the next keystroke. */
  let pathError = "";
  /** One open at a time: the button and Enter are two doors to the same call, and a second press must not post twice. */
  let openingPath = false;
  /** Set when the workspace list could not be read: the empty shelf says so rather than lying. */
  let listError = "";
  let view = "shelf";

  /** A path-shaped entry is a folder to open, not a filter: the shapes a shell would accept. */
  function looksLikePath(text) {
    return text.startsWith("/") || text.startsWith("~/") || text.startsWith("./");
  }

  /** The thread that is running, if one is: its title is the honest one-line answer to "what is this". */
  function busyThread(workspace) {
    return (workspace.threads || []).find((thread) => thread.status === "running") ?? null;
  }

  /** Running thread title, or the folder it holds — the same line in both states, never empty. */
  function contextLine(workspace) {
    return busyThread(workspace)?.title || workspace.folder;
  }

  /** Everything a typed filter may match, so a thread title finds the workspace it runs in. */
  function haystack(workspace) {
    return [workspace.name, workspace.folder, ...(workspace.threads || []).map((thread) => thread.title)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  }

  function age(ms) {
    if (!ms) return "";
    const seconds = Math.round((Date.now() - ms) / 1000);
    if (seconds < 90) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
  }

  /** How long the scratch row's empty button stays armed: a second press inside this window does it. */
  const EMPTY_ARM_MS = 4000;
  /**
   * The press state, held by workspace id rather than on the button. A live update from the daemon rebuilds
   * every row, and a deadline or a request in flight that lived on the old button would be thrown away with
   * it — the arming would vanish, or a second press would start a second delete.
   */
  const emptyArmed = new Map();
  const emptyPending = new Set();
  let emptyPaint = 0;

  /** One button drawn from the state, whichever row is holding it at the moment. */
  function paintEmpty(button, id) {
    const pending = emptyPending.has(id);
    const armed = !pending && (emptyArmed.get(id) || 0) > Date.now();
    button.disabled = pending;
    button.classList.toggle("is-armed", armed);
    button.textContent = pending ? "emptying" : armed ? "empty?" : "empty";
    button.dataset.armed = armed ? "yes" : "";
  }

  /** Every scratch button on screen, which is how a rebuilt row gets the state the old one had. */
  function paintEmptyRows() {
    for (const button of nodes.list.querySelectorAll(".ws-empty")) paintEmpty(button, button.dataset.id);
  }

  /**
   * Emptying the scratch row takes two presses. The first arms the button and says so; the second clears
   * the board and deletes everything in the folder. One press is a whole folder of files plus every card
   * on that board, which is too much for a slip of the mouse, and a browser dialog would be a second
   * language for the one thing this page never otherwise asks.
   */
  async function emptyScratch(workspace) {
    const id = workspace.id;
    if (emptyPending.has(id)) return;
    if ((emptyArmed.get(id) || 0) <= Date.now()) {
      emptyArmed.set(id, Date.now() + EMPTY_ARM_MS);
      paintEmptyRows();
      clearTimeout(emptyPaint);
      // One timer for the page: it repaints whatever is on screen, so a row rebuilt in the meantime is drawn
      // from the same deadline as the one that was pressed.
      emptyPaint = setTimeout(paintEmptyRows, EMPTY_ARM_MS + 20);
      return;
    }
    emptyArmed.delete(id);
    emptyPending.add(id);
    paintEmptyRows();
    pathError = "";
    let done = true;
    try {
      const response = await fetch(`/scratch/empty?${qs()}`, { method: "POST" });
      if (!response.ok) throw new Error((await response.text()).slice(0, 140) || response.statusText);
    } catch (error) {
      done = false;
      pathError = `could not empty the scratch folder: ${error.message || error}`;
    } finally {
      // A press that failed puts its button back, usable, beside the reason: the next thing the human does is
      // try again. A press that worked reloads, so the rows on screen are the ones the daemon now has.
      emptyPending.delete(id);
      paintEmptyRows();
      applyFilter();
      if (done) await load();
    }
  }

  /**
   * Removing a row takes two presses, like emptying scratch: the first arms the button and says so.
   * It forgets the workspace from this list only — the folder and its board files stay on disk, so
   * reopening the folder brings the same board back. The button is drawn disabled while a thread is
   * still running on the board, because forgetting it would strand that child outside every list.
   */
  const removeArmed = new Map();
  const removePending = new Set();
  let removePaint = 0;

  function paintRemove(button, id) {
    const pending = removePending.has(id);
    const armed = !pending && (removeArmed.get(id) || 0) > Date.now();
    button.disabled = pending || button.dataset.blocked === "yes";
    button.classList.toggle("is-armed", armed);
    button.textContent = pending ? "removing" : armed ? "remove?" : "remove";
    button.dataset.armed = armed ? "yes" : "";
  }

  function paintRemoveRows() {
    for (const button of nodes.list.querySelectorAll(".ws-remove")) paintRemove(button, button.dataset.id);
  }

  async function removeWorkspace(workspace) {
    const id = workspace.id;
    if (removePending.has(id) || workspace.running) return;
    if ((removeArmed.get(id) || 0) <= Date.now()) {
      removeArmed.set(id, Date.now() + EMPTY_ARM_MS);
      paintRemoveRows();
      clearTimeout(removePaint);
      removePaint = setTimeout(paintRemoveRows, EMPTY_ARM_MS + 20);
      return;
    }
    removeArmed.delete(id);
    removePending.add(id);
    paintRemoveRows();
    pathError = "";
    let done = true;
    try {
      const response = await fetch("/workspace/forget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) throw new Error((await response.text()).slice(0, 140) || response.statusText);
    } catch (error) {
      done = false;
      pathError = `could not remove ${workspace.name} from the list: ${error.message || error}`;
    } finally {
      removePending.delete(id);
      paintRemoveRows();
      applyFilter();
      if (done) await load();
    }
  }

  function rowFor(workspace) {
    const row = el("li", "ws-row");
    row.setAttribute("role", "option");
    row.dataset.id = workspace.id;
    row.dataset.match = haystack(workspace);
    if (workspace.running) row.classList.add("is-running");
    if (workspace.missing) row.classList.add("is-missing");
    if (workspace.scratch) row.classList.add("is-scratch");

    const dot = el("span", "studio-status-dot");
    dot.dataset.state = workspace.missing ? "missing" : workspace.running ? "running" : "idle";
    dot.title = workspace.missing
      ? "folder missing from disk"
      : workspace.running
        ? `${workspace.running} running`
        : `idle · ${workspace.threadCount || 0} thread${workspace.threadCount === 1 ? "" : "s"}`;

    const left = el("div", "ws-left");
    left.append(dot, el("span", "ws-name", workspace.name), el("span", "ws-context", contextLine(workspace)));

    const right = el("div", "ws-right");
    if (workspace.scratch) {
      // The one row that can be thrown away, so it is the one row with a button that throws it away.
      const empty = el("button", "ws-empty", "empty");
      empty.type = "button";
      empty.dataset.id = workspace.id;
      empty.title = "delete everything in the scratch folder and clear its cards";
      paintEmpty(empty, workspace.id);
      empty.addEventListener("click", (event) => {
        event.stopPropagation();
        emptyScratch(workspace);
      });
      empty.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      });
      right.append(empty);
    } else {
      // Every other row can leave the list. The scratch row cannot: it is made again on every read.
      const remove = el("button", "ws-remove", "remove");
      remove.type = "button";
      remove.dataset.id = workspace.id;
      remove.title = workspace.running
        ? "stop the running thread first"
        : "remove from this list only — the folder and its board stay on disk";
      if (workspace.running) remove.dataset.blocked = "yes";
      paintRemove(remove, workspace.id);
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        removeWorkspace(workspace);
      });
      remove.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      });
      right.append(remove);
    }
    if (workspace.missing) right.append(el("span", "sig-missing", "folder missing"));
    else if (workspace.running) right.append(el("span", "sig-running", `${workspace.running} running`));
    else {
      // An idle row says when it was last touched. A workspace nothing has happened in yet was touched
      // when its folder was opened, which is the only age it has; a row with nothing there reads as a
      // row that failed to load.
      const at = workspace.lastActivity?.at ?? workspace.openedAt;
      if (at) right.append(el("span", "sig-quiet", age(at)));
    }
    const glyph = el("span", "enter-glyph", "↵");
    glyph.setAttribute("aria-hidden", "true");
    right.append(glyph);

    row.append(left, right);
    row.addEventListener("click", () => {
      selectedId = workspace.id;
      applyFilter();
      openBoard(workspace.id);
    });
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        selectedId = workspace.id;
        markSelected(workspace.id);
        openBoard(workspace.id);
      }
    });
    return row;
  }

  /**
   * The tab a workspace belongs to. Named, so opening it twice focuses the tab you already have rather
   * than piling up new ones.
   */
  function openBoard(id) {
    const workspace = workspaces.find((candidate) => candidate.id === id);
    if (!workspace || workspace.missing) return;
    const url = `/w/${workspace.id}`;
    const tab = window.open(url, `pi-studio-${workspace.id}`);
    // A tab that already carries this name is only focused, not reloaded, so a board left open from an
    // older build would keep its stale client. Navigating it again costs one reload and means the tab
    // always runs the code the daemon is serving now.
    if (tab) tab.location.replace(url);
  }

  function markSelected(id) {
    for (const row of nodes.list.children) {
      const active = row.dataset.id === id;
      row.setAttribute("aria-selected", String(active));
      row.tabIndex = active ? 0 : -1;
    }
    const selected = workspaces.find((workspace) => workspace.id === id);
    nodes.readout.textContent = selected
      ? selected.missing
        ? `${selected.folder} (missing on disk)`
        : selected.folder
      : "";
    nodes.readout.style.color = selected?.missing ? "var(--bad)" : "";
  }

  /** Filter, selection, path line and footer, from what is on screen right now. No rebuild, no refetch. */
  function applyFilter() {
    const text = nodes.omni.value.trim();
    const query = text.toLowerCase();
    const rows = [...nodes.list.children];
    let shown = 0;
    for (const row of rows) {
      row.hidden = Boolean(query) && !row.dataset.match.includes(query);
      if (!row.hidden) shown++;
    }
    const visible = rows.filter((row) => !row.hidden);
    if (visible.length && !visible.some((row) => row.dataset.id === selectedId)) {
      selectedId = visible[0].dataset.id;
    }
    markSelected(selectedId);

    const isPath = looksLikePath(text);
    nodes.modeBadge.hidden = !isPath;
    nodes.pathRow.hidden = !(isPath || pathError);
    nodes.pathRow.classList.toggle("is-error", Boolean(pathError));
    nodes.pathLabel.textContent = pathError ? "Not opened: " : "Open folder as workspace: ";
    nodes.pathText.textContent = pathError || text;

    nodes.empty.hidden = shown > 0;
    nodes.list.hidden = shown === 0;
    if (shown === 0) {
      if (listError) {
        nodes.emptyTitle.textContent = "Could not read the workspace list.";
        nodes.emptyCopy.textContent = listError;
      } else if (!workspaces.length) {
        nodes.emptyTitle.textContent = "No workspaces opened yet.";
        nodes.emptyCopy.textContent =
          "A workspace is any folder on this machine. Type a path above and press Enter, or press browse… to pick one.";
      } else {
        nodes.emptyTitle.textContent = `No workspace matches “${text}”.`;
        nodes.emptyCopy.textContent = "Press Esc to clear the filter.";
      }
    }
  }

  function paintBrand() {
    if (view === "settings") {
      nodes.sep.textContent = "/";
      nodes.brand.textContent = "settings";
      return;
    }
    nodes.sep.textContent = "·";
    const running = workspaces.reduce((sum, workspace) => sum + (workspace.running || 0), 0);
    // The scratch row is not one of the projects: it is counted on its own, or not at all when the daemon
    // is too old to have one.
    const projects = workspaces.filter((workspace) => !workspace.scratch);
    const scratch = workspaces.some((workspace) => workspace.scratch) ? " + scratch" : "";
    const count = `${projects.length} workspace${projects.length === 1 ? "" : "s"}${scratch}`;
    nodes.brand.replaceChildren(
      document.createTextNode(`${count} · `),
      el("span", running ? "live-count" : "", `${running} running`),
    );
  }

  function adopt(list) {
    // A live update replaces every row, and the empty button is the one control in the list: a human who had
    // it focused gets it back rather than losing their place to the body.
    const focused = document.activeElement?.dataset?.id && (document.activeElement.classList.contains("ws-empty") || document.activeElement.classList.contains("ws-remove")) ? document.activeElement.dataset.id : "";
    workspaces = Array.isArray(list) ? list : [];
    listError = "";
    nodes.list.replaceChildren(...sortedWorkspaces().map(rowFor));
    if (focused) nodes.list.querySelector(`.ws-empty[data-id="${focused}"], .ws-remove[data-id="${focused}"]`)?.focus();
    paintBrand();
    applyFilter();
  }

  async function load() {
    try {
      const response = await fetch("/workspaces");
      if (!response.ok) {
        // A 403 here is the session cookie gone or the token refused, and the daemon's own word for it is
        // "forbidden": the board says the sentence a human can act on, so this page says the same one.
        // When the daemon offers a master password, the unlock page is the sentence instead: its form
        // trades for the same session the printed link would have minted.
        if (response.status === 403 && response.headers.get("x-pi-studio-unlock") === "1") {
          window.location.replace("/unlock?next=" + encodeURIComponent("/"));
          return;
        }
        const said =
          response.status === 403
            ? "session expired or token refused — reopen the link pi printed"
            : (await response.text()).slice(0, 120) || response.statusText;
        throw new Error(said);
      }
      const data = await response.json();
      adopt(data.workspaces);
    } catch (error) {
      listError = `${error.message || error}`;
      workspaces = [];
      nodes.list.replaceChildren();
      paintBrand();
      applyFilter();
    }
  }

  /** Open a folder as a workspace, through the daemon, and then its board. Refusals stay on the line. */
  async function openPath(folder) {
    if (openingPath) return;
    openingPath = true;
    nodes.modeBadge.disabled = true;
    pathError = "";
    applyFilter();
    try {
      const response = await fetch("/workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder }),
      });
      if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
      const data = await response.json();
      nodes.omni.value = "";
      await load();
      if (data.workspace?.id) selectedId = data.workspace.id;
      applyFilter();
      openBoard(data.workspace?.id ?? selectedId);
    } catch (error) {
      pathError = `could not open ${folder}: ${error.message || error}`;
      applyFilter();
    } finally {
      openingPath = false;
      nodes.modeBadge.disabled = false;
    }
  }

  // ---------- the in-tab folder picker -------------------------------------
  //
  // The host dialog (POST /pick-folder) spawns zenity on the daemon's machine: headless hosts have
  // no dialog, and a remote browser would see it open on the wrong display. The picker below reads
  // folders from the daemon's own listing instead, so it works from any browser over any link.

  /** Bumped on every listing request, so a slow answer cannot paint over a newer folder. */
  let pickerSeq = 0;
  /** The last listing the server answered with, or null before the first answer lands. */
  let pickerData = null;
  /** The folder the picker is showing (or last asked for), so filter and dots refetch in place. */
  let pickerPath = "~";
  /** Index of the highlighted folder row, or -1 when nothing is highlighted. */
  let pickerHighlight = -1;

  function folderPickerOpen() {
    return Boolean(nodes.folderPicker) && !nodes.folderPicker.hidden;
  }

  /** Open the picker where the omnibar already points: a typed path, otherwise home. */
  function browse() {
    if (!nodes.folderPicker) return;
    pathError = "";
    applyFilter();
    pickerData = null;
    pickerHighlight = -1;
    pickerPath = looksLikePath(nodes.omni.value.trim()) ? nodes.omni.value.trim() : "~";
    nodes.folderPickerFilter.value = "";
    nodes.folderPickerDots.checked = false;
    nodes.folderPickerStatus.hidden = true;
    nodes.folderPickerStatus.textContent = "";
    nodes.folderPicker.hidden = false;
    nodes.folderPickerFilter.focus();
    nodes.folderPickerUp.disabled = true;
    nodes.folderPickerSelect.disabled = true;
    void loadFolderListing(pickerPath);
  }

  /** Close the picker and hand the keyboard back to the shelf. */
  function closeFolderPicker() {
    if (!folderPickerOpen()) return;
    nodes.folderPicker.hidden = true;
    pickerSeq++;
    nodes.browse.focus();
  }

  /** Read one folder from the daemon. An answer older than the newest request is dropped. */
  async function loadFolderListing(path, opts = {}) {
    if (!folderPickerOpen()) return;
    const { clearFilter = false } = opts;
    if (clearFilter) nodes.folderPickerFilter.value = "";
    const mine = ++pickerSeq;
    const params = new URLSearchParams();
    params.set("path", path);
    const query = nodes.folderPickerFilter.value.trim();
    if (query) params.set("q", query);
    if (nodes.folderPickerDots.checked) params.set("dots", "1");
    nodes.folderPickerPath.textContent = path;
    try {
      const response = await fetch("/browse?" + params.toString());
      if (mine !== pickerSeq) return;
      if (!response.ok) throw new Error((await response.text()).slice(0, 140) || response.statusText);
      const data = await response.json();
      if (mine !== pickerSeq) return;
      pickerData = data;
      pickerPath = data.path;
      renderFolderListing();
    } catch (error) {
      if (mine !== pickerSeq) return;
      nodes.folderPickerStatus.hidden = false;
      nodes.folderPickerStatus.textContent = `could not list ${path}: ${error.message || error}`;
      if (pickerData) nodes.folderPickerPath.textContent = pickerData?.path || pickerPath;
      if (!pickerData) {
        nodes.folderPickerList.replaceChildren();
        nodes.folderPickerList.hidden = true;
        nodes.folderPickerEmpty.hidden = false;
      }
    }
  }

  /** One folder row: a click steps into it, like a workspace row opens its board. */
  function folderRowFor(entry, at) {
    const row = el("li", "folder-picker-row");
    row.setAttribute("role", "option");
    row.dataset.path = entry.path;
    row.append(
      el("span", "folder-picker-glyph", "📁"),
      el("span", "folder-picker-name", entry.name),
      el("span", "folder-picker-row-path", entry.path),
    );
    row.addEventListener("click", () => {
      void loadFolderListing(entry.path, { clearFilter: true });
    });
    row.addEventListener("mouseenter", () => {
      pickerHighlight = at;
      markFolderHighlight();
    });
    return row;
  }

  /** Paint a listing: directories only, the newest answer wins, the highlight starts cleared. */
  function renderFolderListing() {
    const data = pickerData;
    if (!data) return;
    nodes.folderPickerPath.textContent = data.path;
    nodes.folderPickerPath.title = data.path;
    const dirs = (data.entries || []).filter((entry) => entry.dir);
    nodes.folderPickerList.replaceChildren(...dirs.map(folderRowFor));
    pickerHighlight = -1;
    markFolderHighlight();
    nodes.folderPickerList.hidden = dirs.length === 0;
    nodes.folderPickerEmpty.hidden = dirs.length > 0;
    nodes.folderPickerUp.disabled = data.parent === data.path;
    nodes.folderPickerSelect.disabled = !data.path;
    if (data.truncated) {
      nodes.folderPickerStatus.hidden = false;
      nodes.folderPickerStatus.textContent = "showing the first 200 entries — type to filter";
    } else {
      nodes.folderPickerStatus.hidden = true;
      nodes.folderPickerStatus.textContent = "";
    }
  }

  /** Highlight and focus move together, so Enter names the folder the eye is on. */
  function markFolderHighlight() {
    const rows = [...nodes.folderPickerList.children];
    rows.forEach((row, at) => {
      const active = at === pickerHighlight;
      row.classList.toggle("is-highlighted", active);
      row.setAttribute("aria-selected", String(active));
      row.tabIndex = active ? 0 : -1;
    });
    const current = rows[pickerHighlight];
    if (current) current.scrollIntoView({ block: "nearest" });
  }

  function moveFolderHighlight(step) {
    const rows = [...nodes.folderPickerList.children];
    if (!rows.length) return;
    const next = pickerHighlight < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(Math.max(pickerHighlight + step, 0), rows.length - 1);
    pickerHighlight = next;
    markFolderHighlight();
    rows[next].focus();
  }

  /** Enter with nothing highlighted picks the folder that is open. */
  function selectFolder() {
    if (!pickerData?.path) return;
    nodes.omni.value = pickerData.path;
    nodes.folderPicker.hidden = true;
    pickerSeq++;
    applyFilter();
    nodes.omni.focus();
  }

  /** Enter means one thing: open the path if there is one, otherwise the selected workspace. */
  function actOnEnter() {
    const text = nodes.omni.value.trim();
    if (looksLikePath(text)) {
      void openPath(text);
      return;
    }
    const visible = [...nodes.list.children].filter((row) => !row.hidden);
    const chosen = visible.find((row) => row.dataset.id === selectedId) || visible[0];
    if (chosen) {
      openBoard(chosen.dataset.id);
      return;
    }
    if (text) {
      pathError = `“${text}” is not a folder path — one starts with /, ~/ or ./`;
      applyFilter();
    }
  }

  // ---------- the settings page -------------------------------------------

  /** The document exactly as the daemon served it, or null when it could not be read. */
  let doc = null;
  /** field id -> { field, row, error, message, lastGood, set }, so a value can be painted back. */
  const entries = new Map();
  /**
   * field id -> text somebody typed into a prompt textarea and has not saved. The tree is rebuilt from the
   * daemon's document on every visit, so text that only lived in a textarea would be gone after `Esc` and
   * back; it is kept here instead and put back, still marked unsaved, when the view is drawn again. The
   * store reads it back, so a reload is no different from a switch to the shelf and back.
   */
  const drafts = new Map(Object.entries(readDraftStore()));
  /** The pending write of the store, if a keystroke has not been followed by silence yet. */
  let draftWriteTimer = 0;
  /** details element -> { group, preview }, so a closed group's summary follows a change. */
  const previews = new Map();

  subscribeToDictationLanguage((value) => {
    const entry = entries.get(dictationLanguageField.id);
    if (!entry) return;
    const select = entry.row?.querySelector("#field-dictationLanguage");
    if (!select || select.disabled) return;
    if (select.value === value && entry.lastGood === value) return;
    entry.lastGood = value;
    entry.field.value = value;
    entry.set(value);
    clearFieldError(entry);
    refreshPreviews();
  });

  /** The drafts a previous visit left behind, as field id -> text. */
  function readDraftStore() {
    try {
      const kept = JSON.parse(localStorage.getItem(DRAFTS_KEY) || "{}");
      return kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {};
    } catch {
      return {};
    }
  }

  /**
   * The drafts as they stand: an empty map removes the key, so nothing is left behind for a prompt nobody
   * is editing. A field's draft goes when its save is accepted and when `revert` is pressed; a refusal
   * keeps it, because the text is still the human's.
   */
  function saveDrafts() {
    // The timer and a save or a revert write the same thing, so a write made now leaves a pending one nothing
    // to say.
    clearTimeout(draftWriteTimer);
    draftWriteTimer = 0;
    try {
      if (!drafts.size) localStorage.removeItem(DRAFTS_KEY);
      else localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)));
    } catch {
      // A browser that refuses storage still keeps the draft in memory, which is what it did before.
    }
  }

  /**
   * The store, one pause after the keystroke. `input` fires on every character typed or deleted, and each of
   * those used to serialise every dirty prompt into localStorage with nothing reading it in between. Quiet
   * for a moment is what makes the text a draft worth writing; a page that goes away writes what is pending.
   */
  function saveDraftsSoon() {
    clearTimeout(draftWriteTimer);
    draftWriteTimer = setTimeout(saveDrafts, DRAFT_WRITE_MS);
  }

  window.addEventListener("pagehide", () => {
    if (draftWriteTimer) saveDrafts();
  });

  function readCollapseMap() {
    try {
      return JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "{}") || {};
    } catch {
      return {};
    }
  }

  function writeCollapse(path, collapsed) {
    try {
      const map = readCollapseMap();
      map[path] = collapsed;
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(map));
    } catch {
      // A browser that refuses storage still gets a working page; it just forgets the shape.
    }
  }

  /** Every leaf under a group, at any depth: a closed group has to summarise what it hides. */
  function leavesOf(group) {
    const found = [...(group.fields || [])];
    for (const child of group.groups || []) found.push(...leavesOf(child));
    return found;
  }

  function lineOf(field) {
    const labels = Array.isArray(field.labels) ? field.labels : ["off", "on"];
    if (field.type === "credential") return `${field.label}: ${field.value ? "Configured" : "Not configured"}`;
    if (field.type === "toggle") return `${field.label}: ${field.value ? labels[labels.length - 1] : labels[0]}`;
    // A list holds the names that are off, so an empty list is every name on.
    if (field.type === "list") {
      const off = Array.isArray(field.value) ? field.value.length : 0;
      return `${field.label}: ${off ? `${off} off` : "all on"}`;
    }
    // A prompt's value is a whole file, so a folded group names the file and says nothing about its text.
    if (field.type === "prompt") return field.label;
    const value = String(field.value ?? "");
    if (!value) return `${field.label}: ${field.labels?.[field.options?.indexOf("")] || "none"}`;
    const parts = value.split("/");
    return `${field.label}: ${parts.length > 2 ? `${parts[0]}/…/${parts[parts.length - 1]}` : value}`;
  }

  function previewText(group) {
    const leaves = leavesOf(group);
    // A group whose every leaf is a prompt counts them: ten file names in a line that is clipped anyway say
    // less than "10 prompts". A group of settings keeps the `label: value` preview its leaves give. Both
    // rules read the leaves, so a group added to the document tomorrow is summarised without a line here.
    if (leaves.length && leaves.every((field) => field.type === "prompt")) return countLine(leaves.length, group.label);
    return leaves.map(lineOf).join(" · ");
  }

  /**
   * "10 prompts", "1 prompt": the noun is the group's own label, and a label whose singular is not its
   * plural minus an `s` is spelled out below. A label nobody spelled out stays as it is, because slicing
   * `-ies` or `-es` produces a word nobody wrote.
   */
  const SINGULARS = { prompts: "prompt" };
  function countLine(count, label) {
    const noun = String(label || "item").toLowerCase();
    return count === 1 ? `1 ${SINGULARS[noun] ?? noun}` : `${count} ${noun}`;
  }

  /** The footer's readout: how many prompts are waiting to be saved, or what the page does when none are. */
  function readoutText(fallback) {
    if (!drafts.size) return fallback;
    return `unsaved · ${drafts.size} prompt${drafts.size === 1 ? "" : "s"} kept`;
  }

  function refreshPreviews() {
    for (const { group, preview } of previews.values()) preview.textContent = previewText(group);
  }

  function setSaved(state, text) {
    nodes.saveStatus.dataset.state = state;
    nodes.saveStatus.textContent = text;
  }

  /** The badge for text somebody typed and did not save, which came back with it across a view switch. */
  function draftBadge() {
    if (!drafts.size) return ["", ""];
    if (drafts.size > 1) return ["dirty", `not saved · ${drafts.size} prompts`];
    const entry = entries.get(drafts.keys().next().value);
    return ["dirty", `not saved · ${entry?.field.label ?? "a prompt"}`];
  }

  function showFieldError(entry, message) {
    entry.message.textContent = message;
    entry.error.hidden = false;
    entry.row.classList.add("has-error");
  }

  function clearFieldError(entry) {
    entry.error.hidden = true;
    entry.row.classList.remove("has-error");
  }

  /**
   * A field written through the route its own `write` names. `paint` is the field's own badge: only a
   * prompt carries one, because only a prompt is saved by a press rather than on change.
   */
  async function commitWrite(entry, value, paint = () => {}) {
    const field = entry.field;
    const write = field.write;
    if (!write?.route) return;
    const method = write.method || "POST";
    const route = write.route;
    const body = settingsWriteBody(field, value);
    paint("saving…", "dirty");
    setSaved("dirty", `saving… · ${field.label}`);
    try {
      const response = await fetch(route, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const reason = (await response.text()).slice(0, 160) || response.statusText;
        showFieldError(entry, `${response.status} ${reason}`);
        setSaved("error", `not saved · ${field.label}`);
        nodes.settingsReadout.textContent = `${method} ${write.route} → ${response.status} · ${field.label}`;
        paint("not saved", "error");
        return;
      }
      await response.json();
      // The daemon keeps the bytes it was given, so what it accepted is what the field holds now.
      entry.lastGood = value;
      field.value = value;
      clearFieldError(entry);
      setSaved("saved", `saved · ${field.label}`);
      nodes.settingsReadout.textContent = `${method} ${write.route} → 200 · ${field.label}`;
      paint("saved", "saved");
      refreshPreviews();
    } catch (error) {
      showFieldError(entry, `${error.message || error}`);
      setSaved("error", `not saved · ${field.label}`);
      nodes.settingsReadout.textContent = `not saved · ${field.label}`;
      paint("not saved", "error");
    }
  }

  /** The route a field's values come from, as one muted tag; `wording` says what the route holds. */
  function sourceTag(field, wording, route = field.source) {
    const tag = el("span", "cfg-source-tag", route);
    tag.title = `${wording} ${route}`;
    return tag;
  }

  /**
   * The tools a `list` field offers, as the daemon sees them: pi's own four by name, and the extension
   * folders installed on this machine. Read on the first list drawn and kept, because only a daemon
   * restart with a new extension installed changes the answer.
   */
  let toolCatalogue = null;
  let toolsTrouble = "";

  /** What `/models` answers, read on the first model field drawn and kept. */
  let modelCatalogue = null;
  let modelsTrouble = "";

  async function loadModels() {
    if (modelCatalogue || modelsTrouble) return modelCatalogue;
    try {
      const response = await fetch("/models");
      if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
      modelCatalogue = await response.json();
    } catch (error) {
      modelsTrouble = error.message || String(error);
    }
    return modelCatalogue;
  }

  /**
   * The `provider/model` choices a model field offers: pi's scoped models when pi scopes any, otherwise
   * every model this machine can run — the same list the board's model picker starts from.
   */
  function modelChoices() {
    if (!modelCatalogue) return [];
    const listed = Array.isArray(modelCatalogue.scoped) && modelCatalogue.scoped.length ? modelCatalogue.scoped : modelCatalogue.models || [];
    return listed.map((one) => `${one.provider}/${one.model}`);
  }

  async function loadTools() {
    if (toolCatalogue || toolsTrouble) return toolCatalogue;
    try {
      const response = await fetch("/tools");
      if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
      toolCatalogue = await response.json();
    } catch (error) {
      toolsTrouble = error.message || String(error);
    }
    return toolCatalogue;
  }

  /**
   * Which of the route's lists a field offers. The route answers the built-in tools and the installed
   * extensions side by side, and the leaf's own `from` says which of the two it keeps names out of. A
   * document that does not say reads as the built-in tools, which is what it offered before it could.
   */
  function offeredNames(field, catalogue) {
    if (!catalogue) return [];
    if (field.from === "extensions") return (catalogue.extensions ?? []).map((one) => one.name);
    return catalogue.builtin ?? [];
  }

  /**
   * A `list` field: one chip per name, muted while that name is off and in the accent while it is on. A
   * click flips one name and writes the whole list, because the route holds the list and not one row of
   * it.
   */
  function listControl(field, entry, line) {
    const chips = el("div", "seg-row cfg-chips");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", field.label);
    const paint = () => {
      const off = Array.isArray(field.value) ? field.value : [];
      const names = offeredNames(field, toolCatalogue);
      if (!names.length) {
        chips.replaceChildren(
          el("span", "cfg-field-help", toolsTrouble ? `the list is unavailable: ${toolsTrouble}` : "asking the daemon for its names…"),
        );
        return;
      }
      chips.replaceChildren(
        ...names.map((name) => {
          const on = !off.includes(name);
          const chip = el("button", "", name);
          chip.type = "button";
          chip.disabled = Boolean(field.disabled);
          chip.setAttribute("aria-pressed", String(on));
          chip.title = on ? `${name} is given to a new board` : `${name} is kept from a new board`;
          chip.addEventListener("click", () => {
            const next = on ? [...off, name] : off.filter((one) => one !== name);
            void commitWrite(entry, next).then(paint);
          });
          return chip;
        }),
      );
    };
    paint();
    void loadTools().then(() => paint());
    // A revert sets the field's value before it asks for this, so the chips are painted from it.
    entry.set = () => paint();
    line.append(chips);
  }

  /**
   * The button beside a combo field whose leaf carries `browse`: it wears the omnibar's browse style,
   * posts the leaf's own route, and does what typing the answer would have done. Nothing here knows a
   * field's id, and a refusal lands in the row's own error line.
   */
  function browsePick(field, entry, input) {
    const button = el("button", "omni-browse", "browse…");
    button.type = "button";
    button.disabled = Boolean(field.disabled);
    button.title = `pick a file with the machine's own dialog (POST ${field.browse})`;
    button.addEventListener("click", async () => {
      clearFieldError(entry);
      // The daemon's own sentence is the whole story when it refused ("no file dialog on this machine"), so
      // the row's words are only for a failure that arrived without one.
      let said = "";
      try {
        const response = await fetch(field.browse, { method: "POST" });
        if (!response.ok) {
          said = (await response.text()).slice(0, 160) || response.statusText;
          throw new Error(said);
        }
        const data = await response.json();
        if (data.cancelled) return;
        input.value = data.file;
        input.focus();
        await commitWrite(entry, input.value.trim());
      } catch (error) {
        showFieldError(entry, said || `no file dialog: ${error.message || error}`);
      }
    });
    return button;
  }

  // Credential fields never go through commitWrite: it keeps successful values in the settings tree.
  function credentialControl(field, entry) {
    const line = el("div", "cfg-control-line cfg-control-stack");
    const input = el("input", "cfg-input");
    input.type = "password";
    input.id = `field-${field.id}`;
    input.autocomplete = "off";
    input.placeholder = "Paste a new key";
    const actions = el("div", "cfg-prompt-actions");
    const save = el("button", "cfg-prompt-save");
    const remove = el("button", "cfg-prompt-save", "Remove key");
    save.type = remove.type = "button";
    const status = el("span", "cfg-field-help");
    const hint = el("code", "cfg-field-help");
    const available = Boolean(field.write?.route) && (location.protocol === "https:" ||
      (location.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)));
    let busy = false;
    function paint() {
      input.disabled = busy || !available;
      save.disabled = input.disabled || !input.value;
      remove.disabled = input.disabled || !field.value;
      save.textContent = field.value ? "Replace key" : "Add key";
      status.textContent = busy ? "Saving…" : field.value ? "Configured" : "Not configured";
      hint.textContent = !busy && field.value ? field.credentialHint ?? "" : "";
      hint.hidden = !hint.textContent;
    }
    async function saveKey(removing) {
      if (removing ? remove.disabled : save.disabled) return;
      const body = JSON.stringify({ key: removing ? null : input.value });
      input.value = "";
      busy = true;
      clearFieldError(entry);
      paint();
      try {
        const response = await fetch(field.write.route, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          body,
        });
        if (!response.ok) {
          showFieldError(entry, response.status === 403 ? "Use a signed-in tab on Studio HTTPS or local loopback."
            : response.status === 400 || response.status === 413 ? "Invalid key format or length." : "Could not update the key.");
          return;
        }
        const { configured, hint: masked } = await response.json();
        field.value = configured === true;
        field.credentialHint = typeof masked === "string" ? masked : undefined;
        refreshPreviews();
      } catch {
        showFieldError(entry, "Could not confirm the update. Reopen Settings to check the key status.");
      } finally {
        busy = false;
        paint();
      }
    }
    input.addEventListener("input", paint);
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      void saveKey(false);
    });
    save.addEventListener("click", () => void saveKey(false));
    remove.addEventListener("click", () => void saveKey(true));
    entry.set = () => { input.value = ""; paint(); };
    paint();
    actions.append(save, remove, status);
    line.append(input, actions, hint);
    if (!available) line.append(el("span", "cfg-field-help", "Use Studio HTTPS or local loopback to change keys."));
    return line;
  }

  /**
   * The control a field draws, decided by its `type` and by the lists in the document. Nothing here
   * knows a field's id: a fourth field, or a fifth level, arrives with the document alone.
   */
  function controlFor(field, entry) {
    if (field.type === "credential") return credentialControl(field, entry);
    const options = field.options || [];
    const disabled = Boolean(field.disabled);
    const line = el("div", "cfg-control-line");

    if (field.pick === "model") {
      // A model is chosen from what this machine can run — the scoped list pi cycles — never typed.
      const select = el("select", "cfg-select");
      select.id = `field-${field.id}`;
      select.disabled = disabled;
      select.setAttribute("aria-label", field.label);
      const paint = () => {
        const current = String(field.value ?? "");
        const choices = modelChoices();
        // The current choice stays even when it is not scoped, so the control never lies about it.
        const offered = current && !choices.includes(current) ? [current, ...choices] : choices;
        select.replaceChildren(...offered.map((choice) => new Option(choice, choice)));
        if (!current) {
          const trouble = modelsTrouble || modelCatalogue?.trouble;
          const label = offered.length ? field.placeholder || "choose a model"
            : trouble ? `the model list is unavailable: ${trouble}`
            : modelCatalogue ? "no models available" : "asking the daemon for its models…";
          const placeholder = new Option(label, "");
          placeholder.disabled = true;
          select.prepend(placeholder);
        }
        select.value = current;
      };
      paint();
      void loadModels().then(paint);
      select.addEventListener("change", () => void commitWrite(entry, select.value));
      entry.set = (value) => {
        field.value = value;
        paint();
      };
      line.append(select);
    } else if (field.type === "combo") {
      const listId = `options-${field.id}`;
      const input = el("input", "cfg-input");
      input.type = "text";
      input.id = `field-${field.id}`;
      input.value = String(field.value ?? "");
      input.placeholder = field.placeholder || "";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.disabled = disabled;
      input.setAttribute("list", listId);
      const catalog = document.createElement("datalist");
      catalog.id = listId;
      for (const option of options) {
        const item = document.createElement("option");
        item.value = String(option);
        catalog.append(item);
      }
      input.addEventListener("change", () => void commitWrite(entry, input.value.trim()));
      entry.set = (value) => {
        input.value = String(value ?? "");
      };
      line.append(input, catalog);
      // A leaf that names a browse route gets the button: the daemon asks the machine's own dialog,
      // because a browser cannot read a path, and the answer goes in through the change path above.
      if (field.browse) line.append(browsePick(field, entry, input));
    } else if (field.type === "select" && (field.nativeSelect || options.length > 6)) {
      const select = el("select", "cfg-select");
      select.id = `field-${field.id}`;
      function paint(value) {
        const choices = options.map((option, i) => new Option(field.labels?.[i] ?? option, option));
        if (!options.includes(value)) {
          const current = new Option(`${value} (current, not allowlisted)`, value);
          current.disabled = true;
          choices.push(current);
        }
        select.replaceChildren(...choices);
        select.value = value;
      }
      select.disabled = disabled;
      paint(String(field.value ?? ""));
      select.addEventListener("change", async () => {
        select.disabled = true;
        if (field.browserLocal) {
          // A browser-local choice is stored in this origin and confirmed here, never posted.
          if (writeDictationLanguage(select.value)) {
            entry.lastGood = select.value;
            field.value = select.value;
            clearFieldError(entry);
            setSaved("saved", `saved · ${field.label} · this browser`);
            nodes.settingsReadout.textContent = `${field.label}: ${field.labels?.[field.options?.indexOf(select.value)] ?? select.value}`;
            refreshPreviews();
          } else {
            showFieldError(entry, "this browser refused the choice");
            setSaved("error", `not saved · ${field.label}`);
          }
          paint(String(entry.lastGood ?? ""));
          select.disabled = disabled;
          return;
        }
        await commitWrite(entry, select.value);
        paint(String(entry.lastGood ?? ""));
        select.disabled = disabled;
      });
      entry.set = (value) => paint(String(value ?? ""));
      line.append(select);
    } else if (field.type === "select" || field.type === "toggle") {
      const labels = Array.isArray(field.labels) ? field.labels : ["off", "on"];
      const choices =
        field.type === "toggle"
          ? [
              [true, labels[labels.length - 1]],
              [false, labels[0]],
            ]
          : options.map((option, index) => [option, field.labels?.[index] ?? String(option)]);
      const seg = el("div", "seg-row");
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", field.label);
      const buttons = new Map();
      for (const [value, text] of choices) {
        const button = el("button", "", String(text));
        button.type = "button";
        button.disabled = disabled;
        button.setAttribute("aria-pressed", String(field.value === value));
        button.addEventListener("click", () => {
          for (const [other, node] of buttons) node.setAttribute("aria-pressed", String(other === value));
          void commitWrite(entry, value);
        });
        buttons.set(value, button);
        seg.append(button);
      }
      entry.set = (value) => {
        for (const [other, node] of buttons) node.setAttribute("aria-pressed", String(other === value));
      };
      line.append(seg);
    } else if (field.type === "button") {
      // A press, not a value: the daemon does the thing and the line says it is saved.
      const button = el("button", "cfg-button studio-control", field.label);
      button.type = "button";
      button.disabled = disabled;
      button.addEventListener("click", () => {
        void commitWrite(entry, "");
      });
      entry.set = () => {};
      line.append(button);
    } else if (field.type === "list") {
      listControl(field, entry, line);
    } else if (field.type === "multi") {
      // Tick each choice: the value is every ticked id, so the daemon answers on each of them.
      const chips = el("div", "seg-row cfg-chips");
      chips.setAttribute("role", "group");
      chips.setAttribute("aria-label", field.label);
      const paint = () => {
        const onIds = Array.isArray(field.value) ? field.value : [];
        const offered = (field.options || []).map((option, index) => [String(option), field.labels?.[index] ?? String(option)]);
        chips.replaceChildren(
          ...offered.map(([id, text]) => {
            const on = onIds.map(String).includes(id);
            const chip = el("button", "", String(text));
            chip.type = "button";
            chip.disabled = Boolean(field.disabled);
            chip.setAttribute("aria-pressed", String(on));
            chip.title = on ? `${text} is listened on` : `${text} is not listened on`;
            chip.addEventListener("click", () => {
              const next = on ? onIds.filter((one) => String(one) !== id) : [...onIds, id];
              // Unticking the last one would leave the daemon with nowhere to answer: the press is ignored.
              if (!next.length) return;
              void commitWrite(entry, next).then(paint);
            });
            return chip;
          }),
        );
      };
      paint();
      entry.set = () => paint();
      line.append(chips);
    } else if (field.type === "prompt") {
      // A prompt is a file, not a setting: the text stays dirty until the human presses this field's own
      // save, because a file written on every keystroke is not a file anybody meant. `write` says where
      // the text goes, so the same control serves any field that names a route.
      line.classList.add("cfg-control-stack");
      // The box holds the text and takes the caret; the mirror behind it draws the same characters as
      // markdown, so the markers are visible while they are being typed rather than only after a save.
      const shell = el("div", "cfg-editor");
      const mirror = el("pre", "cfg-mark");
      mirror.setAttribute("aria-hidden", "true");
      const area = el("textarea", "cfg-prompt");
      area.id = `field-${field.id}`;
      area.value = String(field.value ?? "");
      area.rows = 10;
      area.spellcheck = false;
      area.disabled = disabled;
      // The text a prompt box holds lives in a file, so it is read from the route the leaf names: `source`,
      // or the `file` it edits where a document does not say. Nothing is written back before it lands.
      const read = field.source || (field.file ? `/prompt?name=${encodeURIComponent(field.file)}` : "");
      const actions = el("div", "cfg-prompt-actions");
      const size = el("span", "cfg-prompt-size", "");
      /**
       * The mirror's html, the box's height and the size readout, all three from the text. The box grows
       * with the prompt instead of scrolling inside itself: an inner scrollbar would leave one layer
       * narrower than the other, and the two would then wrap different lines.
       */
      const repaint = () => {
        mirror.innerHTML = markPrompt(area.value);
        size.textContent = sizeLine(area.value);
        // A box inside a closed group has no layout to measure, so it is left at the height its own text
        // will ask for; the capture listener on the tree repaints it the moment that group opens.
        if (!area.scrollHeight) return;
        area.style.height = "auto";
        area.style.height = `${Math.min(area.scrollHeight, PROMPT_MAX_H)}px`;
        // Once the box is tall enough to scroll, the mirror takes the width the scrollbar took from the
        // box and follows it down: a mirror one scrollbar wider would wrap the same text on other lines.
        mirror.style.width = `${area.clientWidth}px`;
        mirror.scrollTop = area.scrollTop;
      };
      area.addEventListener("scroll", () => {
        mirror.scrollTop = area.scrollTop;
      });
      repaintPrompts.add(repaint);
      markdownKeys(area);
      const save = el("button", "cfg-prompt-save", "save");
      save.type = "button";
      save.disabled = disabled || Boolean(read);
      const back = el("button", "cfg-revert", "revert");
      back.type = "button";
      back.title = "put the last saved text back";
      back.disabled = disabled || Boolean(read);
      const state = el("span", "cfg-prompt-state", "");
      const paint = (text, tone) => {
        state.textContent = text;
        state.dataset.state = tone || "";
      };
      /**
       * The file's text, read once the box is drawn. A draft a human left behind wins: the row keeps their
       * text, marked unsaved, and what the file says becomes the value a revert goes back to. Both buttons
       * wait for this answer, because an empty box has nothing worth writing and a save of it would blank
       * the file — and they stay where they are when it never arrives.
       */
      async function loadText() {
        paint("reading the file…", "");
        try {
          const response = await fetch(read);
          if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
          const { text } = await response.json();
          const whole = String(text ?? "");
          save.disabled = disabled;
          back.disabled = disabled;
          entry.lastGood = whole;
          field.value = whole;
          // A draft that says exactly what the file says was saved from another tab, so it is not a draft
          // any more; the store is written here, because the drawing has already written it once.
          if (drafts.get(field.id) === whole) {
            drafts.delete(field.id);
            saveDrafts();
          }
          if (!drafts.has(field.id)) {
            area.value = whole;
            paint("saved", "saved");
          }
          repaint();
        } catch (error) {
          // The box never received the file, so there is nothing here a save could put back: the field says
          // why it is unusable, and its own revert stays disabled with its save.
          showFieldError(entry, `${field.file || read} could not be read: ${error.message || error}`);
          paint("could not read the file", "error");
        }
      }
      area.addEventListener("input", () => {
        repaint();
        // Only text that differs from the file on disk is a draft; typing a character and deleting it again
        // puts the field back where it was, and says so.
        const dirty = area.value !== String(entry.lastGood ?? "");
        if (dirty) drafts.set(field.id, area.value);
        else drafts.delete(field.id);
        saveDraftsSoon();
        paint(dirty ? "unsaved" : "saved", dirty ? "dirty" : "saved");
      });
      // Text typed before the tree was last rebuilt is still the human's, and comes back unsaved. Whether it
      // still differs from the file is answered once the file's text has landed, because a draft that now
      // matches the file was saved from another tab; the store is written once the whole tree is drawn, not
      // once per field.
      const draft = drafts.get(field.id);
      if (draft !== undefined) {
        area.value = draft;
        paint("unsaved", "dirty");
      }
      repaint();
      if (read) void loadText();
      save.addEventListener("click", () => {
        void commitWrite(entry, area.value, paint).then(() => {
          // What the daemon accepted is no longer a draft; a refusal keeps the text, so nothing is lost.
          if (entry.field.value === area.value) {
            drafts.delete(field.id);
            saveDrafts();
          }
        });
      });
      back.addEventListener("click", () => {
        area.value = String(entry.lastGood ?? "");
        repaint();
        drafts.delete(field.id);
        saveDrafts();
        clearFieldError(entry);
        paint("reverted", "saved");
        // A revert answers a refusal, so the header badge and the footer stop saying "not saved" — unless
        // another prompt is still dirty, and then they keep saying how many are.
        const [state, text] = draftBadge();
        setSaved(state || "saved", text || `reverted · ${field.label}`);
        nodes.settingsReadout.textContent = readoutText(lineOf(field));
      });
      entry.set = (value) => {
        area.value = String(value ?? "");
        repaint();
      };
      actions.append(save, back, state, size);
      // A prompt's source is the file its text is read from, so the tag rides the line its save and revert
      // sit on rather than taking a row of its own under them.
      if (read) actions.append(sourceTag(field, "this text is read from and written to", read));
      shell.append(mirror, area);
      line.append(shell, actions);
    } else {
      // `text` and `number`, and any type a later document adds: an input is the honest fallback.
      const input = el("input", "cfg-input");
      input.type = field.type === "number" ? "number" : "text";
      input.id = `field-${field.id}`;
      input.value = String(field.value ?? "");
      if (field.placeholder) input.placeholder = field.placeholder;
      if (field.min !== undefined) input.min = String(field.min);
      if (field.max !== undefined) input.max = String(field.max);
      if (field.step !== undefined) input.step = String(field.step);
      input.disabled = disabled;
      input.addEventListener("change", () => {
        void commitWrite(entry, input.type === "number" ? Number(input.value) : input.value);
      });
      entry.set = (value) => {
        input.value = String(value ?? "");
      };
      line.append(input);
    }

    // A source the daemon fills the values from rides the line under them. The prompt case is answered
    // above, on its own actions line, where the route is the file its text is read from and written to.
    if (field.source && field.type !== "prompt") line.append(sourceTag(field, "options filled in by the daemon from"));
    return line;
  }

  function fieldRow(field) {
    // A prompt is a file of text, so its row is shaped for one: label above, control across the group.
    const wide = field.type === "prompt" ? " is-wide" : "";
    const row = el("div", `cfg-field${field.disabled ? " is-disabled" : ""}${wide}`);
    row.dataset.fieldId = field.id;

    const meta = el("div", "cfg-field-meta");
    const label = el("label", "cfg-field-label", field.label);
    label.htmlFor = `field-${field.id}`;
    // The keys the write template fills, as they read in the request body; a field that fills one names it.
    const keys = Object.keys(field.write?.body ?? {});
    meta.append(label, el("span", "cfg-field-id", keys.length ? keys.join(" + ") : field.id));

    const control = el("div", "cfg-field-control");
    const entry = { field, row, lastGood: field.value, set: () => {}, error: null, message: null };
    control.append(controlFor(field, entry));
    if (field.help) control.append(el("p", "cfg-field-help", field.help));

    // A refusal belongs to the field that caused it, next to the way back to the last good value.
    const error = el("p", "cfg-field-error");
    const message = el("span");
    const revert = el("button", "cfg-revert", "revert");
    revert.type = "button";
    revert.title = "put the last saved value back";
    revert.addEventListener("click", () => {
      entry.set(entry.lastGood);
      entry.field.value = entry.lastGood;
      clearFieldError(entry);
      setSaved("saved", `reverted · ${field.label}`);
      nodes.settingsReadout.textContent = lineOf(field);
      refreshPreviews();
    });
    error.append(message);
    // A prompt carries its own revert beside the control, so this row only says what the daemon said.
    if (field.type !== "prompt" && field.type !== "credential") error.append(revert);
    error.hidden = true;
    entry.error = error;
    entry.message = message;
    control.append(error);

    entries.set(field.id, entry);
    row.append(meta, control);
    return row;
  }

  /** Every foldable group on the page: the tree's, and the plugins section with each plugin in it. */
  function foldGroups() {
    const plugins = document.getElementById("cfgPlugins");
    return [
      ...nodes.tree.querySelectorAll(".cfg-group"),
      ...(nodes.pluginRows ? nodes.pluginRows.querySelectorAll(".cfg-plugin") : []),
      ...(plugins ? [plugins] : []),
    ];
  }

  function paintFoldAll() {
    const groups = foldGroups();
    nodes.foldAll.textContent = groups.some((group) => group.open) ? "collapse all" : "expand all";
  }

  /** One recursive walk: any depth of groups, any mix of fields and children, becomes the tree. */
  function walkGroup(group, depth, parentPath, collapseMap) {
    const path = groupPath(parentPath, group.id);
    const details = el("details", "cfg-group");
    details.dataset.depth = String(depth);
    details.dataset.path = path;
    const collapsed = path in collapseMap ? Boolean(collapseMap[path]) : Boolean(group.collapsed);
    details.open = !collapsed;

    const summary = el("summary", "cfg-summary");
    const left = el("div", "cfg-sum-left");
    const caret = el("span", "cfg-caret", "▸");
    caret.setAttribute("aria-hidden", "true");
    left.append(caret, el("span", "cfg-label", group.label));
    if (group.status) left.append(el("span", "cfg-status-badge", group.status));
    if (group.help) left.append(el("span", "cfg-inline-help", group.help));

    const right = el("div", "cfg-sum-right");
    const preview = el("span", "cfg-folded-preview", previewText(group));
    right.append(preview);
    summary.append(left, right);
    details.append(summary);

    // A group remembers itself, so a reload keeps the shape the human left the tree in.
    details.addEventListener("toggle", () => {
      writeCollapse(path, !details.open);
      paintFoldAll();
    });

    const body = el("div", "cfg-body");
    if (group.fields?.length) {
      const rows = el("div", "cfg-fields");
      for (const field of group.fields) rows.append(fieldRow(field));
      body.append(rows);
    }
    for (const child of group.groups || []) body.append(walkGroup(child, depth + 1, path, collapseMap));
    details.append(body);

    previews.set(details, { group, preview });
    return details;
  }

  function renderDocument() {
    entries.clear();
    previews.clear();
    repaintPrompts.clear();
    nodes.docTitle.textContent = doc.title || "Settings";
    // The head counts settings: a prompt is a file the page also carries, and is not one of them.
    const settings = leavesOf(doc).filter((field) => field.type !== "prompt").length;
    nodes.docVersion.textContent = `v${doc.version ?? 1} · ${settings} settings`;
    nodes.docHelp.textContent = doc.subtitle || "";
    const collapseMap = readCollapseMap();
    nodes.tree.replaceChildren(...(doc.groups || []).map((group) => walkGroup(group, 0, "", collapseMap)));
    // A prompt file that left the disk takes its draft with it; the rest were just put back into the tree.
    // The store is written here, once, for every draft the drawing itself dropped.
    for (const id of [...drafts.keys()]) if (!entries.has(id)) drafts.delete(id);
    saveDrafts();
    paintFoldAll();
  }

  async function loadDocument() {
    try {
      const response = await fetch("/settings/defaults");
      if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
      doc = await response.json();
      // Dictation language is a browser-local choice the daemon has no say in: it joins the
      // audio group here, with the value this browser holds, and never posts to the daemon.
      const audioGroup = (doc.groups || []).find((group) => group.id === "audio");
      if (audioGroup) audioGroup.fields = [...(audioGroup.fields || []), { ...dictationLanguageField, value: readDictationLanguage() }];
      renderDocument();
      // The tree opens as the daemon just read it, so no badge: a badge reports an action somebody took,
      // and nobody has taken one yet. Unsaved text that came back with the tree is the one exception.
      setSaved(...draftBadge());
      nodes.settingsReadout.textContent = readoutText(doc.foot || "");
    } catch (error) {
      doc = null;
      entries.clear();
      previews.clear();
      nodes.docTitle.textContent = "Settings";
      nodes.docVersion.textContent = "";
      nodes.docHelp.textContent = "";
      nodes.tree.replaceChildren(
        el("p", "settings-failure", `could not read the settings document from the daemon: ${error.message || error}`),
      );
      setSaved("", "");
      nodes.settingsReadout.textContent = "";
    }
  }

  // ---------- the plugins, handled here on the crossroads -----------------
  //
  // One registration for the whole studio, edited on this page and not on any board: a board lists the
  // panels it may open at load, so a change lands on the next open of a board. The daemon's
  // registration is the truth; whatever arrives is what the section shows. Saving writes the whole
  // list, and the daemon proves it by the reader before it replaces what it runs, so a row it cannot
  // use saves nothing.
  let pluginData = null;
  // Which plugin rows the human opened, by key, so a re-read (rescan, save) leaves them open.
  const pluginOpen = new Set();

  function pluginField(label, value, field, index, placeholder) {
    const row = document.createElement("div");
    row.className = "cfg-row is-typed";
    row.append(Object.assign(el("span"), { textContent: label }));
    const input = el("input", "cfg-type");
    input.type = "text";
    input.value = value || "";
    if (placeholder) input.placeholder = placeholder;
    if (index !== null) input.dataset.index = String(index);
    if (field) input.dataset.field = field;
    row.append(input);
    return row;
  }

  function pluginPlaceSelect(value, index) {
    const row = document.createElement("div");
    row.className = "cfg-row is-typed";
    row.append(Object.assign(el("span"), { textContent: "place" }));
    const select = el("select", "cfg-type");
    select.dataset.index = String(index);
    select.dataset.field = "place";
    for (const [key, label] of [["", "toolbox"], ["drawer", "drawer"]]) {
      const option = el("option");
      option.value = key;
      option.textContent = label;
      if ((value || "") === key) option.selected = true;
      select.append(option);
    }
    // The edge only means something on a drawer: a toolbox panel has no edge to sit on.
    select.addEventListener("change", () => {
      const position = select.closest(".cfg-body")?.querySelector(`select[data-field="position"][data-index="${index}"]`);
      if (position) position.disabled = select.value !== "drawer";
    });
    row.append(select);
    return row;
  }

  function pluginPositionSelect(value, index, isDrawer) {
    const row = document.createElement("div");
    row.className = "cfg-row is-typed";
    row.append(Object.assign(el("span"), { textContent: "position" }));
    const select = el("select", "cfg-type");
    select.dataset.index = String(index);
    select.dataset.field = "position";
    for (const [key, label] of [["", "left (default)"], ["left", "left"], ["bottom", "bottom"], ["top", "top"], ["right", "right"], ["any", "any"]]) {
      const option = el("option");
      option.value = key;
      option.textContent = label;
      if ((value || "") === key) option.selected = true;
      select.append(option);
    }
    select.disabled = !isDrawer;
    select.title = "which edge the drawer sits on; left is the default, any lets this pick decide";
    row.append(select);
    return row;
  }

  function pluginPickSelect(value, index) {
    const row = document.createElement("div");
    row.className = "cfg-row is-typed";
    row.append(Object.assign(el("span"), { textContent: "position" }));
    const select = el("select", "cfg-type");
    select.dataset.index = String(index);
    select.dataset.field = "position";
    for (const [key, label] of [["", "as the plugin asks"], ["left", "left"], ["bottom", "bottom"], ["top", "top"], ["right", "right"]]) {
      const option = el("option");
      option.value = key;
      option.textContent = label;
      if ((value || "") === key) option.selected = true;
      select.append(option);
    }
    select.title = "the edge to draw this plugin's panel on; for a panel that takes any edge, this is the pick";
    row.append(select);
    return row;
  }

  function positionWords(position) {
    if (!position || position === "left") return "left drawer";
    if (position === "any") return "drawer · any edge";
    return `${position} drawer`;
  }

  /** A button that lives in a plugin's summary: it acts, and never folds the row it sits in. */
  function pluginButton(label, onClick) {
    const button = el("button", "omni-browse", label);
    button.type = "button";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  /**
   * One plugin as one collapsible row: the summary names it and its state, the body holds its fields.
   * Closed by default, so the section opens as a list and not as every field at once. The open state
   * survives a re-read, so a rescan or a save leaves the row the human opened standing open.
   */
  function pluginDetails(key, title, badge, button, bodyChildren) {
    const details = el("details", "cfg-group cfg-plugin");
    details.dataset.depth = "1";
    details.open = pluginOpen.has(key);
    const summary = el("summary", "cfg-summary");
    const left = el("div", "cfg-sum-left");
    const caret = el("span", "cfg-caret", "▸");
    caret.setAttribute("aria-hidden", "true");
    left.append(caret, el("span", "cfg-label", title));
    if (badge) left.append(el("span", "cfg-status-badge", badge));
    summary.append(left);
    if (button) {
      const right = el("div", "cfg-sum-right");
      right.append(button);
      summary.append(right);
    }
    const body = el("div", "cfg-body");
    body.append(...bodyChildren);
    details.append(summary, body);
    details.addEventListener("toggle", () => {
      if (details.open) pluginOpen.add(key);
      else pluginOpen.delete(key);
      paintFoldAll();
    });
    return details;
  }

  /** The row above the list: a rescan is always there, whatever is registered or on disk. */
  function pluginToolbar() {
    const bar = document.createElement("div");
    bar.className = "cfg-plugin-toolbar";
    const rescan = el("button", "omni-browse", "rescan");
    rescan.type = "button";
    rescan.title = "Read the plugins folder again";
    rescan.addEventListener("click", () => void loadPluginSettings());
    bar.append(rescan);
    return bar;
  }

  /** One registered plugin as the section edits it: its name, its command, and the panel and shortcut it declares. */
  function renderPluginSettings() {
    const pluginRowsEl = nodes.pluginRows;
    if (!pluginRowsEl) return;
    const available = pluginData?.available || [];
    const unavailable = pluginData?.unavailable || [];
    nodes.pluginCount.textContent = pluginData
      ? `${pluginData.plugins.length} registered${available.length ? ` · ${available.length} available` : ""}`
      : "could not read";
    const rendered = [pluginToolbar()];
    if (!pluginData) {
      rendered.push(Object.assign(el("p", "cfg-note"), { textContent: "could not read the plugin list" }));
      pluginRowsEl.replaceChildren(...rendered);
      return;
    }
    const roster = new Map((pluginData.roster || []).map((one) => [one.name, one]));
    const stateOf = (state) => (state ? (state.running ? `running${state.version ? ` ${state.version}` : ""}` : state.dormant ? "starts on open" : "not running") : "not running");
    for (const problem of pluginData.problems || []) {
      rendered.push(
        Object.assign(el("p", "cfg-note"), {
          textContent: problem.name ? `${problem.name}: ${problem.problem}` : problem.problem,
        }),
      );
    }
    pluginData.plugins.forEach((row, index) => {
      // A row that names a folder takes everything else from that folder's plugin.json, so it shows
      // only what a row of its own can decide — its name, its args, its shortcut and the edge its
      // panel is drawn on. The command, the panel and the place belong to the manifest and are
      // never rewritten by this form; the edge is the row's own, because a plugin that says `any`
      // names no edge and settings has to.
      const fromFolder = Boolean(row.installed || row.bundled);
      const body = [pluginField("name", row.name, "name", index)];
      if (fromFolder) {
        body.push(
          Object.assign(el("p", "cfg-note"), {
            textContent: `the command, the panel and the place come from the ${row.installed ? "installed" : "shipped"} plugin.json`,
          }),
        );
        if (row.visual?.place === "drawer") {
          const asks = row.visual.position || "left";
          body.push(
            Object.assign(el("p", "cfg-note"), {
              textContent: asks === "any"
                ? "this panel takes any edge: pick the edge it is drawn on, or leave it and it is drawn on the left"
                : `this panel sits in the ${positionWords(asks)}`,
            }),
          );
          body.push(pluginPickSelect(row.position || "", index));
        }
      } else {
        body.push(pluginField("command", row.command, "command", index));
      }
      body.push(pluginField("args", (row.args || []).join(", "), "args", index, "--flag value, comma separated"));
      if (!fromFolder) {
        body.push(pluginPlaceSelect(row.visual?.place || "", index));
        body.push(pluginPositionSelect(row.visual?.position || "", index, row.visual?.place === "drawer"));
        body.push(pluginField("panel title", row.visual?.title || "", "title", index));
        body.push(pluginField("panel entry", row.visual?.entry || "", "entry", index));
        body.push(pluginField("panel files", (row.visual?.files || []).join(", "), "files", index));
      }
      body.push(pluginField("shortcut", row.shortcut || "", "shortcut", index, "one letter"));
      rendered.push(
        pluginDetails(
          `plugin:${row.name}`,
          row.name,
          `${stateOf(roster.get(row.name))}${row.shortcut ? ` · ${row.shortcut}` : ""}`,
          pluginButton("remove", () => void savePluginSettings(gatherPluginRows().filter((_, at) => at !== index), `removed ${row.name}`)),
          body,
        ),
      );
    });
    // What is on disk that nobody registered, offered to enable: a plugin the human copied into the
    // plugins folder declares itself, so enabling it is one click and the row takes its defaults.
    if (available.length || unavailable.length) {
      const head = document.createElement("div");
      head.className = "cfg-prose-head";
      head.append(Object.assign(el("b"), { textContent: "available in the plugins folder" }));
      rendered.push(head);
      for (const one of available) {
        const preview = [
          one.defaults.place === "drawer" ? positionWords(one.defaults.position || "left") : "toolbox",
          one.start === "lazy" ? "starts on open" : "starts on boot",
          one.defaults.shortcut ? `shortcut ${one.defaults.shortcut}` : null,
          one.description,
        ].filter(Boolean).join(" · ");
        rendered.push(
          pluginDetails(`available:${one.name}`, one.title, one.version, pluginButton("enable", () => void enablePlugin(one)), preview ? [Object.assign(el("p", "cfg-note"), { textContent: preview })] : []),
        );
      }
      for (const one of unavailable) {
        rendered.push(
          pluginDetails(`unavailable:${one.source}:${one.folder}`, one.folder, one.source, null, [Object.assign(el("p", "cfg-note"), { textContent: one.problem })]),
        );
      }
    }
    const save = el("button", "cfg-prose-save", "save plugins");
    save.type = "button";
    save.addEventListener("click", () => void savePluginSettings(gatherPluginRows(), "saved"));
    const reload = el("button", "omni-browse");
    reload.type = "button";
    reload.textContent = "reload plugins";
    reload.addEventListener("click", () => void reloadPluginSettings());
    const actions = document.createElement("div");
    actions.className = "cfg-prose-actions";
    actions.append(save, reload);
    rendered.push(actions);
    pluginRowsEl.replaceChildren(...rendered);
    paintFoldAll();
  }

  /**
   * One click registers a plugin the human installed: the row takes the manifest's defaults, and the
   * suggested shortcut only when it is still free — a taken one is the human's to reassign, never a
   * guess the daemon makes for them.
   */
  async function enablePlugin(one) {
    const rows = gatherPluginRows();
    const taken = new Set(pluginData.taken || []);
    for (const row of rows) if (row.shortcut) taken.add(row.shortcut);
    const suggested = one.defaults.shortcut;
    const free = suggested && !taken.has(suggested);
    rows.push({
      name: one.name,
      [one.source]: one.folder,
      args: one.defaults.args || [],
      ...(free ? { shortcut: suggested } : {}),
    });
    await savePluginSettings(rows, suggested && !free ? `enabled without the default shortcut — ${suggested} is taken; set another above` : "enabled");
  }

  /** The rows as the form has them, before the daemon is asked to prove them. */
  function gatherPluginRows() {
    const byIndex = new Map();
    for (const input of nodes.pluginRows.querySelectorAll("input[data-index], select[data-index]")) {
      const index = Number(input.dataset.index);
      if (!byIndex.has(index)) byIndex.set(index, {});
      byIndex.get(index)[input.dataset.field] = input.value;
    }
    return [...byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, fields]) => {
        // A row that names a folder keeps naming it: saving must never turn it into a command row,
        // which would spawn it eagerly and pin it to a path the manifest no longer owns.
        const named = (pluginData.plugins || [])[index];
        const row = {
          name: (fields.name || "").trim(),
          args: (fields.args || "").split(",").map((one) => one.trim()).filter(Boolean),
        };
        if (named?.installed) row.installed = named.installed;
        if (named?.bundled) row.bundled = named.bundled;
        // The edge a human picked for a folder row: one of the four sides, or nothing when they left
        // it as the plugin asks. It is written only for a folder row with a drawer panel.
        if ((named?.installed || named?.bundled) && named?.visual?.place === "drawer" && fields.position) row.position = fields.position;
        if (!named?.installed && !named?.bundled) {
          row.command = (fields.command || "").trim();
          const files = (fields.files || "").split(",").map((one) => one.trim()).filter(Boolean);
          if (files.length) {
            row.visual = {
              title: (fields.title || "").trim() || row.name,
              entry: (fields.entry || "").trim(),
              files,
              ...(fields.place ? { place: fields.place } : {}),
              // An edge with no drawer place is refused by the daemon, so it is written only on one.
              ...(fields.place === "drawer" && fields.position ? { position: fields.position } : {}),
            };
          }
        }
        const shortcut = (fields.shortcut || "").trim().toLowerCase();
        if (shortcut) row.shortcut = shortcut;
        return row;
      });
  }

  async function savePluginSettings(rows, said) {
    nodes.pluginNote.textContent = "";
    try {
      const response = await fetch("/plugins/registry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plugins: rows }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const problems = (body?.problems || []).map((one) => (one.name ? `${one.name}: ` : "") + one.problem);
        nodes.pluginNote.textContent = problems.join("; ") || "the daemon refused the list";
        return;
      }
      // The POST answer carries no `available` list, so the section is read again: rendering the
      // answer would drop the folders offered for enabling until the settings page was left and re-entered.
      await loadPluginSettings();
      nodes.pluginNote.textContent = `${said} — the roster restarted without a daemon restart`;
    } catch (error) {
      nodes.pluginNote.textContent = `could not save: ${error.message || error}`;
    }
  }

  /**
   * Restart every registered plugin from the file as it stands: a rebuilt binary, or a registration
   * edited by hand, takes effect without a daemon restart. Nothing is written here — the rows on
   * screen are not sent — and the section is read again after, for the same reason a save reads it:
   * the reload answer carries no `available` list either, and the form is redrawn from the file, so
   * edits not saved before the press are dropped.
   */
  async function reloadPluginSettings() {
    nodes.pluginNote.textContent = "";
    try {
      const response = await fetch("/plugins/reload", { method: "POST" });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const problems = (body?.problems || []).map((one) => (one.name ? `${one.name}: ` : "") + one.problem);
        nodes.pluginNote.textContent = problems.join("; ") || "the daemon refused the reload";
        return;
      }
      const running = (body.roster || []).filter((one) => one.running).length;
      const problems = (body.problems || []).map((one) => (one.name ? `${one.name}: ` : "") + one.problem);
      // The reload answer carries no `available` list, so the section is read again: rendering the
      // answer would drop the folders offered for enabling until the settings page was left and re-entered.
      await loadPluginSettings();
      nodes.pluginNote.textContent = `reloaded — ${running} running${problems.length ? `; ${problems.join("; ")}` : ""}`;
    } catch (error) {
      nodes.pluginNote.textContent = `could not reload: ${error.message || error}`;
    }
  }

  /** The section is read on every open of the settings page, so it always shows the roster as it stands. */
  async function loadPluginSettings() {
    try {
      const response = await fetch("/plugins/registry");
      if (!response.ok) throw new Error((await response.text()).slice(0, 80) || response.statusText);
      pluginData = await response.json();
    } catch (error) {
      pluginData = null;
    }
    renderPluginSettings();
  }

  // ---------- the two views ------------------------------------------------

  function clearCredentialInputs() {
    for (const entry of entries.values()) if (entry.field.type === "credential") entry.set();
  }

  window.addEventListener("pagehide", clearCredentialInputs);

  function showView(next) {
    view = next;
    if (folderPickerOpen()) {
      // A view switch leaves the shelf, and the picker lives on it: close it without stealing focus.
      nodes.folderPicker.hidden = true;
      pickerSeq++;
    }
    const settings = next === "settings";
    // The two surfaces are different widths: the shelf is an 880px column, the settings tree takes the
    // window. The stylesheet keys on this attribute rather than on which section is showing.
    document.body.dataset.view = next;
    nodes.settingsView.hidden = !settings;
    nodes.shelfView.hidden = settings;
    nodes.back.hidden = !settings;
    nodes.door.hidden = settings;
    document.title = settings ? "pi-studio · settings" : "pi-studio";
    paintBrand();
    if (settings) {
      void loadDocument().then(() => nodes.tree.focus());
      void loadPluginSettings();
      return;
    }
    clearCredentialInputs();
    nodes.omni.focus();
  }

  nodes.door.addEventListener("click", () => showView("settings"));
  nodes.back.addEventListener("click", () => showView("shelf"));
  nodes.browse.addEventListener("click", () => browse());
  // The badge is a button, not a hint: a mouse opens the same path the Enter hotkey does.
  nodes.modeBadge.addEventListener("click", () => {
    const text = nodes.omni.value.trim();
    if (looksLikePath(text)) void openPath(text);
  });
  nodes.folderPickerFilter.addEventListener("input", () => {
    void loadFolderListing(pickerPath, { clearFilter: false });
  });
  nodes.folderPickerDots.addEventListener("change", () => {
    void loadFolderListing(pickerPath, { clearFilter: false });
  });
  nodes.folderPickerUp.addEventListener("click", () => {
    if (pickerData && pickerData.parent !== pickerData.path) void loadFolderListing(pickerData.parent, { clearFilter: true });
  });
  nodes.folderPickerHome.addEventListener("click", () => {
    void loadFolderListing(pickerData?.home || "~", { clearFilter: true });
  });
  nodes.folderPickerCancel.addEventListener("click", closeFolderPicker);
  nodes.folderPickerClose.addEventListener("click", closeFolderPicker);
  nodes.folderPickerBackdrop.addEventListener("click", closeFolderPicker);
  nodes.folderPickerSelect.addEventListener("click", selectFolder);
  nodes.sort.value = sortMode;
  nodes.sort.addEventListener("change", () => {
    if (!SORT_MODES.includes(nodes.sort.value)) return;
    sortMode = nodes.sort.value;
    try {
      localStorage.setItem(SORT_KEY, sortMode);
    } catch {
      // A browser that refuses storage still sorts for this visit.
    }
    // Rebuild the rows in the new order; the filter and selection ride along.
    adopt(workspaces);
  });
  nodes.omni.addEventListener("input", () => {
    // Typing clears the last refusal: the human is already answering it.
    pathError = "";
    applyFilter();
  });
  nodes.foldAll.addEventListener("click", () => {
    const groups = foldGroups();
    const open = !groups.some((group) => group.open);
    for (const group of groups) {
      group.open = open;
      if (group.dataset.path) writeCollapse(group.dataset.path, !open);
    }
    paintFoldAll();
  });

  document.addEventListener("keydown", (event) => {
    if (folderPickerOpen()) {
      // The picker is modal: its keys never reach the shelf, so Esc neither clears the omnibar nor switches views.
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeFolderPicker();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveFolderHighlight(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Enter") {
        const active = document.activeElement;
        // Buttons keep their own Enter: Up, home, Cancel, Select, the close press and the check box
        // behave as buttons; anywhere else Enter opens the highlighted folder (or picks the open one).
        if (active === nodes.folderPickerUp || active === nodes.folderPickerHome || active === nodes.folderPickerCancel || active === nodes.folderPickerSelect || active === nodes.folderPickerClose || active === nodes.folderPickerDots) return;
        event.preventDefault();
        const highlighted = [...nodes.folderPickerList.children][pickerHighlight];
        if (highlighted) {
          void loadFolderListing(highlighted.dataset.path, { clearFilter: true });
          nodes.folderPickerFilter.focus();
        } else selectFolder();
        return;
      }
      if (event.key === "Backspace") {
        const active = document.activeElement;
        // Deleting a filter word edits it; an empty filter (or the list) steps up instead.
        if (active === nodes.folderPickerFilter && nodes.folderPickerFilter.value) return;
        if (active === nodes.folderPickerFilter || !active || active.tagName !== "INPUT") {
          event.preventDefault();
          if (pickerData && pickerData.parent !== pickerData.path) {
            void loadFolderListing(pickerData.parent, { clearFilter: true });
            if (pickerHighlight >= 0) nodes.folderPickerFilter.focus();
          }
        }
        return;
      }
      return;
    }
    if (event.altKey && event.key.toLowerCase() === "m") {
      event.preventDefault();
      showView(view === "settings" ? "shelf" : "settings");
      return;
    }

    if (event.key === "Escape") {
      if (view === "settings") {
        event.preventDefault();
        showView("shelf");
        return;
      }
      if (nodes.omni.value || pathError) {
        event.preventDefault();
        nodes.omni.value = "";
        pathError = "";
        applyFilter();
        nodes.omni.focus();
      }
      return;
    }

    if (view !== "shelf") return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // The sort dropdown owns its arrows: they change the order, not the selection.
      if (document.activeElement === nodes.sort) return;
      const visible = [...nodes.list.children].filter((row) => !row.hidden);
      if (!visible.length) return;
      event.preventDefault();
      const at = visible.findIndex((row) => row.dataset.id === selectedId);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = visible[Math.min(Math.max(at < 0 ? 0 : at + step, 0), visible.length - 1)];
      selectedId = next.dataset.id;
      markSelected(selectedId);
      // A row that had the keyboard keeps it; the omnibar is where it usually lives.
      if (document.activeElement?.classList.contains("ws-row")) next.focus();
      return;
    }

    if (event.key === "Enter") {
      const active = document.activeElement;
      // Buttons own their own Enter: browse… and open path must not also open a board.
      if (active === nodes.browse || active === nodes.sort || active === nodes.modeBadge) return;
      if (active === nodes.omni || active === document.body || active?.classList.contains("ws-row")) {
        event.preventDefault();
        actOnEnter();
      }
    }
  });

  showView("shelf");
  void load();

  // Counts on this page are live: a thread that starts or settles elsewhere shows up here.
  let linkTimer = null;
  let linkDelay = 500;
  const connect = () => {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const link = new WebSocket(`${protocol}//${location.host}/events?scope=welcome`);
    let opened = false;
    const connectByEventSource = () => {
      const fallback = new EventSource("/events?scope=welcome");
      fallback.onmessage = link.onmessage;
    };
    link.onopen = () => {
      opened = true;
      linkDelay = 500;
    };
    link.onerror = () => {
      try {
        link.close();
      } catch {}
    };
    link.onclose = () => {
      void (async () => {
        let signedIn = true;
        const probe = new AbortController();
        const probeTimer = setTimeout(() => probe.abort(), 3_000);
        try {
          const response = await fetch("/workspaces", { cache: "no-store", signal: probe.signal });
          signedIn = response.status !== 401 && response.status !== 403;
        } catch {
          signedIn = true;
        } finally {
          clearTimeout(probeTimer);
        }
        if (!signedIn) return;
        if (!opened) {
          connectByEventSource();
          return;
        }
        if (!linkTimer) {
          linkTimer = setTimeout(() => {
            linkTimer = null;
            connect();
          }, linkDelay);
          linkDelay = Math.min(linkDelay * 2, 10_000);
        }
      })();
    };
    link.onmessage = (message) => {
      try {
        const payload = JSON.parse(message.data);
        if (payload.type === "workspaces") adopt(payload.workspaces);
      } catch {
        // A frame that is not JSON is not worth breaking the page over.
      }
    };
  };
  connect();

})();
