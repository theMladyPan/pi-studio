# Mobile board: current behavior and delivery gates

The assembled branch includes a Mobile board for the same workspace as Classic. It supports reading threads and cards, sending text prompts, answering simple questions, and reviewing files and Git history. Configured dictation and explicit playback of completed replies with browser voices reported as local are implemented. Physical phone behavior, audible playback latency, and live paid transcription remain separate gates for a wider rollout.

## Open Mobile

Studio opens Mobile Board when the browser identifies itself as mobile and Classic otherwise. Use `/w/<id>?view=mobile` to open Mobile explicitly or `?view=classic` to open the canvas. The **Classic** link in the Mobile header sets this override. Both views use the same signed-in session. A tablet requesting a desktop website may need the explicit Mobile URL.

## Walkthrough and scope

[The standalone mock](../examples/mobile-board.html) at `75f035a` is the visual reference. Its sample data, simulated transcript, and workspace-default pickers are illustrative. The live view uses real workspace data, a bottom Threads / Quick / Cards bar, and Studio's [visual tokens](adr/003-share-app-visual-tokens.md). The theme follows the system initially; an explicit theme choice applies only to Mobile.

1. **Threads** is the initial screen unless a Mobile fragment or a saved screen selects another. It groups work under **Needs you**, **Running**, and **Recent**. Open a thread to read its turns, status, and related cards. **New thread** opens an optional title and a first-message draft. **Create** makes the thread without starting a child. It inherits a model if one is assigned on the board; otherwise choose a model in Quick before sending. Mobile does not choose a fallback model. The same text composer sends or queues turns through the daemon.
2. Type a draft, or use configured dictation to append the final transcript. Tap the mic to start and again to stop, or press and hold, then release to finish. Review the text and tap **Send** yourself. The layout accounts for the visual viewport and safe-area insets. Mobile keeps a draft per thread and a separate draft for a new thread, carrying it to the new thread on confirmed creation. Drafts survive reloads in the same tab where storage is available. If storage is blocked or full, Mobile keeps text in memory through in-page navigation and reconnects. Mobile does not keep long-term drafts or sync them across tabs. It asks for confirmation before following a same-tab Classic link when there is unsent text.
3. Tap **Listen** on a completed, answered turn with reply text. Playback explicitly selects a browser voice reported as local (`localService === true`). If voices are unavailable or still loading, or playback fails, the reply remains readable. Tap **Stop** to interrupt playback; leaving the reply or backgrounding the page also stops it. There is no remote fallback, autoplay, or playback of streaming text.
4. Open a card from **Board** to read it. HTML cards run in an isolated frame with their own scrolling. Scripts inside the card work, but Mobile does not provide the Classic connection that lets HTML cards request board actions. Answer supported single-choice questions in Mobile; free-text answers still open Classic.
5. Tap **Quick** and select a tool, or drag from Quick to a tool and release. **Model** and **Mode** change only the open thread. **Context** shows its last reported usage when available. **Activity** shows recent board activity, filtered to the open thread when applicable. **Files** lists workspace folders and previews text files in read-only mode. **Git** opens a compact commit graph with repository and branch selection, then commit details and file diffs. Back follows that trail to the screen that opened Git. Wide diffs scroll in their own pane; long diffs and commit history have preview limits. Cancelling a wheel gesture selects nothing. Dismissing a sheet returns focus to Quick.

Use Classic for canvas editing, file writes, Git mutations, and composer features such as attachments, shell, slash commands, and steer. Mobile uses the existing daemon account and provider settings and requires a connection for live work.

## Implementation reference

| Area | Source | Shared behavior |
| --- | --- | --- |
| Shell and store | [Page selector](../server/main.ts), [shell](../public/client/mobile/app.js), [store](../public/client/mobile/board-store.js) | Opt-in page, theme, viewport and safe areas, route and scroll recovery, snapshots and workspace requests |
| Conversation and cards | [Conversation](../public/client/mobile/conversation.js), [playback](../public/client/mobile/playback.js) | Threads, Cards, drafts, creation, send and answer, configured dictation and local playback |
| Quick | [Quick](../public/client/mobile/quick.js), [`/model`](../server/routes/board/config.ts), [`/mode`](../server/routes/board/thread.ts) | Wheel, five tool sheets, strict thread settings, and navigation to Git |
| Git | [Mobile Git](../public/client/mobile/git.js), [Git routes](../server/routes/gitgraph.ts), [graph layout](../public/client/gitgraph/graph.js) | Read-only graph, repository and branch selection, commit and diff screens |

**Routes and controller lifecycle.** The shell validates `#threads`, `#cards`, `#new-thread`, `#thread/<id>`, `#card/<id>`, `#git`, `#commit/<repo>/<hash>`, and `#diff/<repo>/<hash>/<change>`. Detail fields are URL encoded; `change` is an index into the commit's changed files. The shell handles Back and Forward and saves the route and scroll positions in the tab's session storage when available. After a valid snapshot a missing target shows an empty state and Back, with no composer for another thread. `classicHref` points to the same workspace with `view=classic` and without the bootstrap token or fragment.

```text
createBoardStore(options) -> { get, subscribe, start, stop, request }
ctx = { workspace, request, navigate, classicHref }

mountConversation({ root, ...ctx })
mountQuick({ launcher, wheel, sheet, inertRoots, ...ctx })
mountGit({ root, ...ctx })
```

Each controller exposes `update(route, board)` and `destroy()`; Quick also exposes `dismiss()`. Board updates leave the active composer mounted while its route stays open. The shell owns the roots and dismisses Quick on navigation. Teardown cancels reads, playback and capture, releases listeners, and restores the background after a sheet. Requests for a previous screen do not replace the current one.

**Store and freshness.** One shared store opens an authenticated server-sent events (SSE) connection to `/events?workspace=…`; controllers do not open their own streams. The store exposes `cards` and `activity` maps keyed by server ID, plus `meta`, closed items, and connection status. `get()` reads the latest view; `subscribe(listener)` returns an unsubscribe function. `start()` and `stop()` are safe to call again; stopping closes the stream and cancels recovery work. The store replaces the board projection in one step on `snapshot`, then applies `card`/`update`, `remove`, `activity`, `meta`, `config`, and `closed` deltas. It ignores unknown events. Drafts, navigation, focus, overlays, and in-flight actions are separate from that projection.

| Status | Meaning and response |
| --- | --- |
| `loading` | No valid snapshot yet. No writes. |
| `fresh` | A snapshot for the current connection has been applied. An open transport, a probe, and individual deltas cannot make the view fresh. |
| `stale` | A connection was lost after a snapshot. The last board stays visible; writes wait for a new snapshot. |
| `signed-out` | The auth probe confirms session refusal. Automatic retries stop and the view offers unlock or sign-in help. |
| `unavailable` | The workspace is missing or cannot be opened, or initial loading failed. The view offers reconnect and a link to Workspaces. |

A bounded `/state?workspace=…` probe distinguishes confirmed auth or workspace failures from transport failures. The cookie bootstrap strips the token from the URL and preserves `view=mobile`. Data routes retain the daemon's auth, same-origin and workspace checks. A mutation response or a `/state` response can explain an outcome; neither makes the store fresh.

**Requests and uncertain sends.** `request(path, { method, query, body, signal, mutation })` scopes same-origin calls to the current workspace and returns `{ status, outcome, data?, error? }`. `status` is the HTTP status when known, otherwise `null`. Outcomes are `ok`, `rejected` (confirmed refusal or blocked before dispatch), `cancelled` (aborted before dispatch or a read that did not finish), and `unknown` (a write may have reached the server). The allowlisted read commands sent via `POST /git/msg` are treated as reads, and the helper checks command errors as well as HTTP status.

[`POST /thread`](../server/routes/board/thread.ts) creates a thread without spawning a child. [`POST /message`](../server/routes/board/message.ts) sends or queues a turn and returns `{ id, turn }`. Send has no idempotency key. Mobile blocks duplicate taps while a write is pending and never retries it automatically. A confirmed Send clears the draft only if it is unchanged; a confirmed refusal preserves it and shows the reason. On an uncertain send, Mobile keeps the text and shows “Send not confirmed. Check the conversation before sending again.” A fresh snapshot helps the user review the conversation; text matching cannot identify which request sent a turn. Retrying requires explicit review and can duplicate the turn. Creation and answers also ask for review before retrying an uncertain request. Reloading during a pending conversation write restores the uncertainty when session storage is available.

**Strict thread settings.** Mobile sends `{ cardId: threadId, threadOnly: true, … }` to `/model` and `/mode` from a fresh, writable thread route. The strict handlers require the exact live thread ID and refuse missing, unknown, or dead targets without resolving a card owner or changing board defaults. `/model` checks the target after awaiting the model catalogue. `/mode` also refuses spawned threads, which have a role instead. Quick reads choices from `/models` and reflects the confirmed setting. The existing handler paths without the flag retain Classic semantics. [ADR 004](adr/004-require-explicit-model-assignments.md) governs model choice.

**Voice and read-only tools.** The conversation uses one instance of the [dictation controller](../public/client/dictation.js) and the [same-origin daemon relay](audio-dictation-plan.md). The mic requires `meta.dictationAvailable` and browser capture support. Only final text enters the owning draft. The composer blocks submission during capture or finalization; capture cancels on route exit, loss of a fresh board, backgrounding, pointer cancellation, or loss of the target. Quick uses `/files` and `/files/read` for text previews. Git uses `/git/init` and the `/git/msg` read commands for branches, commits, commit details, and diffs. Repository and changed-file selections come from server responses. Repository and branch state stay in the Mobile view; it sends no Git preference or repository mutations.

## Six-hour fixture plan

The table is the verification plan, with a six-hour cap for implementation and fixture evidence. Use a separate fixture daemon on its own port, with its own state and disposable HOME, workspace, and Git repository. Use a stub Pi and the [fake dictation connector](../test-support/dictation-daemon.ts). Strip inherited provider credentials and use only fixture data, without connecting to the running Studio daemon or a provider.

| Elapsed | Stage | Evidence to advance |
| --- | --- | --- |
| 0:00–0:30 | Freeze seams and fixture | Verify Classic serves its existing page; confirm routes, strict-target flag, board records and request outcomes. Set up a fixture that can mint a cookie and stream a seeded snapshot. Include two repositories or checkouts, a merge, and a changed file. |
| 0:30–3:30 | Build in parallel | Force open, disconnect, open, delta, then snapshot; check that only a snapshot makes the store fresh. Check pending and refused sends and a dropped response after acceptance, with one request and the draft retained where needed. Check strict target refusal without board writes, unchanged requests without the flag, and the correct repository throughout branch → commit → diff. Include empty and missing Git data. |
| 3:30–5:00 | Integrate in a browser | Open Classic and Mobile on the fixture board. Check auth expiry, workspace failure, one SSE stream while navigating, draft/focus/scroll across reconnect, and draft text on Back and same-tab reload. Try blocked storage. Exercise all six tools, tap and drag-release, cancel and dismiss, a supported card answer, Classic links on unsupported cards, Git Back navigation, and reads while stale. Review light and dark at 320 and 390 CSS pixels; exercise simulated keyboard/viewport resize and wide diff overflow. Exercise the controller and worklet with fake dictation: only final text enters the draft, nothing sends, and a late final after cancellation is ignored. Stub voices to check local-only selection, explicit play of a completed reply, and Stop. |
| 5:00–6:00 | Record fixture evidence | Run focused checks and `npm run check` (install locked dependencies with `npm ci` if needed). Record actual commands, results, widths, fixture timings, and unmet gates. |

Benchmark dictation with the fake relay only. Use generated audio and a repeatable relay delay; record the fixture browser and conditions, the first attempt separately from repeats, sample count, median and range, and failures. Measure press → ready to record and release → final text inserted as separate intervals. Do not label controlled PCM or relay delays as physical mic latency, provider performance, transcript quality, or audible playback latency.

## Device and provider gates

- **Physical phones:** Verify iOS Safari and Android Chrome over trusted HTTPS in the isolated fixture. Check microphone permission allow and deny, tap to start and stop, repeated holds, release outside the mic, switching apps, and reconnecting. Open the keyboard with a multiline draft; check safe areas, dark appearance, access to Send, and draft retention after Back, Quick dismissal, and a same-tab reload. With a local voice installed, check that a completed reply is audible only after **Listen**, measure time from tap to audible output for first and repeat plays, and verify **Stop** and background cancellation. Record the device, OS, browser, and voice. A synthesis start event does not establish that sound was audible. Check the no-local-voice case separately.
- **Paid transcription:** Mobile uses Studio's configured OpenAI dictation. Set the **OpenAI dictation key** in Crossroads Settings under **API keys** and select an explicit **Transcription model** under **Audio**. See [dictation setup](../README.md#dictate-into-a-thread-draft) for secure key setup, browser microphone requirements, and reverse proxy support. Audio goes to OpenAI during recording, before the user presses Send, and may incur charges. A visible mic confirms local prerequisites only. A paid check requires explicit approval, a disposable workspace and source, and the intended configured assignment. Check readiness, final text on release, silence, brief and repeated holds, delayed or dropped provider connections, and clipped first or last words. Record timing and failure categories without retaining audio, transcripts, or credentials.
- **Data and action risks:** Require evidence for stale-state handling, duplicate tap protection, and strict thread target refusal before a wider rollout. These protect against writes to a stale board, duplicate prompts, and unintended board-default changes. Keep voice performance claims pending until the corresponding live gate has evidence.
