import { isLegalBall } from "./cricket.js";

const TEAMS = {
  India: {
    batters: [
      "Rohit Sharma",
      "Yashasvi Jaiswal",
      "Virat Kohli",
      "Suryakumar Yadav",
      "Hardik Pandya",
      "Rishabh Pant",
      "Ravindra Jadeja",
      "Axar Patel",
      "Jasprit Bumrah",
      "Arshdeep Singh",
      "Kuldeep Yadav",
    ],
    bowlers: [
      "Jasprit Bumrah",
      "Arshdeep Singh",
      "Hardik Pandya",
      "Kuldeep Yadav",
      "Ravindra Jadeja",
    ],
  },
  Australia: {
    batters: [
      "Travis Head",
      "David Warner",
      "Mitchell Marsh",
      "Glenn Maxwell",
      "Marcus Stoinis",
      "Tim David",
      "Matthew Wade",
      "Pat Cummins",
      "Mitchell Starc",
      "Adam Zampa",
      "Josh Hazlewood",
    ],
    bowlers: [
      "Mitchell Starc",
      "Josh Hazlewood",
      "Pat Cummins",
      "Adam Zampa",
      "Glenn Maxwell",
    ],
  },
};

const WICKET_TYPES = ["caught", "bowled", "lbw", "caught & bowled", "stumped", "run out"];

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * Generates realistic next delivery for a match cycle while maintaining:
 * - Accurate strike rotation on odd runs & end of over
 * - Proper bowler rotation (no consecutive overs by same bowler)
 * - Extras (wide, no-ball, bye, leg-bye)
 * - Seamless infinite looping by incrementing `cycle` while keeping `seq` monotonic
 */
export function generateNextDelivery(match, cycleBalls) {
  const oversPerInnings = Number(match.overs_per_innings) || 5;
  const maxLegal = oversPerInnings * 6;
  const teamA = match.team_a || "India";
  const teamB = match.team_b || "Australia";
  const squadA = TEAMS[teamA] || TEAMS.India;
  const squadB = TEAMS[teamB] || TEAMS.Australia;

  const inn1Balls = cycleBalls.filter((b) => Number(b.innings) === 1);
  const inn2Balls = cycleBalls.filter((b) => Number(b.innings) === 2);

  const countLegal = (balls) => balls.filter(isLegalBall).length;
  const countWickets = (balls) => balls.filter((b) => b.wicket).length;
  const countRuns = (balls) =>
    balls.reduce((sum, b) => sum + (Number(b.runs) || 0) + (Number(b.extras) || 0), 0);

  const inn1Legal = countLegal(inn1Balls);
  const inn1Wickets = countWickets(inn1Balls);
  const inn1Runs = countRuns(inn1Balls);
  const inn1Done = inn1Legal >= maxLegal || inn1Wickets >= 10;

  const inn2Legal = countLegal(inn2Balls);
  const inn2Wickets = countWickets(inn2Balls);
  const inn2Runs = countRuns(inn2Balls);
  const target = inn1Done ? inn1Runs + 1 : null;
  const inn2Done =
    inn1Done && (inn2Legal >= maxLegal || inn2Wickets >= 10 || (target !== null && inn2Runs >= target));

  if (inn2Done) {
    return { loopNeeded: true };
  }

  const innings = inn1Done ? 2 : 1;
  const activeBalls = innings === 1 ? inn1Balls : inn2Balls;
  const battingSquad = innings === 1 ? squadA : squadB;
  const bowlingSquad = innings === 1 ? squadB : squadA;

  // Replay batting order & strike position accurately
  let nextBatterIdx = 2;
  let striker = battingSquad.batters[0];
  let nonStriker = battingSquad.batters[1];
  let legalSoFar = 0;

  for (const b of activeBalls) {
    const legal = isLegalBall(b);
    const batRuns = Number(b.runs) || 0;
    const extraType = String(b.extra_type || "");
    const extraRuns = Number(b.extras) || 0;

    if (b.wicket) {
      const replacement = battingSquad.batters[nextBatterIdx % battingSquad.batters.length];
      nextBatterIdx += 1;
      striker = replacement;
    } else if (batRuns % 2 === 1 || ((extraType === "bye" || extraType === "leg-bye") && extraRuns % 2 === 1)) {
      [striker, nonStriker] = [nonStriker, striker];
    }

    if (legal) {
      legalSoFar += 1;
      if (legalSoFar % 6 === 0) {
        [striker, nonStriker] = [nonStriker, striker];
      }
    }
  }

  const overNo = Math.floor(legalSoFar / 6) + 1;
  const ballInOver = (legalSoFar % 6) + 1;
  const bowler = bowlingSquad.bowlers[(overNo - 1) % bowlingSquad.bowlers.length];

  // Weighted realistic T20 outcome distribution
  const roll = Math.random();
  let runs = 0;
  let extras = 0;
  let extra_type = "";
  let wicket = 0;
  let wicket_type = "";
  let dismissed_batter = "";

  if (roll < 0.04) {
    extras = 1;
    extra_type = "wide";
  } else if (roll < 0.065) {
    extras = 1;
    extra_type = "no-ball";
    runs = Math.random() < 0.35 ? 4 : Math.random() < 0.5 ? 1 : 0;
  } else if (roll < 0.08) {
    extras = Math.random() < 0.65 ? 1 : 4;
    extra_type = Math.random() < 0.5 ? "bye" : "leg-bye";
  } else if (roll < 0.14) {
    wicket = 1;
    wicket_type = pick(WICKET_TYPES);
    dismissed_batter = striker;
  } else if (roll < 0.37) {
    runs = 0;
  } else if (roll < 0.69) {
    runs = 1;
  } else if (roll < 0.80) {
    runs = 2;
  } else if (roll < 0.82) {
    runs = 3;
  } else if (roll < 0.935) {
    runs = 4;
  } else {
    runs = 6;
  }

  return {
    loopNeeded: false,
    ball: {
      innings,
      over_no: overNo,
      ball_no: ballInOver,
      batter: striker,
      bowler,
      runs,
      extras,
      extra_type,
      wicket,
      wicket_type,
      dismissed_batter,
    },
  };
}

export class MatchSimulator {
  constructor({ matchId = "demo", intervalMs = 2500, getMatch, getCycleBalls, onBall, onCycleReset }) {
    this.matchId = matchId;
    this.intervalMs = Math.max(500, Number(intervalMs) || 2500);
    this.getMatch = getMatch;
    this.getCycleBalls = getCycleBalls;
    this.onBall = onBall;
    this.onCycleReset = onCycleReset;
    this.timer = null;
    this.running = false;
    this.pauseTicks = 0;
    this.lastTickAt = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        console.error("[simulator] tick error:", err.message);
      }
    }, this.intervalMs);
    this.timer.unref?.();
    console.log(`[simulator] Live ball simulator started for match "${this.matchId}" (${this.intervalMs}ms interval)`);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick() {
    if (this.pauseTicks > 0) {
      this.pauseTicks -= 1;
      return null;
    }
    return this.step();
  }

  step() {
    const match = this.getMatch(this.matchId);
    if (!match) return null;
    const cycleBalls = this.getCycleBalls(this.matchId, match.current_cycle);
    const next = generateNextDelivery(match, cycleBalls);

    if (next.loopNeeded) {
      // Loop cleanly into next match cycle while keeping `seq` strictly increasing!
      this.onCycleReset(this.matchId);
      const refreshed = this.getMatch(this.matchId);
      const first = generateNextDelivery(refreshed, []);
      if (first.ball) {
        this.lastTickAt = new Date().toISOString();
        return this.onBall(this.matchId, first.ball);
      }
      return null;
    }

    this.lastTickAt = new Date().toISOString();
    const result = this.onBall(this.matchId, next.ball);
    // Pause briefly (2 ticks) after a completed match so fans can see the final result
    if (result?.scorecard?.matchComplete) {
      this.pauseTicks = 2;
    }
    return result;
  }

  getStatus() {
    return {
      matchId: this.matchId,
      running: this.running,
      intervalMs: this.intervalMs,
      lastTickAt: this.lastTickAt,
    };
  }
}
