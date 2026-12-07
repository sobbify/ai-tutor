"""The parent's voice: ElevenLabs (Flash v2.5 by default), English only.

Only the parent speaks. VANI (the coach) communicates through text alone: her starter words, fixes, praise and
lesson phrases are never voiced, and neither is the first chat, where VANI herself is the one talking.

ElevenLabs is billed per character, so the cost is kept down in four ways:

* Sentence cache: every line is split into sentences, and each sentence is recorded once per voice and
  kept on disk as WAV. A line is played by joining its sentences, so "That's a relief! Ma'am, she ate
  well." costs nothing when both sentences were heard before, in any line, by any teacher.
* Fixed wording: the parent's reactions and goodbye (evaluator.py) and every published parent line are
  recorded in the background at startup, so most lines are already paid for.
* Only the parent's lines that the app shows this learner can be voiced (``VoiceService.allowed``), so the
  endpoint can't be used as a general text-to-speech service.
* A daily cap on NEW characters sent to ElevenLabs (VOICE_NEW_CHARS_PER_DAY); past it the browser's own
  voice is used until the next day.

Every line is checked to be English only before it is sent: ElevenLabs is always asked for English.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..logs import log
from ..models import Learner, Moment, Reply, Run, shown_reply
from .audio import VOICE_RATE, pcm_to_wav, trim_silence, wav_to_pcm
from .content import published_moments
from .evaluator import (
    ASK_MORE_LINE,
    EXTRA_QUESTION_LINE,
    GOODBYE_LINE,
    PARENT_REACTIONS,
    SAFE_PARENT_LINE,
    english_only,
    split_sentences,
)

CACHE_VERSION = "1"  # bump to re-record everything
LANGUAGE = "en-IN"  # the voice speaks English only, always
SENTENCE_GAP_MS = 140  # pause between joined sentences
MAX_LINE_CHARS = 400

# A parent who is a man speaks with the male voice: fathers, uncles, grandfathers, "Mr. Mehta".
_MALE_WORDS = {
    *("father", "dad", "daddy", "papa", "uncle", "brother", "mr", "sir"),
    *("grandfather", "grandpa", "nana", "dada"),  # nana / dada: grandfathers in Indian English
}


def is_male_character(name: str, role: str = "") -> bool:
    """From the character's name or role ("Kabir’s father", "Mr. Mehta"); everyone else keeps the default voice."""
    words = {w.strip(".,;:()").lower() for w in f"{name} {role}".replace("’", " ").replace("'", " ").split()}
    return bool(words & _MALE_WORDS)


class VoiceUnavailable(RuntimeError):
    """No audio could be produced; the browser falls back to its own voice."""


@dataclass(frozen=True)
class VoiceProfile:
    voice: str  # an ElevenLabs voice id, e.g. "EXAVITQu4vr4xnSDxMaL"


class Synthesizer(Protocol):
    name: str

    async def synthesize(self, text: str, profile: VoiceProfile) -> bytes:
        """Return PCM16 mono 24 kHz audio of ``text`` (one sentence) read aloud."""
        ...


class ElevenLabsSynthesizer:
    """ElevenLabs text to speech (REST), asked for raw PCM16 mono at the app's own rate (no decoding)."""

    name = "elevenlabs"
    URL = "https://api.elevenlabs.io/v1/text-to-speech/{voice}"

    def __init__(
        self, api_key: str, model: str = "eleven_flash_v2_5", *, pace: float = 1.0, timeout: float = 20.0
    ) -> None:
        self._key = api_key
        self.model = model
        self.pace = min(max(pace, 0.7), 1.2)  # ElevenLabs accepts speed 0.7-1.2
        self.timeout = timeout
        self._client: Any = None

    def _http(self) -> Any:
        if self._client is None:
            import httpx

            self._client = httpx.AsyncClient(timeout=self.timeout)
        return self._client

    async def synthesize(self, text: str, profile: VoiceProfile) -> bytes:
        if not english_only(text):
            raise VoiceUnavailable("not English")
        last: Exception | None = None
        for _ in range(2):  # one retry for a dropped connection
            try:
                response = await asyncio.wait_for(
                    self._http().post(
                        self.URL.format(voice=profile.voice),
                        params={"output_format": f"pcm_{VOICE_RATE}"},
                        headers={"xi-api-key": self._key, "accept": "audio/pcm"},
                        json={
                            "text": text,
                            "model_id": self.model,
                            "language_code": LANGUAGE.split("-")[0],
                            "voice_settings": {"speed": self.pace},
                        },
                    ),
                    self.timeout,
                )
                if response.status_code in (401, 403):
                    last = RuntimeError(f"HTTP {response.status_code}")
                    log.warning("elevenlabs_failed", error=f"HTTP {response.status_code}")
                    break
                response.raise_for_status()
                pcm = response.content
                pcm = pcm[: len(pcm) - len(pcm) % 2]  # whole 16-bit samples only
                if not pcm:
                    raise VoiceUnavailable("empty audio")
                return trim_silence(pcm, VOICE_RATE)
            except VoiceUnavailable:
                raise
            except Exception as exc:  # noqa: BLE001 - network, quota, auth: the browser voice takes over
                last = exc
                log.warning("elevenlabs_failed", error=type(exc).__name__)
        raise VoiceUnavailable(f"elevenlabs unavailable ({type(last).__name__})")


class VoiceService:
    """Sentence cache on disk + de-duplicated synthesis + the allow-list of speakable text (parents only)."""

    def __init__(
        self,
        synth: Synthesizer | None,
        cache_dir: Path,
        *,
        parent_voice: str,
        model_tag: str,
        parent_voice_male: str | None = None,
        concurrency: int = 2,
        new_chars_per_day: int = 0,
    ) -> None:
        self.synth = synth
        self.cache_dir = cache_dir
        self.parent_voice = parent_voice
        self.parent_voice_male = parent_voice_male or parent_voice
        self.model_tag = model_tag
        self.new_chars_per_day = new_chars_per_day
        self._locks: dict[str, asyncio.Lock] = {}
        self._sem = asyncio.Semaphore(concurrency)
        self._billed_day = ""
        self.billed_chars = 0  # new characters sent to ElevenLabs today

    @property
    def enabled(self) -> bool:
        return self.synth is not None

    def parent(self, m: Moment) -> VoiceProfile | None:
        """The parent's voice in this moment; None for the first chat, where VANI (text only) talks."""
        if m.kind == "baseline":
            return None
        male = is_male_character(m.character_name, m.character_role or "")
        return VoiceProfile(self.parent_voice_male if male else self.parent_voice)

    def _path(self, sentence: str, profile: VoiceProfile) -> Path:
        key = "|".join((CACHE_VERSION, self.model_tag, LANGUAGE, profile.voice, sentence))
        return self.cache_dir / f"{hashlib.sha256(key.encode()).hexdigest()}.wav"

    def cached(self, text: str, profile: VoiceProfile) -> bool:
        return all(self._path(s, profile).is_file() for s in split_sentences(text))

    def _charge(self, chars: int) -> None:
        today = datetime.now(timezone.utc).date().isoformat()
        if today != self._billed_day:
            self._billed_day, self.billed_chars = today, 0
        if self.new_chars_per_day and self.billed_chars + chars > self.new_chars_per_day:
            log.warning("voice_daily_cap_reached", cap=self.new_chars_per_day)
            raise VoiceUnavailable("daily voice budget used")
        self.billed_chars += chars

    async def _sentence(self, sentence: str, profile: VoiceProfile) -> bytes:
        """PCM of one sentence: from the cache, or recorded once (and only once, even when asked twice)."""
        path = self._path(sentence, profile)
        if path.is_file():
            return (await asyncio.to_thread(wav_to_pcm, await asyncio.to_thread(path.read_bytes)))[0]
        if self.synth is None:
            raise VoiceUnavailable("voice disabled")
        lock = self._locks.setdefault(path.name, asyncio.Lock())
        try:
            async with lock:
                if path.is_file():  # made while we waited
                    return (await asyncio.to_thread(wav_to_pcm, await asyncio.to_thread(path.read_bytes)))[0]
                self._charge(len(sentence))
                async with self._sem:
                    pcm = await self.synth.synthesize(sentence, profile)
                await asyncio.to_thread(self._write, path, pcm_to_wav(pcm, VOICE_RATE))
                return pcm
        finally:
            if not lock.locked():
                self._locks.pop(path.name, None)

    async def wav(self, text: str, profile: VoiceProfile) -> bytes:
        text = " ".join(text.split())
        if not text or len(text) > MAX_LINE_CHARS or not english_only(text):
            raise VoiceUnavailable("not a speakable line")
        gap = b"\0\0" * (VOICE_RATE * SENTENCE_GAP_MS // 1000)
        pieces = [await self._sentence(s, profile) for s in split_sentences(text)]
        return pcm_to_wav(gap.join(pieces), VOICE_RATE)

    @staticmethod
    def _write(path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)  # atomic: readers never see half a file

    # ---- what may be spoken -----------------------------------------------------------------

    async def allowed(self, db: AsyncSession, learner: Learner, text: str) -> VoiceProfile | None:
        """The parent's voice to speak ``text`` with, or None unless it is a parent's line this learner is
        shown: a published line, the parent's adaptive reply to one of her own replies, or an extra question."""
        if not english_only(text):
            return None
        moments = await published_moments(db)
        for m in moments:
            for t in m.turns:
                if t.parent_line == text and (profile := self.parent(m)) is not None:
                    return profile
        moment_id = await db.scalar(
            select(Run.moment_id)
            .join(Reply, Reply.run_id == Run.id)
            .where(Run.learner_id == learner.id, shown_reply(), Reply.follow_up == text)
            .limit(1)
        )
        if moment_id is None:  # an extra question the parent asked her (stored with the run)
            runs = await db.execute(
                select(Run.moment_id, Run.extra_lines).where(Run.learner_id == learner.id, Run.extra_lines.is_not(None))
            )
            moment_id = next(
                (mid for mid, extras in runs if any(x.get("parent_line") == text for x in extras or [])), None
            )
        owner = next((x for x in moments if x.id == moment_id), None)
        return self.parent(owner) if owner is not None else None

    def fixed_lines(self) -> list[tuple[str, VoiceProfile]]:
        """The parents' fixed wording every teacher hears (reactions, goodbye)."""
        jobs = []
        for voice in dict.fromkeys((self.parent_voice, self.parent_voice_male)):
            for line in (*PARENT_REACTIONS, GOODBYE_LINE, ASK_MORE_LINE, SAFE_PARENT_LINE, EXTRA_QUESTION_LINE):
                jobs.append((line, VoiceProfile(voice)))
        return jobs

    async def prewarm(self, sessionmaker: Any) -> None:
        """Record every published parent sentence that isn't cached yet (startup background task)."""
        if self.synth is None:
            return
        async with sessionmaker() as db:
            moments = await published_moments(db)
        jobs: list[tuple[str, VoiceProfile]] = self.fixed_lines()
        for m in moments:
            profile = self.parent(m)
            if profile is not None:
                jobs += [(t.parent_line, profile) for t in m.turns]
        sentences = list(dict.fromkeys((s, p) for text, p in jobs if english_only(text) for s in split_sentences(text)))
        todo = [(s, p) for s, p in sentences if not self._path(s, p).is_file()]
        made = failures = 0
        for sentence, profile in todo:
            try:
                await self._sentence(sentence, profile)
                made += 1
                failures = 0
            except VoiceUnavailable:
                failures += 1
                if failures >= 3:
                    log.warning("voice_prewarm_stopped", made=made, remaining=len(todo) - made)
                    return
        log.info("voice_prewarm_done", made=made, cached=len(sentences) - len(todo), billed_chars=self.billed_chars)


async def cancel(task: asyncio.Task[None] | None) -> None:
    if task and not task.done():
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
