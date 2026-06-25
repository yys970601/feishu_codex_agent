import fs from "node:fs/promises";
import path from "node:path";
import { resolvePath } from "./util.mjs";
import { buildCapabilityPolicy } from "./capability_profiles/registry.mjs";
import { isRegisteredCapabilityProfileId } from "./capability_profiles/registry.mjs";
import { isRegisteredModeId, normalizeModeRouting, resolveConfiguredModeId } from "./modes/registry.mjs";

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_MODE = "feishu_assistant";
const DEFAULT_CAPABILITY_PROFILE = "feishu_basic";
const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_QUESTION_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_SESSION_REAP_INTERVAL_MS = 60 * 1000;
const DEFAULT_LARK_CLI_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_LARK_CLI_MAX_OUTPUT_CHARS = 0;
const DEFAULT_LARK_CLI_COMMAND_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOG_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_LOG_MAX_BACKUP_FILES = 3;
const DEFAULT_LOG_MAX_TRACE_FILES = 50;
const DEFAULT_LOG_MAX_TRACE_AGE_MS = 5 * 24 * 60 * 60 * 1000;
const DEFAULT_IMAGE_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_IMAGE_CACHE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const LARK_CLI_IDENTITIES = new Set(["auto", "user", "bot"]);
const DEFAULT_MENTIONLESS_MESSAGE_TYPES = ["interactive", "merge_forward"];
const SUPPORTED_MENTIONLESS_MESSAGE_TYPES = new Set(["text", "post", "interactive", "merge_forward", "image"]);
const ALLOWED_TOP_LEVEL_CONFIG_FIELDS = new Set([
  "mode",
  "capabilityProfile",
  "feishuAdapter",
  "codexHost",
  "larkCliBridge",
  "policy",
  "logging",
  "session",
  "modeRouting",
  "replySafety"
]);

function asString(value, fallback = "") {
  return String(value ?? fallback).trim();
}

function asOptionalString(value) {
  const text = asString(value);
  return text || null;
}

function asPositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function asBoolean(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function asNonNegativeInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function asStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function asMessageTypeArray(value) {
  const items = asStringArray(value).map((item) => item.toLowerCase());
  return items.length ? items : DEFAULT_MENTIONLESS_MESSAGE_TYPES;
}

function asStringRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, item]) => [String(key ?? "").trim(), String(item ?? "").trim()])
      .filter(([key, item]) => key && item)
  );
}

function asAllowedLarkCliPrefixes(value) {
  return asStringArray(value)
    .map((item) => item.split(/\s+/).map((part) => part.trim()).filter(Boolean))
    .filter((parts) => parts.length > 0);
}

async function loadSensitiveReplacements(configDir, replySafety, absoluteConfigPath) {
  const sensitiveWordsFile = asOptionalString(replySafety?.sensitiveWordsFile);
  if (!sensitiveWordsFile) {
    return {
      sensitiveWordsFile: null,
      sensitiveReplacements: []
    };
  }

  const resolvedFile = resolvePath(configDir, sensitiveWordsFile);
  let text;
  try {
    text = await fs.readFile(resolvedFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        sensitiveWordsFile: resolvedFile,
        sensitiveReplacements: []
      };
    }
    throw error;
  }

  if (!String(text).trim()) {
    return {
      sensitiveWordsFile: resolvedFile,
      sensitiveReplacements: []
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid replySafety.sensitiveWordsFile JSON in ${resolvedFile}: ${error.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid replySafety.sensitiveWordsFile in ${absoluteConfigPath}: root must be an object.`);
  }
  if (!Array.isArray(parsed.replacements)) {
    throw new Error(`Invalid replySafety.sensitiveWordsFile in ${absoluteConfigPath}: replacements must be an array.`);
  }

  const sensitiveReplacements = parsed.replacements.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid sensitive replacement at index ${index} in ${resolvedFile}: item must be an object.`);
    }
    const word = asString(item.word);
    const replacement = asString(item.replacement);
    if (!word || !replacement) {
      throw new Error(`Invalid sensitive replacement at index ${index} in ${resolvedFile}: word and replacement are required.`);
    }
    return { word, replacement };
  });

  return {
    sensitiveWordsFile: resolvedFile,
    sensitiveReplacements
  };
}

function asLarkCliIdentity(value, fallback = "auto") {
  const text = asString(value, fallback) || fallback;
  return LARK_CLI_IDENTITIES.has(text) ? text : fallback;
}

function asReasoningEffort(value) {
  const text = asOptionalString(value);
  if (!text) {
    return null;
  }
  return REASONING_EFFORTS.has(text) ? text : null;
}

export async function loadConfig(configPath) {
  const absoluteConfigPath = path.resolve(configPath);
  const configDir = path.dirname(absoluteConfigPath);
  const repoRoot = path.resolve(configDir, "..");
  const raw = JSON.parse(await fs.readFile(absoluteConfigPath, "utf8"));
  const unsupportedTopLevelFields = Object.keys(raw)
    .map((key) => String(key ?? "").trim())
    .filter((key) => key && !ALLOWED_TOP_LEVEL_CONFIG_FIELDS.has(key));
  if (unsupportedTopLevelFields.length) {
    throw new Error(
      `Unsupported top-level config field(s) in ${absoluteConfigPath}: ${unsupportedTopLevelFields.join(", ")}.`
    );
  }

  const configuredMode = asOptionalString(raw.mode) || DEFAULT_MODE;
  if (!isRegisteredModeId(configuredMode)) {
    throw new Error(`Unsupported mode in ${absoluteConfigPath}: ${configuredMode}`);
  }

  const configuredCapabilityProfile = asOptionalString(raw.capabilityProfile) || DEFAULT_CAPABILITY_PROFILE;
  if (!isRegisteredCapabilityProfileId(configuredCapabilityProfile)) {
    throw new Error(`Unsupported capabilityProfile in ${absoluteConfigPath}: ${configuredCapabilityProfile}`);
  }

  const feishuAdapter = raw.feishuAdapter || {};
  const codexHost = raw.codexHost || {};
  const larkCliBridge = raw.larkCliBridge || {};
  const policy = raw.policy || {};
  const logging = raw.logging || {};
  const session = raw.session || {};
  const replySafety = raw.replySafety || {};
  const loadedReplySafety = await loadSensitiveReplacements(configDir, replySafety, absoluteConfigPath);

  const bridgeDefaultIdentity = asLarkCliIdentity(larkCliBridge.defaultIdentity, "auto");

  const normalizedRawConfig = {
    configPath: absoluteConfigPath,
    repoRoot,
    mode: configuredMode,
    capabilityProfile: configuredCapabilityProfile,
    feishuAdapter: {
      profile: asString(feishuAdapter.profile),
      allowedChatIds: asStringArray(feishuAdapter.allowedChatIds),
      allowedSenderIds: asStringArray(feishuAdapter.allowedSenderIds),
      allowedBotSenderIds: asStringArray(feishuAdapter.allowedBotSenderIds),
      botMentionIds: asStringArray(feishuAdapter.botMentionIds),
      acceptWithoutMentionMessageTypes: asMessageTypeArray(feishuAdapter.acceptWithoutMentionMessageTypes),
      selfSenderIds: asStringArray(feishuAdapter.selfSenderIds),
      enablePolling: Boolean(feishuAdapter.enablePolling),
      replyMode: asString(feishuAdapter.replyMode, "reply_in_thread") === "main_chat"
        ? "main_chat"
        : "reply_in_thread",
      pollIntervalMs: asPositiveInteger(feishuAdapter.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
      pageSize: asPositiveInteger(feishuAdapter.pageSize, DEFAULT_PAGE_SIZE),
      commandTimeoutMs: DEFAULT_LARK_CLI_COMMAND_TIMEOUT_MS,
      commandMaxOutputBytes: DEFAULT_LARK_CLI_COMMAND_MAX_OUTPUT_BYTES,
      replySafety: loadedReplySafety
    },
    codexHost: {
      cwd: resolvePath(repoRoot, codexHost.cwd || "."),
      model: asOptionalString(codexHost.model),
      reasoningEffort: asReasoningEffort(codexHost.reasoningEffort),
      profile: asOptionalString(codexHost.profile),
      turnTimeoutMs: asPositiveInteger(codexHost.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS),
      questionTimeoutMs: asPositiveInteger(codexHost.questionTimeoutMs, DEFAULT_QUESTION_TIMEOUT_MS)
    },
    larkCliBridge: {
      enabled: larkCliBridge.enabled === undefined ? true : Boolean(larkCliBridge.enabled),
      profile: asString(larkCliBridge.profile),
      defaultIdentity: bridgeDefaultIdentity,
      allowedCommandPrefixes: asAllowedLarkCliPrefixes(larkCliBridge.allowedCommandPrefixes),
      commandTimeoutMs: asPositiveInteger(larkCliBridge.commandTimeoutMs, DEFAULT_LARK_CLI_COMMAND_TIMEOUT_MS),
      maxOutputChars: asNonNegativeInteger(larkCliBridge.maxOutputChars, DEFAULT_LARK_CLI_MAX_OUTPUT_CHARS),
      commandMaxOutputBytes: DEFAULT_LARK_CLI_COMMAND_MAX_OUTPUT_BYTES
    },
    policy: {
      shellToolEnabled: policy.shellToolEnabled === undefined ? undefined : Boolean(policy.shellToolEnabled),
      sandbox: asString(policy.sandbox, "danger-full-access") || "danger-full-access",
      approvalPolicy: asString(policy.approvalPolicy, "never") || "never",
      autoApproveMcpServers: asStringArray(policy.autoApproveMcpServers),
      allowedMcpServers: asStringArray(policy.allowedMcpServers)
    },
    logging: {
      logDir: resolvePath(configDir, logging.logDir || path.join(repoRoot, "logs")),
      runtimeStatusFile: resolvePath(configDir, logging.runtimeStatusFile || path.join(logging.logDir || path.join(repoRoot, "logs"), "runtime-status.json")),
      instanceLockFile: resolvePath(configDir, logging.instanceLockFile || path.join(logging.logDir || path.join(repoRoot, "logs"), "service.lock")),
      maxFileBytes: asPositiveInteger(logging.maxFileBytes, DEFAULT_LOG_MAX_FILE_BYTES),
      maxBackupFiles: asNonNegativeInteger(logging.maxBackupFiles, DEFAULT_LOG_MAX_BACKUP_FILES),
      maxTraceFiles: asNonNegativeInteger(logging.maxTraceFiles, DEFAULT_LOG_MAX_TRACE_FILES),
      maxTraceAgeMs: asNonNegativeInteger(logging.maxTraceAgeMs, DEFAULT_LOG_MAX_TRACE_AGE_MS),
      imageCacheMaxAgeMs: asNonNegativeInteger(logging.imageCacheMaxAgeMs, DEFAULT_IMAGE_CACHE_MAX_AGE_MS),
      imageCachePruneIntervalMs: asNonNegativeInteger(logging.imageCachePruneIntervalMs, DEFAULT_IMAGE_CACHE_PRUNE_INTERVAL_MS),
      codexRpcVerbose: Boolean(logging.codexRpcVerbose),
      logAgentMessageDelta: Boolean(logging.logAgentMessageDelta)
    },
    session: {
      idleTtlMs: asPositiveInteger(session.idleTtlMs, DEFAULT_SESSION_IDLE_TTL_MS),
      reapIntervalMs: asPositiveInteger(session.reapIntervalMs, DEFAULT_SESSION_REAP_INTERVAL_MS),
      persistenceFile: resolvePath(configDir, session.persistenceFile || path.join(logging.logDir || path.join(repoRoot, "logs"), "session-state.json")),
      processedMessageWindow: asPositiveInteger(session.processedMessageWindow, 100),
      recentTurnWindow: asPositiveInteger(session.recentTurnWindow, 6)
    },
    modeRouting: {
      defaultMode: asOptionalString(raw.modeRouting?.defaultMode),
      chatBindings: asStringRecord(raw.modeRouting?.chatBindings),
      senderBindings: asStringRecord(raw.modeRouting?.senderBindings),
      commandBindings: asStringRecord(raw.modeRouting?.commandBindings),
      allowIntentFallback: Boolean(raw.modeRouting?.allowIntentFallback)
    },
    replySafety: loadedReplySafety
  };

  const capabilityPolicy = buildCapabilityPolicy(normalizedRawConfig);
  const modeRouting = normalizeModeRouting({
    ...normalizedRawConfig,
    mode: normalizedRawConfig.mode || resolveConfiguredModeId(normalizedRawConfig)
  });
  const normalized = {
    ...normalizedRawConfig,
    mode: resolveConfiguredModeId(normalizedRawConfig),
    capabilityProfile: capabilityPolicy.capabilityProfile,
    policy: {
      ...normalizedRawConfig.policy,
      ...capabilityPolicy.policy
    },
    larkCliBridge: {
      ...normalizedRawConfig.larkCliBridge,
      ...capabilityPolicy.larkCliBridge
    },
    hostInstructions: capabilityPolicy.hostInstructions,
    capabilityProfileView: capabilityPolicy.capabilityProfileView,
    modeRouting
  };

  if (!normalized.feishuAdapter.botMentionIds.length) {
    throw new Error(`feishuAdapter.botMentionIds is required in ${absoluteConfigPath}`);
  }
  const unsupportedMentionlessMessageTypes = normalized.feishuAdapter.acceptWithoutMentionMessageTypes
    .filter((item) => !SUPPORTED_MENTIONLESS_MESSAGE_TYPES.has(item));
  if (unsupportedMentionlessMessageTypes.length) {
    throw new Error(
      `Unsupported feishuAdapter.acceptWithoutMentionMessageTypes value(s) in ${absoluteConfigPath}: ${unsupportedMentionlessMessageTypes.join(", ")}`
    );
  }
  if (!normalized.codexHost.cwd) {
    throw new Error(`codexHost.cwd is required in ${absoluteConfigPath}`);
  }
  return normalized;
}
