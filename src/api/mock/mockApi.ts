import * as z from 'zod/mini';
import {
  FeedbackSchema,
  RunReplySchema,
  StorySchema,
  type Certificate,
  type Group,
  type ImprovedItem,
  type GroupStatus,
  type Home,
  type Moment,
  type MomentId,
  type MomentProgress,
  type Preferences,
  type Progress,
  type SnowflakeItem,
  type SnowflakesEarned,
  type Heard,
  type Reply,
  type Run,
  type Story,
  type Summary,
} from '@/types/tutor';
import { MAX_RESPONSES, type EnglishTest, type TestAnswer } from '@/types/tutor';
import { band as scoreBand, conversationChange, lineCredit } from './english';
import { ApiError, type ListenInput, type SubmitReplyInput, type TutorApi } from '../types';
import { LEARNER, MOMENTS, type MockMoment, type MockTurn } from './content';
import { answerFor, evaluateReply, followUpFor, offTopic, rudeSpeech } from './evaluator';
import * as english from './english';
import { improvedWords } from '@/lib/improve';
import { slipsOf } from '@/lib/slips';
import { MAX_LEVEL, QUICK_LINES, WEEK_TITLES, isoDay, programmeState, streak, PROGRAMME_DAYS } from './programme';

/**
 * The whole tutor in the browser (demo build, component tests). Mirrors the FastAPI rules closely
 * enough to exercise every screen; the backend stays the source of truth.
 */

const STORAGE_KEY = 'ai-tutor:mock:v3';

// Each line is answered once; after a slip the parent asks one extra question, up to 15 lines (the same
// rules as backend/src/ai_tutor/services/journey.py).
const EXTRA_QUESTION = "Could you tell me a little more about that, ma'am?";
const EXTRA_STARTERS = ["Yes, ma'am…", "Actually, ma'am…"];
const EXTRA_DEMO_REPLY = "Yes, ma'am. She was happy today, and she played with her friends.";
const freshLine = () => ({ results: {} as Record<string, unknown>, extraLines: [] as ExtraLine[] });
const REDIRECT_TEXT = (name: string) => `Oops, let’s stay in our conversation! Please reply to ${name}, just as you would at school.`;
const RUDE_TEXT = (name: string) => `Please don’t be rude. Speak to ${name} with compassion, and try again.`;

const ExtraLineSchema = z.object({ id: z.string(), after: z.string(), parentLine: z.string(), starters: z.array(z.string()) });
type ExtraLine = z.infer<typeof ExtraLineSchema>;

const StoredRunSchema = z.object({
  runNumber: z.int().check(z.minimum(1)),
  turnIndex: z.int().check(z.minimum(0)),
  completed: z.boolean(),
  kind: z.enum(['full', 'quick']),
  level: z.int().check(z.minimum(1)).check(z.maximum(4)),
  replies: z.array(RunReplySchema),
  /** The parent's extra questions, each asked after a reply with a slip. */
  extraLines: z._default(z.array(ExtraLineSchema), []),
  /** Every saved result by reply id, so a resend is never checked twice. */
  results: z._default(z.record(z.string(), z.unknown()), {}),
  /** Feedback on the first attempt at each turn — this is what progress dots measure. */
  firstAttempts: z.record(z.string(), z.object({ transcript: z.string(), feedback: FeedbackSchema })),
  /** Her local date when it was finished (snowflakes this week). */
  completedOn: z.optional(z.string()),
});
type StoredRun = z.infer<typeof StoredRunSchema>;

const MockStateSchema = z.object({
  runs: z.record(z.string(), z.array(StoredRunSchema)),
  consented: z.boolean(),
  nudgeTime: z.nullable(z.string()),
  hardestMomentId: z.nullable(z.string()),
  practiceDays: z.array(z.string()),
  levels: z.record(z.string(), z.number()),
  stories: z.array(StorySchema),
  certificateEarnedAt: z.nullable(z.string()),
  nextId: z.number(),
  group: z._default(z.nullable(z.object({ name: z.string(), code: z.string(), createdByMe: z.boolean(), demo: z.boolean() })), null),
  /** The onboarding English test in progress, and her English score with every change to it. */
  englishTest: z._default(z.nullable(z.object({ items: z.array(z.object({ id: z.string(), hearings: z.int(), status: z.enum(['asked', 'scored', 'skipped']), performance: z.optional(z.number()), skippedByHer: z.optional(z.boolean()) })) })), null),
  startScore: z._default(z.nullable(z.int()), null),
  englishScore: z._default(z.nullable(z.int()), null),
  scoreChanges: z._default(z.array(z.object({ runKey: z.string(), momentId: z.string(), before: z.int(), after: z.int(), at: z.string() })), []),
});
type MockState = z.infer<typeof MockStateSchema>;

const emptyState = (): MockState => ({
  runs: {},
  consented: false,
  nudgeTime: null,
  hardestMomentId: null,
  practiceDays: [],
  levels: {},
  stories: [],
  certificateEarnedAt: null,
  nextId: 1,
  group: null,
  englishTest: null,
  startScore: null,
  englishScore: null,
  scoreChanges: [],
});

/** Snowflakes: XP for effort (same numbers as backend/services/snowflakes.py). */
export const SNOWFLAKES = { finished: 15, quick: 10, again: 2, againCap: 10, story: 10, daily: 5 } as const;
const GROUP_MAX = 5;
const GOAL_PER_MEMBER = 50;
/** The demo group's code, and the colleagues already in it (mock only). */
export const DEMO_GROUP_CODE = 'SUN4KD';
const DEMO_COLLEAGUES = [
  { name: 'Meera Iyer', weekSnowflakes: 45, practisedToday: true },
  { name: 'Kavita Nair', weekSnowflakes: 30, practisedToday: false },
  { name: 'Sunita Desai', weekSnowflakes: 20, practisedToday: true },
];

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage can throw (private mode, quota, disabled) — fall back to memory. */
function safeStorage(): KeyValueStore {
  const memory = new Map<string, string>();
  const fallback: KeyValueStore = {
    getItem: (k) => memory.get(k) ?? null,
    setItem: (k, v) => void memory.set(k, v),
    removeItem: (k) => void memory.delete(k),
  };
  try {
    const probe = '__ai_tutor_probe__';
    window.localStorage.setItem(probe, probe);
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return fallback;
  }
}

export interface MockApiOptions {
  storage?: KeyValueStore;
  /** Simulated network latency in ms (0 in tests). */
  latencyMs?: number;
  /** Start as a teacher who has already accepted and done the first chat (tests, demos). */
  onboarded?: boolean;
  /** "Today", for tests. */
  today?: () => Date;
}

export function createMockApi({ storage = safeStorage(), latencyMs = 350, onboarded = false, today = () => new Date() }: MockApiOptions = {}): TutorApi & {
  reset(): void;
  seedDemoProgress(): void;
  seedDemoGroup(): void;
} {
  const load = (): MockState => {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return onboardedState();
      const parsed = MockStateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : onboardedState();
    } catch {
      return onboardedState();
    }
  };
  const save = (state: MockState) => {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      /* storage full or unavailable: progress just won't survive a reload */
    }
  };
  const wait = <T,>(value: T): Promise<T> =>
    latencyMs > 0 ? new Promise((resolve) => setTimeout(() => resolve(value), latencyMs)) : Promise.resolve(value);
  const todayIso = () => isoDay(today());

  const baseline = MOMENTS.find((m) => m.kind === 'baseline');
  const programme = MOMENTS.filter((m) => m.kind === 'programme');

  function onboardedState(): MockState {
    const state = emptyState();
    if (!onboarded) return state;
    state.consented = true;
    if (baseline) {
      state.runs[baseline.id] = [{ ...freshLine(), runNumber: 1, turnIndex: 0, completed: true, kind: 'full', level: 1, replies: [], firstAttempts: {} }];
    }
    return state;
  }

  const findMoment = (id: MomentId): MockMoment => {
    const moment = MOMENTS.find((m) => m.id === id);
    if (!moment) throw new ApiError('Moment not found', 404, 'not_found');
    return moment;
  };
  const toPublicMoment = (m: MockMoment): Moment => ({
    id: m.id,
    title: m.title,
    order: m.order,
    icon: m.icon,
    kind: m.kind,
    week: m.week,
    scene: m.scene,
    character: m.character,
    lesson: m.lesson,
    turns: m.turns.map(({ id, parentLine, hint, videoUrl, minLevel }) => ({
      id,
      parentLine,
      hint,
      videoUrl,
      mood: (minLevel ?? 1) >= 4 ? ('upset' as const) : minLevel === 3 ? ('worried' as const) : ('calm' as const),
    })),
  });

  const runsOf = (state: MockState, id: MomentId) => state.runs[id] ?? [];
  const openRun = (state: MockState, id: MomentId) => runsOf(state, id).find((r) => !r.completed) ?? null;
  const isDone = (state: MockState, id: MomentId) => runsOf(state, id).some((r) => r.completed && r.kind === 'full');
  const stateOf = (state: MockState) =>
    programmeState(state.practiceDays, todayIso(), programme.every((m) => isDone(state, m.id)));

  const extraTurn = (x: ExtraLine): MockTurn => ({
    id: x.id,
    parentLine: x.parentLine,
    hint: { kind: 'starters', options: x.starters.length ? x.starters : EXTRA_STARTERS },
    videoUrl: null,
    mood: 'calm',
    demoReply: EXTRA_DEMO_REPLY,
    minLevel: 1,
  });
  /** The run's lines: the planned ones, each followed by the extra questions asked after it (at most 15). */
  const runTurns = (m: MockMoment, run: Pick<StoredRun, 'level' | 'kind'> & { extraLines?: ExtraLine[] }): MockTurn[] => {
    const turns = m.turns.filter((t) => t.minLevel <= run.level);
    const list = turns.length ? turns : m.turns.slice(0, 1);
    const planned = run.kind === 'quick' ? list.slice(0, QUICK_LINES) : list;
    const extras = [...(run.extraLines ?? [])];
    const out: MockTurn[] = [];
    for (const t of planned) {
      out.push(t);
      let after = t.id;
      for (let x = extras.find((e) => e.after === after); x; x = extras.find((e) => e.after === after)) {
        extras.splice(extras.indexOf(x), 1);
        out.push(extraTurn(x));
        after = x.id;
      }
    }
    return out.slice(0, MAX_RESPONSES);
  };

  const isUnlocked = (state: MockState, m: MockMoment, without?: MomentId) => {
    if (m.kind !== 'programme' || m.id === state.hardestMomentId) return true;
    const view = without ? { ...state, runs: { ...state.runs, [without]: [] } } : state;
    // Programme moments open in order: each once the one before it is finished.
    return programme.filter((x) => x.order < m.order).every((x) => isDone(view, x.id));
  };
  const requireConsent = (state: MockState) => {
    if (!state.consented) throw new ApiError('Please read and accept how VANI works first', 428, 'consent_required');
  };

  const toRun = (m: MockMoment, run: StoredRun): Run => {
    const turns = runTurns(m, run);
    const index = Math.min(run.turnIndex, turns.length - 1);
    const extraIds = new Set(run.extraLines.map((x) => x.id));
    return {
      momentId: m.id,
      runNumber: run.runNumber,
      turnIndex: index,
      turnIds: turns.map((t) => t.id),
      extraTurns: turns.filter((t) => extraIds.has(t.id)).map(({ id, parentLine, hint, videoUrl, mood }) => ({ id, parentLine, hint, videoUrl, mood })),
      kind: run.kind,
      replies: run.replies,
      completed: run.completed,
    };
  };

  /** This line is done: on to the next one, or the run is complete after the last. */
  const finishLine = (state: MockState, m: MockMoment, run: StoredRun) => {
    const turns = runTurns(m, run);
    if (run.turnIndex >= turns.length - 1) {
      run.completed = true;
      run.completedOn = todayIso();
      if (run.kind === 'full' && m.kind !== 'baseline') {
        const right = turns.filter((t) => run.firstAttempts[t.id]?.feedback.fix === null).length / turns.length;
        const current = state.levels[m.id] ?? 1;
        if (right >= 0.75) state.levels[m.id] = Math.min(MAX_LEVEL, Math.max(current, run.level <= current ? run.level + 1 : run.level));
        else state.levels[m.id] = current;
      }
      if (!state.certificateEarnedAt && stateOf(state).complete) state.certificateEarnedAt = new Date().toISOString();
      // Her English score moves a little (only after her test; never for the first chat).
      if (state.englishScore !== null && m.kind !== 'baseline') {
        const credits = turns.flatMap((t) => {
          const first = run.firstAttempts[t.id];
          return first ? [lineCredit(slipsOf(first.feedback).length)] : [];
        });
        const before = state.englishScore;
        state.englishScore = before + conversationChange(before, run.level, credits);
        state.scoreChanges.push({ runKey: `${m.id}:${run.runNumber}`, momentId: m.id, before, after: state.englishScore, at: new Date().toISOString() });
      }
    } else run.turnIndex += 1;
  };

  const grammarResults = (m: MockMoment, run: StoredRun) => runTurns(m, run).map((t) => run.firstAttempts[t.id]?.feedback.fix === null);

  const progressOf = (state: MockState, m: MockMoment): MomentProgress => {
    const full = runsOf(state, m.id).filter((r) => r.kind === 'full');
    const done = full.filter((r) => r.completed);
    const open = full.find((r) => !r.completed);
    let status: MomentProgress['status'] = 'locked';
    if (done.length > 0) status = 'done';
    else if (open) status = 'in_progress';
    else if (isUnlocked(state, m)) status = 'available';
    const total = open ? runTurns(m, open).length : m.turns.filter((t) => t.minLevel === 1).length;
    const first = done[0];
    const last = done[done.length - 1];
    return {
      id: m.id,
      title: m.title,
      order: m.order,
      icon: m.icon,
      kind: m.kind,
      week: m.week,
      status,
      responsesTotal: total,
      responsesDone: open ? Math.min(open.turnIndex, total) : 0,
      timesPractised: done.length,
      firstTry: first ? grammarResults(m, first) : null,
      latest: last ? grammarResults(m, last) : null,
      characterName: m.character.name,
    };
  };

  const markPractised = (state: MockState) => {
    const day = todayIso();
    if (!state.practiceDays.includes(day)) state.practiceDays.push(day);
  };

  const weekStartIso = () => {
    const d = today();
    return isoDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)));
  };
  const runItems = (run: StoredRun): SnowflakeItem[] => {
    if (!run.completed) return [];
    const items: SnowflakeItem[] = [run.kind === 'quick' ? { kind: 'quick', amount: SNOWFLAKES.quick } : { kind: 'finished', amount: SNOWFLAKES.finished }];
    // Each extra question answered (or, in older runs, each "Say it again").
    const again = run.replies.reduce((n, r) => n + (r.turnId.startsWith('extra~') ? 1 : Math.max(0, (r.attempt ?? 1) - 1)), 0);
    if (again) items.push({ kind: 'again', amount: Math.min(SNOWFLAKES.againCap, again * SNOWFLAKES.again) });
    return items;
  };
  const snowflakesOf = (state: MockState, since?: string) => {
    const runs = Object.values(state.runs).flat().filter((r) => r.completed && (!since || (r.completedOn ?? '') >= since));
    const stories = state.stories.filter((s) => !since || (s.createdAt ?? '').slice(0, 10) >= since);
    const days = state.practiceDays.filter((d) => !since || d >= since);
    return (
      runs.reduce((n, r) => n + runItems(r).reduce((m, i) => m + i.amount, 0), 0) +
      stories.length * SNOWFLAKES.story +
      days.length * SNOWFLAKES.daily
    );
  };
  const groupOf = (state: MockState): Group | null => {
    if (!state.group) return null;
    const me = { name: `${LEARNER.firstName} Sharma`, firstName: LEARNER.firstName, isMe: true, weekSnowflakes: snowflakesOf(state, weekStartIso()), practisedToday: state.practiceDays.includes(todayIso()) };
    const others = state.group.demo ? DEMO_COLLEAGUES.map((c) => ({ ...c, firstName: c.name.split(' ')[0] ?? c.name, isMe: false })) : [];
    const members = [me, ...others].sort((a, b) => b.weekSnowflakes - a.weekSnowflakes);
    return {
      name: state.group.name,
      code: state.group.code,
      members,
      maxMembers: GROUP_MAX,
      weekTotal: members.reduce((n, m) => n + m.weekSnowflakes, 0),
      weekGoal: GOAL_PER_MEMBER * members.length,
      createdByMe: state.group.createdByMe,
    };
  };
  /** Lines she slipped on and later said right: on another try, or in a later run (as the backend). */
  const linesFixed = (state: MockState): number => {
    const fixed = new Set<string>();
    for (const m of MOMENTS.filter((x) => x.kind !== 'baseline')) {
      const previous: Partial<Record<StoredRun['kind'], StoredRun>> = {};
      for (const run of runsOf(state, m.id)) {
        for (const [turnId, first] of Object.entries(run.firstAttempts)) {
          const last = run.replies.find((r) => r.turnId === turnId);
          if (last && last.attempt > 1 && first.feedback.fix && improvedWords(first.transcript, slipsOf(first.feedback), last.transcript).length) fixed.add(`${m.id}:${turnId}`);
          const before = previous[run.kind]?.firstAttempts[turnId];
          if (before?.feedback.fix && improvedWords(before.transcript, slipsOf(before.feedback), first.transcript).length) fixed.add(`${m.id}:${turnId}`);
        }
        previous[run.kind] = run;
      }
    }
    return fixed.size;
  };
  const groupStatus = (state: MockState): GroupStatus => ({ group: groupOf(state), canJoin: true });

  return {
    async getHome(): Promise<Home> {
      const state = load();
      const ps = stateOf(state);
      const unfinished = programme.find((m) => runsOf(state, m.id).some((r) => !r.completed && r.kind === 'full'));
      const hardest = programme.find((m) => m.id === state.hardestMomentId && !isDone(state, m.id));
      const week = programme.filter((m) => m.week === ps.week);
      const pick = week.find((m) => !isDone(state, m.id)) ?? week[0];
      let recommended: Home['recommended'] = null;
      if (unfinished) recommended = { momentId: unfinished.id, title: unfinished.title, reason: 'continue' };
      else if (hardest) recommended = { momentId: hardest.id, title: hardest.title, reason: 'hardest' };
      else if (pick) recommended = { momentId: pick.id, title: pick.title, reason: ps.harderToday ? 'harder' : 'week' };
      const toldToday = state.stories.some((s) => (s.createdAt ?? '').startsWith(todayIso()));
      return wait({
        learner: LEARNER,
        consented: state.consented,
        baselineDone: !baseline || isDone(state, baseline.id),
        englishTest: state.startScore !== null ? 'done' : state.englishTest ? 'active' : 'not_started',
        programme: { ...ps, totalDays: PROGRAMME_DAYS, weekTitle: WEEK_TITLES[ps.week] ?? '' },
        streak: { days: streak(state.practiceDays, todayIso()), practisedToday: ps.practisedToday },
        recommended,
        storySuggested: ps.harderToday && !toldToday,
        certificateEarned: state.certificateEarnedAt !== null,
        snowflakes: { total: snowflakesOf(state), week: snowflakesOf(state, weekStartIso()) },
        group: (() => {
          const g = groupOf(state);
          return g ? { name: g.name, members: g.members.length, weekTotal: g.weekTotal, weekGoal: g.weekGoal } : null;
        })(),
        groupInvite: !state.group && ps.complete,
      });
    },

    async onboard(input) {
      const state = load();
      state.consented = true;
      state.hardestMomentId = input.hardestMomentId;
      save(state);
      return wait(prefsOf(state));
    },

    async getPreferences() {
      return wait(prefsOf(load()));
    },

    async savePreferences(update) {
      const state = load();
      if (update.clearNudge) state.nudgeTime = null;
      else if (update.nudgeTime) state.nudgeTime = update.nudgeTime;
      if (update.hardestMomentId !== undefined) state.hardestMomentId = update.hardestMomentId || null;
      save(state);
      return wait(prefsOf(state));
    },

    async deleteMyData() {
      const state = load();
      const fresh = emptyState();
      save({
        ...fresh,
        consented: state.consented,
        nudgeTime: state.nudgeTime,
        hardestMomentId: state.hardestMomentId,
        runs: baseline ? { [baseline.id]: runsOf(state, baseline.id) } : {},
        group: null, // her snowflakes are gone too, so she leaves her group
      }); // her test and score go too: she can take the test again
      return wait(undefined);
    },

    async getProgress(): Promise<Progress> {
      const state = load();
      const days = state.practiceDays.length;
      return wait({
        learner: LEARNER,
        moments: MOMENTS.filter((m) => m.kind !== 'baseline').map((m) => progressOf(state, m)),
        trends: { daysPractised: days, fillers: null, grammarSlips: days >= 2 ? 'fewer' : null, linesFixed: linesFixed(state) },
        english:
          state.englishScore !== null && state.startScore !== null
            ? {
                score: state.englishScore,
                start: state.startScore,
                change: state.englishScore - state.startScore,
                band: scoreBand(state.englishScore),
                recent: [...state.scoreChanges]
                  .reverse()
                  .slice(0, 8)
                  .map((c) => ({ at: c.at, change: c.after - c.before, score: c.after, momentTitle: MOMENTS.find((x) => x.id === c.momentId)?.title ?? null })),
              }
            : null,
      });
    },

    async getMoment(id) {
      return wait(toPublicMoment(findMoment(id)));
    },

    async getRun(id) {
      const m = findMoment(id);
      const state = load();
      const runs = runsOf(state, id);
      const run = openRun(state, id) ?? runs[runs.length - 1] ?? null;
      return wait(run ? toRun(m, run) : null);
    },

    async startRun(id, options) {
      const m = findMoment(id);
      const state = load();
      requireConsent(state);
      if (!isUnlocked(state, m)) throw new ApiError('This moment is still locked', 423, 'locked');
      const kind = options?.quick ? 'quick' : 'full';
      const runs = runsOf(state, id);
      const existing = runs.find((r) => !r.completed);
      if (existing && existing.kind === kind && !options?.restart) return wait(toRun(m, existing));
      const kept = runs.filter((r) => r.completed);
      const stored = state.levels[id] ?? 1;
      const harder = m.kind === 'programme' && kind === 'full' && stateOf(state).harderToday;
      const run: StoredRun = {
        runNumber: (runs[runs.length - 1]?.runNumber ?? 0) + 1,
        turnIndex: 0,
        completed: false,
        kind,
        level: m.kind === 'baseline' ? 1 : Math.min(MAX_LEVEL, stored + (harder ? 1 : 0)),
        replies: [],
        ...freshLine(),
        firstAttempts: {},
      };
      state.runs[id] = [...kept, run];
      save(state);
      return wait(toRun(m, run));
    },

    async listen(id, input: ListenInput): Promise<Heard> {
      const m = findMoment(id);
      const state = load();
      requireConsent(state);
      const run = openRun(state, id);
      if (!run) throw new ApiError('No active practice run', 409, 'conflict');
      const turns = runTurns(m, run);
      const turn = turns[Math.min(run.turnIndex, turns.length - 1)];
      if (!turn || turn.id !== input.turnId) throw new ApiError('That line is no longer current', 409, 'conflict');
      // No speech-to-text in this browser: pretend the scripted demo line was said.
      const transcript = input.transcript?.trim() || turn.demoReply;
      return wait({ transcript, heardToken: transcript ? 'mock-heard' : '' });
    },

    async submitReply(id, input: SubmitReplyInput): Promise<Reply> {
      const m = findMoment(id);
      const state = load();
      requireConsent(state);
      if (input.replyId) {
        for (const r of runsOf(state, id)) {
          const saved = r.results[input.replyId];
          if (saved) return wait(saved as Reply);
        }
      }
      const run = openRun(state, id);
      if (!run) throw new ApiError('No active practice run', 409, 'conflict');
      const turns = runTurns(m, run);
      const index = Math.min(run.turnIndex, turns.length - 1);
      const turn = turns[index];
      if (!turn || turn.id !== input.turnId) throw new ApiError('That line is no longer current', 409, 'conflict');
      const transcript = input.transcript.trim();
      const feedback = evaluateReply(turn, transcript, m.possessive === 'his' ? 'his' : 'her');
      const previous = run.replies.find((r) => r.turnId === turn.id);
      const attempt = (previous?.attempt ?? 0) + 1;
      const base = { turnId: turn.id, transcript, attempt };
      if (!feedback.heard) return wait({ ...base, id: null, feedback, outcome: 'not_heard' } satisfies Reply);
      const rude = !offTopic(transcript) && rudeSpeech(transcript);
      if (rude || offTopic(transcript)) {
        const out: Reply = {
          ...base,
          id: null,
          feedback: { heard: true, positives: [], fix: null },
          outcome: 'redirect',
          reprompt: (rude ? RUDE_TEXT : REDIRECT_TEXT)(m.character.name),
          redirectReason: rude ? 'rude' : 'off_topic',
        };
        out.run = toRun(m, run);
        if (input.replyId) run.results[input.replyId] = out;
        save(state);
        return wait(out);
      }
      const baseline = m.kind === 'baseline';
      // Each line is answered once: a slip is shown corrected and the conversation goes on with it.
      const outcome = feedback.fix && !baseline ? 'corrected' : 'next';
      const answer = outcome === 'corrected' ? answerFor(transcript, feedback) : null;
      let followUp = baseline ? null : followUpFor(answer ?? transcript, turns[index + 1]?.parentLine ?? null);
      let addedLine = false;
      if (outcome === 'corrected' && turns.length < MAX_RESPONSES) {
        run.extraLines = [...run.extraLines, { id: `extra~${run.extraLines.length + 1}`, after: turn.id, parentLine: EXTRA_QUESTION, starters: EXTRA_STARTERS }];
        followUp = `Okay, ma'am. ${EXTRA_QUESTION}`;
        addedLine = true;
      }
      const reply: Reply = {
        ...base,
        id: state.nextId++,
        feedback,
        outcome,
        mistakesCount: slipsOf(feedback).length,
        followUp,
        answer,
        addedLine,
        typed: false,
      };
      run.replies = [...run.replies.filter((r) => r.turnId !== turn.id), reply];
      if (!run.firstAttempts[turn.id]) run.firstAttempts[turn.id] = { transcript, feedback };
      finishLine(state, m, run);
      if (!baseline) markPractised(state);
      const out: Reply = { ...reply, run: toRun(m, run) };
      if (input.replyId) run.results[input.replyId] = out;
      save(state);
      return wait(out);
    },

    async getSummary(id): Promise<Summary> {
      const m = findMoment(id);
      const state = load();
      const done = runsOf(state, id).filter((r) => r.completed);
      const last = done[done.length - 1];
      if (!last) throw new ApiError('Finish this moment to see a summary', 404, 'not_found');
      const previous = done.slice(0, -1).filter((r) => r.kind === last.kind);
      const before = previous[previous.length - 1];
      const fullDone = done.filter((r) => r.kind === 'full');
      const firstCompletion = last.kind === 'full' && fullDone.length === 1;
      const later = programme.filter((x) => x.order > m.order);
      const next = m.kind === 'programme' ? (later[0] ?? null) : null;
      const unlocked = firstCompletion
        ? (programme.find((x) => x.id !== id && isUnlocked(state, x) && !isUnlocked(state, x, id)) ?? null)
        : null;
      const fixesOf = (run: StoredRun) =>
        runTurns(m, run).flatMap((t) => {
          const first = run.firstAttempts[t.id];
          return first?.feedback.fix
            ? [
                {
                  turnId: t.id,
                  transcript: first.transcript,
                  fix: first.feedback.fix,
                  tip: first.feedback.tip ?? null,
                  category: first.feedback.category ?? null,
                  moreFixes: first.feedback.moreFixes ?? [],
                  corrected: first.feedback.corrected ?? null,
                },
              ]
            : [];
        });
      const correct = grammarResults(m, last);
      const wentWell = [...new Set(runTurns(m, last).flatMap((t) => last.firstAttempts[t.id]?.feedback.positives ?? []))].slice(0, 2);
      return wait({
        momentId: id,
        title: m.title,
        firstCompletion,
        attempt: previous.length + 1,
        correct: correct.filter(Boolean).length,
        total: correct.length,
        previousCorrect: before ? grammarResults(m, before).filter(Boolean).length : null,
        wentWell,
        unlocked: unlocked ? { id: unlocked.id, title: unlocked.title } : null,
        nextMomentId: next?.id ?? null,
        practise: fixesOf(last),
        previousPractiseCount: before ? fixesOf(before).length : null,
        improved: runTurns(m, last).flatMap((t): ImprovedItem[] => {
          const first = last.firstAttempts[t.id];
          const now = last.replies.find((r) => r.turnId === t.id);
          if (!first || !now) return [];
          const item = (when: ImprovedItem['when'], then: { transcript: string; feedback: Reply['feedback'] }, after: string): ImprovedItem[] => {
            const words = improvedWords(then.transcript, slipsOf(then.feedback), after);
            return words.length ? [{ turnId: t.id, when, before: then.transcript, beforeWrongs: slipsOf(then.feedback).map((x) => x.wrong), after, words }] : [];
          };
          if (now.attempt > 1 && first.feedback.fix) return item('again', first, now.transcript);
          const earlier = before?.firstAttempts[t.id];
          return earlier?.feedback.fix ? item('last_time', earlier, first.transcript) : [];
        }),
        snowflakes: ((): SnowflakesEarned => {
          const items = runItems(last);
          return { earned: items.reduce((n, i) => n + i.amount, 0), items, week: snowflakesOf(state, weekStartIso()) };
        })(),
        score: (() => {
          const c = state.scoreChanges.find((x) => x.runKey === `${m.id}:${last.runNumber}`);
          return c && state.startScore !== null ? { before: c.before, after: c.after, start: state.startScore } : null;
        })(),
      });
    },

    // ---- the onboarding English test (same rules as the backend) ----

    async getEnglishTest() {
      return wait(testOf(load()));
    },

    async startEnglishTest() {
      const state = load();
      requireConsent(state);
      if (state.startScore !== null) throw new ApiError('You have already taken the English test', 409, 'conflict');
      if (!state.englishTest) {
        const first = english.nextQuestion([], 50, 'demo') ?? english.questionOf('');
        state.englishTest = { items: [{ id: first.id, hearings: 0, status: 'asked' }] };
        save(state);
      }
      return wait(testOf(state));
    },

    async listenTest(input) {
      const state = load();
      const item = currentItem(state, input.questionId);
      if (item.hearings >= english.MAX_HEARINGS) throw new ApiError('Please send your answer', 409, 'conflict');
      const q = english.questionOf(input.questionId);
      // No speech-to-text in this browser: pretend the demo answer for this question was said.
      const transcript = input.transcript?.trim() || (english.DEMO_ANSWERS[q.id] ?? '');
      if (!transcript) return wait({ transcript: '', heardToken: '' }); // nothing caught: no try used
      item.hearings += 1;
      save(state);
      return wait({ transcript, heardToken: `mock:${input.questionId}:${transcript}` });
    },

    async answerTest(input): Promise<TestAnswer> {
      const state = load();
      if (input.heardToken !== `mock:${input.questionId}:${input.transcript}`) {
        throw new ApiError('Answers can’t be edited in the test.', 422, 'server');
      }
      const item = currentItem(state, input.questionId);
      const test = state.englishTest;
      if (!test) throw new ApiError('That question is no longer current', 409, 'conflict');
      const grade = english.markAnswer(english.questionOf(input.questionId), input.transcript);
      if (grade.status !== 'answer') {
        if (item.hearings < english.MAX_HEARINGS) {
          const reprompt = grade.status === 'not_heard' ? 'We didn’t catch that. Please say your answer again.' : grade.status === 'rude' ? 'Please don’t be rude. Answer the question kindly, and try again.' : 'Please answer the question in English, just as you would at school.';
          return wait({ outcome: grade.status === 'not_heard' ? 'not_heard' : 'redirect', reprompt, test: testOf(state) });
        }
        item.status = 'skipped';
      } else {
        item.status = 'scored';
        item.performance = grade.performance;
      }
      return wait(nextOf(state, test, item.status === 'skipped'));
    },

    async skipTest(questionId): Promise<TestAnswer> {
      const state = load();
      const item = currentItem(state, questionId);
      const test = state.englishTest;
      if (!test) throw new ApiError('That question is no longer current', 409, 'conflict');
      if (item.hearings < english.MAX_HEARINGS && test.items.filter((x) => x.skippedByHer).length >= english.MAX_SKIPS) throw new ApiError('Please answer this question', 409, 'conflict');
      item.status = 'skipped';
      item.skippedByHer = true;
      return wait(nextOf(state, test, true));
    },

    async getStories() {
      return wait([...load().stories].reverse());
    },

    async tellStory({ audio, transcript }): Promise<Story> {
      const state = load();
      requireConsent(state);
      // No speech-to-text in this browser: like the backend's offline coach, use a demo story.
      const text = transcript?.trim() || (audio ? 'A parent asked me about lunch and I told her he eat well.' : '');
      const clean = text.trim().replace(/\b(named|called|name is)\s+[A-Z][a-z]+/g, '$1 [name]');
      if (clean.split(/\s+/).length < 3) {
        return wait({ id: null, heard: false, transcript: '', positives: [], fix: null, tip: null, betterLine: null, createdAt: null, snowflakes: 0 });
      }
      // Same rules as the backend's offline story coach: every he/she + verb slip, and "in morning".
      const sentences = clean.split(/(?<=[.!?])\s+/);
      const slips = [...clean.matchAll(/\b(he|she) (eat|play|sleep|cry)\b/gi)].map((m) => {
        const sentence = sentences.find((x) => x.includes(m[0])) ?? clean;
        const verb = (m[2] ?? '').toLowerCase() === 'cry' ? 'cries' : `${m[2] ?? ''}s`;
        return { wrong: m[0], better: sentence.replace(m[0], `${m[1] ?? ''} ${verb}`), tip: 'With he or she, add -s: “She eats”, “He plays”.', category: 'agreement' };
      });
      const article = /\b(in|at) (morning|evening|afternoon)\b/i.exec(clean);
      if (article) {
        const sentence = clean.split(/(?<=[.!?])\s+/).find((x) => x.includes(article[0])) ?? clean;
        slips.push({ wrong: article[0], better: sentence.replace(article[0], `${article[1]} the ${article[2]}`), tip: 'Say “in the morning”, with “the”.', category: 'article' });
      }
      const [first, ...rest] = slips;
      const story: Story = {
        id: state.nextId++,
        heard: true,
        transcript: clean,
        positives: ['You explained it clearly'],
        fix: first ? { wrong: first.wrong, better: first.better } : null,
        tip: first?.tip ?? null,
        category: first?.category ?? null,
        moreFixes: rest,
        corrected: null,
        betterLine: 'Thank you for asking. She had a good day and enjoyed her lunch.',
        createdAt: `${todayIso()}T12:00:00`,
        snowflakes: SNOWFLAKES.story,
      };
      state.stories.push(story);
      markPractised(state);
      save(state);
      return wait(story);
    },

    async deleteStory(id) {
      const state = load();
      state.stories = state.stories.filter((s) => s.id !== id);
      save(state);
      return wait(undefined);
    },

    async getCertificate(): Promise<Certificate> {
      const state = load();
      const ps = stateOf(state);
      if (!state.certificateEarnedAt && ps.complete) {
        state.certificateEarnedAt = new Date().toISOString();
        save(state);
      }
      return wait({
        earned: state.certificateEarnedAt !== null,
        name: `${LEARNER.firstName} Sharma`,
        earnedAt: state.certificateEarnedAt,
        moments: programme.map((m) => m.title),
        daysPractised: ps.daysPractised,
        daysNeeded: Math.max(0, PROGRAMME_DAYS - ps.daysPractised),
        momentsLeft: programme.filter((m) => !isDone(state, m.id)).map((m) => m.title),
      });
    },

    async getGroup() {
      return wait(groupStatus(load()));
    },

    async createGroup(name) {
      const state = load();
      requireConsent(state);
      if (state.group) throw new ApiError("You're already in a group. Leave it to start a new one.", 409, 'conflict');
      const clean = name.split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
      if (!clean) throw new ApiError('Enter a group name.', 422, 'server');
      const code = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
      state.group = { name: clean, code, createdByMe: true, demo: false };
      save(state);
      return wait(groupStatus(state));
    },

    async joinGroup(code) {
      const state = load();
      requireConsent(state);
      const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (state.group?.code === clean) return wait(groupStatus(state));
      if (state.group) throw new ApiError("You're already in a group. Leave it to join another.", 409, 'conflict');
      if (clean !== DEMO_GROUP_CODE) throw new ApiError('No group has that code. Check it with your colleague.', 404, 'not_found');
      state.group = { name: 'Sunflower Room', code: DEMO_GROUP_CODE, createdByMe: false, demo: true };
      save(state);
      return wait(groupStatus(state));
    },

    async leaveGroup() {
      const state = load();
      state.group = null;
      save(state);
      return wait(undefined);
    },

    reset() {
      storage.removeItem(STORAGE_KEY);
    },

    /** Puts her in the demo group with three colleagues (screenshots, demos). */
    seedDemoGroup() {
      const state = load();
      state.consented = true;
      state.group = { name: 'Sunflower Room', code: DEMO_GROUP_CODE, createdByMe: false, demo: true };
      save(state);
    },

    /** Recreates the "14 Journey, in progress" state from the design, for demos and reviews. */
    seedDemoProgress() {
      const state = onboardedState();
      state.consented = true;
      if (baseline) {
        // A teacher a week into the programme did the first chat long ago.
        state.runs[baseline.id] = [{ ...freshLine(), runNumber: 1, turnIndex: 0, completed: true, kind: 'full', level: 1, replies: [], firstAttempts: {} }];
      }
      const runsFor = (m: MockMoment, count: number, wrongFirst: string[], wrongLatest: string[]): StoredRun[] =>
        Array.from({ length: count }, (_, i) => {
          const wrong = i === count - 1 && count > 1 ? wrongLatest : wrongFirst;
          const run: StoredRun = { ...freshLine(), runNumber: i + 1, turnIndex: 0, completed: true, kind: 'full', level: 1, replies: [], firstAttempts: {}, completedOn: isoDay(today()) };
          const turns = runTurns(m, run);
          run.turnIndex = turns.length - 1;
          run.replies = turns.map((t) => {
            const said = wrong.includes(t.id) ? t.demoReply : t.hint.kind === 'sentence' ? t.hint.text : t.demoReply;
            const feedback = evaluateReply(t, said, m.possessive === 'his' ? 'his' : 'her');
            run.firstAttempts[t.id] = { transcript: said, feedback };
            return { id: state.nextId++, turnId: t.id, transcript: said, feedback, attempt: 1 };
          });
          return run;
        });
      const [mg, pu, pm] = programme as [MockMoment, MockMoment, MockMoment];
      const [pmRun] = runsFor(pm, 1, ['pm-4'], []);
      if (!pmRun) return;
      state.runs[mg.id] = runsFor(mg, 2, ['mg-1', 'mg-3'], ['mg-1']);
      state.runs[pu.id] = runsFor(pu, 1, ['pu-1', 'pu-2', 'pu-5'], []);
      state.runs[pm.id] = [{ ...pmRun, completed: false, turnIndex: 4, replies: pmRun.replies.slice(0, 4) }];
      const day = today();
      state.practiceDays = Array.from({ length: 6 }, (_, i) => isoDay(new Date(day.getFullYear(), day.getMonth(), day.getDate() - i - 1)));
      // Her English score: 58 from her test, up 4 since over three conversations.
      state.startScore = 58;
      state.englishScore = 62;
      state.scoreChanges = [
        { runKey: `${mg.id}:1`, momentId: mg.id, before: 58, after: 59, at: new Date(day.getTime() - 5 * 864e5).toISOString() },
        { runKey: `${pu.id}:1`, momentId: pu.id, before: 59, after: 60, at: new Date(day.getTime() - 3 * 864e5).toISOString() },
        { runKey: `${mg.id}:2`, momentId: mg.id, before: 60, after: 62, at: new Date(day.getTime() - 864e5).toISOString() },
      ];
      save(state);
    },
  };

  /** After an answer or a skip: the next question, her score, or (too few answers) a fresh start. */
  function nextOf(state: MockState, test: NonNullable<MockState['englishTest']>, skipped: boolean): TestAnswer {
    const scored = test.items.filter((x) => x.status === 'scored').map((x): [number, number] => [english.questionOf(x.id).level, x.performance ?? 0]);
    const next = scored.length < english.QUESTIONS && test.items.length < english.MAX_ASKED ? english.nextQuestion(test.items.map((x) => x.id), english.estimate(scored), 'demo') : null;
    if (next) {
      test.items.push({ id: next.id, hearings: 0, status: 'asked' });
      save(state);
      return { outcome: skipped ? 'skipped' : 'next', reprompt: skipped ? 'Let’s try a different question.' : null, test: testOf(state) };
    }
    state.englishTest = null;
    if (scored.length < english.MIN_SCORED) {
      save(state);
      return { outcome: 'incomplete', reprompt: null, test: testOf(state) };
    }
    state.startScore = state.englishScore = english.toScore(english.estimate(scored));
    save(state);
    return { outcome: 'done', reprompt: null, test: testOf(state) };
  }

  function testOf(state: MockState): EnglishTest {
    if (state.startScore !== null) return { status: 'done', question: null, total: english.QUESTIONS, score: state.startScore, band: scoreBand(state.startScore) };
    const item = state.englishTest?.items.at(-1);
    if (!state.englishTest || !item) return { status: 'not_started', question: null, total: english.QUESTIONS };
    const scored = state.englishTest.items.filter((x) => x.status === 'scored').length;
    return {
      status: 'active',
      question: { id: item.id, number: Math.min(english.QUESTIONS, scored + 1), prompt: english.questionOf(item.id).prompt, triesLeft: Math.max(0, english.MAX_HEARINGS - item.hearings), skipsLeft: Math.max(0, english.MAX_SKIPS - state.englishTest.items.filter((x) => x.skippedByHer).length) },
      total: english.QUESTIONS,
    };
  }

  function currentItem(state: MockState, questionId: string) {
    const item = state.startScore === null ? state.englishTest?.items.at(-1) : undefined;
    if (!item || item.id !== questionId || item.status !== 'asked') throw new ApiError('That question is no longer current', 409, 'conflict');
    return item;
  }

  function prefsOf(state: MockState): Preferences {
    return {
      nudgeTime: state.nudgeTime,
      hardestMomentId: state.hardestMomentId,
      consented: state.consented,
    };
  }
}
