"""`ai-tutor audio-check`: an end-to-end self-test of the real stack (ElevenLabs + Sarvam + GPT-6 Luna) with your keys.

1. ElevenLabs reads a parent line and a teacher reply (with a slip) aloud.
2. The teacher reply is streamed, in 40 ms frames like the browser, through Saaras v4 streaming, and the
   time from "Stop" to the final transcript is reported.
3. GPT-6 Luna checks that transcript: the slips, her reply corrected, the parent's
   extra question and next line.
Prints timings and the sample lines only (never a key).
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from ..config import Settings
from .audio import LISTEN_RATE, VOICE_RATE, duration_ms, pcm_to_wav, resample
from .evaluator import LineContext, LunaEvaluator
from .keys import KeyPool, parse_keys
from .listen import Heard, SaarasListener
from .voice import ElevenLabsSynthesizer, VoiceProfile

PARENT_LINE = "Good morning! She cried a little at home today. Will she be okay?"
TEACHER_REPLY = "Good morning! Don't worry, she settle in quickly. I will call you if she need you."
CTX = LineContext(
    scene="Morning drop-off. Ria is holding her mother's hand at the classroom door.",
    character_name="Ria's mom",
    possessive="her",
    parent_line=PARENT_LINE,
    model_reply="Don't worry, she will settle in quickly.",
    next_planned_line="Thank you. What will she do first today?",
    extra_allowed=True,
)


async def run(settings: Settings, save: Path | None = None) -> int:
    pool = KeyPool(parse_keys(settings.openai_api_keys), settings.openai_timeout_seconds)
    if not settings.sarvam_api_key or not settings.elevenlabs_api_key or not len(pool):
        print("Set SARVAM_API_KEY, ELEVENLABS_API_KEY and OPENAI_API_KEYS in backend/.env first.")
        return 1
    print(
        f"stt={settings.sarvam_stt_model} (verbatim) tts={settings.elevenlabs_tts_model} "
        f"voices={settings.parent_voice}/{settings.parent_voice_male} checker={settings.openai_eval_model} "
        f"openai_keys={len(pool)}"
    )

    synth = ElevenLabsSynthesizer(settings.elevenlabs_api_key, settings.elevenlabs_tts_model, pace=settings.voice_pace)
    t0 = time.perf_counter()
    parent = await synth.synthesize(PARENT_LINE, VoiceProfile(settings.parent_voice))
    print(f"voice: parent line, {duration_ms(parent, VOICE_RATE)} ms of audio in {time.perf_counter() - t0:.1f}s")
    t0 = time.perf_counter()
    # A stand-in for her voice, to test listening (VANI herself is never voiced in the app).
    teacher = await synth.synthesize(TEACHER_REPLY, VoiceProfile(settings.parent_voice_male))
    print(f"voice: teacher reply, {duration_ms(teacher, VOICE_RATE)} ms of audio in {time.perf_counter() - t0:.1f}s")
    if save:
        await asyncio.to_thread(save.write_bytes, pcm_to_wav(parent, VOICE_RATE))
        print(f"voice: saved {save}")

    listener = SaarasListener(settings.sarvam_api_key, settings.sarvam_stt_model)
    heard = await _listen(listener, teacher)
    if not heard:
        print("listen: no transcript from Saaras")
        return 2

    evaluator = LunaEvaluator(
        pool,
        settings.openai_eval_model,
        timeout=settings.openai_timeout_seconds,
        moderation_model=settings.openai_moderation_model,
    )
    t0 = time.perf_counter()
    result = await evaluator.evaluate(CTX, heard)
    slips = int(bool(result.fix)) + len(result.more_fixes)
    print(f"check: {time.perf_counter() - t0:.2f}s, status={result.status}, slips={slips}")
    if result.fix:
        print(f"check: fix {result.fix.wrong!r} → {result.fix.better!r}")
    if result.answer:
        print(f"check: corrected: {result.answer!r}")
    if result.extra_question:
        print(f"check: extra question: {result.extra_question!r}")
    print(f"check: parent next line: {result.follow_up!r}")
    return 0 if result.heard and result.status == "on_topic" else 2


async def _listen(listener: SaarasListener, pcm: bytes) -> str:
    mic = resample(pcm, VOICE_RATE, LISTEN_RATE)
    frame = LISTEN_RATE * 2 * 40 // 1000
    t1 = time.perf_counter()
    stopped = 0.0
    heard = ""
    async with listener.open() as session:
        print(f"listen: connected in {time.perf_counter() - t1:.1f}s")

        async def speak() -> None:
            nonlocal stopped
            for i in range(0, len(mic), frame):
                await session.send_audio(mic[i : i + frame])
                await asyncio.sleep(0.04)  # real time, like a microphone
            stopped = time.perf_counter()
            await session.finish()

        speaker = asyncio.create_task(speak())
        async for event in session.events():
            if isinstance(event, Heard):
                heard = event.text
                break
            print(f"listen: caption {event!r}")
        await speaker
    print(f"listen: final transcript {time.perf_counter() - stopped:.2f}s after Stop: {heard!r}")
    return heard
