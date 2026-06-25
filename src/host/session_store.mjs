export function deriveConversationKey(event) {
  const chatId = String(event?.chatId ?? "").trim();
  const rootId = String(event?.rootId ?? "").trim();
  const parentId = String(event?.parentId ?? "").trim();
  const threadId = String(event?.threadId ?? "").trim();
  const messageId = String(event?.messageId ?? "").trim();
  if (chatId && rootId) {
    return `${chatId}:${rootId}`;
  }
  if (chatId && parentId) {
    return `${chatId}:${parentId}`;
  }
  if (chatId && threadId) {
    return `${chatId}:${threadId}`;
  }
  if (chatId && messageId) {
    return `${chatId}:${messageId}`;
  }
  return chatId;
}

function normalizeKey(value) {
  return String(value ?? "").trim();
}

function buildEventMatchOrder(event) {
  return [
    ["rootId", normalizeKey(event?.rootId)],
    ["parentId", normalizeKey(event?.parentId)],
    ["threadId", normalizeKey(event?.threadId)],
    ["messageId", normalizeKey(event?.messageId)]
  ].filter(([, value]) => value);
}

function clipPersistedText(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) {
    return "";
  }
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function normalizePersistedTurn(turn) {
  if (!turn || typeof turn !== "object") {
    return null;
  }
  const userText = clipPersistedText(turn.userText, 1200);
  const assistantText = clipPersistedText(turn.assistantText, 1600);
  if (!userText && !assistantText) {
    return null;
  }
  return {
    messageId: normalizeKey(turn.messageId) || null,
    userText,
    assistantText,
    recordedAt: Number(turn.recordedAt) || null
  };
}

export function createSessionRecord(conversationKey, now = Date.now()) {
  return {
    conversationKey,
    modeId: null,
    threadId: null,
    state: "idle",
    queue: [],
    pendingUserInputRequest: null,
    lastActivityAt: now,
    activeMessageId: null,
    activeEventAnchor: null,
    processedMessageIds: [],
    replyDeliveries: [],
    recentTurns: [],
    recoveredRecentTurns: false,
    processingPromise: null,
    skipCurrentTurnReply: false
  };
}

export class SessionStore {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.sessions = new Map();
    this.threadIndex = new Map();
    this.aliases = new Map();
  }

  resolveConversationKey(conversationKey) {
    let key = normalizeKey(conversationKey);
    if (!key) {
      return "";
    }
    const visited = new Set();
    while (this.aliases.has(key) && !visited.has(key)) {
      visited.add(key);
      key = this.aliases.get(key);
    }
    return key;
  }

  getByConversationKey(conversationKey) {
    const key = this.resolveConversationKey(conversationKey);
    return key ? this.sessions.get(key) || null : null;
  }

  getOrCreate(conversationKey) {
    const key = this.resolveConversationKey(conversationKey) || normalizeKey(conversationKey);
    let session = this.sessions.get(key);
    if (!session) {
      session = createSessionRecord(key, this.now());
      this.sessions.set(key, session);
    }
    session.lastActivityAt = this.now();
    return session;
  }

  attachThreadId(conversationKey, threadId) {
    const id = normalizeKey(threadId);
    if (!id) {
      return;
    }
    const session = this.getOrCreate(conversationKey);
    if (session.threadId && session.threadId !== id) {
      this.threadIndex.delete(session.threadId);
    }
    session.threadId = id;
    this.threadIndex.set(id, session.conversationKey);
  }

  getByThreadId(threadId) {
    const conversationKey = this.resolveConversationKey(this.threadIndex.get(normalizeKey(threadId)));
    return conversationKey ? this.sessions.get(conversationKey) || null : null;
  }

  clearThreadId(threadId) {
    const id = normalizeKey(threadId);
    const conversationKey = this.resolveConversationKey(this.threadIndex.get(id));
    if (!conversationKey) {
      return;
    }
    const session = this.sessions.get(conversationKey);
    if (session?.threadId === id) {
      session.threadId = null;
    }
    this.threadIndex.delete(id);
  }

  hasProcessedMessage(messageId) {
    const id = normalizeKey(messageId);
    if (!id) {
      return false;
    }
    for (const session of this.sessions.values()) {
      if (session.processedMessageIds?.includes(id)) {
        return true;
      }
    }
    return false;
  }

  recordProcessedMessage(conversationKey, messageId, maxItems = 100) {
    const id = normalizeKey(messageId);
    const session = this.getByConversationKey(conversationKey);
    if (!id || !session) {
      return;
    }
    const existing = Array.isArray(session.processedMessageIds) ? session.processedMessageIds : [];
    session.processedMessageIds = [...existing.filter((item) => item !== id), id].slice(-maxItems);
  }

  recordReplyDelivery(conversationKey, delivery) {
    const session = this.getByConversationKey(conversationKey);
    if (!session) {
      return;
    }
    const existing = Array.isArray(session.replyDeliveries) ? session.replyDeliveries : [];
    session.replyDeliveries = [...existing, {
      messageId: normalizeKey(delivery?.messageId),
      ok: Boolean(delivery?.ok),
      kind: String(delivery?.kind || ""),
      deliveredAt: Date.now()
    }].slice(-50);
  }

  recordConversationTurn(conversationKey, turn, maxItems = 6) {
    const session = this.getByConversationKey(conversationKey);
    if (!session || !turn) {
      return;
    }
    const normalized = normalizePersistedTurn(turn);
    if (!normalized) {
      return;
    }
    const limit = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : 6;
    const existing = Array.isArray(session.recentTurns) ? session.recentTurns : [];
    session.recentTurns = [...existing, normalized].slice(-limit);
  }

  findPendingSessionForEvent(event) {
    const chatId = normalizeKey(event?.chatId);
    if (!chatId) {
      return null;
    }
    const matchOrder = buildEventMatchOrder(event);
    if (!matchOrder.length) {
      return null;
    }
    const candidates = [];
    for (const session of this.sessions.values()) {
      const pending = session.pendingUserInputRequest;
      if (!pending || normalizeKey(pending.chatId) !== chatId) {
        continue;
      }
      const candidateIds = new Set(
        Array.isArray(pending.candidateIds)
          ? pending.candidateIds.map((item) => normalizeKey(item)).filter(Boolean)
          : []
      );
      if (!candidateIds.size) {
        continue;
      }
      for (let index = 0; index < matchOrder.length; index += 1) {
        const [matchedBy, matchValue] = matchOrder[index];
        if (candidateIds.has(matchValue)) {
          candidates.push({ session, matchedBy, rank: index });
          break;
        }
      }
    }
    if (!candidates.length) {
      return null;
    }
    candidates.sort((left, right) => left.rank - right.rank);
    const bestRank = candidates[0].rank;
    const strongestMatches = candidates.filter((item) => item.rank === bestRank);
    return strongestMatches.length === 1 ? strongestMatches[0] : null;
  }

  resolveSessionForEvent(event) {
    const conversationKey = deriveConversationKey(event);
    const pendingMatch = this.findPendingSessionForEvent(event);
    if (pendingMatch?.session) {
      pendingMatch.session.lastActivityAt = this.now();
      return {
        session: pendingMatch.session,
        conversationKey: pendingMatch.session.conversationKey,
        created: false,
        matchedPending: true,
        matchedBy: pendingMatch.matchedBy
      };
    }
    const directSession = this.getByConversationKey(conversationKey);
    if (directSession) {
      directSession.lastActivityAt = this.now();
      return { session: directSession, conversationKey, created: false, matchedPending: false, matchedBy: null };
    }
    return {
      session: this.getOrCreate(conversationKey),
      conversationKey,
      created: true,
      matchedPending: false,
      matchedBy: null
    };
  }

  moveConversationKey(oldKey, newKey, options = {}) {
    const preserveAlias = options.preserveAlias !== false;
    const fromKey = normalizeKey(oldKey);
    const toKey = normalizeKey(newKey);
    const canonicalFromKey = this.resolveConversationKey(fromKey);
    const canonicalToKey = this.resolveConversationKey(toKey) || toKey;
    if (!fromKey || !toKey || canonicalFromKey === canonicalToKey) {
      const session = this.sessions.get(canonicalFromKey) || null;
      if (session && preserveAlias && fromKey && toKey && fromKey !== toKey) {
        this.aliases.set(fromKey, canonicalToKey);
      }
      return { moved: false, conflict: false, session };
    }
    const session = this.sessions.get(canonicalFromKey);
    if (!session) {
      return { moved: false, conflict: false, session: null };
    }
    if (this.sessions.has(canonicalToKey)) {
      return { moved: false, conflict: true, session };
    }
    this.sessions.delete(canonicalFromKey);
    session.conversationKey = toKey;
    this.sessions.set(toKey, session);
    if (session.threadId) {
      this.threadIndex.set(session.threadId, toKey);
    }
    if (preserveAlias) {
      this.aliases.set(canonicalFromKey, toKey);
      if (fromKey !== canonicalFromKey) {
        this.aliases.set(fromKey, toKey);
      }
    }
    return { moved: true, conflict: false, session };
  }

  reapIdleSessions(idleTtlMs) {
    const ttlMs = Number(idleTtlMs);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.#pruneAliases();
      return [];
    }
    const now = this.now();
    const reaped = [];
    for (const [conversationKey, session] of this.sessions.entries()) {
      const expired = now - session.lastActivityAt >= ttlMs;
      const idle = session.state === "idle"
        && !session.pendingUserInputRequest
        && !session.processingPromise
        && session.queue.length === 0;
      if (!expired || !idle) {
        continue;
      }
      for (const [threadId, indexedKey] of this.threadIndex.entries()) {
        if (this.resolveConversationKey(indexedKey) === conversationKey) {
          this.threadIndex.delete(threadId);
        }
      }
      this.sessions.delete(conversationKey);
      reaped.push({ conversationKey, threadId: session.threadId });
    }
    this.#pruneAliases();
    return reaped;
  }

  #pruneAliases() {
    for (const [from, to] of this.aliases.entries()) {
      const canonical = this.resolveConversationKey(to);
      if (!canonical || !this.sessions.has(canonical)) {
        this.aliases.delete(from);
      }
    }
  }

  exportSnapshot() {
    return {
      version: 2,
      sessions: Array.from(this.sessions.values()).map((session) => ({
        conversationKey: session.conversationKey,
        modeId: session.modeId,
        threadId: session.threadId,
        state: session.pendingUserInputRequest ? "awaiting_user_input" : "idle",
        lastActivityAt: session.lastActivityAt,
        pendingUserInputRequest: session.pendingUserInputRequest ? {
          kind: session.pendingUserInputRequest.kind,
          chatId: session.pendingUserInputRequest.chatId,
          candidateIds: session.pendingUserInputRequest.candidateIds || [],
          createdAt: session.pendingUserInputRequest.createdAt || null,
          expiresAt: session.pendingUserInputRequest.expiresAt || null
        } : null,
        processedMessageIds: session.processedMessageIds || [],
        replyDeliveries: session.replyDeliveries || [],
        recentTurns: session.recentTurns || []
      })),
      aliases: Array.from(this.aliases.entries())
    };
  }

  importSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.sessions)) {
      return;
    }
    this.sessions.clear();
    this.threadIndex.clear();
    this.aliases.clear();
    for (const item of snapshot.sessions) {
      const key = normalizeKey(item?.conversationKey);
      if (!key) {
        continue;
      }
      const session = createSessionRecord(key, Number(item.lastActivityAt) || this.now());
      session.modeId = normalizeKey(item.modeId) || null;
      session.threadId = normalizeKey(item.threadId) || null;
      session.pendingUserInputRequest = null;
      session.state = "idle";
      session.processedMessageIds = Array.isArray(item.processedMessageIds)
        ? item.processedMessageIds.map(normalizeKey).filter(Boolean)
        : [];
      session.replyDeliveries = Array.isArray(item.replyDeliveries) ? item.replyDeliveries : [];
      session.recentTurns = Array.isArray(item.recentTurns)
        ? item.recentTurns.map(normalizePersistedTurn).filter(Boolean).slice(-20)
        : [];
      session.recoveredRecentTurns = session.recentTurns.length > 0;
      this.sessions.set(key, session);
      if (session.threadId) {
        this.threadIndex.set(session.threadId, key);
      }
    }
    if (Array.isArray(snapshot.aliases)) {
      for (const [from, to] of snapshot.aliases) {
        const source = normalizeKey(from);
        const target = normalizeKey(to);
        if (source && target) {
          this.aliases.set(source, target);
        }
      }
    }
    this.#pruneAliases();
  }
}
