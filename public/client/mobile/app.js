import { createBoardStore } from "./board-store.js";
import { mountConversation } from "./conversation.js";
import { mountQuick } from "./quick.js";
import { mountGit } from "./git.js";
import { mountMobileSettings } from "./settings.js";

const routeFields = {
  threads: [], cards: [], settings: [], "new-thread": [], thread: ["id"], card: ["id"],
  git: [], commit: ["repo", "hash"], diff: ["repo", "hash", "change"],
};
function validField(field, value) {
  if (typeof value !== "string" || !value || value.length > 8_192 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (field === "hash") return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
  if (field === "change") return /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
  return true;
}

function fragmentOf(route) {
  if (!route || !Object.hasOwn(routeFields, route.kind)) return null;
  const fields = routeFields[route.kind];
  if (!fields.every(field => validField(field, route[field]))) return null;
  try { return `#${[route.kind, ...fields.map(field => encodeURIComponent(route[field]))].join("/")}`; }
  catch { return null; }
}

function routeOf(fragment) {
  if (typeof fragment !== "string" || !fragment.startsWith("#")) return null;
  const [kind, ...pieces] = fragment.slice(1).split("/");
  if (!Object.hasOwn(routeFields, kind) || pieces.length !== routeFields[kind].length) return null;
  try {
    const route = { kind };
    for (const [index, field] of routeFields[kind].entries()) route[field] = decodeURIComponent(pieces[index]);
    return fragmentOf(route) ? route : null;
  } catch { return null; }
}

const gitRoute = route => ["git", "commit", "diff"].includes(route.kind);
const sectionOf = route => gitRoute(route) ? "git" : route.kind === "settings" ? "settings" : "board";

function fallbackBack(route) {
  switch (route.kind) {
    case "card": return { kind: "cards" };
    case "diff": return { kind: "commit", repo: route.repo, hash: route.hash };
    case "commit": return { kind: "git" };
    default: return { kind: "threads" };
  }
}

const get = id => document.getElementById(id);
const bar = get("mobile-bar");
const screen = get("mobile-screen");
const backButton = get("mobile-back");
const newThreadButton = get("mobile-new-thread");
const workspaceLabel = get("mobile-workspace");
const pagePosition = get("mobile-page-position");
const classic = get("mobile-classic");
const connection = get("mobile-connection");
const statusText = get("mobile-status");
const unlock = get("mobile-unlock");
const retry = get("mobile-retry");
const workspaces = get("mobile-workspaces");
const threadsTab = get("mobile-board");
const settingsTab = get("mobile-settings-tab");
const pagerRoot = get("mobile-pager");
const prevButton = get("mobile-prev");
const nextButton = get("mobile-next");
const conversationRoot = get("mobile-conversation");
const gitRoot = get("mobile-git");
const settingsRoot = get("mobile-settings");
const missingRoot = get("mobile-missing");
const missingTitle = get("mobile-missing-title");

const workspace = /^\/w\/([a-f0-9]{6,64})\/?$/.exec(location.pathname)[1];
const classicUrl = new URL(location.href);
classicUrl.searchParams.set("view", "classic");
classicUrl.searchParams.delete("token");
classicUrl.hash = "";
const classicHref = classicUrl.pathname + classicUrl.search;
classic.href = classicHref;

const sessionKey = `pi-studio.mobile-board.screen.${workspace}`;
let saved;
try { saved = JSON.parse(sessionStorage.getItem(sessionKey)); } catch {}
const offsets = new Map(Object.entries(saved?.offsets ?? {}).filter(([, offset]) => Number.isFinite(offset) && offset >= 0));
let route = routeOf(location.hash || saved?.fragment || "") ?? { kind: "threads" };
let fragment = fragmentOf(route);
let activeRoot;
let scrollRestore;
let sawSnapshot = false;

if ("scrollRestoration" in history) history.scrollRestoration = "manual";
if (location.hash !== fragment && (location.hash || route.kind !== "threads")) {
  history.replaceState(null, "", fragment);
}

function scroller() {
  return activeRoot?.querySelector("[data-mobile-scroll], .mobile-scroll") ?? activeRoot;
}

function rememberScreen() {
  const offset = route.kind === "thread" ? conversation.readingOffset() : scrollRestore?.offset ?? (scroller()?.scrollTop || undefined);
  offsets.delete(fragment);
  if (offset !== undefined) offsets.set(fragment, offset);
  if (offsets.size > 64) offsets.delete(offsets.keys().next().value);
  try { sessionStorage.setItem(sessionKey, JSON.stringify({ fragment, offsets: Object.fromEntries(offsets) })); } catch {}
}

function cancelScrollRestore() {
  scrollRestore?.observer.disconnect();
  scrollRestore = null;
}

function applyScrollRestore() {
  const target = scroller();
  if (!target || !scrollRestore) return;
  target.scrollTop = scrollRestore.offset;
  if (target.scrollTop >= scrollRestore.offset - 1) cancelScrollRestore();
}

function restoreScreen() {
  cancelScrollRestore();
  const offset = offsets.get(fragment) ?? 0;
  if (!activeRoot || route.kind === "thread") return;
  if (!offset) {
    if (scroller()) scroller().scrollTop = 0;
    return;
  }
  // Git and the initial board may finish loading after the first paint of the route.
  const observer = new MutationObserver(applyScrollRestore);
  scrollRestore = { offset, observer };
  observer.observe(screen, { childList: true, subtree: true, characterData: true });
  applyScrollRestore();
}

function selectRoute(next, key) {
  cancelScrollRestore();
  quick.dismiss();
  route = next;
  fragment = key;
  render(store.get());
  restoreScreen();
  rememberScreen();
}

function navigate(next) {
  const key = fragmentOf(next);
  if (!key || key === fragment) return;
  rememberScreen();
  history.pushState({ mobileBoard: { workspace, fragment: key } }, "", key);
  selectRoute(routeOf(key), key);
}

function onHistory() {
  const next = routeOf(location.hash) ?? { kind: "threads" };
  const key = fragmentOf(next);
  if (location.hash && location.hash !== key) history.replaceState(null, "", key);
  if (key === fragment) return;
  rememberScreen();
  selectRoute(next, key);
}

function goBack() {
  const entry = history.state?.mobileBoard;
  if (entry?.workspace === workspace && entry.fragment === fragment) {
    history.back();
    return;
  }
  rememberScreen();
  const next = fallbackBack(route);
  const key = fragmentOf(next);
  history.replaceState(null, "", key);
  selectRoute(next, key);
}

const store = createBoardStore({ workspace });
const ctx = { workspace, request: store.request, navigate, classicHref };
const conversation = mountConversation({ root: conversationRoot, ...ctx });
const git = mountGit({ root: gitRoot, ...ctx });
const settings = mountMobileSettings({ root: settingsRoot });
let pagerTarget = { prev: null, next: null };
const quick = mountQuick({
  launcher: get("quick-launch"), wheel: get("quick-wheel"), sheet: get("quick-sheet"),
  inertRoots: [bar, screen, threadsTab, settingsTab], ...ctx,
  pickAttachments: conversation.pickAttachments,
  navigate(next) { navigate({ ...next, kind: next.kind ?? next.type }); },
});

function renderStatus(board) {
  let message;
  switch (board.status) {
    case "fresh": message = ""; break;
    case "stale": message = "Reconnecting… Showing the last received board."; break;
    case "signed-out": message = board.unlockOffered ? "Session expired." : "Session expired. Reopen the link Studio printed to sign in."; break;
    case "unavailable": message = board.error || "Could not connect to the workspace yet."; break;
    default: message = "Connecting to the board…";
  }
  connection.dataset.status = board.status;
  connection.hidden = board.status === "fresh";
  if (statusText.textContent !== message) statusText.textContent = message;
  unlock.hidden = board.status !== "signed-out";
  if (!unlock.hidden) {
    unlock.textContent = board.unlockOffered ? "Unlock" : "Sign-in help";
    const next = new URL(location.href);
    if (next.searchParams.has("token")) next.searchParams.delete("token");
    unlock.href = `/unlock?${new URLSearchParams({ next: next.pathname + next.search })}`;
  }
  retry.hidden = board.status !== "unavailable";
  workspaces.hidden = board.status !== "unavailable";
}

function render(board) {
  const section = sectionOf(route);
  const listRoute = route.kind === "threads" || route.kind === "cards" || route.kind === "settings";
  backButton.hidden = listRoute;
  newThreadButton.hidden = route.kind !== "threads" && route.kind !== "cards";
  bar.classList.toggle("has-back", !listRoute);
  const name = board.meta.workspace?.name || board.meta.folder || "Pi Studio";
  for (const [tab, sectionName] of [[threadsTab, "board"], [settingsTab, "settings"]]) {
    if (section === sectionName) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  renderStatus(board);

  if (board.status === "fresh") sawSnapshot = true;
  const missing = sawSnapshot && route.kind === "card" && !board.cards.has(route.id);
  const nextRoot = missing ? missingRoot : section === "git" ? gitRoot : section === "settings" ? settingsRoot : conversationRoot;
  const changedRoot = activeRoot !== nextRoot;
  const previousScroller = scroller();
  const previousOffset = previousScroller?.scrollTop ?? 0;
  activeRoot = nextRoot;
  conversationRoot.hidden = nextRoot !== conversationRoot;
  gitRoot.hidden = nextRoot !== gitRoot;
  settingsRoot.hidden = nextRoot !== settingsRoot;
  missingRoot.hidden = !missing;
  if (missing) missingTitle.textContent = "Card not found";

  conversation.update(route, board, offsets.get(fragment));
  const pager = conversation.pager(route, board);
  const title = pager?.title ?? name;
  workspaceLabel.textContent = title;
  workspaceLabel.title = title;
  pagePosition.hidden = !pager;
  if (pager) pagePosition.textContent = pager.position ? `Card ${pager.position} of ${pager.count}` :
    `Chat · ${pager.count} ${pager.count === 1 ? "card" : "cards"}`;
  pagerRoot.hidden = !pager;
  bar.classList.toggle("has-pager", Boolean(pager));
  pagerTarget = pager ?? { prev: null, next: null };
  prevButton.disabled = !pagerTarget.prev;
  nextButton.disabled = !pagerTarget.next;
  quick.update({ ...route, type: route.kind }, board);
  git.update(route, board);
  settings.update(route.kind === "settings");
  if (scrollRestore) applyScrollRestore();
  else if (route.kind !== "thread" && !changedRoot && scroller() !== previousScroller && scroller()) scroller().scrollTop = previousOffset;
}

function bindTab(tab, kind) {
  tab.addEventListener("click", event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate({ kind });
  });
}

bindTab(threadsTab, "threads");
bindTab(settingsTab, "settings");
prevButton.addEventListener("click", () => { if (pagerTarget.prev) navigate(pagerTarget.prev); });
nextButton.addEventListener("click", () => { if (pagerTarget.next) navigate(pagerTarget.next); });
backButton.addEventListener("click", goBack);
newThreadButton.addEventListener("click", () => navigate({ kind: "new-thread" }));
get("mobile-missing-back").addEventListener("click", goBack);
retry.addEventListener("click", () => { store.stop(); store.start(); });
addEventListener("popstate", onHistory);
addEventListener("hashchange", onHistory);
for (const event of ["touchmove", "pointerdown", "wheel", "keydown"]) {
  screen.addEventListener(event, cancelScrollRestore, { passive: true });
}

const themeButton = get("mobile-theme");
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const themeKey = "pi-studio.mobile-board.theme";
let theme = "system";
try {
  const preference = localStorage.getItem(themeKey);
  if (preference === "light" || preference === "dark") theme = preference;
} catch {}
function applyTheme() {
  document.documentElement.dataset.theme = theme === "system" ? (systemTheme.matches ? "dark" : "light") : theme;
  const label = `Theme: ${theme[0].toUpperCase()}${theme.slice(1)}`;
  themeButton.title = label;
  themeButton.setAttribute("aria-label", label);
  themeButton.dataset.preference = theme;
}
themeButton.addEventListener("click", () => {
  const choices = systemTheme.matches ? ["system", "light", "dark"] : ["system", "dark", "light"];
  theme = choices[(choices.indexOf(theme) + 1) % choices.length];
  try { localStorage.setItem(themeKey, theme); } catch {}
  applyTheme();
});
systemTheme.addEventListener("change", applyTheme);
applyTheme();

const viewport = window.visualViewport;
function fitViewport() {
  // Pinch zoom should magnify the board, not relayout it around the zoomed viewport.
  const fit = viewport && Math.abs(viewport.scale - 1) < 0.02;
  const root = document.documentElement;
  const covered = fit ? Math.max(0, root.clientHeight - viewport.height) : 0;
  root.style.setProperty("--mobile-viewport-height", fit ? `${viewport.height}px` : "100dvh");
  root.style.setProperty("--mobile-viewport-top", fit ? `${viewport.offsetTop}px` : "0px");
  root.style.setProperty("--mobile-viewport-bottom", fit ? `${Math.max(0, covered - viewport.offsetTop)}px` : "0px");
  root.classList.toggle("keyboard-open", covered > 100);
}
viewport?.addEventListener("resize", fitViewport);
viewport?.addEventListener("scroll", fitViewport);
window.addEventListener("resize", fitViewport);
fitViewport();

const unsubscribe = store.subscribe(render);
render(store.get());
restoreScreen();
store.start();
addEventListener("pagehide", event => {
  rememberScreen();
  quick.dismiss();
  if (!event.persisted) unsubscribe();
  store.stop();
  if (!event.persisted) {
    cancelScrollRestore();
    conversation.destroy();
    quick.destroy();
    git.destroy();
  }
});
addEventListener("pageshow", event => {
  if (event.persisted) { fitViewport(); store.start(); }
});
