import type {
  Certificate,
  GroupStatus,
  EnglishTest,
  TestAnswer,
  Heard,
  Home,
  Moment,
  MomentId,
  OnboardingInput,
  Preferences,
  PreferencesUpdate,
  Progress,
  Reply,
  Run,
  Story,
  Summary,
} from '@/types/tutor';

/** A spoken story from the upload path: the recording and the browser's transcript, if any. */
export interface StoryInput {
  audio: Blob | null;
  transcript: string | null;
}

export interface ListenInput {
  turnId: string;
  /** Recorded audio. The real backend transcribes it (Sarvam Saaras, verbatim). */
  audio: Blob | null;
  /** Browser-side transcript (Web Speech API): used only by the offline demo, never by the real backend. */
  transcript: string | null;
}

export interface TestListenInput {
  questionId: string;
  audio: Blob | null;
  /** Browser-side transcript: the offline demo only. */
  transcript: string | null;
}

export interface TestAnswerInput {
  questionId: string;
  /** Exactly as heard: answers can't be edited in the test. */
  transcript: string;
  heardToken: string;
}

export interface SubmitReplyInput {
  turnId: string;
  /** Her words: as heard, or as she fixed them after reading them. */
  transcript: string;
  /** From listen() or the socket: shows the server heard her say it. */
  heardToken: string;
  /** One id per reply, so a resend after a dropped connection is never checked or counted twice. */
  replyId?: string;
}

/**
 * Everything the UI needs from the tutor backend. Two implementations:
 * - `createMockApi` — in-browser, demo data in localStorage (default; no backend needed)
 * - `createHttpApi` — FastAPI backend (`VITE_API_MODE=http`)
 */
export interface TutorApi {
  getHome(): Promise<Home>;
  onboard(input: OnboardingInput): Promise<Preferences>;
  getPreferences(): Promise<Preferences>;
  savePreferences(update: PreferencesUpdate): Promise<Preferences>;
  /** Deletes her practice history and stories (keeps her consent). */
  deleteMyData(): Promise<void>;
  getProgress(): Promise<Progress>;
  getMoment(momentId: MomentId): Promise<Moment>;
  /** The unfinished run, else the latest completed one; null if never practised. */
  getRun(momentId: MomentId): Promise<Run | null>;
  /** Resume the unfinished run, or start a new one (`restart` always starts fresh; `quick` = Rehearse now). */
  startRun(momentId: MomentId, options?: { restart?: boolean; quick?: boolean }): Promise<Run>;
  /** The onboarding English test: its state, start (or resume) it, hear an answer, mark it. */
  getEnglishTest(): Promise<EnglishTest>;
  startEnglishTest(): Promise<EnglishTest>;
  listenTest(input: TestListenInput): Promise<Heard>;
  answerTest(input: TestAnswerInput): Promise<TestAnswer>;
  /** "Skip this question" when recording keeps failing (never scored; at most twice). */
  skipTest(questionId: string): Promise<TestAnswer>;
  /** Hear a recorded reply: her words exactly as heard (nothing is checked or stored yet). */
  listen(momentId: MomentId, input: ListenInput): Promise<Heard>;
  /** Check the words she read (and maybe fixed). Each line is answered once: `reply.run` is the run after it. */
  submitReply(momentId: MomentId, input: SubmitReplyInput): Promise<Reply>;
  /** Summary of the latest completed run. */
  getSummary(momentId: MomentId): Promise<Summary>;
  getStories(): Promise<Story[]>;
  /** "Tell me what happened", recorded and uploaded when the realtime socket isn't available. */
  tellStory(input: StoryInput): Promise<Story>;
  deleteStory(id: number): Promise<void>;
  getCertificate(): Promise<Certificate>;
  /** Her practice group (named, same centre, up to 5), or null. */
  getGroup(): Promise<GroupStatus>;
  createGroup(name: string): Promise<GroupStatus>;
  /** Join with a colleague's invite code (letters and digits; spaces and dashes are ignored). */
  joinGroup(code: string): Promise<GroupStatus>;
  /** She can leave any time. */
  leaveGroup(): Promise<void>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code:
      | 'forbidden'
      | 'not_found'
      | 'locked'
      | 'conflict'
      | 'consent_required'
      | 'rate_limited'
      | 'unavailable'
      | 'network'
      | 'invalid_response'
      | 'server',
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
