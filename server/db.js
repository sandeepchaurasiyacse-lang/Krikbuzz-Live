import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";

const configuredPath = process.env.DB_PATH || path.resolve("data", "krikbuzz.sqlite");
fs.mkdirSync(path.dirname(configuredPath), { recursive: true });

export const db = new Database(configuredPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");

function hasLegacySchema() {
  const cols = db.prepare("PRAGMA table_info(matches)").all();
  if (!cols.length) return false;
  const idCol = cols.find((c) => c.name === "id");
  const hasCycle = cols.some((c) => c.name === "current_cycle");
  return (idCol && idCol.type.toUpperCase() === "INTEGER") || !hasCycle;
}

if (hasLegacySchema()) {
  db.exec(`
    DROP TABLE IF EXISTS predictions;
    DROP TABLE IF EXISTS chat;
    DROP TABLE IF EXISTS balls;
    DROP TABLE IF EXISTS innings_summaries;
    DROP TABLE IF EXISTS matches;
  `);
}

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK(role IN ('fan', 'admin')),
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK(email_verified IN (0, 1)),
  email_verification_token_hash TEXT,
  email_verification_expires_at INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'LIVE',
  venue TEXT DEFAULT '',
  overs_per_innings INTEGER NOT NULL DEFAULT 5,
  current_cycle INTEGER NOT NULL DEFAULT 1,
  sim_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS balls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  cycle INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  innings INTEGER NOT NULL CHECK(innings IN (1, 2)),
  over_no INTEGER NOT NULL,
  ball_no INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  extras INTEGER NOT NULL DEFAULT 0,
  extra_type TEXT DEFAULT '',
  wicket INTEGER NOT NULL DEFAULT 0,
  wicket_type TEXT DEFAULT '',
  dismissed_batter TEXT DEFAULT '',
  commentary TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(match_id, seq),
  FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_inn ON balls(match_id, cycle, innings, seq);

CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_match_id ON chat(match_id, id DESC);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  cycle INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL,
  innings INTEGER NOT NULL CHECK(innings IN (1, 2)),
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
  actual_runs INTEGER,
  actual_bucket TEXT,
  points INTEGER NOT NULL DEFAULT 0,
  scored INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(match_id, cycle, user_id, innings, over_no),
  FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pred_match_lookup ON predictions(match_id, cycle, innings, over_no);

CREATE TABLE IF NOT EXISTS innings_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  cycle INTEGER NOT NULL DEFAULT 1,
  innings INTEGER NOT NULL CHECK(innings IN (1, 2)),
  summary TEXT NOT NULL,
  highlights_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'grounded',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(match_id, cycle, innings),
  FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
);
`);

const userColumns = new Set(db.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
if (!userColumns.has("email_verified")) {
  db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0 CHECK(email_verified IN (0, 1))");
}
if (!userColumns.has("email_verification_token_hash")) {
  db.exec("ALTER TABLE users ADD COLUMN email_verification_token_hash TEXT");
}
if (!userColumns.has("email_verification_expires_at")) {
  db.exec("ALTER TABLE users ADD COLUMN email_verification_expires_at INTEGER");
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_users_email_verification_token
  ON users(email_verification_token_hash);
`);
db.prepare("UPDATE users SET email_verified = 1 WHERE role = 'admin'").run();

// Ensure the always-live demo match exists with id = 'demo'
if (!db.prepare("SELECT id FROM matches WHERE id = ?").get("demo")) {
  db.prepare(
    "INSERT INTO matches(id, title, team_a, team_b, status, venue, overs_per_innings, current_cycle, sim_enabled) VALUES(?, ?, ?, ?, ?, ?, ?, 1, 1)"
  ).run(
    "demo",
    "India vs Australia • Live T20",
    "India",
    "Australia",
    "LIVE",
    "Wankhede Stadium, Mumbai",
    5
  );
}

if (process.env.NODE_ENV === "production") {
  db.prepare("UPDATE users SET role = 'fan' WHERE email = ? AND role = 'admin'")
    .run("admin@krikbuzz.local");

  const adminEmail = String(process.env.BOOTSTRAP_ADMIN_EMAIL || "").trim().toLowerCase();
  const adminPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";

  if (Boolean(adminEmail) !== Boolean(adminPassword)) {
    throw new Error("Set both BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD to bootstrap an admin.");
  }
  if (adminPassword && adminPassword.length < 12) {
    throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters.");
  }
  if (adminEmail && adminPassword) {
    const existing = db.prepare("SELECT role FROM users WHERE email = ?").get(adminEmail);
    if (existing && existing.role !== "admin") {
      throw new Error("BOOTSTRAP_ADMIN_EMAIL already belongs to a non-admin account.");
    }
    if (!existing) {
      db.prepare(
        "INSERT INTO users(name, email, password_hash, role, email_verified) VALUES(?, ?, ?, 'admin', 1)"
      ).run("Match Admin", adminEmail, bcrypt.hashSync(adminPassword, 10));
    }
  }
} else {
  const adminEmail = "admin@krikbuzz.local";
  if (!db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail)) {
    db.prepare(
      "INSERT INTO users(name, email, password_hash, role, email_verified) VALUES(?, ?, ?, 'admin', 1)"
    ).run("Match Admin", adminEmail, bcrypt.hashSync("Admin123!", 10));
  }

  const fanEmail = "fan@krikbuzz.local";
  if (!db.prepare("SELECT id FROM users WHERE email = ?").get(fanEmail)) {
    db.prepare(
      "INSERT INTO users(name, email, password_hash, role, email_verified) VALUES(?, ?, ?, 'fan', 1)"
    ).run("Demo Fan", fanEmail, bcrypt.hashSync("Fan12345!", 10));
  }
  db.prepare(`
    UPDATE users
    SET email_verified = 1,
        email_verification_token_hash = NULL,
        email_verification_expires_at = NULL
    WHERE email IN (?, ?)
  `).run(adminEmail, fanEmail);
}

export function getMatch(matchId) {
  return db.prepare("SELECT * FROM matches WHERE id = ?").get(String(matchId));
}

export function getLatestSeq(matchId) {
  return db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM balls WHERE match_id = ?").get(String(matchId)).n;
}

export function getCycleBalls(matchId, cycle) {
  return db
    .prepare("SELECT * FROM balls WHERE match_id = ? AND cycle = ? ORDER BY seq ASC")
    .all(String(matchId), Number(cycle));
}

export function getBallsSince(matchId, sinceSeq = 0, limit = 5000) {
  const mId = String(matchId);
  const since = Math.max(0, Number(sinceSeq) || 0);
  const safeLimit = Math.max(1, Math.min(10000, Number(limit) || 5000));

  // Fresh client (since=0) gets the most recent window in ascending order so it never
  // stalls on stale historical cycles after hours of continuous demo looping.
  if (since === 0) {
    return db
      .prepare(
        "SELECT * FROM (SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
      )
      .all(mId, safeLimit);
  }

  // Reconnecting client (since>0) gets every missed delivery strictly after `since`, in order.
  return db
    .prepare("SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
    .all(mId, since, safeLimit);
}

export function pruneOldCycles(matchId, keepCycles = 5) {
  const mId = String(matchId);
  const match = getMatch(mId);
  if (!match) return 0;
  const minCycleToKeep = Number(match.current_cycle) - Math.max(1, Number(keepCycles) || 5) + 1;
  if (minCycleToKeep <= 1) return 0;
  // Keeps the most recent `keepCycles` full cycles so MAX(seq) remains strictly intact.
  const delBalls = db
    .prepare("DELETE FROM balls WHERE match_id = ? AND cycle < ?")
    .run(mId, minCycleToKeep);
  db.prepare("DELETE FROM innings_summaries WHERE match_id = ? AND cycle < ?").run(
    mId,
    minCycleToKeep
  );
  return delBalls.changes;
}

export function getInningsSummaries(matchId, cycle) {
  return db
    .prepare("SELECT * FROM innings_summaries WHERE match_id = ? AND cycle = ? ORDER BY innings ASC")
    .all(String(matchId), Number(cycle));
}
