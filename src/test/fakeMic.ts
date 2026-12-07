import { useEffect, useState } from 'react';
import type { RecorderStatus, RecordingResult } from '@/hooks/useRecorder';

/**
 * The browser microphone isn't available in jsdom: tests drive the recorder by hand. Use with
 * `vi.mock('@/hooks/useRecorder', () => import('@/test/fakeMic'))`.
 */
export const fakeMic = {
  /** What the browser "heard" on the next stop (null: no speech-to-text). */
  transcript: null as string | null,
  /** What pressing the mic leads to. */
  outcome: 'recording' as RecorderStatus,
  /** Seconds left before the auto-stop, as the recorder would show while she is quiet. */
  quietLeft: null as number | null,
  /** The microphone gives nothing at all (on Windows: privacy settings, the wrong input, a mute key). */
  dead: false,
  /** The page's auto-stop (5 s of quiet after she spoke): `silence()` sets it off. */
  onSilence: undefined as (() => void) | undefined,
  silence() {
    this.onSilence?.();
  },
  reset() {
    this.transcript = null;
    this.outcome = 'recording';
    this.quietLeft = null;
    this.dead = false;
    this.onSilence = undefined;
  },
};

export function useRecorder({ onSilence }: { onSilence?: () => void } = {}) {
  const [status, setStatus] = useState<RecorderStatus>('idle');
  useEffect(() => {
    fakeMic.onSilence = onSilence;
  }, [onSilence]);
  return {
    status,
    caption: '',
    levels: [0.5, 0.5, 0.5, 0.5, 0.5],
    quietLeft: status === 'recording' ? fakeMic.quietLeft : null,
    micDead: status === 'recording' && fakeMic.dead,
    check: () => ({ heardSpeech: !fakeMic.dead, dead: fakeMic.dead }),
    start: async () => setStatus(fakeMic.outcome),
    stop: async (): Promise<RecordingResult> => {
      setStatus('idle');
      return { audio: null, transcript: fakeMic.transcript };
    },
    cancel: () => setStatus('idle'),
  };
}
