const GIT_READS = new Set(["loadBranches", "loadCommits", "commitDetails", "viewDiff"]);
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 10_000;
// The wire does not send an eviction delta; follow the daemon's activity window (server/bus.ts).
const MAX_ACTIVITY = 300;

const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const hasId = value => record(value) && typeof value.id === "string" && value.id !== "";
const byId = rows => new Map(rows.filter(hasId).map(row => [row.id, row]));

function gitError(data, command) {
  if (!Array.isArray(data)) return "Invalid Git response.";
  const reply = data.find(item => item?.command === command);
  if (!reply) return "Missing Git command response.";
  if (reply.error || reply.status || reply.success === false) {
    return reply.error?.message || reply.error || reply.status || "Git could not complete the request.";
  }
  return "";
}

export function createBoardStore({
  workspace,
  origin = globalThis.location?.origin,
  fetch: fetchRequest = globalThis.fetch.bind(globalThis),
  EventSource: Source = globalThis.EventSource,
  probeTimeout = 3_000,
  snapshotTimeout = 8_000,
  requestTimeout = 20_000,
}) {
  const listeners = new Set();
  let board = { cards: new Map(), activity: new Map(), meta: {}, closed: [], status: "loading" };
  let running = false;
  let hasSnapshot = false;
  let source = null;
  let snapshotTimer;
  let retryTimer;
  let probe = null;
  let retryDelay = FIRST_RETRY_MS;

  function publish(patch) {
    board = { ...board, ...patch };
    for (const listener of listeners) listener(board);
  }

  function setStatus(status, error = "", unlockOffered = false) {
    if (board.status !== status || (board.error ?? "") !== error || Boolean(board.unlockOffered) !== unlockOffered) {
      publish({ status, error, unlockOffered });
    }
  }

  const scope = `workspace=${encodeURIComponent(workspace)}`;

  function closeStream() {
    clearTimeout(snapshotTimer);
    const old = source;
    source = null;
    old?.close();
  }

  function stop() {
    running = false;
    closeStream();
    clearTimeout(retryTimer);
    if (probe) {
      clearTimeout(probe.timer);
      probe.controller.abort();
      probe = null;
    }
    if (board.status === "fresh") setStatus("stale");
  }

  async function recover(connection) {
    if (!running || connection !== source || probe) return;
    closeStream();
    setStatus(hasSnapshot ? "stale" : "unavailable");
    if (!running) return;
    const controller = new AbortController();
    const pending = { controller, timer: setTimeout(() => controller.abort(), probeTimeout) };
    probe = pending;
    let status;
    let error = "";
    let unlockOffered = false;
    try {
      const response = await fetchRequest(`/state?${scope}`, { credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal });
      status = response.status;
      unlockOffered = response.headers.get("x-pi-studio-unlock") === "1";
      if (status === 409 || status === 503) error = await response.text();
      else void response.body?.cancel().catch(() => {});
    } catch {
      // A refused session needs a confirmed HTTP response. Other failures leave SSE to reconnect.
    } finally {
      clearTimeout(pending.timer);
    }
    if (!running || probe !== pending) return;
    probe = null;
    if (status === 401 || status === 403) {
      running = false;
      setStatus("signed-out", "", unlockOffered);
    } else if (status === 409 || (status === 503 && error.startsWith("project state could not be opened:"))) {
      running = false;
      setStatus("unavailable", error || "No such workspace.");
    } else {
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    }
  }

  function apply(payload) {
    switch (payload.type) {
      case "card":
      case "update":
        if (hasId(payload.card)) publish({ cards: new Map(board.cards).set(payload.card.id, payload.card) });
        break;
      case "stickers": {
        const card = board.cards.get(payload.id);
        if (card && Array.isArray(payload.stickers)) {
          publish({ cards: new Map(board.cards).set(card.id, { ...card, stickers: payload.stickers }) });
        }
        break;
      }
      case "remove":
        if (board.cards.has(payload.id)) {
          const cards = new Map(board.cards);
          cards.delete(payload.id);
          publish({ cards });
        }
        break;
      case "activity":
        if (hasId(payload.row)) {
          const activity = new Map(board.activity).set(payload.row.id, payload.row);
          if (activity.size > MAX_ACTIVITY) {
            let oldest = activity.keys().next().value;
            for (const [id, row] of activity) {
              if (row.status !== "running") { oldest = id; break; }
            }
            activity.delete(oldest);
          }
          publish({ activity });
        }
        break;
      case "meta":
        if (record(payload.meta)) publish({ meta: payload.meta });
        break;
      case "config":
        if (record(payload.config)) publish({ meta: { ...board.meta, config: payload.config } });
        break;
      case "closed":
        if (Array.isArray(payload.closed)) publish({ closed: payload.closed });
        break;
    }
  }

  function connect() {
    if (!running || source) return;
    let connection;
    try {
      connection = new Source(`/events?${scope}`);
    } catch {
      void recover(null);
      return;
    }
    source = connection;
    let ready = false;
    snapshotTimer = setTimeout(() => recover(connection), snapshotTimeout);
    connection.onerror = () => void recover(connection);
    connection.onmessage = event => {
      if (!running || source !== connection) return;
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      if (!record(payload)) return;
      if (payload.type !== "snapshot") {
        if (ready) apply(payload);
        return;
      }
      if (!Array.isArray(payload.cards) || !payload.cards.every(hasId) || !Array.isArray(payload.activity) ||
          !payload.activity.every(hasId) || !Array.isArray(payload.closed) || !record(payload.meta)) return;
      clearTimeout(snapshotTimer);
      ready = hasSnapshot = true;
      retryDelay = FIRST_RETRY_MS;
      publish({
        cards: byId(payload.cards), activity: byId(payload.activity), closed: payload.closed, meta: payload.meta,
        status: "fresh", error: "", unlockOffered: false,
      });
    };
  }

  function start() {
    if (running) return;
    running = true;
    retryDelay = FIRST_RETRY_MS;
    setStatus(hasSnapshot ? "stale" : "loading");
    connect();
  }

  async function request(path, { method = "GET", query, body, signal, mutation } = {}) {
    let status = null;
    const result = (outcome, error) => ({ status, outcome, error });
    if (signal?.aborted) return result("cancelled", "Request cancelled.");
    method = method.toUpperCase();
    const write = mutation === true || (method !== "GET" && method !== "HEAD");
    let url;
    let payload;
    let contentType;
    let gitRead = false;
    try {
      url = new URL(path, origin);
      if (!path.startsWith("/") || url.origin !== origin || url.username || url.password || url.hash ||
          url.pathname.includes("//") || url.pathname.endsWith("/")) throw new Error();
      for (const [key, value] of new URLSearchParams(query)) url.searchParams.append(key, value);
      url.searchParams.set("workspace", workspace);
      url.searchParams.delete("token");
      url.searchParams.delete("scope");
      if (url.pathname === "/git/msg") {
        if (method !== "POST" || !GIT_READS.has(body?.command)) return result("rejected", "Mobile only supports Git reads.");
        gitRead = true;
      }
      if (url.pathname === "/drop") {
        if (method !== "POST" || !(body instanceof Blob)) throw new Error();
        payload = body;
        contentType = "application/octet-stream";
      } else if (body !== undefined) {
        if (method === "GET" || method === "HEAD") throw new Error();
        payload = JSON.stringify(body);
        if (payload !== undefined) contentType = "application/json";
      }
    } catch {
      return result("rejected", "Invalid workspace request.");
    }
    const writesBoard = write && !gitRead;
    if (signal?.aborted) return result("cancelled", "Request cancelled.");
    if (writesBoard && board.status !== "fresh") return result("rejected", "Wait for the live board before trying again.");

    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    // The daemon allows a compaction to run for five minutes. Do not lose its result at the normal write deadline.
    const timer = setTimeout(abort, path === "/compact" && method === "POST" ? 310_000 : requestTimeout);
    try {
      const response = await fetchRequest(url.href, {
        method, body: payload, headers: contentType ? { "Content-Type": contentType } : undefined,
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal,
      });
      status = response.status;
      // These responses confirm a refusal even if the body is lost. A timeout or gateway error does not.
      const refusal = status >= 400 && status < 500 && status !== 408 && status !== 499;
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (source && (status === 401 || (status === 403 && (text === "forbidden" || response.headers.get("x-pi-studio-unlock") === "1")))) {
          void recover(source);
        }
        const unopened = status === 503 && text.startsWith("project state could not be opened:");
        return result(writesBoard && !refusal && !unopened ? "unknown" : "rejected", text || `Request failed (${status}).`);
      }
      controller.signal.throwIfAborted();
      const data = status === 204 || method === "HEAD" ? undefined : await response.json();
      controller.signal.throwIfAborted();
      if (gitRead) {
        const error = gitError(data, body.command);
        if (error) return result("rejected", error);
      }
      return { status, outcome: "ok", data };
    } catch {
      return result(writesBoard ? "unknown" : "cancelled", controller.signal.aborted ? "Request cancelled or timed out." : "Could not read the response.");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  return {
    get: () => board,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start, stop, request,
  };
}
