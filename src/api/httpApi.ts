import * as z from 'zod/mini';
import {
  CertificateSchema,
  GroupStatusSchema,
  HeardSchema,
  EnglishTestSchema,
  TestAnswerSchema,
  HomeSchema,
  MomentSchema,
  PreferencesSchema,
  ProgressSchema,
  ReplySchema,
  RunSchema,
  StorySchema,
  SummarySchema,
  type MomentId,
} from '@/types/tutor';
import { toWav16k } from '@/lib/audio/wav';
import { notifySessionLost } from './session';
import { ApiError, type ListenInput, type SubmitReplyInput, type TestAnswerInput, type TestListenInput, type TutorApi } from './types';

/**
 * FastAPI client. Contract (all JSON, snake_case is mapped by the backend to these shapes):
 *
 *   GET  /api/tutor/progress                      → Progress
 *   GET  /api/tutor/moments/{id}                  → Moment
 *   GET  /api/tutor/moments/{id}/run              → Run (unfinished, else latest) | 204 (never practised)
 *   POST /api/tutor/moments/{id}/run              { restart } → Run
 *   POST /api/tutor/moments/{id}/listen           multipart: turn_id, audio → Heard (her words, nothing checked)
 *   POST /api/tutor/moments/{id}/replies          { turnId, transcript, heardToken, replyId } → Reply (with the run)
 *   GET  /api/tutor/moments/{id}/summary          → Summary
 *   GET  /api/tutor/home · POST /onboarding · GET/PUT /preferences · DELETE /me/data
 *   GET/POST /api/tutor/stories · DELETE /stories/{id} · GET /api/tutor/certificate
 *   POST /api/tutor/voice                         { text } → audio/wav (Sarvam Bulbul, English; see lib/audio/voice.ts)
 *   WS   /ws/practice/{id}                        realtime hearing → Heard (see hooks/useLiveReply.ts)
 *
 * Access: the host app opens `/in?uid=..&name=..`; the backend sets the HttpOnly `ai_tutor_session`
 * cookie and redirects to a bare URL. Every call here is bare (`credentials: 'same-origin'`), so
 * the uid never appears in JS or in a URL. Mutations carry `X-Requested-With` (CSRF guard).
 */

const DEFAULT_TIMEOUT_MS = 20_000;
// Hearing a long recording (up to 30 s), or checking (up to 25 s a try, a few keys): a resend after this
// waits for the first and gets its saved result, so it never counts twice.
const REPLY_TIMEOUT_MS = 90_000;

const statusCode = (status: number): ApiError['code'] => {
  // The AccessGate answers 403 when the session cookie is missing/expired.
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 423) return 'locked';
  if (status === 409) return 'conflict';
  if (status === 428) return 'consent_required';
  if (status === 429) return 'rate_limited';
  if (status === 502 || status === 503) return 'unavailable';
  return 'server';
};

const VOICE_TIMEOUT_MS = 30_000;

/** A line in Bulbul's voice (WAV bytes). Only lines the app shows this learner are allowed. */
export async function fetchVoice(text: string, baseUrl: string = import.meta.env.VITE_API_BASE_URL ?? ''): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/tutor/voice`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'audio/wav', 'Content-Type': 'application/json', 'X-Requested-With': 'ai-tutor' },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
    } catch {
      throw new ApiError('Could not reach the tutor service. Check your connection.', 0, 'network');
    }
    if (!response.ok) {
      const code = statusCode(response.status);
      if (code === 'forbidden') notifySessionLost();
      throw new ApiError('Voice is not available right now.', response.status, code);
    }
    // 204: voice is switched off on this server (offline mode).
    if (response.status === 204) throw new ApiError('Voice is switched off.', 204, 'unavailable');
    return await response.arrayBuffer();
  } finally {
    clearTimeout(timer);
  }
}

/** The recording as 16 kHz WAV (the server cuts long ones for speech recognition), with a file name. */
async function audioPart(audio: Blob, name: string): Promise<[Blob, string]> {
  const wav = await toWav16k(audio);
  const ext = wav.type === 'audio/wav' ? 'wav' : audio.type.includes('mp4') ? 'm4a' : 'webm';
  return [wav, `${name}.${ext}`];
}

export function createHttpApi(baseUrl = ''): TutorApi {
  const root = `${baseUrl.replace(/\/$/, '')}/api/tutor`;
  const momentPath = (id: MomentId) => `${root}/moments/${encodeURIComponent(id)}`;

  async function request<S extends z.ZodMiniType>(
    url: string,
    schema: S,
    init: RequestInit & { timeoutMs?: number; allowEmpty?: boolean } = {},
  ): Promise<z.infer<S>> {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, allowEmpty = false, ...rest } = init;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          // CSRF guard: the backend rejects state-changing calls without this header.
          'X-Requested-With': 'ai-tutor',
          ...(rest.body instanceof FormData || !rest.body ? {} : { 'Content-Type': 'application/json' }),
        },
        ...rest,
        signal: controller.signal,
      });
    } catch {
      throw new ApiError('Could not reach the tutor service. Check your connection.', 0, 'network');
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 204 && allowEmpty) return null as z.infer<S>;
    if (!response.ok) {
      let message = 'Something went wrong. Please try again.';
      try {
        const body: unknown = await response.json();
        if (body && typeof body === 'object' && 'detail' in body && typeof body.detail === 'string') message = body.detail;
      } catch {
        /* non-JSON error body */
      }
      const code = statusCode(response.status);
      if (code === 'forbidden') notifySessionLost();
      throw new ApiError(message, response.status, code);
    }

    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiError('The tutor service sent an unexpected response.', response.status, 'invalid_response');
    return parsed.data;
  }

  const json = (body: unknown) => JSON.stringify(body);
  const Empty = z.unknown();
  const noContent = async (url: string) => {
    await request(url, Empty, { method: 'DELETE', allowEmpty: true });
  };

  return {
    getHome: () => request(`${root}/home`, HomeSchema),
    onboard: (input) => request(`${root}/onboarding`, PreferencesSchema, { method: 'POST', body: json(input) }),
    getPreferences: () => request(`${root}/preferences`, PreferencesSchema),
    savePreferences: (update) => request(`${root}/preferences`, PreferencesSchema, { method: 'PUT', body: json(update) }),
    deleteMyData: () => noContent(`${root}/me/data`),
    getProgress: () => request(`${root}/progress`, ProgressSchema),
    getMoment: (id) => request(momentPath(id), MomentSchema),
    getRun: (id) => request(`${momentPath(id)}/run`, z.nullable(RunSchema), { allowEmpty: true }),
    startRun: (id, options) =>
      request(`${momentPath(id)}/run`, RunSchema, {
        method: 'POST',
        body: json({ restart: Boolean(options?.restart), quick: Boolean(options?.quick) }),
      }),
    getEnglishTest: () => request(`${root}/english-test`, EnglishTestSchema),
    startEnglishTest: () => request(`${root}/english-test/start`, EnglishTestSchema, { method: 'POST' }),
    listenTest: async (input: TestListenInput) => {
      const form = new FormData();
      form.set('question_id', input.questionId);
      if (input.transcript) form.set('transcript', input.transcript);
      if (input.audio) form.set('audio', ...(await audioPart(input.audio, 'answer')));
      return request(`${root}/english-test/listen`, HeardSchema, { method: 'POST', body: form, timeoutMs: REPLY_TIMEOUT_MS });
    },
    answerTest: (input: TestAnswerInput) =>
      request(`${root}/english-test/answers`, TestAnswerSchema, { method: 'POST', body: json(input), timeoutMs: REPLY_TIMEOUT_MS }),
    skipTest: (questionId: string) => request(`${root}/english-test/skip`, TestAnswerSchema, { method: 'POST', body: json({ questionId }) }),
    listen: async (id, input: ListenInput) => {
      const form = new FormData();
      form.set('turn_id', input.turnId);
      if (input.transcript) form.set('transcript', input.transcript);
      if (input.audio) form.set('audio', ...(await audioPart(input.audio, 'reply')));
      return request(`${momentPath(id)}/listen`, HeardSchema, { method: 'POST', body: form, timeoutMs: REPLY_TIMEOUT_MS });
    },
    submitReply: (id, input: SubmitReplyInput) =>
      request(`${momentPath(id)}/replies`, ReplySchema, {
        method: 'POST',
        body: json({
          turnId: input.turnId,
          transcript: input.transcript,
          heardToken: input.heardToken || null,
          replyId: input.replyId ?? null,
        }),
        timeoutMs: REPLY_TIMEOUT_MS,
      }),
    getSummary: (id) => request(`${momentPath(id)}/summary`, SummarySchema),
    getStories: () => request(`${root}/stories`, z.array(StorySchema)),
    tellStory: async (input) => {
      const form = new FormData();
      if (input.transcript) form.set('transcript', input.transcript);
      if (input.audio) form.set('audio', ...(await audioPart(input.audio, 'story')));
      return request(`${root}/stories`, StorySchema, { method: 'POST', body: form, timeoutMs: REPLY_TIMEOUT_MS });
    },
    deleteStory: (id) => noContent(`${root}/stories/${id}`),
    getCertificate: () => request(`${root}/certificate`, CertificateSchema),
    getGroup: () => request(`${root}/group`, GroupStatusSchema),
    createGroup: (name) => request(`${root}/group`, GroupStatusSchema, { method: 'POST', body: json({ name }) }),
    joinGroup: (code) => request(`${root}/group/join`, GroupStatusSchema, { method: 'POST', body: json({ code }) }),
    leaveGroup: async () => {
      await request(`${root}/group/leave`, Empty, { method: 'POST', allowEmpty: true });
    },
  };
}

