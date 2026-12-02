# Audio dictation in the thread composer

**Status:** The opt-in OpenAI relay and composer controls are implemented but unreleased. Relay
and browser regressions used test peers and generated audio, not a paid OpenAI session or a
physical microphone or phone. Gemini remains unavailable. See the
[README](../README.md#dictate-into-a-thread-draft) for setup and usage and
[§4](#4-verify-and-hand-off) for measured results and pending deployment checks.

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

**Crossroads → Settings → Audio → Transcription model** appears only in the `defaults` settings document in [`server/settings-document.ts`](../server/settings-document.ts). The existing editable `combo` in [`public/welcome.js`](../public/welcome.js) saves on change and shows **Off** when empty. It does not use Pi’s `/models` catalogue. Settings say whether the OpenAI credential is present without revealing it. An already-open board may need a reload to update icon visibility; a new recording uses current daemon settings.

[ADR 004](adr/004-require-explicit-model-assignments.md) requires an explicit assignment: no preselected model, concrete model ID in the repository, or environment-based assignment. Only OpenAI is accepted today, with no silent fallback. The original provider order still applies: validate OpenAI’s live speech-to-text path with the paid probe below, and add Gemini through the same field and route only if its dedicated transcription path passes the final-result gate. A general Flash or conversational voice model is not a substitute.

**Server contract.** The authenticated `POST /settings/audio` route in [`server/main.ts`](../server/main.ts) and [`server/routes/crossroads.ts`](../server/routes/crossroads.ts) accepts `{ "transcriptionModel": "" }` to turn dictation off or an `openai/model` assignment (at most 256 characters, split at the first slash). Malformed or unsupported choices leave any saved assignment intact. A valid assignment may be saved without a key; board metadata in [`server/cards.ts`](../server/cards.ts) reports `dictationAvailable` only when both the assignment and key pass local checks. Neither settings nor availability checks contact OpenAI, so accepting an assignment does not establish that the API project can use it.

The daemon persists the assignment under `daemon.json#audio.transcriptionModel` in global state, preserves unrelated top-level settings, and reports write failures. Nothing is written to workspace defaults, project state, or per-board config. A dictation socket captures its assignment at startup; changes apply to the next socket, not the current recording.

**Credentials.** The daemon reads only `$STATE_DIR/audio/openai.key` for dictation. The [setup instructions](../README.md#dictate-into-a-thread-draft) cover the private directory and daemon-owned, unlinked `0600` file. The daemon rejects unsafe files, including files over 4 KiB, and keeps the key out of `daemon.json`, service environment, browser responses, and subprocess arguments. A process running as the same user can still read same-user files. Audio goes to OpenAI during recording, before **Send**; API billing is separate and Studio does not control provider retention.

## 2. Relay a bounded live transcription turn

```mermaid
sequenceDiagram
    participant C as Thread composer
    participant D as Studio daemon
    participant S as OpenAI Realtime transcription
    C->>D: Open authenticated dictation socket
    D->>S: Open and configure one transcription session
    S-->>D: Session updated
    D-->>C: Ready with 24 kHz sample rate
    C->>D: Stream audio chunks while recording
    D->>S: Forward chunks
    C->>D: Stop capture, flush tail, finish
    D->>S: Commit audio once
    S-->>D: Commit acknowledgment and transcript (either order)
    D-->>C: Final transcript and close
    C->>C: Append text to the owning draft
```

**One route.** [`server/main.ts`](../server/main.ts) handles `GET /dictation?workspace=…` on upgrade beside `/terminal`. Upgrades bypass the HTTP route gate, so this route explicitly requires an existing human browser session cookie, an explicit same-origin `Origin`, and exactly one known workspace query parameter before dialing upstream. It looks up the workspace without opening project state; query credentials, model overrides, and upstream URLs are not accepted. The strict origin comparison normalizes host casing and default ports under the effective HTTP/HTTPS scheme. A TLS-terminating reverse proxy must forward WebSocket upgrades and overwrite `X-Forwarded-Host` and `X-Forwarded-Proto` with the public host and protocol, not trust client-supplied values. No audio travels on `/events`, the activity bus, `/drop`, `/message`, or Pi RPC.

**App wire.** The browser sends JSON `{ "type": "audio", "pcm": "…" }` and `{ "type": "finish" }` on one same-origin WebSocket; closing before a result cancels. The daemon sends `{ "type": "ready", "sampleRate": 24000 }` when the provider is ready, then at most one `{ "type": "final", "text": "…" }` or `{ "type": "error", "code": "…" }` before closing. Setup errors can precede `ready`. No partial transcript goes to the browser; whitespace-only text is “no speech recognized.” The browser sends no audio before `ready`; the daemon rejects binary application frames, malformed or noncanonical-base64 audio, odd-byte PCM, and repeated `finish` or audio after finish.

**Limits and lifecycle.** The browser sends 100 ms PCM chunks plus a short tail and allows one attempt per tab. [`server/dictation.ts`](../server/dictation.ts) caps audio at 60 seconds (2,880,000 decoded bytes of 24 kHz mono PCM) with an independent 61-second capture deadline. The daemon permits four active upstreams and twenty starts per rolling minute. The startup, inter-chunk, and finalization timeouts are 8 s after admission, 5 s after `ready` or the last chunk, and 10 s after `finish`. At least 100 ms of PCM is required before committing. The browser flushes and requests one final at its recording cap; an exceeded daemon limit or send backlog fails the turn instead of delivering a partial transcript. There is no upstream retry, reconnect, or replay.

**Framing and transport.** The opt-in bounded text mode in [`server/http.ts`](../server/http.ts) caps browser text messages at 8 KiB including fragments, validates UTF-8, and installs callbacks before processing upgrade `head` bytes. It does not change board or terminal framing. The browser leg has a 128 KiB send budget in each direction. [`server/dictation-upstream.ts`](../server/dictation-upstream.ts) runs Node’s built-in WebSocket client in a worker for the fixed TLS upstream, with no new runtime dependency. Each IPC direction has a 128 KiB queue budget and a 64-byte minimum charge per text message, limiting even bursts of tiny messages. Provider messages over 128 KiB are rejected before crossing IPC. Outbound bytes remain charged until Node’s WebSocket send queue drains, not merely until the worker receives the message.

On completion or failure the relay closes the browser leg and clears its timers. An established upstream gets up to 250 ms to close gracefully before the worker is terminated. Startup cancellation and daemon shutdown terminate the worker immediately without waiting for a handshake. The four-slot cap releases a slot only when its upstream worker exits, not when the browser disconnects or when close is requested.

**Provider wiring.** The relay uses one turn per recording. It sends no draft text, board details, or Pi history upstream.

| Branch | Setup and audio | Stop and final |
| --- | --- | --- |
| OpenAI live STT (implemented; paid probe pending) | Authenticate server-side to `wss://api.openai.com/v1/realtime?intent=transcription` with a bearer key. Send `session.update` with `type: "transcription"`, the saved model, PCM at 24 kHz, and `turn_detection: null`. Wait for `session.updated` and stream `input_audio_buffer.append`. | Send `input_audio_buffer.commit` once. Match `conversation.item.input_audio_transcription.completed` or `.failed` to the `item_id` in `input_audio_buffer.committed`; handle a final arriving before the acknowledgment. Ignore transcript deltas. Do not issue `response.create`. |
| Gemini live STT (proposal only; unavailable) | Proposed: use the Gemini Live `v1beta` `BidiGenerateContent` WebSocket with the saved model, `TEXT`, input transcription in verbatim mode, and automatic activity detection disabled. Wait for `setupComplete`, send `activityStart`, then stream PCM as `audio/pcm;rate=16000`. | Proposed: send `activityEnd`, not `audioStreamEnd`. Use authoritative `inputTranscription.text`, not `interimInputTranscription` or generated output. Verify the completion condition with the intended service: Google documents independently ordered input transcription. A bare `turnComplete` or a guessed grace period is not proof the final segment arrived. Keep Gemini unavailable until there is a reliable final signal. |

Never log the provider URL if it contains a credential. Never log audio, unsent transcripts, or raw provider errors.
Logs show session start and outcome, fixed failure categories, and timings without provider payloads.

## 3. Capture and insert in the existing composer

**Markup and CSS.** The shared composer template in [`public/index.html`](../public/index.html) puts `.msg` and a hidden `type="button"` mic in an input row, with references and attachments above and **Send** in the separate action row. [`board.css`](../public/client/styles/board.css) styles the mic as the trailing edge of the field without overlaying the textarea or its resize corner. The same row at the `720px` mobile breakpoint uses a round `44 × 44` CSS-pixel mic and wraps long status text instead of pushing **Send** out of view. Actual mobile keyboard and safe-area behavior still needs device testing.

**Gestures.** `makeComposer` / `wireComposer` connect the shared control to [`public/client/dictation.js`](../public/client/dictation.js), which owns the live capture state.

- Desktop toggles on `click`, not `pointerdown`; keyboard activation of the mic uses the same path. Touch uses primary `pointerdown` and captures the pointer for off-button release. A touch-generated click cannot toggle a session; `pointercancel` or unexpected loss of capture cancels. Starting and stopping do not move the textarea’s focus.
- The bare `m` handler in [`public/client/board.js`](../public/client/board.js) resolves the current `.active` thread card on keydown, not the last composer or multi-selection. It honors typing, overlay, modifier, and IME guards and ignores repeats. The matching keyup can stop the attempt even if focus has moved into an editor. Shortcuts help describes the new gesture; `m` remains reserved in [`server/plugins/registry.ts`](../server/plugins/registry.ts). Crossroads shortcuts and `Ctrl/⌘+M` are unchanged.
- The original composer and start gesture own the recording until it settles. Escape, page blur/hide/exit, a closed or stopped target, Mobile Back/switch, board clear or snapshot replay, and desktop minimization of the owning card all cancel. Merely moving focus to another desktop card does not redirect a pending final.

**Audio loop.** The gesture starts `getUserMedia` and audio-context setup; if the context is not running after permission is granted, the browser retries `resume()`. The browser opens the socket after capture setup and waits for `ready` before asking the user to speak. [`public/client/dictation-worklet.js`](../public/client/dictation-worklet.js) resamples the actual input rate across blocks, downmixes to mono, clamps, and encodes signed 16-bit little-endian PCM. It uses no `MediaRecorder` and plays no captured audio.

The state is `idle → starting → recording → finalizing → idle`, with cancel and cleanup in any state. Late permission grants stop their tracks; stale callbacks cannot change a later attempt. A stop before capture is ready does not commit empty audio. A normal stop stops all mic tracks immediately and gives the worklet up to 300 ms to flush already captured samples before sending `finish` on the same socket. Cancel drops the tail and closes the socket. Cleanup disconnects nodes and closes the audio context. Plain loopback works; remote capture needs a trusted HTTPS browser context and, if proxied, WebSocket forwarding.

**Draft insertion.** A final result goes only to the same usable composer instance and appends trimmed nonblank text to its **current** draft, preserving edits, previous recordings, attachments, and thread references without moving focus. A one-line draft beginning with `!` or `/` gets a leading space; the draft remains marked as prose even if a later edit removes that space. The owning composer blocks Send during startup, recording, or finalization and refuses to start while a send is in flight. IME candidate Enter is not a Send action. Dictation never joins `inst.pending`, so an existing Send cannot wait for and then submit an unreviewed transcript. The outbound prompt and Pi’s queue/steer handling are unchanged.

## 4. Verify and hand off

### Completed implementation checks

- **Settings and relay.** All 47 cases in [`test/dictation.test.ts`](../test/dictation.test.ts) passed on Node 22.18.0 against both source TypeScript and staged release JavaScript. The suite uses an injected fake connector and loopback WebSocket peers, with no vendor credentials or connections. It checks settings and admission (including proxy origins), tail-before-commit and final/ack ordering, bounded framing and queue accounting, and forced teardown of peers that never acknowledge close. The defaults document also has shape coverage in [`test/settings.test.ts`](../test/settings.test.ts).
- **Browser.** The [browser regression instructions](../test/dictation-browser.md) reproduce the controller/worklet tests and the Firefox run with generated audio. The tests cover the post-permission resume retry, IME candidate Enter, cancellation on clear/snapshot replay and desktop minimization, gestures and draft ownership, and keeping the full status hint and **Send** within the viewport throughout the turn at 320 and 390 CSS pixels. Firefox also checks the served worklet and uses the real browser audio graph; it does not exercise OS microphone permission, physical audio input, or mobile keyboard and inset behavior.
- **Repository wiring.** Both browser modules are in the syntax list in `bin/check.mjs`. The release build copies `public/` verbatim, so the staged asset is also `/client/dictation-worklet.js`.

**Merge gate:** Run `npm run check` (after `npm ci` if needed) using the scope rules in `AGENTS.md`.

### Pending deployment checks

- [ ] **Opt-in paid OpenAI probe.** No paid provider probe was run. Use a disposable clip and the intended API project. Verify stop/final with short speech, a long pause, silence, and delayed event delivery. Record event *types and times*, not audio or transcripts. Measure stop-to-final latency, check for clipped first/last words, and try representative languages and coding vocabulary.
- [ ] **Physical microphone and mobile devices.** No physical microphone or phone was exercised. On real iOS Safari and Android Chrome over trusted HTTPS, verify OS permission, the on-screen keyboard and safe-area insets, app switch/background cancellation, drag-release, and repeated holds. Check that the mic is reachable and that the keyboard, textarea, attachment chips, and **Send** do not jump or overlap. Verify the layout and failure hints with dictation off and on, empty and multiline drafts, attached files, denied permission, and a disconnected provider.
- [ ] **Gemini.** Keep it unavailable until a separate provider probe confirms a reliable final result from its dedicated live transcription path. Do not use conversational output or a silent fallback.

## Future seam, not a dependency

The implementation marks two extension points without depending on them:

- **Provider mapping:** “Keep provider wiring direct; extract a shared adapter only if real duplication warrants it.”
- **Final draft insertion:** “Dictation ends as text here. If Pi supports native audio, attach it at explicit Send instead of inserting a transcript.”

[`server/routes/board/message.ts`](../server/routes/board/message.ts) and [`server/child/run.ts`](../server/child/run.ts) currently pass text and optional images into Pi RPC. Native audio requires a supported input type from the prompt route through queue/steer and session handling to an audio-capable model, or a separately designed route around Pi. Don’t add a placeholder prompt field, store recordings for later, or pass audio as an image. Don’t design an audio-device or remote-peripheral abstraction for this feature.

## Provider and browser references

- OpenAI: [Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription), [client events](https://developers.openai.com/api/reference/resources/realtime/client-events), [API data controls](https://developers.openai.com/api/docs/guides/your-data).
- Google: [Live transcription](https://aistudio.google.com/docs/live-api/live-transcribe), [manual push-to-talk](https://aistudio.google.com/docs/live-api/live-transcribe#manual-vad-push-to-talk), [Live API event ordering](https://aistudio.google.com/api-reference/live#BidiGenerateContentServerContent), [API terms](https://aistudio.google.com/docs/terms).
- Browser: [`getUserMedia`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [`AudioWorklet`](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet), [pointer capture](https://developer.mozilla.org/en-US/docs/Web/API/Element/setPointerCapture), and [Node minimum-version WebSocket header support](https://github.com/nodejs/node/blob/v22.18.0/deps/undici/src/lib/web/websocket/connection.js#L56-L64).
