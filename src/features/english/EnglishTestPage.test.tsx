import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMic } from '@/test/fakeMic';
import { renderRoute, testApi } from '@/test/utils';
import { ApiError } from '@/api/types';

vi.mock('@/hooks/useRecorder', () => import('@/test/fakeMic'));

beforeEach(() => fakeMic.reset());

async function answerOnce(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Start speaking your answer' }));
  await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
  await screen.findByRole('region', { name: 'We heard' });
  await user.click(screen.getByRole('button', { name: 'Send answer' }));
}

describe('English check', () => {
  it('six spoken answers, never editable, then a score out of 100', async () => {
    const user = userEvent.setup();
    const { router } = renderRoute('/english-test');
    expect(await screen.findByRole('heading', { name: 'Let’s find your English level' })).toBeInTheDocument();
    expect(screen.getByText('Questions get easier or harder as you go, so your score is fair.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start the check' }));

    expect(await screen.findByText('Question 1 of 6')).toBeInTheDocument();
    expect(screen.getByText('VANI asks')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start speaking your answer' }));
    expect(screen.getAllByText('When you’re done speaking, tap Stop').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    const heard = await screen.findByRole('region', { name: 'We heard' });
    expect(heard).toHaveTextContent('Answers can’t be edited in the test');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument(); // no editing in the test
    // One more recording is allowed, then no more.
    await user.click(screen.getByRole('button', { name: 'Record again' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    await screen.findByRole('region', { name: 'We heard' });
    expect(screen.queryByRole('button', { name: 'Record again' })).not.toBeInTheDocument();
    expect(screen.getByText('This is your last recording for this question.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send answer' }));

    for (let n = 2; n <= 6; n++) {
      expect(await screen.findByText(`Question ${n} of 6`)).toBeInTheDocument();
      await answerOnce(user);
    }
    expect(await screen.findByRole('heading', { name: 'Your English score' })).toBeInTheDocument();
    const score = Number(screen.getByRole('status').textContent?.replace('/100', ''));
    expect(score).toBeGreaterThanOrEqual(10);
    expect(score).toBeLessThanOrEqual(100);
    await user.click(screen.getByRole('button', { name: 'Start practising' }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(screen.queryByRole('heading', { name: 'Find your English score' })).not.toBeInTheDocument();
  });

  it('an off-task answer is never scored: she says it again', async () => {
    const user = userEvent.setup();
    renderRoute('/english-test');
    await user.click(await screen.findByRole('button', { name: 'Start the check' }));
    fakeMic.transcript = 'Give me the recipe for brownies';
    await answerOnce(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('Please answer the question in English');
    expect(screen.getByText('Question 1 of 6')).toBeInTheDocument();
  });

  it('a recording that fails or catches nothing never traps her: she records again or skips', async () => {
    const user = userEvent.setup();
    const api = testApi();
    renderRoute('/english-test', api);
    await user.click(await screen.findByRole('button', { name: 'Start the check' }));
    await screen.findByText('Question 1 of 6');
    const prompt = () => document.querySelector('#test-question')?.textContent;
    const first = prompt();
    const real = api.listenTest.bind(api);
    api.listenTest = () => Promise.resolve({ transcript: '', heardToken: '' });
    await user.click(screen.getByRole('button', { name: 'Start speaking your answer' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByText('We didn’t catch that. Please tap the mic and try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start speaking your answer' })).toBeEnabled(); // no try used
    api.listenTest = () => Promise.reject(new ApiError('Couldn’t hear that just now. Please try again.', 502, 'unavailable'));
    await user.click(screen.getByRole('button', { name: 'Start speaking your answer' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByText('Couldn’t hear that just now. Please try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start speaking your answer' })).toBeEnabled();
    // A way past the question: skipping never counts against her.
    await user.click(screen.getByRole('button', { name: 'Skip this question' }));
    await vi.waitFor(() => expect(prompt()).not.toBe(first));
    expect(screen.getByText('Question 1 of 6')).toBeInTheDocument();
    api.listenTest = real;
    await answerOnce(user);
    expect(await screen.findByText('Question 2 of 6')).toBeInTheDocument();
  });

  it('a microphone that gives no sound sends nothing and says how to fix it', async () => {
    const user = userEvent.setup();
    const api = testApi();
    const listen = vi.spyOn(api, 'listenTest');
    renderRoute('/english-test', api);
    await user.click(await screen.findByRole('button', { name: 'Start the check' }));
    fakeMic.dead = true;
    await user.click(await screen.findByRole('button', { name: 'Start speaking your answer' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByRole('alert', { name: 'We can’t hear your microphone' })).toHaveTextContent('Privacy & security');
    expect(listen).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Skip this question' })).toBeInTheDocument();
  });

  it('home invites her to take the check until it is done', async () => {
    renderRoute('/');
    const invite = (await screen.findByRole('heading', { name: 'Find your English score' })).closest('section') as HTMLElement;
    expect(within(invite).getByRole('link', { name: 'Take the English check' })).toHaveAttribute('href', '/english-test');
  });
});

describe('English score on Progress', () => {
  it('shows the score, the difference since the check in green, and recent conversations', async () => {
    const api = testApi();
    api.seedDemoProgress(); // 58 from her check, 62 now
    renderRoute('/progress', api);
    const card = (await screen.findByRole('heading', { name: 'Your English score' })).closest('section') as HTMLElement;
    expect(card).toHaveTextContent('62/100');
    expect(card).toHaveTextContent('Getting comfortable');
    expect(within(card).getByText('Up 4 points since your check')).toBeInTheDocument();
    expect(within(card).getByText('+4 since your check').parentElement).toHaveClass('text-ok-strong');
    expect(card).toHaveTextContent('Started at 58 in your English check');
    expect(within(card).getByRole('img', { name: 'Score 62 out of 100; your check gave 58' })).toBeInTheDocument();
    expect(within(card).getAllByRole('listitem')).toHaveLength(3);
  });

  it('shows a drop in red', async () => {
    const api = testApi();
    api.seedDemoProgress();
    const progress = await api.getProgress();
    vi.spyOn(api, 'getProgress').mockResolvedValue({ ...progress, english: { score: 55, start: 58, change: -3, band: 'comfortable', recent: [] } });
    renderRoute('/progress', api);
    const badge = (await screen.findByText('−3 since your check')).parentElement;
    expect(badge).toHaveClass('text-danger-ink');
    expect(screen.getByText('Down 3 points since your check')).toBeInTheDocument();
  });

  it('invites her to take the check before she has a score', async () => {
    renderRoute('/progress');
    expect(await screen.findByRole('link', { name: 'Take the English check' })).toHaveAttribute('href', '/english-test');
  });
});
