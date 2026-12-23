# Krikbuzz Live — Round 2

A real-time, mobile-first AI cricket match centre built with **React + Vite**, **Express**, **native WebSockets (`ws`)**, **SQLite (WAL)**, **OpenAI**, and optional **Redis Pub/Sub**.

## Features Implemented

### Core Mandatory (M1–M7)
- **M1 Auth & Roles**: Signup (`POST /api/auth/signup`), login (`POST /api/auth/login`), bcrypt password hashing, JWT Bearer auth, and server-side `fan` / `admin` enforcement (`POST /api/matches/:id/simulate` and `POST /api/matches/:id/balls` return `403` for fans and `401` when unauthenticated).
- **M2 Live Feed & Scorecard**: Always-live demo match with id `demo` driven by a realistic ball simulator (1 delivery every **2.5 seconds**, looping continuously with **strictly monotonic `seq`**). Legal-ball overs (`wide` & `no-ball` excluded), runs, wickets, run rate, batting card, bowling card, extras breakdown, and fall of wickets.
- **M3 Realtime Fan-out & Replay**: Native WebSocket hub at `/ws?matchId=<id>&since=<seq>` delivering every ball as `{ "type": "ball", "seq": <int>, ... }`. Single-serialization room broadcast hits 50+ concurrent clients in milliseconds, and reconnecting clients receive every missed ball in ascending `seq` order **before** live ones.
- **M4 Predictions & Leaderboard**: Over-run predictions with buckets **`0-5`**, **`6-10`**, and **`11+`**. One prediction per fan per innings/over, **locked the moment the over starts**, **auto-scored** on the 6th legal ball (**10 pts** exact, **3 pts** adjacent bucket, **0 pts** otherwise), with a live leaderboard.
- **M5 Fan Chat**: Realtime match chat (`POST /api/matches/:id/chat` `{ text }`), sliding-window rate limit (**5 messages per 10 seconds** → HTTP `429`), and **AI moderation** (deterministic safety rules + OpenAI `omni-moderation-latest` → HTTP **`422`**).
- **M6 Grounded AI (OpenAI)**:
  - **(a) Ball-by-ball commentary**: One line per ball generated asynchronously from ball facts only — **never blocks** the live score broadcast.
  - **(b) Ask the Match**: `POST /api/matches/:id/ask` `{ question }` → `{ answer }` powered by OpenAI (`gpt-4o-mini`) + numeric grounding firewall + deterministic refusal for unsupported questions.
- **M7 Product Quality**: Mobile-first responsive layout (sticky bottom navigation bar on mobile), loading skeletons, empty/error/offline states, `aria-live` scoreboard updates, skip link, keyboard focus rings, and full dark-stadium accessibility contrast.

### Good-to-Have (G1–G2)
- **G1 Horizontal Scaling with Redis Pub/Sub**: `server/hub.js` automatically enables Redis pub/sub broadcasting when `REDIS_URL` is configured (see `docker-compose.yml` for a ready-to-run **2-instance + Redis** topology).
- **G2 AI Innings Summary**: When an innings completes, generates and broadcasts a 1-sentence summary with **exactly 3 highlights** (persisted in `innings_summaries` and displayed on the Scorecard tab).

### Bonus (+30)
- **Offline PWA Scorecard**: Web App Manifest (`public/manifest.json`), Service Worker (`public/sw.js`), and `localStorage` snapshot fallback so fans keep the latest scorecard offline with a clear offline banner.
- **Push Notifications for Wickets**: One-click header toggle using the Notification / Service Worker API that pushes live wicket alerts.
- **Voice "Ask the Match"**: Microphone button powered by the Web Speech API (`SpeechRecognition`) with automatic transcript submission and optional text-to-speech playback (`speechSynthesis`).

## Quick Start

```bash
# 1. Configure environment
cp .env.example .env
# Set JWT_SECRET and OPENAI_API_KEY in .env

# 2. Run in development (API on :4000, Vite client on :5173)
npm run dev

# 3. Or build and serve production bundle from a single port (:4000)
npm run build
npm start
```

### Demo Accounts
- **Fan**: `fan@krikbuzz.local` / `Fan12345!`
- **Admin**: `admin@krikbuzz.local` / `Admin123!`

### Running Tests
```bash
npm test              # Runs unit + contract + 50-client WS load test
npm run test:unit     # Pure cricket math, scoring & AI grounding tests
npm run test:contract # End-to-end API & WebSocket contract tests
```

## Required API & WebSocket Contract

| Endpoint | Method | Auth | Notes |
|---|---|---|---|
| `/api/health` | `GET` | Public | Returns `{ "status": "ok", ... }` |
| `/api/auth/signup` | `POST` | Public | `{ email, password, name }` → `201 { token, user }` |
| `/api/auth/login` | `POST` | Public | `{ email, password }` → `200 { token, user }` |
| `/api/matches` | `GET` | Public | Returns match list including `id: "demo"` |
| `/api/matches/:id/balls?since=<seq>` | `GET` | Public | `{ "balls": [...] }` every ball after `seq` in order |
| `/ws?matchId=<id>&since=<seq>` | `WS` | Public | Every ball has `"type": "ball"` & increasing integer `"seq"` |
| `/api/matches/:id/predictions` | `POST` | Bearer | `{ innings, over, bucket }` where bucket ∈ `0-5`, `6-10`, `11+` |
| `/api/matches/:id/leaderboard` | `GET` | Public | Live ranked leaderboard (10 exact / 3 close / 0) |
| `/api/matches/:id/chat` | `POST` | Bearer | `{ text }`; 5/10s rate limit (`429`); AI moderation (`422`) |
| `/api/matches/:id/ask` | `POST` | Bearer | `{ question }` → `{ "answer": "..." }` grounded in DB |
| `/api/matches/:id/simulate` | `POST` | **Admin** | Emits next ball or controls simulator (`start`/`stop`/`reset`) |

## Walkthrough Notes

### 1. How a reconnecting fan gets missed balls (zero gaps, zero duplicates)
When a client reconnects to `/ws?matchId=demo&since=<lastSeq>`, `RealtimeHub.attach()` immediately enters a replay phase (`client.replaying = true`):
1. Any live broadcasts published during replay are pushed into `client.pending` instead of being sent out of order.
2. SQLite is queried synchronously for all deliveries with `seq > since ORDER BY seq ASC` (indexed on `(match_id, seq)`).
3. Each missed ball is sent in ascending `seq` order, advancing `client.lastSeq`.
4. `client.pending` is sorted by `seq`, deduplicated against `seq <= client.lastSeq`, and flushed.
5. `client.replaying` flips to `false` and the client seamlessly receives live frames.
Because the demo simulator increments a `cycle` column when looping into a new match while keeping `balls.seq` **strictly monotonically increasing forever**, reconnect replay never breaks across match loops.

### 2. How we stop the AI from inventing stats
Four defense-in-depth layers protect `POST /api/matches/:id/ask` and ball commentary:
1. **Authoritative Pre-Computation**: JS (`server/cricket.js`) calculates exact runs, wickets, overs, run rate, batting/bowling cards, top scorer, top wicket-taker, and over breakdowns directly from SQLite — the LLM never has to sum balls mentally.
2. **Hard Refusal Guard**: Out-of-scope questions (weather, toss, future winners, career stats, ball speed, etc.) are intercepted deterministically before hitting the LLM.
3. **Zero-Temperature Grounded Prompt**: OpenAI receives only the compact JSON match facts with `temperature: 0` and strict instructions to cite only supplied fields or refuse.
4. **Numeric Grounding Firewall**: `verifyGroundedNumbers()` extracts every numeric token from the LLM's output and verifies it exists in the supplied facts JSON. Any hallucinated number triggers an automatic fallback to the deterministic server-computed answer.

### 3. What breaks first at 100,000 concurrent fans
In approximate order of failure:
1. **Single-process WebSocket fan-out & memory**: 100k open TCP sockets exceed default OS file descriptor limits (`ulimit -n`) and burn CPU on Node's single event loop during `ws.send()` loops (fix: run N stateless WS gateway instances behind an L4 load balancer + **Redis pub/sub** (implemented in `server/hub.js` / `docker-compose.yml`), or terminate fan-out at a managed edge/pub-sub tier).
2. **SQLite single-writer lock & reconnect storms**: If 100k clients drop and reconnect simultaneously, 100k synchronous `SELECT ... WHERE seq > ?` queries would saturate SQLite and the event loop (fix: migrate to **PostgreSQL** with read replicas, cache recent balls in a **Redis sorted set / ring buffer**, add jittered exponential backoff on clients, and cap replay size via REST pagination).
3. **In-memory chat rate limiting**: The sliding window `Map` stops working correctly across multiple instances (fix: move rate limiting to Redis atomic `INCR`/`ZSET` Lua scripts).
4. **OpenAI API latency & rate limits**: Unbounded chat moderation or `/ask` spikes hit TPM/RPM quotas (fix: queue/cache commentary once per delivery — already decoupled from live feed — keep deterministic moderation in front of OpenAI, and cache identical `/ask` questions keyed by `(matchId, latestSeq, normalizedQuestion)`).

## Optional Multi-Instance Scaling (G1)
```bash
docker compose up --build
```
Starts `redis`, `api-1` (`:4001`, running the simulator), and `api-2` (`:4002`, simulator disabled) sharing live events over Redis pub/sub channel `krikbuzz:match-events`.
