import React, { useState } from "react";

export function ScorecardView({ scorecard }) {
  const [selectedInnings, setSelectedInnings] = useState(
    scorecard?.currentInnings || 1
  );

  if (!scorecard) {
    return (
      <section className="panel" aria-busy="true">
        <div className="skeleton title" />
        <div className="skeleton row" />
        <div className="skeleton row" />
      </section>
    );
  }

  const inn = selectedInnings === 2 ? scorecard.innings2 : scorecard.innings1;
  const summary = (scorecard.inningsSummaries || []).find(
    (s) => s.innings === selectedInnings
  );

  return (
    <section className="panel" aria-label="Detailed scorecard">
      <div className="panelhead wrap">
        <div>
          <h2>Full scorecard</h2>
          <p className="subtle">
            Legal balls only for overs · Wides &amp; no-balls excluded from over count
          </p>
        </div>
        <div className="segmented" role="tablist" aria-label="Select innings">
          <button
            role="tab"
            aria-selected={selectedInnings === 1}
            className={selectedInnings === 1 ? "active" : ""}
            onClick={() => setSelectedInnings(1)}
          >
            1st · {scorecard.innings1?.team} ({scorecard.innings1?.runs}/
            {scorecard.innings1?.wickets})
          </button>
          <button
            role="tab"
            aria-selected={selectedInnings === 2}
            className={selectedInnings === 2 ? "active" : ""}
            onClick={() => setSelectedInnings(2)}
          >
            2nd · {scorecard.innings2?.team} ({scorecard.innings2?.runs}/
            {scorecard.innings2?.wickets})
          </button>
        </div>
      </div>

      {summary && (
        <div className="ai-summary-card" role="region" aria-label="AI innings summary">
          <div className="ai-summary-head">
            <span className="pill-gold">AI INNINGS SUMMARY</span>
            <span className="subtle">{summary.source === "openai" ? "OpenAI" : "Grounded"}</span>
          </div>
          <p className="summary-lead">{summary.summary}</p>
          <ul className="highlight-list">
            {(summary.highlights || []).map((h, i) => (
              <li key={i}>{h}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="statgrid compact">
        <div>
          <small>Score</small>
          <b>
            {inn.runs}/{inn.wickets}
          </b>
        </div>
        <div>
          <small>Overs</small>
          <b>{inn.overs}</b>
        </div>
        <div>
          <small>Run rate</small>
          <b>{inn.runRateDisplay}</b>
        </div>
        <div>
          <small>Extras</small>
          <b>
            {inn.extrasTotal}{" "}
            <span className="mini">
              (wd {inn.extrasBreakdown.wide}, nb {inn.extrasBreakdown.noBall}, b{" "}
              {inn.extrasBreakdown.bye}, lb {inn.extrasBreakdown.legBye})
            </span>
          </b>
        </div>
      </div>

      <h3>Batting</h3>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Batter</th>
              <th>Dismissal</th>
              <th className="num">R</th>
              <th className="num">B</th>
              <th className="num">4s</th>
              <th className="num">6s</th>
              <th className="num">SR</th>
            </tr>
          </thead>
          <tbody>
            {inn.batting.length === 0 ? (
              <tr>
                <td colSpan="7" className="muted-cell">
                  Innings has not started yet.
                </td>
              </tr>
            ) : (
              inn.batting.map((b) => (
                <tr key={b.batter}>
                  <td className="strong-cell">
                    {b.batter}
                    {!b.out ? <span className="notout-dot" title="Not out">*</span> : null}
                  </td>
                  <td className="subtle">{b.dismissal}</td>
                  <td className="num strong-cell">{b.runs}</td>
                  <td className="num">{b.balls}</td>
                  <td className="num">{b.fours}</td>
                  <td className="num">{b.sixes}</td>
                  <td className="num">{b.strikeRate.toFixed(1)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <h3 className="mt">Bowling</h3>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Bowler</th>
              <th className="num">O</th>
              <th className="num">R</th>
              <th className="num">W</th>
              <th className="num">WD</th>
              <th className="num">NB</th>
              <th className="num">Econ</th>
            </tr>
          </thead>
          <tbody>
            {inn.bowling.length === 0 ? (
              <tr>
                <td colSpan="7" className="muted-cell">
                  No overs bowled yet.
                </td>
              </tr>
            ) : (
              inn.bowling.map((bw) => (
                <tr key={bw.bowler}>
                  <td className="strong-cell">{bw.bowler}</td>
                  <td className="num">{bw.overs}</td>
                  <td className="num">{bw.runs}</td>
                  <td className="num strong-cell">{bw.wickets}</td>
                  <td className="num">{bw.wides}</td>
                  <td className="num">{bw.noBalls}</td>
                  <td className="num">{bw.economy.toFixed(2)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {inn.fallOfWickets.length > 0 && (
        <>
          <h3 className="mt">Fall of wickets</h3>
          <div className="fow-list">
            {inn.fallOfWickets.map((w) => (
              <span className="fow-chip" key={w.wicket}>
                <strong>
                  {w.wicket}-{w.runs}
                </strong>{" "}
                {w.batter} ({w.overs})
              </span>
            ))}
          </div>
        </>
      )}

      {inn.overSummaries.length > 0 && (
        <>
          <h3 className="mt">Over by over</h3>
          <div className="over-grid">
            {inn.overSummaries.map((o) => (
              <div className={`over-card ${o.completed ? "done" : ""}`} key={o.over}>
                <div className="over-top">
                  <strong>Over {o.over}</strong>
                  <span className="pill-bucket">{o.bucket}</span>
                </div>
                <div className="over-runs">
                  {o.runs} run{o.runs === 1 ? "" : "s"} · {o.wickets} wkt
                </div>
                <div className="over-balls">
                  {o.deliveries.map((d, idx) => (
                    <span
                      key={idx}
                      className={`mini-ball ${
                        d === "W" ? "w" : d === "4" ? "f" : d === "6" ? "s" : ""
                      }`}
                    >
                      {d}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
