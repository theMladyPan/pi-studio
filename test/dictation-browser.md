# Dictation browser regression checks

Run from the repository root with Node 22.18 or newer:

```sh
node --test test/dictation-browser.test.ts
```

This is part of `npm run check` and needs neither Firefox nor credentials. It runs the served controller against controlled microphone, relay, and timer events, and runs the worklet in an isolated worklet-like global. It verifies PCM at both 44.1/48 kHz input and 16/24 kHz output, including clipping, downmixing, resampling across render blocks, and tail order. It also checks that a pending audio resume is retried after permission, that holds released before permission do not latch, and that stale callbacks cannot revive a cancelled attempt.

## Run the board in Firefox

Install Firefox with WebDriver BiDi support (tested with Firefox 161), then run:

```sh
PI_STUDIO_FIREFOX_TEST=1 node --test test/dictation-browser.firefox.mjs
```

Set `FIREFOX_BIN` if Firefox is not on `PATH`. The fixture starts a disposable Firefox profile and daemon on loopback. Board events and the dictation relay are faked in the page; no vendor connection, actual microphone, provider credential, or Pi thread is needed. Firefox renders the real board and streams a generated tone through the real audio graph and served worklet. The checks exercise desktop clicks and keyboard holds, touch tap-to-toggle and holds with drag-release, draft ownership, explicit Send with a reference and image, command protection, and the composer at 320/390 CSS pixels and 80% desktop board zoom.

At both mobile widths the fixture checks that the full status hint and Send stay inside the viewport through startup, recording, finalization, and idle. It also checks that IME candidate Enter does not send, a short tap can stay on through permission or be turned off by a second tap before permission, and clear, snapshot replay, and desktop minimization cancel the owning attempt.

## Still needs a real device or source

- On iOS Safari and Android Chrome over trusted HTTPS, verify the OS permission prompt, the on-screen keyboard and safe-area insets, app switch/background cancellation, drag-release, and repeated holds. Firefox's narrow viewport and pointer input do not test those OS behaviors.
- The generated tone proves capture and PCM flow, not physical-mic behavior, speech quality, clipping of first/last words, or stop-to-final latency. Use an opt-in real source and provider for the [provider probe](../docs/audio-dictation-plan.md#4-verify-and-hand-off).
