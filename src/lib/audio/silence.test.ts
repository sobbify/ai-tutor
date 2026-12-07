import { describe, expect, it } from 'vitest';
import { SILENCE_STOP_MS, micWatch, secondsLeft, silenceTracker } from './silence';

/** Feed the tracker a loudness level for a while, a frame every 66 ms (as the hooks do). */
function feed(track: ReturnType<typeof silenceTracker>, from: number, ms: number, rms: number) {
  let state = track(rms, from);
  for (let t = from; t <= from + ms; t += 66) state = track(rms, t);
  return state;
}

describe('auto-stop after 5 s of quiet', () => {
  it('waits for her to start speaking, then counts the quiet after she stops', () => {
    const track = silenceTracker();
    // A quiet room before she speaks: never stops by itself (she may be thinking).
    expect(feed(track, 0, 8_000, 0.01)).toEqual({ heard: false, quietMs: 0 });
    // She speaks for two seconds.
    expect(feed(track, 8_100, 2_000, 0.2)).toEqual({ heard: true, quietMs: 0 });
    // Then quiet: the countdown appears after a short pause, and it stops after 5 s.
    const pause = feed(track, 10_200, 1_000, 0.01);
    expect(pause.quietMs).toBeLessThan(1_500);
    expect(secondsLeft(pause.quietMs)).toBeNull(); // a pause between words: no countdown
    const quiet = feed(track, 11_266, 4_000, 0.01);
    expect(quiet.quietMs).toBeGreaterThanOrEqual(SILENCE_STOP_MS);
    expect(secondsLeft(quiet.quietMs)).toBe(0);
  });

  it('a click or cough is not speech, and talking again resets the quiet', () => {
    const track = silenceTracker();
    feed(track, 0, 1_000, 0.01);
    expect(feed(track, 1_100, 100, 0.3).heard).toBe(false); // 0.1 s of sound
    feed(track, 1_300, 1_000, 0.2);
    expect(feed(track, 2_400, 3_000, 0.01).quietMs).toBeGreaterThan(2_500);
    expect(feed(track, 5_500, 500, 0.2).quietMs).toBe(0);
  });

  it('a steady background noise counts as quiet once she has spoken', () => {
    const track = silenceTracker();
    feed(track, 0, 2_000, 0.04); // a fan
    feed(track, 2_100, 2_000, 0.3);
    expect(feed(track, 4_200, 5_200, 0.04).quietMs).toBeGreaterThanOrEqual(SILENCE_STOP_MS);
  });

  it('shows whole seconds left', () => {
    expect(secondsLeft(500)).toBeNull();
    expect(secondsLeft(1_600)).toBe(4);
    expect(secondsLeft(4_100)).toBe(1);
    expect(secondsLeft(6_000)).toBe(0);
  });
});

describe('a dead microphone (Windows privacy settings, the wrong input, a mute key)', () => {
  it('is told apart from a quiet room, but never on a recording too short to tell', () => {
    const dead = micWatch();
    for (let t = 0; t <= 3_000; t += 66) dead.update(0, t, false);
    expect(dead.deadNow(3_000)).toBe(true);
    expect(dead.result()).toEqual({ heardSpeech: false, dead: true });

    const quietRoom = micWatch(); // noise suppression keeps a quiet room very low, but never at zero
    for (let t = 0; t <= 3_000; t += 66) quietRoom.update(0.0004, t, false);
    expect(quietRoom.deadNow(3_000)).toBe(false);
    expect(quietRoom.result().dead).toBe(false);

    const tap = micWatch(); // a quick tap: over before the microphone started
    for (let t = 0; t <= 400; t += 66) tap.update(0, t, false);
    expect(tap.result().dead).toBe(false);
    expect(tap.deadNow(400)).toBe(false);
  });
});
