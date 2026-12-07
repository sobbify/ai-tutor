import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMic } from '@/test/fakeMic';
import { renderRoute, testApi } from '@/test/utils';
import { ApiError } from '@/api/types';

vi.mock('@/hooks/useRecorder', () => import('@/test/fakeMic'));

beforeEach(() => {
  fakeMic.reset();
});

const EXTRA = "Could you tell me a little more about that, ma'am?";

/** Record (her words come back to check), then send them as heard. */
async function speak(user: ReturnType<typeof userEvent.setup>, transcript: string | null) {
  fakeMic.transcript = transcript;
  await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
  await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
  await screen.findByRole('region', { name: 'Is this what you said?' });
  await user.click(screen.getByRole('button', { name: 'Send' }));
}

describe('Conversation', () => {
  it('runs a turn: the hint → recording (tap Stop) → her words to check → corrected → one more question', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');

    expect(await screen.findByText('Response 1 of 5')).toBeInTheDocument();
    expect(screen.getByText('Ria’s mother at the gate, in Ria’s first week of school.', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Tap and speak your reply')).toBeInTheDocument();
    // The hint comes before she replies: folded by default (Figma "open the hint"), large black text.
    const hint = screen.getByRole('region', { name: 'Suggested reply' });
    expect(within(hint).queryByText('She will…')).not.toBeInTheDocument();
    await user.click(within(hint).getByRole('button', { name: 'open the hint' }));
    const starter = within(hint).getByText('She will…');
    expect(starter.closest('ul')).toHaveClass('text-ink', 'text-[17px]');
    expect(within(hint).getByRole('button', { name: 'Hide the hint' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('button', { name: /full answer/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/We will start with her favourite songs/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Start speaking your reply' }));
    // The whole time she speaks: tap Stop when done (it also stops by itself after 5 s of quiet).
    expect((await screen.findAllByText('When you’re done speaking, tap Stop')).length).toBeGreaterThan(0);
    expect(screen.getByText('It also stops by itself after 5 seconds of quiet.')).toBeInTheDocument();
    expect(screen.getByText('Recording · we’re listening')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));

    // Her words exactly as heard, to check before they are sent.
    const review = await screen.findByRole('region', { name: 'Is this what you said?' });
    expect(within(review).getByRole('textbox', { name: 'Your reply' })).toHaveValue('Good morning. Don’t worry, she settle quickly.');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // A slip: her reply corrected straight away, and the parent has one more question.
    const corrected = await screen.findByRole('region', { name: 'Here’s your reply, corrected:' });
    expect(corrected).toHaveTextContent('“Good morning. Don’t worry, she will settle quickly.”');
    expect(corrected).toHaveTextContent('Ria’s mother has one more question for you.');
    expect(screen.getByRole('region', { name: 'Grammar fix' })).toHaveTextContent('Tense');
    expect(screen.queryByRole('region', { name: 'Have another go' })).not.toBeInTheDocument();
    expect(screen.getByText('Response 1 of 6')).toBeInTheDocument(); // the conversation got one line longer

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Response 2 of 6')).toBeInTheDocument();
    const chat = screen.getByRole('list', { name: 'Conversation so far' });
    expect(chat).toHaveTextContent(`Okay, ma'am. ${EXTRA}`);

    await speak(user, 'Yes ma’am, she is very happy in the class.');
    expect(await screen.findByRole('heading', { name: 'Well said!' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Response 3 of 6')).toBeInTheDocument();
    // The parent reacts to what she said, then carries on with her next line.
    expect(screen.getByRole('list', { name: 'Conversation so far' })).toHaveTextContent(/She cried a lot last night/);
  });

  it('she can fix misheard words before they are checked', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    fakeMic.transcript = 'Don’t worry, she settle quickly.';
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    const box = await screen.findByRole('textbox', { name: 'Your reply' });
    expect(box).toHaveValue('Don’t worry, she settle quickly.');
    await user.clear(box);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.type(box, 'Don’t worry, she will settle in quickly.');
    expect(screen.getByText('You changed what we heard.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('heading', { name: 'Well said!' })).toBeInTheDocument();
  });

  it('stops by itself after 5 seconds of quiet, with a countdown', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    fakeMic.quietLeft = 3;
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    expect(await screen.findByText('No sound… stopping in 3 s')).toBeInTheDocument();
    await act(async () => fakeMic.silence());
    expect(await screen.findByRole('region', { name: 'Is this what you said?' })).toBeInTheDocument();
  });

  it('record again from the check, and an error on sending keeps her words', async () => {
    const user = userEvent.setup();
    const api = testApi();
    renderRoute('/moments/morning-greeting', api);
    fakeMic.transcript = 'Don’t worry, she settle quickly.';
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    await screen.findByRole('region', { name: 'Is this what you said?' });
    fakeMic.transcript = 'Don’t worry, she will settle in quickly.';
    await user.click(screen.getByRole('button', { name: 'Record again' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByRole('textbox', { name: 'Your reply' })).toHaveValue('Don’t worry, she will settle in quickly.');
    const real = api.submitReply.bind(api);
    api.submitReply = () => Promise.reject(new ApiError('Couldn’t check that reply. Please try again.', 502, 'unavailable'));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Couldn’t check that reply. Please try again.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveValue('Don’t worry, she will settle in quickly.');
    api.submitReply = real;
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('heading', { name: 'Well said!' })).toBeInTheDocument();
  });

  it('a rude reply is asked to speak with compassion and try again; nothing of VANI is spoken', async () => {
    const user = userEvent.setup();
    const { useSpeech } = await import('@/lib/speech');
    const spoken: string[] = [];
    const unsub = useSpeech.subscribe((s) => s.speakingId && spoken.push(s.speakingId));
    renderRoute('/moments/morning-greeting');
    await speak(user, 'Shut up, you is very stupid mother.');
    expect(await screen.findByText('Let’s keep it kind')).toBeInTheDocument();
    expect(screen.getAllByText('Please don’t be rude. Speak to Ria’s mother with compassion, and try again.').length).toBeGreaterThan(0);
    expect(screen.getByText('Response 1 of 5')).toBeInTheDocument(); // the line stays
    await speak(user, 'Don’t worry, she will settle in quickly.');
    expect(await screen.findByRole('heading', { name: 'Well said!' })).toBeInTheDocument();
    expect(spoken.every((id) => id.startsWith('parent:'))).toBe(true);
    unsub();
  });

  it('says how to fix a microphone that gives no sound at all (Windows privacy settings)', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    fakeMic.dead = true;
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    expect(await screen.findByRole('alert', { name: 'We can’t hear your microphone' })).toHaveTextContent('No sound is coming in yet');
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    const help = await screen.findByRole('alert', { name: 'We can’t hear your microphone' });
    expect(help).toHaveTextContent('Let desktop apps access your microphone');
    expect(help).toHaveTextContent('Then tap the mic and try again.');
    expect(screen.queryByRole('region', { name: 'Is this what you said?' })).not.toBeInTheDocument(); // nothing was sent
    fakeMic.dead = false;
    await speak(user, 'Don’t worry, she will settle in quickly.');
    expect(await screen.findByRole('heading', { name: 'Well said!' })).toBeInTheDocument();
  });

  it('asks to try again when nothing was heard', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    await speak(user, 'um');
    expect(await screen.findByRole('alert')).toHaveTextContent('We didn’t catch that');
    expect(screen.getByText('Nothing was saved from that try.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
  });

  it('explains a blocked microphone', async () => {
    fakeMic.outcome = 'denied';
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Microphone is off');
    expect(screen.getByText('Your work is saved')).toBeInTheDocument();
    expect(screen.getByText('Please allow VANI to use your mic for replies')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start speaking your reply' })).toBeDisabled();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument(); // no typing fallback
  });

  it('the chat is open by default: the whole conversation, each fix folded under her line', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    // Open from the start: no picture of the parent until she asks for it.
    expect(await screen.findByRole('button', { name: 'Hide chat' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('figure')).not.toBeInTheDocument();
    await speak(user, null); // a slip: corrected, and the conversation goes on
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByText('Response 2 of 6');
    const chat = screen.getByRole('list', { name: 'Conversation so far' });
    expect(chat).toHaveTextContent('Good morning, Priya ma’am! Ria is a little nervous today.');
    expect(chat).toHaveTextContent('Good morning. Don’t worry, she settle quickly.');
    expect(chat).toHaveTextContent(EXTRA);
    await user.click(within(chat).getByRole('button', { name: /1 fix · Tap to see/ }));
    expect(chat).toHaveTextContent(/Try\s+Don’t worry, she will settle quickly\./);
    // "Hide chat": the parent's picture (a still 2D avatar) and just this line.
    await user.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(screen.getByRole('figure')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Conversation so far' })).not.toHaveTextContent('Ria is a little nervous today.');
    expect(screen.getByRole('button', { name: 'Show chat' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('back asks before leaving, and the place is saved', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    await speak(user, 'Don’t worry, she will settle in quickly.');
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByText('Response 2 of 5');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('heading', { name: 'Leave this moment?', hidden: true })).toBeInTheDocument();
    expect(screen.getByText('Your place is saved. You can continue from Response 2 any time.')).toBeInTheDocument();
  });

  it('after the last line goes to the full chat, then a "Well done" summary', async () => {
    const user = userEvent.setup();
    const { router } = renderRoute('/moments/morning-greeting');
    for (let i = 1; i <= 5; i++) {
      await screen.findByText(`Response ${i} of 5`);
      await speak(user, i === 1 ? 'Don’t worry, she will settle in quickly.' : 'Thank you ma’am, I will check today itself.');
      await user.click(await screen.findByRole('button', { name: 'Continue' }));
    }
    expect(await screen.findByText('Your conversation with Ria’s mother')).toBeInTheDocument();
    expect(screen.getByText(/5 responses · \d correct · \d fix/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/moments/morning-greeting/chat');

    await user.click(screen.getByRole('link', { name: 'See summary' }));
    expect(await screen.findByRole('heading', { name: 'Well done, Priya!' })).toBeInTheDocument();
    expect(screen.getByText('You finished Morning Greeting at Drop-off.')).toBeInTheDocument();
    expect(screen.getByText(/of 5 responses correct · first attempt/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What went well' })).toBeInTheDocument();
    expect(screen.getByText('Now open')).toBeInTheDocument(); // moments open in order: pick-up is next
    expect(screen.getByRole('link', { name: 'Next moment' })).toHaveAttribute('href', '/moments/pickup-update/learn');
    await act(async () => {
      await router.navigate('/moments/morning-greeting/summary');
    });
    expect(await screen.findByRole('heading', { name: 'Your summary' })).toBeInTheDocument();
    expect(screen.getByText('correct')).toBeInTheDocument();
  });

  it('notices several slips at once and sorts them by category', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    const said = 'Don’t worry, she settle quickly. She have many friends and he like the songs.';
    await speak(user, said);
    expect(await screen.findByRole('heading', { name: '3 grammar fixes' })).toBeInTheDocument();
    const card = screen.getByRole('region', { name: 'Grammar fix' });
    // One group per kind of slip, each slip with its own one-change fix.
    const tense = within(card).getByRole('region', { name: 'Tense' });
    expect(tense).toHaveTextContent(/Try\s+Don’t worry, she will settle quickly\./);
    const agreement = within(card).getByRole('region', { name: 'He / she + verb' });
    expect(agreement).toHaveTextContent('× 2');
    expect(agreement).toHaveTextContent(/Try\s+She has many friends and he like the songs\./);
    expect(agreement).toHaveTextContent(/Try\s+She have many friends and he likes the songs\./);
    // Then her whole reply with every fix.
    expect(card).toHaveTextContent(/All together\s*Don’t worry, she will settle quickly\. She has many friends and he likes the songs\./);
    expect(screen.getByRole('region', { name: 'Here’s your reply, corrected:' })).toHaveTextContent(
      '“Don’t worry, she will settle quickly. She has many friends and he likes the songs.”',
    );
    // Every slip is marked in her own words in the chat.
    const marks = screen.getByRole('list', { name: 'Conversation so far' }).querySelectorAll('mark');
    expect([...marks].map((m) => m.textContent)).toEqual(['(mistake: settle)', '(mistake: have)', '(mistake: like)']);
  });

  it('keyboard flow: focus lands on her words to check, then on the feedback', async () => {
    const user = userEvent.setup();
    renderRoute('/moments/morning-greeting');
    fakeMic.transcript = 'Don’t worry, she settle quickly.';
    await user.click(await screen.findByRole('button', { name: 'Start speaking your reply' }));
    await user.click(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByRole('region', { name: 'Is this what you said?' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() => expect(screen.getByRole('region', { name: 'Grammar fix' })).toHaveFocus());
  });

  it('the first chat never shows marks and returns home at the end', async () => {
    const user = userEvent.setup();
    const { router } = renderRoute('/moments/hello-elsa');
    for (let i = 1; i <= 3; i++) {
      await screen.findByText(`Response ${i} of 3`);
      await speak(user, 'I teach Pre-K and my class has eighteen children.');
    }
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(screen.queryByRole('heading', { name: 'Grammar fix' })).not.toBeInTheDocument();
  });

  it('Rehearse now runs only the first three lines', async () => {
    renderRoute({ pathname: '/moments/phone-call', state: { quick: true } });
    expect(await screen.findByText('Response 1 of 3')).toBeInTheDocument();
    expect(screen.getByText('Rehearse now')).toBeInTheDocument();
  });

  it('shows an error for a moment that does not exist', async () => {
    renderRoute('/moments/nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('Moment not found');
  });
});
