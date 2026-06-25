import { buildUserInput, isThreadMissingError, isTurnTimeoutError } from "./codex_host.mjs";
import { RuntimeStatusSync } from "./runtime_status_sync.mjs";
import { SessionSnapshotPersistence } from "./session_snapshot_persistence.mjs";
import {
  buildFeishuImageContext,
  collectFeishuImageResources,
  collectFeishuRawCardMessageIds,
  FEISHU_IMAGE_CONTEXT_LIMITS
} from "../domain/context/feishu_image_context.mjs";
import {
  FEISHU_IMAGE_PROCESSING_OPTIONS,
  prepareFeishuImageForInput,
  pruneFeishuImageCache
} from "../domain/context/feishu_image_pipeline.mjs";
import { createPendingRequest, formatQuestionBlock, mapTextToElicitationContent, resolvePendingRequest } from "../orchestration/user_input_flow.mjs";
import { isAllowedMcpServerRequest, isAutoApprovedMcpToolCall } from "../orchestration/host_request_policy.mjs";
import { detectMetaIntent } from "./meta_intent.mjs";
import { resolveMode, resolveModeForEvent } from "../modes/registry.mjs";

function buildEventAnchor(event) {
  return {
    chatId: String(event?.chatId ?? "").trim(),
    messageId: String(event?.messageId ?? "").trim(),
    sourceMessageId: String(event?.messageId ?? "").trim(),
    activeMessageId: String(event?.messageId ?? "").trim(),
    threadId: String(event?.threadId ?? "").trim(),
    rootId: String(event?.rootId ?? "").trim(),
    parentId: String(event?.parentId ?? "").trim()
  };
}

function buildTurnContext(mode, event) {
  return [
    mode.buildTurnContext?.(event),
    "Keep the final reply concise and suitable for Feishu."
  ].filter(Boolean).join(" ");
}

export class FeishuAgentService {
  constructor({
    config,
    logger,
    adapter,
    host,
    sessionStore,
    runtimeStatus
  }) {
    this.config = config;
    this.logger = logger;
    this.adapter = adapter;
    this.host = host;
    this.sessionStore = sessionStore;
    this.runtimeStatus = runtimeStatus;
    this.runtimeStatusSync = new RuntimeStatusSync({ runtimeStatus, host, adapter, sessionStore });
    this.sessionPersistence = new SessionSnapshotPersistence({
      persistenceFile: config.session.persistenceFile,
      sessionStore,
      logger,
      idleTtlMs: config.session.idleTtlMs
    });
    this.sessionReaperHandle = null;
    this.imageCachePruneHandle = null;
    this.runtimeStatusHandle = null;
  }

  async start() {
    await this.sessionPersistence.load();
    await this.#pruneImageCache();
    await this.host.start();
    this.host.requestHandlers = {
      onToolRequestUserInput: (params) => this.#handleToolRequestUserInput(params),
      onMcpServerElicitationRequest: (params) => this.#handleMcpServerElicitationRequest(params)
    };
    await this.adapter.start((event) => this.handleAdapterEvent(event));
    this.#startSessionReaper();
    this.#startImageCachePruner();
    this.#startRuntimeStatusWriter();
    await this.#syncRuntimeStatus();
    await this.logger.lifecycle("info", "Feishu Codex agent service started", {
      mode: this.config.mode,
      capabilityProfile: this.config.capabilityProfile
    });
  }

  async stop() {
    if (this.sessionReaperHandle) {
      clearInterval(this.sessionReaperHandle);
      this.sessionReaperHandle = null;
    }
    if (this.runtimeStatusHandle) {
      clearInterval(this.runtimeStatusHandle);
      this.runtimeStatusHandle = null;
    }
    if (this.imageCachePruneHandle) {
      clearInterval(this.imageCachePruneHandle);
      this.imageCachePruneHandle = null;
    }
    await this.sessionPersistence.persist();
    await Promise.allSettled([this.adapter.stop(), this.host.stop()]);
    await this.#syncRuntimeStatus();
  }

  async handleAdapterEvent(event) {
    if (!event?.messageId || this.sessionStore.hasProcessedMessage(event.messageId)) {
      return;
    }
    const { session } = this.sessionStore.resolveSessionForEvent(event);
    session.activeMessageId = event.messageId;
    session.activeEventAnchor = buildEventAnchor(event);

    if (session.pendingUserInputRequest) {
      this.sessionStore.recordProcessedMessage(session.conversationKey, event.messageId, this.config.session.processedMessageWindow);
      const resolved = resolvePendingRequest(session, event.text);
      await this.logger.host("info", "resolved pending user input from Feishu", {
        conversationKey: session.conversationKey,
        messageId: event.messageId,
        resolved
      });
      await this.sessionPersistence.persist();
      await this.#syncRuntimeStatus();
      return;
    }

    session.queue.push(event);
    if (!session.processingPromise) {
      session.processingPromise = this.#drainSessionQueue(session)
        .finally(() => {
          session.processingPromise = null;
        });
    }
    await session.processingPromise;
  }

  async #drainSessionQueue(session) {
    while (session.queue.length) {
      const event = session.queue.shift();
      try {
        await this.#processTurn(session, event);
      } catch (error) {
        this.runtimeStatus?.recordError();
        await this.logger.host("error", "failed to process Feishu event", {
          conversationKey: session.conversationKey,
          messageId: event?.messageId,
          error: error instanceof Error ? error.stack || error.message : String(error)
        });
        await this.#reply(session, event, "当前处理失败，请稍后重试。", { kind: "failure" });
      } finally {
        session.state = session.pendingUserInputRequest ? "awaiting_user_input" : "idle";
        this.sessionStore.recordProcessedMessage(session.conversationKey, event?.messageId, this.config.session.processedMessageWindow);
        await this.sessionPersistence.persist();
        await this.#syncRuntimeStatus();
      }
    }
  }

  async #processTurn(session, event) {
    session.state = "turn_running";
    session.activeMessageId = event.messageId;
    session.activeEventAnchor = buildEventAnchor(event);
    const modeId = resolveModeForEvent(event, this.config, session.modeId);
    session.modeId = modeId;
    const mode = resolveMode(modeId);
    const metaIntent = detectMetaIntent(event.text);
    const localReply = mode.handleMetaIntent?.(metaIntent, { config: this.config, event, session });
    if (localReply) {
      await this.#reply(session, event, localReply, { kind: "plain", replyStyle: mode.defaultReplyStyle });
      this.sessionStore.recordConversationTurn(session.conversationKey, {
        messageId: event.messageId,
        userText: event.text,
        assistantText: localReply
      }, this.config.session.recentTurnWindow);
      return;
    }

    const threadId = await this.#ensureThread(session, mode);
    const turnContext = await this.#buildTurnContextBundle(session, mode, event);
    const input = buildUserInput(event, session.conversationKey, {
      mentionConfig: this.config.feishuAdapter,
      extraContext: turnContext.text,
      session,
      imageInputItems: turnContext.imageInputItems
    });
    const result = await this.#runTurnWithRecovery(session, mode, { threadId, input, event });
    session.recoveredRecentTurns = false;
    if (session.skipCurrentTurnReply) {
      session.skipCurrentTurnReply = false;
      return;
    }
    await this.#reply(session, event, result.text, { kind: "plain", replyStyle: mode.defaultReplyStyle });
    session = await this.#promoteMessageScopedConversationKey(session, event, "after_reply");
    this.sessionStore.recordConversationTurn(session.conversationKey, {
      messageId: event.messageId,
      userText: event.text,
      assistantText: result.text
    }, this.config.session.recentTurnWindow);
  }

  async #ensureThread(session, mode) {
    if (session.threadId) {
      return session.threadId;
    }
    const thread = await this.host.createThread({ modeInstructions: mode.buildInstructions?.() || "" });
    const threadId = thread?.id || thread?.threadId || thread;
    this.sessionStore.attachThreadId(session.conversationKey, threadId);
    await this.logger.host("info", "created Codex thread for Feishu conversation", {
      conversationKey: session.conversationKey,
      threadId,
      modeId: mode.id
    });
    return threadId;
  }

  async #runTurnWithRecovery(session, mode, { threadId, input, event }) {
    try {
      return await this.host.runTurn({
        threadId,
        input,
        timeoutMs: this.config.codexHost.turnTimeoutMs,
        conversationKey: session.conversationKey
      });
    } catch (error) {
      if (isThreadMissingError(error)) {
        this.sessionStore.clearThreadId(threadId);
        const newThreadId = await this.#ensureThread(session, mode);
        const retryTurnContext = await this.#buildTurnContextBundle(session, mode, event);
        const retryInput = buildUserInput(event, session.conversationKey, {
          mentionConfig: this.config.feishuAdapter,
          extraContext: retryTurnContext.text,
          session,
          imageInputItems: retryTurnContext.imageInputItems
        });
        return this.host.runTurn({
          threadId: newThreadId,
          input: retryInput,
          timeoutMs: this.config.codexHost.turnTimeoutMs,
          conversationKey: session.conversationKey
        });
      }
      if (isTurnTimeoutError(error)) {
        this.runtimeStatus?.recordHostTimeout();
      }
      throw error;
    }
  }

  async #promoteMessageScopedConversationKey(session, event, phase) {
    if (!session || !event || typeof this.adapter.getMessagesByIds !== "function") {
      return session;
    }

    const messageType = String(event.messageType || "").trim().toLowerCase();
    if (!["text", "interactive", "post", "merge_forward", "image"].includes(messageType)) {
      return session;
    }

    const chatId = String(event.chatId ?? "").trim();
    const messageId = String(event.messageId ?? "").trim();
    if (!chatId || !messageId || event.rootId || event.parentId || event.threadId) {
      return session;
    }

    const messageScopedKey = `${chatId}:${messageId}`;
    if (session.conversationKey !== messageScopedKey) {
      return session;
    }

    try {
      const messages = await this.adapter.getMessagesByIds([messageId]);
      const detail = messages[0] || null;
      const resolvedThreadId = String(detail?.thread_id || detail?.threadId || "").trim();
      if (!resolvedThreadId) {
        return session;
      }

      const targetConversationKey = `${chatId}:${resolvedThreadId}`;
      const moveResult = this.sessionStore.moveConversationKey(messageScopedKey, targetConversationKey);
      if (moveResult.conflict) {
        await this.logger.adapter("warn", "message-scoped conversation key promotion conflict", {
          messageId,
          chatId,
          oldConversationKey: messageScopedKey,
          newConversationKey: targetConversationKey,
          phase,
          resolvedThreadId,
          reason: "target_key_exists"
        });
        return session;
      }
      if (!moveResult.moved) {
        return session;
      }

      event.threadId = resolvedThreadId;
      await this.logger.host("info", "promoted message-scoped Feishu conversation key", {
        messageId,
        chatId,
        oldConversationKey: messageScopedKey,
        newConversationKey: targetConversationKey,
        threadId: resolvedThreadId,
        phase
      });
      return moveResult.session || session;
    } catch (error) {
      await this.logger.adapter("warn", "message-scoped conversation key promotion failed", {
        messageId,
        chatId,
        conversationKey: session.conversationKey,
        phase,
        error: error instanceof Error ? error.message : String(error)
      });
      return session;
    }
  }

  async #buildTurnContextBundle(session, mode, event) {
    const sections = [buildTurnContext(mode, event)].filter(Boolean);
    const imageContext = await this.#buildFeishuImageContext(event, session);
    if (imageContext.text) {
      sections.push(imageContext.text);
    }
    return {
      text: sections.join("\n\n"),
      imageInputItems: imageContext.imageInputItems
    };
  }

  async #loadFeishuThreadMessages(event, session) {
    if (typeof this.adapter.getThreadMessages !== "function") {
      return [];
    }
    const threadRef = String(event?.threadId || event?.threadRootId || event?.rootId || "").trim();
    if (!threadRef) {
      return [];
    }
    try {
      return await this.adapter.getThreadMessages(threadRef, {
        pageSize: this.config.feishuAdapter.pageSize || 30,
        sort: "asc"
      });
    } catch (error) {
      await this.logger.adapter("warn", "Feishu thread image context load failed", {
        messageId: event?.messageId || null,
        chatId: event?.chatId || null,
        threadRef,
        conversationKey: session?.conversationKey || null,
        error: error instanceof Error ? error.message : String(error)
      });
      return [];
    }
  }

  async #loadFeishuRawCardMessages(event, session, threadMessages = []) {
    if (typeof this.adapter.getRawCardMessagesByIds !== "function") {
      return [];
    }
    const messageIds = collectFeishuRawCardMessageIds({
      event,
      threadMessages,
      selfSenderIds: this.config.feishuAdapter.selfSenderIds,
      hasProcessedMessage: (messageId) => this.sessionStore.hasProcessedMessage(messageId)
    });
    if (!messageIds.length) {
      return [];
    }
    try {
      return await this.adapter.getRawCardMessagesByIds(messageIds);
    } catch (error) {
      await this.logger.adapter("warn", "Feishu raw card image context load failed", {
        messageId: event?.messageId || null,
        chatId: event?.chatId || null,
        requestedMessageIds: messageIds,
        conversationKey: session?.conversationKey || null,
        error: error instanceof Error ? error.message : String(error)
      });
      return [];
    }
  }

  async #buildFeishuImageContext(event, session) {
    if (typeof this.adapter.downloadMessageImage !== "function") {
      return { text: "", imageInputItems: [] };
    }
    const threadMessages = await this.#loadFeishuThreadMessages(event, session);
    const rawCardMessages = await this.#loadFeishuRawCardMessages(event, session, threadMessages);
    const collected = collectFeishuImageResources({
      event,
      threadMessages,
      rawCardMessages,
      selfSenderIds: this.config.feishuAdapter.selfSenderIds,
      hasProcessedMessage: (messageId) => this.sessionStore.hasProcessedMessage(messageId)
    });
    if (!collected.resources.length) {
      return { text: "", imageInputItems: [] };
    }

    session.feishuImageContextCache ||= {};
    const attachments = [];
    let omittedCount = collected.omittedCount || 0;
    for (const resource of collected.resources) {
      if (attachments.length >= FEISHU_IMAGE_CONTEXT_LIMITS.maxImagesPerTurn) {
        omittedCount += 1;
        continue;
      }
      const cacheKey = `${resource.key}:processed:${FEISHU_IMAGE_PROCESSING_OPTIONS.version}`;
      let cached = session.feishuImageContextCache[cacheKey];
      if (!cached?.inputPath) {
        try {
          const downloaded = await this.adapter.downloadMessageImage(resource.messageId, resource.fileKey, {
            cwd: this.config.repoRoot
          });
          const prepared = await prepareFeishuImageForInput({
            localPath: downloaded.localPath,
            cwd: this.config.repoRoot,
            cacheKey
          });
          if (!prepared.ok) {
            await this.logger.adapter("warn", "Feishu image skipped before Codex input", {
              messageId: resource.messageId,
              imageKey: resource.fileKey,
              source: resource.source,
              conversationKey: session?.conversationKey || null,
              reason: prepared.reason,
              original: prepared.original,
              error: prepared.error || undefined
            });
            continue;
          }
          cached = {
            inputPath: prepared.inputPath,
            originalPath: downloaded.localPath,
            originalRelativePath: downloaded.relativePath,
            processedRelativePath: prepared.relativePath || downloaded.relativePath,
            original: prepared.original,
            processed: prepared.processed,
            transformed: prepared.transformed,
            processingNote: prepared.processingNote
          };
          session.feishuImageContextCache[cacheKey] = cached;
        } catch (error) {
          await this.logger.adapter("warn", "Feishu image download failed", {
            messageId: resource.messageId,
            imageKey: resource.fileKey,
            source: resource.source,
            conversationKey: session?.conversationKey || null,
            error: error instanceof Error ? error.message : String(error)
          });
          continue;
        }
      }
      attachments.push({
        ...resource,
        ...cached,
        inputRef: `image-${attachments.length + 1}`
      });
    }

    await this.logger.host("info", "Feishu image context prepared", {
      conversationKey: session?.conversationKey || null,
      messageId: event?.messageId || null,
      candidateCount: collected.resources.length,
      attachedCount: attachments.length,
      omittedCount
    });

    return {
      text: buildFeishuImageContext({ attachments, omittedCount }),
      imageInputItems: attachments.map((attachment) => ({
        path: attachment.inputPath
      }))
    };
  }

  async #reply(session, event, text, options = {}) {
    const targetMessageId = session.activeMessageId || event?.messageId;
    if (!targetMessageId) {
      return null;
    }
    const reply = await this.adapter.reply(targetMessageId, text, this.config.feishuAdapter.replyMode, options);
    this.sessionStore.recordReplyDelivery(session.conversationKey, {
      messageId: targetMessageId,
      ok: reply?.ok,
      kind: options.kind || "plain"
    });
    if (!reply?.ok) {
      this.runtimeStatus?.recordReplyFailure();
    }
    return reply;
  }

  async #handleToolRequestUserInput(params) {
    const session = this.sessionStore.getByThreadId(params.threadId);
    if (!session) {
      return { answers: {} };
    }
    const promptText = formatQuestionBlock(params.questions);
    const promptReply = await this.adapter.reply(session.activeMessageId, promptText, this.config.feishuAdapter.replyMode);
    if (!promptReply?.ok) {
      this.runtimeStatus?.recordReplyFailure();
    }
    return createPendingRequest(session, {
      kind: "tool_request",
      threadId: params.threadId,
      turnId: params.turnId,
      questions: params.questions,
      timeoutResult: { answers: {} }
    }, this.config.codexHost.questionTimeoutMs, async () => {
      await this.host.interruptTurn(params.threadId, params.turnId);
      const timeoutReply = await this.adapter.reply(
        session.activeMessageId,
        "等待补充信息超时。如仍需继续，请重新发送请求。",
        this.config.feishuAdapter.replyMode
      );
      if (!timeoutReply?.ok) {
        this.runtimeStatus?.recordReplyFailure();
      }
      await this.#syncRuntimeStatus();
    });
  }

  async #handleMcpServerElicitationRequest(params) {
    const session = this.sessionStore.getByThreadId(params.threadId);
    if (!isAllowedMcpServerRequest(params, this.config)) {
      return {
        action: "decline",
        content: null,
        _meta: null
      };
    }
    if (isAutoApprovedMcpToolCall(params, this.config)) {
      return {
        action: "accept",
        content: mapTextToElicitationContent(params.requestedSchema, "yes"),
        _meta: null
      };
    }
    if (!session) {
      return { action: "decline", content: null, _meta: null };
    }

    const promptReply = await this.adapter.reply(
      session.activeMessageId,
      params.message || "需要你补充确认后才能继续。",
      this.config.feishuAdapter.replyMode
    );
    if (!promptReply?.ok) {
      this.runtimeStatus?.recordReplyFailure();
    }
    return createPendingRequest(session, {
      kind: "mcp_form",
      threadId: params.threadId,
      turnId: params.turnId,
      schema: params.requestedSchema,
      timeoutResult: { action: "cancel", content: null, _meta: null }
    }, this.config.codexHost.questionTimeoutMs, async () => {
      await this.host.interruptTurn(params.threadId, params.turnId);
      const timeoutReply = await this.adapter.reply(
        session.activeMessageId,
        "等待确认超时。本次工具请求已取消。",
        this.config.feishuAdapter.replyMode
      );
      if (!timeoutReply?.ok) {
        this.runtimeStatus?.recordReplyFailure();
      }
      await this.#syncRuntimeStatus();
    });
  }

  #startSessionReaper() {
    if (this.sessionReaperHandle || this.config.session.reapIntervalMs <= 0) {
      return;
    }
    this.sessionReaperHandle = setInterval(() => {
      void this.#reapIdleSessions();
    }, this.config.session.reapIntervalMs);
    this.sessionReaperHandle.unref?.();
  }

  async #reapIdleSessions() {
    const reaped = this.sessionStore.reapIdleSessions(this.config.session.idleTtlMs);
    if (!reaped.length) {
      return;
    }
    await this.logger.lifecycle("info", "reaped idle Feishu sessions", {
      count: reaped.length,
      conversations: reaped.map((item) => item.conversationKey),
      threadIds: reaped.map((item) => item.threadId).filter(Boolean)
    });
    await this.#syncRuntimeStatus();
  }

  #startRuntimeStatusWriter() {
    if (!this.runtimeStatus || this.runtimeStatusHandle) {
      return;
    }
    this.runtimeStatusHandle = setInterval(() => {
      void this.#syncRuntimeStatus();
    }, 30_000);
    this.runtimeStatusHandle.unref?.();
  }

  #startImageCachePruner() {
    const intervalMs = Number(this.config.logging.imageCachePruneIntervalMs);
    if (this.imageCachePruneHandle || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.imageCachePruneHandle = setInterval(() => {
      void this.#pruneImageCache();
    }, intervalMs);
    this.imageCachePruneHandle.unref?.();
  }

  async #syncRuntimeStatus() {
    await this.runtimeStatusSync.sync();
  }

  async #pruneImageCache() {
    try {
      const result = await pruneFeishuImageCache({
        cwd: this.config.repoRoot,
        maxAgeMs: this.config.logging.imageCacheMaxAgeMs
      });
      if (result.scanned || result.deleted) {
        await this.logger.lifecycle("info", "pruned Feishu image cache", result);
      }
    } catch (error) {
      await this.logger.lifecycle("warn", "failed to prune Feishu image cache", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
