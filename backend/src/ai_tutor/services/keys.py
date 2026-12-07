"""OpenRouter key pool for GPT-6 Luna (openai/gpt-6-luna through OpenRouter's OpenAI-compatible Chat
Completions API). Round-robin over the configured keys; keys that fail auth are parked until one of them
works again. Keys stay on the server: they are only ever logged masked.

Every call is built by ``chat_request`` and read by ``reply_text``, so the request shape lives in one place:
strict JSON-schema output, reasoning effort none, and OpenRouter told to use only providers that support
every parameter and that don't keep or train on the data (``provider.data_collection = deny``)."""

from __future__ import annotations

import itertools
import json
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from openai import AsyncOpenAI

OPENROUTER_URL = "https://openrouter.ai/api/v1"
APP_TITLE = "AI Tutor"  # shown in the OpenRouter dashboard (X-Title); never anything about the learner


def parse_keys(raw: str | None) -> list[str]:
    """Accept a JSON list, comma-separated, or newline-separated keys."""
    if not raw:
        return []
    raw = raw.strip()
    try:
        items: list[Any] = json.loads(raw) if raw.startswith("[") else raw.replace("\n", ",").split(",")
    except ValueError:
        items = raw.strip("[]").replace("\n", ",").split(",")
    keys = [str(k).strip().strip('"').strip("'") for k in items]
    return [k for k in keys if k]


def mask(key: str) -> str:
    return f"{key[:6]}…{key[-4:]}" if len(key) > 12 else "***"


@dataclass(frozen=True)
class Candidate:
    key: str = ""

    @property
    def label(self) -> str:
        return mask(self.key)

    def __repr__(self) -> str:  # never print a key, even in a traceback
        return f"Candidate({self.label})"

    def client(self, timeout: float = 30.0, base_url: str = OPENROUTER_URL) -> AsyncOpenAI:
        from openai import AsyncOpenAI

        # Our own loop tries the next model and key, so the SDK's retries would only add delay.
        return AsyncOpenAI(
            api_key=self.key,
            base_url=base_url,
            timeout=timeout,
            max_retries=0,
            default_headers={"X-Title": APP_TITLE},
        )


class KeyPool:
    def __init__(self, keys: list[str], timeout: float = 30.0, base_url: str = OPENROUTER_URL) -> None:
        self._all = [Candidate(k) for k in dict.fromkeys(keys)]
        self._bad: set[Candidate] = set()
        self._cycle = itertools.cycle(self._all) if self._all else None
        self._lock = threading.Lock()
        self._clients: dict[Candidate, AsyncOpenAI] = {}
        self.timeout = timeout
        self.base_url = base_url or OPENROUTER_URL

    def __len__(self) -> int:
        return len(self._all)

    def candidates(self) -> list[Candidate]:
        with self._lock:
            if not self._cycle:
                return []
            start = next(self._cycle)
            i = self._all.index(start)
            ordered = self._all[i:] + self._all[:i]
            healthy = [c for c in ordered if c not in self._bad]
            return healthy or ordered

    def client(self, c: Candidate) -> Any:
        # One client per key for the app's lifetime (it keeps its connection pool warm).
        with self._lock:
            if c not in self._clients:
                self._clients[c] = c.client(self.timeout, self.base_url)
            return self._clients[c]

    def mark_bad(self, c: Candidate) -> None:
        with self._lock:
            self._bad.add(c)

    def mark_good(self, c: Candidate) -> None:
        with self._lock:
            self._bad.discard(c)


def model_list(spec: str | list[str] | tuple[str, ...]) -> list[str]:
    """ "openai/gpt-6-luna, openai/gpt-6-luna-pro" → both, in order (a fallback chain)."""
    items = spec.split(",") if isinstance(spec, str) else list(spec)
    return [m.strip() for m in items if m.strip()]


def chat_request(
    model: str,
    system: str,
    user: str,
    *,
    name: str,
    schema: dict[str, Any],
    max_tokens: int,
    user_ref: str = "",
) -> dict[str, Any]:
    """Keyword arguments for ``client.chat.completions.create``: one system and one user message, strict
    JSON-schema output, no reasoning. ``user_ref`` is the learner's salted hash (never her name or id)."""
    request: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": name, "schema": schema, "strict": True},
        },
        "max_tokens": max_tokens,
        "extra_body": {
            "reasoning": {"effort": "none"},
            # Only providers that honour every parameter (strict schemas) and keep nothing.
            "provider": {"require_parameters": True, "data_collection": "deny"},
        },
    }
    if user_ref:
        request["user"] = user_ref
    return request


def reply_text(response: Any) -> tuple[str, bool]:
    """(text, refused) of a Chat Completions result: the first choice's message content, and whether the
    model refused instead of answering."""
    choices = getattr(response, "choices", None) or []
    if not choices:
        return "", False
    message = getattr(choices[0], "message", None)
    return (getattr(message, "content", None) or ""), bool(getattr(message, "refusal", None))
