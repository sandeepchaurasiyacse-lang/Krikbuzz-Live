const WIDE_OR_NOBALL = new Set(["wide", "no-ball", "noball", "wd", "nb"]);

export const PREDICTION_BUCKETS = ["0-5", "6-10", "11+"];

export function normalizeExtraType(extraType) {
  const value = String(extraType || "").trim().toLowerCase();
  if (value === "wd" || value === "wide") return "wide";
  if (value === "nb" || value === "noball" || value === "no-ball" || value === "no ball") return "no-ball";
  if (value === "b" || value === "bye") return "bye";
  if (value === "lb" || value === "leg-bye" || value === "legbye" || value === "leg bye") return "leg-bye";
  return "";
}

export function isLegalBall(ball) {
  return !WIDE_OR_NOBALL.has(String(ball?.extra_type ?? ball?.extraType ?? "").trim().toLowerCase());
}

export function formatOvers(legalBalls) {
  const safe = Math.max(0, Math.floor(Number(legalBalls) || 0));
  return `${Math.floor(safe / 6)}.${safe % 6}`;
}

export function calculateRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs / legalBalls) * 6).toFixed(2));
}

export function bucketForRuns(runs) {
  const total = Number(runs) || 0;
  if (total <= 5) return "0-5";
  if (total <= 10) return "6-10";
  return "11+";
}

export function scorePredictionPoints(predictedBucket, actualBucket) {
  const pIdx = PREDICTION_BUCKETS.indexOf(predictedBucket);
  const aIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  if (pIdx === -1 || aIdx === -1) return 0;
  const diff = Math.abs(pIdx - aIdx);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function summarizeBalls(balls) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let fours = 0;
  let sixes = 0;
  let dots = 0;
  let extrasTotal = 0;
  const extrasBreakdown = { wide: 0, noBall: 0, bye: 0, legBye: 0 };

  for (const b of balls) {
    const batRuns = Number(b.runs) || 0;
    const extraRuns = Number(b.extras) || 0;
    const extraType = normalizeExtraType(b.extra_type);
    const legal = isLegalBall(b);
    const isWicket = Boolean(b.wicket);

    runs += batRuns + extraRuns;
    extrasTotal += extraRuns;
    if (isWicket) wickets += 1;
    if (legal) legalBalls += 1;
    if (batRuns === 4 && extraType !== "bye" && extraType !== "leg-bye") fours += 1;
    if (batRuns === 6 && extraType !== "bye" && extraType !== "leg-bye") sixes += 1;
    if (legal && batRuns === 0 && extraRuns === 0 && !isWicket) dots += 1;

    if (extraType === "wide") extrasBreakdown.wide += extraRuns || 1;
    else if (extraType === "no-ball") extrasBreakdown.noBall += extraRuns || 1;
    else if (extraType === "bye") extrasBreakdown.bye += extraRuns;
    else if (extraType === "leg-bye") extrasBreakdown.legBye += extraRuns;
  }

  const runRate = calculateRunRate(runs, legalBalls);
  return {
    runs,
    wickets,
    legalBalls,
    legal: legalBalls,
    overs: formatOvers(legalBalls),
    runRate,
    runRateDisplay: runRate.toFixed(2),
    fours,
    sixes,
    dots,
    extrasTotal,
    extrasBreakdown,
  };
}

export function computeBattingCard(balls) {
  const byBatter = new Map();
  const ensure = (name) => {
    if (!byBatter.has(name)) {
      byBatter.set(name, {
        batter: name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissal: "not out",
        strikeRate: 0,
      });
    }
    return byBatter.get(name);
  };

  for (const b of balls) {
    const batter = ensure(b.batter);
    const extraType = normalizeExtraType(b.extra_type);
    const batRuns = Number(b.runs) || 0;
    batter.runs += batRuns;
    if (extraType !== "wide") batter.balls += 1;
    if (batRuns === 4) batter.fours += 1;
    if (batRuns === 6) batter.sixes += 1;
    if (b.wicket) {
      const outName = b.dismissed_batter || b.batter;
      const dismissed = ensure(outName);
      dismissed.out = true;
      const kind = String(b.wicket_type || "out").toLowerCase();
      dismissed.dismissal =
        kind === "run out" ? "run out" : `${b.wicket_type || "out"} b ${b.bowler}`;
    }
  }

  return Array.from(byBatter.values()).map((row) => ({
    ...row,
    strikeRate: row.balls > 0 ? Number(((row.runs / row.balls) * 100).toFixed(1)) : 0,
  }));
}

export function computeBowlingCard(balls) {
  const byBowler = new Map();
  const ensure = (name) => {
    if (!byBowler.has(name)) {
      byBowler.set(name, {
        bowler: name,
        legalBalls: 0,
        overs: "0.0",
        runs: 0,
        wickets: 0,
        wides: 0,
        noBalls: 0,
        dots: 0,
        economy: 0,
      });
    }
    return byBowler.get(name);
  };

  for (const b of balls) {
    const bowler = ensure(b.bowler);
    const extraType = normalizeExtraType(b.extra_type);
    const batRuns = Number(b.runs) || 0;
    const extraRuns = Number(b.extras) || 0;
    const legal = isLegalBall(b);

    if (legal) bowler.legalBalls += 1;
    // Byes and leg-byes are not charged against the bowler
    if (extraType !== "bye" && extraType !== "leg-bye") {
      bowler.runs += batRuns + extraRuns;
    }
    if (extraType === "wide") bowler.wides += 1;
    if (extraType === "no-ball") bowler.noBalls += 1;
    if (legal && batRuns === 0 && (extraType === "bye" || extraType === "leg-bye" || extraRuns === 0)) {
      bowler.dots += 1;
    }
    if (b.wicket && String(b.wicket_type || "").toLowerCase() !== "run out") {
      bowler.wickets += 1;
    }
  }

  return Array.from(byBowler.values()).map((row) => ({
    ...row,
    overs: formatOvers(row.legalBalls),
    economy: calculateRunRate(row.runs, row.legalBalls),
  }));
}

export function computeFallOfWickets(balls) {
  let runs = 0;
  let wickets = 0;
  let legal = 0;
  const fow = [];
  for (const b of balls) {
    runs += (Number(b.runs) || 0) + (Number(b.extras) || 0);
    if (isLegalBall(b)) legal += 1;
    if (b.wicket) {
      wickets += 1;
      fow.push({
        wicket: wickets,
        runs,
        overs: formatOvers(legal),
        batter: b.dismissed_batter || b.batter,
        bowler: b.bowler,
        wicketType: b.wicket_type || "out",
      });
    }
  }
  return fow;
}

export function computeOverSummaries(balls) {
  const byOver = new Map();
  for (const b of balls) {
    const overNo = Number(b.over_no);
    if (!byOver.has(overNo)) {
      byOver.set(overNo, {
        over: overNo,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        deliveries: [],
      });
    }
    const entry = byOver.get(overNo);
    const total = (Number(b.runs) || 0) + (Number(b.extras) || 0);
    const extraType = normalizeExtraType(b.extra_type);
    const legal = isLegalBall(b);
    entry.runs += total;
    if (b.wicket) entry.wickets += 1;
    if (legal) entry.legalBalls += 1;
    entry.deliveries.push(
      b.wicket
        ? "W"
        : extraType === "wide"
          ? `${total}wd`
          : extraType === "no-ball"
            ? `${total}nb`
            : String(total)
    );
  }

  return Array.from(byOver.values())
    .sort((a, b) => a.over - b.over)
    .map((entry) => ({
      ...entry,
      completed: entry.legalBalls >= 6,
      bucket: bucketForRuns(entry.runs),
    }));
}

export function serializeBall(row, extra = {}) {
  const runs = Number(row.runs) || 0;
  const extras = Number(row.extras) || 0;
  const legal = isLegalBall(row);
  const overNo = Number(row.over_no);
  const ballNo = Number(row.ball_no);
  return {
    type: "ball",
    seq: Number(row.seq),
    matchId: row.match_id,
    match_id: row.match_id,
    cycle: Number(row.cycle || 1),
    innings: Number(row.innings),
    over: overNo,
    over_no: overNo,
    ball: ballNo,
    ball_no: ballNo,
    displayOver: `${overNo - 1}.${ballNo}`,
    batter: row.batter,
    bowler: row.bowler,
    runs,
    extras,
    totalRuns: runs + extras,
    extra_type: normalizeExtraType(row.extra_type),
    wicket: Boolean(row.wicket),
    wicket_type: row.wicket_type || "",
    dismissed_batter: row.dismissed_batter || (row.wicket ? row.batter : ""),
    legal,
    commentary: row.commentary || "",
    created_at: row.created_at || new Date().toISOString(),
    ...extra,
  };
}

export function buildInningsSnapshot(team, inningsBalls, oversPerInnings) {
  const totals = summarizeBalls(inningsBalls);
  const batting = computeBattingCard(inningsBalls);
  const bowling = computeBowlingCard(inningsBalls);
  const fallOfWickets = computeFallOfWickets(inningsBalls);
  const overSummaries = computeOverSummaries(inningsBalls);

  const topScorer =
    [...batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topWicketTaker =
    [...bowling]
      .filter((b) => b.wickets > 0)
      .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;

  const maxLegal = oversPerInnings * 6;
  const complete = totals.wickets >= 10 || totals.legalBalls >= maxLegal;
  const startedOvers = overSummaries.map((o) => o.over);
  const completedOvers = overSummaries.filter((o) => o.completed).map((o) => o.over);

  return {
    team,
    ...totals,
    batting,
    bowling,
    fallOfWickets,
    overSummaries,
    topScorer,
    topWicketTaker,
    complete,
    startedOvers,
    completedOvers,
    lastBall: inningsBalls.length ? serializeBall(inningsBalls[inningsBalls.length - 1]) : null,
  };
}

export function buildScorecard(match, cycleBalls, summaries = []) {
  const oversPerInnings = Number(match?.overs_per_innings) || 5;
  const inn1Balls = cycleBalls.filter((b) => Number(b.innings) === 1);
  const inn2Balls = cycleBalls.filter((b) => Number(b.innings) === 2);

  const innings1 = buildInningsSnapshot(match?.team_a || "India", inn1Balls, oversPerInnings);
  const innings2 = buildInningsSnapshot(match?.team_b || "Australia", inn2Balls, oversPerInnings);

  const target = innings1.complete || inn2Balls.length > 0 ? innings1.runs + 1 : null;
  const chaseComplete =
    target !== null && (innings2.runs >= target || innings2.complete);
  const currentInnings = inn2Balls.length > 0 || innings1.complete ? 2 : 1;
  const active = currentInnings === 1 ? innings1 : innings2;
  const remainingBalls =
    currentInnings === 2 && target !== null
      ? Math.max(0, oversPerInnings * 6 - innings2.legalBalls)
      : Math.max(0, oversPerInnings * 6 - innings1.legalBalls);
  const requiredRuns =
    currentInnings === 2 && target !== null ? Math.max(0, target - innings2.runs) : null;
  const requiredRunRate =
    currentInnings === 2 && target !== null && remainingBalls > 0
      ? Number(((requiredRuns / remainingBalls) * 6).toFixed(2))
      : null;

  let resultText = "";
  if (chaseComplete) {
    if (innings2.runs >= target) {
      resultText = `${match.team_b} won by ${Math.max(1, 10 - innings2.wickets)} wicket(s)`;
    } else if (innings2.runs === innings1.runs) {
      resultText = "Match tied!";
    } else {
      resultText = `${match.team_a} won by ${innings1.runs - innings2.runs} run(s)`;
    }
  }

  // Combined leaders across the cycle for grounded Q&A
  const allBatting = [...innings1.batting, ...innings2.batting].sort(
    (a, b) => b.runs - a.runs || a.balls - b.balls
  );
  const allBowling = [...innings1.bowling, ...innings2.bowling]
    .filter((b) => b.wickets > 0 || b.legalBalls > 0)
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);

  const activeBalls = currentInnings === 1 ? inn1Balls : inn2Balls;
  const currentOverNo = active.legalBalls === 0 ? 1 : Math.floor(active.legalBalls / 6) + 1;
  const nextPredictableOver = Math.min(oversPerInnings, active.startedOvers.length
    ? Math.max(...active.startedOvers) + 1
    : 1);

  return {
    cycle: Number(match?.current_cycle || 1),
    oversPerInnings,
    innings: currentInnings,
    currentInnings,
    battingTeam: currentInnings === 1 ? match?.team_a || "India" : match?.team_b || "Australia",
    bowlingTeam: currentInnings === 1 ? match?.team_b || "Australia" : match?.team_a || "India",
    runs: active.runs,
    wickets: active.wickets,
    legalBalls: active.legalBalls,
    legal: active.legalBalls,
    overs: active.overs,
    runRate: active.runRate,
    runRateDisplay: active.runRateDisplay,
    fours: active.fours,
    sixes: active.sixes,
    extrasTotal: active.extrasTotal,
    extrasBreakdown: active.extrasBreakdown,
    target,
    requiredRuns,
    remainingBalls,
    requiredRunRate,
    requiredRunRateDisplay: requiredRunRate !== null ? requiredRunRate.toFixed(2) : null,
    matchComplete: chaseComplete,
    resultText,
    currentOver: currentOverNo,
    nextPredictableOver,
    startedOvers: active.startedOvers,
    completedOvers: active.completedOvers,
    lastBall: active.lastBall,
    recent: activeBalls.slice(-18).reverse().map((b) => serializeBall(b)),
    topScorer: allBatting[0] || null,
    topWicketTaker: allBowling.find((b) => b.wickets > 0) || null,
    innings1,
    innings2,
    inningsSummaries: summaries.map((s) => ({
      cycle: s.cycle,
      innings: s.innings,
      summary: s.summary,
      highlights: JSON.parse(s.highlights_json || "[]"),
      source: s.source,
      created_at: s.created_at,
    })),
  };
}
