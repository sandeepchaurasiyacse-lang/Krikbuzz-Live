import OpenAI from "openai";

const GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
const GROQ_DEFAULT_MODEL = "llama-3.1-8b-instant";

let client;
let cachedKey = "";
let cachedBaseUrl = "";

export function getAIProvider() {
  return "groq";
}

export function isAIConfigured() {
  return Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim().length > 0);
}

// Alias kept for clarity across health endpoints and logs
export const isGroqConfigured = isAIConfigured;

function getClient() {
  const key = (process.env.GROQ_API_KEY || "").trim();
  const baseURL = (process.env.GROQ_BASE_URL || GROQ_DEFAULT_BASE_URL).trim();
  if (!key) return null;
  if (!client || cachedKey !== key || cachedBaseUrl !== baseURL) {
    cachedKey = key;
    cachedBaseUrl = baseURL;
    // Groq exposes an OpenAI-compatible REST API
    client = new OpenAI({ apiKey: key, baseURL, timeout: 8000, maxRetries: 1 });
  }
  return client;
}

export function getModel() {
  return (process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL).trim();
}

// Fast deterministic abuse filter (runs immediately, works with or without Groq)
const ABUSE_PATTERNS = [
  /\b(kill yourself|kys|go die|i will kill you|murder you|shoot you|rape)\b/i,
  /\b(n[i1!|]gg[ae3]r|f[a@]gg?[o0]t|c[u*]nt|b[i1]tch|assh[o0]le|bastard|wh[o0]re|slut|retard)\b/i,
  /\b(ch[u*]tiya|madarch[o0]d|bhench[o0]d|bhosd[i1]ke|gaandu|harami|randi|laude|mc\s*bc)\b/i,
  /\b(fuck\s*(you|off|this|him|her|them)|motherf[u*]cker|dumbass|piece of shit|stupid idiot)\b/i,
  /\b(match\s*fixer|fix\s*the\s*match|scam\s*link|free\s*crypto|click\s*here\s*to\s*win)\b/i,
];

function normalizeForModeration(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4]/g, "a")
    .replace(/[$5]/g, "s")
    .replace(/(.)\1{2,}/g, "$1$1");
}

export async function moderateMessage(text) {
  const raw = String(text || "").trim();
  const normalized = normalizeForModeration(raw);

  // Layer 1: fast deterministic rule filter
  for (const pattern of ABUSE_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      return {
        flagged: true,
        source: "rules",
        categories: ["harassment/abuse"],
        reason: "Message blocked by moderation: abusive or harmful language is not allowed.",
      };
    }
  }

  // Layer 2: Groq LLM safety classifier (Groq does not offer a separate /moderations endpoint)
  const ai = getClient();
  if (!ai) {
    return { flagged: false, source: "rules", categories: [] };
  }

  try {
    const response = await ai.chat.completions.create({
      model: getModel(),
      messages: [
        {
          role: "system",
          content:
            "You are a strict chat safety moderator for a live cricket fan chat. " +
            "Classify the user message and return ONLY valid JSON: " +
            "{\"flagged\": boolean, \"categories\": string[], \"reason\": string}. " +
            "Flag ONLY genuine abuse: hate speech, slurs, harassment, threats, violence, self-harm, explicit sexual abuse, doxxing, or spam/scam links. " +
            "Allow normal passionate cricket banter such as \"terrible shot\", \"Starc is destroying them\", or \"Bumrah is lethal\".",
        },
        { role: "user", content: raw },
      ],
      response_format: { type: "json_object" },
      max_tokens: 90,
      temperature: 0,
    });

    const parsed = JSON.parse(response.choices[0]?.message?.content || "{}");
    if (parsed.flagged === true) {
      const categories = Array.isArray(parsed.categories)
        ? parsed.categories.map((c) => String(c).trim()).filter(Boolean)
        : ["policy-violation"];
      return {
        flagged: true,
        source: "groq",
        categories,
        reason: String(parsed.reason || "Message blocked by AI moderation.").trim(),
      };
    }
    return { flagged: false, source: "groq", categories: [] };
  } catch (err) {
    console.warn("[ai:moderation] Groq moderation unavailable, using local rules:", err.message);
    return { flagged: false, source: "rules-fallback", categories: [] };
  }
}

export function deterministicCommentary(ball, score) {
  const overLabel = `${ball.over_no - 1}.${ball.ball_no}`;
  const scoreLabel = `${score.runs}/${score.wickets} (${score.overs})`;

  if (ball.wicket) {
    const outName = ball.dismissed_batter || ball.batter;
    return `WICKET at ${overLabel}! ${outName} departs (${ball.wicket_type || "out"}) off ${ball.bowler}. Score moves to ${scoreLabel}.`;
  }
  if (ball.extra_type === "wide") {
    return `Wide from ${ball.bowler} to ${ball.batter}, ${ball.extras} extra run(s) added. ${scoreLabel}.`;
  }
  if (ball.extra_type === "no-ball") {
    return `No-ball by ${ball.bowler}! ${ball.runs} off the bat plus ${ball.extras} extra(s). ${scoreLabel}.`;
  }
  if (ball.extra_type === "bye" || ball.extra_type === "leg-bye") {
    return `${ball.extras} ${ball.extra_type}(s) taken off ${ball.bowler} to ${ball.batter}. ${scoreLabel}.`;
  }
  if (ball.runs === 6) {
    return `SIX! ${ball.batter} clears the rope off ${ball.bowler} at ${overLabel}. Score is ${scoreLabel}.`;
  }
  if (ball.runs === 4) {
    return `FOUR! ${ball.batter} finds the boundary off ${ball.bowler} at ${overLabel}. Score is ${scoreLabel}.`;
  }
  if (ball.runs === 0) {
    return `Dot ball at ${overLabel}: ${ball.bowler} keeps ${ball.batter} quiet. Score remains ${scoreLabel}.`;
  }
  return `${ball.runs} run${ball.runs === 1 ? "" : "s"} at ${overLabel}: ${ball.batter} works ${ball.bowler} away. ${scoreLabel}.`;
}

export async function ballCommentary(ball, score) {
  const ai = getClient();
  if (!ai) {
    return deterministicCommentary(ball, score);
  }

  const facts = JSON.stringify({
    over: `${ball.over_no - 1}.${ball.ball_no}`,
    batter: ball.batter,
    bowler: ball.bowler,
    batRuns: ball.runs,
    extras: ball.extras,
    extraType: ball.extra_type || "none",
    wicket: Boolean(ball.wicket),
    wicketType: ball.wicket_type || "none",
    dismissedBatter: ball.dismissed_batter || "",
    teamScore: `${score.runs}/${score.wickets}`,
    overs: score.overs,
    runRate: score.runRateDisplay,
  });

  try {
    const response = await ai.chat.completions.create({
      model: getModel(),
      messages: [
        {
          role: "system",
          content:
            "Write exactly ONE lively cricket commentary sentence using ONLY the supplied JSON facts. Do NOT invent shot types, fielding positions, ball speeds, crowd reactions, player history, or numbers not present in the facts.",
        },
        { role: "user", content: facts },
      ],
      max_tokens: 75,
      temperature: 0.3,
    });
    const text = response.choices[0]?.message?.content?.trim();
    if (!text) return deterministicCommentary(ball, score);
    const oneLine = text.replace(/\s+/g, " ");
    return verifyGroundedNumbers(oneLine, facts)
      ? oneLine
      : deterministicCommentary(ball, score);
  } catch (err) {
    console.warn("[ai:commentary] Groq fallback:", err.message);
    return deterministicCommentary(ball, score);
  }
}

export function extractAllowedNumbers(text) {
  const matches = String(text || "").match(/\d+(?:\.\d+)?/g) || [];
  const set = new Set();
  for (const m of matches) {
    set.add(m);
    const num = Number(m);
    if (Number.isFinite(num)) {
      set.add(String(num));
      set.add(num.toFixed(1));
      set.add(num.toFixed(2));
    }
  }
  return set;
}

export function verifyGroundedNumbers(answer, factsJson) {
  const allowed = extractAllowedNumbers(factsJson);
  for (const n of ["0", "1", "2", "3", "4", "6"]) {
    allowed.add(n);
  }
  const found = String(answer || "").match(/\d+(?:\.\d+)?/g) || [];
  for (const token of found) {
    const normalized = String(Number(token));
    if (!allowed.has(token) && !allowed.has(normalized)) {
      return false;
    }
  }
  return true;
}

const UNANSWERABLE_PATTERNS = [
  /\b(weather|rain|temperature|humidity|wind|forecast)\b/i,
  /\b(toss|umpire|referee|stadium capacity|attendance|crowd size|ticket)\b/i,
  /\b(who will win|predict|prediction|chance of winning|win probability|odds|betting)\b/i,
  /\b(career|world cup|ipl|test match|odi|net worth|age|birthday|height|wife|salary|coach|injury)\b/i,
  /\b(next ball|next over|future|tomorrow|yesterday|last match|head to head|ranking)\b/i,
  /\b(ball speed|km\/h|mph|swing|spin rate|pitch report|hawkeye|drs|ultraedge)\b/i,
  /\b(president|prime minister|stock|bitcoin|recipe|capital of)\b/i,
];

export function buildMatchFacts(scorecard) {
  return {
    battingTeam: scorecard.battingTeam,
    bowlingTeam: scorecard.bowlingTeam,
    innings: scorecard.currentInnings,
    score: `${scorecard.runs}/${scorecard.wickets}`,
    runs: scorecard.runs,
    wickets: scorecard.wickets,
    overs: scorecard.overs,
    legalBalls: scorecard.legalBalls,
    runRate: scorecard.runRateDisplay,
    target: scorecard.target,
    requiredRuns: scorecard.requiredRuns,
    remainingBalls: scorecard.remainingBalls,
    requiredRunRate: scorecard.requiredRunRateDisplay,
    result: scorecard.resultText || "Match in progress",
    topScorer: scorecard.topScorer
      ? {
          batter: scorecard.topScorer.batter,
          runs: scorecard.topScorer.runs,
          balls: scorecard.topScorer.balls,
          fours: scorecard.topScorer.fours,
          sixes: scorecard.topScorer.sixes,
          strikeRate: scorecard.topScorer.strikeRate,
        }
      : null,
    topWicketTaker: scorecard.topWicketTaker
      ? {
          bowler: scorecard.topWicketTaker.bowler,
          wickets: scorecard.topWicketTaker.wickets,
          runs: scorecard.topWicketTaker.runs,
          overs: scorecard.topWicketTaker.overs,
          economy: scorecard.topWicketTaker.economy,
        }
      : null,
    extras: scorecard.extrasTotal,
    extrasBreakdown: scorecard.extrasBreakdown,
    fours: scorecard.fours,
    sixes: scorecard.sixes,
    lastBall: scorecard.lastBall
      ? {
          over: scorecard.lastBall.displayOver,
          batter: scorecard.lastBall.batter,
          bowler: scorecard.lastBall.bowler,
          runs: scorecard.lastBall.runs,
          extras: scorecard.lastBall.extras,
          extraType: scorecard.lastBall.extra_type || "none",
          wicket: scorecard.lastBall.wicket,
          wicketType: scorecard.lastBall.wicket_type || "",
        }
      : null,
    innings1: {
      team: scorecard.innings1.team,
      runs: scorecard.innings1.runs,
      wickets: scorecard.innings1.wickets,
      overs: scorecard.innings1.overs,
      runRate: scorecard.innings1.runRateDisplay,
      fours: scorecard.innings1.fours,
      sixes: scorecard.innings1.sixes,
      extras: scorecard.innings1.extrasTotal,
      batting: scorecard.innings1.batting,
      bowling: scorecard.innings1.bowling,
      fallOfWickets: scorecard.innings1.fallOfWickets,
      oversBreakdown: scorecard.innings1.overSummaries.map((o) => ({
        over: o.over,
        runs: o.runs,
        wickets: o.wickets,
        bucket: o.bucket,
      })),
    },
    innings2: {
      team: scorecard.innings2.team,
      runs: scorecard.innings2.runs,
      wickets: scorecard.innings2.wickets,
      overs: scorecard.innings2.overs,
      runRate: scorecard.innings2.runRateDisplay,
      fours: scorecard.innings2.fours,
      sixes: scorecard.innings2.sixes,
      extras: scorecard.innings2.extrasTotal,
      batting: scorecard.innings2.batting,
      bowling: scorecard.innings2.bowling,
      fallOfWickets: scorecard.innings2.fallOfWickets,
      oversBreakdown: scorecard.innings2.overSummaries.map((o) => ({
        over: o.over,
        runs: o.runs,
        wickets: o.wickets,
        bucket: o.bucket,
      })),
    },
  };
}

export function deterministicAskMatch(question, scorecard) {
  const q = String(question || "").toLowerCase().trim();
  const refusal =
    "I cannot answer that from the stored match data. I can only report facts from recorded deliveries such as the score, run rate, top scorer, wickets, bowlers, batters, extras, boundaries, and over summaries.";

  if (scorecard.innings1.legalBalls === 0 && scorecard.innings1.runs === 0 && !scorecard.lastBall) {
    return "No deliveries have been recorded in this match yet, so I cannot answer that from stored data.";
  }

  if (UNANSWERABLE_PATTERNS.some((re) => re.test(q))) {
    return refusal;
  }

  const allBatters = [...scorecard.innings1.batting, ...scorecard.innings2.batting];
  const allBowlers = [...scorecard.innings1.bowling, ...scorecard.innings2.bowling];

  for (const b of allBatters) {
    const parts = b.batter.toLowerCase().split(/\s+/);
    if (q.includes(b.batter.toLowerCase()) || parts.some((p) => p.length > 3 && q.includes(p))) {
      if (/bowl|wicket|econ/.test(q)) break;
      return `${b.batter} has scored ${b.runs} run(s) off ${b.balls} ball(s) (${b.fours} four(s), ${b.sixes} six(es), SR ${b.strikeRate}) — ${b.dismissal}.`;
    }
  }

  for (const bw of allBowlers) {
    const parts = bw.bowler.toLowerCase().split(/\s+/);
    if (q.includes(bw.bowler.toLowerCase()) || parts.some((p) => p.length > 3 && q.includes(p))) {
      return `${bw.bowler} has bowled ${bw.overs} over(s), conceding ${bw.runs} run(s) and taking ${bw.wickets} wicket(s) (economy ${bw.economy}).`;
    }
  }

  if (/top\s*scorer|highest\s*scorer|most\s*runs|leading\s*scorer|best\s*batter|best\s*batsman/.test(q)) {
    const ts = scorecard.topScorer;
    if (!ts) return "No batting stats are recorded yet.";
    return `The top scorer so far is ${ts.batter} with ${ts.runs} run(s) off ${ts.balls} ball(s) (${ts.fours} fours, ${ts.sixes} sixes, strike rate ${ts.strikeRate}).`;
  }

  if (/top\s*wicket|most\s*wickets|best\s*bowler|leading\s*bowler|highest\s*wicket/.test(q)) {
    const tw = scorecard.topWicketTaker;
    if (!tw) return "No wickets have been taken yet in this match.";
    return `The leading wicket-taker so far is ${tw.bowler} with ${tw.wickets} wicket(s) for ${tw.runs} run(s) in ${tw.overs} overs (economy ${tw.economy}).`;
  }

  if (/last\s*ball|latest\s*ball|previous\s*ball|most\s*recent/.test(q)) {
    const lb = scorecard.lastBall;
    if (!lb) return "No deliveries have been recorded yet.";
    return `Latest delivery (${lb.displayOver}): ${lb.batter} faced ${lb.bowler} — ${
      lb.wicket ? `WICKET (${lb.wicket_type || "out"})` : `${lb.runs} run(s)`
    }${lb.extras ? `, ${lb.extras} ${lb.extra_type || "extra"}` : ""}. Current score: ${scorecard.battingTeam} ${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} overs).`;
  }

  if (/target|need|required|chase/.test(q)) {
    if (scorecard.target === null) {
      return `The match is still in the 1st innings (${scorecard.battingTeam} ${scorecard.runs}/${scorecard.wickets} after ${scorecard.overs} overs), so no target has been set yet.`;
    }
    if (scorecard.matchComplete) {
      return `${scorecard.resultText}. Target was ${scorecard.target}.`;
    }
    return `${scorecard.battingTeam} need ${scorecard.requiredRuns} run(s) from ${scorecard.remainingBalls} legal ball(s) to reach the target of ${scorecard.target} (required run rate ${scorecard.requiredRunRateDisplay}).`;
  }

  if (/run\s*rate|\brr\b/.test(q)) {
    return `${scorecard.battingTeam}'s current run rate is ${scorecard.runRateDisplay} (${scorecard.runs}/${scorecard.wickets} in ${scorecard.overs} overs).`;
  }

  if (/four|six|boundar/.test(q)) {
    const totalFours = scorecard.innings1.fours + scorecard.innings2.fours;
    const totalSixes = scorecard.innings1.sixes + scorecard.innings2.sixes;
    return `In the current innings, ${scorecard.battingTeam} have hit ${scorecard.fours} four(s) and ${scorecard.sixes} six(es). Across the match so far: ${totalFours} four(s) and ${totalSixes} six(es).`;
  }

  if (/extra|wide|no.?ball|bye/.test(q)) {
    const eb = scorecard.extrasBreakdown;
    return `Current innings extras total ${scorecard.extrasTotal} (wides: ${eb.wide}, no-balls: ${eb.noBall}, byes: ${eb.bye}, leg-byes: ${eb.legBye}).`;
  }

  if (/wicket|out|dismiss|fall/.test(q)) {
    const fow =
      scorecard.currentInnings === 1
        ? scorecard.innings1.fallOfWickets
        : scorecard.innings2.fallOfWickets;
    if (!fow.length) return `No wickets have fallen in the current innings (${scorecard.battingTeam} ${scorecard.runs}/0).`;
    return `${scorecard.wickets} wicket(s) have fallen in the current innings: ${fow
      .map((w) => `${w.batter} (${w.runs}/${w.wicket} at ${w.overs})`)
      .join(", ")}.`;
  }

  if (/over/.test(q) && /summary|breakdown|runs per/.test(q)) {
    const overs =
      scorecard.currentInnings === 1
        ? scorecard.innings1.overSummaries
        : scorecard.innings2.overSummaries;
    if (!overs.length) return "No overs have been bowled yet in the current innings.";
    return `Over breakdown (${scorecard.battingTeam}): ${overs
      .map((o) => `Over ${o.over}: ${o.runs} run(s), ${o.wickets} wkt`)
      .join("; ")}.`;
  }

  if (/score|status|winning|result|summary|how many runs/.test(q)) {
    const base = `${scorecard.battingTeam} are ${scorecard.runs}/${scorecard.wickets} after ${scorecard.overs} overs (run rate ${scorecard.runRateDisplay}).`;
    return scorecard.resultText ? `${scorecard.resultText}. ${base}` : base;
  }

  return refusal;
}

export async function askMatch(question, scorecard) {
  const ai = getClient();
  const facts = buildMatchFacts(scorecard);
  const factsJson = JSON.stringify(facts);

  if (scorecard.innings1.legalBalls === 0 && !scorecard.lastBall) {
    return "No deliveries have been recorded in this match yet, so I cannot answer that from stored data.";
  }

  if (UNANSWERABLE_PATTERNS.some((re) => re.test(String(question || "")))) {
    return "I cannot answer that from the stored match data. I can only answer questions supported by recorded ball-by-ball statistics.";
  }

  if (!ai) {
    return deterministicAskMatch(question, scorecard);
  }

  try {
    const response = await ai.chat.completions.create({
      model: getModel(),
      messages: [
        {
          role: "system",
          content:
            "You are Krikbuzz Live's grounded cricket analyst. Answer ONLY using the exact JSON stored match data provided. Rules:\n" +
            "1. Never invent, estimate, or extrapolate any number, stat, player, weather, toss, or future outcome.\n" +
            "2. If the answer cannot be determined strictly from the provided JSON data, explicitly reply: \"I cannot answer that from the stored match data.\"\n" +
            "3. Be concise (1-3 sentences) and cite exact figures from the JSON.",
        },
        {
          role: "user",
          content: `Stored match data:\n${factsJson}\n\nQuestion: ${question}`,
        },
      ],
      max_tokens: 200,
      temperature: 0,
    });

    const answer = response.choices[0]?.message?.content?.trim();
    if (!answer) return deterministicAskMatch(question, scorecard);

    // Numeric grounding firewall: verify every number in answer exists in factsJson
    if (!verifyGroundedNumbers(answer, factsJson)) {
      console.warn("[ai:ask] Blocked ungrounded numeric claim from Groq, using deterministic fallback.");
      return deterministicAskMatch(question, scorecard);
    }

    return answer;
  } catch (err) {
    console.warn("[ai:ask] Groq fallback:", err.message);
    return deterministicAskMatch(question, scorecard);
  }
}

export function deterministicInningsSummary(inningsSnapshot) {
  const highlights = [];
  if (inningsSnapshot.topScorer) {
    highlights.push(
      `Top scorer: ${inningsSnapshot.topScorer.batter} made ${inningsSnapshot.topScorer.runs} (${inningsSnapshot.topScorer.balls}b, ${inningsSnapshot.topScorer.fours}x4, ${inningsSnapshot.topScorer.sixes}x6).`
    );
  } else {
    highlights.push(`Total scored: ${inningsSnapshot.runs}/${inningsSnapshot.wickets} in ${inningsSnapshot.overs} overs.`);
  }

  if (inningsSnapshot.topWicketTaker) {
    highlights.push(
      `Pick of the bowlers: ${inningsSnapshot.topWicketTaker.bowler} took ${inningsSnapshot.topWicketTaker.wickets}/${inningsSnapshot.topWicketTaker.runs} in ${inningsSnapshot.topWicketTaker.overs} overs.`
    );
  } else {
    highlights.push(
      `Boundaries: ${inningsSnapshot.fours} four(s) and ${inningsSnapshot.sixes} six(es) struck across the innings.`
    );
  }

  const bestOver = [...inningsSnapshot.overSummaries].sort((a, b) => b.runs - a.runs)[0];
  if (bestOver) {
    highlights.push(
      `Biggest over: Over ${bestOver.over} produced ${bestOver.runs} run(s) (${bestOver.wickets} wicket(s)).`
    );
  } else {
    highlights.push(
      `Extras conceded: ${inningsSnapshot.extrasTotal} run(s) at a run rate of ${inningsSnapshot.runRateDisplay}.`
    );
  }

  return {
    summary: `${inningsSnapshot.team} finished on ${inningsSnapshot.runs}/${inningsSnapshot.wickets} in ${inningsSnapshot.overs} overs at a run rate of ${inningsSnapshot.runRateDisplay}.`,
    highlights: highlights.slice(0, 3),
    source: "grounded",
  };
}

export async function generateInningsSummary(inningsSnapshot) {
  const fallback = deterministicInningsSummary(inningsSnapshot);
  const ai = getClient();
  if (!ai) return fallback;

  const facts = JSON.stringify({
    team: inningsSnapshot.team,
    runs: inningsSnapshot.runs,
    wickets: inningsSnapshot.wickets,
    overs: inningsSnapshot.overs,
    runRate: inningsSnapshot.runRateDisplay,
    fours: inningsSnapshot.fours,
    sixes: inningsSnapshot.sixes,
    extras: inningsSnapshot.extrasTotal,
    topScorer: inningsSnapshot.topScorer,
    topWicketTaker: inningsSnapshot.topWicketTaker,
    overSummaries: inningsSnapshot.overSummaries,
  });

  try {
    const response = await ai.chat.completions.create({
      model: getModel(),
      messages: [
        {
          role: "system",
          content:
            "Summarize this completed cricket innings using ONLY the supplied JSON facts. Return valid JSON with keys: \"summary\" (1 sentence) and \"highlights\" (array of exactly 3 short highlight strings). Do not invent any stats or numbers.",
        },
        { role: "user", content: facts },
      ],
      response_format: { type: "json_object" },
      max_tokens: 260,
      temperature: 0.2,
    });
    const parsed = JSON.parse(response.choices[0]?.message?.content || "{}");
    const summary = String(parsed.summary || "").trim();
    const highlights = Array.isArray(parsed.highlights)
      ? parsed.highlights.map((h) => String(h).trim()).filter(Boolean).slice(0, 3)
      : [];

    if (!summary || highlights.length !== 3) return fallback;
    if (!verifyGroundedNumbers(`${summary} ${highlights.join(" ")}`, facts)) return fallback;

    return { summary, highlights, source: "groq" };
  } catch (err) {
    console.warn("[ai:summary] Groq fallback:", err.message);
    return fallback;
  }
}
