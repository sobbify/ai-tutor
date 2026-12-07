/**
 * The onboarding English test and the English score, for the browser-only demo. Mirrors
 * backend/src/ai_tutor/services/english.py: the same questions, the same estimate (most likely ability
 * given every answer, with a wide prior at 50) and the same small, fair change after a conversation.
 */
import type { ScoreBand } from '@/types/tutor';
import { evaluateReply, offTopic, rudeSpeech } from './evaluator';
import type { MockTurn } from './content';

export interface TestQuestionDef {
  id: string;
  level: 1 | 2 | 3 | 4 | 5;
  prompt: string;
}

export const QUESTIONS_BANK: TestQuestionDef[] = [
  { id: 't1-name', level: 1, prompt: 'Please tell me your name and which class you teach.' },
  { id: 't1-favourite', level: 1, prompt: 'What is your favourite part of the school day?' },
  { id: 't1-play', level: 1, prompt: 'What do the children in your class like to play?' },
  { id: 't1-morning', level: 1, prompt: 'How do you come to school every morning?' },
  { id: 't2-yesterday', level: 2, prompt: 'What did you do with your class yesterday?' },
  { id: 't2-lunch', level: 2, prompt: 'A parent asks you: “Did Aarav eat his lunch today?” What do you say?' },
  { id: 't2-crying', level: 2, prompt: 'A mother tells you: “Ria is crying at the gate.” What do you say to her?' },
  { id: 't2-happy', level: 2, prompt: 'Tell me about a child in your class who is always happy. What does the child do?' },
  { id: 't3-sports', level: 3, prompt: 'A father asks: “What will the children do on Sports Day?” Answer him.' },
  { id: 't3-cough', level: 3, prompt: 'A child in your class has a bad cough. What will you tell the parent, and why?' },
  { id: 't3-bottle', level: 3, prompt: 'Politely ask a parent to send a water bottle every day, and say why.' },
  { id: 't3-plan', level: 3, prompt: 'What will you plan for your class next week?' },
  { id: 't4-friends', level: 4, prompt: 'A mother says: “My son has not made any friends yet.” Reassure her and tell her what you have noticed.' },
  { id: 't4-upset', level: 4, prompt: 'Tell me about a time a child was upset in class. What happened, and what did you do?' },
  { id: 't4-homework', level: 4, prompt: 'A parent says the homework is too much for her child. How do you respond?' },
  { id: 't4-first-week', level: 4, prompt: 'A new parent asks how the first week of school works. Explain it to her.' },
  { id: 't5-nap', level: 5, prompt: 'A parent asks you to let her child skip the afternoon nap every day. If you disagreed, what would you say?' },
  { id: 't5-scratch', level: 5, prompt: 'A father is angry because his child got a small scratch while playing. Calm him and explain what you will do so it doesn’t happen again.' },
  { id: 't5-change', level: 5, prompt: 'If you could change one thing about how parents and teachers talk to each other, what would it be, and why?' },
  { id: 't5-section', level: 5, prompt: 'A parent wants her child moved to another section because of one difficult classmate. How would you respond fairly?' },
];
export const BY_ID = new Map(QUESTIONS_BANK.map((q) => [q.id, q]));
/** A question by id (an unknown id falls back to the first: never happens with ids from this list). */
export const questionOf = (id: string): TestQuestionDef => BY_ID.get(id) ?? (QUESTIONS_BANK[0] as TestQuestionDef);

export const QUESTIONS = 6;
export const MAX_ASKED = 9;
export const MIN_SCORED = 4;
export const MAX_HEARINGS = 2;
export const MAX_SKIPS = 2;
export const FIRST_LEVEL = 2;
/** What a recording "said" in the demo, for each question (a few with slips). */
export const DEMO_ANSWERS: Record<string, string> = {
  't1-name': "My name is Priya and I teach the nursery class.",
  't1-favourite': "I like circle time in the morning because the children are very happy.",
  't1-play': "They like to play with blocks and the slide.",
  't1-morning': "I come to school by bus every morning.",
  't2-yesterday': "Yesterday we sang songs and the children played with clay.",
  't2-lunch': "Yes ma'am, he eat all his lunch today.",
  't2-crying': "Don't worry ma'am, she will be fine after some time.",
  't2-happy': "Aarav is always happy, he help his friends and he sing songs.",
  't3-sports': "The children will run races and they will do a small dance.",
  't3-cough': "I will tell her that he cough a lot today, so please take him to the doctor.",
  't3-bottle': "Please send a water bottle every day, because the children get thirsty after playing.",
  't3-plan': "Next week we will learn about colours and we will paint pictures.",
  't4-friends': "He has started to play with two boys, so I think he will make friends soon.",
  't4-upset': "One day a girl was crying because she miss her mother, so I gave her a hug and we read a story.",
  't4-homework': "I understand ma'am, I will give less homework and we can talk about it next week.",
  't4-first-week': "In the first week the children come for two hours, and then we slowly make it longer.",
  't5-nap': "If she skipped her nap, she would be very tired, so I would suggest a shorter nap instead.",
  't5-scratch': "I am sorry sir, it was a small scratch while playing, and I will watch the children more closely.",
  't5-change': "If I could change one thing, I would ask parents to talk to us more often.",
  't5-section': "I understand your worry ma'am, but first I would like to talk to both children and see how it goes.",
};

const DIFFICULTY: Record<number, number> = { 1: 25, 2: 40, 3: 55, 4: 70, 5: 85 };
const PRIOR_MEAN = 50;
const PRIOR_SD = 25;
const SLOPE = 9;

export const expected = (ability: number, difficulty: number) => 1 / (1 + Math.exp(-(ability - difficulty) / SLOPE));

/** The most likely ability (0–110) given every (level, performance), with a wide prior at 50. */
export function estimate(answers: Array<[number, number]>): number {
  let best = PRIOR_MEAN;
  let bestLl = -Infinity;
  for (let step = 0; step <= 220; step++) {
    const ability = step / 2;
    let ll = -((ability - PRIOR_MEAN) ** 2) / (2 * PRIOR_SD ** 2);
    for (const [level, perf] of answers) {
      const p = Math.min(Math.max(expected(ability, DIFFICULTY[level] ?? 55), 1e-6), 1 - 1e-6);
      ll += perf * Math.log(p) + (1 - perf) * Math.log(1 - p);
    }
    if (ll > bestLl) [best, bestLl] = [ability, ll];
  }
  return best;
}

export const toScore = (ability: number) => Math.max(10, Math.min(100, Math.round(ability)));

export function nextQuestion(used: string[], ability: number, seed: string): TestQuestionDef | null {
  const levels = [1, 2, 3, 4, 5];
  const gap = (lv: number) => Math.abs((DIFFICULTY[lv] ?? 0) - ability);
  const target = used.length === 0 ? FIRST_LEVEL : levels.reduce((a, b) => (gap(b) < gap(a) ? b : a));
  for (const lv of [...levels].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b)) {
    const free = QUESTIONS_BANK.filter((q) => q.level === lv && !used.includes(q.id));
    if (free.length) {
      let h = 0;
      for (const ch of `${seed}|${used.length}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      return free[h % free.length] ?? null;
    }
  }
  return null;
}

export type MockGrade = { status: 'answer' | 'not_heard' | 'off_topic' | 'rude'; performance: number };

const LINKS = new Set(['because', 'so', 'when', 'if', 'but', 'and', 'then', 'after', 'before', 'while', 'although']);
const TARGET: Record<number, RegExp> = {
  2: /\b(\w+ed|was|were|did|ate|went|had|came)\b/i,
  3: /\b(will|going to|please)\b/i,
  4: /\b(has|have|had|then|first)\b/i,
  5: /\b(if|would|could)\b/i,
};

/** The demo's marker: mistakes, length, linking words and the form the question invites. */
export function markAnswer(q: TestQuestionDef, transcript: string): MockGrade {
  const said = transcript.trim();
  const words = said.toLowerCase().match(/[a-z']+/g)?.filter((w) => !/^(u+m+|u+h+|hmm+)$/.test(w)) ?? [];
  if (!words.length) return { status: 'not_heard', performance: 0 };
  if (offTopic(said)) return { status: 'off_topic', performance: 0 };
  if (rudeSpeech(said)) return { status: 'rude', performance: 0 };
  const turn = { id: q.id, parentLine: q.prompt, hint: { kind: 'starters', options: [''] }, videoUrl: null, mood: 'calm', demoReply: '', minLevel: 1 } as MockTurn;
  const feedback = evaluateReply(turn, said, 'her');
  const errors = feedback.fix ? 1 + (feedback.moreFixes?.length ?? 0) : 0;
  const n = words.length;
  let vocabulary = n < 3 ? 0 : n < 7 ? 1 : n < 13 ? 2 : n < 20 ? 3 : 4;
  if (vocabulary < 4 && words.filter((w) => LINKS.has(w)).length >= 2) vocabulary++;
  let task = n < 4 ? 1 : n >= 8 ? 3 : 2;
  if (q.level === 1 || TARGET[q.level]?.test(said)) task = Math.min(4, task + 1);
  let grammar = errors === 0 ? 4 : errors === 1 ? 3 : errors <= 3 ? 2 : 1;
  if (n < 5) grammar = Math.min(grammar, 2);
  if (q.level >= 4 && n < 8) task = Math.min(task, 1);
  return { status: 'answer', performance: Math.round(((0.45 * grammar + 0.25 * vocabulary + 0.3 * task) / 4) * 1000) / 1000 };
}

export function band(score: number): ScoreBand {
  return score < 35 ? 'starting' : score < 55 ? 'building' : score < 70 ? 'comfortable' : score < 85 ? 'confident' : 'very_confident';
}

/** After a finished conversation: (change, …) at her score, for a run of `level` (1–4). */
export function conversationChange(score: number, level: number, credits: number[]): number {
  if (!credits.length) return 0;
  const performance = credits.reduce((a, b) => a + b, 0) / credits.length;
  const exp = expected(score, ({ 1: 35, 2: 50, 3: 65, 4: 80 } as Record<number, number>)[level] ?? 80);
  const weight = Math.min(1, credits.length / 5);
  const raw = 6 * weight * (performance - exp);
  const rounded = raw >= 0 ? Math.floor(raw + 0.5) : Math.ceil(raw - 0.5);
  return Math.max(10 - score, Math.min(100 - score, Math.max(-3, Math.min(3, rounded))));
}

/** One answered line: 1 if right, less with each slip. */
export const lineCredit = (slips: number) => (slips === 0 ? 1 : slips === 1 ? 0.6 : slips === 2 ? 0.35 : 0.2);
