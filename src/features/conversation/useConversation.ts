import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, type SubmitReplyInput } from '@/api/types';
import { useApplyReply, useApplyRun, useListen, useMoment, useRun, useStartRun, useSubmitReply } from '@/hooks/queries';
import { useLocationState } from '@/hooks/useLocationState';
import { liveReplySupported, useLiveReply } from '@/hooks/useLiveReply';
import { useRecorder } from '@/hooks/useRecorder';
import { prefetchVoice } from '@/lib/audio/voice';
import { newReplyId } from '@/lib/replyId';
import { useSpeech } from '@/lib/speech';
import { runTurns, type Heard, type MomentId, type Reply, type Run } from '@/types/tutor';
import { buzz } from '@/lib/haptics';

/**
 * - `turn`       parent line playing / waiting for the teacher (03, 04, 10, 15)
 * - `requesting` waiting for microphone permission (05)
 * - `listening`  recording; it stops when she taps Stop, or by itself after 5 s of quiet (06)
 * - `hearing`    the recording is being turned into words
 * - `review`     her words exactly as heard: she can fix anything misheard, then send them (or record again)
 * - `checking`   her words sent, waiting for feedback
 * - `feedback`   the line is done: "Well said!", or her reply corrected (and the parent's extra question)
 * - `redirect`   her words weren't a reply to the parent (or were rude): a text asks her to say it again
 * - `not-heard`  nothing usable was captured
 */
export type ConversationPhase = 'turn' | 'requesting' | 'listening' | 'hearing' | 'review' | 'checking' | 'feedback' | 'redirect' | 'not-heard';

export interface JustFinishedState {
  justFinished: true;
}

/** Navigation state into the conversation: `quick` = "Rehearse now" (first 3 lines). */
export interface StartState {
  quick?: boolean;
}

/**
 * How the reply reaches the backend:
 * - `live`   streamed while speaking over the realtime socket (Sarvam Saaras captions; her words soon after Stop)
 * - `upload` recorded, then uploaded when the teacher stops (demo build, or when sockets are blocked)
 */
type CaptureMode = 'live' | 'upload';

const parentSpeechId = (turnId: string) => `parent:${turnId}`;
const RESEND_DELAY_MS = 1500;

/** What the parent says for line `index` of a run: her adaptive reply after the line before, else the script. */
export function parentLineAt(run: Run | null | undefined, index: number, scripted: string): string {
  if (!run || index <= 0) return scripted;
  const before = run.replies.find((r) => r.turnId === run.turnIds[index - 1]);
  const done = before?.outcome === 'next' || before?.outcome === 'corrected' || (before && !before.outcome);
  return (done && before?.followUp) || scripted;
}

export function useConversation(momentId: MomentId) {
  const navigate = useNavigate();
  const moment = useMoment(momentId);
  const runQuery = useRun(momentId);
  const startRun = useStartRun(momentId);
  const submit = useSubmitReply(momentId);
  const listen = useListen(momentId);
  const applyReply = useApplyReply();
  const applyRun = useApplyRun(momentId);
  const speak = useSpeech((s) => s.speak);
  const stopSpeech = useSpeech((s) => s.stop);
  const quick = useLocationState<StartState>()?.quick === true;

  const [phase, setPhase] = useState<ConversationPhase>('turn');
  const [reply, setReply] = useState<Reply | null>(null);
  const [pendingRun, setPendingRun] = useState<Run | null>(null);
  /** Her words as heard (with the server's proof), and the draft she may edit before sending. */
  const [heard, setHeard] = useState<Heard | null>(null);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<CaptureMode>(() => (liveReplySupported() ? 'live' : 'upload'));
  const [liveError, setLiveError] = useState<ApiError | null>(null);
  /** The last recording got nothing at all from the microphone: show how to fix it. */
  const [micIssue, setMicIssue] = useState(false);
  const stopRef = useRef<() => void>(() => undefined);
  const autoStop = useCallback(() => stopRef.current(), []);
  const live = useLiveReply(momentId, { onMaxDuration: autoStop, onSilence: autoStop });
  const recorder = useRecorder({ onMaxDuration: autoStop, onSilence: autoStop });
  const capture = mode === 'live' ? live : recorder;
  const replyId = useRef<string>(newReplyId());

  // Resume the unfinished run or start a new one, once per visit.
  const started = useRef(false);
  const { mutate: start } = startRun;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start(quick ? { quick: true } : undefined);
  }, [start, quick]);

  const run = startRun.isSuccess ? (runQuery.data ?? startRun.data) : null;
  const turns = moment.data ? runTurns(moment.data, run) : [];
  const turn = run && !run.completed ? (turns[run.turnIndex] ?? null) : null;
  const parentLine = turn && run ? parentLineAt(run, run.turnIndex, turn.parentLine) : '';
  const isBaseline = moment.data?.kind === 'baseline';
  const speakingParent = useSpeech((s) => (turn ? s.speakingId === parentSpeechId(turn.id) : false));

  // Only the parent speaks (VANI is text only, and the first chat is VANI herself): fetch the parent's
  // voice ahead of time, this line now and the parent's next line as soon as a reply comes back.
  const voiced = !isBaseline;
  useEffect(() => {
    if (voiced) prefetchVoice(parentLine);
  }, [voiced, parentLine]);
  useEffect(() => {
    if (voiced && phase === 'feedback') prefetchVoice(reply?.followUp);
  }, [voiced, phase, reply]);

  // The parent says each new line once, automatically — but only after the user has interacted
  // with the page (browsers block un-prompted audio; on a cold load "Hear Again" plays it).
  const spokenTurn = useRef<string | null>(null);
  useEffect(() => {
    if (!voiced || !turn || phase !== 'turn' || spokenTurn.current === turn.id) return;
    spokenTurn.current = turn.id;
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    speak(parentLine, parentSpeechId(turn.id));
  }, [voiced, turn, phase, speak, parentLine]);

  useEffect(() => () => stopSpeech(), [stopSpeech]);

  const hearAgain = useCallback(() => {
    if (voiced && turn) speak(parentLine, parentSpeechId(turn.id));
  }, [voiced, turn, speak, parentLine]);

  /** Show the run as the server has it now, and go to its next line (or the end). */
  const moveOn = useCallback(
    (next: Run) => {
      applyRun(next);
      setReply(null);
      setPendingRun(null);
      setHeard(null);
      if (next.completed && isBaseline) {
        void navigate('/', { replace: true });
      } else if (next.completed) {
        void navigate(`/moments/${momentId}/chat`, { replace: true, state: { justFinished: true } satisfies JustFinishedState });
      } else {
        setPhase('turn');
      }
    },
    [applyRun, isBaseline, momentId, navigate],
  );

  const showReply = useCallback(
    (r: Reply) => {
      applyReply(r);
      setHeard(null);
      const outcome = r.outcome ?? (r.feedback.heard ? 'next' : 'not_heard');
      if (outcome === 'not_heard') {
        setReply(null);
        return setPhase('not-heard');
      }
      if (outcome === 'redirect') {
        if (r.run) applyRun(r.run);
        setReply(r);
        return setPhase('redirect');
      }
      // The line is done: "Well said!", or her reply corrected; Continue moves on.
      if (isBaseline) return r.run ? moveOn(r.run) : setPhase('turn'); // the first chat is never marked
      setReply(r);
      setPendingRun(r.run ?? null);
      buzz(outcome === 'next' ? [14, 60, 14] : 12);
      setPhase('feedback');
      // After the last line the parent says goodbye (there is no next line to say it with).
      if (r.run?.completed && r.followUp) speak(r.followUp, parentSpeechId(r.turnId));
    },
    [applyReply, applyRun, isBaseline, moveOn, speak],
  );

  /** The line moved on elsewhere (another tab, or a reply whose answer was lost): catch up with the server. */
  const resync = useCallback(() => {
    setReply(null);
    setHeard(null);
    setPhase('turn');
    void runQuery.refetch();
  }, [runQuery]);

  /** Where she was before this try (the line's reprompt stays up after an error). */
  const restingPhase = useCallback((): ConversationPhase => (reply?.outcome === 'redirect' ? 'redirect' : 'turn'), [reply]);

  const failed = useCallback(
    (err: unknown, back?: ConversationPhase) => {
      const error = err instanceof ApiError ? err : new ApiError('Something went wrong. Please try again.', 0, 'server');
      setLiveError(error);
      if (error.code === 'conflict') return resync();
      setPhase(back ?? restingPhase());
    },
    [restingPhase, resync],
  );

  /** Her words came back: show them so she can check (and fix) them before they are sent. */
  const gotWords = useCallback((h: Heard) => {
    if (!h.transcript.trim()) {
      setHeard(null);
      return setPhase('not-heard');
    }
    replyId.current = newReplyId(); // one id per reply sent, so a resend is never counted twice
    setHeard(h);
    setDraft(h.transcript);
    setPhase('review');
  }, []);

  /** Nothing at all came from the microphone (on Windows: privacy settings, the wrong input, a mute key). */
  const micSilent = useCallback(() => {
    setHeard(null);
    setMicIssue(true);
    setPhase('not-heard');
  }, []);

  const startRecording = useCallback(async () => {
    if (!turn) return;
    stopSpeech();
    setLiveError(null);
    setHeard(null);
    setMicIssue(false);
    setPhase('requesting');
    if (mode === 'upload') {
      await recorder.start();
      return;
    }
    const result = await live.start(turn.id);
    if (result.ok || result.reason === 'denied') return; // phase follows the mic status
    if (result.reason === 'transport') {
      // Realtime socket blocked (proxy, old browser): record and upload instead, from now on.
      setMode('upload');
      await recorder.start();
      return;
    }
    failed(result.error ?? null);
  }, [failed, live, mode, recorder, stopSpeech, turn]);

  const stopping = useRef(false);
  const stopRecording = useCallback(async () => {
    if (!turn || stopping.current) return;
    stopping.current = true;
    setPhase('hearing');
    try {
      if (mode === 'live') {
        let words: Heard | null = null;
        let streamError: unknown = null;
        try {
          words = await live.finish();
        } catch (err) {
          streamError = err;
        }
        const mic = live.check();
        if (mic.dead) return micSilent();
        // She spoke but the stream brought back nothing (a broken socket, an antivirus web shield):
        // upload the local copy instead, and record that way from now on.
        if ((!words || !words.transcript.trim()) && mic.heardSpeech && !(streamError instanceof ApiError && streamError.code === 'conflict')) {
          const audio = await live.recording();
          if (audio) {
            setMode('upload');
            gotWords(await listen.mutateAsync({ turnId: turn.id, audio, transcript: null }));
            return;
          }
        }
        if (streamError) throw streamError;
        if (words) gotWords(words);
        return;
      }
      const { audio, transcript } = await recorder.stop();
      if (recorder.check().dead) return micSilent();
      gotWords(await listen.mutateAsync({ turnId: turn.id, audio, transcript }));
    } catch (err) {
      failed(err);
    } finally {
      stopping.current = false;
    }
  }, [failed, gotWords, listen, live, micSilent, mode, recorder, turn]);

  useEffect(() => {
    stopRef.current = () => void stopRecording();
  }, [stopRecording]);

  /** Send her words (as heard, or as she fixed them) to be checked. */
  const sendReply = useCallback(() => {
    if (!turn || !heard || !draft.trim()) return;
    setLiveError(null);
    setPhase('checking');
    const input: SubmitReplyInput = { turnId: turn.id, transcript: draft.trim(), heardToken: heard.heardToken, replyId: replyId.current };
    const back = (err: unknown) => failed(err, 'review'); // her words stay, to send again
    submit.mutate(input, {
      onSuccess: showReply,
      onError: (err) => {
        // A dropped connection: send the same reply once more (the server never counts it twice).
        if (err instanceof ApiError && err.code === 'network') {
          setTimeout(() => submit.mutate(input, { onSuccess: showReply, onError: back }), RESEND_DELAY_MS);
          return;
        }
        back(err);
      },
    });
  }, [draft, failed, heard, showReply, submit, turn]);

  const startOver = useCallback(() => {
    capture.cancel();
    setPhase(restingPhase());
  }, [capture, restingPhase]);

  const goOn = useCallback(() => {
    stopSpeech();
    if (pendingRun) return moveOn(pendingRun);
    resync();
  }, [moveOn, pendingRun, resync, stopSpeech]);

  // Map microphone status onto the visible phase.
  const micStatus = capture.status;
  useEffect(() => {
    if (phase !== 'requesting') return;
    if (micStatus === 'recording') setPhase('listening');
    if (micStatus === 'denied' || micStatus === 'error' || micStatus === 'unsupported') setPhase(restingPhase());
  }, [phase, micStatus, restingPhase]);

  return {
    moment: moment.data,
    run,
    /** This run's lines in order: the moment's and the parent's extra questions. */
    turns,
    turn,
    /** How many lines the conversation has, counting an extra question the parent just added. */
    totalLines: (pendingRun ?? run)?.turnIds.length ?? 0,
    /** What the parent says on this line (her adaptive reply after the line before, else the script). */
    parentLine,
    phase,
    isBaseline,
    quick: run?.kind === 'quick',
    reply,
    /** Her words as heard, and her (editable) draft of them. */
    heard,
    draft,
    setDraft,
    edited: heard !== null && draft.trim() !== heard.transcript.trim(),
    speakingParent,
    levels: capture.levels,
    /** What Saaras heard so far (realtime mode). */
    caption: mode === 'live' ? live.caption : recorder.caption,
    /** Seconds before the recording stops by itself, while she is quiet. */
    quietLeft: capture.quietLeft,
    /** Nothing is coming from the microphone right now (while recording), or came in the last try. */
    micDead: capture.micDead,
    micIssue,
    micStatus,
    isLoading: moment.isPending || startRun.isPending || (!run && !startRun.isError),
    error: moment.error ?? startRun.error ?? null,
    actionError: liveError ?? submit.error ?? listen.error ?? null,
    advancing: false,
    retryLoad: () => {
      void moment.refetch();
      start(quick ? { quick: true } : undefined);
    },
    hearAgain,
    startRecording,
    stopRecording,
    startOver,
    sendReply,
    goOn,
  };
}
