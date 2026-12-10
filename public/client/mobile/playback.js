/** Speak only on an explicit call from a reply's Listen control. */
export function createPlayback(onChange) {
  let active = null;

  function stop(message = "") {
    if (!active) return;
    const { owner, synth } = active;
    active = null;
    try { synth.cancel(); } catch { /* The voice service may have shut down. */ }
    onChange(owner, false, message);
  }

  function toggle(owner, text) {
    if (active?.owner === owner) return stop("Playback stopped.");
    stop();
    const { speechSynthesis: synth, SpeechSynthesisUtterance: Utterance } = globalThis;
    if (!synth || !Utterance) return onChange(owner, false, "Playback is unavailable in this browser.");
    try {
      const voices = synth.getVoices();
      const local = voices.filter((voice) => voice.localService === true);
      if (!local.length) {
        return onChange(owner, false, voices.length
          ? "No on-device voice is available."
          : "On-device voices are still loading or unavailable. Try Listen again.");
      }
      const language = document.documentElement.lang.toLowerCase().split("-")[0];
      const voice = local.find((voice) => voice.lang?.toLowerCase().split("-")[0] === language) ?? local[0];
      const utterance = new Utterance(text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      const attempt = (active = { owner, synth, utterance });
      const finish = (message) => {
        if (active !== attempt) return;
        active = null;
        onChange(owner, false, message);
      };
      utterance.onend = () => finish("");
      utterance.onerror = () => finish("Playback failed. You can still read the reply.");
      onChange(owner, true, "");
      synth.speak(utterance);
    } catch {
      if (active?.owner === owner) stop("Playback failed. You can still read the reply.");
      else onChange(owner, false, "Playback failed. You can still read the reply.");
    }
  }

  return { toggle, stop, owns: (owner) => active?.owner === owner };
}
