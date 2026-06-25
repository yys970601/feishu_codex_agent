import { spawn as nodeSpawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildSafeFeishuReply, isFeishuAuditError } from "../../host/reply_safety.mjs";
import { clipText, safeJsonParse, sleep } from "../../util.mjs";
import { createLimitedOutputCollector, DEFAULT_MAX_CAPTURE_BYTES } from "../../infra/process_output_limiter.mjs";

const DEFAULT_RECENT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_RESTART_DELAY_MS = 5_000;
const IMAGE_CACHE_DIR = "runtime/image-cache";

function resolveLarkCommand() {
  const configuredPath = String(process.env.LARK_CLI_PATH || "").trim();
  if (configuredPath) {
    return configuredPath;
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const exePath = `${appData}\\npm\\node_modules\\@larksuite\\cli\\bin\\lark-cli.exe`;
      if (fs.existsSync(exePath)) {
        return exePath;
      }
    }
    return "lark-cli.cmd";
  }
  for (const candidate of ["/opt/homebrew/bin/lark-cli", "/usr/local/bin/lark-cli"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "lark-cli";
}

function buildLarkArgs(profile, args) {
  if (profile) {
    return ["--profile", profile, ...args];
  }
  return args;
}

function buildImageCacheOutput(messageId, imageKey) {
  const hash = crypto
    .createHash("sha256")
    .update(`${messageId}:${imageKey}`)
    .digest("hex")
    .slice(0, 24);
  return `${IMAGE_CACHE_DIR}/${hash}.png`;
}

function normalizeSafeImageOutput(output) {
  const normalized = String(output ?? "").replace(/\\/g, "/").trim();
  if (!normalized) {
    throw new Error("download output path is required");
  }
  if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`download output must be relative: ${normalized}`);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.includes("..")) {
    throw new Error(`download output must not contain parent traversal: ${normalized}`);
  }
  if (!normalized.startsWith(`${IMAGE_CACHE_DIR}/`)) {
    throw new Error(`download output must stay under ${IMAGE_CACHE_DIR}: ${normalized}`);
  }
  return parts.join("/");
}

function createRecentMessageStore(ttlMs = DEFAULT_RECENT_TTL_MS) {
  const seen = new Map();
  return {
    has(messageId) {
      const timestamp = seen.get(messageId);
      if (!timestamp) {
        return false;
      }
      if (Date.now() - timestamp > ttlMs) {
        seen.delete(messageId);
        return false;
      }
      return true;
    },
    add(messageId) {
      seen.set(messageId, Date.now());
      if (seen.size > 2_000) {
        const cutoff = Date.now() - ttlMs;
        for (const [key, value] of seen.entries()) {
          if (value < cutoff) {
            seen.delete(key);
          }
        }
      }
    }
  };
}

function normalizeReplyMode(replyMode) {
  return replyMode === "main_chat" ? "main_chat" : "reply_in_thread";
}

function isFeishuApiError(error) {
  const message = String(error?.message || error || "");
  return /HTTP\s*4\d\d/i.test(message) || /code(?:=|":\s*)\d+/i.test(message);
}

function classifySubscribeStderr(text) {
  const normalized = String(text ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  if (/card message\s*\(interactive\)\s*compact conversion is not yet supported/i.test(normalized)) {
    return {
      level: "info",
      category: "interactive_compact_fallback"
    };
  }
  if (/event type:\s*im\.message\.reaction\.created_v1,\s*not found handler/i.test(normalized)) {
    return {
      level: "info",
      category: "unsupported_reaction_event"
    };
  }
  return {
    level: "warn",
    category: "stderr"
  };
}

function getReplyPreview(reply) {
  if (!reply || typeof reply !== "object") {
    return "";
  }
  if (reply.type === "post") {
    return clipText(reply.content, 180);
  }
  return clipText(reply.text, 180);
}

function buildAuditFallbackNotice(messageId) {
  return `当前消息被飞书审核拦截，已发送降级版本。完整原文可在 feishu_agent 本地日志中用 messageId=${messageId} 查询。`;
}

function withAuditFallbackNotice(reply, messageId) {
  if (!reply || reply.type !== "text") {
    return reply;
  }
  const notice = buildAuditFallbackNotice(messageId);
  const text = String(reply.text || "");
  if (text.includes(notice)) {
    return reply;
  }
  return {
    ...reply,
    text: text ? `${text}\n\n${notice}` : notice
  };
}

function parseMessagesListPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload?.data?.messages)) {
    return payload.data.messages;
  }
  return [];
}

function parseMessagesMgetPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload?.data?.messages)) {
    return payload.data.messages;
  }
  return [];
}

function parseRawCardMessagesMgetPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload?.data?.items)) {
    return payload.data.items;
  }
  return [];
}

export function createProcessRunner() {
  return {
    exec(command, args, options = {}) {
      return new Promise((resolve, reject) => {
        const child = nodeSpawn(command, args, {
          cwd: options.cwd,
          env: {
            ...process.env,
            ...(options.env || {})
          },
          stdio: ["pipe", "pipe", "pipe"],
          shell: Boolean(options.shell),
          windowsHide: true
        });

        const output = createLimitedOutputCollector(options.maxOutputBytes || DEFAULT_MAX_CAPTURE_BYTES);
        let settled = false;
        let timeoutHandle = null;
        const finish = (callback) => {
          if (settled) {
            return;
          }
          settled = true;
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }
          callback();
        };

        if (Number(options.timeoutMs) > 0) {
          timeoutHandle = setTimeout(() => {
            child.kill();
            finish(() => reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${command} ${args.join(" ")}`)));
          }, Number(options.timeoutMs));
          timeoutHandle.unref?.();
        }

        child.stdout.on("data", (chunk) => {
          output.appendStdout(chunk);
        });
        child.stderr.on("data", (chunk) => {
          output.appendStderr(chunk);
        });
        child.on("error", (error) => finish(() => reject(error)));
        child.on("close", (code) => {
          const snapshot = output.snapshot();
          finish(() => {
            if (code === 0) {
              resolve({ code, ...snapshot });
              return;
            }
            reject(new Error(`Command failed (${code}): ${command} ${args.join(" ")}\n${snapshot.stderr || snapshot.stdout}`));
          });
        });

        if (options.stdin) {
          child.stdin.write(options.stdin);
        }
        child.stdin.end();
      });
    },
    spawn(command, args, options = {}) {
      return nodeSpawn(command, args, {
        cwd: options.cwd,
        env: {
          ...process.env,
          ...(options.env || {})
        },
        stdio: ["ignore", "pipe", "pipe"],
        shell: Boolean(options.shell),
        windowsHide: true
      });
    }
  };
}

export class FeishuTransport {
  constructor({
    config,
    logger,
    runner = createProcessRunner(),
    restartDelayMs = DEFAULT_RESTART_DELAY_MS,
    normalizer,
    filter
  }) {
    this.config = config;
    this.logger = logger;
    this.runner = runner;
    this.restartDelayMs = restartDelayMs;
    this.normalizer = normalizer;
    this.filter = filter;
    this.command = resolveLarkCommand();
    this.recentMessages = createRecentMessageStore();
    this.running = false;
    this.eventHandler = null;
    this.subscribeChild = null;
    this.commandTimeoutMs = Number(config.commandTimeoutMs) > 0 ? Number(config.commandTimeoutMs) : 300_000;
    this.commandMaxOutputBytes = Number(config.commandMaxOutputBytes) > 0
      ? Number(config.commandMaxOutputBytes)
      : DEFAULT_MAX_CAPTURE_BYTES;
    this.inFlightMessageIds = new Set();
    this.loopState = {
      subscribe: "idle",
      poll: this.config.enablePolling ? "starting" : "disabled"
    };
  }

  async start(eventHandler) {
    this.eventHandler = eventHandler;
    this.running = true;
    this.loopState.subscribe = "starting";
    this.loopState.poll = this.config.enablePolling ? "starting" : "disabled";
    if (this.config.enablePolling) {
      await this.#seedPollBaseline();
    }
    this.subscribeLoopPromise = this.#runSubscribeLoop();
    this.pollLoopPromise = this.config.enablePolling
      ? this.#runPollLoop()
      : Promise.resolve();
  }

  async stop() {
    this.running = false;
    this.loopState.subscribe = "stopped";
    this.loopState.poll = this.config.enablePolling ? "stopped" : "disabled";
    if (this.subscribeChild) {
      this.subscribeChild.kill();
    }
    await Promise.allSettled([
      this.subscribeLoopPromise,
      this.pollLoopPromise
    ]);
  }

  async reply(messageId, text, replyMode = this.config.replyMode, options = {}) {
    const normalizedReplyMode = normalizeReplyMode(replyMode);
    const replyPackage = buildSafeFeishuReply(text, {
      ...options,
      sensitiveReplacements: this.config.replySafety?.sensitiveReplacements || []
    });
    const candidates = [
      replyPackage.primaryReply,
      ...(replyPackage.fallbackReplies || [])
    ].filter(Boolean);
    let auditFallbackAttempted = false;

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = auditFallbackAttempted
        ? withAuditFallbackNotice(candidates[index], messageId)
        : candidates[index];
      const isFallback = index > 0;
      try {
        await this.#sendReply(messageId, candidate, normalizedReplyMode, replyPackage.replyMeta, isFallback);
        return {
          ok: true,
          delivery: isFallback ? "fallback" : "primary",
          replyMeta: replyPackage.replyMeta
        };
      } catch (error) {
        const isAuditBlocked = isFeishuAuditError(error);
        if (isAuditBlocked) {
          auditFallbackAttempted = true;
          replyPackage.replyMeta = {
            ...(replyPackage.replyMeta || {}),
            auditFallbackAttempted: true
          };
        }
        const canTryNext = index < candidates.length - 1;
        const shouldFallbackFromPost = candidate.type === "post" && canTryNext && (isAuditBlocked || isFeishuApiError(error));
        const shouldFallbackFromText = candidate.type === "text" && canTryNext && isAuditBlocked;

        await this.logger.adapter(shouldFallbackFromPost || shouldFallbackFromText ? "warn" : "error", "Feishu reply send failed", {
          messageId,
          replyMode: normalizedReplyMode,
          replyType: candidate.type,
          fallbackLevel: candidate.fallbackLevel,
          replyStyle: replyPackage.replyMeta?.replyStyle || null,
          delivery: isFallback ? "fallback" : "primary",
          isFallback,
          replyPreview: getReplyPreview(candidate),
          error: error instanceof Error ? error.message : String(error),
          replyMeta: replyPackage.replyMeta
        });

        if (shouldFallbackFromPost || shouldFallbackFromText) {
          continue;
        }
        if (isAuditBlocked) {
          return {
            ok: false,
            delivery: "audit_blocked",
            replyMeta: replyPackage.replyMeta
          };
        }
        throw error;
      }
    }

    return {
      ok: false,
      delivery: "audit_blocked",
      replyMeta: replyPackage.replyMeta
    };
  }

  getRuntimeState() {
    return {
      subscribe: this.loopState.subscribe,
      poll: this.loopState.poll
    };
  }

  async listChatMessages(chatId) {
    const args = buildLarkArgs(this.config.profile, [
      "im",
      "+chat-messages-list",
      "--as",
      "bot",
      "--chat-id",
      chatId,
      "--page-size",
      String(this.config.pageSize)
    ]);
    const result = await this.#exec(args);
    return parseMessagesListPayload(safeJsonParse(result.stdout));
  }

  async getThreadMessages(threadRef, options = {}) {
    const normalizedThreadRef = String(threadRef ?? "").trim();
    if (!normalizedThreadRef) {
      return [];
    }
    const pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0
      ? options.pageSize
      : 30;
    const sort = String(options.sort || "asc").trim().toLowerCase() === "desc" ? "desc" : "asc";
    const args = buildLarkArgs(this.config.profile, [
      "im",
      "+threads-messages-list",
      "--as",
      "bot",
      "--thread",
      normalizedThreadRef,
      "--page-size",
      String(pageSize),
      "--sort",
      sort
    ]);
    const result = await this.#exec(args);
    return parseMessagesListPayload(safeJsonParse(result.stdout));
  }

  async getMessagesByIds(messageIds) {
    const normalizedIds = Array.isArray(messageIds)
      ? messageIds.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    if (!normalizedIds.length) {
      return [];
    }
    const args = buildLarkArgs(this.config.profile, [
      "im",
      "+messages-mget",
      "--as",
      "bot",
      "--message-ids",
      normalizedIds.join(",")
    ]);
    const result = await this.#exec(args);
    return parseMessagesMgetPayload(safeJsonParse(result.stdout));
  }

  async getRawCardMessagesByIds(messageIds) {
    const normalizedIds = Array.isArray(messageIds)
      ? messageIds.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    if (!normalizedIds.length) {
      return [];
    }
    const args = buildLarkArgs(this.config.profile, [
      "api",
      "GET",
      "/open-apis/im/v1/messages/mget",
      "--as",
      "bot",
      "--params",
      JSON.stringify({
        message_ids: normalizedIds,
        card_msg_content_type: "raw_card_content"
      })
    ]);
    const result = await this.#exec(args);
    return parseRawCardMessagesMgetPayload(safeJsonParse(result.stdout));
  }

  async downloadMessageImage(messageId, imageKey, options = {}) {
    const normalizedMessageId = String(messageId ?? "").trim();
    const normalizedImageKey = String(imageKey ?? "").trim();
    if (!normalizedMessageId || !normalizedImageKey) {
      throw new Error("messageId and imageKey are required to download a Feishu image");
    }
    const relativeOutput = normalizeSafeImageOutput(
      options.output || buildImageCacheOutput(normalizedMessageId, normalizedImageKey)
    );
    const cwd = options.cwd || process.cwd();
    fs.mkdirSync(path.resolve(cwd, path.dirname(relativeOutput)), { recursive: true });
    const args = buildLarkArgs(this.config.profile, [
      "im",
      "+messages-resources-download",
      "--as",
      "bot",
      "--message-id",
      normalizedMessageId,
      "--file-key",
      normalizedImageKey,
      "--type",
      "image",
      "--output",
      relativeOutput
    ]);
    const result = await this.#exec(args, { cwd });
    return {
      messageId: normalizedMessageId,
      imageKey: normalizedImageKey,
      relativePath: relativeOutput,
      localPath: path.resolve(cwd, relativeOutput),
      stdout: result.stdout || "",
      stderr: result.stderr || ""
    };
  }

  async #sendReply(messageId, reply, replyMode, replyMeta = null, isFallback = false) {
    const args = buildLarkArgs(this.config.profile, [
      "im",
      "+messages-reply",
      "--as",
      "bot",
      "--message-id",
      messageId
    ]);
    if (reply?.type === "post") {
      args.push("--msg-type", "post", "--content", reply.content);
    } else {
      args.push("--text", reply?.text || "");
    }
    if (replyMode === "reply_in_thread") {
      args.push("--reply-in-thread");
    }
    await this.logger.adapter("info", "sending Feishu reply", {
      messageId,
      replyMode,
      isFallback,
      replyType: reply?.type || "text",
      fallbackLevel: reply?.fallbackLevel || null,
      replyStyle: replyMeta?.replyStyle || null,
      delivery: isFallback ? "fallback" : "primary",
      replyPreview: getReplyPreview(reply),
      replyMeta
    });
    await this.#exec(args);
  }

  async #exec(args, options = {}) {
    return this.runner.exec(this.command, args, {
      ...options,
      timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.commandTimeoutMs,
      maxOutputBytes: Number(options.maxOutputBytes) > 0 ? Number(options.maxOutputBytes) : this.commandMaxOutputBytes
    });
  }

  async #seedPollBaseline() {
    for (const chatId of this.config.allowedChatIds) {
      try {
        const messages = await this.listChatMessages(chatId);
        for (const message of messages) {
          const messageId = String(message?.message_id || "").trim();
          if (messageId) {
            this.recentMessages.add(messageId);
          }
        }
        await this.logger.adapter("info", "poll baseline seeded", {
          chatId,
          messageCount: messages.length
        });
      } catch (error) {
        await this.logger.adapter("warn", "failed to seed poll baseline", {
          chatId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  async #runSubscribeLoop() {
    const args = buildLarkArgs(this.config.profile, [
      "event",
      "+subscribe",
      "--event-types",
      "im.message.receive_v1",
      "--compact",
      "--quiet",
      "--as",
      "bot"
    ]);

    while (this.running) {
      this.loopState.subscribe = "running";
      await this.logger.adapter("info", "starting Feishu subscribe loop", {
        command: this.command,
        args
      });
      try {
        const child = this.runner.spawn(this.command, args);
        this.subscribeChild = child;
        child.stderr.on("data", (chunk) => {
          const text = chunk.toString().trim();
          if (text) {
            const classification = classifySubscribeStderr(text);
            void this.logger.adapter(classification.level, "lark-cli subscribe stderr", {
              stderr: text,
              stderrCategory: classification.category
            });
          }
        });

        const rl = readline.createInterface({
          input: child.stdout,
          crlfDelay: Infinity
        });

        rl.on("line", (line) => {
          void this.#handleSubscribeLine(line);
        });

        const exitCode = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        rl.close();
        this.subscribeChild = null;
        this.loopState.subscribe = this.running ? "restarting" : "stopped";
        await this.logger.adapter("warn", "Feishu subscribe loop exited", {
          exitCode
        });
      } catch (error) {
        this.loopState.subscribe = this.running ? "error" : "stopped";
        await this.logger.adapter("error", "Feishu subscribe loop crashed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }

      if (this.running) {
        await sleep(this.restartDelayMs);
      }
    }
  }

  async #runPollLoop() {
    while (this.running) {
      this.loopState.poll = "running";
      for (const chatId of this.config.allowedChatIds) {
        try {
          const messages = await this.listChatMessages(chatId);
          const ordered = [...messages].reverse();
          for (const message of ordered) {
            const normalized = this.normalizer({
              ...message,
              chat_id: chatId
            }, "poll");
            await this.#acceptEvent(normalized);
          }
        } catch (error) {
          this.loopState.poll = "error";
          await this.logger.adapter("warn", "poll cycle failed", {
            chatId,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
      if (this.running) {
        this.loopState.poll = "sleeping";
        await sleep(this.config.pollIntervalMs);
      }
    }
    this.loopState.poll = this.config.enablePolling ? "stopped" : "disabled";
  }

  async #handleSubscribeLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) {
      return;
    }
    const parsed = safeJsonParse(trimmed);
    if (!parsed) {
      await this.logger.adapter("warn", "failed to parse subscribe line", {
        line: clipText(trimmed, 300)
      });
      return;
    }
    const normalized = this.normalizer(parsed, "subscribe");
    if (!normalized) {
      await this.logger.adapter("info", "subscribe event ignored after normalization", {
        raw: clipText(trimmed, 500)
      });
      return;
    }
    const messageId = String(normalized.messageId || "").trim();
    if (messageId && (this.inFlightMessageIds.has(messageId) || this.recentMessages.has(messageId))) {
      await this.logger.adapter("info", "subscribe event ignored before hydration", {
        reason: "duplicate_or_in_flight_message_id",
        messageId,
        chatId: normalized.chatId,
        source: normalized.source
      });
      return;
    }
    if (messageId) {
      this.inFlightMessageIds.add(messageId);
    }
    try {
      await this.#acceptEvent(await this.#hydrateEventMetadata(normalized));
    } finally {
      if (messageId) {
        this.inFlightMessageIds.delete(messageId);
      }
    }
  }

  async #hydrateEventMetadata(event) {
    const messageType = String(event?.messageType || "").trim().toLowerCase();
    const requiresExpandedContent = messageType === "merge_forward";
    if (!event || !["text", "interactive", "post", "merge_forward", "image"].includes(messageType)) {
      return event;
    }

    try {
      const messages = await this.getMessagesByIds([event.messageId]);
      const detail = messages[0] || null;
      if (!detail) {
        return requiresExpandedContent ? null : event;
      }
      const detailForNormalization = {
        ...detail,
        chat_id: detail.chat_id || event.chatId,
        chat_type: detail.chat_type || detail.chatType || event.chatType,
        sender_id: detail.sender_id || detail.sender?.id || event.senderId,
        sender_type: detail.sender_type || detail.sender?.sender_type || event.senderType,
        root_id: detail.root_id || event.rootId,
        parent_id: detail.parent_id || event.parentId,
        thread_id: detail.thread_id || event.threadId,
        thread_root_id: detail.thread_root_id || event.threadRootId
      };
      if (!Object.prototype.hasOwnProperty.call(detail, "mentions") && Array.isArray(event.mentions)) {
        detailForNormalization.mentions = event.mentions;
      }
      const hydrated = this.normalizer(detailForNormalization, event.source);
      return hydrated || (requiresExpandedContent ? null : event);
    } catch (error) {
      await this.logger.adapter("warn", "message detail hydration failed", {
        messageId: event.messageId,
        chatId: event.chatId,
        source: event.source,
        error: error instanceof Error ? error.message : String(error)
      });
      return requiresExpandedContent ? null : event;
    }
  }

  async #acceptEvent(event) {
    const decision = this.filter(event, this.config, this.recentMessages);
    if (!decision.ok) {
      if (event) {
        if (decision.reason !== "invalid_event") {
          this.recentMessages.add(event.messageId);
        }
        if (decision.reason !== "duplicate_message_id") {
          await this.logger.adapter("info", "event ignored", {
            reason: decision.reason,
            messageId: event.messageId,
            chatId: event.chatId,
            chatType: event.chatType,
            rootId: event.rootId,
            parentId: event.parentId,
            threadId: event.threadId,
            senderId: event.senderId,
            senderType: event.senderType,
            threadRootId: event.threadRootId,
            source: event.source,
            text: clipText(event.text, 120)
          });
        }
      }
      return;
    }

    this.recentMessages.add(event.messageId);
    await this.logger.adapter("info", "event accepted", {
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: event.chatType,
      rootId: event.rootId,
      parentId: event.parentId,
      threadId: event.threadId,
      senderId: event.senderId,
      senderType: event.senderType,
      threadRootId: event.threadRootId,
      source: event.source,
      text: clipText(event.text, 160)
    });
    if (this.eventHandler) {
      await this.eventHandler(event);
    }
  }
}
