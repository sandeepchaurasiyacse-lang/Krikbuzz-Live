import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "node:http";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import {
  db,
  getMatch,
  getLatestSeq,
  getCycleBalls,
  getBallsSince,
  pruneOldCycles,
  getInningsSummaries,
} from "./db.js";
import { auth, admin, signToken, safeUser } from "./auth.js";
import {
  PREDICTION_BUCKETS,
  bucketForRuns,
  scorePredictionPoints,
  normalizeExtraType,
  isLegalBall,
  serializeBall,
  buildScorecard,
} from "./cricket.js";
import {
  ballCommentary,
  moderateMessage,
  askMatch,
  generateInningsSummary,
  isAIConfigured,
  getModel,
} from "./ai.js";
import { RealtimeHub } from "./hub.js";
import { MatchSimulator } from "./simulator.js";
import {
  isEmailVerificationConfigured,
  sendVerificationEmail as sendSmtpVerificationEmail,
} from "./email.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_MSGS = 5;
const EMAIL_PATTERN =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isValidEmail(email) {
  const [localPart] = email.split("@");
  return (
    email.length <= 254 &&
    localPart.length <= 64 &&
    !localPart.startsWith(".") &&
    !localPart.endsWith(".") &&
    !localPart.includes("..") &&
    EMAIL_PATTERN.test(email)
  );
}

const insertBallTx = db.transaction((matchId, cycle, input) => {
  const nextSeq =
    db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM balls WHERE match_id = ?").get(matchId).n;

  const ball = {
    match_id: matchId,
    cycle,
    seq: nextSeq,
    innings: Number(input.innings),
    over_no: Number(input.over_no),
    ball_no: Number(input.ball_no),
    batter: String(input.batter).trim().slice(0, 80),
    bowler: String(input.bowler).trim().slice(0, 80),
    runs: Number(input.runs) || 0,
    extras: Number(input.extras) || 0,
    extra_type: normalizeExtraType(input.extra_type),
    wicket: input.wicket ? 1 : 0,
    wicket_type: input.wicket ? String(input.wicket_type || "out").trim().slice(0, 40) : "",
    dismissed_batter: input.wicket
      ? String(input.dismissed_batter || input.batter).trim().slice(0, 80)
      : "",
    commentary: "",
  };

  db.prepare(`
    INSERT INTO balls(
      match_id, cycle, seq, innings, over_no, ball_no,
      batter, bowler, runs, extras, extra_type,
      wicket, wicket_type, dismissed_batter, commentary
    ) VALUES (
      @match_id, @cycle, @seq, @innings, @over_no, @ball_no,
      @batter, @bowler, @runs, @extras, @extra_type,
      @wicket, @wicket_type, @dismissed_batter, @commentary
    )
  `).run(ball);

  return db
    .prepare("SELECT * FROM balls WHERE match_id = ? AND seq = ?")
    .get(matchId, nextSeq);
});

const scoreOverTx = db.transaction((matchId, cycle, innings, overNo) => {
  const overBalls = db
    .prepare(
      "SELECT * FROM balls WHERE match_id = ? AND cycle = ? AND innings = ? AND over_no = ? ORDER BY seq ASC"
    )
    .all(matchId, cycle, innings, overNo);

  if (!overBalls.length) return { updated: 0, actualRuns: 0, actualBucket: null };

  const actualRuns = overBalls.reduce(
    (sum, b) => sum + (Number(b.runs) || 0) + (Number(b.extras) || 0),
    0
  );
  const actualBucket = bucketForRuns(actualRuns);

  const pending = db
    .prepare(
      "SELECT id, bucket FROM predictions WHERE match_id = ? AND cycle = ? AND innings = ? AND over_no = ? AND scored = 0"
    )
    .all(matchId, cycle, innings, overNo);

  const updateStmt = db.prepare(
    "UPDATE predictions SET scored = 1, actual_runs = ?, actual_bucket = ?, points = ? WHERE id = ?"
  );

  let updated = 0;
  for (const row of pending) {
    const pts = scorePredictionPoints(row.bucket, actualBucket);
    updateStmt.run(actualRuns, actualBucket, pts, row.id);
    updated += 1;
  }

  return { updated, actualRuns, actualBucket };
});

export function createKrikbuzzServer({
  startSimulator = process.env.DISABLE_SIMULATOR !== "1",
  simIntervalMs = Number(process.env.SIM_INTERVAL_MS) || 2500,
  redisUrl = process.env.REDIS_URL || "",
  sendVerificationEmail = sendSmtpVerificationEmail,
  emailVerificationConfigured = isEmailVerificationConfigured,
} = {}) {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const hub = new RealtimeHub({ redisUrl });
  const rateBuckets = new Map(); // "userId:matchId" -> number[] timestamps
  const inFlightSummaries = new Set(); // "matchId:cycle:innings"
  const verificationResendAt = new Map();

  app.use(
    cors({
      origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(",").map((s) => s.trim()) : true,
    })
  );
  app.use(express.json({ limit: "32kb" }));

  function getAppOrigin() {
    const configuredOrigin =
      process.env.APP_ORIGIN ||
      process.env.RENDER_EXTERNAL_URL ||
      (process.env.NODE_ENV === "production" ? "" : "http://localhost:5173");
    if (!configuredOrigin) return "";
    try {
      const url = new URL(configuredOrigin);
      if (process.env.NODE_ENV === "production" && url.protocol !== "https:") return "";
      return url.origin;
    } catch {
      return "";
    }
  }

  function isVerificationReady() {
    return Boolean(emailVerificationConfigured() && getAppOrigin());
  }

  async function sendVerificationLink(user) {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    db.prepare(`
      UPDATE users
      SET email_verification_token_hash = ?, email_verification_expires_at = ?
      WHERE id = ? AND email_verified = 0
    `).run(tokenHash, expiresAt, user.id);

    const verificationUrl = new URL("/", getAppOrigin());
    verificationUrl.searchParams.set("verifyEmail", token);
    await sendVerificationEmail({
      to: user.email,
      verificationUrl: verificationUrl.toString(),
    });
  }

  function getMatchScorecard(matchId) {
    const match = getMatch(matchId);
    if (!match) return null;
    const cycleBalls = getCycleBalls(match.id, match.current_cycle);
    const summaries = getInningsSummaries(match.id, match.current_cycle);
    return {
      match,
      cycleBalls,
      scorecard: buildScorecard(match, cycleBalls, summaries),
    };
  }

  function recordBall(matchId, input) {
    const match = getMatch(matchId);
    if (!match) throw new Error("Match not found");

    const row = insertBallTx(match.id, match.current_cycle, input);
    const cycleBalls = getCycleBalls(match.id, match.current_cycle);
    const summaries = getInningsSummaries(match.id, match.current_cycle);
    const scorecard = buildScorecard(match, cycleBalls, summaries);

    const scoreBrief = {
      innings: scorecard.currentInnings,
      battingTeam: scorecard.battingTeam,
      runs: scorecard.runs,
      wickets: scorecard.wickets,
      legalBalls: scorecard.legalBalls,
      overs: scorecard.overs,
      runRate: scorecard.runRate,
      runRateDisplay: scorecard.runRateDisplay,
      target: scorecard.target,
      requiredRuns: scorecard.requiredRuns,
      remainingBalls: scorecard.remainingBalls,
      matchComplete: scorecard.matchComplete,
      resultText: scorecard.resultText,
    };

    const payload = serializeBall(row, { score: scoreBrief });

    // 1. Broadcast immediately — NEVER wait on OpenAI!
    hub.broadcast(match.id, payload);

    // 2. Auto-score predictions immediately when an over completes (6 legal balls)
    const activeInnSnap =
      row.innings === 1 ? scorecard.innings1 : scorecard.innings2;
    const thisOver = activeInnSnap.overSummaries.find((o) => o.over === Number(row.over_no));
    if (thisOver && thisOver.completed) {
      const scored = scoreOverTx(match.id, match.current_cycle, Number(row.innings), Number(row.over_no));
      if (scored.updated > 0) {
        hub.broadcast(match.id, {
          type: "prediction:scored",
          matchId: match.id,
          cycle: match.current_cycle,
          innings: Number(row.innings),
          over: Number(row.over_no),
          actualRuns: scored.actualRuns,
          actualBucket: scored.actualBucket,
          updated: scored.updated,
        });
      }
    }

    // 3. Fire-and-forget AI commentary (M6a)
    const commentaryScore = {
      runs: activeInnSnap.runs,
      wickets: activeInnSnap.wickets,
      overs: activeInnSnap.overs,
      runRateDisplay: activeInnSnap.runRateDisplay,
    };
    ballCommentary(row, commentaryScore)
      .then((commentary) => {
        db.prepare("UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?").run(
          commentary,
          match.id,
          row.seq
        );
        hub.broadcast(match.id, {
          type: "commentary",
          matchId: match.id,
          seq: Number(row.seq),
          commentary,
        });
      })
      .catch(() => {});

    // 4. Fire-and-forget AI innings summary with 3 highlights when an innings ends (G2)
    const isInningsDone =
      row.innings === 1
        ? scorecard.innings1.complete
        : scorecard.matchComplete || scorecard.innings2.complete;

    if (isInningsDone) {
      const key = `${match.id}:${match.current_cycle}:${row.innings}`;
      const existing = db
        .prepare("SELECT id FROM innings_summaries WHERE match_id = ? AND cycle = ? AND innings = ?")
        .get(match.id, match.current_cycle, row.innings);
      if (!existing && !inFlightSummaries.has(key)) {
        inFlightSummaries.add(key);
        const snap = row.innings === 1 ? scorecard.innings1 : scorecard.innings2;
        generateInningsSummary(snap)
          .then((result) => {
            db.prepare(`
              INSERT OR IGNORE INTO innings_summaries(match_id, cycle, innings, summary, highlights_json, source)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(
              match.id,
              match.current_cycle,
              row.innings,
              result.summary,
              JSON.stringify(result.highlights),
              result.source
            );
            hub.broadcast(match.id, {
              type: "innings:summary",
              matchId: match.id,
              cycle: match.current_cycle,
              innings: Number(row.innings),
              team: snap.team,
              summary: result.summary,
              highlights: result.highlights,
              source: result.source,
            });
          })
          .catch(() => {})
          .finally(() => {
            inFlightSummaries.delete(key);
          });
      }
    }

    return { ball: payload, score: scoreBrief, scorecard };
  }

  function advanceCycle(matchId) {
    db.prepare("UPDATE matches SET current_cycle = current_cycle + 1 WHERE id = ?").run(matchId);
    pruneOldCycles(matchId, 5);
    const updated = getMatch(matchId);
    hub.broadcast(matchId, {
      type: "match:cycle",
      matchId,
      cycle: updated.current_cycle,
      message: "New demo match started!",
    });
    return updated;
  }

  const simulator = new MatchSimulator({
    matchId: "demo",
    intervalMs: simIntervalMs,
    getMatch,
    getCycleBalls,
    onBall: (mId, ball) => recordBall(mId, ball),
    onCycleReset: (mId) => advanceCycle(mId),
  });

  if (startSimulator) {
    simulator.start();
  }

  hub.startHeartbeat();

  // ---- Upgrade HTTP -> Native WebSocket at /ws?matchId=<id>&since=<seq> ----
  server.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (url.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const matchId = url.searchParams.get("matchId") || "demo";
      if (!getMatch(matchId)) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const sinceParam = url.searchParams.get("since");
      const since = Math.max(0, Number.isFinite(Number(sinceParam)) ? Math.floor(Number(sinceParam)) : 0);

      wss.handleUpgrade(req, socket, head, (ws) => {
        hub.attach(ws, matchId, since, (mId, afterSeq) =>
          getBallsSince(mId, afterSeq, afterSeq === 0 ? 500 : 5000).map((row) =>
            serializeBall(row)
          )
        );
      });
    } catch {
      socket.destroy();
    }
  });

  // ---- Required Contract Endpoints ----

  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      ok: true,
      service: "Krikbuzz Live",
      aiProvider: "groq",
      aiConfigured: isAIConfigured(),
      groqConfigured: isAIConfigured(),
      emailVerificationConfigured: isVerificationReady(),
      realtime: hub.getStats(),
      simulator: simulator.getStatus(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // Signup (required) + /register alias
  const handleSignup = async (req, res) => {
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").toLowerCase().trim();
    const password = String(req.body?.password || "");
    if (!name || !isValidEmail(email) || password.length < 6) {
      return res.status(400).json({
        error: "Valid name, email, and password (at least 6 characters) are required.",
      });
    }

    const existing = db
      .prepare("SELECT id, email_verified FROM users WHERE email = ?")
      .get(email);
    if (existing) {
      return existing.email_verified
        ? res.status(409).json({ error: "An account with that email already exists." })
        : res.status(409).json({
            error: "This account is awaiting email verification. Request a new verification link.",
          });
    }
    if (!isVerificationReady()) {
      return res.status(503).json({
        error: "Email verification is not configured. Please try again later.",
      });
    }

    try {
      const hash = await bcrypt.hash(password, 10);
      const info = db
        .prepare(
          "INSERT INTO users(name, email, password_hash, role, email_verified) VALUES(?, ?, ?, 'fan', 0)"
        )
        .run(name.slice(0, 80), email, hash);

      const user = db
        .prepare("SELECT id, name, email, role FROM users WHERE id = ?")
        .get(info.lastInsertRowid);
      try {
        await sendVerificationLink(user);
      } catch (error) {
        console.error("[auth] Verification email delivery failed:", error.message);
        db.prepare("DELETE FROM users WHERE id = ? AND email_verified = 0").run(user.id);
        return res.status(502).json({
          error: "We could not send the verification email. Try resending it shortly.",
        });
      }
      return res.status(202).json({
        message: "Check your inbox for a verification link before signing in.",
      });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return res.status(409).json({ error: "An account with that email already exists." });
      }
      console.error("[auth] Signup failed:", error.message);
      return res.status(500).json({ error: "Could not create the account." });
    }
  };

  app.post("/api/auth/signup", handleSignup);
  app.post("/api/auth/register", handleSignup);

  app.post("/api/auth/resend-verification", async (req, res) => {
    const email = String(req.body?.email || "").toLowerCase().trim();
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: "A valid email address is required." });
    }
    if (!isVerificationReady()) {
      return res.status(503).json({
        error: "Email verification is not configured. Please try again later.",
      });
    }

    const user = db
      .prepare("SELECT id, name, email, role, email_verified FROM users WHERE email = ?")
      .get(email);
    const now = Date.now();
    const lastSentAt = verificationResendAt.get(email) || 0;
    if (
      user &&
      !user.email_verified &&
      user.role === "fan" &&
      now - lastSentAt >= 60_000
    ) {
      try {
        await sendVerificationLink(user);
      } catch (error) {
        console.error("[auth] Verification email resend failed:", error.message);
        return res.status(502).json({
          error: "We could not send the verification email. Please try again later.",
        });
      }
      verificationResendAt.set(email, now);
    }

    return res.status(202).json({
      message: "If an unverified account exists, a link will be sent when the resend cooldown allows it.",
    });
  });

  app.post("/api/auth/verify-email", (req, res) => {
    const token = String(req.body?.token || "").trim();
    if (token.length < 32 || token.length > 128) {
      return res.status(400).json({ error: "Verification link is invalid or expired." });
    }

    const tokenHash = createHash("sha256").update(token).digest("hex");
    const row = db
      .prepare(`
        SELECT * FROM users
        WHERE email_verification_token_hash = ?
          AND email_verified = 0
          AND email_verification_expires_at > ?
      `)
      .get(tokenHash, Date.now());
    if (!row) {
      return res.status(400).json({ error: "Verification link is invalid or expired." });
    }

    const updated = db
      .prepare(`
        UPDATE users
        SET email_verified = 1,
            email_verification_token_hash = NULL,
            email_verification_expires_at = NULL
        WHERE id = ? AND email_verified = 0 AND email_verification_token_hash = ?
      `)
      .run(row.id, tokenHash);
    if (updated.changes !== 1) {
      return res.status(400).json({ error: "Verification link is invalid or expired." });
    }

    const user = safeUser(row);
    return res.json({ token: signToken(user), user });
  });

  app.post("/api/auth/login", async (req, res) => {
    const email = String(req.body?.email || "").toLowerCase().trim();
    const password = String(req.body?.password || "");
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }
    const row = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    if (!row || !(await bcrypt.compare(password, row.password_hash))) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    if (!row.email_verified) {
      return res.status(403).json({ error: "Verify your email address before signing in." });
    }
    const user = safeUser(row);
    return res.json({ token: signToken(user), user });
  });

  app.get("/api/me", auth, (req, res) => {
    res.json({ user: req.user });
  });

  app.get("/api/matches", (_req, res) => {
    const rows = db.prepare("SELECT * FROM matches ORDER BY id = 'demo' DESC, created_at DESC").all();
    const enriched = rows.map((m) => {
      const cycleBalls = getCycleBalls(m.id, m.current_cycle);
      const summaries = getInningsSummaries(m.id, m.current_cycle);
      const sc = buildScorecard(m, cycleBalls, summaries);
      return {
        ...m,
        latestSeq: getLatestSeq(m.id),
        viewers: hub.getViewerCount(m.id),
        score: {
          innings: sc.currentInnings,
          battingTeam: sc.battingTeam,
          runs: sc.runs,
          wickets: sc.wickets,
          overs: sc.overs,
          runRate: sc.runRate,
          runRateDisplay: sc.runRateDisplay,
        },
        simulator: m.id === "demo" ? simulator.getStatus() : null,
      };
    });
    res.json(enriched);
  });

  app.get("/api/matches/:id/state", (req, res) => {
    const data = getMatchScorecard(req.params.id);
    if (!data) return res.status(404).json({ error: "Match not found." });

    const chatRows = db
      .prepare(
        "SELECT id, user_id, user_name, text, created_at FROM chat WHERE match_id = ? ORDER BY id DESC LIMIT 50"
      )
      .all(data.match.id)
      .reverse()
      .map((c) => ({ ...c, message: c.text }));

    res.json({
      match: data.match,
      ...data.scorecard,
      balls: data.cycleBalls.map((b) => serializeBall(b)),
      latestSeq: getLatestSeq(data.match.id),
      viewers: hub.getViewerCount(data.match.id),
      simulator: data.match.id === "demo" ? simulator.getStatus() : null,
      chat: chatRows,
      aiProvider: "groq",
      aiConfigured: isAIConfigured(),
      groqConfigured: isAIConfigured(),
    });
  });

  const handleGetBalls = (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const rawSince = req.query.since ?? req.query.after ?? 0;
    const since = Math.max(0, Number.isFinite(Number(rawSince)) ? Math.floor(Number(rawSince)) : 0);
    const rawLimit = req.query.limit;
    const limit = rawLimit !== undefined
      ? Math.max(1, Math.min(10000, Math.floor(Number(rawLimit) || 5000)))
      : 5000;
    const latestSeq = getLatestSeq(match.id);
    const balls = getBallsSince(match.id, since, limit).map((b) => serializeBall(b));
    const lastReturnedSeq = balls.length ? balls[balls.length - 1].seq : since;

    res.json({
      matchId: match.id,
      since,
      latestSeq,
      hasMore: lastReturnedSeq < latestSeq,
      balls,
    });
  };

  app.get("/api/matches/:id/balls", handleGetBalls);
  app.get("/api/matches/:id/sync", handleGetBalls);

  // Admin: record a manual delivery
  app.post("/api/matches/:id/balls", auth, admin, (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const body = req.body || {};
    const innings = Number(body.innings);
    const overNo = Number(body.over_no ?? body.over);
    const ballNo = Number(body.ball_no ?? body.ball);
    const runs = Number(body.runs);
    const extras = Number(body.extras ?? 0);

    if (
      !Number.isInteger(innings) ||
      innings < 1 ||
      innings > 2 ||
      !Number.isInteger(overNo) ||
      overNo < 1 ||
      !Number.isInteger(ballNo) ||
      ballNo < 1 ||
      ballNo > 15 ||
      !body.batter ||
      !body.bowler ||
      !Number.isInteger(runs) ||
      runs < 0 ||
      runs > 6 ||
      !Number.isInteger(extras) ||
      extras < 0 ||
      extras > 7
    ) {
      return res.status(400).json({
        error: "Invalid delivery. Provide innings (1-2), over, ball, batter, bowler, runs (0-6), extras (0-7).",
      });
    }

    try {
      const result = recordBall(match.id, {
        innings,
        over_no: overNo,
        ball_no: ballNo,
        batter: body.batter,
        bowler: body.bowler,
        runs,
        extras,
        extra_type: body.extra_type || "",
        wicket: Boolean(body.wicket),
        wicket_type: body.wicket_type || "out",
        dismissed_batter: body.dismissed_batter || body.batter,
      });
      return res.status(201).json({ ball: result.ball, score: result.score });
    } catch (err) {
      return res.status(409).json({ error: err.message || "Failed to record delivery." });
    }
  });

  // Admin only: trigger / control the live ball simulator
  app.post("/api/matches/:id/simulate", auth, admin, (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const action = String(req.body?.action || "step").toLowerCase();

    if (action === "start") {
      simulator.start();
      return res.json({ ok: true, action: "start", simulator: simulator.getStatus() });
    }
    if (action === "stop" || action === "pause") {
      simulator.stop();
      return res.json({ ok: true, action: "stop", simulator: simulator.getStatus() });
    }
    if (action === "reset") {
      const updated = advanceCycle(match.id);
      return res.json({ ok: true, action: "reset", cycle: updated.current_cycle, simulator: simulator.getStatus() });
    }

    // Default: emit one simulated delivery immediately (works for ANY match id)
    if (match.id === "demo") {
      const result = simulator.step();
      return res.json({
        ok: true,
        action: "step",
        ball: result?.ball || null,
        score: result?.score || null,
        simulator: simulator.getStatus(),
      });
    }

    // For non-demo matches, generate and record a ball via the same logic
    const cycleBalls = getCycleBalls(match.id, match.current_cycle);
    const result = recordBall(match.id, {
      innings: 1,
      over_no: Math.floor(cycleBalls.filter(isLegalBall).length / 6) + 1,
      ball_no: (cycleBalls.filter(isLegalBall).length % 6) + 1,
      batter: "Batter 1",
      bowler: "Bowler 1",
      runs: Math.floor(Math.random() * 5),
      extras: 0,
      extra_type: "",
      wicket: false,
    });
    return res.json({ ok: true, action: "step", ball: result.ball, score: result.score });
  });

  // Predictions (M4)
  app.post("/api/matches/:id/predictions", auth, (req, res) => {
    const data = getMatchScorecard(req.params.id);
    if (!data) return res.status(404).json({ error: "Match not found." });

    const { match, scorecard } = data;
    const rawInnings = req.body?.innings ?? scorecard.currentInnings;
    const rawOver = req.body?.over ?? req.body?.over_no;
    const innings = Number(rawInnings);
    const over = Number(rawOver);
    const bucket = String(req.body?.bucket || "").trim();

    if (!Number.isInteger(innings) || (innings !== 1 && innings !== 2)) {
      return res.status(400).json({ error: "innings must be 1 or 2." });
    }
    if (!Number.isInteger(over) || over < 1 || over > scorecard.oversPerInnings) {
      return res.status(400).json({
        error: `over must be an integer between 1 and ${scorecard.oversPerInnings}.`,
      });
    }
    if (!PREDICTION_BUCKETS.includes(bucket)) {
      return res.status(400).json({
        error: `Invalid bucket. Choose one of: ${PREDICTION_BUCKETS.join(", ")}.`,
      });
    }

    // Lock check: once an over has STARTED (at least one delivery bowled in that over), reject!
    if (innings < scorecard.currentInnings) {
      return res.status(409).json({ error: "Predictions for a completed innings are locked." });
    }
    const targetInn = innings === 1 ? scorecard.innings1 : scorecard.innings2;
    if (targetInn.startedOvers.includes(over)) {
      return res.status(409).json({
        error: `Over ${over} (innings ${innings}) has already started. Predictions are locked.`,
      });
    }

    try {
      const info = db
        .prepare(
          "INSERT INTO predictions(match_id, cycle, user_id, innings, over_no, bucket) VALUES(?, ?, ?, ?, ?, ?)"
        )
        .run(match.id, match.current_cycle, req.user.id, innings, over, bucket);

      return res.status(201).json({
        ok: true,
        prediction: {
          id: Number(info.lastInsertRowid),
          matchId: match.id,
          cycle: match.current_cycle,
          innings,
          over,
          bucket,
          scored: false,
          points: 0,
        },
      });
    } catch {
      return res.status(409).json({
        error: `You have already submitted a prediction for innings ${innings}, over ${over}.`,
      });
    }
  });

  app.get("/api/matches/:id/predictions/me", auth, (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const rows = db
      .prepare(
        "SELECT id, cycle, innings, over_no AS over, bucket, actual_runs, actual_bucket, points, scored, created_at FROM predictions WHERE match_id = ? AND cycle = ? AND user_id = ? ORDER BY innings ASC, over_no ASC"
      )
      .all(match.id, match.current_cycle, req.user.id);
    res.json({ predictions: rows });
  });

  app.get("/api/matches/:id/leaderboard", (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const rows = db
      .prepare(`
        SELECT
          u.id AS userId,
          u.name,
          COALESCE(SUM(p.points), 0) AS points,
          COUNT(CASE WHEN p.scored = 1 AND p.points = 10 THEN 1 END) AS exactHits,
          COUNT(CASE WHEN p.scored = 1 AND p.points = 3 THEN 1 END) AS closeHits,
          COUNT(CASE WHEN p.scored = 1 THEN 1 END) AS scoredPredictions,
          COUNT(p.id) AS totalPredictions
        FROM predictions p
        JOIN users u ON u.id = p.user_id
        WHERE p.match_id = ?
        GROUP BY u.id
        ORDER BY points DESC, exactHits DESC, closeHits DESC, u.name ASC
        LIMIT 50
      `)
      .all(match.id)
      .map((row, index) => ({
        rank: index + 1,
        ...row,
        correct: row.exactHits,
      }));

    res.json(rows);
  });

  // Admin manual over scoring (also auto-runs when 6th legal ball lands)
  app.post("/api/admin/matches/:id/score-predictions", auth, admin, (req, res) => {
    const data = getMatchScorecard(req.params.id);
    if (!data) return res.status(404).json({ error: "Match not found." });
    const innings = Number(req.body?.innings ?? data.scorecard.currentInnings);
    const over = Number(req.body?.over ?? req.body?.over_no);
    if (!Number.isInteger(over) || over < 1) {
      return res.status(400).json({ error: "Provide a valid over number." });
    }
    const result = scoreOverTx(data.match.id, data.match.current_cycle, innings, over);
    if (!result.actualBucket) {
      return res.status(400).json({ error: "No recorded balls for that over yet." });
    }
    if (result.updated > 0) {
      hub.broadcast(data.match.id, {
        type: "prediction:scored",
        matchId: data.match.id,
        cycle: data.match.current_cycle,
        innings,
        over,
        actualRuns: result.actualRuns,
        actualBucket: result.actualBucket,
        updated: result.updated,
      });
    }
    return res.json(result);
  });

  // Fan chat (M5): rate limit 5 msg / 10 sec + AI moderation HTTP 422
  app.get("/api/matches/:id/chat", (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const messages = db
      .prepare(
        "SELECT id, user_id, user_name, text, created_at FROM chat WHERE match_id = ? ORDER BY id DESC LIMIT 50"
      )
      .all(match.id)
      .reverse()
      .map((c) => ({ ...c, message: c.text }));

    res.json({ messages });
  });

  app.post("/api/matches/:id/chat", auth, async (req, res) => {
    const match = getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: "Match not found." });

    const text = String(req.body?.text ?? req.body?.message ?? "").trim();
    if (!text || text.length > 300) {
      return res.status(400).json({ error: "Message text must be between 1 and 300 characters." });
    }

    // Rate limit: 5 messages per 10 seconds per user per match
    const rateKey = `${req.user.id}:${match.id}`;
    const now = Date.now();
    const timestamps = (rateBuckets.get(rateKey) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (timestamps.length >= RATE_LIMIT_MAX_MSGS) {
      res.setHeader("Retry-After", "10");
      return res.status(429).json({
        error: "Rate limit exceeded. Maximum 5 messages per 10 seconds.",
      });
    }

    // AI moderation (blocks abuse with HTTP 422)
    const mod = await moderateMessage(text);
    if (mod.flagged) {
      return res.status(422).json({
        error: mod.reason || "Message blocked by AI moderation.",
        flagged: true,
        categories: mod.categories,
        source: mod.source,
      });
    }

    // Record timestamp only for accepted messages
    timestamps.push(now);
    rateBuckets.set(rateKey, timestamps);

    const info = db
      .prepare("INSERT INTO chat(match_id, user_id, user_name, text) VALUES(?, ?, ?, ?)")
      .run(match.id, req.user.id, req.user.name, text);

    const item = db
      .prepare("SELECT id, user_id, user_name, text, created_at FROM chat WHERE id = ?")
      .get(info.lastInsertRowid);

    const payload = {
      type: "chat",
      matchId: match.id,
      id: item.id,
      userId: item.user_id,
      user_name: item.user_name,
      text: item.text,
      message: item.text,
      created_at: item.created_at,
    };

    hub.broadcast(match.id, payload);
    return res.status(201).json(payload);
  });

  // Grounded AI Q&A (M6b)
  app.post("/api/matches/:id/ask", auth, async (req, res) => {
    const data = getMatchScorecard(req.params.id);
    if (!data) return res.status(404).json({ error: "Match not found." });

    const question = String(req.body?.question || "").trim();
    if (!question || question.length > 500) {
      return res.status(400).json({ error: "Please provide a question (1–500 characters)." });
    }

    try {
      const answer = await askMatch(question, data.scorecard);
      return res.json({
        answer,
        grounded: true,
        provider: "groq",
        source: isAIConfigured() ? "groq+guard" : "grounded-fallback",
      });
    } catch {
      return res.status(503).json({ error: "AI assistant is temporarily unavailable." });
    }
  });

  // Serve built frontend when dist/ exists (works cross-platform on Windows & Linux)
  const distPath = path.resolve(__dirname, "../dist");
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/") || req.path === "/ws") {
        return res.status(404).json({ error: "Not found" });
      }
      return res.sendFile(path.join(distPath, "index.html"));
    });
  }

  return {
    app,
    server,
    wss,
    hub,
    simulator,
    recordBall,
    async shutdown() {
      simulator.stop();
      await hub.close();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Start standalone when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 4000);
  const instance = createKrikbuzzServer();
  instance.server.listen(port, () => {
    console.log(`[krikbuzz] Server listening on http://localhost:${port}`);
    console.log(`[krikbuzz] WebSocket endpoint ready at ws://localhost:${port}/ws?matchId=demo&since=0`);
    console.log(`[krikbuzz] Groq AI mode: ${isAIConfigured() ? `enabled (${getModel()})` : "grounded fallback (set GROQ_API_KEY in .env)"}`);
  });

  const stop = async () => {
    console.log("\n[krikbuzz] Shutting down...");
    await instance.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
