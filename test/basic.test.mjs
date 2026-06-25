import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import sharp from "sharp";
import { createProcessRunner, normalizeAdapterEvent, shouldAcceptEvent } from "../src/feishu_adapter.mjs";
import { FeishuTransport } from "../src/adapters/feishu/feishu_transport.mjs";
import { extractForwardedMessagesText } from "../src/adapters/feishu/feishu_forwarded_message_extractor.mjs";
import {
  collectFeishuImageResources,
  extractCardBodyImageResources
} from "../src/domain/context/feishu_image_context.mjs";
import { prepareFeishuImageForInput } from "../src/domain/context/feishu_image_pipeline.mjs";
import { buildCodexChildArgs, buildThreadStartRequest, buildUserInput, CodexAppServerHost } from "../src/host/codex_host.mjs";
import { buildBridgeCommandArgs, describeBridgeCapabilities, executeLarkCliBridge, validateBridgeRequest } from "../src/lark_cli_bridge.mjs";
import { FeishuAgentService } from "../src/host/service.mjs";
import { SessionStore, deriveConversationKey } from "../src/host/session_store.mjs";
import { SessionSnapshotPersistence } from "../src/host/session_snapshot_persistence.mjs";
import { RuntimeStatusTracker } from "../src/infra/runtime/runtime_status.mjs";
import { pruneFeishuImageCache } from "../src/domain/context/feishu_image_pipeline.mjs";
import { loadConfig } from "../src/config.mjs";
import { FileLogger } from "../src/logging.mjs";

function createConfig(overrides = {}) {
  return {
    mode: "feishu_assistant",
    capabilityProfile: "feishu_basic",
    configPath: "D:/Code/feishu_agent/config/feishu_agent.json",
    repoRoot: "D:/Code/feishu_agent",
    hostInstructions: "base host instructions",
    feishuAdapter: {
      allowedChatIds: ["oc_test"],
      allowedSenderIds: [],
      allowedBotSenderIds: [],
      botMentionIds: ["bot_open_id"],
      selfSenderIds: [],
      acceptWithoutMentionMessageTypes: ["interactive"],
      replyMode: "reply_in_thread",
      replySafety: { sensitiveReplacements: [] }
    },
    codexHost: {
      cwd: "D:/Code/feishu_agent",
      model: "gpt-5.5",
      reasoningEffort: "medium",
      profile: "",
      turnTimeoutMs: 1000,
      questionTimeoutMs: 1000
    },
    larkCliBridge: {
      enabled: true,
      defaultIdentity: "auto",
      profile: "",
      allowedCommandPrefixes: [],
      commandTimeoutMs: 300_000,
      maxOutputChars: 0
    },
    policy: {
      shellToolEnabled: true,
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      allowedMcpServers: ["*"],
      autoApproveMcpServers: ["*"]
    },
    session: {
      persistenceFile: "",
      idleTtlMs: 60_000,
      reapIntervalMs: 0,
      processedMessageWindow: 100,
      recentTurnWindow: 6
    },
    logging: {
      runtimeStatusFile: ""
    },
    modeRouting: {
      defaultMode: "feishu_assistant",
      chatBindings: {},
      senderBindings: {},
      commandBindings: {},
      allowIntentFallback: false
    },
    ...overrides
  };
}

test("loadConfig keeps Feishu as an open Codex relay", async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-"));
  const configDir = path.join(repoRoot, "config");
  await fs.mkdir(configDir, { recursive: true });
  const configPath = path.join(configDir, "feishu_agent.json");
  await fs.writeFile(configPath, JSON.stringify({
    feishuAdapter: {
      allowedChatIds: ["oc_test"],
      botMentionIds: ["bot_open_id"]
    },
    codexHost: {
      cwd: ".",
      model: "gpt-5.5",
      reasoningEffort: "medium"
    }
  }), "utf8");
  const config = await loadConfig(configPath);
  assert.equal(config.mode, "feishu_assistant");
  assert.equal(config.capabilityProfile, "feishu_basic");
  assert.equal(config.policy.shellToolEnabled, true);
  assert.equal(config.policy.sandbox, "danger-full-access");
  assert.deepEqual(config.policy.allowedMcpServers, ["*"]);
  assert.deepEqual(config.policy.autoApproveMcpServers, ["*"]);
  assert.equal(config.larkCliBridge.enabled, true);
  assert.deepEqual(config.larkCliBridge.allowedCommandPrefixes, []);
  assert.equal(config.larkCliBridge.commandTimeoutMs, 300_000);
  assert.equal(config.larkCliBridge.maxOutputChars, 0);
  assert.equal(config.larkCliBridge.commandMaxOutputBytes, 2 * 1024 * 1024);
  assert.match(config.hostInstructions, /concrete Feishu doc\/wiki\/sheet\/base\/slides URL/);
  assert.match(config.hostInstructions, /try bot identity first/);
  assert.match(config.hostInstructions, /Request user OAuth only after bot identity fails/);
  assert.equal(config.feishuAdapter.commandTimeoutMs, 300_000);
  assert.equal(config.feishuAdapter.commandMaxOutputBytes, 2 * 1024 * 1024);
  assert.equal(config.logging.imageCacheMaxAgeMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(config.logging.imageCachePruneIntervalMs, 6 * 60 * 60 * 1000);
  assert.equal(config.codexHost.cwd, repoRoot);
  assert.deepEqual(config.feishuAdapter.acceptWithoutMentionMessageTypes, ["interactive", "merge_forward"]);
});

test("loadConfig allows private-only deployments without group chat ids", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-private-"));
  const configPath = path.join(dir, "feishu_agent.json");
  await fs.writeFile(configPath, JSON.stringify({
    feishuAdapter: {
      allowedChatIds: [],
      botMentionIds: ["bot_open_id"]
    },
    codexHost: {
      cwd: ".",
      model: "gpt-5.5",
      reasoningEffort: "medium"
    }
  }), "utf8");
  const config = await loadConfig(configPath);
  assert.deepEqual(config.feishuAdapter.allowedChatIds, []);
  assert.deepEqual(config.feishuAdapter.botMentionIds, ["bot_open_id"]);
});

test("message filter accepts configured Feishu messages without domain-card rules", () => {
  const config = createConfig().feishuAdapter;
  const event = {
    messageId: "om_1",
    chatId: "oc_test",
    senderId: "ou_user",
    senderType: "user",
    messageType: "text",
    text: "@Bot 请帮我整理这条通知",
    mentions: [{ id: "bot_open_id", name: "Bot" }]
  };
  assert.deepEqual(shouldAcceptEvent(event, config, new Set()), { ok: true, reason: "" });
});

test("group text and image messages require bot mention by default", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-mention-"));
  const configPath = path.join(dir, "feishu_agent.json");
  await fs.writeFile(configPath, JSON.stringify({
    feishuAdapter: {
      allowedChatIds: ["oc_test"],
      botMentionIds: ["bot_open_id"]
    },
    codexHost: {
      cwd: ".",
      model: "gpt-5.5"
    }
  }), "utf8");
  const config = await loadConfig(configPath);

  assert.deepEqual(shouldAcceptEvent({
    messageId: "om_text",
    chatId: "oc_test",
    senderId: "ou_user",
    senderType: "user",
    messageType: "text",
    text: "没有 @ 的群聊文本",
    mentions: []
  }, config.feishuAdapter, new Set()), { ok: false, reason: "bot_not_mentioned" });

  assert.deepEqual(shouldAcceptEvent({
    messageId: "om_card",
    chatId: "oc_test",
    senderId: "ou_user",
    senderType: "user",
    messageType: "interactive",
    text: "卡片",
    mentions: []
  }, config.feishuAdapter, new Set()), { ok: true, reason: "" });
});

test("session store keeps generic conversation state only", () => {
  const store = new SessionStore(() => 1000);
  const event = { chatId: "oc_test", messageId: "om_1", rootId: "om_root" };
  assert.equal(deriveConversationKey(event), "oc_test:om_root");
  const { session } = store.resolveSessionForEvent(event);
  store.attachThreadId(session.conversationKey, "thread_1");
  store.recordConversationTurn(session.conversationKey, {
    messageId: "om_1",
    userText: "帮我整理一下需求",
    assistantText: "已整理"
  });
  const snapshot = store.exportSnapshot();
  assert.equal(snapshot.sessions[0].threadId, "thread_1");
  assert.equal(Object.hasOwn(snapshot, "legacyTasks"), false);
});

test("session snapshot drops unrestorable pending input state", () => {
  const store = new SessionStore(() => 1000);
  store.importSnapshot({
    version: 2,
    sessions: [{
      conversationKey: "oc_test:om_original",
      threadId: "thread_1",
      state: "awaiting_user_input",
      lastActivityAt: 900,
      pendingUserInputRequest: {
        kind: "tool_request",
        chatId: "oc_test",
        candidateIds: ["om_original"],
        createdAt: 800,
        expiresAt: 1800
      },
      recentTurns: [{
        messageId: "om_original",
        userText: "上一轮问题",
        assistantText: "上一轮回复"
      }]
    }]
  });
  const session = store.getByConversationKey("oc_test:om_original");
  assert.equal(session.pendingUserInputRequest, null);
  assert.equal(session.state, "idle");
  assert.equal(session.recoveredRecentTurns, true);
});

test("session reaping removes aliases that point to deleted sessions", () => {
  const store = new SessionStore(() => 10_000);
  const session = store.getOrCreate("oc_test:old");
  session.lastActivityAt = 1_000;
  store.moveConversationKey("oc_test:old", "oc_test:new");

  const reaped = store.reapIdleSessions(2_000);

  assert.deepEqual(reaped.map((item) => item.conversationKey), ["oc_test:new"]);
  assert.deepEqual(store.exportSnapshot().aliases, []);
  assert.equal(store.getByConversationKey("oc_test:old"), null);
});

test("pending user input sessions take priority over direct message keys", () => {
  const store = new SessionStore(() => 1000);
  const pendingSession = store.getOrCreate("oc_test:om_original");
  pendingSession.pendingUserInputRequest = {
    kind: "tool_request",
    chatId: "oc_test",
    candidateIds: ["om_reply"]
  };
  store.getOrCreate("oc_test:om_reply");

  const resolved = store.resolveSessionForEvent({
    chatId: "oc_test",
    messageId: "om_reply"
  });
  assert.equal(resolved.matchedPending, true);
  assert.equal(resolved.session.conversationKey, "oc_test:om_original");
  assert.equal(resolved.conversationKey, "oc_test:om_original");
});

test("codex host request and input stay generic", () => {
  const config = createConfig();
  const args = buildCodexChildArgs(config, "ws://127.0.0.1:1234", {
    argsPrefix: ["codex.js"]
  });
  assert.equal(args.includes("app-server"), true);
  assert.equal(args.some((item) => String(item).includes("gmail")), false);

  const request = buildThreadStartRequest(config, { modeInstructions: "mode rules" });
  assert.equal(request.approvalPolicy, "never");
  assert.equal(request.config, null);
  assert.match(request.baseInstructions, /mode rules/);

  const input = buildUserInput({
    messageId: "om_1",
    chatId: "oc_test",
    text: "@Bot 请帮我写一份会议说明",
    mentions: [{ id: "bot_open_id", name: "Bot" }]
  }, "oc_test:om_1", {
    mentionConfig: config.feishuAdapter
  });
  assert.match(input[0].text, /请帮我写一份会议说明/);
  assert.doesNotMatch(input[0].text, /@Bot/);
});

test("codex host JSON-RPC requests time out independently", async () => {
  const host = new CodexAppServerHost({
    config: createConfig(),
    logger: { host: async () => {} },
    spawnProcess: false,
    listenUrl: "ws://127.0.0.1:1"
  });
  host.connected = true;
  host.ws = {
    readyState: 1,
    send: () => {}
  };

  await assert.rejects(
    () => host.sendRequest("turn/start", { threadId: "thread_1" }, { timeoutMs: 5 }),
    /JSON-RPC request timed out/
  );
  assert.equal(host.pendingRequests.size, 0);
});

test("forwarded messages stay generic and do not create domain-specific summaries", () => {
  const text = [
    "<forwarded_messages>",
    "[2026-06-24 10:00:00] Alice:",
    "<card title=\"事项同步\">",
    ["用户", "ID: 12345"].join(""),
    ["问题", "描述: 请整理这段上下文"].join(""),
    "</card>",
    "[2026-06-24 10:01:00] Bob:",
    "我补充一条说明",
    "</forwarded_messages>"
  ].join("\n");
  const output = extractForwardedMessagesText(text, {
    forwardedAt: "2026-06-24T10:02:00+08:00"
  });
  assert.match(output, /\[Forwarded Topic\]/);
  assert.match(output, /\[Forwarded Messages\]/);
  assert.match(output, /事项同步/);
  assert.doesNotMatch(output, new RegExp(["Primary", " ", "Com", "plaint"].join("")));
  assert.doesNotMatch(output, /source: forwarded_card/);
});

test("image messages normalize to generic visual context", () => {
  const event = normalizeAdapterEvent({
    message_id: "om_image_1",
    chat_id: "oc_test",
    chat_type: "p2p",
    sender_id: "ou_user",
    message_type: "image",
    content: JSON.stringify({ image_key: "img_v3_test" })
  }, "unit");
  assert.equal(event.messageType, "image");
  assert.equal(event.chatType, "p2p");
  assert.match(event.text, /Feishu Image Message/);

  const collected = collectFeishuImageResources({ event });
  assert.equal(collected.resources.length, 1);
  assert.equal(collected.resources[0].fileKey, "img_v3_test");
  assert.equal(collected.resources[0].source, "current_message");
});

test("private Feishu chats bypass group whitelist and bot mention requirements", () => {
  const config = createConfig({
    feishuAdapter: {
      ...createConfig().feishuAdapter,
      allowedChatIds: ["oc_group_only"],
      acceptWithoutMentionMessageTypes: []
    }
  }).feishuAdapter;
  const event = normalizeAdapterEvent({
    message_id: "om_private_text",
    chat_id: "oc_private_unlisted",
    chat_type: "p2p",
    sender_id: "ou_user",
    message_type: "text",
    content: JSON.stringify({ text: "私聊里直接提问" })
  }, "unit");

  assert.deepEqual(shouldAcceptEvent(event, config, new Set()), {
    ok: true,
    reason: ""
  });
});

test("generic interactive card body images can be resolved from raw card content", () => {
  const rawCardMessage = {
    message_id: "om_card_1",
    content: JSON.stringify({
      json_card: {
        body: {
          elements: [
            { tag: "markdown", content: "普通图片卡片" },
            { tag: "img", property: { imageID: "image_1" } }
          ]
        }
      },
      json_attachment: {
        images: {
          image_1: { origin_key: "img_v3_card_origin" }
        }
      }
    })
  };
  assert.deepEqual(extractCardBodyImageResources(rawCardMessage), [{
    fileKey: "img_v3_card_origin",
    cardImageId: "image_1",
    resourceKind: "card_body_image"
  }]);
});

test("image preparation keeps small readable screenshots", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-readable-image-"));
  try {
    const imagePath = path.join(dir, "readable.png");
    await sharp({
      create: {
        width: 143,
        height: 128,
        channels: 3,
        background: "#f6f7f8"
      }
    }).png().toFile(imagePath);

    const result = await prepareFeishuImageForInput({
      localPath: imagePath,
      cwd: dir,
      cacheKey: "om_readable:img_readable:processed:v1"
    });

    assert.equal(result.ok, true);
    assert.equal(result.transformed, false);
    assert.equal(result.inputPath, imagePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("lark cli bridge allows unrestricted argv and explicit lark flags", () => {
  const bridgeConfig = {
    profile: "default_profile",
    defaultIdentity: "auto",
    allowedCommandPrefixes: []
  };
  const argv = ["--profile", "custom_profile", "im", "message", "--as", "bot", "--output", "out.json"];
  assert.deepEqual(validateBridgeRequest(argv, bridgeConfig), []);
  assert.deepEqual(buildBridgeCommandArgs({
    argv,
    identity: "user",
    bridgeConfig
  }), [
    "--profile",
    "custom_profile",
    "im",
    "message",
    "--as",
    "bot",
    "--output",
    "out.json",
    "--format",
    "json"
  ]);
  const capabilities = describeBridgeCapabilities({
    ...bridgeConfig,
    enabled: true,
    commandTimeoutMs: 1000,
    maxOutputChars: 0,
    commandMaxOutputBytes: 1024
  });
  assert.equal(capabilities.identityPolicy.concreteDocumentUrl, "try bot before requesting user OAuth");
});

test("Feishu process runner times out stalled lark-cli commands", async () => {
  const runner = createProcessRunner();
  await assert.rejects(
    () => runner.exec(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { timeoutMs: 10 }),
    /Command timed out/
  );
});

test("lark-cli bridge captures command output with a streaming byte limit", async () => {
  const result = await executeLarkCliBridge({
    argv: ["im", "+chat-list"],
    identity: "bot"
  }, {
    profile: "",
    defaultIdentity: "auto",
    allowedCommandPrefixes: [],
    commandTimeoutMs: 1000,
    maxOutputChars: 0,
    commandMaxOutputBytes: 8
  }, async () => ({
    stdout: "abcdefgh",
    stderr: "",
    stdoutTruncated: true,
    stderrTruncated: false,
    maxCapturedOutputBytes: 8
  }));

  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.maxCapturedOutputBytes, 8);
  assert.equal(result.text, "abcdefgh");
});

test("Feishu process runner limits captured stdout and stderr bytes", async () => {
  const runner = createProcessRunner();
  const result = await runner.exec(process.execPath, [
    "-e",
    "process.stdout.write('abcdefghijklmnop'); process.stderr.write('qrstuvwxyz');"
  ], { timeoutMs: 1000, maxOutputBytes: 8 });

  assert.equal(result.stdout, "abcdefgh");
  assert.equal(result.stderr, "qrstuvwx");
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
});

test("Feishu subscribe events are deduped while message hydration is in flight", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit("close", 0);
  let execCount = 0;
  let handledCount = 0;
  const runner = {
    spawn: () => child,
    exec: async () => {
      execCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        code: 0,
        stdout: JSON.stringify([{
          message_id: "om_dup",
          chat_id: "oc_test",
          sender_id: "ou_user",
          sender_type: "user",
          message_type: "text",
          content: JSON.stringify({ text: "@Bot hello" }),
          mentions: [{ id: "bot_open_id", name: "Bot" }]
        }]),
        stderr: ""
      };
    }
  };
  const logger = {
    adapter: async () => {}
  };
  const transport = new FeishuTransport({
    config: {
      profile: "",
      allowedChatIds: ["oc_test"],
      allowedSenderIds: [],
      allowedBotSenderIds: [],
      botMentionIds: ["bot_open_id"],
      selfSenderIds: [],
      acceptWithoutMentionMessageTypes: [],
      enablePolling: false,
      replyMode: "reply_in_thread",
      pageSize: 20,
      pollIntervalMs: 1000,
      replySafety: { sensitiveReplacements: [] },
      commandTimeoutMs: 1000,
      commandMaxOutputBytes: 1024
    },
    logger,
    runner,
    restartDelayMs: 1000,
    normalizer: normalizeAdapterEvent,
    filter: shouldAcceptEvent
  });

  await transport.start(async () => {
    handledCount += 1;
  });
  const rawEvent = {
    message_id: "om_dup",
    chat_id: "oc_test",
    sender_id: "ou_user",
    sender_type: "user",
    message_type: "text",
    content: JSON.stringify({ text: "@Bot hello" }),
    mentions: [{ id: "bot_open_id", name: "Bot" }]
  };
  child.stdout.write(`${JSON.stringify(rawEvent)}\n`);
  child.stdout.write(`${JSON.stringify(rawEvent)}\n`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  await transport.stop();

  assert.equal(execCount, 1);
  assert.equal(handledCount, 1);
});

test("FileLogger redacts sensitive keys and common secret values", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-logs-"));
  const logger = new FileLogger(dir, {});
  await logger.init();
  await logger.host("info", "secret test", {
    token: "plain-token",
    nested: {
      authorization: "Bearer abcdefghijklmnop"
    },
    text: "key sk-abcdefghijklmnop should not leak"
  });
  const logText = await fs.readFile(path.join(dir, "codex-host-rpc.log"), "utf8");
  assert.match(logText, /\[redacted\]/);
  assert.doesNotMatch(logText, /plain-token/);
  assert.doesNotMatch(logText, /Bearer abcdefghijklmnop/);
  assert.doesNotMatch(logText, /sk-abcdefghijklmnop/);
});

test("session snapshot persistence prunes expired idle sessions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-session-"));
  const persistenceFile = path.join(dir, "session-state.json");
  const now = () => 10_000;
  const store = new SessionStore(now);
  store.getOrCreate("oc_test:old").lastActivityAt = 1_000;
  store.getOrCreate("oc_test:fresh").lastActivityAt = 9_500;
  const persistence = new SessionSnapshotPersistence({
    persistenceFile,
    sessionStore: store,
    logger: { lifecycle: async () => {} },
    idleTtlMs: 2_000
  });

  await persistence.persist();
  const snapshot = JSON.parse(await fs.readFile(persistenceFile, "utf8"));
  assert.deepEqual(snapshot.sessions.map((item) => item.conversationKey), ["oc_test:fresh"]);
});

test("session snapshot persistence writes atomically through a temp file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-session-"));
  const persistenceFile = path.join(dir, "session-state.json");
  const store = new SessionStore(() => 10_000);
  store.getOrCreate("oc_test:fresh");
  const persistence = new SessionSnapshotPersistence({
    persistenceFile,
    sessionStore: store,
    logger: { lifecycle: async () => {} },
    idleTtlMs: 60_000
  });

  await Promise.all([persistence.persist(), persistence.persist()]);

  const snapshot = JSON.parse(await fs.readFile(persistenceFile, "utf8"));
  assert.deepEqual(snapshot.sessions.map((item) => item.conversationKey), ["oc_test:fresh"]);
  await assert.rejects(() => fs.stat(`${persistenceFile}.tmp`), /ENOENT/);
});

test("Feishu image cache pruning deletes expired cached files only", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-image-cache-"));
  const cacheDir = path.join(dir, "runtime", "image-cache");
  const oldFile = path.join(cacheDir, "old.png");
  const freshFile = path.join(cacheDir, "fresh.png");
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(oldFile, "old", "utf8");
  await fs.writeFile(freshFile, "fresh", "utf8");
  const oldTime = new Date(1_000);
  const freshTime = new Date(9_500);
  await fs.utimes(oldFile, oldTime, oldTime);
  await fs.utimes(freshFile, freshTime, freshTime);

  const result = await pruneFeishuImageCache({
    cwd: dir,
    maxAgeMs: 2_000,
    now: 10_000
  });

  assert.equal(result.scanned, 2);
  assert.equal(result.deleted, 1);
  await assert.rejects(() => fs.stat(oldFile), /ENOENT/);
  assert.equal((await fs.readFile(freshFile, "utf8")), "fresh");
});

test("service routes a Feishu event to Codex and replies", async () => {
  const replies = [];
  const config = createConfig();
  const logger = {
    lifecycle: async () => {},
    host: async () => {},
    adapter: async () => {}
  };
  const adapter = {
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ subscribe: "running", poll: "disabled" }),
    reply: async (messageId, text) => {
      replies.push({ messageId, text });
      return { ok: true };
    }
  };
  const host = {
    requestHandlers: {},
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ connected: true }),
    createThread: async () => ({ id: "thread_1" }),
    runTurn: async () => ({ text: "这是 Codex 回复。" }),
    interruptTurn: async () => {}
  };
  const service = new FeishuAgentService({
    config,
    logger,
    adapter,
    host,
    sessionStore: new SessionStore(() => 1000),
    runtimeStatus: new RuntimeStatusTracker({ statusFilePath: "" })
  });
  await service.handleAdapterEvent({
    messageId: "om_1",
    chatId: "oc_test",
    chatType: "p2p",
    senderId: "ou_user",
    senderType: "user",
    messageType: "text",
    text: "帮我整理成三条要点",
    mentions: []
  });
  assert.deepEqual(replies, [{ messageId: "om_1", text: "这是 Codex 回复。" }]);
});

test("service consumes recovered session context after one Codex turn", async () => {
  const capturedInputs = [];
  const config = createConfig();
  const logger = {
    lifecycle: async () => {},
    host: async () => {},
    adapter: async () => {}
  };
  const adapter = {
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ subscribe: "running", poll: "disabled" }),
    reply: async () => ({ ok: true })
  };
  const host = {
    requestHandlers: {},
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ connected: true }),
    createThread: async () => ({ id: "thread_1" }),
    runTurn: async ({ input }) => {
      capturedInputs.push(input[0].text);
      return { text: "完成" };
    },
    interruptTurn: async () => {}
  };
  const sessionStore = new SessionStore(() => 1000);
  const session = sessionStore.getOrCreate("oc_test:om_root");
  session.recentTurns = [{
    messageId: "om_before",
    userText: "之前的问题",
    assistantText: "之前的回复"
  }];
  session.recoveredRecentTurns = true;
  const service = new FeishuAgentService({
    config,
    logger,
    adapter,
    host,
    sessionStore,
    runtimeStatus: new RuntimeStatusTracker({ statusFilePath: "" })
  });

  await service.handleAdapterEvent({
    messageId: "om_1",
    chatId: "oc_test",
    rootId: "om_root",
    senderId: "ou_user",
    senderType: "user",
    messageType: "text",
    text: "继续",
    mentions: []
  });
  await service.handleAdapterEvent({
    messageId: "om_2",
    chatId: "oc_test",
    rootId: "om_root",
    senderId: "ou_user",
    senderType: "user",
    messageType: "text",
    text: "再继续",
    mentions: []
  });

  assert.match(capturedInputs[0], /Recovered Session Context/);
  assert.doesNotMatch(capturedInputs[1], /Recovered Session Context/);
  assert.equal(session.recoveredRecentTurns, false);
});

test("service attaches generic Feishu image input to Codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agent-image-"));
  const imagePath = path.join(dir, "image.png");
  await sharp({
    create: {
      width: 320,
      height: 240,
      channels: 3,
      background: "#4f8cff"
    }
  }).png().toFile(imagePath);

  const replies = [];
  let capturedInput = null;
  const sessionStore = new SessionStore(() => 1000);
  const config = createConfig({
    repoRoot: dir,
    feishuAdapter: {
      ...createConfig().feishuAdapter,
      acceptWithoutMentionMessageTypes: ["image"]
    }
  });
  const logger = {
    lifecycle: async () => {},
    host: async () => {},
    adapter: async () => {}
  };
  const adapter = {
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ subscribe: "running", poll: "disabled" }),
    reply: async (messageId, text) => {
      replies.push({ messageId, text });
      return { ok: true };
    },
    downloadMessageImage: async (messageId, imageKey) => ({
      messageId,
      imageKey,
      relativePath: "runtime/image-cache/image.png",
      localPath: imagePath
    }),
    getMessagesByIds: async () => [{
      message_id: "om_image_1",
      thread_id: "omt_private_image_thread"
    }]
  };
  const host = {
    requestHandlers: {},
    start: async () => {},
    stop: async () => {},
    getRuntimeState: () => ({ connected: true }),
    createThread: async () => ({ id: "thread_1" }),
    runTurn: async ({ input }) => {
      capturedInput = input;
      return { text: "已看到图片。" };
    },
    interruptTurn: async () => {}
  };
  const service = new FeishuAgentService({
    config,
    logger,
    adapter,
    host,
    sessionStore,
    runtimeStatus: new RuntimeStatusTracker({ statusFilePath: "" })
  });
  await service.handleAdapterEvent({
    messageId: "om_image_1",
    chatId: "oc_test",
    senderId: "ou_user",
    senderType: "user",
    messageType: "image",
    text: "[Feishu Image Message]\n用户发送了一张图片。",
    sourceText: JSON.stringify({ image_key: "img_v3_test" }),
    raw: {
      content: JSON.stringify({ image_key: "img_v3_test" })
    },
    mentions: []
  });

  assert.equal(capturedInput[1].type, "localImage");
  assert.equal(capturedInput[1].path, imagePath);
  assert.match(capturedInput[0].text, /Feishu Image Context/);
  assert.equal(sessionStore.getByConversationKey("oc_test:omt_private_image_thread")?.threadId, "thread_1");
  assert.deepEqual(replies, [{ messageId: "om_image_1", text: "已看到图片。" }]);
});
