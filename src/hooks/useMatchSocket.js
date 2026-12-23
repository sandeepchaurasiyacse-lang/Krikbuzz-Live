import { useEffect, useRef, useState } from "react";

/**
 * Connects to native WebSocket endpoint `/ws?matchId=<id>&since=<lastSeq>`.
 * Automatically reconnects with exponential backoff and sends its exact lastSeq
 * so the server replays every missed ball in order before streaming live ones.
 */
export function useMatchSocket({
  matchId = "demo",
  initialSeq = 0,
  onBall,
  onCommentary,
  onChat,
  onPredictionScored,
  onInningsSummary,
  onCycleReset,
}) {
  const [status, setStatus] = useState("connecting"); // connecting | live | reconnecting | offline
  const [lastSeq, setLastSeq] = useState(initialSeq);
  const lastSeqRef = useRef(initialSeq);
  const handlersRef = useRef({});
  const reconnectAttemptRef = useRef(0);
  const timerRef = useRef(null);
  const wsRef = useRef(null);
  const closedByUserRef = useRef(false);

  handlersRef.current = {
    onBall,
    onCommentary,
    onChat,
    onPredictionScored,
    onInningsSummary,
    onCycleReset,
  };

  useEffect(() => {
    if (initialSeq > lastSeqRef.current) {
      lastSeqRef.current = initialSeq;
      setLastSeq(initialSeq);
    }
  }, [initialSeq]);

  useEffect(() => {
    closedByUserRef.current = false;

    const connect = () => {
      if (closedByUserRef.current) return;
      if (!navigator.onLine) {
        setStatus("offline");
        return;
      }

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/ws?matchId=${encodeURIComponent(
        matchId
      )}&since=${lastSeqRef.current}`;

      setStatus(reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting");

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttemptRef.current = 0;
        setStatus("live");
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === "ball") {
          const seq = Number(msg.seq);
          if (Number.isFinite(seq) && seq > lastSeqRef.current) {
            lastSeqRef.current = seq;
            setLastSeq(seq);
          }
          handlersRef.current.onBall?.(msg);
        } else if (msg.type === "commentary") {
          handlersRef.current.onCommentary?.(msg);
        } else if (msg.type === "chat") {
          handlersRef.current.onChat?.(msg);
        } else if (msg.type === "prediction:scored") {
          handlersRef.current.onPredictionScored?.(msg);
        } else if (msg.type === "innings:summary") {
          handlersRef.current.onInningsSummary?.(msg);
        } else if (msg.type === "match:cycle") {
          handlersRef.current.onCycleReset?.(msg);
        }
      };

      ws.onclose = () => {
        if (!closedByUserRef.current) {
          scheduleReconnect();
        }
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    };

    const scheduleReconnect = () => {
      if (closedByUserRef.current) return;
      if (!navigator.onLine) {
        setStatus("offline");
        return;
      }
      reconnectAttemptRef.current += 1;
      setStatus("reconnecting");
      const delay = Math.min(8000, 600 * Math.pow(1.6, reconnectAttemptRef.current));
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(connect, delay);
    };

    const handleOnline = () => {
      reconnectAttemptRef.current = 0;
      connect();
    };
    const handleOffline = () => {
      clearTimeout(timerRef.current);
      setStatus("offline");
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    connect();

    return () => {
      closedByUserRef.current = true;
      clearTimeout(timerRef.current);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
    };
  }, [matchId]);

  const forceReconnect = () => {
    try {
      wsRef.current?.close();
    } catch {
      // ignore
    }
  };

  return { status, lastSeq, forceReconnect };
}
