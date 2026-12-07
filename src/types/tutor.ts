import * as z from 'zod/mini';

// No eval/new Function: keeps the strict Content-Security-Policy (script-src 'self') clean.
z.config({ jitless: true });

/**
 * Domain model + runtime schemas. The HTTP client parses every response with these,
 * so a backend change can never push malformed data into the UI.
 */

export const MomentIdSchema = z.string().check(z.regex(/^[a-z0-9-]{1,64}$/));
export type MomentId = z.infer<typeof MomentIdSchema>;

export const HintSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sentence'), text: z.string(), starters: z.optional(z.nullable(z.array(z.string()))) }),
  z.object({ kind: z.literal('starters'), options: z.array(z.string()).check(z.minLength(1)) }),
]);
export type Hint = z.infer<typeof HintSchema>;

export const TurnSchema = z.object({
  id: z.string(),
  parentLine: z.string(),
  hint: HintSchema,
  /** Avatar-provider clip for this line. Null until the provider is wired in. */
  videoUrl: z.nullable(z.url()),
  /** How the parent comes across on this line (drives the illustrated avatar's face). */
  mood: z._default(z.enum(['calm', 'worried', 'upset']), 'calm'),
});
export type Turn = z.infer<typeof TurnSchema>;
export type Mood = Turn['mood'];

export const CharacterSchema = z.object({
  name: z.string(),
  role: z.string(),
  initials: z.string().check(z.maxLength(3)),
  posterUrl: z.nullable(z.url()),
});
export type Character = z.infer<typeof CharacterSchema>;

export const MomentIconSchema = z.enum(['sun', 'backpack', 'chat', 'handshake', 'school', 'phone', 'bandage', 'star']);
export type MomentIcon = z.infer<typeof MomentIconSchema>;

/** programme = the 15-day course (by week) · anytime = rehearse on demand · baseline = the first chat */
export const MomentKindSchema = z.enum(['programme', 'anytime', 'baseline']);
export type MomentKind = z.infer<typeof MomentKindSchema>;

/** The "Learn" step before a role-play: key phrases and one grammar tip. */
export const LessonSchema = z.object({
  title: z.string(),
  intro: z.string(),
  phrases: z.array(z.object({ text: z.string(), note: z.string() })),
  tip: z.string(),
  /** One line under "Tap and speak your reply" during the role-play. */
  callTip: z.optional(z.string()),
});
export type Lesson = z.infer<typeof LessonSchema>;

export const MomentSchema = z.object({
  id: MomentIdSchema,
  title: z.string(),
  order: z.int().check(z.minimum(1)),
  icon: MomentIconSchema,
  kind: MomentKindSchema,
  week: z.nullable(z.int().check(z.minimum(1)).check(z.maximum(3))),
  scene: z.string(),
  character: CharacterSchema,
  lesson: z.nullable(LessonSchema),
  turns: z.array(TurnSchema).check(z.minLength(1)),
});
export type Moment = z.infer<typeof MomentSchema>;

export const GrammarFixSchema = z.object({
  /** Exact phrase from the transcript to underline / strike. */
  wrong: z.string(),
  /** Full corrected sentence to say instead. */
  better: z.string(),
});
export type GrammarFix = z.infer<typeof GrammarFixSchema>;

/** Another slip in the same reply: one change, with its own rule and category. */
export const SlipSchema = z.object({
  wrong: z.string(),
  better: z.string(),
  tip: z.optional(z.nullable(z.string())),
  category: z.optional(z.nullable(z.string())),
});
export type Slip = z.infer<typeof SlipSchema>;

export const FeedbackSchema = z.object({
  heard: z.boolean(),
  positives: z.array(z.string()),
  fix: z.nullable(GrammarFixSchema),
  /** One-line grammar micro-lesson that comes with a fix. */
  tip: z.optional(z.nullable(z.string())),
  /** What kind of slip the fix is about: tense, agreement, article, preposition, … */
  category: z.optional(z.nullable(z.string())),
  /** Every other slip in the reply, most important first (up to 3). */
  moreFixes: z.optional(z.array(SlipSchema)),
  /** Her whole reply with every slip fixed, when there are several. */
  corrected: z.optional(z.nullable(z.string())),
  /** Optional: how a fluent speaker might say the fixed sentence ("…she will settle in quickly."). */
  natural: z.optional(z.nullable(z.string())),
});
export type Feedback = z.infer<typeof FeedbackSchema>;

/**
 * What a reply led to (each line is answered once):
 * - `not_heard` nothing usable was said (nothing stored): she says it again
 * - `redirect`  not a reply to the parent, or rude: a text asks her to say it again
 * - `next`      no slip: "Well said!" on screen (VANI is text only) and the parent says the next line
 * - `corrected` a slip: her reply corrected on screen straight away; the conversation goes on with it and
 *               the parent asks one extra question (while the conversation has fewer than 15 lines)
 */
export const ReplyOutcomeSchema = z.enum(['not_heard', 'redirect', 'next', 'corrected']);
export type ReplyOutcome = z.infer<typeof ReplyOutcomeSchema>;

const replyShape = {
  /** Null when nothing was stored (not heard, or not a reply to the parent). */
  id: z.optional(z.nullable(z.int())),
  turnId: z.string(),
  transcript: z.string(),
  feedback: FeedbackSchema,
  attempt: z.int().check(z.minimum(1)),
  typed: z.optional(z.boolean()),
  /** Older runs: the words she said right on another try that she slipped on before. */
  improved: z.optional(z.array(z.string())),
  outcome: z.optional(ReplyOutcomeSchema),
  /** Text only, never spoken ("Oops, let’s stay in our conversation!…"). */
  reprompt: z.optional(z.nullable(z.string())),
  /** redirect only: rude (asked to speak with compassion) or off_topic (asked to reply to the parent). */
  redirectReason: z.optional(z.nullable(z.enum(['off_topic', 'rude']))),
  mistakesCount: z.optional(z.int()),
  /** corrected: her whole reply with every slip fixed (the conversation goes on with it). */
  answer: z.optional(z.nullable(z.string())),
  /** corrected: the parent asked one extra question, so the conversation got one line longer. */
  addedLine: z.optional(z.boolean()),
  /** The parent's next line, said aloud (next and corrected). */
  followUp: z.optional(z.nullable(z.string())),
};

/** A reply as stored in a run. */
export const RunReplySchema = z.object(replyShape);

export const RunSchema = z.object({
  momentId: MomentIdSchema,
  runNumber: z.int().check(z.minimum(1)),
  turnIndex: z.int().check(z.minimum(0)),
  /** This run's lines, in order (they follow its hidden difficulty, or "Rehearse now"), extras included. */
  turnIds: z.array(z.string()).check(z.minLength(1)).check(z.maxLength(15)),
  /** The extra questions the parent asked in this run after a slip (not in the moment's lines). */
  extraTurns: z._default(z.array(TurnSchema), []),
  kind: z.enum(['full', 'quick']),
  /** Latest reply per turn, in turn order. */
  replies: z.array(RunReplySchema),
  completed: z.boolean(),
});
export type Run = z.infer<typeof RunSchema>;

/** A checked reply, with the run as it is afterwards (shown once she taps Continue). */
export const ReplySchema = z.object({ ...replyShape, run: z.optional(z.nullable(RunSchema)) });
export type Reply = z.infer<typeof ReplySchema>;

/** Her words exactly as heard, before they are checked, with proof that the server heard them. */
export const HeardSchema = z.object({ transcript: z.string(), heardToken: z.string() });
export type Heard = z.infer<typeof HeardSchema>;

/** The most lines in one conversation, the parent's extra questions included. */
export const MAX_RESPONSES = 15;

/** A run's lines in order: the moment's lines and the extra questions the parent asked. */
export function runTurns(moment: Moment, run: Run | null | undefined): Turn[] {
  if (!run) return moment.turns;
  const byId = new Map([...moment.turns, ...run.extraTurns].map((t) => [t.id, t]));
  return run.turnIds.map((id) => byId.get(id)).filter((t): t is Turn => t !== undefined);
}

export const MomentStatusSchema = z.enum(['locked', 'available', 'in_progress', 'done']);
export type MomentStatus = z.infer<typeof MomentStatusSchema>;

export const MomentProgressSchema = z.object({
  id: MomentIdSchema,
  title: z.string(),
  order: z.int(),
  icon: MomentIconSchema,
  kind: MomentKindSchema,
  week: z.nullable(z.int()),
  status: MomentStatusSchema,
  responsesTotal: z.int().check(z.minimum(1)),
  /** Turns completed in the current (unfinished) run. */
  responsesDone: z.int().check(z.minimum(0)),
  timesPractised: z.int().check(z.minimum(0)),
  /** Per-turn grammar result (true = correct) on the first completed run, and on the latest. */
  firstTry: z.nullable(z.array(z.boolean())),
  latest: z.nullable(z.array(z.boolean())),
  /** Who she talks to in this moment ("Ria’s mother"); shown on the lecture card. */
  characterName: z.optional(z.nullable(z.string())),
});
export type MomentProgress = z.infer<typeof MomentProgressSchema>;

const TrendSchema = z.nullable(z.enum(['fewer', 'same', 'more']));

/** Gentle trends: her first sessions against her latest — never a grade. */
export const TrendsSchema = z.object({
  daysPractised: z.int().check(z.minimum(0)),
  fillers: TrendSchema,
  grammarSlips: TrendSchema,
  /** Lines she slipped on and later said right — her own progress, only ever counts up. */
  linesFixed: z._default(z.int().check(z.minimum(0)), 0),
});
export type Trends = z.infer<typeof TrendsSchema>;

// ---- the English score (10–100): set by the onboarding test, moved a little by each conversation ----

export const ScoreBandSchema = z.enum(['starting', 'building', 'comfortable', 'confident', 'very_confident']);
export type ScoreBand = z.infer<typeof ScoreBandSchema>;

export const EnglishScoreSchema = z.object({
  score: z.int(),
  /** From her test: the score is green above it, red below it. */
  start: z.int(),
  change: z.int(),
  band: ScoreBandSchema,
  /** The last conversations that counted, newest first. */
  recent: z._default(z.array(z.object({ at: z.string(), change: z.int(), score: z.int(), momentTitle: z.optional(z.nullable(z.string())) })), []),
});
export type EnglishScore = z.infer<typeof EnglishScoreSchema>;

export const TestStatusSchema = z.enum(['not_started', 'active', 'done']);
export type TestStatus = z.infer<typeof TestStatusSchema>;

export const EnglishTestSchema = z.object({
  status: TestStatusSchema,
  question: z.nullable(z.object({ id: z.string(), number: z.int(), prompt: z.string(), triesLeft: z.int(), skipsLeft: z._default(z.int(), 0) })),
  total: z.int(),
  score: z.optional(z.nullable(z.int())),
  band: z.optional(z.nullable(ScoreBandSchema)),
});
export type EnglishTest = z.infer<typeof EnglishTestSchema>;

/**
 * - `next` / `skipped` a new question (skipped: two tries without an answer, never scored)
 * - `redirect` / `not_heard` say it again ("Record again")
 * - `done` her score · `incomplete` too few answers to score fairly: the test starts again
 */
export const TestAnswerSchema = z.object({
  outcome: z.enum(['next', 'skipped', 'redirect', 'not_heard', 'done', 'incomplete']),
  reprompt: z.nullable(z.string()),
  test: EnglishTestSchema,
});
export type TestAnswer = z.infer<typeof TestAnswerSchema>;

export const ProgressSchema = z.object({
  learner: z.object({ firstName: z.string() }),
  moments: z.array(MomentProgressSchema),
  trends: TrendsSchema,
  /** Null until her onboarding test. */
  english: z._default(z.nullable(EnglishScoreSchema), null),
});
export type Progress = z.infer<typeof ProgressSchema>;

export const PractiseItemSchema = z.object({
  turnId: z.string(),
  transcript: z.string(),
  fix: GrammarFixSchema,
  tip: z.optional(z.nullable(z.string())),
  category: z.optional(z.nullable(z.string())),
  moreFixes: z.optional(z.array(SlipSchema)),
  corrected: z.optional(z.nullable(z.string())),
});
export type PractiseItem = z.infer<typeof PractiseItemSchema>;

// ---- snowflakes (XP for effort, never for accuracy) -----------------------------------------------

export const SnowflakeItemSchema = z.object({
  kind: z.enum(['finished', 'quick', 'again', 'story', 'daily']),
  amount: z.int().check(z.minimum(0)),
});
export type SnowflakeItem = z.infer<typeof SnowflakeItemSchema>;

/** What one session earned (its end screen, like Duolingo's XP) and her week so far. */
export const SnowflakesEarnedSchema = z.object({
  earned: z.int().check(z.minimum(0)),
  items: z.array(SnowflakeItemSchema),
  week: z.int().check(z.minimum(0)),
});
export type SnowflakesEarned = z.infer<typeof SnowflakesEarnedSchema>;

export const ImprovedItemSchema = z.object({
  turnId: z.string(),
  when: z.enum(['again', 'last_time']),
  before: z.string(),
  beforeWrongs: z.array(z.string()),
  after: z.string(),
  words: z.array(z.string()),
});
export type ImprovedItem = z.infer<typeof ImprovedItemSchema>;

export const SummarySchema = z.object({
  momentId: MomentIdSchema,
  title: z.string(),
  /** True right after the first ever completion of this moment. */
  firstCompletion: z.boolean(),
  unlocked: z.nullable(z.object({ id: MomentIdSchema, title: z.string() })),
  nextMomentId: z.nullable(MomentIdSchema),
  practise: z.array(PractiseItemSchema),
  /** How many sentences to practise there were on the previous run (null on the first run). */
  previousPractiseCount: z.nullable(z.int().check(z.minimum(0))),
  snowflakes: z.optional(z.nullable(SnowflakesEarnedSchema)),
  /** Lines she got right after slipping on them: on another try, or since her last run. */
  improved: z.optional(z.array(ImprovedItemSchema)),
  /** "3 of 5 responses correct · first attempt": first-try grammar on this run (and the one before). */
  attempt: z._default(z.int().check(z.minimum(1)), 1),
  correct: z._default(z.int().check(z.minimum(0)), 0),
  total: z._default(z.int().check(z.minimum(0)), 0),
  previousCorrect: z._default(z.nullable(z.int().check(z.minimum(0))), null),
  /** What went well on this run: up to two things her replies did right. */
  wentWell: z._default(z.array(z.string()), []),
  /** How this conversation moved her English score (null before her test). */
  score: z._default(z.nullable(z.object({ before: z.int(), after: z.int(), start: z.int() })), null),
});
export type Summary = z.infer<typeof SummarySchema>;

// ---- home, onboarding, preferences ---------------------------------------------------------------

export const HomeSchema = z.object({
  learner: z.object({ firstName: z.string() }),
  consented: z.boolean(),
  baselineDone: z.boolean(),
  /** The onboarding English test (it replaces the first chat). */
  englishTest: z._default(TestStatusSchema, 'not_started'),
  programme: z.object({
    day: z.int().check(z.minimum(1)),
    totalDays: z.int().check(z.minimum(1)),
    week: z.int().check(z.minimum(1)),
    weekTitle: z.string(),
    daysPractised: z.int().check(z.minimum(0)),
    practisedToday: z.boolean(),
    /** Day 5 of a week: a harder role-play, and "Tell me what happened". */
    harderToday: z.boolean(),
    complete: z.boolean(),
  }),
  streak: z.object({ days: z.int().check(z.minimum(0)), practisedToday: z.boolean() }),
  recommended: z.nullable(z
    .object({ momentId: MomentIdSchema, title: z.string(), reason: z.enum(['continue', 'hardest', 'week', 'harder']) })),
  storySuggested: z.boolean(),
  certificateEarned: z.boolean(),
  snowflakes: z._default(z.object({ total: z.int().check(z.minimum(0)), week: z.int().check(z.minimum(0)) }), { total: 0, week: 0 }),
  group: z._default(z.nullable(z
    .object({ name: z.string(), members: z.int().check(z.minimum(1)), weekTotal: z.int().check(z.minimum(0)), weekGoal: z.int().check(z.minimum(0)) })), null),
  /** The PRD's group invite: once she finishes the programme, or 30 days after joining. */
  groupInvite: z._default(z.boolean(), false),
});
export type Home = z.infer<typeof HomeSchema>;

export const PreferencesSchema = z.object({
  nudgeTime: z.nullable(z.string()),
  hardestMomentId: z.nullable(z.string()),
  consented: z.boolean(),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

export interface PreferencesUpdate {
  nudgeTime?: string;
  clearNudge?: boolean;
  hardestMomentId?: string;
}

export interface OnboardingInput {
  consent: true;
  hardestMomentId: string | null;
}

// ---- stories, certificate ----------- ------------------------------------------------------------

export const StorySchema = z.object({
  id: z.nullable(z.int()),
  heard: z.boolean(),
  transcript: z.string(),
  positives: z.array(z.string()),
  fix: z.nullable(GrammarFixSchema),
  tip: z.nullable(z.string()),
  betterLine: z.nullable(z.string()),
  createdAt: z.nullable(z.string()),
  snowflakes: z._default(z.int().check(z.minimum(0)), 0),
  category: z.optional(z.nullable(z.string())),
  moreFixes: z.optional(z.array(SlipSchema)),
  corrected: z.optional(z.nullable(z.string())),
});
export type Story = z.infer<typeof StorySchema>;

export const CertificateSchema = z.object({
  earned: z.boolean(),
  name: z.string(),
  earnedAt: z.nullable(z.string()),
  moments: z.array(z.string()),
  daysPractised: z.int().check(z.minimum(0)),
  daysNeeded: z.int().check(z.minimum(0)),
  momentsLeft: z.array(z.string()),
});
export type Certificate = z.infer<typeof CertificateSchema>;

// ---- practice groups (named; up to 5 teachers from one centre) --------------------------------------

/** What members see of each other: name and effort. Never feedback, transcripts or levels. */
export const GroupMemberSchema = z.object({
  name: z.string(),
  firstName: z.string(),
  isMe: z.boolean(),
  weekSnowflakes: z.int().check(z.minimum(0)),
  practisedToday: z.boolean(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;

export const GroupSchema = z.object({
  name: z.string(),
  code: z.string(),
  members: z.array(GroupMemberSchema),
  maxMembers: z.int().check(z.minimum(1)),
  weekTotal: z.int().check(z.minimum(0)),
  weekGoal: z.int().check(z.minimum(0)),
  createdByMe: z.boolean(),
});
export type Group = z.infer<typeof GroupSchema>;

export const GroupStatusSchema = z.object({
  group: z.nullable(GroupSchema),
  /** False when the host app didn't send her centre: groups only mix teachers of one centre. */
  canJoin: z.boolean(),
});
export type GroupStatus = z.infer<typeof GroupStatusSchema>;

