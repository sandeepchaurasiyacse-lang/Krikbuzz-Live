import test from "node:test";
import assert from "node:assert/strict";
import {
  isLegalBall,
  formatOvers,
  calculateRunRate,
  bucketForRuns,
  scorePredictionPoints,
  summarizeBalls,
  computeBattingCard,
  computeBowlingCard,
  buildScorecard,
} from "../server/cricket.js";
import {
  verifyGroundedNumbers,
  deterministicAskMatch,
  deterministicCommentary,
  moderateMessage,
  deterministicInningsSummary,
} from "../server/ai.js";

test("legal balls exclude wides and no-balls, include byes and leg-byes", () => {
  assert.equal(isLegalBall({ extra_type: "" }), true);
  assert.equal(isLegalBall({ extra_type: "bye" }), true);
  assert.equal(isLegalBall({ extra_type: "leg-bye" }), true);
  assert.equal(isLegalBall({ extra_type: "wide" }), false);
  assert.equal(isLegalBall({ extra_type: "no-ball" }), false);
  assert.equal(formatOvers(0), "0.0");
  assert.equal(formatOvers(5), "0.5");
  assert.equal(formatOvers(6), "1.0");
  assert.equal(formatOvers(14), "2.2");
});

test("summarizeBalls computes exact runs, wickets, legal overs, and run rate", () => {
  const balls = [
    { runs: 4, extras: 0, extra_type: "", wicket: 0 },
    { runs: 0, extras: 1, extra_type: "wide", wicket: 0 },
    { runs: 6, extras: 0, extra_type: "", wicket: 0 },
    { runs: 0, extras: 0, extra_type: "", wicket: 1 },
    { runs: 1, extras: 1, extra_type: "no-ball", wicket: 0 },
    { runs: 0, extras: 2, extra_type: "leg-bye", wicket: 0 },
    { runs: 0, extras: 0, extra_type: "", wicket: 0 },
    { runs: 1, extras: 0, extra_type: "", wicket: 0 },
  ];
  const s = summarizeBalls(balls);
  assert.equal(s.runs, 16);
  assert.equal(s.wickets, 1);
  assert.equal(s.legalBalls, 6);
  assert.equal(s.overs, "1.0");
  assert.equal(s.runRate, 16);
  assert.equal(s.fours, 1);
  assert.equal(s.sixes, 1);
  assert.equal(s.extrasTotal, 4);
  assert.equal(calculateRunRate(15, 12), 7.5);
  assert.equal(calculateRunRate(5, 0), 0);
});

test("prediction buckets and 10 / 3 / 0 scoring rules", () => {
  assert.equal(bucketForRuns(0), "0-5");
  assert.equal(bucketForRuns(5), "0-5");
  assert.equal(bucketForRuns(6), "6-10");
  assert.equal(bucketForRuns(10), "6-10");
  assert.equal(bucketForRuns(11), "11+");
  assert.equal(bucketForRuns(24), "11+");

  // Exact = 10
  assert.equal(scorePredictionPoints("0-5", "0-5"), 10);
  assert.equal(scorePredictionPoints("6-10", "6-10"), 10);
  assert.equal(scorePredictionPoints("11+", "11+"), 10);

  // Adjacent = 3
  assert.equal(scorePredictionPoints("0-5", "6-10"), 3);
  assert.equal(scorePredictionPoints("6-10", "0-5"), 3);
  assert.equal(scorePredictionPoints("6-10", "11+"), 3);
  assert.equal(scorePredictionPoints("11+", "6-10"), 3);

  // Two buckets apart = 0
  assert.equal(scorePredictionPoints("0-5", "11+"), 0);
  assert.equal(scorePredictionPoints("11+", "0-5"), 0);
});

test("batting and bowling cards handle wides, byes, and wickets accurately", () => {
  const balls = [
    { seq: 1, innings: 1, over_no: 1, ball_no: 1, batter: "Rohit", bowler: "Starc", runs: 4, extras: 0, extra_type: "", wicket: 0 },
    { seq: 2, innings: 1, over_no: 1, ball_no: 2, batter: "Rohit", bowler: "Starc", runs: 0, extras: 1, extra_type: "wide", wicket: 0 },
    { seq: 3, innings: 1, over_no: 1, ball_no: 2, batter: "Rohit", bowler: "Starc", runs: 0, extras: 2, extra_type: "bye", wicket: 0 },
    { seq: 4, innings: 1, over_no: 1, ball_no: 3, batter: "Rohit", bowler: "Starc", runs: 0, extras: 0, extra_type: "", wicket: 1, wicket_type: "bowled" },
  ];
  const batting = computeBattingCard(balls);
  assert.equal(batting.length, 1);
  assert.equal(batting[0].runs, 4);
  assert.equal(batting[0].balls, 3); // wide not counted as ball faced
  assert.equal(batting[0].out, true);

  const bowling = computeBowlingCard(balls);
  assert.equal(bowling.length, 1);
  assert.equal(bowling[0].legalBalls, 3);
  assert.equal(bowling[0].overs, "0.3");
  assert.equal(bowling[0].runs, 5); // 4 + 1wd; 2 byes excluded
  assert.equal(bowling[0].wickets, 1);
  assert.equal(bowling[0].wides, 1);
});

test("AI numeric grounding verifier catches invented numbers", () => {
  const facts = JSON.stringify({ score: "42/2", topScorer: { batter: "Kohli", runs: 28, balls: 15 } });
  assert.equal(verifyGroundedNumbers("Kohli leads with 28 runs off 15 balls.", facts), true);
  assert.equal(verifyGroundedNumbers("Kohli leads with 57 runs off 22 balls.", facts), false);
});

test("grounded Ask the Match answers facts and refuses unanswerable questions", () => {
  const match = { team_a: "India", team_b: "Australia", overs_per_innings: 5, current_cycle: 1 };
  const balls = [
    { seq: 1, match_id: "demo", cycle: 1, innings: 1, over_no: 1, ball_no: 1, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 6, extras: 0, extra_type: "", wicket: 0 },
    { seq: 2, match_id: "demo", cycle: 1, innings: 1, over_no: 1, ball_no: 2, batter: "Virat Kohli", bowler: "Mitchell Starc", runs: 4, extras: 0, extra_type: "", wicket: 0 },
  ];
  const sc = buildScorecard(match, balls, []);

  const topAns = deterministicAskMatch("Who is the top scorer?", sc);
  assert.match(topAns, /Rohit Sharma/);
  assert.match(topAns, /6/);

  const refused = deterministicAskMatch("What will the weather be like tomorrow?", sc);
  assert.match(refused, /cannot answer/i);

  const refusedFuture = deterministicAskMatch("Who will win the match?", sc);
  assert.match(refusedFuture, /cannot answer/i);

  const line = deterministicCommentary(balls[0], sc);
  assert.match(line, /SIX/);
  assert.match(line, /Rohit Sharma/);

  const summary = deterministicInningsSummary(sc.innings1);
  assert.equal(summary.highlights.length, 3);
});

test("moderation blocks abusive messages deterministically", async () => {
  const blocked = await moderateMessage("you are a fucking idiot, kill yourself");
  assert.equal(blocked.flagged, true);

  const clean = await moderateMessage("What a brilliant cover drive by Kohli!");
  assert.equal(clean.flagged, false);
});
