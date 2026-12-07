"""Small PCM helpers shared by the voice and listening services (no third-party audio libs)."""

from __future__ import annotations

import io
import wave
from array import array

LISTEN_RATE = 16_000  # browser → us → Saaras: PCM16 mono 16 kHz (AudioWorklet downsampling)
VOICE_RATE = 24_000  # ElevenLabs → us → browser: PCM16 mono 24 kHz


def pcm_to_wav(pcm: bytes, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def wav_to_pcm(data: bytes) -> tuple[bytes, int]:
    with wave.open(io.BytesIO(data), "rb") as w:
        return w.readframes(w.getnframes()), w.getframerate()


def trim_silence(pcm: bytes, rate: int, threshold: int = 300, pad_ms: int = 80) -> bytes:
    """Drop near-silent samples at both ends (keeps a little padding so words aren't clipped)."""
    if len(pcm) < 4:
        return pcm
    samples = array("h")
    samples.frombytes(pcm[: len(pcm) - len(pcm) % 2])
    start = next((i for i, s in enumerate(samples) if abs(s) > threshold), None)
    if start is None:
        return pcm
    end = len(samples) - next(i for i, s in enumerate(reversed(samples)) if abs(s) > threshold)
    pad = rate * pad_ms // 1000
    return samples[max(0, start - pad) : min(len(samples), end + pad)].tobytes()


def duration_ms(pcm: bytes, rate: int) -> int:
    return len(pcm) * 1000 // (2 * rate)


def resample(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    """Linear-interpolation resampler for PCM16 mono (a voice at another rate, and the self-check)."""
    src = array("h")
    src.frombytes(pcm[: len(pcm) - len(pcm) % 2])
    if not src or src_rate == dst_rate:
        return src.tobytes()
    n = int(len(src) * dst_rate / src_rate)
    out = array("h", bytes(2 * n))
    step = src_rate / dst_rate
    last = len(src) - 1
    for i in range(n):
        pos = i * step
        j = int(pos)
        frac = pos - j
        a = src[j]
        b = src[min(j + 1, last)]
        out[i] = int(a + (b - a) * frac)
    return out.tobytes()
