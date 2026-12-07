import { useCallback, useEffect, useRef, useState } from 'react';
import { apiMode } from '@/api/client';
import { notifySessionLost } from '@/api/session';
import { ApiError } from '@/api/types';
import { IDLE_LEVELS, barLevels, getAudioContext, loadRecorderWorklet, webAudioSupported } from '@/lib/audio/context';
import { SILENCE_STOP_MS, micWatch, secondsLeft, silenceTracker, waveRms, type MicCheck } from '@/lib/audio/silence';
import type * as z from 'zod/mini';
import { HeardSchema, StorySchema, type Heard, type MomentId, type Story } from '@/types/tutor';
import type { RecorderStatus } from './useRecorder';

/**
 * Realtime reply capture: the microphone is downsampled to PCM16 16 kHz by an AudioWorklet and
 * streamed over a WebSocket *while the teacher speaks*. The backend relays it to Sarvam Saaras for
 * live captions, so when they tap Stop (or stay quiet for 5 s) her words are ready at once — nothing
 * to upload. She reads them (and may fix them) before they are sent to be checked.
 *
 * A copy of the same audio is also recorded locally (MediaRecorder). If the stream delivers nothing —
 * antivirus "web shields" and some proxies (common on Windows) let the socket open but break its audio
 * frames — the caller uploads that copy instead (`recording()`), so the reply is never lost.
 *
 * Protocol: backend/src/ai_tutor/api/practice_ws.py. The socket carries the HttpOnly session cookie
 * (same origin), never the uid.
 */

export type StartResult = { ok: true } | { ok: false; reason: 'denied' | 'transport' | 'error'; error?: ApiError };

const CONNECT_TIMEOUT_MS = 8_000;
const RESULT_TIMEOUT_MS = 60_000; // hearing again from the recording, if the stream dropped
const SERVER_CODES: Record<string, ApiError['code']> = {
  conflict: 'conflict',
  not_found: 'not_found',
  forbidden: 'forbidden',
  rate_limited: 'rate_limited',
  unavailable: 'unavailable',
};

export function liveReplySupported(): boolean {
  return (
    apiMode === 'http' &&
    webAudioSupported &&
    typeof AudioWorkletNode === 'function' &&
    typeof WebSocket === 'function' &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

function socketUrl(path: string): string {
  const base = import.meta.env.VITE_API_BASE_URL ? new URL(import.meta.env.VITE_API_BASE_URL) : window.location;
  const scheme = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${base.host}${path}`;
}

interface ServerMessage {
  type: 'ready' | 'live' | 'caption' | 'heard' | 'story' | 'error';
  text?: string;
  heard?: unknown;
  story?: unknown;
  code?: string;
  message?: string;
}

interface CaptureOptions {
  maxDurationMs?: number;
  onMaxDuration?: () => void;
  /** Once she has spoken, called after SILENCE_STOP_MS of quiet (to stop by itself). */
  onSilence?: () => void;
}

/** Hearing a reply to the current line over /ws/practice/{moment}: her words exactly as heard. */
export function useLiveReply(momentId: MomentId, options: CaptureOptions = {}) {
  const capture = useLiveCapture<Heard>(`/ws/practice/${encodeURIComponent(momentId)}`, 'heard', HeardSchema, options);
  return { ...capture, start: (turnId: string) => capture.start({ turnId }) };
}

/** "Tell me what happened" over /ws/story (up to two minutes). */
export function useLiveStory(options: CaptureOptions = {}) {
  const capture = useLiveCapture<Story>('/ws/story', 'story', StorySchema, { maxDurationMs: 120_000, ...options });
  return { ...capture, start: () => capture.start({}) };
}

const serverError = (m: ServerMessage) =>
  new ApiError(m.message || 'Couldn’t hear that just now. Please try again.', 0, SERVER_CODES[m.code ?? ''] ?? 'server');

function useLiveCapture<T>(
  path: string,
  resultKey: 'heard' | 'story',
  schema: z.ZodMiniType<T>,
  { maxDurationMs = 60_000, onMaxDuration, onSilence }: CaptureOptions = {},
) {
  const [status, setStatus] = useState<RecorderStatus>('idle');
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  const [caption, setCaption] = useState('');
  /** Seconds left before the auto-stop while she is quiet (null while she speaks). */
  const [quietLeft, setQuietLeft] = useState<number | null>(null);
  /** Nothing at all is coming from the microphone (see lib/audio/silence.ts). */
  const [micDead, setMicDead] = useState(false);
  const watch = useRef(micWatch());
  const backup = useRef<{ rec: MediaRecorder; chunks: Blob[]; done: Promise<Blob | null> } | null>(null);
  const lastRecording = useRef<Promise<Blob | null>>(Promise.resolve(null));

  const socket = useRef<WebSocket | null>(null);
  const media = useRef<MediaStream | null>(null);
  const nodes = useRef<AudioNode[]>([]);
  const recorder = useRef<AudioWorkletNode | null>(null);
  const frame = useRef<number | null>(null);
  const maxTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ resolve: (r: T) => void; reject: (e: ApiError) => void } | null>(null);
  const onMax = useRef(onMaxDuration);
  const onQuiet = useRef(onSilence);
  useEffect(() => {
    onMax.current = onMaxDuration;
    onQuiet.current = onSilence;
  }, [onMaxDuration, onSilence]);

  /** Stop the microphone and the audio graph (the socket may stay open for the result). */
  const releaseMic = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (maxTimer.current) clearTimeout(maxTimer.current);
    maxTimer.current = null;
    if (recorder.current) recorder.current.port.onmessage = null;
    recorder.current = null;
    // The local copy: finish it before the tracks stop, and keep it for `recording()`.
    const copy = backup.current;
    backup.current = null;
    if (copy) {
      try {
        if (copy.rec.state !== 'inactive') copy.rec.stop();
      } catch {
        /* already stopped */
      }
      lastRecording.current = Promise.race([copy.done, new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000))]);
    }
    for (const node of nodes.current) node.disconnect();
    nodes.current = [];
    media.current?.getTracks().forEach((track) => track.stop());
    media.current = null;
    setLevels(IDLE_LEVELS);
    setQuietLeft(null);
    setMicDead(false);
  }, []);

  const closeSocket = useCallback((cancel: boolean) => {
    const ws = socket.current;
    socket.current = null;
    if (!ws) return;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    if (cancel && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cancel' }));
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000);
  }, []);

  const start = useCallback(
    async (startFields: Record<string, string>): Promise<StartResult> => {
      setStatus('requesting');
      setCaption('');
      watch.current = micWatch();
      lastRecording.current = Promise.resolve(null);
      const context = getAudioContext(); // inside the tap, so the browser lets it start
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        const denied = name === 'NotAllowedError' || name === 'SecurityError';
        setStatus(denied ? 'denied' : 'error');
        return { ok: false, reason: denied ? 'denied' : 'transport' };
      }
      media.current = stream;

      const ws = new WebSocket(socketUrl(path));
      ws.binaryType = 'arraybuffer';
      socket.current = ws;
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new ApiError('timeout', 0, 'network')), CONNECT_TIMEOUT_MS);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'start', ...startFields }));
        ws.onerror = () => reject(new ApiError('socket', 0, 'network'));
        ws.onclose = (e) => {
          if (e.code === 1008) notifySessionLost();
          reject(new ApiError('closed', 0, e.code === 1008 ? 'forbidden' : 'network'));
        };
        ws.onmessage = (e: MessageEvent<string>) => {
          const m = JSON.parse(e.data) as ServerMessage;
          clearTimeout(timer);
          if (m.type === 'ready') resolve();
          else if (m.type === 'error') reject(serverError(m));
        };
      });

      try {
        await Promise.all([ready, loadRecorderWorklet(context)]);
      } catch (err) {
        releaseMic();
        closeSocket(false);
        setStatus('idle');
        const error = err instanceof ApiError ? err : new ApiError('worklet', 0, 'network');
        return error.code === 'network' ? { ok: false, reason: 'transport' } : { ok: false, reason: 'error', error };
      }

      ws.onmessage = (e: MessageEvent<string>) => {
        const m = JSON.parse(e.data) as ServerMessage;
        if (m.type === 'caption' && m.text) setCaption(m.text);
        if (m.type === resultKey) {
          const parsed = schema.safeParse(m[resultKey]);
          if (parsed.success) pending.current?.resolve(parsed.data);
          else pending.current?.reject(new ApiError('The tutor service sent an unexpected response.', 0, 'invalid_response'));
          pending.current = null;
        }
        if (m.type === 'error') {
          pending.current?.reject(serverError(m));
          pending.current = null;
        }
      };
      ws.onclose = () => {
        pending.current?.reject(new ApiError('The connection dropped. Please try again.', 0, 'network'));
        pending.current = null;
      };

      // Mic → analyser (bars) and → worklet (PCM16 16 kHz) → socket. The worklet feeds a muted gain
      // so it keeps running without echoing the mic to the speakers.
      let analyser: AnalyserNode;
      let meter: AnalyserNode;
      try {
        const source = context.createMediaStreamSource(stream);
        analyser = context.createAnalyser();
        analyser.fftSize = 64;
        meter = context.createAnalyser(); // a longer window for loudness (the auto-stop)
        meter.fftSize = 2048;
        const node = new AudioWorkletNode(context, 'pcm-recorder');
        const mute = context.createGain();
        mute.gain.value = 0;
        node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(e.data);
        };
        source.connect(analyser);
        source.connect(meter);
        source.connect(node);
        node.connect(mute).connect(context.destination);
        recorder.current = node;
        nodes.current = [source, analyser, meter, node, mute];
      } catch {
        // Firefox can't connect a microphone whose sample rate differs from the audio context's
        // (common on Windows): record and upload instead.
        releaseMic();
        closeSocket(false);
        setStatus('idle');
        return { ok: false, reason: 'transport' };
      }
      // The local copy, in case the stream never reaches the server.
      if (typeof MediaRecorder !== 'undefined') {
        try {
          const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
          const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
          const chunks: Blob[] = [];
          rec.ondataavailable = (e) => {
            if (e.data.size > 0) chunks.push(e.data);
          };
          const done = new Promise<Blob | null>((resolve) => {
            rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' }) : null);
          });
          rec.start(250);
          backup.current = { rec, chunks, done };
        } catch {
          backup.current = null; // the stream still works without it
        }
      }

      const data = new Uint8Array(analyser.frequencyBinCount);
      const wave = new Float32Array(meter.fftSize);
      const track = silenceTracker();
      let last = 0;
      let shown: number | null = null;
      let stopped = false;
      const tick = (now: number) => {
        if (now - last > 66) {
          last = now;
          setLevels(barLevels(analyser, data));
          const rms = waveRms(meter, wave);
          const { heard, quietMs } = track(rms, now);
          // Only while the audio engine runs: a paused one reads zeros, which isn't a dead microphone.
          if (context.state === 'running') watch.current.update(rms, now, heard);
          else void context.resume().catch(() => undefined);
          const dead = watch.current.deadNow(now);
          setMicDead((was) => (was === dead ? was : dead));
          const left = heard && onQuiet.current ? secondsLeft(quietMs) : null;
          if (left !== shown) setQuietLeft((shown = left));
          if (heard && quietMs >= SILENCE_STOP_MS && !stopped && onQuiet.current) {
            stopped = true;
            onQuiet.current();
          }
        }
        frame.current = requestAnimationFrame(tick);
      };
      frame.current = requestAnimationFrame(tick);
      maxTimer.current = setTimeout(() => onMax.current?.(), maxDurationMs);
      setStatus('recording');
      return { ok: true };
    },
    [closeSocket, maxDurationMs, path, releaseMic, resultKey, schema],
  );

  /** Stop speaking: flush the last audio, ask for the result, resolve with what was heard. */
  const finish = useCallback(async (): Promise<T> => {
    const ws = socket.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      releaseMic();
      setStatus('idle');
      throw new ApiError('The connection dropped. Please try again.', 0, 'network');
    }
    setStatus('stopping');
    recorder.current?.port.postMessage('flush');
    await new Promise((resolve) => setTimeout(resolve, 60)); // let the last chunk arrive
    releaseMic();
    const result = new Promise<T>((resolve, reject) => {
      pending.current = { resolve, reject };
    });
    ws.send(JSON.stringify({ type: 'stop' }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ApiError('Couldn’t hear that just now. Please try again.', 0, 'unavailable')), RESULT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([result, timeout]);
    } finally {
      clearTimeout(timer);
      pending.current = null;
      closeSocket(false);
      setStatus('idle');
    }
  }, [closeSocket, releaseMic]);

  /** Discard the current reply ("Start Over"); nothing is stored. */
  const cancel = useCallback(() => {
    pending.current = null;
    releaseMic();
    closeSocket(true);
    setCaption('');
    setStatus('idle');
  }, [closeSocket, releaseMic]);

  useEffect(
    () => () => {
      pending.current = null;
      releaseMic();
      closeSocket(true);
    },
    [closeSocket, releaseMic],
  );

  /** What the microphone gave during the last recording (did she speak; was it dead). */
  const check = useCallback((): MicCheck => watch.current.result(), []);
  /** The local copy of the last recording (null if the browser couldn't make one). */
  const recording = useCallback((): Promise<Blob | null> => lastRecording.current, []);

  return { status, levels, caption, quietLeft, micDead, check, recording, start, finish, cancel };
}
