"""Settings from environment / backend/.env (never hard-code secrets)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = BACKEND_DIR.parent
MIN_LINK_SECRET = 16  # shorter ENTRY_LINK_SECRET values are ignored (the app makes its own key)
GOOD_LINK_SECRET = 32  # recommended length; between 16 and 31 works with a warning
DEFAULT_SQLITE_URL = f"sqlite+aiosqlite:///{(BACKEND_DIR / 'data' / 'tutor.db').as_posix()}"


class Settings(BaseSettings):
    # The repo-root .env (where `elevenlabs onboard` writes ELEVENLABS_API_KEY) is read first;
    # backend/.env wins for any value set in both. Real environment variables win over both.
    model_config = SettingsConfigDict(
        env_file=(ROOT_DIR / ".env", BACKEND_DIR / ".env"), env_file_encoding="utf-8", extra="ignore"
    )

    environment: Literal["development", "production", "test"] = "development"
    log_level: str = "INFO"
    log_json: bool = True

    # Database: PostgreSQL in production, e.g. postgresql+asyncpg://tutor:secret@db:5432/tutor.
    # With no DATABASE_URL the app falls back to SQLite in backend/data (zero setup). In production that
    # file lives inside the container, so mount a volume at /app/backend/data or add PostgreSQL.
    database_url: str = DEFAULT_SQLITE_URL
    db_echo: bool = False
    # Silences the startup warning about running production on SQLite (a single small server with a volume).
    allow_sqlite_in_production: bool = False
    # How long startup waits for a configured PostgreSQL to accept connections before giving up.
    database_wait_seconds: float = 60
    auto_migrate: bool = True  # run `alembic upgrade head` at startup (single-instance deployments)

    # GPT-6 Luna checks each reply, via OpenRouter (OpenAI-compatible Chat Completions API). Keys: JSON
    # list, comma or newline separated; they are tried in turn, so a second key keeps the app working if one
    # is used up. Server-side only: never put a key in a VITE_ variable or in the frontend.
    openrouter_api_keys: str = ""
    # A comma-separated chain of OpenRouter model ids, tried in order when a model is unavailable.
    openrouter_model: str = "openai/gpt-6-luna"
    openrouter_timeout_seconds: float = 25.0
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    # "rules" = offline rule-based checker (tests, demos without keys)
    evaluator: Literal["luna", "rules"] = "luna"

    # Sarvam: Saaras v4 hears the teacher (speech to text, verbatim, Indian English). Server-side only,
    # like the OpenRouter keys.
    sarvam_api_key: str = ""
    sarvam_stt_model: str = "saaras:v4"
    # Saaras always runs in "verbatim" mode (listen.MODE, not a setting): her exact words, never tidied.
    # ElevenLabs speaks the parent's lines (English only; VANI is text only). Server-side only.
    elevenlabs_api_key: str = ""
    elevenlabs_tts_model: str = "eleven_flash_v2_5"
    voice_enabled: bool = True  # parent lines spoken by ElevenLabs (else the browser's voice); VANI is text only
    # ElevenLabs voice ids (any voice in your account or the Voice Library, e.g. an Indian English one)
    parent_voice: str = "EXAVITQu4vr4xnSDxMaL"  # Sarah: mothers and other parents
    parent_voice_male: str = "JBFqnCBsd6RMkjVDRZzb"  # George: fathers, "Mr. …" (from the character's name or role)
    voice_pace: float = Field(default=1.0, ge=0.7, le=1.2)  # ElevenLabs speed
    voice_cache_dir: Path = BACKEND_DIR / "data" / "voice"
    voice_prewarm: bool = True  # record every published sentence in the background at startup
    voice_rate_per_minute: int = 60
    # ElevenLabs is billed per character. Sentences are recorded once and replayed free; this caps the NEW
    # characters sent to ElevenLabs per day (0 = no cap). Past it, the browser's own voice is used.
    voice_new_chars_per_day: int = 200_000
    live_listen: bool = True  # stream the teacher's reply to Saaras while she speaks (live captions)
    max_listen_seconds: int = 60
    max_story_seconds: int = 120  # "Tell me what happened"

    @field_validator("evaluator", mode="before")
    @classmethod
    def _evaluator(cls, v: object) -> object:
        """An old EVALUATOR=gemini from before the switch means the live checker, now GPT-6 Luna."""
        return "luna" if isinstance(v, str) and v.strip().lower() == "gemini" else v

    # Programme (school days, streak, nudges) run on the school's clock
    school_timezone: str = "Asia/Kolkata"
    # The host app (Buddy's World) fetches due nudges from /api/host/nudges with this bearer key.
    # Empty = the feed is off.
    host_api_key: str = ""

    # Signed entry links: Buddy's World opens /in?uid=..&name=..[&centre=..]&ts=<unix s>&sig=<hex> where
    # sig = HMAC-SHA256(key, "uid\nname\ncentre\nts") (docs/HOST-INTEGRATION.md). Production always checks
    # signatures: with ENTRY_LINK_SECRET empty, each deployment makes its own key on first start and keeps
    # it in the database (services/link_secret.py). Empty in development = unsigned links are accepted.
    entry_link_secret: str = ""
    entry_link_max_age_seconds: int = 300
    # How far ahead of this server's clock a link's ts may be (the host's clock, or a drifting laptop's).
    entry_link_clock_skew_seconds: int = 120
    # Production escape hatch for a closed demo with no host app. Never on a real server.
    allow_unsigned_entry: bool = False

    # Learner sessions: the host app opens /in?uid=..&name=.. → HttpOnly cookie
    session_cookie: str = "ai_tutor_session"
    session_ttl_hours: float = 24 * 7  # sliding: renewed while the learner is active
    session_absolute_days: float = 30  # hard cap, then enter the uid again
    cookie_secure: bool | None = None  # None = auto (Secure in production)
    in_per_minute_ip: int = 30

    # Admin console (username + password)
    admin_cookie: str = "ai_tutor_admin"
    admin_session_hours: float = 8
    admin_login_per_minute_ip: int = 5
    lockout_after_failures: int = 8
    lockout_minutes: int = 15
    # First admin for container deployments (Docker, Render): created at startup when no admin
    # exists yet, then ignored. Remove both once you have signed in.
    admin_bootstrap_username: str = ""
    admin_bootstrap_password: str = ""

    # Limits
    reply_rate_per_minute: int = 20
    max_audio_mb: float = 10

    # Comma-separated in the environment (NoDecode: never parsed as JSON, so EMBED_ORIGINS= is just empty).
    allowed_origins: Annotated[list[str], NoDecode] = Field(default_factory=list)
    # Sites allowed to show the app inside an <iframe> (e.g. the host app's web origin). Empty = never
    # framed (X-Frame-Options: DENY). When set, the session cookie becomes SameSite=None; Secure.
    embed_origins: Annotated[list[str], NoDecode] = Field(default_factory=list)
    max_request_mb: float = 12
    frontend_dist: Path = ROOT_DIR / "dist"
    content_file: Path = ROOT_DIR / "content" / "moments.json"

    @field_validator("allowed_origins", "embed_origins", mode="before")
    @classmethod
    def _split(cls, v: object) -> object:
        if isinstance(v, str):
            return [o.strip() for o in v.split(",") if o.strip()]
        return v

    @field_validator("database_url", mode="before")
    @classmethod
    def _database_url(cls, v: object) -> object:
        """Accept the URL hosts hand out (postgres://…, postgresql://…?sslmode=require) and use asyncpg."""
        if not isinstance(v, str):
            return v
        url = v.strip()
        if not url:
            return DEFAULT_SQLITE_URL  # DATABASE_URL= (an unresolved host reference) → SQLite fallback
        for prefix in ("postgres://", "postgresql://"):
            if url.startswith(prefix):
                url = "postgresql+asyncpg://" + url[len(prefix) :]
                break
        if url.startswith("postgresql+asyncpg://"):
            # asyncpg spells libpq's sslmode as ssl
            url = url.replace("sslmode=", "ssl=")
        return url

    @property
    def link_secret_usable(self) -> bool:
        """A set ENTRY_LINK_SECRET is used when it has 16+ characters (32+ recommended; shorter ones are
        ignored with a warning and the deployment's own key is used instead). Never a reason not to start."""
        return len(self.entry_link_secret) >= MIN_LINK_SECRET

    @field_validator("school_timezone")
    @classmethod
    def _tz(cls, v: str) -> str:
        from zoneinfo import ZoneInfo

        ZoneInfo(v)  # raises for an unknown zone
        return v

    @property
    def secure_cookies(self) -> bool:
        if self.embed_origins:
            return True  # SameSite=None cookies must be Secure
        return self.environment == "production" if self.cookie_secure is None else self.cookie_secure

    @property
    def session_samesite(self) -> Literal["lax", "none"]:
        return "none" if self.embed_origins else "lax"

    @property
    def is_sqlite(self) -> bool:
        return self.database_url.startswith("sqlite")

    @property
    def sqlite_fallback(self) -> bool:
        """Production running on SQLite (no PostgreSQL configured): works, but warn loudly."""
        return self.environment == "production" and self.is_sqlite


@lru_cache
def get_settings() -> Settings:
    return Settings()
