const API_BASE = "/api";
const SNAPSHOT_KEY = "kb_offline_snapshot_v2";

export async function apiRequest(path, { token, ...opts } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function saveOfflineSnapshot(matchId, payload) {
  try {
    localStorage.setItem(
      `${SNAPSHOT_KEY}:${matchId}`,
      JSON.stringify({ savedAt: new Date().toISOString(), payload })
    );
  } catch {
    // Storage quota exceeded — ignore gracefully
  }
}

export function loadOfflineSnapshot(matchId) {
  try {
    const raw = localStorage.getItem(`${SNAPSHOT_KEY}:${matchId}`);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
