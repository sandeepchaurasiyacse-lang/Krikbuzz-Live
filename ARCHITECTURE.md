# Krikbuzz Live — Architecture

## 1. System Overview

Krikbuzz Live is a real-time, mobile-first cricket match centre engineered around **sub-second WebSocket fan-out**, **gap-free reconnect replay**, and **strictly grounded AI** (Groq `llama-3.1-8b-instant` with deterministic safeguards).

```mermaid
flowchart LR
  subgraph Clients["Clients (Mobile-First PWA)"]
    Web["React + Vite PWA\n(SW offline cache, Voice Ask, Alerts)"]
    Eval["Automated Tests / 50+ WS Clients"]
  end

  subgraph Edge["Node.js Server (Single Port)"]
    API["Express REST API\n(/api/auth, /matches, /predictions,\n/chat, /ask, /simulate)"]
    WSHub["Native WebSocket Hub\n(/ws?matchId=<id>&since=<seq>)\nReplay-before-live queue"]
    Sim["Ball Simulator\n(demo match, 2.5s interval,\ninfinite cycle loop)"]
    Engine["Cricket Engine\n(scorecard, legal balls, 10/3/0 scoring)"]
  end

  subgraph Storage["Persistence & Scaling"]
    DB[("SQLite (WAL mode)\nusers, matches, balls,\nchat, predictions, summaries")]
    Redis[("Redis Pub/Sub (optional G1)\nchannel: krikbuzz:match-events")]
  end

  subgraph AI["Groq AI Integration (Non-Blocking)"]
    ChatAPI["Groq Chat Completions\n(llama-3.1-8b-instant, temp=0)\n+ Numeric Grounding Firewall"]
    ModAPI["Groq JSON Safety Classifier\n+ Local Rules Pre-Filter"]
  end

  Web -->|REST + Bearer JWT| API
  Web <-->|Native WS| WSHub
  Eval -->|REST| API
  Eval <-->|WS| WSHub

  API --> Engine
  API --> DB
  API -->|HTTP 422 on abuse| ModAPI
  API -->|Grounded Q&A| ChatAPI
  Sim --> Engine
  Engine --> DB
  Engine -->|Immediate emit| WSHub
  Engine -.->|Async fire-and-forget| ChatAPI
  WSHub <-->|Multi-instance fan-out| Redis
```

## 2. Reconnect Replay Flow (Zero Gaps, Zero Duplicates)

Every ball ever recorded for a match gets a **strictly monotonically increasing integer `seq`**. When a client drops network and reconnects with `?matchId=demo&since=<lastSeq>`, the hub guarantees every missed ball arrives **in order before any live ball**.

```mermaid
sequenceDiagram
  participant C as Client (lastSeq = 42)
  participant H as RealtimeHub (/ws)
  participant DB as SQLite (balls table)

  C->>H: Connect /ws?matchId=demo&since=42
  H->>H: Set client.replaying = true, client.pending = []
  par Query missed balls
    H->>DB: SELECT * FROM balls WHERE match_id='demo' AND seq > 42 ORDER BY seq ASC
  and Live ball 46 arrives mid-replay
    H-->>H: Queue ball 46 in client.pending
  end
  DB-->>H: Balls [43, 44, 45]
  H->>C: Send ball 43, 44, 45 (client.lastSeq = 45)
  H->>H: Sort & deduplicate client.pending (seq > 45)
  H->>C: Flush ball 46 (client.lastSeq = 46)
  H->>H: Set client.replaying = false
  H->>C: Stream subsequent live balls (47, 48, ...)
```

**Looping Forever Without Breaking `seq`:**
When the `demo` T20 match completes (5 overs per innings), `advanceCycle()` increments `matches.current_cycle` rather than resetting `balls.seq`. Old cycles are pruned beyond the latest 5 cycles to keep disk bounded while `MAX(seq)` stays strictly monotonic forever.

## 3. Data Model

```mermaid
erDiagram
  users ||--o{ predictions : submits
  users ||--o{ chat : posts
  matches ||--o{ balls : contains
  matches ||--o{ predictions : tracks
  matches ||--o{ chat : hosts
  matches ||--o{ innings_summaries : summarizes

  users {
    int id PK
    text name
    text email UK
    text password_hash
    text role "fan | admin"
    text created_at
  }

  matches {
    text id PK "e.g. 'demo'"
    text title
    text team_a
    text team_b
    text status
    text venue
    int overs_per_innings
    int current_cycle
    int sim_enabled
    text created_at
  }

  balls {
    int id PK
    text match_id FK
    int cycle
    int seq "UNIQUE(match_id, seq)"
    int innings "1 | 2"
    int over_no
    int ball_no
    text batter
    text bowler
    int runs
    int extras
    text extra_type "'' | wide | no-ball | bye | leg-bye"
    int wicket "0 | 1"
    text wicket_type
    text dismissed_batter
    text commentary
    text created_at
  }

  predictions {
    int id PK
    text match_id FK
    int cycle
    int user_id FK
    int innings "1 | 2"
    int over_no
    text bucket "0-5 | 6-10 | 11+"
    int actual_runs
    text actual_bucket
    int points "10 | 3 | 0"
    int scored "0 | 1"
    text created_at
  }

  chat {
    int id PK
    text match_id FK
    int user_id FK
    text user_name
    text text
    text created_at
  }

  innings_summaries {
    int id PK
    text match_id FK
    int cycle
    int innings "1 | 2"
    text summary
    text highlights_json "3 highlights"
    text source "groq | grounded"
    text created_at
  }
```

### Key Constraints & Indexes
- `balls`: `UNIQUE(match_id, seq)` + `idx_balls_match_seq(match_id, seq)` + `idx_balls_match_cycle_inn(match_id, cycle, innings, seq)`
- `predictions`: `UNIQUE(match_id, cycle, user_id, innings, over_no)` guarantees at most **one prediction per fan per over** at the database level (no race conditions).
- `predictions`: `CHECK(bucket IN ('0-5', '6-10', '11+'))` enforces allowed buckets even outside the API layer.
- `innings_summaries`: `UNIQUE(match_id, cycle, innings)` guarantees idempotent summary generation.
- `users`: `CHECK(role IN ('fan', 'admin'))` + `email UNIQUE`. Signup never trusts a client-supplied `role`.

## 4. Non-Blocking AI & Anti-Hallucination Pipeline

1. **Live feed decoupling**: `recordBall()` commits the delivery inside a SQLite transaction and broadcasts `{ type: "ball", seq, ... }` over `/ws` **before** calling Groq. Commentary arrives asynchronously as `{ type: "commentary", seq, commentary }`.
2. **Pre-computed facts**: `server/cricket.js` computes exact runs, wickets, legal-ball overs, run rate, batting/bowling cards, top scorer, top wicket-taker, extras, and over breakdowns. The LLM never sums raw deliveries.
3. **Out-of-scope refusal**: Unanswerable questions (weather, toss, ball speed, career stats, future winners, etc.) are refused deterministically before calling Groq.
4. **Numeric grounding firewall (`verifyGroundedNumbers`)**: Every numeric token returned by Groq is validated against the supplied JSON match facts (`temperature: 0`). Any ungrounded number triggers a fallback to the exact deterministic answer.
5. **Chat moderation**: Runs fast deterministic abuse/slur/threat checks first, then Groq JSON-mode safety classification when `GROQ_API_KEY` is configured. Flagged messages return **HTTP 422**.

## 5. Key Trade-offs

| Decision | Choice Made | Why | Trade-off & Upgrade Path |
|---|---|---|---|
| **Realtime transport** | Native `ws` at `/ws` | Directly matches evaluation contract, lighter memory per connection than Socket.IO, zero framing mismatch | Lacks built-in room/fallback abstractions; handled cleanly in ~180 lines in `server/hub.js` |
| **Database** | SQLite (`better-sqlite3`, WAL mode) | Zero external DB setup, atomic sync transactions, fast indexed replay, single persistent volume | Single-writer lock limits multi-node writes → upgrade to **PostgreSQL** with read replicas for horizontal write scale |
| **Multi-instance scaling** | Optional Redis Pub/Sub (`REDIS_URL`) | Works out of the box locally with zero infra, scales across 2+ API nodes via `docker-compose.yml` | Chat rate limiter is still in-memory → move to Redis atomic sorted sets / Lua script across nodes |
| **AI resilience** | Groq AI + deterministic grounded fallback | Uses live Groq when `GROQ_API_KEY` is set, never breaks live feed or tests if API is slow/down | Fallback commentary is templated rather than creatively varied |
| **Demo match looping** | `cycle` counter + monotonic `seq` + pruning | Match replays forever while preserving unbroken `seq` ordering and bounded disk usage | Historical cycles older than 5 games are pruned; archive to cold storage if long-term analytics are needed |
| **Hosting topology** | Single Node process serving API, `/ws`, and static `dist/` | Eliminates CORS complexity, works cleanly on Render/Railway/Fly/Docker | Serverless hosts (e.g., Vercel Functions) cannot maintain long-lived `/ws` connections or persistent SQLite disks |

## 6. What Breaks First at 100,000 Concurrent Fans

1. **Single Node process & OS socket limits**: 100k open TCP sockets exceed default `ulimit -n` and burn event-loop CPU in `ws.send()` loops. **Fix**: deploy N stateless WS gateway nodes behind an L4 load balancer + Redis pub/sub (or dedicated edge fan-out tier).
2. **Reconnect storm hitting SQLite**: Simultaneous reconnects triggering `SELECT ... WHERE seq > ?` saturate SQLite and block Node's event loop. **Fix**: migrate to PostgreSQL + read replicas, serve recent replay from a Redis sorted-set ring buffer, and keep jittered exponential backoff on clients.
3. **In-memory chat rate limiting**: Diverges across replicas. **Fix**: move the 5-msg/10s sliding window into Redis (`ZADD`/`ZREMRANGEBYSCORE`/`ZCARD`).
4. **Groq API rate limits & latency**: Burst traffic to `/ask` or chat moderation queues up. **Fix**: cache commentary once per delivery (already done), keep deterministic rules in front of moderation, and cache identical `/ask` questions keyed by `(matchId, latestSeq, normalizedQuestion)`.
