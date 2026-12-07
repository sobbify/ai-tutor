import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '@/api/types';
import { t } from '@/i18n';
import { queryKeys, useDeleteStory, useStories, useTellStory } from '@/hooks/queries';
import { useBack } from '@/hooks/useBack';
import { liveReplySupported, useLiveStory } from '@/hooks/useLiveReply';
import { MicHelp } from '@/components/ui/MicHelp';
import { useRecorder, type RecorderStatus } from '@/hooks/useRecorder';
import type { Story } from '@/types/tutor';
import { AppHeader } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { Button } from '@/components/ui/Button';
import { HeroCard } from '@/components/ui/Card';
import { CheckIcon, MicIcon, StopIcon, TrashIcon } from '@/components/ui/Icons';
import { Snowflake } from '@/components/ui/Snowflake';
import { CategoryBadge, HighlightedText, SlipList } from '@/features/conversation/ChatBubbles';
import { slipsOf } from '@/lib/slips';

type Phase = 'idle' | 'requesting' | 'listening' | 'checking' | 'result';

/** "Tell me what happened" (FR-18): a real conversation, one tip back, children's names removed. */
export default function StoryPage() {
  const back = useBack('/');
  const qc = useQueryClient();
  // Realtime when it works; otherwise record the story and upload it (same coach, same result).
  const [mode, setMode] = useState<'live' | 'upload'>(() => (liveReplySupported() ? 'live' : 'upload'));
  const [phase, setPhase] = useState<Phase>('idle');
  const [result, setResult] = useState<Story | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The last recording got nothing at all from the microphone. */
  const [micIssue, setMicIssue] = useState(false);
  const micSilent = useCallback(() => {
    setMicIssue(true);
    setPhase('idle');
  }, []);
  const finishRef = useRef<() => void>(() => undefined);
  const live = useLiveStory({ onMaxDuration: () => finishRef.current() });
  const recorder = useRecorder({ maxDurationMs: 120_000, onMaxDuration: () => finishRef.current() });
  const upload = useTellStory();
  const caption = mode === 'live' ? live.caption : recorder.caption;

  const show = useCallback(
    (story: Story) => {
      setResult(story);
      setPhase('result');
      void qc.invalidateQueries({ queryKey: queryKeys.stories });
      void qc.invalidateQueries({ queryKey: queryKeys.home });
    },
    [qc],
  );
  const fail = (err: unknown) => {
    setError(err instanceof ApiError || err instanceof Error ? err.message : t.common.errorTitle);
    setPhase('idle');
  };

  const startSpeaking = async () => {
    setError(null);
    setMicIssue(false);
    setPhase('requesting');
    if (mode === 'upload') return void (await recorder.start());
    const started = await live.start();
    if (started.ok) return setPhase('listening');
    if (started.reason === 'transport') {
      // Realtime socket blocked (proxy, no voice key): record and upload instead, from now on.
      setMode('upload');
      return void (await recorder.start());
    }
    if (started.error) setError(started.error.message);
    setPhase('idle');
  };
  const finish = useCallback(async () => {
    setPhase('checking');
    try {
      if (mode === 'upload') {
        const recording = await recorder.stop();
        if (recorder.check().dead) return micSilent();
        return show(await upload.mutateAsync(recording));
      }
      let story: Story | null = null;
      let streamError: unknown = null;
      try {
        story = await live.finish();
      } catch (err) {
        streamError = err;
      }
      const mic = live.check();
      if (mic.dead) return micSilent();
      // She spoke but the stream brought back nothing (a broken socket, an antivirus web shield):
      // upload the local copy instead, and record that way from now on.
      if ((!story || !story.heard) && mic.heardSpeech) {
        const audio = await live.recording();
        if (audio) {
          setMode('upload');
          return show(await upload.mutateAsync({ audio, transcript: null }));
        }
      }
      if (streamError) throw streamError;
      if (story) show(story);
    } catch (err) {
      fail(err);
    }
  }, [live, micSilent, mode, recorder, show, upload]);

  // The upload path's phase follows the microphone.
  const micStatus = recorder.status;
  useEffect(() => {
    if (mode !== 'upload' || phase !== 'requesting') return;
    if (micStatus === 'recording') setPhase('listening');
    const problem = micMessage(micStatus);
    if (problem) {
      setError(problem);
      setPhase('idle');
    }
  }, [mode, phase, micStatus]);
  useEffect(() => {
    finishRef.current = () => void finish();
  }, [finish]);

  const again = () => {
    setResult(null);
    setPhase('idle');
  };

  return (
    <Screen>
      <AppHeader title={t.story.title} onBack={back} />
      <main className="flex flex-1 flex-col px-5 pt-4 pb-8">
        {phase === 'result' && result ? (
          <StoryResult story={result} onAgain={again} />
        ) : (
          <>
            <HeroCard className="px-[18px] pt-4 pb-4">
              <p className="text-[15.5px] leading-6">{t.story.intro}</p>
              <p className="mt-2 text-[13.5px] font-semibold text-sage">{t.story.privacy}</p>
            </HeroCard>

            {phase === 'checking' ? (
              <div role="status" className="mt-8 flex flex-col items-center gap-3 text-ink-2">
                <span className="flex h-10 items-center gap-2" aria-hidden="true">
                  {[0, 1, 2].map((i) => (
                    <span key={i} className="size-3 animate-bounce rounded-full bg-action" style={{ animationDelay: `${i * 140}ms` }} />
                  ))}
                </span>
                <span className="text-[15px] font-semibold">{t.story.checking}</span>
                {caption && <p className="max-w-[340px] text-center text-[14px] text-ink">“{caption}”</p>}
              </div>
            ) : (
              <div className="mt-8 flex flex-col items-center">
                {phase === 'listening' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void finish()}
                      aria-label={t.story.stopAndSend}
                      className="flex size-16 items-center justify-center rounded-full bg-stop text-white shadow-[0_6px_16px_rgb(217_54_54/0.35)]"
                    >
                      <StopIcon size={26} />
                    </button>
                    <p className="mt-3 text-[16px] font-bold" aria-live="polite">
                      {t.story.listening}
                    </p>
                    {caption && <p className="mt-1 max-w-[340px] text-center text-[14px] text-ink-2">“{caption}”</p>}
                    <Button
                      variant="ghost"
                      size="md"
                      onClick={() => {
                        if (mode === 'live') live.cancel();
                        else recorder.cancel();
                        setPhase('idle');
                      }}
                    >
                      {t.conversation.startOver}
                    </Button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void startSpeaking()}
                      disabled={phase === 'requesting'}
                      aria-busy={phase === 'requesting'}
                      aria-label={t.story.speak}
                      className="flex size-16 items-center justify-center rounded-full bg-action text-on-action shadow-[0_6px_16px_rgb(0_62_242/0.3)] hover:bg-action-strong"
                    >
                      <MicIcon size={28} />
                    </button>
                    <p className="mt-2 text-[16px] font-bold">{t.story.speak}</p>
                  </>
                )}
              </div>
            )}
            {phase === 'listening' && (mode === 'live' ? live.micDead : recorder.micDead) && <MicHelp live className="mt-4" />}
            {micIssue && phase === 'idle' && <MicHelp className="mt-4" />}
            {error && (
              <p role="alert" className="mt-4 text-center text-[14px] font-semibold text-stop">
                {error}
              </p>
            )}
            <EarlierStories />
          </>
        )}
      </main>
    </Screen>
  );
}

/** What to tell her when the microphone can't be used (upload path). */
function micMessage(status: RecorderStatus): string | null {
  if (status === 'denied') return t.conversation.micOffBody;
  if (status === 'unsupported') return t.conversation.micUnsupported;
  if (status === 'error') return t.conversation.micError;
  return null;
}

function StoryResult({ story, onAgain }: { story: Story; onAgain: () => void }) {
  const slips = slipsOf(story);
  if (!story.heard) {
    return (
      <div className="flex flex-col items-center gap-4 pt-6 text-center">
        <p role="alert" className="rounded-card bg-mist px-4 py-3 text-[15px] font-semibold">
          {t.story.notHeard}
        </p>
        <Button onClick={onAgain}>{t.story.another}</Button>
      </div>
    );
  }
  return (
    <article className="flex flex-col gap-3" aria-live="polite">
      {story.snowflakes > 0 && (
        <p className="flex animate-rise items-center justify-center gap-1.5 self-center rounded-full border-2 border-[#7fd3ff] bg-surface px-3.5 py-1 text-[15px] font-extrabold text-action">
          <Snowflake size={20} className="animate-pop" />
          {t.snowflakes.earnedLabel(story.snowflakes)}
        </p>
      )}
      <section className="rounded-card bg-sky px-4 py-3">
        <h2 className="text-[13px] font-bold tracking-wide text-action uppercase">{t.story.youSaid}</h2>
        <p className="mt-1 text-[15.5px] leading-6">
          <HighlightedText text={story.transcript} phrases={slips.map((x) => x.wrong)} />
        </p>
      </section>
      <ul className="space-y-2">
        {story.positives.map((p) => (
          <li key={p} className="flex items-center gap-2.5 text-[15px] font-bold text-ok">
            <span className="flex size-[22px] items-center justify-center rounded-full bg-ok-bg">
              <CheckIcon size={13} strokeWidth={3} />
            </span>
            {p}
          </li>
        ))}
      </ul>
      {story.fix && (
        <section aria-label={t.conversation.grammarFix} className="rounded-[22px] border-2 border-action bg-surface px-4 pt-3 pb-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <h2 className="text-[14px] font-extrabold text-action">{slips.length > 1 ? t.conversation.grammarFixes(slips.length) : t.conversation.grammarFix}</h2>
              {slips.length === 1 && <CategoryBadge category={slips[0]?.category} />}
            </span>
          </div>
          <div className="mt-1.5 rounded-[16px] bg-mist px-3 py-2.5">
            <SlipList
              transcript={story.transcript}
              slips={slips}
              corrected={story.corrected}
            />
          </div>
        </section>
      )}
      {story.betterLine && (
        <section className="rounded-card bg-aqua p-3.5">
          <h2 className="text-[14px] font-bold text-action">{t.story.nextTime}</h2>
          <p className="mt-1.5 text-[16px] leading-6 font-bold">“{story.betterLine}”</p>
        </section>
      )}
      <Button className="mt-2" onClick={onAgain}>
        {t.story.another}
      </Button>
    </article>
  );
}

function EarlierStories() {
  const { data } = useStories();
  const remove = useDeleteStory();
  if (!data || data.length === 0) return null;
  return (
    <section className="mt-8" aria-labelledby="earlier-stories">
      <h2 id="earlier-stories" className="text-[16px] font-bold">
        {t.story.earlier}
      </h2>
      <ul className="mt-2 space-y-2.5">
        {data.map((s) => (
          <li key={s.id ?? s.createdAt} className="flex items-start gap-2 rounded-card border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 text-[14.5px] leading-5">{s.transcript}</p>
              {s.betterLine && <p className="mt-1 text-[13.5px] font-bold text-action">“{s.betterLine}”</p>}
            </div>
            {s.id != null && (
              <button
                type="button"
                onClick={() => s.id != null && remove.mutate(s.id)}
                aria-label={t.story.deleteStory}
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-mist"
              >
                <TrashIcon size={17} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
