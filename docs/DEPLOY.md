# Deploying VANI

VANI is one Docker image: the React app and the FastAPI backend in one container, plus
PostgreSQL. The image starts with no setup at all: without `DATABASE_URL` it runs on SQLite inside
the container (fine for a trial, but put `/app/backend/data` on a volume or add PostgreSQL before
real teachers use it), and without `ENTRY_LINK_SECRET` it makes its own link key on first start. It needs HTTPS (session cookies are `Secure`) and a long-running server (the realtime
listening uses WebSockets), so static hosts such as Vercel or Netlify can't run it.

## Keys (read this first)

The stack needs three keys: `OPENROUTER_API_KEYS` (GPT-6 Luna via OpenRouter), `SARVAM_API_KEY` (Saaras v4) and
`ELEVENLABS_API_KEY` (the parent's voice). All are **server secrets**:

- Set them only in your host's secret settings (Render / Railway variables) or in a git-ignored
  `.env` on the server. Never in `VITE_*` variables, the frontend, a commit, a ticket or a chat.
- Use **separate keys for preview/staging and for production**, each with a spending limit in the
  OpenRouter and Sarvam dashboards, so either can be revoked on its own.
- Keys are only ever logged masked (`sk-or-…wxyz`). OpenRouter calls only use providers that keep
  nothing (`provider.data_collection: deny`).
- Without both keys the app still runs, with the offline rule-based checker (`EVALUATOR=rules`) and
  the browser's voice.
- **Keep `/app/backend/data/voice` on a volume.** ElevenLabs is billed per character; each sentence is
  recorded once into that folder and replayed free. Without a volume, a redeploy records them again.
  `VOICE_NEW_CHARS_PER_DAY` caps new characters per day (default 200,000).

## Option A: Render (managed, about 15 minutes)

1. Push the repo to GitHub.
2. In Render, choose **New → Blueprint** and pick the repo. `render.yaml` creates:
   - `elsa`: the Docker web service in Singapore, health-checked on `/api/ready`;
   - `elsa-db`: PostgreSQL.
3. Render asks for:
   - `OPENROUTER_API_KEYS`: GPT-6 Luna (OpenRouter) key(s), comma-separated;
   - `SARVAM_API_KEY`: Saaras v4; `ELEVENLABS_API_KEY`: ElevenLabs voice;
   - `ADMIN_BOOTSTRAP_USERNAME` and `ADMIN_BOOTSTRAP_PASSWORD`: the first console admin (12+
     characters with upper case, lower case and a digit).
   `ENTRY_LINK_SECRET` and `HOST_API_KEY` are generated for you.
4. When the deploy is live, open `https://<service>.onrender.com/admin` and sign in. Then **delete
   the two `ADMIN_BOOTSTRAP_*` variables** in the dashboard. They are only read when no admin
   exists, but there's no reason to keep a password there.
5. Give Buddy's World's server team `ENTRY_LINK_SECRET` (Environment → reveal) and
   `HOST_API_KEY`, with [`HOST-INTEGRATION.md`](HOST-INTEGRATION.md).
6. Optional: add a custom domain in Render. HTTPS is automatic.

Check Render's current PostgreSQL plans for built-in backups. You can also download a JSON backup
any time from the console (Settings).

## Option A2: Railway

`railway.toml` builds the Dockerfile and health-checks `/api/ready`. VANI listens on Railway's
`PORT` automatically.

1. In the Railway project, add **New → Database → PostgreSQL** (next to the VANI service).
2. On the VANI service, open **Variables** and add:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (a reference to the database; Railway fills it in);
   - `OPENROUTER_API_KEYS`, `SARVAM_API_KEY` and `ELEVENLABS_API_KEY` (mark them as secret), and `HOST_API_KEY` if Buddy's World fetches reminders;
   - `ADMIN_BOOTSTRAP_USERNAME` / `ADMIN_BOOTSTRAP_PASSWORD` for the first start (remove them afterwards).
   `ENTRY_LINK_SECRET` is optional: without it VANI makes its own key on first start.
3. Deploy. `/api/ready` should show `"database_kind": "postgresql"`. If it shows
   `"database_fallback": true` (and the log says `database_fallback_sqlite`), `DATABASE_URL` isn't
   reaching the VANI service. The app still runs, but on SQLite inside the container, and Railway
   wipes that disk on every deploy. Fix the variable, or attach a Railway volume at `/app/backend/data`
   to keep SQLite.
4. Copy the link key for Buddy's World from the admin console (Settings → Buddy's World link key), or
   run `python -m ai_tutor link-secret` in the service's shell.
5. Make a test link from the service's shell (`railway ssh` or the dashboard's shell):
   `python -m ai_tutor make-link test-teacher Priya --base https://<your-app>.up.railway.app`.

## Option B: Docker Compose on a server

On any Linux VM with Docker (a small one, say 2 vCPU and 2 GB RAM, is a reasonable start for the pilot):

```bash
git clone https://github.com/siddhgomber/ai-tutor-sarvam-final.git && cd ai-tutor-sarvam-final
python3 run.py --setup-env        # writes backend/.env with OPENROUTER_API_KEYS, SARVAM_API_KEY and ELEVENLABS_API_KEY
cp docker.env.example .env
# Edit .env: POSTGRES_PASSWORD, HOST_API_KEY (long random values, e.g. `openssl rand -base64 36`), and
# for the first start ADMIN_BOOTSTRAP_USERNAME / ADMIN_BOOTSTRAP_PASSWORD.
# ENTRY_LINK_SECRET is optional: leave it empty and the app makes its own key.
docker compose up -d --build
docker compose logs -f app        # wait for "startup", then Ctrl+C
docker compose exec app python -m ai_tutor audio-check   # the keys reached the app and work
```

**Where the keys come from:** the app container reads `backend/.env` (the same file the app uses
locally) and `.env` next to `docker-compose.yml`. If both set a key, `backend/.env` wins, even when its
value is empty. Neither file is copied into the image. Docker reads them when it *creates* the
container, so after editing either one run `docker compose up -d --force-recreate app`; a plain
`docker compose restart` keeps the old values.

Then remove the `ADMIN_BOOTSTRAP_*` lines from `.env` (or create admins with
`docker compose exec app python -m ai_tutor create-admin <name>` instead).

**HTTPS:** put a reverse proxy in front of port 8000. With Caddy, which gets certificates
automatically, the whole config is:

```
elsa.example.org {
    reverse_proxy 127.0.0.1:8000
}
```

WebSockets pass through Caddy as is. With nginx, add `proxy_set_header Upgrade $http_upgrade;`
and `proxy_set_header Connection "upgrade";`, and keep `X-Forwarded-Proto` so VANI knows it's
on HTTPS.

**Backups** (PostgreSQL, daily, kept for 14 days):

```bash
# /etc/cron.d/elsa-backup
15 2 * * * root cd /opt/ai-tutor && docker compose exec -T db pg_dump -U tutor tutor | gzip > /var/backups/elsa-$(date +\%F).sql.gz && find /var/backups -name 'elsa-*.sql.gz' -mtime +14 -delete
```

Restore: `gunzip -c elsa-2026-12-01.sql.gz | docker compose exec -T db psql -U tutor tutor`.

**Updates:** `git pull && docker compose up -d --build`. Database migrations run on start.

On Windows, `scripts\docker-check.ps1` builds, starts and smoke-tests the stack locally.

## Settings that matter in production

| Variable | Why |
|---|---|
| `ENVIRONMENT=production` | Secure cookies, HSTS, no API docs; always checks link signatures. |
| `DATABASE_URL` | PostgreSQL. `postgres://…` and `?sslmode=require` URLs are accepted. Empty = SQLite fallback (warned). |
| `ENTRY_LINK_SECRET` | Optional. 32+ random characters shared with Buddy's World. Empty, or under 16 characters (ignored with a warning) = the deployment makes and keeps its own key. |
| `OPENROUTER_API_KEYS` | GPT-6 Luna (OpenRouter) key(s), comma-separated (secret). Without a working key, replies show "try again". |
| `SARVAM_API_KEY` | Saaras v4 (hearing) (secret). |
| `ELEVENLABS_API_KEY` | ElevenLabs voice for the parent's lines (secret). `ELEVENLABS_TTS_MODEL` defaults to `eleven_flash_v2_5`. |
| `EVALUATOR` | `luna` (the real stack) or `rules` (offline). |
| `HOST_API_KEY` | Turns on the reminders feed for Buddy's World. |
| `EMBED_ORIGINS` | Only if Buddy's World shows VANI in an `<iframe>`. |
| `SCHOOL_TIMEZONE` | Streaks, school days and reminder times (default `Asia/Kolkata`). |
| `FORWARDED_ALLOW_IPS` | Proxies trusted for `X-Forwarded-For` / `-Proto` (default `*`, right for Railway and Render). On your own server, set the reverse proxy's address. |
| `PARENT_VOICE` / `PARENT_VOICE_MALE` | ElevenLabs speakers: mothers (`EXAVITQu4vr4xnSDxMaL` (Sarah)), fathers and "Mr." (`JBFqnCBsd6RMkjVDRZzb` (George)). Only parents speak: VANI is text only. |
| `VOICE_NEW_CHARS_PER_DAY` | Cap on new characters sent to ElevenLabs per day (0 = none). |

Run **one** app container. Rate limits and the realtime sockets live in memory.

## Go-live checklist

- [ ] `GET /api/ready` → `{"ok": true, "database": "ok", "database_kind": "postgresql", "database_fallback": false, …}`.
- [ ] `GET /api/health` shows the `release` (commit) you meant to deploy.
- [ ] The link key is with Buddy's World's server team (admin console → Settings → Buddy's World link key).
- [ ] A signed link from `python -m ai_tutor make-link <uid> <name>` opens the app; the same link
      edited by hand shows "This link has expired".
- [ ] `docker compose exec app python -m ai_tutor audio-check` (or the service shell) runs ElevenLabs,
      Saaras and GPT-6 Luna end to end with the production keys.
- [ ] One full practice in Chrome on an Android phone: microphone prompt, "tap Stop" while speaking
      (and the auto-stop after 5 s of quiet), her words to check and edit before sending, a reply with a
      slip (corrected straight away, then the parent's extra question), a right reply ("Well said!" on
      screen and the parent's answer aloud), summary. Reload mid-line: it picks up where it was.
- [ ] Console: you can sign in, see the learner, download a backup. Bootstrap variables removed.
- [ ] Buddy's World generates links on its server (not in the app) and opens them in a WebView
      with microphone permission.
- [ ] Backups run, and a restore has been tried once.
- [ ] Sign-offs from the PRD: academic (scripts), legal (DPDP wording), privacy (group names).
