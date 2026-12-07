import { apiMode } from '@/api/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { SILENCE_STOP_MS, micWatch, secondsLeft, silenceTracker, waveRms, type MicCheck } from '@/lib/audio/silence';

export type RecorderStatus = 'idle' | 'requesting' | 'recording' | 'stopping' | 'denied' | 'unsupported' | 'error';

export interface RecordingResult {
  audio: Blob | null;
  /** Browser transcript when the Web Speech API is available, else null. */
  transcript: string | null;
}

// Minimal typings for the (still prefixed) Web Speech recognition API.
interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

const BAR_COUNT = 5;
/** The microphone prompt or device can hang: give up after this and let her try again. */
const MIC_TIMEOUT_MS = 15_000;
/** Never wait longer than this for the recorder to hand over its last audio. */
const STOP_TIMEOUT_MS = 3_000;
const IDLE_LEVELS = [0.35, 0.6, 0.8, 1, 0.5];
const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];

function recognitionCtor(): RecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function recordingSupported(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined';
}

/**
 * Microphone capture: MediaRecorder for the audio sent to the backend, an AnalyserNode for the
 * live "Listening…" bars, and (where available) browser speech-to-text as a transcript hint.
 * Everything is released on stop, cancel and unmount.
 *
 * The browser's speech-to-text tidies and autocorrects what it hears, so with the real backend its
 * words are never shown: her words on screen always come from Saaras (verbatim). It is only shown in
 * the demo build, which has no server to listen with.
 */
/** Only the demo build shows the browser's own (autocorrected) words while she speaks. */
const SHOW_BROWSER_WORDS = apiMode === 'mock';

export function useRecorder({
  maxDurationMs = 60_000,
  onMaxDuration,
  onSilence,
}: {
  maxDurationMs?: number;
  onMaxDuration?: () => void;
  /** Once she has spoken, called after SILENCE_STOP_MS of quiet (to stop by itself). */
  onSilence?: () => void;
} = {}) {
  const [status, setStatus] = useState<RecorderStatus>(() => (recordingSupported() ? 'idle' : 'unsupported'));
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  /** Seconds left before the auto-stop while she is quiet (null while she speaks). */
  const [quietLeft, setQuietLeft] = useState<number | null>(null);
  /** Nothing at all is coming from the microphone (see lib/audio/silence.ts). */
  const [micDead, setMicDead] = useState(false);
  const watch = useRef(micWatch());
  /** Live words while she speaks (browser speech-to-text, where available): final + interim. */
  const [caption, setCaption] = useState('');

  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const audioCtx = useRef<AudioContext | null>(null);
  const frame = useRef<number | null>(null);
  const maxTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recognition = useRef<Recognition | null>(null);
  const transcript = useRef<string[]>([]);
  const recognitionEnded = useRef<Promise<void>>(Promise.resolve());
  const onMax = useRef(onMaxDuration);
  const onQuiet = useRef(onSilence);
  useEffect(() => {
    onMax.current = onMaxDuration;
    onQuiet.current = onSilence;
  }, [onMaxDuration, onSilence]);

  const release = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (maxTimer.current) clearTimeout(maxTimer.current);
    maxTimer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    void audioCtx.current?.close().catch(() => undefined);
    audioCtx.current = null;
    setLevels(IDLE_LEVELS);
    setQuietLeft(null);
    setMicDead(false);
  }, []);

  const startMeter = useCallback((media: MediaStream) => {
    try {
      // At the microphone's own sample rate: Firefox can't connect a microphone to a context running
      // at another rate (common on Windows), which would leave the meter and the auto-stop dead.
      const rate = media.getAudioTracks()[0]?.getSettings().sampleRate;
      let ctx: AudioContext;
      try {
        ctx = rate ? new AudioContext({ sampleRate: rate }) : new AudioContext();
      } catch {
        ctx = new AudioContext();
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      const meter = ctx.createAnalyser(); // a longer window for loudness (the auto-stop)
      meter.fftSize = 2048;
      const source = ctx.createMediaStreamSource(media);
      source.connect(analyser);
      source.connect(meter);
      audioCtx.current = ctx;
      const data = new Uint8Array(analyser.frequencyBinCount);
      const wave = new Float32Array(meter.fftSize);
      const track = silenceTracker();
      let last = 0;
      let shown: number | null = null;
      let stopped = false;
      const tick = (now: number) => {
        if (now - last > 66) {
          last = now;
          const rms = waveRms(meter, wave);
          const { heard, quietMs } = track(rms, now);
          // Only while the audio engine runs: a paused one reads zeros, which isn't a dead microphone.
          if (ctx.state === 'running') watch.current.update(rms, now, heard);
          else void ctx.resume().catch(() => undefined);
          const dead = watch.current.deadNow(now);
          setMicDead((was) => (was === dead ? was : dead));
          const left = heard && onQuiet.current ? secondsLeft(quietMs) : null;
          if (left !== shown) setQuietLeft((shown = left));
          if (heard && quietMs >= SILENCE_STOP_MS && !stopped && onQuiet.current) {
            stopped = true;
            onQuiet.current();
          }
          analyser.getByteFrequencyData(data);
          const band = Math.floor(data.length / BAR_COUNT);
          setLevels(
            Array.from({ length: BAR_COUNT }, (_, i) => {
              let sum = 0;
              for (let j = i * band; j < (i + 1) * band; j++) sum += data[j] ?? 0;
              return Math.max(0.25, Math.min(1, sum / band / 160));
            }),
          );
        }
        frame.current = requestAnimationFrame(tick);
      };
      frame.current = requestAnimationFrame(tick);
    } catch {
      /* the meter is decorative (and the auto-stop optional); recording still works without it */
    }
  }, []);

  const startRecognition = useCallback(() => {
    const Ctor = recognitionCtor();
    transcript.current = [];
    setCaption('');
    if (!Ctor) return;
    try {
      const rec = new Ctor();
      rec.lang = 'en-IN';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const result = e.results[i];
          if (result?.isFinal) transcript.current.push(result[0].transcript.trim());
          else if (result) interim += result[0].transcript;
        }
        if (SHOW_BROWSER_WORDS) setCaption([...transcript.current, interim.trim()].filter(Boolean).join(' '));
      };
      recognitionEnded.current = new Promise((resolve) => {
        rec.onend = () => resolve();
        rec.onerror = () => resolve();
      });
      rec.start();
      recognition.current = rec;
    } catch {
      recognition.current = null;
    }
  }, []);

  const start = useCallback(async () => {
    if (!recordingSupported()) {
      setStatus('unsupported');
      return;
    }
    setStatus('requesting');
    watch.current = micWatch();
    let media: MediaStream;
    try {
      const asked = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DOMException('The microphone did not start', 'TimeoutError')), MIC_TIMEOUT_MS);
      });
      try {
        media = await Promise.race([asked, timeout]);
      } finally {
        clearTimeout(timer);
      }
      // A late answer to a prompt we gave up on: let the microphone go at once.
      void asked.then((late) => {
        if (late !== media) late.getTracks().forEach((track) => track.stop());
      }).catch(() => undefined);
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      setStatus(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'error');
      return;
    }
    stream.current = media;
    chunks.current = [];
    let rec: MediaRecorder;
    try {
      const mimeType = MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
      rec = new MediaRecorder(media, mimeType ? { mimeType } : undefined);
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.current.push(e.data);
      };
      rec.start(250);
    } catch {
      release();
      setStatus('error');
      return;
    }
    // The microphone can drop out mid-answer (another app takes it, a headset is unplugged): finish
    // with what was recorded instead of waiting for a Stop that can never complete.
    const dropped = () => {
      if (recorder.current === rec) onMax.current?.();
    };
    rec.onerror = dropped;
    media.getAudioTracks().forEach((track) => track.addEventListener('ended', dropped));
    recorder.current = rec;
    startMeter(media);
    startRecognition();
    maxTimer.current = setTimeout(() => onMax.current?.(), maxDurationMs);
    setStatus('recording');
  }, [maxDurationMs, release, startMeter, startRecognition]);

  const stop = useCallback(async (): Promise<RecordingResult> => {
    const rec = recorder.current;
    if (!rec) return { audio: null, transcript: null };
    setStatus('stopping');
    // If the recorder already stopped by itself, "stop" never fires again: don't wait for it.
    const stopped =
      rec.state === 'inactive'
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            rec.onstop = () => resolve();
            try {
              rec.stop();
            } catch {
              resolve();
            }
          });
    recognition.current?.stop();
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    await Promise.all([Promise.race([stopped, wait(STOP_TIMEOUT_MS)]), Promise.race([recognitionEnded.current, wait(1500)])]);
    recorder.current = null;
    recognition.current = null;
    release();
    const audio = chunks.current.length ? new Blob(chunks.current, { type: rec.mimeType || 'audio/webm' }) : null;
    const text = transcript.current.join(' ').trim();
    setStatus('idle');
    return { audio, transcript: text || null };
  }, [release]);

  /** Discard the current recording ("Start Over"). */
  const cancel = useCallback(() => {
    const rec = recorder.current;
    if (rec) {
      rec.onstop = null;
      if (rec.state !== 'inactive') rec.stop();
    }
    recognition.current?.abort();
    recorder.current = null;
    recognition.current = null;
    chunks.current = [];
    release();
    setStatus(recordingSupported() ? 'idle' : 'unsupported');
  }, [release]);

  useEffect(
    () => () => {
      recognition.current?.abort();
      if (recorder.current?.state === 'recording') recorder.current.stop();
      release();
    },
    [release],
  );

  /** What the microphone gave during the last recording (did she speak; was it dead). */
  const check = useCallback((): MicCheck => watch.current.result(), []);

  return { status, levels, caption, quietLeft, micDead, check, start, stop, cancel };
}
