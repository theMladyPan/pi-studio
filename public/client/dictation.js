import { dictationLanguagesFor, readDictationLanguage } from "./dictation-preference.js";
const WORKLET = new URL("./dictation-worklet.js", import.meta.url);
const MAX_SECONDS = 60;
const MAX_BUFFERED = 128 * 1024;
const TAIL_MS = 300;
const MIC_TAP_MS = 300;
const STOP_HINT = {
  click: "click the mic to stop",
  tap: "tap the mic to stop",
  key: "release M to stop",
  pointer: "release the mic to stop",
};
const ERRORS = new Map([
  ["not-configured", "dictation is not configured"],
  ["missing-key", "the transcription key is missing"],
  ["network", "dictation connection lost"],
  ["too-short", "recording too short — use the mic longer"],
  ["invalid-audio", "the transcription service could not read the recording"],
  ["no-speech", "no speech recognized"],
  ["timeout", "dictation timed out"],
  ["capacity", "dictation is busy — try again later"],
]);

/** A tab owns at most one attempt. A gesture can finish only the attempt it started. */
export function createDictation({ workspace, canStart, onStatus, onFinal }) {
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  const available = Boolean(
    workspace && globalThis.isSecureContext && globalThis.navigator?.mediaDevices?.getUserMedia &&
    Context && "audioWorklet" in Context.prototype && globalThis.AudioWorkletNode && globalThis.WebSocket,
  );
  let active = null;

  function state(attempt, phase, hint) {
    attempt.phase = phase;
    onStatus(attempt.owner, phase, hint);
  }

  function wait(attempt, ms, next) {
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(() => {
      if (active === attempt) next();
    }, ms);
  }

  function stopTracks(attempt) {
    const stream = attempt.stream;
    attempt.stream = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
  }

  function closeAudio(attempt) {
    stopTracks(attempt);
    attempt.source?.disconnect();
    attempt.node?.disconnect();
    attempt.node?.port.close();
    if (attempt.context) void attempt.context.close().catch(() => {});
    attempt.source = attempt.node = attempt.context = null;
  }

  function settle(attempt, hint = "", bad = false) {
    if (active !== attempt) return;
    active = null;
    clearTimeout(attempt.timer);
    closeAudio(attempt);
    if (attempt.socket?.readyState < WebSocket.CLOSING) attempt.socket.close();
    attempt.releaseCapture?.();
    onStatus(attempt.owner, "idle", hint, bad);
  }

  function send(attempt, frame) {
    const message = JSON.stringify(frame);
    const ws = attempt.socket;
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount + message.length <= MAX_BUFFERED) {
      try {
        ws.send(message);
        return true;
      } catch {
        // The socket may have closed while capture was draining.
      }
    }
    settle(attempt, "dictation connection lost or too slow", true);
    return false;
  }

  function finalizing(attempt) {
    stopTracks(attempt);
    attempt.source.disconnect();
    attempt.source = null;
    state(attempt, "finalizing", "transcribing…");
  }

  function stop(attempt) {
    if (attempt.phase === "starting") return settle(attempt);
    if (attempt.phase !== "recording") return;
    finalizing(attempt);
    // The port delivers the already queued chunks and the short tail before the flush acknowledgment.
    attempt.node.port.postMessage("flush");
    wait(attempt, TAIL_MS, () => settle(attempt, "could not finish reading the microphone", true));
  }

  function receiveAudio(attempt, { data }) {
    if (active !== attempt || attempt.finished) return;
    if (data.type === "pcm") {
      const bytes = new Uint8Array(data.buffer);
      if (send(attempt, { type: "audio", pcm: btoa(String.fromCharCode(...bytes)) })) attempt.sent = true;
    } else if (data.type === "flushed") {
      // The worklet can hit its sample cap before the user's release or the wall clock limit.
      if (attempt.phase === "recording") finalizing(attempt);
      closeAudio(attempt);
      if (!attempt.sent) return settle(attempt, "no speech recorded", true);
      attempt.finished = send(attempt, { type: "finish" });
      if (attempt.finished) wait(attempt, 11_000, () => settle(attempt, "dictation timed out", true));
    }
  }

  function record(attempt, sampleRate) {
    const context = attempt.context;
    try {
      attempt.node = new AudioWorkletNode(context, "studio-dictation", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { targetRate: sampleRate, maxSeconds: MAX_SECONDS },
      });
      const node = attempt.node;
      node.port.onmessage = (event) => receiveAudio(attempt, event);
      node.addEventListener("processorerror", () => {
        if (attempt.node === node) settle(attempt, "could not read the microphone", true);
      });
      attempt.source = context.createMediaStreamSource(attempt.stream);
      attempt.source.connect(attempt.node);
      // The worklet writes nothing to its output, so the active graph renders only silence.
      attempt.node.connect(context.destination);
    } catch {
      settle(attempt, "could not start microphone capture", true);
      return;
    }
    state(attempt, "recording", `recording · ${STOP_HINT[attempt.gesture]}`);
    wait(attempt, MAX_SECONDS * 1000, () => stop(attempt));
  }

  function connect(attempt) {
    const url = new URL("/dictation", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("workspace", workspace);
    // The attempt's language snapshot: a change made while recording lands on the next attempt.
    if (attempt.languages.length) url.searchParams.set("languages", attempt.languages.join(","));
    const ws = (attempt.socket = new WebSocket(url));
    const disconnected = () => settle(attempt, "dictation connection lost", true);
    ws.addEventListener("close", disconnected);
    ws.addEventListener("error", disconnected);
    ws.addEventListener("message", ({ data }) => {
      if (active !== attempt) return;
      let message;
      try {
        if (typeof data === "string") message = JSON.parse(data);
      } catch {
        // A bad frame is a failed attempt, not a transcript.
      }
      if (message?.type === "ready" && attempt.phase === "starting" && [16000, 24000].includes(message.sampleRate)) {
        record(attempt, message.sampleRate);
      } else if (message?.type === "final" && attempt.finished && typeof message.text === "string") {
        const text = message.text.trim();
        if (!text) settle(attempt, "no speech recognized", true);
        else settle(attempt, onFinal(attempt.owner, text) ? "transcript added · review and send" : "");
      } else if (message?.type === "error") {
        settle(attempt, ERRORS.get(message.code) ?? "transcription failed", true);
      } else {
        settle(attempt, "unexpected dictation response", true);
      }
    });
    wait(attempt, 9_000, () => settle(attempt, "dictation setup timed out", true));
  }

  async function prepare(attempt) {
    try {
      // Start both browser permission/audio setup from the gesture. Don't dial during a permission prompt.
      const context = (attempt.context = new Context());
      const capture = navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 } } }).then(async (stream) => {
        if (active !== attempt) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        attempt.stream = stream;
        for (const track of stream.getAudioTracks()) {
          track.addEventListener("ended", () => {
            if (attempt.stream === stream) settle(attempt, "microphone disconnected", true);
          }, { once: true });
        }
        // The gesture-time resume can still be pending after the browser grants permission.
        if (context.state !== "running") await context.resume();
      });
      void context.resume().catch(() => {});
      await Promise.all([capture, context.audioWorklet.addModule(WORKLET.href)]);
      if (active === attempt) connect(attempt);
    } catch (error) {
      settle(attempt, error?.name === "NotAllowedError" ? "microphone permission denied" : "could not start dictation", true);
    }
  }

  function start(owner, gesture, id, releaseCapture) {
    if (!available || active || !canStart(owner)) return false;
    const attempt = (active = { owner, gesture, id, releaseCapture, languages: dictationLanguagesFor(readDictationLanguage()) });
    state(attempt, "starting", "waiting for microphone and transcription…");
    wait(attempt, 30_000, () => settle(attempt, "microphone setup timed out", true));
    void prepare(attempt);
    return true;
  }

  function held(gesture, id, owner = active?.owner) {
    return active?.gesture === gesture && active.id === id && active.owner === owner && !active.released ? active : null;
  }

  function release(gesture, id, owner) {
    const attempt = held(gesture, id, owner);
    if (!attempt) return false;
    attempt.released = true;
    stop(attempt);
    return true;
  }

  function bindButton(owner, button, mobileOn) {
    let pointerClick = false;
    let press = null;
    button.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      // Keep the textarea's caret and the mobile keyboard where the user left them.
      event.preventDefault();
      pointerClick = mobileOn() || event.pointerType === "touch";
      const stopping = active?.owner === owner && active.gesture === "tap";
      if (!pointerClick || (active ? !stopping : !available || !canStart(owner))) return;
      const pointer = event.pointerId;
      try {
        button.setPointerCapture(pointer);
      } catch {
        return; // A hold whose release can't be observed must not start capture.
      }
      const releaseCapture = () => {
        if (button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer);
      };
      // Start on press so a hold doesn't lose its first words. A short in-button release
      // converts that same attempt into a toggle, even while permission is pending.
      if (!stopping && !start(owner, "pointer", pointer, releaseCapture)) return releaseCapture();
      if (active) press = { pointer, at: event.timeStamp, attempt: active, stopping, releaseCapture };
    });
    button.addEventListener("pointerup", (event) => {
      if (press?.pointer !== event.pointerId) return;
      const { at, attempt, stopping, releaseCapture } = press;
      press = null;
      if (active !== attempt) return;
      const { left, right, top, bottom } = button.getBoundingClientRect();
      const tap = event.timeStamp - at < MIC_TAP_MS &&
        event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom;
      if (stopping) {
        if (tap) stop(attempt);
      } else if (tap && (attempt.phase === "starting" || attempt.phase === "recording")) {
        attempt.gesture = "tap";
        attempt.releaseCapture = null;
        releaseCapture();
        // Touch activation can arrive on pointerup rather than on pointerdown.
        if (attempt.context && attempt.context.state !== "running") void attempt.context.resume().catch(() => {});
        if (attempt.phase === "recording") state(attempt, "recording", `recording · ${STOP_HINT.tap}`);
      } else {
        release("pointer", event.pointerId, owner);
      }
    });
    const interrupt = (event) => {
      if (press?.pointer !== event.pointerId) return;
      const { attempt, stopping } = press;
      press = null;
      if (!stopping && active === attempt && !attempt.released) settle(attempt);
    };
    button.addEventListener("pointercancel", interrupt);
    button.addEventListener("lostpointercapture", interrupt);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) event.preventDefault();
      else pointerClick = false;
    });
    button.addEventListener("click", (event) => {
      if (pointerClick || event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents || (mobileOn() && event.detail)) {
        pointerClick = false;
        return;
      }
      if (!active) start(owner, "click");
      else if (active.owner === owner && active.gesture === "click") stop(active);
    });
  }

  return {
    available,
    owns: (owner) => active?.owner === owner,
    bindButton,
    pressKey: (owner, key) => start(owner, "key", key),
    releaseKey: (key) => release("key", key),
    cancel(owner = active?.owner) {
      if (active && active.owner === owner) settle(active);
    },
  };
}
