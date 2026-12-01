# Audio dictation in the thread composer

**Status:** The OpenAI relay and composer controls are implemented but unreleased. The plan below
includes proposed work: paid OpenAI session and real-device mobile verification are pending, and
Gemini is unverified and not implemented. See the [README](../README.md#dictate-into-a-thread-draft)
for current setup and usage.

## Goal and acceptance criteria

A person can speak into the browser’s microphone and review the resulting text in their thread’s composer. Audio streams to the transcription provider during recording. Stopping inserts the final text into the draft; it does not send anything to Pi. **Send** still sends an ordinary text prompt, including any attachments or references already in the draft.

| Input | Start | Stop | Next recording |
| --- | --- | --- | --- |
| Desktop mic button | Complete a normal click (press and release) | Click again | Append to the draft |
| Desktop bare `m` | Hold the key with a usable thread card active and no text field or overlay taking keys | Release the key | Append to that thread’s draft |
| Mobile mic button | Hold the button | Release, even outside the button | Append to the draft |

- Desktop `m` no longer toggles the minimap, even when dictation is off. The map remains under **Board settings → Canvas → Overview map**. `Ctrl/⌘+M` still cycles modes, and typing `m` in an editor still types a letter.
- The mic lives **inside the message field**, at its trailing edge. Only show it on usable thread cards when an explicit transcription assignment, its credential, and browser capture support are present. No disabled placeholder or reserved gutter when unavailable. No mic in the legacy bottom bar, card picker, or plugin frames.
- Show starting/permission, recording, and transcribing states. While recording, show how to stop the gesture in use. On a failure, cancellation, or no usable speech, leave the draft intact. Send is separate and never runs on stop.
- Dictation is a daemon-wide, opt-in feature. It has no effect on a thread’s model assignment. No background listening, playback, TTS, live captions, voice commands, persisted audio, or native audio prompts in this release.

## 1. Configure one explicit transcription assignment

Use **Crossroads → Settings → Audio → Transcription model**. Add the group only to the `defaults` settings document in [`server/settings-document.ts`](../server/settings-document.ts). The smallest control is the existing editable `combo` in [`public/welcome.js`](../public/welcome.js): one field for `provider/model`, with an **Off** placeholder when empty and help explaining that clearing the field turns dictation off. Point setup documentation at the supported providers’ live transcription guides. Reuse its write template and on-change save; do not query Pi’s `/models` catalogue for audio services. Show which provider is supported and whether its credential is present, without revealing the key. An already-open board may need a reload to update icon visibility; an attempted recording always uses current daemon settings. No new board event is needed for v1.

[ADR 004](adr/004-require-explicit-model-assignments.md) requires explicit assignments and no concrete model IDs in the repository. Accept an explicitly entered vendor model ID at runtime; do not ship a preselected model, real-ID presets, or environment-based assignments. Keep the provider labels and supported protocol branches in code. The guides linked below name the compatible models. The launch sequence is:

1. Verify and support OpenAI’s dedicated live STT protocol first. Until Gemini passes the same gate, do not offer it as a working option, and refuse that assignment on save.
2. Add Google Gemini’s dedicated live STT protocol through the same field and route after the provider test below. A general Flash or conversational voice model is not a substitute. Keep one selected provider at a time; never fall back silently.

**Server contract.** Add `POST /settings/audio` to the authenticated settings routes in [`server/main.ts`](../server/main.ts) and [`server/routes/crossroads.ts`](../server/routes/crossroads.ts). Accept `{ "transcriptionModel": "" }` to turn dictation off or a bounded, single-line `provider/model` string. Split at the first slash; allow only implemented providers and a nonempty, safe model identifier. Reject malformed or unsupported choices without replacing a valid setting. A syntactically valid choice may be saved before a key is installed; report that it is not ready. Accepting a model ID does not assert that the vendor project can run it. Derive a safe configured/not-configured state for the settings document and a `dictationAvailable` boolean in [`server/cards.ts`](../server/cards.ts) board metadata. Probes must not open paid sessions.

Persist only the explicit assignment under `daemon.json#audio.transcriptionModel` in the daemon’s global state directory. Follow the read–preserve–write pattern of [`server/listen.ts`](../server/listen.ts), and report a failed atomic write instead of claiming the value was saved. Don’t write it to workspace defaults, project state, or per-board config. Capture the effective provider/model when a dictation socket opens; changes apply to the next socket, not one that is already recording.

**Credentials.** Use one global owner-only key file per supported provider, e.g. `$STATE_DIR/audio/openai.key` and `$STATE_DIR/audio/gemini.key`, under a private directory. Document how to provision a regular file owned by the daemon user with mode `0600`; refuse unreadable, linked, non-regular, oversized, or broadly readable files. Do not copy secrets into `daemon.json`, service environment, a repo, a browser response, or subprocess arguments. This avoids passing a dedicated speech key through inherited process environments; a same-user process can still read same-user files. Document independent API billing, and that audio leaves the browser for the selected service before the user presses Send. Studio does not control provider retention; link the provider policies below.

## 2. Relay a bounded live transcription turn

```mermaid
sequenceDiagram
    participant C as Thread composer
    participant D as Studio daemon
    participant S as Transcription service
    C->>D: Open authenticated dictation socket
    D->>S: Open and configure one STT session
    D-->>C: Ready with PCM sample rate
    C->>D: Stream audio chunks while recording
    D->>S: Forward chunks
    C->>D: Stop capture, flush tail, finish
    D->>S: Commit or end activity
    S-->>D: Final transcript
    D-->>C: Append text to that draft and close
```

**One route.** Dispatch `GET /dictation?workspace=…` on upgrade beside `/terminal` in [`server/main.ts`](../server/main.ts). Upgrades bypass the HTTP route gate: explicitly require an existing human browser session cookie, the existing same-origin/TLS checks, and a known workspace before dialing a provider. Do not accept query credentials, model overrides, or upstream URLs from the browser. Do not open project state just to resolve a workspace ID. Keep configuration, session tracking, and the two small vendor branches in a typed `server/dictation.ts`; follow the shutdown path to close both audio connections. No audio on `/events`, the activity bus, `/drop`, `/message`, or Pi RPC.

**App wire.** Browser sends JSON `{ "type": "audio", "pcm": "…" }` and `{ "type": "finish" }` on one same-origin WebSocket; close means cancel. Daemon sends `{ "type": "ready", "sampleRate": 24000 }` (or `16000`), then exactly one `{ "type": "final", "text": "…" }` or `{ "type": "error", "code": "…" }` to this socket, then closes. Use a short allowlist of error codes for setup, missing key, network, invalid/too-short audio, timeout, provider failure, and capacity. A whitespace-only result is “no speech recognized,” not an empty insertion. No partial transcript is sent to the browser. The browser sends no audio before `ready`; the daemon rejects a repeated `finish`, a new chunk after finish, binary application frames, and malformed, noncanonical-base64 or odd-byte PCM.

**Limits and lifecycle.** Start with 100 ms chunks plus a short tail, 8 KiB per text message, 60 seconds of PCM (2,880,000 decoded bytes at 24 kHz mono, 1,920,000 at 16 kHz), one session per tab, and daemon limits set in code initially set to four active sockets and twenty starts per minute. Bound the total startup wait (suggest 8 s after upgrade), the gap between audio frames (suggest 5 s after `ready`), finalization (suggest 10 s after `finish`), and the upstream/browser send queues (suggest 128 KiB). Count decoded audio bytes and watch wall time independently. At the browser recording cap, stop and request a final once; a daemon limit reached without clean finish is a failure, not a partial draft update. Treat backpressure as a visible failure rather than silently dropping audio. Close both legs and clear timers on success, error, disconnect, cancel, or daemon shutdown. No retry, reconnect, or replay. Tune the starting limits only with tests or measured provider behavior.

**Framing.** In [`server/http.ts`](../server/http.ts), extend `upgradeWebSocket` with an opt-in bounded text-message mode for dictation. The current helper accepts application frames up to 16 MiB and does not assemble continuations. For this route alone, validate frame/message size before retaining a payload, bound accumulated fragmented text, and keep close/ping handling and UTF-8 validation correct even when TCP splits or combines frames. Don’t change default board/terminal limits or behavior. Install callbacks before dispatching any upgrade `head` bytes. Check whether a send is backing up in both directions. Use Node’s built-in WebSocket client for the fixed, TLS upstream and test authenticated requests on the package’s minimum Node version; no new runtime dependency.

**Provider wiring.** Keep one direct branch per provider in the same module. Use a one-turn upstream session per recording. Do not include draft text, board details, or Pi history in upstream requests.

| Branch | Setup and audio | Stop and final |
| --- | --- | --- |
| OpenAI live STT | Authenticate server-side to `wss://api.openai.com/v1/realtime?intent=transcription` with a bearer key. Send `session.update` with `type: "transcription"`, the saved model, PCM at 24 kHz, and `turn_detection: null`. Wait for `session.updated` and stream `input_audio_buffer.append`. | Send `input_audio_buffer.commit` once. Match `conversation.item.input_audio_transcription.completed` or `.failed` to the `item_id` in `input_audio_buffer.committed`; handle a final arriving before the acknowledgment. Ignore transcript deltas. Do not issue `response.create`. |
| Gemini live STT | Use the Gemini Live `v1beta` `BidiGenerateContent` WebSocket with the saved model, `TEXT`, input transcription in verbatim mode, and automatic activity detection disabled. Wait for `setupComplete`, send `activityStart`, then stream PCM as `audio/pcm;rate=16000`. | Send `activityEnd`, not `audioStreamEnd`. Aggregate authoritative `inputTranscription.text` segments for that recording, never `interimInputTranscription` or generated output. Verify the exact completion condition with the intended service: Google documents that input transcription is independently ordered. Do not treat a bare `turnComplete` or a guessed grace period as proof the final segment arrived. If there is no reliable final signal for this path, keep this option unavailable. |

Never log the provider URL if it contains a credential. Never log audio, unsent transcripts, or raw provider errors. If diagnostics are necessary, record only a fixed failure category or timing without payloads.

## 3. Capture and insert in the existing composer

**Markup and CSS.** In [`public/index.html`](../public/index.html), add an input-row wrapper inside `.composer .type` for `.msg` and a hidden `type="button"` mic. Leave references and attachments above it and `.send` in the action row. Style the button as the trailing edge of the field rather than an overlay on the textarea or its desktop resize corner. Give the textarea flexible width and keep its existing measured-height behavior. Reuse shared color, control, focus, radius, and spacing tokens from [`tokens.css`](../public/client/styles/tokens.css); keep layout in [`board.css`](../public/client/styles/board.css). Reuse the same input row at the existing `720px` mobile breakpoint, with a round mic, a `44 × 44` CSS-pixel minimum touch target, and room for keyboard and safe-area insets in the existing mobile viewport layout. Make the recording state obvious without an animation. Keep the icon in place while the draft wraps or the state changes.

**Gestures.** Wire the shared control in `makeComposer` / `wireComposer` and keep the live capture state out of the composer monolith in `public/client/dictation.js`.

- Desktop uses `click` for the toggle, not `pointerdown`. A click from the mic’s keyboard activation can use the same path. Touch uses primary `pointerdown` and pointer capture; `pointerup` finishes even off the button. Prevent a touch-generated click from also toggling the session, and limit scroll/context-menu suppression to the mic. Handle `pointercancel` or unexpected loss of capture as cancel. Don’t move the textarea’s focus to start recording or force it back on completion.
- Replace the bare `m` branch in the existing board key handler in [`public/client/board.js`](../public/client/board.js). Resolve the active thread card on keydown (the board’s `.active` card, not the last composer or multi-selection). Keep typing, overlay, modifier, and IME guards; ignore repeats. Store the key identity and recording owner, and let its matching keyup finish even if focus is now in an editor. If there is no usable active thread, do not start a recording. Update `SHORTCUTS`, the Canvas setting help, and the comment for the reserved plugin shortcut in [`server/plugins/registry.ts`](../server/plugins/registry.ts); `m` stays reserved. Crossroads shortcuts and `Ctrl/⌘+M` are unchanged.
- One recording owns its composer and its start gesture until settled. Another gesture cannot start a second recording or accidentally stop the first. Escape, page blur/hide/exit, a closed/stopped target, or Mobile Back/switch cancels. A desktop press that only moves focus to another card must not redirect a pending final into that card.

**Audio loop.** Use a small `public/client/dictation-worklet.js` and browser `getUserMedia`. Begin permission/audio-context setup from the gesture, not a page load. Wait for the daemon’s `ready` before telling the user to speak. Read the actual browser sample rate; convert to the target rate, downmix to mono, clamp and encode signed 16-bit little-endian PCM. Test resampling across audio blocks at both 44.1 kHz and 48 kHz; don’t just relabel samples. Keep one format converter for both rates. Do not use `MediaRecorder`: the upstream protocols require raw PCM, not a browser-selected container. Route no captured audio to an audible output.

Keep the state explicit: `idle → starting → recording → finalizing → idle`, with idempotent cancel/cleanup from any state. Use an attempt identity so late permission grants stop their tracks and stale callbacks cannot change a later recording. A stop before capture is ready does not commit empty audio. On normal stop, stop all mic tracks immediately; drain only the samples already captured by the worklet before sending `finish` on the same socket. Bound the tail flush. Cancel drops the tail and closes the socket. Disconnect nodes and close the audio context in all terminal states. On HTTPS deployments, require a trusted certificate and existing reverse-proxy WebSocket forwarding; plain loopback works, plain remote HTTP does not provide a secure browser context for capture.

**Draft insertion.** On final, check that `composers.get(inst.key)` still points to this exact instance and that the field is usable. Append trimmed nonblank text to the **current** `.msg.value`, adding a separator only when needed. Preserve typing during transcription, past recordings, selection elsewhere, attachments, and thread refs. Run the existing input/grow work without shifting focus or unexpectedly opening a picker for a different card. If the combined one-line value would begin with `!` or `/`, prefix a literal space before it can hit command dispatch. The ordinary `/message` body can still trim it once that dispatch decision has been made. Block `sendMessage` while this owner is starting, recording, or finalizing; refuse recording during an in-flight send. Keep dictation out of `inst.pending`, which Send waits on and would otherwise submit before review. No changes to the outbound prompt or Pi’s queue/steer handling.

## 4. Verify and hand off

Implement in order: provider probe → configured OpenAI relay and tests → composer UX → Gemini verification and branch if ready → documentation and merge review. Keep it possible to review the relay, composer, and optional second provider separately. A failed provider probe does not make the other provider unusable.

- [ ] **Opt-in provider probe.** Use a disposable clip with the intended paid API project. Verify stop/final with a short clip, a long pause, silence, and delayed event delivery. Record the event *types and times*, not audio or transcript. Measure stop-to-final latency and listen for clipped first/last words. Try representative languages and coding vocabulary. No vendor key or network in the automated suite.
- [ ] **Settings and relay tests.** Add defaults-only shape coverage in `test/settings.test.ts`, and route coverage with `test-support/daemon.ts` plus a loopback fake upstream. Cover Off, a malformed assignment, missing credentials, a failed save, restart persistence, next-session model changes, header auth, thread/cross-origin refusal before dialing, limits, fragmented text, tail-before-commit, out-of-order final/ack, vendor failure, duplicate final, shutdown, and cancellation mid-setup. Preserve existing `/events` and `/terminal` behavior for valid traffic. Inject the fake connector in tests; no production URL override.
- [ ] **Composer tests.** Cover desktop click/click, non-latching mobile touch, `m` repeat and keyup after focus changes, `m` in text input, unchanged `Ctrl/⌘+M`, and minimap via settings. Start with a typed draft, record twice, and expect all three pieces in order. Cover typing mid-turn, blank final, leading command characters, pending send, close/switch, and late microphone permission. Assert that `/message` is called only on explicit Send and still goes to the owning thread with the normal payload.
- [ ] **Visual and device checks.** Compare STT Off/On on a narrow desktop card at board zoom and at mobile widths 320px and 390px. Check an empty draft, multiline draft, attached files, recording, finalizing, denied permission, and disconnected provider. Try real iOS Safari and Android Chrome on trusted HTTPS with keyboard open and closed: hold, drag outside/release, app switch, and repeated hold. Verify the mic is reachable and the keyboard, textarea, attachment chips, and Send do not jump or overlap.
- [ ] **Repository checks.** Add both browser modules to the syntax list in `bin/check.mjs`; cover the served worklet and its release asset path. Use the existing test runner and fixture, not a new browser/test framework. Suggested targeted command after adding `test/dictation.test.ts`: `node --test test/dictation.test.ts test/settings.test.ts test/routes.test.ts test/terminal.test.ts`. Run `npm ci` if needed and `npm run check` before merge, with scope per `AGENTS.md`. Update the README for setup and disclosure, close the matching TODO when it ships, and write an unreleased feature note mentioning the `m` reassignment.

## Future seam, not a dependency

Leave two inline comments during implementation:

- **Provider mapping:** “Keep provider wiring direct; extract a shared adapter only if real duplication warrants it.”
- **Final draft insertion:** “Dictation ends as text here. If Pi supports native audio, attach it at explicit Send instead of inserting a transcript.”

[`server/routes/board/message.ts`](../server/routes/board/message.ts) and [`server/child/run.ts`](../server/child/run.ts) currently pass text and optional images into Pi RPC. Native audio requires a supported input type from the prompt route through queue/steer and session handling to an audio-capable model, or a separately designed route around Pi. Don’t add a placeholder prompt field, store recordings for later, or pass audio as an image. Don’t design an audio-device or remote-peripheral abstraction for this feature.

## Provider and browser references

- OpenAI: [Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription), [client events](https://developers.openai.com/api/reference/resources/realtime/client-events), [API data controls](https://developers.openai.com/api/docs/guides/your-data).
- Google: [Live transcription](https://aistudio.google.com/docs/live-api/live-transcribe), [manual push-to-talk](https://aistudio.google.com/docs/live-api/live-transcribe#manual-vad-push-to-talk), [Live API event ordering](https://aistudio.google.com/api-reference/live#BidiGenerateContentServerContent), [API terms](https://aistudio.google.com/docs/terms).
- Browser: [`getUserMedia`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [`AudioWorklet`](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet), [pointer capture](https://developer.mozilla.org/en-US/docs/Web/API/Element/setPointerCapture), and [Node minimum-version WebSocket header support](https://github.com/nodejs/node/blob/v22.18.0/deps/undici/src/lib/web/websocket/connection.js#L56-L64).
