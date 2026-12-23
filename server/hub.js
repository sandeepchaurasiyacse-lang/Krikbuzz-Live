import crypto from "node:crypto";

/**
 * RealtimeHub manages native WebSocket clients per match room with:
 * - Guaranteed replay-before-live ordering using `since=<seq>`
 * - Zero duplicate balls and strictly ascending `seq`
 * - Single JSON serialization per broadcast for fast fan-out (50–10k+ clients)
 * - Optional Redis pub/sub scaling across multiple server instances (G1)
 */
export class RealtimeHub {
  constructor({ redisUrl = process.env.REDIS_URL || "" } = {}) {
    this.rooms = new Map(); // matchId -> Set<client>
    this.clients = new Set();
    this.instanceId = crypto.randomUUID();
    this.redisEnabled = false;
    this.redisPub = null;
    this.redisSub = null;
    this.channel = "krikbuzz:match-events";

    if (redisUrl) {
      this._initRedis(redisUrl).catch((err) => {
        console.warn("[hub] Redis pub/sub unavailable, running in-memory mode:", err.message);
      });
    }
  }

  async _initRedis(redisUrl) {
    // Dynamic import so Redis is strictly optional when REDIS_URL is unset
    const { default: Redis } = await import("ioredis");
    this.redisPub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    this.redisSub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    await Promise.all([this.redisPub.connect(), this.redisSub.connect()]);
    await this.redisSub.subscribe(this.channel);
    this.redisSub.on("message", (_channel, raw) => {
      try {
        const envelope = JSON.parse(raw);
        if (envelope.instanceId === this.instanceId) return; // already broadcast locally
        this._deliverLocal(envelope.matchId, envelope.payload, envelope.serialized);
      } catch (err) {
        console.warn("[hub] Failed to parse Redis pub/sub message:", err.message);
      }
    });
    this.redisEnabled = true;
    console.log(`[hub] Redis pub/sub enabled on ${this.channel} (instance ${this.instanceId.slice(0, 8)})`);
  }

  _getRoom(matchId) {
    const key = String(matchId);
    if (!this.rooms.has(key)) {
      this.rooms.set(key, new Set());
    }
    return this.rooms.get(key);
  }

  attach(ws, matchId, sinceSeq, getMissedBalls) {
    const roomId = String(matchId || "demo");
    const since = Math.max(0, Number.isFinite(Number(sinceSeq)) ? Math.floor(Number(sinceSeq)) : 0);

    const client = {
      ws,
      matchId: roomId,
      lastSeq: since,
      replaying: true,
      pending: [],
      isAlive: true,
    };

    this.clients.add(client);
    this._getRoom(roomId).add(client);

    ws.on("pong", () => {
      client.isAlive = true;
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg?.type === "ping") {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          }
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    const cleanup = () => {
      this.clients.delete(client);
      const room = this.rooms.get(roomId);
      if (room) {
        room.delete(client);
        if (room.size === 0) this.rooms.delete(roomId);
      }
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    // Replay-before-live phase:
    // Any live events published during this synchronous query are queued in `client.pending`,
    // then flushed strictly after missed balls with seq > client.lastSeq.
    try {
      const missed = getMissedBalls(roomId, since);
      for (const ball of missed) {
        const seq = Number(ball.seq);
        if (seq > client.lastSeq && ws.readyState === 1) {
          ws.send(JSON.stringify(ball));
          client.lastSeq = seq;
        }
      }

      // Flush any events queued while replaying
      if (client.pending.length > 0) {
        client.pending.sort((a, b) => (a.payload.seq || 0) - (b.payload.seq || 0));
        for (const item of client.pending) {
          if (item.payload.type === "ball") {
            const seq = Number(item.payload.seq);
            if (seq <= client.lastSeq) continue;
            client.lastSeq = seq;
          }
          if (ws.readyState === 1) ws.send(item.serialized);
        }
        client.pending.length = 0;
      }
    } finally {
      client.replaying = false;
    }

    return client;
  }

  _deliverLocal(matchId, payload, serialized) {
    const room = this.rooms.get(String(matchId));
    if (!room || room.size === 0) return;

    const isBall = payload?.type === "ball";
    const ballSeq = isBall ? Number(payload.seq) : 0;

    for (const client of room) {
      if (client.ws.readyState !== 1) continue;
      if (client.replaying) {
        client.pending.push({ payload, serialized });
        continue;
      }
      if (isBall) {
        if (ballSeq <= client.lastSeq) continue;
        client.lastSeq = ballSeq;
      }
      client.ws.send(serialized);
    }
  }

  broadcast(matchId, payload) {
    const roomId = String(matchId);
    const serialized = JSON.stringify(payload);
    // Deliver locally immediately for sub-millisecond latency
    this._deliverLocal(roomId, payload, serialized);

    // Fan out to peer instances via Redis pub/sub when enabled (G1)
    if (this.redisEnabled && this.redisPub) {
      const envelope = JSON.stringify({
        instanceId: this.instanceId,
        matchId: roomId,
        payload,
        serialized,
      });
      this.redisPub.publish(this.channel, envelope).catch((err) => {
        console.warn("[hub] Redis publish failed:", err.message);
      });
    }
  }

  getViewerCount(matchId) {
    return this.rooms.get(String(matchId))?.size || 0;
  }

  getStats() {
    const rooms = {};
    for (const [id, set] of this.rooms.entries()) {
      rooms[id] = set.size;
    }
    return {
      totalConnections: this.clients.size,
      redisEnabled: this.redisEnabled,
      instanceId: this.instanceId.slice(0, 8),
      rooms,
    };
  }

  startHeartbeat(intervalMs = 25000) {
    this._heartbeat = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          // ignore
        }
      }
    }, intervalMs);
    this._heartbeat.unref?.();
  }

  async close() {
    if (this._heartbeat) clearInterval(this._heartbeat);
    for (const client of this.clients) {
      try {
        client.ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.rooms.clear();
    if (this.redisPub) await this.redisPub.quit().catch(() => {});
    if (this.redisSub) await this.redisSub.quit().catch(() => {});
  }
}
