import fs from "node:fs/promises";
import path from "node:path";
import { buildTimestampFields } from "../../util.mjs";

function createCounters() {
  return {
    errors: 0,
    replyFailures: 0,
    hostTimeouts: 0
  };
}

function createTimestamps() {
  return {
    lastErrorAt: null,
    lastErrorAtLocal: null,
    lastReplyFailureAt: null,
    lastReplyFailureAtLocal: null,
    lastHostTimeoutAt: null,
    lastHostTimeoutAtLocal: null
  };
}

export class RuntimeStatusTracker {
  constructor({
    statusFilePath,
    now = () => Date.now()
  }) {
    this.now = now;
    this.statusFilePath = statusFilePath;
    const started = buildTimestampFields(this.now());
    this.startedAt = started.utc;
    this.startedAtLocal = started.local;
    this.counters = createCounters();
    this.timestamps = createTimestamps();
    this.host = {
      connected: false
    };
    this.loops = {
      subscribe: "idle",
      poll: "disabled"
    };
    this.writeChain = Promise.resolve();
  }

  setHostConnected(connected) {
    this.host.connected = Boolean(connected);
  }

  setLoopState(loopName, state) {
    if (!["subscribe", "poll"].includes(loopName)) {
      return;
    }
    this.loops[loopName] = state;
  }

  recordError() {
    this.counters.errors += 1;
    const timestamp = buildTimestampFields(this.now());
    this.timestamps.lastErrorAt = timestamp.utc;
    this.timestamps.lastErrorAtLocal = timestamp.local;
  }

  recordReplyFailure() {
    this.counters.replyFailures += 1;
    const timestamp = buildTimestampFields(this.now());
    this.timestamps.lastReplyFailureAt = timestamp.utc;
    this.timestamps.lastReplyFailureAtLocal = timestamp.local;
  }

  recordHostTimeout() {
    this.counters.hostTimeouts += 1;
    const timestamp = buildTimestampFields(this.now());
    this.timestamps.lastHostTimeoutAt = timestamp.utc;
    this.timestamps.lastHostTimeoutAtLocal = timestamp.local;
  }

  buildSnapshot({
    sessionStore = null
  } = {}) {
    const sessions = sessionStore?.sessions ? Array.from(sessionStore.sessions.values()) : [];
    const updated = buildTimestampFields(this.now());
    return {
      startedAt: this.startedAt,
      startedAtLocal: this.startedAtLocal,
      statusFilePath: this.statusFilePath,
      host: {
        connected: this.host.connected
      },
      loops: {
        subscribe: this.loops.subscribe,
        poll: this.loops.poll
      },
      sessions: {
        activeCount: sessions.length,
        queuedConversationCount: sessions.filter((session) => session.queue.length > 0 || session.processingPromise).length,
        pendingUserInputCount: sessions.filter((session) => session.pendingUserInputRequest).length,
        activeSessions: sessions
          .slice(0, 20)
          .map((session) => ({
            conversationKey: session.conversationKey,
            threadId: session.threadId || null,
            state: session.state,
            queuedTurnCount: session.queue.length,
            pendingUserInput: Boolean(session.pendingUserInputRequest),
            lastReplyOk: session.replyDeliveries?.at?.(-1)?.ok ?? null
          }))
      },
      counters: {
        ...this.counters
      },
      timestamps: {
        ...this.timestamps
      },
      updatedAt: updated.utc,
      updatedAtLocal: updated.local
    };
  }

  async writeSnapshot(context = {}) {
    if (!this.statusFilePath) {
      return;
    }
    const snapshot = this.buildSnapshot(context);
    const target = this.statusFilePath;
    const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, payload, "utf8");
      });
    await this.writeChain;
  }
}
