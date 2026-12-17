/* pi board — canvas client. Cards arrive from the daemon over a WebSocket. */
// The git drawer is a module of its own: the panel, its focus and the two messages its page trades
// with this one are a single subject, and this file is long enough already. The daemon serves every
// `/client/*.js` by one rule, so a new module beside this one loads without a table to edit.
import { bindDragHeight, createDetailSheet, detailBlock, detailSection, setTermHeight } from "./drawer-common.js";
import { setConfirmationHotkeys } from "./dialog-hotkeys.js";
import { createGitDrawer } from "./git-drawer.js";
// The terminal drawer is a module of its own beside it: the panel, the socket to the daemon's
// shell and the vendored terminal screen are a single subject, served by the same one rule.
import { createTerminalDrawer } from "./terminal-drawer.js";
import { createDictation } from "./dictation.js";
import { htmlFrame } from "./html-card-frame.js";
import { createCardLinkControls } from "./card-link-controls.js";
import { mountCardStickers } from "./card-stickers.js";
import { ITEM_WHEEL_SLOP } from "./mobile/item-wheel.js";
// The kontainer drawer is the third of its kind: the Docker/Podman topology, the stats cadence the
// human picked and the sheets that act on a container are one subject, behind the same one rule.
import { createKontainerDrawer } from "./kontainer-drawer.js";
// The logs drawer is the fourth of its kind: the daemon's own log, in a strip on the right edge, from a
// stream the daemon publishes. It owns no keyboard of its own — `l` and Escape are answered here.
import { createLogsDrawer } from "./logs-drawer.js";
import { sourcePicks, sourceRows } from "./source-control-model.js";
// The tokenizer and the text surface are shared with the git graph's reader, so both pages colour a
// file the same way: one implementation, imported by each.
import { createTextPreview, highlight } from "./text-preview.js";
import { renderMarkdown as renderBoardMarkdown } from "./markdown.js";
// The diff table is the git graph viewer's, shared so both pages number and colour a diff the same way.
import { createDiffTable } from "./diff-table.js";
// Plain text onto the clipboard is shared with the git graph's copy menus: the modern call where
// there is one, and the selection trick where there is not, in one place.
import { copyText, selectCopy } from "./clipboard.js";
// The board's ordinary JSON requests throw a refusal the same way: the daemon's words cut to one
// short line, so the cut and the status-text fallback live in one place and every call reads alike.
import { checkResponse } from "./request.js";
// The settings tree's dotted path and write body are shared with the crossroads shelf, so both
// surfaces join a nested group and fill a write template the same way.
import { groupPath, settingsWriteBody } from "./settings-tree.js";
import { HARNESSES, createHarnessTabs, formatModelPayload, formatQuotaSummary, harnessLabel, modelsUrl, parseModelValue, thinkingLabel, usageUrl } from "./model-picker.js";
import { addUiScaleOptions, readUiScale, watchUiScale, writeUiScale } from "./ui-scale.js";
import { setCoordinateScale, uiHeight, uiPx, uiRect, uiWidth } from "./ui-coordinates.js";
// How a canvas, SVG or terminal default reads a scoped role: the chart, diagram, minimap and
// text-measurement paint comes through here, so a stylesheet token reaches what CSS cannot paint.
import { rgbaOf, tokensFor } from "./styles/resolve-tokens.js";
const world = document.getElementById("world");
const viewport = document.getElementById("viewport");
// `overflow: clip` keeps the viewport out of the scroll containers, but an engine that ignores
// it (and falls back to `hidden`) would still scroll when the composer or an editor takes
// focus, leaving the pan state behind. Zeroing the offset holds the invariant on every engine.
viewport.addEventListener("scroll", () => {
  viewport.scrollTop = 0;
  viewport.scrollLeft = 0;
});
const emptyHint = document.getElementById("empty");
const boardLoading = document.getElementById("boardLoading");
let boardReady = false;
const live = document.getElementById("live");
const liveText = document.getElementById("liveText");
const liveClock = document.getElementById("liveClock");
const resetBtn = document.getElementById("reset");
// The board is one page for every workspace; the path names the one this tab belongs to, and every
// board route has to carry it.
const workspace = (location.pathname.match(/^\/w\/([0-9a-f]{6,64})\/?$/) || [])[1] || "";
const auth = workspace ? `workspace=${encodeURIComponent(workspace)}` : "";
const headerDrags = new WeakMap();
const cardStickers = mountCardStickers({
  root: world,
  stickersFor: id => {
    const data = byId.get(id)?.data;
    return data ? data.stickers ?? [] : null;
  },
  async save(cardId, sticker, enabled) {
    await checkResponse(await fetch(`/card/sticker?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId, sticker, enabled }),
    }));
  },
  notify: message => footNote(message, true),
  onOpen: head => headerDrags.get(head)?.(),
});
const dictation = createDictation({
  workspace,
  canStart: (inst) => dictationTarget(inst) && !inst.mic.hidden && !inst.send.disabled,
  onStatus: dictationStatus,
  onFinal: insertDictation,
});
addEventListener("blur", () => dictation.cancel());
addEventListener("pagehide", () => dictation.cancel());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) dictation.cancel();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") dictation.cancel();
}, true);
// A link written as `[[board/key]]` opens that board's page with the card it names in `?jump=`, and the
// first snapshot takes the reader there. Read once, so the address stops carrying it after that.
let pendingJump = new URLSearchParams(location.search).get("jump") || "";
// One drawer for the life of the page, so the graph inside it keeps the scroll position, the expanded
// commit and the repository the human left in it between rolls. `typingSomewhere` is passed rather
// than copied, so the drawer and the board's letters read a field the same way.
const gitDrawer = createGitDrawer({ workspace, typingSomewhere });
document.getElementById("gitBtn").addEventListener("click", () => {
  closeHeaderMenus();
  kontainerDrawer.close();
  logsDrawer.close();
  gitDrawer.toggle();
});
// One terminal drawer for the life of the page, beside the git one: the shell and the screen
// survive between rolls, so a command mid-run is still running when the drawer comes back up.
const terminalDrawer = createTerminalDrawer({ workspace, typingSomewhere });
document.getElementById("termBtn").addEventListener("click", () => {
  closeHeaderMenus();
  kontainerDrawer.close();
  logsDrawer.close();
  closeDocks("bottom");
  terminalDrawer.toggle();
});
// One kontainer drawer for the life of the page, beside the two above: it keeps no topology between
// rolls, because a container that changed while it was down is not worth remembering — every fact is
// read again from `/kontainer/*` on the way up.
const kontainerDrawer = createKontainerDrawer({
  workspace,
  typingSomewhere,
  // `exec ↗`, `logs ↗` and `compose logs -f` open the shell the terminal drawer owns: the topology
  // rolls back down, the bottom strip rolls up, and the command is typed into the shell there.
  openTerminalCommand: (cmd) => {
    kontainerDrawer.close();
    closeDocks("bottom");
    terminalDrawer.runCommand(cmd);
  },
  openWorkspaceFile: (relPath) => { kontainerDrawer.close(); exEditOpen(relPath, "edit"); },
});
document.getElementById("kontainerBtn").addEventListener("click", () => {
  closeHeaderMenus();
  closeDrawers();
  gitDrawer.close();
  terminalDrawer.close();
  logsDrawer.close();
  kontainerDrawer.toggle();
});
// The logs drawer keeps nothing of its own between rolls but the lines it has drawn: the daemon's ring
// is the buffer, and the stream is opened on the first roll in and kept. It stands on the right edge, so
// the left column, the header and the card being read are all still reachable while it is up, and a
// door for another surface rolls it back out rather than stacking two panels over the board.
const logsDrawer = createLogsDrawer();
document.getElementById("logsBtn").addEventListener("click", () => {
  closeHeaderMenus();
  gitDrawer.close();
  terminalDrawer.close();
  kontainerDrawer.close();
  closeDocks("right");
  logsDrawer.toggle();
});
// The plugin panel: one sandboxed frame for the life of the page, the doors the toolbox lists for the
// plugins that declared a panel, and the one call a panel is allowed to make.
const pluginPanel = createPluginPanelHost({ workspace });
/** One plain letter to the panel it opens, as the daemon lists them; set in settings, read by the keys. */
const pluginShortcuts = new Map();

// ---------- the plugin panel ---------------------------------------------
/**
 * The board's window onto a plugin's own panel.
 *
 * A plugin is a program the human installed and the daemon runs. When the registration also names a panel,
 * the toolbox gets a door for it, and pressing one loads that panel's own page into a frame here. The frame
 * is sandboxed with `allow-scripts` and nothing else, so its document has an opaque origin: it is handed no
 * cookie, it cannot read this page, its storage or its DOM, and it opens no popup and follows no form.
 *
 * What a panel wants travels one way and is answered in one place. It posts a message to this page, this
 * page posts it to `/plugins/visual/request` with the session cookie the tab already holds, and the answer
 * goes back as a message. A message is believed only when it comes from this frame's own window and carries
 * the secret this page made for the panel it loaded: the sandbox is what keeps another frame from being that
 * window, and the secret is what tells a panel of this load from one left behind by an earlier one.
 *
 * The words, in both directions, are the whole bridge:
 *
 *   this page → panel   { type: "pi-studio.host.hello", nonce, plugin }
 *   panel → this page   { type: "pi-studio.visual.request", nonce, id, method, params }
 *   panel → this page   { type: "pi-studio.visual.close", nonce }
 *   this page → panel   { type: "pi-studio.visual.result", nonce, id, result }
 *   this page → panel   { type: "pi-studio.visual.error", nonce, id, error: { code, message } }
 *
 * Neither direction carries a token, a cookie or the daemon's address: the frame is same-origin with this
 * page for its own files only, and every request it makes is made here, with this page's own promise.
 */
/**
 * Which edge a drawer panel sits on, once the plugin's `any` and its missing position are settled: an
 * `any`, a missing word and an explicit left all mean the left drawers' column, as a drawer panel has
 * always meant. Only bottom, top and right leave it.
 */
function pluginSide(panel) {
  const position = panel && typeof panel.position === "string" ? panel.position : "";
  return position === "bottom" || position === "top" || position === "right" ? position : "left";
}

function createPluginPanelHost({ workspace, mode = "overlay" }) {
  const drawerMode = mode === "drawer";
  const drawer = document.getElementById("pluginDrawer");
  const scrim = document.getElementById("pluginScrim");
  const frame = document.getElementById("pvFrame");
  const titleEl = document.getElementById("pvTitle");
  const noteEl = document.getElementById("pvNote");
  const closeBtn = document.getElementById("pvClose");
  const doors = document.getElementById("pluginDoors");
  // Drawer mode: the panel lives in a drawer instead of behind the toolbox overlay, so its frame is
  // made on its first open rather than read from the page. Which edge it sits on is the panel's own
  // `position` (see `pluginSide`): left, bottom, top or right.
  const drawerColumn = document.getElementById("drawers");
  const drawerDoorsEl = document.getElementById("pluginDrawerDoors");
  let pane = null;
  let paneFrame = null;
  let paneKey = "";
  let paneSide = "left";
  let registeredLetters = [];
  const targetFrame = () => (drawerMode ? paneFrame : frame);
  /** The plugin whose panel is on screen, `""` before a door was ever pressed. */
  let plugin = "";
  /** Has the panel's own document loaded, which is when it can hear a greeting. */
  let loaded = false;
  /** The secret this page made for the panel it loaded. The only one it believes an answer from. */
  let nonce = "";
  /** What had the focus before the panel took it, so closing puts it back. */
  let back = null;

  function newNonce() {
    try {
      if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    } catch {}
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  /**
   * One message to the panel. The target origin is `"*"` because a sandboxed document has no origin of its
   * own to name; what keeps a stranger out is the frame's window above, and the secret in every message.
   */
  function say(message) {
    const live = targetFrame();
    if (!live?.contentWindow) return;
    live.contentWindow.postMessage({ ...message, nonce }, "*");
  }

  /**
   * One request from the panel, asked of the daemon and answered back into the frame. This page adds the two
   * things the frame cannot know and must not decide: which plugin it is showing, and which workspace this
   * tab belongs to. The daemon resolves the workspace against its own list, so no page names a folder.
   */
  async function relay(request) {
    const id = request.id;
    if (id === undefined || id === null) return;
    const method = typeof request.method === "string" ? request.method : "";
    if (method === "") {
      say({ type: "pi-studio.visual.error", id, error: { code: -32600, message: "a panel call names the method it wants" } });
      return;
    }
    let answer;
    try {
      const response = await fetch(`/plugins/visual/request?plugin=${encodeURIComponent(plugin)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace, method, params: request.params ?? {} }),
      });
      const payload = await response.json().catch(() => null);
      if (payload && payload.error) answer = { type: "pi-studio.visual.error", id, error: payload.error };
      else answer = { type: "pi-studio.visual.result", id, result: payload ? payload.result ?? null : null };
    } catch (error) {
      answer = { type: "pi-studio.visual.error", id, error: { code: -32000, message: `the daemon did not answer: ${error.message || error}` } };
    }
    say(answer);
  }

  function open(panel) {
    if (!panel || typeof panel.url !== "string" || panel.url === "") return;
    closeHeaderMenus();
    plugin = typeof panel.name === "string" ? panel.name : "";
    if (drawerMode) return openDrawer(panel);
    const opening = drawer.hidden;
    titleEl.textContent = (typeof panel.title === "string" && panel.title) || plugin || "plugin";
    noteEl.textContent = plugin;
    if (frame.dataset.plugin !== plugin) {
      // Another plugin is another document and another secret. A frame that kept the page it had would keep
      // a secret this page no longer believes, which is why the panel's plugin is part of what is compared.
      nonce = newNonce();
      loaded = false;
      frame.dataset.plugin = plugin;
      frame.src = panel.url;
    }
    if (opening) back = document.activeElement instanceof Element ? document.activeElement : null;
    scrim.hidden = false;
    drawer.hidden = false;
    frame.focus();
    // A panel already loaded keeps its state, so a second press finds it where it was rather than reloading it.
    if (loaded) say({ type: "pi-studio.host.hello", plugin });
  }

  function close() {
    if (drawer.hidden) return;
    drawer.hidden = true;
    scrim.hidden = true;
    const target = back instanceof Element && back.isConnected ? back : null;
    back = null;
    if (target) target.focus();
  }

  // The frame is `about:blank` until a door is pressed, and that is not a panel to greet. Once one is, its
  // own document has landed, and the greeting is what tells it the secret every message of this load carries.
  frame.addEventListener("load", () => {
    if (plugin === "") return;
    loaded = true;
    say({ type: "pi-studio.host.hello", plugin });
  });

  window.addEventListener("message", (event) => {
    // The frame's own window, and a document the sandbox left without an origin: either check alone is
    // reachable, since this page can hold other frames and another site can frame this page.
    const live = targetFrame();
    if (!live?.contentWindow || event.source !== live.contentWindow) return;
    if (event.origin !== "null") return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    // The secret this page made for the panel it loaded. A panel left in the frame by an earlier load, and
    // a frame a panel put inside itself, cannot know it.
    if (nonce === "" || data.nonce !== nonce) return;
    if (data.type === "pi-studio.visual.close") return close();
    if (data.type === "pi-studio.visual.request") void relay(data);
  });

  /**
   * The panel as one more drawer: a pane with the board's own rail-head and close button under it,
   * sized by the rail grip like files, activity and cards. Left panes sit in the left drawers' column,
   * beside files, activity and cards; panes for the bottom, the top and the right sit in their own
   * strip. One pane per plugin, made on its first open and kept, so its state survives closing.
   */
  function openDrawer(panel) {
    const key = `plugin:${plugin}`;
    const side = pluginSide(panel);
    const paneId = `drawerPlugin-${plugin}`;
    if (!pane || pane.id !== paneId) {
      let live = document.getElementById(paneId);
      if (!live) {
        live = document.createElement("section");
        live.className = "drawer plugin-pane";
        live.id = paneId;
        live.setAttribute("aria-label", (typeof panel.title === "string" && panel.title) || plugin);
        live.tabIndex = -1;
        const head = document.createElement("div");
        head.className = "rail-head";
        head.textContent = (typeof panel.title === "string" && panel.title) || plugin;
        const shut = document.createElement("button");
        shut.type = "button";
        shut.className = "rail-close";
        shut.title = "hide the drawer (esc)";
        shut.textContent = "«";
        shut.addEventListener("click", () => closeDrawers());
        head.append(shut);
        const inner = document.createElement("iframe");
        inner.className = "drawer-frame";
        inner.setAttribute("sandbox", "allow-scripts");
        inner.title = `${(typeof panel.title === "string" && panel.title) || plugin} plugin panel`;
        inner.addEventListener("load", () => {
          if (plugin === "") return;
          loaded = true;
          say({ type: "pi-studio.host.hello", plugin });
        });
        live.append(head, inner);
        if (side === "left") {
          drawerColumn.insertBefore(live, document.getElementById("railGrip"));
          DRAWER_NAMES[key] = paneId;
        } else {
          document.getElementById(DOCK_NAMES[side]).append(live);
        }
      }
      pane = live;
      paneFrame = live.querySelector("iframe.drawer-frame");
      paneKey = key;
      paneSide = side;
    }
    if (paneFrame.dataset.plugin !== plugin) {
      nonce = newNonce();
      loaded = false;
      paneFrame.dataset.plugin = plugin;
      paneFrame.src = panel.url;
    }
    if (gitDrawer.isOpen()) gitDrawer.close();
    kontainerDrawer.close();
    if (side === "left") {
      closeDocks();
      explorerCore.drawerOpen(drawerState, key);
      paintDrawers();
    } else {
      if (side === "bottom" && terminalDrawer.isOpen()) terminalDrawer.close();
      if (side === "right") logsDrawer.close();
      explorerCore.drawerClose(drawerState);
      paintDrawers();
      dockState[side] = key;
      paintDocks();
    }
    // A drawer panel keeps the board's keyboard: a left or dock drawer stands off the board, so nothing
    // steals the focus into its page, and the board letters keep working while it is up. A click into
    // the page takes the keys there, the way a click into the terminal takes them from the board.
    if (loaded) say({ type: "pi-studio.host.hello", plugin });
  }

  /**
   * One door per panel the daemon lists, read once: which plugins are installed and running is a fact of its
   * own start, so a panel added while it runs is a door on the next one. The listing is the daemon's answer
   * about the human at the keyboard, and a board no plugin offers a panel to simply keeps its toolbox as it
   * was. The two hosts each take the panels that are theirs: the toolbox takes every panel without a place,
   * and the header takes only the ones that asked for the drawers.
   */
  async function listDoors() {
    if (!workspace) return;
    let payload;
    try {
      const response = await fetch("/plugins/visual");
      if (!response.ok) return;
      payload = await response.json();
    } catch {
      return;
    }
    const panels = Array.isArray(payload?.plugins) ? payload.plugins : [];
    const mine = panels.filter((panel) => panel && typeof panel.name === "string" && typeof panel.url === "string" && ((panel.place === "drawer") === drawerMode));
    // A re-list replaces the doors rather than leaving a second set beside them.
    if (drawerMode) {
      drawerDoorsEl.replaceChildren();
      for (const key of Object.keys(pluginDrawerDoors)) {
        if (key.startsWith("plugin:")) delete pluginDrawerDoors[key];
      }
    } else {
      doors.replaceChildren();
    }
    for (const letter of registeredLetters) pluginShortcuts.delete(letter);
    registeredLetters = [];
    for (const panel of mine) {
      const door = document.createElement("button");
      door.type = "button";
      door.textContent = (typeof panel.title === "string" && panel.title) || panel.name;
      if (drawerMode) {
        const key = `plugin:${panel.name}`;
        const side = pluginSide(panel);
        door.setAttribute("aria-controls", `drawerPlugin-${panel.name}`);
        door.setAttribute("aria-expanded", "false");
        door.dataset.side = side;
        door.title = `show the ${door.textContent} drawer`;
        door.addEventListener("click", () => {
          const open = side === "left" ? drawerState.open === key : dockState[side] === key;
          if (open) closeDrawers();
          else open(panel);
        });
        pluginDrawerDoors[key] = door;
        drawerDoorsEl.append(door);
      } else {
        door.setAttribute("role", "menuitem");
        door.title = `open the ${door.textContent} plugin panel`;
        door.addEventListener("click", () => open(panel));
        doors.append(door);
      }
      if (typeof panel.shortcut === "string" && /^[a-z]$/.test(panel.shortcut)) {
        pluginShortcuts.set(panel.shortcut, { panel, drawer: drawerMode });
        registeredLetters.push(panel.shortcut);
      }
    }
    if (drawerMode) drawerDoorsEl.hidden = mine.length === 0;
    else doors.hidden = mine.length === 0;
    // The letters the map teaches are these doors' letters, so a re-list repaints the map with them.
    paintShortcuts();
  }
  void listDoors();

  if (!drawerMode) {
    closeBtn.addEventListener("click", () => close());
    scrim.addEventListener("click", () => close());
  }

  /** The door for one panel, the way the three drawers' doors work: a press for the panel that is up
   * rolls it down, a press for any other brings that one up in its place. */
  function toggle(panel) {
    if (!panel || typeof panel.url !== "string" || panel.url === "") return;
    const key = `plugin:${typeof panel.name === "string" ? panel.name : ""}`;
    if (drawerMode) {
      const side = pluginSide(panel);
      const up = side === "left" ? drawerState.open === key : dockState[side] === key;
      if (up) return closeDrawers();
      return open(panel);
    }
    if (!drawer.hidden && drawer.dataset.plugin === key.slice("plugin:".length)) return close();
    return open(panel);
  }

  return {
    isOpen: () => (drawerMode ? ((drawerState.open === paneKey || dockState[paneSide] === paneKey) && paneKey !== "") : !drawer.hidden),
    close: () => (drawerMode ? closeDrawers() : close()),
    open,
    toggle,
    relist: listDoors,
  };
}
// ---------- the header menus ---------------------------------------------
// Three chips in the header, each opening one menu outside it. A menu that closed while its item held
// the focus would leave the keyboard on a hidden element, so closing hands the focus to the chip.
const viewBtn = document.getElementById("viewBtn");
const viewMenu = document.getElementById("viewMenu");
const housekeepingBtn = document.getElementById("housekeepingBtn");
const housekeepingMenu = document.getElementById("housekeepingMenu");
const toolboxBtn = document.getElementById("toolboxBtn");
const toolboxMenu = document.getElementById("toolboxMenu");
// The `+` at the board's corner opens the same menu shape, hanging upward off a button at the bottom
// edge: `up` says so, and the shell row it can reveal keeps the first item the focused one on open.
const newThreadBtn = document.getElementById("newThread");
const newMenu = document.getElementById("newMenu");
const shellBox = document.getElementById("shellBox");
const shellInput = document.getElementById("shellInput");
const shellRunBtn = document.getElementById("shellRun");
const headerMenus = [
  { btn: viewBtn, menu: viewMenu },
  { btn: housekeepingBtn, menu: housekeepingMenu },
  { btn: toolboxBtn, menu: toolboxMenu },
  { btn: newThreadBtn, menu: newMenu, up: true },
];
// The `new` confirmation lives in the housekeeping menu: shutting the menu resets it, so the next
// opening starts at `new` rather than a lingering `sure?`. Assigned where `armedPress` runs.
let resetNewBtn = () => {};

function placeHeaderMenu(menu, anchor, up = false) {
  const rect = uiRect(anchor);
  const width = menu.offsetWidth || 170;
  const height = menu.offsetHeight || 0;
  menu.style.left = `${Math.max(12, Math.min(rect.left, uiWidth() - width - 12))}px`;
  if (up) {
    // The `+` stands at the bottom edge, so its menu grows upward off it and stays on screen.
    menu.style.top = `${Math.max(12, rect.top - height - 4)}px`;
    return;
  }
  menu.style.top = `${rect.bottom + 4}px`;
}

function closeHeaderMenus() {
  for (const { btn, menu } of headerMenus) {
    if (menu.hidden) continue;
    const heldFocus = menu.contains(document.activeElement);
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (menu === housekeepingMenu) resetNewBtn();
    if (menu === newMenu) shellBox.hidden = true;
    if (heldFocus) btn.focus();
  }
}

function toggleHeaderMenu(btn, menu, up = false) {
  const opening = menu.hidden;
  closeHeaderMenus();
  shownConfig(false);
  closePick();
  if (!opening) return;
  menu.hidden = false;
  if (menu === newMenu) newMenuGeneration++;
  btn.setAttribute("aria-expanded", "true");
  placeHeaderMenu(menu, btn, up);
  menu.querySelector("button")?.focus();
}

viewBtn.addEventListener("click", () => toggleHeaderMenu(viewBtn, viewMenu));
housekeepingBtn.addEventListener("click", () => toggleHeaderMenu(housekeepingBtn, housekeepingMenu));
toolboxBtn.addEventListener("click", () => toggleHeaderMenu(toolboxBtn, toolboxMenu));
newThreadBtn.addEventListener("click", () => toggleHeaderMenu(newThreadBtn, newMenu, true));

// The buttons a keyboard may travel to: a hidden row's press, like the shell run while its box is put
// away, and a disabled one, are not stops on the way, or Up/Down/End would land where nothing shows.
function focusableMenuItems(menu) {
  return [...menu.querySelectorAll("button")].filter((item) => !item.disabled && !item.hidden && !item.closest("[hidden]"));
}

for (const { menu } of headerMenus) {
  menu.addEventListener("keydown", (event) => {
    // Typing a command in the `+` menu's own field is not menu travel: the arrows stay in the words.
    if (event.target.closest("input, textarea")) return;
    const items = focusableMenuItems(menu);
    const at = items.indexOf(document.activeElement);
    if (!items.length && event.key !== "Tab") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(at + step + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === "Tab") {
      closeHeaderMenus();
    }
  });
}

// The path already says what this page is: `/w/<id>` is a board of threads, whose field lives
// inside a card. Waiting for a frame from the server to decide that left a board looking like a
// one-session board whenever the stream was slow, stale or dead.
if (workspace) document.body.classList.add("threads");

const view = { x: 0, y: 0, k: 1 };
const cards = [];
const byId = new Map();
// The cards a drag carries together. Kept apart from `.active`, which is the one card the board is
// reading: marking several cards to move them says nothing about which one is being read.
const selectedIds = new Set();
let z = 1;
// Z order inside a thread: the newest card on top by default. Someone who wants the other
// way wants it every time, so the choice lives beside the rail's width.
const ORDER_KEY = "board.threadOrder";
let newestFirst = true;
try {
  newestFirst = localStorage.getItem(ORDER_KEY) !== "oldest";
} catch {}
const occupied = [];
let sawFirstCard = false;
/**
 * What a field was carrying, keyed by the card it is written for, `""` being the board itself. A draft
 * belongs to one card, so a card that leaves the board and comes back keeps its words.
 */
const drafts = new Map();
// A snapshot is what is already on the board, so nothing in it is new to the reader.
let replaying = false;
// Only the first snapshot of a session frames the board: a reconnect restores cards the human
// already arranged, so it must leave the view exactly where they left it.
let framedView = false;
let freshCount = 0;

const GAP = 18;
const STEP = 24;

// Cards are sized in columns rather than pixels: prose and chat at 120 characters,
// measured from the fonts actually in use.
const NOTE_COLS = 120;
let charWidths;

function measureCharWidths() {
  if (charWidths) return charWidths;
  const probe = (font, text) => {
    const span = document.createElement("span");
    span.style.cssText = `position:absolute;left:-9999px;top:0;white-space:pre;font:${font}`;
    span.textContent = text;
    document.body.appendChild(span);
    const perChar = uiRect(span).width / text.length;
    span.remove();
    return perChar;
  };
  const prose = "the quick brown fox jumps over a lazy dog, then writes another long line of ordinary prose";
  charWidths = {
    // Measure the same mono role that board CSS uses to lay out cards.
    mono: probe(`13px ${tokensFor(document.body).font(["--mono", "--studio-font-mono"], 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace')}`, "M".repeat(100)),
    prose: probe(getComputedStyle(document.body).font || "13px system-ui, sans-serif", prose),
  };
  return charWidths;
}

/**
 * Default width: gutter, text padding and borders included, so the columns really fit. A note and
 * the question card that answers it share one width, so a thread reads as one column.
 */
function defaultWidth(kind) {
  const widths = measureCharWidths();
  return Math.round(24 + 2 + widths.prose * NOTE_COLS);
}

const overlaps = (a, b) =>
  a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x && a.y < b.y + b.h + GAP && a.y + a.h + GAP > b.y;

/** Closest free spot to an anchor, searched outward in rings. The board owns placement, never the agent. */
function findFreeSpot(w, h, anchor) {
  const ax = anchor ? anchor.x : 60;
  const ay = anchor ? anchor.y : 60;
  let best = null;
  let bestScore = Infinity;
  for (let ring = 0; ring < 60; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const x = Math.round((ax + dx * STEP) / STEP) * STEP;
        const y = Math.round((ay + dy * STEP) / STEP) * STEP;
        if (x < 0 || y < 0) continue;
        const rect = { x, y, w, h };
        if (occupied.some((other) => overlaps(rect, other))) continue;
        const score = Math.hypot(x - ax, y - ay);
        if (score < bestScore) {
          bestScore = score;
          best = rect;
        }
      }
    }
    if (best) return best;
  }
  // Every ring was searched and none was free: put the card clear of the whole board, right of
  // the rightmost card and level with the highest one, instead of stacking it on the card that
  // already sits at the anchor.
  const right = occupied.reduce((far, spot) => Math.max(far, spot.x + spot.w), -Infinity);
  const top = occupied.reduce((high, spot) => Math.min(high, spot.y), Infinity);
  // Nothing placed yet (or nothing with a positive edge): the anchor is the whole board.
  if (right === -Infinity || top === Infinity) return { x: ax, y: ay, w, h };
  return { x: right + GAP, y: top, w, h };
}

/** The cards one reply spawned, oldest first: the order they arrived in. */
const threadMates = (thread) => cards.filter((card) => card.dataset.threadRoot === thread);

/**
 * A thread cascades from the card the reply was asked on, like a stack of windows: each card
 * one header lower and a little right, so every title stays readable. A long thread wraps into
 * a column right of the one before it instead of running off the canvas.
 */
const THREAD_STEP_Y = 34;
const THREAD_ROWS = 8;
const rectOf = (card) => JSON.parse(card.dataset.rect);

/**
 * One slot in a cascade: the column origin `right` the cascade opens from, the row it lands on,
 * and the card's size. Column 0 sits under the anchor; a later column clears the widest card of
 * the one before it, so both callers agree on the geometry.
 */
function cascadeSpot(origin, right, position, width, height) {
  const column = Math.floor((position - 1) / THREAD_ROWS);
  const step = ((position - 1) % THREAD_ROWS) + 1;
  return {
    x: (column ? right + GAP : origin.x) + step * STEP,
    y: origin.y + step * THREAD_STEP_Y,
    w: width,
    h: height,
  };
}

function threadSpot(thread, width, height) {
  const anchor = thread ? byId.get(thread) : null;
  const base = anchor && anchor.card.dataset.rect ? rectOf(anchor.card) : null;
  // An anchor that is gone, or a card with no thread, keeps the free-spot rule.
  if (!base) return null;
  const mates = threadMates(thread);
  const placed = [base, ...mates.map(rectOf)];
  const mine = new Set([thread, ...mates.map((card) => card.dataset.id)]);
  // Where the thread already reaches, read from the cards as they sit so sideways drift is
  // included and closing one cannot narrow the column it left behind. A wrap clears this.
  const right = placed.reduce((far, rect) => Math.max(far, rect.x + rect.w), -Infinity);
  // The first slot nobody else holds: a closed sibling leaves a hole, and the next arrival takes
  // it instead of landing exactly on a card that is still there.
  for (let position = 1; position <= cards.length + 1; position++) {
    const rect = cascadeSpot(base, right, position, width, height);
    // A card that is neither the anchor nor a sibling is in the way, so the cascade gives up
    // rather than opening a note buried under a card the human is reading.
    if (cards.some((card) => !mine.has(card.dataset.id) && overlaps(rect, rectOf(card)))) return null;
    if (!placed.some((other) => other.x === rect.x && other.y === rect.y)) return rect;
  }
  return null;
}

/**
 * Z within one thread only, so cards outside it keep the order the human gave them. The anchor
 * is the thread's oldest card and is ordered with its members; the restamp starts from the lowest
 * z the group already holds, so the thread keeps its place among the other cards however often
 * the pass runs.
 */
function applyThreadOrder(thread) {
  const anchor = byId.get(thread);
  const stack = anchor ? [anchor.card, ...threadMates(thread)] : threadMates(thread);
  if (!newestFirst) stack.reverse();
  let next = stack.reduce((low, card) => Math.min(low, Number(card.style.zIndex) || z), z);
  for (const card of stack) card.style.zIndex = next++;
  z = Math.max(z, next);
}

function applyAllThreadOrder() {
  for (const thread of new Set(cards.map((card) => card.dataset.threadRoot))) {
    if (thread) applyThreadOrder(thread);
  }
}

const viewportCenter = () => ({
  x: (viewport.clientWidth / 2 - view.x) / view.k,
  y: (viewport.clientHeight / 2 - view.y) / view.k,
});

// ---------- helpers ------------------------------------------------------
const el = (tag, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
};
// ---------- explorer: the decisions --------------------------------------
/**
 * The file tree's decisions, and none of its paint: paths, folders first, the pages a folder arrives in,
 * what is selected, the clipboard, what a drag may do, what a delete left undone, and which key belongs
 * to which surface.
 *
 * Every function here takes what it needs as an argument and touches no page, so `test/explorer.test.ts`
 * loads this block whole — from the banner above to the one that closes it — and drives it directly. It
 * must therefore keep calling nothing of the board's while it is being defined.
 */

/** The type a drag from the tree carries. It is the only proof that a drop is a reference rather than an
 *  upload, so a payload that did not come from this board's own tree is read and refused. */
const EXPLORER_PATH_MIME = "application/x-pi-studio-path";

/** POSIX, relative to the workspace root; `""` is the root itself. */
const exJoin = (dir, name) => (dir ? `${dir}/${name}` : name);
const exParentOf = (path) => {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
};
const exDepthOf = (path) => (path ? path.split("/").length : 0);
const exUnder = (path, dir) => (dir === "" ? true : path === dir || path.startsWith(`${dir}/`));

/**
 * A path from a page or from a drag, made safe: no `.`, no `..`, no empty step and no leading or trailing
 * separator. A walk above the root answers `null`, which is how a payload that leaves the workspace is
 * refused rather than clamped to something it was not.
 */
function exCleanPath(value) {
  if (typeof value !== "string" || value.includes("\0")) return null;
  const out = [];
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

/** `.git` is the repository's own bookkeeping, so the tree never lists it. A dot folder such as `.agents`
 *  is the human's and stays. */
const exHidden = (name) => name === ".git";

/** A dot name: the hidden files the name search's toggle decides whether to walk into. */
const exDotName = (name) => typeof name === "string" && name.startsWith(".");

/**
 * The folders a path sits under, from the root down to the folder that holds it. Revealing a path in
 * the tree opens exactly these, so the row the path names is on screen once they are read.
 */
function exAncestors(path) {
  const clean = exCleanPath(path);
  if (!clean) return [];
  const out = [""];
  let dir = "";
  for (const part of clean.split("/").slice(0, -1)) {
    dir = dir ? `${dir}/${part}` : part;
    out.push(dir);
  }
  return out;
}

/**
 * The last step of a path, which is the folder's own name. The drawer's header says this, so a workspace
 * is named after the folder the human opened rather than after the route that reached it, and a flag such
 * as `repo: true` is never printed in its place.
 */
function exBasename(path) {
  const steps = String(path ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean);
  return steps.length ? steps[steps.length - 1] : "";
}

/**
 * A workspace path as a human writes it: the home folder shortened to `~`, everything else left as it is.
 * The drawer's header prints this, so a workspace under the home folder reads `~/projekty/pi-studio`
 * instead of a long absolute path, and one outside it keeps its full path.
 */
function exShortPath(path, home) {
  const raw = String(path ?? "").replaceAll("\\", "/");
  if (!raw) return "";
  const base = String(home ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  if (!base) return raw;
  if (raw === base) return "~";
  if (raw.startsWith(`${base}/`)) return `~${raw.slice(base.length)}`;
  return raw;
}

/** Folders first, then names the way a person reads them: `file2` comes before `file10`. */
function exSortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (Boolean(a.dir) !== Boolean(b.dir)) return a.dir ? -1 : 1;
    const left = a.name.toLowerCase();
    const right = b.name.toLowerCase();
    if (left === right) return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    return left.localeCompare(right, undefined, { numeric: true });
  });
}

// ---------- one folder, in as many pages as it arrives in -------------------
/** A folder's listing, as the drawer keeps it while the pages land. */
function exListing() {
  return {
    seq: 0,
    parent: "",
    entries: [],
    seen: new Set(),
    total: 0,
    truncated: false,
    next: null,
    root: "",
    // Whether the workspace folder is itself a repository. It is a flag, never a name: the header says
    // the folder's own basename.
    repo: false,
    dirty: [],
    dirtyTruncated: false,
    state: "new",
    trouble: "",
  };
}

/** A new read of this folder: every earlier reply is stale from here on. */
function exListingStart(listing, parent = listing.parent) {
  listing.seq += 1;
  listing.parent = parent;
  listing.entries = [];
  listing.seen = new Set();
  listing.total = 0;
  listing.truncated = false;
  listing.next = null;
  listing.state = "loading";
  listing.trouble = "";
  return listing.seq;
}

/**
 * One page of a folder. A page whose ticket is not the listing's is a reply from a folder the human has
 * already left, so it is dropped rather than merged. Duplicate names are folded, and every page is sorted
 * into the list it belongs to, because a folder of more than one page arrives in name order per page.
 */
function exListingPage(listing, ticket, page) {
  if (ticket !== listing.seq) return false;
  for (const raw of Array.isArray(page?.entries) ? page.entries : []) {
    const name = typeof raw?.name === "string" ? raw.name : "";
    if (!name || exHidden(name)) continue;
    const path = exCleanPath(raw.path) ?? exJoin(listing.parent, name);
    if (listing.seen.has(path)) continue;
    listing.seen.add(path);
    listing.entries.push({
      name,
      path,
      dir: Boolean(raw.dir),
      size: Number(raw.size) || 0,
      mtime: Number(raw.mtime) || 0,
      link: Boolean(raw.link),
      git: typeof raw.git === "string" ? raw.git : "",
    });
  }
  listing.total = Number(page?.total) || listing.entries.length;
  listing.next = page?.next ?? null;
  listing.truncated = Boolean(page?.truncated);
  if (typeof page?.root === "string" && page.root) listing.root = page.root;
  listing.repo = Boolean(page?.repo);
  for (const dir of Array.isArray(page?.dirty) ? page.dirty : []) {
    const clean = exCleanPath(dir);
    if (clean !== null && !listing.dirty.includes(clean)) listing.dirty.push(clean);
  }
  if (page?.dirtyTruncated) listing.dirtyTruncated = true;
  listing.entries = exSortEntries(listing.entries);
  listing.state = listing.next ? "loading" : "ready";
  return true;
}

// ---------- what is selected ----------------------------------------------
function exSelection() {
  return { paths: new Set(), anchor: "", lead: "" };
}

function exSelect(sel, path) {
  sel.paths.clear();
  if (path) sel.paths.add(path);
  sel.anchor = path;
  sel.lead = path;
  return sel;
}

function exSelectToggle(sel, path) {
  if (sel.paths.has(path)) sel.paths.delete(path);
  else sel.paths.add(path);
  sel.anchor = path;
  sel.lead = path;
  return sel;
}

/** The range between the anchor and this row, in the order the rows are drawn. */
function exSelectRange(sel, order, path) {
  const from = order.indexOf(sel.anchor);
  const to = order.indexOf(path);
  if (from < 0 || to < 0) return exSelect(sel, path);
  sel.paths.clear();
  for (const one of order.slice(Math.min(from, to), Math.max(from, to) + 1)) sel.paths.add(one);
  sel.lead = path;
  return sel;
}

function exSelectAll(sel, order) {
  sel.paths = new Set(order);
  sel.anchor = order[0] ?? "";
  sel.lead = order[order.length - 1] ?? "";
  return sel;
}

/**
 * A press that lands on the same row twice inside a moment is one intent, not two: a folder opened by a
 * double press stays open instead of being shut again by the second half of the same gesture. The clock
 * is handed in so the answer is a fact about the press, not about when this ran.
 */
function exPressAgain(held, path, now) {
  const repeated = Boolean(path) && held.path === path && now - held.at < 400;
  return { repeated, next: repeated ? { path: "", at: 0 } : { path, at: now } };
}

/**
 * What a second press on a row asks for: a file opens in the editor, and a folder asks for nothing this
 * way because a press already opens it. A symbolic link is read rather than edited, because the daemon
 * will not promise to write through a link to a file this workspace does not own.
 */
function exEditTarget(entry) {
  if (!entry || entry.dir) return "";
  return entry.link ? "read" : "edit";
}

/**
 * What a path opens as, from the last extension in its name: a picture, the vector format browsers
 * draw, a document, sound, markdown, html, or plain text. The drawer decides from the name before it
 * asks the daemon for anything, so a picture never travels the text read that would refuse it. A
 * dotfile, a name with no extension and a name no kind here knows are plain text, as a path with a
 * trailing dot is. The server names the same kinds for its raw route; a name the two disagree on is
 * answered by the server, never drawn by guess.
 */
function exPreviewKind(path) {
  const name = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "text";
  const ext = name.slice(dot + 1).toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"].includes(ext)) return "image";
  if (ext === "svg") return "svg";
  if (ext === "pdf") return "pdf";
  if (["mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac"].includes(ext)) return "audio";
  if (["md", "markdown"].includes(ext)) return "markdown";
  if (["html", "htm"].includes(ext)) return "html";
  return "text";
}

/**
 * Whether a press on this row opens or closes it. A folder is a switch, and the whole row is its handle:
 * the arrow toggles, and so does the name, because that is how the explorer this one copies behaves. A
 * press carrying shift, ctrl or command is picking several rows instead, so it only picks.
 */
function exPressOpens(entry, event) {
  if (!entry?.dir) return false;
  if (event?.target?.classList?.contains("ex-twist")) return true;
  return !event?.shiftKey && !event?.ctrlKey && !event?.metaKey;
}

/**
 * What one press on a row asks the drawer to do, once the press before it is known. A press that is picking
 * several rows only picks; a folder is a switch whose second half is swallowed; a file's second press is
 * the edit its row exists for, while a slow second press is a new choice and only selects. A row being
 * renamed asks for nothing, because the field over it is what the presses land on.
 */
function exPressAction(entry, press, event, renaming = false) {
  if (renaming) return "";
  if (!entry?.dir) {
    if (event?.shiftKey || event?.ctrlKey || event?.metaKey) return "select";
    return press?.repeated ? "open" : "select";
  }
  if (!exPressOpens(entry, event)) return "select";
  return press?.repeated ? "" : "toggle";
}

// ---------- a path that moved, and everything that named it -----------------
/**
 * Where a path stands after the folder it lived in was renamed or moved: it and every descendant follow
 * the prefix. A path that stood somewhere else is left exactly where it was, so a name that merely starts
 * with the same letters is never dragged along.
 */
function exRebasePath(path, from, to) {
  if (!from) return path;
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path;
}

/**
 * A listing that stood under a renamed or moved folder. Its own key, every row's path and the set of names
 * it has already taken all move together: a descendant row that kept its old path would name a file that
 * is no longer there, and a later refresh would add the new spelling beside the stale one.
 */
function exRebaseListing(listing, from, to) {
  listing.parent = exRebasePath(listing.parent, from, to);
  for (const entry of listing.entries) entry.path = exRebasePath(entry.path, from, to);
  listing.seen = new Set([...listing.seen].map((path) => exRebasePath(path, from, to)));
  return listing;
}

/**
 * Everything else the drawer holds by path: the selection and its lead row, the file clipboard, a name
 * being typed and the folder a new name was going into. They follow the file they named, so a rename does
 * not silently drop the selection or the cut the human was about to paste.
 */
function exRebaseHeld(held, from, to) {
  if (held.sel) {
    held.sel.paths = new Set([...held.sel.paths].map((path) => exRebasePath(path, from, to)));
    held.sel.anchor = exRebasePath(held.sel.anchor, from, to);
    held.sel.lead = exRebasePath(held.sel.lead, from, to);
  }
  if (held.clip) held.clip.paths = held.clip.paths.map((path) => exRebasePath(path, from, to));
  if (held.renaming) held.renaming = exRebasePath(held.renaming, from, to);
  if (held.draft?.dir) held.draft = { ...held.draft, dir: exRebasePath(held.draft.dir, from, to) };
  return held;
}

/**
 * The whole tree after a path moved. Every listing is rekeyed under its new name and every row inside it
 * with it, the folders left open stay open on the rows they were opened on, and the selection, the
 * clipboard and the inline names follow their own paths. Nothing is left keyed by a spelling that no
 * longer exists on disk, so a later read of the folder adds no twin beside it.
 */
function exRebaseTree(state, from, to) {
  const held = new Map();
  for (const [dir, listing] of state.folders) {
    held.set(exRebasePath(dir, from, to), exRebaseListing(listing, from, to));
  }
  state.folders = held;
  state.expanded = new Set([...state.expanded].map((dir) => exRebasePath(dir, from, to)));
  return exRebaseHeld(state, from, to);
}

/** A refresh keeps what still exists and lets go of what does not; the dropped names come back so a
 *  message holding one can be told it lost its file. */
function exSelectKeep(sel, known) {
  const gone = [];
  for (const path of [...sel.paths]) {
    if (!known.has(path)) {
      sel.paths.delete(path);
      gone.push(path);
    }
  }
  if (!known.has(sel.lead)) sel.lead = "";
  if (!known.has(sel.anchor)) sel.anchor = "";
  return gone;
}

// ---------- cut and copy --------------------------------------------------
function exClip() {
  return { mode: "", paths: [] };
}

function exClipSet(clip, mode, paths) {
  clip.paths = [...paths];
  clip.mode = clip.paths.length ? mode : "";
  return clip;
}

function exClipClear(clip) {
  clip.mode = "";
  clip.paths = [];
  return clip;
}

/** Why this paste cannot land in that folder, or `""` when it can. A folder cannot go inside itself, and
 *  neither a cut nor a copy may land where it already is. */
function exPasteTrouble(clip, dest) {
  if (!clip.paths.length) return "nothing is on the file clipboard";
  for (const path of clip.paths) {
    if (exUnder(dest, path)) return "a folder cannot go inside itself";
    if (clip.mode === "cut" && exParentOf(path) === dest) return "that is where it already is";
  }
  return "";
}

// ---------- a drag from the tree ------------------------------------------
/** What a transfer carries: the tree's own paths, a file from the desktop, or nothing this drawer wants. */
function exDragKind(types) {
  const held = [...(types ?? [])];
  if (held.includes(EXPLORER_PATH_MIME)) return "path";
  if (held.includes("Files")) return "os";
  return "";
}

function exDragPayload(workspace, refs) {
  return JSON.stringify({ workspace, paths: refs.map((one) => ({ path: one.path, dir: Boolean(one.dir) })) });
}

/**
 * A dropped payload, read against the workspace it lands in. The workspace has to be this board's, and
 * every path has to be a relative path that stays inside it: a payload naming `/etc/passwd`, `../..` or
 * another board's folder is refused with a reason rather than trimmed into something plausible.
 */
function exReadDrag(text, expectedWorkspace) {
  let data;
  try {
    data = JSON.parse(typeof text === "string" ? text : "");
  } catch {
    return { ok: false, reason: "that drag carried nothing this board can read" };
  }
  if (!data || data.workspace !== expectedWorkspace) return { ok: false, reason: "that drag came from another workspace" };
  const refs = [];
  for (const one of Array.isArray(data.paths) ? data.paths : []) {
    const raw = typeof one === "string" ? one : one?.path;
    // A payload carries paths relative to the root it names. An absolute one, a UNC one or a drive
    // letter is refused outright rather than trimmed down to something that looks local.
    if (typeof raw !== "string" || raw === "" || raw !== raw.trim() || raw.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(raw)) {
      return { ok: false, reason: "that drag named a path outside the workspace" };
    }
    const path = exCleanPath(raw);
    if (path === null || path === "") return { ok: false, reason: "that drag named a path outside the workspace" };
    if (refs.some((held) => held.path === path)) continue;
    refs.push({ path, dir: Boolean(typeof one === "object" && one?.dir) });
  }
  if (!refs.length) return { ok: false, reason: "that drag named no files" };
  return { ok: true, paths: refs };
}

// ---------- paths a message carries ---------------------------------------
/** The absolute path a relative one names. The board's root is the workspace's own, never a thread's. */
const exAbsolute = (root, rel) => (rel ? `${root.replace(/\/+$/, "")}/${rel}` : root.replace(/\/+$/, ""));

/** The relative path under the root, or `null` when the absolute one stands somewhere else. */
function exRelative(root, absolute) {
  const base = root.replace(/\/+$/, "");
  if (absolute === base) return "";
  return absolute.startsWith(`${base}/`) ? absolute.slice(base.length + 1) : null;
}

/** Add these paths to what a message carries, once each. */
function exAttachRefs(picked, root, refs) {
  let added = 0;
  let known = 0;
  for (const one of refs) {
    const absolute = exAbsolute(root, one.path);
    if (picked.has(absolute)) {
      known += 1;
      continue;
    }
    picked.set(absolute, { dir: Boolean(one.dir), missing: false });
    added += 1;
  }
  return { added, known };
}

/**
 * A rename or a move rewrote a path: every reference at or under the old one follows it, so a message
 * still names the file it was written about.
 */
function exRetargetRefs(picked, root, from, to) {
  const moved = [];
  for (const [absolute, meta] of [...picked]) {
    const rel = exRelative(root, absolute);
    if (rel === null) continue;
    if (rel !== from && !rel.startsWith(`${from}/`)) continue;
    const next = exAbsolute(root, `${to}${rel.slice(from.length)}`);
    picked.delete(absolute);
    picked.set(next, meta);
    moved.push([absolute, next]);
  }
  return moved;
}

/** A path that is gone stays in the message, marked: a reference that vanished is worth seeing. */
function exMarkMissing(picked, root, removed) {
  let marked = 0;
  for (const [absolute, meta] of picked) {
    const rel = exRelative(root, absolute);
    if (rel === null) continue;
    if (removed.some((one) => exUnder(rel, one))) {
      if (!meta.missing) marked += 1;
      meta.missing = true;
    }
  }
  return marked;
}

// ---------- what a delete left undone -------------------------------------
/**
 * A delete answers 200, or 207 when only some of it happened. Nothing is retried that already went, and
 * a name the trash bin could not take is asked about on its own before anything permanent is done.
 */
function exDeleteResult(status, body) {
  const result = { deleted: [], trashed: Boolean(body?.trashed), needsPermanent: [], failed: [], partial: status === 207 };
  for (const one of Array.isArray(body?.deleted) ? body.deleted : []) {
    const path = exCleanPath(one);
    if (path) result.deleted.push(path);
  }
  for (const one of Array.isArray(body?.needsPermanent) ? body.needsPermanent : []) {
    const path = exCleanPath(one);
    if (path && !result.deleted.includes(path) && !result.needsPermanent.includes(path)) result.needsPermanent.push(path);
  }
  for (const one of Array.isArray(body?.failed) ? body.failed : []) {
    const path = exCleanPath(one?.path) ?? String(one?.path ?? "");
    if (!path || result.deleted.includes(path)) continue;
    result.failed.push({ path, error: String(one?.error ?? "failed") });
  }
  return result;
}

/** The names to resend with `permanent: true`: only those the trash refused, never one already gone. */
const exPermanentPaths = (result) =>
  result.needsPermanent.filter((path) => !result.deleted.includes(path) && !result.failed.some((one) => one.path === path));

/**
 * What a batch operation refused, in the daemon's own words. A single-name clash answers 409 with one
 * reason, and a batch answers 207 with a row per name; both carry `failed[].error`, and both are read here
 * so the human is told the actual cause instead of a guess at it.
 */
function exFailedLines(body) {
  const lines = [];
  for (const one of Array.isArray(body?.failed) ? body.failed : []) {
    const path = String(one?.path ?? "").trim();
    const error = String(one?.error ?? "").trim() || "refused";
    const line = path ? `${path}: ${error}` : error;
    if (!lines.includes(line)) lines.push(line);
  }
  return lines;
}

// ---------- names a file may take -----------------------------------------
/** Why this name cannot be made in that folder, or `""` when it can. */
function exNameTrouble(name) {
  const name_ = String(name ?? "").trim();
  if (!name_) return "a name is needed";
  if (name_ === "." || name_ === "..") return "that is not a name";
  if (/[\\/]/.test(name_)) return "a name holds no slash";
  if (name === " ") return "a name is needed";
  if (name_ === ".git") return ".git belongs to the repository";
  if (name_.length > 255) return "that name is too long";
  return "";
}

// ---------- the three drawers ---------------------------------------------
function exDrawers(open = "") {
  return { open };
}

function exDrawerOpen(state, name) {
  state.open = name;
  return state;
}

function exDrawerClose(state) {
  state.open = "";
  return state;
}

function exDrawerToggle(state, name) {
  state.open = state.open === name ? "" : name;
  return state;
}

// ---------- which key belongs where ---------------------------------------
/**
 * A plain letter reaches the board only while nothing is being typed and no surface of the drawer is
 * reading the keyboard. The order Escape works through is the same order as this list: the editor a file
 * opens in stands over everything, a name being edited or a menu standing open goes before the drawer,
 * and the drawer goes before the card the board is reading.
 */
const EX_ESCAPE_ORDER = ["editor", "confirm", "menu", "rename", "create", "sheet", "plugin", "git", "kontainer", "terminal", "logs", "drawer", "card"];

function exEscapeTarget(open) {
  for (const one of EX_ESCAPE_ORDER) if (open?.[one]) return one;
  return "";
}

/** What a plain letter does on the board, or `""` when it does nothing here. */
function exBoardLetter(key, { shift = false, typing = false, panel = false, surface = false } = {}) {
  if (typing || panel || surface) return "";
  const raw = String(key ?? "");
  // A browser reports a shifted letter as the capital itself, so the capital stands as its own proof.
  const shifted = shift || raw !== raw.toLowerCase();
  const lower = raw.toLowerCase();
  if (lower === "f") return shifted ? "fit" : "files";
  if (shifted) return "";
  if (lower === "d") return "source";
  if (lower === "a") return "activity";
  return "";
}


// ---------- conflict hunks ------------------------------------------------
/**
 * One unresolved hunk in a marked file: where the whole block stands in the text — by offset for an
 * acceptance and by `startLine`/`endLine` (1-based, inclusive) for the merge editor's tinted blocks —
 * and the two sides it holds. The parser reads ordinary markers and the diff3 base section, and
 * refuses a block that never closes, so an acceptance never replaces the wrong lines.
 */
function exConflictHunks(text) {
  const lines = String(text ?? "").split("\n");
  const hunks = [];
  let at = 0;
  const offsets = lines.map((line) => {
    const start = at;
    at += line.length + 1;
    return start;
  });
  let i = 0;
  while (i < lines.length) {
    if (!/^<{7,}( |$)/.test(lines[i])) {
      i += 1;
      continue;
    }
    const start = i;
    const ours = [];
    let j = i + 1;
    let base = null;
    let theirs = [];
    let closed = false;
    while (j < lines.length && !/^={7,}$/.test(lines[j]) && !/^\|{7,}( |$)/.test(lines[j])) {
      ours.push(lines[j]);
      j += 1;
    }
    if (j < lines.length && /^\|{7,}( |$)/.test(lines[j])) {
      base = [];
      j += 1;
      while (j < lines.length && !/^={7,}$/.test(lines[j])) {
        base.push(lines[j]);
        j += 1;
      }
    }
    if (j < lines.length && /^={7,}$/.test(lines[j])) {
      j += 1;
      while (j < lines.length && !/^>{7,}( |$)/.test(lines[j])) {
        theirs.push(lines[j]);
        j += 1;
      }
      if (j < lines.length) closed = true;
    }
    if (!closed) return hunks;
    hunks.push({ index: hunks.length, start: offsets[start], end: offsets[j] + lines[j].length + 1, ours, theirs, base, startLine: start + 1, endLine: j + 1 });
    i = j + 1;
  }
  return hunks;
}

/** Accept one hunk: `current`, `incoming`, or `both` (current first, the way git writes it). */
function exConflictAccept(text, index, choice) {
  const hunks = exConflictHunks(text);
  const hunk = hunks[index];
  if (!hunk) return String(text ?? "");
  const side = choice === "incoming" ? hunk.theirs : choice === "both" ? [...hunk.ours, ...hunk.theirs] : hunk.ours;
  const replacement = side.length ? side.join("\n") + "\n" : "";
  return String(text).slice(0, hunk.start) + replacement + String(text).slice(hunk.end);
}

// ---------- text onto the clipboard ---------------------------------------
/**
 * Copying a path goes through the browser's clipboard where there is one. A board reached over the
 * network is not a secure context and has none, so the caller's selection-copy stands in for it; a copy
 * that neither can do rejects, and the drawer then says the path out loud instead.
 */
function exCopyText(text, ports) {
  if (ports?.writeText) return Promise.resolve(ports.writeText(text));
  if (ports?.selectCopy) return Promise.resolve(ports.selectCopy(text));
  return Promise.reject(new Error("no clipboard on this page"));
}

// ---------- the icon a name wears ----------------------------------------
/**
 * The Seti theme's own answer for a file: its exact name first, then the longest extension it knows,
 * then the theme's default. Folders are the theme's codicons, which is what VS Code draws for an icon
 * theme that names no folder of its own — and this one names none.
 */
function exIcon(theme, entry) {
  if (!theme || entry?.dir) return null;
  const name = String(entry.name ?? "").toLowerCase();
  const defs = theme.iconDefinitions ?? {};
  let key = theme.fileNames?.[name];
  if (!key) {
    const parts = name.split(".");
    for (let at = 1; at < parts.length && !key; at += 1) key = theme.fileExtensions?.[parts.slice(at).join(".")];
  }
  const def = defs[key ?? theme.file];
  if (!def?.fontCharacter) return null;
  const code = Number.parseInt(String(def.fontCharacter).replace(/^\\/, ""), 16);
  if (!Number.isFinite(code)) return null;
  return { glyph: String.fromCodePoint(code), color: def.fontColor || "" };
}

/** What Git says about a name, in the one word the row's colour is chosen by. */
function exGitKind(git) {
  const xy = String(git ?? "");
  if (!xy.trim()) return "";
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflicting";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("A") || xy === "??") return "untracked";
  if (xy.includes("!")) return "ignored";
  if (xy.includes("M") || xy.includes("R") || xy.includes("T")) return "modified";
  return "modified";
}

/**
 * The letter VS Code puts at the right of a decorated row. A name Git has never tracked wears `U`, which
 * is the badge VS Code shows; `?` is only how Git's own porcelain spells it.
 */
function exGitBadge(git) {
  const letters = String(git ?? "").replace(/\s/g, "");
  if (!letters) return "";
  if (letters === "??") return "U";
  return letters[0];
}

// ---------- what the editor's save leaves behind ---------------------------
/**
 * The file the editor holds once the daemon has taken the write. The two stamps are the ones the answer
 * named, and they are kept when they are numbers of their own: an emptied file's size is `0`, and that
 * zero is what the next save is checked against, so it may not be folded away like a missing number.
 */
function exSavedDoc(doc, content, answer) {
  const stamp = (value, fallback) => {
    const number = typeof value === "string" && value.trim() ? Number(value) : value;
    return typeof number === "number" && Number.isFinite(number) ? number : fallback;
  };
  return {
    ...doc,
    text: String(content ?? ""),
    mtime: stamp(answer?.mtime, doc.mtime),
    size: stamp(answer?.size, doc.size),
  };
}

/**
 * What the status line says when a save lands. Text typed while the write was out is still unsaved, so
 * the answer is read against what the surface holds now rather than against the text that was sent.
 */
function exSaveStatus(dirty) {
  return dirty ? { text: "unsaved changes", tone: "dirty" } : { text: "saved", tone: "" };
}

const explorerCore = {
  join: exJoin,
  parentOf: exParentOf,
  dotName: exDotName,
  ancestors: exAncestors,
  depthOf: exDepthOf,
  under: exUnder,
  cleanPath: exCleanPath,
  basename: exBasename,
  shortPath: exShortPath,
  sortEntries: exSortEntries,
  listing: exListing,
  listingStart: exListingStart,
  listingPage: exListingPage,
  selection: exSelection,
  select: exSelect,
  selectToggle: exSelectToggle,
  selectRange: exSelectRange,
  selectAll: exSelectAll,
  pressOpens: exPressOpens,
  pressAgain: exPressAgain,
  pressAction: exPressAction,
  editTarget: exEditTarget,
  previewKind: exPreviewKind,
  selectKeep: exSelectKeep,
  rebasePath: exRebasePath,
  rebaseListing: exRebaseListing,
  rebaseHeld: exRebaseHeld,
  rebaseTree: exRebaseTree,
  clipboard: exClip,
  clipSet: exClipSet,
  clipClear: exClipClear,
  pasteTrouble: exPasteTrouble,
  dragKind: exDragKind,
  dragPayload: exDragPayload,
  readDrag: exReadDrag,
  absolute: exAbsolute,
  relative: exRelative,
  attachRefs: exAttachRefs,
  retargetRefs: exRetargetRefs,
  markMissing: exMarkMissing,
  deleteResult: exDeleteResult,
  permanentPaths: exPermanentPaths,
  failedLines: exFailedLines,
  nameTrouble: exNameTrouble,
  drawers: exDrawers,
  drawerOpen: exDrawerOpen,
  drawerClose: exDrawerClose,
  drawerToggle: exDrawerToggle,
  escapeTarget: exEscapeTarget,
  boardLetter: exBoardLetter,
  conflictHunks: exConflictHunks,
  conflictAccept: exConflictAccept,
  copyText: exCopyText,
  icon: exIcon,
  gitKind: exGitKind,
  gitBadge: exGitBadge,
  saveDoc: exSavedDoc,
  saveStatus: exSaveStatus,
  PATH_MIME: EXPLORER_PATH_MIME,
};

// ---------- explorer: the decisions end ----------------------------------
/** The card dot's colour, in one place so the card and its rail row cannot drift apart. */
const dotKind = (kind) =>
  kind === "html" ? "code" : kind === "question" ? "question" : kind === "sticky" ? "sticky" : "note";
/**
 * The world is zoomed with the CSS `zoom` property, so text is laid out at the size it is
 * shown at and never softens the way a scaled bitmap does. `zoom` scales the element's own
 * offsets too, hence dividing the pan by the scale.
 */
const ZOOM_SUPPORTED = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("zoom", "2");
// Keep each wheel delta and pivot, but share one viewport measure and one DOM update per frame.
let viewFrame = 0;
let wheelBox = null;
const wheelCanvas = () => (wheelBox ??= { rect: uiRect(viewport), height: viewport.clientHeight });
let arrowZoom;
const applyView = () => {
  // A direct pan, fit or zoom lands now: a wheel frame still queued would only write it again.
  if (viewFrame) {
    cancelAnimationFrame(viewFrame);
    viewFrame = 0;
  }
  wheelBox = null;
  if (ZOOM_SUPPORTED) {
    world.style.zoom = view.k;
    world.style.left = `${view.x / view.k}px`;
    world.style.top = `${view.y / view.k}px`;
  } else {
    // Older browsers only have the bitmap scale, which softens text while it catches up.
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  }
  if (typeof recomputePill === "function") recomputePill();
  resetBtn.textContent = `${Math.round(view.k * 100)}%`;
  // The board's zoom scales the focus ring drawn inside it too, so the rule in index.html
  // divides the ring by this to keep it the same thickness at every zoom.
  document.documentElement.style.setProperty("--zoom", String(view.k));
  if (arrowZoom !== view.k) {
    arrowZoom = view.k;
    if (manualLinks.length || previewLink) scheduleArrows();
  }
  // Every pan, zoom and fit comes through here, so the minimap has one place to hear about them.
  scheduleMap();
  // A drawing hung off a chip is part of the board it hangs off: a pan or a zoom carries its chip
  // away, and the panel follows it and grows with the zoom, instead of only following a window resize.
  if (!flowPeek.hidden) {
    sizeFlowPeek();
    placeFlowPeek();
  }
};

function applyViewSoon() {
  if (viewFrame) return;
  viewFrame = requestAnimationFrame(() => {
    viewFrame = 0;
    applyView();
  });
}

  // ---------- predecessor arrows -------------------------------------------
  // A card may arrive with `after`: the ids of the cards its work follows from. One arrow each,
  // drawn in a single SVG inside the world, so the lines sit in board space and the zoom scales them
  // like any other child. Their weight is held in `index.html`, which divides it by the zoom: a link
  // between two cards is one thin line whether the board is fitted or at 100%, and it never steps out
  // of the way, because a link is what the map of a thread is made of.
  const ARROW_NS = "http://www.w3.org/2000/svg";
  // No approved role holds this slate, so it stays the literal it always was — recorded here,
  // never silently remapped onto an unrelated one.
  const ARROW_INK = "#94a3b8";
  const arrows = document.createElementNS(ARROW_NS, "svg");
  arrows.classList.add("pred-arrows");
  // Under the cards: they carry z-index from 1 up, while this layer stays at 0.
  arrows.style.cssText = "position:absolute;left:0;top:0;overflow:visible;pointer-events:none;z-index:0";
  arrows.setAttribute("aria-hidden", "true");
  arrows.innerHTML =
    `<defs><marker id="predHead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="strokeWidth" orient="auto">` +
    `<path d="M2,1 L9,5 L2,9" fill="none" stroke="${ARROW_INK}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></marker></defs>`;
  const arrowGroup = document.createElementNS(ARROW_NS, "g");
  arrowGroup.classList.add("links");
  arrows.append(arrowGroup);
  const linkHits = document.createElementNS(ARROW_NS, "g");
  linkHits.classList.add("card-link-hits");
  const linkPreview = document.createElementNS(ARROW_NS, "path");
  linkPreview.classList.add("card-link-preview");
  linkPreview.setAttribute("marker-end", "url(#predHead)");
  arrows.append(linkHits, linkPreview);
  world.insertBefore(arrows, world.firstChild);

  let manualLinks = [];
  let previewLink = null;
  const pairKey = (from, to) => JSON.stringify([from, to]);
  const linkControls = createCardLinkControls({
    world,
    boardPoint,
    updatePreview: (preview) => { previewLink = preview; scheduleArrows(); },
    cardTitle: (id) => byId.get(id)?.data.title || id,
    writeLink: async (link) => {
      const response = await fetch(`/card/link?${auth}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(link),
      });
      await checkResponse(response);
    },
    onError: (error) => footNote(`Could not link cards: ${error.message}`, true),
  });

  /** The ids of the cards a card follows from, kept on the element so a redraw reads no map. */
  function setAfter(card, after) {
    if (Array.isArray(after) && after.length) card.dataset.after = JSON.stringify(after);
    else card.dataset.after = "";
    scheduleArrows();
  }

  /** A card's box in board units, the same measure boardBounds takes. */
  const cardBox = (card) => ({
    x: parseFloat(card.style.left),
    y: parseFloat(card.style.top),
    w: card.offsetWidth,
    h: card.offsetHeight,
  });

  /** A box a line can actually be drawn between: a card mid-arrival has no position yet. */
  const drawable = (box) => Number.isFinite(box.x) && Number.isFinite(box.y) && box.w > 0 && box.h > 0;

  /**
   * The line from one card to the card that follows it: out of the facing edges, with a slight S so
   * a long hop reads as a route rather than a straight rule.
   */
  function arrowPoints(a, b) {
    const dx = b.x + b.w / 2 - (a.x + a.w / 2);
    const dy = b.y + b.h / 2 - (a.y + a.h / 2);
    // Mostly under or over: the arrow leaves a bottom edge and lands on a top edge.
    if (Math.abs(dy) > Math.abs(dx)) {
      const [sy, ey] = dy > 0 ? [a.y + a.h, b.y] : [a.y, b.y + b.h];
      const sx = a.x + a.w / 2;
      const ex = b.x + b.w / 2;
      const my = (sy + ey) / 2;
      return [[sx, sy], [sx, my], [ex, my], [ex, ey]];
    }
    const [sx, ex] = dx > 0 ? [a.x + a.w, b.x] : [a.x, b.x + b.w];
    const sy = a.y + a.h / 2;
    const ey = b.y + b.h / 2;
    const mx = (sx + ex) / 2;
    return [[sx, sy], [mx, sy], [mx, ey], [ex, ey]];
  }

  const arrowPath = ([a, b, c, d]) => `M${a} C${b} ${c} ${d}`;
  const halfway = ([ax, ay], [bx, by]) => [(ax + bx) / 2, (ay + by) / 2];

  /** For two opposite links on the same curve, the half near each arrowhead edits that link. */
  function linkHitPoints([a, b, c, d]) {
    const mid = halfway(b, c);
    const end = halfway(c, d);
    return [halfway(a, d), halfway(mid, end), end, d];
  }

  function linkHitsFor(link, points, hasReverse) {
    const hit = document.createElementNS(ARROW_NS, "path");
    hit.classList.add("card-link-hit");
    hit.setAttribute("d", arrowPath(hasReverse ? linkHitPoints(points) : points));
    const title = document.createElementNS(ARROW_NS, "title");
    title.textContent = link.label || "Edit link";
    hit.append(title);
    const open = (event) => { event.stopPropagation(); linkControls.open(link); };
    const keepBoardStill = (event) => { if (event.button === 0) event.stopPropagation(); };
    hit.addEventListener("pointerdown", keepBoardStill);
    hit.addEventListener("click", open);
    if (!link.label) return [hit];
    const text = document.createElementNS(ARROW_NS, "text");
    const [a, b, , d] = points;
    const [x, y] = halfway(a, d);
    const vertical = a[0] === b[0];
    const sign = (vertical ? d[1] - a[1] : d[0] - a[0]) >= 0 ? 1 : -1;
    const gap = 9 / view.k;
    text.classList.add("card-link-caption");
    text.setAttribute("x", x + (vertical ? sign * gap : 0));
    text.setAttribute("y", y - (vertical ? 0 : sign * gap));
    text.setAttribute("text-anchor", vertical ? (sign > 0 ? "start" : "end") : "middle");
    text.setAttribute("dominant-baseline", vertical ? "central" : (sign > 0 ? "auto" : "hanging"));
    const characters = [...link.label];
    text.textContent = characters.length > 32 ? `${characters.slice(0, 31).join("")}…` : link.label;
    text.append(title.cloneNode(true));
    text.addEventListener("pointerdown", keepBoardStill);
    text.addEventListener("click", open);
    return [hit, text];
  }

  /** Rebuild the arrows and their editing targets from the same geometry. */
  function paintArrows() {
    const lines = [];
    const hits = [];
    const agentPairs = new Set();
    const manualPairs = new Set(manualLinks.map(({ from, to }) => pairKey(from, to)));
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const extend = (at, to) => {
      minX = Math.min(minX, at.x, to.x);
      minY = Math.min(minY, at.y, to.y);
      maxX = Math.max(maxX, at.x + at.w, to.x + to.w);
      maxY = Math.max(maxY, at.y + at.h, to.y + to.h);
    };
    for (const card of cards) {
      const after = card.dataset.after;
      if (!after) continue;
      // The dash belongs to the child: a run is going under it while it reads `sent`.
      const running = byId.get(card.dataset.id)?.data.status === "sent";
      const to = cardBox(card);
      if (!drawable(to)) continue;
      for (const id of JSON.parse(after)) {
        const from = byId.get(id);
        // An id nothing on the board answers to draws nothing at all.
        if (!from) continue;
        const at = cardBox(from.card);
        if (!drawable(at)) continue;
        lines.push({ d: arrowPath(arrowPoints(at, to)), running });
        agentPairs.add(pairKey(id, card.dataset.id));
        extend(at, to);
      }
    }
    for (const link of manualLinks) {
      const from = byId.get(link.from)?.card;
      const target = byId.get(link.to)?.card;
      if (!from || !target) continue;
      const at = cardBox(from);
      const to = cardBox(target);
      if (!drawable(at) || !drawable(to)) continue;
      const points = arrowPoints(at, to);
      // A human link can annotate an existing arrow without making its stroke twice as dark.
      if (!agentPairs.has(pairKey(link.from, link.to))) lines.push({ d: arrowPath(points), running: false });
      const reverse = pairKey(link.to, link.from);
      hits.push(...linkHitsFor(link, points, manualPairs.has(reverse) || agentPairs.has(reverse)));
      extend(at, to);
    }
    linkHits.replaceChildren(...hits);
    linkPreview.removeAttribute("d");
    if (previewLink?.card.isConnected) {
      const { card, target, point } = previewLink;
      const at = cardBox(card);
      const to = target?.isConnected ? cardBox(target) : { ...point, w: 0, h: 0 };
      if (drawable(at)) {
        linkPreview.setAttribute("d", arrowPath(arrowPoints(at, to)));
        extend(at, to);
      }
    }
    if (!Number.isFinite(minX)) {
      arrowGroup.replaceChildren();
      arrows.style.display = "none";
      return;
    }
    arrowGroup.replaceChildren(
      ...lines.map((line) => {
        const path = document.createElementNS(ARROW_NS, "path");
        path.setAttribute("d", line.d);
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", ARROW_INK);
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("marker-end", "url(#predHead)");
        if (line.running) path.classList.add("running");
        return path;
      }),
    );
    // Padding covers the arrowhead, and the viewBox is the board space drawn into, so a card left
    // of zero or above it is drawn where it is instead of being clipped.
    const pad = 16;
    const x = minX - pad;
    const y = minY - pad;
    const w = maxX - minX + pad * 2;
    const h = maxY - minY + pad * 2;
    arrows.style.left = `${x}px`;
    arrows.style.top = `${y}px`;
    arrows.style.width = `${w}px`;
    arrows.style.height = `${h}px`;
    arrows.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
    arrows.style.display = "";
  }

  let arrowQueued = false;
  /** One redraw per frame: a drag or a fit asks for dozens and still costs one paint. */
  function scheduleArrows() {
    if (arrowQueued) return;
    arrowQueued = true;
    requestAnimationFrame(() => {
      arrowQueued = false;
      paintArrows();
    });
  }
  addEventListener("resize", scheduleArrows);

// ---------- markdown -----------------------------------------------------
// Use the drawer's guarded raw route for files. Never insert SVG markup or load remote URLs here.
function markdownImageSource(source) {
  if (/^data:image\/(?:svg\+xml|png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/i.test(source)) {
    return source;
  }
  if (!source.startsWith("file:")) return "";
  let path;
  try {
    path = decodeURIComponent(source.slice(5));
  } catch {
    return "";
  }
  if (/^[\\/]|^[A-Za-z]:|[\\\u0000-\u001f\u007f]/.test(path) || path.split("/").includes("..")) return "";
  const kind = exPreviewKind(path);
  return kind === "image" || kind === "svg" ? exRawUrl(path) : "";
}

/** An image on its own Markdown line; use DOM properties so the label is always just text. */
function markdownImage(label, source) {
  const wrap = el("p");
  const unavailable = () => { wrap.textContent = label ? `Image unavailable: ${label}` : "Image unavailable"; };
  const src = markdownImageSource(source);
  if (!src) {
    unavailable();
  } else {
    const img = el("img", "markdown-image");
    img.alt = label;
    img.draggable = false;
    img.addEventListener("error", unavailable, { once: true });
    img.src = src;
    wrap.appendChild(img);
  }
  return wrap;
}

function sanitizeSvg(svg) {
  return svg
    .replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");
}

// ---------- mermaid -------------------------------------------------------
// The bundle is 3.5 MB and most cards hold no diagram, so it is fetched the first time a card asks
// for one and never before that. A board that only shows markdown never pays for it.
let mermaidReady = null;

function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (!mermaidReady) {
    mermaidReady = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/client/mermaid-min.js";
      script.onload = () => {
        // The board's own palette, so a diagram lands looking like the card around it instead of
        // like mermaid's default purple.
        // The roles are the board's, read off the page root: the theme is set once for every
        // diagram on it, so it cannot answer for one card at a time.
        const page = tokensFor(document.documentElement);
        const pageInk = page.paint(["--studio-color-page", "--bg"], "#0d1117");
        const inkText = page.paint(["--studio-color-text", "--text"], "#e6edf3");
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: true,
            background: pageInk,
            primaryColor: page.paint(["--studio-color-raised", "--card-head"], "#1c2128"),
            primaryTextColor: inkText,
            primaryBorderColor: page.paint(["--studio-color-divider", "--border"], "#30363d"),
            secondaryColor: page.paint(["--studio-color-panel", "--card"], "#161b22"),
            tertiaryColor: page.paint(["--studio-color-surface-hover"], "#21262d"),
            lineColor: page.paint(["--muted", "--studio-color-text-muted"], "#7d8590"),
            textColor: inkText,
            edgeLabelBackground: pageInk,
            fontFamily: page.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif"),
            fontSize: page.length(["--studio-type-ui"], "14px"),
          },
        });
        resolve(window.mermaid);
      };
      // A missing bundle leaves the next card free to try again rather than failing for the session.
      script.onerror = () => {
        mermaidReady = null;
        reject(new Error("mermaid-min.js did not load"));
      };
      document.head.appendChild(script);
    });
  }
  return mermaidReady;
}

// ---------- chart.js ------------------------------------------------------
// The same bargain as mermaid: a card that holds no chart never pays for a charting library. Chart.js
// arrives as a lazy global, and its defaults take the board's palette once so a config draws in the
// card's own colours without naming them.
let chartReady = null;

/**
 * The board's own series colours, so a config that names none still draws as part of this page.
 * Read off the card the chart lives in, so a colour scoped to that card answers for it. The
 * last two hues have no approved role — the fourth is a generic series colour, not the
 * needs-answer role, so it is not read through one — and both stand as the literals they
 * always were, recorded here rather than remapped.
 */
function seriesColours(scope) {
  return [
    scope.paint(["--studio-color-accent", "--accent"], "#58a6ff"),
    scope.paint(["--studio-color-warning", "--amber"], "#d29922"),
    scope.paint(["--studio-color-success", "--green"], "#3fb950"),
    "#db61a2",
    "#a371f7",
  ];
}
/**
 * The 10px type a value label and a goal rule are drawn in, and the two colours the card already uses.
 * The size is the drawing's own — no approved size holds 10 — so only the family is a role.
 */
function chartLabelFont(scope) {
  return `10px ${scope.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif")}`;
}
function chartLabelColour(scope) {
  return scope.paint(["--muted", "--studio-color-text-muted"], "#7d8590");
}
function chartGoalColour(scope) {
  return scope.paint(["--studio-color-warning", "--amber"], "#d29922");
}
/** A card holds a dozen marks before a number on every one of them reads as grit instead of values. */
const MAX_VALUE_MARKS = 12;
const MAX_VALUE_SERIES = 2;

const between = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

/**
 * A tick number the eye can take on a 400px card: `1250000` is `1.25M`, `1800` is `1.8k`, and `0.45`
 * is left alone. This is the reason the board sets the tick callback itself: a config is JSON, and JSON
 * cannot carry a function.
 */
function compactNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  // Only a fraction has zeros worth dropping: `340.0` is `340k`, and `340` stays `340`.
  const trim = (text) => (text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text);
  const size = Math.abs(value);
  if (size >= 1e6) return `${trim((value / 1e6).toFixed(2))}M`;
  if (size >= 1e3) return `${trim((value / 1e3).toFixed(1))}k`;
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(3)));
}

/** The same colour, thin enough to sit under a line without reading as a block. */
function faded(colour, alpha = 0.22) {
  return rgbaOf(colour, alpha, colour);
}

/** An option the board itself reads, taken from the object the config was written with. */
function boardOption(chart, name) {
  const written = chart.config?.options ?? chart.options ?? {};
  return written[name];
}

/** `indexAxis: "y"` turns a bar on its side, which is the one thing that moves a value label. */
function sideways(chart) {
  return chart.options?.indexAxis === "y";
}

/**
 * The palette is filled before the draw: Chart.js otherwise opens with its own red and teal, which are
 * not this board's, and the model rarely names a colour. A colour the config did name is kept.
 */
function fillPalette(config, scope) {
  const colours = seriesColours(scope);
  const sets = Array.isArray(config.data?.datasets) ? config.data.datasets : [];
  sets.forEach((dataset, index) => {
    if (!dataset || typeof dataset !== "object") return;
    const colour = colours[index % colours.length];
    const kind = dataset.type || config.type;
    if (dataset.backgroundColor === undefined) {
      // A line or a radar is a shape, so its fill goes under the stroke rather than over the plot.
      dataset.backgroundColor = kind === "line" || kind === "radar" ? faded(colour) : colour;
    }
    if (dataset.borderColor === undefined) dataset.borderColor = colour;
  });
}

/**
 * Each datum's value, written just past the end of its mark. Registered once on the bundle, so every
 * chart on the board gets it and no config has to ask; `options.valueLabels: false` is the way out.
 */
const boardValues = {
  id: "boardValues",
  afterDatasetsDraw(chart) {
    if (boardOption(chart, "valueLabels") === false) return;
    const sets = chart.data?.datasets ?? [];
    const marks = sets.reduce((total, set) => total + (Array.isArray(set?.data) ? set.data.length : 0), 0);
    if (!marks || marks > MAX_VALUE_MARKS || sets.length > MAX_VALUE_SERIES) return;
    const area = chart.chartArea;
    if (!area) return;
    const { ctx } = chart;
    // One scope for the whole draw: the font and the colour are read off one computed style,
    // not a recalculation each. The scope was snapshotted from the attached holder when the
    // chart was made (see drawChart) — this canvas is never in the document.
    const scope = chart.canvas._studioTokens ?? tokensFor(chart.canvas);
    ctx.save();
    ctx.font = chartLabelFont(scope);
    ctx.fillStyle = chartLabelColour(scope);
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    sets.forEach((set, index) => {
      const meta = chart.getDatasetMeta(index);
      // A slice or a radar blade has no end to sit a number past, so only a bar and a line take one.
      if (meta?.type !== "bar" && meta?.type !== "line") return;
      const bar = meta.type === "bar";
      (set.data ?? []).forEach((value, at) => {
        // A mark of zero draws no length, and a nought beside it is a number nobody set out to read.
        if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return;
        const mark = meta.data?.[at];
        if (!mark) return;
        const text = compactNumber(value);
        const width = ctx.measureText(text).width;
        // Above a vertical bar, and right of the bar's end or of the point, whichever this is.
        const right = !bar || sideways(chart);
        const left = right ? mark.x + 4 : mark.x - width / 2;
        const top = right ? mark.y - 5 : mark.y - 13;
        // A label that runs off the canvas is worth nothing, so it is held inside the plot area.
        ctx.fillText(text, between(left, area.left, area.right - width), between(top, area.top, area.bottom - 10));
      });
    });
    ctx.restore();
  },
};

/**
 * A rule at the one value that matters, drawn by the board: `options: { goal: 250 }` is a plain number,
 * so it survives JSON, and the model never has to find a way to draw a line itself.
 */
const boardGoal = {
  id: "boardGoal",
  afterDatasetsDraw(chart) {
    const goal = boardOption(chart, "goal");
    if (typeof goal !== "number" || !Number.isFinite(goal)) return;
    const area = chart.chartArea;
    if (!area) return;
    const upright = sideways(chart);
    const at = chart.scales?.[upright ? "x" : "y"]?.getPixelForValue(goal);
    if (!Number.isFinite(at)) return;
    const { ctx } = chart;
    const text = `goal ${compactNumber(goal)}`;
    const scope = chart.canvas._studioTokens ?? tokensFor(chart.canvas);
    const goalColour = chartGoalColour(scope);
    ctx.save();
    ctx.font = chartLabelFont(scope);
    ctx.fillStyle = goalColour;
    ctx.strokeStyle = goalColour;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    if (upright) {
      ctx.moveTo(at, area.top);
      ctx.lineTo(at, area.bottom);
    } else {
      ctx.moveTo(area.left, at);
      ctx.lineTo(area.right, at);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // The label sits at the end of the rule, held inside the plot so it cannot be clipped away.
    if (upright) {
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(text, between(at + 4, area.left, area.right - ctx.measureText(text).width), area.top + 2);
    } else {
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(text, area.right - 2, between(at - 2, area.top + 10, area.bottom));
    }
    ctx.restore();
  },
};

function loadChartJs() {
  if (window.Chart) return Promise.resolve(window.Chart);
  if (!chartReady) {
    chartReady = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/client/chart-umd-min.js";
      script.onload = () => {
        // Not --text: the chart's ink is the dimmer prose colour, so it stays the literal it is —
        // there is no approved role for it, and the text role would move it.
        const page = tokensFor(document.documentElement);
        window.Chart.defaults.color = "#c9d1d9";
        window.Chart.defaults.borderColor = page.paint(["--studio-color-divider", "--border"], "#30363d");
        window.Chart.defaults.font.family = page.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif");
        // 11 has no approved size role, so it stays the drawing's own number.
        window.Chart.defaults.font.size = 11;
        window.Chart.defaults.animation = false;
        // A number on a tick is how a chart is read, and no config can carry the formatter that writes
        // one, so the two scales that hold values take it here, once, for every chart on the board.
        for (const scale of [window.Chart.defaults.scales.linear, window.Chart.defaults.scales.logarithmic]) {
          if (scale?.ticks) scale.ticks.callback = (value) => compactNumber(value);
        }
        // The goal rule is drawn first so a value label sits over it rather than under a dash.
        window.Chart.register(boardGoal, boardValues);
        resolve(window.Chart);
      };
      // A missing bundle leaves the next card free to try again rather than failing for the session.
      script.onerror = () => {
        chartReady = null;
        reject(new Error("chart-umd-min.js did not load"));
      };
      document.head.appendChild(script);
    });
  }
  return chartReady;
}

/** Drawn diagrams by source: a card re-renders on every tick of the board, and parsing is not free. */
const diagrams = new Map();
/**
 * Charts by fence body, holding a PNG data URL: a card re-renders on every tick of the board, and a
 * redraw that has not changed must not pay for Chart.js at all.
 */
const charts = new Map();
let diagramSeq = 0;

/**
 * Mermaid fits its drawing to the width on offer by putting `width="100%"` and a matching
 * `max-width` on the svg. A card is about 430px wide, so a sequence diagram that way becomes 6px
 * text. The drawing keeps its own size here and the wrapper scrolls instead.
 */
function naturalSize(svg) {
  const view = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/);
  if (!view) return svg;
  return svg.replace(/<svg\b([^>]*)>/, (_m, attrs) => {
    const kept = attrs
      .replace(/\sstyle="[^"]*max-width[^"]*"/i, "")
      .replace(/\swidth="100%"/, "");
    return `<svg${kept} width="${Math.ceil(Number(view[1]))}" height="${Math.ceil(Number(view[2]))}">`;
  });
}

/**
 * A mermaid fence draws itself once the bundle arrives. The holder is in place first, so the card
 * keeps its place while the drawing is on its way, and a diagram that will not parse shows its own
 * source with one line saying why, instead of an empty box.
 */
function drawDiagram(holder, source) {
  const drawn = diagrams.get(source);
  if (drawn) {
    holder.innerHTML = drawn;
    return;
  }
  const id = `diagram-${(diagramSeq += 1)}`;
  loadMermaid()
    .then((mermaid) => mermaid.render(id, source))
    .then(({ svg }) => {
      const clean = sanitizeSvg(naturalSize(svg));
      diagrams.set(source, clean);
      holder.innerHTML = clean;
    })
    .catch((error) => {
      // A failed render leaves mermaid's own error drawing behind in the document; drop it.
      for (const left of [id, `d${id}`]) document.getElementById(left)?.remove();
      const pre = el("pre");
      const code = el("code");
      code.textContent = source;
      pre.appendChild(code);
      const why = el("p", "diagram-error");
      why.textContent = `mermaid could not draw this: ${String(error.message || error).split("\n")[0]}`;
      holder.replaceChildren(pre, why);
    });
}

/** The size a chart is drawn at, in CSS pixels. A card is about 430px wide, so the card's CSS scales it. */
const CHART_WIDTH = 400;
const CHART_HEIGHT = 240;
/** Past this the body is too large to draw, and the card says so instead of parsing it. */
const CHART_BODY_LIMIT = 20000;

function chartImage(png) {
  const img = document.createElement("img");
  img.src = png;
  // The picture carries several times the pixels the card shows, so it is held to the card's own
  // width here: a wide card must not stretch a chart, and the CSS shrinks the extra pixels away.
  img.style.width = `${CHART_WIDTH}px`;
  // The drawing says nothing a screen reader could not take from the sentence above it.
  img.alt = "";
  return img;
}

/**
 * A chart fence that will not parse shows why, and the one line that says what the block is meant to
 * be. The model wrote the block, so the error is addressed to the model: never a blank box.
 */
function chartProblem(why) {
  const pre = el("pre");
  const code = el("code");
  code.textContent = why;
  pre.appendChild(code);
  const hint = el("p");
  hint.textContent = "a chart block is a Chart.js config as JSON, see prompts/skills/chart.md";
  return [pre, hint];
}

/**
 * A chart fence is a Chart.js config written as JSON, and it reaches the card as a PNG. A card body is
 * rebuilt on every tick of the board, so no Chart instance may outlive the paint: the drawing is
 * snapshotted and destroyed in the same turn, and the data URL is what the next tick reuses.
 */
function drawChart(holder, body) {
  const drawn = charts.get(body);
  if (drawn) {
    holder.appendChild(chartImage(drawn));
    return;
  }
  let config;
  // Checked before the parse, so an oversized body names the number instead of failing inside the parser.
  if (body.length > CHART_BODY_LIMIT) {
    holder.replaceChildren(...chartProblem(`a chart block holds at most ${CHART_BODY_LIMIT} characters, and this one is ${body.length}`));
    return;
  }
  try {
    // The body is data, so it is parsed and never evaluated: a config cannot run, by construction.
    config = JSON.parse(body);
  } catch (error) {
    holder.replaceChildren(...chartProblem(String(error.message || error)));
    return;
  }
  if (!config || typeof config !== "object" || !config.type || !config.data) {
    holder.replaceChildren(...chartProblem("a chart config needs a `type` and a `data` object"));
    return;
  }
  loadChartJs()
    .then((Chart) => {
      // The board zooms to 400% and a picture is only as sharp as the pixels it was painted with, so
      // the snapshot carries four times the screen's own density. The cap keeps a dense screen from
      // paying for detail no zoom can show.
      const density = Math.min(8, 4 * (window.devicePixelRatio || 1));
      const canvas = document.createElement("canvas");
      // Chart.js reads these as the CSS size and multiplies by `devicePixelRatio` into the backing
      // store, so the layout stays CHART_WIDTH whatever the density is, and the card scales the
      // extra pixels back into that width.
      canvas.width = CHART_WIDTH;
      canvas.height = CHART_HEIGHT;
      // The colours are the board's unless the config named its own, so this runs before the draw.
      // One scope per chart, snapshotted from the holder — the canvas itself is never attached,
      // so reading it in a plugin would inherit nothing and answer the fallback. The plugins
      // draw from this same scope, so a chart pays one style read, not one per colour per draw.
      const scope = tokensFor(holder);
      canvas._studioTokens = scope;
      fillPalette(config, scope);
      const chart = new Chart(canvas, {
        ...config,
        options: {
          ...config.options,
          // A card cannot be a live canvas, so the options that would tie the drawing to one are the
          // board's to set, and the config may style every other thing it likes.
          responsive: false,
          maintainAspectRatio: false,
          animation: false,
          devicePixelRatio: density,
        },
      });
      let png;
      try {
        // A canvas outside the document is never laid out by the browser, so Chart.js leaves the
        // first paint to the caller. One update lays it out and draws it.
        chart.update();
        png = canvas.toDataURL("image/png");
      } finally {
        chart.destroy();
      }
      charts.set(body, png);
      holder.replaceChildren(chartImage(png));
    })
    .catch((error) => holder.replaceChildren(...chartProblem(String(error.message || error))));
}

function markdownFence({ language, body, marker, closed, nested }) {
  // Rich blocks stay a Classic feature. Keep the existing backtick syntax for active previews.
  if (closed && !nested && marker[0] === "`") {
    if (language === "svg") {
      const wrap = el("div", "svg-wrap");
      wrap.innerHTML = sanitizeSvg(body);
      return wrap;
    }
    if (language === "mermaid") {
      const wrap = el("div", "svg-wrap diagram-wrap");
      drawDiagram(wrap, body.trim());
      return wrap;
    }
    if (language === "chart") {
      const wrap = el("div", "svg-wrap chart-wrap");
      drawChart(wrap, body);
      return wrap;
    }
  }
  const wrap = el("div", "code-wrap");
  const pre = el("pre");
  const code = el("code");
  code.textContent = body;
  code.dataset.lang = language;
  pre.appendChild(code);
  const copy = el("button", "code-copy");
  copy.type = "button";
  copy.textContent = "⧉";
  copy.title = "copy this code";
  copy.setAttribute("aria-label", "copy this code block");
  let swap = 0;
  copy.addEventListener("click", (event) => {
    event.stopPropagation();
    copyText(code.textContent)
      .then(() => {
        copy.textContent = "✓";
        copy.classList.add("done");
        clearTimeout(swap);
        swap = setTimeout(() => {
          copy.textContent = "⧉";
          copy.classList.remove("done");
        }, 1200);
      })
      .catch(() => footNote("the clipboard refused, so this code block was not copied", true));
  });
  wrap.append(pre, copy);
  return wrap;
}

function renderMarkdown(markdown, rich = true, previewPath = "") {
  return renderBoardMarkdown(el("div", "board-markdown"), markdown, {
    resolveRelativeFile: previewPath ? path => exCleanPath(exJoin(exParentOf(previewPath), path)) : undefined,
    hostname: location.hostname,
    cardLink: key => ({ class: "xref", href: "#", "data-key": key, title: `jump to ${key}` }),
    fileLink: path => ({ class: "file-link", href: "#", "data-path": path }),
    ...(rich && {
      renderFence: markdownFence,
      renderImage: markdownImage,
      decorateTask(box, offset) {
        box.className = "tick";
        box.title = "tick it";
        box.dataset.offset = String(offset);
      },
    }),
  });
}

// ---------- bodies -------------------------------------------------------
/**
 * The frames an html card may ask through, by the secret each load made for itself. The secret is
 * sent only to that frame, by message, and never written into the page, so a frame a page put inside
 * itself cannot know it and a stale load cannot reuse it.
 */
const htmlBridges = new Map();

/** A secret for one frame load: the platform's random id where there is one, a plain pair otherwise. */
function htmlNonce() {
  try {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The frame an html card draws: the page the card carries, inline or read from a file by the daemon.
 * The frame is kept on the card and handed back while the page stands, so a repaint of anything else
 * on the card does not load the page again and lose its place. A new page is a new load and a new
 * secret, so the old one stops being believed the moment it is replaced.
 */
function htmlBody(data, entry) {
  const content = data.html ?? "";
  if (entry.htmlFrame && entry.htmlContent === content) return entry.htmlFrame;
  if (entry.htmlNonce) htmlBridges.delete(entry.htmlNonce);
  const frame = htmlFrame(content, data.title || "");
  const nonce = htmlNonce();
  entry.htmlFrame = frame;
  entry.htmlContent = content;
  entry.htmlNonce = nonce;
  htmlBridges.set(nonce, { frame, cardId: data.id || "", nonce });
  frame.addEventListener("load", () => {
    if (frame.contentWindow) frame.contentWindow.postMessage({ type: "pi-studio.html.hello", nonce, cardId: data.id || "" }, "*");
  });
  return frame;
}

/** One message back into a frame, to the secret that load made. "*" because a sandboxed document has no origin of its own to name. */
function htmlSay(held, message) {
  if (!held?.frame?.contentWindow) return;
  held.frame.contentWindow.postMessage({ ...message, nonce: held.nonce }, "*");
}

/**
 * What an html card asks of the board, relayed by this page with the human's session: the frame
 * cannot call the daemon itself, and the daemon offers ping, reveal and note and nothing else.
 * A message is believed only from a known frame's own window, with that load's secret, and with the
 * opaque origin a sandboxed document has. Neither direction carries a token or a cookie.
 */
window.addEventListener("message", (event) => {
  if (event.origin !== "null") return;
  const data = event.data;
  if (!data || typeof data !== "object" || data.type !== "pi-studio.html.request") return;
  const held = htmlBridges.get(data.nonce);
  if (!held || !held.frame.contentWindow || event.source !== held.frame.contentWindow) return;
  const id = data.id;
  if (id === undefined || id === null) return;
  const method = typeof data.method === "string" ? data.method : "";
  if (!method) {
    htmlSay(held, { type: "pi-studio.html.error", id, error: { code: -32600, message: "a card call names the method it wants" } });
    return;
  }
  fetch(`/card/html/bridge?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params: data.params ?? {}, cardId: held.cardId }),
  })
    .then(async (response) => {
      const payload = await response.json().catch(() => null);
      if (!response.ok || (payload && payload.error)) {
        htmlSay(held, { type: "pi-studio.html.error", id, error: { code: response.status, message: (payload && payload.error) || `the daemon refused: ${response.status}` } });
      } else {
        htmlSay(held, { type: "pi-studio.html.result", id, result: payload ?? null });
      }
    })
    .catch((error) => {
      htmlSay(held, { type: "pi-studio.html.error", id, error: { code: -32000, message: `the daemon did not answer: ${error.message || error}` } });
    });
});

/**
 * The questions a card asks, in the one shape that draws them.
 *
 * One question is the card the board always had: its options pick the one answer and the send under
 * them sends it. A card that asks several draws a tab per question and one send under them,
 * because the call that asked is held until every tab has an answer.
 */
function questionBody(data, entry) {
  const asked = Array.isArray(data.questions) ? data.questions.filter((one) => one && one.question) : [];
  if (asked.length > 1) return tabbedQuestions(data, entry, asked);
  // A card that carries its one question in the list form reads the same once it is spread flat.
  return oneQuestion(asked.length ? { ...data, ...asked[0] } : data, entry);
}

/** The next choice's id: the ring is named on the list by the id of the choice it sits on. */
let choiceSeq = 0;

/**
 * The choice list, wearing the roles its marks promise: a question of one answer is a radio group and a
 * question of boxes is a group of toggles, so a screen reader says which kind it is reading instead of
 * calling both of them a button. The list holds the focus, and the ring is named on it as the active
 * descendant, so walking the choices is announced without moving a focus the browser would press.
 */
function choiceList(multiple) {
  const list = el("div", "q-options");
  list.tabIndex = -1;
  list.setAttribute("role", multiple ? "group" : "radiogroup");
  list.setAttribute("aria-label", multiple ? "answers, pick any" : "answers, pick one");
  return list;
}

/** One choice: a radio in a question of one answer, a toggle button in a question of boxes. */
function choiceButton(option, multiple) {
  const button = el("button", multiple ? "q-opt q-check" : "q-opt");
  button.id = `q-opt-${++choiceSeq}`;
  button.textContent = option;
  if (multiple) button.setAttribute("aria-pressed", "false");
  else {
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", "false");
  }
  return button;
}

/** Say whether a choice is taken, in the state that choice's own role carries. */
function setChoice(button, on) {
  const said = on ? "true" : "false";
  if (button.getAttribute("role") === "radio") button.setAttribute("aria-checked", said);
  else button.setAttribute("aria-pressed", said);
}

/** A settled question names its answer, and the boxes it left ticked keep their ticks. */
function oneQuestion(data, entry) {
  // A question that ran out of time is as settled as an answered one: its buttons are dead and
  // the header says which of the two happened.
  const settled = data.status === "answered" || data.status === "expired";
  // A question that takes several answers is filled in and then sent: one click would answer it
  // half way, so its options are boxes and the row under them is what sends.
  const multiple = data.multiple === true;
  const holder = el("div", "q-body");
  const text = el("div", "q-text");
  text.append(renderMarkdown(data.question || "", false));
  holder.appendChild(text);

  // The arrival lands the keyboard here, so a focused option cannot answer on Space or Enter.
  const buttons = choiceList(multiple);
  // What this card says was chosen. A question saved before the picks were kept has only the one
  // joined line, and that line is the whole answer.
  const chosen = new Set(
    settled ? (Array.isArray(data.answers) && data.answers.length ? data.answers : data.answer ? [data.answer] : []) : [],
  );

  // Built before the options are wired: every answer path hands the row to submitAnswer, which
  // takes it out of the card while the send is in flight and puts it back if the send fails. Every
  // open question has the row, because a click only picks an option and this is where it is sent.
  let freeRow = null;
  let input = null;
  let send = null;
  if (!settled) {
    freeRow = el("div", "q-free");
    if (data.allowFreeText) {
      input = el("input");
      input.placeholder = multiple ? "or add a note…" : "or type an answer…";
      freeRow.appendChild(input);
    }
    send = el("button", "q-opt");
    send.textContent = "send";
    // Nothing picked and nothing typed is not an answer, so the button says so by being dead.
    send.disabled = true;
    freeRow.appendChild(send);
  }

  // The marks, in the order the options are drawn, plus whatever was typed beside them. Typing and
  // picking are two ways to say one thing: a question of one answer takes the words in place of the
  // mark, and a question of boxes takes them as one more box.
  const picksNow = () => [...buttons.querySelectorAll(".q-opt.picked")].map((button) => button.textContent);
  const typedNow = () => (input ? input.value.trim() : "");
  const chosenNow = () => {
    const typed = typedNow();
    if (multiple) return typed ? [...picksNow(), typed] : picksNow();
    return typed || picksNow()[0] || "";
  };
  const sendNow = () => {
    const answer = chosenNow();
    if (Array.isArray(answer) ? answer.length : answer) submitAnswer(entry, answer, buttons, freeRow, refreshSend);
  };
  const refreshSend = () => {
    if (!send) return;
    const answer = chosenNow();
    send.disabled = Array.isArray(answer) ? answer.length === 0 : !answer;
  };
  if (input) {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      sendNow();
    });
    input.addEventListener("input", () => {
      // One question has one answer, so typed words clear the marked option and the mark clears them.
      if (!multiple) {
        for (const other of buttons.children) {
          other.classList.remove("picked");
          setChoice(other, false);
        }
      }
      refreshSend();
    });
  }
  if (send) send.addEventListener("click", sendNow);

  for (const option of data.options || []) {
    const button = choiceButton(option, multiple);
    if (settled) {
      button.disabled = true;
      if (chosen.has(option)) button.classList.add("picked");
      // A settled question still says which way it was left, so the card reads the same before and
      // after, and the answer it carries is the one a screen reader reports as taken.
      setChoice(button, chosen.has(option));
    } else if (multiple) {
      // A box, not an answer: clicking it fills the question in and lets the human pick a second.
      button.addEventListener("click", () => {
        // A click that arrives without a press or a key — a screen reader activating the box, or a script
        // calling `click` — picks the choice just the same, so it is the card being used either way.
        pauseQuestion(entry);
        setChoice(button, button.classList.toggle("picked"));
        refreshSend();
        // The press ticks it, and the keyboard stays on the list so enter sends the picks.
        markChoice(entry, [...buttons.children].indexOf(button));
      });
    } else {
      // A ring is a choice, not an answer: a pick fills it in and the send under it is what answers,
      // so a second thought costs no more than another click.
      button.addEventListener("click", () => {
        pauseQuestion(entry);
        for (const other of buttons.children) {
          other.classList.remove("picked");
          setChoice(other, false);
        }
        button.classList.add("picked");
        setChoice(button, true);
        if (input) input.value = "";
        refreshSend();
        // The press picks it, and the keyboard stays on the list so enter sends what was just picked.
        markChoice(entry, [...buttons.children].indexOf(button));
      });
    }
    buttons.appendChild(button);
  }
  holder.appendChild(buttons);
  if (freeRow) holder.appendChild(freeRow);

  if (data.status === "answered") {
    const done = el("div", "q-done");
    done.textContent = `answered: ${data.answer || "—"}`;
    holder.appendChild(done);
  }
  return holder;
}

/**
 * A card that asks several questions: a numbered tab per question, a radio or a box under each, and
 * one send at the foot. The tabs are numbers because five questions do not fit across a card, and a
 * tab that already has an answer carries a tick, so the reader sees what is left without opening each.
 */
function tabbedQuestions(data, entry, asked) {
  // A question that ran out of time is as settled as an answered one, and every tab keeps what it was
  // answered with: the card is the record of the exchange, not only the form for it.
  const settled = data.status === "answered" || data.status === "expired";
  const said = settled && Array.isArray(data.answers) ? data.answers : [];
  const holder = el("div", "q-body");
  const tabs = el("div", "q-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "questions");
  holder.appendChild(tabs);
  const panels = [];
  const tabButtons = [];

  // What one tab has been answered with: the picks for a question that takes several, else one answer.
  const valueAt = (at) => {
    const panel = panels[at];
    const picks = [...panel.querySelectorAll(".q-opt.picked")].map((button) => button.textContent);
    const typed = panel.querySelector(".q-free input")?.value.trim() || "";
    // Typing and picking are two ways to say one thing: on a question with one answer the words are the
    // answer, and on a question of boxes they are one more box.
    if (asked[at].multiple === true) return typed ? [...picks, typed] : picks;
    return typed || picks[0] || "";
  };
  const answeredAt = (at) => {
    const value = valueAt(at);
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  };
  const setTab = (at, focus) => {
    tabButtons.forEach((button, index) => {
      const on = index === at;
      button.classList.toggle("on", on);
      button.setAttribute("aria-selected", on ? "true" : "false");
      // One tab is in the tab order, so Tab reaches the row once and the arrows move inside it.
      button.tabIndex = on ? 0 : -1;
      panels[index].hidden = !on;
    });
    if (focus) tabButtons[at].focus();
    // A tab taller than the one before it would be cut off by the card's height, and the send row lives
    // under the last option, so the card is fitted again on every switch. fitContent only ever grows a
    // card, so a tab that needs less room never pulls the one under it back up.
    fitContent(entry, data);
  };
  // The tab stands for its question: a tick says it is answered, and the panel below carries the words.
  const markTabs = () => {
    tabButtons.forEach((button, at) => {
      const done = settled ? Boolean(said[at]) : answeredAt(at);
      button.classList.toggle("done", done);
      button.title = settled && said[at] ? `${asked[at].question}\nanswered: ${said[at]}` : asked[at].question;
    });
  };

  let foot = null;
  let send = null;
  let count = null;
  const refresh = () => {
    markTabs();
    if (settled) return;
    const missing = asked.filter((one, at) => !answeredAt(at)).length;
    count.textContent = missing ? `${asked.length - missing} of ${asked.length} answered` : "all answered — send";
    send.disabled = missing > 0;
  };

  // Left and right walk the tab row, as a tab list is expected to. Up and down belong to the choices
  // inside the open tab, which is what the shortcut list promises, so they are left to it.
  tabs.addEventListener("keydown", (event) => {
    const at = tabButtons.indexOf(document.activeElement);
    if (at < 0) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    // Reading the next question is touching the card, so the arrows stop its clock as a press does.
    pauseQuestion(entry);
    setTab((at + step + tabButtons.length) % tabButtons.length, true);
  });

  asked.forEach((one, at) => {
    const tab = el("button", "q-tab");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.textContent = String(at + 1);
    // A mouse press on a tab reads that question, so the keyboard goes to its choices: a focus left on
    // the tab button would give up and down to the tab row instead of to the choices. A settled card is
    // read, not answered, so there is nothing to walk and the focus stays where the press left it.
    tab.addEventListener("click", () => {
      pauseQuestion(entry);
      setTab(at, false);
      if (!settled) markChoice(entry, 0);
    });
    tabs.appendChild(tab);
    tabButtons.push(tab);

    const panel = el("div", "q-panel");
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-label", `question ${at + 1}`);
    panels.push(panel);

    const text = el("div", "q-text");
    text.append(renderMarkdown(one.question || "", false));
    panel.appendChild(text);

    const multiple = one.multiple === true;
    const buttons = choiceList(multiple);
    // A settled tab shows what was ticked rather than a form nobody can send again.
    const chosen = new Set(settled && said[at] ? String(said[at]).split(", ") : []);
    let input = null;
    let freeRow = null;
    if (!settled && one.allowFreeText !== false) {
      freeRow = el("div", "q-free");
      input = el("input");
      input.placeholder = multiple ? "or add a note…" : "or type an answer…";
      input.addEventListener("input", () => {
        // One question has one answer, so typed words clear the picked option and the option clears them.
        if (!multiple) {
          for (const button of buttons.children) {
            button.classList.remove("picked");
            setChoice(button, false);
          }
        }
        refresh();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        send.click();
      });
      freeRow.appendChild(input);
    }

    for (const option of one.options || []) {
      const button = choiceButton(option, multiple);
      button.type = "button";
      if (settled) {
        button.disabled = true;
        if (chosen.has(option)) button.classList.add("picked");
        setChoice(button, chosen.has(option));
      } else if (multiple) {
        // A box, not an answer: clicking it fills the tab in and lets the human tick a second.
        button.addEventListener("click", () => {
          pauseQuestion(entry);
          setChoice(button, button.classList.toggle("picked"));
          refresh();
          // The press ticks it, and the keyboard stays on the list so enter sends the picks.
          markChoice(entry, [...buttons.children].indexOf(button));
        });
      } else {
        button.addEventListener("click", () => {
          pauseQuestion(entry);
          for (const other of buttons.children) {
            other.classList.remove("picked");
            setChoice(other, false);
          }
          button.classList.add("picked");
          setChoice(button, true);
          if (input) input.value = "";
          refresh();
          // One click is the whole answer to a question with one answer, so the empty tab after it is
          // where the reader goes next. The keyboard lands on that tab's choices, not on a button Space
          // presses and not on the option just clicked, so enter sends and the arrows still walk.
          const after = asked.findIndex((other, index) => index > at && !answeredAt(index));
          const next = after > -1 ? after : asked.findIndex((other, index) => !answeredAt(index));
          if (next > -1) setTab(next, false);
          markChoice(entry, next > -1 ? 0 : [...buttons.children].indexOf(button));
        });
      }
      buttons.appendChild(button);
    }
    panel.appendChild(buttons);
    if (freeRow) panel.appendChild(freeRow);
    if (settled && said[at]) {
      const done = el("div", "q-done");
      done.textContent = `answered: ${said[at]}`;
      panel.appendChild(done);
    }
    holder.appendChild(panel);
  });

  if (!settled) {
    foot = el("div", "q-actions");
    count = el("span", "q-count");
    send = el("button", "q-opt q-send");
    send.type = "button";
    send.textContent = "send answers";
    send.addEventListener("click", () => {
      // Pressing send is the card being used, and a send refused for a missing tab must not leave the
      // clock running either.
      pauseQuestion(entry);
      // A send that left a tab empty would wake the child with half a form, so the button walks to the
      // question it is waiting on instead of sending.
      const missing = asked.findIndex((one, at) => !answeredAt(at));
      if (missing > -1) {
        setTab(missing, true);
        return;
      }
      void sendTabbed(entry, holder, asked.map((one, at) => valueAt(at)), foot);
    });
    foot.appendChild(count);
    foot.appendChild(send);
    holder.appendChild(foot);
  }

  setTab(0, false);
  refresh();
  return holder;
}

/** Send every tab at once, and put the form back to being filled in when the send failed. */
async function sendTabbed(entry, holder, answers, foot) {
  const live = [...holder.querySelectorAll("button, input")];
  for (const node of live) node.disabled = true;
  foot.hidden = true;
  const problem = await postAnswer(entry, { answers });
  if (!problem) return;
  for (const node of live) node.disabled = false;
  foot.hidden = false;
  showProblem(holder, problem);
}

/** Send one answer to the daemon, and hand back what went wrong, or nothing at all. */
async function postAnswer(entry, body) {
  try {
    const response = await fetch(`/answer?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, ...body }),
    });
    // A 409 means the question expired or another tab answered it, so nothing was delivered.
    if (!response.ok) return (await response.text()).trim() || "could not send — the question may have expired";
  } catch {
    return "could not reach the board server";
  }
  return "";
}

/** A send that failed says so where the answer was given, styled as a failure rather than a note. */
function showProblem(holder, problem) {
  let warn = holder.querySelector(".q-done");
  if (!warn) {
    warn = el("div", "q-done");
    warn.setAttribute("role", "alert");
    holder.appendChild(warn);
  }
  warn.classList.add("q-problem");
  warn.textContent = problem;
}

async function submitAnswer(entry, answer, buttons, freeRow, refresh) {
  // An answer that is a list came from the boxes. The ticks stay on screen while the send is in
  // flight: they are the question being filled in, and a failed send must not undo them.
  const multi = Array.isArray(answer);
  const options = [...buttons.querySelectorAll("button")];
  options.forEach((button) => (button.disabled = true));
  if (freeRow) freeRow.remove();
  if (!multi) {
    for (const button of options) {
      // The mark and the state a screen reader hears are the same claim, so they are set together.
      if (button.textContent === answer) {
        button.classList.add("picked");
        setChoice(button, true);
      }
    }
  }
  const problem = await postAnswer(entry, multi ? { answers: answer } : { answer });
  if (!problem) return;
  // The agent got nothing, so the card goes back to looking unanswered: a picked option and
  // dead buttons would read as sent. On a question with boxes the ticks are the human's work, so
  // only the buttons come back to life.
  for (const button of options) button.disabled = false;
  if (!multi) {
    for (const button of options) {
      button.classList.remove("picked");
      setChoice(button, false);
    }
  }
  if (freeRow) buttons.after(freeRow);
  // The picks are gone, so the send that would take nothing is dead again rather than a live button.
  if (refresh) refresh();
  showProblem(buttons.parentElement, problem);
}

/**
 * What a run said on the way, drawn again from the text as it now reads: one muted block per message
 * it wrote before calling a tool. The blocks are only rebuilt when one has been added, so the tick that
 * grows the answer leaves a selection in the narration alone.
 */
function paintInterim(wrap, turn) {
  const interim = wrap.querySelector(".turn-interim");
  if (!interim) return;
  const notes = Array.isArray(turn.interim) ? turn.interim : [];
  const drawn = notes.join("\u0000");
  if (interim.dataset.drawn === drawn) return;
  interim.dataset.drawn = drawn;
  interim.replaceChildren(
    ...notes.map((text) => {
      // The note body is what every other markdown on the board is drawn with, so a paragraph of
      // narration keeps its lists, links and code; only its size and colour are the card's own.
      const block = el("div", "turn-note note-body");
      block.appendChild(renderMarkdown(text));
      return block;
    }),
  );
}

/**
 * The ordered timeline a turn carries, when it has one: assistant messages and joined steers
 * in arrival order. A turn with none is a legacy turn, drawn from `interim`, `steers` and
 * `reply` as it always was — its order was never recorded, so none is invented here.
 */
function timelineEntries(turn) {
  if (!Array.isArray(turn.timeline)) return null;
  const entries = turn.timeline.filter(
    (entry) =>
      entry &&
      (entry.kind === "assistant" || entry.kind === "steer") &&
      typeof entry.text === "string" &&
      (entry.kind === "steer" || entry.text.trim()),
  );
  return entries.length ? entries : null;
}

/** The assistant text of the timeline, for the tick that only grows it. */
function timelineTexts(turn) {
  const entries = timelineEntries(turn);
  return entries ? entries.map((entry) => (entry.kind === "assistant" ? entry.text : "")).join("\u0000") : "";
}

/**
 * One assistant entry repainted in place: its node stays the one the tick before drew, so a
 * growing answer costs one entry repainted, not the conversation rebuilt around it.
 */
function paintAssistantNode(node, entry, turn, isLastAssistant) {
  node.dataset.text = entry.text || "";
  const caretShown = Boolean(turn.streaming && isLastAssistant && !entry.interim);
  node.dataset.caret = caretShown ? "1" : "";
  node.replaceChildren();
  if (entry.text) {
    const body = renderMarkdown(entry.text);
    node.appendChild(body);
    if (caretShown) {
      const caret = el("span", "caret");
      caret.setAttribute("aria-hidden", "true");
      const lastBlock = body.lastElementChild;
      if (lastBlock && lastBlock.tagName === "P") lastBlock.append(caret);
      else node.appendChild(caret);
    }
  } else if (caretShown) {
    const caret = el("span", "caret");
    caret.setAttribute("aria-hidden", "true");
    node.appendChild(caret);
  }
}

/** One timeline entry as a node: narration muted, an answer as an answer, a steer as a steer. */
function timelineEntryNode(entry, turn, isLastAssistant) {
  if (entry.kind === "steer") {
    const node = steerNode(entry);
    node.dataset.kind = "steer";
    return node;
  }
  const node = el("div", entry.interim ? "turn-note note-body" : "turn-a note-body");
  node.dataset.kind = "assistant";
  node.dataset.interim = entry.interim ? "1" : "";
  paintAssistantNode(node, entry, turn, isLastAssistant);
  return node;
}

/** Every timeline entry as a node, in order. */
function timelineNodes(turn) {
  const entries = timelineEntries(turn) || [];
  let lastAssistant = -1;
  entries.forEach((entry, at) => {
    if (entry.kind === "assistant") lastAssistant = at;
  });
  return entries.map((entry, at) => timelineEntryNode(entry, turn, at === lastAssistant));
}

/**
 * The timeline repainted for a tick: only an assistant entry whose text moved is repainted,
 * in its own node, so the steers and finished messages around it keep their nodes, their
 * selection and the scroll. A change in the entries themselves rebuilds the container.
 */
function paintTimeline(wrap, turn) {
  const container = wrap.querySelector(".turn-timeline");
  if (!container) return;
  const entries = timelineEntries(turn);
  if (!entries) {
    container.replaceChildren();
    return;
  }
  let lastAssistant = -1;
  entries.forEach((entry, at) => {
    if (entry.kind === "assistant") lastAssistant = at;
  });
  const rebuilt =
    container.children.length !== entries.length ||
    entries.some((entry, at) => {
      const node = container.children[at];
      return (
        !node ||
        node.dataset.kind !== entry.kind ||
        (entry.kind === "assistant" && (node.dataset.interim === "1") !== Boolean(entry.interim))
      );
    });
  if (rebuilt) {
    container.replaceChildren(...timelineNodes(turn));
    return;
  }
  entries.forEach((entry, at) => {
    if (entry.kind !== "assistant") return;
    const node = container.children[at];
    const caretShown = Boolean(turn.streaming && at === lastAssistant && !entry.interim);
    if (node.dataset.text !== (entry.text || "") || node.dataset.caret !== (caretShown ? "1" : "")) {
      paintAssistantNode(node, entry, turn, at === lastAssistant);
    }
  });
}

/**
 * The answer of one turn, drawn again from the text as it now reads. A run writes into this
 * element about ten times a second, so it is the one node that gets repainted on its own instead
 * of the card being rebuilt around it.
 */
function paintAnswer(wrap, turn) {
  if (timelineEntries(turn)) {
    paintTimeline(wrap, turn);
    return;
  }
  paintInterim(wrap, turn);
  const answer = wrap.querySelector(".turn-a");
  if (!answer) return;
  answer.replaceChildren();
  if (turn.reply) {
    const body = renderMarkdown(turn.reply);
    answer.appendChild(body);
    // The caret is the only thing that says the text is still arriving.
    if (turn.streaming) {
      const caret = el("span", "caret");
      caret.setAttribute("aria-hidden", "true");
      // Inside the last paragraph, so it sits after the last word instead of on a line of its own.
      const lastBlock = body.lastElementChild;
      if (lastBlock && lastBlock.tagName === "P") lastBlock.append(caret);
      else answer.appendChild(caret);
    }
  } else if (turn.streaming) {
    const caret = el("span", "caret");
    caret.setAttribute("aria-hidden", "true");
    answer.appendChild(caret);
  }
}

/**
 * The pictures a message was sent with, as the row the history draws under its words. A picture the daemon
 * kept no thumbnail of leaves no image behind, and a message with none returns null so the caller can draw
 * whatever else it has.
 */
function shotRow(images) {
  const held = Array.isArray(images) ? images.filter((image) => typeof image?.thumb === "string" && image.thumb) : [];
  if (held.length === 0) return null;
  const row = el("div", "turn-shots");
  for (const image of held) {
    const shot = document.createElement("img");
    shot.className = "turn-shot";
    shot.src = image.thumb;
    shot.alt = "image sent with this message";
    if (typeof image.mimeType === "string") shot.title = image.mimeType;
    row.appendChild(shot);
  }
  return row;
}

/**
 * Words steered into a run while it was going, drawn on the turn the run answers — between what it
 * said on the way and its answer, because that is where they were read: ahead of the reply they
 * helped shape, never below it as a follow-up nobody answered.
 */
function steerNode(steer) {
  const wrap = el("div", "turn-steer");
  const words = el("div", "turn-steer-q");
  words.textContent = steer.text || "";
  wrap.appendChild(words);
  const shots = shotRow(steer.images);
  if (shots) wrap.appendChild(shots);
  return wrap;
}

/** One follow-up exchange: your question, what happened to it, then the answer. */
function turnNode(entry, turn, index) {
  const wrap = el("div", `turn ${turn.status || "queued"}`);
  const question = el("div", "turn-q");
  question.textContent = turn.text || "";
  wrap.appendChild(question);
  // What was sent with the words, drawn small under them: a picture is read at a glance, and a count
  // would make the human open the turn to know what they sent.
  const shots = shotRow(turn.images);
  if (shots) wrap.appendChild(shots);
  // The child has not been told this one yet, so its words are still the human's to change.
  if (turn.status === "queued") {
    question.title = "press twice to rewrite this message";
    question.addEventListener("dblclick", () => startEditingTurn(entry, wrap, index));
  }
  // Only a stopped turn and a queued one's controls earn a row: sent and answered say nothing, because
  // the bubble and the answer say it, and a queued turn's dim bubble says it is still the human's to change.
  // A stopped turn's reason is the one status a reader cannot read anywhere else. Any other turn that
  // carries an error — a `sent` turn being sent again after a provider error, say — shows that error
  // alone: it is still going, so calling it stopped would invent an ending the run has not reached.
  if (turn.status === "stopped" || turn.status === "queued" || turn.error) {
    const status = el("div", `turn-status ${turn.status || "queued"}`);
    if (turn.status === "stopped") {
      const label = el("span", "turn-label");
      label.textContent = turn.error ? `stopped · ${turn.error}` : "stopped";
      status.appendChild(label);
    } else if (turn.error) {
      const label = el("span", "turn-label");
      label.textContent = turn.error;
      status.appendChild(label);
    }
    if (turn.status === "queued") status.appendChild(queuedActs(entry, wrap, index, turn));
    // A connection error fits on this line; a longer reason is readable in full on hover.
    if (turn.error) status.title = turn.error;
    wrap.appendChild(status);
  }
  if (timelineEntries(turn)) {
    // The run's messages and what was steered into it, in the order they arrived: a steer
    // between two messages is drawn between them, not ahead of every answer.
    const timeline = el("div", "turn-timeline");
    timeline.replaceChildren(...timelineNodes(turn));
    wrap.appendChild(timeline);
  } else {
    // What the run said on the way, above the answer: one block each, ruled apart, muted. It draws
    // nothing at all on a run that answered in one message.
    wrap.appendChild(el("div", "turn-interim"));
    // What was steered into the run, in the order it arrived, ahead of the answer it shaped.
    for (const steer of Array.isArray(turn.steers) ? turn.steers : []) wrap.appendChild(steerNode(steer));
    // Always there, even before the answer has a word: an empty one draws nothing, and having it
    // from the start means a growing answer is one element to fill, not a node to add.
    wrap.appendChild(el("div", "turn-a note-body"));
  }
  paintAnswer(wrap, turn);
  return wrap;
}

/**
 * A bolt drawn at twelve pixels: the press that nudges a queued message into the run in flight as a
 * steer, keeping a single monochrome shape across platforms.
 */
const STEER_GLYPH =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6.8 1.5 2.8 6.5h3l-.6 4 4-5h-3z"/></svg>';

/** What a message the child has not read may still be given: nudged as a steer, rewritten, or taken back. */
function queuedActs(entry, wrap, index, turn) {
  const acts = el("div", "turn-acts");
  const queuesSteer = (entry.data?.answersWith ?? entry.data)?.capabilities?.steer === "queue";
  if (!(queuesSteer && turn?.mode === "steer")) {
    const steer = el("button", "turn-act steer");
    steer.type = "button";
    const icon = el("span", "turn-act-icon");
    icon.innerHTML = STEER_GLYPH;
    const label = el("span", "turn-act-label");
    label.textContent = queuesSteer ? "queue next" : "steer";
    steer.append(icon, label);
    steer.title = queuesSteer
      ? "move this message ahead of ordinary queued messages"
      : "nudge this message into the run in flight as a steer";
    steer.setAttribute(
      "aria-label",
      queuesSteer ? "move this queued message ahead of ordinary queued messages" : "steer this queued message into the run",
    );
    steer.addEventListener("pointerdown", (event) => event.preventDefault());
    steer.addEventListener("click", (event) => {
      event.stopPropagation();
      entry.finishTurnEdit?.();
      void steerQueued(entry, index, steer);
    });
    acts.append(steer);
  }
  const edit = el("button", "turn-act");
  edit.type = "button";
  edit.textContent = "edit";
  edit.title = "rewrite this message before the agent reads it";
  edit.setAttribute("aria-label", "rewrite this queued message");
  // A press here must not take the caret out of the field next door: that blur would save the words being
  // typed, shorten the turn under the pointer, and the press would land on the card instead of the button.
  edit.addEventListener("pointerdown", (event) => event.preventDefault());
  edit.addEventListener("click", (event) => {
    event.stopPropagation();
    startEditingTurn(entry, wrap, index);
  });
  const drop = el("button", "turn-act drop");
  drop.type = "button";
  drop.textContent = "×";
  drop.title = "take this message back before the agent reads it";
  drop.setAttribute("aria-label", "withdraw this queued message");
  drop.addEventListener("pointerdown", (event) => event.preventDefault());
  drop.addEventListener("click", (event) => {
    event.stopPropagation();
    // The words in the field are not a reason to keep a message the human is taking back: the field goes
    // first, and what is withdrawn is the message the daemon holds.
    entry.finishTurnEdit?.();
    void dropQueued(entry, index);
  });
  acts.append(edit, drop);
  return acts;
}

/**
 * The words of a message the child has not read yet become a field holding themselves. Enter keeps what
 * was typed, Shift+Enter breaks the line, Escape drops it, and a press elsewhere keeps it — the note
 * editor's rules, on the card's own conversation.
 */
function startEditingTurn(entry, wrap, index) {
  if (wrap.dataset.editing) return;
  const turn = entry.data?.turns?.[index - (entry.data.turnStart ?? 0)];
  if (!turn || turn.status !== "queued") return;
  // One field at a time: a press on another waiting message keeps what the open one holds and closes it.
  entry.finishTurnEdit?.(true);
  const bubble = wrap.querySelector(".turn-q");
  if (!bubble) return;
  wrap.dataset.editing = "1";
  const area = el("textarea", "turn-edit");
  area.value = turn.text || "";
  area.spellcheck = false;
  area.rows = 2;
  bubble.title = "";
  bubble.replaceChildren(area);
  // A field that grows with its words: a queued message is often longer than the two rows it opens with.
  const grow = () => {
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight}px`;
  };
  area.addEventListener("input", grow);
  grow();
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  const finish = (commit) => {
    if (!wrap.dataset.editing) return;
    delete wrap.dataset.editing;
    entry.finishTurnEdit = null;
    const wanted = area.value.trim();
    // The field goes before anything is saved, and the words go back into the bubble as they now read.
    // A repaint here would take the node under the pointer with it, and the × beside an editor that was
    // just closed would swallow the click that closed it.
    area.remove();
    bubble.title = "press twice to rewrite this message";
    bubble.textContent = commit && wanted ? wanted : turn.text || "";
    if (commit && wanted && wanted !== turn.text) {
      void saveTurnText(entry, index, wanted);
      return;
    }
    // Something was said on this card while the field was open and was held back rather than drawn over it.
    // Nothing else will come along now, so the conversation is painted from what the daemon holds.
    if (entry.threadHeldBack) {
      entry.threadHeldBack = false;
      entry.turnNodes = undefined;
      paintCard(entry, entry.data);
    }
  };
  // The × beside the field closes it without keeping what was typed, so it can reach the same finish.
  entry.finishTurnEdit = () => finish(false);
  area.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // The editor takes Escape first: dropping an edit must not give up the selection either.
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      finish(true);
    }
  });
  area.addEventListener("blur", () => finish(true));
}

/**
 * The rewritten words go back to the daemon, which is holding the queue: the card is drawn from the answer
 * it sends, so the field and the message that will be sent cannot drift apart.
 */
async function saveTurnText(entry, index, text) {
  try {
    const response = await fetch(`/message/edit?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, turn: index, text }),
    });
    if (!response.ok) throw new Error((await response.text()).slice(0, 120) || response.statusText);
    footNote("queued message rewritten");
  } catch (error) {
    footNote(`could not rewrite the queued message: ${error.message || error}`, true);
    // Words that never reached the queue are not words the card stands behind, so it is drawn again from
    // what the daemon actually holds. The conversation is forgotten first, because the field already put
    // the words on screen and a paint that trusts what is drawn would rebuild nothing.
    entry.turnNodes = undefined;
    paintCard(entry, entry.data);
  }
}

/** A message taken back before the child reads it. The daemon stops the turn, so nothing is drawn here. */
async function dropQueued(entry, index) {
  try {
    const response = await fetch(`/message/drop?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, turn: index }),
    });
    if (!response.ok) throw new Error((await response.text()).slice(0, 120) || response.statusText);
    footNote("queued message withdrawn");
  } catch (error) {
    footNote(`could not withdraw the queued message: ${error.message || error}`, true);
  }
}

/** Promote a queued message into a steer on the run in flight (or ahead of ordinary queued messages on agy). */
async function steerQueued(entry, index, button) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const response = await fetch(`/message/steer?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, turn: index }),
    });
    if (!response.ok) throw new Error((await response.text()).slice(0, 120) || response.statusText);
    const done = await response.json?.().catch(() => null);
    footNote(done?.disposition === "queued_next" ? "queued message moved to run next" : "queued message steered into the run");
  } catch (error) {
    if (button) button.disabled = false;
    footNote(`could not steer the queued message: ${error.message || error}`, true);
  }
}

/**
 * A message the human took back before the child read it. The daemon keeps the turn so every queued
 * message after it keeps the number it was given, and the client draws nothing for it: taking a message
 * back leaves the conversation as it was without it.
 */
function withdrawnTurn(turn) {
  return turn.status === "stopped" && turn.error === "withdrawn";
}

/** What a turn draws besides its answer. A turn that changes here has to be redrawn whole. */
function turnShape(turn) {
  const notes = Array.isArray(turn.interim) ? turn.interim : [];
  const timeline = timelineEntries(turn);
  return [
    turn.text,
    turn.status,
    turn.mode,
    // The pictures arrive from a fresh parse of every broadcast, so the array is a new one each time and
    // only its value says whether the turn changed.
    JSON.stringify(turn.images ?? null),
    JSON.stringify(turn.steers ?? null),
    turn.error,
    notes.length,
    notes.join("\u0000"),
    // The timeline's shape, not its words: an assistant entry growing is the tick
    // `paintTimeline` answers, and only a new, moved or re-marked entry redraws the turn.
    JSON.stringify(
      timeline
        ? timeline.map((entry) =>
            entry.kind === "steer" ? entry : { kind: "assistant", interim: Boolean(entry.interim) },
          )
        : null,
    ),
  ].join("\u0000");
}

// Give Chromium one visible layout to remember turn heights before it can skip old turns.
function deferOldTurns(thread) {
  const last = thread.lastElementChild;
  if (mobileOn() || !last || thread.childElementCount < 8 || thread.classList.contains("defer-turn-layout")) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!mobileOn() && thread.lastElementChild === last && thread.offsetHeight > 0) {
      thread.classList.add("defer-turn-layout");
    }
  }));
}

/**
 * Every programmatic scroll of a conversation column lands through here, and one card keeps one of them
 * pending: a new follow replaces the one still queued, and the card's release cancels it. A reader who
 * let go is therefore never dragged down by a scroll that was scheduled before they moved.
 */
function putColumnAtBottom(entry) {
  cancelAnimationFrame(entry.scrollFrame);
  entry.scrollFrame = requestAnimationFrame(() => {
    entry.scroll.scrollTop = entry.scroll.scrollHeight;
    // The place the pin put the column: a later scroll event that finds the top still here is the
    // layout moving under a still reader (a zoom re-lays the text, the content grows), never a
    // scroll of the reader's own, whatever the distance to the bottom now reads.
    entry.pinTop = entry.scroll.scrollTop;
  });
}

/**
 * A conversation opens at its newest message, and stays there while the card is still settling under
 * it. One scroll to the bottom is not enough: a diagram or a chart draws into a holder that starts
 * empty, a picture arrives with no size of its own, and a card that fits itself grows in a later
 * frame, so the bottom drawn at paint time ends up above the fold. The column is therefore pinned,
 * and every late shift of the content or of the card re-pins it, until the human scrolls it themselves.
 * The observer and the single listener outlive that release, so scrolling back to the bottom arms the
 * pin again and a picture landing after it is followed.
 */
function pinToBottom(entry) {
  // A repaint of the same card must not stack a second listener or a second observer.
  if (entry.pinWatch) return;
  entry.pinnedBottom = true;
  const settle = () => {
    // Geometry reaches here with no scroll to announce it: a column that fits itself, or a window that
    // grows, can put the whole conversation inside the box and bring a released reader back to the
    // bottom. So a released column is measured again by the same one measure the listener reads, and
    // follows again once that measure says the bottom is within reach; away from it, nothing moves.
    if (!entry.pinnedBottom) entry.pinnedBottom = entry.scroll.scrollHeight - entry.scroll.scrollTop - entry.scroll.clientHeight < 24;
    if (!entry.pinnedBottom) return;
    putColumnAtBottom(entry);
  };
  // The column's own box grows when the card fits itself, and the note and the thread grow as the
  // drawings and the pictures land, so one observer over the three catches every late shift.
  const watch = new ResizeObserver(settle);
  entry.pinWatch = watch;
  // The whole state is this one measure, with one guard: the pin follows while the column is within
  // reach of its bottom and lets go once the reader's own top leaves it. A reader who walks up in
  // small steps is away from the bottom the moment they pass it, whatever the steps were; and an
  // event that still reads the bottom arms the pin again, which is how a late picture is followed.
  // A scroll event whose top never moved is layout, not the reader, and leaves the pin alone: the
  // observer above is what answers layout, by re-pinning once the new geometry settles. The 24px is
  // the same tolerance an answer growing under a reader is given.
  const onScroll = () => {
    // A zoom, a fit or a growth re-lays the column: its height changes, the top does not, and the
    // distance to the bottom jumps by the whole change. Reading that distance as the reader walking
    // up released the pin on every zoom, and the newest message stayed below the fold until the
    // reader scrolled back down by hand. Only a top that moved is the reader's own scroll; a top
    // still where the pin left it keeps the pin, and the observer above re-pins once layout settles.
    if (entry.pinTop !== undefined && Math.abs(entry.scroll.scrollTop - entry.pinTop) <= 4) return;
    entry.pinnedBottom = entry.scroll.scrollHeight - entry.scroll.scrollTop - entry.scroll.clientHeight < 24;
    // A reader who reached the bottom by hand arms the pin here, so the place it is held at is
    // theirs and not a stale one from an earlier follow: a zoom after it must read as layout again.
    if (entry.pinnedBottom) entry.pinTop = entry.scroll.scrollTop;
    // A released reader has no automatic scroll left in flight.
    if (!entry.pinnedBottom) cancelAnimationFrame(entry.scrollFrame);
  };
  entry.scroll.addEventListener("scroll", onScroll);
  watch.observe(entry.scroll);
  watch.observe(entry.body);
  watch.observe(entry.thread);
  settle();
}

function paintHistoryButton(entry) {
  if (!entry.historyButton && entry.historyStart > 0) {
    const button = el("button", "thread-history studio-control");
    button.type = "button";
    button.addEventListener("click", () => void loadOlderTurns(entry));
    entry.thread.before(button);
    entry.historyButton = button;
  }
  const button = entry.historyButton;
  if (!button) return;
  button.hidden = entry.historyStart === 0;
  button.disabled = Boolean(entry.historyLoading);
  button.textContent = entry.historyLoading ? "Loading older messages…" : `Load older messages (${entry.historyStart})`;
}

async function loadOlderTurns(entry) {
  const before = entry.historyStart;
  if (!before || entry.historyLoading) return;
  entry.historyLoading = true;
  paintHistoryButton(entry);
  try {
    if (entry.data.turnStart) {
      const params = new URLSearchParams(auth);
      params.set("card", entry.id);
      params.set("before", String(before));
      const response = await fetch(`/card-history?${params}`, { cache: "no-store" });
      await checkResponse(response);
      const page = await response.json();
      if (byId.get(entry.id) !== entry) return;
      if (!Array.isArray(page.turns) || !Number.isSafeInteger(page.turnStart) || page.turnStart < 0 || page.turnStart + page.turns.length !== before || page.turns.length === 0) {
        throw new Error("conversation history changed");
      }
      if (entry.data.turnStart === before) {
        entry.data = { ...entry.data, turnStart: page.turnStart, turns: [...page.turns, ...entry.data.turns] };
      }
      entry.historyStart = page.turnStart;
    } else {
      // A live update carries full turns. Reveal the next page from that newer copy.
      entry.historyStart = Math.max(0, before - 10);
    }
    const { scroll } = entry;
    const top = scroll.scrollTop;
    const height = scroll.scrollHeight;
    entry.pinnedBottom = false;
    paintThread(entry, entry.data);
    cancelAnimationFrame(entry.scrollFrame);
    scroll.scrollTop = top + scroll.scrollHeight - height;
    refreshXrefs();
  } catch (error) {
    footNote(`Could not load older messages: ${error.message}`, true);
  } finally {
    entry.historyLoading = false;
    paintHistoryButton(entry);
  }
}

/**
 * Follow-ups live in the card they are about, below its body, so asking again never pushes a
 * new card onto the canvas.
 */
function paintThread(entry, data) {
  const turns = Array.isArray(data.turns) ? data.turns : [];
  const offset = data.turnStart ?? 0;
  const count = offset + turns.length;
  const last = turns[turns.length - 1];
  const unfinished = turns.findIndex((turn) => turn.streaming || turn.status === "queued" || turn.status === "sent");
  entry.historyStart = Math.max(offset, Math.min(entry.historyStart ?? offset, unfinished < 0 ? count : offset + unfinished));
  paintHistoryButton(entry);
  // A withdrawn turn keeps its index, so row actions still address the daemon's own turn.
  const rows = turns.slice(entry.historyStart - offset)
    .map((turn, index) => ({ turn, index: index + entry.historyStart }))
    .filter(({ turn }) => !withdrawnTurn(turn));
  // A thread the card is created with is drawn as history, so this paint is the last one that can say
  // the conversation is opening: read before `threadSeen` is seeded below.
  const firstPaint = entry.threadSeen === undefined;
  // News is a turn that was not there before, or the last turn's answer landing; a thread the
  // card is created with is history. Either way it fires once per real answer.
  const seen = entry.threadSeen ?? { count, answered: Boolean(last?.reply) };
  // A card created with no turns carries no conversation to open, so the paint that gives it its first
  // one is the paint that opens it, exactly as a first paint would.
  const opened = !firstPaint && seen.count === 0 && count > 0;
  const fresh = count > seen.count || (Boolean(last?.reply) && !seen.answered);
  entry.threadSeen = { count, answered: Boolean(last?.reply) };
  // A card whose every turn was taken back has nothing to read, so its strip takes no border and no padding.
  entry.thread.hidden = rows.length === 0;
  // Reading position: an answer growing under someone who is already at the bottom keeps them
  // there; someone who scrolled up to read is left where they are.
  const atBottom = entry.scroll.scrollHeight - entry.scroll.scrollTop - entry.scroll.clientHeight < 24;
  // One reconciliation pass, keyed by the daemon's own turn index. A withdrawn turn is filtered
  // out of the rows above, so a row's place on screen is no longer the turn it draws: matching by
  // that place would hand every later row the node — and the captured index its edit and withdraw
  // acts submit — of the turn before it. A reply arriving in deltas would otherwise rebuild the
  // whole conversation ten times a second, taking the column's scroll and any selection being
  // read with it, so a turn whose shape did not move is repainted in place instead.
  const reset = entry.turnNodes === undefined;
  const drawn = reset ? [] : entry.turnNodes;
  // An explicit reset (an editor closing, a failed save) forgets the cache so the next paint trusts
  // nothing drawn: the old rows go first, or the fresh ones would append beside them.
  if (reset) entry.thread.replaceChildren();
  const byIndex = new Map();
  for (const item of drawn) {
    if (item && typeof item.index === "number" && !byIndex.has(item.index)) byIndex.set(item.index, item);
  }
  let kept = false;
  const next = [];
  for (const { turn, index } of rows) {
    const before = byIndex.get(index);
    const node = before?.node;
    if (before?.turn && node && turnShape(turn) === turnShape(before.turn)) {
      // Nothing but the answer moved — or nothing moved at all. An answer delta is painted before
      // the snapshot advances, or the snapshot would carry text the DOM never showed and every
      // later delta would read as already drawn. The run writes into the turn it was asked about,
      // which is not always the last one, so this runs for whichever row moved.
      const answerMoved =
        turn.reply !== before.turn.reply ||
        (turn.interim ?? []).join("\u0000") !== (before.turn.interim ?? []).join("\u0000") ||
        timelineTexts(turn) !== timelineTexts(before.turn) ||
        Boolean(turn.streaming) !== Boolean(before.turn.streaming);
      if (answerMoved) paintAnswer(node, turn);
      next.push({ index, turn: { ...turn }, node });
      continue;
    }
    if (before && node && node.querySelector?.(".turn-edit")) {
      // Someone is rewriting this queued message. Redrawing it would take the words being typed
      // with it, so its paint is held rather than dropped: the snapshot stays where it was, so the
      // replay when the editor closes — and the next paint after it — still sees the change to
      // draw. Other turns update normally in the meantime.
      kept = true;
      next.push({ index, turn: before.turn, node });
      continue;
    }
    const fresh = turnNode(entry, turn, index);
    if (before && node) node.replaceWith(fresh);
    else entry.thread.appendChild(fresh);
    next.push({ index, turn: { ...turn }, node: fresh });
  }
  if (kept) entry.threadHeldBack = true;
  const keptNodes = new Set(next.map((one) => one.node));
  for (const item of drawn) {
    if (item?.node && !keptNodes.has(item.node)) item.node.remove?.();
  }
  // Surviving nodes keep their place unless the order actually moved: lifting every row to
  // re-append it would take a reader's selection with it.
  const desired = next.map((one) => one.node);
  const current = entry.thread.children ? Array.from(entry.thread.children) : [];
  if (current.length !== desired.length || current.some((one, at) => one !== desired[at])) {
    entry.thread.replaceChildren(...desired);
  }
  // A conversation that gained or lost a turn re-lays its old turns so their heights are
  // remembered again; a turn redrawn in place leaves the rest's heights standing.
  if (rows.length !== drawn.length) {
    entry.thread.classList.remove("defer-turn-layout");
    deferOldTurns(entry.thread);
  }
  entry.turnNodes = next;
  if (!firstPaint && !fresh && !(Boolean(last?.streaming) && atBottom)) return;
  // The first paint opens the conversation at the bottom, and the pin holds it there through the
  // drawings and the fitting that land after this frame. A card created empty opens the same way when
  // its first turn arrives. A card with no turns has no conversation to open at its newest message: a
  // long note or question keeps the first paint it always had.
  if (firstPaint || opened) {
    if (turns.length > 0) pinToBottom(entry);
    return;
  }
  // The note above the thread can be taller than the card, so the answer would land below the
  // fold with nothing moving: the card's own column scrolls down to it. It shares the pin's one pending
  // frame, so a reader who lets go before it runs is not dragged back down.
  putColumnAtBottom(entry);
}

/** A message from the user, with the agent's answer attached once it arrives. */
function stickyBody(data) {
  const holder = el("div", "sticky-body");
  // A thread card keeps its conversation in the turns, and the daemon sends no text of its own: an
  // empty one is not a message, so it draws no bubble and no state line beside it.
  const said = String(data.text ?? "").trim();
  if (said) {
    const text = el("div", "sticky-text");
    text.textContent = said;
    holder.appendChild(text);
    const status = el("div", `sticky-status ${data.status || "queued"}`);
    status.textContent =
      data.status === "answered"
        ? "answered"
        : data.status === "stopped"
          ? "stopped"
          : data.status === "sent"
            ? "sent"
            : `queued · ${data.mode === "steer" ? "steer" : "queue"}`;
    holder.appendChild(status);
  }
  // The pictures stand outside that guard for the same reason the text draws nothing: a message that was
  // only pictures has no words, and its shots are all it has to show.
  const shots = shotRow(data.images);
  if (shots) holder.appendChild(shots);
  if (data.reply) {
    const reply = el("div", "sticky-reply note-body");
    reply.appendChild(renderMarkdown(data.reply));
    holder.appendChild(reply);
  }
  // The tree's branch lives in the card head; the body only keeps the worktree line when there is a
  // skip reason or an ignore warning that needs room beyond the head's subtitle.
  if (data.worktree && (data.worktree.skipped || data.worktree.ignored === false)) {
    holder.appendChild(worktreeLine(data.worktree));
  }
  return holder;
}

/** The branch name a thread commits on, or its detached base before it cuts one. */
function worktreeLabel(tree) {
  if (!tree || tree.skipped) return "";
  return tree.branch ?? (tree.base ? `detached on ${tree.base}` : "");
}

/** Full tooltip text for a thread's worktree: branch (if named), path, and base branch. */
function worktreeTitle(tree) {
  if (!tree || tree.skipped) return "";
  const parts = [];
  if (tree.branch) parts.push(tree.branch);
  if (tree.path) parts.push(tree.path);
  if (tree.base) parts.push(`cut from ${tree.base}`);
  return parts.join("\n");
}

/** The branch a thread commits on, and the path its work sits at, in one muted line. */
function worktreeLine(tree) {
  const line = el("div", "sticky-worktree");
  if (tree.skipped) {
    line.textContent = `no worktree: ${tree.skipped}`;
    line.classList.add("skipped");
    return line;
  }
  const branch = el("span", "tree-branch");
  // A tree on its detached base has no branch until the child cuts one, and the line says which base
  // it is standing on rather than leaving an empty slot the human has to interpret.
  branch.textContent = worktreeLabel(tree);
  line.appendChild(branch);
  if (tree.ignored === false) {
    const warn = el("span", "tree-warn");
    warn.textContent = ".agents/ not ignored";
    warn.title = `${tree.path}\n.gitignore does not cover .agents/, so this tree shows in git status`;
    line.appendChild(warn);
  }
  line.title = worktreeTitle(tree);
  return line;
}

/**
 * The fold's state per card id: a repaint rebuilds the body on every tick and a reconnect replays
 * the snapshot, so the open state and the scroll offset cannot live on the entry.
 */
const foldState = new Map();

/**
 * The folded detail under a card: the full prompt a delegate was given and what it spent.
 */
function detailsBlock(details, entry) {
  const state = foldState.get(entry.id) ?? { open: false, top: 0 };
  foldState.set(entry.id, state);
  const box = el("details", "card-details");
  const summary = el("summary");
  summary.textContent = "prompt and usage";
  const inner = el("div", "details-body");
  inner.appendChild(renderMarkdown(details));
  box.append(summary, inner);
  box.open = state.open;
  box.addEventListener("toggle", () => {
    state.open = box.open;
    // A settled run is never re-broadcast, so nothing else grows the card for the fold and the
    // human would get a scroller inside a scroller.
    if (box.open) fitContent(entry, entry.data);
  });
  inner.addEventListener("scroll", () => {
    state.top = inner.scrollTop;
  });
  // The inner body is a new element on every repaint and starts at the top, so put it back.
  requestAnimationFrame(() => {
    inner.scrollTop = state.top;
  });
  return box;
}

function bodyFor(data, entry) {
  if (data.type === "html") return { node: htmlBody(data, entry), cls: "html-body" };
  if (data.type === "sticky") return { node: stickyBody(data), cls: "" };
  if (data.type === "question") return { node: questionBody(data, entry), cls: "" };
  const note = renderMarkdown(data.markdown || "");
  // Into the renderer's own holder, so `.note-body > :first-child` still finds the note's first
  // element instead of a wrapper. A note without details keeps the body it had before the fold.
  if (data.details) note.appendChild(detailsBlock(data.details, entry));
  return { node: note, cls: "note-body" };
}

// ---------- cards --------------------------------------------------------
/** Half a card on screen for this long is a card the human has had a chance to read. */
const SEEN_MS = 1500;
const seenTimers = new Map();
/** Only the cards the observer last called on screen may start a countdown. */
const inView = new Set();
/** A ratio reported as an int can sit a hair under the threshold the card just crossed. */
const RATIO_EPS = 0.01;

function forgetSeen(card) {
  const timer = seenTimers.get(card);
  if (timer) clearTimeout(timer);
  seenTimers.delete(card);
}

function armSeen(card) {
  // A hidden tab is nobody looking, so it schedules nothing: visibilitychange starts over.
  if (document.hidden || seenTimers.has(card)) return;
  seenTimers.set(
    card,
    setTimeout(() => {
      seenTimers.delete(card);
      if (!document.hidden) clearFresh(card);
    }, SEEN_MS),
  );
}

/**
 * "New" has to expire on its own, or every card ends up wearing the same border and badge and
 * the mark stops meaning anything. The countdown belongs to the time the card is on screen: a
 * card scrolled away before it fires is still new when it comes back.
 */
const seenObserver = new IntersectionObserver(
  (hits) => {
    for (const hit of hits) {
      // The root is the canvas, not the window: a card the rail or the bars clip is not in
      // front of the human even when it sits inside the window. Half of whichever is smaller,
      // so a card taller than the canvas still counts once half the canvas shows it.
      const half = Math.min(hit.boundingClientRect.height, viewport.clientHeight) * 0.5;
      const onScreen = hit.isIntersecting && (hit.intersectionRatio >= 0.5 - RATIO_EPS || hit.intersectionRect.height >= half);
      if (onScreen) {
        inView.add(hit.target);
        armSeen(hit.target);
      } else {
        inView.delete(hit.target);
        forgetSeen(hit.target);
      }
    }
    // The pill counts what the same rule does not call on screen, so the two cannot disagree.
    recomputePill();
  },
  { root: viewport, threshold: [0, 0.5] },
);

/**
 * The one place a card stops being new: the border, the badge, the rail row and the pill all
 * read .fresh, so they have to change together or the board contradicts itself.
 */
function clearFresh(card) {
  if (!card || !card.classList.contains("fresh")) return;
  card.classList.remove("fresh");
  forgetSeen(card);
  inView.delete(card);
  seenObserver.unobserve(card);
  // Hidden, not removed: dropping the badge would shift the buttons under the pointer.
  const badge = card.querySelector(".new-badge");
  if (badge) badge.style.visibility = "hidden";
  syncRailCard(byId.get(card.dataset.id));
  recomputePill();
}

/** A delegate card reports its own progress, so it redraws far more often than a note. */
function isDelegate(data) {
  return typeof data.key === "string" && data.key.startsWith("delegate-");
}

/**
 * The pin is drawn rather than typed: no font's pin glyph is monochrome on every machine, and this one
 * has to take the amber of the pinned state. The button outlines it until the card is pinned.
 */
const PIN_GLYPH =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 1.6h6.8v1.7H2.6zM4.2 3.3h3.6L6.9 6.4H5.1zM6 6.4V10.8"/></svg>';

/**
 * The trash is drawn for the same reason the pin is: no font's bin glyph is monochrome on every machine.
 * It outlines a lid and a bin, which is what it reads as at eleven pixels.
 */
const TRASH_GLYPH =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 3.2h8M4.6 3.2V2.1h2.8v1.1M3.3 3.2l.6 6.6h4.2l.6-6.6M5 4.9v3.2M7 4.9v3.2"/></svg>';

/**
 * An arrow going down into a tray: the press that downloads a note. A page drawn around it at eleven
 * pixels reads as a smudge, so the shape is the plain one every file manager uses for "save this", and the
 * button's own title says what the files are. Drawn for the reason the pin and the bin are.
 */
const DOWNLOAD_GLYPH =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.7v5.4M3.8 5.2 6 7.4l2.2-2.2M2.2 8.4v2.1h7.6V8.4"/></svg>';

/**
 * Two squares, one behind the other: the duplicate press in a card head. Drawn for the same reason the
 * pin and the bin are, so it is one monochrome shape at every size.
 */
const DUPLICATE_GLYPH =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.2 4.2h5.6v5.6H4.2zM2 7.8V2.2h5.6"/></svg>';

function makeCard(data, quiet = false) {
  const isHtml = data.type === "html";
  const isQuestion = data.type === "question";
  const kind = data.type;
  const isNote = data.type === "note";
  const width = data.rect ? data.rect.w : defaultWidth(kind);
  // A delegate card opens small and grows as the run reports; a normal note wants the room. A thread's
  // card is taller than a note because the field at its foot takes a share of the height, and the
  // conversation above it still has to be readable.
  const delegate = isDelegate(data);
  const defaultHeight = isHtml ? 430 : isQuestion ? 300 : isNote ? (delegate ? 220 : 420) : 440;
  const height = data.rect ? data.rect.h : defaultHeight;
  // An agent knows the shape of what it wrote, not how wide a card is, so `size` is a preset on the
  // defaults above rather than a size. A rect the user dragged always wins over the preset.
  const preset =
    data.size === "compact"
      ? { w: Math.round(width * 0.72), h: 240 }
      : data.size === "wide"
        ? { w: Math.round(width * 1.45), h: height }
        : data.size === "tall"
          ? { w: width, h: 640 }
          : { w: width, h: height };
  const cardWidth = data.rect ? width : preset.w;
  const cardHeight = data.rect ? height : preset.h;

  // The server remembers where a card was put, so a refresh and other tabs agree. A card
  // without a place cascades under the card its reply was asked on, and without a thread goes
  // in the nearest free area to the middle of what you are looking at.
  const spot = data.rect
    ? { x: data.rect.x, y: data.rect.y, w: cardWidth, h: cardHeight }
    : threadSpot(data.threadRoot, cardWidth, cardHeight) ?? findFreeSpot(cardWidth, cardHeight, viewportCenter());
  occupied.push(spot);
  if (!data.rect) void saveLayout(data.id, spot);

  const card = el("div", kind === "sticky" ? "card sticky" : "card");
  card.style.cssText = `left:${spot.x}px; top:${spot.y}px; width:${cardWidth}px; height:${cardHeight}px; z-index:${z++}`;
  card.dataset.rect = JSON.stringify(spot);
  card.dataset.kind = kind;
  card.dataset.size = data.size || "normal";
  card.dataset.id = data.id;
  if (data.threadRoot) card.dataset.threadRoot = data.threadRoot;
  setAfter(card, data.after);

  const head = el("div", "head");
  head.innerHTML = `
    <span class="dot ${dotKind(kind)}"></span>
    <span class="title"></span>
    <span class="role-chip"></span>
    <span class="mode-chip"></span>
    <span class="sub"></span>
    <span class="spacer"></span>
    <button type="button" class="ask-pill" aria-label="centre this question">answer needed</button>
    <span class="chip"></span>
    ${kind === "sticky" ? `<span class="short-id" title="${data.id}">${String(data.id).slice(0, 8)}</span>` : ""}
    <button type="button" class="download-note" title="download this note as .md and .pdf" aria-label="download this note as .md and .pdf">${DOWNLOAD_GLYPH}</button>
    <button type="button" class="duplicate" title="duplicate this card" aria-label="duplicate this card">${DUPLICATE_GLYPH}</button>
    <button class="pin" title="pin this card" aria-label="pin this card">${PIN_GLYPH}</button>
    <button class="min" title="minimize this card" aria-label="minimize this card">▾</button>
    <button class="reply" title="ask a follow-up about this card" aria-label="ask a follow-up about this card">↩</button>
    <button class="edit" title="edit this note" aria-label="edit this note">✎</button>
    ${kind === "sticky" ? `<button type="button" class="trash" title="remove this thread, its conversation, and any folder and branch it worked in" aria-label="remove this thread">${TRASH_GLYPH}</button>` : ""}
    <button class="close" title="close" aria-label="close">×</button>`;
  // One scroll column holds the note and its follow-ups, so a long card has one scrollbar.
  const scroll = el("div", "card-scroll");
  const body = el("div", "body");
  const thread = el("div", "thread");
  thread.hidden = true;
  // What the thread is doing right now, drawn in the same rows the log keeps: the live step is read
  // where the answer will appear, and it leaves for the log the moment it settles. Pinned under the
  // answer rather than inside the scrolling column, so a long note cannot hide the run.
  const live = el("div", "card-live");
  scroll.append(body, thread);
  const grip = el("div", "resize");
  card.append(head, scroll, live, grip);
  linkControls.addPort(card);
  world.appendChild(card);
  cards.push(card);
  scheduleMap();
  // A new card takes its place in the stack; a replay settles every thread once it is done.
  if (data.threadRoot && !replaying) applyThreadOrder(data.threadRoot);

  const badge = el("span", "new-badge");
  // A restored card is one you already had, so it does not carry a "new" tag.
  if (replaying || quiet) badge.style.visibility = "hidden";
  badge.textContent = "new";
  head.insertBefore(badge, head.querySelector(".close"));
  if (!replaying) {
    card.classList.add("fresh");
    // Watched only while it can still stop being new.
    seenObserver.observe(card);
  }
  // A card the human clicks is seen at once, without waiting for the observer's countdown. A
  // middle press is the workspace grab and belongs to the canvas, so it reads as neither a click
  // nor a raise: it must not mark a card read, lift it, or take the selection away.
  card.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button === 1) return;
      clearFresh(card);
    },
    true,
  );

  const entry = {
    id: data.id,
    card,
    head,
    scroll,
    body,
    thread,
    live,
    titleEl: head.querySelector(".title"),
    roleEl: head.querySelector(".role-chip"),
    modeEl: head.querySelector(".mode-chip"),
    subEl: head.querySelector(".sub"),
    chipEl: head.querySelector(".chip"),
    askPill: head.querySelector(".ask-pill"),
    duplicateBtn: head.querySelector(".duplicate"),
    data,
  };
  byId.set(data.id, entry);
  if (kind === "sticky" || kind === "note") {
    const strip = el("span", "card-stickers");
    const slot = head.querySelector(".spacer");
    slot.classList.add("card-sticker-slot");
    slot.append(strip);
    cardStickers.bind(data.id, head, strip);
  }
  // A thread's card is where its conversation is written and read, so it carries the field. A note, a
  // html and a question are read through the thread above them and never grow one.
  if (kind === "sticky") {
    const inst = makeComposer(entry);
    entry.composer = inst;
    card.insertBefore(inst.root, grip);
    restoreDraft(inst);
    paintRuntime(inst);
  }
  entry.askPill.addEventListener("click", (event) => {
    event.stopPropagation();
    centreQuestion(entry);
  });
  // The id is how a thread is named in a message and in a bug report, so its card head wears the
  // first eight of it in the head's right-hand row, and one click on those eight letters puts the
  // whole id on the clipboard; the tooltip is the whole id too, and the footer repeats it if the clipboard is refused.
  const shortId = head.querySelector(".short-id");
  if (shortId) {
    shortId.title = String(data.id);
    shortId.setAttribute("aria-label", `copy the thread id of ${data.title || "this card"}`);
    shortId.addEventListener("click", (event) => {
      event.stopPropagation();
      copyText(entry.id)
        .then(() => footNote(`thread id copied · ${entry.id}`))
        .catch(() => footNote(`the clipboard refused, so the thread id is here · ${entry.id}`));
    });
  }
  // A note leaves as two files: the daemon lays its markdown out and answers with the pdf, and the tab
  // holds the markdown itself, which the browser saves the way it saves anything. The press only asks, so
  // a refusal is the daemon's sentence to say.
  head.querySelector(".download-note").addEventListener("click", (event) => {
    event.stopPropagation();
    void downloadCard(entry);
  });
  // A duplicate is asked of the daemon and drawn from its broadcast, so the press only sends the id: a
  // thread comes back as a new card with a new id, and a plain card as a copy of itself.
  head.addEventListener("contextmenu", (event) => {
    if (entry.data.answersWith) actOpenMenu(event, card);
  });
  entry.duplicateBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    void duplicateCard(entry);
  });
  if (data.mini) setMini(card, true);
  capField(card, height);
  paintCard(entry, data);
  // A card that arrives while another is selected must not arrive brighter than the rest.
  paintFocus();

  card.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button === 1) return;
      // Shift and ctrl (or command) mark the card instead of reading it: the press changes the
      // selection, and it neither raises the card nor moves the one the board is reading. Under ctrl
      // the toggle waits for a release that went nowhere, because that key is also the reading
      // modifier and a ctrl+drag across a card belongs to its text.
      const marks = !event.target.closest(INTERACTIVE) && (event.shiftKey || event.ctrlKey || event.metaKey);
      if (marks) {
        if (event.shiftKey) {
          event.preventDefault();
          toggleSelected(card);
          return;
        }
        const sx = event.clientX;
        const sy = event.clientY;
        const up = (ev) => {
          removeEventListener("pointerup", up);
          removeEventListener("pointercancel", up);
          if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 4) return;
          toggleSelected(card);
        };
        addEventListener("pointerup", up);
        addEventListener("pointercancel", up);
        return;
      }
      card.style.zIndex = z++;
      selectCard(card);
      // Reading a question is where the keyboard goes, the same as when the card lands: a press that picks
      // the card up and never placed the ring would leave space with no choice to take.
      if (questionWants(entry.data) && !event.target.closest("input, textarea, button, a")) ringChoice(entry);
    },
    true,
  );

  // The keyboard and the mouse agree on which card is current: focus landing inside a card marks it,
  // so the outline, `r` and the digit keys follow the keyboard rather than the last click. A press in
  // the card's own field selects the card as well: the field is written in that card, not about it.
  card.addEventListener("focusin", (event) => {
    selectCard(card);
    reveal(event.target);
  });

  head.querySelector(".min").addEventListener("click", (event) => {
    event.stopPropagation();
    const mini = !card.classList.contains("mini");
    setMini(card, mini);
    const rect = JSON.parse(card.dataset.rect || "{}");
    void saveLayout(entry.id, rect, mini);
  });

  head.querySelector(".pin").addEventListener("click", (event) => {
    event.stopPropagation();
    togglePin(entry);
  });

  head.querySelector(".reply").addEventListener("click", (event) => {
    event.stopPropagation();
    replyToCard(entry);
  });

  // The pencil toggles. A press while the editor is open closes it, and it has to happen on
  // pointerdown: the press blurs the textarea, the blur commits and repaints, and by the time the
  // click arrives the card reads as not editing, so it would open a fresh editor on the note the
  // reader had just finished with.
  let editPressClosed = false;
  head.querySelector(".edit").addEventListener("pointerdown", (event) => {
    if (!entry.editing) return;
    event.preventDefault();
    editPressClosed = true;
    entry.finishEdit?.(true);
  });
  head.querySelector(".edit").addEventListener("click", (event) => {
    event.stopPropagation();
    if (editPressClosed) {
      editPressClosed = false;
      return;
    }
    startEditing(entry);
  });

  head.querySelector(".close").addEventListener("click", (event) => {
    event.stopPropagation();
    closeCard(entry);
  });

  // The trash says what it would take before it takes it, so the press asks the daemon and opens a sheet
  // rather than acting. A note and a question have nothing behind them to remove, so they carry none.
  const trash = head.querySelector(".trash");
  trash?.addEventListener("click", (event) => {
    event.stopPropagation();
    void openRemoveSheet(entry, trash);
  });

  head.addEventListener("pointerdown", (event) => {
    // Buttons in the header are for clicking, not for dragging the card. The middle button pans
    // the canvas even here, so it belongs to the workspace rather than to the card.
    // Ctrl (or command) is the reading modifier and shift marks the card, so neither press moves it.
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.target.closest(INTERACTIVE)) return;
    // Two presses on the name in quick succession rename the card, the way a file manager does.
    // The press that starts a rename belongs to the name, so the card does not begin to drag.
    const named = event.target.closest(".title");
    if (named && doubledOnTitle(named)) {
      event.preventDefault();
      event.stopPropagation();
      startRenaming(entry);
      return;
    }
    startCardDrag(card, event, head.matches("[data-item-wheel]") && !event.altKey ? head : null);
  });

  // The whole card is a handle. Dragging its text used to select the text, which made reading a
  // board feel like a web page rather than a surface: hold ctrl for that instead, the same modifier
  // the wheel uses for zoom.
  card.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // The head starts the same drag on its own press, and preventing the default there does not
    // stop the event from reaching here.
    if (card.classList.contains("dragging")) return;
    if (event.target.closest(INTERACTIVE)) return;
    startCardDrag(card, event);
  });

  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || mobileOn()) return;
    event.stopPropagation();
    event.preventDefault();
    const sx = event.clientX;
    const sy = event.clientY;
    const ow = card.offsetWidth;
    const oh = card.offsetHeight;
    // A resize started wide and released narrow must put back exactly what it held, marks included.
    const sizedBefore = card.dataset.sized;
    const autoBefore = card.classList.contains("auto-height");
    const move = (ev) => {
      // Past the breakpoint the canvas is hidden: stop measuring the presentation.
      if (mobileOn()) return;
      const width = `${Math.max(240, ow + uiPx(ev.clientX - sx) / view.k)}px`;
      if (card.style.width !== width) {
        entry.thread.classList.remove("defer-turn-layout");
        card.style.width = width;
      }
      card.style.height = `${Math.max(120, oh + uiPx(ev.clientY - sy) / view.k)}px`;
      // A size the user chose wins over growing to fit later answers.
      card.dataset.sized = "user";
      card.classList.remove("auto-height");
      scheduleMap();
      scheduleArrows();
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      // Released narrow, the sizes since the crossing are the presentation: put back what the
      // press found and write nothing.
      if (mobileOn()) {
        card.style.width = `${ow}px`;
        card.style.height = `${oh}px`;
        if (sizedBefore === undefined) delete card.dataset.sized;
        else card.dataset.sized = sizedBefore;
        card.classList.toggle("auto-height", autoBefore);
        scheduleMap();
        scheduleArrows();
        return;
      }
      const rect = {
        x: Math.round(parseFloat(card.style.left)),
        y: Math.round(parseFloat(card.style.top)),
        w: card.offsetWidth,
        h: card.offsetHeight,
      };
      placeCard(entry, rect);
      void saveLayout(entry.id, rect);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  });

  updateEmpty();
  return entry;
}

/** What the daemon last said about each thread, taken from the cards that speak for it. */
const threadFacts = new Map();

function compact(number) {
  const value = Number(number) || 0;
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

/** The last meta the daemon sent, which is where the board-wide totals come from. */
let boardMetaCache = {};

/**
 * The footer is the numbers of whatever you are reading: the selected card's thread, in full, or
 * the whole board when nothing is selected. It is the same rule the wheel and the dimming follow.
 */
function paintFooter() {
  const model = document.getElementById("statModel");
  const tokens = document.getElementById("statTokens");
  const cost = document.getElementById("statCost");
  const footCtx = document.getElementById("footCtx");
  const footRun = document.getElementById("footRun");
  const selected = document.querySelector(".card.active");
  const data = selected ? byId.get(selected.dataset.id)?.data : null;
  const threadId = data ? (data.type === "sticky" ? data.id : (data.answersWith?.thread ?? data.threadRoot)) : null;
  const quota = quotaLabel(runtimeOf(data));
  footCtx.title = quota;
  const held = threadId ? threadFacts.get(threadId) : null;
  const money = (value) => (value > 0 ? `$${value < 0.01 ? value.toFixed(4) : value.toFixed(3)}` : "");
  const counts = (stats) => [stats.messages ? `${stats.messages} msgs` : "", stats.tools ? `${stats.tools} tools` : ""].filter(Boolean).join(" · ");

  if (held) {
    // One thread: everything the daemon knows about it, because that is what a selection asks.
    const stats = held.stats ?? {};
    // Show both parts so the footer identifies the answering provider as well as the model.
    const where = [held.provider, held.model].filter(Boolean).join("/");
    model.textContent = where;
    model.title = where;
    tokens.innerHTML = stats.input || stats.output ? `↑${shortNum(stats.input)} ↓${shortNum(stats.output)}${stats.cacheRead ? ` cache ${shortNum(stats.cacheRead)}` : ""}` : "";
    cost.textContent = money(stats.cost);
    const ctx = stats.context ? `ctx ${compact(stats.context)}${stats.contextMax ? `/${compact(stats.contextMax)} · ${Math.round((stats.context / stats.contextMax) * 100)}%` : ""}` : "";
    footCtx.textContent = [ctx, quota].filter(Boolean).join(" · ");
    footRun.textContent = held.running ? "running" : counts(stats);
    return;
  }

  // Nothing selected: the board's own totals, summed, with the largest context since those do not add.
  let cache = 0;
  let context = 0;
  let max = 0;
  let running = 0;
  let threads = 0;
  let msgs = 0;
  let tools = 0;
  for (const thread of threadFacts.values()) {
    if (thread.running) running += 1;
    const stats = thread.stats;
    if (!stats) continue;
    threads += 1;
    cache += stats.cacheRead ?? 0;
    msgs += stats.messages ?? 0;
    tools += stats.tools ?? 0;
    if ((stats.context ?? 0) > context) {
      context = stats.context;
      max = stats.contextMax ?? 0;
    }
  }
  const meta = boardMetaCache ?? {};
  const where = [boardConfig.provider, boardConfig.model].filter(Boolean).join("/");
  model.textContent = where;
  model.title = where ? `the board's default · ${where}` : "no model assigned to this board";
  tokens.innerHTML = meta.tokensIn || meta.tokensOut ? `↑${shortNum(meta.tokensIn)} ↓${shortNum(meta.tokensOut)}${cache ? ` cache ${shortNum(cache)}` : ""}` : "";
  cost.textContent = money(meta.cost);
  footCtx.textContent = context ? `ctx ${compact(context)}${max ? `/${compact(max)} · ${Math.round((context / max) * 100)}%` : ""}` : "";
  footRun.textContent = [threads ? `${threads} thread${threads > 1 ? "s" : ""}` : "", running ? `${running} running` : "", msgs ? `${msgs} msgs` : "", tools ? `${tools} tools` : ""].filter(Boolean).join(" · ");
}

/** Update every card row's role chip and order after runtime facts/meta settle. */
function paintSections() {
  for (const row of railRows.values()) paintRailRole(row);
  for (const row of railClosedRows.values()) paintRailRole(row);
  orderRailCards();
}

/**
 * The thread a card belongs to. A thread card is its own; a plain card belongs to the thread that
 * made it, which is also the card it cascades under. Two cards share a family when they are the same
 * conversation.
 */
function familyOf(entry) {
  const data = entry?.data ?? {};
  if (!entry) return "";
  return data.type === "sticky" ? entry.id : data.threadRoot || entry.id;
}

/**
 * Reading one conversation dims the others, so a board of a dozen threads stays readable while the
 * one you picked keeps its weight. With nothing selected, or with the feature off, everything is equal.
 */
function paintFocus() {
  const on = boardConfig.dimOthers !== false;
  const selected = on ? cards.find((card) => card.classList.contains("active")) : undefined;
  const family = selected ? familyOf(byId.get(selected.dataset.id)) : "";
  for (const card of cards) {
    const entry = byId.get(card.dataset.id);
    card.classList.toggle("dim", Boolean(selected) && Boolean(entry) && familyOf(entry) !== family);
  }
  // The footer reads the selected thread too, so a selection change is a footer change.
  paintFooter();
}

/**
 * One place marks which card the board is reading. Reading a card is not typing into it: the field sits
 * in every thread card already, and the caret goes there with the `↩` in the head or with `r`.
 */
function selectCard(card) {
  for (const other of cards) other.classList.toggle("active", other === card);
  // Reading another card gives the keyboard back to the board. A field left with the caret in a card
  // nobody is reading would take `r` and the digit keys as letters, which is exactly the key that names
  // the card just clicked.
  const typing = focusedComposer();
  const was = cardOf(typing);
  if (typing && was !== (card ? byId.get(card.dataset.id) : null)) document.activeElement.blur();
  paintFocus();
}

/**
 * What a pointer down on a card may not grab: the controls in its head, the field inside it, a link or a
 * checkbox, the resize corner. Everything else is surface, which drags the card.
 */
const INTERACTIVE =
  ".close, .edit, .reply, .min, .ask-pill, .short-id, .resize, input, textarea, button, a, [contenteditable], .xref, .tick, .q-options, .composer";

/**
 * Which cards the selection holds, drawn as a ring on each. An id whose card has left the board goes
 * with it, so a closed card cannot come back marked.
 */
function paintSelection() {
  for (const id of [...selectedIds]) if (!byId.has(id)) selectedIds.delete(id);
  for (const card of cards) card.classList.toggle("selected", selectedIds.has(card.dataset.id));
}

/** Add a card to the selection or take it out, leaving the card being read where it is. */
function toggleSelected(card) {
  const id = card.dataset.id;
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  paintSelection();
}

function clearSelection() {
  if (!selectedIds.size) return;
  selectedIds.clear();
  paintSelection();
}

/**
 * The cards a press on `card` carries. A card inside a multi-selection brings the selection with it;
 * anywhere else the press moves that card alone and leaves it as the only one marked, the way a
 * desktop does.
 */
function dragGroup(card) {
  if (selectedIds.has(card.dataset.id) && selectedIds.size > 1) {
    return cards.filter((other) => selectedIds.has(other.dataset.id));
  }
  selectedIds.clear();
  selectedIds.add(card.dataset.id);
  paintSelection();
  return [card];
}

/** Move a card by dragging it, in board units, so the card keeps up at any zoom. */
function startCardDrag(card, event, holdHandle = null) {
  // The text is not being selected, so the browser must not start selecting it.
  event.preventDefault();
  // There is no canvas to drag on at a narrow width, and a drag there would measure and save
  // the presentation instead of the board. The gestures stay desktop-only.
  if (mobileOn()) return;
  const group = dragGroup(card);
  for (const other of group) other.classList.add("dragging");
  const sx = event.clientX;
  const sy = event.clientY;
  const from = group.map((other) => ({
    card: other,
    entry: byId.get(other.dataset.id),
    x: parseFloat(other.style.left),
    y: parseFloat(other.style.top),
  }));
  // The field the press is over, while the card is moving and not on its first pixel: a card let go
  // there is named in that message instead of being put down.
  let moved = false;
  let over = null;
  // A press is one pointer: a second pointer's move or release is not this drag.
  const samePointer = (ev) => ev?.pointerId == null || event.pointerId == null || ev.pointerId === event.pointerId;
  const markField = (ev) => {
    const field = moved ? composerUnder(ev.clientX, ev.clientY) : null;
    if (field === over) return;
    over?.root.classList.remove("dropping");
    field?.root.classList.add("dropping");
    over = field;
  };
  const move = (ev) => {
    if (!samePointer(ev)) return;
    // The wheel and the drag must agree on when this stops being a stationary press.
    if (holdHandle && !moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) <= ITEM_WHEEL_SLOP) return;
    moved = moved || Boolean(holdHandle) || Math.abs(ev.clientX - sx) > 6 || Math.abs(ev.clientY - sy) > 6;
    const dx = uiPx(ev.clientX - sx) / view.k;
    const dy = uiPx(ev.clientY - sy) / view.k;
    for (const spot of from) {
      spot.card.style.left = `${spot.x + dx}px`;
      spot.card.style.top = `${spot.y + dy}px`;
    }
    markField(ev);
    scheduleMap();
    scheduleArrows();
  };
  const up = (ev) => {
    if (!samePointer(ev)) return;
    detach();
    // The release is re-read where the pointer is now, not where the last move left the mark.
    const field = moved ? composerUnder(ev?.clientX ?? sx, ev?.clientY ?? sy) : null;
    over?.root.classList.remove("dropping");
    over = null;
    const cards = from.filter((spot) => spot.entry);
    if (field && cards.length) {
      // A reference, not a move: the cards go back where they were and the message names them.
      for (const spot of from) {
        spot.card.classList.remove("dragging");
        spot.card.style.left = `${spot.x}px`;
        spot.card.style.top = `${spot.y}px`;
      }
      scheduleMap();
      scheduleArrows();
      const named = cards.filter((spot) => addReference(field, spot.entry));
      focusComposer(field);
      footNote(
        named.length
          ? `named ${named.length === 1 ? `“${cardName(named[0].entry)}”` : `${named.length} cards`} in the message`
          : field.named.length >= MAX_NAMED
            ? `a message names ${MAX_NAMED} cards at most`
            : "those cards are already named in that message",
        !named.length,
      );
      return;
    }
    for (const spot of from) {
      spot.card.classList.remove("dragging");
      // A drag started wide and released narrow moved the hidden canvas: the cards go back where
      // they were and nothing is written, the way a cancelled press behaves.
      if (mobileOn()) {
        spot.card.style.left = `${spot.x}px`;
        spot.card.style.top = `${spot.y}px`;
        continue;
      }
      const x = Math.round(parseFloat(spot.card.style.left));
      const y = Math.round(parseFloat(spot.card.style.top));
      // The selection carries cards the drag never carried, so a card whose place the board already
      // holds is neither moved nor written.
      const before = spot.card.dataset.rect ? rectOf(spot.card) : null;
      if (before && before.x === x && before.y === y) continue;
      // A folded card measures as its header only, so its stored height is the one to unfold into.
      const rect = {
        x,
        y,
        w: spot.card.offsetWidth,
        h: spot.card.classList.contains("mini") && before ? before.h : spot.card.offsetHeight,
      };
      placeCard(spot.entry, rect);
      void saveLayout(spot.entry.id, rect);
    }
  };
  // A press the browser cancels — a gesture, a touch scroll — must take the drag back: the cards where
  // they were and the mark off the field, so nothing is left waiting for a release that never comes.
  const detach = () => {
    if (holdHandle && headerDrags.get(holdHandle) === cancel) headerDrags.delete(holdHandle);
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", cancel);
  };
  const cancel = (ev) => {
    if (!samePointer(ev)) return;
    detach();
    over?.root.classList.remove("dropping");
    over = null;
    for (const spot of from) {
      spot.card.classList.remove("dragging");
      spot.card.style.left = `${spot.x}px`;
      spot.card.style.top = `${spot.y}px`;
    }
    scheduleMap();
    scheduleArrows();
  };
  if (holdHandle) headerDrags.set(holdHandle, cancel);
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", cancel);
}

/**
 * The message field under a point, if a dragged card has just been let go over one. The dragged cards
 * follow the pointer, so the field is the first thing under it that none of them covers: the first hit
 * that is not a dragged card decides, and anything behind it — another card, the canvas — means there is
 * no drop here.
 */
function composerUnder(x, y) {
  for (const hit of document.elementsFromPoint(x, y)) {
    if (hit.closest(".card.dragging")) continue;
    const root = hit.closest(".composer");
    return root ? composers.get(root.dataset.composer ?? "") ?? null : null;
  }
  return null;
}

/** The agent is blocked on this card until the question on it is answered. */
function questionWants(data) {
  return Boolean(data) && data.type === "question" && data.status === "open";
}

/**
 * What a thread is, as far as the board knows it: its title, the role it was spawned with, and the
 * thread that spawned it. A thread card carries all three, so this fills in as cards arrive and
 * needs nothing new from the daemon. The rail reads it to nest a child under its master, and the
 * sub line reads it for a master whose card is closed.
 */
const threadMeta = new Map();

function rememberThread(data) {
  if (data.type !== "sticky") return;
  const known = threadMeta.get(data.id) ?? {};
  const title = data.title || known.title || "";
  const role = data.role || "";
  const parent = data.parentThread || "";
  const status = data.status || "";
  const transcript = data.capabilities?.transcript;
  if (known.title === title && known.role === role && known.parent === parent && known.status === status && known.transcript === transcript) return;
  threadMeta.set(data.id, { title, role, parent, status, transcript });
  // A master's sub line says which child it is waiting on, so a child that starts or settles repaints the
  // card above it. One level is all the depth rule allows, so this cannot walk a chain.
  if (parent && known.status !== status) {
    const master = byId.get(parent);
    if (master && !master.editing) paintCard(master, master.data);
  }
}

/** The child a boss is waiting on, if one of its children is still running. */
function runningChild(threadId) {
  for (const meta of threadMeta.values()) {
    if (meta.parent === threadId && meta.status === "sent") return meta.title || "a child";
  }
  return "";
}

/** The name of the thread that spawned this one, if the board still knows it. */
function masterTitle(threadId) {
  return byId.get(threadId)?.data?.title || threadMeta.get(threadId)?.title || "";
}

/**
 * A thread's head subtitle carries its working branch once it has a worktree, instead of repeating
 * `sent` while the live border and activity strip already say the run is active. A spawned child
 * names its master beside the branch, and a brand-new card with no worktree yet keeps `queued`.
 */
function stickySub(data) {
  // A hidden master has no card on the board, so the child carries its name in the payload.
  const master = data.parentThread ? (masterTitle(data.parentThread) || data.parentTitle || "") : "";
  const origin = data.parentThread ? (master ? `spawned by ${master}` : "spawned") : "";
  const branch = worktreeLabel(data.worktree);
  if (branch) {
    const text = origin ? `${branch} · ${origin}` : branch;
    const title = [origin, worktreeTitle(data.worktree)].filter(Boolean).join("\n");
    return { text, title };
  }
  if (data.worktree?.skipped) {
    const text = origin ? `${origin} · no worktree` : "no worktree";
    const title = [origin, `no worktree: ${data.worktree.skipped}`].filter(Boolean).join("\n");
    return { text, title };
  }
  const status = data.status || "queued";
  const shown = status === "sent" ? "" : status;
  if (!origin) return { text: shown, title: "" };
  const text = shown ? `${origin} · ${shown}` : origin;
  return { text, title: text };
}

/**
 * A boss that is blocked in a spawn says what it is waiting for: the card is otherwise a thread that
 * looks idle while its children run.
 */
function bossSub(data, entry) {
  if (data.mode === "boss") {
    const waiting = runningChild(entry.id);
    if (waiting) {
      const text = `waiting on ${waiting}`;
      const title = [text, worktreeTitle(data.worktree)].filter(Boolean).join("\n");
      return { text, title };
    }
  }
  return stickySub(data);
}

/** A note says when it arrived, or when it last changed once it has changed. */
function noteSub(data, entry) {
  if (!entry.updatedAt) return new Date(data.at || Date.now()).toLocaleTimeString();
  // Hours and minutes only: a card repainted on every run step must not flicker as seconds tick.
  return `updated ${new Date(entry.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/**
 * An open question says when it gives up, so the wait has a visible end, and a card of tabs says how
 * many it asks. A settled one says what actually happened: an answer, or a question the board abandoned.
 */
function questionSub(data) {
  const tabs = Array.isArray(data.questions) && data.questions.length > 1 ? `${data.questions.length} questions · ` : "";
  if (data.status === "answered") return `${tabs}answered`;
  if (data.status === "expired") return `${tabs}expired — no answer sent`;
  // A card whose countdown a human stopped has no deadline left to print: it waits for the answer
  // however long the answer takes.
  if (data.paused || !data.expiresAt) return `${tabs}waiting for you`;
  // A running clock says what stops it, because being seen no longer does: the card waits only once
  // the human touches it.
  return `${tabs}expires ${new Date(data.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · press the card to hold it open`;
}

/** The cards already asked to stop their clock, so one card touched sends one request and no more. */
const pauseSent = new Set();

/**
 * Touching the card is the pause. A question the human presses or answers stops counting down for good,
 * so nothing expires out from under whoever is working on it; a question only seen keeps its clock and
 * expires, because an ask that merely appeared is the accidental one worth letting go. There is no
 * button for this on purpose: the card holding while it is used is the whole of it.
 */
function pauseQuestion(record) {
  if (!record) return;
  // A card the daemon has already stopped has nothing left to ask.
  if (record.data?.paused === true) return;
  if (pauseSent.has(record.id)) return;
  pauseSent.add(record.id);
  void postPause(record.id);
}

async function postPause(cardId) {
  try {
    const response = await fetch(`/card/pause?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId }),
    });
    // A card that was answered, expired or paused already has no clock to stop, so a refusal is as
    // good as a yes and the card is never asked again.
    if (response.ok || response.status === 404 || response.status === 409) return;
  } catch {
    // Unreachable daemon: the clock keeps running and the card keeps reading as it did.
  }
  // Anything else may still be waiting on a real answer, so the card stays armed and the next touch of
  // that card asks again.
  pauseSent.delete(cardId);
}

/**
 * A card that only gained a pause has nothing new drawn on it but its sub line. Rebuilding the body for
 * that would land in the same frame as the keyboard's arrival and take the ring, the focus and the tab
 * the human was on with it, so the pause is written where it shows and the body is left alone.
 */
function pausedOnly(before, after) {
  if (!before || after.paused !== true || before.paused === true) return false;
  // Stopping the clock also stamps the card as changed. That stamp is not drawn on the card — the head
  // counts from the arrival, not from it — so it is left out of what counts as a change here.
  const stamped = new Set(["paused", "updatedAt"]);
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...fields].every(
    (field) => stamped.has(field) || JSON.stringify(before[field] ?? null) === JSON.stringify(after[field] ?? null),
  );
}

function paintCard(entry, data) {
  const isHtml = data.type === "html";
  const isOpenQuestion = questionWants(data);
  if (pausedOnly(entry.data, data)) {
    entry.data = data;
    entry.subEl.textContent = questionSub(data);
    syncMobileTile(entry);
    return;
  }
  entry.data = data;
  cardStickers.paint(entry.head);
  if (entry.composer) syncDictation(entry.composer);
  // The pin is the server's word, so a reload paints the card the way the click left it.
  setPinned(entry.card, data.pinned === true);
  if (entry.editing) return;
  // While a name is being typed, its field sits beside this span, so a repaint writes where nobody
  // is looking and the hidden span keeps the words the rail row shows. A thread is named by its first
  // request, so until then it has no name at all: an invented one like `thread 1` is a label the
  // human has to unlearn.
  const shownTitle =
    data.title ||
    (data.type === "question" ? "question" : data.type === "sticky" ? "" : "note");
  entry.titleEl.textContent = shownTitle;
  entry.titleEl.title = shownTitle;
  // The thread is remembered before the sub line is written: a boss's line asks which of its children is
  // still running, and that answer comes from what the cards have said so far.
  rememberThread(data);
  const sub = isHtml
    ? { text: `${(data.html ?? "").split("\n").length} lines`, title: "" }
    : data.type === "question"
      ? { text: questionSub(data), title: "" }
      : data.type === "sticky"
        ? bossSub(data, entry)
        : { text: noteSub(data, entry), title: "" };
  entry.subEl.textContent = sub.text;
  entry.subEl.title = sub.title;
  // The role is the promise a child was started under, so the card wears it as a chip. A thread the
  // human made has no role and the chip takes no space.
  const role = data.type === "sticky" ? data.role || "" : "";
  entry.roleEl.textContent = role;
  entry.roleEl.title = role ? `spawned with the ${role} role` : "";
  entry.roleEl.style.display = role ? "" : "none";
  // A boss is a thread the human started that spawns instead of working, so its chip carries the path it
  // runs; `auto` is a boss deciding its own steps. A thread born from a typed message carries no mode of
  // its own and the card's `mode` is the queue state of its last turn, so only a real mode counts as one.
  // The name is the plain mode, never a suffix: the chip is quiet while the mode is in force and blue while
  // the choice waits, so colour alone says which one it is.
  const mode = data.type === "sticky" && THREAD_MODES.includes(data.mode) ? data.mode : "";
  const shownMode = mode === "boss" && data.path ? `boss · ${data.path}` : mode;
  const waits = modeWaits(data);
  entry.modeEl.classList.toggle("on", waits);
  entry.modeEl.textContent = shownMode;
  entry.modeEl.title = waits
    ? `takes effect on the next message: this run is still a ${data.modeAtRun}`
    : mode
      ? mode === "boss"
        ? `a boss: it spawns children and does no work itself`
        : `a ${mode} thread`
      : "";
  // An agent is the baseline the board always had, so it wears nothing; a planner, a boss and a discuss
  // thread say so, and a chip whose choice is still waiting has something to say even when that choice is
  // agent.
  entry.modeEl.style.display = mode && (mode !== "agent" || waits) ? "" : "none";
  // The field's own chip says the same thing as the head, and a mode that lands does so without touching
  // anything else the card draws, so it is repainted from here rather than from a press.
  if (entry.composer) paintMode(entry.composer);
  entry.subEl.classList.toggle("expired", data.type === "question" && data.status === "expired");
  // The pink ring and the pill belong to the question the agent is blocked on, so both go
  // away the moment it is settled.
  entry.card.classList.toggle("waiting", isOpenQuestion);
  entry.askPill.style.display = isOpenQuestion ? "" : "none";
  const editBtn = entry.head.querySelector(".edit");
  if (editBtn) editBtn.style.display = data.type === "note" ? "" : "none";
  // A note is the one card that is a document, so it is the one that leaves as md and pdf.
  const downloadBtn = entry.head.querySelector(".download-note");
  if (downloadBtn) downloadBtn.style.display = data.type === "note" ? "" : "none";
  // A thread is sent without `pinned`, so its head shows no pin rather than one that forgets itself.
  const pinBtn = entry.head.querySelector(".pin");
  if (pinBtn) pinBtn.style.display = data.type === "sticky" ? "none" : "";
  // One slot, two meanings: stop the run that is going, or end the child that is sitting idle. A card
  // with neither has nothing to stop, so it shows nothing.
  const closeBtn = entry.head.querySelector(".close");
  // Closing an open question would leave the agent waiting for an answer with nothing on
  // screen to click, so the button appears only once it has been answered or has expired.
  if (closeBtn) closeBtn.style.display = isOpenQuestion ? "none" : "";
  entry.chipEl.textContent = "";
  entry.chipEl.style.display = "none";

  const { node, cls } = bodyFor(data, entry);
  entry.body.className = cls ? `body ${cls}` : "body";
  // A body already holding this very node stays: lifting a frame out and setting it down loads its page
  // again, and a repaint is not a reason to start it over.
  if (entry.body.firstElementChild !== node) entry.body.replaceChildren(node);
  paintThread(entry, data);
  fitContent(entry, data);
  syncRailCard(entry);
  syncMobileTile(entry);
}

/**
 * A note that holds more than its default height grows to fit, up to the CSS limit, so
 * nothing hides behind an inner scrollbar. It never shrinks on its own, and a card the user
 * resized keeps that size. An answered sticky does the same for its reply.
 */
function fitContent(entry, data) {
  // The narrow presentation fixes the open card to the screen, so growing and saving a
  // measured size here would write the presentation into the saved rect. Desktop growth only.
  if (mobileOn()) return;
  if (entry.card.dataset.sized === "user" || entry.card.classList.contains("mini")) return;
  // An answer still being written would make the card grow, and grow it again, and every growth
  // writes this card's place to the daemon. It fits once, when the run has settled.
  if (Array.isArray(data.turns) && data.turns.some((turn) => turn.streaming)) return;
  const answeredSticky = data.type === "sticky" && Boolean(data.reply);
  const threaded = Array.isArray(data.turns) && data.turns.length > 0;
  // A question grows too: long options and the free-text row would otherwise hide behind the
  // column's scrollbar while the card sits at its default height.
  if (data.type !== "note" && data.type !== "question" && !answeredSticky && !threaded) return;
  requestAnimationFrame(() => {
    // Scheduled while wide, run while narrow: the presentation must never be measured or saved.
    if (mobileOn()) return;
    if (entry.card.dataset.sized === "user") return;
    // The note and its follow-ups share one column, so one measurement covers both.
    const tight = entry.scroll.scrollHeight > entry.scroll.clientHeight + 2;
    if (!tight) return;
    entry.card.classList.add("auto-height");
    requestAnimationFrame(() => {
      // The card can be closed between the two frames, and a snapshot replay clears and
      // re-creates the same id, so only this same entry may still claim a place. A crossing to
      // the narrow presentation in between must not measure or save the screen, either.
      if (mobileOn()) return;
      if (byId.get(entry.id) !== entry) return;
      const w = entry.card.offsetWidth;
      const h = entry.card.offsetHeight;
      if (!(w > 0) || !(h > 0)) return;
      const rect = {
        x: Math.round(parseFloat(entry.card.style.left)),
        y: Math.round(parseFloat(entry.card.style.top)),
        w,
        h,
      };
      // Through placeCard, so the space the card grew into is the space later cards avoid.
      placeCard(entry, rect);
      void saveLayout(entry.id, rect);
    });
  });
}

/**
 * The fields a repaint actually draws. A refresh that rewrites the same text is not news, and
 * a delegate card is re-broadcast every few seconds whether or not anything moved.
 */
function cardChanged(before, after) {
  // A mode or a flow is repainted too: `/mode` and `/thread/path` change nothing else on the card.
  // `modeAtRun` is in the list because a mode lands when the next child starts: that broadcast carries the
  // corrected badge and nothing else, and a card that ignores it keeps the wrong colour for the whole run.
  // `html` is in the list because a page is revised into the card it already holds with the same name,
  // and new words are the whole point of revising it again: a card that skips them keeps the old page
  // standing in for what the daemon no longer holds.
  const fields = ["title", "markdown", "details", "text", "question", "reply", "status", "mode", "modeAtRun", "path", "pathChosenBy", "paused", "html"];
  if (fields.some((field) => before[field] !== after[field])) return true;
  if (JSON.stringify(before.worktree ?? null) !== JSON.stringify(after.worktree ?? null)) return true;
  // A follow-up's answer settles into the turn it was asked with, so the thread changes without
  // gaining a turn: compare what each turn draws, not only how many there are.
  const was = before.turns || [];
  const now = after.turns || [];
  if (was.length !== now.length) return true;
  return now.some((turn, at) => {
    const old = was[at] || {};
    return (
      old.text !== turn.text ||
      old.status !== turn.status ||
      old.reply !== turn.reply ||
      JSON.stringify(old.images ?? null) !== JSON.stringify(turn.images ?? null) ||
      JSON.stringify(old.timeline ?? null) !== JSON.stringify(turn.timeline ?? null) ||
      (old.interim ?? []).join("\u0000") !== (turn.interim ?? []).join("\u0000")
    );
  });
}

/**
 * A card that changed says so. The ring is rate-limited because a progress card is re-broadcast
 * every few seconds; the header stamp is not, because it is cheap and has to be true.
 */
function markUpdated(entry) {
  const now = Date.now();
  // A delegate card rebuilds its markdown with the elapsed time, so every progress tick would
  // move this stamp and pin the rail age near zero. Its body already shows that time.
  if (!isDelegate(entry.data)) entry.updatedAt = now;
  const card = entry.card;
  // A card that is still new already wears the mark, so a ring on top of it says nothing.
  if (card.classList.contains("fresh")) return;
  if (entry.flashedAt && now - entry.flashedAt < 10000) return;
  entry.flashedAt = now;
  flashCard(card);
}

/**
 * What a card's body is built from. A quiet refresh that leaves all of this alone only has its
 * conversation repainted, so a note being answered does not lose the reader's selection ten times
 * a second.
 */
function bodySame(before, after) {
  if (JSON.stringify(before.worktree ?? null) !== JSON.stringify(after.worktree ?? null)) return false;
  return ["type", "markdown", "text", "path", "content", "line", "question", "status", "answer", "details"].every(
    (field) => before[field] === after[field],
  );
}

function applyMessage(data, quiet = false, refreshLinks = true) {
  const existing = byId.get(data.id);
  if (existing) {
    if (!replaying && !quiet) {
      // A card whose only news is that its clock stopped is repainted for its sub line, and nothing else on
      // it moved: a ring and a new stamp would say it changed, and it looks exactly as it did.
      const held = pausedOnly(existing.data, data);
      // An identical re-broadcast would only wipe a selection and reset a scrolled body.
      if (!held && !cardChanged(existing.data, data)) {
        // The paint is skipped, but the record still has to be current: what answers a card is not
        // drawn on it, and a stale copy would leave the composer's pickers showing an old model.
        existing.data = data;
        cardStickers.paint(existing.head);
        return;
      }
      if (!held) markUpdated(existing);
    }
    if (quiet && !replaying && bodySame(existing.data, data)) {
      existing.data = data;
      cardStickers.paint(existing.head);
      paintThread(existing, data);
      refreshXrefs();
      return;
    }
    paintCard(existing, data);
    refreshXrefs();
    return;
  }
  const entry = makeCard(data, quiet);
  // A card that arrives can be what another card's link was waiting for.
  if (refreshLinks) refreshXrefs();
  recomputePill();
  if (!sawFirstCard) {
    sawFirstCard = true;
    if (!replaying) fitAll();
  }
  // An off-screen arrival is announced by the new-card pill, and a question has its own
  // centring below, so no scroll into view is needed (and the viewport cannot scroll).
  // A question blocks the agent, so it lands under the eye and the keyboard. A replay brings
  // back cards the user already has, so it never pulls the view or steals the focus.
  // A question already on screen keeps the view: a second one must not pull it away. On the
  // narrow presentation an open card is on screen instead, so a second question never pulls
  // the reader out of the card being read; from the picker it lands as it always does.
  const onScreen = mobileOn()
    ? mobileId !== null
    : [...byId.values()].some(
        (record) => record !== entry && record.data.type === "question" && record.data.status === "open" && isVisible(record.card),
      );
  if (!replaying && !quiet && data.type === "question" && data.status === "open" && !onScreen && !typingSomewhere()) {
    // One frame later: fitContent grows the card in its own rAF, so centring now would measure
    // the default height and leave the lower options under the fold.
    requestAnimationFrame(() => centreQuestion(entry));
  }
}

function clearBoard() {
  cardStickers.dismiss();
  linkControls.closeFor();
  manualLinks = [];
  dictation.cancel();
  // The cards go with their chips, and a drawing left hanging off a detached chip would never hear the
  // pointer leave it: a removed element fires no `mouseleave`.
  hideFlowPeek();
  // Every field lives inside a card, so they go with the cards. A field's words are kept under its card
  // so a snapshot that rebuilds the board puts the same draft back.
  for (const inst of composers.values()) {
    parkDraft(inst);
    // A field inside a card goes with it, and its measure goes too: a rebuilt card makes its own. The
    // bottom bar's field stays where it is, so its measure stays with it.
    if (inst.entry) inst.growWatch?.disconnect();
  }
  composers.clear();
  activeComposer = null;
  for (const card of cards) card.remove();
  // A replay rebuilds every card, so the pins must let go of the ones going away.
  for (const record of byId.values()) {
    cancelAnimationFrame(record.scrollFrame);
    record.pinWatch?.disconnect();
  }
  cards.length = 0;
  byId.clear();
  selectedIds.clear();
  threadMeta.clear();
  scheduleArrows();
  // A replay rebuilds every card, so the observer must let go of the dead ones.
  seenObserver.disconnect();
  inView.clear();
  for (const timer of seenTimers.values()) clearTimeout(timer);
  seenTimers.clear();
  occupied.length = 0;
  freshCount = 0;
  clearRailCards();
  clearRailLog();
  applyClosed([]);
  paintPill();
  sawFirstCard = false;
  updateEmpty();
  scheduleMap();
}

/** Close a card here and on the server, so a refresh does not bring it back. */
function closeCard(entry) {
  dropCard(entry);
  void fetch(`/close?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: entry.id }),
  }).catch(() => {});
}

/**
 * Duplicate a card: the daemon makes the copy and broadcasts it, so this only asks and says where the
 * copy landed. A thread comes back as a new card of its own with a new id; the cards the original owns
 * stay bound to it, and the copy carries the conversation it was forked with.
 */
function canDuplicateCard(data) {
  return data?.type !== "sticky" || data.capabilities?.duplicate !== false;
}

async function duplicateCard(entry) {
  if (!canDuplicateCard(entry.data)) return;
  try {
    const response = await fetch(`/duplicate?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id }),
    });
    if (!response.ok) throw new Error(await response.text());
    const made = await response.json();
    footNote(`duplicated · ${made.card?.title || entry.id}`);
  } catch (error) {
    footNote(`could not duplicate the card: ${error.message || error}`, true);
  }
}

/** Remove a card from the board and let later cards fill the space it held. */
function dropCard(entry) {
  // The card takes its flow chip with it, and a removed chip fires no `mouseleave` to put the drawing
  // away, so it is put away here.
  hideFlowPeek();
  const record = byId.get(entry.id);
  if (!record) return;
  // Compared by id: a remote remove arrives as a bare { id } and would never match the entry. A card
  // with a field takes its words with it, so they are put aside under its id for a card put back later.
  const held = record.composer;
  if (held) {
    dictation.cancel(held);
    parkDraft(held);
    // A dropped card keeps no measure: the observer would hold the field it can no longer reach.
    held.growWatch?.disconnect();
    composers.delete(held.key);
    if (activeComposer === held) activeComposer = null;
  }
  linkControls.closeFor(record.id);
  cardStickers.dismissFor(record.head);
  record.card.remove();
  scheduleArrows();
  // A dropped card keeps no pin: the observer would otherwise hold the dead column in memory.
  cancelAnimationFrame(record.scrollFrame);
  record.pinWatch?.disconnect();
  forgetSeen(record.card);
  inView.delete(record.card);
  seenObserver.unobserve(record.card);
  const at = cards.indexOf(record.card);
  if (at >= 0) cards.splice(at, 1);
  byId.delete(record.id);
  // A closed card is a thread the board no longer draws, so it stops being a child its master waits on.
  threadMeta.delete(record.id);
  foldState.delete(record.id);
  // Links pointing at the card that just went have to stop looking live.
  refreshXrefs();
  dropRailCard(record.id);
  releaseSpot(record.card);
  recomputePill();
  updateEmpty();
  // A card that has left the board cannot be part of what a drag carries.
  paintSelection();
  paintFocus();
  scheduleMap();
  mobileCardDropped(record.id);
}

/** Free the rectangle a closed card was holding so later cards can fill the gap. */
function releaseSpot(card) {
  const rect = card.dataset.rect ? JSON.parse(card.dataset.rect) : null;
  if (!rect) return;
  const index = occupied.findIndex((candidate) => candidate.x === rect.x && candidate.y === rect.y);
  if (index >= 0) occupied.splice(index, 1);
}

/** Deliberate re-pack of everything, only ever triggered by the user. */
function tidy() {
  // Desktop-only: re-packing measures and writes saved rects, which the narrow presentation
  // never does. Nothing to re-pack into while the canvas is hidden.
  if (mobileOn()) return;
  occupied.length = 0;
  const ordered = [...cards].sort((a, b) => (a.dataset.kind === "html" ? -1 : 0) - (b.dataset.kind === "html" ? -1 : 0));
  let cursor = { x: 60, y: 60 };
  for (const card of ordered) {
    const rect = findFreeSpot(card.offsetWidth, card.offsetHeight, cursor);
    occupied.push(rect);
    card.style.left = `${rect.x}px`;
    card.style.top = `${rect.y}px`;
    card.dataset.rect = JSON.stringify(rect);
    const record = byId.get(card.dataset.id);
    if (record) void saveLayout(record.id, { ...rect, w: card.offsetWidth, h: card.offsetHeight });
  }
  fitAll();
}

/**
 * Re-cascade every thread from its root, as if the cards had just arrived. Roots are visited in
 * arrival order, so a thread nested inside another cascades from a root that already moved. The
 * human pressed a button that moves furniture, so a card is placed by position even where
 * something stands; two threads that then overlap are left for tidy to sort out.
 */
function stack() {
  // The narrow presentation hides every card but the open one: the hidden ones measure 0 and the
  // open one measures the screen, so cascading here would persist the presentation into the saved
  // rects the desktop later resumes. Desktop-only, like tidy.
  if (mobileOn()) return;
  for (const thread of new Set(cards.map((card) => card.dataset.threadRoot))) {
    if (!thread) continue;
    const root = byId.get(thread);
    // threadMates already answers in arrival order, which is the order the cascade climbs.
    const mates = threadMates(thread).map((card) => byId.get(card.dataset.id)).filter(Boolean);
    // A closed root hands the anchor to the earliest member still open, which stays where it is.
    const anchor = root || mates[0];
    if (!anchor || !anchor.card.dataset.rect) continue;
    const base = rectOf(anchor.card);
    // A card that names its own thread is root and member at once; as the anchor it stays put.
    const rest = mates.filter((member) => member !== anchor);
    // A column opens once, from the widest card of the column that finished, so its rows cannot
    // march right by a whole card each time.
    let column = 0;
    let right = base.x + base.w;
    let widest = right;
    for (const [index, member] of rest.entries()) {
      const at = Math.floor(index / THREAD_ROWS);
      if (at !== column) {
        column = at;
        right = widest;
      }
      const now = member.card.dataset.rect ? rectOf(member.card) : null;
      // A folded card measures as its header only; the stored height is the one to unfold into.
      const h = member.card.classList.contains("mini") && now ? now.h : member.card.offsetHeight;
      // A hidden card measures 0 and must never be written: only a measured size may move and save.
      const w = member.card.offsetWidth;
      if (!(w > 0) || !(h > 0)) continue;
      const rect = cascadeSpot(base, right, index + 1, w, h);
      widest = Math.max(widest, rect.x + rect.w);
      // Already where the cascade wants it: nothing to move and nothing to save.
      if (now && now.x === rect.x && now.y === rect.y && now.w === rect.w && now.h === rect.h) continue;
      placeCard(member, rect);
      // One request per moved card, no batch: the client keeps no queue of its own and the human
      // asked for one action, so there is nothing to merge a batch out of.
      void saveLayout(member.id, rect);
    }
    applyThreadOrder(thread);
  }
  fitAll();
}

function paintPill() {
  const pill = document.getElementById("newPill");
  if (!pill) return;
  pill.textContent = freshCount > 0 ? `${freshCount} new` : "";
  pill.style.display = freshCount > 0 ? "" : "none";
}

/** The count follows the observer, so a card the pill counts is a card whose mark still counts. */
function recomputePill() {
  freshCount = cards.filter((card) => card.classList.contains("fresh") && !inView.has(card)).length;
  paintPill();
}

function jumpToFresh() {
  const record = attentionCard();
  if (!record) return;
  // The narrow presentation opens the card itself; the zoom below is the desktop canvas's.
  if (!mobileOn()) view.k = Math.min(1.1, Math.max(view.k, 0.6));
  // A question takes the keyboard with it, the way it does when it arrives.
  if (questionWants(record.data)) centreQuestion(record);
  else centerOn(record);
  // One click clears one mark, so a second click moves on to the next card.
  clearFresh(record.card);
}

/**
 * What the pill leads to: an arrival the human has not looked at outranks a question that has
 * already waited out its mark, a question wins inside its group because it blocks the agent, and
 * the latest event beats the latest arrival.
 */
function attentionCard() {
  const entries = (list) => list.map((card) => byId.get(card.dataset.id)).filter(Boolean);
  // A fresh card is one the pill counts, so the same rule picks it here.
  const fresh = entries(cards.filter((card) => card.classList.contains("fresh") && !inView.has(card)));
  const pool = fresh.length
    ? fresh
    : entries(cards.filter((card) => !isVisible(card))).filter((entry) => questionWants(entry.data));
  // The change stamp is later than the arrival the card opened with, so it is the newer event.
  const stamp = (entry) => entry.updatedAt || new Date(entry.data.at || 0).getTime() || 0;
  const ranked = pool.sort(
    (a, b) => Number(questionWants(b.data)) - Number(questionWants(a.data)) || stamp(b) - stamp(a),
  );
  return ranked[0] || null;
}

function isVisible(card) {
  const x = parseFloat(card.style.left) * view.k + view.x;
  const y = parseFloat(card.style.top) * view.k + view.y;
  return x < viewport.clientWidth && x + card.offsetWidth * view.k > 0 && y < viewport.clientHeight && y + card.offsetHeight * view.k > 0;
}

/**
 * Bring the focused control into view, moving the view as little as it can. A control already
 * fully on screen is left alone, so tabbing through a card never drags the canvas out from under
 * the reader, and a card taller than the screen shows the field the focus is on, not its top.
 */
function reveal(node) {
  // The narrow presentation shows one card at the size of the screen: the desktop view behind it
  // is hidden and must not move under a focus the reader can already see.
  if (mobileOn()) return;
  // A control touched to the header or the composer edge reads as cramped, so it keeps a margin.
  const margin = 12;
  const box = uiRect(node);
  const area = uiRect(viewport);
  const right = box.right - area.right;
  const bottom = box.bottom - area.bottom;
  if (box.left >= area.left + margin && box.top >= area.top + margin && right <= -margin && bottom <= -margin) return;
  if (box.left < area.left + margin) view.x += area.left + margin - box.left;
  else if (right > -margin) view.x -= right + margin;
  if (box.top < area.top + margin) view.y += area.top + margin - box.top;
  else if (bottom > -margin) view.y -= bottom + margin;
  applyView();
}

function updateEmpty() {
  if (emptyHint) emptyHint.hidden = !boardReady || cards.length > 0;
  if (boardLoading) boardLoading.hidden = boardReady || cards.length > 0;
}

// ---------- mobile picker: the decisions -----------------------------------
/**
 * The mobile picker's decisions, and none of its paint: which cards belong to one thread
 * group, which card stands for a group with no thread card of its own, the short words a tile
 * carries, and the next card in a group. Every function here takes what it needs as an argument
 * and touches no page, so `test/mobile-picker.test.ts` loads this block whole and drives it
 * directly. It must therefore keep calling nothing of the board's while it is being defined.
 *
 * Ownership follows the wire: a thread card (`sticky`) is its own group; anything else belongs
 * to `ownerThread`, then `threadRoot`, then `answersWith.thread` — the same walk `windowOf`
 * reads. `parentThread` is lineage (where a child came from), never ownership, so it groups
 * nothing: a child thread is a group of its own, which is how the rail's lineage list is told
 * apart from the card that answers for it. A card nothing owns is the unattached `Board`
 * group, and it comes last however early it arrived.
 */

/** The group key for cards no thread claims. */
const MOBILE_BOARD_GROUP = "__board__";
/** The tile's words stop here, so a tile is three lines of one sentence at most. */
const MOBILE_SNIPPET_MAX = 140;

/** The thread a card belongs to. `sticky` decides for itself; the wire decides for the rest. */
function mobileOwnerOf(id, type, data) {
  if (type === "sticky") return id;
  const owner = data?.ownerThread || data?.threadRoot || data?.answersWith?.thread || "";
  return owner && owner !== id ? owner : "";
}

/** Plain words from one wire field, collapsed to one lane and cut to the tile's share. */
function mobileLane(words) {
  const flat = String(words ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= MOBILE_SNIPPET_MAX) return flat;
  return `${flat.slice(0, MOBILE_SNIPPET_MAX - 1).trimEnd()}…`;
}

/** The short words a tile carries for its card: the newest words the card already says. */
function mobileSnippet(data) {
  const d = data || {};
  if (d.type === "sticky") {
    const turns = Array.isArray(d.turns) ? d.turns : [];
    const last = turns[turns.length - 1];
    return mobileLane(last?.reply || last?.text || d.reply || d.text) || "thread";
  }
  if (d.type === "question") {
    const asked = Array.isArray(d.questions) ? d.questions : [];
    return mobileLane(asked[0]?.question || d.text || d.question) || "question";
  }
  if (d.type === "html") {
    return mobileLane(String(d.html ?? "").replace(/<[^>]*>/g, " ")) || mobileLane(d.title) || "html page";
  }
  // A note: its first worded line, without the marks that say it is a heading or a quote.
  const line = String(d.markdown ?? "")
    .split("\n")
    .map((part) => part.trim().replace(/^[#>\-+*]\s*/, "").trim())
    .find((part) => part);
  return mobileLane(line) || "note";
}

/**
 * Groups for the picker: `entries` in cards-array order (arrival order, stable across ordinary
 * repaints), and `exists` naming whether a group key names a card on the board. The grid never
 * re-ranks for the card being read: groups stand in
 * arrival order with the unattached board group last, so a rebuild cannot promote a tapped group
 * or lift an unowned Board above the conversation, and the kept scroll stays where it was.
 * Inside a group the surface comes first: the
 * key itself when it names a card (a thread, or the note cards cascade under), otherwise for
 * a thread with no card of its own the first card answering for it, the way `cardOfThread`
 * reads it — so a hidden thread still stands somewhere.
 */
function mobileGroups(entries, exists) {
  const order = new Map();
  entries.forEach((entry, at) => order.set(entry.id, at));
  const byKey = new Map();
  for (const entry of entries) {
    const key = mobileOwnerOf(entry.id, entry.type, entry.data) || MOBILE_BOARD_GROUP;
    let group = byKey.get(key);
    if (!group) {
      group = { key, cards: [] };
      byKey.set(key, group);
    }
    group.cards.push(entry);
  }
  // The card a group heads stands at the head of its own group: a note cards cascade under
  // names itself there even when nothing owns it, so it leaves the unattached group. Only an
  // unattached head is pulled across: a head another thread owns stays where its owner puts
  // it, and the group below reads under its own first card instead.
  const boardGroup = byKey.get(MOBILE_BOARD_GROUP);
  if (boardGroup) {
    for (const group of byKey.values()) {
      if (group === boardGroup || !exists(group.key)) continue;
      const at = boardGroup.cards.findIndex((entry) => entry.id === group.key);
      if (at < 0) continue;
      const [head] = boardGroup.cards.splice(at, 1);
      group.cards.unshift(head);
    }
  }
  const groups = [...byKey.values()]
    .filter((group) => group.cards.length)
    .map((group) => {
    const board = group.key === MOBILE_BOARD_GROUP;
    // The key itself stands for the group only when it is one of its cards (a thread, or an
    // unattached cascade head pulled above): a head another thread owns is not here, so the
    // surface is a card of this group — the first answering for the key when the key names
    // nothing, the first card as it stands otherwise.
    const surface = board
      ? ""
      : group.cards.some((entry) => entry.id === group.key)
        ? group.key
        : (group.cards.find((entry) => entry.data?.answersWith?.thread === group.key)?.id ??
          group.cards[0]?.id ??
          "");
    const cards = surface && surface !== group.cards[0]?.id
      ? [group.cards.find((entry) => entry.id === surface), ...group.cards.filter((entry) => entry.id !== surface)]
      : group.cards;
    const surfaceEntry = cards.find((entry) => entry.id === surface);
    const label = board
      ? "Board"
      : (surfaceEntry?.title || (surfaceEntry?.type === "sticky" ? "new thread" : "card"));
    return {
      key: group.key,
      board,
      surface,
      label,
      cards: cards.map((entry) => entry.id),
      firstAt: Math.min(...group.cards.map((entry) => order.get(entry.id))),
    };
  });
  groups.sort((a, b) => {
    if (a.board !== b.board) return a.board ? 1 : -1;
    return a.firstAt - b.firstAt;
  });
  return groups.map(({ firstAt, ...rest }) => rest);
}

/**
 * The next card in a group, or the one before it: neighbours are read from the group as it
 * stands, so ordinary repaints never shift the ends and there is no wrap and no hop between
 * groups. An end, or a card not in the group, answers `null`.
 */
function mobileStep(group, currentId, delta) {
  if (!group?.cards?.length) return null;
  const at = group.cards.indexOf(currentId);
  if (at < 0) return null;
  return group.cards[at + delta] ?? null;
}

/**
 * A tile's status: the one state word the card already owns (`railState`), read through the
 * state the caller hands in so the tile and the rail row cannot disagree.
 */
function mobileStatus(entry, stateOf) {
  const { text, wants } = stateOf(entry);
  const dot = text === "sent" ? "running" : text === "answered" ? "idle" : "";
  return { text: dot ? "" : text, wants, dot, tooltip: dot ? text : "" };
}

/** The decisions block, handed to the test as one core, the way the explorer's is. */
const mobileCore = {
  ownerOf: mobileOwnerOf,
  snippet: mobileSnippet,
  groups: mobileGroups,
  step: mobileStep,
  status: mobileStatus,
  BOARD_GROUP: MOBILE_BOARD_GROUP,
};
// ---------- mobile picker: the decisions end -------------------------------

// ---------- mobile picker ---------------------------------------------------
/**
 * At a narrow width the board is a picker: tiles grouped by thread, one tap opening the card
 * the board already drew, at the size of the screen in front of the reader.
 *
 * Nothing here re-draws a card: an open card is the DOM `makeCard` built — frames and fields
 * included — kept in `#world` and restyled to the viewport by CSS alone, so an html card keeps
 * its frame rather than loading its page again. Desktop geometry, `view.k/x/y` and saved rects
 * are left untouched: no `placeCard`, no `saveLayout`, no `fitAll` here, and the pan, zoom and
 * drag paths steady the view rather than move it while the picker is up. Only the explicit
 * path — `centerOn`, and what calls it (links, the pill, a new thread, the ask pill) — opens
 * a card on mobile; boot auto-fit frames and opens nothing, the way it always did.
 */
const mobileMql = window.matchMedia("(max-width: 720px)");
/** Whether the narrow presentation is up. Every mobile touch reads this and nothing else. */
const mobileOn = () => mobileMql.matches;
/** The card that is open in the narrow presentation; `null` reads the picker. */
let mobileId = null;
/** The card "All cards" highlights: the last one opened, kept while the picker reads. */
let lastMobileId = null;
/** The picker's own scroll, saved as a card opens and put back as it closes. */
let pickerScroll = 0;
/** One tile per card, keyed by card id, updated in place as cards repaint. */
const mobileTiles = new Map();

/**
 * The widest the screen in front of the reader may be: the visual viewport, so a keyboard caps
 * the open card rather than covering it. Published for the mobile CSS alone.
 */
const setMobileViewport = () => {
  const height = Math.round(uiPx(window.visualViewport?.height ?? window.innerHeight));
  document.documentElement.style.setProperty("--mvh", `${height}px`);
};
window.visualViewport?.addEventListener("resize", setMobileViewport);
window.addEventListener("resize", setMobileViewport);
setMobileViewport();

/** Cards in board order, as the decisions read them: arrival order, never repaint order. */
function mobileEntries() {
  const entries = [];
  for (const cardEl of cards) {
    const entry = byId.get(cardEl.dataset.id);
    if (!entry) continue;
    entries.push({ id: entry.id, type: entry.data.type, title: entry.titleEl.textContent, data: entry.data });
  }
  return entries;
}

/** Groups for the picker now: arrival order, the unattached last, never re-ranked. */
function mobileGroupsNow() {
  return mobileCore.groups(mobileEntries(), (key) => byId.has(key));
}

const mobileGroupsEl = document.getElementById("mobileGroups");
const mobileScrollEl = document.getElementById("mobileScroll");
const mobilePickerEl = document.getElementById("mobilePicker");
const mobileBarEl = document.getElementById("mobileBar");
const mobileBackEl = document.getElementById("mobileBack");
const mobilePrevEl = document.getElementById("mobilePrev");
const mobileNextEl = document.getElementById("mobileNext");
const mobilePosEl = document.getElementById("mobilePos");

/** What one tile says for its card: the words the card already painted, written as text. */
function paintMobileTile(held, entry) {
  const title = entry.titleEl.textContent;
  if (held.title.textContent !== title) held.title.textContent = title;
  const preview = mobileCore.snippet(entry.data);
  if (held.preview.textContent !== preview) held.preview.textContent = preview;
  paintMobileTileStatus(held, entry);
}

/**
 * Status only, for the per-second tick: the title and preview come from a repaint and must not be
 * rewritten (or regrouped) every second while a card streams or settles. The state word itself
 * ages, so it is re-read and written only when it changed.
 */
function paintMobileTileStatus(held, entry) {
  const { text, wants, dot, tooltip } = mobileCore.status(entry, railState);
  if ((held.status.dataset.state || "") !== dot) {
    if (dot) held.status.dataset.state = dot;
    else delete held.status.dataset.state;
    held.status.classList.toggle("studio-status-dot", Boolean(dot));
    held.status.title = tooltip;
  }
  if (held.status.textContent !== text) held.status.textContent = text;
  held.node.classList.toggle("wants", wants);
}

/** One tile for a card, built into the groups on the full pass and patched in place after. */
function mobileTileFor(entry) {
  const node = el("button", "mobile-tile");
  node.type = "button";
  const title = el("span", "mobile-title");
  const preview = el("span", "mobile-preview");
  const status = el("span", "mobile-status");
  node.append(title, preview, status);
  node.addEventListener("click", () => openMobileCard(entry.id));
  const held = { node, title, preview, status };
  mobileTiles.set(entry.id, held);
  return held;
}

/** Rebuild the groups from the cards on the board, keeping the scroll where it was. */
function renderMobilePicker() {
  if (!mobileOn()) return;
  const top = mobileScrollEl.scrollTop;
  mobileTiles.clear();
  const groups = mobileGroupsNow();
  const sections = groups.map((group) => {
    const section = el("section", "mobile-group");
    section.dataset.key = group.key;
    const head = el("p", "mobile-group-head");
    const name = el("span", "mobile-group-name");
    name.textContent = group.label;
    const count = el("span", "mobile-group-count");
    count.textContent = String(group.cards.length);
    head.append(name, count);
    const grid = el("div", "mobile-tiles");
    for (const id of group.cards) {
      const entry = byId.get(id);
      if (!entry) continue;
      const held = mobileTileFor(entry);
      paintMobileTile(held, entry);
      grid.appendChild(held.node);
    }
    section.append(head, grid);
    return section;
  });
  if (!sections.length) {
    const empty = el("p", "mobile-empty");
    empty.textContent = "no cards yet — press + for a thread, card, or command, or t for a thread";
    sections.push(empty);
  }
  mobileGroupsEl.replaceChildren(...sections);
  updateMobileCurrent();
  // A structural change rebuilds the groups while a card stands open: the bar's place and ends
  // follow the group as it stands, the way opening the card reads them — from the groups just
  // built, not a second rebuild.
  syncMobileBar(groups.find((group) => group.cards.includes(mobileId)) ?? null);
  mobileScrollEl.scrollTop = top;
}

/** A repaint refreshes its tile in place; a card the grid has never seen rebuilds the groups. */
function syncMobileTile(entry) {
  if (!mobileOn() || !entry) return;
  // A snapshot replay paints every card before reconcileMobile runs once at the end: syncing the
  // picker per card would rebuild (or at least re-read) all groups N times over the same cards.
  if (replaying) return;
  const held = mobileTiles.get(entry.id);
  if (!held) {
    renderMobilePicker();
    return;
  }
  paintMobileTile(held, entry);
  // A repaint can rename the group or move the card into another one (an owner or a title lands
  // on the stream like any other change): the heads follow in place, and only a card that changed
  // groups rebuilds, keeping the scroll where it was.
  const group = mobileGroupsNow().find((one) => one.cards.includes(entry.id));
  const section = held.node.closest("section");
  if (!group || !section) {
    renderMobilePicker();
    return;
  }
  if (section.dataset.key !== group.key) {
    renderMobilePicker();
    return;
  }
  const name = section.querySelector(".mobile-group-name");
  if (name && name.textContent !== group.label) name.textContent = group.label;
  const count = section.querySelector(".mobile-group-count");
  const total = String(group.cards.length);
  if (count && count.textContent !== total) count.textContent = total;
  // A live rename of the open card's own group renames the bar too, from the group already read
  // here rather than rebuilding the groups again inside syncMobileBar.
  if (group.cards.includes(mobileId)) syncMobileBar(group);
}

/** The last opened card wears the picker ring, so "All cards" lands where the reader left. */
function updateMobileCurrent() {
  for (const [id, held] of mobileTiles) {
    held.node.setAttribute("aria-current", id === lastMobileId ? "true" : "false");
  }
}

/**
 * Open the card the board already drew, at the screen in front of the reader. The choice that
 * opened it (a tap, a link, the pill, `t`) has already picked it; this only shows it, and the
 * picker's scroll is saved first so they can be put back. Returns whether the card opened.
 */
function openMobileCard(id) {
  if (!mobileOn()) return false;
  const entry = byId.get(id);
  if (!entry) return false;
  if (mobileId !== id) dictation.cancel();
  if (!mobileId) pickerScroll = mobileScrollEl.scrollTop;
  mobileId = id;
  lastMobileId = id;
  for (const cardEl of cards) cardEl.classList.toggle("mobile-open", cardEl.dataset.id === id);
  document.body.classList.add("mobile-open");
  mobilePickerEl.classList.remove("on");
  mobileBarEl.classList.add("on");
  // The picker ring follows the last opened card, so "All cards" lands where the reader left.
  updateMobileCurrent();
  selectCard(entry.card);
  flashCard(entry.card);
  // A question reached by tile or step is read through the keyboard like one landed on the
  // board: ringChoice gives the first choice the highlight (and takes the keyboard to the list
  // and scrolls it into view) only when no choice is ringed yet.
  if (questionWants(entry.data)) ringChoice(entry);
  syncMobileBar();
  return true;
}

/**
 * "All cards": back to the grid, at the scroll it had, with the last card marked. A card
 * opened from elsewhere (a link, the pill) may sit away from the kept scroll, so it is come
 * to the short way rather than leaving the ring off screen.
 */
function backMobile() {
  if (!mobileId) return;
  dictation.cancel();
  mobileId = null;
  document.body.classList.remove("mobile-open");
  for (const cardEl of cards) cardEl.classList.remove("mobile-open");
  mobileBarEl.classList.remove("on");
  mobilePickerEl.classList.add("on");
  // "All cards" gives up the card being read, the way Escape gives up the selection: the footer
  // and the dimming follow the grid rather than the card left behind.
  selectCard(null);
  clearSelection();
  mobileScrollEl.scrollTop = pickerScroll;
  updateMobileCurrent();
  const held = mobileTiles.get(lastMobileId);
  if (held) {
    const grid = uiRect(mobileScrollEl);
    const box = uiRect(held.node);
    if (box.bottom < grid.top || box.top > grid.bottom) {
      held.node.scrollIntoView({ block: "nearest" });
    }
    // The keyboard goes back where the reader was, without moving the grid again.
    held.node.focus({ preventScroll: true });
  }
}

/** The next card in this group, or the one before it. No wrap, no hop between groups. */
function stepMobile(delta) {
  if (!mobileId) return;
  const group = mobileGroupsNow().find((held) => held.cards.includes(mobileId));
  const next = mobileCore.step(group ?? null, mobileId, delta);
  if (next) openMobileCard(next);
}

/** The bar reads like the groups do: group name and place, ends disabled. */
function syncMobileBar(group) {
  if (!mobileId) return;
  // A caller that just built the groups hands the open card's group in (or null when there is
  // none), so the bar does not rebuild them again; a caller with none asks for them now.
  const held = group === undefined ? mobileGroupsNow().find((one) => one.cards.includes(mobileId)) : group;
  if (!held || !held.cards.includes(mobileId)) return;
  const at = held.cards.indexOf(mobileId);
  mobilePosEl.textContent = `${held.label} · ${at + 1}/${held.cards.length}`;
  mobilePrevEl.disabled = at <= 0;
  mobileNextEl.disabled = at >= held.cards.length - 1;
}

mobileBackEl.addEventListener("click", backMobile);
mobilePrevEl.addEventListener("click", () => stepMobile(-1));
mobileNextEl.addEventListener("click", () => stepMobile(1));

/**
 * A snapshot rebuilds the cards, so the open card is looked for again: the same id opens its
 * new DOM, and a card that is no longer here leaves the reader at the grid. An ordinary
 * repaint never comes through here — the card stays open and its tile is patched instead.
 */
function reconcileMobile() {
  if (!mobileOn()) return;
  // The picker already stands open: the visible scroll is the reader's place, so the rebuild
  // keeps it (renderMobilePicker restores it) instead of jumping to the scroll saved when a
  // card was last opened. An open card that left still returns to that saved scroll.
  const pickerVisible = !mobileId && mobilePickerEl.classList.contains("on");
  if (mobileId && !byId.has(mobileId)) {
    mobileId = null;
    document.body.classList.remove("mobile-open");
    for (const cardEl of cards) cardEl.classList.remove("mobile-open");
    mobileBarEl.classList.remove("on");
    mobilePickerEl.classList.add("on");
  } else if (mobileId) {
    for (const cardEl of cards) cardEl.classList.toggle("mobile-open", cardEl.dataset.id === mobileId);
    // A snapshot rebuilds the DOM: the open card is the card being read again, so the footer and
    // the dimming agree with the reader.
    const entry = byId.get(mobileId);
    if (entry) selectCard(entry.card);
    mobilePickerEl.classList.remove("on");
    mobileBarEl.classList.add("on");
  } else {
    mobilePickerEl.classList.add("on");
    mobileBarEl.classList.remove("on");
  }
  renderMobilePicker();
  if (!mobileId && !pickerVisible) mobileScrollEl.scrollTop = pickerScroll;
}

/**
 * A closed card leaves the groups; the open one leaving sends the reader back to the grid at
 * the kept scroll. Called where the card leaves the board, so a close elsewhere lands here too.
 */
function mobileCardDropped(id) {
  if (!mobileOn()) return;
  if (mobileId === id) {
    mobileId = null;
    document.body.classList.remove("mobile-open");
    mobileBarEl.classList.remove("on");
    mobilePickerEl.classList.add("on");
    mobileScrollEl.scrollTop = pickerScroll;
  }
  renderMobilePicker();
}

/**
 * A width that crosses the breakpoint keeps what it had: an open card stays open at the new
 * width, the grid stays the grid, both ways across. Off the narrow width the mobile classes
 * go and the desktop view — never moved — is what was there.
 */
function mobileBreakpoint() {
  // A card that left while wide leaves no reader behind, either way across the breakpoint.
  if (mobileId && !byId.has(mobileId)) mobileId = null;
  if (!mobileOn()) {
    document.body.classList.remove("mobile-open");
    mobilePickerEl.classList.remove("on");
    mobileBarEl.classList.remove("on");
    // A tab that started narrow never framed the desktop view: frame it now that there is one.
    // The snapshot holds its first framing until this crossing, so it is not lost on the way.
    if (!framedView) {
      framedView = true;
      if (cards.length) fitAll();
    }
    return;
  }
  if (mobileId) {
    for (const cardEl of cards) cardEl.classList.toggle("mobile-open", cardEl.dataset.id === mobileId);
    mobilePickerEl.classList.remove("on");
    mobileBarEl.classList.add("on");
  } else {
    mobilePickerEl.classList.add("on");
    mobileBarEl.classList.remove("on");
  }
  renderMobilePicker();
}
mobileMql.addEventListener("change", () => {
  linkControls.closeFor();
  dictation.cancel();
  // The mobile layout has a different text width. Remember fresh heights on return to the board.
  for (const { thread } of byId.values()) {
    thread.classList.remove("defer-turn-layout");
    deferOldTurns(thread);
  }
  mobileBreakpoint();
});

// A narrow tab starts at the picker, never inside a card.
if (mobileOn()) mobileBreakpoint();


// ---------- view ---------------------------------------------------------
/**
 * Ctrl (or Cmd) plus wheel zooms around the pointer. Otherwise the selection decides what the
 * wheel moves: with a card selected the wheel scrolls that card, wherever the pointer happens to
 * be, and with nothing selected it pans the board. Panning moves nothing on the board, so a stray
 * scroll still cannot rearrange it.
 */
/** Tell the server where a card sits, so placement survives a refresh. */
function saveLayout(cardId, rect, mini, pinned) {
  const body = { cardId, rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h } };
  // Only sent when it is asked for, so an ordinary move never clears a folded card or a pin.
  if (typeof mini === "boolean") body.mini = mini;
  if (typeof pinned === "boolean") body.pinned = pinned;
  return fetch(`/layout?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
}

/**
 * Folding keeps the card's real height on the server, so restoring it puts the card back
 * exactly as it was. Only the header stays on the canvas.
 */
function setMini(card, mini) {
  if (mini && !mobileOn()) {
    const inst = byId.get(card.dataset.id)?.composer;
    if (inst) dictation.cancel(inst);
  }
  card.classList.toggle("mini", mini);
  if (!mini) {
    const entry = byId.get(card.dataset.id);
    if (entry) deferOldTurns(entry.thread);
  }
  card.dataset.mini = mini ? "1" : "0";
  const button = card.querySelector(".min");
  if (button) {
    button.textContent = mini ? "▸" : "▾";
    button.title = mini ? "restore this card" : "minimize this card";
    // The glyph says nothing out loud, so the spoken name follows the tooltip.
    button.setAttribute("aria-label", button.title);
  }
  // A folded card is as tall as its header, and the minimap draws the size the eye sees.
  scheduleMap();
}

/**
 * A pin is the human's: the card stays when the board has to make room for a new one, and no thread may
 * close it. Nothing here decides that — it says which state the card is in, for the eye at the head.
 */
function setPinned(card, pinned) {
  card.classList.toggle("pinned", pinned);
  const button = card.querySelector(".pin");
  if (!button) return;
  button.classList.toggle("on", pinned);
  button.title = pinned ? "unpin this card" : "pin this card";
  // The glyph says nothing out loud, so the spoken name follows the tooltip.
  button.setAttribute("aria-label", button.title);
}

/** Flip a card's pin: the board shows it at once and the board's own repaint is what confirms it. */
function togglePin(entry) {
  // Only a plain card carries `pinned` back on every repaint and through a reload. A thread is sent
  // without it, so a pin there would be forgotten by the next turn: no button, and no key either.
  if (entry.data.type === "sticky") return;
  const pinned = !entry.card.classList.contains("pinned");
  setPinned(entry.card, pinned);
  const rect = JSON.parse(entry.card.dataset.rect || "{}");
  void saveLayout(entry.id, rect, undefined, pinned);
}

/**
 * How tall the field in a card may be dragged, from the height the card has: the head, the field's own
 * rows and a little of the conversation always stay, so the field's drag corner never leaves the card.
 */
function capField(card, height) {
  const room = Math.max(52, Math.min(340, Math.round(height) - 200));
  card.style.setProperty("--field-max", `${room}px`);
}

/** Move a card locally and take the space it now holds into account. */
function placeCard(record, rect) {
  const card = record.card;
  card.style.left = `${rect.x}px`;
  card.style.top = `${rect.y}px`;
  if (rect.w && card.style.width !== `${rect.w}px`) {
    record.thread.classList.remove("defer-turn-layout");
    card.style.width = `${rect.w}px`;
  }
  deferOldTurns(record.thread);
  if (rect.h) card.style.height = `${rect.h}px`;
  if (rect.h) capField(card, rect.h);
  const old = card.dataset.rect ? JSON.parse(card.dataset.rect) : null;
  if (old) {
    const at = occupied.findIndex((spot) => spot.x === old.x && spot.y === old.y);
    if (at >= 0) occupied.splice(at, 1);
  }
  card.dataset.rect = JSON.stringify(rect);
  occupied.push(rect);
  scheduleMap();
  scheduleArrows();
}

/** Save a note the user changed: a ticked box, or text typed in the editor. */
async function saveNote(entry, markdown) {
  entry.data = { ...entry.data, markdown };
  paintCard(entry, entry.data);
  try {
    await fetch(`/edit?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, markdown }),
    });
  } catch {
    // A failed save leaves the text on screen; the next reload shows the server's copy.
  }
}

/**
 * The name a download is saved under, as the daemon wrote it into the answer's own header. Falls back to a
 * plain name, because a name that cannot be read is worth less than a file that arrives.
 */
function downloadName(response) {
  const said = response.headers.get("content-disposition") || "";
  const named = /filename="([^"]+)"/.exec(said);
  return named ? named[1] : "note.pdf";
}

function saveDownload(url, name = "") {
  const link = el("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Returns the object URL for the caller to release after handing the download to the browser. */
function saveBlob(name, blob) {
  const url = URL.createObjectURL(blob);
  saveDownload(url, name);
  return url;
}

/**
 * The note as two files the browser takes. The daemon answers with the pdf itself, and the tab already
 * holds the card's own markdown, so the second file is built here from the same words the pdf was laid out
 * from and named with the same name save one extension. Both are handed to the browser's own download:
 * the folder is whichever that browser saves to, the receipt is its download list, and nothing on this
 * machine is written or opened by the board.
 */
async function downloadCard(entry) {
  // Drawing a note's pictures runs a browser per picture, so a press takes a moment: the arrow says so and
  // stops taking presses until the answer is back, because a second press would start the work again.
  const button = entry.head.querySelector(".download-note");
  if (button?.disabled) return;
  if (button) {
    button.disabled = true;
    button.classList.add("busy");
  }
  try {
    const response = await fetch(`/card/pdf?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id }),
    });
    if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
    const pdfName = downloadName(response);
    const mdName = pdfName.replace(/\.pdf$/i, ".md");
    // Both files are ready before either is pressed, so a pdf that fails leaves no lone markdown behind.
    const files = [
      { name: mdName, blob: new Blob([entry.data.markdown ?? ""], { type: "text/markdown;charset=utf-8" }) },
      { name: pdfName, blob: await response.blob() },
    ];
    const urls = files.map((file) => saveBlob(file.name, file.blob));
    // The bytes are the browser's from here, so the objects behind the links have nothing left to hold.
    setTimeout(() => urls.forEach((url) => URL.revokeObjectURL(url)), 60_000);
    footNote(`md and pdf saved by the browser · ${mdName} · ${pdfName}`);
  } catch (error) {
    footNote(`could not download the note: ${error.message || error}`, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("busy");
    }
  }
}

/** Give a card the name the human typed, and keep it on screen while the daemon agrees. */
async function renameCard(entry, title) {
  entry.data = { ...entry.data, title };
  paintCard(entry, entry.data);
  try {
    await fetch(`/rename?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: entry.id, title }),
    });
  } catch {
    // A failed rename keeps the new name on screen; the next reload shows the daemon's copy.
  }
}

/** The note body becomes a textarea holding its own markdown: no rich text, no surprises. */
function startEditing(entry) {
  if (entry.data.type !== "note") return;
  entry.editing = true;
  const pencil = entry.head.querySelector(".edit");
  if (pencil) pencil.title = "save and close";
  // Read the card's height before the body is swapped. A textarea carries no height of its own, so
  // an auto-sized card would shrink to its minimum the moment the note became an editor, and the
  // editor would open as a slit where the note used to be.
  const readingHeight = entry.card.offsetHeight;
  const area = el("textarea", "note-edit");
  area.value = entry.data.markdown || "";
  area.spellcheck = false;
  entry.body.replaceChildren(area);
  if (!entry.card.style.height) {
    const headHeight = entry.head.offsetHeight;
    area.style.minHeight = `${Math.max(200, readingHeight - headHeight - 2)}px`;
  }
  area.focus();
  const finish = (commit) => {
    if (!entry.editing) return;
    entry.editing = false;
    entry.finishEdit = null;
    if (pencil) pencil.title = "edit this note";
    const value = area.value;
    if (commit && value !== entry.data.markdown) void saveNote(entry, value);
    else paintCard(entry, entry.data);
  };
  entry.finishEdit = finish;
  area.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // The editor takes Escape first: cancelling an edit must not give up the selection, and so
      // must not put a reply away either.
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      finish(true);
    }
  });
  area.addEventListener("blur", () => finish(true));
}

/**
 * A press that lands on the name soon after the last one is a double click. The card drags from
 * the same press, so this is counted here rather than left to the browser's own event, which a
 * prevented pointer down can swallow.
 */
let lastTitlePress = { at: 0, node: null };
function doubledOnTitle(node) {
  const now = Date.now();
  const again = lastTitlePress.node === node && now - lastTitlePress.at < 400;
  lastTitlePress = again ? { at: 0, node: null } : { at: now, node };
  return again;
}

/**
 * The name becomes a field holding itself. Enter or a click elsewhere keeps what was typed,
 * Escape drops it, and an empty name is no name at all, so the card keeps the one it had.
 */
function startRenaming(entry) {
  if (entry.renaming || entry.editing) return;
  const titleEl = entry.titleEl;
  const current = titleEl.textContent.trim();
  // Measured before the span is hidden, and wide enough for a name longer than the one there.
  const width = Math.max(120, Math.min(420, titleEl.offsetWidth + 80));
  entry.renaming = true;
  const field = el("input", "title-edit");
  field.type = "text";
  field.value = current;
  field.spellcheck = false;
  field.style.width = `${width}px`;
  titleEl.after(field);
  // Hidden rather than emptied: the rail row and a repaint both read this span.
  titleEl.style.display = "none";
  field.focus();
  field.select();
  const finish = (commit) => {
    if (!entry.renaming) return;
    entry.renaming = false;
    const wanted = field.value.trim();
    field.remove();
    titleEl.style.display = "";
    if (commit && wanted && wanted !== current) void renameCard(entry, wanted);
    else paintCard(entry, entry.data);
  };
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    }
    if (event.key === "Escape") {
      // The board gives up its selection on Escape too, and a dropped name should not cost it.
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  });
  field.addEventListener("blur", () => finish(true));
}

/** Ring a card once, through the same class a reference jump uses. */
function flashCard(card) {
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 1400);
}

/** Centre the view on a card and ring it, so a reference lands where it points. */
function centerOn(record) {
  // On the narrow presentation the explicit path opens the card; the desktop view is never moved.
  if (mobileOn()) {
    openMobileCard(record.id);
    return;
  }
  const card = record.card;
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  const x = parseFloat(card.style.left) + card.offsetWidth / 2;
  const y = parseFloat(card.style.top) + card.offsetHeight / 2;
  const fits = Math.min(width / (card.offsetWidth + 80), height / (card.offsetHeight + 80));
  view.k = Math.min(view.k, Math.max(0.3, fits));
  view.x = width / 2 - x * view.k;
  view.y = height / 2 - y * view.k;
  applyView();
  flashCard(card);
  selectCard(card);
}

/** Centre a question and put the keyboard on its choices, so the number keys are one press away. */
function centreQuestion(record) {
  // On the narrow presentation the card opens in place and the choices take the keyboard.
  if (mobileOn()) {
    // openMobileCard rings the first choice when none is ringed — that already took the keyboard
    // to the list and scrolled it into view, so marking again would only repeat it. A ring the
    // keyboard placed elsewhere still resets to the first choice here.
    const hadRing = questionOptions(record).some((button) => button.classList.contains("hl"));
    openMobileCard(record.id);
    if (hadRing) markChoice(record, 0);
    return;
  }
  // The rule jumpToFresh uses: never arrive so far out that the ring and the text stop reading.
  view.k = Math.min(1.1, Math.max(view.k, 0.6));
  centerOn(record);
  // The list holds the focus rather than a button or a tab: space on a button presses it, and the ring
  // on the first choice says where the keyboard is. preventScroll: centring already moved the canvas,
  // and a second jump would fight it.
  markChoice(record, 0);
}

/** The part of a question the keyboard is answering: the open tab of a card of questions, or its body. */
function visibleQuestion(record) {
  return record.body.querySelector(".q-panel:not([hidden])") || record.body;
}

/** The choices the keyboard may land on, in the order they are drawn. */
function questionOptions(record) {
  return [...visibleQuestion(record).querySelectorAll(".q-options .q-opt")].filter((button) => !button.disabled);
}

/**
 * Where the keyboard is among the choices. The list holds the focus and one choice wears the ring, so a
 * space cannot press a button by accident and a clear outline still says which choice enter will send.
 */
function markChoice(record, at) {
  const options = questionOptions(record);
  options.forEach((button, index) => button.classList.toggle("hl", index === at));
  const list = visibleQuestion(record).querySelector(".q-options");
  if (list) {
    // The ring is drawn on the choice and named on the list, so a reader walking with the arrows hears
    // which choice it sits on. A list with nothing left to walk names nothing.
    if (options[at]) list.setAttribute("aria-activedescendant", options[at].id);
    else list.removeAttribute("aria-activedescendant");
    list.focus({ preventScroll: true });
  }
  options[at]?.scrollIntoView({ block: "nearest" });
}

/**
 * Make sure a choice wears the ring, without moving one the keyboard has already placed. Space is the only
 * key that needs the ring to be there already — the arrows and the digits put it there themselves — so the
 * press that reads a question places it, as the card landing on the board does.
 */
function ringChoice(record) {
  const options = questionOptions(record);
  if (!options.length) return;
  if (options.some((button) => button.classList.contains("hl"))) return;
  markChoice(record, 0);
}

/** Up and down walk the choices of the open question, wrapping at both ends. */
function stepChoice(record, step) {
  const options = questionOptions(record);
  if (!options.length) return false;
  pauseQuestion(record);
  const at = options.findIndex((button) => button.classList.contains("hl"));
  const next = at < 0 ? (step > 0 ? 0 : options.length - 1) : (at + step + options.length) % options.length;
  markChoice(record, next);
  return true;
}

/** Space takes the choice the ring is on: it picks it, or on a question of boxes ticks and unticks it. */
function pickChoice(record) {
  const options = questionOptions(record);
  const at = options.findIndex((button) => button.classList.contains("hl"));
  if (at < 0) return false;
  pauseQuestion(record);
  // The choice carries its own click handler, so this reuses the whole pick path and its marks.
  options[at].click();
  return true;
}

/** Left and right walk the questions of a card that asks several, as the tab row does. */
function stepQuestionTab(record, step) {
  const tabs = [...record.body.querySelectorAll(".q-tab")];
  if (tabs.length < 2) return false;
  pauseQuestion(record);
  const at = tabs.findIndex((tab) => tab.classList.contains("on"));
  tabs[(at + step + tabs.length) % tabs.length].click();
  markChoice(record, 0);
  return true;
}

/**
 * Enter sends the open question: one answer where it asks one, or every tab at once where it asks
 * several. A tab still waiting for an answer is where the keyboard goes instead of a half-filled send.
 */
function sendFocusedQuestion(record) {
  const tabbed = record.body.querySelector(".q-send");
  if (tabbed) {
    pauseQuestion(record);
    const tabs = [...record.body.querySelectorAll(".q-tab")];
    const waiting = tabs.findIndex((tab) => !tab.classList.contains("done"));
    if (waiting > -1 && tabbed.disabled) {
      tabs[waiting].click();
      markChoice(record, 0);
      return true;
    }
    tabbed.click();
    return true;
  }
  const send = record.body.querySelector(".q-free .q-opt");
  if (!send) return false;
  // A card that says what is missing answers the key as truly as one that sends, so it spends the clock.
  pauseQuestion(record);
  if (send.disabled) {
    footNote("pick an option first: enter sends the pick");
    return true;
  }
  send.click();
  return true;
}

/** True while the keystroke belongs to a field the user is typing in. */
function typingSomewhere() {
  const active = document.activeElement;
  return Boolean(active && active.closest("input, textarea"));
}

/**
 * The question a number key answers: the active one, and only while it is on screen and open. A
 * folded or scrolled-away question is one the user cannot see, so a digit must not answer it.
 */
function openQuestion() {
  const marked = document.querySelector(".card.active");
  const record = marked ? byId.get(marked.dataset.id) : null;
  if (!record || !questionWants(record.data)) return null;
  // The narrow presentation hides the desktop geometry: the open card is the visible question.
  if (mobileOn()) return record.id === mobileId ? record : null;
  if (record.card.classList.contains("mini") || !isVisible(record.card)) return null;
  return record;
}

/**
 * Where a cross-reference can land right now: what each card carries as its key, and its name.
 * A card that was closed takes both with it, so a link to it is dead and has to look it.
 */
function linkTargets() {
  const keys = new Set();
  for (const record of byId.values()) {
    if (record.data.key) keys.add(String(record.data.key).toLowerCase());
    const title = record.titleEl.textContent.trim().toLowerCase();
    if (title) keys.add(title);
  }
  return keys;
}

/** Mark every link nothing on the board answers, so a closed card is not a silent click. */
function refreshXrefs() {
  const keys = linkTargets();
  for (const record of byId.values()) {
    // The whole card, not only its body: a thread's replies are drawn in `entry.thread` beside it,
    // and a markdown note's links are in the body. A link may be in either.
    for (const link of record.card.querySelectorAll(".xref")) {
      const key = String(link.dataset.key ?? "");
      paintXref(link, key, keys.has(key.toLowerCase()));
    }
  }
}

/**
 * Draw one link's standing against the workspaces that are known. A key carrying a `/` is a link to
 * another board only when some board answers to the part before the slash, so a link to a card of this
 * board — or to one that has gone — still reads dead. A link to another board is answered there, and
 * this board cannot say whether the card is still on it, so it is neither marked dead nor promised. A
 * link that names this board is different: if the card is not here, it reads dead.
 */
function paintXref(link, key, known) {
  const other = known ? null : otherBoardKey(key);
  const found = other ? findCachedWorkspace(other.board) : null;
  const aboard = Boolean(found && !found.ambiguous);
  const current = aboard && found.id === workspace;
  if (found?.ambiguous) {
    link.classList.toggle("stale", false);
    link.setAttribute("href", "#");
    link.removeAttribute("target");
    link.removeAttribute("rel");
    link.title = `more than one workspace is called “${other.board}”: use its id`;
    return;
  }
  if (aboard && !current) {
    link.setAttribute("href", `/w/${found.id}?jump=${encodeURIComponent(other.key)}`);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
  } else {
    link.setAttribute("href", "#");
    link.removeAttribute("target");
    link.removeAttribute("rel");
  }
  link.classList.toggle("stale", !known && (!aboard || current));
  link.title = known
    ? `jump to ${key}`
    : current
      ? `${key} is not on this board: that card was closed or never written`
      : aboard
        ? `open ${other.key} on the board of ${other.board}`
        : `${key} is not on this board: that card was closed or never written`;
}

/**
 * A link that names its board: `[[workspace/key]]`, where the workspace is a board's name, its folder or
 * its id. Every other link is a key on this board, which is asked first. The longest known workspace
 * prefix wins, so a folder path with slashes in it is addressed whole.
 */
function otherBoardKey(key) {
  const text = String(key).trim();
  const lower = text.toLowerCase();
  let best = "";
  for (const label of namedWorkspaces) {
    if (!label || lower.length <= label.length) continue;
    if (!lower.startsWith(`${label}/`)) continue;
    if (label.length > best.length) best = label;
  }
  if (!best) return null;
  const board = text.slice(0, best.length).trim();
  const rest = text.slice(best.length + 1).trim();
  return board && rest ? { board, key: rest } : null;
}

/** The workspaces the daemon knows, read once: a board page is not the crossroads, so it has no list. */
let knownWorkspaces = null;
/** The workspaces themselves, once the read landed. */
let knownWorkspaceList = [];
/** What a workspace may be named by: its id, its name, its folder, all lowercased. */
let namedWorkspaces = new Set();
function loadWorkspaces(refresh = false) {
  if (refresh) knownWorkspaces = null;
  knownWorkspaces ??= fetch("/workspaces?view=links", { cache: "no-store" })
    .then(async (response) => {
      await checkResponse(response);
      const payload = await response.json();
      if (!Array.isArray(payload?.workspaces)) throw new Error("the workspaces were not a list");
      return payload;
    })
    .then((payload) => {
      const list = payload.workspaces;
      knownWorkspaceList = list;
      namedWorkspaces = new Set(
        list.flatMap((one) =>
          [one.id, one.name, one.folder].map((value) => String(value ?? "").toLowerCase()).filter(Boolean),
        ),
      );
      // Links were drawn before the workspaces were known, and one naming a board read dead until now.
      refreshXrefs();
      return list;
    })
    // A refused read is not a list: the next click asks again, so one refused read takes no later ones.
    .catch(() => {
      knownWorkspaces = null;
      knownWorkspaceList = [];
      namedWorkspaces = new Set();
      throw new Error("the workspaces could not be read");
    });
  // A refused read leaves nobody waiting on it, and the click that asked for it has already gone.
  knownWorkspaces.catch(() => {});
  return knownWorkspaces;
}
/**
 * The one workspace a name points at, with exact ids before names and folders: two boards may share a
 * name, but an id points at one.
 */
function findWorkspaceIn(list, name) {
  const wanted = String(name).toLowerCase();
  const byId = list.filter((one) => String(one.id ?? "").toLowerCase() === wanted);
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) return { ambiguous: true, matches: byId };
  const byName = list.filter((one) =>
    [one.name, one.folder].some((value) => String(value ?? "").toLowerCase() === wanted),
  );
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) return { ambiguous: true, matches: byName };
  return null;
}

/** The workspace a link's board part names, among the ones already known. */
function findCachedWorkspace(board) {
  return findWorkspaceIn(knownWorkspaceList, board);
}

/**
 * The workspace a board part names. A name the cached list misses is read once more, so a workspace
 * opened after this page loaded is not invisible to it.
 */
async function workspaceNamed(name) {
  let found = findWorkspaceIn(await loadWorkspaces(), name);
  if (!found) found = findWorkspaceIn(await loadWorkspaces(true), name);
  return found;
}

/**
 * Follow a link that carries its board. The card is read where it lives, so that board's page opens in a
 * tab of its own, centred on the card: the reader keeps the board they were on.
 */
async function jumpToOtherBoard(board, key) {
  const found = await workspaceNamed(board);
  if (!found) {
    footNote(`no workspace called “${board}” here`, true);
    return true;
  }
  if (found.ambiguous) {
    footNote(`more than one workspace is called “${board}”: use its id`, true);
    return true;
  }
  // A link may name the board the reader is already on, and then the card is simply here.
  if (found.id === workspace) {
    if (jumpToKeyLocal(key)) return true;
    footNote(`“${key}” is not on this board`, true);
    return true;
  }
  const url = `/w/${found.id}?jump=${encodeURIComponent(key)}`;
  // A link of its own, followed as one: no popup return to misread, and this tab is never taken.
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener";
  anchor.hidden = true;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  footNote(`opened “${key}” on the board of ${found.name}`);
  return true;
}

/**
 * Follow a [[key]] reference: by key first, then by card title on this board, then on the board the link
 * names. Answers whether the click went somewhere, so a dead link can say so.
 */
async function jumpToKey(key) {
  if (jumpToKeyLocal(key)) return true;
  let other = otherBoardKey(key);
  if (!other) {
    await loadWorkspaces();
    other = otherBoardKey(key);
  }
  return other ? jumpToOtherBoard(other.board, other.key) : false;
}

/** The card of this board a key or a title names, centred, if the board holds one. */
function jumpToKeyLocal(key) {
  const wanted = String(key).toLowerCase();
  for (const record of byId.values()) {
    if (record.data.key && record.data.key.toLowerCase() === wanted) {
      centerOn(record);
      return true;
    }
  }
  for (const record of byId.values()) {
    const title = record.titleEl.textContent.trim().toLowerCase();
    if (title && title === wanted) {
      centerOn(record);
      return true;
    }
  }
  return false;
}

viewport.addEventListener("click", (event) => {
  const tick = event.target.closest(".tick");
  if (tick) {
    const card = tick.closest(".card");
    const record = card ? byId.get(card.dataset.id) : null;
    const offset = Number(tick.dataset.offset);
    const source = record?.data.markdown;
    if (record?.data.type === "note" && source && Number.isInteger(offset) && /^\[[ xX]\]$/.test(source.slice(offset - 1, offset + 2))) {
      void saveNote(record, source.slice(0, offset) + (source[offset] === " " ? "x" : " ") + source.slice(offset + 1));
    }
    return;
  }
  const fileLink = event.target.closest(".file-link");
  if (fileLink) {
    event.preventDefault();
    const path = fileLink.dataset.path;
    if (path) void revealFileInDrawer(path);
    return;
  }
  const link = event.target.closest(".xref");
  if (!link) return;
  // A cross-board link carries its own address now, so the browser goes there itself on a new tab.
  if (link.getAttribute("href") && link.getAttribute("href") !== "#") return;
  event.preventDefault();
  const key = String(link.dataset.key ?? "");
  // A link whose card was closed points at nothing, and a click that does nothing reads as a broken
  // board. Say which card is missing instead.
  void jumpToKey(key)
    .then((visited) => {
      if (!visited) footNote(`${key} is not on this board: that card was closed or never written`);
    })
    .catch(() => footNote("the workspaces could not be read", true));
});

/** Convert wheel deltas from pixels, lines or viewport pages. */
const wheelPixels = (event, delta, canvasHeight) =>
  delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (canvasHeight ?? viewport.clientHeight) : 1);

/**
 * The open editor under the pointer, if any. It is a textarea with its own overflow, so a wheel
 * over it scrolls the text you are writing. Only an editor counts here: any card with comments
 * has a scrollable body too, and taking the wheel for whichever card the pointer crossed would
 * pin the board to it, selected or not.
 */
function editorAt(target) {
  const area = target instanceof Element ? target.closest("textarea") : null;
  return area && area.scrollHeight - area.clientHeight > 1 ? area : null;
}

viewport.addEventListener("wheel", (event) => {
  if (!event.ctrlKey && !event.metaKey) {
    // One target per wheel: whatever scrolls under the pointer first, because that is what the
    // reader is looking at; otherwise the selection decides, so a board you are reading a card on
    // keeps still while you scroll that card, and a board with nothing selected pans.
    const selected = document.querySelector(".card.active");
    const step = wheelPixels(event, event.deltaY) || wheelPixels(event, event.deltaX);
    // The card's own column is the holder that scrolls: it is the one box that overflows, so the
    // wheel turns it while it has anything left, and the board pans only once it is spent.
    const holders = selected ? [selected.querySelector(".card-scroll")] : [];
    const overflows = (box) => Boolean(box) && box.scrollHeight - box.clientHeight > 1;
    const moves = (box) =>
      overflows(box) && (step < 0 ? box.scrollTop > 1 : box.scrollHeight - box.clientHeight - box.scrollTop > 1);
    // The direction only picks which holder inside the card takes the wheel. A card that holds anything
    // which overflows keeps the wheel even at its end, as it always did, so only a card with nothing to
    // scroll lets the turn through to the board.
    const scroller = editorAt(event.target) ?? holders.find(moves) ?? holders.find(overflows);
    if (scroller) {
      event.preventDefault();
      scroller.scrollTop += step;
      return;
    }
    // At a narrow width the open card shows the screen, not the canvas: the wheel already
    // scrolled its column, and at its end it stays there rather than panning a view that
    // nobody sees. The fold the desktop resumes with is never moved.
    if (mobileOn()) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    view.x -= event.deltaMode === 0 ? uiPx(event.deltaX) : wheelPixels(event, event.deltaX);
    view.y -= event.deltaMode === 0 ? uiPx(event.deltaY) : wheelPixels(event, event.deltaY);
    applyViewSoon();
    return;
  }
  // Ctrl (or command) plus wheel zooms, so at a narrow width there is no canvas zoom to take.
  if (mobileOn()) {
    event.preventDefault();
    return;
  }
  event.preventDefault();
  const canvas = wheelCanvas();
  const k = Math.min(4, Math.max(0.25, view.k * Math.exp(-wheelPixels(event, event.deltaY, canvas.height) * 0.0015)));
  const px = uiPx(event.clientX) - canvas.rect.left;
  const py = uiPx(event.clientY) - canvas.rect.top;
  view.x = px - (px - view.x) * (k / view.k);
  view.y = py - (py - view.y) * (k / view.k);
  view.k = k;
  applyViewSoon();
}, { passive: false });

/** True once the middle drag that just ended actually moved, read by the `auxclick` below. */
let middleDragMoved = () => false;

/**
 * Panning is one gesture wherever it starts: the canvas moves under the pointer and the release
 * ends it, wherever the pointer happens to be by then. Both the background drag and the middle
 * button come through here, so they cannot drift apart.
 */
function beginPan(event) {
  viewport.classList.add("dragging");
  let lastX = event.clientX;
  let lastY = event.clientY;
  let moved = false;
  // Movement is applied as it happens rather than from the press, so a zoom or a fit in the
  // middle of a drag is not undone by the next inch of the pointer.
  const move = (ev) => {
    // A release the page never heard about would otherwise leave the board sliding on hover.
    if (!ev.buttons) return up();
    if (Math.abs(ev.clientX - lastX) + Math.abs(ev.clientY - lastY) > 2) moved = true;
    view.x += uiPx(ev.clientX - lastX);
    view.y += uiPx(ev.clientY - lastY);
    lastX = ev.clientX;
    lastY = ev.clientY;
    applyView();
  };
  const up = () => {
    viewport.classList.remove("dragging");
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
  };
  // A middle click that never travelled is a click, and a middle click on a link opens it. Only
  // the drag is swallowed.
  if (event.button === 1) middleDragMoved = () => moved;
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}

// The left button pans the background. Over a card it belongs to the card, which drags, resizes
// and selects with it, so this gesture never starts there. Ctrl (or command) is the reading
// modifier: under it neither that drag nor this pan starts, so the press belongs to the text.
// The resize grip, the rail grip, the minimap and the middle button keep their own gestures.
viewport.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
  if (event.target.closest(".card")) return;
  // Shift over the background draws the selection rectangle instead of moving the board, so it
  // branches before the pan and before the plain click that gives up the reading position.
  if (event.shiftKey) {
    beginMarquee(event);
    return;
  }
  selectCard(null);
  clearSelection();
  beginPan(event);
});

/** The board point under a pointer event: the view is a pan and a zoom over one plane. */
function boardPoint(event) {
  const box = uiRect(viewport);
  return { x: (uiPx(event.clientX) - box.left - view.x) / view.k, y: (uiPx(event.clientY) - box.top - view.y) / view.k };
}

/**
 * Shift on the background marks every card the rectangle touches, adding to what was marked at the
 * press so a second rectangle widens the selection. The rectangle is a child of the world, so it
 * lives in board units and grows with the cards under any zoom; a press that travels nowhere is a
 * plain click on the background and gives the selection up instead.
 */
function beginMarquee(event) {
  event.preventDefault();
  const from = boardPoint(event);
  const base = [...selectedIds];
  let box = null;
  const move = (ev) => {
    // A release the page never heard about would otherwise leave the rectangle on the board.
    if (!ev.buttons) return up();
    const to = boardPoint(ev);
    const left = Math.min(from.x, to.x);
    const top = Math.min(from.y, to.y);
    const right = Math.max(from.x, to.x);
    const bottom = Math.max(from.y, to.y);
    if (!box) {
      // A few pixels of travel is a click with a shaky hand, not a rectangle.
      if (right - left < 4 / view.k && bottom - top < 4 / view.k) return;
      box = el("div", "marquee");
      world.appendChild(box);
    }
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${right - left}px`;
    box.style.height = `${bottom - top}px`;
    // Live, because the rectangle answers what a drag would carry.
    selectedIds.clear();
    for (const id of base) selectedIds.add(id);
    for (const card of cards) {
      const rect = card.dataset.rect ? JSON.parse(card.dataset.rect) : null;
      if (!rect) continue;
      if (rect.x < right && rect.x + rect.w > left && rect.y < bottom && rect.y + rect.h > top) {
        selectedIds.add(card.dataset.id);
      }
    }
    paintSelection();
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
    if (box) box.remove();
    else clearSelection();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}

/**
 * The reading modifier is held on the body, so the cursor says text while ctrl (or command) is
 * down. It is watched on the window, since the key is usually pressed with the pointer already
 * resting on a card, and the release is taken from a blur too: a window that loses focus never
 * hears the keyup, and the board would keep the reading cursor for good.
 */
const heldModifier = (on) => document.body.classList.toggle("text-select", on);
addEventListener("keydown", (event) => {
  if (event.key === "Control" || event.key === "Meta") heldModifier(true);
});
addEventListener("keyup", (event) => {
  if (event.key === "Control" || event.key === "Meta") heldModifier(false);
});
addEventListener("blur", () => heldModifier(false));

// The middle button is the workspace grab, so it works over anything the canvas holds: a card, the
// rail, the composer. The one exception is a detail panel, which is a dialog rather than part
// of the surface and reads better when a stray middle drag does not slide the board behind it.
document.addEventListener("pointerdown", (event) => {
  if (event.button !== 1 || !(event.target instanceof Element)) return;
  if (event.target.closest(".sheet")) return;
  // The picker and its bar are not the canvas either.
  if (event.target.closest("#mobilePicker, #mobileBar")) return;
  // Chromium opens its autoscroll compass on a middle press and would keep the pointer for it.
  event.preventDefault();
  beginPan(event);
});
document.addEventListener("auxclick", (event) => {
  if (event.button !== 1 || !middleDragMoved()) return;
  event.preventDefault();
  middleDragMoved = () => false;
});

/**
 * Every card's outer edges in board units, or null on an empty board. One place measures the
 * board's extent, so a fit and the minimap cannot disagree about where it ends.
 */
function boardBounds() {
  if (!cards.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const card of cards) {
    const x = parseFloat(card.style.left);
    const y = parseFloat(card.style.top);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + card.offsetWidth);
    maxY = Math.max(maxY, y + card.offsetHeight);
  }
  return { minX, minY, maxX, maxY };
}

function fitAll() {
  // The narrow presentation shows the picker or one card, never the canvas, so framing the
  // board here would only sort the hidden view the desktop later resumes. Desktop frames only.
  if (mobileOn()) return;
  const bounds = boardBounds();
  if (!bounds) return;
  const { minX, minY, maxX, maxY } = bounds;
  const pad = 40;
  const k = Math.min(
    (viewport.clientWidth - pad * 2) / (maxX - minX),
    (viewport.clientHeight - pad * 2) / (maxY - minY),
    1.15,
  );
  view.k = Math.max(0.3, k);
  view.x = (viewport.clientWidth - (maxX - minX) * view.k) / 2 - minX * view.k;
  view.y = (viewport.clientHeight - (maxY - minY) * view.k) / 2 - minY * view.k;
  applyView();
}

/**
 * `100%` is real size without losing your place, so the zoom pivots on a card that is really on
 * the board: the active one, or else the one nearest the middle of the screen. Its position on
 * screen stays put, which is what keeps 100% from landing on empty canvas. An empty board only
 * changes the zoom, because there is nothing to hold still.
 */
function resetZoom() {
  // Desktop-only: the narrow presentation has no canvas zoom to return to.
  if (mobileOn()) return;
  if (!cards.length) {
    view.k = 1;
    applyView();
    return;
  }
  // A board that is entirely off screen is framed first: 100% of empty canvas is still empty.
  if (!cards.some(isVisible)) fitAll();
  const mid = viewportCenter();
  const away = (card) => {
    const x = parseFloat(card.style.left) + card.offsetWidth / 2 - mid.x;
    const y = parseFloat(card.style.top) + card.offsetHeight / 2 - mid.y;
    return x * x + y * y;
  };
  const pivot =
    document.querySelector(".card.active") || cards.reduce((best, card) => (away(best) <= away(card) ? best : card));
  const px = parseFloat(pivot.style.left) + pivot.offsetWidth / 2;
  const py = parseFloat(pivot.style.top) + pivot.offsetHeight / 2;
  // Where the pivot sits on screen right now, which is where 100% has to leave it.
  const sx = px * view.k + view.x;
  const sy = py * view.k + view.y;
  view.k = 1;
  view.x = sx - px;
  view.y = sy - py;
  applyView();
}

// ---------- minimap ------------------------------------------------------
// The board at a glance: every card as a rectangle in its kind's colour, the window you are
// looking at drawn over them, and the rest dimmed. It draws what this page already holds, so
// nothing about it reaches the daemon.
const MAP_W = 208;
const MAP_H = 140;
const MAP_PAD = 8;
/** Every card as a rectangle in its kind's colour. The code purple has no approved role, so it
 * stands as the literal it always was — recorded, not remapped. A question card is the
 * needs-answer kind, so its square is that role; a generic chart series is not (see
 * seriesColours). */
function mapColours(scope) {
  return {
    note: scope.paint(["--muted", "--studio-color-text-muted"], "#7d8590"),
    code: "#d2a8ff",
    sticky: scope.paint(["--studio-color-warning", "--amber"], "#d29922"),
    question: scope.paint(["--studio-color-needs-human", "--pink"], "#db61a2"),
  };
}
const mapCanvas = document.getElementById("minimap");
const mapCtx = mapCanvas.getContext("2d");
let mapOn = true;
let mapQueued = false;
/** The projection the last paint used, so a press lands where the eye saw the picture. */
let mapShown = null;

/** Board units to map pixels: one scale for both axes, letterboxed in the frame. */
function mapProjection(bounds) {
  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const s = Math.min((MAP_W - MAP_PAD * 2) / bw, (MAP_H - MAP_PAD * 2) / bh);
  return { s, ox: (MAP_W - bw * s) / 2 - bounds.minX * s, oy: (MAP_H - bh * s) / 2 - bounds.minY * s };
}

/** What the canvas is showing right now, in board units. */
const windowBounds = () => ({
  minX: -view.x / view.k,
  minY: -view.y / view.k,
  maxX: (viewport.clientWidth - view.x) / view.k,
  maxY: (viewport.clientHeight - view.y) / view.k,
});

function paintMap() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(MAP_W * dpr);
  const h = Math.round(MAP_H * dpr);
  if (mapCanvas.width !== w || mapCanvas.height !== h) {
    mapCanvas.width = w;
    mapCanvas.height = h;
  }
  mapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  mapCtx.clearRect(0, 0, MAP_W, MAP_H);
  const screen = windowBounds();
  // An empty board still has a window, so the map shows where you are with nothing on it.
  const p = mapProjection(boardBounds() ?? screen);
  mapShown = p;
  // The map is page furniture, so it reads its colours off its own canvas, once per paint:
  // one scope, one computed style, however many cards the paint then draws.
  const scope = tokensFor(mapCanvas);
  const colours = mapColours(scope);
  const accent = scope.paint(["--studio-color-accent", "--accent"], "#58a6ff");
  for (const card of cards) {
    const colour = colours[dotKind(card.dataset.kind)];
    const x = p.ox + parseFloat(card.style.left) * p.s;
    const y = p.oy + parseFloat(card.style.top) * p.s;
    const w = Math.max(2, card.offsetWidth * p.s);
    const h = Math.max(2, card.offsetHeight * p.s);
    // Filled so a small card still reads, outlined so two of them never merge into one shape.
    mapCtx.globalAlpha = 0.5;
    mapCtx.fillStyle = colour;
    mapCtx.fillRect(x, y, w, h);
    mapCtx.globalAlpha = 0.85;
    mapCtx.strokeStyle = colour;
    mapCtx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.max(0, Math.round(w) - 1), Math.max(0, Math.round(h) - 1));
  }
  mapCtx.globalAlpha = 1;
  // The card being read keeps its accent ring here too, so the map says where the reading is.
  const active = document.querySelector(".card.active");
  if (active && active.style.left) {
    mapCtx.strokeStyle = accent;
    mapCtx.strokeRect(
      Math.round(p.ox + parseFloat(active.style.left) * p.s) - 0.5,
      Math.round(p.oy + parseFloat(active.style.top) * p.s) - 0.5,
      Math.max(2, Math.round(active.offsetWidth * p.s)) + 1,
      Math.max(2, Math.round(active.offsetHeight * p.s)) + 1,
    );
  }
  // The window, clipped to the frame: a window wider than the board covers the whole map.
  const left = Math.max(0, Math.min(MAP_W, p.ox + screen.minX * p.s));
  const top = Math.max(0, Math.min(MAP_H, p.oy + screen.minY * p.s));
  const right = Math.max(0, Math.min(MAP_W, p.ox + screen.maxX * p.s));
  const bottom = Math.max(0, Math.min(MAP_H, p.oy + screen.maxY * p.s));
  // The window is tinted from the inside rather than the board dimmed from the outside: the map has
  // no panel behind it, and a scrim over everything else would put the dark box back.
  mapCtx.fillStyle = rgbaOf(accent, 0.14, "rgba(88, 166, 255, 0.14)");
  mapCtx.fillRect(left, top, right - left, bottom - top);
  mapCtx.strokeStyle = accent;
  mapCtx.strokeRect(Math.round(left) + 0.5, Math.round(top) + 0.5, right - left, bottom - top);
}

/** One paint per frame at most, and none while the map is hidden. */
function scheduleMap() {
  if (!mapOn || mapQueued) return;
  mapQueued = true;
  requestAnimationFrame(() => {
    mapQueued = false;
    if (mapOn) paintMap();
  });
}

/** The board point under a point on the map, read from the picture that is on screen. */
const mapToBoard = (local) =>
  mapShown ? { x: (local.x - mapShown.ox) / mapShown.s, y: (local.y - mapShown.oy) / mapShown.s } : null;

/** Put a board point in the middle of the screen; applyView tells the map to follow. */
function centreAt(point) {
  view.x = viewport.clientWidth / 2 - point.x * view.k;
  view.y = viewport.clientHeight / 2 - point.y * view.k;
  applyView();
}

/** The card under a point on the map; the last drawn wins, so the one on top is the one hit. */
function mapCardAt(local) {
  for (let index = cards.length - 1; index >= 0; index -= 1) {
    const card = cards[index];
    const x = mapShown.ox + parseFloat(card.style.left) * mapShown.s;
    const y = mapShown.oy + parseFloat(card.style.top) * mapShown.s;
    if (
      local.x >= x &&
      local.x <= x + Math.max(2, card.offsetWidth * mapShown.s) &&
      local.y >= y &&
      local.y <= y + Math.max(2, card.offsetHeight * mapShown.s)
    ) {
      return card;
    }
  }
  return null;
}

// The map is a handle on the board: a press puts the window over that point, a drag keeps it under
// the pointer, and a press on a card goes to that card the way a rail row or a link does.
mapCanvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !mapShown) return;
  event.preventDefault();
  const box = uiRect(mapCanvas);
  const from = { x: uiPx(event.clientX) - box.left, y: uiPx(event.clientY) - box.top };
  const hit = mapCardAt(from);
  const record = hit ? byId.get(hit.dataset.id) : null;
  if (record) centerOn(record);
  else centreAt(mapToBoard(from));
  mapCanvas.setPointerCapture(event.pointerId);
  let dragging = false;
  const move = (ev) => {
    const at = { x: uiPx(ev.clientX) - box.left, y: uiPx(ev.clientY) - box.top };
    // A press that barely moved is the click above; past that the window follows the pointer.
    if (!dragging && Math.abs(at.x - from.x) + Math.abs(at.y - from.y) < 3) return;
    dragging = true;
    centreAt(mapToBoard(at));
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
});

/**
 * The switches the page answers for rather than the daemon: a leaf that carries no route to write holds no
 * value a board could keep, so the page says what it is doing and takes the press. The overview map is the
 * only one.
 *
 * `leaf` is the row drawn for it while the settings panel is open, so the two never disagree about what
 * the map is doing.
 */
const OWN_SWITCHES = {
  overviewMap: { state: () => mapOn, set: (on) => setMap(on), leaf: null },
};

/** The map changed, so the row drawn for it says so — unless the panel is closed and no row is drawn. */
function paintMapBtn() {
  OWN_SWITCHES.overviewMap.leaf?.set();
}

/**
 * The map is a session's choice: it starts on at every load, and the Canvas setting can hide it
 * until the next one.
 */
function setMap(on) {
  mapOn = on;
  document.body.classList.toggle("map-on", on);
  paintMapBtn();
  if (on) scheduleMap();
}

// No row is drawn yet, so there is nothing to paint; the panel reads `mapOn` when it draws one.
document.body.classList.toggle("map-on", mapOn);
// The window rect is measured against the canvas, so the map follows the box it is drawn in:
// a resized window and a rail that opens, closes or is dragged all land here.
new ResizeObserver(() => scheduleMap()).observe(viewport);

document.getElementById("fit").addEventListener("click", () => {
  closeHeaderMenus();
  fitAll();
});
document.getElementById("tidy").addEventListener("click", () => {
  closeHeaderMenus();
  tidy();
});
document.getElementById("stack").addEventListener("click", () => {
  closeHeaderMenus();
  stack();
});
// The thread order is the human's furniture too: the button says what the board does now, and
// its title says what a click will do.
const orderBtn = document.getElementById("threadOrder");
function paintOrderBtn() {
  orderBtn.textContent = newestFirst ? "newest" : "oldest";
  orderBtn.setAttribute("aria-pressed", newestFirst ? "true" : "false");
  orderBtn.title = newestFirst
    ? "newest card in a thread sits on top — click to put the oldest on top"
    : "oldest card in a thread sits on top — click to put the newest on top";
}
function flipOrder() {
  newestFirst = !newestFirst;
  try {
    localStorage.setItem(ORDER_KEY, newestFirst ? "newest" : "oldest");
  } catch {}
  paintOrderBtn();
  applyAllThreadOrder();
}
paintOrderBtn();
orderBtn.addEventListener("click", flipOrder);
// Another tab flipping the order repaints this one, so the two agree without a reload.
window.addEventListener("storage", (event) => {
  if (event.key !== ORDER_KEY) return;
  newestFirst = event.newValue !== "oldest";
  paintOrderBtn();
  applyAllThreadOrder();
});
document.getElementById("newPill").addEventListener("click", jumpToFresh);
resetBtn.addEventListener("click", resetZoom);

// ---------- activity rail ------------------------------------------------
const railBody = document.getElementById("railBody");
const actEls = new Map();
/** A thought with no patch for this long is stalled, and its row says so with the clock. */
const THOUGHT_STALL_MS = 3000;

// ---------- the left drawers ---------------------------------------------
// Four drawers share the rail's column: the workspace's files, activity (threads and cards),
// source control, and search. One is open at a time, and the width and remembered open choice carry over.
const DRAWER_NAMES = { files: "drawerFiles", activity: "drawerActivity", source: "drawerSource", search: "drawerSearch" };
const drawerState = explorerCore.drawers();
// The plugin drawers off the other three edges: one strip per edge, one pane open per strip. The
// strips are separate from the left column because the left column is the rail's (files, activity,
// source control), and a column or a strip is not part of it.
const DOCK_NAMES = { bottom: "pluginDockBottom", top: "pluginDockTop", right: "drawersRight" };
const dockState = { bottom: "", top: "", right: "" };

/** Paint which dock pane is up, and say so on the doors. */
function paintDocks() {
  for (const [side, id] of Object.entries(DOCK_NAMES)) {
    const dock = document.getElementById(id);
    // The strip rolls by its class the terminal drawer's way, and a shut strip keeps the last pane on:
    // the slide carries that pane with it the way the terminal carries its screen, instead of the pane
    // vanishing first and an empty background doing the travelling.
    dock.classList.toggle("dock-on", dockState[side] !== "");
    if (dockState[side] !== "") {
      for (const pane of dock.querySelectorAll(".plugin-pane")) pane.classList.toggle("on", dockState[side] === `plugin:${pane.id.slice("drawerPlugin-".length)}`);
    }
  }
  for (const [key, door] of Object.entries(pluginDrawerDoors)) {
    // A left door belongs to the left column, not to these strips: `paintDrawers` speaks for it.
    if (!(door.dataset.side in DOCK_NAMES)) continue;
    door.setAttribute("aria-expanded", dockState[door.dataset.side] === key ? "true" : "false");
  }
}

/** Roll every dock down; a side rolls only that one. */
function closeDocks(side) {
  if (side) dockState[side] = "";
  else for (const key of Object.keys(dockState)) dockState[key] = "";
  paintDocks();
}

/** Whether any dock strip is up. It stands in the escape order where the left column stands: a strip
 * leaves board above it to read and to press, so it does not hold the letters the way the terminal strip
 * does. Its own letter rolls it down again. */
function dockOpen() {
  return Boolean(dockState.bottom || dockState.top || dockState.right);
}
/** The doors in the header for plugins whose panel lives in this column, by drawer name. */
const pluginDrawerDoors = {};
// The header doors, read before anything paints them.
const filesBtn = document.getElementById("filesBtn");
const activityBtn = document.getElementById("activityBtn");
const sourceBtn = document.getElementById("sourceBtn");
const searchBtn = document.getElementById("searchBtn");
const openPanelName = document.getElementById("openPanelName");

// The rail is the user's furniture: its width survives a reload, and so does whether a drawer is up.
const RAIL_MIN = 160;
const RAIL_MAX = 720;
const root = document.documentElement;

function railWidth(px) {
  const width = Math.max(RAIL_MIN, Math.min(RAIL_MAX, Math.round(px)));
  root.style.setProperty("--rail", `${width}px`);
  try {
    localStorage.setItem("board.railWidth", String(width));
  } catch {}
  return width;
}

/** Paint which drawer is up, and say so on the doors in the header. */
function paintDrawers() {
  document.body.classList.toggle("rail-off", !drawerState.open);
  for (const [name, id] of Object.entries(DRAWER_NAMES)) {
    const pane = document.getElementById(id);
    pane.classList.toggle("on", drawerState.open === name);
  }
  const doors = { files: filesBtn, activity: activityBtn, source: sourceBtn, search: searchBtn, ...pluginDrawerDoors };
  for (const [name, door] of Object.entries(doors)) {
    door.setAttribute("aria-expanded", drawerState.open === name ? "true" : "false");
  }
  // Files and source live in the toolbox menu, so the chip says when one of them is open.
  toolboxBtn.classList.toggle("has-open", drawerState.open === "files" || drawerState.open === "source");
  // The header names the open drawer beside the workspace, the way the git graph names itself:
  // each left drawer says its own name there while up, and nothing while no drawer is. The git graph
  // owns the same label while it is up, so it is only written here when it is not.
  const PANEL_NAMES = { files: "files", activity: "activity", source: "source control", search: "Search and replace" };
  if (openPanelName && !gitDrawer.isOpen() && !kontainerDrawer.isOpen() && !logsDrawer.isOpen()) {
    const name = PANEL_NAMES[drawerState.open];
    if (name) {
      openPanelName.textContent = name;
      openPanelName.hidden = false;
    } else {
      openPanelName.hidden = true;
    }
  }
  try {
    localStorage.setItem("board.railOff", drawerState.open ? "0" : "1");
  } catch {}
}

/** Show one drawer. The door in the header and the keys toggle; this only opens. */
function showDrawer(name) {
  // The git graph and the kontainer topology cover the whole board, so neither can stand over a
  // drawer and be alive at both ends.
  if (gitDrawer.isOpen()) gitDrawer.close();
  kontainerDrawer.close();
  closeDocks();
  if (name === "files") exPrime();
  if (name === "source") scPrime();
  if (name === "search") {
    // The head names the folder being searched, so opening the drawer reads the root listing the
    // files drawer reads, and the head is painted again once the root is known.
    srPaintTitle();
    void exPrime().then(() => srPaintTitle());
    requestAnimationFrame(() => { srQueryEl?.focus(); srQueryEl?.select(); });
  }
  explorerCore.drawerOpen(drawerState, name);
  paintDrawers();
}

function toggleDrawer(name) {
  const open = drawerState.open === name;
  if (gitDrawer.isOpen()) gitDrawer.close();
  kontainerDrawer.close();
  if (!open) closeDocks();
  explorerCore.drawerToggle(drawerState, name);
  if (!open && name === "files") exPrime();
  if (!open && name === "source") scPrime();
  if (!open && name === "search") {
    srPaintTitle();
    void exPrime().then(() => srPaintTitle());
    requestAnimationFrame(() => { srQueryEl?.focus(); srQueryEl?.select(); });
  }
  paintDrawers();
}

function closeDrawers() {
  const leftWasOpen = Boolean(drawerState.open);
  explorerCore.drawerClose(drawerState);
  closeDocks();
  if (!leftWasOpen && !Object.values(dockState).some(Boolean)) return;
  paintDrawers();
  // The keyboard goes back to the board rather than dying with the element that had it.
  if (document.activeElement instanceof Element && document.activeElement.closest("#drawers")) {
    document.activeElement.blur();
  }
}

// Fresh boards start with the activity drawer closed; an explicit remembered open state still restores.
function restoreDrawers() {
  let saved = 0;
  let off = null;
  try {
    saved = Number(localStorage.getItem("board.railWidth")) || 0;
    off = localStorage.getItem("board.railOff");
  } catch {}
  if (saved) railWidth(saved);
  if (off === "0") drawerState.open = "activity";
  paintDrawers();
}
restoreDrawers();

// The strips across the board are the terminal drawer's height, and the terminal drawer's grip is its
// owner. A strip that stands across carries one of its own on its open edge, which sizes the same shared
// height the terminal folds to: the dock follows, its pane refits through the rail's own observers.
// A right column is the rail's width instead, and the rail grip already sizes it, so it needs none.
bindDragHeight(document.getElementById("dockGripBottom"), { bodyClass: "dock-resizing", resolvePx: (event) => setTermHeight(uiHeight() - uiPx(event.clientY)) });
bindDragHeight(document.getElementById("dockGripTop"), { bodyClass: "dock-resizing", resolvePx: (event) => setTermHeight(uiPx(event.clientY) - 44) });

for (const [name, door] of Object.entries({ files: filesBtn, activity: activityBtn, source: sourceBtn, search: searchBtn })) {
  door.addEventListener("click", () => {
    closeHeaderMenus();
    toggleDrawer(name);
  });
}
// The header doors for plugins whose panel lives in this column: the same doors as activity,
// added as the daemon lists them, and painted with the same aria-expanded the drawers keep.
const pluginDrawer = createPluginPanelHost({ workspace, mode: "drawer" });
for (const shut of document.querySelectorAll("#drawers .rail-close")) {
  shut.addEventListener("click", () => closeDrawers());
}

// ---------- source control drawer ------------------------------------------
// The fourth left drawer: changed and staged files, the message field, and the commit. It reads
// `/source-control/status` and posts to the three change routes, and it never pushes or pulls —
// those stay in the git graph drawer, which already owns them. The lists are read when the drawer
// opens and after each of its own actions; a commit made elsewhere lands here on the next open.
const scMessage = document.getElementById("scMessage");
const scDraftBtn = document.getElementById("scDraft");
const scCommitBtn = document.getElementById("scCommit");
const scCommitLabel = document.getElementById("scCommitLabel");
const scBranch = document.getElementById("scBranch");
const scBranchLine = document.getElementById("scBranchLine");
const scNote = document.getElementById("scNote");
const scStagedHead = document.getElementById("scStagedHead");
const scStagedCount = document.getElementById("scStagedCount");
const scChangesCount = document.getElementById("scChangesCount");
const scStaged = document.getElementById("scStaged");
const scChanges = document.getElementById("scChanges");
const scMergeHead = document.getElementById("scMergeHead");
const scMergeCount = document.getElementById("scMergeCount");
const scMerge = document.getElementById("scMerge");
const scStageAll = document.getElementById("scStageAll");
const scUnstageAll = document.getElementById("scUnstageAll");
const scCheckoutActions = document.getElementById("scCheckoutActions");
const scSelectionMenu = document.getElementById("scSelectionMenu");
const scFlatBtn = document.getElementById("scFlat");
const scTreeBtn = document.getElementById("scTree");
const scSelectAll = document.getElementById("scSelectAll");
const scClear = document.getElementById("scClear");
const scPicked = document.getElementById("scPicked");
const scSelectedActions = document.getElementById("scSelectedActions");
const scStageSelected = document.getElementById("scStageSelected");
const scUnstageSelected = document.getElementById("scUnstageSelected");
const scSections = { staged: scStaged, changes: scChanges, merge: scMerge };
const scSectionDoors = { staged: document.getElementById("scToggleStaged"), changes: document.getElementById("scToggleChanges") };
const scClosedSections = new Set();
const scSelection = { staged: explorerCore.selection(), changes: explorerCore.selection() };
const scCollapsed = { staged: new Set(), changes: new Set(), merge: new Set() };
const scVisible = { staged: [], changes: [] };
const SC_MODE_KEY = "board.sourceControlView";
let scMode = "tree";
try { if (localStorage.getItem(SC_MODE_KEY) === "flat") scMode = "flat"; } catch {}
let scState = { staged: [], changes: [], conflicts: [], merge: null, prefix: "" };
let scBusy = false;
let scReady = false;
let scRead = 0;
/** The merge the message field was prefilled for, so a refresh never overwrites typed text. */
let scMergeSeen = "";

function scSay(text) {
  scNote.textContent = text || "";
}

async function scPost(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok || !data?.ok) throw Object.assign(new Error(data?.error || `the daemon answered ${res.status}`), { outcome: data });
  return data;
}

function scBlocked() {
  return !scReady || Boolean(scState.operation) || Boolean(scState.conflicts.length);
}

function scIcon(name) {
  const icon = el("span", `codicon ${name}`);
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

/** Both views share the file row. Its checkbox selects; its name still opens the diff. */
function scRow(file, scope, depth) {
  const stage = scope === "changes";
  const conflict = scope === "merge";
  const row = el("div", "sc-row");
  row.dataset.path = file.path;
  row.style.setProperty("--sc-depth", String(Math.min(depth, 8)));
  if (!conflict) {
    const check = el("input", "sc-check");
    const selected = scSelection[scope];
    check.type = "checkbox";
    check.title = `Select ${file.path}${file.oldPath ? ` (from ${file.oldPath})` : ""}`;
    check.setAttribute("aria-label", check.title);
    check.addEventListener("click", (event) => {
      if (event.shiftKey && scVisible[scope].includes(selected.anchor)) explorerCore.selectRange(selected, scVisible[scope], file.path);
      else explorerCore.selectToggle(selected, file.path);
      scPaintPicks();
    });
    row.append(check);
  }
  const slash = file.path.lastIndexOf("/");
  const name = el(conflict ? "span" : "button", conflict ? "sc-name" : "sc-name sc-quiet studio-focus");
  name.textContent = file.path.slice(slash + 1);
  name.title = `${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}${conflict ? "" : " — view diff"}`;
  if (!conflict) {
    name.type = "button";
    name.addEventListener("click", () => void scOpenDiff(file, scope));
  }
  row.append(scIcon("codicon-file sc-file-icon"), name);
  if (scMode === "flat" && slash >= 0) {
    const dir = el("span", "sc-dir");
    dir.textContent = file.path.slice(0, slash + 1);
    dir.title = file.path;
    row.append(dir);
  }
  const badge = el("span", "sc-badge");
  badge.textContent = conflict ? "!" : file.kind || "M";
  badge.dataset.kind = badge.textContent;
  row.append(badge);
  const move = el("button", `sc-quiet sc-row-action studio-focus${conflict ? "" : " sc-move"}`);
  move.type = "button";
  move.textContent = conflict ? "Open" : stage ? "+" : "−";
  move.title = conflict ? `Resolve ${file.path} in the merge editor` : `${stage ? "Stage" : "Unstage"} ${file.path}`;
  move.setAttribute("aria-label", move.title);
  move.addEventListener("click", () => void (conflict ? scOpenConflict(file.path) : scMove({ paths: [file.path] }, stage)));
  row.append(move);
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    scOpenMenu(event, file, scope);
  });
  return row;
}

function scPaintSection(scope) {
  const host = scSections[scope];
  const fragment = document.createDocumentFragment();
  const files = scope === "merge" ? scState.conflicts : scState[scope];
  const rows = sourceRows(files, scMode, scCollapsed[scope]);
  if (scope !== "merge") scVisible[scope] = rows.flatMap(({ file }) => file ? [file.path] : []);
  for (const { file, folder, depth } of rows) {
    if (file) {
      fragment.append(scRow(file, scope, depth));
    } else {
      const button = el("button", "sc-folder sc-quiet studio-focus");
      button.type = "button";
      button.dataset.folder = folder.path;
      button.style.setProperty("--sc-depth", String(Math.min(depth, 8)));
      button.setAttribute("aria-expanded", String(folder.open));
      const name = el("span", "sc-folder-name");
      name.textContent = folder.name;
      button.append(scIcon("codicon-chevron-right sc-chevron"), scIcon("codicon-folder sc-file-icon"), name);
      button.title = folder.path;
      button.addEventListener("click", () => {
        if (folder.open) scCollapsed[scope].add(folder.path);
        else scCollapsed[scope].delete(folder.path);
        scPaintSection(scope);
        scPaintPicks();
        host.querySelector(`[data-folder="${CSS.escape(folder.path)}"]`)?.focus({ preventScroll: true });
      });
      fragment.append(button);
    }
  }
  host.replaceChildren(fragment);
}

function scPaintSectionDoors() {
  for (const [scope, button] of Object.entries(scSectionDoors)) {
    const closed = scClosedSections.has(scope);
    button.setAttribute("aria-expanded", String(!closed));
    scSections[scope].hidden = closed;
  }
}

function scPaintPicks() {
  const picked = sourcePicks(scSelection);
  const locked = scBusy || scBlocked();
  for (const scope of ["staged", "changes"]) {
    for (const row of scSections[scope].children) {
      if (!row.dataset.path) continue;
      const selected = scSelection[scope].paths.has(row.dataset.path);
      row.classList.toggle("sc-picked", selected);
      const check = row.querySelector(".sc-check");
      check.checked = selected;
      check.disabled = scBusy || !scReady;
      row.querySelector(".sc-move").disabled = locked;
    }
  }
  scPicked.textContent = picked.count ? `${picked.count} selected` : "";
  scSelectedActions.hidden = !picked.count;
  const total = scState.staged.length + scState.changes.length;
  scSelectAll.disabled = scBusy || !scReady || !total;
  scSelectAll.setAttribute("aria-pressed", String(total > 0 && picked.count === total));
  scClear.disabled = scBusy;
  for (const [button, verb, count] of [[scStageSelected, "Stage", picked.changes.length], [scUnstageSelected, "Unstage", picked.staged.length]]) {
    button.hidden = !count;
    button.disabled = locked;
    button.textContent = `${verb} ${count}`;
    button.title = `${verb} ${count} selected ${count === 1 ? "file" : "files"}`;
  }
  scSelectionMenu.disabled = locked || !picked.count;
  scCheckoutActions.disabled = locked || !total;
  scStageAll.disabled = locked || !scState.changes.length;
  scUnstageAll.disabled = locked || !scState.staged.length;
}

function scPaintCommit() {
  scDraftBtn.disabled = !scReady || !scState.staged.length || scBusy || Boolean(scState.merge);
  scCommitLabel.textContent = scState.merge ? "Continue" : "Commit";
  scCommitBtn.title = `${scCommitLabel.textContent} with Ctrl+Enter or ⌘Enter`;
  scCommitBtn.disabled = !scReady || scBusy || !scMessage.value.trim() || (scState.merge ? scState.conflicts.length > 0 : !scState.staged.length);
  scMessage.disabled = scBusy;
}

function scPaint() {
  for (const scope of Object.keys(scSections)) scPaintSection(scope);
  scStagedCount.textContent = String(scState.staged.length);
  scChangesCount.textContent = String(scState.changes.length);
  scMergeCount.textContent = String(scState.conflicts.length);
  scMergeHead.hidden = !scState.conflicts.length;
  scStagedHead.hidden = !scState.staged.length;
  const branch = scState.detached ? `Detached HEAD${scState.head ? ` · ${scState.head.slice(0, 7)}` : ""}` : scState.branch;
  scBranch.textContent = branch ?? "";
  scBranch.title = branch ?? "";
  scBranchLine.hidden = !branch;
  scPaintSectionDoors();
  scFlatBtn.setAttribute("aria-pressed", String(scMode === "flat"));
  scTreeBtn.setAttribute("aria-pressed", String(scMode === "tree"));
  scPaintPicks();
  scPaintCommit();
}

/**
 * A repository path as the workspace drawer knows it, or null when the file sits outside the
 * workspace folder: the explorer and its editor only speak workspace-relative names.
 */
function scRel(path) {
  if (!scState.prefix) return path;
  const head = `${scState.prefix}/`;
  return path.startsWith(head) ? path.slice(head.length) : null;
}

function scApply(data) {
  scRead++;
  const switched = scState.checkoutId !== data.checkoutId || scState.branch !== data.branch || scState.detached !== data.detached || (data.detached && scState.head !== data.head);
  scState = data;
  scReady = true;
  for (const scope of ["staged", "changes"]) {
    if (switched) explorerCore.select(scSelection[scope], "");
    else explorerCore.selectKeep(scSelection[scope], new Set(scState[scope].map((file) => file.path)));
  }
  if (switched) {
    for (const folders of Object.values(scCollapsed)) folders.clear();
    scClosedSections.clear();
  }
  // A new merge brings its own message; a merge already seen keeps whatever the field holds.
  if (scState.merge && scState.merge.id !== scMergeSeen) {
    scMergeSeen = scState.merge.id;
    scMessage.value = scState.merge.message ?? "";
  }
  if (!scState.merge) scMergeSeen = "";
  scPaint();
}

async function scLoad() {
  const check = ++scRead;
  scReady = false;
  scPaintPicks();
  scPaintCommit();
  if (!workspace) {
    scSay("this board has no folder of its own, so there is nothing to commit");
    return false;
  }
  try {
    const res = await fetch(`/source-control/status?${auth}`);
    const data = await res.json();
    if (check !== scRead) return false;
    if (!data.ok) throw new Error(data.error || "git could not read this folder");
    scApply(data);
    scSay("");
    return true;
  } catch (error) {
    if (check === scRead) {
      scBranchLine.hidden = true;
      scSay(error.message);
    }
    return false;
  }
}

/** Re-opening reads current status unless the pending action already owns the refresh. */
function scPrime() {
  if (!scBusy) void scLoad();
}

function scLock(busy) {
  scBusy = busy;
  scPaintCommit();
  scPaintPicks();
}

async function scBatchFailed(error, confirmationSent = true) {
  const outcome = error.outcome;
  if (outcome?.status) scApply(outcome.status);
  else await scLoad();
  let detail = "";
  if (outcome?.state === "incomplete") {
    detail = `${outcome.completed?.length ?? 0} completed, ${outcome.uncertain?.length ?? 0} uncertain, ${outcome.unattempted?.length ?? 0} not attempted. `;
  } else if (!outcome?.state && confirmationSent) {
    detail = "The outcome could not be verified. ";
  }
  const reason = error.message.split("\n", 1)[0].slice(0, 240);
  scSay(`${detail}${reason}. See Logs for details.`);
}

async function scMove(selector, stage) {
  if (scBusy || scBlocked() || (!selector.all && !selector.paths.length)) return;
  const verb = stage ? "Staged" : "Unstaged";
  scLock(true);
  scSay(stage ? "Staging…" : "Unstaging…");
  try {
    const data = await scPost(stage ? `/source-control/stage?${auth}` : `/source-control/unstage?${auth}`, {
      ...selector, snapshot: stage ? scState.changesSnapshot : scState.stagedSnapshot,
    });
    scApply(data);
    scSay(`${verb} ${data.count} ${data.count === 1 ? "file" : "files"}.`);
  } catch (error) {
    await scBatchFailed(error);
  } finally { scLock(false); }
}

async function scCommit() {
  const message = scMessage.value.trim();
  const merging = Boolean(scState.merge);
  if (scBusy || !scReady || !message || (merging ? scState.conflicts.length > 0 : !scState.staged.length)) return;
  scLock(true);
  try {
    if (merging) {
      const data = await scPost(`/source-control/continue?${auth}`, { message, mergeId: scState.merge.id });
      scApply(data);
      scMessage.value = "";
      scSay("merge concluded");
    } else {
      await scPost(`/source-control/commit?${auth}`, { message });
      scMessage.value = "";
      const updated = await scLoad();
      scSay(updated ? "Committed." : "Committed, but status could not refresh. See Logs.");
    }
  } catch (error) {
    scSay(error.message);
  } finally { scLock(false); }
}

// The checkout, selection, and file menus share the same popup and dismissal behavior.
const scMenuEl = document.getElementById("scMenu");
let scMenuPrior = null;
let scMenuAnchor = null;

function scCloseMenu(restoreFocus = true) {
  if (scMenuEl.hidden) return;
  scMenuEl.hidden = true;
  scMenuEl.replaceChildren();
  scMenuAnchor?.setAttribute("aria-expanded", "false");
  const prior = scMenuPrior;
  scMenuAnchor = scMenuPrior = null;
  if (restoreFocus && prior instanceof HTMLElement && document.contains(prior)) prior.focus({ preventScroll: true });
}

function scShowMenu(items, label, x, y, anchor = null) {
  scCloseMenu(false);
  scMenuAnchor = anchor;
  scMenuPrior = anchor || document.activeElement;
  anchor?.setAttribute("aria-expanded", "true");
  scMenuEl.setAttribute("aria-label", label);
  scMenuEl.replaceChildren(...items);
  scMenuEl.hidden = false;
  const { width, height } = uiRect(scMenuEl);
  const bounds = anchor ? uiRect(anchor) : null;
  const left = bounds ? bounds.right - width : uiPx(x);
  const top = bounds ? (bounds.bottom + height + 8 <= uiHeight() ? bounds.bottom + 4 : bounds.top - height - 4) : uiPx(y);
  scMenuEl.style.left = `${Math.max(4, Math.min(left, uiWidth() - width - 4))}px`;
  scMenuEl.style.top = `${Math.max(4, Math.min(top, uiHeight() - height - 4))}px`;
  items[0].focus({ preventScroll: true });
}

function scMenuItem(label, run, danger = false) {
  const button = el("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  button.textContent = label;
  if (danger) button.className = "danger";
  button.addEventListener("click", () => {
    scCloseMenu();
    void run();
  });
  return button;
}

function scOpenMenu(event, file, scope) {
  const items = [];
  const rel = scRel(file.path);
  if (scope === "staged" || scope === "changes") {
    items.push(scMenuItem("Open Changes", () => scOpenDiff(file, scope)));
    // A deleted file has nothing to open, and a file outside the workspace has no explorer name.
    if (rel && file.kind !== "D") items.push(scMenuItem("Open File", () => exEditOpen(rel)));
    // An addition has no HEAD to read; a rename reads at the name it had there.
    if (scope === "staged" && file.kind !== "A") items.push(scMenuItem("Open File (HEAD)", () => scOpenHead(file)));
    if (!scBusy && !scBlocked()) {
      items.push(scMenuItem(scope === "staged" ? "Unstage Changes" : "Stage Changes", () => scMove({ paths: [file.path] }, scope === "changes")));
      items.push(scMenuItem("Discard Changes…", () => scDiscard({ paths: [file.path] }), true));
      if (scope === "changes" && file.kind === "U") items.push(scMenuItem("Add to .gitignore", () => scIgnore(file)));
    }
    if (rel) items.push(scMenuItem("Reveal in Explorer", () => scReveal(file)));
  } else {
    items.push(scMenuItem("Open in Merge Editor", () => scOpenConflict(file.path)));
    if (rel) items.push(scMenuItem("Reveal in Explorer", () => scReveal(file)));
  }
  scShowMenu(items, "File actions", event.clientX, event.clientY);
}

function scDiscardMenu(anchor, all) {
  if (scMenuAnchor === anchor) return scCloseMenu();
  const item = scMenuItem(all ? "Discard all…" : "Discard selected…", () => {
    const selector = all ? { all: true } : { paths: sourcePicks(scSelection).paths };
    return scDiscard(selector);
  }, true);
  item.id = all ? "scDiscardAll" : "scDiscardSelected";
  scShowMenu([item], anchor.title, 0, 0, anchor);
}

scMenuEl.addEventListener("keydown", (event) => {
  if (event.key === "Tab") {
    scCloseMenu();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const buttons = [...scMenuEl.querySelectorAll("button")];
  const at = buttons.indexOf(document.activeElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  buttons[(at + step + buttons.length) % buttons.length].focus();
});

document.addEventListener("click", (event) => {
  if (!scMenuEl.hidden && !scMenuEl.contains(event.target) && !scMenuAnchor?.contains(event.target)) scCloseMenu(false);
});
document.addEventListener(
  "keydown",
  (event) => {
    if (scMenuEl.hidden || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    scCloseMenu();
  },
  true,
);

/** One untracked file into the repository's .gitignore, then the lists re-read. */
async function scIgnore(file) {
  if (scBusy || scBlocked()) return;
  scLock(true);
  try {
    const data = await scPost(`/source-control/ignore?${auth}`, { path: file.path });
    scApply(data);
    scSay(`${file.path} added to .gitignore`);
  } catch (error) {
    scSay(`${error.message}. See Logs for details.`);
  } finally { scLock(false); }
}

/** The files drawer, opened on the folder that holds this file, every folder above it open. */
async function scReveal(file) {
  const rel = scRel(file.path);
  if (!rel) return;
  showDrawer("files");
  exState.filter = "";
  exFilterEl.value = "";
  const parts = rel.split("/").slice(0, -1);
  let dir = "";
  for (const part of parts) {
    dir = dir ? `${dir}/${part}` : part;
    exState.expanded.add(dir);
    await exLoad(dir, { quiet: true });
  }
  explorerCore.select(exState.sel, rel);
  exPaint();
  exTreeEl.querySelector(`.ex-row[data-path="${CSS.escape(rel)}"]`)?.scrollIntoView({ block: "nearest" });
}

/** A file as HEAD held it, read-only in the diff modal's own frame. */
async function scOpenHead(file) {
  if (scDiffEl.hidden) scDiffPrior = document.activeElement;
  const gen = ++scDiffGen;
  scDiffEl.hidden = false;
  scDiffTitle.textContent = `${file.path} (HEAD)`;
  scDiffFlags.textContent = "reading…";
  scDiffBody.replaceChildren();
  scDiffCopyBtn.disabled = true;
  scDiffCloseBtn.focus();
  let data;
  try {
    const res = await fetch(`/source-control/file?${auth}&path=${encodeURIComponent(file.oldPath || file.path)}`);
    data = await res.json();
  } catch {
    if (!scDiffEl.hidden && gen === scDiffGen) scDiffFlags.textContent = "the daemon did not answer";
    return;
  }
  if (scDiffEl.hidden || gen !== scDiffGen) return;
  if (!data.ok) {
    scDiffFlags.textContent = data.error || "the file could not be read";
    return;
  }
  const flags = [];
  if (data.binary) flags.push("binary — this file is not text, so there is nothing to show");
  if (data.truncated) flags.push("truncated — only the first 2 MB is shown");
  scDiffFlags.textContent = flags.join(" · ");
  scDiffText = data.binary ? "" : data.content ?? "";
  if (!scDiffText) {
    const empty = el("div", "ggViewerEmpty");
    empty.textContent = data.binary ? "This file is not text." : "This file is empty.";
    scDiffBody.append(empty);
  } else {
    const host = el("div", "sc-head-host");
    const preview = createTextPreview(host, { readOnly: true });
    preview.setDocument({ path: file.path, content: scDiffText });
    scDiffBody.append(host);
  }
  scDiffCopyBtn.disabled = !scDiffText;
}

// ---------- diff modal and discard ------------------------------------------
// One file's diff over the board, drawn by the table the git graph shares. It reads, never
// writes: a click on a name here cannot stage, discard or commit anything.
const scDiffEl = document.getElementById("scDiff");
const scDiffTitle = document.getElementById("scDiffTitle");
const scDiffFlags = document.getElementById("scDiffFlags");
const scDiffBody = document.getElementById("scDiffBody");
const scDiffCloseBtn = document.getElementById("scDiffClose");
const scDiffCopyBtn = document.getElementById("scDiffCopy");
let scDiffPrior = null;
let scDiffText = "";
/** Bumped on every open and close, so a slow answer for an earlier file cannot fill a new modal. */
let scDiffGen = 0;

function scDiffClose() {
  if (scDiffEl.hidden) return;
  scDiffGen += 1;
  scDiffEl.hidden = true;
  scDiffBody.replaceChildren();
  scDiffText = "";
  const prior = scDiffPrior;
  scDiffPrior = null;
  if (prior instanceof HTMLElement && document.contains(prior)) prior.focus();
}

async function scOpenDiff(file, scope) {
  if (scDiffEl.hidden) scDiffPrior = document.activeElement;
  const gen = ++scDiffGen;
  scDiffEl.hidden = false;
  scDiffTitle.textContent = file.path;
  scDiffFlags.textContent = "reading…";
  scDiffBody.replaceChildren();
  scDiffCopyBtn.disabled = true;
  // The keyboard is the modal's from the first moment, not from the answer: a board letter
  // behind a loading modal would act on the board the human cannot see.
  scDiffCloseBtn.focus();
  let data;
  try {
    const res = await fetch(`/source-control/diff?${auth}&path=${encodeURIComponent(file.path)}&scope=${scope}`);
    data = await res.json();
  } catch {
    if (!scDiffEl.hidden) scDiffFlags.textContent = "the daemon did not answer";
    return;
  }
  if (scDiffEl.hidden || gen !== scDiffGen) return;
  if (!data.ok) {
    scDiffFlags.textContent = data.error || "the diff could not be read";
    return;
  }
  scDiffTitle.textContent = data.title || file.path;
  const flags = [];
  if (data.binary) flags.push("binary — this file is not text, so there is nothing to show");
  if (data.truncated) flags.push("truncated — only the first 2 MB is shown");
  scDiffFlags.textContent = flags.join(" · ");
  scDiffText = data.binary ? "" : data.content ?? "";
  if (!scDiffText) {
    const empty = el("div", "ggViewerEmpty");
    empty.textContent = data.binary ? "This file is not text." : "This file is empty.";
    scDiffBody.append(empty);
  } else {
    scDiffBody.append(createDiffTable(scDiffText));
  }
  scDiffCopyBtn.disabled = !scDiffText;
  scDiffCloseBtn.focus();
}

scDiffCloseBtn.addEventListener("click", () => scDiffClose());
scDiffCopyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(scDiffText);
    scDiffCopyBtn.textContent = "Copied";
  } catch {
    scDiffCopyBtn.textContent = "Copy failed";
  }
  setTimeout(() => {
    scDiffCopyBtn.textContent = "Copy";
  }, 1500);
});
scDiffEl.addEventListener("click", (event) => {
  if (event.target === scDiffEl) scDiffClose();
});
scDiffEl.addEventListener("keydown", (event) => {
  if (event.key !== "Tab") return;
  const stops = [...scDiffEl.querySelectorAll("button:not([disabled])")].filter((one) => one.offsetParent !== null || one === document.activeElement);
  if (!stops.length) return;
  event.preventDefault();
  const at = stops.indexOf(document.activeElement);
  const step = event.shiftKey ? -1 : 1;
  stops[(at + step + stops.length) % stops.length].focus();
});
// Capture, so Escape shuts this modal before the board's own Escape ladder hears it.
document.addEventListener(
  "keydown",
  (event) => {
    if (scDiffEl.hidden || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    scDiffClose();
  },
  true,
);

/** The confirmation lists the exact paths and effects returned by the daemon. */
function scAskDiscard(preview, all) {
  const labels = { restore: "Restore from last commit", "remove-added": "Remove added file", "delete-untracked": "Delete untracked file" };
  const counts = { restore: 0, "remove-added": 0, "delete-untracked": 0 };
  for (const { effect } of preview.targets) counts[effect]++;
  const note = el("p", "act-note");
  note.textContent = `${all ? "This applies to the whole Git checkout, including changes outside the board folder. " : ""}Discard resets both staged and unstaged changes for these paths. Deleted files and edits may not be recoverable.`;
  const summary = el("p", "act-note");
  summary.textContent = Object.entries(counts).filter(([, count]) => count).map(([effect, count]) => `${labels[effect]}: ${count}`).join(" · ");
  const list = el("div", "cut");
  list.textContent = preview.targets.map(({ path, effect }) => `${labels[effect]} — ${path}`).join("\n");
  return exAskConfirm({ title: `Discard ${preview.count} ${preview.count === 1 ? "path" : "paths"}?`, body: [note, summary, list], yes: "Discard", no: "Keep changes", fallback: scMode === "tree" ? scTreeBtn : scFlatBtn });
}

async function scDiscard(selector) {
  if (scBusy || scBlocked() || (!selector.all && !selector.paths.length)) return;
  scLock(true);
  scSay("Checking what would be discarded…");
  let confirmed = false;
  try {
    const preview = await scPost(`/source-control/discard/preview?${auth}`, {
      ...selector, stagedSnapshot: scState.stagedSnapshot, changesSnapshot: scState.changesSnapshot,
    });
    if (drawerState.open !== "source" || !(await scAskDiscard(preview, selector.all))) {
      scSay("");
      return;
    }
    confirmed = true;
    scSay("Discarding…");
    const data = await scPost(`/source-control/discard?${auth}`, { planId: preview.planId });
    scApply(data);
    scSay(`Discarded ${data.count} ${data.count === 1 ? "path" : "paths"}.`);
  } catch (error) {
    await scBatchFailed(error, confirmed);
  } finally { scLock(false); }
}

async function scDraft() {
  if (scBusy || !scReady || !scState.staged.length) return;
  scLock(true);
  scSay("Drafting…");
  try {
    const data = await scPost(`/source-control/message?${auth}`, {});
    scMessage.value = data.message ?? "";
    scSay("");
  } catch (error) {
    scSay(`${error.message}. See Logs for details.`);
  } finally { scLock(false); }
}

function scView(mode) {
  if (scMode === mode) return;
  scMode = mode;
  try { localStorage.setItem(SC_MODE_KEY, mode); } catch {}
  scPaint();
}

scFlatBtn.addEventListener("click", () => scView("flat"));
scTreeBtn.addEventListener("click", () => scView("tree"));
document.getElementById("scLogs").addEventListener("click", () => {
  closeDocks("right");
  logsDrawer.open();
});
for (const [scope, button] of Object.entries(scSectionDoors)) {
  button.addEventListener("click", () => {
    if (!scClosedSections.delete(scope)) scClosedSections.add(scope);
    scPaintSectionDoors();
  });
}
function scClearPicks() {
  for (const selected of Object.values(scSelection)) explorerCore.select(selected, "");
  scPaintPicks();
}
scSelectAll.addEventListener("click", () => {
  if (scSelectAll.getAttribute("aria-pressed") === "true") return scClearPicks();
  for (const scope of ["staged", "changes"]) explorerCore.selectAll(scSelection[scope], scState[scope].map((file) => file.path));
  scPaintPicks();
});
scClear.addEventListener("click", () => {
  scClearPicks();
  scSelectAll.focus();
});
scStageSelected.addEventListener("click", () => void scMove({ paths: sourcePicks(scSelection).changes }, true));
scUnstageSelected.addEventListener("click", () => void scMove({ paths: sourcePicks(scSelection).staged }, false));
scStageAll.addEventListener("click", () => void scMove({ all: true }, true));
scUnstageAll.addEventListener("click", () => void scMove({ all: true }, false));
scSelectionMenu.addEventListener("click", () => scDiscardMenu(scSelectionMenu, false));
scCheckoutActions.addEventListener("click", () => scDiscardMenu(scCheckoutActions, true));
scCommitBtn.addEventListener("click", () => void scCommit());
scDraftBtn.addEventListener("click", () => void scDraft());
// The message field keeps typing keys; Ctrl+Enter or ⌘Enter submits it.
scMessage.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void scCommit();
  }
});
scMessage.addEventListener("input", scPaintCommit);
scPaint();

// ---------- the conversation behind a thread ------------------------------
//
// The rail summarises a thread in rows and the card shows one answer; this is the whole of it, from
// the session file pi writes. It reads while it is open and costs nothing while it is closed.
const trPanel = document.getElementById("transcript");
const trBody = document.getElementById("trBody");
const trTitleEl = trPanel.querySelector(".tr-title");
const trNoteEl = trPanel.querySelector(".tr-note");
const trFollowBtn = document.getElementById("trFollow");
const TR_MARKS = { user: "›", answer: "●", thinking: "▸", call: "▸", result: "·", image: "▣" };
let trThread = "";
let trFollow = true;
let trTimer = 0;
let trDrawn = "";

function trEntryNode(entry) {
  const node = el("div", `tr-entry ${entry.kind}`);
  node.dataset.mark = TR_MARKS[entry.kind] ?? "";
  // A picture arrives as a number rather than as bytes, so the transcript it is polled with stays the
  // size of its words: the browser fetches the picture itself, once, and draws it small.
  if (entry.kind === "image") {
    const picture = el("img", "tr-shot");
    picture.alt = "a picture in this conversation";
    picture.src = `/transcript/${encodeURIComponent(trThread)}/image/${entry.image}?${auth}`;
    node.append(picture);
    return node;
  }
  node.textContent = entry.kind === "thinking" ? `thinking: ${entry.text}` : entry.text;
  return node;
}

async function trLoad() {
  const threadId = trThread;
  if (!threadId) return;
  let data;
  try {
    const res = await fetch(`/transcript/${encodeURIComponent(threadId)}?${auth}`);
    if (threadId !== trThread) return;
    if (res.status === 409) {
      // A closed row from a fresh snapshot does not include capabilities.
      threadMeta.set(threadId, { ...threadMeta.get(threadId), transcript: false });
      trClose();
      footNote("transcripts are not available for this thread", true);
      return;
    }
    if (!res.ok) {
      trNoteEl.textContent = res.status === 404 ? "no session file yet" : `error ${res.status}`;
      return;
    }
    data = await res.json();
  } catch {
    if (threadId === trThread) trNoteEl.textContent = "the daemon did not answer";
    return;
  }
  if (threadId !== trThread) return;
  trTitleEl.textContent = data.title || data.threadId.slice(0, 8);
  trNoteEl.textContent = [data.status, data.branch || (data.base ? `detached on ${data.base}` : "")]
    .filter(Boolean)
    .join(" · ");
  // A repaint keeps the reader's place unless they were at the bottom, and an unchanged transcript is
  // not painted at all: the poll runs every few seconds for as long as the drawer is open.
  const drawn = JSON.stringify(data.entries.map((entry) => [entry.kind, entry.text, entry.image ?? null]));
  if (drawn === trDrawn) return;
  trDrawn = drawn;
  const atBottom = trBody.scrollHeight - trBody.scrollTop - trBody.clientHeight < 60;
  trBody.replaceChildren(...data.entries.map(trEntryNode));
  if (trFollow && atBottom) trBody.scrollTop = trBody.scrollHeight;
}

function trOpen(threadId) {
  trThread = threadId;
  trDrawn = "";
  trPanel.hidden = false;
  trTitleEl.textContent = "";
  trNoteEl.textContent = "reading…";
  trBody.replaceChildren();
  void trLoad();
  clearInterval(trTimer);
  trTimer = setInterval(() => {
    if (trFollow) void trLoad();
  }, 2500);
}

function trClose() {
  trThread = "";
  trDrawn = "";
  trPanel.hidden = true;
  clearInterval(trTimer);
  trTimer = 0;
  trBody.replaceChildren();
}

document.getElementById("trClose").addEventListener("click", trClose);
trFollowBtn.addEventListener("click", () => {
  trFollow = !trFollow;
  trFollowBtn.classList.toggle("on", trFollow);
  if (trFollow) void trLoad();
});
// ---------- the activity row menu ----------------------------------------
// Right-click a card row in the activity drawer: reopen for a closed card, debug (transcript) for
// a thread card. Same look and keyboard walk as the source control menu.
const actMenuEl = document.getElementById("actMenu");
let actMenuPrior = null;

function actCloseMenu() {
  if (actMenuEl.hidden) return;
  actMenuEl.hidden = true;
  actMenuEl.replaceChildren();
  const prior = actMenuPrior;
  actMenuPrior = null;
  if (prior instanceof HTMLElement && document.contains(prior)) prior.focus();
}

function actMenuItem(label, run) {
  const button = el("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", () => {
    actCloseMenu();
    void run();
  });
  return button;
}

function actOpenMenu(event, rowEl) {
  const id = rowEl.dataset.id;
  if (!id) return;
  const closedInfo = railClosedData.get(id);
  const entry = byId.get(id);
  const runtime = runtimeOf(entry?.data);
  const threadId = entry?.data.type === "sticky" ? id : runtime?.thread;
  const items = [];
  if (closedInfo) {
    items.push(actMenuItem("reopen", () => reopenCard(closedInfo.row, closedInfo.name)));
    const { row } = closedInfo;
    if (row.harness !== "agy" && (row.capabilities?.transcript ?? threadMeta.get(id)?.transcript) !== false) {
      items.push(actMenuItem("debug", () => trOpen(id)));
    }
  } else if (threadId && runtime?.capabilities?.transcript !== false) {
    items.push(actMenuItem("debug", () => trOpen(threadId)));
  }
  if (entry?.data.answersWith) {
    items.push(actMenuItem("model", () => openPick("model", rowEl, false, null, null, entry)));
    if (runtime.capabilities?.thinkingLevels?.length) {
      items.push(actMenuItem("thinking effort", () => openPick("thinking", rowEl, false, null, null, entry)));
    }
  }
  if (!items.length) return;
  event.preventDefault();
  actMenuEl.replaceChildren(...items);
  actMenuEl.hidden = false;
  const width = actMenuEl.offsetWidth || 180;
  const height = actMenuEl.offsetHeight || items.length * 32 + 12;
  const x = Math.min(uiPx(event.clientX), uiWidth() - width - 8);
  const y = Math.min(uiPx(event.clientY), uiHeight() - height - 8);
  actMenuEl.style.left = `${Math.max(4, x)}px`;
  actMenuEl.style.top = `${Math.max(4, y)}px`;
  actMenuPrior = rowEl.querySelector(".rail-thread-head") || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  items[0].focus();
}

actMenuEl.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const buttons = [...actMenuEl.querySelectorAll("button")];
  const at = buttons.indexOf(document.activeElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  buttons[(at + step + buttons.length) % buttons.length].focus();
});

document.addEventListener("click", (event) => {
  if (!actMenuEl.hidden && !event.target.closest("#actMenu")) actCloseMenu();
});
document.addEventListener(
  "keydown",
  (event) => {
    if (actMenuEl.hidden || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    actCloseMenu();
  },
  true,
);

railBody.addEventListener("contextmenu", (event) => {
  const rowEl = event.target.closest(".rail-thread");
  if (!rowEl) return;
  actOpenMenu(event, rowEl);
});

(() => {
  const grip = document.getElementById("railGrip");
  let dragging = false;
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    grip.setPointerCapture(event.pointerId);
    document.body.classList.add("rail-resizing");
    event.preventDefault();
  });
  grip.addEventListener("pointermove", (event) => {
    if (dragging) railWidth(uiPx(event.clientX));
  });
  const stop = (event) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("rail-resizing");
    if (grip.hasPointerCapture?.(event.pointerId)) grip.releasePointerCapture(event.pointerId);
  };
  grip.addEventListener("pointerup", stop);
  grip.addEventListener("pointercancel", stop);
})();

// The activity drawer lists every card, open then closed, one row wrapper per card id. A thread card
// expands inline to show its settled activity log, collapsed by default.
const railCards = document.getElementById("railCards");
const railRows = new Map();
/** Card ids whose settled log is currently expanded; collapsed by default. */
const expandedCards = new Set();
/** Arrival order of the rows, so a list that nests can still put the newest thread on top. */
let cardSeq = 0;

/** An age short enough to share a row with a title. */
function agoText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/** The one state word a row has room for, in the words the card itself already uses. */
function railState(entry) {
  const data = entry.data || {};
  // "updated" rides on the arrival badge's own .fresh class, so there is one notion of new.
  const updated = entry.card.classList.contains("fresh");
  const wants = questionWants(data);
  if (data.type === "question" && data.status === "expired") return { text: "expired", wants: false, updated };
  if (wants) return { text: "answer needed", wants, updated };
  if (updated) return { text: "updated", wants, updated };
  if (data.type === "sticky") return { text: data.status || "queued", wants, updated };
  // A changed card is as old as its change, so the row does not keep counting from arrival.
  return { text: agoText(Date.now() - (entry.updatedAt || data.at || Date.now())), wants, updated };
}

function paintRailCount() {
  syncTicker();
}

function applyRowFold(row) {
  const id = row.dataset.id;
  const expandable = !row.classList.contains("no-log");
  const open = expandable && expandedCards.has(id);
  row.classList.toggle("folded", !open);
  const head = row.querySelector(".rail-thread-head");
  if (head) {
    if (expandable) head.setAttribute("aria-expanded", open ? "true" : "false");
    else head.removeAttribute("aria-expanded");
  }
}

function paintRailRole(row) {
  const id = row.dataset.id;
  const roleEl = row.querySelector(".rail-thread-role");
  if (!roleEl) return;
  const { role = "" } = threadMeta.get(id) ?? {};
  roleEl.textContent = role;
  roleEl.hidden = !role;
}

/** Build the unified row wrapper shared by open and closed cards. */
function makeRailRow(id, expandable) {
  const wrap = el("section", "rail-thread");
  wrap.dataset.id = id;
  if (!expandable) wrap.classList.add("no-log");
  const card = el("div", "rail-card");
  const head = el("button", "rail-thread-head");
  head.type = "button";
  const roleEl = el("span", "rail-thread-role");
  roleEl.hidden = true;
  head.append(el("span", "chev"), el("span", "dot"), el("span", "rail-title"), roleEl, el("span", "rail-state"));
  head.addEventListener("click", () => {
    if (wrap.classList.contains("no-log")) return;
    if (expandedCards.has(id)) expandedCards.delete(id);
    else expandedCards.add(id);
    applyRowFold(wrap);
  });
  card.append(head);
  const body = el("div", "rail-thread-body");
  wrap.append(card, body);
  applyRowFold(wrap);
  return wrap;
}

/** Just the state word and its tone, so the clock and a repaint share one writer. */
function paintRailState(entry) {
  const row = railRows.get(entry.id);
  if (!row) return;
  const { text, wants, updated } = railState(entry);
  const head = row.querySelector(".rail-thread-head");
  const titleEl = head.children[2];
  const stateEl = head.children[4];
  // The clock calls this every second, so a word that has not changed must not touch the DOM.
  if (stateEl.textContent !== text) {
    stateEl.textContent = text;
    row.classList.toggle("wants", wants);
    row.classList.toggle("updated", updated);
    head.title = `${titleEl.textContent} · ${text}`;
  }
}

/**
 * Where a card follows from: the thread that spawned it, the card its own note was written for,
 * or the parent remembered in threadMeta.
 */
const railParentsOf = (entry) => {
  const data = entry.data || {};
  const metaParent = threadMeta.get(entry.id)?.parent || "";
  return [...new Set([data.parentThread || "", data.threadRoot || "", metaParent].filter((id) => id && id !== entry.id))];
};

/**
 * One row per card, built once and patched in place: this runs on every card repaint, so it
 * must not rebuild the list or touch any other card's DOM. A new card is prepended where it
 * arrived, and only a card whose parent changed asks the list to be put in order again.
 */
function syncRailCard(entry) {
  if (!entry) return;
  let row = railRows.get(entry.id);
  const parents = railParentsOf(entry).join(" ");
  const isThread = entry.data?.type === "sticky";
  if (!row) {
    row = makeRailRow(entry.id, isThread);
    row.dataset.seq = String(++cardSeq);
    railRows.set(entry.id, row);
    railCards.prepend(row);
    flushPendingRows(entry.id, row);
  }
  const head = row.querySelector(".rail-thread-head");
  row.classList.toggle("no-log", !isThread);
  head.children[1].className = `dot ${dotKind(entry.data.type)}`;
  head.children[2].textContent = entry.titleEl.textContent;
  paintRailRole(row);
  paintRailState(entry);
  applyRowFold(row);
  paintRailCount();
  // A newborn row may be the child of one that is already here, and a card can be told where it
  // follows from after it landed, so the order is recomputed for both. It costs nothing while the
  // list already reads right: every row is where it is wanted, so no node moves.
  if (row.dataset.parent !== parents) orderRailCards();
}

function dropRailCard(id) {
  const row = railRows.get(id);
  if (!row) return;
  // Preserve any settled activity nodes buffered for this card in case it reappears as closed.
  const body = row.querySelector(".rail-thread-body");
  if (body?.childElementCount) {
    const held = pendingRows.get(id) ?? [];
    for (const node of [...body.children]) held.push(node);
    pendingRows.set(id, held);
  }
  row.remove();
  railRows.delete(id);
  paintRailCount();
  // The rows that were indented under this one are top rows again, not children of nothing.
  orderRailCards();
}

/**
 * Where the card rows sit: the newest arrival on top, and a card directly under the card it follows
 * from, one indent per level. A row whose parent is not on the rail is a top row of its own, so
 * closing a parent hands its children back instead of hiding them under a head that is gone.
 */
function orderRailCards() {
  const ranked = [...railRows.values()].sort((a, b) => Number(b.dataset.seq || 0) - Number(a.dataset.seq || 0));
  // Every row says where it follows from, so one pass both learns the shape of the list and places
  // what it found there.
  for (const [id, row] of railRows) {
    const entry = byId.get(id);
    const parents = entry ? railParentsOf(entry) : [threadMeta.get(id)?.parent || ""].filter((p) => p && p !== id);
    row.dataset.parent = parents.join(" ");
  }
  // The first of a row's parents that the rail still holds, so closing a parent hands its children
  // back to the next one it names, or makes them top rows of their own.
  const parentOf = (row) =>
    (row.dataset.parent || "").split(" ").find((id) => id && id !== row.dataset.id && railRows.has(id)) || "";
  const wanted = [];
  const placed = new Set();
  const place = (row, depth) => {
    if (placed.has(row)) return;
    placed.add(row);
    row.classList.toggle("child", depth > 0);
    row.style.setProperty("--rail-depth", String(depth));
    wanted.push(row);
    for (const kid of ranked) if (parentOf(kid) === row.dataset.id) place(kid, depth + 1);
  };
  for (const row of ranked) if (!parentOf(row)) place(row, 0);
  // A chain that loops has no top to hang from, so those rows keep the places they already have and
  // the pass moves on: the guard against a card that somehow follows from itself.
  let cursor = railCards.firstElementChild;
  for (const row of wanted) {
    if (row === cursor) {
      cursor = cursor.nextElementSibling;
      continue;
    }
    railCards.insertBefore(row, cursor);
  }
}

function clearRailCards() {
  railCards.replaceChildren();
  railRows.clear();
  cardSeq = 0;
  paintRailCount();
}

// A card the human closed while it still held a conversation is not gone: the board keeps it, and
// the drawer offers it back via right-click (reopen) while left-click expands its settled log.
const railClosed = document.getElementById("railClosed");
const railClosedHead = document.getElementById("railClosedHead");
const railClosedClean = document.getElementById("railClosedClean");
const railClosedRows = new Map();
const railClosedData = new Map();

/** Redrawn whole: the list is short, and the server only says it when it changes. */
function applyClosed(rows) {
  // Park any settled rows sitting inside closed rows before replacing them.
  for (const [id, oldRow] of railClosedRows) {
    const body = oldRow.querySelector(".rail-thread-body");
    if (body?.childElementCount) {
      const held = pendingRows.get(id) ?? [];
      for (const node of [...body.children]) held.push(node);
      pendingRows.set(id, held);
    }
  }
  railClosed.replaceChildren();
  railClosedRows.clear();
  railClosedData.clear();
  for (const row of Array.isArray(rows) ? rows : []) {
    const wrap = makeRailRow(row.id, true);
    const card = wrap.querySelector(".rail-card");
    const head = wrap.querySelector(".rail-thread-head");
    const name = row.title || "thread";
    const turns = Number(row.turns) || 0;
    head.children[1].className = `dot ${dotKind("sticky")}`;
    head.children[2].textContent = name;
    head.children[4].textContent = "closed";
    head.title = `${name} · closed ${agoText(Date.now() - (Number(row.closedAt) || Date.now()))} ago · ${turns} turn${turns === 1 ? "" : "s"}`;
    paintRailRole(wrap);
    // The trash is the only press in this list that destroys work: the thread, its conversation, the folder
    // it worked in and its branch all go. So it asks first, in the same four seconds as every such press,
    // and it names what it takes for a reader who never sees the tooltip.
    const glyph = el("span");
    glyph.innerHTML = TRASH_GLYPH;
    const trash = el("button", "rail-trash");
    trash.type = "button";
    trash.title = `delete this thread, its worktree and its branch`;
    trash.setAttribute("aria-label", `delete the thread ${name}, its worktree and its branch`);
    trash.appendChild(glyph);
    armedPress(trash, glyph, async () => {
      // The list is redrawn whole, so the press that is mid-flight is the one thing on it that is still
      // happening: it takes no second press until the daemon has answered.
      if (trash.disabled) return;
      trash.disabled = true;
      const receipt = await postRemove("remove", { card: row.id }, "remove it");
      // A removal the daemon refused leaves the thread alive, and the footer already says why: the row takes
      // a press again. A row that went takes its button with it on the next snapshot.
      if (!receipt) trash.disabled = false;
      else footNote(removeReceipt(receipt, name));
    });
    card.appendChild(trash);
    railClosedRows.set(row.id, wrap);
    railClosedData.set(row.id, { row, name });
    railClosed.appendChild(wrap);
    flushPendingRows(row.id, wrap);
  }
  railClosedHead.hidden = railClosed.childElementCount === 0;
}

/**
 * Cleaning the closed list is safe by the daemon's own reckoning: a thread goes only once the work in its
 * folder and its branch is provably somewhere else. One press still frees several conversations at once, so
 * it asks first, the way the bin on a single row does. What it kept is the one thing worth reading, and the
 * answer's shape is the sweep's own, so it opens in the same sheet.
 */
armedPress(railClosedClean, "clean", async () => {
  // A press the daemon is already answering takes no second one: two cleans would race for the same trees.
  if (railClosedClean.disabled) return;
  railClosedClean.disabled = true;
  try {
    const result = await postBoardAction("thread/clean-closed");
    if (result) sayClosedClean(result);
  } finally {
    railClosedClean.disabled = false;
  }
});

/** The whole answer in the sheet the footer's clean already opens, and the counts alone in the footer. */
function sayClosedClean(result) {
  const freed = Array.isArray(result.removed) ? result.removed : [];
  const stayed = Array.isArray(result.kept) ? result.kept : [];
  if (!freed.length && !stayed.length) {
    footNote("no closed thread to clean");
    return;
  }
  // The rows are the thread's rather than a worktree's, so the name each one is read under is its title and
  // a thread the sweep would not touch is read under the reason it gave, which is its own sentence.
  const named = (row) => ({ ...row, branch: row.title || row.branch || row.path });
  openCleanSheet(
    {
      noun: "thread",
      removed: freed.map(named),
      kept: stayed.map((row) => ({ ...named(row), kept: row.reason })),
    },
    railClosedClean,
  );
  const went = freed.length ? `freed ${counted(freed.length, "thread")}` : "";
  footNote([went, stayed.length ? `${stayed.length} kept` : ""].filter(Boolean).join(" · "));
}

/**
 * `ctrl+z` puts back the card that was closed last. The × and `q` both take a card off the board, and a
 * note closed by accident is otherwise only in the rail when it held a conversation. The daemon keeps
 * what a close removed, so the card returns with its id, its place and its key intact.
 */
function undoClose() {
  void fetch(`/undo?${auth}`, { method: "POST" })
    .then(async (response) => {
      if (response.ok) return;
      const said = (await response.text()).trim();
      hintLine(said === "nothing to undo" ? "nothing to undo" : `could not undo: ${said}`, true);
    })
    .catch(() => hintLine("could not reach the board server", true));
}

/**
 * Put a closed card back. The card comes with the turns it had and lands where it was, so this is one
 * request: the row goes when the board says the list has changed, not when the click lands.
 */
function reopenCard(row, name) {
  void fetch(`/reopen?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: row.id }),
  })
    .then(async (response) => {
      if (response.ok) return;
      const said = (await response.text()).trim();
      hintLine(said === "no such card" ? `${name} is no longer on the board` : `could not reopen ${name}`, true);
    })
    .catch(() => hintLine("could not reach the board server", true));
}

/**
 * What a running call is working on, for the lines under its name: the command it is shelling, the file
 * it is reading. The summary a settled row shows does not exist yet, so the arguments are what there is
 * to read while the call is in flight.
 */
function liveDetail(row) {
  const args = row.args ?? {};
  const said = [args.command, args.path ?? args.file_path, args.url, args.pattern, args.selector, args.query].find(
    (value) => typeof value === "string" && value.trim(),
  );
  return String(said ?? row.summary ?? row.target ?? "").trim();
}

function actRow(row, inCard = false) {
  const thinking = row.kind === "thinking";
  const node = el("div", `act ${row.kind === "reply" ? "reply" : ""} ${thinking ? "thinking" : ""} ${row.status}`);
  // The row carries its kind and status so a patch can update it in place and the one clock can
  // leave a thinking row's rate alone.
  node.dataset.kind = String(row.kind ?? "");
  node.dataset.status = String(row.status ?? "");
  // The thread a row belongs to rides on the node, so a row that arrives before its card can be put
  // where it belongs once the board finds that card.
  node.dataset.thread = String(row.thread?.id ?? "");
  const top = el("div", "top");
  top.appendChild(el("span", "dot"));
  const name = el("span", "name");
  // A row that is still running says which tool it is in one word and gives the lines below to what
  // that tool is working on: the command, the file, the page. A long command in the signpost left the
  // row with nothing to grow into, and a command cut in one line is not readable anyway.
  name.textContent = row.status === "running" && row.tool
    ? row.tool
    : row.kind === "reply"
      ? "answer"
      : thinking
        ? "thinking"
        : row.label || row.tool || "tool";
  if (row.tool) name.title = row.label || row.tool;
  top.appendChild(name);
  // A running row waits in the rail strip when its thread's card is not here, and no section names
  // the thread that is working, so the row says it itself. In the card the thread is the card, and a
  // settled row is filed under its thread: neither needs the label.
  if (row.status === "running" && !inCard && row.thread?.title) {
    const who = el("span", "who");
    who.textContent = row.thread.title;
    who.title = `thread: ${row.thread.title}`;
    top.appendChild(who);
  }
  const timing = el("span", "ms");
  top.appendChild(timing);
  // A running row is re-rendered by the ticker in place, so it carries its own start time.
  node.dataset.startedAt = String(row.startedAt ?? "");
  node.appendChild(top);
  // Opening is the only thing a row does besides being read, so it is a button for the keyboard
  // too. A drag that selected text was a read, not a click, and must not open the panel. A row
  // with no payload behind it cannot open anything, so it stays plain text.
  if (!row.plain) {
    node.tabIndex = 0;
    node.setAttribute("role", "button");
    node.setAttribute("aria-label", `open details: ${name.textContent}`);
    node.addEventListener("click", () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      openActPanel(row);
    });
    node.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      openActPanel(row);
    });
  }
  if (thinking) {
    node.appendChild(el("div", "tail"));
    paintThought(node, row);
    return node;
  }
  timing.textContent = row.durationMs
    ? `${(row.durationMs / 1000).toFixed(row.durationMs < 1000 ? 2 : 1)}s`
    : row.status === "running"
      ? Number.isFinite(row.startedAt)
        ? rowClock(Date.now() - row.startedAt)
        : "…"
      : "";
  const detail = row.kind === "reply" ? row.text || "" : row.status === "running" ? liveDetail(row) : row.summary || row.target || "";
  // A running row keeps its two detail lines whether or not it has something to put there, so the box
  // is the same size from one step of a run to the next and nothing below it moves.
  if (detail || row.status === "running") {
    const note = el("div", row.kind === "reply" ? "note" : "target");
    note.textContent = detail;
    if (detail) note.title = detail;
    node.appendChild(note);
  }
  return node;
}

// ---------- row detail panel ---------------------------------------------
// A rail row is one line. This sheet holds everything the row leaves out, fetched when the row
// is opened and refreshed while it still runs, so the rail itself stays cheap on the wire.
const actPanel = document.getElementById("actDetail");
const actPanelName = document.getElementById("actDetailName");
const actPanelMeta = document.getElementById("actDetailMeta");
const actPanelBody = document.getElementById("actDetailBody");
const actPanelClose = document.getElementById("actDetailClose");
const actSheet = createDetailSheet({ root: actPanel, name: actPanelName, meta: actPanelMeta, body: actPanelBody, close: actPanelClose });
/** The row the panel belongs to, or null while it is closed. */
let actPanelId = null;
/** When the last fetch was sent, so a streaming row cannot ask faster than four times a second. */
let actPanelAskedAt = 0;
let actPanelTimer = 0;

const PANEL_CUT_NOTICE = "cut at 64 K characters by the board server";

/** One titled block of monospace text, saying when the server cut it. */
const panelSection = detailSection;

/** A titled block holding whatever a renderer built, so a diff, a picture or a note lands in the sheet. */
const panelBlock = detailBlock;

/** Argument rows: the name of the thing, then what it was. */
function panelFields(pairs) {
  const box = el("div", "act-kv");
  for (const [label, value] of pairs) {
    if (value === undefined || value === null || value === "") continue;
    const row = el("div", "act-row");
    row.append(el("span", "k"), el("span", "v"));
    row.children[0].textContent = label;
    row.children[1].textContent = String(value);
    box.appendChild(row);
  }
  return box.children.length ? box : null;
}

/** Lines with a gutter, numbered from `first` so a slice of a file starts where the file does. */
function panelCode(text, first = 1) {
  const box = el("div", "act-code");
  String(text)
    .replace(/\n$/, "")
    .split("\n")
    .forEach((line, index) => {
      const row = el("div", "act-line");
      row.append(el("span", "n"), el("span", "t"));
      row.children[0].textContent = String(first + index);
      row.children[1].innerHTML = highlight(line);
      box.appendChild(row);
    });
  return box;
}

/** A unified diff: the sign in the gutter, the line tinted by what it does. */
function panelDiff(text) {
  const box = el("div", "act-code act-diff");
  String(text)
    .replace(/\n$/, "")
    .split("\n")
    .forEach((line) => {
      const sign = line.startsWith("+") || line.startsWith("-") ? line[0] : "";
      const tone = sign === "+" ? "add" : sign === "-" ? "del" : line.startsWith("@@") ? "hunk" : "";
      const row = el("div", `act-line ${tone}`);
      row.append(el("span", "n"), el("span", "t"));
      row.children[0].textContent = sign;
      row.children[1].innerHTML = highlight(sign ? line.slice(1) : line);
      box.appendChild(row);
    });
  return box;
}

/** An edit that came back without a diff still shows what it replaced and what it put there. */
function diffFromEdits(edits) {
  if (!Array.isArray(edits)) return "";
  const lines = [];
  edits.forEach((edit, index) => {
    const before = String(edit?.oldText ?? "").replace(/\n$/, "");
    const after = String(edit?.newText ?? "").replace(/\n$/, "");
    if (!before && !after) return;
    lines.push(`@@ block ${index + 1} @@`);
    if (before) lines.push(...before.split("\n").map((line) => `-${line}`));
    if (after) lines.push(...after.split("\n").map((line) => `+${line}`));
  });
  return lines.join("\n");
}

/** The picture a call took, or the reason there is none left to draw. */
function panelPicture(payload) {
  const images = Array.isArray(payload.images) ? payload.images : [];
  if (!images.length) return null;
  const image = images[images.length - 1];
  if (!image?.data) {
    const gone = el("div", "gone");
    gone.textContent = "the picture from this run is not kept after a restart";
    return panelBlock("image", gone);
  }
  const img = el("img", "act-img");
  img.src = `data:${image.mime || "image/png"};base64,${image.data}`;
  img.alt = "what the browser saw";
  return panelBlock("image", img);
}

/** One browser action on a line: what it did, and to what. */
function stepLine(step) {
  const at = step?.selector || step?.url || (step?.x !== undefined ? `${step.x},${step.y}` : "");
  const more = step?.text ?? (step?.ms !== undefined ? `${step.ms} ms` : "");
  return [String(step?.action ?? ""), at, more].filter(Boolean).join(" ");
}

/** The words a tool said, once the daemon has parsed them out of its result. */
const actOutput = (payload) => (typeof payload.output === "string" ? payload.output : "");

/** A unified diff is worth colouring wherever a tool produced one. */
const looksLikeDiff = (text) => /^(diff --git |--- a\/|@@ )/m.test(String(text || ""));

/**
 * What the sheet draws for one call. Each tool says how its input reads and how its output reads, so
 * a shell command is a command and a file is text with line numbers, rather than a JSON dump of a
 * result object with every newline escaped into it.
 */
const ACT_VIEWS = {
  bash(payload, args, cut, add) {
    if (typeof args.command === "string") add(panelSection("command", `$ ${args.command}`, cut.has("args")));
    const said = actOutput(payload);
    if (!said) return;
    add(
      looksLikeDiff(said)
        ? panelBlock("diff", panelDiff(said), cut.has("output"))
        : panelBlock("output", panelCode(said), cut.has("output")),
    );
  },
  edit(payload, args, cut, add) {
    add(panelFields([["path", args.path ?? args.file_path]]));
    // pi hands the change over as a diff already; the arguments are the fallback for a run without one.
    const diff = typeof payload.diff === "string" && payload.diff ? payload.diff : diffFromEdits(args.edits);
    if (diff) add(panelBlock("diff", panelDiff(diff), cut.has("diff") || cut.has("args")));
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
  write(payload, args, cut, add) {
    add(panelFields([["path", args.path ?? args.file_path]]));
    if (typeof args.content === "string" && args.content) add(panelBlock("content", panelCode(args.content), cut.has("args")));
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
  read(payload, args, cut, add) {
    const offset = Number(args.offset);
    const limit = Number(args.limit);
    const range = Number.isFinite(offset) ? `${offset}${Number.isFinite(limit) ? `–${offset + limit - 1}` : "+"}` : "";
    add(panelFields([["path", args.path ?? args.file_path], ["lines", range]]));
    add(panelPicture(payload));
    const said = actOutput(payload);
    if (said) add(panelBlock("output", panelCode(said, Number.isFinite(offset) ? offset : 1), cut.has("output")));
  },
  board_source(payload, args, cut, add) {
    add(
      panelFields([
        ["path", args.path],
        ["line", Number.isFinite(Number(args.line)) ? args.line : ""],
        ["title", args.title],
        ["key", args.key],
      ]),
    );
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
  board_note(payload, args, cut, add) {
    add(panelFields([["title", args.title], ["key", args.key]]));
    // The note is markdown that the board draws anyway, so the sheet draws the card the call wrote.
    if (typeof args.markdown === "string" && args.markdown) {
      const note = el("div", "act-note");
      note.appendChild(renderMarkdown(args.markdown));
      add(panelBlock("note", note, cut.has("args")));
    }
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
  board_ask(payload, args, cut, add) {
    // A card may ask one question or several: the sheet reads the arguments, so it draws whichever
    // arrived as the tabs the card will draw.
    const asked = Array.isArray(args.questions) && args.questions.length ? args.questions : null;
    if (asked) {
      const list = el("ol", "act-options");
      for (const one of asked) {
        const row = el("li");
        row.textContent = `${one?.question ?? ""}${one?.multiple === true ? " (any of them)" : ""}`;
        list.appendChild(row);
      }
      add(panelBlock("questions", list, cut.has("args")));
    } else {
      if (typeof args.question === "string") add(panelSection("question", args.question, cut.has("args")));
      const options = Array.isArray(args.options) ? args.options : [];
      if (options.length) {
        const list = el("ol", "act-options");
        for (const option of options) list.appendChild(el("li")).textContent = String(option);
        add(panelBlock("options", list));
      }
    }
    add(
      panelFields([
        ["title", args.title],
        ["tabs", asked ? String(asked.length) : ""],
        ["picks", args.multiple === true ? "any of them" : "one of them"],
        ["free text", args.allowFreeText === false ? "no" : "yes"],
      ]),
    );
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
  browser_screenshot(payload, args, cut, add) {
    const actions = Array.isArray(args.actions) ? args.actions : [];
    if (actions.length) add(panelSection("actions", actions.map(stepLine).join("\n")));
    add(panelPicture(payload));
    const said = actOutput(payload);
    if (said) add(panelSection("result", said, cut.has("output")));
  },
};

/**
 * A row saved before the daemon parsed tool results still holds the JSON dump of one, so a string
 * that is a result object is unpacked here: an old board reads like a new one, with no migration.
 */
function actParsed(payload) {
  const raw = payload.output;
  if (typeof raw !== "string" || !raw.trimStart().startsWith("{")) return payload;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return payload;
  }
  const content = Array.isArray(parsed?.content) ? parsed.content : null;
  if (!content) return payload;
  const text = content
    .filter((part) => part?.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("\n");
  const image = content.find((part) => part?.type === "image" && part.data);
  return {
    ...payload,
    output: text || raw,
    diff: payload.diff ?? parsed.details?.diff,
    exitCode: payload.exitCode ?? parsed.structuredContent?.exit_code,
    ...(image && !payload.images ? { images: [{ mime: image.mimeType || "image/png", data: image.data }] } : {}),
  };
}

/** Prose in the sheet: wrapped, readable, no monospace and no gutter. */
function panelProse(text) {
  const box = el("div", "act-prose");
  box.textContent = String(text);
  return box;
}

function paintActPanel(row) {
  const payload = actParsed(row);
  const args = payload.args && typeof payload.args === "object" ? payload.args : {};
  actPanelName.textContent =
    payload.kind === "reply" ? "answer" : payload.kind === "thinking" ? "thinking" : payload.tool || "tool";
  const took =
    typeof payload.durationMs === "number"
      ? payload.durationMs
      : payload.status === "running"
        ? Date.now() - payload.startedAt
        : 0;
  const exit = Number.isFinite(payload.exitCode) ? `exit ${payload.exitCode}` : "";
  const tokens =
    payload.kind === "thinking" && typeof payload.tokens === "number"
      ? `${payload.tokensEstimated ? "~" : ""}${payload.tokens} tok`
      : "";
  actPanelMeta.textContent = [payload.status, exit, tokens, payload.truncated ? "truncated" : "", took ? rowClock(took) : ""]
    .filter(Boolean)
    .join(" · ");
  const cut = new Set(payload.cut || []);
  const parts = [];
  const add = (node) => {
    if (node) parts.push(node);
  };
  const view = payload.kind === "tool" ? ACT_VIEWS[String(payload.tool || "")] : null;
  if (payload.kind === "thinking") {
    // The row carries the tail while it streams and the whole block once it ends, so the sheet draws
    // the whole one and never the tail beside it.
    const body = typeof payload.thinking === "string" && payload.thinking ? payload.thinking : actOutput(payload);
    add(panelBlock("thinking", body ? panelProse(body) : null, cut.has("thinking") || cut.has("output")));
  } else if (view) {
    view(payload, args, cut, add);
  } else {
    if (payload.args !== undefined) {
      // The server hands arguments over as an object, or as their JSON when it had to cut them.
      const text = typeof payload.args === "string" ? payload.args : JSON.stringify(payload.args, null, 2);
      add(panelSection("input", text || "", cut.has("args")));
    }
    add(panelPicture(payload));
    for (const [field, title] of [
      ["log", "log"],
      ["output", "output"],
      ["thinking", "thinking"],
      ["text", "answer"],
    ]) {
      const text = payload[field];
      if (typeof text !== "string" || !text) continue;
      add(panelSection(title, text, cut.has(field)));
    }
  }
  if (!parts.length) {
    const gone = el("div", "gone");
    gone.textContent = "nothing kept for this row";
    parts.push(gone);
  }
  // A row that is still streaming repaints four times a second, and a sheet that jumped back to the
  // top with every paint could not be read: the reader keeps their place, and a reader already at the
  // bottom follows the newest text.
  const atBottom = actPanelBody.scrollHeight - actPanelBody.scrollTop - actPanelBody.clientHeight < 40;
  const kept = actPanelBody.scrollTop;
  actPanelBody.replaceChildren(...parts);
  actPanelBody.scrollTop = atBottom ? actPanelBody.scrollHeight : kept;
}

async function fetchActDetail(id) {
  actPanelAskedAt = Date.now();
  let running = false;
  try {
    const response = await fetch(`/activity/${encodeURIComponent(id)}?${auth}`);
    // A slow answer for a panel the user already closed must not paint over the next one.
    if (actPanelId !== id) return;
    if (!response.ok) {
      // A missing payload is final: the row settled, was trimmed, or never had one, and nothing
      // will bring it back, so the panel stops asking.
      const why = el("div", "gone");
      why.textContent = (await response.text()).trim() || "no detail kept for this row";
      actPanelBody.replaceChildren(why);
      return;
    }
    const payload = await response.json();
    paintActPanel(payload);
    running = payload.status === "running";
  } catch {
    const why = el("div", "gone");
    why.textContent = "could not reach the board server";
    actPanelBody.replaceChildren(why);
    return;
  }
  // The loop drives itself: a tool that only streams an update never broadcasts a row, so a
  // timer armed from the board's stream would leave its panel frozen until the tool finished.
  if (running && actPanelId === id) {
    actPanelTimer = setTimeout(() => {
      if (actPanelId === id) void fetchActDetail(id);
    }, Math.max(0, 250 - (Date.now() - actPanelAskedAt)));
  }
}

function openActPanel(row) {
  if (!row) return;
  clearTimeout(actPanelTimer);
  actPanelId = row.id;
  actSheet.show({
    name: row.kind === "reply" ? "answer" : row.kind === "thinking" ? "thinking" : row.tool || "tool",
    meta: String(row.status || ""),
  });
  actPanelBody.replaceChildren();
  void fetchActDetail(row.id);
}

function closeActPanel() {
  if (!actSheet.isOpen()) return;
  const id = actPanelId;
  actPanelId = null;
  clearTimeout(actPanelTimer);
  actSheet.hide();
  // The row may have been rebuilt while the panel was up, so the focus goes to the one there now.
  actEls.get(id)?.focus();
}

/**
 * A thought's count leads, then its rate while it runs or the time it took once it ends. A tilde
 * means the number is our estimate rather than one the provider reported.
 */
function thoughtTiming(row) {
  const mark = row.tokensEstimated ? "~" : "";
  const tokens = typeof row.tokens === "number" ? `${mark}${row.tokens} tok` : "";
  const pace = row.status === "running" && row.rate ? `~${row.rate} tok/s` : "";
  const took = row.durationMs ? `${(row.durationMs / 1000).toFixed(row.durationMs < 1000 ? 2 : 1)}s` : "";
  return [tokens, pace || took].filter(Boolean).join(" · ");
}

/**
 * The live parts of a thinking row: its timing, the tail and the stamp the ticker reads. Patching
 * them in place keeps the dot's pulse running and leaves the user's text selection alone.
 */
function paintThought(node, row) {
  const timing = node.querySelector(".ms");
  timing.textContent = thoughtTiming(row);
  timing.title = row.tokensEstimated
    ? "thinking tokens estimated from the characters streamed, about four per token"
    : "thinking tokens reported by the provider";
  node.querySelector(".tail").textContent = thoughtTail(row.text);
  node.dataset.patchedAt = String(Date.now());
}

/**
 * A thought streams in paragraphs, so the rail keeps its newest lines and lets the CSS clamp hold
 * the height. Every newline costs a clamp line, so the newest five lines are kept whole and only a
 * very long line falls back to a character cut, which moves past a low surrogate so that no emoji
 * ends up as a box.
 */
function thoughtTail(text, keep = 180) {
  const flat = String(text || "").replace(/\s+$/, "");
  let tail = flat.split("\n").slice(-5).join("\n");
  if (tail.length > keep) {
    const start = tail.length - keep;
    tail = tail.slice(/[\uDC00-\uDFFF]/.test(tail[start]) ? start + 1 : start);
  }
  return tail.length < flat.length ? `…${tail}` : tail;
}

// Settled rows are filed under the thread card that wrote them (card id == thread id), collapsed
// by default. A row that arrives before its card lands is buffered in `pendingRows` until the card
// appears (open or closed). A running row stays only in its thread's canvas card live strip.
const pendingRows = new Map();
let heldRows = 0;

/** The rail's rows in the order they arrived, so the oldest is findable by its number. */
let railSeq = 0;

/** Find the open or closed card row that owns this thread's settled log. */
function cardRowFor(threadId) {
  if (!threadId) return null;
  return railRows.get(threadId) || railClosedRows.get(threadId) || null;
}

/** Move any buffered settled rows for `id` into the newly built card row, newest first. */
function flushPendingRows(id, rowEl) {
  const buffered = pendingRows.get(id);
  if (!buffered?.length) return;
  pendingRows.delete(id);
  const body = rowEl.querySelector(".rail-thread-body");
  if (!body) return;
  buffered.sort((a, b) => Number(b.dataset.seq || 0) - Number(a.dataset.seq || 0));
  for (const node of buffered) body.appendChild(node);
}

/** The oldest settled row across all card logs and buffered rows. */
function oldestRailRow() {
  let oldest = null;
  let at = Infinity;
  const check = (node) => {
    const seen = Number(node?.dataset.seq ?? NaN);
    if (node && seen < at) {
      oldest = node;
      at = seen;
    }
  };
  for (const row of railRows.values()) check(row.querySelector(".rail-thread-body")?.lastElementChild);
  for (const row of railClosedRows.values()) check(row.querySelector(".rail-thread-body")?.lastElementChild);
  for (const list of pendingRows.values()) {
    for (const node of list) check(node);
  }
  return oldest;
}

/** The log is a tail, not a history: the oldest settled row goes first, capped at 200. */
function trimRail() {
  while (heldRows > 200) {
    const row = oldestRailRow();
    if (!row) return;
    for (const [id, elem] of actEls) if (elem === row) actEls.delete(id);
    if (row.parentElement) {
      row.remove();
    } else {
      for (const [tid, list] of pendingRows) {
        const idx = list.indexOf(row);
        if (idx >= 0) {
          list.splice(idx, 1);
          if (!list.length) pendingRows.delete(tid);
          break;
        }
      }
    }
    heldRows--;
  }
}

function clearRailLog() {
  for (const row of railRows.values()) row.querySelector(".rail-thread-body")?.replaceChildren();
  for (const row of railClosedRows.values()) row.querySelector(".rail-thread-body")?.replaceChildren();
  pendingRows.clear();
  expandedCards.clear();
  actEls.clear();
  heldRows = 0;
  // A live row can sit in a card, so a replay empties those boxes as well as the log.
  for (const entry of byId.values()) entry.live?.replaceChildren();
  paintLive();
}

/**
 * The card a thread draws on: the card the daemon made with the thread's own id. A card the thread
 * wrote carries `answersWith.thread` as well, and `threadFacts` keeps whichever of them was painted
 * last, so that map must not be asked which card is the thread's own — a note the agent wrote is not
 * where its run is read. Only a hidden thread, which has no card of its own, is read through the card
 * it answers for.
 */
function cardOfThread(threadId) {
  if (!threadId) return null;
  const own = byId.get(threadId);
  if (own?.live) return own;
  for (const entry of byId.values()) {
    const data = entry.data || {};
    if (data.type === "sticky") continue;
    if (data.answersWith?.thread === threadId && entry.live) return entry;
  }
  return null;
}

/**
 * Whether this card is where a run is being read, which is the one card that wears a strip.
 *
 * A thread card is the run's own surface, so it is live while it answers. A card a hidden child answers
 * for is live while that child writes one of its turns, because the card is the only place the child is
 * read. A card a drawn thread owns is written by nobody — its question and its answer land on the
 * thread card — so an artifact of a busy thread must not wear a strip that looks like work there:
 * `answersWith.running` names that thread's whole run, and it is true for every card it ever made. That
 * is how a thread and the note it once wrote both came up saying `waiting`.
 */
function threadOn(entry) {
  const data = entry.data || {};
  if (data.type === "sticky") return data.status === "sent";
  return Array.isArray(data.turns) && data.turns.some((turn) => turn.streaming === true);
}

/** Whether this card's last turn is having its answer written right now. */
function answerArriving(entry) {
  const turns = Array.isArray(entry.data?.turns) ? entry.data.turns : [];
  const last = turns[turns.length - 1];
  return Boolean(last?.streaming && last?.reply);
}

/**
 * A run between two steps: the model is being prefilled, a network hop is being taken, or the answer is
 * being written, and no row has arrived to read. The wait row is the height of a running row, so the
 * answer above it stays where it is when one step settles and the next arrives, and its blinking caret
 * is what says the run is still going.
 */
function waitRow(word) {
  const node = el("div", "act wait running");
  node.dataset.status = "running";
  node.title = "the run is going and no step has started";
  const top = el("div", "top");
  top.appendChild(el("span", "dot"));
  const name = el("span", "name");
  name.textContent = word;
  top.appendChild(name);
  const caret = el("span", "caret");
  caret.setAttribute("aria-hidden", "true");
  top.appendChild(caret);
  top.appendChild(el("span", "ms"));
  node.appendChild(top);
  // The lines a running row gives to what it is working on, left empty: their height is the point.
  node.appendChild(el("div", "target"));
  return node;
}

/**
 * Whether a card is showing a live step, and what fills its strip while it shows none. The card keeps
 * its own height and the column scrolls, so a field that grows under the answer moves nothing else on
 * the board; and the strip is one row tall whether it holds a step or a wait row, so a step settling
 * does not move the answer either.
 */
function paintLive() {
  for (const entry of byId.values()) {
    if (!entry.live) continue;
    const on = threadOn(entry);
    const wait = entry.live.querySelector(".act.wait");
    const step = [...entry.live.children].some((node) => !node.classList.contains("wait"));
    if (on && !step) {
      const word = answerArriving(entry) ? "answering" : "waiting";
      if (wait) wait.querySelector(".name").textContent = word;
      else entry.live.appendChild(waitRow(word));
    } else if (wait) {
      wait.remove();
    }
    entry.card.classList.toggle("live", on);
  }
}

/** Every row that is still running, wherever it is drawn: the count the rail head and the tab show. */
function runningCount() {
  let running = 0;
  for (const node of actEls.values()) if (node.dataset.status === "running") running++;
  return running;
}

/**
 * Where a running row is read: its thread's canvas card live strip while that card is open, and
 * off-DOM in `actEls` when its card is closed.
 */
function homeRunning(node) {
  const card = cardOfThread(node.dataset.thread);
  if (!card) {
    if (node.parentElement) node.remove();
    return;
  }
  const box = card.live;
  if (node.parentElement !== box) box.prepend(node);
}

/**
 * A snapshot replays its activity rows before the cards that should hold them, so a row can arrive at a
 * board with nowhere to live yet. This runs after every repaint, when the board knows which card draws
 * which thread, and puts the rows that are still running where they belong.
 */
function homeLiveRows() {
  for (const node of actEls.values()) if (node.dataset.status === "running") homeRunning(node);
  paintLive();
}

function applyActivity(row) {
  // A row that just settled gets one fetch, the one that carries its full output. A running row
  // is polled by fetchActDetail itself.
  if (actPanelId === row.id && row.status !== "running") {
    clearTimeout(actPanelTimer);
    void fetchActDetail(row.id);
  }
  const previous = actEls.get(row.id);
  // A thought patches four times a second while its status stays put. Rebuilding the node would
  // restart the dot's pulse and drop a text selection, so it is updated where it stands.
  if (previous && row.kind === "thinking" && previous.dataset.status === row.status) {
    homeRunning(previous);
    paintThought(previous, row);
    return;
  }
  const card = row.status === "running" ? cardOfThread(row.thread?.id) : null;
  const node = actRow(row, card !== null);
  // The row carries when it arrived, so trimming can find the oldest one.
  node.dataset.seq = String(++railSeq);
  if (previous) {
    const wasSettled = previous.dataset.status !== "running";
    if (previous.parentElement) {
      previous.remove();
    } else if (wasSettled) {
      for (const [tid, list] of pendingRows) {
        const idx = list.indexOf(previous);
        if (idx >= 0) {
          list.splice(idx, 1);
          if (!list.length) pendingRows.delete(tid);
          break;
        }
      }
    }
    if (wasSettled) heldRows = Math.max(0, heldRows - 1);
  }
  actEls.set(row.id, node);
  if (row.status === "running") {
    homeRunning(node);
  } else {
    const threadId = row.thread?.id || "";
    const ownerRow = cardRowFor(threadId);
    const body = ownerRow && !ownerRow.classList.contains("no-log") ? ownerRow.querySelector(".rail-thread-body") : null;
    if (body) {
      body.prepend(node);
    } else if (threadId) {
      const held = pendingRows.get(threadId) ?? [];
      held.push(node);
      pendingRows.set(threadId, held);
    }
    if (body || threadId) {
      heldRows++;
      trimRail();
    }
  }
  paintLive();
  syncTicker();
}

// ---------- composer -----------------------------------------------------
// Every thread card carries a field, so a message is written where its answer will be read and the
// field is always there rather than moving to whichever card was clicked last. A card that is only
// named in a message never grows one: it joins a neighbouring field as a reference, and one message
// can name several.
const composerTpl = document.getElementById("composerTpl");
const composerHome = document.getElementById("composerHome");
const footHint = document.getElementById("footHint");
let footTimer = 0;
const statCtx = document.getElementById("statCtx");
const statCtxValue = document.getElementById("statCtxValue");
/** Every field on the board, by the card it belongs to. `""` is the bottom bar of a one-session board. */
const composers = new Map();
/** How many cards one message may name; the daemon quotes at most this many. */
const MAX_NAMED = 8;
/** The field the keyboard was last in: where a hint lands, and where a reference is added. */
let activeComposer = null;
/** A note that outranks the usual hint until it has been read. */
let hintTimer = null;

/** The card a field belongs to, or null for the bottom bar. */
const cardOf = (inst) => (inst ? inst.entry : null);

/** The field built for a card, if that card has one. */
const composerOf = (entry) => (entry ? composers.get(entry.id) ?? null : null);

/** A field the board will still send through: an ended thread answers nothing. */
const fieldUsable = (inst) => {
  const held = cardOf(inst);
  // A thread card says `stopped` when its thread has ended; nothing else a thread card shows does.
  return !held || held.data?.status !== "stopped";
};

function dictationTarget(inst) {
  return inst.key && composers.get(inst.key) === inst && inst.root.isConnected && fieldUsable(inst) &&
    !inst.msg.disabled && !inst.msg.readOnly && (!mobileOn() || mobileId === inst.key);
}

function syncDictation(inst) {
  const usable = inst.entry?.data.type === "sticky" && fieldUsable(inst) && !inst.msg.disabled && !inst.msg.readOnly;
  if (!usable) dictation.cancel(inst);
  // Configuration applies to the next socket; keep the stop control on an active recording.
  inst.mic.hidden = !usable || !dictation.available || !(dictation.owns(inst) || boardMetaCache.dictationAvailable === true);
}

function dictationStatus(inst, phase, hint, bad) {
  inst.mic.dataset.state = phase;
  inst.mic.title = phase === "idle" ? "dictate into this draft" : hint;
  inst.send.disabled = phase !== "idle";
  inst.dictationHint = phase === "idle" ? "" : hint;
  if (phase === "idle") syncDictation(inst);
  if (hint && phase === "idle") hintLine(hint, bad, inst);
  else sayHint(inst, phase === "idle" && !linkUp ? "offline" : hint, phase === "idle" && !linkUp);
}

function insertDictation(inst, text) {
  if (!dictationTarget(inst)) return false;
  const field = inst.msg;
  const draft = field.value;
  const atEnd = document.activeElement === field && field.selectionStart === draft.length && field.selectionEnd === draft.length;
  // Dictation ends as text here. If Pi supports native audio, attach it at explicit Send instead of inserting a transcript.
  const separator = draft && !/\s$/.test(draft) ? " " : "";
  field.setRangeText(separator + text, draft.length, draft.length, "preserve");
  if (/^[!/]/.test(field.value) && !field.value.includes("\n")) field.setRangeText(" ", 0, 0, "preserve");
  if (atEnd) field.setSelectionRange(field.value.length, field.value.length);
  // Keep the draft as prose even if a later edit removes the protective space or joins two lines.
  inst.dictated = true;
  if (atInst === inst) closeAtPick();
  if (cmdInst === inst) closeCmdPick();
  growComposer(inst);
  return true;
}

/** The same field, only if the board can still send through it. */
const usableField = (inst) => (inst && fieldUsable(inst) ? inst : null);

/** The field that holds the caret, if one does. `activeComposer` is the last one used, which is not the same. */
function focusedComposer() {
  const caret = document.activeElement;
  return caret && activeComposer && activeComposer.root.contains(caret) ? activeComposer : null;
}

/**
 * The field the human wrote in last, while it is still on the board. A card read after a message was
 * written belongs to that message, which is what lets one thread name a card of another.
 */
function lastComposer() {
  if (!activeComposer) return null;
  if (!activeComposer.key) return activeComposer;
  const held = composers.get(activeComposer.key);
  return held === activeComposer && byId.has(activeComposer.key) && fieldUsable(held) ? held : null;
}

/**
 * The field a board offers when nothing has been written in yet: the bottom bar of a one-session board,
 * or the newest thread's field, which is the one the human is most likely working in. The note under the
 * field says where the card went, so a wrong guess costs one chip and not a lost message.
 */
function boardField() {
  const bar = document.body.classList.contains("threads") ? null : composers.get("");
  if (bar) return bar;
  const fields = [...composers.values()].filter((inst) => inst.key && byId.has(inst.key) && fieldUsable(inst));
  const newest = fields.reduce(
    (best, inst) => (best && Number(best.entry?.data?.at ?? 0) >= Number(inst.entry?.data?.at ?? 0) ? best : inst),
    null,
  );
  return newest;
}

/**
 * A field grows with its words and stops at ten of them, where it scrolls inside itself. The height is set
 * from the text and the box's own CSS clamps it, so the field's corner, the height of the card it sits in
 * and the window all keep the last word. One function serves the bottom bar and every card, so the two
 * behave alike.
 */
function growComposer(inst) {
  const field = inst.msg;
  // Whether the box holds words, and whether the last one has just left it. An empty box goes back to the
  // height its CSS gives it at that moment only: a drag the human made on a box that never had words stays,
  // because no clear has happened to hand the sizing back. A clear lands even while the corner is held.
  const words = field.value !== "";
  if (!words && inst.dictated) inst.dictated = false;
  const emptied = inst.filled && !words;
  inst.filled = words;
  if (emptied) {
    inst.dragged = false;
    field.style.removeProperty("height");
    return;
  }
  // A press on the field's corner may be a drag, so the box belongs to the human until it is released.
  if (inst.cornerPress) return;
  if (!words) return;
  // A corner the human dragged is their layout, so the words stop resizing this field while it holds them.
  if (inst.dragged) return;
  // `auto` first, so the box measures the words rather than the height it already holds. `scrollHeight`
  // counts the padding and not the border, and the height written here is the border box.
  field.style.height = "auto";
  const edge = getComputedStyle(field);
  const border = (parseFloat(edge.borderTopWidth) || 0) + (parseFloat(edge.borderBottomWidth) || 0);
  field.style.height = `${field.scrollHeight + border}px`;
}

/**
 * One field, built once per thread card and once for the bottom bar a one-session board keeps. Its
 * whole state lives here, so two cards never share a draft, an attachment or a reference.
 */
function makeComposer(entry) {
  const key = entry ? entry.id : "";
  if (composers.has(key)) return composers.get(key);
  const root = composerTpl.content.firstElementChild.cloneNode(true);
  // The card the field belongs to, on the element itself: a card dropped on the field is found by the
  // element under the pointer, and this is how that element names its field.
  root.dataset.composer = key;
  const inst = {
    key,
    entry: entry ?? null,
    root,
    msg: root.querySelector(".msg"),
    mic: root.querySelector(".dictate"),
    send: root.querySelector(".send"),
    stopBtn: root.querySelector(".stop"),
    hintEl: root.querySelector(".hintline"),
    usage: root.querySelector(".usage"),
    refRow: root.querySelector(".refs"),
    paths: root.querySelector(".paths"),
    shots: root.querySelector(".shots"),
    forkBtn: root.querySelector(".fork"),
    pickModeBtn: root.querySelector(".mode-pick"),
    pickPathBtn: root.querySelector(".path-pick"),
    modelBtn: root.querySelector(".model-pick"),
    thinkBtn: root.querySelector(".think-pick"),
    ctxBtn: root.querySelector(".ctx-btn"),
    ctxLabel: root.querySelector(".ctx-label"),
    cmdBtn: root.querySelector(".cmd-pick"),
    // A fork asks a new thread instead of the one that answers the card, and is one send's choice.
    forkNext: false,
    // Whether the human dragged the field's corner: their height wins over the one the words ask for.
    dragged: false,
    // Whether a press is on that corner right now, which is a drag until it is released.
    cornerPress: false,
    // Whether the field holds words, so the clear that empties it is seen as the change it is.
    filled: false,
    // The thread whose compaction is in flight, so the meter says so until the figures come back.
    compacting: "",
    // A run this field has already been asked to stop, so the next press of the same run kills it.
    stopping: false,
    /**
     * What the `/` menu last read for this field: the commands pi offers its thread, the reason they
     * could not be read, and the rows on screen with the one the arrows are on. It lives here because
     * it is about the thread this field talks to, and two cards must never share it.
     */
    cmds: [],
    cmdTrouble: "",
    cmdRows: [],
    cmdEls: [],
    cmdAt: -1,
    /**
     * Whether the human shut the menu with Escape while the `/` draft that opened it still stands: the
     * next keystroke must not open it again until that draft stops being the one they dismissed.
     */
    cmdMute: false,
    /** The cards this message names beside the one it is written in. */
    named: [],
    /**
     * The commands this message carries, in the order their chips sit: the names `GET /commands` gave,
     * because the daemon resolves each one itself when the message goes.
     */
    commands: [],
    /** Images pasted or dropped into this field, and paths picked for it: both travel with the message. */
    images: [],
    /**
     * The pastes and drops still being read, which a send waits for so the picture or the file it was
     * about goes with the message rather than being left behind in the field.
     */
    pending: [],
    picked: new Map(),
  };
  inst.quota = el("span", "quota-summary");
  inst.quota.hidden = true;
  root.append(inst.quota);
  inst.commandOutput = el("pre", "command-output");
  inst.commandOutput.hidden = true;
  root.querySelector(".type").append(inst.commandOutput);
  wireComposer(inst);
  composers.set(key, inst);
  return inst;
}

/** Everything the field does: typing, sending, the chips that choose how it answers, and the pickers. */
function wireComposer(inst) {
  // The keyboard and the board agree on which card is current: a focus landing in the field makes its
  // card the one being read.
  inst.root.addEventListener("focusin", () => {
    activeComposer = inst;
    if (inst.entry) selectCard(inst.entry.card);
    paintReferenceRings();
  });
  inst.root.addEventListener("focusout", (event) => {
    // A press on one of the field's own buttons is not a leaving: the chips it names stay ringed.
    if (event.relatedTarget && inst.root.contains(event.relatedTarget)) return;
    paintReferenceRings();
    // A field that gave the keyboard away takes its `@` list with it; what was typed stays.
    if (atInst === inst) closeAtPick();
  });
  inst.msg.addEventListener("keydown", (event) => {
    // Candidate selection belongs to the IME, including browsers that report it as key code 229.
    if (event.isComposing || event.keyCode === 229) return;
    // The `@` list owns the keys it puts on screen: Enter takes its row, Escape shuts it without
    // giving the keyboard back, and neither may reach the send and blur below.
    if (atPickKey(inst, event)) return;
    // Bare Enter submits an exact /reload even while the picker is still opening. Shift+Enter stays a newline.
    if (event.key === "Enter" && !inst.dictated && /^\/reload[ \t]*$/.test(inst.msg.value) && cardOf(inst)) {
      if (event.shiftKey) return;
      event.preventDefault();
      if (!event.ctrlKey && !event.altKey && !event.metaKey && !event.repeat) void sendMessage(inst);
      return;
    }
    if (cmdPickKey(inst, event)) return;
    // A `!` command is a terminal: a Tab that stands in one asks for a suggestion, and a Tab anywhere
    // else keeps the browser's meaning of walking the field along.
    if (tabInBang(inst, event)) return;
    if (event.key === "Escape") {
      // The field keeps what was written: Escape gives the keyboard back to the board, and the ×
      // on a reference is what drops it.
      event.preventDefault();
      event.stopPropagation();
      inst.msg.blur();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      // A held Enter must not submit newly transcribed words when the send lock disappears.
      if (!event.repeat || !inst.dictated) void sendMessage(inst);
    }
  });
  inst.msg.addEventListener("input", (event) => {
    // Undo/redo can bring old dictated words back after the draft was cleared. A freshly typed
    // command marker that replaces the entire draft, on the other hand, carries none of those words.
    if (inst.dictated !== undefined && /^(historyUndo|historyRedo)$/.test(event.inputType)) inst.dictated = true;
    if (inst.dictated && event.inputType === "insertText" && !event.isComposing &&
        (event.data === "!" || event.data === "/") && inst.msg.value === event.data) inst.dictated = false;
    typedInAtPick(inst);
    typedInCmdPick(inst);
    growComposer(inst);
  });
  // How tall the words have to be depends on the width they wrap at, so a window resize, a dragged rail
  // and a card whose height changed are all measured again from the text. A notification where only the
  // height moved is this script's own write or the human's drag, and neither asks for another grow.
  let fieldWidth = 0;
  // It is kept on the field, so a card that leaves the board lets go of the field this measures.
  inst.growWatch = new ResizeObserver(() => {
    if (inst.msg.offsetWidth === fieldWidth) return;
    fieldWidth = inst.msg.offsetWidth;
    growComposer(inst);
  });
  inst.growWatch.observe(inst.msg);
  // The field's own corner is the human's, and their drag beats the words. The press is the only proof
  // that the height about to change is theirs rather than this script's, so it is recorded here and read
  // at the end of it: a press that leaves the box at a different height was a drag, and a press that moved
  // nothing is a caret, which keeps the growth. A drag changes the width with the height, so the measure
  // above is held off until the press ends as well, or the two would fight over the box.
  inst.msg.addEventListener("pointerdown", (event) => {
    const box = inst.msg.getBoundingClientRect();
    // The corner the browser draws its grip in, with a little either way; anywhere else is a caret.
    if (event.clientX < box.right - 18 || event.clientY < box.bottom - 18) return;
    // One press at a time: a second finger on the corner would leave its listeners behind on the window.
    if (inst.cornerPress) return;
    const was = box.height;
    const pointer = event.pointerId;
    // The words the press started on: a press whose words leave is a send's clear, not a drag.
    const hadWords = inst.msg.value !== "";
    inst.cornerPress = true;
    // One press ends once: its own pointer's release, a cancel, or the window losing the pointer when the
    // release never comes. A press left open would hold the growth off for good, so whichever arrives
    // first takes the box back and the others do nothing.
    const end = (up) => {
      if (!inst.cornerPress || (up && up.pointerId !== pointer)) return;
      inst.cornerPress = false;
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      removeEventListener("blur", lost);
      // A box the human left at another height is theirs, unless its words were cleared under the press:
      // that clear already gave the height back, and the one left behind is the resting one.
      const emptied = hadWords && inst.msg.value === "";
      if (!emptied && Math.abs(inst.msg.getBoundingClientRect().height - was) > 1) {
        inst.dragged = true;
        return;
      }
      // Nothing was dragged, so the words are asked again: the width may have moved under the press.
      growComposer(inst);
    };
    const lost = () => end(null);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
    addEventListener("blur", lost);
  });
  inst.msg.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])].filter(isPicture);
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) takePicture(inst, file);
  });
  // A file dragged from the desktop lands on the field the same way a paste does. A browser hands over
  // the bytes and no path, so a picture joins the message as a picture and anything else is copied to the
  // daemon's temp folder, where the message names the path the agent reads.
  const dragsFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
  // A drag that walks over the field's own buttons leaves the field and comes back as it goes, so the
  // pointer's place is what says whether the mark stays up rather than the leaving itself.
  const within = (event) => {
    const box = inst.root.getBoundingClientRect();
    return event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
  };
  inst.root.addEventListener("dragover", (event) => {
    if (!dragsFiles(event)) return;
    // Without this the browser leaves the page and opens the file, and the board goes with it.
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    inst.root.classList.add("dropping");
  });
  inst.root.addEventListener("dragleave", (event) => {
    if (within(event)) return;
    inst.root.classList.remove("dropping");
  });
  inst.root.addEventListener("drop", (event) => {
    if (!dragsFiles(event)) return;
    event.preventDefault();
    inst.root.classList.remove("dropping");
    // The caret follows the drop: the words typed next are about the file that just landed here.
    inst.msg.focus();
    takeDropped(inst, event.dataTransfer);
  });
  if (inst.entry) dictation.bindButton(inst, inst.mic, mobileOn);
  inst.send.addEventListener("click", () => void sendMessage(inst));
  inst.stopBtn.addEventListener("click", () => void stopRun(inst));
  inst.forkBtn.addEventListener("click", () => {
    inst.forkNext = !inst.forkNext;
    paintFork(inst);
    paintHint(inst);
  });
  inst.pickModeBtn.addEventListener("click", () => void openPick("mode", inst.pickModeBtn, false, inst));
  inst.pickPathBtn.addEventListener("click", () => void openPick("path", inst.pickPathBtn, false, inst));
  // A flow chip shows its drawing to a pointer and to the keyboard alike, and the row of chips keeps its
  // size either way. `auto` has nothing drawn, so it answers with no panel.
  inst.pickPathBtn.addEventListener("mouseenter", () => void showFlowPeek(inst));
  inst.pickPathBtn.addEventListener("mouseleave", hideFlowPeek);
  // A press focuses the button on its way to the picker, which opens where the drawing would sit, so only
  // the focus a keyboard gives asks for the drawing.
  inst.pickPathBtn.addEventListener("focus", () => {
    if (inst.pickPathBtn.matches(":focus-visible")) void showFlowPeek(inst);
  });
  inst.pickPathBtn.addEventListener("blur", hideFlowPeek);
  inst.modelBtn.addEventListener("click", () => void openPick("model", inst.modelBtn, false, inst));
  inst.thinkBtn.addEventListener("click", () => void openPick("thinking", inst.thinkBtn, false, inst));
  inst.ctxBtn.addEventListener("click", () => void compactField(inst));
  // A command runs in the thread behind a card, so a field with no card of its own has none to offer.
  inst.cmdBtn.hidden = !cardOf(inst);
  inst.cmdBtn.addEventListener("click", () => {
    if (!allowsCommandChips(inst)) return;
    // The menu answers this field, so it becomes the one the board is working with, the way the files
    // chip makes its own field current: a hint that lands while the list is up then lands here.
    activeComposer = inst;
    openCmdPick(inst, true);
  });
}

// A board with a single session behind it keeps one field in the bottom bar. A board of threads hides
// the bar: every thread card carries its own field, built where the card is.
composerHome.appendChild(makeComposer(null).root);
// The bar is a fixed overlay and the board's viewport stops above it, so a field that grows with its words
// must not end up over the cards: the bar's own measured height is the bottom inset the viewport reads.
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--composer-h", `${composerHome.offsetHeight}px`);
}).observe(composerHome);
// A file dropped anywhere but a field would otherwise open in the tab and take the whole board with it,
// and the board is a page the human did not ask to leave. The browser's own handling is turned off for
// the page, and a drop that landed nowhere says where one lands.
window.addEventListener("dragover", (event) => {
  if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
  event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
  // A field took it already: the composer's own listener ran on the way up, and its press stands.
  const landed = event.defaultPrevented;
  event.preventDefault();
  if (!landed) footNote("drop a file on a message field", true);
});

// ---------- hints ---------------------------------------------------------
/**
 * The line under the buttons, and it is left empty unless there is something to report: the mode chip
 * already names what a send would do and its tooltip explains it, so a word describing that is room
 * taken for nothing. `hidden` is what makes an empty line cost the row neither width nor gap.
 */
function sayHint(into, text, bad = false) {
  if (into.dictationHint) {
    text = into.dictationHint;
    bad = false;
  }
  // Off the accessibility tree first, so the words go into a live region the reader can already see.
  into.hintEl.hidden = !text;
  into.hintEl.textContent = text;
  into.hintEl.classList.toggle("bad", bad);
}

/**
 * What the field has to say under its buttons. A stream that is down leaves the field readable on
 * purpose, so the one standing word kept is the line saying the send would not arrive.
 */
function paintHint(inst) {
  // A card answers for itself: `sent` is its thread answering, the same status its strip reads. The
  // board-wide flag is what the bottom bar has, since it speaks for every thread at once.
  const held = cardOf(inst);
  const running = held ? held.data?.status === "sent" : metaRunning === true;
  // A run that ended is the end of the stop that did not land either, so a later press stops the run
  // that is there then instead of killing a child that is already gone.
  if (!running) inst.stopping = false;
  // The stop is on screen only while there is something to stop, and says on what scale it acts: a
  // thread card stops its own run, the bottom bar has no card and stops the whole board.
  inst.stopBtn.hidden = !running;
  inst.stopBtn.title = cardOf(inst) ? "stop this card's run — press again to kill it" : "stop every run on this board";
  sayHint(inst, linkUp ? "" : "offline", !linkUp);
}

/** Every field on the board, because a run boundary changes what all of them would do. */
function paintComposer() {
  for (const inst of composers.values()) paintHint(inst);
}

/**
 * Stop the run this field stands beside, and kill it when the stop did not land: the second press of
 * one run asks for the kill. The bottom bar has no card of its own, so its press stops every run on
 * the board, and there is no child for a second press to kill.
 */
async function stopRun(inst) {
  if (inst.stopBtn.disabled) return;
  const card = cardOf(inst);
  const kill = card ? inst.stopping === true : false;
  inst.stopping = kill ? false : Boolean(card);
  inst.stopBtn.disabled = true;
  try {
    const response = await fetch(`/${kill ? "kill" : "stop"}?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(card ? { cardId: card.id } : {}),
    });
    if (!response.ok) {
      inst.stopping = false;
      hintLine((await response.text()).slice(0, 80) || response.statusText, true, inst);
      return;
    }
    hintLine(kill ? "killed" : "stopping…", false, inst);
  } catch {
    // A socket the browser thought was alive can be closed under it, and nothing was stopped then.
    inst.stopping = false;
    hintLine("board connection lost — reload the page", true, inst);
  } finally {
    inst.stopBtn.disabled = false;
  }
}

/**
 * Something the board did rather than the field: say it, then go back to what the field has to report
 * on its own, which is usually nothing. Nothing to say it in — a board with no thread card on it — and
 * the footer says it instead, because that is on screen whatever the board is doing.
 */
function hintLine(text, bad = false, inst = activeComposer) {
  const into = inst && composers.has(inst.key) ? inst : activeComposer;
  if (!into) return footNote(text, bad);
  sayHint(into, text, bad);
  clearTimeout(hintTimer);
  hintTimer = setTimeout(paintComposer, 6000);
}

/** One line in the footer, which is on screen whatever the fields are doing. */
function footNote(text, bad = false) {
  if (!footHint) return;
  footHint.textContent = text;
  footHint.classList.toggle("bad", bad);
  clearTimeout(footTimer);
  footTimer = setTimeout(() => {
    footHint.textContent = "";
  }, 8000);
}

// Compaction is the agent's own housekeeping, so the board asks the session for it and reports
// what came back. The server refuses while a run is in flight: compaction aborts that run first.
statCtx.addEventListener("click", async () => {
  statCtx.disabled = true;
  hintLine("compacting…");
  try {
    const response = await fetch(`/compact?${auth}`, { method: "POST" });
    if (!response.ok) hintLine((await response.text()).trim() || "could not compact", true);
  } catch {
    hintLine("could not reach the board server", true);
  } finally {
    statCtx.disabled = false;
  }
});

// ---------- the context meter in a field ----------------------------------
// A field answers for the thread whose card holds it, and that thread's context is the number a
// compaction changes, so the button that presses it sits in the row of buttons beside the field
// rather than in the header. See `answeringRuntime` for what answers a field.
/** Half the window is where the number turns from a statistic into a warning. */
const CTX_HOT = 50;
/** Near the edge the same heat goes red: the next answer is the one at risk. */
const CTX_FULL = 80;

/**
 * What answers this field. A thread card carries its own runtime; the bottom bar of a one-session
 * board has nothing under it, and its chips speak for the board's defaults instead.
 */
function runtimeOf(data) {
  return data?.type === "sticky" ? data : data?.answersWith ?? null;
}

function answeringRuntime(inst = activeComposer) {
  return runtimeOf(cardOf(inst)?.data);
}

function allowsCommandChips(inst) {
  const runtime = answeringRuntime(inst) ?? boardConfig;
  return runtime.capabilities?.commandChips ?? runtime.harness !== "agy";
}

// Quota is account-wide: all cards and the model picker share one read.
let quotaSummary = "";
let quotaRead;
let quotaReadAt = -Infinity;

function rememberQuota(summary) {
  quotaReadAt = Date.now();
  quotaSummary = summary;
  for (const inst of composers.values()) paintComposerQuota(inst);
  paintFooter();
  return summary;
}

function readAgyQuota() {
  if (quotaRead) return quotaRead;
  if (Date.now() - quotaReadAt < 60_000) return Promise.resolve(quotaSummary);
  quotaRead = fetch(usageUrl({ harness: "agy", auth })).then(async (response) => {
    await checkResponse(response);
    return formatQuotaSummary(await response.json()) || "No quota reported";
  }).catch(error => `Could not read quota: ${error.message || error}`)
    .then(rememberQuota).finally(() => { quotaRead = null; });
  return quotaRead;
}

function quotaLabel(runtime) {
  if (!runtime?.capabilities?.quota) return "";
  void readAgyQuota();
  return `Ultra · ${quotaSummary || "loading quota…"}`;
}

function paintComposerQuota(inst) {
  const label = quotaLabel(answeringRuntime(inst));
  inst.quota.hidden = !label;
  inst.quota.textContent = label;
  inst.quota.title = label;
}

/** The context of the thread this field talks to, against the window it talks into. */
function answeringCtx(inst) {
  const held = cardOf(inst);
  if (!held) return null;
  const runtime = runtimeOf(held.data);
  if (!runtime) return null;
  const stats = runtime.stats ?? {};
  const context = Number(stats.context) || 0;
  const max = Number(stats.contextMax) || 0;
  // The daemon divides for the same reason the footer does; the ratio is the fallback for a board
  // written before it worked out the percentage itself.
  const said = stats.contextPercent ?? NaN;
  const percent = Number.isFinite(said) ? said : context && max ? (context / max) * 100 : NaN;
  const canCompact = runtime.capabilities?.compact ?? Boolean(context);
  if (!context && !canCompact) return null;
  return { cardId: held.id, context, max, percent, canCompact };
}

function paintCtx(inst) {
  const held = answeringCtx(inst);
  inst.ctxBtn.hidden = !held;
  if (!held) return;
  const known = Number.isFinite(held.percent);
  const percent = known ? Math.round(held.percent) : 0;
  const busy = inst.compacting === held.cardId;
  const shown = Math.max(0, Math.min(100, percent));
  inst.ctxBtn.disabled = busy || !held.canCompact;
  inst.ctxLabel.textContent = busy ? "compacting…" : known ? `ctx ${percent}%` : held.context ? `ctx ${compact(held.context)}` : "compact";
  inst.ctxBtn.style.setProperty("--fill", `${known ? shown : 0}%`);
  inst.ctxBtn.classList.toggle("hot", known && percent >= CTX_HOT && percent < CTX_FULL);
  inst.ctxBtn.classList.toggle("full", known && percent >= CTX_FULL);
  inst.ctxBtn.classList.toggle("working", busy);
  const size = held.context && held.max ? `ctx ${compact(held.context)}/${compact(held.max)}` : held.context ? `${compact(held.context)} context tokens` : "context usage not reported";
  inst.ctxBtn.title = `${size} · ${held.canCompact ? "compact the context while idle" : "manual compaction unavailable"}`;
  inst.ctxBtn.setAttribute("aria-label", inst.ctxBtn.title);
}

/**
 * The consumption figure in the field's own row: what the thread behind this field has spent, in
 * input and output tokens, requests and money — the per-thread figure the activity drawer used to
 * carry before the two drawers merged. pi reports no request counter of its own, so the count is
 * the thread's messages, the same number the footer names. The bottom bar has no thread of its
 * own and sums every thread instead. A thread that has not run yet still shows its zeros, so the
 * row keeps its width and the figure never pops in mid-typing.
 */
function paintUsage(inst) {
  const held = cardOf(inst);
  let stats;
  if (held) {
    stats = answeringRuntime(inst)?.stats ?? {};
  } else {
    stats = { input: 0, output: 0, messages: 0, cost: 0 };
    for (const thread of threadFacts.values()) {
      const own = thread.stats ?? {};
      stats.input += own.input ?? 0;
      stats.output += own.output ?? 0;
      stats.messages += own.messages ?? 0;
      stats.cost += own.cost ?? 0;
    }
  }
  const input = Number(stats.input) || 0;
  const output = Number(stats.output) || 0;
  const requests = Number(stats.messages) || 0;
  const cost = Number(stats.cost) || 0;
  const money = cost > 0 && cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
  const showCost = cost > 0 || (held ? !answeringRuntime(inst)?.capabilities?.quota
    : boardConfig.harness !== "agy" && ![...threadFacts.values()].some(thread => thread.hasQuota));
  inst.usage.textContent = `${compact(input)}/${compact(output)} tok. (${compact(requests)} req.)${showCost ? ` ~ ${money}` : ""}`;
  inst.usage.title = `Input ${input} tok · Output ${output} tok · ${requests} requests${showCost ? ` · ${money}` : ""}`;
}

async function compactField(inst) {
  const held = answeringCtx(inst);
  // One thread at a time, and only the button that is waiting says so: a compaction in another card
  // leaves this one working.
  if (!held?.canCompact || inst.compacting === held.cardId) return;
  inst.compacting = held.cardId;
  paintCtx(inst);
  footNote("compacting the context…");
  try {
    const response = await fetch(`/compact?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: held.cardId }),
    });
    if (!response.ok) throw new Error((await response.text()).trim() || response.statusText);
    const payload = await response.json();
    const before = Number(payload.tokensBefore);
    const after = Number(payload.estimatedTokensAfter);
    footNote(Number.isFinite(after) && Number.isFinite(before) ? `compacted · ${compact(before)} → ${compact(after)} tokens` : "compacted");
  } catch (error) {
    footNote(`could not compact: ${error.message || error}`, true);
  } finally {
    inst.compacting = "";
    paintCtx(inst);
  }
}

// ---------- what a field is carrying --------------------------------------
/**
 * Put a field's work aside under its card. Nothing moves a field from card to card any more, so this
 * is only for a card that leaves the board: a closed card put back with ctrl+z keeps its words, its
 * attachments and the cards it was about.
 */
function parkDraft(inst) {
  if (!inst) return;
  const held = {
    text: inst.msg.value, images: [...inst.images], picked: [...inst.picked], named: [...inst.named],
    dictated: inst.dictated,
    // A height the human dragged is part of the draft: the field put back must not grow over it.
    dragged: inst.dragged, height: inst.dragged ? inst.msg.style.height : "",
  };
  const used = held.text.trim() !== "" || held.images.length > 0 || held.picked.length > 0 || held.named.length > 0;
  if (used) drafts.set(inst.key, held);
  else drafts.delete(inst.key);
}

/** What was put aside for this card, back in the field the card was rebuilt with. */
function restoreDraft(inst) {
  const held = drafts.get(inst.key);
  if (!held) return;
  inst.msg.value = held.text ?? "";
  inst.dictated = held.dictated;
  inst.images.splice(0, inst.images.length, ...(held.images ?? []));
  inst.picked.clear();
  for (const [path, meta] of held.picked ?? []) inst.picked.set(path, meta);
  inst.named.splice(0, inst.named.length, ...(held.named ?? []));
  drawAttachments(inst);
  drawChips(inst);
  paintRefs(inst);
  // The drag comes back with the words, before the measure that would otherwise overrule it.
  inst.dragged = held.dragged === true;
  if (inst.dragged && held.height) inst.msg.style.height = held.height;
  growComposer(inst);
}

/**
 * The card that stands for the thread which answers this card: a thread card is its own window, and a note,
 * html or question is read on the window of the thread that wrote it. The thread that answers comes first,
 * because that is the thread the server sends the message to; a thread with no card of its own is read
 * through the card it answers, so the walk carries on from there. A card with no thread card above it at
 * all — one whose thread was closed — stays its own window.
 */
function windowOf(entry) {
  if (!entry) return null;
  const seen = new Set();
  let held = entry;
  while (held && !seen.has(held.id)) {
    if (held.data.type === "sticky") return held;
    seen.add(held.id);
    held = byId.get(held.data.ownerThread) ?? byId.get(held.data.threadRoot) ?? byId.get(held.data.answersWith?.thread);
  }
  return entry;
}

// ---------- what a message names ------------------------------------------
/** What a card is called in a reference chip: a thread by its title, anything else by its own name. */
function cardName(entry) {
  const data = entry?.data ?? {};
  const words = data.type === "sticky" ? data.title || "this thread" : entry?.titleEl?.textContent || data.type || "card";
  return words.replace(/\s+/g, " ").trim().slice(0, 32) || "card";
}

/**
 * Names one card in a field's message, once. A message can name several cards, and each one travels to
 * the agent as the card it is about, so the answer lands beside the artifact the human is reading.
 */
function addReference(inst, entry) {
  if (!inst || !entry) return false;
  // The card the field is written in is what the message answers; naming it again would be noise.
  if (inst.key === entry.id || inst.named.includes(entry.id)) return false;
  if (inst.named.length >= MAX_NAMED) return false;
  inst.named.push(entry.id);
  paintRefs(inst);
  paintReferenceRings();
  return true;
}

/** One chip per card the message names and one per command it carries, each droppable on its own. */
function paintRefs(inst) {
  // A card that has not arrived yet keeps its place: a reconnect may rebuild a field before the card
  // it names, and the chip is drawn once the card is here.
  const shown = inst.named.filter((id) => byId.has(id));
  const commands = allowsCommandChips(inst) ? inst.commands : [];
  inst.refRow.hidden = shown.length === 0 && commands.length === 0;
  inst.refRow.replaceChildren(
    ...shown.map((id) => {
      const entry = byId.get(id);
      const chip = el("div", "ref");
      const name = el("span");
      name.textContent = `about “${cardName(entry)}”`;
      name.title = `this message names ${entry.data.path || id}`;
      const drop = el("button");
      drop.type = "button";
      drop.textContent = "×";
      drop.title = "drop this reference";
      drop.addEventListener("click", () => {
        inst.named = inst.named.filter((one) => one !== id);
        paintRefs(inst);
        paintReferenceRings();
        inst.msg.focus();
      });
      chip.append(name, drop);
      return chip;
    }),
    // A command the message carries takes a chip in the same row, so three skills and a sentence cost
    // one line of chips above the words.
    ...commands.map((name) => cmdChip(inst, name)),
  );
  paintFork(inst);
  paintHint(inst);
}

/** The cards the message being written names, ringed so the board says what the field is about. */
function paintReferenceRings() {
  const typing = focusedComposer();
  const named = new Set(typing ? typing.named : []);
  for (const record of byId.values()) record.card.classList.toggle("referenced", named.has(record.id));
}

/**
 * A field the board hides behind a folded card is useless until the card is open, so opening it here
 * makes the field visible before the keyboard goes into it.
 */
function showComposer(inst) {
  const entry = cardOf(inst);
  if (!entry) return;
  // On the narrow presentation a card that is not open is nowhere to be seen: open it, so the
  // field the keyboard is about to enter is the one on screen. No unfolding or centring here.
  if (mobileOn()) {
    if (entry.id !== mobileId) openMobileCard(entry.id);
    return;
  }
  // A folded card hides its field, so it unfolds first and the saved place follows.
  if (!entry.card.classList.contains("mini")) return;
  setMini(entry.card, false);
  const rect = JSON.parse(entry.card.dataset.rect || "{}");
  if (Number.isFinite(rect.x) && Number.isFinite(rect.y)) void saveLayout(entry.id, rect, false);
  centerOn(entry);
}

/** The keyboard goes into one field, and the cards it names light up with it. */
function focusComposer(inst) {
  if (!inst) return;
  activeComposer = inst;
  showComposer(inst);
  paintReferenceRings();
  inst.msg.focus();
  reveal(inst.msg);
}

/**
 * What `r` and the `↩` in a card's head do: name that card in a field. A thread card named while
 * another message is being written joins that message; otherwise the caret goes to the thread's own
 * field. A note, html or question joins the message being written, then the message the human last
 * wrote in, then the one of the thread that answers it. A card nothing answers for — one a plugin
 * wrote, or one whose thread has gone — has no field of its own, and the message being written is
 * still somewhere to name it: the agent is handed the card quoted.
 */
function replyToCard(entry) {
  if (!entry) return;
  const own = entry.data.type === "sticky" ? entry : null;
  const house = own ? composerOf(own) : null;
  if (own) {
    // While another message is being written, a thread itself may be named in it; otherwise the
    // caret belongs in the thread's own field.
    const writing = focusedComposer();
    if (writing && writing !== house) {
      const added = addReference(writing, own);
      focusComposer(writing);
      footNote(
        added
          ? `named “${cardName(own)}” in the message${cardOf(writing) ? ` in “${cardName(cardOf(writing))}”` : " on the board"}`
          : writing.named.length >= MAX_NAMED
            ? `a message names ${MAX_NAMED} cards at most`
            : `“${cardName(own)}” is already named in that message`,
      );
      return;
    }
    if (house) return focusComposer(house);
  }
  // A field with the keyboard is the message being written, and a card picked while writing is what
  // the message is about.
  const into = focusedComposer() ?? lastComposer() ?? usableField(composerOf(windowOf(entry))) ?? boardField();
  if (!into) {
    footNote("no message field is open here, so there is nowhere to name that card", true);
    return;
  }
  const added = addReference(into, entry);
  focusComposer(into);
  footNote(
    added
      ? `named “${cardName(entry)}” in the message${cardOf(into) ? ` in “${cardName(cardOf(into))}”` : " on the board"}`
      : into.named.length >= MAX_NAMED
        ? `a message names ${MAX_NAMED} cards at most`
        : `“${cardName(entry)}” is already named in that message`,
  );
}

// ---------- what a thread is for -------------------------------------------
// What a new thread is born with. `pathNext` empty means the board's own flow, so a board that always
// works the same way is not overridden by a picker nobody touched.
let modeNext = "agent";
let pathNext = "";

/** The four names a thread's mode can have. A card's `mode` is also the queue mode of its last turn. */
const THREAD_MODES = ["agent", "plan", "boss", "discuss"];

/**
 * Whether the mode on a card is still waiting. A mode reaches a thread when its process starts, so a
 * change made while a run is going lands on the next message: until then the card shows the mode the run
 * in flight is following, and the chip wears the waiting colour rather than looking obeyed.
 *
 * Only a run in flight waits. An idle thread whose mode was just changed obeys it the moment it is asked
 * to do anything, and the choice already in force has nothing on its way either, so both are quiet.
 */
function modeWaits(data) {
  return Boolean(data && data.status === "sent" && data.modeAtRun && data.modeAtRun !== data.mode);
}

/**
 * What the two buttons say: this card's mode, or the one a new thread would be born with. A card that
 * carries no flow of its own shows the board's, which is the flow its boss was started on.
 */
function modeShown(inst = pickInst ?? activeComposer) {
  const held = cardOf(inst);
  const mode = held ? (THREAD_MODES.includes(held.data.mode) ? held.data.mode : "agent") : modeNext;
  return {
    mode,
    path: held ? held.data.path || boardConfig.path || "auto" : pathNext || boardConfig.path || "auto",
  };
}

/**
 * A mode decides whether the thread works, plans, spawns, or answers; a boss also runs a flow. Both are the
 * human's choice, so they live in the field beside the model and the thinking level rather than on
 * the board, where a press that spawns work would read like a press that does work. No argument paints
 * every field.
 */
function paintMode(inst) {
  if (!inst) {
    for (const one of composers.values()) paintMode(one);
    return;
  }
  const { mode, path } = modeShown(inst);
  const held = cardOf(inst);
  const waits = modeWaits(held?.data);
  inst.pickModeBtn.textContent = mode;
  // Blue is the choice waiting, not the choice made: a mode already in force wears the quiet colour, so
  // one press of the button means one thing on the card and in the field. Colour alone carries that,
  // so the button and the card's chip both keep the plain name.
  inst.pickModeBtn.classList.toggle("on", waits);
  inst.pickModeBtn.title = waits
    ? `takes effect on the next message: the run going now is still a ${held.data.modeAtRun}`
    : mode === "boss"
      ? "a boss: it spawns children with roles and does no work itself"
      : mode === "plan"
        ? "a planner: a plan and throwaway checks under /tmp, no edits"
        : mode === "discuss"
          ? "a discuss thread: it reads and runs quick checks, and keeps answers short"
          : "an agent: it does the work itself";
  inst.pickPathBtn.hidden = mode !== "boss";
  inst.pickPathBtn.textContent = path;
  inst.pickPathBtn.title =
    path === "auto"
      ? "the boss decides which agents to call, and what each one is asked for"
      : `the ${path} flow, read from prompts/flows/${path}.md`;
}

/**
 * The card a fork would ask, if the message names one: a fork differs only when something already
 * answers a named card, and `answersWith` is how a card reports having a thread behind it.
 */
function forkTarget(inst) {
  for (const id of inst.named) {
    const held = byId.get(id);
    if (held?.data.answersWith) return held.data.answersWith.capabilities?.duplicate === false ? null : held;
  }
  return null;
}

function paintFork(inst) {
  const owned = answeringRuntime(inst)?.capabilities?.duplicate !== false && Boolean(forkTarget(inst));
  inst.forkBtn.hidden = !owned;
  inst.forkBtn.disabled = !owned;
  inst.forkBtn.classList.toggle("on", owned && inst.forkNext);
  inst.forkBtn.title = inst.forkNext
    ? "a new thread will answer in its own conversation"
    : "ask a new thread instead of the one that made that card";
}

// ---------- what answers ---------------------------------------------------
// A field answers with the model and thinking level of the thread behind its card, so the two chips
// name that thread and edit it. The bottom bar of a one-session board has no card, so its chips edit
// what the next thread starts with.
const runtimePick = document.getElementById("runtimePick");
const runtimeSearch = document.getElementById("runtimeSearch");
const runtimeList = document.getElementById("runtimeList");
const runtimeTabs = el("div");
const runtimeQuota = el("div", "pick-note quota-summary");
const runtimeError = el("div", "pick-note is-trouble");
runtimeSearch.before(runtimeTabs);
runtimeList.before(runtimeQuota, runtimeError);
let catalog = null;
let piCatalog = null;
let pickRevision = 0;
let pickHarness = "";
let pickTabState = "";
let pickLevelState = "";
let savingRuntime = false;
/**
 * Whether the picker shows the whole catalogue instead of the scope pi cycles. A taste about this
 * browser, so it lives here rather than in the board's settings.
 */
const SHOW_ALL_KEY = "board.allModels";
let showAllModels = localStorage.getItem(SHOW_ALL_KEY) === "1";
/** Said in the panel when a refresh failed but an older catalogue is still on screen. */
let catalogStale = "";
/** Which chip opened the panel: "model", "thinking", or "" when it is closed. */
let picking = "";
/** The board's own settings: what a new thread starts with, and which features are on. */
let boardConfig = {};
/** Where the panel hangs off, when something other than a field's chip opened it. */
let pickAnchor = null;
/** True when the picker is editing the board's defaults rather than one card's thread. */
let pickBoard = false;
/** The field whose chip opened the picker, when it was one: the board's settings are nobody's. */
let pickInst = null;
/** The card being configured, captured when the picker opens. */
let pickTarget = null;
/** The settings leaf whose row opened the picker, when it was one: its value is what the list marks as chosen. */
let pickField = null;

function pickNote(text) {
  const node = el("div", "pick-note");
  node.textContent = text;
  return node;
}

/** What the picker is editing: one card's thread, or the board's defaults. */
function pickRuntime() {
  // A model leaf other than the board's own model (the helper model) is worth what its own value says:
  // the list has to mark that one as chosen, not the model a new thread starts with.
  if (picking === "model" && pickField && pickField.id !== "model") {
    return { harness: pickField.harness ?? "pi", ...parseModelValue(pickField.value) };
  }
  if (pickTarget) return runtimeOf(byId.get(pickTarget.id)?.data) ?? {};
  return boardConfig;
}

function shortModel(model) {
  return String(model ?? "").split("/").pop() || "model";
}

/**
 * The heat the think chip wears, as an ironbow ramp that stops at yellow. The coldest level is the
 * deep indigo a thermal image starts from and the hottest is yellow, so asking for the hardest
 * think reads warm instead of white-hot and never looks like a warning. `off` is not on the ramp:
 * the chip keeps the plain border every other button in the row has.
 */
const HEAT_RAMP = [
  [0, [42, 15, 94]],
  [0.2, [84, 26, 138]],
  [0.35, [130, 24, 137]],
  [0.5, [176, 26, 99]],
  [0.65, [214, 52, 40]],
  [0.82, [237, 122, 18]],
  [1, [242, 197, 61]],
];
/** Where pi's seven levels sit on that ramp, coldest first. `off` is absent on purpose. */
const HEAT_AT = new Map([
  ["minimal", 0.2],
  ["low", 0.35],
  ["medium", 0.5],
  ["high", 0.65],
  ["xhigh", 0.82],
  ["max", 1],
]);

/** The ramp's colour at `t`, as the three bytes a CSS colour wants. */
function heatColor(t) {
  let from = HEAT_RAMP[0];
  let to = HEAT_RAMP[HEAT_RAMP.length - 1];
  for (let index = 1; index < HEAT_RAMP.length; index += 1) {
    if (t <= HEAT_RAMP[index][0]) {
      from = HEAT_RAMP[index - 1];
      to = HEAT_RAMP[index];
      break;
    }
  }
  const span = to[0] - from[0] || 1;
  const at = Math.min(1, Math.max(0, (t - from[0]) / span));
  return from[1].map((byte, channel) => Math.round(byte + (to[1][channel] - byte) * at)).join(", ");
}

/** Paints the chip for one level, or takes the paint off when nothing is thinking. */
function paintHeat(inst, level) {
  const at = HEAT_AT.get(level);
  if (at === undefined) {
    inst.thinkBtn.style.removeProperty("--heat-tint");
    inst.thinkBtn.style.removeProperty("--heat-haze");
    return;
  }
  const color = heatColor(at);
  inst.thinkBtn.style.setProperty("--heat-tint", `rgb(${color})`);
  inst.thinkBtn.style.setProperty("--heat-haze", `rgba(${color}, .5)`);
}

/**
 * What answers what. A chip names the thread behind its own card, so each field paints itself; the
 * board-wide part — what every thread is doing and what it has spent — is one pass over the cards, and
 * it is done once however many fields are open. No argument paints every field.
 */
function paintRuntime(inst) {
  if (!inst) {
    for (const one of composers.values()) paintRuntime(one);
    paintBoardFacts();
    if (picking === "model") syncModelTabs();
    if (picking === "thinking" && pickTarget) {
      const runtime = pickRuntime();
      if (runtime.harness === "agy" && runtime.capabilities?.thinkingLevels) drawLevels();
    }
    return;
  }
  const held = cardOf(inst);
  const runtime = answeringRuntime(inst) ?? boardConfig;
  const effort = runtime.thinking || (runtime.harness === "agy" ? "" : "off");
  inst.modelBtn.textContent = shortModel(runtime.model);
  inst.thinkBtn.textContent = effort ? `think ${thinkingLabel(effort)}` : "think";
  inst.thinkBtn.disabled = runtime.capabilities?.thinkingLevels?.length === 0;
  paintHeat(inst, runtime.thinking);
  const where = held ? `“${cardName(held)}” answers with` : "a new thread starts with";
  inst.modelBtn.title = runtime.provider && runtime.model
    ? `${where} ${harnessLabel(runtime.harness ?? "pi")} · ${runtime.provider}/${runtime.model}`
    : "no model assigned — choose one";
  inst.thinkBtn.title = effort ? `thinking effort: ${thinkingLabel(effort)}` : "choose thinking effort";
  paintCtx(inst);
  paintComposerQuota(inst);
  paintUsage(inst);
  const chips = allowsCommandChips(inst);
  const changed = inst.commandChips !== chips;
  inst.commandChips = chips;
  inst.cmdBtn.hidden = !held || !chips;
  if (changed && inst.commands.length) paintRefs(inst);
  paintFork(inst);
  paintMode(inst);
  paintHint(inst);
}

/** What the board itself says: each thread's cost, the live rows, the footer and the tool switches. */
function paintBoardFacts() {
  paintConfig();
  // One pass over the cards says what every thread is doing and what it has spent, because a card is
  // where a thread is read — its own card, or the card a hidden child answers for.
  threadFacts.clear();
  for (const entry of byId.values()) {
    const data = entry.data || {};
    entry.duplicateBtn.hidden = !canDuplicateCard(data);
    const id = data.type === "sticky" ? entry.id : data.answersWith?.thread;
    if (!id) continue;
    const runtime = runtimeOf(data);
    threadFacts.set(id, {
      cardId: entry.id,
      stats: runtime.stats,
      hasQuota: runtime.capabilities?.quota,
      running: data.type === "sticky" ? data.status === "sent" : runtime.running === true,
      provider: runtime.provider,
      model: runtime.model,
    });
  }
  paintSections();
  homeLiveRows();
  paintFooter();
  // The bottom bar reads its figure from the threads just gathered, so it is repainted once they
  // are known rather than from the pass that ran before them: the card fields read their own
  // card's stats and are already right by then.
  for (const inst of composers.values()) paintUsage(inst);
}

function closePick() {
  const wasOpen = !runtimePick.hidden;
  picking = "";
  pickAnchor = null;
  pickBoard = false;
  pickInst = null;
  pickTarget = null;
  pickField = null;
  pickRevision += 1;
  runtimePick.hidden = true;
  runtimeSearch.value = "";
  // A picker opened from the board's settings has written the daemon's copy by now, through a route of
  // its own. The panel is drawn from the document, so it is reread instead of guessed at from that
  // answer, which names a setting its own way.
  if (wasOpen) refreshSettings();
}

/**
 * Put a panel where the chip that opened it is, for the picker and the drawing alike. A panel whose chip
 * has gone falls back to the top left.
 */
function placeAnchoredPanel(panel, anchor) {
  const chip = anchor ? uiRect(anchor) : { left: 12, top: 12, bottom: 30 };
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  panel.style.left = `${Math.max(10, Math.min(uiWidth() - width - 10, chip.left))}px`;
  // Above the thing it hangs off, unless that would push it off the top: then below, so a panel in the
  // corner does not cover the row that opened it.
  const above = chip.top - height - 8;
  const top = above >= 10 ? above : Math.min(uiHeight() - height - 10, chip.bottom + 8);
  panel.style.top = `${Math.max(10, top)}px`;
}

function placeRuntimePick() {
  // The panel hangs off the chip that opened it, which the open call names: a field's own chip, or a
  // row in the board's settings.
  placeAnchoredPanel(runtimePick, pickAnchor ?? (picking === "thinking" ? pickInst?.thinkBtn : pickInst?.modelBtn));
}

// ---------- the flow a chip names, drawn while a pointer rests on it -------
// There is no tooltip in this page and a drawing is not a sentence, so the panel carries the card's own
// ```svg fence: the same sanitizer and the same wrap, hung off the chip the way the picker is.
const flowPeek = document.getElementById("flowPeek");
/** The chip the panel hangs off, so a resize can put it back where it belongs. */
let peekAnchor = null;
/** The drawing now in the panel, so a pan or a zoom can size it again. */
let peekSvg = "";
/** Counts shows and hides, so a drawing that arrives after the pointer left never appears. */
let peekWanted = 0;

function placeFlowPeek() {
  placeAnchoredPanel(flowPeek, peekAnchor);
}

/**
 * The panel is sized from the drawing itself, not fixed: a fixed width shrinks a wide drawing to a
 * few pixels a word, so the width follows the drawing's viewBox, and the board's zoom on top of that.
 * The zoom factor is held between two bounds, so a board fitted small never shrinks the panel under
 * a readable size, and a board zoomed far in never pushes it off the screen.
 */
function sizeFlowPeek() {
  const shown = peekSvg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) [\d.]+"/);
  const base = Math.min(820, Math.max(460, Math.round(Number(shown?.[1] ?? 620))));
  const factor = Math.min(1.6, Math.max(0.85, view.k));
  const width = Math.min(uiWidth() - 20, Math.round(base * factor));
  flowPeek.style.width = `${Math.max(280, width)}px`;
}

function hideFlowPeek() {
  peekWanted += 1;
  peekAnchor = null;
  flowPeek.hidden = true;
}

/** The flow this field is on, if that flow is drawn. `auto` is drawn nowhere: the boss decides there. */
async function showFlowPeek(inst) {
  const wanted = (peekWanted += 1);
  // A picker is a list the human asked for, and a pointer resting on a chip beside it must never paint
  // over the rows it is choosing from.
  if (!runtimePick.hidden || !atPick.hidden) return;
  const { path } = modeShown(inst);
  if (path === "auto") return;
  const drawn = ((await loadFlows())?.flows ?? []).find((one) => one.path === path);
  // The pointer may be somewhere else by the time the drawing arrives, and a panel about a chip nobody
  // is on would be worse than no panel at all.
  if (!drawn || wanted !== peekWanted) return;
  const wrap = el("div", "svg-wrap");
  wrap.innerHTML = sanitizeSvg(drawn.svg);
  flowPeek.replaceChildren(wrap);
  peekSvg = drawn.svg;
  peekAnchor = inst.pickPathBtn;
  flowPeek.hidden = false;
  sizeFlowPeek();
  placeFlowPeek();
}

function pickRow(text, meta, on, onPick) {
  const row = el("button", on ? "pick-row on" : "pick-row");
  row.type = "button";
  const name = el("span");
  name.textContent = text;
  row.appendChild(name);
  if (meta) {
    const aside = el("span", "pick-meta");
    aside.textContent = meta;
    row.appendChild(aside);
  }
  row.addEventListener("click", onPick);
  return row;
}

function pickHead(text) {
  const head = el("div", "pick-group");
  head.textContent = text;
  return head;
}

/** One model, with the provider that offers it when the list has no provider heading, and the rest. */
function modelRow(one, aside) {
  const here = pickRuntime();
  const on = pickHarness === (here.harness ?? "pi") && one.provider === here.provider && one.model === here.model;
  const meta = [aside, one.context, one.thinking ? "thinks" : "", one.images ? "images" : ""].filter(Boolean).join(" · ");
  const body = formatModelPayload({ harness: pickHarness, provider: one.provider, model: one.model });
  return pickRow(one.name ?? one.model, meta, on, () => void chooseRuntime("model", body));
}

/** A pattern pi holds that this machine has no model for: said in the list, never passed over. */
function problemRows() {
  return (catalog?.problems ?? []).map((pattern) => pickNote(`pi: “${pattern}” matched no model here`));
}

/**
 * The row that swaps the picker between pi's scope and the whole catalogue. It is the only place the
 * choice lives, so the list has one way in and one way out; the browser remembers which you chose.
 */
function revealRow(towardsAll, position) {
  const count = (catalog?.models ?? []).length;
  const row = el("button", `pick-row pick-more ${position}`);
  row.type = "button";
  const name = el("span");
  name.textContent = towardsAll ? `all ${count} models` : "scoped only";
  row.appendChild(name);
  row.title = towardsAll ? "every model this machine can run" : "back to the models pi cycles";
  row.addEventListener("click", () => {
    showAllModels = towardsAll;
    localStorage.setItem(SHOW_ALL_KEY, showAllModels ? "1" : "0");
    drawModels(runtimeSearch.value);
    placeRuntimePick();
  });
  return row;
}

function drawModels(query) {
  const needle = query.trim().toLowerCase();
  const here = pickRuntime();
  const all = catalog?.models ?? [];
  // What pi cycles, from `enabledModels` in its settings: the one list the human edits with
  // /scoped-models, so nothing here is stored a second time.
  const scoped = pickHarness === "pi" ? catalog?.scoped ?? [] : [];
  const rows = [];
  if (catalogStale) rows.push(pickNote(catalogStale));
  // The daemon could not read pi's list and is showing what it knew before: said here so a scope row
  // that resolves to nothing reads as a list that may be out of date rather than as a machine without
  // that model.
  if (catalog?.trouble) rows.push(pickNote(`${harnessLabel(pickHarness)} would not list its models: ${catalog.trouble}`));
  // A search is a question about one model, so it asks the whole catalogue whatever the row below
  // says. The scope decides what browsing starts from, not what can be found.
  if (scoped.length && !showAllModels && !needle) {
    const head = pickHead("scoped");
    // What pi holds, in pi's own words, so a scope of one word is still readable as a scope.
    if (catalog?.scope?.length) head.title = `pi cycles: ${catalog.scope.join(", ")}`;
    rows.push(head);
    // The model this card answers with keeps its row here even when pi's scope no longer names it:
    // a thread that is running stays the thread that answers.
    const held = all.find((one) => one.provider === here.provider && one.model === here.model);
    const named = scoped.some((one) => one.provider === here.provider && one.model === here.model);
    if (held && !named) rows.push(modelRow(held, `not scoped · ${held.provider}`));
    // A scope has one heading, so each row names the provider itself: two twins read the same without it.
    for (const one of scoped) rows.push(modelRow(one, one.provider));
    rows.push(...problemRows());
    rows.push(revealRow(true, "last"));
    runtimeList.replaceChildren(...rows);
    return;
  }
  if (needle) {
    const hits = all.filter((one) => [one.model, one.provider, one.name].some(value => value?.toLowerCase().includes(needle)));
    if (hits.length) rows.push(pickHead(hits.length > 200 ? `matches · first 200 of ${hits.length}` : "matches"));
    for (const one of hits.slice(0, 200)) rows.push(modelRow(one, one.provider));
  } else {
    // The whole catalogue, asked for by name, so it is all of it; every row is cheap and the panel scrolls.
    if (scoped.length) rows.push(revealRow(false, "first"));
    // Said here too: a scope that resolved to nothing is the case where this is the only list on screen.
    rows.push(...problemRows());
    let group = "";
    for (const one of all) {
      if (one.provider !== group) {
        group = one.provider;
        rows.push(pickHead(group));
      }
      rows.push(modelRow(one, ""));
    }
  }
  runtimeList.replaceChildren(...(rows.length ? rows : [pickNote("no model matches")]));
}

/**
 * A tool with its state on the right. A click flips it and the list redraws where it stands.
 * The word carries the state and the muted row backs it up: a list of twelve tools where eight are
 * on must not read as twelve accents.
 */
function toolRow(name, on, onClick) {
  const row = pickRow(name, on ? "on" : "off", false, onClick);
  row.classList.toggle("tool-off", !on);
  row.setAttribute("aria-pressed", on ? "true" : "false");
  row.title = on ? `${name} is given to a new thread` : `${name} is kept from a new thread`;
  return row;
}

/**
 * The tools a new thread gets: pi's own four, then one row per extension folder. Each list carries a
 * row that turns the whole group on or off, because a pass over the list usually starts there.
 */
function drawTools(query) {
  if (!toolCatalogue) {
    runtimeList.replaceChildren(
      pickNote(toolsTrouble ? `the tool list is unavailable: ${toolsTrouble}` : "asking the daemon for its tools…"),
    );
    return;
  }
  const needle = query.trim().toLowerCase();
  const toolsOff = boardConfig.toolsOff ?? [];
  const extensionsOff = boardConfig.extensionsOff ?? [];
  const builtin = toolCatalogue.builtin ?? [];
  const extensions = (toolCatalogue.extensions ?? []).map((one) => one.name);
  const rows = [];
  const matches = (name) => !needle || name.toLowerCase().includes(needle);
  const group = (head, names, off, patchFor) => {
    const shown = names.filter(matches);
    if (!shown.length) return;
    rows.push(pickHead(`${head} · ${names.length - off.length} of ${names.length} on`));
    rows.push(
      pickRow("all of them", off.length ? "turn on" : "turn off", false, () => void setTools(patchFor(off.length ? [] : [...names]))),
    );
    for (const name of shown) {
      const on = !off.includes(name);
      // A click flips the row: one that is on joins the list of tools this board keeps out, and one
      // that is off leaves it.
      const next = on ? [...off, name] : off.filter((one) => one !== name);
      rows.push(toolRow(name, on, () => void setTools(patchFor(next))));
    }
  };
  group("built-in", builtin, toolsOff, (list) => ({ toolsOff: list }));
  group("extensions", extensions, extensionsOff, (list) => ({ extensionsOff: list }));
  if (!extensions.length) rows.push(pickNote("no extensions installed beside the board's own bridge"));
  runtimeList.replaceChildren(...(rows.length ? rows : [pickNote("no tool matches")]));
}

/**
 * One change to the board's tool switches. The list redraws where it stands rather than closing,
 * because choosing tools is a pass over several rows and not a single pick.
 */
async function setTools(patch) {
  try {
    const response = await fetch(`/config?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    await checkResponse(response);
    applyConfig((await response.json()).config);
    drawTools(runtimeSearch.value);
    placeRuntimePick();
  } catch (error) {
    hintLine(`could not change it: ${error.message || error}`, true);
  }
}

function drawLevels(catalogue) {
  const here = pickRuntime();
  const chosen = catalogue?.models?.find((one) => one.provider === here.provider && (one.model ?? one.id) === here.model);
  const agy = here.harness === "agy";
  const levels = agy ? here.capabilities?.thinkingLevels ?? chosen?.thinkingLevels ?? catalogue?.levels ?? []
    : chosen?.thinking === false ? ["off"] : catalogue?.levels ?? [];
  const current = here.thinking || (agy ? "" : "off");
  const state = JSON.stringify([levels, current]);
  if (state === pickLevelState) return;
  pickLevelState = state;
  const rows = levels.map((level) => pickRow(thinkingLabel(level), "", level === current, () => void chooseRuntime("thinking", level)));
  runtimeList.replaceChildren(...(rows.length ? rows : [pickNote("no level to choose")]));
}

function syncModelTabs() {
  const runtime = pickRuntime();
  const allowedHarnesses = pickField?.allowedHarnesses ?? (pickField && pickField.id !== "model" ? ["pi"] : HARNESSES);
  const active = allowedHarnesses.includes(runtime.harness) ? runtime.harness : allowedHarnesses[0];
  const locked = Boolean(runtime.harnessLocked);
  const browsed = locked || !allowedHarnesses.includes(pickHarness) ? active : pickHarness;
  const state = `${locked}:${browsed}`;
  if (state === pickTabState) return;
  pickTabState = state;
  runtimeTabs.hidden = allowedHarnesses.length < 2;
  runtimeTabs.replaceChildren(createHarnessTabs({ allowedHarnesses, activeHarness: browsed, locked,
    lockedReason: "Start a new thread to change harness.", onSelect: harness => {
      pickTabState = `${locked}:${harness}`;
      void browseModels(harness);
    } }));
  if (browsed !== pickHarness) void browseModels(browsed);
}

async function readModels(harness, card) {
  const response = await fetch(modelsUrl({ harness, workspace, card, auth }));
  await checkResponse(response);
  return response.json();
}

async function browseModels(harness) {
  const revision = ++pickRevision;
  pickHarness = harness;
  runtimeError.hidden = true;
  catalog = null;
  catalogStale = "";
  runtimeList.replaceChildren(pickNote("reading what this machine has…"));
  runtimeQuota.hidden = harness !== "agy";
  if (harness === "agy") {
    runtimeQuota.textContent = `Ultra · ${quotaSummary || "loading quota…"}`;
    void readAgyQuota().then(summary => {
      if (revision !== pickRevision) return;
      runtimeQuota.textContent = `Ultra · ${summary}`;
      placeRuntimePick();
    });
  }
  placeRuntimePick();
  try {
    const data = await readModels(harness, pickTarget?.id);
    if (revision !== pickRevision) return;
    catalog = { ...data, models: data.models?.map(row => ({ ...row, model: row.model ?? row.id })) };
    if (harness === "pi") piCatalog = catalog;
  } catch (error) {
    if (revision !== pickRevision) return;
    catalog = harness === "pi" ? piCatalog : null;
    catalogStale = `could not read ${harnessLabel(harness)} models: ${error.message || error}`;
  }
  drawModels(runtimeSearch.value);
  placeRuntimePick();
}

async function openPick(which, anchor = null, forBoard = false, inst = null, field = null, target = cardOf(inst)) {
  if (picking === which && pickBoard === forBoard && pickInst === inst && pickField === field && pickTarget === target) {
    closePick();
    return;
  }
  const revision = ++pickRevision;
  picking = which;
  pickAnchor = anchor;
  pickTarget = forBoard ? null : target;
  pickHarness = pickTabState = pickLevelState = "";
  runtimeTabs.hidden = runtimeQuota.hidden = runtimeError.hidden = true;
  runtimeSearch.value = "";
  // A picker opens where a drawing sits, so a drawing that is up steps aside for it, and the rule holds
  // whichever of the two the human reaches first.
  hideFlowPeek();
  pickBoard = forBoard;
  // A list opened from a field edits that field's thread; one opened from the settings panel edits the
  // board's defaults, and belongs to nobody's card.
  pickInst = forBoard ? null : inst;
  pickField = forBoard ? field : null;
  runtimePick.hidden = false;
  // A mode, a flow, how a child's work comes back and the two card settings are short lists this page
  // already holds, so they open at once and the search box has nothing to search: no request, no waiting.
  if (
    which === "mode" ||
    which === "path" ||
    which === "childIntegration" ||
    which === "verbosity" ||
    which === "audience" ||
    which in CARD_LEVEL_KEYS
  ) {
    runtimeSearch.hidden = true;
    if (which === "mode") drawModePick();
    else if (which === "path") drawPathPick();
    else if (which === "childIntegration") drawChildIntegrationPick();
    else drawCardPick(which);
    placeRuntimePick();
    return;
  }
  runtimeSearch.hidden = which === "thinking";
  runtimeSearch.placeholder = which === "tools" ? "search tools…" : "search models…";
  // The tools are a question of their own, so they are asked for on their own: pi's four names and
  // this machine's extension folders, in one cheap request.
  if (which === "tools") {
    runtimeSearch.value = "";
    runtimeList.replaceChildren(
      pickNote(toolsTrouble ? `the tool list is unavailable: ${toolsTrouble}` : "asking the daemon for its tools…"),
    );
    await loadTools();
    if (revision !== pickRevision) return;
    drawTools("");
    placeRuntimePick();
    runtimeSearch.focus();
    return;
  }
  if (which === "model") {
    syncModelTabs();
    runtimeSearch.focus();
    return;
  }
  const runtime = pickRuntime();
  if (runtime.harness === "agy" && runtime.capabilities?.thinkingLevels) {
    drawLevels();
  } else {
    // Pi capabilities list harness-wide levels; the catalogue says whether the model can reason.
    runtimeList.replaceChildren(pickNote("reading thinking levels…"));
    placeRuntimePick();
    try {
      const catalogue = await readModels(runtime.harness ?? "pi", pickTarget?.id);
      if (revision !== pickRevision) return;
      drawLevels(catalogue);
    } catch (error) {
      if (revision !== pickRevision) return;
      runtimeList.replaceChildren(pickNote(`could not read thinking levels: ${error.message || error}`));
    }
  }
  placeRuntimePick();
}

/** Hand the choice to the daemon: the thread behind one card, or the default for a new one. */
async function chooseRuntime(kind, value) {
  if (savingRuntime || picking !== kind) return;
  const runtime = pickRuntime();
  const levels = runtime.capabilities?.thinkingLevels;
  if (pickTarget && !runtimeOf(byId.get(pickTarget.id)?.data)) return;
  if (kind === "model" && (value.harness !== pickHarness || (runtime.harnessLocked && value.harness !== (runtime.harness ?? "pi")))) return;
  if (kind === "thinking" && levels && !levels.includes(value)) return;
  const revision = pickRevision;
  const inst = pickInst;
  savingRuntime = true;
  runtimeError.hidden = true;
  try {
    // The helper model is Pi-only and lives in Home defaults, not in this board's runtime config.
    if (kind === "model" && pickField && pickField.id !== "model") {
      if (value.harness !== "pi") return;
      if (await writeLeaf(pickField, `${value.provider}/${value.model}`)) {
        hintLine(`helper model: ${shortModel(value.model)}`);
        if (revision === pickRevision) closePick();
      }
      return;
    }
    const body = kind === "model" ? { ...value } : { level: value };
    // An exact thread ID prevents a plain card whose owner changed from retargeting the write.
    if (pickTarget) Object.assign(body, { cardId: runtime.thread ?? pickTarget.id, threadOnly: true });
    const response = await fetch(`/${kind}?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await checkResponse(response);
    const payload = await response.json();
    if (revision === pickRevision) closePick();
    if (payload.config) applyConfig(payload.config);
    const message = kind === "model" ? `model: ${shortModel(value.model)}` : `thinking: ${thinkingLabel(value)}`;
    hintLine(payload.pendingNextTurn ? `${message} · applies on the next turn` : message, false, inst);
  } catch (error) {
    const message = `could not set it: ${error.message || error}`;
    if (revision === pickRevision) {
      runtimeError.textContent = message;
      runtimeError.hidden = false;
      placeRuntimePick();
    } else hintLine(message, true, inst);
  } finally {
    savingRuntime = false;
  }
}

/** The flow a new boss starts on, written on the board rather than on a thread. */
async function setBoardPath(path) {
  try {
    const response = await fetch(`/config?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    await checkResponse(response);
    const payload = await response.json();
    if (payload.config) applyConfig(payload.config);
    paintConfig();
  } catch (error) {
    hintLine(`could not set it: ${error.message || error}`, true);
  }
}

/** What each mode and flow is, in the words the picker shows beside the name. */
const MODE_HINTS = [
  ["agent", "does the work itself"],
  ["plan", "a plan and /tmp checks, no edits"],
  ["boss", "spawns children, does no work"],
  ["discuss", "reads, runs quick checks, short answers"],
];
const PATH_HINTS = [
  ["auto", "the boss decides its own steps"],
  ["simple", "one step with checks"],
  ["advanced", "a plan, a review that reads it"],
  ["complex", "triage, parallel scouts, re-review"],
];

/**
 * The drawings of those flows, from the document that draws each one once. Read on the first hover of a
 * flow chip and kept, because the drawings change only when the document does, which a reload shows. The
 * read itself is kept: three chips hovered before the drawings land cost one document read.
 */
let flowCatalogueRead = null;

function loadFlows() {
  flowCatalogueRead ??= (async () => {
    try {
      const response = await fetch(`/flows?${auth}`);
      await checkResponse(response);
      return await response.json();
    } catch {
      // A read that failed stays failed: the drawings are a document this page does not draw, and a hover
      // is not where a broken route is discovered.
      return null;
    }
  })();
  return flowCatalogueRead;
}

/** How often a card is written, and who it is written for, in the words the picker shows. */
const VERBOSITY_HINTS = [
  ["quiet", "a card only when you ask"],
  ["normal", "a card for something to see"],
  ["verbose", "a card for every finding"],
];
const AUDIENCE_HINTS = [
  ["programmer", "the fact, no walkthrough"],
  ["data-analyst", "tables, units, counts"],
  ["designer", "screens, states, spacing"],
  ["vibecoder", "plain words, no code"],
  ["junior", "one idea, jargon defined"],
  ["mathematician", "notation, defined symbols"],
];
/** The three levels every content switch has, and what each one asks of a card. */
const LEVEL_HINTS = [
  ["none", "not on a card unless you ask"],
  ["some", "where it carries the point"],
  ["many", "as much as it takes"],
];
/** How a child's commits reach the branch it was cut from, in the words the picker shows. */
const CHILD_INTEGRATION_HINTS = [
  ["merge", "merge --no-ff", "keeps the merge in the history"],
  ["rebase", "rebase + fast-forward", "no extra merge commit"],
];

function childIntegrationLabel(value) {
  return CHILD_INTEGRATION_HINTS.find(([id]) => id === value)?.[1] ?? value;
}
/** The four switches, by the id their pick list is opened with. */
const CARD_LEVEL_KEYS = {
  code: "showCodeFragments",
  math: "showMathFormulas",
  charts: "showCharts",
  refs: "showReferences",
};

/** The two lists are local, so the panel draws them without asking the daemon for anything. */
function drawModePick() {
  const { mode } = modeShown();
  runtimeList.replaceChildren(
    pickHead("what this thread is for"),
    ...MODE_HINTS.map(([name, hint]) => pickRow(name, hint, mode === name, () => void pickMode(name))),
  );
}

function drawPathPick() {
  const path = pickBoard ? boardConfig.path || "auto" : modeShown().path;
  runtimeList.replaceChildren(
    pickHead(pickBoard ? "the flow a new boss starts on" : "the flow a boss runs"),
    ...PATH_HINTS.map(([name, hint]) => pickRow(name, hint, path === name, () => void pickPath(name))),
  );
}

/** How a child's work comes back by default. */
function drawChildIntegrationPick() {
  const now = boardConfig.childIntegration || "merge";
  runtimeList.replaceChildren(
    pickHead("how a child's work comes back"),
    ...CHILD_INTEGRATION_HINTS.map(([id, label, hint]) => pickRow(label, hint, now === id, () => void pickChildIntegration(id))),
  );
}

/** How often, who for, and how much of each thing: the six card settings, one list each. */
function drawCardPick(which) {
  const list = which === "verbosity" ? VERBOSITY_HINTS : which === "audience" ? AUDIENCE_HINTS : LEVEL_HINTS;
  const now = cardValue(which);
  const head =
    which === "verbosity"
      ? "how often a thread opens a card"
      : which === "audience"
        ? "who the cards are written for"
        : `${which}: how much of it a card carries`;
  runtimeList.replaceChildren(
    pickHead(head),
    ...list.map(([name, hint]) => pickRow(name, hint, now === name, () => void pickCard(which, name))),
  );
}

/** What the board holds for one of the six, as the pick list and the panel read it. */
function cardValue(which) {
  if (which === "verbosity") return boardConfig.cardsVerbosity || "normal";
  if (which === "audience") return boardConfig.cardsAudience || "programmer";
  return boardConfig[CARD_LEVEL_KEYS[which]] || "some";
}

/** One change to this board's settings, whatever it is: the daemon answers with the whole config. */
async function patchConfig(body) {
  try {
    const response = await fetch(`/config?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await checkResponse(response);
    const payload = await response.json();
    if (payload.config) applyConfig(payload.config);
    paintConfig();
    return true;
  } catch (error) {
    hintLine(`could not change it: ${error.message || error}`, true);
    return false;
  }
}

async function pickCard(which, value) {
  const key = which === "verbosity" ? "cardsVerbosity" : which === "audience" ? "cardsAudience" : CARD_LEVEL_KEYS[which];
  if (await patchConfig({ [key]: value })) hintLine(`${which}: ${value}`);
  closePick();
}

/** How a child's work lands, written on the board the way a card setting is. */
async function pickChildIntegration(value) {
  if (await patchConfig({ childIntegration: value })) hintLine(`a child's work comes back by: ${childIntegrationLabel(value)}`);
  closePick();
}

/**
 * A mode or a flow chosen from the list. Opened from a field it is written on that field's thread; with
 * no card behind the field it is what the next thread is born with, which is what the bottom bar is for.
 */
async function pickMode(mode) {
  const target = cardOf(pickInst);
  if (target) await chooseMode(mode, target.id);
  else modeNext = mode;
  if (mode !== "boss") pathNext = "";
  closePick();
  paintMode();
  hintLine(`mode: ${mode}`);
}

async function pickPath(path) {
  const target = cardOf(pickInst);
  if (pickBoard) await setBoardPath(path);
  else if (target) await choosePath(path, target.id);
  else pathNext = path === "auto" ? "" : path;
  closePick();
  paintMode();
  hintLine(`path: ${path}`);
}

/** Writes the mode on one thread, or leaves it as the next thread's. */
async function chooseMode(mode, cardId) {
  if (!cardId) return;
  await postThreadField("/mode", { cardId, mode });
}

/**
 * What `ctrl+m` moves to: the next mode in `THREAD_MODES` order. The reading card's thread when a thread
 * card is being read, and the mode the next thread is born with when none is. One press walks one step;
 * the four modes take three presses to cross.
 */
async function cycleMode() {
  const active = document.querySelector(".card.active");
  const record = active ? byId.get(active.dataset.id) : null;
  const target = record && record.data.type === "sticky" ? record : null;
  const current = target ? (THREAD_MODES.includes(target.data.mode) ? target.data.mode : "agent") : modeNext;
  const next = THREAD_MODES[(THREAD_MODES.indexOf(current) + 1) % THREAD_MODES.length];
  if (target) await chooseMode(next, target.id);
  else modeNext = next;
  if (next !== "boss") pathNext = "";
  paintMode();
  hintLine(`mode: ${next}`);
}

async function choosePath(path, cardId) {
  if (!cardId) return;
  await postThreadField("/thread/path", { cardId, path });
}

async function postThreadField(route, body) {
  try {
    const response = await fetch(`${route}?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await checkResponse(response);
    const payload = await response.json();
    if (payload.card) applyMessage(payload.card);
  } catch (error) {
    hintLine(`could not set it: ${error.message || error}`, true);
  }
}

// ---------- this board's settings ------------------------------------------
// The panel has no rows of its own any more: it is a tree drawn from the document `/settings/board`
// serves, so a setting the daemon gains is a setting this panel shows.
const configBtn = document.getElementById("configBtn");
const configPanel = document.getElementById("boardConfig");
const shortcutList = document.getElementById("shortcutList");
const cfgTree = document.getElementById("cfgTree");
const cfgFoot = document.getElementById("cfgFoot");
// The document the panel is drawn from, and what was drawn from it: every leaf in document order, and
// every group with the leaves under it, so a config that arrives repaints all of them.
let boardDoc = null;
let treeLeaves = [];
let treeGroups = [];
const pePanel = document.getElementById("promptEditor");
const pePick = document.getElementById("pePick");
const peText = document.getElementById("peText");
const peHint = document.getElementById("peHint");
const peSave = document.getElementById("peSave");

/**
 * The tools a thread can be given, as the daemon sees them: pi's own four by name, and the extension
 * folders installed on this machine. Read on the first open of the list and kept, because only a
 * daemon restart with a new extension installed changes the answer.
 */
let toolCatalogue = null;
let toolsTrouble = "";

async function loadTools() {
  if (toolCatalogue || toolsTrouble) return toolCatalogue;
  try {
    const response = await fetch(`/tools?${auth}`);
    await checkResponse(response);
    toolCatalogue = await response.json();
  } catch (error) {
    toolsTrouble = error.message || String(error);
  }
  return toolCatalogue;
}

/** The daemon's copy of the configuration is the truth; whatever arrives is what the panel shows. */
function applyConfig(config) {
  if (!config) return;
  boardConfig = config;
  paintRuntime();
  paintFocus();
}

/**
 * Every leaf and every folded sum, from the settings the board holds. A setting whose config key is the
 * one its write template fills is read off the config; anything else keeps what the document said, so a
 * config that arrives repaints the tree without a request.
 */
function paintConfig() {
  for (const leaf of treeLeaves) {
    const shown = configValue(leaf.field);
    if (shown !== undefined) leaf.field.value = shown;
  }
  paintTree();
}

function shownConfig(on) {
  configPanel.hidden = !on;
  configBtn.setAttribute("aria-expanded", on ? "true" : "false");
  // The prompt editor was opened from this panel and belongs to it, so it leaves when the panel does.
  if (!on) pePanel.hidden = true;
}

// ---------- every key the board listens for -------------------------------
// One list, and the panel is drawn from it: a key the board learns is a line here, or the map on screen
// starts lying. `keys` is what the hand presses and `does` is what happens, in words read once.
const SHORTCUTS = [
  {
    group: "board",
    rows: [
      { keys: "ctrl", does: "is ⌘ on a Mac, wherever this list says ctrl" },
      { keys: "f", does: "open the files drawer, and press it again to roll it up" },
      { keys: "ctrl+f", does: "open the search drawer and focus its search field" },
      { keys: "a", does: "open the activity drawer, and press it again to roll it up" },
      { keys: "d", does: "open the source control drawer, and press it again to roll it up" },
      { keys: "shift+f", does: "fit every card on the screen" },
      { keys: "0", does: "back to real size, 100%" },
      { keys: "hold m", does: "dictate into the active thread's draft when enabled; release to stop" },
      { keys: "n", does: "jump to the next new card or waiting question" },
      { keys: "o", does: "flip the thread order, newest first or oldest first" },
      { keys: "g", does: "roll the git graph down, and press it again to roll it up" },
      { keys: "x", does: "roll the terminal drawer up from the bottom, and press it again to roll it down" },
      { keys: "k", does: "roll the kontainer topology down, and press it again to roll it up" },
      { keys: "l", does: "roll the logs drawer in from the right, and press it again to roll it out" },
      { keys: "one letter per plugin", does: "open that plugin's panel — assigned in the crossroads settings under plugins" },
      { keys: "t", does: "start a new thread, on a board of threads with no card selected" },
      { keys: "r", does: "name the card you are reading in the message you were writing" },
      { keys: "p", does: "pin the card you are reading, or unpin it" },
      { keys: "q", does: "close the card you are reading" },
      { keys: "delete", does: "delete the thread card you are reading — it first says what would go" },
      { keys: "esc", does: "close a menu, a name being typed or a sheet first, then the plugin panel, then the git graph, then the kontainer topology, then the terminal, then the logs drawer, then the files drawer, or with nothing open, let go of the selected card" },
      { keys: "ctrl+z", does: "undo a close and put the card back" },
      { keys: "ctrl+m", does: "cycle the mode of the card you are reading: agent, plan, boss, discuss, then back on" },
    ],
  },
  {
    group: "git graph",
    rows: [
      { keys: "esc", does: "close a menu, a dialog, a list, the find bar or the commit details first, then roll the graph up" },
      { keys: "ctrl+f", does: "find a commit, a branch or a message in the graph" },
      { keys: "ctrl+r", does: "read the repository again" },
      { keys: "ctrl+h", does: "scroll to HEAD" },
      { keys: "ctrl+s", does: "scroll to the stashes" },
      { keys: "↑ ↓", does: "walk the commits while the details of one are open" },
    ],
  },
  {
    group: "confirming an action",
    rows: [
      { keys: "y", does: "confirm when cancel is the safe default" },
      { keys: "n", does: "cancel the same confirmation" },
    ],
  },
  {
    group: "answering a question",
    rows: [
      { keys: "↑ ↓", does: "walk the choices of the question on the selected card, wrapping at both ends" },
      { keys: "space", does: "pick the ringed choice, and on a question of boxes tick or untick it" },
      { keys: "enter", does: "send the pick, or on a card of questions send them all at once" },
      { keys: "← →", does: "move between the questions of a card that asks several" },
      { keys: "1 - 4", does: "jump the ring to that choice, then enter sends it" },
    ],
  },
  {
    group: "lists and pickers",
    rows: [
      { keys: "↑ ↓", does: "walk the rows of a list" },
      { keys: "enter", does: "take the row you walked to" },
      { keys: "enter / space", does: "on a row in the activity list, open its detail" },
      { keys: "tab", does: "take the first row of a list, or step along the form" },
      { keys: "tab / shift+tab", does: "cycle through the buttons of the panel that is open" },
      { keys: "→", does: "open a folder in the files drawer" },
      { keys: "esc", does: "close the list and keep what you typed" },
    ],
  },
  {
    group: "files drawer",
    rows: [
      { keys: "↑ ↓", does: "walk the tree, and with shift, select the rows it crosses" },
      { keys: "← →", does: "close or open a folder, or step to the folder above" },
      { keys: "home / end", does: "the first or the last row" },
      { keys: "ctrl+a", does: "select every row on screen" },
      { keys: "shift / ctrl + click", does: "select a range, or add one row to the selection" },
      { keys: "F2", does: "rename the row you are on, and enter keeps the name" },
      { keys: "delete", does: "delete the selected paths, through the trash bin first" },
      { keys: "ctrl+x / ctrl+c / ctrl+v", does: "cut, copy and paste paths inside the tree" },
      { keys: "enter / double-click a file", does: "open it in the editor" },
      { keys: "ctrl+s", does: "in the editor, write the file back and keep it open" },
      { keys: "drag a row", does: "move it into a folder, and onto a thread card to reference it there" },
      { keys: "right-click a row", does: "cut, copy, paste, rename, delete, copy a path, or reference it in a thread" },
      { keys: "right-click a file in source control", does: "open its menu: diff, open, stage, discard, ignore or reveal" },
      { keys: "click a file in source control", does: "view its diff before committing" },
      { keys: "esc", does: "close the editor when it has no unsaved changes, then the menu or the name being typed, then the drawer" },
    ],
  },
  {
    group: "writing",
    rows: [
      { keys: "enter", does: "send the message" },
      { keys: "shift+enter", does: "start a new line instead of sending" },
      { keys: "esc", does: "hand the keyboard back to the board and keep the text" },
      { keys: "@", does: "list the files and folders you can name" },
      { keys: "!", does: "at the start of a line, run it as a shell command" },
      { keys: "ctrl+v", does: "paste an image and it goes with the message" },
      { keys: "ctrl+enter", does: "save a note" },
      { keys: "ctrl+enter", does: "in the source control drawer, commit the staged files, or continue a merge" },
      { keys: "enter", does: "save a card name you are changing" },
      { keys: "double-click a message title", does: "rewrite that message" },
    ],
  },
  {
    group: "mouse",
    rows: [
      { keys: "ctrl + wheel", does: "zoom the board in and out" },
      { keys: "wheel", does: "on the background, pan the board" },
      { keys: "drag the background", does: "move the board around" },
      { keys: "middle-drag", does: "move the board from anywhere on it" },
      { keys: "drag a card", does: "move it, and move the whole group when the card is one of several selected" },
      { keys: "ctrl + drag", does: "read the text of a message instead of moving its card" },
      { keys: "shift + drag", does: "select the cards inside a rectangle" },
      { keys: "shift / ctrl + click", does: "add a card to the selection" },
      { keys: "card corner", does: "resize the card" },
      { keys: "double-click a card title", does: "rename the card" },
      { keys: "click a choice", does: "pick it, and enter or the send button under the choices answers it" },
      { keys: "press a question card", does: "hold its expiry, so a question you touch waits for your answer" },
    ],
  },
];

/** The panel, drawn once from that list: a heading per group, then a row of keys beside what it does.
 * A plugin's own letter is a live row: the list is drawn when the settings are read, so the map always
 * is the map, with the letters the crossroads settings assigned. */
function paintShortcuts() {
  const live = [...pluginShortcuts.entries()].map(([letter, hit]) => ({
    keys: letter,
    does: `open the ${hit.panel.title || hit.panel.name} plugin, in the ${hit.drawer ? "drawers" : "toolbox"}`,
  }));
  const groups = live.length ? [...SHORTCUTS, { group: "plugins", rows: live }] : SHORTCUTS;
  shortcutList.replaceChildren(
    ...groups.flatMap((group) => [
      Object.assign(el("p", "cfg-head"), { textContent: group.group }),
      ...group.rows.map((row) => {
        const line = el("div", "cfg-row");
        line.append(Object.assign(el("b"), { textContent: row.keys }), Object.assign(el("span"), { textContent: row.does }));
        return line;
      }),
    ]),
  );
}

/**
 * Whether a panel of the header is reading the screen. Both of them cover the board, so the letters the
 * map on screen teaches are not the letters a board key may act on behind it. An open header menu covers
 * the board the same way, so its own letters wait behind it too. The git drawer covers it
 * the same way, and has its own `g` to roll it up, so the board's letters wait behind it too, and so does
 * a plugin's panel, whose page is the only thing the keyboard can reach while it is down.
 */
const panelUp = () => !configPanel.hidden || headerMenus.some(({ menu }) => !menu.hidden) || pluginPanel.isOpen() || logsDrawer.isOpen() || gitDrawer.isOpen() || terminalDrawer.isOpen() || kontainerDrawer.isOpen();

// ---------- the settings tree ---------------------------------------------
// One walk over the document, and a leaf that says what it is: a `toggle` writes the flip of what it
// holds, a `prompt` opens the file, and anything with a `pick` opens the picker of that name, which
// posts the choice itself. A text-shaped leaf with no picker of its own is typed where it is shown.
// Nothing here knows a setting by name.

/** Where this board keeps which groups it has folded. Two boards keep two shapes. */
function foldKey() {
  return `pi-studio.board.collapsed.v1.${workspace}`;
}

/** The folded shape the human left, by dotted group path; a group nobody has touched is absent. */
function foldsRead() {
  try {
    const held = JSON.parse(localStorage.getItem(foldKey()) || "{}");
    return held && typeof held === "object" && !Array.isArray(held) ? held : {};
  } catch {
    return {};
  }
}

/** Whether a group opens: the shape the human left, else the document's own default. */
function foldOpen(path, group) {
  const held = foldsRead()[path];
  return typeof held === "boolean" ? held : group.open !== false;
}

/** One group folded or unfolded, remembered for this board alone. */
function foldRemember(path, open) {
  const held = foldsRead();
  held[path] = open;
  try {
    localStorage.setItem(foldKey(), JSON.stringify(held));
  } catch {}
}

/**
 * The panel is drawn from the daemon's document, so it is read on every open: the same page serves every
 * board, and a setting added to the daemon shows up here without a reload.
 */
async function loadBoardSettings() {
  try {
    const response = await fetch(`/settings/board?${auth}`);
    await checkResponse(response);
    boardDoc = await response.json();
    renderTree(boardDoc);
  } catch (error) {
    boardDoc = null;
    treeLeaves = [];
    treeGroups = [];
    // The row drawn for the map went with the tree, so nothing is left holding a stale switch.
    OWN_SWITCHES.overviewMap.leaf = null;
    const line = el("p", "cfg-failure");
    line.textContent = `could not read this board's settings: ${error.message || error}`;
    cfgTree.replaceChildren(line);
  }
}

/** A write has landed and the panel is on screen, so the document behind it is read again. */
function refreshSettings() {
  if (configPanel.hidden) return;
  void loadBoardSettings();
}

/** The whole panel: the groups, and the one line under them. The footnote lives outside the tree, below
 * the hotkeys, so a redraw of the tree never moves it. */
function renderTree(doc) {
  treeLeaves = [];
  treeGroups = [];
  const nodes = [];
  if (doc.title) {
    const head = el("p", "cfg-head");
    head.textContent = doc.title;
    nodes.push(head);
  }
  for (const group of doc.groups ?? []) nodes.push(renderGroup(group, "").fold);
  cfgTree.replaceChildren(...nodes);
  if (cfgFoot) cfgFoot.textContent = doc.foot || "";
  paintConfig();
  // The map is painted here as well as when the plugin doors list: opening the panel after the doors
  // arrived must still show their letters, and the load-time paint ran while the map was empty.
  paintShortcuts();
}

/** One group: a `<details>` whose leaves come first and whose own groups follow, to any depth. */
function renderGroup(group, parentPath) {
  const path = groupPath(parentPath, group.id);
  const fold = el("details", "cfg-group");
  fold.open = foldOpen(path, group);
  fold.title = group.help ?? "";
  const summary = document.createElement("summary");
  const label = el("span");
  label.textContent = group.label ?? group.id;
  const preview = el("span", "cfg-preview");
  summary.append(label, preview);
  const kids = el("div", "cfg-kids");
  const mine = [];
  for (const field of group.fields ?? []) {
    const leaf = renderLeaf(field);
    kids.append(leaf.row);
    mine.push(leaf);
  }
  if (path === "canvas") kids.append(renderScaleGroup());
  for (const child of group.groups ?? []) {
    const drawn = renderGroup(child, path);
    kids.append(drawn.fold);
    mine.push(...drawn.leaves);
  }
  fold.append(summary, kids);
  fold.addEventListener("toggle", () => foldRemember(path, fold.open));
  treeGroups.push({ preview, leaves: mine });
  return { fold, leaves: mine };
}

// Both values belong to this browser, so the daemon's board settings document carries neither.
function renderScaleGroup() {
  const fold = el("details", "cfg-group");
  fold.open = foldOpen("canvas.scale", { open: false });
  fold.addEventListener("toggle", () => foldRemember("canvas.scale", fold.open));
  const summary = el("summary");
  summary.textContent = "scale";
  const kids = el("div", "cfg-kids");
  for (const surface of ["desktop", "mobile"]) {
    const row = el("label", "cfg-row is-typed");
    const label = el("span");
    label.textContent = surface;
    const select = el("select", "cfg-type");
    select.dataset.uiScale = surface;
    addUiScaleOptions(select);
    select.value = readUiScale(surface);
    select.addEventListener("change", () => {
      if (!writeUiScale(surface, select.value)) {
        select.value = readUiScale(surface);
        select.setCustomValidity("This browser could not save the choice.");
        select.reportValidity();
        select.setCustomValidity("");
      }
    });
    row.append(label, select);
    kids.append(row);
  }
  fold.append(summary, kids);
  return fold;
}

/** A leaf whose value is typed rather than picked: a `combo`, or free text, with no picker of its own. */
function typedLeaf(field) {
  return !field.pick && (field.type === "combo" || field.type === "text" || field.type === "number");
}

/**
 * A whole text saved to a route rather than picked from a list: the two instruction files a workspace keeps
 * beside its code. The box holds the file, and the file changes only when its own save is pressed, because a
 * text written on every keystroke is not a file anybody meant.
 *
 * Nothing here knows a field by name: the text is read from the route the document names and written back
 * through the same leaf's `write` template, so one control serves either file.
 */
function renderProseLeaf(field) {
  const row = el("div", "cfg-row is-prose");
  row.title = field.help ?? "";
  const head = el("div", "cfg-prose-head");
  const label = el("span");
  label.textContent = field.label ?? field.id;
  const state = el("b");
  head.append(label, state);
  const area = el("textarea", "cfg-prose");
  area.id = `field-${field.id}`;
  area.rows = 8;
  area.spellcheck = false;
  area.setAttribute("aria-label", field.label ?? field.id);
  const actions = el("div", "cfg-prose-actions");
  const size = el("span", "cfg-prose-size", "");
  const save = el("button", "cfg-prose-save");
  save.type = "button";
  save.textContent = "save";
  save.title = `write this file (POST ${field.write?.route})`;
  save.disabled = true;
  actions.append(size, save);
  row.append(head, area, actions);
  // What the file last said. A save is worth pressing only when the box differs from it.
  let saved = "";
  const say = (text) => (state.textContent = text);
  const paint = () => {
    const lines = area.value ? area.value.split("\n").length : 0;
    size.textContent = `${area.value.length.toLocaleString()} chars · ${lines} line${lines === 1 ? "" : "s"}`;
    save.disabled = area.value === saved;
  };
  area.addEventListener("input", () => {
    say(area.value === saved ? "" : "unsaved");
    paint();
  });
  save.addEventListener("click", async () => {
    const wrote = await writeLeaf(field, area.value);
    if (!wrote) return;
    saved = area.value;
    say("saved");
    paint();
  });
  // The file is read once, when the box is drawn. A workspace that has not written one yet answers with
  // empty text, which is a box waiting to be filled rather than an error to read.
  (async () => {
    say("reading…");
    try {
      const response = await fetch(`${field.source}${field.source.includes("?") ? "&" : "?"}${auth}`);
      if (!response.ok) throw new Error((await response.text()).slice(0, 120) || response.statusText);
      const answer = await response.json();
      saved = String(answer.text ?? "");
      area.value = saved;
      // pi reads an override file instead of AGENTS.md when one sits beside it, so this box would be
      // editing a file nothing reads. The line says so; it is not a refusal.
      say(answer.override ? "AGENTS.override.md is read instead" : "saved");
    } catch (error) {
      say(`could not read it: ${error.message || error}`);
    }
    paint();
  })();
  // A repaint of the panel must not take the box from under the human, so this leaf's text is its own.
  const leaf = { field, row, value: area, set: () => {} };
  treeLeaves.push(leaf);
  return leaf;
}

/**
 * One leaf: a label, its value, and the click that changes it. A switch the page answers for is drawn the
 * same way and read from the page rather than from the leaf, so it says `on` or `off` like the rest and
 * keeps saying it when the board's own key turns it.
 */
function renderLeaf(field) {
  // A whole text is not a row with a value on its right: it is a box that holds a file, and its own save.
  if (field.type === "prose") return renderProseLeaf(field);
  if (typedLeaf(field)) return renderTypedLeaf(field);
  const own = OWN_SWITCHES[field.id];
  const row = el("button", "cfg-row");
  row.type = "button";
  row.title = field.help ?? "";
  const label = el("span");
  label.textContent = field.label ?? field.id;
  const value = el("b");
  row.append(label, value);
  row.addEventListener("click", () => (own ? own.set(!own.state()) : void openLeaf(field, row)));
  const leaf = {
    field,
    row,
    value,
    set: () => {
      if (own) field.value = own.state();
      value.textContent = leafShown(field);
    },
  };
  if (own) own.leaf = leaf;
  treeLeaves.push(leaf);
  return leaf;
}

/**
 * A value the panel has no picker for is typed in its own row: the leaf keeps the line, the label and
 * the value it had, the box writes through the route the document names once the human is done, and a
 * leaf that carries `browse` offers the machine's own dialog beside it. Nothing here knows a field by
 * name.
 */
function renderTypedLeaf(field) {
  const row = el("div", "cfg-row is-typed");
  row.title = field.help ?? "";
  const label = el("span");
  label.textContent = field.label ?? field.id;
  const input = el("input", "cfg-type");
  input.type = field.type === "number" ? "number" : "text";
  input.value = String(field.value ?? "");
  input.placeholder = field.placeholder ?? "";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("aria-label", field.label ?? field.id);
  row.append(label, input);
  // The leaf's own list is a suggestion rather than a wall, so the box completes from it and still takes
  // a name the machine never answered with.
  const options = Array.isArray(field.options) ? field.options : [];
  if (options.length) {
    const catalog = document.createElement("datalist");
    catalog.id = `cfg-options-${field.id}`;
    for (const option of options) {
      const item = document.createElement("option");
      item.value = String(option);
      catalog.append(item);
    }
    input.setAttribute("list", catalog.id);
    row.append(catalog);
  }
  input.addEventListener("change", () => void writeLeaf(field, input.value.trim()));
  if (field.browse) row.append(browsePick(field, input));
  // A repaint that arrives while the human is typing must not take the box from under them.
  const leaf = {
    field,
    row,
    value: input,
    set: () => {
      if (document.activeElement !== input) input.value = String(field.value ?? "");
    },
  };
  treeLeaves.push(leaf);
  return leaf;
}

/** What a leaf says on its right: a yes or a no, how much is off, or the value itself. */
function leafShown(field) {
  if (field.type === "toggle") return field.value === true ? "on" : "off";
  if (field.type === "list") {
    const off = Array.isArray(field.value) ? field.value.length : 0;
    return off ? `${off} off` : "all on";
  }
  if (field.type === "prompt" || field.type === "prose") return "";
  if (field.id === "childIntegration") return childIntegrationLabel(field.value ?? "");
  const text = String(field.value ?? "");
  return text ? shortModel(text) : "";
}

/**
 * What one leaf says in a folded group: its label and then its value, because a value alone — an `on`, a
 * `some` — says nothing about what it is the value of. A leaf with nothing to show is its label alone.
 */
function leafLine(leaf) {
  const label = leaf.field.label ?? leaf.field.id;
  const shown = leafShown(leaf.field);
  return shown ? `${label} ${shown}` : label;
}

/** What a folded group says: its leaves in order, or how many files when they are all prompt files. */
function groupPreview(leaves) {
  if (!leaves.length) return "";
  if (leaves.every((leaf) => leaf.field.type === "prompt")) {
    return `${leaves.length} file${leaves.length === 1 ? "" : "s"}`;
  }
  return leaves.map(leafLine).join(" · ");
}

/**
 * What the board's config says a leaf is worth, read from the template the field writes rather than
 * from its name: the keys the template fills are the keys the config answers in, and the two halves of
 * a split value come back joined with the same split. A setting the config names otherwise (a picker's
 * route answers `thinking` for the `level` it is given) is left to the reread that follows a write.
 */
function configValue(field) {
  const body = field.write?.body;
  if (!body || typeof body !== "object") return undefined;
  const keysFilledWith = (token) => Object.keys(body).filter((key) => body[key] === token);
  const whole = keysFilledWith("@value");
  if (field.type === "list") {
    // A list of names can arrive split over two keys, the built-in tools and the extensions, and the
    // row counts what is off in both.
    const held = whole.map((key) => boardConfig[key]).filter(Array.isArray);
    return held.length === whole.length && whole.length ? held.flat() : undefined;
  }
  if (whole.length) {
    const [key] = whole;
    if (!(key in boardConfig)) return undefined;
    if (field.type === "toggle") return boardConfig[key] !== false;
    const text = String(boardConfig[key] ?? "");
    return text ? text : undefined;
  }
  const [head] = keysFilledWith("@head");
  const [rest] = keysFilledWith("@rest");
  if (!head || !rest || !boardConfig[head] || !boardConfig[rest]) return undefined;
  return `${boardConfig[head]}${field.split ?? "/"}${boardConfig[rest]}`;
}

/** The values on every row, and the sum on every folded group. */
function paintTree() {
  for (const leaf of treeLeaves) leaf.set();
  for (const group of treeGroups) group.preview.textContent = groupPreview(group.leaves);
}

/**
 * One leaf written through the route the document names, with the template it carries: `@value` is the
 * control's own value, `@head` and `@rest` are the halves of `split` at the first separator, and any
 * other string is a literal the daemon expects (a prompt name, say).
 */
async function writeLeaf(field, value) {
  const write = field.write;
  if (!write?.route) return null;
  const body = settingsWriteBody(field, value);
  try {
    const response = await fetch(`${write.route}?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await checkResponse(response);
    const payload = await response.json();
    if (payload.config) applyConfig(payload.config);
    // The row says what it wrote at once; the daemon's frame then rereads the document, which is the
    // whole truth about this setting.
    field.value = value;
    paintConfig();
    return payload;
  } catch (error) {
    hintLine(`could not change it: ${error.message || error}`, true);
    return null;
  }
}

/**
 * The button beside a typed leaf whose document carries `browse`: the machine's own file dialog, the same
 * POST the defaults page makes, and the answer written through the leaf's own route. A refusal lands in
 * the panel's own line, where every other write's refusal lands.
 */
function browsePick(field, input) {
  const button = el("button", "omni-browse");
  button.type = "button";
  button.textContent = "browse…";
  button.title = `pick a file with the machine's own dialog (POST ${field.browse})`;
  button.addEventListener("click", async () => {
    // The daemon's own sentence is the whole story when it refused ("no file dialog on this machine"), so
    // the panel's words are only for a failure that arrived without one.
    let said = "";
    try {
      const response = await fetch(`${field.browse}?${auth}`, { method: "POST" });
      if (!response.ok) {
        said = (await response.text()).slice(0, 160) || response.statusText;
        throw new Error(said);
      }
      const data = await response.json();
      if (data.cancelled) return;
      input.value = data.file;
      input.focus();
      await writeLeaf(field, input.value.trim());
    } catch (error) {
      hintLine(said || `no file dialog: ${error.message || error}`, true);
    }
  });
  return button;
}

/** A leaf pressed: flip a switch, open a file, or hand the work to the picker that names it. */
async function openLeaf(field, row) {
  if (field.type === "toggle") {
    await writeLeaf(field, field.value !== true);
    return;
  }
  if (field.type === "prompt") {
    pePanel.hidden = false;
    try {
      await loadPrompts();
      await openPrompt(field.file ?? field.value);
    } catch (error) {
      peHint.textContent = `could not read it: ${error.message || error}`;
    }
    return;
  }
  // Every picker here writes the board's default itself and broadcasts the config that follows, so the
  // choice is never posted twice.
  if (field.pick) await openPick(field.pick, row, true, null, field);
}

// ---------- clean and new ------------------------------------------------
// Cleaning is safe, so it happens on the click. Starting over throws away every card, so the same
// button turns into a question and the second click is the answer.
const cleanBtn = document.getElementById("cleanBtn");
const newBtn = document.getElementById("newBtn");

async function postBoardAction(path) {
  try {
    const response = await fetch(`/${path}?${auth}`, { method: "POST" });
    await checkResponse(response);
    return await response.json();
  } catch (error) {
    hintLine(`could not ${path === "new" ? "start over" : "clean"}: ${error.message || error}`, true);
    return null;
  }
}

// ---------- the clean summary ---------------------------------------------
// One clean can report a dozen worktrees, and the footer is one line: the whole answer opens in a sheet
// shaped like the row detail one, and the footer keeps only the receipt.
const cleanPanel = document.getElementById("cleanDetail");
const cleanPanelName = document.getElementById("cleanDetailName");
const cleanPanelMeta = document.getElementById("cleanDetailMeta");
const cleanPanelBody = document.getElementById("cleanDetailBody");
const cleanPanelClose = document.getElementById("cleanDetailClose");
/** The press the open sheet belongs to, for a focus that goes back where it came from. */
let cleanedOpener = null;

/** A number and the word beside it, as the rest of the board words its counts. */
const counted = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The reasons a sweep gives that are not about the work a tree holds: a folder that is no repository any
 * more, a read git refused, a registration that names no commit, a repo with no integration branch to
 * measure against, and a child still writing in the tree. Everything else is about the work, so a sentence
 * this list does not know keeps the warning rather than dropping it.
 */
const KEPT_NOT_ABOUT_WORK = [
  "not a repository",
  "could not",
  "its registration names no commit",
  "no integration branch",
  "its child is still running",
];
const keptHoldsWork = (reason) => !KEPT_NOT_ABOUT_WORK.some((said) => String(reason ?? "").includes(said));

/**
 * The whole answer to a clean: one row per worktree that went, one per worktree the sweep would not
 * touch, then the threads and rail rows it forgot. A section with nothing in it is left out, so a clean
 * that took one worktree does not fill the sheet with empty headings.
 */
function openCleanSheet({ kept, removed, dead, rows, noun = "worktree" }, opener = housekeepingBtn) {
  cleanedOpener = opener;
  cleanPanelName.textContent = [
    removed.length ? `${counted(removed.length, noun)} removed` : "",
    kept.length ? `${kept.length} kept` : "",
  ]
    .filter(Boolean)
    .join(", ");
  cleanPanelMeta.textContent = [dead ? counted(dead, "dead thread") : "", rows ? counted(rows, "rail row") : ""]
    .filter(Boolean)
    .join(" · ");
  const parts = [];
  const add = (node) => {
    if (node) parts.push(node);
  };
  // What the sweep knows and the folder no longer shows: the ignored files and the cards that went with a
  // tree without a diff to show either, and a branch git would not delete. All three are said in plain
  // words, because the human may still want them back.
  add(
    panelBlock(
      "what went",
      panelFields(
        removed.map((tree) => {
          const beside = [
            tree.ignoredPaths ? counted(tree.ignoredPaths, "ignored file") : "",
            tree.cards ? counted(tree.cards, "card") : "",
            tree.branchKept ? "branch left behind" : "",
          ]
            .filter(Boolean)
            .join(", ");
          return [tree.branch || tree.path, beside || tree.note || "removed"];
        }),
      ),
    ),
  );
  // The reason is the sweep's own sentence, passed through as it came, and it is the whole of the row's line:
  // a row can be kept because its child is still running or because git could not be read, and neither is work
  // the human has to decide about. So the sentence about work rides on the rows whose reason is about work,
  // rather than heading every row here.
  const held = (reason) => (reason && keptHoldsWork(reason) ? `${reason} · this holds work only you can decide about` : reason);
  const stayed = panelFields(kept.map((tree) => [tree.branch || tree.path, held(tree.kept)]));
  add(panelBlock("what stayed", stayed));
  add(
    panelBlock(
      "the rest",
      panelFields([
        [dead ? "threads" : "", dead ? `${counted(dead, "dead thread")} forgotten` : ""],
        [rows ? "rows" : "", rows ? `${counted(rows, "rail row")} dropped` : ""],
      ]),
    ),
  );
  cleanPanelBody.replaceChildren(...parts);
  cleanPanel.hidden = false;
  // The sheet itself takes the focus, so a second Enter goes nowhere instead of closing what just
  // opened. Tab walks in from here.
  cleanPanel.focus();
}

function closeCleanSheet() {
  if (cleanPanel.hidden) return;
  cleanPanel.hidden = true;
  cleanPanelBody.replaceChildren();
  // Cleaning is a click on a clean button, so the focus goes back to the one that was pressed: the rail's
  // own press can have gone with the rows it freed, and then the footer's button is the same press.
  const back = cleanedOpener && cleanedOpener.offsetParent !== null ? cleanedOpener : housekeepingBtn;
  cleanedOpener = null;
  back.focus();
}

cleanPanelClose.addEventListener("click", closeCleanSheet);
cleanPanel.addEventListener("click", (event) => {
  if (event.target === cleanPanel) closeCleanSheet();
});
cleanPanel.addEventListener("keydown", (event) => {
  // The sheet covers the board, so a board shortcut behind it would act on what is out of reach. The
  // key stops at the sheet, which saves every board handler its own check.
  event.stopPropagation();
  if (event.key === "Escape") {
    event.preventDefault();
    closeCleanSheet();
    return;
  }
  // The sheet holds the keyboard while it is open, so tab cannot walk the board behind it. Two stops are
  // inside: the close button and the body, and tab cycles between them both ways.
  if (event.key === "Tab") {
    event.preventDefault();
    const stops = [cleanPanelClose, cleanPanelBody];
    const at = stops.indexOf(document.activeElement);
    const step = event.shiftKey ? stops.length - 1 : 1;
    stops[at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step) % stops.length].focus();
  }
});

cleanBtn.addEventListener("click", async () => {
  closeHeaderMenus();
  const result = await postBoardAction("clean");
  if (!result) return;
  // A tree the sweep would not touch is the one thing here that needs saying: it holds work, and
  // the human is the only one who can decide what happens to it.
  const kept = (result.trees ?? []).filter((tree) => tree.kept);
  const removed = (result.trees ?? []).filter((tree) => tree.removed);
  const dead = (result.removed ?? []).length;
  const rows = Number(result.rows) || 0;
  if (!removed.length && !kept.length && !dead) {
    footNote("nothing to clean");
    return;
  }
  openCleanSheet({ kept, removed, dead, rows });
  // The sheet covers the board, so the footer keeps the receipt alone: what the click did, in one
  // clause short enough for a strip that shares its line with the board's own figures.
  const went = [removed.length ? counted(removed.length, "worktree") : "", dead ? counted(dead, "thread") : ""].filter(Boolean);
  footNote(went.length ? `cleaned ${went.join(" and ")}` : `${counted(kept.length, "worktree")} kept`);
});

// The second press of `new` is the confirmation, in the same four seconds and with the same `armed` as
// every other press that has to be asked twice.
resetNewBtn = armedPress(newBtn, "new", async () => {
  closeHeaderMenus();
  const result = await postBoardAction("new");
  if (!result) return;
  // The board arrives as a fresh snapshot, so there is nothing to clear here.
  hintLine("a new board in the same workspace");
});

// ---------- removing a thread --------------------------------------------
// The trash is the only press on this board that destroys work: the card, the conversation on it, the
// folder its thread worked in and that thread's branch all go, in that order, and nothing is kept. So
// the sheet says what would be lost before it offers the press, and the press is the second one.
const removePanel = document.getElementById("removeDetail");
const removePanelName = document.getElementById("removeDetailName");
const removePanelMeta = document.getElementById("removeDetailMeta");
const removePanelBody = document.getElementById("removeDetailBody");
const removePanelClose = document.getElementById("removeDetailClose");
const removeKeep = document.getElementById("removeDetailKeep");
const removeGo = document.getElementById("removeDetailGo");
setConfirmationHotkeys(removePanel, { confirm: removeGo, cancel: removeKeep });

/** The card the open sheet belongs to, and the trash the focus goes back to. */
let removeCard = null;
let removeOpener = null;
/** What the sheet calls the thread, for a receipt that comes back without a title. */
let removeName = "this thread";

/** One POST with a body, and the daemon's own words in the footer when it refuses. */
async function postRemove(path, body, what) {
  try {
    const response = await fetch(`/${path}?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error((await response.text()).trim().slice(0, 80) || response.statusText);
    return await response.json();
  } catch (error) {
    // A daemon older than these routes answers 404, which is one footer line and not an exception.
    footNote(`could not ${what}: ${error.message || error}`, true);
    return null;
  }
}

/**
 * The board's one confirmation: the first press turns the button into a question for four seconds and
 * the second press is the answer. A button that carries a label of its own, the way each leftover's press
 * names what it clears, keeps it for the reset and says the question while it is armed, so a reader who
 * cannot see the word change hears it too. A label is what the button says, so it may also be the glyph
 * the button draws: text goes back as text and a node as itself.
 */
function armedPress(button, label, act) {
  let armedAt = 0;
  const named = button.getAttribute("aria-label");
  const reset = () => {
    armedAt = 0;
    button.replaceChildren(label);
    if (named === null) button.removeAttribute("aria-label");
    else button.setAttribute("aria-label", named);
    button.classList.remove("armed");
  };
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const now = Date.now();
    if (now - armedAt > 4000) {
      armedAt = now;
      button.textContent = "sure?";
      button.setAttribute("aria-label", named === null ? "sure? press again to confirm" : `sure? ${named}`);
      button.classList.add("armed");
      setTimeout(() => {
        if (Date.now() - armedAt >= 4000) reset();
      }, 4200);
      return;
    }
    reset();
    void act();
  });
  return reset;
}

// The sheet has already asked what the removal costs, so its yes is one press: the red button is the
// confirmation, and a "sure?" on top of it would ask the same question twice.
removeGo.addEventListener("click", () => void removeThread());

/**
 * The trash on a thread: the sheet opens at once with the line that it is asking, then holds what the
 * removal would cost. The remove press stays dead until that answer is on screen, so nobody presses yes
 * on a sheet that has not said what goes with the card.
 */
async function openRemoveSheet(entry, opener) {
  removeCard = entry.id;
  removeOpener = opener || null;
  removeName = entry.data.title || "this thread";
  removePanelName.textContent = removeName;
  removePanelMeta.textContent = "";
  removeGo.disabled = true;
  const looking = el("div", "gone");
  looking.textContent = "looking at what would go with it…";
  removePanelBody.replaceChildren(looking);
  removePanel.hidden = false;
  removePanel.focus();
  const preview = await postRemove("remove/preview", { card: entry.id }, "read what this thread holds");
  // A sheet the reader closed while the daemon was thinking must not be painted over.
  if (removePanel.hidden || removeCard !== entry.id) return;
  if (!preview) {
    closeRemoveSheet();
    return;
  }
  paintRemoveSheet(preview);
  removeGo.disabled = false;
}

/** What the removal would cost, said before the press that pays for it. */
function paintRemoveSheet(preview) {
  const dirty = Number(preview.dirty) || 0;
  const commits = Number(preview.commits) || 0;
  const base = preview.base || "";
  // A thread that never got a worktree has no folder and no branch, so nothing is claimed about either.
  const tree = Boolean(preview.path || preview.branch);
  removeName = preview.thread?.title || removeName;
  removePanelName.textContent = removeName;
  removePanelMeta.textContent = preview.branch || preview.path || "no folder";
  // One sentence for the whole of it: what goes, and the fact that nothing comes back. The branch is named
  // only when the thread has one, the way the risk block below keeps its branch clauses.
  const warning = el("div", "act-note");
  warning.textContent = preview.path
    ? preview.branch
      ? "This removes the card, the conversation on it, the folder the thread worked in and its branch. Nothing is kept, so there is no undo."
      : "This removes the card, the conversation on it and the folder the thread worked in. Nothing is kept, so there is no undo."
    : preview.branch
      ? "This removes the card, the conversation on it and its branch. Nothing is kept, so there is no undo."
      : "This removes the card and the conversation on it. Nothing is kept, so there is no undo.";
  const parts = [warning];
  // The ignored files git deletes without a word, named while they fit on the page: a list says more
  // than a count, so the line that only counted them is kept for the case where no list fits.
  const ignoredNames = Array.isArray(preview.ignoredNames) ? preview.ignoredNames : [];
  // The counts in words: the work sitting in the folder, the files git deletes without a word, and the work
  // that never left the branch. The two clauses that talk about the branch are only said when there is one:
  // a folder before its first commit is detached, and a sentence about a branch it does not have is noise.
  if (tree) {
    const ignored = Number(preview.ignored) || 0;
    const risk = el("div", "act-prose");
    risk.textContent = [
      dirty ? `${counted(dirty, "uncommitted file")} in the folder would go` : "nothing uncommitted",
      ignored && !ignoredNames.length
        ? `${counted(ignored, "ignored file")} would go with the folder, and no diff can show ${ignored === 1 ? "it" : "them"}`
        : "",
      commits
        ? `${counted(commits, "commit")} never reached ${base || "another branch"}`
        : preview.branch
          ? base
            ? `no commit on the branch is missing from ${base}`
            : "no commit on the branch is waiting for another"
          : "",
    ]
      .filter(Boolean)
      .join("\n");
    parts.push(panelBlock("the work at risk", risk));
  }
  // The list carries the sentence the count used to: named or counted, these are files no diff can draw,
  // so the sheet never leaves that unsaid.
  if (ignoredNames.length) {
    const names = el("div", "act-kv");
    for (const name of ignoredNames) {
      const row = el("div", "act-row");
      row.appendChild(el("span", "v"));
      row.children[0].textContent = String(name);
      names.appendChild(row);
    }
    const said = el("div", "gone");
    said.textContent = "git ignores these, so it deletes them without asking, and no diff can show them";
    const block = panelBlock("the ignored files that would go", names);
    block.appendChild(said);
    parts.push(block);
  }
  // The daemon's own line about this removal, when it has one: it is the only thing that can say why a
  // folder has no diff, so it stands on its own rather than under a heading that would contradict it.
  if (preview.note) {
    const said = el("div", "gone");
    said.textContent = preview.note;
    parts.push(said);
  }
  // The diff is the reason for the question, so it is the body of the sheet. Nothing is drawn empty under
  // a heading when there is nothing to show and a note has already explained it.
  if (preview.diff) {
    const block = panelBlock("the changes that would go", panelDiff(preview.diff));
    if (preview.trunc) block.appendChild(el("div", "cut")).textContent = "cut short: the folder holds more changes than this";
    parts.push(block);
  }
  // A file git has never seen has no diff to draw, so the sheet names it. Without this a folder holding one
  // new file counts it above and then says it is clean below, which is the wrong way round on a press that
  // cannot be undone. A name with a folder behind it is here too, which is why the words say files and
  // folders rather than calling a directory a file.
  const fresh = Array.isArray(preview.new) ? preview.new : [];
  const newCount = Array.isArray(preview.new) ? fresh.length : Number(preview.new) || 0;
  if (newCount) {
    const names = el("div", "act-kv");
    for (const name of fresh.length ? fresh : [counted(newCount, "new item")]) {
      const row = el("div", "act-row");
      row.appendChild(el("span", "v"));
      row.children[0].textContent = String(name);
      names.appendChild(row);
    }
    const said = el("div", "gone");
    said.textContent = "git has never seen these, so it has no diff to draw for them";
    const block = panelBlock("the new files and folders that would go", names);
    block.appendChild(said);
    parts.push(block);
  } else if (tree && !preview.note && !dirty) {
    const none = el("div", "gone");
    none.textContent = "the folder is clean, so there is no diff to show";
    parts.push(panelBlock("the changes that would go", none));
  }
  removePanelBody.replaceChildren(...parts);
}

function closeRemoveSheet() {
  if (removePanel.hidden) return;
  removePanel.hidden = true;
  removePanelBody.replaceChildren();
  removeCard = null;
  removeGo.disabled = true;
  // The trash may have gone with the card it sat on, in which case the focus has nowhere to go.
  removeOpener?.focus();
  removeOpener = null;
}

removePanelClose.addEventListener("click", closeRemoveSheet);
removeKeep.addEventListener("click", closeRemoveSheet);
removePanel.addEventListener("click", (event) => {
  if (event.target === removePanel) closeRemoveSheet();
});
removePanel.addEventListener("keydown", (event) => {
  // The sheet covers the board, so a board shortcut behind it would act on what is out of reach.
  event.stopPropagation();
  if (event.key === "Escape") {
    event.preventDefault();
    closeRemoveSheet();
    return;
  }
  // Four stops are inside: the close button, the body and the two answers. A dead remove button is not
  // one of them, so tab cannot land on a nothing before the sheet has said what goes with the card.
  if (event.key === "Tab") {
    event.preventDefault();
    const stops = [removePanelClose, removePanelBody, removeKeep, removeGo].filter((stop) => !stop.disabled);
    const at = stops.indexOf(document.activeElement);
    const step = event.shiftKey ? stops.length - 1 : 1;
    stops[at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step) % stops.length].focus();
  }
});

/** The second press. The daemon does the whole of it; this asks, then says what it did. */
async function removeThread() {
  const card = removeCard;
  if (!card) return;
  const name = removeName;
  removeGo.disabled = true;
  const receipt = await postRemove("remove", { card }, "remove it");
  // A removal the daemon refused leaves the thread alive, so the card stays where it is and the footer's
  // own line says why. The focus goes back to the trash the sheet was opened from, which still sits on it.
  if (!receipt) {
    closeRemoveSheet();
    return;
  }
  // The card leaves this board at once: the daemon broadcasts the removal to every other tab, and a tab
  // that asked does not wait for the echo of its own press. It leaves before the sheet closes, because the
  // trash the sheet was opened from sits on it: a focus handed back to that button lands on nothing. The
  // leftovers button survives, and it is where what the removal could not take is read.
  const entry = byId.get(card);
  if (entry) dropCard(entry);
  removeOpener = leftBtn;
  closeRemoveSheet();
  footNote(removeReceipt(receipt, name));
}

/** The words the daemon's steps use for the things that go, as a reader would say them. */
const REMOVE_STEP_WORDS = { child: "child threads", card: "card", session: "conversation", tree: "folder", branch: "branch" };

/** What one removal did, in the one line the footer has: the whole of it, or what would not go. */
function removeReceipt(receipt, name) {
  const what = receipt.thread?.title || name || "the thread";
  const stuck = (receipt.steps ?? []).filter((step) => !step.ok);
  if (stuck.length) {
    const why = stuck.map((step) => step.note || `its ${REMOVE_STEP_WORDS[step.what] || step.what} would not go`);
    return `removed ${what}, but ${why.join("; ")}`;
  }
  const went = [receipt.path ? "its folder" : "", receipt.branch ? "its branch" : ""].filter(Boolean);
  const line = `removed ${what}${went.length ? ` with ${went.join(" and ")}` : ""}`;
  return receipt.note ? `${line} · ${receipt.note}` : line;
}

// ---------- the leftovers ------------------------------------------------
// A clean sweeps what the board can see. What it cannot see is a folder or a branch a dead thread left
// behind: no card answers for it, so nothing on the board would ever take it away. This sheet lists
// those, one row each, so the human clears the one they mean instead of the lot.
const leftPanel = document.getElementById("leftDetail");
const leftPanelName = document.getElementById("leftDetailName");
const leftPanelMeta = document.getElementById("leftDetailMeta");
const leftPanelBody = document.getElementById("leftDetailBody");
const leftPanelClose = document.getElementById("leftDetailClose");
const leftBtn = document.getElementById("leftBtn");
let leftOpener = null;

/**
 * The two headings the list is read under. A human can act on what holds work and what holds none, and on
 * nothing else: which module of the board remembers a folder is bookkeeping no press on this sheet changes.
 */
const LEFT_HEADINGS = ["what holds work", "what holds nothing"];

/** One leftover: its name on the left, what the board knows about it on the right, then its own press. */
function fragmentRow(item) {
  const label = item.label || item.path || item.branch || "leftover";
  const row = el("div", "act-row frag-row");
  row.append(el("span", "k"), el("span", "v"));
  row.children[0].textContent = label;
  row.children[1].textContent = item.note || "";
  const button = el("button", "sheet-btn");
  button.type = "button";
  button.textContent = "clear";
  button.title = `clear ${label}`;
  button.setAttribute("aria-label", `clear ${label}`);
  armedPress(button, "clear", async () => {
    // The press clears this row alone, so it names the row to the daemon and nothing else goes with it.
    button.disabled = true;
    const receipt = await postRemove(
      "fragments/remove",
      { kind: item.kind, path: item.path ?? null, branch: item.branch ?? null },
      "clear that",
    );
    if (!receipt) {
      button.disabled = false;
      return;
    }
    row.remove();
    // The button went with its row, so the focus goes back to the sheet rather than to nothing.
    leftPanelBody.focus();
    const left = leftPanelBody.querySelectorAll(".frag-row").length;
    if (left) leftPanelMeta.textContent = counted(left, "leftover");
    else paintLeftovers([]);
    footNote(removeReceipt(receipt, label));
  });
  row.appendChild(button);
  return row;
}

/** The whole list, in the two groups a human can act on: what still holds work, and what holds none. */
function paintLeftovers(items) {
  leftPanelMeta.textContent = items.length ? counted(items.length, "leftover") : "";
  const parts = [];
  for (const [at, heading] of LEFT_HEADINGS.entries()) {
    const rows = items.filter((item) => Boolean(item.work) === (at === 0));
    if (!rows.length) continue;
    const box = el("div", "act-kv");
    for (const item of rows) box.appendChild(fragmentRow(item));
    parts.push(panelBlock(heading, box));
  }
  if (!parts.length) {
    const none = el("div", "gone");
    none.textContent = "nothing is left over in this workspace: every folder and branch here belongs to a thread on the board";
    parts.push(none);
  }
  leftPanelBody.replaceChildren(...parts);
}

async function openLeftoversSheet(opener) {
  leftOpener = opener || leftBtn;
  leftPanelName.textContent = "leftovers";
  leftPanelMeta.textContent = "";
  const looking = el("div", "gone");
  looking.textContent = "looking for what is left over…";
  leftPanelBody.replaceChildren(looking);
  leftPanel.hidden = false;
  leftPanel.focus();
  let items;
  try {
    const response = await fetch(`/fragments?${auth}`);
    if (!response.ok) throw new Error((await response.text()).trim().slice(0, 80) || response.statusText);
    items = (await response.json()).items ?? [];
  } catch (error) {
    // A daemon older than this route answers 404: one footer line, and the board stays as it was.
    closeLeftoversSheet();
    footNote(`could not look for leftovers: ${error.message || error}`, true);
    return;
  }
  if (leftPanel.hidden) return;
  paintLeftovers(items);
}

function closeLeftoversSheet() {
  if (leftPanel.hidden) return;
  leftPanel.hidden = true;
  leftPanelBody.replaceChildren();
  (leftOpener || leftBtn)?.focus();
  leftOpener = null;
}

leftBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  closeHeaderMenus();
  void openLeftoversSheet(housekeepingBtn);
});
leftPanelClose.addEventListener("click", closeLeftoversSheet);
leftPanel.addEventListener("click", (event) => {
  if (event.target === leftPanel) closeLeftoversSheet();
});
leftPanel.addEventListener("keydown", (event) => {
  event.stopPropagation();
  if (event.key === "Escape") {
    event.preventDefault();
    closeLeftoversSheet();
    return;
  }
  // The sheet holds the keyboard while it is open. The rows are the third stop, so every leftover can be
  // cleared from the keyboard.
  if (event.key === "Tab") {
    event.preventDefault();
    const stops = [leftPanelClose, leftPanelBody, ...leftPanelBody.querySelectorAll(".sheet-btn")].filter((stop) => !stop.disabled);
    const at = stops.indexOf(document.activeElement);
    const step = event.shiftKey ? stops.length - 1 : 1;
    stops[at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step) % stops.length].focus();
  }
});

// The map of every key is drawn at load from the one list above, so opening it is a flip and not a build.
paintShortcuts();

configBtn.addEventListener("click", () => {
  closePick();
  closeHeaderMenus();
  const on = configPanel.hidden;
  shownConfig(on);
  if (!on) return;
  // A document already in hand is drawn at once, so the panel never opens blank; the read that follows
  // is what it settles on.
  if (boardDoc) renderTree(boardDoc);
  void loadBoardSettings();
});

// ---------- the prompt files ----------------------------------------------
// A role, a mode and a flow are markdown under `prompts/`. They are read when a thread starts, so an
// edit changes the next run and never rewrites one already going.
async function loadPrompts() {
  // Read afresh each time the editor opens: a file added to `prompts/` by hand is a prompt the human
  // should see without restarting the daemon.
  const response = await fetch(`/prompts?${auth}`);
  await checkResponse(response);
  const { prompts } = await response.json();
  pePick.replaceChildren(
    ...prompts.map((one) => {
      const option = document.createElement("option");
      option.value = one.name;
      option.textContent = `${one.kind} · ${one.title}`;
      return option;
    }),
  );
}

async function openPrompt(name) {
  const chosen = name || pePick.value;
  if (!chosen) return;
  const response = await fetch(`/prompt?${auth}&name=${encodeURIComponent(chosen)}`);
  await checkResponse(response);
  const { text } = await response.json();
  pePick.value = chosen;
  peText.value = text;
  peHint.textContent = chosen;
}

pePick.addEventListener("change", () => {
  void openPrompt(pePick.value).catch((error) => {
    peHint.textContent = `could not read it: ${error.message || error}`;
  });
});

peSave.addEventListener("click", async () => {
  try {
    const response = await fetch(`/prompt?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: pePick.value, text: peText.value }),
    });
    await checkResponse(response);
    peHint.textContent = `saved ${pePick.value} — the next thread reads it`;
  } catch (error) {
    peHint.textContent = `could not save it: ${error.message || error}`;
  }
});

runtimeSearch.addEventListener("input", () => (picking === "tools" ? drawTools(runtimeSearch.value) : drawModels(runtimeSearch.value)));
window.addEventListener("resize", () => {
  if (!runtimePick.hidden) placeRuntimePick();
  for (const { btn, menu, up } of headerMenus) if (!menu.hidden) placeHeaderMenu(menu, btn, up);
  if (!flowPeek.hidden) {
    sizeFlowPeek();
    placeFlowPeek();
  }
});
document.addEventListener(
  "pointerdown",
  (event) => {
    // The `/` menu is shut by a press anywhere outside it, the field included: a press in the field is
    // a caret the human aimed, so the list that was guiding them is done.
    if (!cmdPick.hidden && !event.target.closest("#cmdPick")) closeCmdPick();
    // The prompt editor is opened from this panel and is part of it: a press inside it is not a press
    // outside the settings, which would otherwise shut the panel the editor was opened from.
    if (event.target.closest("#runtimePick, #cmdPick, .composer, #boardConfig, #configBtn, #promptEditor, .header-menu, #viewBtn, #housekeepingBtn, #toolboxBtn, #newThread")) return;
    if (!runtimePick.hidden) closePick();
    if (!configPanel.hidden) shownConfig(false);
    closeHeaderMenus();
  },
  true,
);
// The panels take Escape first, so closing one never sends the draft to the board instead.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape") return;
    if (!flowPeek.hidden) {
      event.stopPropagation();
      hideFlowPeek();
      return;
    }
    if (!runtimePick.hidden) {
      event.stopPropagation();
      closePick();
      return;
    }
    if (headerMenus.some(({ menu }) => !menu.hidden)) {
      event.stopPropagation();
      closeHeaderMenus();
      return;
    }
    if (configPanel.hidden) return;
    event.stopPropagation();
    shownConfig(false);
  },
  true,
);

// ---------- the crossroads -------------------------------------------------
// Choosing a workspace is not this page's job any more: it lives on `/`, in its own tab, so a board
// never has to be paused to pick another one. The header label goes back there.
document.getElementById("sess").addEventListener("click", () => {
  window.open("/", "pi-studio-crossroads");
});

// Images pasted into a field travel with its message, so a screenshot reaches the agent without
// leaving the board for the terminal.
function drawAttachments(inst = activeComposer) {
  if (!inst) return;
  inst.shots.replaceChildren();
  for (const [index, image] of inst.images.entries()) {
    const holder = el("div", "shot");
    const thumb = document.createElement("img");
    thumb.src = image.dataUrl;
    thumb.title = image.mimeType;
    const remove = el("button", "");
    remove.textContent = "×";
    remove.title = "remove";
    remove.addEventListener("click", () => {
      inst.images.splice(index, 1);
      drawAttachments(inst);
    });
    holder.append(thumb, remove);
    inst.shots.appendChild(holder);
  }
}

// A screenshot is several megabytes once base64 encoded, which is slow to push and slow to
// replay. Shrinking it to a size that still reads well keeps the message small.
const MAX_IMAGE_EDGE = 1568;
/** The pictures one message carries: the daemon keeps four, so the field gathers no more. */
const MAX_PENDING_IMAGES = 4;
/** The small copy the history draws: a picture read at a glance, and too small to weigh on a broadcast. */
const THUMB_IMAGE_EDGE = 320;
const THUMB_QUALITY = 0.6;
/** The daemon refuses a body over about a megabyte whole, so a message stays under that with room to spare. */
const SEND_BODY_BUDGET = 900_000;
/**
 * How the pictures step down until the body fits: the long edge in pixels, then the JPEG quality. Each step
 * is drawn from the picture the field holds, so the loss does not stack.
 */
const SEND_IMAGE_STEPS = [[1200, 0.7], [900, 0.55], [700, 0.45], [500, 0.35]];

/** The `data` half of a data URL, which is what travels in the body. */
const dataOf = (dataUrl) => dataUrl.slice(dataUrl.indexOf(",") + 1);

/** A body's size the way the daemon measures it: in bytes, not in characters. */
const bodyBytes = (body) => new TextEncoder().encode(body).length;

/** One canvas draw of a decoded image: the JPEG that carries it, at the size and quality asked for. */
function drawJpeg(image, maxEdge, quality) {
  const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

function shrinkImage(dataUrl, mimeType) {
  const original = { dataUrl, mimeType, data: dataOf(dataUrl) };
  return new Promise((resolve) => {
    const image = new Image();
    image.addEventListener("load", () => {
      // Drawn whatever the size of the picture, so the history has a small copy of a small screenshot too.
      const thumb = drawJpeg(image, THUMB_IMAGE_EDGE, THUMB_QUALITY);
      if (Math.max(image.naturalWidth, image.naturalHeight) <= MAX_IMAGE_EDGE && dataUrl.length < 400_000) {
        resolve({ ...original, thumb });
        return;
      }
      const shrunk = drawJpeg(image, MAX_IMAGE_EDGE, 0.85);
      resolve({ dataUrl: shrunk, mimeType: "image/jpeg", data: dataOf(shrunk), thumb });
    });
    // A picture the browser cannot decode keeps the bytes it had and carries no thumbnail: the field
    // reads that absence as the reason to say so instead of sending what the daemon would drop.
    image.addEventListener("error", () => resolve(original));
    image.src = dataUrl;
  });
}

/** The files the picture pipeline takes: what a model reads as a picture rather than as a path. */
const isPicture = (file) => (file?.type ?? "").startsWith("image/");

/** One pasted file as the picture the field carries, or null for a file the browser cannot read. */
function readPastedImage(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => void shrinkImage(String(reader.result), file.type).then(resolve));
    // A file that never reads carries no picture, and the field does not wait for it forever.
    reader.addEventListener("error", () => resolve(null));
    reader.addEventListener("abort", () => resolve(null));
    reader.readAsDataURL(file);
  });
}

/**
 * One picture into the field: read, shrunk, and given a thumbnail. A paste and a drop both come here, so
 * the two behave alike. The read is asynchronous, so the field holds the promise: a message sent one
 * instant after the picture landed waits for it and goes with the picture rather than the words alone.
 */
function takePicture(inst, file) {
  // One message goes with four pictures, and the field holds no more than that.
  if (inst.images.length >= MAX_PENDING_IMAGES) {
    hintLine("only four pictures go with one message", true, inst);
    return;
  }
  const landing = readPastedImage(file).then((shot) => {
    if (!shot) return;
    // A picture with no thumbnail is one the daemon would drop on its way in: it reaches neither the
    // model nor the history, so the human is told rather than left with a chip that sends nothing.
    if (!shot.thumb) {
      hintLine("this picture cannot be shown on the board — try a screenshot or a PNG", true, inst);
      return;
    }
    // Two pastes or drops in flight at once each saw their own room, so the list is capped here too.
    if (inst.images.length >= MAX_PENDING_IMAGES) {
      hintLine("only four pictures go with one message", true, inst);
      return;
    }
    inst.images.push(shot);
    drawAttachments(inst);
  });
  inst.pending.push(landing);
  landing.then(() => settle(inst, landing), () => settle(inst, landing));
}

/**
 * What one dropped file becomes. A picture is a picture, and anything else is a file the browser cannot
 * name by path: the daemon keeps a copy of it and the message carries where that copy is, exactly as the
 * files drawer references one. The transfer is read before anything is awaited, because the browser
 * empties it once the event that carried it is over.
 */
function takeDropped(inst, transfer) {
  const folders = new Set(
    [...(transfer?.items ?? [])]
      .map((one) => (one.kind === "file" ? one.webkitGetAsEntry?.() : null))
      .filter((entry) => entry?.isDirectory)
      .map((entry) => entry.name),
  );
  // A folder cannot be read by a browser, so it is named rather than sent as an empty file.
  if (folders.size) hintLine("a folder cannot be dropped — reference it from the files drawer (f)", true, inst);
  for (const file of [...(transfer?.files ?? [])]) {
    if (folders.has(file.name)) continue;
    if (isPicture(file)) takePicture(inst, file);
    else takeFile(inst, file);
  }
}

/**
 * One dropped file that is not a picture. The bytes go up, the daemon keeps its copy, and the path comes
 * back as a chip on the field, so the message names the file the agent's own tools read.
 */
function takeFile(inst, file) {
  const landing = (async () => {
    hintLine(`keeping ${file.name}\u2026`, false, inst);
    try {
      const response = await fetch(`/drop?${auth}&name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      if (!response.ok) throw new Error((await response.text()).trim().slice(0, 80) || response.statusText);
      const kept = await response.json();
      const path = String(kept?.path ?? "");
      if (!path) throw new Error("the daemon kept no copy");
      inst.picked.set(path, { dir: false });
      drawChips(inst);
      hintLine(`${file.name} goes with the message`, false, inst);
    } catch (error) {
      hintLine(`could not keep ${file.name}: ${error.message || error}`, true, inst);
    }
  })();
  inst.pending.push(landing);
  landing.then(() => settle(inst, landing), () => settle(inst, landing));
}

/** One picture re-encoded smaller from the source the field holds, for a body that would not otherwise fit. */
function reencodeImage(image, maxEdge, quality) {
  return new Promise((resolve) => {
    const held = new Image();
    held.addEventListener("load", () => {
      const shrunk = drawJpeg(held, maxEdge, quality);
      resolve({ ...image, dataUrl: shrunk, mimeType: "image/jpeg", data: dataOf(shrunk) });
    });
    // A picture that cannot be decoded again keeps the bytes it had: a smaller body is not worth losing it.
    held.addEventListener("error", () => resolve(image));
    held.src = image.dataUrl;
  });
}

/** A landed paste or drop leaves the field's list, so a long session of them holds no finished work. */
function settle(inst, landing) {
  const at = inst.pending.indexOf(landing);
  if (at >= 0) inst.pending.splice(at, 1);
}

// ---------- explorer: on screen ------------------------------------------
// The files drawer is VS Code's Explorer over the daemon's `/files` route: the workspace's own tree, the
// file operations a human expects from it, and the one thing this board adds — a path dragged onto a
// thread becomes a reference in that thread's next message rather than an upload.
const exTitleEl = document.getElementById("exTitle");
const exTreeEl = document.getElementById("exTree");
const exFilterEl = document.getElementById("exFilter");
const exTargetEl = document.getElementById("exTarget");
const exMenuEl = document.getElementById("exMenu");
const exConfirmEl = document.getElementById("exConfirm");
const exConfirmTitle = document.getElementById("exConfirmTitle");
const exConfirmBody = document.getElementById("exConfirmBody");
const exConfirmYes = document.getElementById("exConfirmYes");
const exConfirmNo = document.getElementById("exConfirmNo");
setConfirmationHotkeys(exConfirmEl, { confirm: exConfirmYes, cancel: exConfirmNo });
const exEditorEl = document.getElementById("exEditor");
const exEditorTitle = document.getElementById("exEditorTitle");
const exEditorBody = document.getElementById("exEditorBody");
const exEditorStatus = document.getElementById("exEditorStatus");
const exEditorSaveBtn = document.getElementById("exEditorSave");
const exEditorCloseBtn = document.getElementById("exEditorClose");
const exViewBody = document.getElementById("exViewBody");
const exViewToggle = document.getElementById("exViewToggle");
const exViewSourceBtn = document.getElementById("exViewSource");
const exViewPreviewBtn = document.getElementById("exViewPreview");
const exViewOpenBtn = document.getElementById("exViewOpen");
const pickCount = document.getElementById("pickCount");

/**
 * Everything the tree knows: the board's root — never the tree of a selected thread — the folders it has
 * read, what is selected, the file clipboard, and the two inline things a human can have open.
 */
const exState = {
  root: "",
  home: "",
  folders: new Map(),
  expanded: new Set([""]),
  filter: "",
  findHidden: (() => { try { return localStorage.getItem("board.exShowHidden") !== "0"; } catch { return true; } })(),
  find: { seq: 0, entries: [], total: 0, next: null, scanTruncated: false, scanned: 0, loading: false, error: "", warnings: [] },
  sel: explorerCore.selection(),
  clip: explorerCore.clipboard(),
  theme: null,
  themeTried: false,
  menu: null,
  draft: null,
  renaming: "",
  trouble: "",
};

/** The listing the tree keeps for one folder. */
function exFolder(dir) {
  if (!exState.folders.has(dir)) {
    const listing = explorerCore.listing();
    listing.parent = dir;
    exState.folders.set(dir, listing);
  }
  return exState.folders.get(dir);
}

/** The entry a path names, wherever the tree has read it. */
function exEntry(path) {
  for (const listing of exState.folders.values()) {
    const hit = listing.entries.find((entry) => entry.path === path);
    if (hit) return hit;
  }
  return null;
}

/** The paths the rows are drawn in, which is the order a range selection and the arrows follow. */
function exOrder() {
  return exVisibleRows().map(({ entry }) => entry.path);
}

/** The folder a row sits in: itself when it is a folder, else the folder that holds it. */
function exDirOf(path) {
  const entry = exEntry(path);
  return entry?.dir ? entry.path : explorerCore.parentOf(path);
}

/**
 * Read one folder, every page of it. Each page paints as it lands, so a folder of a thousand names fills
 * as it arrives rather than after it; a reply that belongs to a folder the human has left is dropped by
 * the listing's own ticket.
 */
async function exLoad(dir, { quiet = false } = {}) {
  const listing = exFolder(dir);
  const ticket = explorerCore.listingStart(listing, dir);
  if (!quiet) exState.trouble = "";
  try {
    let after = "";
    for (;;) {
      const query = new URLSearchParams({ path: dir, git: "1", limit: "200" });
      // The workspace is this page's own board: the drawer never reads another folder's tree.
      query.set("workspace", workspace);
      if (after) query.set("after", after);
      const response = await fetch(`/files?${query.toString()}`);
      if (!response.ok) {
        const detail = (await response.text()).trim().slice(0, 160);
        throw new Error(detail || response.statusText);
      }
      const page = await response.json();
      if (!explorerCore.listingPage(listing, ticket, page)) return false;
      // The canonical root comes from the daemon, so a path copied from the tree is the one its own
      // file tools open, whatever the workspace was reached by.
      if (typeof page.root === "string" && page.root) exState.root = page.root;
      if (typeof page.home === "string" && page.home) exState.home = page.home;
      if (dir === "") {
        // The section header is the workspace path, shortened to `~` inside the home folder, not the
        // route that reached it, and not whether that folder happens to be a repository.
        const label = explorerCore.shortPath(exState.root, exState.home) || "files";
        // The workspace folder, the last step of the path, stands bold after the path to it.
        const slash = label.lastIndexOf("/");
        exTitleEl.textContent = "";
        if (slash >= 0 && slash < label.length - 1) {
          exTitleEl.append(label.slice(0, slash + 1));
          const leaf = document.createElement("b");
          leaf.textContent = label.slice(slash + 1);
          exTitleEl.append(leaf);
        } else {
          exTitleEl.textContent = label;
        }
        exTitleEl.title = exState.root || label;
        // The search head names the same folder, so it follows the root once it is known.
        srPaintTitle();
      }
      exPaint();
      after = page.next ?? "";
      if (!after) break;
    }
    return true;
  } catch (error) {
    if (ticket !== listing.seq) return false;
    listing.state = "error";
    listing.trouble = error.message || String(error);
    exPaint();
    return false;
  }
}

/**
 * The Seti theme's own table, read once. Until it lands a file wears the codicon VS Code falls back to,
 * and a folder always does: this theme names no folder of its own.
 */
async function exLoadTheme() {
  if (exState.theme || exState.themeTried) return;
  exState.themeTried = true;
  try {
    const response = await fetch("/explorer/vs-seti-icon-theme.json");
    if (!response.ok) return;
    exState.theme = await response.json();
    exPaint();
  } catch {}
}

/** The first read, once per page: the drawer opens on the workspace root as it stands now. */
function exPrime({ refresh = false } = {}) {
  void exLoadTheme();
  if (refresh) return exRefreshTree();
  if (exState.folders.has("") && exFolder("").state !== "new") return Promise.resolve(true);
  return exLoad("");
}

/** Every open folder read again, with the expansion and a selection of names that still exist kept. */
async function exRefreshTree() {
  const dirs = [...exState.expanded];
  await Promise.all(dirs.map((dir) => exLoad(dir, { quiet: true })));
  // A folder that is gone closes, so a deleted tree does not keep a stale list behind a collapsed row.
  for (const dir of [...exState.expanded]) {
    if (dir === "") continue;
    if (!exEntry(dir)) exState.expanded.delete(dir);
  }
  const known = new Set([...exState.folders.values()].flatMap((listing) => listing.entries.map((entry) => entry.path)));
  explorerCore.selectKeep(exState.sel, known);
  exPaint();
}

/** The rows on screen, in the order they are drawn, filter included. A name search draws its own rows. */
function exVisibleRows() {
  const needle = exState.filter.trim().toLowerCase();
  if (needle) return exState.find.entries.map((entry) => ({ entry, level: 0 }));
  const rows = [];
  const seen = new Set([""]);
  const walk = (dir, level) => {
    const listing = exState.folders.get(dir);
    if (!listing || listing.state === "new") return;
    for (const entry of listing.entries) {
      rows.push({ entry, level });
      const open = entry.dir && exState.expanded.has(entry.path);
      if (!open || seen.has(entry.path)) continue;
      seen.add(entry.path);
      if (exState.folders.has(entry.path)) walk(entry.path, level + 1);
    }
  };
  walk("", 0);
  return rows;
}

/** One row: a twist for a folder, its icon, its name, and what Git says about it. */
/** The last press the tree saw, so a double press on one row is read as one intent. */
let exPress = { path: "", at: 0 };

function exRowEl(entry, level) {
  const open = entry.dir && exState.expanded.has(entry.path);
  const selected = exState.sel.paths.has(entry.path);
  const row = el(
    "div",
    `ex-row${entry.dir ? " dir" : " file"}${selected ? " sel" : ""}${exState.sel.lead === entry.path ? " lead" : ""}`,
  );
  row.dataset.path = entry.path;
  row.dataset.dir = entry.dir ? "1" : "";
  row.setAttribute("role", "treeitem");
  row.title = entry.path;
  row.setAttribute("aria-level", String(level + 1));
  row.setAttribute("aria-selected", selected ? "true" : "false");
  if (entry.dir) row.setAttribute("aria-expanded", open ? "true" : "false");
  row.style.setProperty("--depth", String(level));
  const kind = explorerCore.gitKind(entry.git);
  if (kind) row.classList.add(`kind-${kind}`);
  // A folder that holds a change is bold, the way VS Code says where to look. The root's page carries
  // the whole ancestor list, so one listing answers for every folder on screen.
  if (entry.dir && exFolder("").dirty.includes(entry.path)) row.classList.add("dirty");

  const twist = el("span", `ex-twist${entry.dir ? ` codicon ${open ? "codicon-chevron-down" : "codicon-chevron-right"}` : " blank"}`);
  row.append(twist);

  const icon = el("span", "ex-icon");
  const seti = explorerCore.icon(exState.theme, entry);
  if (entry.dir) icon.className = `ex-icon codicon ${open ? "codicon-folder-opened" : "codicon-folder"}`;
  else if (seti) {
    icon.className = "ex-icon seti";
    icon.textContent = seti.glyph;
    if (seti.color) icon.style.color = seti.color;
  } else icon.className = "ex-icon codicon codicon-file";
  row.append(icon);

  if (exState.renaming === entry.path) {
    const box = el("input", "ex-rename");
    box.type = "text";
    box.value = entry.name;
    box.spellcheck = false;
    box.setAttribute("aria-label", `rename ${entry.name}`);
    box.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        void exRenameCommit(entry, box.value);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        exState.renaming = "";
        exPaint();
      }
    });
    box.addEventListener("blur", () => {
      if (exState.renaming !== entry.path) return;
      exState.renaming = "";
      exPaint();
    });
    row.append(box);
    row.dataset.fresh = "1";
  } else {
    const label = el("span", "ex-label");
    label.textContent = entry.name;
    row.append(label);
    const badge = el("span", "ex-badge");
    badge.textContent = explorerCore.gitBadge(entry.git);
    if (badge.textContent) row.append(badge);
  }

  row.addEventListener("click", (event) => {
    if (event.shiftKey) explorerCore.selectRange(exState.sel, exOrder(), entry.path);
    else if (event.metaKey || event.ctrlKey) explorerCore.selectToggle(exState.sel, entry.path);
    else explorerCore.select(exState.sel, entry.path);
    exTreeEl.focus();
    // A double press is one intent, so the second land on the same row does not shut what the first
    // opened before it could be seen, and a file's second press is the edit the row asks for.
    const press = explorerCore.pressAgain(exPress, entry.path, Date.now());
    exPress = press.next;
    const action = explorerCore.pressAction(entry, press, event, exState.renaming === entry.path);
    if (action === "open") {
      const target = explorerCore.editTarget(entry);
      if (target) void exEditOpen(entry.path, target);
    } else if (action === "toggle") void exToggleFolder(entry);
    else exPaintSelection();
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!exState.sel.paths.has(entry.path)) explorerCore.select(exState.sel, entry.path);
    exPaint();
    exOpenMenu([...exState.sel.paths], event.clientX, event.clientY);
  });
  row.setAttribute("draggable", "true");
  row.addEventListener("dragstart", (event) => {
    if (!exState.sel.paths.has(entry.path)) explorerCore.select(exState.sel, entry.path);
    const refs = [...exState.sel.paths].map((path) => ({ path, dir: Boolean(exEntry(path)?.dir) }));
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(explorerCore.PATH_MIME, explorerCore.dragPayload(workspace, refs));
    event.dataTransfer.setData("text/plain", refs.map((one) => one.path).join("\n"));
  });
  row.addEventListener("dragend", () => exPaint());
  if (entry.dir) {
    row.addEventListener("dragover", (event) => {
      if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      row.classList.add("drop");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop"));
    row.addEventListener("drop", (event) => {
      if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
      event.preventDefault();
      event.stopPropagation();
      row.classList.remove("drop");
      const read = explorerCore.readDrag(event.dataTransfer.getData(explorerCore.PATH_MIME), workspace);
      if (!read.ok) return footNote(read.reason, true);
      void exMoveTo(read.paths.map((one) => one.path), entry.path);
    });
  }
  return row;
}

/** The row a new file or folder is being named in, while it is being named. */
function exDraftRow(dir) {
  const row = el("div", "ex-row draft");
  row.style.setProperty("--depth", String(explorerCore.depthOf(dir)));
  row.append(el("span", "ex-twist blank"), el("span", `ex-icon codicon ${exState.draft.asDir ? "codicon-folder" : "codicon-file"}`));
  const box = el("input", "ex-rename");
  box.type = "text";
  box.spellcheck = false;
  box.placeholder = exState.draft.asDir ? "new folder name" : "new file name";
  box.value = exState.draft.name ?? "";
  box.setAttribute("aria-label", exState.draft.asDir ? "name the new folder" : "name the new file");
  box.dataset.fresh = "1";
  box.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void exCreateCommit(box.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      exState.draft = null;
      exPaint();
    }
  });
  box.addEventListener("blur", () => {
    if (!exState.draft) return;
    exState.draft = null;
    exPaint();
  });
  row.append(box);
  return row;
}

// ---------- finding names in every folder ----------------------------------
let exFindTimer = null;
let exFindPress = { path: "", at: 0 };

/** The name search set aside: its ticket moves on, so a reply already in the air is dropped. */
function exFindClear() {
  exState.find = { seq: exState.find.seq + 1, entries: [], total: 0, next: null, scanTruncated: false, scanned: 0, loading: false, error: "", warnings: [] };
}

/** One page of names from every folder. `from` is how many the drawer already holds. */
async function exFindPage(seq, from) {
  const needle = exState.filter.trim();
  if (!needle || seq !== exState.find.seq) return;
  exState.find.loading = true;
  exPaint();
  try {
    const query = new URLSearchParams({ workspace, q: needle, hidden: exState.findHidden ? "1" : "0", from: String(from), limit: "200" });
    const response = await fetch(`/files/find?${query.toString()}`);
    if (seq !== exState.find.seq) return;
    if (!response.ok) throw new Error((await response.text()).trim().slice(0, 160) || response.statusText);
    const page = await response.json();
    if (seq !== exState.find.seq) return;
    const seen = new Set(exState.find.entries.map((entry) => entry.path));
    for (const raw of Array.isArray(page?.entries) ? page.entries : []) {
      if (!raw?.path || seen.has(raw.path)) continue;
      seen.add(raw.path);
      exState.find.entries.push({
        name: String(raw.name ?? raw.path.slice(raw.path.lastIndexOf("/") + 1)),
        path: raw.path,
        dir: Boolean(raw.dir),
        size: Number(raw.size) || 0,
        mtime: Number(raw.mtime) || 0,
        link: Boolean(raw.link),
        git: "",
      });
    }
    exState.find.total = Number(page?.total) || exState.find.entries.length;
    exState.find.next = page?.next ?? null;
    exState.find.scanTruncated = Boolean(page?.scanTruncated);
    exState.find.scanned = Number(page?.scanned) || 0;
    exState.find.warnings = Array.isArray(page?.settingsWarnings) ? page.settingsWarnings : [];
    exState.find.error = "";
  } catch (error) {
    if (seq !== exState.find.seq) return;
    exState.find.error = error.message || String(error);
  }
  exState.find.loading = false;
  exPaint();
}

/** A fresh name search from the first page, chunk by chunk as the drawer scrolls. */
async function exFindRun() {
  const needle = exState.filter.trim();
  if (!needle) {
    exFindClear();
    exPaint();
    return;
  }
  exState.find.seq += 1;
  exState.find.entries = [];
  exState.find.total = 0;
  exState.find.next = null;
  exState.find.error = "";
  await exFindPage(exState.find.seq, 0);
}

function exFindMore() {
  if (!exState.find.next || exState.find.loading) return;
  void exFindPage(exState.find.seq, Number(exState.find.next));
}

let exRevealTimer = null;
let exRevealSeq = 0;

/**
 * The path in the tree: every folder above it open and read, the row selected. The filter that
 * searched for it is cleared a beat later, not at once: clearing it now repaints the tree over the
 * result row before a second press inside the press-again window could open it, and that press
 * would land on whatever tree row sits under the cursor instead.
 */
/**
 * A file a card or the daemon names: the files drawer opens on it, selected. Opening is not a
 * toggle, so a files drawer already up stays up, and every other drawer gives way to it.
 */
function revealFileInDrawer(path) {
  showDrawer("files");
  return exReveal(path);
}

async function exReveal(path, { expand = false } = {}) {
  const clean = explorerCore.cleanPath(path);
  if (!clean) return;
  const seq = ++exRevealSeq;
  clearTimeout(exRevealTimer);
  const dirs = explorerCore.ancestors(clean);
  for (const [index, dir] of dirs.entries()) {
    exState.expanded.add(dir);
    const child = dirs[index + 1] ?? clean;
    // Links may name files or folders a thread created after the drawer last listed their parents.
    if (exFolder(dir).state === "new" || !exEntry(child)) {
      await exLoad(dir, { quiet: true });
      if (seq !== exRevealSeq) return;
    }
  }
  const held = exEntry(clean);
  if (expand && held?.dir) {
    exState.expanded.add(clean);
    if (exFolder(clean).state === "new") await exLoad(clean, { quiet: true });
  }
  if (seq !== exRevealSeq) return;
  explorerCore.select(exState.sel, clean);
  exPaint();
  if (!exEntry(clean)) footNote(`${clean} is gone from the folder`, true);
  const needle = exState.filter;
  exRevealTimer = setTimeout(() => {
    // A new query or a new reveal took the field back: the tree stays as it is.
    if (seq !== exRevealSeq || exState.filter !== needle) return;
    exState.filter = "";
    exFilterEl.value = "";
    exFindClear();
    exPaint();
    exTreeEl.querySelector(`.ex-row[data-path="${CSS.escape(clean)}"]`)?.scrollIntoView({ block: "nearest" });
    if (document.activeElement === exFilterEl || exTreeEl.contains(document.activeElement)) exTreeEl.focus();
  }, 450);
}

/** One name-search row: the name, and the folder it lives in dim beside it. */
function exFindRowEl(entry) {
  const selected = exState.sel.paths.has(entry.path);
  const row = el("div", `ex-row${entry.dir ? " dir" : " file"}${selected ? " sel" : ""}${exState.sel.lead === entry.path ? " lead" : ""}`);
  row.dataset.path = entry.path;
  row.dataset.dir = entry.dir ? "1" : "";
  row.setAttribute("role", "treeitem");
  row.title = entry.path;
  row.setAttribute("aria-level", "1");
  row.setAttribute("aria-selected", selected ? "true" : "false");
  row.style.setProperty("--depth", "0");
  row.append(el("span", "ex-twist blank"));
  const icon = el("span", "ex-icon");
  const seti = explorerCore.icon(exState.theme, entry);
  if (entry.dir) icon.className = "ex-icon codicon codicon-folder";
  else if (seti) {
    icon.className = "ex-icon seti";
    icon.textContent = seti.glyph;
    if (seti.color) icon.style.color = seti.color;
  } else icon.className = "ex-icon codicon codicon-file";
  row.append(icon);
  const label = el("span", "ex-label");
  label.textContent = entry.name;
  row.append(label);
  const parent = explorerCore.parentOf(entry.path);
  if (parent) {
    const where = el("span", "ex-find-where");
    where.textContent = `${parent}/`;
    row.append(where);
  }
  row.addEventListener("click", () => {
    const press = explorerCore.pressAgain(exFindPress, entry.path, Date.now());
    exFindPress = press.next;
    if (press.repeated) {
      if (entry.dir) return void exReveal(entry.path, { expand: true });
      const target = explorerCore.editTarget(entry);
      if (target) return void exEditOpen(entry.path, target);
      return void exReveal(entry.path);
    }
    void exReveal(entry.path);
  });
  row.addEventListener("contextmenu", async (event) => {
    event.preventDefault();
    await exReveal(entry.path);
    exOpenMenu([entry.path], event.clientX, event.clientY);
  });
  row.setAttribute("draggable", "true");
  row.addEventListener("dragstart", (event) => {
    explorerCore.select(exState.sel, entry.path);
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(explorerCore.PATH_MIME, explorerCore.dragPayload(workspace, [{ path: entry.path, dir: entry.dir }]));
    event.dataTransfer.setData("text/plain", entry.path);
  });
  return row;
}

/** Paint the tree, and put the caret back in whichever name is being typed. */
function exPaint() {
  const rows = [];
  if (exState.trouble) {
    const note = el("div", "ex-note bad");
    note.textContent = exState.trouble;
    rows.push(note);
  }
  const needle = exState.filter.trim().toLowerCase();
  if (needle) {
    const find = exState.find;
    const note = el("div", find.error ? "ex-note bad" : "ex-note");
    if (find.error) note.textContent = find.error;
    else if (find.loading && !find.entries.length) note.textContent = "searching every folder…";
    else if (!find.entries.length) note.textContent = `no name holds “${exState.filter.trim()}”`;
    else {
      note.textContent = `${find.total} name${find.total === 1 ? "" : "s"} hold “${exState.filter.trim()}”${find.loading ? "…" : ""}${find.scanTruncated ? ` — stopped after ${find.scanned} entries scanned` : ""}`;
    }
    rows.push(note);
    for (const warning of find.warnings) {
      const held = el("div", "ex-note bad");
      held.textContent = warning;
      rows.push(held);
    }
    const tree = find.entries.map((entry) => exFindRowEl(entry));
    if (find.next) {
      const more = el("div", "ex-row ex-more");
      more.textContent = find.loading ? "loading more…" : `${find.total - find.entries.length} more — load more`;
      more.addEventListener("click", () => exFindMore());
      tree.push(more);
    }
    exTreeEl.replaceChildren(...rows, ...tree);
    return;
  }
  const listing = exState.folders.get("");
  if (!listing || listing.state === "new") {
    const note = el("div", "ex-note");
    note.textContent = "reading the workspace…";
    rows.push(note);
  } else if (listing.state === "error") {
    const note = el("div", "ex-note bad");
    note.textContent = listing.trouble;
    rows.push(note);
  }
  const tree = [];
  const seen = new Set([""]);
  const walk = (dir, level) => {
    const held = exState.folders.get(dir);
    if (!held || held.state === "new") return;
    if (held.state === "error") {
      const note = el("div", "ex-note bad");
      note.textContent = held.trouble;
      tree.push(note);
      return;
    }
    if (exState.draft?.dir === dir) tree.push(exDraftRow(dir));
    for (const entry of held.entries) {
      tree.push(exRowEl(entry, level));
      const open = entry.dir && exState.expanded.has(entry.path);
      if (!open || seen.has(entry.path)) continue;
      seen.add(entry.path);
      if (!exState.folders.has(entry.path)) continue;
      if (exFolder(entry.path).state === "new") void exLoad(entry.path, { quiet: true });
      walk(entry.path, level + 1);
    }
  };
  walk("", 0);
  exTreeEl.replaceChildren(...rows, ...tree);
  const fresh = exTreeEl.querySelector("input[data-fresh]");
  if (fresh) {
    fresh.focus();
    fresh.select?.();
  }
}

/**
 * The selection, painted onto the rows already on screen. A press must not rebuild the tree under itself:
 * a double-click is two presses on one node, and a fresh node between them never hears the second.
 */
function exPaintSelection() {
  for (const row of exTreeEl.querySelectorAll(".ex-row")) {
    const path = row.dataset.path;
    if (!path) continue;
    const selected = exState.sel.paths.has(path);
    row.classList.toggle("sel", selected);
    row.classList.toggle("lead", exState.sel.lead === path);
    row.setAttribute("aria-selected", selected ? "true" : "false");
  }
  exPaintTarget();
}

/** Open a folder, reading it the first time it is opened. */
async function exToggleFolder(entry) {
  const path = entry.path;
  if (exState.expanded.has(path)) exState.expanded.delete(path);
  else {
    exState.expanded.add(path);
    if (exFolder(path).state === "new") await exLoad(path, { quiet: true });
  }
  exPaint();
}

/** What the message in hand will carry, named beside the count the composer's chips keep. */
function exPaintTarget() {
  const inst = activeComposer;
  if (!inst) {
    exTargetEl.textContent = "";
    return;
  }
  const title = inst.entry?.titleEl?.textContent?.trim() || "";
  exTargetEl.textContent = title ? `for ${title}` : "for the message below";
}

// ---------- the file clipboard and the menu -------------------------------
/** Whether a row is a folder, for the operations that differ by kind. */
const exIsDir = (path) => Boolean(exEntry(path)?.dir);

function exOpenMenu(paths, x, y) {
  if (!paths.length) return;
  const clip = exState.clip;
  const dest = exIsDir(paths[0]) ? paths[0] : explorerCore.parentOf(paths[0]);
  const items = [
    { id: "cut", label: "Cut", keys: "ctrl+x" },
    { id: "copy", label: "Copy", keys: "ctrl+c" },
    { id: "paste", label: "Paste", keys: "ctrl+v", disabled: Boolean(explorerCore.pasteTrouble(clip, dest)) },
    { sep: true },
    { id: "rename", label: "Rename…", keys: "F2", disabled: paths.length !== 1 },
    { id: "delete", label: "Delete", keys: "Del" },
    { sep: true },
    ...(paths.length === 1 && exEntry(paths[0])?.dir === false ? [{ id: "download", label: "Download" }] : []),
    { id: "copyPath", label: "Copy Path" },
    { id: "copyRel", label: "Copy Relative Path" },
    { id: "reference", label: "Reference in Thread" },
  ];
  exMenuEl.replaceChildren(
    ...items.flatMap((item) => {
      if (item.sep) return [el("div", "ex-sep")];
      const button = el("button");
      button.type = "button";
      button.dataset.ex = item.id;
      button.setAttribute("role", "menuitem");
      button.disabled = Boolean(item.disabled);
      const name = el("span", "");
      name.textContent = item.label;
      button.append(name);
      if (item.keys) {
        const keys = el("span", "ex-keys");
        keys.textContent = item.keys;
        button.append(keys);
      }
      return [button];
    }),
  );
  exState.menu = { paths, dest };
  exMenuEl.hidden = false;
  // Placed where the press was, and pulled back inside the window when the menu would hang over an edge.
  const box = uiRect(exMenuEl);
  exMenuEl.style.left = `${Math.max(4, Math.min(uiPx(x), uiWidth() - box.width - 4))}px`;
  exMenuEl.style.top = `${Math.max(4, Math.min(uiPx(y), uiHeight() - box.height - 4))}px`;
  const first = exMenuEl.querySelector("button:not(:disabled)");
  first?.focus();
}

function exCloseMenu() {
  if (!exState.menu) return;
  exState.menu = null;
  exMenuEl.hidden = true;
}

/** One press of the file menu, by name, so the keyboard and the pointer share one path. */
function exMenuRun(id) {
  const held = exState.menu;
  if (!held) return;
  exCloseMenu();
  const paths = [...held.paths];
  if (id === "cut" || id === "copy") {
    explorerCore.clipSet(exState.clip, id, paths);
    footNote(`${paths.length} ${paths.length === 1 ? "path" : "paths"} on the file clipboard — paste with ctrl+v`);
    return;
  }
  if (id === "paste") return void exPasteInto(held.dest);
  if (id === "rename") {
    exState.renaming = paths[0];
    exPaint();
    return;
  }
  if (id === "delete") return void exDelete(paths);
  if (id === "download") return saveDownload(`${exRawUrl(paths[0])}&download=1`);
  if (id === "copyPath") return void exCopyPath(paths, true);
  if (id === "copyRel") return void exCopyPath(paths, false);
  if (id === "reference") return void exReference(paths);
}

exMenuEl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-ex]");
  if (button && !button.disabled) return exMenuRun(button.dataset.ex);
  // The thread chooser a reference opens when the board is reading no card of its own.
  const pick = event.target.closest("button[data-thread]");
  const held = exState.menu;
  if (!pick || !held?.pick) return;
  const record = held.pick.find((one) => one.id === pick.dataset.thread);
  exCloseMenu();
  if (record) exAttachTo(record, held.refs);
});
exMenuEl.addEventListener("keydown", (event) => {
  const buttons = [...exMenuEl.querySelectorAll("button:not(:disabled)")];
  const at = buttons.indexOf(document.activeElement);
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    exCloseMenu();
    exTreeEl.focus();
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    buttons[(at + step + buttons.length) % buttons.length]?.focus();
    return;
  }
  if (event.key === "Tab") exCloseMenu();
});
document.addEventListener(
  "pointerdown",
  (event) => {
    if (!exState.menu) return;
    if (event.target.closest("#exMenu")) return;
    exCloseMenu();
  },
  true,
);

// ---------- the tree's operations ----------------------------------------
/** One POST to the daemon, with the answer read either way: 207 is a partial answer, not a failure. */
async function exPost(path, body) {
  const response = await fetch(`${path}?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = (await response.text()).trim();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {}
  return { status: response.status, ok: response.ok, data, text };
}

/** A folder the tree holds, read again after something in it changed. */
async function exReload(dirs) {
  for (const dir of new Set(dirs)) if (dir !== undefined && dir !== null) await exLoad(dir, { quiet: true });
  exPaint();
}

async function exCreateCommit(name) {
  if (!exState.draft) return;
  const trouble = explorerCore.nameTrouble(name);
  if (trouble) {
    footNote(trouble, true);
    return;
  }
  const { dir, asDir } = exState.draft;
  exState.draft = null;
  const answer = await exPost("/files/new", { path: dir, name: String(name).trim(), dir: asDir });
  if (answer.status === 409) {
    footNote(`“${String(name).trim()}” is already there`, true);
    exState.draft = { dir, asDir, name: String(name) };
    exPaint();
    return;
  }
  if (!answer.ok) {
    footNote(answer.text.slice(0, 120) || `could not make ${name}`, true);
    return;
  }
  const made = answer.data?.entry;
  await exReload([dir]);
  if (made?.path) {
    explorerCore.select(exState.sel, made.path);
    exPaint();
    exPaintTarget();
  }
  footNote(`${asDir ? "folder" : "file"} “${String(name).trim()}” made`);
}

async function exRenameCommit(entry, name) {
  exState.renaming = "";
  const trimmed = String(name).trim();
  if (trimmed === entry.name) return exPaint();
  const trouble = explorerCore.nameTrouble(trimmed);
  if (trouble) {
    footNote(trouble, true);
    return exPaint();
  }
  const answer = await exPost("/files/rename", { path: entry.path, name: trimmed });
  if (!answer.ok) {
    const reasons = explorerCore.failedLines(answer.data);
    const why = reasons.length ? reasons.join(" · ") : answer.status === 409 ? `“${trimmed}” is already there` : answer.text.slice(0, 120);
    footNote(why, true);
    return exPaint();
  }
  const from = answer.data?.from ?? entry.path;
  const to = answer.data?.to ?? explorerCore.join(explorerCore.parentOf(entry.path), trimmed);
  // Every message that named the old path names the new one.
  for (const inst of composers.values()) {
    if (!inst.picked.size) continue;
    if (explorerCore.retargetRefs(inst.picked, exState.root, from, to).length) drawChips(inst);
  }
  // The whole subtree follows, rows and all: a listing that kept the old spelling would paint a folder
  // whose children name files that are no longer there, and the selection and clipboard named it too.
  explorerCore.rebaseTree(exState, from, to);
  explorerCore.select(exState.sel, to);
  await exReload([explorerCore.parentOf(to)]);
}

/**
 * The outcome of a batch operation, read for what actually happened: the names that arrived, in the order
 * they arrived, and the reasons the rest did not. A 207 is a partial answer rather than a failure, and a
 * 409 carries the daemon's own `failed[].error`, so neither is turned into a guess.
 */
function exBatchOutcome(answer, key) {
  if (!answer.ok && answer.status !== 207) {
    return { ok: false, arrived: [], refused: explorerCore.failedLines(answer.data), text: answer.text };
  }
  const arrived = (Array.isArray(answer.data?.[key]) ? answer.data[key] : []).flatMap((one) => {
    const from = explorerCore.cleanPath(one?.from);
    const to = explorerCore.cleanPath(one?.to);
    return from === null || to === null ? [] : [{ from, to }];
  });
  return { ok: true, arrived, refused: explorerCore.failedLines(answer.data), text: answer.text };
}

/** What to say about an operation: the daemon's own reasons when it refused anything, else the count. */
function exBatchLine(outcome, verb) {
  const gone = outcome.refused;
  const count = outcome.arrived.length;
  if (gone.length) return `${count} ${verb}, ${gone.length} not — ${gone.slice(0, 3).join(" · ")}`;
  return `${count} ${count === 1 ? "path" : "paths"} ${verb}`;
}

/** Move these paths into that folder. A folder never moves inside itself. */
async function exMoveTo(paths, dest) {
  const bad = paths.find((path) => path === dest || explorerCore.under(dest, path));
  if (bad !== undefined) {
    footNote("a folder cannot go inside itself", true);
    return { ok: false, arrived: [], dest };
  }
  const parents = paths.map((path) => explorerCore.parentOf(path));
  const outcome = exBatchOutcome(await exPost("/files/move", { paths, to: dest }), "moved");
  if (!outcome.ok) {
    footNote(outcome.refused.slice(0, 3).join(" · ") || outcome.text.slice(0, 140) || "the move failed", true);
    return { ok: false, arrived: [], dest };
  }
  const moved = outcome.arrived;
  for (const one of moved) {
    for (const inst of composers.values()) {
      if (inst.picked.size && explorerCore.retargetRefs(inst.picked, exState.root, one.from, one.to).length) drawChips(inst);
    }
    explorerCore.rebaseTree(exState, one.from, one.to);
  }
  // A folder that was itself moved is read under its new name, not its old one.
  const reread = new Set([dest, ...parents.map((dir) => moved.reduce((held, one) => explorerCore.rebasePath(held, one.from, one.to), dir))]);
  explorerCore.select(exState.sel, moved.length ? moved[moved.length - 1].to : exState.sel.lead);
  await exReload([...reread]);
  footNote(exBatchLine(outcome, "moved"), outcome.refused.length > 0);
  return { ok: true, arrived: moved, dest };
}

/** Copy these paths into that folder. */
async function exCopyTo(paths, dest) {
  const bad = paths.find((path) => path === dest || explorerCore.under(dest, path));
  if (bad !== undefined) {
    footNote("a folder cannot be copied inside itself", true);
    return { ok: false, arrived: [], dest };
  }
  // A copy landing on a name that is already there lands beside it as "copy of …" rather than failing:
  // pasting a file into the folder it already sits in is how a duplicate is made.
  const outcome = exBatchOutcome(await exPost("/files/copy", { paths, to: dest, onCollision: "copy" }), "copied");
  if (!outcome.ok) {
    footNote(outcome.refused.slice(0, 3).join(" · ") || outcome.text.slice(0, 140) || "the copy failed", true);
    return { ok: false, arrived: [], dest };
  }
  if (outcome.arrived.length) explorerCore.select(exState.sel, outcome.arrived[outcome.arrived.length - 1].to);
  await exReload([dest]);
  footNote(exBatchLine(outcome, "copied"), outcome.refused.length > 0);
  return { ok: true, arrived: outcome.arrived, dest };
}

/**
 * Paste the file clipboard into a folder, cut or copied as it was put there. The clipboard is the human's,
 * so a copy keeps it and can be pasted again. A cut is spent only on the names that actually arrived: the
 * ones the daemon refused stay on it, to be tried again rather than silently lost.
 */
async function exPasteInto(dest) {
  const trouble = explorerCore.pasteTrouble(exState.clip, dest);
  if (trouble) return footNote(trouble, true);
  const paths = [...exState.clip.paths];
  const mode = exState.clip.mode;
  const outcome = mode === "cut" ? await exMoveTo(paths, dest) : await exCopyTo(paths, dest);
  if (mode !== "cut") return;
  // A name that moved takes its own descendants with it, so a cut folder counts as spent by its prefix.
  const spent = (path) => outcome.arrived.some((one) => explorerCore.under(path, one.from));
  explorerCore.clipSet(exState.clip, "cut", paths.filter((path) => !spent(path)));
  const left = exState.clip.paths;
  if (left.length) {
    footNote(`${exBatchLine(outcome, "moved")} — ${left.length} still on the clipboard, paste again to retry`, true);
  }
}

/**
 * Delete, and never quietly: the trash bin first, and only the names it could not take are asked about
 * again, one explicit press for a permanent delete. A name that already went is never sent twice.
 */
async function exDelete(paths) {
  if (!paths.length) return;
  const answer = await exPost("/files/delete", { paths });
  if (!answer.ok && answer.status !== 207) {
    // A refused batch says why per name, and that reason is what the human needs, not the status.
    footNote(explorerCore.failedLines(answer.data).slice(0, 3).join(" · ") || answer.text.slice(0, 140) || "the delete failed", true);
    return;
  }
  const result = explorerCore.deleteResult(answer.status, answer.data);
  // A name the trash refused is still on disk, so a message holding it is not told otherwise yet.
  for (const inst of composers.values()) {
    if (inst.picked.size && explorerCore.markMissing(inst.picked, exState.root, result.deleted)) drawChips(inst);
  }
  await exReload([...new Set(paths.map((path) => explorerCore.parentOf(path)))]);
  if (result.failed.length) {
    const lines = explorerCore.failedLines({ failed: result.failed });
    footNote(`${result.deleted.length} gone, ${result.failed.length} not — ${lines.slice(0, 3).join(" · ")}`, true);
  } else if (result.deleted.length) footNote(`${result.deleted.length} ${result.deleted.length === 1 ? "path" : "paths"} ${result.trashed ? "moved to the trash" : "deleted"}`);

  const permanent = explorerCore.permanentPaths(result);
  if (!permanent.length) return;
  const yes = await exAskPermanent(permanent);
  if (!yes) {
    footNote("left in place: the trash bin refused them", true);
    return;
  }
  const second = await exPost("/files/delete", { paths: permanent, permanent: true });
  const after = explorerCore.deleteResult(second.status, second.data);
  for (const inst of composers.values()) {
    if (inst.picked.size && explorerCore.markMissing(inst.picked, exState.root, permanent)) drawChips(inst);
  }
  await exReload([...new Set(permanent.map((path) => explorerCore.parentOf(path)))]);
  if (after.failed.length) footNote(`could not delete ${after.failed[0].path}: ${after.failed[0].error}`, true);
  else footNote(`${permanent.length} ${permanent.length === 1 ? "path" : "paths"} deleted for good`);
}

/** Shared confirmation surface. Escape clicks No; a second caller cannot replace an open question. */
function exAskConfirm({ title, body, yes, no, fallback }) {
  if (!exConfirmEl.hidden) return Promise.resolve(false);
  return new Promise((resolve) => {
    const prior = document.activeElement;
    const yesLabel = exConfirmYes.textContent;
    const noLabel = exConfirmNo.textContent;
    exConfirmTitle.textContent = title;
    exConfirmBody.replaceChildren(...body);
    exConfirmBody.scrollTop = 0;
    if (yes) exConfirmYes.textContent = yes;
    if (no) exConfirmNo.textContent = no;
    exConfirmEl.hidden = false;
    exConfirmNo.focus();
    // One press of Tab inside the question stays inside it: everything behind it is out of reach.
    const trap = (event) => {
      if (event.key !== "Tab") return;
      const stops = [...exConfirmEl.querySelectorAll("button:not([disabled])")];
      if (!stops.length) return;
      event.preventDefault();
      const at = stops.indexOf(document.activeElement);
      const step = event.shiftKey ? -1 : 1;
      stops[at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step + stops.length) % stops.length].focus();
    };
    exConfirmEl.addEventListener("keydown", trap);
    const done = (answer) => {
      exConfirmEl.removeEventListener("keydown", trap);
      exConfirmEl.hidden = true;
      exConfirmYes.onclick = null;
      exConfirmNo.onclick = null;
      exConfirmYes.textContent = yesLabel;
      exConfirmNo.textContent = noLabel;
      if (prior instanceof HTMLElement && prior !== document.body && document.contains(prior) && !prior.matches(":disabled")) prior.focus();
      else fallback?.focus();
      resolve(answer);
    };
    exConfirmYes.onclick = () => done(true);
    exConfirmNo.onclick = () => done(false);
  });
}

function exAskPermanent(paths) {
  const note = el("p", "act-note");
  note.textContent = "the trash bin refused these names, so they can only be removed outright. Anything Git has not committed may not be recoverable.";
  const list = el("div", "cut");
  list.textContent = paths.join("\n");
  return exAskConfirm({ title: "delete for good", body: [note, list], fallback: exTreeEl });
}

// ---------- the text editor ----------------------------------------------
/**
 * The file the editor holds: the path the daemon knows it by, the stamp it was read with — `mtime` and
 * `size`, which is what the writer checks before it writes — the text exactly as it was read, and
 * whether the daemon will take a write at all. The surface is made once for the life of the page, so
 * opening a second file reuses the same textarea rather than growing a new one; a save replaces this
 * record whole, which is why it is bound with `let`.
 */
let exEditorDoc = { path: "", text: "", mtime: 0, size: 0, editable: false };
/** What had the focus before the editor opened, handed back when it closes. */
let exEditorPrior = null;
const exEditorPreview = createTextPreview(exEditorBody, {
  onInput: () => {
    exEditorSay(exEditorDirty() ? "unsaved changes" : "saved", exEditorDirty() ? "dirty" : "");
    if (exConflict) exConflictPaint();
  },
});

/** Whether what stands in the editor is still the text that was read from disk. */
function exEditorDirty() {
  return exEditorPreview.getText() !== exEditorDoc.text;
}

/** The editor's one line: last thing that happened, in grey, amber for unsaved text and red for a refusal. */
function exEditorSay(text, tone = "") {
  exEditorStatus.textContent = text;
  exEditorStatus.classList.toggle("bad", tone === "bad");
  exEditorStatus.classList.toggle("dirty", tone === "dirty");
  exEditorSaveBtn.disabled = !exEditorDoc.editable;
}

/** A refusal from the daemon in words that name its cause, because `415` alone tells a reader nothing. */
function exEditorTrouble(status, text) {
  if (status === 404) return "that path is not a file any more";
  if (status === 415) return "this file is not text, so there is nothing to show";
  if (status === 413) return "this file is larger than 512 KiB, which this editor does not take";
  if (status === 409) return "the file changed on disk since it was opened";
  return String(text || "").slice(0, 140) || `the daemon answered ${status}`;
}

/** What the open file is: `image`, `svg`, `pdf`, `audio`, `markdown`, `html` or `text`, from its name. */
let exEditorKind = "text";
/** Where a markdown or html file stands: its `source`, or its `preview`. */
let exEditorMode = "source";
/** The raw address the open drawing was served from, for the open-in-a-tab press. */
let exViewRaw = "";
/** The wrapper the text surface sits in, so a drawing can take its place. */
const exEditorBodyWrap = exEditorBody.parentElement;

/** The address the daemon serves this file's own bytes from. */
function exRawUrl(path) {
  return `/files/raw?${auth}&path=${encodeURIComponent(path)}`;
}

/** A refusal from the raw route in words that name its cause, as the editor's own refusals are. */
function exViewTrouble(status, text) {
  if (status === 404) return "that path is not a file any more";
  if (status === 415) return "this file cannot be previewed here";
  if (status === 409) return "that path is outside the workspace";
  return String(text || "").slice(0, 140) || `the daemon answered ${status}`;
}

/**
 * The drawing gone and the text surface back: closing a viewer stops its sound and its document,
 * because the element that held them is out of the page, and the toggle and the open press belong to
 * the drawing that just left.
 */
function exViewClear() {
  exViewBody.replaceChildren();
  exViewBody.hidden = true;
  if (exEditorBodyWrap) exEditorBodyWrap.hidden = false;
  exViewToggle.hidden = true;
  exViewOpenBtn.hidden = true;
  exViewRaw = "";
}

// The preview lives outside the board viewport, so it handles its own workspace links.
function exFollowPreviewLink(event) {
  const link = event.target.closest("a.file-link");
  if (!link) return;
  event.preventDefault();
  if (exEditorDirty()) return exEditorSay("unsaved changes — save or close before following a link", "bad");
  void exEditOpen(link.dataset.path, "edit", "preview");
}

/** Render the current editor text with paths relative to the open file. */
function exRenderMarkdownPreview() {
  const wrap = el("div", "ex-view-md");
  const body = el("div", "note-body");
  body.append(renderMarkdown(exEditorPreview.getText(), true, exEditorDoc.path));
  body.addEventListener("click", exFollowPreviewLink);
  wrap.append(body);
  exViewBody.replaceChildren(wrap);
  for (const link of exViewBody.querySelectorAll("a[href]")) {
    const href = String(link.getAttribute("href") ?? "").trim().toLowerCase();
    if (href.startsWith("javascript:") || href.startsWith("vbscript:") || href.startsWith("data:text/html")) link.removeAttribute("href");
  }
  for (const link of exViewBody.querySelectorAll(".xref, .tick")) {
    link.classList.remove("xref", "tick");
    link.removeAttribute("href");
    link.removeAttribute("data-key");
  }
}

/**
 * An html preview is the file's own page in a frame that stands apart: it runs with scripts allowed
 * and no origin of its own, so it cannot read this page, carry this page's session, or ask this daemon
 * for anything as this page. A page that needs the workspace beside it is read as source instead.
 */
function exRenderHtmlPreview() {
  exViewBody.replaceChildren(htmlFrame(exEditorPreview.getText(), exEditorDoc.path));
}

/** Source or preview, for the two kinds that carry both. The text holds still either way. */
function exSetViewMode(mode) {
  if (!["markdown", "html"].includes(exEditorKind)) return;
  exEditorMode = mode === "preview" ? "preview" : "source";
  exViewSourceBtn.setAttribute("aria-pressed", String(exEditorMode === "source"));
  exViewPreviewBtn.setAttribute("aria-pressed", String(exEditorMode === "preview"));
  if (exEditorMode === "preview") {
    if (exEditorBodyWrap) exEditorBodyWrap.hidden = true;
    exViewBody.hidden = false;
    if (exEditorKind === "markdown") exRenderMarkdownPreview();
    else exRenderHtmlPreview();
    exViewBody.querySelector("iframe, a[href], button")?.focus();
  } else {
    exViewBody.hidden = true;
    if (exEditorBodyWrap) exEditorBodyWrap.hidden = false;
    exEditorPreview.focus();
  }
}
exViewSourceBtn.addEventListener("click", () => exSetViewMode("source"));
exViewPreviewBtn.addEventListener("click", () => exSetViewMode("preview"));
exViewOpenBtn.addEventListener("click", () => {
  if (exViewRaw) window.open(exViewRaw, "_blank", "noopener");
});

/**
 * Open one file the browser can draw. The daemon is asked whether the file is there before anything
 * is drawn, so a refusal stands in the status line with the modal still open, as a failed text read
 * does. The drawing itself is the browser's: a picture tag, a document frame, a sound control.
 */
async function exMediaOpen(path, kind) {
  exViewRaw = exRawUrl(path);
  exEditorSay("reading\u2026");
  exEditorCloseBtn.focus();
  let response;
  try {
    response = await fetch(exViewRaw, { method: "HEAD", credentials: "same-origin" });
  } catch {
    if (!exEditorEl.hidden && exEditorDoc.path === path) exEditorSay("could not reach the daemon \u2014 nothing was read", "bad");
    return;
  }
  if (exEditorEl.hidden || exEditorDoc.path !== path) return;
  if (!response.ok) {
    exEditorSay(exViewTrouble(response.status, ""), "bad");
    return;
  }
  const size = Number(response.headers.get("content-length")) || 0;
  if (kind === "image" || kind === "svg") {
    const img = el("img");
    img.src = exViewRaw;
    img.alt = path;
    img.addEventListener("error", () => {
      if (!exEditorEl.hidden && exEditorDoc.path === path) exEditorSay("this picture could not be drawn", "bad");
    });
    exViewBody.replaceChildren(img);
  } else if (kind === "pdf") {
    const frame = el("iframe");
    frame.title = path;
    frame.src = exViewRaw;
    const note = el("p", "ex-view-note");
    note.textContent = "if this stays empty, this browser has no PDF viewer — use open in tab";
    exViewBody.replaceChildren(frame, note);
  } else {
    const player = el("audio");
    player.controls = true;
    player.preload = "metadata";
    player.src = exViewRaw;
    player.addEventListener("error", () => {
      if (!exEditorEl.hidden && exEditorDoc.path === path) exEditorSay("this sound could not be played", "bad");
    });
    exViewBody.replaceChildren(player);
  }
  if (exEditorBodyWrap) exEditorBodyWrap.hidden = true;
  exViewBody.hidden = false;
  exViewOpenBtn.hidden = false;
  exEditorSay(`read ${size} bytes`);
  const drawn = exViewBody.querySelector("iframe, audio");
  if (drawn) drawn.focus();
  else exEditorCloseBtn.focus();
}

/** One GET, read either way: the status is what the editor speaks from, so a failure is an answer too. */
async function exGet(path) {
  const response = await fetch(path, { credentials: "same-origin" });
  const text = (await response.text()).trim();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {}
  return { status: response.status, ok: response.ok, data, text };
}

/**
 * Open one file. The gate has already said whether a second press on the row asks for an edit or a read;
 * the daemon has the last word, because it is the one that knows whether it can write this path at all.
 * A read that fails leaves the modal standing with the reason in its status line, so the drawer's
 * selection and the tree under it are exactly as they were.
 */
async function exEditOpen(path, target = "edit", mode = "source") {
  exConflict = null;
  exConflictBar.hidden = true;
  exEditorPreview.setHighlights([]);
  exViewClear();
  exEditorKind = explorerCore.previewKind(path);
  exEditorMode = "source";
  exViewSourceBtn.setAttribute("aria-pressed", "true");
  exViewPreviewBtn.setAttribute("aria-pressed", "false");
  // A file the browser can draw has no text to edit, so there is nothing to save and no toggle to offer.
  exEditorSaveBtn.hidden = ["image", "svg", "pdf", "audio"].includes(exEditorKind);
  if (exEditorEl.hidden) exEditorPrior = document.activeElement;
  exEditorEl.hidden = false;
  exEditorTitle.textContent = path;
  exEditorDoc.path = path;
  exEditorDoc.text = "";
  exEditorDoc.editable = false;
  exEditorPreview.setDocument({ path, content: "" });
  if (["image", "svg", "pdf", "audio"].includes(exEditorKind)) return exMediaOpen(path, exEditorKind);
  // Nothing is typed into a file until the daemon has said the file may be written: the surface refuses
  // the caret while the read is in the air, not only after it has answered.
  exEditorPreview.setReadOnly(true);
  exEditorSay("reading\u2026");
  exEditorPreview.focus();
  let answer;
  try {
    answer = await exGet(`/files/read?${auth}&path=${encodeURIComponent(path)}`);
  } catch {
    if (!exEditorEl.hidden && exEditorDoc.path === path) {
      exEditorSay("could not reach the daemon \u2014 nothing was read", "bad");
      exEditorCloseBtn.focus();
    }
    return;
  }
  // The editor may have been shut while the read was in the air, or another file may have taken it.
  if (exEditorEl.hidden || exEditorDoc.path !== path) return;
  if (!answer.ok) {
    exEditorSay(exEditorTrouble(answer.status, answer.text), "bad");
    exEditorCloseBtn.focus();
    return;
  }
  const data = answer.data ?? {};
  exEditorDoc.text = String(data.content ?? "");
  exEditorDoc.mtime = Number(data.mtime) || 0;
  exEditorDoc.size = Number(data.size) || 0;
  exEditorDoc.editable = data.editable !== false && target !== "read";
  exEditorPreview.setDocument({ path, content: exEditorDoc.text });
  exEditorPreview.setReadOnly(!exEditorDoc.editable);
  exEditorSay(
    exEditorDoc.editable ? `read ${exEditorDoc.size} bytes` : "read only \u2014 this path is a link, or the workspace has no root",
  );
  exViewToggle.hidden = !["markdown", "html"].includes(exEditorKind);
  if (mode === "preview" && exEditorKind === "markdown") return exSetViewMode("preview");
  if (exEditorDoc.editable) exEditorPreview.focus();
  else exEditorCloseBtn.focus();
}

/**
 * Write the text back. A save that succeeds leaves the modal standing, because a human who saved is
 * often not done reading; the status line is what says it landed. A refusal says why and keeps the text.
 */
async function exEditSave() {
  // In conflict mode the save press resolves and stages; the ordinary write would save
  // without staging and leave the conflict exactly where it was.
  if (exConflict) return exConflictResolve();
  // A drawing has no text behind it, so there is nothing for a save to write.
  if (["image", "svg", "pdf", "audio"].includes(exEditorKind)) return;
  const path = exEditorDoc.path;
  if (exEditorEl.hidden || !path) return;
  if (!exEditorDoc.editable) return exEditorSay("read only \u2014 there is nothing here to save", "bad");
  const content = exEditorPreview.getText();
  exEditorSay("saving\u2026");
  let answer;
  try {
    answer = await exPost("/files/write", { path, content, mtime: exEditorDoc.mtime, size: exEditorDoc.size });
  } catch {
    // A daemon that went away is not an answer, and the text stays where it is rather than saying saved.
    if (!exEditorEl.hidden && exEditorDoc.path === path) {
      exEditorSay("could not reach the daemon \u2014 the text is not saved", "bad");
    }
    return;
  }
  if (exEditorEl.hidden || exEditorDoc.path !== path) return;
  if (!answer.ok || !answer.data) return exEditorSay(exEditorTrouble(answer.status, answer.text), "bad");
  exEditorDoc = explorerCore.saveDoc(exEditorDoc, content, answer.data);
  // A human who kept typing while the write was out is not looking at a saved file, and the size of an
  // emptied file is the zero the daemon has just answered with.
  const said = explorerCore.saveStatus(exEditorDirty());
  exEditorSay(said.text, said.tone);
}

/** Shut the editor and hand the keyboard back: the tree the file came from, when that is still there. */
function exEditClose() {
  if (exEditorEl.hidden) return;
  exConflict = null;
  exConflictBar.hidden = true;
  exEditorPreview.setHighlights([]);
  exViewClear();
  exEditorKind = "text";
  exEditorSaveBtn.hidden = false;
  exEditorEl.hidden = true;
  exEditorDoc.path = "";
  const prior = exEditorPrior;
  exEditorPrior = null;
  if (prior instanceof HTMLElement && document.contains(prior)) prior.focus();
  else exTreeEl.focus();
}

/**
 * Escape gives up a clean editor and refuses a dirty one: text that was typed is not something a
 * single press may throw away. The status line is where the refusal is said.
 */
function exEditEscape() {
  if (exEditorDirty()) return exEditorSay("unsaved changes \u2014 save, or close and lose them", "bad");
  exEditClose();
}

// One listener for the modal's own keys: Tab stays inside it, and ctrl or command with s writes it back.
exEditorEl.addEventListener("keydown", (event) => {
  if (event.key === "Tab") {
    // Visible only: a hidden bar's buttons take no focus, and a Tab that lands on one strands.
    const stops = [...exEditorEl.querySelectorAll("textarea, iframe, audio, a[href], button:not([disabled])")].filter((one) => one.offsetParent !== null || one === document.activeElement);
    if (!stops.length) return;
    event.preventDefault();
    const at = stops.indexOf(document.activeElement);
    const step = event.shiftKey ? -1 : 1;
    stops[(at + step + stops.length) % stops.length].focus();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    event.stopPropagation();
    void exEditSave();
  }
});
exEditorSaveBtn.addEventListener("click", () => void exEditSave());
exEditorCloseBtn.addEventListener("click", () => exEditClose());

/**
 * The editor's corner grip: drag it and the panel follows, double-click and it returns to the size
 * it opened with. The panel stands centred, so its corner moves only half as far as the panel grows —
 * the size therefore takes twice the drag's travel, which is what keeps the corner under the cursor.
 * The size is kept on the panel itself, so closing the editor and opening another file keeps it; the
 * panel's own max-width and max-height keep a size chosen on a wide window inside a smaller one.
 */
const exEditorPanel = exEditorEl.querySelector(".panel");
const exEditorResize = document.getElementById("exEditorResize");
if (exEditorPanel && exEditorResize) {
  let resizing = false;
  let startX = 0;
  let startY = 0;
  let startW = 0;
  let startH = 0;
  exEditorResize.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    resizing = true;
    startX = event.clientX;
    startY = event.clientY;
    startW = exEditorPanel.offsetWidth;
    startH = exEditorPanel.offsetHeight;
    exEditorResize.setPointerCapture?.(event.pointerId);
    document.body.classList.add("ex-editor-resizing");
    event.preventDefault();
    event.stopPropagation();
  });
  exEditorResize.addEventListener("pointermove", (event) => {
    if (!resizing) return;
    // The modal's own padding is the most the panel may take, and below that it keeps a readable floor.
    const maxW = Math.max(320, uiWidth() - 48);
    const maxH = Math.max(240, uiHeight() - 80);
    const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
    exEditorPanel.style.width = `${Math.round(clamp(startW + 2 * uiPx(event.clientX - startX), Math.min(480, maxW), maxW))}px`;
    exEditorPanel.style.height = `${Math.round(clamp(startH + 2 * uiPx(event.clientY - startY), Math.min(320, maxH), maxH))}px`;
  });
  const stopResizing = (event) => {
    if (!resizing) return;
    resizing = false;
    document.body.classList.remove("ex-editor-resizing");
    if (exEditorResize.hasPointerCapture?.(event.pointerId)) exEditorResize.releasePointerCapture(event.pointerId);
  };
  exEditorResize.addEventListener("pointerup", stopResizing);
  exEditorResize.addEventListener("pointercancel", stopResizing);
  exEditorResize.addEventListener("dblclick", () => {
    exEditorPanel.style.width = "";
    exEditorPanel.style.height = "";
  });
}

// ---------- the merge editor -----------------------------------------------
/**
 * The editor in conflict mode: the same modal and the same text surface, with a bar above them
 * that holds one row per conflict hunk. Accepting a hunk rewrites the unsaved text — never the
 * file — and Resolve & Stage is what saves it and stages exactly this file, so the ordinary
 * save press is hidden while a conflict is open and cannot stage markers by accident.
 */
const exConflictBar = document.getElementById("exConflictBar");
const exConflictHunksEl = document.getElementById("exConflictHunks");
const exConflictNote = document.getElementById("exConflictNote");
const exConflictResolveBtn = document.getElementById("exConflictResolve");
/** The conflict the editor holds, or null for an ordinary file. Bound with `let` like the doc. */
let exConflict = null;

function exConflictSay(text, bad = false) {
  exConflictNote.textContent = text || "";
  exConflictNote.classList.toggle("bad", bad);
}

/**
 * The tinted blocks for one hunk, derived from its line span and side lengths: the two marker lines
 * and the separator wear `marker`, the current side `ours`, the incoming `theirs`, a diff3 base `base`.
 */
function exConflictRanges(hunk) {
  const ranges = [{ from: hunk.startLine, to: hunk.startLine, kind: "marker" }];
  const oursFrom = hunk.startLine + 1;
  const oursTo = hunk.startLine + hunk.ours.length;
  if (hunk.ours.length) ranges.push({ from: oursFrom, to: oursTo, kind: "ours" });
  let line = oursTo + 1;
  if (hunk.base) {
    ranges.push({ from: line, to: line, kind: "marker" });
    line += 1;
    if (hunk.base.length) ranges.push({ from: line, to: line + hunk.base.length - 1, kind: "base" });
    line += hunk.base.length;
  }
  ranges.push({ from: line, to: line, kind: "marker" });
  line += 1;
  if (hunk.theirs.length) ranges.push({ from: line, to: line + hunk.theirs.length - 1, kind: "theirs" });
  ranges.push({ from: hunk.endLine, to: hunk.endLine, kind: "marker" });
  return ranges;
}

/** The hunk rows, re-read from the text as it stands: after every acceptance and every edit. */
function exConflictPaint() {
  if (!exConflict) return;
  const text = exEditorPreview.getText();
  const hunks = explorerCore.conflictHunks(text);
  exEditorPreview.setHighlights(hunks.flatMap(exConflictRanges));
  exConflictHunksEl.replaceChildren(
    ...hunks.map((hunk) => {
      const row = el("div", "ex-conflict-hunk");
      const label = el("button", "hk hk-jump");
      label.type = "button";
      label.textContent = `hunk ${hunk.index + 1}`;
      label.title = "jump to this block";
      label.addEventListener("click", () => {
        exEditorPreview.revealRange(hunk.startLine, hunk.endLine);
        exEditorPreview.focus();
      });
      row.append(label);
      for (const [choice, word] of [["current", "accept current"], ["incoming", "accept incoming"], ["both", "accept both"]]) {
        const button = el("button");
        button.type = "button";
        button.textContent = word;
        button.addEventListener("click", () => {
          exEditorPreview.setDocument({ path: exConflict.path, content: explorerCore.conflictAccept(exEditorPreview.getText(), hunk.index, choice) });
          exConflictPaint();
          exEditorPreview.focus();
        });
        row.append(button);
      }
      const compare = el("button");
      compare.type = "button";
      compare.textContent = "compare";
      compare.addEventListener("click", () => {
        const shown = row.parentElement.querySelector(".ex-conflict-compare");
        if (shown) {
          shown.remove();
          return;
        }
        const view = el("pre", "ex-conflict-compare");
        view.textContent = `current:\n${hunk.ours.join("\n") || "(empty)"}\n\nincoming:\n${hunk.theirs.join("\n") || "(empty)"}`;
        row.after(view);
      });
      row.append(compare);
      return row;
    }),
  );
  exConflictSay(hunks.length ? `${hunks.length} conflict${hunks.length === 1 ? "" : "s"} left — accept each one, or edit the text itself` : "no markers left — resolve & stage this file");
  exConflictResolveBtn.disabled = hunks.length > 0;
}

/** Open one conflicted file in the editor, with its merge identity and version. */
async function scOpenConflict(path) {
  exViewClear();
  exEditorKind = "text";
  exEditorMode = "source";
  if (exEditorEl.hidden) exEditorPrior = document.activeElement;
  exEditorEl.hidden = false;
  exEditorTitle.textContent = path;
  exConflict = { path, mergeId: "", version: "" };
  exConflictBar.hidden = false;
  exEditorSaveBtn.hidden = true;
  exEditorDoc.path = path;
  exEditorDoc.text = "";
  exEditorDoc.editable = false;
  exEditorPreview.setDocument({ path, content: "" });
  exEditorPreview.setReadOnly(true);
  exEditorSay("reading\u2026");
  exConflictSay("reading\u2026");
  let answer;
  try {
    answer = await exGet(`/source-control/conflict?${auth}&path=${encodeURIComponent(path)}`);
  } catch {
    if (!exEditorEl.hidden && exConflict && exConflict.path === path) exConflictSay("could not reach the daemon — nothing was read", true);
    return;
  }
  if (exEditorEl.hidden || !exConflict || exConflict.path !== path) return;
  const data = answer.data ?? {};
  if (!answer.ok || !data.ok) {
    exConflictSay((data && data.error) || `the daemon answered ${answer.status}`, true);
    return;
  }
  exConflict.mergeId = String(data.mergeId ?? "");
  exConflict.version = String(data.version ?? "");
  exEditorDoc.text = String(data.content ?? "");
  exEditorDoc.editable = true;
  exEditorPreview.setDocument({ path, content: exEditorDoc.text });
  exEditorPreview.setReadOnly(false);
  exEditorSay("merge editor — resolving does not save until resolve & stage");
  exConflictPaint();
  exEditorPreview.focus();
}

/** Save the resolved text and stage exactly this file, then shut the editor. */
async function exConflictResolve() {
  const mine = exConflict;
  if (!mine) return;
  const content = exEditorPreview.getText();
  if (explorerCore.conflictHunks(content).length) return exConflictSay("conflict markers remain", true);
  exConflictSay("resolving\u2026");
  exConflictResolveBtn.disabled = true;
  // Locked while the save is in flight: text typed after the press cannot be discarded by it.
  exEditorPreview.setReadOnly(true);
  let answer;
  try {
    answer = await exPost("/source-control/resolve", { path: exConflict.path, mergeId: exConflict.mergeId, version: exConflict.version, content });
  } catch {
    if (exConflict !== mine) return;
    exEditorPreview.setReadOnly(false);
    exConflictSay("could not reach the daemon — the text is not saved", true);
    exConflictResolveBtn.disabled = false;
    return;
  }
  // The editor may have moved on to another file while the save was in flight; that file is
  // not this save's to close.
  if (exConflict !== mine) return;
  const data = answer.data ?? {};
  if (!answer.ok || !data.ok) {
    exEditorPreview.setReadOnly(false);
    exConflictSay((data && data.error) || `the daemon answered ${answer.status}`, true);
    exConflictResolveBtn.disabled = false;
    return;
  }
  const path = mine.path;
  exConflict = null;
  exConflictBar.hidden = true;
  exEditorSaveBtn.hidden = false;
  exEditClose();
  scSay(`${path} resolved and staged`);
  void scLoad();
}

exConflictResolveBtn.addEventListener("click", () => void exConflictResolve());
// A manual edit re-reads the hunks, so the bar and the text never disagree — but the repaint
// only rebuilds the bar, so the caret stays where the human left it.

/** A path onto the clipboard; the relative one is what a message wants to carry. */
async function exCopyPath(paths, absolute) {
  const lines = paths.map((path) => (absolute ? explorerCore.absolute(exState.root, path) : path));
  try {
    await explorerCore.copyText(lines.join("\n"), {
      writeText: navigator.clipboard?.writeText ? (text) => navigator.clipboard.writeText(text) : null,
      selectCopy: exSelectCopy,
    });
    footNote(`${lines.length} ${lines.length === 1 ? "path" : "paths"} copied`);
  } catch {
    footNote(lines.join("  "), true);
  }
}

/** The old copy trick, for a board that is not a secure context: the text is selected and the browser is
 *  asked to copy the selection. Shared with the board's copy presses, so the trick cannot drift. */
function exSelectCopy(text) {
  return selectCopy(text);
}

/** A referenced file lands in a message, not in the folder: nothing is uploaded, moved or sent. */
function exAttachTo(entry, refs) {
  const inst = entry ? composerOf(entry) : composers.get("");
  if (!inst) return footNote("that thread has no message field", true);
  // A reference is an absolute path, so it can only be made once the daemon has said where the
  // workspace's root actually is.
  if (!exState.root) return footNote("the workspace tree has not been read yet — press refresh", true);
  const { added, known } = explorerCore.attachRefs(inst.picked, exState.root, refs);
  drawChips(inst);
  const name = entry?.titleEl?.textContent?.trim() || "the message below";
  if (added === 0) return footNote(`already referenced in ${name}`);
  footNote(`${added} ${added === 1 ? "path" : "paths"} referenced in ${name}${known ? `, ${known} already there` : ""}`);
}

/** The card the board is reading, which is the thread a reference goes to unless the human says otherwise. */
const exActiveRecord = () => {
  const node = document.querySelector(".card.active");
  return node ? byId.get(node.dataset.id) ?? null : null;
};

/** Reference these paths in a thread: the selected one, or a chooser when the board holds several. */
function exReference(paths) {
  const refs = paths.map((path) => ({ path, dir: Boolean(exEntry(path)?.dir) }));
  const chosen = exActiveRecord();
  if (chosen && composerOf(chosen)) return exAttachTo(chosen, refs);
  const records = [...byId.values()].filter((record) => composerOf(record));
  if (records.length === 1) return exAttachTo(records[0], refs);
  if (!records.length) return footNote("no thread on this board has a message field", true);
  // Several threads and none being read: the menu asks which one rather than guessing.
  exMenuEl.replaceChildren(
    ...records.map((record) => {
      const button = el("button");
      button.type = "button";
      button.dataset.thread = record.id;
      button.setAttribute("role", "menuitem");
      button.textContent = record.titleEl?.textContent?.trim() || record.id.slice(0, 8);
      return button;
    }),
  );
  exState.menu = { paths: [], pick: records, refs };
  exMenuEl.hidden = false;
  const box = uiRect(exMenuEl);
  const at = uiRect(filesBtn);
  exMenuEl.style.left = `${Math.max(4, at.left)}px`;
  exMenuEl.style.top = `${Math.max(4, Math.min(at.bottom + 4, uiHeight() - box.height - 4))}px`;
  exMenuEl.querySelector("button")?.focus();
}

// ---------- the tree's own keys ------------------------------------------
/** Where the lead row is in the rows on screen. */
function exLeadIndex(rows) {
  const at = rows.findIndex(({ entry }) => entry.path === exState.sel.lead);
  return at < 0 ? -1 : at;
}

/** Walk the lead to another row, keeping the selection one row or a range behind it. */
function exWalk(to, { extend = false } = {}) {
  const rows = exVisibleRows();
  if (!rows.length) return;
  const at = Math.max(0, Math.min(rows.length - 1, to));
  const path = rows[at].entry.path;
  if (extend) explorerCore.selectRange(exState.sel, rows.map(({ entry }) => entry.path), path);
  else explorerCore.select(exState.sel, path);
  exPaint();
  exTreeEl.focus();
  exPaintTarget();
  exTreeEl.querySelector(`.ex-row[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" });
}

exTreeEl.addEventListener("keydown", (event) => {
  const rows = exVisibleRows();
  const at = exLeadIndex(rows);
  const held = rows[at]?.entry ?? null;
  const meta = event.metaKey || event.ctrlKey;
  const key = event.key;
  // An inline name owns the keys while it stands, so the tree under it never sees them.
  if (event.target.closest("input")) return;
  if (key === "ArrowDown" || key === "ArrowUp") {
    event.preventDefault();
    exWalk(at + (key === "ArrowDown" ? 1 : -1), { extend: event.shiftKey });
    return;
  }
  if (key === "Home" || key === "End") {
    event.preventDefault();
    exWalk(key === "Home" ? 0 : rows.length - 1, { extend: event.shiftKey });
    return;
  }
  if (key === "ArrowRight" && held?.dir) {
    event.preventDefault();
    if (!exState.expanded.has(held.path)) return void exToggleFolder(held);
    const next = rows[at + 1];
    if (next && explorerCore.parentOf(next.entry.path) === held.path) exWalk(at + 1);
    return;
  }
  if (key === "ArrowLeft") {
    event.preventDefault();
    if (held?.dir && exState.expanded.has(held.path)) return void exToggleFolder(held);
    const parent = explorerCore.parentOf(held?.path ?? "");
    if (parent !== "") exWalk(rows.findIndex(({ entry }) => entry.path === parent));
    return;
  }
  if (key === "Enter") {
    event.preventDefault();
    if (held?.dir) return void exToggleFolder(held);
    const target = explorerCore.editTarget(held);
    if (target) void exEditOpen(held.path, target);
    return;
  }
  if (meta && key.toLowerCase() === "a") {
    event.preventDefault();
    explorerCore.selectAll(exState.sel, rows.map(({ entry }) => entry.path));
    exPaintSelection();
    return;
  }
  if (key === "F2" && at >= 0) {
    event.preventDefault();
    exState.renaming = rows[at].entry.path;
    exPaint();
    return;
  }
  if ((key === "Delete" || key === "Del") && exState.sel.paths.size) {
    event.preventDefault();
    void exDelete([...exState.sel.paths]);
    return;
  }
  if (meta && key.toLowerCase() === "x" && exState.sel.paths.size) {
    event.preventDefault();
    explorerCore.clipSet(exState.clip, "cut", [...exState.sel.paths]);
    footNote("cut — paste with ctrl+v");
    return;
  }
  if (meta && key.toLowerCase() === "c" && exState.sel.paths.size) {
    event.preventDefault();
    explorerCore.clipSet(exState.clip, "copy", [...exState.sel.paths]);
    footNote("copied — paste with ctrl+v");
    return;
  }
  if (meta && key.toLowerCase() === "v") {
    event.preventDefault();
    const dest = held ? exDirOf(held.path) : "";
    void exPasteInto(held?.dir ? held.path : dest);
  }
});

// ---------- what the toolbar and the filter do ---------------------------
exFilterEl.addEventListener("input", () => {
  exState.filter = exFilterEl.value;
  clearTimeout(exFindTimer);
  clearTimeout(exRevealTimer);
  if (!exState.filter.trim()) {
    exFindClear();
    exPaint();
    return;
  }
  exState.find.entries = [];
  exState.find.loading = true;
  exPaint();
  exFindTimer = setTimeout(() => void exFindRun(), 150);
});

const exHiddenToggleEl = document.getElementById("exHiddenToggle");
function exPaintHiddenToggle() {
  if (!exHiddenToggleEl) return;
  exHiddenToggleEl.classList.toggle("on", exState.findHidden);
  exHiddenToggleEl.setAttribute("aria-pressed", exState.findHidden ? "true" : "false");
}
exHiddenToggleEl?.addEventListener("click", () => {
  exState.findHidden = !exState.findHidden;
  try {
    localStorage.setItem("board.exShowHidden", exState.findHidden ? "1" : "0");
  } catch {}
  exPaintHiddenToggle();
  if (exState.filter.trim()) void exFindRun();
});
exPaintHiddenToggle();

// The next chunk of names loads as the results scroll to their end, like the tree loads its pages.
exTreeEl.addEventListener("scroll", () => {
  if (!exState.filter.trim() || !exState.find.next || exState.find.loading) return;
  if (exTreeEl.scrollTop + exTreeEl.clientHeight >= exTreeEl.scrollHeight - 40) exFindMore();
});

// ---------- the search drawer ----------------------------------------------
// Full-text search over file contents, and a batch replace over the files it named. The drawer is
// built in, so a hit opens in the files editor and a replace writes through the same routes a save
// does; an external plugin panel could do neither. A replace never lands without the confirm sheet,
// and it names what undo exists before it asks: a repository, or nothing.
const srQueryEl = document.getElementById("srQuery");
const srReplaceEl = document.getElementById("srReplace");
const srReplaceRow = document.getElementById("srReplaceRow");
const srReplaceToggleEl = document.getElementById("srReplaceToggle");
const srReplaceBtn = document.getElementById("srReplaceBtn");
const srScopeEl = document.getElementById("srScope");
const srHiddenToggleEl = document.getElementById("srHiddenToggle");
const srStatusEl = document.getElementById("srStatus");
const srCountEl = document.getElementById("srCount");
const srListEl = document.getElementById("srList");
const srCaseEl = document.getElementById("srCase");
const srWordEl = document.getElementById("srWord");
const srRegexEl = document.getElementById("srRegex");

const srTitleEl = document.getElementById("srTitle");

const srState = {
  seq: 0,
  root: "",
  home: "",
  case: false,
  word: false,
  regex: false,
  files: [],
  totalFiles: 0,
  totalMatches: 0,
  repo: false,
  loading: false,
  error: "",
  warnings: [],
  truncated: false,
  scanTruncated: false,
  skippedBinary: 0,
  skippedLarge: 0,
  collapsed: new Set(),
  unchecked: new Set(),
  scopeChecked: false,
  replaceOpen: false,
  replacing: false,
  replacedNote: "",
  failedNote: "",
};
let srTimer = null;

/** The files a replace would write: every editable file shown, or only the ticked ones. */
function srTargets() {
  return srState.files.filter((file) => file.editable !== false && (!srState.scopeChecked || !srState.unchecked.has(file.path)));
}

/** What one match becomes, for the preview: the replacement with a regular expression's `$` kept. */
function srPreviewText(hit) {
  const query = srQueryEl.value;
  const replacement = srReplaceEl.value;
  if (!srState.regex) return replacement;
  const body = srState.word ? `\\b(?:${query})\\b` : query;
  const flags = srState.case ? "y" : "iy";
  try {
    const sticky = new RegExp(body, flags);
    sticky.lastIndex = hit.matchStart;
    const match = sticky.exec(hit.text);
    if (!match || match.index !== hit.matchStart) return replacement;
    return match[0].replace(new RegExp(body, srState.case ? "" : "i"), replacement);
  } catch {
    return replacement;
  }
}

/** One grouped file: the name and its count, then its snippet lines with the match picked out. */
/** The head names the folder being searched, the way the files drawer's does: shortened to `~` inside
 *  the home folder, with the folder's own name bold after the path to it. */
function srPaintTitle() {
  const root = srState.root || exState.root;
  const home = srState.home || exState.home;
  const label = explorerCore.shortPath(root, home) || root || "search";
  srTitleEl.textContent = "";
  const slash = label.lastIndexOf("/");
  if (slash >= 0 && slash < label.length - 1) {
    srTitleEl.append(label.slice(0, slash + 1));
    const leaf = document.createElement("b");
    leaf.textContent = label.slice(slash + 1);
    srTitleEl.append(leaf);
  } else {
    srTitleEl.textContent = label;
  }
  srTitleEl.title = root || label;
}

function srPaint() {
  srPaintTitle();
  srCaseEl.classList.toggle("on", srState.case);
  srCaseEl.setAttribute("aria-pressed", srState.case ? "true" : "false");
  srWordEl.classList.toggle("on", srState.word);
  srWordEl.setAttribute("aria-pressed", srState.word ? "true" : "false");
  srRegexEl.classList.toggle("on", srState.regex);
  srRegexEl.setAttribute("aria-pressed", srState.regex ? "true" : "false");
  srHiddenToggleEl.classList.toggle("on", exState.findHidden);
  srHiddenToggleEl.setAttribute("aria-pressed", exState.findHidden ? "true" : "false");
  srReplaceRow.hidden = !srState.replaceOpen;
  srReplaceToggleEl.classList.toggle("on", srState.replaceOpen);
  srReplaceToggleEl.setAttribute("aria-pressed", srState.replaceOpen ? "true" : "false");
  srScopeEl.setAttribute("aria-checked", srState.scopeChecked ? "true" : "false");
  const targets = srTargets();
  const targetMatches = targets.reduce((sum, file) => sum + file.count, 0);
  srReplaceBtn.disabled = srState.replacing || srState.loading || !targets.length;
  srReplaceBtn.textContent = srState.replacing ? "replacing…" : targets.length ? `replace ${targetMatches} in ${targets.length} file${targets.length === 1 ? "" : "s"}` : "replace";
  const status = srStatusEl;
  status.classList.toggle("bad", Boolean(srState.error));
  if (srState.error) status.textContent = srState.error;
  else if (srState.replacedNote) status.textContent = srState.replacedNote;
  else if (srState.loading) status.textContent = "searching…";
  else if (!srState.files.length) status.textContent = srQueryEl.value.trim() ? `no text holds “${srQueryEl.value.trim()}”` : "";
  else {
    const capped = srState.truncated || srState.scanTruncated ? " (capped)" : "";
    status.textContent = `${srState.totalMatches} result${srState.totalMatches === 1 ? "" : "s"} in ${srState.totalFiles} file${srState.totalFiles === 1 ? "" : "s"}${capped}`;
  }
  srCountEl.textContent = srState.failedNote || (srState.files.length ? `${srState.totalMatches} matches · ${srState.totalFiles} files${srState.skippedBinary ? ` · ${srState.skippedBinary} binary skipped` : ""}${srState.skippedLarge ? ` · ${srState.skippedLarge} large skipped` : ""}` : "nothing searched");
  const rows = [];
  if (srState.failedNote) {
    const note = el("div", "ex-note bad");
    note.textContent = srState.failedNote;
    rows.push(note);
  }
  for (const warning of srState.warnings) {
    const note = el("div", "ex-note bad");
    note.textContent = warning;
    rows.push(note);
  }
  for (const file of srState.files) {
    const collapsed = srState.collapsed.has(file.path);
    const dim = srState.scopeChecked && srState.unchecked.has(file.path);
    const head = el("div", `ex-row sr-file${dim ? " dim" : ""}`);
    head.dataset.path = file.path;
    head.setAttribute("role", "treeitem");
    head.setAttribute("aria-expanded", collapsed ? "false" : "true");
    head.title = file.path;
    head.tabIndex = -1;
    const twist = el("span", `ex-twist codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"}`);
    head.append(twist);
    const icon = el("span", "ex-icon");
    const seti = explorerCore.icon(exState.theme, { name: file.path.slice(file.path.lastIndexOf("/") + 1), dir: false });
    if (seti) {
      icon.className = "ex-icon seti";
      icon.textContent = seti.glyph;
      if (seti.color) icon.style.color = seti.color;
    } else icon.className = "ex-icon codicon codicon-file";
    head.append(icon);
    if (srState.scopeChecked) {
      const box = el("input", "sr-chk");
      box.type = "checkbox";
      box.checked = !srState.unchecked.has(file.path);
      box.title = `replace in ${file.path}`;
      box.addEventListener("click", (event) => event.stopPropagation());
      box.addEventListener("change", () => {
        if (box.checked) srState.unchecked.delete(file.path);
        else srState.unchecked.add(file.path);
        srPaint();
      });
      head.append(box);
    }
    const label = el("span", "ex-label");
    label.textContent = file.path;
    head.append(label);
    const badge = el("span", "sr-badge");
    badge.textContent = String(file.count);
    head.append(badge);
    head.addEventListener("click", () => {
      if (srState.collapsed.has(file.path)) srState.collapsed.delete(file.path);
      else srState.collapsed.add(file.path);
      srPaint();
    });
    head.addEventListener("dblclick", () => void srOpenFile(file, file.matches[0]?.line ?? 1));
    rows.push(head);
    if (collapsed) continue;
    for (const hit of file.matches) {
      const row = el("div", "sr-snip");
      row.tabIndex = -1;
      row.title = `${file.path}:${hit.line}`;
      row.append(el("span", "sr-line"));
      row.firstChild.textContent = String(hit.line);
      const text = el("span", "sr-text");
      const before = String(hit.text).slice(0, hit.matchStart);
      const matched = String(hit.text).slice(hit.matchStart, hit.matchEnd);
      const after = String(hit.text).slice(hit.matchEnd);
      text.append(document.createTextNode(before));
      if (srState.replaceOpen && srReplaceEl.value !== "") {
        const del = el("span", "sr-del");
        del.textContent = matched;
        const ins = el("span", "sr-ins");
        ins.textContent = srPreviewText(hit);
        text.append(del, ins);
      } else {
        const mark = el("mark");
        mark.textContent = matched;
        text.append(mark);
      }
      text.append(document.createTextNode(after));
      row.append(text);
      row.addEventListener("click", () => void srOpenFile(file, hit.line));
      rows.push(row);
    }
  }
  srListEl.replaceChildren(...rows);
}

/** One search over file contents. A reply from a query already left behind is dropped. */
async function srRun() {
  const query = srQueryEl.value;
  if (!query.trim()) {
    srState.files = [];
    srState.totalFiles = 0;
    srState.totalMatches = 0;
    srState.error = "";
    srPaint();
    return;
  }
  const seq = ++srState.seq;
  srState.loading = true;
  srState.error = "";
  srState.replacedNote = "";
  srState.failedNote = "";
  srPaint();
  try {
    const params = new URLSearchParams({
      workspace,
      q: query,
      case: srState.case ? "1" : "0",
      word: srState.word ? "1" : "0",
      regex: srState.regex ? "1" : "0",
      hidden: exState.findHidden ? "1" : "0",
    });
    const response = await fetch(`/files/search?${params.toString()}`);
    if (seq !== srState.seq) return;
    const text = (await response.text()).trim();
    if (!response.ok) throw new Error(text.slice(0, 160) || response.statusText);
    const data = JSON.parse(text);
    if (typeof data.root === "string" && data.root) srState.root = data.root;
    if (typeof data.home === "string" && data.home) srState.home = data.home;
    srState.files = Array.isArray(data.files) ? data.files : [];
    srState.totalFiles = Number(data.totalFiles) || srState.files.length;
    srState.totalMatches = Number(data.totalMatches) || 0;
    srState.repo = Boolean(data.repo);
    srState.truncated = Boolean(data.truncated);
    srState.scanTruncated = Boolean(data.scanTruncated);
    srState.skippedBinary = Number(data.skippedBinary) || 0;
    srState.skippedLarge = Number(data.skippedLarge) || 0;
    srState.warnings = Array.isArray(data.settingsWarnings) ? data.settingsWarnings : [];
    srState.collapsed = new Set();
    srState.unchecked = new Set();
  } catch (error) {
    if (seq !== srState.seq) return;
    srState.error = error.message || String(error);
  }
  srState.loading = false;
  srPaint();
}

/** A hit in the editor, at the line the match sits on. */
async function srOpenFile(file, line) {
  const target = explorerCore.editTarget({ dir: false, link: file.editable === false });
  await exEditOpen(file.path, target);
  if (!exEditorEl.hidden && exEditorDoc.path === file.path) exEditorPreview.setLine(line);
}

/** The question a batch replace asks, on the confirm sheet the permanent delete uses. */
function srAskReplace(targets, matches) {
  const note = el("p", "act-note");
  const capped = srState.truncated || srState.scanTruncated ? " Only the files shown will be changed: the search was capped." : "";
  note.textContent = `Replace ${matches} match${matches === 1 ? "" : "es"} of “${srQueryEl.value}” with “${srReplaceEl.value || "(nothing — the matches are deleted)"}” across ${targets.length} file${targets.length === 1 ? "" : "s"}.${capped}`;
  const undo = el("p", "act-note");
  undo.textContent = srState.repo
    ? "There is no undo in the drawer. This workspace is a git repository, so tracked files can be reverted in Source Control or with git checkout."
    : "There is no undo. This folder is not a git repository, so replaced files cannot be reverted automatically.";
  const list = el("div", "cut");
  const shown = targets.slice(0, 50).map((file) => `${file.path} (${file.count})`);
  list.textContent = shown.join("\n") + (targets.length > 50 ? `\n…and ${targets.length - 50} more` : "");
  return exAskConfirm({ title: `replace in ${targets.length} file${targets.length === 1 ? "" : "s"}`, body: [note, undo, list], yes: `replace ${matches} match${matches === 1 ? "" : "es"}`, no: "cancel", fallback: srQueryEl });
}

/** The replace, confirmed: write the targets, say what landed and what did not, search again. */
async function srDoReplace() {
  const targets = srTargets();
  if (!targets.length || srState.replacing) return;
  const matches = targets.reduce((sum, file) => sum + file.count, 0);
  if (!(await srAskReplace(targets, matches))) return;
  srState.replacing = true;
  srPaint();
  try {
    const outcome = await exPost("/files/replace", {
      q: srQueryEl.value,
      replacement: srReplaceEl.value,
      case: srState.case,
      word: srState.word,
      regex: srState.regex,
      files: targets.map((file) => ({ path: file.path, mtime: file.mtime, size: file.size })),
    });
    if (outcome.data && typeof outcome.data === "object" && Array.isArray(outcome.data.files)) {
      const note = `replaced ${outcome.data.replacedMatches} match${outcome.data.replacedMatches === 1 ? "" : "es"} in ${outcome.data.replacedFiles} file${outcome.data.replacedFiles === 1 ? "" : "s"}`;
      const failed = Array.isArray(outcome.data.failed) ? outcome.data.failed : [];
      const failedNote = failed.length ? `${note}, ${failed.length} failed: ${failed.slice(0, 3).map((one) => `${one.path} — ${one.error}`).join("; ")}${failed.length > 3 ? `; and ${failed.length - 3} more` : ""}` : "";
      await srRun();
      srState.replacedNote = note;
      srState.failedNote = failedNote;
      srPaint();
      footNote(failed.length ? failedNote : note, Boolean(failed.length));
    } else {
      srState.error = outcome.text || `the daemon answered ${outcome.status}`;
      srPaint();
    }
  } catch (error) {
    srState.error = error.message || String(error);
    srPaint();
  }
  srState.replacing = false;
  srPaint();
}

function srQueueRun() {
  clearTimeout(srTimer);
  srTimer = setTimeout(() => void srRun(), 250);
}

srQueryEl.addEventListener("input", srQueueRun);
srQueryEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    clearTimeout(srTimer);
    void srRun();
  }
});
srReplaceEl.addEventListener("input", () => srPaint());
srReplaceEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !srReplaceBtn.disabled) {
    event.preventDefault();
    void srDoReplace();
  }
});
for (const [button, key] of [[srCaseEl, "case"], [srWordEl, "word"], [srRegexEl, "regex"]]) {
  button.addEventListener("click", () => {
    srState[key] = !srState[key];
    srPaint();
    if (srQueryEl.value.trim()) void srRun();
  });
}
srReplaceToggleEl.addEventListener("click", () => {
  srState.replaceOpen = !srState.replaceOpen;
  srPaint();
  if (srState.replaceOpen) srReplaceEl.focus();
});
srScopeEl.addEventListener("click", () => {
  srState.scopeChecked = !srState.scopeChecked;
  srPaint();
});
srReplaceBtn.addEventListener("click", () => void srDoReplace());
srHiddenToggleEl.addEventListener("click", () => {
  exState.findHidden = !exState.findHidden;
  try {
    localStorage.setItem("board.exShowHidden", exState.findHidden ? "1" : "0");
  } catch {}
  exPaintHiddenToggle();
  srPaint();
  if (srQueryEl.value.trim()) void srRun();
});
document.getElementById("srRefresh")?.addEventListener("click", () => void srRun());
document.getElementById("srCollapse")?.addEventListener("click", () => {
  for (const file of srState.files) srState.collapsed.add(file.path);
  srPaint();
});
srListEl.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = [...srListEl.querySelectorAll(".sr-file, .sr-snip")];
  if (!rows.length) return;
  event.preventDefault();
  const at = rows.indexOf(document.activeElement);
  const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
  next?.focus();
});
srPaint();

// `ctrl+f` opens the search drawer and puts the caret in its field. It never takes the key from a
// field being typed in, from the editor a file is open in, or from a panel or sheet already up.
document.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (event.key.toLowerCase() !== "f") return;
  const inSearch = document.activeElement instanceof Element && document.activeElement.closest("#drawerSearch");
  if (!inSearch) {
    if (typingSomewhere()) return;
    if (!exEditorEl.hidden) return;
    if (panelUp() || openSheet() || !atPick.hidden || !exConfirmEl.hidden || !scDiffEl.hidden) return;
    if (gitDrawer.isOpen() || terminalDrawer.isOpen() || pluginPanel.isOpen()) return;
    if (exState.menu || exState.renaming || exState.draft) return;
  }
  event.preventDefault();
  showDrawer("search");
  srQueryEl.focus();
  srQueryEl.select();
});

document.getElementById("exRefresh").addEventListener("click", () => void exRefreshTree());
document.getElementById("exCollapse").addEventListener("click", () => {
  exState.expanded = new Set([""]);
  exPaint();
});

/** Where a new file or folder goes: the folder being read, else the one the lead sits in. */
function exDraftDir() {
  const lead = exState.sel.lead;
  if (!lead) return "";
  return exDirOf(lead);
}

function exBeginDraft(asDir) {
  const dir = exDraftDir();
  exState.expanded.add(dir);
  exState.draft = { dir, asDir };
  exPaint();
}

document.getElementById("exNewFile").addEventListener("click", () => exBeginDraft(false));
document.getElementById("exNewFolder").addEventListener("click", () => exBeginDraft(true));

// A press on the tree's own background selects nothing and lets a drop land at the root.
exTreeEl.addEventListener("dragover", (event) => {
  if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
});
exTreeEl.addEventListener("drop", (event) => {
  if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
  if (event.target.closest(".ex-row")) return;
  event.preventDefault();
  const read = explorerCore.readDrag(event.dataTransfer.getData(explorerCore.PATH_MIME), workspace);
  if (!read.ok) return footNote(read.reason, true);
  void exMoveTo(read.paths.map((one) => one.path), "");
});

// ---------- a path dropped on a thread ------------------------------------
/**
 * A drag from the files tree onto a thread's card, its field, or the bottom bar adds a reference to that
 * message. Nothing is uploaded, moved or sent, and the draft the message holds is left as it was. A drop
 * that landed on the tree itself was a move and has already been taken.
 */
function exComposerAt(node) {
  if (!(node instanceof Element)) return null;
  const card = node.closest(".card");
  if (card) {
    const record = byId.get(card.dataset.id);
    return record ? composerOf(record) : null;
  }
  return node.closest("#composerHome, .composer") ? composers.get("") ?? null : null;
}

document.addEventListener("dragover", (event) => {
  if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
  const target = event.target instanceof Element ? event.target.closest(".card, .composer") : null;
  if (!target) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  target.classList.add("ref-drop");
});
document.addEventListener("dragleave", (event) => {
  if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
  const target = event.target instanceof Element ? event.target.closest(".card, .composer") : null;
  if (target) target.classList.remove("ref-drop");
});
// A drag abandoned anywhere — over the board, over the browser, cancelled with Escape — leaves no ring.
document.addEventListener("dragend", () => {
  for (const node of document.querySelectorAll(".ref-drop")) node.classList.remove("ref-drop");
});
document.addEventListener("drop", (event) => {
  if (explorerCore.dragKind(event.dataTransfer?.types) !== "path") return;
  const target = event.target instanceof Element ? event.target.closest(".card, .composer") : null;
  if (!target) return;
  event.preventDefault();
  target.classList.remove("ref-drop");
  const read = explorerCore.readDrag(event.dataTransfer.getData(explorerCore.PATH_MIME), workspace);
  if (!read.ok) return footNote(read.reason, true);
  const inst = exComposerAt(target);
  const record = inst?.entry ?? null;
  if (!inst) return footNote("that card has no message field", true);
  exAttachTo(record, read.paths);
});

// ---------- what a message carries ---------------------------------------
/** A chip names a path the way the message will read it: relative to the board's own root. */
function chipLabel(path) {
  const rel = exState.root ? explorerCore.relative(exState.root, path) : null;
  return rel === null ? path : rel || ".";
}

function drawChips(inst = activeComposer) {
  if (!inst) return;
  const held = inst.picked;
  inst.paths.replaceChildren();
  for (const [path, meta] of held) {
    const chip = el("div", `chip${meta.dir ? " folder" : ""}${meta.missing ? " missing" : ""}`);
    chip.title = meta.missing ? `${path} — gone from the folder` : path;
    const label = el("span", "");
    label.textContent = chipLabel(path);
    const remove = el("button", "");
    remove.textContent = "×";
    remove.title = "remove";
    remove.addEventListener("click", () => {
      held.delete(path);
      drawChips(inst);
    });
    chip.append(label, remove);
    inst.paths.appendChild(chip);
  }
  const count = held.size;
  pickCount.textContent = count === 0 ? "nothing picked" : count === 1 ? "1 path" : `${count} paths`;
  exPaintTarget();
}

// ---------- the `@` list in a field ------------------------------------------
// Typing `@` at the start of a word opens the folder the token names, and a row takes the path
// into the text as the human typed it. One element serves every field: whatever `@` was last typed
// in owns it, and the board moves it there.
const atPick = document.getElementById("atPick");
const atList = document.getElementById("atList");
/** The field the list is serving, and the token under its caret: `{ start, end, dir, frag }`. */
let atInst = null;
let atToken = null;
let atRows = [];
let atAt = -1;
/** Every listing bumps this, so a slow reply cannot land on top of a newer one. */
let atSeq = 0;
/**
 * Where a dismissed list was typed. Escape and Enter shut the list and keep the text, and the token
 * under the caret is still the one they shut, so this is what stops the next keystroke reopening it.
 * A new `@` starts at another offset, or follows no token at all, which is how typing gets a list back.
 */
let atMute = null;

/**
 * The word a `!` command is completing, or null when the field is not one. A bang draft is the one
 * `sendMessage` runs: a `!` at the very front of a line that holds no newline. The word to complete is
 * the one under the caret, so `cd .agents/fi` completes `.agents/fi` and leaves `cd` alone.
 *
 * A caret inside a word completes that whole word rather than the text before it, the way a terminal
 * does: the match writes over the word instead of leaving its tail behind. The caret's word also decides
 * what the word is — the first one is the program, every later one is a path — so a caret moved back into
 * the program while the draft ends in a path still asks about the program.
 */
function bangTokenAt(area) {
  const value = area.value;
  if (!value.startsWith("!") || value.includes("\n")) return null;
  const caret = area.selectionStart;
  if (caret !== area.selectionEnd) return null;
  // A caret before the `!` is not in the command at all.
  if (caret < 1) return null;
  const inside = caret < value.length && !/\s/.test(value[caret]);
  // A caret standing at a word's start is before that word, not in it.
  if (inside && /\s/.test(value[caret - 1])) return null;
  // The word starts at the `!` at the earliest, so the command's own mark is never part of it.
  let start = caret;
  while (start > 1 && !/\s/.test(value[start - 1])) start -= 1;
  let end = caret;
  while (inside && end < value.length && !/\s/.test(value[end])) end += 1;
  // The folder and the fragment are the text up to the caret, while the word runs on past it: a caret in
  // `!cd .agen|/fi` asks about `.agen`, not about `.agen/`, and a caret in `!cd fold|r` asks about `fold`.
  // The rows are then written over the whole word, so the tail the caret sat in front of is replaced.
  const typed = value.slice(start, caret);
  const cut = typed.lastIndexOf("/");
  return {
    start,
    end,
    dir: cut < 0 ? "" : typed.slice(0, cut + 1),
    frag: cut < 0 ? typed : typed.slice(cut + 1),
    // A row taken into a command is the bare path, where `@` mode writes the `@` back with it.
    bang: true,
  };
}

/**
 * The `@` token the caret sits in, or null. `@` counts only at the start of a word: `foo@bar` is an
 * address rather than a path, and the list has nothing to say about it. A `!` command completes its own
 * word instead, and the two never answer at once because a bang draft is one list or the other.
 */
function atTokenAt(area) {
  const bang = bangTokenAt(area);
  if (bang) return bang;
  const caret = area.selectionStart;
  if (caret !== area.selectionEnd) return null;
  // A caret inside a word is not at the end of the token the list would replace, and taking a row
  // from there would leave the rest of the word behind.
  if (caret < area.value.length && !/\s/.test(area.value[caret])) return null;
  const before = area.value.slice(0, caret);
  const match = /(^|\s)@(\S*)$/.exec(before);
  if (!match) return null;
  const body = match[2];
  const cut = body.lastIndexOf("/");
  return {
    start: caret - body.length - 1,
    end: caret,
    // What the human typed before the last slash, kept as typed so the row inserts that prefix.
    dir: cut < 0 ? "" : body.slice(0, cut + 1),
    frag: cut < 0 ? body : body.slice(cut + 1),
  };
}

/** The list hangs off the field's top edge, the same way the picker does, so it never covers the text. */
function placeAtPick() {
  if (!atInst) return;
  const box = uiRect(atInst.root);
  const width = Math.min(430, uiWidth() - 28);
  atPick.style.width = `${width}px`;
  const left = Math.min(Math.max(14, box.left + 14), uiWidth() - width - 14);
  atPick.style.left = `${left}px`;
  atPick.style.bottom = `${Math.max(14, uiHeight() - box.top + 8)}px`;
}

function closeAtPick() {
  atPick.hidden = true;
  // Whatever is still in flight belongs to a list that is gone.
  atSeq += 1;
  atList.replaceChildren();
  atInst = null;
  atToken = null;
  atRows = [];
  atAt = -1;
}

/** Paint the rows the last listing brought back, plus one muted row when a folder holds nothing. */
function drawAtPick() {
  atList.replaceChildren();
  if (atRows.length === 0) {
    // The same muted row answers an empty folder and a Tab that found nothing to complete: a key that
    // says nothing at all cannot be told from a dead one.
    const none = el("div", "p-empty");
    none.textContent = atToken?.bang ? "no match" : "no files";
    atList.appendChild(none);
    return;
  }
  atRows.forEach((entry, index) => {
    const row = el("button", `p-item${entry.dir ? " dir" : ""}`);
    row.type = "button";
    // The field keeps the keyboard, so a row is never a tab stop and never takes focus.
    row.tabIndex = -1;
    row.title = entry.path || entry.name;
    const name = el("span", "p-name");
    name.textContent = entry.dir ? `${entry.name}/` : entry.name;
    row.append(name);
    // On the press, not the click: taking the row must not first hand the selection to the button,
    // because the caret it replaces the text at is the one the field is holding.
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      takeAtRow(entry);
    });
    row.addEventListener("pointerenter", () => markAt(index));
    atList.appendChild(row);
  });
  markAt(atAt);
}

/** Paint the row the arrows are on without rebuilding the list under the pointer. */
function markAt(at) {
  atAt = at;
  [...atList.children].forEach((row, index) => row.classList.toggle("hl", index === at));
  atList.children[at]?.scrollIntoView({ block: "nearest" });
}

/**
 * The `/browse` query for one token: the folder it names, and, for a `!` command, the tree the command
 * runs in. A command runs where its thread works, so what it can see is listed from there, and `.agents`
 * — the folder the human actually types — is offered rather than kept out of sight the way the picker
 * keeps it out of a plain listing.
 */
function atQuery(inst, tok) {
  const query = new URLSearchParams({ path: tok.dir.replace(/\/+$/, "") });
  if (workspace) query.set("workspace", workspace);
  if (tok.frag) query.set("q", tok.frag);
  if (tok.bang) {
    const card = cardOf(inst);
    if (card) query.set("card", card.id);
    query.set("dots", "1");
  }
  return query;
}

/** The listing for one token. A non-200 shuts the list and leaves what was typed alone. */
async function loadAtPick(tok) {
  const seq = (atSeq += 1);
  try {
    const response = await fetch(`/browse?${atQuery(atInst, tok)}`);
    if (seq !== atSeq) return;
    if (!response.ok) return closeAtPick();
    const data = await response.json();
    if (seq !== atSeq) return;
    atRows = Array.isArray(data.entries) ? data.entries : [];
    atPick.hidden = false;
    drawAtPick();
  } catch {
    if (seq !== atSeq) return;
    closeAtPick();
  }
}

/** Show the list for an `@` token under the field's caret, with nothing armed until the rows land. */
function openAtPick(inst, token) {
  atInst = inst;
  atToken = token;
  // The previous folder's rows go before the fetch, so Enter cannot take one while this listing is
  // still travelling. Nothing is armed until a reply lands, and Enter with no row shuts the list.
  atRows = [];
  atAt = -1;
  atList.replaceChildren();
  atPick.hidden = false;
  placeAtPick();
  void loadAtPick(token);
}

/** A keystroke in the field: the list follows an `@` token, and a dismissed one stays shut. */
function typedInAtPick(inst) {
  const token = atTokenAt(inst.msg);
  if (!token) {
    atMute = null;
    if (atInst === inst) closeAtPick();
    return;
  }
  // A `!` command is a terminal: typing one shows nothing, and Tab is the only key that asks for a
  // suggestion, so a list that is up goes as soon as the word it was asked about changes.
  if (token.bang) {
    atMute = null;
    // A keystroke answers on its own, and a Tab still asking about the word it left owns nothing:
    // without this a late reply writes an older match over the characters typed since.
    atSeq += 1;
    if (atInst === inst) closeAtPick();
    return;
  }
  if (atMute && atMute.inst === inst && atMute.start === token.start) return;
  atMute = null;
  openAtPick(inst, token);
}

/**
 * The rows a `!` command completes the word under its caret with. The first word of a command is the
 * program it runs, which the shell looks for on its search path as well as in the tree the command
 * stands in, so a script sitting in that tree is offered beside `ls`. Every later word is a path in
 * that tree, listed the way the picker lists them.
 *
 * A name is offered only when it starts with the fragment the human typed, because Tab writes over the
 * word that asked for it: a match that merely contains the fragment would replace text it never matched.
 */
async function bangRowsFor(inst, tok) {
  const frag = tok.frag.toLowerCase();
  // A command's program is its first word, and a word with a folder in front of it names a path instead.
  const first = !tok.dir && /^\s*$/.test(inst.msg.value.slice(1, tok.start));
  const asked = [fetch(`/browse?${atQuery(inst, tok)}`)];
  if (first) asked.push(fetch(`/programs?${new URLSearchParams({ prefix: tok.frag })}`));
  const replies = await Promise.all(asked);
  const paths = replies[0].ok ? await replies[0].json() : {};
  const programs = replies[1]?.ok ? await replies[1].json() : {};
  const starts = (name) => !frag || String(name).toLowerCase().startsWith(frag);
  const rows = (Array.isArray(paths.entries) ? paths.entries : []).filter((entry) => starts(entry.name));
  // A folder and a program of the same name are one candidate, and the folder is the one kept: it is
  // what a second Tab walks into.
  const named = new Set(rows.map((entry) => entry.name));
  for (const name of Array.isArray(programs.programs) ? programs.programs : []) {
    if (named.has(name) || !starts(name)) continue;
    named.add(name);
    rows.push({ name, path: name, dir: false, program: true });
  }
  return rows;
}

/**
 * The answer Tab asked for: one name is written into the word and nothing is drawn, several are listed
 * above the field with no row armed, and none says so in the box, because a suggestion that never came
 * and one that came back empty must not look alike.
 */
async function askBang(inst, token) {
  const seq = (atSeq += 1);
  let rows = [];
  try {
    rows = await bangRowsFor(inst, token);
  } catch {
    // A lookup that failed answers with the same empty list as one that matched nothing: the word stays
    // as the human typed it and the box says there was nothing.
  }
  // A keystroke, a fill or a closed list since the question was asked owns the field now.
  if (seq !== atSeq) return;
  const now = atTokenAt(inst.msg);
  if (!now || !now.bang || now.start !== token.start) return;
  atInst = inst;
  atToken = token;
  // One match is written into the word, so the caret lands where a terminal would leave it.
  if (rows.length === 1) {
    takeAtRow(rows[0]);
    return;
  }
  // No row is armed, so Tab and Enter here can only shut the box: the line keeps what was typed.
  atAt = -1;
  atRows = rows;
  placeAtPick();
  atPick.hidden = false;
  drawAtPick();
}

/**
 * Tab in a `!` command, the way a terminal answers it. True means the keystroke was a command's, so the
 * field keeps it and no Tab character goes into the text.
 */
function tabInBang(inst, event) {
  if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
  const token = atTokenAt(inst.msg);
  if (!token || !token.bang) return false;
  event.preventDefault();
  event.stopPropagation();
  void askBang(inst, token);
  return true;
}

/**
 * Take one row into the text: a folder opens in the list, a file is named and the list closes. The
 * text is the path as the human typed it — the directory prefix plus the name — because that is
 * what the agent's own tools read from the workspace root.
 */
function takeAtRow(entry) {
  if (!atInst || !atToken) return;
  const inst = atInst;
  // The caret is the authority: a click in the text since the last keystroke moves it without a
  // keystroke, and a path written at a stale offset lands in the wrong place.
  const token = atTokenAt(inst.msg);
  if (!token || token.start !== atToken.start) return closeAtPick();
  // `@` mode writes the `@` back, because the agent reads the path from it; a command takes the bare
  // word the shell reads. A folder keeps its slash, so the next Tab descends into it.
  const lead = token.bang ? "" : "@";
  if (entry.dir) {
    inst.msg.setRangeText(`${lead}${token.dir}${entry.name}/`, token.start, token.end, "end");
    // A completed path can wrap where the words did not, so the box is measured for it as it is for a key.
    growComposer(inst);
    inst.msg.focus();
    // Drilling in is what the token now says, so the list follows the text it just wrote. A `!` command
    // walks into the folder on its next Tab instead, the way a terminal does, so its list stays shut.
    const drilled = atTokenAt(inst.msg);
    if (drilled && !drilled.bang) openAtPick(inst, drilled);
    else closeAtPick();
    return;
  }
  // A command's word can end before the line does, and the space that ends a completed word would then
  // double the one already standing there.
  const gap = token.bang && /\s/.test(inst.msg.value[token.end] ?? "") ? "" : " ";
  inst.msg.setRangeText(`${lead}${token.dir}${entry.name}${gap}`, token.start, token.end, "end");
  growComposer(inst);
  inst.msg.focus();
  // The space ends the token, so the next `@` is a new one and nothing reopens the list by itself.
  closeAtPick();
}

/**
 * The keys the open list owns. True means it took the keystroke, so the field does not send with it
 * and does not give the keyboard back.
 */
function atPickKey(inst, event) {
  if (atPick.hidden || atInst !== inst || !atToken) return false;
  const key = event.key;
  if (key === "ArrowDown" || key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    if (atRows.length === 0) return true;
    const step = key === "ArrowDown" ? 1 : -1;
    const next = atAt < 0 ? (step > 0 ? 0 : atRows.length - 1) : (atAt + step + atRows.length) % atRows.length;
    markAt(next);
    return true;
  }
  if (key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    // The text stays as it is and the field keeps the keyboard: shutting a list is not leaving it.
    atMute = { inst, start: atToken.start };
    closeAtPick();
    return true;
  }
  if (key !== "Enter" && key !== "Tab") return false;
  // In a `!` command Enter is the run key. A list with no row on the arrows shuts and lets the line go to
  // the shell as typed, because a row nobody chose must never rewrite a command; the next keystroke asks
  // for the list again. Tab still takes the first row, which is how a suggestion is taken without arrows.
  if (key === "Enter" && atToken.bang && atAt < 0) {
    closeAtPick();
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  const taken = atRows[atAt < 0 ? 0 : atAt];
  if (taken) {
    takeAtRow(taken);
    return true;
  }
  // Nothing to take: the key shuts the list rather than sending a message that names no file.
  atMute = { inst, start: atToken.start };
  closeAtPick();
  return true;
}

window.addEventListener("resize", () => {
  if (!atPick.hidden) placeAtPick();
});

// ---------- the `/` menu in a field ------------------------------------------
// A `/` at the front of a draft asks pi what it can run in this thread. The list is grouped by where
// each command comes from, narrowed by name and by what each one does, and a row only puts the command
// on the message as a chip: nothing is sent by picking, the field is left for the words, and several
// commands ride one turn because each one is a name the daemon resolves as it runs them.
const cmdPick = document.getElementById("cmdPick");
const cmdSearch = document.getElementById("cmdSearch");
const cmdList = document.getElementById("cmdList");
/** The field the menu is serving. One element serves every field, the way the `@` list does. */
let cmdInst = null;
/** Every listing bumps this, so a slow reply cannot land on top of a newer one. */
let cmdSeq = 0;
/**
 * How many commands one message carries. Every command is an instruction of its own, so a turn stacked
 * with them is a turn the agent reads less of; five is where the list stops and the hint says why.
 */
const CMD_CHIP_LIMIT = 5;
/** One heading per source, in the order the list reads: what the board's extensions add first. */
const CMD_GROUPS = [
  ["studio", "Studio"],
  ["agy", "agy commands"],
  ["extension", "commands from extensions"],
  ["prompt", "prompt templates"],
  ["skill", "skills"],
];

/**
 * The text after the slash, or null once the draft is no longer one command being named: a space ends
 * the name, so the arguments typed after a pick leave the list shut.
 */
function cmdQuery(inst) {
  if (inst.dictated) return null;
  const value = inst.msg.value;
  if (!value.startsWith("/") || /\s/.test(value)) return null;
  return value.slice(1);
}

/**
 * The command name a row shows and a chip carries. A skill is named `skill:name` on the way to the daemon
 * and shown as `name`, because the heading above it already says it comes from a skill.
 */
function shownCommand(name) {
  return String(name ?? "").replace(/^skill:/, "");
}

/** What narrows the list: what the human is typing into the search field, or the `/` draft itself. */
function cmdFilter(inst) {
  if (document.activeElement === cmdSearch) return cmdSearch.value;
  const typed = cmdQuery(inst);
  return typed === null ? cmdSearch.value : typed;
}

/**
 * One command: the name pi knows it by, and under it the line that says what it does. The name is what
 * the row writes, so a skill's `skill:` prefix stays off the screen and on the way out.
 */
function cmdRow(one) {
  const row = el("button", "pick-row");
  row.type = "button";
  // The field keeps the keyboard so arguments can be typed straight after the pick: a row is never a
  // tab stop and never takes the focus, the same as a row of the `@` list.
  row.tabIndex = -1;
  row.title = one.description ? `${one.name} — ${one.description}` : one.name;
  const name = el("span", "pick-name");
  name.textContent = one.source === "studio" ? `/${one.name}` : shownCommand(one.name);
  row.appendChild(name);
  if (one.description) {
    const said = el("span", "pick-meta");
    said.textContent = one.description;
    row.appendChild(said);
  }
  // On the press, not the click, for the reason the `@` rows do it: taking a row must not first hand
  // the selection to the button, because the row writes into the field the caret is already in.
  row.addEventListener("mousedown", (event) => {
    event.preventDefault();
    takeCmdRow(one);
  });
  return row;
}

/** Paint the rows for the filter: a heading per source, its commands under it, and why when empty. */
function drawCmds(inst) {
  const needle = cmdFilter(inst).trim().toLowerCase();
  const matches = inst.cmds.filter((one) => !needle || `${one.name} ${one.description ?? ""}`.toLowerCase().includes(needle));
  // The search field shows the filter the draft is applying, so the panel says what narrowed it. What
  // the human types there themselves is never written over.
  const typed = cmdQuery(inst);
  if (typed !== null && document.activeElement !== cmdSearch) cmdSearch.value = typed;
  const rows = [];
  inst.cmdRows = [];
  inst.cmdEls = [];
  for (const [source, heading] of CMD_GROUPS) {
    const group = matches.filter((one) => one.source === source);
    if (!group.length) continue;
    rows.push(pickHead(heading));
    for (const one of group) {
      const row = cmdRow(one);
      rows.push(row);
      inst.cmdRows.push(one);
      inst.cmdEls.push(row);
    }
  }
  // A list with nothing in it says why it is empty: a list that could not be read offers the one thing
  // to do about it, and a filter that matched nothing says so rather than looking like a dead panel.
  if (inst.cmdTrouble) {
    rows.push(pickNote(`${harnessLabel(answeringRuntime(inst)?.harness ?? "pi")} would not list its commands: ${inst.cmdTrouble}`));
    const again = pickRow("try again", "", false, () => void loadCmds(inst, true));
    again.tabIndex = -1;
    again.title = "read the thread's command list again";
    rows.push(again);
  } else if (!matches.length) {
    rows.push(pickNote("no command matches"));
  }
  cmdList.replaceChildren(...rows);
  markCmd(inst, -1);
  // The panel is anchored on its own height, which the rows have just changed.
  if (cmdInst === inst) placeCmdPick(inst);
}

/** Paint the row the arrows are on, without rebuilding the list under the pointer. */
function markCmd(inst, at) {
  inst.cmdAt = at;
  for (const [index, row] of inst.cmdEls.entries()) row.classList.toggle("hl", index === at);
  inst.cmdEls[at]?.scrollIntoView({ block: "nearest" });
}

/** The panel hangs over the field it serves, the same way the model picker hangs off its chip. */
function placeCmdPick(inst = cmdInst) {
  if (!inst) return;
  const box = uiRect(inst.root);
  const width = cmdPick.offsetWidth;
  const height = cmdPick.offsetHeight;
  cmdPick.style.left = `${Math.max(10, Math.min(uiWidth() - width - 10, box.left + 12))}px`;
  // Above the field unless that would push it off the top, where it goes below instead.
  const above = box.top - height - 8;
  const top = above >= 10 ? above : Math.min(uiHeight() - height - 10, box.bottom + 8);
  cmdPick.style.top = `${Math.max(10, top)}px`;
}

function closeCmdPick() {
  const inst = cmdInst;
  cmdPick.hidden = true;
  // Whatever is still in flight belongs to a list that is gone.
  cmdSeq += 1;
  cmdList.replaceChildren();
  cmdSearch.value = "";
  cmdInst = null;
  if (!inst) return;
  inst.cmds = [];
  inst.cmdTrouble = "";
  inst.cmdRows = [];
  inst.cmdEls = [];
  inst.cmdAt = -1;
}

/**
 * Ask the daemon what this thread can run. `fresh` is the retry row's ask: it makes pi read its list
 * again rather than hand back the one it already had.
 */
async function loadCmds(inst, fresh) {
  const seq = (cmdSeq += 1);
  const query = new URLSearchParams();
  if (workspace) query.set("workspace", workspace);
  if (cardOf(inst)) query.set("cardId", cardOf(inst).id);
  if (fresh) query.set("fresh", "1");
  try {
    const response = await fetch(`/commands?${query}`);
    if (seq !== cmdSeq) return;
    const data = response.ok ? await response.json().catch(() => null) : null;
    if (seq !== cmdSeq) return;
    inst.cmds = Array.isArray(data?.commands) ? data.commands : [];
    // A refusal is a reason to say rather than a list to swallow: the panel carries it over the retry.
    inst.cmdTrouble = String(data?.trouble ?? "") || (response.ok ? "" : response.statusText);
  } catch {
    if (seq !== cmdSeq) return;
    inst.cmds = [];
    inst.cmdTrouble = "the board server did not answer";
  }
  if (cmdInst === inst) drawCmds(inst);
}

/**
 * Show the menu for one field. The chip hands the keyboard to the search field, because a press there
 * is browsing; a `/` typed into the draft keeps the caret in the field, because the draft is the filter.
 */
function openCmdPick(inst, fromChip) {
  // A command runs in a thread, and a board with no thread card has none to run it in.
  if (!answeringRuntime(inst) || (fromChip && !allowsCommandChips(inst))) return;
  cmdInst = inst;
  inst.cmds = [];
  inst.cmdTrouble = "";
  inst.cmdRows = [];
  inst.cmdEls = [];
  inst.cmdAt = -1;
  cmdSearch.value = "";
  cmdList.replaceChildren();
  cmdPick.hidden = false;
  placeCmdPick(inst);
  if (fromChip) cmdSearch.focus();
  void loadCmds(inst, false);
}

/**
 * Take a picked row: it becomes a chip above the field rather than words in it, so the composer stays the
 * human's to write in and one message can carry several commands.
 */
function takeCmdRow(one) {
  const inst = cmdInst;
  if (!inst) return;
  if (!allowsCommandChips(inst)) {
    if (cmdQuery(inst) === null) return;
    inst.msg.value = `/${one.name} `;
    inst.cmdMute = false;
    closeCmdPick();
    growComposer(inst);
    inst.msg.focus();
    return;
  }
  if (one.source === "studio" && one.name === "reload") {
    if (inst.send.disabled || dictation.owns(inst)) return;
    if (cmdQuery(inst) !== null) {
      inst.msg.value = "/reload";
      growComposer(inst);
    }
    closeCmdPick();
    inst.msg.focus();
    void runSlash(inst, "/reload");
    return;
  }
  // A draft that is nothing but the command being named is the menu's own filter, and the pick has spent
  // it: left in the field, a send would run that `/name` by itself and the chips would go with nothing.
  if (cmdQuery(inst) !== null) {
    inst.msg.value = "";
    growComposer(inst);
  }
  // The draft that muted the menu is spent, so the next slash opens it again.
  inst.cmdMute = false;
  addCmdChip(inst, one.name);
  closeCmdPick();
  inst.msg.focus();
}

/**
 * One command on the message, drawn the way a card reference is: the row's own chip, with the `/` that says
 * what it is and the short name the menu shows, since a skill is `skill:name` only on the way to the daemon.
 */
function cmdChip(inst, name) {
  const chip = el("div", "ref");
  chip.title = `this message runs ${name}`;
  const said = el("span");
  said.textContent = `/${shownCommand(name)}`;
  const drop = el("button");
  drop.type = "button";
  drop.textContent = "×";
  drop.title = "drop this command";
  drop.addEventListener("click", () => {
    inst.commands = inst.commands.filter((one) => one !== name);
    paintRefs(inst);
    inst.msg.focus();
  });
  chip.append(said, drop);
  return chip;
}

/**
 * Put one command on the message being written. A command already there is there once, and the sixth one
 * is refused out loud rather than swallowed, because a pick that does nothing reads as a broken row.
 */
function addCmdChip(inst, name) {
  if (inst.commands.includes(name)) return;
  if (inst.commands.length >= CMD_CHIP_LIMIT) {
    hintLine(`only ${CMD_CHIP_LIMIT} commands ride one message`, true, inst);
    return;
  }
  inst.commands.push(name);
  paintRefs(inst);
}

/**
 * A keystroke in the field: a `/` draft opens the menu and narrows it as it is typed, and a draft that
 * is no longer one command name shuts it.
 */
function typedInCmdPick(inst) {
  if (cmdQuery(inst) === null) {
    // The slash is gone, or the arguments have started: either way this draft no longer names a
    // command, so the next slash is a new opening.
    inst.cmdMute = false;
    if (cmdInst === inst) closeCmdPick();
    return;
  }
  // A menu the human shut with Escape stays shut while the draft they shut it on stands, the way a
  // dismissed `@` list does.
  if (inst.cmdMute) return;
  if (cmdInst !== inst) {
    openCmdPick(inst, false);
    return;
  }
  drawCmds(inst);
}

/**
 * The keys the open menu owns, whether the caret is in the field or in the search box. True means it
 * took the keystroke, so the field does not send with it and does not give the keyboard back.
 */
function cmdPickKey(inst, event) {
  if (cmdPick.hidden || cmdInst !== inst) return false;
  const key = event.key;
  if (key === "ArrowDown" || key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    if (inst.cmdRows.length === 0) return true;
    const step = key === "ArrowDown" ? 1 : -1;
    const next = inst.cmdAt < 0 ? (step > 0 ? 0 : inst.cmdRows.length - 1) : (inst.cmdAt + step + inst.cmdRows.length) % inst.cmdRows.length;
    markCmd(inst, next);
    return true;
  }
  if (key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    // The draft stays exactly as it is: Escape shuts the list, and the keyboard goes back to the field
    // the menu was opened for, so the arguments can be typed.
    inst.cmdMute = true;
    closeCmdPick();
    inst.msg.focus();
    return true;
  }
  if (key !== "Enter") return false;
  event.preventDefault();
  event.stopPropagation();
  // Reload runs immediately, so never take it as the default row for a partial or empty query.
  const taken = inst.cmdAt >= 0 ? inst.cmdRows[inst.cmdAt] : inst.cmdRows.find((one) => one.source !== "studio");
  // Nothing to take shuts the list rather than sending a line that names no command: the draft stays,
  // and the next press sends it.
  if (taken) takeCmdRow(taken);
  else closeCmdPick();
  return true;
}

cmdSearch.addEventListener("keydown", (event) => {
  if (cmdInst && cmdPickKey(cmdInst, event)) return;
  // A search field is not a form: Enter belongs to the list above and Tab to the field below.
  if (event.key === "Enter") event.preventDefault();
});
cmdSearch.addEventListener("input", () => {
  if (cmdInst) drawCmds(cmdInst);
});
window.addEventListener("resize", () => {
  if (!cmdPick.hidden) placeCmdPick();
});

// ---------- sending ------------------------------------------------------
/**
 * Paths travel as text, which the agent's own file tools read directly. A path picked with the files
 * button and one a dropped file was copied to are the same thing here.
 */
function pickedPathsText(inst) {
  const lines = [...inst.picked].map(([path, meta]) => `${path}${meta.dir ? "/" : ""}`);
  return `Files and folders:\n${lines.join("\n")}`;
}

/** An image with no words sends this one line, because a message is read as words before the picture is seen. */
const IMAGE_ONLY_TEXT = "(image attached)";

/**
 * The body a message sends. The daemon refuses a body over about a megabyte as no body at all, so the
 * pictures step down in size and quality until the message fits. Null means it cannot be made to fit, and
 * then nothing is sent: a message that went without its pictures would say something else.
 */
async function messageBody(fields, images) {
  const shape = (pictures) =>
    JSON.stringify({
      ...fields,
      // The thumbnail rides beside the picture, so the history draws what was sent without the full base64.
      images: pictures.map((image) => ({ data: image.data, mimeType: image.mimeType, thumb: image.thumb })),
    });
  // Words alone have no picture to make smaller, so a body they overflow stays the daemon's to refuse.
  if (images.length === 0) return shape(images);
  let body = shape(images);
  for (const [edge, quality] of SEND_IMAGE_STEPS) {
    if (bodyBytes(body) <= SEND_BODY_BUDGET) return body;
    body = shape(await Promise.all(images.map((image) => reencodeImage(image, edge, quality))));
  }
  return bodyBytes(body) <= SEND_BODY_BUDGET ? body : null;
}

async function sendMessage(inst = activeComposer) {
  if (!inst || inst.send.disabled || dictation.owns(inst)) return;
  // Enter fires again while the first send is in flight; a second body would carry a new id,
  // slip past the server's duplicate guard and deliver the message twice. A paste or a drop is read after
  // the event that made it, so the button is claimed before that wait too: a message sent one instant after
  // one goes with its picture or its file, and a second Enter during the wait sends nothing twice.
  inst.send.disabled = true;
  try {
    if (inst.pending.length) await Promise.allSettled([...inst.pending]);
    const draft = inst.msg.value;
    const typed = draft.trim();
    const sentCmds = allowsCommandChips(inst) ? [...inst.commands] : [];
    if (!typed && inst.images.length === 0 && inst.picked.size === 0 && sentCmds.length === 0) return;
    // A `!` at the very front of a one-line draft is the shell, the way it is in a console pi. A draft with a
    // newline in it is prose that happens to start with `!` — nobody types a two-line command — and stays a
    // message, and a space before the `!` is a message too, so "!important" in a sentence is never run.
    if (!inst.dictated && draft.startsWith("!") && !draft.includes("\n")) return await runCommand(inst, draft, draft.slice(1).trim());
    // A one-line slash command needs an answering thread; on the board bar it stays a message.
    if (!inst.dictated && answeringRuntime(inst) && draft.startsWith("/") && !draft.includes("\n")) return await runSlash(inst, draft);
    const text = inst.picked.size === 0 ? typed : `${typed}${typed ? "\n\n" : ""}${pickedPathsText(inst)}`;
    // What this message carries, so a pick or a keystroke made while it travels is still there.
    const sentPaths = [...inst.picked.keys()];
    const sentImages = [...inst.images];
    const sentNamed = [...inst.named];
    // A picture on its own is a message. A message is read as words, so an empty draft with images on it
    // goes as the one line that names them, and the agent finds the picture beside it.
    const words = text || (sentImages.length ? IMAGE_ONLY_TEXT : "");
    // A fork is the human's choice for this one send, and is asked on behalf of a card the message names:
    // it is answered in a card the board has not drawn yet, so the caret follows the new card when it arrives.
    const runtime = answeringRuntime(inst);
    const sentFork = inst.forkNext && runtime?.capabilities?.duplicate !== false ? forkTarget(inst) : null;
    const card = cardOf(inst);
    const wasRunning = !sentFork && (runtime ? (runtime.running ?? runtime.status === "sent") : metaRunning === true);
    const wasCompacting = !sentFork && Boolean(inst.compacting);
    // The daemon refuses a body over about a megabyte as no body at all, so the pictures are stepped down
    // until the message fits. One that cannot be made to fit stays in the field, where the human still has
    // it: a message that went without its pictures would say something else.
    const body = await messageBody(
      {
        // Both attempts carry the same id, so a retry after a reset cannot deliver twice.
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        // A fork is asked about the card it is forked from; anything else answers the field's own thread.
        cardId: sentFork ? sentFork.id : card?.id,
        // The cards the message names travel beside the one it answers, so the agent is told about each.
        refs: sentFork ? sentNamed.filter((id) => id !== sentFork.id) : sentNamed,
        // The commands the message carries, as the names `GET /commands` gave. Nothing typed by hand
        // reaches this: a `/name args` draft is a command the daemon runs by itself, arguments and all.
        commands: sentCmds.length ? sentCmds : undefined,
        fork: Boolean(sentFork) || undefined,
        text: words,
        mode: "queue",
      },
      sentImages,
    );
    if (!body) {
      hintLine("images too large to send — remove one", true, inst);
      return;
    }
    let response;
    // A socket the browser thought was alive can be closed under it, which loses the
    // request silently. One retry turns that into a delivered message.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetch(`/message?${auth}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        break;
      } catch (error) {
        if (attempt === 1 || !(error instanceof TypeError)) throw error;
      }
    }
    await checkResponse(response);
    const made = await response.json().catch(() => null);
    // Only what was sent leaves the field: a keystroke or a pick made while it travelled stays.
    if (inst.msg.value === draft) {
      inst.msg.value = "";
      growComposer(inst);
    }
    for (const image of sentImages) {
      const at = inst.images.indexOf(image);
      if (at >= 0) inst.images.splice(at, 1);
    }
    drawAttachments(inst);
    for (const path of sentPaths) inst.picked.delete(path);
    drawChips(inst);
    // The cards the message named were for that message, and the thread now holds what they said.
    inst.named = inst.named.filter((id) => !sentNamed.includes(id));
    // The commands it carried went with it, and one picked while it travelled stays.
    inst.commands = inst.commands.filter((name) => !sentCmds.includes(name));
    paintRefs(inst);
    paintReferenceRings();
    // The send button keeps the keyboard inside the field, so a list left open would float over the
    // field the send just emptied until the next keystroke, Enter or blur.
    closeAtPick();
    // A fork is one send's choice, so the next comment goes to the thread of the card again.
    inst.forkNext = false;
    inst.commandOutput.hidden = true;
    if (sentFork && made?.id) {
      // A fork answers in its own card, so the caret follows the answer instead of staying behind.
      focusThread(made.id);
    }
    // With no run in flight the message is being sent, not queued behind one. A compaction in flight
    // in this field queues it the same way, so the line says so rather than claiming it went.
    sayHint(inst, made?.disposition === "queued_next" ? "queued next" : made?.disposition === "steered" ? "steered"
      : wasCompacting ? "queued · waits for the compaction" : wasRunning ? "queued" : "sent");
    // The footer says where the message went when that is not simply this card: a fork is answered in a
    // new card, and a message about another card is worth naming.
    if (sentFork && made?.id) footNote(`a new thread answers ↳ ${cardName(sentFork)}`);
    else if (sentNamed.length === 1) footNote(`asked about ↳ ${cardName(byId.get(sentNamed[0]))}`);
  } catch (error) {
    const gone = error instanceof TypeError; // fetch rejects like this when nothing answers
    sayHint(inst, gone ? "board connection lost — reload the page" : `failed: ${error.message || error}`);
  } finally {
    inst.send.disabled = false;
  }
}

/**
 * The last thing the command said, which is where the reason for an exit code usually is, on one line of
 * the hint.
 */
function lastSaid(output) {
  const lines = String(output ?? "")
    .split("\n")
    .filter((line) => line.trim());
  return (lines[lines.length - 1] ?? "no output").trim().slice(0, 60);
}

/**
 * Names a card the daemon has just written, once the stream has drawn it. A chip is built out of the card the
 * board holds, and `paintRefs` drops an id it cannot find, so naming the id before it arrives would leave the
 * message with nothing to carry.
 */
function nameCardWhenDrawn(inst, id) {
  if (!id) return;
  let tries = 0;
  const wait = () => {
    const entry = byId.get(id);
    if (entry) {
      addReference(inst, entry);
      return;
    }
    if (tries++ < 60) setTimeout(wait, 50);
    else console.error("pi-studio: the card the command wrote never arrived");
  };
  wait();
}

/**
 * A `!command` from the field: the daemon runs it where this thread works and writes what it printed onto the
 * board as a card, and naming that card on the next message is the whole port. A message that names a card has
 * it quoted into the prompt ahead of the human's own words — the prepend a console pi does for its `!` line —
 * so there is no other plumbing and nothing is sent twice.
 *
 * A command is not a message to an agent, so the message queue does not hold it: it runs now, whether
 * or not a run is in flight, and the only thing that waits is this field's own button.
 */
async function runCommand(inst, draft, command) {
  if (!command) {
    hintLine("nothing to run after !", true, inst);
    return;
  }
  const card = cardOf(inst);
  inst.send.disabled = true;
  // A command is handed over and answers later, so the press says it went rather than leaving the field
  // looking frozen. Nothing stands on the line while it runs: anything standing there is room taken for
  // words the human did not ask for.
  hintLine(`running !${command.slice(0, 32)}`, false, inst);
  try {
    const response = await fetch(`/shell?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The card the field belongs to is where the command is run from: its thread's tree, or the board's own
      // folder when the field is the one on a board with no thread card.
      body: JSON.stringify({ command, cardId: card?.id }),
    });
    await checkResponse(response);
    const ran = await response.json();
    // What ran leaves the field the way a sent message does, and only if nothing was typed while it ran. A
    // command that failed keeps its words, because the next thing the human does with it is fix it.
    const failed = ran.timedOut || ran.exitCode !== 0;
    if (!failed && inst.msg.value === draft) {
      inst.msg.value = "";
      growComposer(inst);
    }
    if (failed) {
      const why = ran.timedOut
        ? "stopped at the time limit"
        : ran.exitCode === null || ran.exitCode === undefined
          ? "the command did not start"
          : `exit ${ran.exitCode}`;
      hintLine(`${why} · ${lastSaid(ran.output)}`, true, inst);
      return;
    }
    // The card carries the output on the board, and the chip is what carries it into the next message.
    nameCardWhenDrawn(inst, ran.cardId);
    hintLine(`!${command.slice(0, 32)} · on the board`, false, inst);
  } catch (error) {
    const gone = error instanceof TypeError; // fetch rejects like this when nothing answers
    hintLine(gone ? "board connection lost — reload the page" : `could not run it: ${error.message || error}`, true, inst);
  } finally {
    inst.send.disabled = false;
  }
}

/**
 * A `/command args` from the field: the daemon runs it in the thread behind this card. Picking a row only
 * writes the name, so this is where a command actually runs, and the daemon's own words are what the hint
 * says when it will not. The draft is the human's until it is taken: anything the daemon refuses leaves it
 * where it stands, so the next thing done with it is a fix rather than a retype.
 */
async function runSlash(inst, draft) {
  const runtime = answeringRuntime(inst);
  const threadId = runtime?.thread ?? cardOf(inst)?.id;
  if (!threadId) return;
  // The first word is the command, the rest is its arguments, both as typed. A name that survives the
  // split is what the daemon is asked about; `etc/hosts` from `/etc/hosts is wrong` is one of those, and
  // its refusal is what turns a line written as prose back into a draft.
  const rest = draft.slice(1);
  const cut = rest.search(/\s/);
  const name = (cut < 0 ? rest : rest.slice(0, cut)).trim();
  const args = cut < 0 ? "" : rest.slice(cut + 1).trim();
  if (!name) {
    hintLine("nothing to run after /", true, inst);
    return;
  }
  const reload = name === "reload";
  inst.send.disabled = true;
  if (reload && cmdInst === inst) closeCmdPick();
  hintLine(reload ? "Refreshing Pi…" : `running /${name.slice(0, 32)}`, false, inst);
  try {
    const response = await fetch(`/command?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: threadId, name, args }),
    });
    if (!response.ok) {
      // The daemon answers in plain text: it is the reason, so it is what the hint gives, and the draft
      // stays. A command this thread does not have is a 409, which is where a `/etc/hosts` typed as prose
      // lands, so that one has words of its own for the case of an empty body.
      const said = (await response.text()).trim();
      hintLine(said.slice(0, 80) || (response.status === 409 ? "no such command in this thread" : response.statusText), true, inst);
      return;
    }
    const ran = await response.json();
    // Only what was sent leaves the field, so a keystroke made while it travelled stays.
    if (inst.msg.value === draft) {
      inst.msg.value = "";
      growComposer(inst);
    }
    // The `/` draft is spent with the menu that led to it, so the next slash opens a fresh one.
    inst.cmdMute = false;
    if (ran.usage && runtime?.capabilities?.quota) rememberQuota(formatQuotaSummary(ran.usage) || "No quota reported");
    inst.commandOutput.textContent = typeof ran.text === "string" ? ran.text : "";
    inst.commandOutput.hidden = !inst.commandOutput.textContent;
    if (reload) {
      if (cmdInst === inst) void loadCmds(inst, false);
      hintLine("Slash menu refreshed · Pi will reload on next use", false, inst);
    } else {
      closeCmdPick();
      hintLine(inst.commandOutput.hidden ? `/${name.slice(0, 32)} · ${ran.disposition || "sent"}` : "", false, inst);
    }
  } catch (error) {
    const gone = error instanceof TypeError; // fetch rejects like this when nothing answers
    hintLine(reload ? "Reload failed. Retry /reload." : gone ? "board connection lost — reload the page" : `could not run it: ${error.message || error}`, true, inst);
  } finally {
    inst.send.disabled = false;
  }
}

// ---------- threads -------------------------------------------------------
// A thread is a card with an agent behind it. The server creates it, and it arrives on the
// stream like any other card, so this waits for it rather than assuming it is already here.
// `newThreadBtn` stands with the header menus above: `+` opens the menu, `t` starts a thread here.

function focusThread(id) {
  let tries = 0;
  const wait = () => {
    const entry = byId.get(id);
    if (!entry) {
      // A card that never arrives is a dead board, not a slow one, so it stops asking.
      if (tries++ < 60) setTimeout(wait, 50);
      else console.error("pi-studio: the new thread never arrived");
      return;
    }
    centerOn(entry);
    // A new thread arrives with an empty field at its foot, so the caret goes there and the first
    // message is one keystroke away.
    focusComposer(composerOf(entry));
  };
  wait();
}

/**
 * The one way to start a thread, for the menu's first item and for `t`. The request is in flight
 * while the button is disabled, so a second press in either hand waits rather than creating a card
 * nobody asked for.
 */
async function startThread() {
  if (newThreadBtn.disabled) return;
  newThreadBtn.disabled = true;
  try {
    const response = await fetch(`/thread?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // A new thread is born with the mode the composer is showing. A flow is named only when the human
      // picked one: otherwise the board's own default decides, which is what `/config` is for.
      body: JSON.stringify({ mode: modeNext, ...(modeNext === "boss" && pathNext ? { path: pathNext } : {}) }),
    });
    await checkResponse(response);
    const created = await response.json();
    if (created.threadId) focusThread(created.threadId);
  } catch (error) {
    console.error(`pi-studio: could not start a thread: ${error.message || error}`);
    hintLine(`could not start a thread: ${error.message || error}`, true);
  } finally {
    newThreadBtn.disabled = false;
  }
}

/**
 * A blank note, persisted at once and opened for editing: the human's empty card. The daemon only
 * leaves a note blank for the human's own `/card/note`, so the words stay empty until the editor
 * takes them, and the card is found on the stream the way a thread is, then centred and edited.
 */
async function createEmptyCard() {
  try {
    const response = await fetch(`/card/note?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "" }),
    });
    await checkResponse(response);
    const created = await response.json();
    if (created.cardId) editCardWhenDrawn(created.cardId);
  } catch (error) {
    console.error(`pi-studio: could not create an empty card: ${error.message || error}`);
    hintLine(`could not create an empty card: ${error.message || error}`, true);
  }
}

function editCardWhenDrawn(id) {
  let tries = 0;
  const wait = () => {
    const entry = byId.get(id);
    if (!entry) {
      // A card that never arrives is a dead board, not a slow one, so it stops asking.
      if (tries++ < 60) setTimeout(wait, 50);
      else console.error("pi-studio: the empty card never arrived");
      return;
    }
    centerOn(entry);
    startEditing(entry);
  };
  wait();
}

/**
 * Opens of the `+` menu, counted so a shell run that is still in flight knows whether the menu it was
 * started from is still the menu on screen: closing and reopening the menu is a new interaction, and
 * its completion must neither clear the draft nor shut the menu the human has since opened.
 */
let newMenuGeneration = 0;

/** Whether a finished shell run is still the interaction the human is in: same menu opening, and the
 * field still holds the very draft that was submitted, so nothing newer is erased or shut away. */
function shellRunIsCurrent(generation, draft) {
  return generation === newMenuGeneration && shellInput.value === draft;
}

/** Shut only the `+` menu, leaving a menu the human opened in the meantime — the View menu among
 * them — standing. A run that has wandered off its interaction does not reach here at all. */
function closeNewMenu() {
  if (newMenu.hidden) return;
  const heldFocus = newMenu.contains(document.activeElement);
  newMenu.hidden = true;
  newThreadBtn.setAttribute("aria-expanded", "false");
  shellBox.hidden = true;
  if (heldFocus) newThreadBtn.focus();
}

/**
 * The `+` menu's shell row, run from the board folder: no card is named, so the daemon answers
 * from the board's own folder and the output lands as a card. An explicit run only, by the run
 * press or Enter, and the resulting card is centred the way a thread is found. What finishes is
 * settled against the draft and the menu opening it started from: a draft the human has since
 * rewritten is neither cleared nor shut away with its menu.
 */
async function runShellCommand() {
  const generation = newMenuGeneration;
  const draft = shellInput.value;
  const command = draft.trim();
  if (!command) {
    hintLine("nothing to run", true);
    return;
  }
  if (shellRunBtn.disabled) return;
  shellRunBtn.disabled = true;
  hintLine(`running !${command.slice(0, 32)}`, false);
  try {
    const response = await fetch(`/shell?${auth}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });
    await checkResponse(response);
    const ran = await response.json();
    const failed = ran.timedOut || ran.exitCode !== 0;
    if (failed) {
      const why = ran.timedOut
        ? "stopped at the time limit"
        : ran.exitCode === null || ran.exitCode === undefined
          ? "the command did not start"
          : `exit ${ran.exitCode}`;
      if (shellRunIsCurrent(generation, draft)) closeNewMenu();
      if (ran.cardId) focusCardWhenDrawn(ran.cardId);
      hintLine(`${why} · ${lastSaid(ran.output)}`, true);
      return;
    }
    if (shellRunIsCurrent(generation, draft)) {
      shellInput.value = "";
      closeNewMenu();
    }
    if (ran.cardId) focusCardWhenDrawn(ran.cardId);
    hintLine(`!${command.slice(0, 32)} · on the board`, false);
  } catch (error) {
    const gone = error instanceof TypeError; // fetch rejects like this when nothing answers
    hintLine(gone ? "board connection lost — reload the page" : `could not run it: ${error.message || error}`, true);
  } finally {
    shellRunBtn.disabled = false;
  }
}

function focusCardWhenDrawn(id) {
  let tries = 0;
  const wait = () => {
    const entry = byId.get(id);
    if (!entry) {
      // A card that never arrives is a dead board, not a slow one, so it stops asking.
      if (tries++ < 60) setTimeout(wait, 50);
      else console.error("pi-studio: the command output never arrived");
      return;
    }
    centerOn(entry);
  };
  wait();
}

// The `+` opens the menu; the menu's own items do the work, with the first one the focused default.
document.getElementById("createThreadBtn").addEventListener("click", () => {
  closeHeaderMenus();
  void startThread();
});
document.getElementById("createEmptyCardBtn").addEventListener("click", () => {
  closeHeaderMenus();
  void createEmptyCard();
});
document.getElementById("runCommandBtn").addEventListener("click", () => {
  shellBox.hidden = false;
  // The menu was placed for three rows: revealing the command row grows it downward off the
  // corner button, so it is placed again upward before the input takes the focus.
  placeHeaderMenu(newMenu, newThreadBtn, true);
  shellInput.focus();
});
shellRunBtn.addEventListener("click", () => void runShellCommand());
shellInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    // Candidate selection belongs to the IME, including browsers that report it as key code 229.
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void runShellCommand();
  }
});

/**
 * The sheet that is up, if one is: the activity detail and the clean receipt are dialogs drawn over the
 * board. A key press belongs to the sheet while it is open, and to nothing behind it.
 */
const openSheet = () => document.querySelector(".sheet:not([hidden])");

/**
 * A surface of the files drawer that is reading the keyboard right now. The tree itself is not one: the
 * board stays usable behind it, which is what makes a file droppable on a thread while the drawer is
 * open. A menu and a name being typed are.
 */
const drawerSurface = () =>
  !actMenuEl.hidden ||
  !scMenuEl.hidden ||
  !scDiffEl.hidden ||
  !exEditorEl.hidden ||
  !exConfirmEl.hidden ||
  Boolean(exState.menu) ||
  Boolean(exState.renaming) ||
  Boolean(exState.draft);

/** Every surface that stands over the board right now, named the way the drawer's escape order names them. */
function exOpenSurfaces() {
  const sheet = openSheet();
  return {
    editor: !exEditorEl.hidden,
    confirm: !exConfirmEl.hidden,
    menu: Boolean(exState.menu),
    rename: Boolean(exState.renaming),
    create: Boolean(exState.draft),
    sheet: Boolean(sheet),
    git: gitDrawer.isOpen(),
    kontainer: kontainerDrawer.isOpen(),
    plugin: pluginPanel.isOpen(),
    terminal: terminalDrawer.isOpen(),
    logs: logsDrawer.isOpen(),
    drawer: Boolean(drawerState.open) || dockOpen(),
    card: Boolean(document.querySelector(".card.active")) || selectedIds.size > 0,
  };
}

// The selection is a reading position, so Escape gives it up: the board stops dimming and the wheel
// goes back to moving the board. Everything that stands over the board takes Escape first and stops it
// there, and the order it is read in is the drawer's own list — the editor a file opened in, the
// permanent-delete question, a name or a menu of the files drawer, a sheet, a plugin's panel, the git
// graph, the drawer, and only then the card being read.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  // The `@` list is its own surface and takes Escape first, so shutting it does not also drop
  // the card being read.
  if (!atPick.hidden) return;
  const target = explorerCore.escapeTarget(exOpenSurfaces());
  // The open card is the narrow presentation's reader: with nothing standing over it, Escape goes
  // back to all cards rather than only dropping the reading position. Drawers and sheets stand over
  // the reader and keep their own Escape first.
  if (mobileOn() && mobileId && (target === "" || target === "card")) {
    event.preventDefault();
    event.stopPropagation();
    backMobile();
    return;
  }
  if (!target) return;
  // One press is spent here, once: nothing behind this surface hears it as well.
  event.preventDefault();
  event.stopPropagation();
  if (target === "editor") return exEditEscape();
  if (target === "confirm") return exConfirmNo.click();
  // A menu or a name in the drawer, when the focus has already left the drawer's own handler.
  if (target === "menu") return exCloseMenu();
  if (target === "rename" || target === "create") {
    exState.renaming = "";
    exState.draft = null;
    exPaint();
    return;
  }
  // A click on the sheet's padding leaves the focus on the body, so the sheet's own handler never sees
  // the press: it is closed here, which also keeps it from giving up the card it hides.
  if (target === "sheet") {
    const sheet = openSheet();
    if (sheet === actPanel) closeActPanel();
    else if (sheet === cleanPanel) closeCleanSheet();
    else if (sheet === leftPanel) closeLeftoversSheet();
    else if (sheet === removePanel) closeRemoveSheet();
    return;
  }
  // The drawer covers the board, so Escape rolls it up before it lets go of the card being read. A press
  // inside its page never reaches this handler, and comes back as the page's own `close` message.
  if (target === "plugin") return pluginPanel.close();
  if (target === "git") return gitDrawer.close();
  if (target === "kontainer") return kontainerDrawer.handleEscape();
  if (target === "terminal") return terminalDrawer.close();
  if (target === "logs") return logsDrawer.close();
  // The files drawer is an overlay of the left column, so Escape rolls it up before it lets go of the
  // card the board is reading.
  if (target === "drawer") return closeDrawers();
  // The selection is a reading position and a set of cards to move, so Escape gives up both.
  selectCard(null);
  clearSelection();
});

// `r` names the card you last clicked in the field you were writing in, `p` pins it and `q` closes it. A
// card of another thread, or one no thread answers for, is named in the same field: the field the
// keyboard was last in. A field keeps its own keys, so a message being typed is never cut short.
document.addEventListener("keydown", (event) => {
  const key = event.key.toLowerCase();
  if ((key !== "r" && key !== "q" && key !== "p") || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  // The map of the keys is a thing to read, not to press through: while either header panel is up, the
  // letters below wait.
  if (panelUp() || drawerSurface()) return;
  // The panel covers the board, so its closing key wins over the card it hides. The other sheet has no
  // closing key of its own, so every board key waits behind it.
  const sheet = openSheet();
  if (sheet) {
    if (key === "q" && sheet === actPanel) {
      event.preventDefault();
      closeActPanel();
    }
    return;
  }
  // The `@` list is its own surface: a board key behind it would act on what is out of reach.
  if (!atPick.hidden) return;
  const active = document.querySelector(".card.active");
  const record = active ? byId.get(active.dataset.id) : null;
  if (!record) return;
  if (key === "q") {
    // The × is hidden on an open question, so the key does not go where the button cannot:
    // closing one would leave the agent waiting with nothing left to answer.
    if (questionWants(record.data)) return;
    event.preventDefault();
    closeCard(record);
    return;
  }
  event.preventDefault();
  if (key === "p") {
    // A pin is the human's alone, and a thread cannot close a pinned card: the same press takes it off.
    togglePin(record);
    return;
  }
  replyToCard(record);
});

// `delete` triggers deleting the card being read, and only that card: it opens the same sheet the
// trash on its head opens, which previews what the removal would take and offers the remove press —
// so the key itself never destroys anything. A card with no trash, a note or a question, has nothing
// behind it to remove, so it has no delete either, the way the × does not go where its button cannot.
// The guards are the ones `r`, `p` and `q` keep: a field, a panel, a sheet or a drawer surface keeps
// its own keys, and the key is the forward-delete one alone, never backspace.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Delete" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (panelUp() || drawerSurface()) return;
  if (openSheet() || !atPick.hidden) return;
  const active = document.querySelector(".card.active");
  const record = active ? byId.get(active.dataset.id) : null;
  if (!record) return;
  const trash = record.card.querySelector(".trash");
  if (!trash) return;
  event.preventDefault();
  void openRemoveSheet(record, trash);
});

// `ctrl+z` is the undo a close needs: the daemon holds the last cards a close removed, so one key puts
// back the one that went by mistake. A field keeps its own undo, so half-typed text is never replaced,
// and neither is the file drawer's: with the tree holding the focus, an undo belongs to the files the
// human is moving, not to the card behind them.
document.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "z" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (typingSomewhere() || panelUp() || !atPick.hidden || openSheet() || drawerSurface()) return;
  if (exTreeEl.contains(document.activeElement)) return;
  event.preventDefault();
  undoClose();
});

// `ctrl+m` walks the modes in order, one press per step, and wraps from discuss back to agent. It is the
// picker's list without the picking: a field keeps its own keys, so half-typed text is never cycled away.
document.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "m" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (typingSomewhere() || panelUp() || !atPick.hidden || openSheet() || drawerSurface()) return;
  event.preventDefault();
  void cycleMode();
});

// A question holds its clock only while the human is touching that card: a press anywhere on it — the
// whole card selects, so a press that only picks it up counts — a key typed into its own box, or a key
// or a click the card itself acts on, which the board's own handlers spend. A press or a key that lands
// elsewhere on the board touches no ask, so a card that merely appeared on a visible tab keeps counting
// down and expires.

/** The open question a node belongs to, when the node sits inside a card that still counts down. */
function touchedQuestion(node) {
  const card = node instanceof Element ? node.closest(".card") : null;
  const record = card ? byId.get(card.dataset.id) : null;
  return record && questionWants(record.data) ? record : null;
}

document.addEventListener(
  "pointerdown",
  (event) => {
    // The primary button only: a middle press pans the board, and panning across a card touches nothing.
    if (event.button !== 0) return;
    const record = touchedQuestion(event.target);
    if (record) pauseQuestion(record);
  },
  true,
);

document.addEventListener(
  "keydown",
  (event) => {
    // A key typed into a field belongs to the card that holds the field. Read before the modifiers go
    // by, because a paste into the card's box is the human typing there like any other key.
    const typed = event.target instanceof Element ? event.target.closest("input, textarea") : null;
    if (!typed) return;
    const held = touchedQuestion(typed);
    if (held) pauseQuestion(held);
  },
  true,
);

// The open question is answered from the keyboard without a mouse, and the ring on the choice says
// where enter and space will land. Up and down walk the choices, space picks one, enter sends, and
// left and right move between the questions of a card that asks several.
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  // A tab row, a picker or a list takes its own arrows first, and has already said so.
  if (event.defaultPrevented) return;
  const record = openQuestion();
  if (!record) return;
  const key = event.key;
  if (key === "ArrowDown" || key === "ArrowUp") {
    if (!questionOptions(record).length) return;
    event.preventDefault();
    stepChoice(record, key === "ArrowDown" ? 1 : -1);
    return;
  }
  if (key === "ArrowLeft" || key === "ArrowRight") {
    if (!stepQuestionTab(record, key === "ArrowRight" ? 1 : -1)) return;
    event.preventDefault();
    return;
  }
  // A button, a field or a link that holds the focus keeps its own enter and its own space, because the
  // browser would press the button, type the space or follow the link.
  const held = document.activeElement;
  if (held && held.closest("button, input, textarea, a")) return;
  if (key === "Enter") {
    if (sendFocusedQuestion(record)) event.preventDefault();
    return;
  }
  if (key === " " || key === "Spacebar") {
    // Space picks the ringed choice, so the same key ticks a box and unticks it.
    if (pickChoice(record)) event.preventDefault();
  }
});

// `1`–`4` jump the ring to that choice of the question the agent is waiting on, so a decision needs no
// mouse and no walking down a list; enter then sends the pick. Four is every choice a question may carry.
// A card of tabs jumps inside the tab the human is reading, not the first one of five.
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-4]$/.test(event.key)) return;
  if (typingSomewhere()) return;
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  const record = openQuestion();
  if (!record) return;
  const options = questionOptions(record);
  if (!options[Number(event.key) - 1]) return;
  event.preventDefault();
  pauseQuestion(record);
  markChoice(record, Number(event.key) - 1);
});

// The board is drivable without a mouse: `0` is real size and `n` is what is next.
// A field the user is typing in keeps its plain letters.
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  // A surface of the files drawer and the `@` list are their own: a board letter would move what is
  // out of reach.
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  if (event.key.toLowerCase() === "m") {
    if (event.shiftKey || event.repeat || event.isComposing || event.keyCode === 229 || event.defaultPrevented || mobileOn()) return;
    if (document.activeElement?.closest("select, [contenteditable], [role='textbox']") || !cmdPick.hidden || !runtimePick.hidden || !pePanel.hidden || !trPanel.hidden) return;
    const active = world.querySelector(".card.active");
    const inst = active ? byId.get(active.dataset.id)?.composer : null;
    if (inst && !active.classList.contains("mini") && isVisible(active) && dictation.pressKey(inst, event.code || "m")) event.preventDefault();
    return;
  }
  // `f`, `a` and `d` are the drawers, and `shift+f` is the fit they took `f` from. One list decides,
  // so a letter the drawer owns never also moves the board.
  const letter = explorerCore.boardLetter(event.key, { shift: event.shiftKey });
  if (letter) {
    event.preventDefault();
    if (letter === "fit") fitAll();
    else toggleDrawer(letter);
    return;
  }
  // A plugin's own letter opens its panel, in the drawers or the toolbox as its registration says. It is
  // a toggle the way the drawers' letters are: a second press rolls the same panel down again, and a
  // press for another panel's letter brings that one up instead.
  if (!event.shiftKey) {
    const hit = pluginShortcuts.get(event.key.toLowerCase());
    if (hit) {
      event.preventDefault();
      if (hit.drawer) pluginDrawer.toggle(hit.panel);
      else pluginPanel.toggle(hit.panel);
      return;
    }
  }
  if (event.shiftKey) return;
  if (event.key === "0") {
    event.preventDefault();
    resetZoom();
  } else if (event.key === "n") {
    event.preventDefault();
    jumpToFresh();
  } else if (event.key === "o") {
    event.preventDefault();
    flipOrder();
  } else if (event.key === "t") {
    // `t` is the keyboard's `+`. A selected card is a reading position and keeps the letters, and a
    // board with one session behind it has no threads for the key to start.
    if (!document.body.classList.contains("threads") || document.querySelector(".card.active")) return;
    event.preventDefault();
    void startThread();
  }
});

// The matching release finishes the original hold even if a field now owns the keyboard.
addEventListener("keyup", (event) => {
  if (dictation.releaseKey(event.code || event.key.toLowerCase())) event.preventDefault();
}, true);

// `g` rolls the git graph down over the board, and the drawer's own handler rolls it up: this one only
// opens. It waits for the panels and the drawers' own surfaces the way the letters above do, because a
// graph over the board would hide what they are showing, and for a field, because `g` is a letter like
// any other. The two cover the same board, so a left drawer rolls up as the graph comes down.
document.addEventListener("keydown", (event) => {
  if (event.key !== "g" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  event.preventDefault();
  closeDrawers();
  if (terminalDrawer.isOpen()) terminalDrawer.close();
  gitDrawer.toggle();
});

// `x` rolls the terminal drawer up from the bottom, and the drawer's own handler rolls it down:
// this one only opens. It waits for the panels and the drawers' own surfaces the way the letters
// above do, because a terminal over the board would hide what they are showing, and for a field,
// because `x` is a letter like any other. The two drawers cover the same board, so the git graph
// rolls up as the terminal comes up. While the terminal is up and the focus is outside it, the
// drawer's own handler takes the `x` that rolls it down, the way the git drawer's takes `g`;
// while the focus is in the terminal, `typingSomewhere` says the letter belongs to the shell.
document.addEventListener("keydown", (event) => {
  if (event.key !== "x" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  event.preventDefault();
  if (gitDrawer.isOpen()) gitDrawer.close();
  closeDocks("bottom");
  terminalDrawer.toggle();
});

// `k` rolls the kontainer topology down over the board. It is the one drawer letter that also rolls its
// own drawer up, because the topology covers the board and takes the letters for its own filter and
// tools while it is up: `panelUp` counts it, so this handler is the only place the letter still lands.
// Every other way round keeps the guards the letters above keep — a field, a panel, a sheet or a
// drawer's own surface keeps its keys — and the three drawers cover the same board, so the graph and
// the terminal roll up as the topology comes down.
document.addEventListener("keydown", (event) => {
  if (event.key !== "k" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (kontainerDrawer.isOpen()) {
    event.preventDefault();
    kontainerDrawer.close();
    return;
  }
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  event.preventDefault();
  closeDrawers();
  gitDrawer.close();
  terminalDrawer.close();
  kontainerDrawer.open();
});

// `l` rolls the logs drawer in from the right edge, and it is the second drawer letter that also rolls
// its own drawer out: the strip stands over the board and takes the focus while it is up, and `panelUp`
// counts it, so this handler is the only place the letter still lands. Every other way round keeps the
// guards the letters above keep — a field, a panel, a sheet or a drawer's own surface keeps its keys.
// It rolls nothing else: the left column, the git graph and the terminal are not its business, and the
// drawers that would cover it out of its own door roll it out themselves.
document.addEventListener("keydown", (event) => {
  if (event.key !== "l" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingSomewhere()) return;
  if (logsDrawer.isOpen()) {
    event.preventDefault();
    logsDrawer.close();
    return;
  }
  if (panelUp() || openSheet() || !atPick.hidden || drawerSurface()) return;
  event.preventDefault();
  closeDocks("right");
  logsDrawer.open();
});

// ---------- transport ----------------------------------------------------
// ---------- session header -----------------------------------------------
const shortNum = (value) => {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}m`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return String(value);
};

function applyMeta(meta) {
  if (!meta) return;
  // A board of threads has no single session behind it, so the field lives in the card and the
  // bottom bar is gone. Same client, two backends, one visual language.
  document.body.classList.toggle("threads", workspace !== "" || meta.mode === "threads");
  const wasRunning = metaRunning === true;
  metaRunning = meta.running === true;
  // What the daemon starts a new thread with. The chips say this when no card is being answered, so
  // they cannot be left guessing from whichever thread happens to be newest.
  applyConfig(meta.config);
  // Steering means nothing with no run in flight, so the composer follows the same state. Meta
  // also arrives at every assistant message, so only a run boundary repaints: a repaint would
  // wipe the "sent" or "failed: …" line the composer is showing while the stream is alive.
  if (metaRunning !== wasRunning) paintComposer();
  // A board served by an older pi has no runStartedAt, so the header says waiting instead
  // of inventing an elapsed time from the moment this tab happened to hear about the run.
  runStartedAt = typeof meta.runStartedAt === "number" ? meta.runStartedAt : null;
  // A run that settled without closing its row would keep it counting for ever, so the rail
  // settles it here and the header and the ticker cannot disagree.
  if (!metaRunning) {
    for (const node of actEls.values()) {
      if (node.dataset.status !== "running") continue;
      node.dataset.status = "error";
      node.classList.replace("running", "error");
    }
  }
  renderLive();
  syncTicker();
  // The label names the workspace this tab belongs to; clicking it goes back to the crossroads,
  // where another one can be opened in a tab of its own.
  const folder = meta.workspace?.name || meta.folder || "session";
  terminalDrawer.setName(meta.workspace?.name);
  const sess = document.getElementById("sess");
  sess.innerHTML = "";
  const name = document.createElement("b");
  name.textContent = folder;
  sess.append(name);
  sess.append(" board");
  // A second daemon answering here says so in the header: the tab title is not always on screen.
  if (meta.instance) {
    const which = document.createElement("span");
    which.className = "instance";
    which.textContent = meta.instance;
    sess.append(which);
  }
  sess.title = meta.workspace
    ? `${meta.workspace.folder} · click for the crossroads`
    : `${meta.cwd || folder} · port ${meta.port}`;
  setBaseTitle(meta.instance ? `pi - ${folder} · ${meta.instance}` : `pi - ${folder}`);
  boardMetaCache = meta;
  for (const inst of composers.values()) syncDictation(inst);
  paintFooter();
  // The context chip carries the compact action, so it is hidden outright when there is no
  // figure to show rather than left as a button with nothing in it.
  const known = typeof meta.contextPercent === "number";
  statCtx.hidden = !known;
  statCtxValue.textContent = known ? `ctx ${Math.round(meta.contextPercent)}%` : "";
  // The action word is hidden until hover, so the name has to carry it for a screen reader.
  if (known) statCtx.setAttribute("aria-label", `ctx ${Math.round(meta.contextPercent)}%, compact the context`);
  // Compaction aborts a run in flight, so the chip stops offering it while one is happening.
  statCtx.classList.toggle("busy", meta.running === true);
}

// A background tab announces new material the way a chat app does: the title blinks
// until the tab is looked at again.
let baseTitle = document.title || "pi - board";
let flashTimer = null;

function setBaseTitle(text) {
  baseTitle = text;
  if (!flashTimer) document.title = text;
}

function startFlash() {
  if (flashTimer || !document.hidden) return;
  let on = false;
  flashTimer = setInterval(() => {
    on = !on;
    document.title = on ? `● new · ${baseTitle}` : baseTitle;
  }, 800);
}

function stopFlash() {
  if (flashTimer) {
    clearInterval(flashTimer);
    flashTimer = null;
  }
  document.title = baseTitle;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  stopFlash();
  // A hidden tab schedules nothing, so what is on screen now starts its countdown from here. A question
  // is not paused by coming back into view: only touching that card holds its clock.
  for (const card of inView) armSeen(card);
});
addEventListener("focus", stopFlash);

// What the header line is built from: the stream, the run, and the note a broken link leaves.
let linkUp = false;
let linkNote = "connecting";
/** Pending timer that puts the dimmed down state on screen. */
let dimTimer = null;
/** null until the first meta says whether a run is in flight. */
let metaRunning = null;
let runStartedAt = null;
let ticker = null;
// The first paint waits until here: the composer section runs before the run and link state
// above exist, so the line it paints alone would be a guess at what paintComposer knows.
paintComposer();

// The header line is one decision: a broken link wins, because without the stream the agent's
// state is unknown and an elapsed time would be a guess.
function renderLive() {
  const working = linkUp && metaRunning === true;
  live.classList.toggle("down", !linkUp);
  live.classList.toggle("working", working);
  // The clock ticks every second, so it is kept out of the spoken text and hidden: a screen
  // reader hears "working" once instead of a count read out every second.
  liveClock.textContent = "";
  if (!linkUp) {
    liveText.textContent = linkNote || "reconnecting";
    return;
  }
  // Nothing is known about the run until the first meta arrives, so claim nothing.
  if (metaRunning === null) {
    liveText.textContent = "connecting";
    return;
  }
  if (!working) {
    liveText.textContent = "idle";
    return;
  }
  if (runStartedAt === null) {
    liveText.textContent = "waiting";
    return;
  }
  liveText.textContent = "working";
  liveClock.textContent = `· ${clockText(Date.now() - runStartedAt)}`;
}

// Elapsed time the header can read at a glance: minutes, then hours once the minutes run out.
function clockText(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

// A rail row shows seconds, then whole minutes and seconds, so the width stays steady.
function rowClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
}

// One clock drives the header and every running row. It runs only while something is worth
// ticking, so an idle board does not wake its tab every second.
function tick() {
  if (metaRunning === true) renderLive();
  for (const node of actEls.values()) {
    // A row lives in its thread's card or in the rail strip, so the clock walks the rows themselves
    // rather than either box.
    if (node.dataset.status !== "running") continue;
    const started = Number(node.dataset.startedAt);
    const timing = node.querySelector(".ms");
    if (!started || !timing) continue;
    // A thought's rate only moves when a patch lands, so a few still seconds hand the row back to
    // the clock and a stalled thought stops looking live.
    if (node.dataset.kind === "thinking" && Date.now() - Number(node.dataset.patchedAt) < THOUGHT_STALL_MS) {
      continue;
    }
    timing.textContent = rowClock(Date.now() - started);
  }
  // Rail ages are derived from stored data, so re-reading them here is the only thing that
  // keeps the word current while nothing repaints the card.
  for (const id of railRows.keys()) {
    const entry = byId.get(id);
    if (entry) paintRailState(entry);
  }
  // The tiles carry the same word, so they age with the rail while the picker reads — status
  // only: the full sync would rebuild all groups once per tile and rewrite every preview.
  if (mobileOn()) {
    for (const [id, held] of mobileTiles) {
      const entry = byId.get(id);
      if (entry) paintMobileTileStatus(held, entry);
    }
  }
}

function syncTicker() {
  const wanted = metaRunning === true || runningCount() > 0 || railRows.size > 0;
  if (wanted && !ticker) {
    ticker = setInterval(tick, 1000);
  } else if (!wanted && ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

function setLive(up, note = "") {
  const flipped = linkUp !== up;
  linkUp = up;
  if (!up) linkNote = note;
  // The last painted board stays on screen, so the content has to say it is stale too. A wake or
  // a roam can break the stream for one retry cycle, so the down state waits a second and a link
  // that returns first cancels it.
  if (up) {
    clearTimeout(dimTimer);
    dimTimer = null;
    document.body.classList.remove("link-down");
  } else if (!dimTimer && !document.body.classList.contains("link-down")) {
    dimTimer = setTimeout(() => {
      dimTimer = null;
      document.body.classList.add("link-down");
    }, 1000);
  }
  // A retry that changes nothing leaves the hint alone, so a transient line survives it.
  if (flipped) paintComposer();
  renderLive();
}

let linkTimer = null;
let linkDelay = 500;

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const eventsPath = `/events?${auth}&history=recent`;
  const source = new WebSocket(`${protocol}//${location.host}${eventsPath}`);
  let opened = false;
  const connectByEventSource = () => {
    const fallback = new EventSource(eventsPath);
    fallback.onopen = () => setLive(true);
    fallback.onerror = () => {
      if (fallback.readyState === EventSource.CLOSED) setLive(false, "session expired or token refused — reopen the link pi printed");
      else setLive(false, "pi not reachable — retrying");
    };
    fallback.onmessage = source.onmessage;
  };
  source.onopen = () => {
    opened = true;
    linkDelay = 500;
    setLive(true);
  };
  source.onerror = () => {
    try {
      source.close();
    } catch {}
  };
  source.onclose = () => {
    // A failed handshake does not by itself prove the sign-in is gone: it can be the network or
    // the daemon not answering yet. Mark the board disconnected at once, ask over HTTP which one
    // it is; if the session is refused, retrying cannot help, and if the session is fine the next
    // snapshot rebuilds the board. A proxy that accepts but never answers the probe cannot block
    // the reconnect, so the probe has a short timeout.
    setLive(false, "pi not reachable — retrying");
    void (async () => {
      let signedIn = true;
      // The refusal carries the offer when a master password is set: the unlock page then replaces the
      // sentence, since its form trades for the same session the printed link would have minted.
      let unlockOffered = false;
      const probe = new AbortController();
      const probeTimer = setTimeout(() => probe.abort(), 3_000);
      try {
        const response = await fetch(`/state?${auth}`, { cache: "no-store", signal: probe.signal });
        signedIn = response.status !== 401 && response.status !== 403;
        unlockOffered = response.status === 403 && response.headers.get("x-pi-studio-unlock") === "1";
      } catch {
        signedIn = true;
      } finally {
        clearTimeout(probeTimer);
      }
      if (!signedIn) {
        if (unlockOffered) {
          window.location.replace("/unlock?next=" + encodeURIComponent(location.pathname));
          return;
        }
        setLive(false, "session expired or token refused — reopen the link pi printed");
        return;
      }
      if (!opened) {
        connectByEventSource();
        return;
      }
      setLive(false, "pi not reachable — retrying");
      if (!linkTimer) {
        linkTimer = setTimeout(() => {
          linkTimer = null;
          connect();
        }, linkDelay);
        linkDelay = Math.min(linkDelay * 2, 10_000);
      }
    })();
  };
  source.onmessage = (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === "meta") {
      applyMeta(payload.meta);
    } else if (payload.type === "snapshot") {
      applyMeta(payload.meta);
      // A reconnect replays what is already on the board, and a draft survives it: every field puts its
      // words aside under its card before the cards go, and the rebuilt card picks them up again.
      clearBoard();
      manualLinks = payload.cardLinks || [];
      replaying = true;
      // A card that throws mid-replay must not leave the flag set: the tab would then never
      // badge, centre or restore a target again.
      try {
        for (const row of payload.activity || []) applyActivity(row);
        for (const card of payload.cards || []) applyMessage(card, false, false);
        applyClosed(payload.closed);
        boardReady = true;
        updateEmpty();
        refreshXrefs();
      } finally {
        replaying = false;
      }
      // A field may have been rebuilt before the card it names, so the chips are drawn now that
      // every card is here.
      for (const inst of composers.values()) paintRefs(inst);
      // A snapshot is the whole board, so a draft whose card is not in it has nowhere to go.
      for (const id of [...drafts.keys()]) if (id && !byId.has(id)) drafts.delete(id);
      // Every thread comes back in the order the human chose, not the order the server lists.
      applyAllThreadOrder();
      // A snapshot rebuilds the cards, so the open card is looked for again and the picker
      // is drawn over the cards that came back.
      reconcileMobile();
      sawFirstCard = (payload.cards || []).length > 0;
      // The chips say what a thread answers with, and the snapshot is the first time any thread is
      // known: without this they stay blank until some other card changes.
      paintRuntime();
      // Armed on the first snapshot even when it is empty: the usual start is an empty snapshot
      // and the first card frames through the new-card path, and the first reconnect must not
      // throw that framing away. A narrow tab shows the picker, never the canvas, so the framing
      // waits for the first wide width instead (mobileBreakpoint takes it there).
      if (!framedView && !mobileOn()) {
        framedView = true;
        if (cards.length) fitAll();
      }
      // A tab opened on a card of this board, by a link from another one, is taken to that card now
      // that the board is drawn. The address keeps the card only for that one load.
      if (pendingJump) {
        const wanted = pendingJump;
        pendingJump = "";
        history.replaceState(null, "", location.pathname);
        // The address names a card of this board, so it is asked for here and nowhere else.
        if (!jumpToKeyLocal(wanted)) footNote(`“${wanted}” is not on this board`);
      }
    } else if (payload.type === "card-links") {
      manualLinks = payload.cardLinks || [];
      scheduleArrows();
    } else if (payload.type === "stickers") {
      const record = byId.get(payload.id);
      if (record && Array.isArray(payload.stickers)) {
        record.data.stickers = payload.stickers;
        cardStickers.paint(record.head);
      }
    } else if (payload.type === "move") {
      const record = byId.get(payload.id);
      if (record && payload.rect) placeCard(record, payload.rect);
      if (record && typeof payload.mini === "boolean") setMini(record.card, payload.mini);
      // A pin set in another tab is this tab's too, so the head agrees wherever it is looked at.
      if (record && typeof payload.pinned === "boolean") setPinned(record.card, payload.pinned);
    } else if (payload.type === "remove") {
      dropCard({ id: payload.id });
    } else if (payload.type === "config") {
      // Another tab changed this board's settings, so this one follows without a reload.
      applyConfig(payload.config);
    } else if (payload.type === "activity") {
      applyActivity(payload.row);
    } else if (payload.type === "card" || payload.type === "update") {
      const known = byId.has(payload.card.id);
      // An open question is re-broadcast on every update, so its blink has to key on the
      // transition into blocking the agent, not on the state the tab already shows.
      const wasOpen = known && questionWants(byId.get(payload.card.id).data);
      // A card put back by an undo was on the board once already: it is drawn the way a replay draws
      // it, so it carries no new tag and takes no place in the new-card pill.
      const wasReplaying = replaying;
      if (payload.restored === true) replaying = true;
      try {
        applyMessage(payload.card, payload.quiet === true);
      } finally {
        replaying = wasReplaying;
      }
      // The replaying guard skipped the per-card picker sync above, so a card put back by an
      // undo draws its tile once here. A snapshot does not come through this branch: reconcile
      // draws its picker once when the replay finishes.
      if (payload.restored === true) renderMobilePicker();
      paintRuntime();
      // A quiet repaint and a card the tab already holds are not news; only an arrival or a
      // question that has just started blocking the agent is worth a blink in a background tab.
      const record = byId.get(payload.card.id);
      if ((!known && payload.quiet !== true && payload.restored !== true) || (record && !wasOpen && questionWants(record.data))) {
        startFlash();
      }
    } else if (payload.type === "closed") {
      applyClosed(payload.closed);
    } else if (payload.type === "reveal") {
      // A file the agent asked to show: the drawer opens on it, selected, and no card copies it.
      if (payload.path) void revealFileInDrawer(payload.path);
    } else if (payload.type === "hint") {
      hintLine(payload.text || "");
    } else if (payload.type === "clear") {
      clearBoard();
      reconcileMobile();
    }
  };
}

const BOARD_START = () => {
  for (const surface of ["desktop", "mobile"]) {
    watchUiScale(surface, value => {
      const select = cfgTree.querySelector(`[data-ui-scale="${surface}"]`);
      if (select) select.value = value;
      if (surface === "desktop") {
        const scale = Number(value) / 100;
        document.documentElement.style.setProperty("--board-ui-scale", String(scale));
        setCoordinateScale(scale);
        setMobileViewport();
        closeHeaderMenus();
        window.dispatchEvent(new Event("desktop-ui-scale-change"));
        applyView();
      }
    });
  }
  updateEmpty();
  paintRuntime();
  connect();
  // The workspaces are read while the board loads, so a link that names another board is followed
  // without waiting for one.
  void loadWorkspaces();
};

// A module runs after the page is parsed, so there is no inline call left to wait for.
BOARD_START();
