"""App factory: middleware (request id, security headers, CSRF guard), routes, lifespan."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import structlog
from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text

from . import __version__
from .api import admin, entry, health, host, journey, practice_ws, web
from .api.health import release
from .config import Settings, get_settings
from .db import Database
from .deps import AppState
from .logs import configure_logging, log
from .migrate import upgrade_to_head
from .security.ratelimit import RateLimiter
from .services.admin import upgrade_content
from .services.bootstrap import bootstrap_admin
from .services.content import seed_if_empty
from .services.english import LunaTestMarker, RuleTestMarker, TestMarker
from .services.evaluator import Evaluator, LunaEvaluator, RuleBasedEvaluator
from .services.keys import KeyPool, parse_keys
from .services.link_secret import resolve_link_secret
from .services.listen import Listener, SaarasListener, SaarasTranscriber, Transcriber
from .services.story import LunaStoryCoach, RuleBasedStoryCoach, StoryCoach
from .services.voice import ElevenLabsSynthesizer, Synthesizer, VoiceService, cancel

UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}
CSRF_HEADER = "x-requested-with"
CSRF_VALUE = "ai-tutor"


def build_pool(settings: Settings) -> KeyPool:
    pool = KeyPool(
        parse_keys(settings.openrouter_api_keys), settings.openrouter_timeout_seconds, settings.openrouter_base_url
    )
    if settings.evaluator == "luna" and not len(pool):
        log.warning(
            "no_openrouter_keys", hint="set OPENROUTER_API_KEYS in backend/.env (server only) or EVALUATOR=rules"
        )
    if settings.evaluator == "luna" and not settings.sarvam_api_key:
        log.warning("no_sarvam_key", hint="set SARVAM_API_KEY in backend/.env (server only) or EVALUATOR=rules")
    if settings.evaluator == "luna" and settings.voice_enabled and not settings.elevenlabs_api_key:
        log.warning("no_elevenlabs_key", hint="set ELEVENLABS_API_KEY in backend/.env (server only) for the voice")
    return pool


def build_evaluator(settings: Settings, pool: KeyPool) -> Evaluator:
    if settings.evaluator == "rules":
        return RuleBasedEvaluator()
    return LunaEvaluator(pool, settings.openrouter_model, timeout=settings.openrouter_timeout_seconds)


def build_test_marker(settings: Settings, pool: KeyPool) -> TestMarker:
    if settings.evaluator == "rules":
        return RuleTestMarker()
    return LunaTestMarker(pool, settings.openrouter_model)


def build_story_coach(settings: Settings, pool: KeyPool) -> StoryCoach:
    if settings.evaluator == "rules":
        return RuleBasedStoryCoach()
    return LunaStoryCoach(pool, settings.openrouter_model)


def build_audio(settings: Settings) -> tuple[Synthesizer | None, Listener | None]:
    """ElevenLabs voice (with an ElevenLabs key) + Saaras realtime listening (with a Sarvam key); offline: neither."""
    if settings.evaluator == "rules":
        return None, None
    key = settings.sarvam_api_key.strip()
    voice_key = settings.elevenlabs_api_key.strip()
    synth = (
        ElevenLabsSynthesizer(voice_key, settings.elevenlabs_tts_model, pace=settings.voice_pace)
        if settings.voice_enabled and voice_key
        else None
    )
    listener = SaarasListener(key, settings.sarvam_stt_model) if settings.live_listen and key else None
    return synth, listener


def build_transcriber(settings: Settings) -> Transcriber | None:
    key = settings.sarvam_api_key.strip()
    if settings.evaluator == "rules" or not key:
        return None
    return SaarasTranscriber(key, settings.sarvam_stt_model)


async def wait_for_database(db: Database, seconds: float) -> None:
    """A configured PostgreSQL often starts after the app (Compose, Railway): retry, then fail clearly.
    Never falls back to SQLite here, so a slow database can't split the data in two."""
    deadline = time.monotonic() + seconds
    delay = 1.0
    while True:
        try:
            async with db.engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
            return
        except Exception as exc:
            if time.monotonic() + delay > deadline:
                raise RuntimeError(
                    "Can't reach the PostgreSQL database in DATABASE_URL. Check that it is running and the URL is "
                    "right, or remove DATABASE_URL to run on SQLite (docs/DEPLOY.md)."
                ) from exc
            log.warning("database_waiting", retry_in_s=delay, error=type(exc).__name__)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 5.0)


def create_app(
    settings: Settings | None = None,
    *,
    evaluator: Evaluator | None = None,
    audio: tuple[Synthesizer | None, Listener | None] | None = None,
    transcriber: Transcriber | None = None,
    story_coach: StoryCoach | None = None,
    test_marker: TestMarker | None = None,
) -> FastAPI:
    """``evaluator`` / ``audio`` / ``transcriber`` / ``story_coach`` override the Sarvam, ElevenLabs and
    OpenRouter services (tests inject fakes)."""
    settings = settings or get_settings()
    configure_logging(settings.log_level, settings.log_json)
    db = Database(settings.database_url, settings.db_echo)
    pool = build_pool(settings)
    synth, listener = audio if audio is not None else build_audio(settings)
    app_state = AppState(
        settings=settings,
        db=db,
        evaluator=evaluator or build_evaluator(settings, pool),
        voice=VoiceService(
            synth,
            settings.voice_cache_dir,
            parent_voice=settings.parent_voice,
            parent_voice_male=settings.parent_voice_male,
            model_tag=f"{settings.elevenlabs_tts_model}|pace={settings.voice_pace}",
            new_chars_per_day=settings.voice_new_chars_per_day,
        ),
        story_coach=story_coach or build_story_coach(settings, pool),
        test_marker=test_marker or build_test_marker(settings, pool),
        listener=listener,
        transcriber=transcriber if transcriber is not None else build_transcriber(settings),
        limits={
            "entry": RateLimiter(settings.in_per_minute_ip),
            "replies": RateLimiter(settings.reply_rate_per_minute),
            "voice": RateLimiter(settings.voice_rate_per_minute),
            "host": RateLimiter(60),
            "groups": RateLimiter(10),
            "admin_login": RateLimiter(settings.admin_login_per_minute_ip),
        },
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if settings.sqlite_fallback and not settings.allow_sqlite_in_production:
            log.warning(
                "database_fallback_sqlite",
                hint="No PostgreSQL configured (DATABASE_URL is empty), so VANI is using SQLite inside the "
                "container. Practice data is lost on redeploy unless /app/backend/data is on a volume. "
                "Add PostgreSQL and set DATABASE_URL (docs/DEPLOY.md).",
            )
        if not settings.is_sqlite:
            await wait_for_database(db, settings.database_wait_seconds)
        if settings.environment == "test":
            await db.create_all()
        elif settings.auto_migrate:
            await asyncio.to_thread(upgrade_to_head, settings.database_url)
        async with db.sessionmaker() as session:
            seeded = await seed_if_empty(session, settings.content_file)
            upgraded = 0 if seeded else await upgrade_content(session, settings.content_file)
            await bootstrap_admin(session, settings.admin_bootstrap_username, settings.admin_bootstrap_password)
            await session.commit()
            app_state.link_secret, app_state.link_secret_source = await resolve_link_secret(session, settings)
        if app_state.link_secret_source == "generated" and settings.sqlite_fallback:  # noqa: S105 - a label
            log.warning(
                "entry_link_secret_ephemeral",
                hint="The generated link key is stored in SQLite inside the container, so a redeploy makes a new one "
                "and Buddy's World's links stop working. Set ENTRY_LINK_SECRET, add PostgreSQL, or mount a volume "
                "at /app/backend/data.",
            )
        log.info(
            "startup",
            version=__version__,
            release=release(),
            env=settings.environment,
            evaluator=app_state.evaluator.name,
            voice=app_state.voice.synth.name if app_state.voice.synth else "browser",
            live_listen=app_state.listener is not None,
            transcriber=app_state.transcriber.name if app_state.transcriber else None,
            seeded_moments=seeded,
            upgraded_moments=upgraded,
            database=db.engine.dialect.name,
            signed_links=app_state.link_secret_source,  # env | generated | none (never the key)
        )
        prewarm = (
            asyncio.create_task(app_state.voice.prewarm(db.sessionmaker))
            if settings.voice_prewarm and app_state.voice.enabled and settings.environment != "test"
            else None
        )
        yield
        await cancel(prewarm)
        await db.dispose()

    docs = settings.environment != "production"
    app = FastAPI(
        title="AI Tutor",
        version=__version__,
        lifespan=lifespan,
        docs_url="/api/docs" if docs else None,
        redoc_url=None,
        openapi_url="/api/openapi.json" if docs else None,
    )
    app.state.ai_tutor = app_state

    @app.middleware("http")
    async def guard(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request_id = request.headers.get("x-request-id", "")[:64] or uuid.uuid4().hex
        structlog.contextvars.bind_contextvars(request_id=request_id)
        started = time.perf_counter()
        path = request.url.path
        length = request.headers.get("content-length")
        if length and length.isdigit() and int(length) > settings.max_request_mb * 1024 * 1024:
            return JSONResponse({"detail": "Request too large"}, status_code=413)
        # A streamed (chunked) body has no length to check up front: browsers always send one, so refuse.
        chunked = "chunked" in request.headers.get("transfer-encoding", "").lower()
        if request.method in UNSAFE and not length and chunked:
            return JSONResponse({"detail": "Length required"}, status_code=411)
        # CSRF: state-changing API calls must carry a header a cross-site form can't set,
        # and (when the browser sends it) an Origin matching this site.
        if request.method in UNSAFE and path.startswith("/api/"):
            origin = request.headers.get("origin")
            same_origin = (
                not origin
                or origin == f"{request.url.scheme}://{request.url.netloc}"
                or origin in settings.allowed_origins
            )
            if request.headers.get(CSRF_HEADER) != CSRF_VALUE or not same_origin:
                return JSONResponse({"detail": "Request blocked"}, status_code=403)
        try:
            response = await call_next(request)
        except Exception:  # noqa: BLE001 - last-resort 500 without details
            log.exception("unhandled_error", path=path)
            response = JSONResponse({"detail": "Something went wrong. Please try again."}, status_code=500)
        h = response.headers
        h["X-Request-ID"] = request_id
        h.setdefault("X-Content-Type-Options", "nosniff")
        h.setdefault("Referrer-Policy", "no-referrer")
        if settings.embed_origins:
            h.setdefault("Content-Security-Policy", "frame-ancestors 'self' " + " ".join(settings.embed_origins))
        else:
            h.setdefault("X-Frame-Options", "DENY")
            h.setdefault("Content-Security-Policy", "frame-ancestors 'none'")
        h.setdefault("Permissions-Policy", "microphone=(self), camera=(self), geolocation=()")
        h.setdefault("Cross-Origin-Opener-Policy", "same-origin")
        if path.startswith("/api/"):
            h.setdefault("Cache-Control", "no-store")
        if settings.secure_cookies:
            h.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        # Never log query strings (/in carries the uid and name).
        log.info(
            "request",
            method=request.method,
            path=path if not path.startswith("/in") else "/in",
            status=response.status_code,
            ms=round((time.perf_counter() - started) * 1000),
        )
        structlog.contextvars.clear_contextvars()
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        field = ".".join(str(p) for p in first.get("loc", [])[1:]) or "request"
        message = str(first.get("msg", "Invalid request")).removeprefix("Value error, ")
        return JSONResponse({"detail": f"{field}: {message}", "errors": jsonable(exc.errors())}, status_code=422)

    app.add_middleware(GZipMiddleware, minimum_size=1024)
    if settings.allowed_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.allowed_origins,
            allow_credentials=True,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
            allow_headers=["Content-Type", "X-Requested-With"],
        )

    app.include_router(health.router)
    app.include_router(entry.router)
    app.include_router(journey.router)
    app.include_router(practice_ws.router)
    app.include_router(host.router)
    app.include_router(admin.public)
    app.include_router(admin.router)
    app.include_router(web.router)  # last: SPA fallback
    return app


def jsonable(errors: object) -> object:
    from fastapi.encoders import jsonable_encoder

    return jsonable_encoder(errors, custom_encoder={Exception: str})
