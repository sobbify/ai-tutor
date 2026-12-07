/**
 * Auto-stop: once she has started speaking, the recording stops by itself after SILENCE_STOP_MS of
 * quiet (she can always tap Stop sooner). Loudness is the RMS of the microphone's waveform, compared
 * with the room's own background level so a fan or a busy staff room doesn't keep the recording going
 * and a soft voice still counts as speech.
 */

export const SILENCE_STOP_MS = 5_000;
/** Quiet shorter than this is a pause between words: no countdown is shown. */
export const COUNTDOWN_AFTER_MS = 1_500;

const MIN_SPEECH_RMS = 0.03;
const MIN_QUIET_RMS = 0.02;
const SPEECH_OVER_FLOOR = 2.5;
const QUIET_OVER_FLOOR = 1.8;
/** This much sound in a row counts as speech (a click or a cough doesn't). */
const SPEECH_MS = 250;

/** RMS (0–1) of an analyser's current waveform (float samples: bytes would round quiet sound to 0). */
export function waveRms(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const x of buffer) sum += x * x;
  return buffer.length ? Math.sqrt(sum / buffer.length) : 0;
}

/**
 * A dead microphone: the browser records, but every sample is (almost exactly) zero. On Windows this is
 * what happens when microphone access for desktop apps is off in Privacy settings, the wrong input is
 * the default, or a laptop's mute key is on: no error, just silence, so Saaras can't hear anything.
 * A working mic always picks up some room noise, far above this.
 */
export const DEAD_MIC_RMS = 1e-5;
export const DEAD_MIC_AFTER_MS = 2_500;

/** What the microphone gave during one recording. */
export interface MicCheck {
  /** She spoke (by the silence tracker). */
  heardSpeech: boolean;
  /** Nothing at all came from the microphone (see DEAD_MIC_RMS). */
  dead: boolean;
}

export function micWatch() {
  let peak = 0;
  let since: number | null = null;
  let last = 0;
  let heard = false;
  return {
    update(rms: number, now: number, speech: boolean) {
      since ??= now;
      last = now;
      peak = Math.max(peak, rms);
      heard ||= speech;
    },
    /** Dead so far (only once it has listened long enough to tell). */
    deadNow(now: number): boolean {
      return since !== null && now - since >= DEAD_MIC_AFTER_MS && peak < DEAD_MIC_RMS;
    },
    result(): MicCheck {
      // A very short recording may be over before the microphone has even started: never "dead" then.
      return { heardSpeech: heard, dead: since !== null && last - since >= 1_000 && peak < DEAD_MIC_RMS };
    },
  };
}

export interface SilenceState {
  /** She has started speaking. */
  heard: boolean;
  /** How long it has been quiet since she last spoke (0 while she speaks, or before she starts). */
  quietMs: number;
}

/** Feed it the loudness every frame; it says whether she has spoken and how long it's been quiet. */
export function silenceTracker() {
  let floor = Number.POSITIVE_INFINITY;
  let loudSince: number | null = null;
  let heard = false;
  let lastLoud = 0;

  return (rms: number, now: number): SilenceState => {
    // The background level: follows quiet moments down at once, and drifts up slowly.
    floor = Math.min(Number.isFinite(floor) ? floor * 1.003 : rms, rms);
    const speech = rms > Math.max(MIN_SPEECH_RMS, floor * SPEECH_OVER_FLOOR);
    const quiet = rms < Math.max(MIN_QUIET_RMS, floor * QUIET_OVER_FLOOR);
    if (speech) {
      loudSince ??= now;
      if (now - loudSince >= SPEECH_MS) heard = true;
      lastLoud = now;
    } else {
      loudSince = null;
      if (!quiet && heard) lastLoud = now; // between quiet and speech: still talking softly
    }
    return { heard, quietMs: heard ? Math.max(0, now - lastLoud) : 0 };
  };
}

/** Whole seconds left before the auto-stop, once the quiet is long enough to show; else null. */
export function secondsLeft(quietMs: number): number | null {
  if (quietMs < COUNTDOWN_AFTER_MS) return null;
  return Math.max(0, Math.ceil((SILENCE_STOP_MS - quietMs) / 1000));
}
