import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '@/api/ApiContext';
import type { ListenInput, StoryInput, SubmitReplyInput, TestAnswerInput, TestListenInput } from '@/api/types';
import type { EnglishTest, GroupStatus, MomentId, OnboardingInput, PreferencesUpdate, Reply, Run } from '@/types/tutor';

export const queryKeys = {
  home: ['home'] as const,
  preferences: ['preferences'] as const,
  stories: ['stories'] as const,
  certificate: ['certificate'] as const,
  progress: ['progress'] as const,
  group: ['group'] as const,
  englishTest: ['english-test'] as const,
  moment: (id: MomentId) => ['moment', id] as const,
  run: (id: MomentId) => ['run', id] as const,
  summary: (id: MomentId) => ['summary', id] as const,
};

export function useHome() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.home, queryFn: () => api.getHome() });
}

export function usePreferences() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.preferences, queryFn: () => api.getPreferences() });
}

/** Anything that changes home, progress or the programme day. */
function useRefreshJourney() {
  const qc = useQueryClient();
  return useCallback(() => {
    for (const key of [queryKeys.home, queryKeys.progress, queryKeys.certificate, queryKeys.group]) void qc.invalidateQueries({ queryKey: key });
  }, [qc]);
}

export function useOnboard() {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useRefreshJourney();
  return useMutation({
    mutationFn: (input: OnboardingInput) => api.onboard(input),
    onSuccess: (prefs) => {
      qc.setQueryData(queryKeys.preferences, prefs);
      refresh();
    },
  });
}

// ---- the onboarding English test ----------------------------------------------------------------------

export function useEnglishTest() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.englishTest, queryFn: () => api.getEnglishTest() });
}

/** Start (or resume) the test, and every answer: the test's new state goes straight into the cache. */
export function useStartEnglishTest() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.startEnglishTest(),
    onSuccess: (test: EnglishTest) => qc.setQueryData(queryKeys.englishTest, test),
  });
}

export function useListenTest() {
  const api = useApi();
  return useMutation({ mutationFn: (input: TestListenInput) => api.listenTest(input) });
}

export function useAnswerTest() {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useRefreshJourney();
  return useMutation({
    mutationFn: (input: TestAnswerInput) => api.answerTest(input),
    onSuccess: (result) => {
      qc.setQueryData(queryKeys.englishTest, result.test);
      if (result.outcome === 'done' || result.outcome === 'incomplete') refresh();
    },
  });
}

export function useSkipTest() {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useRefreshJourney();
  return useMutation({
    mutationFn: (questionId: string) => api.skipTest(questionId),
    onSuccess: (result) => {
      qc.setQueryData(queryKeys.englishTest, result.test);
      if (result.outcome === 'done' || result.outcome === 'incomplete') refresh();
    },
  });
}

export function useSavePreferences() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (update: PreferencesUpdate) => api.savePreferences(update),
    onSuccess: (prefs) => {
      qc.setQueryData(queryKeys.preferences, prefs);
      void qc.invalidateQueries({ queryKey: queryKeys.home });
    },
  });
}

export function useDeleteMyData() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteMyData(),
    onSuccess: () => {
      void qc.invalidateQueries();
    },
  });
}

export function useStories() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.stories, queryFn: () => api.getStories() });
}

export function useTellStory() {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useRefreshJourney();
  return useMutation({
    mutationFn: (input: StoryInput) => api.tellStory(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.stories });
      refresh();
    },
  });
}

export function useDeleteStory() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteStory(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: queryKeys.stories }),
  });
}

export function useCertificate() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.certificate, queryFn: () => api.getCertificate() });
}

export function useProgress() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.progress, queryFn: () => api.getProgress() });
}

export function useMoment(id: MomentId) {
  const api = useApi();
  // Scripts don't change during a session.
  return useQuery({ queryKey: queryKeys.moment(id), queryFn: () => api.getMoment(id), staleTime: Infinity });
}

export function useSummary(id: MomentId) {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.summary(id), queryFn: () => api.getSummary(id) });
}

export function useRun(id: MomentId) {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.run(id), queryFn: () => api.getRun(id) });
}

/** Resumes the unfinished run or starts one. Used when the conversation screen opens. */
export function useStartRun(id: MomentId) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (options?: { restart?: boolean; quick?: boolean }) => api.startRun(id, options),
    onSuccess: (run) => {
      qc.setQueryData<Run | null>(queryKeys.run(id), run);
      void qc.invalidateQueries({ queryKey: queryKeys.progress });
    },
  });
}

/**
 * A checked reply (upload path and realtime path alike). Her practice day may have changed; the run
 * itself is applied with `useApplyRun`: at once on a retry, after Continue when the line is done.
 */
export function useApplyReply() {
  const qc = useQueryClient();
  return useCallback(
    (reply: Reply) => {
      if (!reply.feedback.heard) return;
      void qc.invalidateQueries({ queryKey: queryKeys.home }); // practice day / streak
    },
    [qc],
  );
}

/** Show the run as the server has it after a reply (the next line, or the finished run). */
export function useApplyRun(id: MomentId) {
  const qc = useQueryClient();
  return useCallback(
    (run: Run) => {
      qc.setQueryData<Run | null>(queryKeys.run(id), run);
      void qc.invalidateQueries({ queryKey: queryKeys.progress });
      void qc.invalidateQueries({ queryKey: queryKeys.home });
      if (run.completed) {
        void qc.invalidateQueries({ queryKey: queryKeys.summary(id) });
        void qc.invalidateQueries({ queryKey: queryKeys.certificate });
        void qc.invalidateQueries({ queryKey: queryKeys.group }); // her week's snowflakes
      }
    },
    [id, qc],
  );
}

export function useSubmitReply(id: MomentId) {
  const api = useApi();
  const applyReply = useApplyReply();
  return useMutation({
    mutationFn: (input: SubmitReplyInput) => api.submitReply(id, input),
    onSuccess: applyReply,
  });
}

/** Hear a recorded reply (upload path): her words exactly as heard, nothing checked yet. */
export function useListen(id: MomentId) {
  const api = useApi();
  return useMutation({ mutationFn: (input: ListenInput) => api.listen(id, input) });
}

// ---- practice groups --------------------------------------------------------------------------------

export function useGroup() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.group, queryFn: () => api.getGroup() });
}

function useGroupMutation<A>(fn: (arg: A) => Promise<GroupStatus | undefined>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (status) => {
      if (status) qc.setQueryData(queryKeys.group, status);
      else void qc.invalidateQueries({ queryKey: queryKeys.group });
      void qc.invalidateQueries({ queryKey: queryKeys.home });
    },
  });
}

export function useCreateGroup() {
  const api = useApi();
  return useGroupMutation((name: string) => api.createGroup(name));
}

export function useJoinGroup() {
  const api = useApi();
  return useGroupMutation((code: string) => api.joinGroup(code));
}

export function useLeaveGroup() {
  const api = useApi();
  return useGroupMutation(() => api.leaveGroup().then(() => undefined));
}

