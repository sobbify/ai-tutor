# AI Tutor backend

FastAPI (async) + SQLAlchemy 2.0 + Alembic. It runs on **SQLite** by default, with nothing to
set up, or on **PostgreSQL** through `DATABASE_URL`. The stack:

    teacher speaks → Sarvam Saaras v4 (verbatim, en-IN; services/listen.py) → transcript
                   → GPT-6 Luna (services/evaluator.py, one strict JSON answer)
                        ├── spoken    → ElevenLabs, coach voice   (praise, only when there is no slip)
                        ├── follow_up → ElevenLabs, parent voice  (the parent's next line, once she moves on)
                        ├── errors    → screen only                    (every slip)
                        └── hints     → screen only, one per tap        (three hints; the 4th is the answer)

OpenRouter keys (GPT-6 Luna, `openai/gpt-6-luna`) rotate through a pool; without keys an offline rule-based checker and the browser's voice
take over. Keys are server-side only (`backend/.env`, git-ignored, or the host's secrets).

**Audio is never stored.** The teacher's voice streams to Saaras (and, if the stream gave nothing,
the same audio from memory goes to Saaras' REST endpoint); it is dropped when the request or socket
ends. Only transcripts, feedback and the private signals are saved. OpenRouter requests only go to
providers that keep nothing (`provider.data_collection: deny`) and carry a salted hash of the learner as `user`.

### The lesson engine (services/journey.py)

- **Retries:** a reply with a slip is not the end of the line. The app shows a text reprompt (never
  spoken) and she says it again; after three tries with a slip the answer and every fix are shown
  and the conversation moves on by itself. A right reply (or the third try) advances the run on the
  server, so a reload always resumes at the right place.
- **RESPONSELEVEL:** hidden, 0–10, starts at 5 for every run: +1 right first time, 0 right after a
  retry, −1 a slip, −1 not a reply to the parent, −1 needing the answer (hint 4, or moving on after
  three tries; once per line). Hints allowed on a line: `(10 − level) // 2`, at most 4.
- **Hints:** `POST /api/tutor/moments/{id}/hints {turnId, number}` reveals the next one (1 vague,
  2 a little more helpful, 3 more helpful but never the answer, 4 the answer). Asking again for a
  hint already shown is free. Hints never contain the corrected words (checked after the model).
- **Resend-safe:** every reply carries a `reply_id` (a UUID from the app); a resend returns the saved
  result and is never checked or counted twice. Two tabs saving the same try → 409.
- **Adaptive parent:** the parent's next line is a short fixed reaction plus the planned line, word
  for word (new words only when the planned line no longer fits, and capped), so ElevenLabs replays it.

### Realtime audio

- **Listening** — `WS /ws/practice/{moment}`: the browser's AudioWorklet sends PCM16 16 kHz frames
  while the teacher speaks; the server relays them to Saaras v4 streaming (`pcm_s16le`, 250 ms
  pieces) for live captions. On Stop it sends Saaras a flush and uses the finished transcript; if
  the stream was unreachable or gave nothing, the recorded audio goes to Saaras REST instead.
- **Voice** — `POST /api/tutor/voice`: parent lines (`EXAVITQu4vr4xnSDxMaL` (Sarah); fathers and "Mr. …"
  use `JBFqnCBsd6RMkjVDRZzb` (George)), the coach's praise, model replies and grammar fixes
  (`ritu_en_edtech`) in ElevenLabs, **English only** (every line is checked before it is sent;
  ElevenLabs is always asked for `en-IN`). Lines are split into sentences and each sentence is recorded
  once per voice and cached on disk, so a line made of known sentences costs nothing. Every published
  sentence and the fixed praise/reaction lines are recorded at startup. `VOICE_NEW_CHARS_PER_DAY`
  caps new characters. Only text the app shows that learner can be voiced.
- **Self-test** — `ai-tutor audio-check` runs ElevenLabs → Saaras streaming → GPT-6 Luna against the
  real services with your keys, printing the timings and the hints.

```
src/ai_tutor/
├── main.py          app factory: middleware (request id, CSRF, security headers, size limit), routes
├── config.py        settings from env / backend/.env
├── models.py        learners, learner_sessions, moments, turns, runs, replies, admin_users, admin_sessions, audit_log
├── api/             entry (/in), journey (/api/tutor), practice_ws (/ws/practice), admin (/api/admin), health, web
├── services/        journey rules (retries, hints, RESPONSELEVEL), content, admin queries,
│                    evaluator (GPT-6 Luna) + key pool, listen (Saaras v4), voice (ElevenLabs
│                    + sentence cache), audio helpers,
│                    programme (days, streak, hidden levels + assessment), learner (home, phrasebook,
│                    stories, certificate, delete my data, nudges), story
├── security/        password hashing (scrypt), tokens, rate limiter
├── cli.py           ai-tutor migrate | create-admin | reset-admin-password | admin-count | seed-content | serve | audio-check
└── migrate.py       programmatic `alembic upgrade head`
alembic/versions/    migrations (0001 initial schema … 0010 RESPONSELEVEL, hints and resendable replies)
tests/               pytest: entry & security, journey, programme/MVP features, admin, migrations, realtime audio
```

## Run

```bash
pip install -r requirements.txt          # Python 3.12+
cp .env.example .env                     # then edit
PYTHONPATH=src python -m ai_tutor migrate
PYTHONPATH=src python -m ai_tutor create-admin <username>
PYTHONPATH=src uvicorn ai_tutor.asgi:app --port 8000
```

Or just run `python run.py` from the repo root.

## Configuration (`backend/.env` or environment)

| Setting | Default | |
| --- | --- | --- |
| `ENVIRONMENT` | `development` | `production` → Secure cookies, HSTS, no API docs |
| `DATABASE_URL` | SQLite `backend/data/tutor.db` | e.g. `postgresql+asyncpg://user:pw@host:5432/tutor` |
| `AUTO_MIGRATE` | `true` | run migrations at startup (single instance). For multiple instances, run `ai-tutor migrate` in the deploy step and set `false` |
| `EVALUATOR` | `luna` | or `rules` (offline, for demos/tests) |
| `OPENROUTER_API_KEYS` | | **secret.** GPT-6 Luna via OpenRouter; comma-separated or JSON list; failed keys are parked, the next one is tried |
| `OPENROUTER_MODEL` | `openai/gpt-6-luna` | OpenRouter model id; a comma-separated chain tried in order |
| `OPENROUTER_TIMEOUT_SECONDS` | 25 | per call |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenAI-compatible Chat Completions endpoint |
| `SARVAM_API_KEY` | | **secret.** Saaras v4 |
| `SARVAM_STT_MODEL` | `saaras:v4` | always run in `verbatim` mode (not a setting): her exact words, never autocorrected |
| `ELEVENLABS_API_KEY` | | **secret.** ElevenLabs voice |
| `ELEVENLABS_TTS_MODEL` / `VOICE_PACE` | `eleven_flash_v2_5` / 1.0 | pace 0.7–1.2 |
| `LIVE_LISTEN` / `VOICE_ENABLED` | `true` / `true` | realtime listening / ElevenLabs voice (else upload + browser voice) |
| `PARENT_VOICE` / `PARENT_VOICE_MALE` / `COACH_VOICE` | `EXAVITQu4vr4xnSDxMaL` (Sarah) / `JBFqnCBsd6RMkjVDRZzb` (George) / `ritu_en_edtech` | ElevenLabs speakers. A parent whose name or role says father, dad, uncle, grandfather or "Mr." uses `PARENT_VOICE_MALE`. |
| `VOICE_CACHE_DIR` / `VOICE_PREWARM` | `backend/data/voice` / `true` | sentence cache (keep it on a volume); record every sentence at startup |
| `VOICE_NEW_CHARS_PER_DAY` | 200000 | cap on new characters sent to ElevenLabs per day (0 = none) |
| `MAX_LISTEN_SECONDS` / `VOICE_RATE_PER_MINUTE` | 60 / 60 | longest streamed reply; voice requests per learner |
| `MAX_STORY_SECONDS` | 120 | longest "Tell me what happened" |
| `SCHOOL_TIMEZONE` | `Asia/Kolkata` | programme days, streak and reminders |
| `HOST_API_KEY` | | bearer key for the host app's reminder feed; empty = off |
| `SESSION_TTL_HOURS` / `SESSION_ABSOLUTE_DAYS` | 168 / 30 | sliding learner session, hard cap |
| `IN_PER_MINUTE_IP`, `REPLY_RATE_PER_MINUTE`, `ADMIN_LOGIN_PER_MINUTE_IP` | 30, 20, 5 | rate limits |
| `LOCKOUT_AFTER_FAILURES` / `LOCKOUT_MINUTES` | 8 / 15 | admin account lockout |
| `MAX_AUDIO_MB` / `MAX_REQUEST_MB` | 10 / 12 | upload limits |
| `EMBED_ORIGINS` | | host-app origins allowed to show the app in an `<iframe>` (then cookies are `SameSite=None; Secure`) |
| `ALLOWED_ORIGINS` | | CORS, only if the API is called from another origin |

## API

**Learner** (needs the session cookie; JSON is camelCase and matches `src/types/tutor.ts`):

| | |
| --- | --- |
| `GET /in?uid=&name=[&centre=]&ts=&sig=` | checks the signed link (`ENTRY_LINK_SECRET`; unsigned only in development), creates or updates the learner, sets the cookie, then 303 → `/` |
| `GET /api/me` · `POST /api/signout` | |
| `GET /api/tutor/progress` | journey status, first-try/latest grammar per moment |
| `GET /api/tutor/moments/{id}` | the script (no evaluator data) |
| `GET/POST /api/tutor/moments/{id}/run` | current run (204 if never started) / resume or `{restart}` |
| `WS /ws/practice/{id}` | realtime reply: `start` → PCM frames → `stop` → `reply` (see `api/practice_ws.py`) |
| `POST /api/tutor/moments/{id}/replies` | upload fallback: multipart `turn_id`, `reply_id`, `audio` → the reply's outcome (`retry`, `next`, `moved_on`, `redirect`, `not_heard`) and the run after it (502 if hearing or checking is down). `transcript` is used only in offline mode |
| `POST /api/tutor/moments/{id}/hints` | `{turnId, number}` → the next hint after a reply with a slip (409 when none is allowed) |
| `POST /api/tutor/voice` | `{text}` → `audio/wav` in ElevenLabs' voice, English only (404 for text the app doesn't show; 204 if voice is off) |
| `GET /api/tutor/home` | programme day/week, streak, today's moment, story suggestion, certificate |
| `POST /api/tutor/onboarding` · `GET/PUT /api/tutor/preferences` | consent (required before practice → 428), hardest moment, quiet mode, reminder time |
| `POST …/run {restart, quick}` | `quick` = Rehearse now (first 3 lines); runs carry their own `turnIds` (hidden level) |
| `GET/POST /api/tutor/phrasebook` · `DELETE /{id}` · `GET /{id}/voice` | saved lines (only lines the app showed her); voice is GET for offline caching |
| `GET/POST /api/tutor/stories` · `DELETE /{id}` · `WS /ws/story` | "Tell me what happened" (typed or realtime), names removed before saving |
| `GET /api/tutor/certificate` · `DELETE /api/tutor/me/data` | certificate; delete my data |
| `GET /api/host/nudges` | host-app reminder feed (Bearer `HOST_API_KEY`) |
| `GET /api/tutor/moments/{id}/summary` | sentences to practise |

**Admin** (`/api/admin/*`, admin cookie): `login`, `logout`, `session`, `me`, `me/password`,
`stats`, `learners[/{uid}[/reset|/signout|/export]]`, `replies`, `moments[/{id}]`,
`content/export`, `content/import`, `backup`, `audit`, `admins[/{username}]`, `nudge-settings`.

**Health:** `GET /api/health` (liveness), `GET /api/ready` (database check, 503 if it's down).

Every `POST/PUT/PATCH/DELETE` under `/api/` must send `X-Requested-With: ai-tutor` (CSRF guard).
The WebSocket checks `Origin` (this site, `ALLOWED_ORIGINS` or `EMBED_ORIGINS`) and the session
cookie, allows two sockets per learner, caps frames (16 KiB) and length, and shares the reply
rate limit. Behind a proxy, forward WebSocket upgrades for `/ws/`.

## Migrations

```bash
PYTHONPATH=src alembic revision --autogenerate -m "describe change"
PYTHONPATH=src alembic upgrade head        # or: python -m ai_tutor migrate
```

`tests/test_migrations.py` fails if the models and migrations drift apart.

## Tests & checks

```bash
pip install -r requirements-dev.txt
ruff check src tests && ruff format --check src tests && mypy src
pytest                                                   # SQLite
ai-tutor audio-check                                     # ElevenLabs → Saaras → GPT-6 Luna with real keys
python -m evals.run_feedback_eval [--live]               # feedback-quality eval on the real coach (needs keys)
TEST_DATABASE_URL=postgresql+asyncpg://u:p@localhost/tutor_test pytest   # PostgreSQL
```

## Deploying

`docker compose up -d --build` from the repo root starts PostgreSQL and the app. Then create an
admin with `docker compose exec app python -m ai_tutor create-admin <name>`. Put HTTPS in front
(Caddy, nginx, or a cloud load balancer). The app trusts `X-Forwarded-*` from the proxy.

- **One instance:** the rate limiter is in memory, so run one instance (like the Live tutor). For
  several instances, move rate limiting to Redis and run migrations as a deploy step.
- **Backups:** use the console (**Settings → Download backup**) or the database's own tools
  (`pg_dump`, or a copy of the SQLite file while the app is stopped).
