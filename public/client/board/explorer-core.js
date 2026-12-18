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

export {
  EXPLORER_PATH_MIME,
  exJoin,
  exParentOf,
  exDepthOf,
  exUnder,
  exCleanPath,
  exHidden,
  exDotName,
  exAncestors,
  exBasename,
  exShortPath,
  exSortEntries,
  exListing,
  exListingStart,
  exListingPage,
  exSelection,
  exSelect,
  exSelectToggle,
  exSelectRange,
  exSelectAll,
  exPressAgain,
  exEditTarget,
  exPreviewKind,
  exPressOpens,
  exPressAction,
  exRebasePath,
  exRebaseListing,
  exRebaseHeld,
  exRebaseTree,
  exSelectKeep,
  exClip,
  exClipSet,
  exClipClear,
  exPasteTrouble,
  exDragKind,
  exDragPayload,
  exReadDrag,
  exAbsolute,
  exRelative,
  exAttachRefs,
  exRetargetRefs,
  exMarkMissing,
  exDeleteResult,
  exPermanentPaths,
  exFailedLines,
  exNameTrouble,
  exDrawers,
  exDrawerOpen,
  exDrawerClose,
  exDrawerToggle,
  exEscapeTarget,
  exBoardLetter,
  exConflictHunks,
  exConflictAccept,
  exCopyText,
  exIcon,
  exGitKind,
  exGitBadge,
  exSavedDoc,
  exSaveStatus,
  explorerCore,
};
