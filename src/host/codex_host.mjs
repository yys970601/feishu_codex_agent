import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { clipText, createDeferred, findFreePort, sleep } from "../util.mjs";

const DEFAULT_RECONNECT_DELAY_MS = 2_000;
const DEFAULT_JSON_RPC_REQUEST_TIMEOUT_MS = 30_000;

export class JsonRpcRequestError extends Error {
  constructor(message, code, data = null) {
    super(message);
    this.name = "JsonRpcRequestError";
    this.code = code;
    this.data = data;
  }
}

export function resolveCodexLaunchSpec({
  platform = process.platform,
  configuredCommand = process.env.CODEX_CLI_PATH,
  appData = process.env.APPDATA,
  nodePath = process.execPath,
  fileExists = fs.existsSync
} = {}) {
  const explicitCommand = String(configuredCommand || "").trim();
  if (explicitCommand) {
    return { command: explicitCommand, argsPrefix: [] };
  }
  if (platform === "win32") {
    if (appData) {
      const scriptPath = path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fileExists(scriptPath)) {
        return { command: nodePath, argsPrefix: [scriptPath] };
      }
    }
    return { command: "codex.cmd", argsPrefix: [] };
  }
  for (const candidate of ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"]) {
    if (fileExists(candidate)) {
      return { command: candidate, argsPrefix: [] };
    }
  }
  return { command: "codex", argsPrefix: [] };
}

function toForwardSlashPath(targetPath) {
  return String(targetPath ?? "").replace(/\\/g, "/");
}

function toTomlLiteralString(value) {
  return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

function toTomlStringArray(values) {
  return `[${values.map((item) => toTomlLiteralString(item)).join(",")}]`;
}

export function buildCodexChildArgs(config, listenUrl, launchSpec = resolveCodexLaunchSpec()) {
  const args = [];
  if (config.codexHost.profile) {
    args.push("-p", config.codexHost.profile);
  }
  const allowedMcpServers = Array.isArray(config?.policy?.allowedMcpServers)
    ? config.policy.allowedMcpServers.map((item) => String(item ?? "").trim().toLowerCase())
    : [];
  if (config.larkCliBridge?.enabled && (allowedMcpServers.includes("*") || allowedMcpServers.includes("lark_cli_bridge"))) {
    const bridgeScriptPath = toForwardSlashPath(path.resolve(config.repoRoot, "src", "lark_cli_bridge_server.mjs"));
    const configPath = toForwardSlashPath(config.configPath);
    const nodePath = toForwardSlashPath(process.execPath);
    args.push(
      "-c", "mcp_servers.lark_cli_bridge.enabled=true",
      "-c", `mcp_servers.lark_cli_bridge.command=${toTomlLiteralString(nodePath)}`,
      "-c", `mcp_servers.lark_cli_bridge.args=${toTomlStringArray([bridgeScriptPath, "--config", configPath])}`
    );
  }
  args.push("app-server", "--listen", listenUrl);
  return [...launchSpec.argsPrefix, ...args];
}

function createChildSpawner() {
  return (command, args, options = {}) => nodeSpawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true
  });
}

function createWs(url) {
  return new WebSocket(url);
}

function summarizeMentions(mentions = []) {
  if (!Array.isArray(mentions) || !mentions.length) {
    return "";
  }
  return mentions
    .map((mention) => {
      const id = String(mention?.id || "").trim();
      const name = String(mention?.name || "").trim();
      return name && id ? `${name}(${id})` : name || id;
    })
    .filter(Boolean)
    .join(", ");
}

function sanitizeUserMessage(event, mentionConfig = {}) {
  let text = String(event?.text ?? "");
  const mentionIds = new Set((mentionConfig.botMentionIds || []).map((item) => String(item ?? "").trim()).filter(Boolean));
  const mentions = Array.isArray(event?.mentions) ? event.mentions : [];
  const matchedNames = new Set();
  for (const mention of mentions) {
    const id = String(mention?.id || "").trim();
    const name = String(mention?.name || "").trim();
    if (id && mentionIds.has(id) && name) {
      matchedNames.add(name);
    }
  }
  for (const name of matchedNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`@${escaped}(?=\\s|$|[，。！？、,:;；])`, "g"), " ");
  }
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildFinalReply(turnCollector) {
  const finalMessages = turnCollector.messages.filter((item) => item.phase === "final_answer");
  const fallbackMessages = turnCollector.messages.filter((item) => item.text);
  const lastMessage = finalMessages.at(-1) || fallbackMessages.at(-1) || null;
  let text = lastMessage?.text?.trim() || "";
  if (!text) {
    if (turnCollector.turn?.status === "failed") {
      text = turnCollector.turn?.error?.message || "Codex failed to finish the request.";
    } else {
      text = "Codex completed without a reply.";
    }
  }
  return text.trim();
}

function selectApprovalDecision(params, fallback) {
  const availableDecisions = Array.isArray(params?.availableDecisions) ? params.availableDecisions : [];
  const preferred = [
    "acceptForSession",
    "accept",
    "approve",
    "approved",
    "allow",
    "acceptWithExecpolicyAmendment",
    "applyNetworkPolicyAmendment"
  ];
  for (const name of preferred) {
    const matched = availableDecisions.find((decision) => {
      if (typeof decision === "string") {
        return decision === name;
      }
      return decision && typeof decision === "object" && Object.hasOwn(decision, name);
    });
    if (matched) {
      return matched;
    }
  }
  return fallback;
}

function buildPermissionGrant(params) {
  return {
    permissions: params?.additionalPermissions || params?.permissions || {
      filesystem: "full",
      network: { enabled: true }
    },
    scope: "session"
  };
}

function buildRecentTurnContext(session) {
  const turns = Array.isArray(session?.recentTurns) ? session.recentTurns : [];
  if (!session?.recoveredRecentTurns || !turns.length) {
    return "";
  }
  const lines = [
    "[Recovered Session Context]",
    "These recent completed turns were persisted by feishu_agent for continuity after restart."
  ];
  turns.slice(-6).forEach((turn, index) => {
    lines.push(`${index + 1}. user: ${turn.userText || "(empty)"}`);
    if (turn.assistantText) {
      lines.push(`   assistant: ${turn.assistantText}`);
    }
  });
  return lines.join("\n");
}

export function buildUserInput(event, conversationKey, options = {}) {
  const extraContext = [
    String(options.extraContext || "").trim(),
    buildRecentTurnContext(options.session)
  ].filter(Boolean).join("\n\n");
  const imageInputItems = Array.isArray(options.imageInputItems)
    ? options.imageInputItems
      .filter((item) => item?.path)
      .map((item) => ({ type: "localImage", path: String(item.path) }))
    : [];
  const lines = [
    "[Feishu Context]",
    `messageId: ${event.messageId}`,
    `chatId: ${event.chatId}`,
    `threadId: ${event.threadId || "(none)"}`,
    `conversationKey: ${conversationKey}`,
    `anchorDate: ${options.anchorDate || getCurrentLocalDate()}`,
    `mentions: ${summarizeMentions(event?.mentions) || "(none)"}`,
    "[User Message]",
    sanitizeUserMessage(event, options.mentionConfig)
  ];
  if (extraContext) {
    lines.splice(lines.length - 2, 0, "", "[Turn Context]", extraContext, "");
  }
  return [{ type: "text", text: lines.join("\n"), text_elements: [] }, ...imageInputItems];
}

export function getCurrentLocalDate(now = new Date()) {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  ].join("-");
}

export function buildThreadStartRequest(config, options = {}) {
  const hostInstructions = [
    String(config.hostInstructions || "").trim(),
    String(options.modeInstructions || "").trim()
  ].filter(Boolean).join(" ");
  return {
    cwd: config.codexHost.cwd,
    model: config.codexHost.model,
    approvalPolicy: config.policy.approvalPolicy,
    sandbox: config.policy.sandbox,
    config: config.policy.shellToolEnabled ? null : { shell_tool: false },
    baseInstructions: hostInstructions,
    experimentalRawEvents: false,
    persistExtendedHistory: false
  };
}

export function isThreadMissingError(error) {
  const message = String(error?.message || "");
  return /thread/i.test(message) && /(not found|unknown|missing)/i.test(message);
}

export function isTurnTimeoutError(error) {
  return /turn timed out/i.test(String(error?.message || ""));
}

export class CodexAppServerHost extends EventEmitter {
  constructor({
    config,
    logger,
    requestHandlers = {},
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    childSpawner = createChildSpawner(),
    wsFactory = createWs,
    portFinder = findFreePort,
    spawnProcess = true,
    listenUrl = null
  }) {
    super();
    this.config = config;
    this.logger = logger;
    this.requestHandlers = requestHandlers;
    this.reconnectDelayMs = reconnectDelayMs;
    this.childSpawner = childSpawner;
    this.wsFactory = wsFactory;
    this.portFinder = portFinder;
    this.spawnProcess = spawnProcess;
    this.listenUrl = listenUrl;
    this.launchSpec = resolveCodexLaunchSpec();
    this.pendingRequests = new Map();
    this.activeTurnCollectors = new Map();
    this.connected = false;
    this.stopped = false;
    this.connectionReady = null;
    this.requestCounter = 0;
    this.ws = null;
    this.child = null;
  }

  async start() {
    this.stopped = false;
    await this.ensureConnected();
  }

  async stop() {
    this.stopped = true;
    this.connected = false;
    this.connectionReady = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Best-effort shutdown.
      }
      this.ws = null;
    }
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    for (const pending of this.pendingRequests.values()) {
      if (pending.timeoutHandle) {
        clearTimeout(pending.timeoutHandle);
      }
      pending.reject(new Error("Codex app-server stopped"));
    }
    this.pendingRequests.clear();
    for (const collector of this.activeTurnCollectors.values()) {
      if (collector.timeoutHandle) {
        clearTimeout(collector.timeoutHandle);
      }
      collector.reject(new Error("Codex app-server stopped"));
    }
    this.activeTurnCollectors.clear();
  }

  getRuntimeState() {
    return { connected: this.connected && this.ws && this.ws.readyState === WebSocket.OPEN };
  }

  async ensureConnected() {
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectionReady) {
      return this.connectionReady.promise;
    }
    const deferred = createDeferred();
    this.connectionReady = deferred;
    void this.#connectLoop(deferred);
    return deferred.promise;
  }

  async createThread(options = {}) {
    const response = await this.sendRequest("thread/start", buildThreadStartRequest(this.config, options), {
      timeoutMs: this.config.codexHost.turnTimeoutMs
    });
    return response.thread;
  }

  async interruptTurn(threadId, turnId = null) {
    if (!turnId) {
      await this.logger.host("warn", "turn interrupt skipped because turnId is missing", { threadId });
      return;
    }
    try {
      await this.sendRequest("turn/interrupt", { threadId, turnId }, {
        timeoutMs: DEFAULT_JSON_RPC_REQUEST_TIMEOUT_MS
      });
    } catch (error) {
      await this.logger.host("warn", "turn interrupt failed", {
        threadId,
        turnId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  async runTurn({ threadId, input, timeoutMs, conversationKey }) {
    await this.ensureConnected();
    const collector = {
      threadId,
      turnId: null,
      conversationKey,
      messages: [],
      pendingMcpToolCalls: [],
      turn: null,
      resolve: null,
      reject: null,
      timeoutHandle: null
    };
    collector.promise = new Promise((resolve, reject) => {
      collector.resolve = resolve;
      collector.reject = reject;
    });
    this.activeTurnCollectors.set(threadId, collector);
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null;
    try {
      const response = await this.sendRequest("turn/start", {
        threadId,
        input,
        effort: this.config.codexHost.reasoningEffort
      }, {
        timeoutMs
      });
      collector.turnId = response.turn?.id || collector.turnId;
      const remainingTimeoutMs = deadline ? Math.max(1, deadline - Date.now()) : 0;
      if (remainingTimeoutMs > 0) {
        collector.timeoutHandle = setTimeout(async () => {
          collector.reject(new Error(`turn timed out after ${timeoutMs}ms`));
          this.activeTurnCollectors.delete(threadId);
          await this.interruptTurn(threadId, collector.turnId);
        }, remainingTimeoutMs);
      }
      const result = await collector.promise;
      return {
        turn: result.turn,
        text: buildFinalReply(result)
      };
    } finally {
      if (collector.timeoutHandle) {
        clearTimeout(collector.timeoutHandle);
      }
      this.activeTurnCollectors.delete(threadId);
    }
  }

  async sendRequest(method, params, options = {}) {
    await this.ensureConnected();
    const id = ++this.requestCounter;
    const deferred = createDeferred();
    const timeoutMs = Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_JSON_RPC_REQUEST_TIMEOUT_MS;
    let timeoutHandle = null;
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        this.pendingRequests.delete(id);
        deferred.reject(new Error(`JSON-RPC request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
    }
    this.pendingRequests.set(id, { ...deferred, timeoutHandle });
    await this.logger.host("info", "client request", {
      method,
      id,
      paramsPreview: clipText(JSON.stringify(params), 220)
    });
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return deferred.promise;
  }

  async #connectLoop(deferred) {
    while (!this.stopped) {
      try {
        if (!this.listenUrl) {
          const port = await this.portFinder();
          this.listenUrl = `ws://127.0.0.1:${port}`;
        }
        if (this.spawnProcess) {
          await this.#spawnChildIfNeeded();
        }
        await this.#connectSocket();
        await this.#initialize();
        this.connected = true;
        deferred.resolve();
        return;
      } catch (error) {
        await this.logger.host("warn", "Codex host connection attempt failed", {
          listenUrl: this.listenUrl,
          error: error instanceof Error ? error.message : String(error)
        });
        await sleep(this.reconnectDelayMs);
      }
    }
    deferred.reject(new Error("Codex host stopped before connecting"));
  }

  async #spawnChildIfNeeded() {
    if (this.child) {
      return;
    }
    const childArgs = buildCodexChildArgs(this.config, this.listenUrl, this.launchSpec);
    this.child = this.childSpawner(this.launchSpec.command, childArgs, { cwd: this.config.repoRoot });
    await this.logger.host("info", "starting codex app-server child", {
      command: this.launchSpec.command,
      args: childArgs,
      cwd: this.config.repoRoot
    });
    this.child.stdout.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text) {
        void this.logger.host("info", "codex child stdout", { text });
      }
    });
    this.child.stderr.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text) {
        void this.logger.host("warn", "codex child stderr", { text });
      }
    });
    let childExitHandled = false;
    const handleChildExit = (error, metadata = {}) => {
      if (childExitHandled) {
        return;
      }
      childExitHandled = true;
      void this.logger.host("warn", "codex child exited", metadata);
      this.child = null;
      void this.#handleDisconnect(error);
    };
    this.child.on("error", (error) => {
      handleChildExit(error, {
        error: error instanceof Error ? error.message : String(error)
      });
    });
    this.child.on("close", (code, signal) => {
      handleChildExit(new Error(`Codex child exited (${code ?? "null"})`), { code, signal });
    });
  }

  async #connectSocket() {
    return new Promise((resolve, reject) => {
      const ws = this.wsFactory(this.listenUrl);
      const onError = (error) => {
        ws.removeAllListeners();
        reject(error);
      };
      ws.once("error", onError);
      ws.once("open", () => {
        ws.off("error", onError);
        this.ws = ws;
        ws.on("message", (data) => {
          void this.#handleMessage(data.toString());
        });
        ws.on("close", () => {
          void this.#handleDisconnect(new Error("websocket closed"));
        });
        resolve();
      });
    });
  }

  async #initialize() {
    const initResponse = await this.#sendRawRequest("initialize", {
      clientInfo: { name: "feishu-agent", version: "1.0.0" },
      capabilities: { experimentalApi: true, optOutNotificationMethods: [] }
    });
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
    await this.logger.host("info", "Codex host initialized", {
      userAgent: initResponse.userAgent,
      platformOs: initResponse.platformOs,
      codexHome: initResponse.codexHome
    });
  }

  async #sendRawRequest(method, params, options = {}) {
    const id = ++this.requestCounter;
    const deferred = createDeferred();
    const timeoutMs = Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_JSON_RPC_REQUEST_TIMEOUT_MS;
    let timeoutHandle = null;
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        this.pendingRequests.delete(id);
        deferred.reject(new Error(`JSON-RPC request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
    }
    this.pendingRequests.set(id, { ...deferred, timeoutHandle });
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return deferred.promise;
  }

  async #handleDisconnect(error) {
    if (this.stopped) {
      return;
    }
    this.connected = false;
    this.ws = null;
    this.connectionReady = null;
    for (const pending of this.pendingRequests.values()) {
      if (pending.timeoutHandle) {
        clearTimeout(pending.timeoutHandle);
      }
      pending.reject(error);
    }
    this.pendingRequests.clear();
    for (const collector of this.activeTurnCollectors.values()) {
      if (collector.timeoutHandle) {
        clearTimeout(collector.timeoutHandle);
      }
      collector.reject(error);
    }
    this.activeTurnCollectors.clear();
    await this.logger.host("warn", "Codex host disconnected", {
      error: error instanceof Error ? error.message : String(error)
    });
  }

  async #handleMessage(rawMessage) {
    let message;
    try {
      message = JSON.parse(rawMessage);
    } catch (error) {
      await this.logger.host("warn", "failed to parse websocket message", {
        raw: clipText(rawMessage, 240),
        error: error instanceof Error ? error.message : String(error)
      });
      return;
    }
    if (message.method && Object.prototype.hasOwnProperty.call(message, "id")) {
      await this.#handleServerRequest(message);
      return;
    }
    if (message.method) {
      await this.#handleNotification(message);
      return;
    }
    const pending = this.pendingRequests.get(message.id);
    if (!pending) {
      return;
    }
    this.pendingRequests.delete(message.id);
    if (pending.timeoutHandle) {
      clearTimeout(pending.timeoutHandle);
    }
    if (message.error) {
      pending.reject(new JsonRpcRequestError(
        message.error.message || "JSON-RPC request failed",
        message.error.code,
        message.error.data
      ));
      return;
    }
    pending.resolve(message.result);
  }

  async #handleServerRequest(request) {
    const threadId = request.params?.threadId || null;
    const collector = threadId ? this.activeTurnCollectors.get(threadId) : null;
    await this.logger.host("info", "server request", {
      method: request.method,
      id: request.id,
      paramsPreview: clipText(JSON.stringify(request.params), 220)
    });
    try {
      let result;
      switch (request.method) {
        case "item/commandExecution/requestApproval":
          result = { decision: selectApprovalDecision(request.params, "approve") };
          break;
        case "item/fileChange/requestApproval":
          result = { decision: selectApprovalDecision(request.params, "acceptForSession") };
          break;
        case "item/permissions/requestApproval":
          result = buildPermissionGrant(request.params);
          break;
        case "item/tool/requestUserInput":
          result = await this.requestHandlers.onToolRequestUserInput?.(request.params) || { answers: {} };
          break;
        case "mcpServer/elicitation/request":
          result = await this.requestHandlers.onMcpServerElicitationRequest?.({
            ...request.params,
            toolCall: collector ? dequeuePendingMcpToolCall(collector, request.params?.serverName) : null
          }) || { action: "decline", content: null, _meta: null };
          break;
        case "item/tool/call":
          result = {
            success: false,
            contentItems: [{ type: "inputText", text: "The requested client-side dynamic tool is not implemented by this relay." }]
          };
          break;
        default:
          throw new Error(`Unsupported server request: ${request.method}`);
      }
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    } catch (error) {
      this.ws.send(JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32_000, message: error instanceof Error ? error.message : String(error) }
      }));
    }
  }

  async #handleNotification(notification) {
    const threadId = notification.params?.threadId || null;
    const collector = threadId ? this.activeTurnCollectors.get(threadId) : null;
    await this.logger.host("info", "server notification", {
      method: notification.method,
      paramsPreview: clipText(JSON.stringify(notification.params), 220)
    });
    switch (notification.method) {
      case "item/started":
        if (collector && notification.params?.turnId && (!collector.turnId || collector.turnId === notification.params.turnId)) {
          collector.turnId = collector.turnId || notification.params.turnId;
          const item = notification.params.item;
          if (item?.type === "mcpToolCall") {
            collector.pendingMcpToolCalls.push({
              id: item.id || "",
              server: item.server || "",
              tool: item.tool || "",
              arguments: item.arguments || {},
              status: item.status || "",
              threadId,
              turnId: notification.params.turnId
            });
          }
        }
        break;
      case "item/completed":
        if (collector && notification.params?.turnId && (!collector.turnId || collector.turnId === notification.params.turnId)) {
          collector.turnId = collector.turnId || notification.params.turnId;
          const item = notification.params.item;
          if (item?.type === "agentMessage") {
            collector.messages.push({ text: item.text, phase: item.phase || null });
          }
        }
        break;
      case "turn/completed":
        if (collector && (!collector.turnId || collector.turnId === notification.params.turn.id)) {
          collector.turnId = collector.turnId || notification.params.turn.id;
          collector.turn = notification.params.turn;
          collector.resolve({
            turn: notification.params.turn,
            messages: collector.messages
          });
        }
        break;
      case "error":
        await this.logger.host("error", "server error notification", { details: notification.params });
        break;
      default:
        break;
    }
  }
}

function dequeuePendingMcpToolCall(collector, serverName) {
  const pending = collector?.pendingMcpToolCalls || [];
  if (!pending.length) {
    return null;
  }
  const normalizedServer = String(serverName || "").trim().toLowerCase();
  const index = pending.findIndex((item) => String(item.server || "").trim().toLowerCase() === normalizedServer);
  if (index < 0) {
    return pending.shift() || null;
  }
  const [item] = pending.splice(index, 1);
  return item || null;
}
