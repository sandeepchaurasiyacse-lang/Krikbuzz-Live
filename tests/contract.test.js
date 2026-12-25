import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { isEmailVerificationConfigured, sendVerificationEmail } from "../server/email.js";

// Isolate contract tests with a fresh temporary SQLite DB and disabled auto-interval
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "krikbuzz-test-"));
process.env.DB_PATH = path.join(tmpDir, "test.sqlite");
process.env.NODE_ENV = "test";
process.env.DISABLE_SIMULATOR = "1";
process.env.JWT_SECRET = "contract-test-secret-123456";
delete process.env.OPENAI_API_KEY;
delete process.env.REDIS_URL;

const { createKrikbuzzServer } = await import("../server/index.js");
const { db } = await import("../server/db.js");
// Ensure contract tests stay deterministic and never hit external APIs
process.env.GROQ_API_KEY = "";

let instance;
let baseUrl;
let wsBaseUrl;
let fanToken;
let fan2Token;
let adminToken;
let emailVerificationReady = true;
let failVerificationEmail = false;
const verificationEmails = [];

test("Brevo email delivery uses the HTTPS API and requires a verified sender configuration", async () => {
  const savedEnv = {
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME,
    APP_ORIGIN: process.env.APP_ORIGIN,
  };
  process.env.EMAIL_PROVIDER = "brevo";
  process.env.BREVO_API_KEY = "test-brevo-key";
  process.env.EMAIL_FROM = "verified@example.com";
  process.env.EMAIL_FROM_NAME = "Krikbuzz Tests";
  process.env.APP_ORIGIN = "https://krikbuzz.example";

  try {
    process.env.BREVO_API_KEY = "";
    assert.equal(isEmailVerificationConfigured(), false);
    process.env.BREVO_API_KEY = "test-brevo-key";
    assert.equal(isEmailVerificationConfigured(), true);
    let requestUrl;
    let requestOptions;
    await sendVerificationEmail(
      { to: "fan@example.com", verificationUrl: "https://krikbuzz.example/?verifyEmail=test" },
      async (url, options) => {
        requestUrl = url;
        requestOptions = options;
        return { ok: true, status: 201, text: async () => "" };
      }
    );
    assert.equal(requestUrl, "https://api.brevo.com/v3/smtp/email");
    assert.equal(requestOptions.method, "POST");
    assert.equal(requestOptions.headers["api-key"], "test-brevo-key");
    assert.deepEqual(JSON.parse(requestOptions.body).to, [{ email: "fan@example.com" }]);
    assert.equal(
      JSON.parse(requestOptions.body).sender.email,
      "verified@example.com"
    );

    await assert.rejects(
      sendVerificationEmail(
        { to: "fan@example.com", verificationUrl: "https://krikbuzz.example/?verifyEmail=test" },
        async () => ({ ok: false, status: 401, text: async () => "unauthorized" })
      ),
      /Brevo email API request failed \(401\)/
    );
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

async function jsonReq(pathname, { token, method = "GET", body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function openWs(qs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBaseUrl}/ws?${qs}`);
    const messages = [];
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });
}

test.before(async () => {
  instance = createKrikbuzzServer({
    startSimulator: false,
    emailVerificationConfigured: () => emailVerificationReady,
    sendVerificationEmail: async (message) => {
      if (failVerificationEmail) throw new Error("test SMTP failure");
      verificationEmails.push(message);
    },
  });
  await new Promise((resolve) => instance.server.listen(0, "127.0.0.1", resolve));
  const addr = instance.server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await instance.shutdown();
  try {
    db.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Windows WAL handle may linger briefly on temp cleanup
  }
});

test("production startup requires an explicitly configured admin and never seeds demo accounts", () => {
  const moduleUrl = new URL("../server/db.js", import.meta.url).href;
  const script = `
    import { db } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(db.prepare("SELECT email, role, email_verified FROM users ORDER BY email").all()));
    db.close();
  `;
  const productionDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "krikbuzz-production-test-"));
  const runStartup = (name, extraEnv = {}) => {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        DB_PATH: path.join(productionDbDir, `${name}.sqlite`),
        ...extraEnv,
      },
    });
    return JSON.parse(output.trim());
  };

  try {
    assert.deepEqual(runStartup("empty"), []);
    assert.deepEqual(
      runStartup("bootstrapped", {
        BOOTSTRAP_ADMIN_EMAIL: "owner@example.com",
        BOOTSTRAP_ADMIN_PASSWORD: "a-unique-production-password",
      }),
      [{ email: "owner@example.com", role: "admin", email_verified: 1 }]
    );
  } finally {
    fs.rmSync(productionDbDir, { recursive: true, force: true });
  }
});

test("GET /api/health returns { status: 'ok' }", async () => {
  const res = await jsonReq("/api/health");
  assert.equal(res.status, 200);
  assert.equal(res.data.status, "ok");
});

test("M1 Auth: signup, login, duplicate 409, and server-side role enforcement", async () => {
  emailVerificationReady = false;
  const unavailableEmail = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "No Sender", email: "pending@example.com", password: "password123" },
  });
  assert.equal(unavailableEmail.status, 503);
  assert.equal(
    db.prepare("SELECT id FROM users WHERE email = ?").get("pending@example.com"),
    undefined
  );
  emailVerificationReady = true;

  const malformedEmail = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Bad Email", email: "not-an-email", password: "password123" },
  });
  assert.equal(malformedEmail.status, 400);

  failVerificationEmail = true;
  const failedDelivery = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Retry Fan", email: "retry@example.com", password: "password123" },
  });
  failVerificationEmail = false;
  assert.equal(failedDelivery.status, 502);
  assert.equal(db.prepare("SELECT id FROM users WHERE email = ?").get("retry@example.com"), undefined);

  const retrySignup = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Retry Fan", email: "retry@example.com", password: "password123" },
  });
  assert.equal(retrySignup.status, 202);
  const retryVerification = verificationEmails.find((message) => message.to === "retry@example.com");
  assert.ok(retryVerification);
  const retryVerified = await jsonReq("/api/auth/verify-email", {
    method: "POST",
    body: {
      token: new URL(retryVerification.verificationUrl).searchParams.get("verifyEmail"),
    },
  });
  assert.equal(retryVerified.status, 200);

  const signup = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Test Fan", email: "alice@example.com", password: "password123", role: "admin" },
  });
  assert.equal(signup.status, 202);
  assert.equal(signup.data.token, undefined);
  assert.equal(
    db.prepare("SELECT email_verified FROM users WHERE email = ?").get("alice@example.com")
      .email_verified,
    0
  );

  failVerificationEmail = true;
  const failedResend = await jsonReq("/api/auth/resend-verification", {
    method: "POST",
    body: { email: "alice@example.com" },
  });
  failVerificationEmail = false;
  assert.equal(failedResend.status, 502);
  const retriedResend = await jsonReq("/api/auth/resend-verification", {
    method: "POST",
    body: { email: "alice@example.com" },
  });
  assert.equal(retriedResend.status, 202);

  const preVerificationLogin = await jsonReq("/api/auth/login", {
    method: "POST",
    body: { email: "alice@example.com", password: "password123" },
  });
  assert.equal(preVerificationLogin.status, 403);

  const resend = await jsonReq("/api/auth/resend-verification", {
    method: "POST",
    body: { email: "alice@example.com" },
  });
  assert.equal(resend.status, 202);
  const aliceEmails = verificationEmails.filter((message) => message.to === "alice@example.com");
  assert.equal(aliceEmails.length, 2);
  const aliceVerificationToken = new URL(
    aliceEmails[aliceEmails.length - 1].verificationUrl
  ).searchParams.get("verifyEmail");
  const supersededVerification = await jsonReq("/api/auth/verify-email", {
    method: "POST",
    body: {
      token: new URL(aliceEmails[0].verificationUrl).searchParams.get("verifyEmail"),
    },
  });
  assert.equal(supersededVerification.status, 400);
  const verifiedSignup = await jsonReq("/api/auth/verify-email", {
    method: "POST",
    body: { token: aliceVerificationToken },
  });
  assert.equal(verifiedSignup.status, 200);
  assert.ok(verifiedSignup.data.token);
  assert.equal(verifiedSignup.data.user.role, "fan"); // Never honor client-supplied admin role
  const fanLogin = await jsonReq("/api/auth/login", {
    method: "POST",
    body: { email: "alice@example.com", password: "password123" },
  });
  assert.equal(fanLogin.status, 200);
  fanToken = fanLogin.data.token;

  db.prepare("UPDATE users SET email_verified = 0 WHERE email = ?").run("alice@example.com");
  const oldSession = await jsonReq("/api/me", { token: fanToken });
  assert.equal(oldSession.status, 403);
  db.prepare("UPDATE users SET email_verified = 1 WHERE email = ?").run("alice@example.com");

  const dup = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Dup Fan", email: "alice@example.com", password: "password123" },
  });
  assert.equal(dup.status, 409);

  const fan2 = await jsonReq("/api/auth/signup", {
    method: "POST",
    body: { name: "Bob Fan", email: "bob@example.com", password: "password123" },
  });
  assert.equal(fan2.status, 202);
  const bobEmail = verificationEmails.find((message) => message.to === "bob@example.com");
  assert.ok(bobEmail);
  const bobVerification = await jsonReq("/api/auth/verify-email", {
    method: "POST",
    body: {
      token: new URL(bobEmail.verificationUrl).searchParams.get("verifyEmail"),
    },
  });
  assert.equal(bobVerification.status, 200);
  fan2Token = bobVerification.data.token;

  const reusedVerification = await jsonReq("/api/auth/verify-email", {
    method: "POST",
    body: { token: aliceVerificationToken },
  });
  assert.equal(reusedVerification.status, 400);

  const login = await jsonReq("/api/auth/login", {
    method: "POST",
    body: { email: "admin@krikbuzz.local", password: "Admin123!" },
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.role, "admin");
  adminToken = login.data.token;

  // Unauthenticated cannot simulate
  const unauthSim = await jsonReq("/api/matches/demo/simulate", { method: "POST" });
  assert.equal(unauthSim.status, 401);

  // Fan cannot simulate (403)
  const fanSim = await jsonReq("/api/matches/demo/simulate", {
    method: "POST",
    token: fanToken,
  });
  assert.equal(fanSim.status, 403);
});

test("M2 & M4: predictions accept 0-5/6-10/11+, reject duplicates, lock on over start, auto-score 10/3/0", async () => {
  // Invalid bucket rejected
  const badBucket = await jsonReq("/api/matches/demo/predictions", {
    method: "POST",
    token: fanToken,
    body: { innings: 1, over: 1, bucket: "11-15" },
  });
  assert.equal(badBucket.status, 400);

  // Valid predictions before over 1 starts
  const p1 = await jsonReq("/api/matches/demo/predictions", {
    method: "POST",
    token: fanToken,
    body: { innings: 1, over: 1, bucket: "6-10" },
  });
  assert.equal(p1.status, 201);

  const p2 = await jsonReq("/api/matches/demo/predictions", {
    method: "POST",
    token: fan2Token,
    body: { innings: 1, over: 1, bucket: "0-5" },
  });
  assert.equal(p2.status, 201);

  // Duplicate rejected (409)
  const pDup = await jsonReq("/api/matches/demo/predictions", {
    method: "POST",
    token: fanToken,
    body: { innings: 1, over: 1, bucket: "11+" },
  });
  assert.equal(pDup.status, 409);

  // Bowl 1st ball of over 1 (4 runs) -> locks over 1 immediately!
  const b1 = await jsonReq("/api/matches/demo/balls", {
    method: "POST",
    token: adminToken,
    body: { innings: 1, over_no: 1, ball_no: 1, batter: "Rohit", bowler: "Starc", runs: 4 },
  });
  assert.equal(b1.status, 201);
  assert.equal(b1.data.ball.seq, 1);

  // Prediction for over 1 must now be locked (409)
  const locked = await jsonReq("/api/matches/demo/predictions", {
    method: "POST",
    token: adminToken,
    body: { innings: 1, over: 1, bucket: "6-10" },
  });
  assert.equal(locked.status, 409);

  // Complete over 1 with total = 8 runs (bucket "6-10")
  const deliveries = [
    { ball_no: 2, runs: 1 },
    { ball_no: 3, runs: 0 },
    { ball_no: 4, runs: 2 },
    { ball_no: 5, runs: 1 },
    { ball_no: 6, runs: 0 },
  ];
  for (const d of deliveries) {
    const res = await jsonReq("/api/matches/demo/balls", {
      method: "POST",
      token: adminToken,
      body: { innings: 1, over_no: 1, ball_no: d.ball_no, batter: "Rohit", bowler: "Starc", runs: d.runs },
    });
    assert.equal(res.status, 201);
  }

  // Leaderboard must be auto-scored: Alice exact (10 pts), Bob adjacent (3 pts)
  const lb = await jsonReq("/api/matches/demo/leaderboard");
  assert.equal(lb.status, 200);
  const alice = lb.data.find((r) => r.name === "Test Fan");
  const bob = lb.data.find((r) => r.name === "Bob Fan");
  assert.equal(alice.points, 10);
  assert.equal(bob.points, 3);
});

test("GET /api/matches & /balls?since=<seq> contract", async () => {
  const matches = await jsonReq("/api/matches");
  assert.equal(matches.status, 200);
  assert.ok(matches.data.some((m) => m.id === "demo"));

  const since2 = await jsonReq("/api/matches/demo/balls?since=2");
  assert.equal(since2.status, 200);
  assert.ok(Array.isArray(since2.data.balls));
  assert.equal(since2.data.hasMore, false);
  assert.deepEqual(
    since2.data.balls.map((b) => b.seq),
    [3, 4, 5, 6]
  );

  // Pagination & hasMore flag
  const paged = await jsonReq("/api/matches/demo/balls?since=0&limit=2");
  assert.equal(paged.status, 200);
  assert.equal(paged.data.balls.length, 2);
  assert.deepEqual(
    paged.data.balls.map((b) => b.seq),
    [5, 6] // since=0 returns latest window in ascending order
  );
});

test("M3: WebSocket /ws reconnect replay delivers missed balls in order before live ones", async () => {
  const { ws, messages } = await openWs("matchId=demo&since=2");
  await new Promise((r) => setTimeout(r, 80));

  const replayed = messages.filter((m) => m.type === "ball").map((m) => m.seq);
  assert.deepEqual(replayed, [3, 4, 5, 6]);

  // Now simulate a live ball as admin and verify live delivery arrives with seq 7
  const sim = await jsonReq("/api/matches/demo/simulate", {
    method: "POST",
    token: adminToken,
  });
  assert.equal(sim.status, 200);
  assert.equal(sim.data.ball.seq, 7);

  await new Promise((r) => setTimeout(r, 80));
  const afterLive = messages.filter((m) => m.type === "ball").map((m) => m.seq);
  assert.deepEqual(afterLive, [3, 4, 5, 6, 7]);
  ws.close();
});

test("M3 Load Test: 50 concurrent WebSocket clients receive simulated ball within 1 second", async () => {
  const clients = await Promise.all(
    Array.from({ length: 50 }, () => openWs("matchId=demo&since=7"))
  );

  const start = Date.now();
  const received = new Set();

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Only ${received.size}/50 clients received the ball within 1000ms`)),
      1000
    );

    clients.forEach(({ ws }, idx) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "ball" && msg.seq === 8) {
          received.add(idx);
          if (received.size === 50) {
            clearTimeout(timeout);
            resolve();
          }
        }
      });
    });

    jsonReq("/api/matches/demo/simulate", {
      method: "POST",
      token: adminToken,
    }).catch(reject);
  });

  const elapsed = Date.now() - start;
  assert.equal(received.size, 50);
  assert.ok(elapsed < 1000, `Expected < 1000ms fan-out, got ${elapsed}ms`);
  clients.forEach(({ ws }) => ws.close());
});

test("M5 Fan chat: accepts { text }, blocks abuse with 422, enforces 5 msg / 10s rate limit (429)", async () => {
  // Abuse blocked with HTTP 422
  const abusive = await jsonReq("/api/matches/demo/chat", {
    method: "POST",
    token: fanToken,
    body: { text: "kill yourself you idiot" },
  });
  assert.equal(abusive.status, 422);

  // Send 5 clean messages -> all 201
  for (let i = 1; i <= 5; i++) {
    const ok = await jsonReq("/api/matches/demo/chat", {
      method: "POST",
      token: fanToken,
      body: { text: `Great shot #${i}!` },
    });
    assert.equal(ok.status, 201);
  }

  // 6th message within 10 seconds -> HTTP 429
  const limited = await jsonReq("/api/matches/demo/chat", {
    method: "POST",
    token: fanToken,
    body: { text: "Message 6 too fast!" },
  });
  assert.equal(limited.status, 429);
});

test("M6 Ask the match: returns grounded answer and refuses unanswerable questions", async () => {
  const scorer = await jsonReq("/api/matches/demo/ask", {
    method: "POST",
    token: fanToken,
    body: { question: "Who is the top scorer?" },
  });
  assert.equal(scorer.status, 200);
  assert.equal(typeof scorer.data.answer, "string");
  assert.match(scorer.data.answer, /Rohit/);

  const refuse = await jsonReq("/api/matches/demo/ask", {
    method: "POST",
    token: fanToken,
    body: { question: "What is the stadium weather tomorrow?" },
  });
  assert.equal(refuse.status, 200);
  assert.match(refuse.data.answer, /cannot answer/i);
});
