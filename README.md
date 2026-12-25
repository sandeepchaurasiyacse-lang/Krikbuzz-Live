# Krikbuzz Live — Round 2

A real-time, mobile-first AI cricket match centre built with **React + Vite**, **Express**, **native WebSockets (`ws`)**, **SQLite (WAL)**, **Groq AI** (`llama-3.1-8b-instant`), and optional **Redis Pub/Sub**.

See **[ARCHITECTURE.md](./ARCHITECTURE.md)** for system diagrams, ER data model, reconnect replay sequence diagram, trade-offs, and 100k-fan scaling analysis.

## Feature Status

| Area | Requirement | Status |
|---|---|---|
| **M1** | Auth (`signup`/`login`, email verification before fan login, Bearer JWT) & server-side `fan`/`admin` roles | ✅ Complete & tested |
| **M2** | Sequenced deliveries, legal-ball overs, runs, wickets, run rate + live `demo` simulator (2.5s loop) | ✅ Complete & tested |
| **M3** | Native WS `/ws?matchId=<id>&since=<seq>`, <1s fan-out (50 clients in ~58–80ms), replay-before-live | ✅ Complete & tested |
| **M4** | Over predictions (`0-5`, `6-10`, `11+`), locked on over start, 1/fan/over, auto-scored 10/3/0, live leaderboard | ✅ Complete & tested |
| **M5** | Realtime fan chat (`{ text }`), 5 msgs/10s rate limit (`429`), AI moderation (`422`) | ✅ Complete & tested |
| **M6** | Non-blocking AI ball commentary + grounded "Ask the Match" (Groq AI + numeric guard + refusal) | ✅ Complete (set `GROQ_API_KEY` for live Groq) |
| **M7** | Mobile-first responsive UI, skeletons, empty/error/offline states, ARIA live regions & keyboard basics | ✅ Complete |
| **G1** | Horizontal WS scaling across 2 instances with Redis Pub/Sub (`REDIS_URL` + `docker-compose.yml`) | ✅ Complete (optional) |
| **G2** | AI innings summary with 3 highlights on innings completion | ✅ Complete |
| **Bonus** | Offline PWA scorecard (`manifest.json` + `sw.js` + `localStorage` fallback) | ✅ Complete |
| **Bonus** | Push notifications for wickets (`Notification` / Service Worker API toggle) | ✅ Complete |
| **Bonus** | Voice "Ask the Match" (Web Speech API mic + optional read-aloud TTS) | ✅ Complete |

## Quick Start

```bash
# 1. Configure environment (see .env.example for all variables)
cp .env.example .env
# Edit .env: set a random JWT_SECRET (at least 32 characters) and optionally your GROQ_API_KEY

# 2. Install dependencies
npm install

# 3. Development (API on :4000, Vite client on :5173)
npm run dev

# 4. Production build & single-port serve (:4000)
npm run build
npm start
```

### Environment Variables (`.env.example`)
| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | No | `4000` | HTTP + WebSocket port |
| `JWT_SECRET` | Yes | None | Secret for signing Bearer JWTs; at least 32 characters in production |
| `CLIENT_ORIGIN` | No | `*` (reflect) | Comma-separated allowed CORS origins |
| `EMAIL_PROVIDER` | No | `smtp` | Email delivery provider: `brevo` (HTTPS API, recommended on Render Free) or `smtp` |
| `BREVO_API_KEY` | Yes when using Brevo | None | Private Brevo API key; keep it in the hosting provider's secret environment settings |
| `EMAIL_FROM` | Yes when using Brevo | None | Sender email address verified in Brevo; SMTP defaults to `SMTP_USER` |
| `EMAIL_FROM_NAME` | No | `Krikbuzz Live` | Display name for verification emails |
| `SMTP_HOST` | Yes when using SMTP | None | SMTP server used to send verification links |
| `SMTP_PORT` | No | `465` | SMTP port (`465` uses TLS by default) |
| `SMTP_SECURE` | No | `true` for port 465 | Set `true` for implicit TLS, `false` for STARTTLS |
| `SMTP_USER` | Yes when using SMTP | None | SMTP account used to authenticate |
| `SMTP_PASSWORD` | Yes when using SMTP | None | SMTP provider password or app password; never use a regular Gmail password |
| `APP_ORIGIN` | Yes outside Render | Render service URL | Public app origin used to construct the verification link |
| `GROQ_API_KEY` | Recommended | empty | Enables live Groq AI commentary, Q&A, moderation & innings summaries (deterministic grounded fallback runs when unset) |
| `GROQ_MODEL` | No | `llama-3.1-8b-instant` | Groq model for commentary, Q&A, moderation & summaries (e.g. `llama-3.1-8b-instant` or `llama-3.3-70b-versatile`) |
| `GROQ_BASE_URL` | No | `https://api.groq.com/openai/v1` | Groq OpenAI-compatible API endpoint |
| `SIM_INTERVAL_MS` | No | `2500` | Demo match simulator interval (ms) |
| `REDIS_URL` | No | empty | Enables Redis Pub/Sub cross-instance WS fan-out (**G1**) |
| `DB_PATH` | No | `data/krikbuzz.sqlite` | SQLite file path |
| `BOOTSTRAP_ADMIN_EMAIL` | No | None | Email for the first production admin account |
| `BOOTSTRAP_ADMIN_PASSWORD` | No | None | Password for the first production admin account (at least 12 characters); remove after bootstrap |

### Development Test Logins
These accounts are seeded only outside production:
- **Fan**: `fan@krikbuzz.local` / `Fan12345!`
- **Admin**: `admin@krikbuzz.local` / `Admin123!`

New fan signups stay pending until the verification link sent to their email is opened. Existing fan accounts from older database files must verify before they can sign in; bootstrap/admin accounts remain verified.

### Running Tests
```bash
npm test              # Runs unit + API contract + replay + 50-client WS load test
npm run test:unit     # Pure cricket math, 10/3/0 scoring, grounding & moderation tests
npm run test:contract # End-to-end API & WebSocket contract tests (isolated temp DB)
```

## Required API & WebSocket Contract

| Endpoint | Method | Auth | Notes |
|---|---|---|---|
| `/api/health` | `GET` | Public | Returns `{ "status": "ok", ... }` |
| `/api/auth/signup` | `POST` | Public | `{ email, password, name }` → `202 { message }`; verification link required before login |
| `/api/auth/login` | `POST` | Public | `{ email, password }` → `200 { token, user }` |
| `/api/matches` | `GET` | Public | Returns match list including `id: "demo"` |
| `/api/matches/:id/balls?since=<seq>` | `GET` | Public | `{ "balls": [...], "latestSeq": ..., "hasMore": ... }` |
| `/ws?matchId=<id>&since=<seq>` | `WS` | Public | Every ball has `"type": "ball"` & increasing integer `"seq"` |
| `/api/matches/:id/predictions` | `POST` | Bearer | `{ innings, over, bucket }` where bucket ∈ `0-5`, `6-10`, `11+` |
| `/api/matches/:id/leaderboard` | `GET` | Public | Live ranked leaderboard (10 exact / 3 close / 0) |
| `/api/matches/:id/chat` | `POST` | Bearer | `{ text }`; 5/10s rate limit (`429`); AI moderation (`422`) |
| `/api/matches/:id/ask` | `POST` | Bearer | `{ question }` → `{ "answer": "..." }` grounded in DB |
| `/api/matches/:id/simulate` | `POST` | **Admin** | Emits next ball or controls simulator (`start`/`stop`/`reset`) |

Additional supporting endpoints: `GET /api/me`, `GET /api/matches/:id/state`, `GET /api/matches/:id/chat`, `GET /api/matches/:id/predictions/me`, `POST /api/matches/:id/balls` (admin), `POST /api/admin/matches/:id/score-predictions` (admin).

## Deployment

> **Note**: Long-lived native WebSockets (`/ws`) + persistent SQLite require a stateful server host (e.g., **Render**, **Railway**, **Fly.io**, or Docker VPS) — not serverless functions.

### Option A: Render (included `render.yaml`)
1. Push this repo to GitHub (a private repository is fine).
2. In Render → **New** → **Blueprint** → select the repo.
3. Render provisions the Node web service with a persistent disk for SQLite (`DB_PATH`) and auto-generates `JWT_SECRET`.
4. Set `BOOTSTRAP_ADMIN_EMAIL` and a strong `BOOTSTRAP_ADMIN_PASSWORD` in Render → **Environment** to create the first admin. Once that account is created, remove both values.
5. Configure email delivery in Render → **Environment**. On the Free plan, use the Brevo HTTPS API: set `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY=<your private Brevo API key>`, and `EMAIL_FROM=<sender address verified in Brevo>`. Optionally set `EMAIL_FROM_NAME=Krikbuzz Live`. Keep the API key only in Render; do not commit it. SMTP can be used on hosts that permit outbound SMTP, but Render Free SMTP connections time out.
6. Set `APP_ORIGIN` to `https://<your-service>.onrender.com` so verification links return to your deployed app.
7. Optionally add a new `GROQ_API_KEY` in Render → **Environment** for live Groq features. Without it, grounded local fallbacks remain active.
8. Verify `https://<your-service>.onrender.com/api/health` returns `{ "status": "ok" }`, `emailVerificationConfigured` is `true`, and the live UI loads in an incognito window. Then test signup with an inbox you can access, open its verification link, and confirm sign-in. A true readiness flag confirms required variables exist; it does not verify that the provider accepted a message.

Do not reuse credentials from the development demo accounts in production. If a provider API key has ever been committed or shared, revoke it and issue a replacement before deploying.

### Option B: Multi-Instance Docker + Redis Pub/Sub (G1)
```bash
docker compose up --build
```
Starts `redis`, `api-1` (`:4001`, running the simulator), and `api-2` (`:4002`, simulator disabled) sharing live events over Redis pub/sub channel `krikbuzz:match-events`.

## AI Usage Log

### Runtime AI (Groq — OpenAI-Compatible Endpoint)
- **Ball Commentary (`server/ai.js` → `ballCommentary`)**: Calls Groq (`llama-3.1-8b-instant`) asynchronously after each delivery is already persisted and broadcast over `/ws`. Single sentence, supplied JSON facts only, verified by `verifyGroundedNumbers()`.
- **Ask the Match (`server/ai.js` → `askMatch`)**: Calls Groq (`temperature: 0`) over exact pre-computed match stats JSON, preceded by an out-of-scope refusal filter and followed by the numeric grounding firewall.
- **Chat Moderation (`server/ai.js` → `moderateMessage`)**: Runs deterministic abuse rules first, then Groq JSON-mode safety classification when `GROQ_API_KEY` is configured; returns HTTP `422` on flagged content.
- **Innings Summary (`server/ai.js` → `generateInningsSummary`)**: Generates a 1-sentence JSON summary + 3 highlights when an innings completes, validated with `verifyGroundedNumbers()`.
- **Graceful Fallback**: When `GROQ_API_KEY` is unset or unreachable, deterministic grounded generators keep every feature working without hallucinations.

### Development AI Tooling Log
- Used AI coding assistance (Gemini / Antigravity) to audit the starter codebase against the Round 2 contract, scaffold and refactor backend modules (`server/`), build the mobile-first PWA React UI (`src/`, `public/`), author unit/contract/50-client WS load tests (`tests/`), and draft `ARCHITECTURE.md`, `README.md`, and deployment configs.
- Every contract endpoint, scoring rule, replay algorithm, grounding guard, and UI flow was reviewed and verified locally via `npm test` (`16/16` passing) and `npm run build`.
