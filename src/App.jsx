import React, { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest, loadOfflineSnapshot, saveOfflineSnapshot } from "./api.js";
import { useMatchSocket } from "./hooks/useMatchSocket.js";
import { ScorecardView } from "./components/ScorecardView.jsx";
import { AskMatchPanel } from "./components/AskMatchPanel.jsx";
import { AdminDesk } from "./components/AdminDesk.jsx";

const MATCH_ID = "demo";
const BUCKETS = [
  { id: "0-5", label: "0–5 runs", hint: "Tight over" },
  { id: "6-10", label: "6–10 runs", hint: "Balanced over" },
  { id: "11+", label: "11+ runs", hint: "Big over" },
];

function notifyWicket(ball, matchTitle) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const scoreTxt = ball.score
    ? `${ball.score.battingTeam} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs})`
    : "";
  const title = `WICKET! ${ball.dismissed_batter || ball.batter} OUT`;
  const body = `${ball.wicket_type || "out"} b ${ball.bowler} · ${scoreTxt} (${matchTitle || "Krikbuzz Live"})`;
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.ready
      .then((reg) =>
        reg.showNotification(title, {
          body,
          icon: "/icon.svg",
          badge: "/icon.svg",
          tag: `wicket-${ball.seq}`,
        })
      )
      .catch(() => {
        new Notification(title, { body, icon: "/icon.svg" });
      });
  } else {
    new Notification(title, { body, icon: "/icon.svg" });
  }
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem("kb_token") || "");
  const [user, setUser] = useState(null);
  const [authMode, setAuthMode] = useState("login");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authName, setAuthName] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  const [state, setState] = useState(null);
  const [balls, setBalls] = useState([]);
  const [chat, setChat] = useState([]);
  const [leader, setLeader] = useState([]);
  const [myPredictions, setMyPredictions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [offlineInfo, setOfflineInfo] = useState(null);
  const [latestSeq, setLatestSeq] = useState(0);

  const [tab, setTab] = useState("live");
  const [notice, setNotice] = useState(null); // { text, tone }
  const [chatText, setChatText] = useState("");
  const [chatBusy, setChatBusy] = useState(false);

  const [predInnings, setPredInnings] = useState(1);
  const [predOver, setPredOver] = useState(2);
  const [predBucket, setPredBucket] = useState("6-10");
  const [predBusy, setPredBusy] = useState(false);

  const [alertsEnabled, setAlertsEnabled] = useState(
    () =>
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      localStorage.getItem("kb_wicket_alerts") === "1"
  );
  const [pulseSeq, setPulseSeq] = useState(null);
  const chatEndRef = useRef(null);
  const alertsRef = useRef(alertsEnabled);
  alertsRef.current = alertsEnabled;

  const showNotice = useCallback((text, tone = "info") => {
    setNotice({ text, tone });
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    const verificationToken = url.searchParams.get("verifyEmail");
    if (!verificationToken) return undefined;

    url.searchParams.delete("verifyEmail");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);

    apiRequest("/auth/verify-email", {
      method: "POST",
      body: JSON.stringify({ token: verificationToken }),
    })
      .then((result) => {
        localStorage.setItem("kb_token", result.token);
        setToken(result.token);
        setUser(result.user);
        showNotice("Email verified. You are signed in.", "success");
      })
      .catch((error) => showNotice(error.message, "error"));
    return undefined;
  }, [showNotice]);

  const refreshState = useCallback(async () => {
    try {
      const [s, lb] = await Promise.all([
        apiRequest(`/matches/${MATCH_ID}/state`),
        apiRequest(`/matches/${MATCH_ID}/leaderboard`),
      ]);
      setState(s);
      setBalls(s.balls || []);
      setChat(s.chat || []);
      setLeader(Array.isArray(lb) ? lb : []);
      setLatestSeq(s.latestSeq || 0);
      setOfflineInfo(null);
      saveOfflineSnapshot(MATCH_ID, { state: s, leaderboard: lb });

      // Keep prediction selector pointed at next unlocked over
      const targetInn = s.currentInnings || 1;
      setPredInnings(targetInn);
      if (s.nextPredictableOver) {
        setPredOver(s.nextPredictableOver);
      }
    } catch (err) {
      const cached = loadOfflineSnapshot(MATCH_ID);
      if (cached?.payload?.state) {
        setState(cached.payload.state);
        setBalls(cached.payload.state.balls || []);
        setChat(cached.payload.state.chat || []);
        setLeader(cached.payload.leaderboard || []);
        setOfflineInfo(cached.savedAt);
      } else {
        showNotice(`Unable to load live match data: ${err.message}`, "error");
      }
    } finally {
      setLoading(false);
    }
  }, [showNotice]);

  const refreshMyPredictions = useCallback(async () => {
    if (!token) {
      setMyPredictions([]);
      return;
    }
    try {
      const res = await apiRequest(`/matches/${MATCH_ID}/predictions/me`, { token });
      setMyPredictions(res.predictions || []);
    } catch {
      // ignore if token expired
    }
  }, [token]);

  const refreshLeaderboard = useCallback(async () => {
    try {
      const lb = await apiRequest(`/matches/${MATCH_ID}/leaderboard`);
      setLeader(Array.isArray(lb) ? lb : []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshState();
  }, [refreshState]);

  useEffect(() => {
    if (!token) {
      setUser(null);
      setMyPredictions([]);
      return;
    }
    apiRequest("/me", { token })
      .then((res) => {
        setUser(res.user);
        refreshMyPredictions();
      })
      .catch(() => {
        localStorage.removeItem("kb_token");
        setToken("");
        setUser(null);
      });
  }, [token, refreshMyPredictions]);

  // Refresh full scorecard lightly after every live ball so batting/bowling tables stay exact
  const syncTimerRef = useRef(null);
  const scheduleScorecardRefresh = useCallback(() => {
    clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      apiRequest(`/matches/${MATCH_ID}/state`)
        .then((s) => {
          setState(s);
          setOfflineInfo(null);
          saveOfflineSnapshot(MATCH_ID, { state: s, leaderboard: leader });
        })
        .catch(() => {});
    }, 180);
  }, [leader]);

  const { status: wsStatus, lastSeq, forceReconnect } = useMatchSocket({
    matchId: MATCH_ID,
    initialSeq: latestSeq,
    onBall: (ball) => {
      setBalls((prev) => {
        if (prev.some((x) => x.seq === ball.seq)) return prev;
        // If ball belongs to a newer match cycle, start the visible feed clean
        const latestCycle = prev.length ? prev[prev.length - 1].cycle : ball.cycle;
        const base = ball.cycle > latestCycle ? [] : prev;
        return [...base, ball].sort((a, b) => a.seq - b.seq);
      });
      setPulseSeq(ball.seq);
      setTimeout(() => setPulseSeq((cur) => (cur === ball.seq ? null : cur)), 1400);
      if (ball.wicket && alertsRef.current) {
        notifyWicket(ball, state?.match?.title);
      }
      scheduleScorecardRefresh();
    },
    onCommentary: ({ seq, commentary }) => {
      setBalls((prev) =>
        prev.map((b) => (b.seq === seq ? { ...b, commentary } : b))
      );
    },
    onChat: (msg) => {
      setChat((prev) => {
        if (prev.some((c) => c.id === msg.id)) return prev;
        return [...prev.slice(-49), msg];
      });
    },
    onPredictionScored: (evt) => {
      showNotice(
        `Over ${evt.over} (Inn ${evt.innings}) scored: ${evt.actualRuns} runs (${evt.actualBucket})! Leaderboard updated.`,
        "success"
      );
      refreshLeaderboard();
      refreshMyPredictions();
    },
    onInningsSummary: (evt) => {
      showNotice(
        `AI Innings ${evt.innings} summary ready for ${evt.team}! Check the Scorecard tab.`,
        "success"
      );
      scheduleScorecardRefresh();
    },
    onCycleReset: (evt) => {
      showNotice(`Starting demo match cycle #${evt.cycle} — stream stays continuous!`, "info");
      setBalls([]);
      refreshState();
      refreshMyPredictions();
    },
  });

  useEffect(() => {
    if (tab === "chat") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [chat.length, tab]);

  async function toggleWicketAlerts() {
    if (!("Notification" in window)) {
      showNotice("Push notifications are not supported in this browser.", "error");
      return;
    }
    if (alertsEnabled) {
      setAlertsEnabled(false);
      localStorage.setItem("kb_wicket_alerts", "0");
      showNotice("Wicket alerts paused.", "info");
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission === "granted") {
      setAlertsEnabled(true);
      localStorage.setItem("kb_wicket_alerts", "1");
      showNotice("Wicket push notifications enabled!", "success");
    } else {
      showNotice("Notification permission denied by browser.", "error");
    }
  }

  async function handleAuth(e) {
    e.preventDefault();
    setAuthBusy(true);
    try {
      const endpoint = authMode === "signup" ? "/auth/signup" : "/auth/login";
      const payload =
        authMode === "signup"
          ? { name: authName, email: authEmail, password: authPassword }
          : { email: authEmail, password: authPassword };
      const res = await apiRequest(endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (authMode === "signup") {
        setAuthMode("login");
        setAuthPassword("");
        showNotice(res.message, "success");
        return;
      }
      localStorage.setItem("kb_token", res.token);
      setToken(res.token);
      setUser(res.user);
      showNotice(`Welcome, ${res.user.name} (${res.user.role})!`, "success");
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleResendVerification() {
    if (!authEmail.trim()) {
      showNotice("Enter your email address first.", "error");
      return;
    }

    setAuthBusy(true);
    try {
      const res = await apiRequest("/auth/resend-verification", {
        method: "POST",
        body: JSON.stringify({ email: authEmail }),
      });
      showNotice(res.message, "success");
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleChatSend(e) {
    e.preventDefault();
    if (!chatText.trim()) return;
    setChatBusy(true);
    try {
      await apiRequest(`/matches/${MATCH_ID}/chat`, {
        method: "POST",
        token,
        body: JSON.stringify({ text: chatText }),
      });
      setChatText("");
    } catch (err) {
      showNotice(err.message, err.status === 422 ? "warn" : "error");
    } finally {
      setChatBusy(false);
    }
  }

  async function handlePredict(e) {
    e.preventDefault();
    setPredBusy(true);
    try {
      await apiRequest(`/matches/${MATCH_ID}/predictions`, {
        method: "POST",
        token,
        body: JSON.stringify({
          innings: Number(predInnings),
          over: Number(predOver),
          bucket: predBucket,
        }),
      });
      showNotice(
        `Prediction locked for Inn ${predInnings}, Over ${predOver}: ${predBucket} runs.`,
        "success"
      );
      refreshMyPredictions();
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setPredBusy(false);
    }
  }

  const inn1 = state?.innings1;
  const inn2 = state?.innings2;
  const activeInn = state?.currentInnings === 2 ? inn2 : inn1;
  const startedOvers =
    Number(predInnings) === 1
      ? inn1?.startedOvers || []
      : inn2?.startedOvers || [];
  const isSelectedOverLocked =
    Number(predInnings) < (state?.currentInnings || 1) ||
    startedOvers.includes(Number(predOver));

  const tabs = [
    { id: "live", label: "Live", icon: "●" },
    { id: "scorecard", label: "Scorecard", icon: "▤" },
    { id: "predict", label: "Predict", icon: "◎" },
    { id: "ask", label: "Ask AI", icon: "✦" },
    { id: "chat", label: "Chat", icon: "◌" },
    { id: "leader", label: "Ranks", icon: "♛" },
    ...(user?.role === "admin" ? [{ id: "admin", label: "Admin", icon: "⚙" }] : []),
  ];

  const wsBadgeLabel =
    wsStatus === "live"
      ? `LIVE WS · #${lastSeq}`
      : wsStatus === "reconnecting"
        ? `RECONNECTING · #${lastSeq}`
        : wsStatus === "offline"
          ? "OFFLINE"
          : "CONNECTING…";

  return (
    <div className="app">
      <a href="#main-content" className="skip-link">
        Skip to match centre
      </a>

      <header className="top">
        <a
          className="brand"
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            setTab("live");
          }}
        >
          <span className="logo" aria-hidden="true">K</span>
          <span>
            krikbuzz<span className="brand-sub">LIVE</span>
          </span>
        </a>

        <div className="topright">
          <button
            type="button"
            className={`ws-pill ${wsStatus}`}
            onClick={forceReconnect}
            title="Click to reconnect and test replay-from-last-seq"
            aria-label={`WebSocket status: ${wsBadgeLabel}`}
          >
            <span className="dot" aria-hidden="true" />
            <span className="ws-text">{wsBadgeLabel}</span>
          </button>

          <button
            type="button"
            className={`ghost icon-pill ${alertsEnabled ? "on" : ""}`}
            onClick={toggleWicketAlerts}
            aria-pressed={alertsEnabled}
            title="Toggle push notifications for wickets"
          >
            {alertsEnabled ? "🔔 Alerts" : "🔕 Alerts"}
          </button>

          {user ? (
            <div className="user-controls">
              <span className="userpill">
                {user.name} · <b>{user.role}</b>
              </span>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  localStorage.removeItem("kb_token");
                  setToken("");
                  setUser(null);
                  if (tab === "admin") setTab("live");
                }}
              >
                Sign out
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                document.getElementById("auth")?.scrollIntoView({ behavior: "smooth" })
              }
            >
              Sign in
            </button>
          )}
        </div>
      </header>

      <main id="main-content">
        {offlineInfo && (
          <div className="offline-banner" role="alert">
            Offline mode — showing cached scorecard from{" "}
            {new Date(offlineInfo).toLocaleTimeString()}. Live updates will resume automatically.
          </div>
        )}

        <section className="hero" aria-label="Live scoreboard" aria-live="polite">
          <div className="hero-meta">
            <div className="eyebrow">
              MATCH CENTRE · {state?.match?.id?.toUpperCase() || "DEMO"} · CYCLE #{state?.cycle || 1}
            </div>
            <h1>{state?.match?.title || "India vs Australia • Live T20"}</h1>
            <p>
              {state?.match?.venue || "Wankhede Stadium, Mumbai"}
              <span className="live-tag">● {state?.match?.status || "LIVE"}</span>
              {typeof state?.viewers === "number" && (
                <span className="viewer-tag">{state.viewers} watching</span>
              )}
            </p>
            {state?.resultText ? (
              <div className="result-ribbon">{state.resultText}</div>
            ) : state?.target ? (
              <div className="chase-ribbon">
                {state.battingTeam} need <b>{state.requiredRuns}</b> off{" "}
                <b>{state.remainingBalls}</b> balls · Target <b>{state.target}</b> · RRR{" "}
                <b>{state.requiredRunRateDisplay}</b>
              </div>
            ) : (
              <div className="chase-ribbon">
                {state?.oversPerInnings || 5}-over T20 demo · Live ball every 2.5s · Loops continuously
              </div>
            )}
          </div>

          <div className="hero-scores">
            <div className={`team-score ${state?.currentInnings === 1 ? "batting" : ""}`}>
              <small>{inn1?.team?.toUpperCase() || "INDIA"}</small>
              <strong>
                {inn1 ? `${inn1.runs}/${inn1.wickets}` : "0/0"}
              </strong>
              <span>{inn1?.overs || "0.0"} ov · RR {inn1?.runRateDisplay || "0.00"}</span>
            </div>
            <div className="versus">VS</div>
            <div className={`team-score ${state?.currentInnings === 2 ? "batting" : ""}`}>
              <small>{inn2?.team?.toUpperCase() || "AUSTRALIA"}</small>
              <strong>
                {inn2 && (inn2.legalBalls > 0 || inn2.runs > 0)
                  ? `${inn2.runs}/${inn2.wickets}`
                  : "—"}
              </strong>
              <span>
                {inn2 && (inn2.legalBalls > 0 || inn2.runs > 0)
                  ? `${inn2.overs} ov · RR ${inn2.runRateDisplay}`
                  : "Yet to bat"}
              </span>
            </div>
          </div>
        </section>

        <nav className="tabs desktop-tabs" aria-label="Match sections">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className={tab === t.id ? "active" : ""}
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>

        {notice && (
          <div className={`notice ${notice.tone}`} role="status">
            <span>{notice.text}</span>
            <button type="button" aria-label="Dismiss message" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        )}

        {loading && !state ? (
          <section className="panel" aria-busy="true">
            <div className="skeleton title" />
            <div className="skeleton row" />
            <div className="skeleton row" />
            <div className="skeleton row" />
          </section>
        ) : (
          <>
            {tab === "live" && (
              <div className="columns">
                <section className="panel" aria-label="Ball by ball feed">
                  <div className="panelhead">
                    <h2>Ball-by-ball</h2>
                    <span className="subtle">Seq #{lastSeq} · newest first</span>
                  </div>

                  {balls.length === 0 ? (
                    <div className="empty">
                      Waiting for the next delivery…
                      <br />
                      <small>The always-live simulator emits a ball every 2.5 seconds.</small>
                    </div>
                  ) : (
                    <div className="feed">
                      {[...balls].reverse().slice(0, 40).map((b) => (
                        <article
                          key={b.seq}
                          className={`ball ${b.wicket ? "is-wicket" : b.runs === 6 ? "is-six" : b.runs === 4 ? "is-four" : ""} ${pulseSeq === b.seq ? "pulse" : ""}`}
                        >
                          <div className="ballbadge">
                            {b.displayOver || `${b.over_no - 1}.${b.ball_no}`}
                            <small>#{b.seq}</small>
                          </div>
                          <div className="ballbody">
                            <strong>
                              {b.wicket
                                ? `WICKET · ${b.wicket_type || "OUT"}`
                                : b.extra_type
                                  ? `${b.extra_type.toUpperCase()} (${b.extras} extra)`
                                  : b.runs === 6
                                    ? "MAXIMUM · SIX!"
                                    : b.runs === 4
                                      ? "BOUNDARY · FOUR!"
                                      : `${b.runs} run${b.runs === 1 ? "" : "s"}`}
                            </strong>
                            <p>
                              {b.batter} facing {b.bowler}
                            </p>
                            <small className="commentary">
                              {b.commentary || "Generating AI commentary…"}
                            </small>
                          </div>
                          <div
                            className={`runval ${
                              b.wicket ? "w" : b.runs === 6 ? "s" : b.runs === 4 ? "f" : ""
                            }`}
                          >
                            {b.wicket ? "W" : b.totalRuns ?? b.runs + b.extras}
                          </div>
                        </article>
                      ))}
                    </div>
                  )}
                </section>

                <aside className="panel" aria-label="Match snapshot">
                  <div className="panelhead">
                    <h2>Snapshot</h2>
                    <span className="pill-tiny">Inn {state?.currentInnings || 1}</span>
                  </div>

                  <div className="statgrid">
                    <div>
                      <small>Runs</small>
                      <b>{state?.runs ?? 0}</b>
                    </div>
                    <div>
                      <small>Wickets</small>
                      <b>{state?.wickets ?? 0}</b>
                    </div>
                    <div>
                      <small>Overs</small>
                      <b>{state?.overs ?? "0.0"}</b>
                    </div>
                    <div>
                      <small>Run rate</small>
                      <b>{state?.runRateDisplay ?? "0.00"}</b>
                    </div>
                  </div>

                  <h3>This innings — recent</h3>
                  <div className="recent" aria-label="Recent deliveries">
                    {balls.slice(-12).map((b) => (
                      <span
                        key={b.seq}
                        title={`${b.displayOver}: ${b.batter} vs ${b.bowler}`}
                        className={
                          b.wicket
                            ? "wicket"
                            : b.runs === 4
                              ? "four"
                              : b.runs === 6
                                ? "six"
                                : ""
                        }
                      >
                        {b.wicket ? "W" : b.extra_type === "wide" ? "wd" : b.extra_type === "no-ball" ? "nb" : b.totalRuns ?? b.runs + b.extras}
                      </span>
                    ))}
                  </div>

                  {state?.topScorer && (
                    <div className="leader-mini">
                      <div>
                        <small>Top scorer</small>
                        <strong>{state.topScorer.batter}</strong>
                        <span>
                          {state.topScorer.runs} ({state.topScorer.balls}b) · SR{" "}
                          {state.topScorer.strikeRate}
                        </span>
                      </div>
                      {state.topWicketTaker && (
                        <div>
                          <small>Top bowler</small>
                          <strong>{state.topWicketTaker.bowler}</strong>
                          <span>
                            {state.topWicketTaker.wickets}/{state.topWicketTaker.runs} (
                            {state.topWicketTaker.overs})
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {activeInn && (state?.inningsSummaries || []).length > 0 && (
                    <button
                      type="button"
                      className="secondary full-btn mt"
                      onClick={() => setTab("scorecard")}
                    >
                      View AI Innings Summary
                    </button>
                  )}
                </aside>
              </div>
            )}

            {tab === "scorecard" && <ScorecardView scorecard={state} />}

            {tab === "predict" && (
              <div className="columns">
                <section className="panel" aria-label="Predict the next over">
                  <h2>Predict the next over</h2>
                  <p className="subtle">
                    Pick the runs bucket before the over starts. Exact match = <b>10 pts</b>, adjacent bucket = <b>3 pts</b>. Locked once the first ball of that over is bowled.
                  </p>

                  <form onSubmit={handlePredict} className="stackform">
                    <div className="two-col">
                      <label>
                        Innings
                        <select
                          value={predInnings}
                          onChange={(e) => setPredInnings(Number(e.target.value))}
                        >
                          <option value={1}>1st · {inn1?.team || "India"}</option>
                          <option value={2}>2nd · {inn2?.team || "Australia"}</option>
                        </select>
                      </label>
                      <label>
                        Over number (1–{state?.oversPerInnings || 5})
                        <input
                          type="number"
                          min="1"
                          max={state?.oversPerInnings || 5}
                          value={predOver}
                          onChange={(e) => setPredOver(Number(e.target.value))}
                        />
                      </label>
                    </div>

                    <fieldset className="bucket-grid">
                      <legend>Expected total runs in over {predOver}</legend>
                      {BUCKETS.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          className={`bucket-btn ${predBucket === b.id ? "active" : ""}`}
                          aria-pressed={predBucket === b.id}
                          onClick={() => setPredBucket(b.id)}
                        >
                          <strong>{b.label}</strong>
                          <span>{b.hint}</span>
                        </button>
                      ))}
                    </fieldset>

                    {isSelectedOverLocked && (
                      <p className="warn-text">
                        This over has already started and is locked. Select an upcoming over.
                      </p>
                    )}

                    <button
                      type="submit"
                      disabled={!user || predBusy || isSelectedOverLocked}
                    >
                      {!user
                        ? "Sign in to predict"
                        : predBusy
                          ? "Locking…"
                          : `Lock prediction: ${predBucket}`}
                    </button>
                  </form>
                </section>

                <aside className="panel" aria-label="My predictions">
                  <div className="panelhead">
                    <h2>My predictions</h2>
                    <span className="pill-tiny">Cycle #{state?.cycle || 1}</span>
                  </div>
                  {!user ? (
                    <div className="empty-inline">Sign in to track your predictions.</div>
                  ) : myPredictions.length === 0 ? (
                    <div className="empty-inline">
                      No predictions locked yet for this match cycle.
                    </div>
                  ) : (
                    <div className="pred-list">
                      {myPredictions.map((p) => (
                        <div className="pred-item" key={p.id}>
                          <div>
                            <strong>
                              Inn {p.innings} · Over {p.over}
                            </strong>
                            <small>Pick: {p.bucket}</small>
                          </div>
                          <div className="pred-score">
                            {p.scored ? (
                              <>
                                <span
                                  className={`pts-pill ${
                                    p.points === 10
                                      ? "exact"
                                      : p.points === 3
                                        ? "close"
                                        : "miss"
                                  }`}
                                >
                                  +{p.points} pts
                                </span>
                                <small>
                                  Actual: {p.actual_runs} ({p.actual_bucket})
                                </small>
                              </>
                            ) : (
                              <span className="pts-pill pending">Pending</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </aside>
              </div>
            )}

            {tab === "ask" && (
              <AskMatchPanel
                matchId={MATCH_ID}
                token={token}
                user={user}
                aiConfigured={Boolean(state?.aiConfigured ?? state?.groqConfigured)}
                onNotify={showNotice}
              />
            )}

            {tab === "chat" && (
              <section className="panel" aria-label="Fan chat">
                <div className="panelhead wrap">
                  <div>
                    <h2>Fan chat</h2>
                    <p className="subtle">
                      Realtime per match · 5 messages / 10 seconds · AI moderation enabled (HTTP 422)
                    </p>
                  </div>
                  <span className="pill-tiny">{chat.length} msgs</span>
                </div>

                <div className="chatlist" role="log" aria-live="polite">
                  {chat.length === 0 ? (
                    <div className="empty-inline">
                      No messages yet. Say hello to fellow fans!
                    </div>
                  ) : (
                    chat.map((c) => (
                      <div className="chatmsg" key={c.id}>
                        <b>{c.user_name}</b>
                        <span>{c.text || c.message}</span>
                        <small>
                          {c.created_at
                            ? new Date(
                                c.created_at.includes("T")
                                  ? c.created_at
                                  : `${c.created_at}Z`
                              ).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })
                            : ""}
                        </small>
                      </div>
                    ))
                  )}
                  <div ref={chatEndRef} />
                </div>

                <form className="inlineform" onSubmit={handleChatSend}>
                  <input
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    placeholder={
                      user
                        ? "Share your match take…"
                        : "Sign in to join the fan chat"
                    }
                    maxLength={300}
                    disabled={!user || chatBusy}
                    aria-label="Chat message"
                  />
                  <button
                    type="submit"
                    disabled={!user || chatBusy || !chatText.trim()}
                  >
                    {chatBusy ? "…" : "Send"}
                  </button>
                </form>
              </section>
            )}

            {tab === "leader" && (
              <section className="panel" aria-label="Prediction leaderboard">
                <div className="panelhead">
                  <div>
                    <h2>Prediction leaderboard</h2>
                    <p className="subtle">10 pts exact · 3 pts adjacent bucket</p>
                  </div>
                  <button type="button" className="ghost" onClick={refreshLeaderboard}>
                    Refresh
                  </button>
                </div>

                <div className="tablewrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Rank</th>
                        <th>Fan</th>
                        <th className="num">Points</th>
                        <th className="num">Exact (10)</th>
                        <th className="num">Close (3)</th>
                        <th className="num">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {leader.length === 0 ? (
                        <tr>
                          <td colSpan="6" className="muted-cell">
                            No predictions yet. Make a prediction before the next over starts!
                          </td>
                        </tr>
                      ) : (
                        leader.map((row) => (
                          <tr key={row.userId || row.name}>
                            <td className="strong-cell">#{row.rank}</td>
                            <td className="strong-cell">{row.name}</td>
                            <td className="num gold-text strong-cell">{row.points}</td>
                            <td className="num">{row.exactHits ?? row.correct ?? 0}</td>
                            <td className="num">{row.closeHits ?? 0}</td>
                            <td className="num">{row.totalPredictions ?? 0}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {tab === "admin" && user?.role === "admin" && (
              <AdminDesk
                matchId={MATCH_ID}
                token={token}
                simStatus={state?.simulator}
                currentInnings={state?.currentInnings || 1}
                onRefresh={refreshState}
                onNotify={showNotice}
              />
            )}
          </>
        )}

        {!user && (
          <section className="authbox panel" id="auth" aria-label="Sign in or sign up">
            <div>
              <h2>Join the match centre</h2>
              <p className="subtle">
                Sign in or create a fan account to chat, predict overs, and ask the AI match analyst.
              </p>
            </div>

            <form onSubmit={handleAuth} className="authform">
              {authMode === "signup" && (
                <input
                  placeholder="Full name"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  required
                  autoComplete="name"
                />
              )}
              <input
                type="email"
                placeholder="Email"
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                required
                autoComplete="email"
              />
              <input
                type="password"
                placeholder="Password (6+ chars)"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                required
                minLength={6}
                autoComplete={authMode === "signup" ? "new-password" : "current-password"}
              />
              <button type="submit" disabled={authBusy}>
                {authBusy
                  ? "Please wait…"
                  : authMode === "signup"
                    ? "Create fan account"
                    : "Sign in"}
              </button>
              <button
                type="button"
                className="linkbtn"
                onClick={() =>
                  setAuthMode(authMode === "login" ? "signup" : "login")
                }
              >
                {authMode === "login" ? "New here? Create account" : "Already have an account? Sign in"}
              </button>
              {authMode === "login" && (
                <button
                  type="button"
                  className="linkbtn"
                  onClick={handleResendVerification}
                  disabled={authBusy}
                >
                  Resend verification email
                </button>
              )}
            </form>
          </section>
        )}
      </main>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={tab === t.id ? "active" : ""}
            aria-current={tab === t.id ? "page" : undefined}
            onClick={() => setTab(t.id)}
          >
            <span className="m-icon" aria-hidden="true">{t.icon}</span>
            <span>{t.label}</span>
          </button>
        ))}
      </nav>

      <footer>
        <strong>KRIKBUZZ LIVE</strong>
        <span>Real-time cricket match centre · Native WS + Grounded Groq AI</span>
      </footer>
    </div>
  );
}
