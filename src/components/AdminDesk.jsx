import React, { useState } from "react";
import { apiRequest } from "../api.js";

export function AdminDesk({ matchId, token, simStatus, currentInnings, onRefresh, onNotify }) {
  const [form, setForm] = useState({
    innings: currentInnings || 1,
    over_no: 1,
    ball_no: 1,
    batter: "Rohit Sharma",
    bowler: "Mitchell Starc",
    runs: 4,
    extras: 0,
    extra_type: "",
    wicket: false,
    wicket_type: "bowled",
  });
  const [scoreOverNo, setScoreOverNo] = useState(1);
  const [scoreInnings, setScoreInnings] = useState(currentInnings || 1);
  const [busy, setBusy] = useState(false);

  async function runSimAction(action) {
    setBusy(true);
    try {
      const res = await apiRequest(`/matches/${matchId}/simulate`, {
        method: "POST",
        token,
        body: JSON.stringify({ action }),
      });
      const label =
        action === "step"
          ? `Simulated delivery recorded (seq #${res.ball?.seq ?? "?"}).`
          : action === "start"
            ? "Live simulator started."
            : action === "stop"
              ? "Live simulator paused."
              : `Started new match cycle #${res.cycle}.`;
      onNotify?.(label, "success");
      onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleManualBall(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiRequest(`/matches/${matchId}/balls`, {
        method: "POST",
        token,
        body: JSON.stringify(form),
      });
      onNotify?.(`Manual delivery recorded (seq #${res.ball.seq}).`, "success");
      setForm((f) => ({
        ...f,
        ball_no: f.ball_no >= 6 ? 1 : f.ball_no + 1,
        over_no: f.ball_no >= 6 ? f.over_no + 1 : f.over_no,
        runs: 0,
        extras: 0,
        wicket: false,
      }));
      onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleScorePredictions() {
    setBusy(true);
    try {
      const res = await apiRequest(`/admin/matches/${matchId}/score-predictions`, {
        method: "POST",
        token,
        body: JSON.stringify({ innings: scoreInnings, over: scoreOverNo }),
      });
      onNotify?.(
        `Scored innings ${scoreInnings}, over ${scoreOverNo}: ${res.actualRuns} runs (${res.actualBucket}). ${res.updated} prediction(s) updated.`,
        "success"
      );
      onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="Admin control desk">
      <div className="panelhead wrap">
        <div>
          <h2>Admin match desk</h2>
          <p className="subtle">
            Server-enforced admin role. Control the live simulator or record custom deliveries.
          </p>
        </div>
        <span className={`pill-mode ${simStatus?.running ? "live" : ""}`}>
          Simulator: {simStatus?.running ? `Running (${simStatus.intervalMs}ms)` : "Paused"}
        </span>
      </div>

      <div className="sim-controls">
        <button type="button" disabled={busy} onClick={() => runSimAction("step")}>
          Bowl 1 ball now
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || simStatus?.running}
          onClick={() => runSimAction("start")}
        >
          Resume simulator
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !simStatus?.running}
          onClick={() => runSimAction("stop")}
        >
          Pause simulator
        </button>
        <button
          type="button"
          className="danger-ghost"
          disabled={busy}
          onClick={() => runSimAction("reset")}
        >
          New match cycle
        </button>
      </div>

      <h3 className="mt">Record custom delivery</h3>
      <form className="adminform" onSubmit={handleManualBall}>
        <label>
          Innings
          <input
            type="number"
            min="1"
            max="2"
            value={form.innings}
            onChange={(e) => setForm({ ...form, innings: Number(e.target.value) })}
          />
        </label>
        <label>
          Over
          <input
            type="number"
            min="1"
            value={form.over_no}
            onChange={(e) => setForm({ ...form, over_no: Number(e.target.value) })}
          />
        </label>
        <label>
          Ball
          <input
            type="number"
            min="1"
            max="15"
            value={form.ball_no}
            onChange={(e) => setForm({ ...form, ball_no: Number(e.target.value) })}
          />
        </label>
        <label>
          Batter
          <input
            value={form.batter}
            onChange={(e) => setForm({ ...form, batter: e.target.value })}
            required
          />
        </label>
        <label>
          Bowler
          <input
            value={form.bowler}
            onChange={(e) => setForm({ ...form, bowler: e.target.value })}
            required
          />
        </label>
        <label>
          Runs (0–6)
          <input
            type="number"
            min="0"
            max="6"
            value={form.runs}
            onChange={(e) => setForm({ ...form, runs: Number(e.target.value) })}
          />
        </label>
        <label>
          Extras (0–7)
          <input
            type="number"
            min="0"
            max="7"
            value={form.extras}
            onChange={(e) => setForm({ ...form, extras: Number(e.target.value) })}
          />
        </label>
        <label>
          Extra type
          <select
            value={form.extra_type}
            onChange={(e) => setForm({ ...form, extra_type: e.target.value })}
          >
            <option value="">None (legal)</option>
            <option value="wide">Wide</option>
            <option value="no-ball">No-ball</option>
            <option value="bye">Bye</option>
            <option value="leg-bye">Leg-bye</option>
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.wicket}
            onChange={(e) => setForm({ ...form, wicket: e.target.checked })}
          />
          Wicket fallen
        </label>
        {form.wicket && (
          <label>
            Wicket type
            <input
              value={form.wicket_type}
              onChange={(e) => setForm({ ...form, wicket_type: e.target.value })}
            />
          </label>
        )}
        <button type="submit" disabled={busy}>
          Record &amp; broadcast ball
        </button>
      </form>

      <div className="adminbottom">
        <label>
          Innings
          <input
            type="number"
            min="1"
            max="2"
            value={scoreInnings}
            onChange={(e) => setScoreInnings(Number(e.target.value))}
          />
        </label>
        <label>
          Over
          <input
            type="number"
            min="1"
            value={scoreOverNo}
            onChange={(e) => setScoreOverNo(Number(e.target.value))}
          />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={handleScorePredictions}
        >
          Score over predictions (10 / 3 / 0)
        </button>
      </div>
    </section>
  );
}
