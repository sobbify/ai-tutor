import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { t } from '@/i18n';
import { ApiError } from '@/api/types';
import { useAnswerTest, useEnglishTest, useListenTest, useSkipTest, useStartEnglishTest } from '@/hooks/queries';
import { useBack } from '@/hooks/useBack';
import { useRecorder } from '@/hooks/useRecorder';
import type { EnglishTest, Heard } from '@/types/tutor';
import { AppHeader } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { ErrorBlock, LoadingBlock } from '@/components/layout/StatusScreens';
import { BigMic, MicGlyph, StopGlyph } from '@/components/ui/BigMic';
import { Button } from '@/components/ui/Button';
import { CheckIcon, RetryIcon, SendIcon } from '@/components/ui/Icons';
import { SegmentedProgress } from '@/components/ui/Progress';
import { VaniMark } from '@/components/ui/VaniMark';
import { MicHelp } from '@/components/ui/MicHelp';

/**
 * The onboarding English check (it replaces the first chat): about 3 minutes, 6 spoken answers. Each
 * question is chosen from how she answered the last, so the score is fair. Her words come back exactly
 * as heard and can't be edited (she can record an answer again once). At the end: her score out of 100.
 */
export default function EnglishTestPage() {
  const test = useEnglishTest();
  const back = useBack('/');
  // The score she just earned stays on screen even though the test is now "done".
  const [finished, setFinished] = useState<EnglishTest | null>(null);

  let body: ReactNode;
  if (finished) body = <Result test={finished} />;
  else if (test.isPending) body = <LoadingBlock />;
  else if (test.error) body = <ErrorBlock error={test.error} onRetry={() => void test.refetch()} />;
  else if (test.data.status === 'active' && test.data.question) body = <Questions test={test.data} question={test.data.question} onDone={setFinished} />;
  else if (test.data.status === 'done') body = <Result test={test.data} />;
  else body = <Intro />;

  return (
    <Screen>
      <AppHeader title={t.english.title} onBack={back} />
      {body}
    </Screen>
  );
}

function Intro({ notice }: { notice?: string }) {
  const start = useStartEnglishTest();
  return (
    <>
      <main className="flex flex-1 flex-col px-[22px] pt-[18px] pb-4">
        <div className="flex flex-col items-center text-center">
          <VaniMark size={64} />
          <h1 className="mt-[8px] text-[24px] leading-[31px] font-black text-ink">{t.english.introHeading}</h1>
          <p className="mt-[4px] text-[15px] leading-[21px] text-ink-2">{t.english.introBody}</p>
        </div>
        {notice && (
          <p role="alert" className="mt-[14px] rounded-[14px] bg-peach px-[14px] py-[10px] text-[14.5px] leading-5 font-semibold text-peach-ink">
            {notice}
          </p>
        )}
        <ul className="mt-[18px] flex flex-col gap-[11px]">
          {t.english.introPoints.map((point) => (
            <li key={point} className="flex items-start gap-[10px] text-[15.5px] leading-[22px] font-semibold text-ink">
              <span className="mt-[2px] flex size-[20px] shrink-0 items-center justify-center rounded-full bg-ok-wash text-ok-strong" aria-hidden="true">
                <CheckIcon size={12} strokeWidth={3} />
              </span>
              {point}
            </li>
          ))}
        </ul>
      </main>
      <footer className="sticky bottom-0 flex flex-col items-center gap-[8px] border-t border-edge bg-surface px-5 pt-[12px] pb-[max(env(safe-area-inset-bottom),16px)]">
        <Button block className="h-[52px] text-[17px] font-extrabold" onClick={() => start.mutate()} disabled={start.isPending} aria-busy={start.isPending}>
          {t.english.start}
        </Button>
        <Link to="/" viewTransition className="text-[15px] font-bold text-action hover:underline">
          {t.english.later}
        </Link>
        {start.error && (
          <p role="alert" className="text-center text-[13.5px] font-semibold text-stop">
            {start.error.message}
          </p>
        )}
      </footer>
    </>
  );
}

const ANSWER_MAX_MS = 28_000;

type Phase = 'ready' | 'requesting' | 'recording' | 'hearing' | 'heard' | 'checking';

function Questions({ test, question, onDone }: { test: EnglishTest; question: NonNullable<EnglishTest['question']>; onDone: (test: EnglishTest) => void }) {
  const listen = useListenTest();
  const answer = useAnswerTest();
  const skip = useSkipTest();
  const testQuery = useEnglishTest();
  const start = useStartEnglishTest();
  const [phase, setPhase] = useState<Phase>('ready');
  const [heard, setHeard] = useState<Heard | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Something went wrong recording this question (the mic, the network, Saaras): offer a way past it.
  const [trouble, setTrouble] = useState(0);
  const [micIssue, setMicIssue] = useState(false);
  useEffect(() => setTrouble(0), [question.id]);
  // Recordings made since the server last told us how many were left (it counts them too).
  const [recorded, setRecorded] = useState(0);
  useEffect(() => setRecorded(0), [question.id, question.triesLeft]);
  const stopRef = useRef<() => void>(() => undefined);
  const autoStop = useCallback(() => stopRef.current(), []);
  // Under Saaras' 30-second limit for one upload, even where the browser can't convert to WAV.
  const recorder = useRecorder({ maxDurationMs: ANSWER_MAX_MS, onMaxDuration: autoStop, onSilence: autoStop });

  // A new question: back to the start.
  const shown = useRef(question.id);
  useEffect(() => {
    if (shown.current === question.id) return;
    shown.current = question.id;
    setHeard(null);
    setPhase('ready');
  }, [question.id]);

  useEffect(() => {
    if (phase !== 'requesting') return;
    if (recorder.status === 'recording') setPhase('recording');
    if (recorder.status === 'denied' || recorder.status === 'error' || recorder.status === 'unsupported') {
      setTrouble((n) => n + 1);
      setPhase('ready');
    }
  }, [phase, recorder.status]);

  const failed = useCallback(
    (err: unknown, to: Phase) => {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      setTrouble((n) => n + 1);
      // The question moved on, or its recordings are used up: catch up with the server.
      if (err instanceof ApiError && err.code === 'conflict') void testQuery.refetch();
      setPhase(to);
    },
    [testQuery],
  );

  const record = async () => {
    setError(null);
    setNotice(null);
    setMicIssue(false);
    setPhase('requesting');
    await recorder.start();
  };

  const stopping = useRef(false);
  const stop = useCallback(async () => {
    if (stopping.current) return;
    stopping.current = true;
    setPhase('hearing');
    try {
      const { audio, transcript } = await recorder.stop();
      if (recorder.check().dead) {
        // Nothing came from the microphone: say how to fix it (no try used, nothing sent).
        setMicIssue(true);
        setTrouble((n) => n + 1);
        setPhase('ready');
        return;
      }
      const words = await listen.mutateAsync({ questionId: question.id, audio, transcript });
      if (!words.transcript.trim()) {
        // Nothing was caught: no try is used, she simply records again.
        setNotice(t.english.notCaught);
        setTrouble((n) => n + 1);
        setPhase('ready');
        return;
      }
      setRecorded((n) => n + 1);
      setHeard(words);
      setPhase('heard');
    } catch (err) {
      failed(err, 'ready');
    } finally {
      stopping.current = false;
    }
  }, [failed, listen, question.id, recorder]);
  useEffect(() => {
    stopRef.current = () => void stop();
  }, [stop]);

  const skipIt = async () => {
    setError(null);
    setPhase('checking');
    try {
      const result = await skip.mutateAsync(question.id);
      if (result.outcome === 'done') return onDone(result.test);
      if (result.outcome === 'incomplete') return setIncomplete(true);
      setNotice(null);
      setHeard(null);
      setPhase('ready');
    } catch (err) {
      failed(err, 'ready');
    }
  };

  const send = async () => {
    if (!heard) return;
    setError(null);
    setPhase('checking');
    try {
      const result = await answer.mutateAsync({ questionId: question.id, transcript: heard.transcript, heardToken: heard.heardToken });
      if (result.outcome === 'done') return onDone(result.test);
      if (result.outcome === 'incomplete') return setIncomplete(true);
      setNotice(result.reprompt);
      setHeard(null);
      setPhase('ready');
    } catch (err) {
      failed(err, 'heard');
    }
  };

  if (incomplete) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
        <p role="alert" className="text-[16px] leading-6 font-semibold text-ink">
          {t.english.incomplete}
        </p>
        <Button onClick={() => start.mutate(undefined, { onSuccess: () => setIncomplete(false) })} disabled={start.isPending}>
          {t.english.startAgain}
        </Button>
      </main>
    );
  }

  const triesLeft = Math.max(0, question.triesLeft - recorded);
  // A way past a question she can't record: after trouble, or with no recordings left and nothing to send.
  const canSkip = phase === 'ready' && ((question.skipsLeft > 0 && trouble > 0) || triesLeft === 0);
  const skipButton = canSkip ? (
    <button type="button" className="mt-[5px] mb-[4.6px] inline-flex h-[24px] items-center rounded-full text-[16px] font-bold text-action hover:underline" onClick={() => void skipIt()}>
      {t.english.skipQuestion}
    </button>
  ) : null;
  let title: ReactNode = null;
  let sub: ReactNode = null;
  let main: ReactNode;
  let extra: ReactNode = null;
  if (phase === 'recording') {
    title = t.conversation.tapStopWhenDone;
    sub =
      recorder.quietLeft !== null ? (
        <span role="status" className="font-bold text-ink">
          {t.conversation.autoStopIn(recorder.quietLeft)}
        </span>
      ) : (
        t.conversation.autoStopNote
      );
    main = (
      <BigMic label={t.conversation.stopRecording} onClick={() => void stop()}>
        <StopGlyph />
      </BigMic>
    );
  } else if (phase === 'hearing' || phase === 'checking') {
    title = t.conversation.oneMoment;
    sub = phase === 'hearing' ? t.conversation.hearingSub : t.english.checking;
    main = (
      <BigMic label={t.english.checking} disabled tone="idle">
        <MicGlyph />
      </BigMic>
    );
  } else if (phase === 'heard') {
    main = (
      <button
        type="button"
        onClick={() => void send()}
        disabled={!heard?.transcript.trim()}
        className="flex h-[55.4px] min-w-[180px] items-center justify-center gap-[10px] rounded-full bg-action px-[26px] text-[18px] font-bold text-on-action hover:bg-action-strong disabled:opacity-50"
      >
        <SendIcon size={18} strokeWidth={2.6} />
        {t.english.send}
      </button>
    );
    sub = triesLeft > 0 ? null : t.english.noTriesLeft;
    if (triesLeft > 0)
      extra = (
        <button type="button" className="mt-[5px] mb-[4.6px] inline-flex h-[24px] items-center gap-[9px] rounded-full text-[16.4px] font-bold text-action hover:underline" onClick={() => void record()}>
          <RetryIcon size={16} strokeWidth={2.6} />
          {t.english.recordAgain}
        </button>
      );
  } else {
    title = t.english.tapToAnswer;
    sub = phase === 'requesting' ? t.conversation.waitingForMic : canSkip ? t.english.skipNote : t.english.answerNote;
    main = (
      <BigMic label={t.english.startAnswer} onClick={() => void record()} disabled={phase === 'requesting' || triesLeft === 0} busy={phase === 'requesting'}>
        <MicGlyph />
      </BigMic>
    );
    extra = skipButton;
  }
  const micProblem = recorder.status === 'denied' ? t.conversation.micOffFooter : recorder.status === 'unsupported' ? t.conversation.micUnsupported : recorder.status === 'error' ? t.conversation.micError : null;

  return (
    <>
      <main className="flex flex-1 flex-col px-[16px] pt-[12px] pb-4">
        <p className="text-[15px] leading-5 font-bold text-ink">{t.english.questionOf(question.number, test.total)}</p>
        <SegmentedProgress
          className="mt-[7px] gap-[4px] [&>span]:h-[7px]"
          segments={Array.from({ length: test.total }, (_, i) => (i < question.number - 1 ? 'done' : 'idle'))}
          label={t.english.questionOf(question.number, test.total)}
        />
        <section aria-labelledby="test-question" className="mt-[16px] rounded-[18px] bg-aqua px-[16px] pt-[13px] pb-[16px]">
          <p className="flex items-center gap-[8px] text-[13px] leading-5 font-bold text-ink-2">
            <VaniMark size={22} />
            {t.english.vaniAsks}
          </p>
          <h1 id="test-question" className="mt-[6px] text-[19px] leading-[27px] font-bold text-ink">
            {question.prompt}
          </h1>
        </section>
        {phase === 'recording' && (
          <p className="mt-[10px] text-right text-[14px] leading-5 font-bold text-ink" role="status">
            {t.conversation.tapStopWhenDone}
          </p>
        )}
        {(phase === 'heard' || phase === 'checking') && heard && (
          <section aria-label={t.english.weHeard} className="mt-[14px] rounded-[18px] border-[1.5px] border-edge bg-me px-[15px] pt-[11px] pb-[13px]">
            <h2 className="text-[13.5px] leading-5 font-bold text-ink-2">{t.english.weHeard}</h2>
            <p className="mt-[2px] text-[17px] leading-6 text-ink">“{heard.transcript || '…'}”</p>
            <p className="mt-[7px] text-[13px] leading-[18px] text-ink-2">{t.english.noEditing}</p>
          </section>
        )}
        {phase === 'recording' && recorder.micDead && <MicHelp live className="mt-[12px]" />}
        {micIssue && phase === 'ready' && <MicHelp className="mt-[14px]" />}
        {notice && phase === 'ready' && (
          <p role="alert" className="mt-[14px] rounded-[14px] bg-peach px-[14px] py-[10px] text-[15px] leading-[21px] font-semibold text-peach-ink">
            {notice}
          </p>
        )}
      </main>
      <footer className="sticky bottom-0 shrink-0 bg-surface">
        {(title || sub || extra || error || micProblem) && (
          <div className="px-4 pb-[5.9px] text-center">
            {title && <p className="text-[17px] leading-6 font-bold text-ink">{title}</p>}
            {sub && <p className="mt-[1.3px] text-[14px] leading-5 text-ink-2">{sub}</p>}
            {micProblem && (
              <p role="alert" className="mx-auto mt-1 max-w-[320px] text-[13.5px] font-semibold text-stop">
                {micProblem}
              </p>
            )}
            {error && (
              <p role="alert" className="mt-1 text-[13.5px] font-semibold text-stop">
                {error}
              </p>
            )}
            {extra && <div className="flex justify-center">{extra}</div>}
          </div>
        )}
        <div className="flex justify-center border-t border-edge pt-[11.6px] pb-[max(env(safe-area-inset-bottom),14.8px)]">{main}</div>
      </footer>
    </>
  );
}

function Result({ test }: { test: EnglishTest }) {
  const navigate = useNavigate();
  const score = test.score ?? 10;
  const band = t.english.bands[test.band ?? 'starting'];
  return (
    <>
      <main className="flex flex-1 flex-col items-center px-[22px] pt-[26px] pb-4 text-center">
        <VaniMark size={56} />
        <h1 className="mt-[10px] text-[19px] leading-[26px] font-bold text-ink-2">{t.english.resultHeading}</h1>
        <p className="mt-[2px] flex items-baseline gap-[4px]" role="status">
          <span className="text-[64px] leading-[70px] font-black text-ink">{score}</span>
          <span className="text-[20px] font-bold text-ink-2">{t.english.outOf}</span>
        </p>
        <p className="text-[19px] leading-[26px] font-extrabold text-ink">{band.label}</p>
        <p className="mt-[6px] max-w-[330px] text-[15px] leading-[21px] text-ink-2">{band.note}</p>
        <p className="mt-[18px] max-w-[330px] rounded-[16px] bg-aqua px-[15px] py-[12px] text-[14.5px] leading-[21px] font-semibold text-ink">
          {t.english.resultNote} {t.english.seeItInProgress}
        </p>
      </main>
      <footer className="sticky bottom-0 border-t border-edge bg-surface px-5 pt-[12px] pb-[max(env(safe-area-inset-bottom),16px)]">
        <Button block className="h-[52px] text-[17px] font-extrabold" onClick={() => void navigate('/', { replace: true, viewTransition: true })}>
          {t.english.startPractising}
        </Button>
      </footer>
    </>
  );
}
