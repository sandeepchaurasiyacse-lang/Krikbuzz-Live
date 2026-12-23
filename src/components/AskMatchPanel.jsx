import React, { useEffect, useRef, useState } from "react";
import { apiRequest } from "../api.js";

const QUICK_QUESTIONS = [
  "Who is the top scorer?",
  "What is the current score and run rate?",
  "Who has taken the most wickets?",
  "What happened on the last ball?",
  "How many fours and sixes have been hit?",
  "What will the weather be tomorrow?",
];

export function AskMatchPanel({ matchId, token, user, openaiConfigured, onNotify }) {
  const [question, setQuestion] = useState("Who is the top scorer?");
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(false);
  const recognitionRef = useRef(null);

  useEffect(() => {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    setVoiceSupported(Boolean(SpeechRecognition));
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  async function submitQuestion(textToAsk) {
    const q = String(textToAsk ?? question).trim();
    if (!q) return;
    if (!user) {
      onNotify?.("Please sign in to ask the match assistant.", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest(`/matches/${matchId}/ask`, {
        method: "POST",
        token,
        body: JSON.stringify({ question: q }),
      });
      setHistory((prev) => [
        {
          id: Date.now(),
          question: q,
          answer: res.answer,
          source: res.source,
          ts: new Date().toLocaleTimeString(),
        },
        ...prev.slice(0, 9),
      ]);
      setQuestion("");
    } catch (err) {
      onNotify?.(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  function handleVoiceToggle() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      onNotify?.("Voice input is not supported in this browser.", "error");
      return;
    }
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setListening(false);
      return;
    }

    const rec = new SpeechRecognition();
    rec.lang = "en-IN";
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    recognitionRef.current = rec;

    let finalTranscript = "";
    rec.onstart = () => setListening(true);
    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const text = event.results[i][0].transcript;
        if (event.results[i].isFinal) finalTranscript += text;
        else interim += text;
      }
      setQuestion((finalTranscript || interim).trim());
    };
    rec.onerror = () => {
      setListening(false);
      onNotify?.("Could not capture voice audio. Check microphone permissions.", "error");
    };
    rec.onend = () => {
      setListening(false);
      if (finalTranscript.trim()) {
        submitQuestion(finalTranscript.trim());
      }
    };
    rec.start();
  }

  function speakAnswer(text) {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-IN";
    utter.rate = 1.02;
    window.speechSynthesis.speak(utter);
  }

  return (
    <section className="panel narrow" aria-label="Ask the match AI assistant">
      <div className="panelhead wrap">
        <div>
          <h2>Ask the match</h2>
          <p className="subtle">
            Strictly grounded in stored ball-by-ball data. Never invents stats; refuses unsupported questions.
          </p>
        </div>
        <span className={`pill-mode ${openaiConfigured ? "openai" : ""}`}>
          {openaiConfigured ? "OpenAI + Numeric Guard" : "Grounded Local Engine"}
        </span>
      </div>

      <div className="chip-row" aria-label="Suggested questions">
        {QUICK_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            className="chip-btn"
            disabled={busy}
            onClick={() => {
              setQuestion(q);
              if (user) submitQuestion(q);
            }}
          >
            {q}
          </button>
        ))}
      </div>

      <form
        className="stackform"
        onSubmit={(e) => {
          e.preventDefault();
          submitQuestion(question);
        }}
      >
        <label htmlFor="ask-input">Your question</label>
        <div className="ask-input-wrap">
          <textarea
            id="ask-input"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              user
                ? "Ask e.g. Who is the top scorer? or What happened on the last ball?"
                : "Sign in to ask the match assistant"
            }
            maxLength={500}
            disabled={!user || busy}
          />
        </div>
        <div className="btn-row">
          <button type="submit" disabled={!user || busy || !question.trim()}>
            {busy ? "Analyzing match data…" : "Ask match assistant"}
          </button>
          <button
            type="button"
            className={`secondary voice-btn ${listening ? "listening" : ""}`}
            onClick={handleVoiceToggle}
            disabled={!user || busy || !voiceSupported}
            aria-pressed={listening}
            title={
              voiceSupported
                ? "Ask using your microphone"
                : "Voice recognition unavailable in this browser"
            }
          >
            {listening ? "● Listening… (tap to stop)" : "🎤 Voice Ask"}
          </button>
        </div>
      </form>

      {!voiceSupported && (
        <p className="hint">
          Voice input requires a browser supporting the Web Speech API (Chrome, Edge, Safari).
        </p>
      )}

      <div className="qa-history" aria-live="polite">
        {history.length === 0 ? (
          <div className="empty-inline">
            Ask a question above to query the live match records.
          </div>
        ) : (
          history.map((item) => (
            <article className="answer" key={item.id}>
              <div className="answer-meta">
                <strong>Q: {item.question}</strong>
                <span>{item.ts}</span>
              </div>
              <p>{item.answer}</p>
              <div className="answer-foot">
                <span className="pill-tiny">Grounded · {item.source}</span>
                {"speechSynthesis" in window && (
                  <button
                    type="button"
                    className="linkbtn small"
                    onClick={() => speakAnswer(item.answer)}
                  >
                    Read aloud
                  </button>
                )}
              </div>
            </article>
          ))
        )}
      </div>
    </section>
  );
}
