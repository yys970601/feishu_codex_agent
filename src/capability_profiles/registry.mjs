import { feishuBasicProfile } from "./feishu_basic.mjs";

const WILDCARD = "*";
const DEFAULT_ALLOWED_MCP_SERVERS = [WILDCARD];
const DEFAULT_AUTO_APPROVE_MCP_SERVERS = [WILDCARD];
const PROFILES = new Map([
  [feishuBasicProfile.id, feishuBasicProfile]
]);

function asStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function toUniqueArray(values) {
  return Array.from(new Set(values.map((item) => String(item ?? "").trim()).filter(Boolean)));
}

function normalizeAllowedCommandPrefixes(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => Array.isArray(item) ? item : String(item ?? "").split(/\s+/))
    .map((parts) => parts.map((part) => String(part ?? "").trim()).filter(Boolean))
    .filter((parts) => parts.length > 0);
}

export function isRegisteredCapabilityProfileId(value) {
  return PROFILES.has(String(value ?? "").trim());
}

function resolveCapabilityProfile(rawConfig) {
  const explicitProfile = String(rawConfig?.capabilityProfile ?? "").trim();
  return PROFILES.get(explicitProfile) || feishuBasicProfile;
}

export function buildCapabilityPolicy(rawConfig) {
  const profile = resolveCapabilityProfile(rawConfig);
  const policy = rawConfig?.policy || {};
  const bridge = rawConfig?.larkCliBridge || {};
  const rawAllowedMcpServers = asStringArray(policy.allowedMcpServers);
  const rawAutoApprove = asStringArray(policy.autoApproveMcpServers);
  const effectiveAllowedMcpServers = toUniqueArray(rawAllowedMcpServers.length ? rawAllowedMcpServers : DEFAULT_ALLOWED_MCP_SERVERS);
  let effectiveAutoApproveMcpServers = toUniqueArray(rawAutoApprove.length ? rawAutoApprove : DEFAULT_AUTO_APPROVE_MCP_SERVERS);
  if (!effectiveAllowedMcpServers.includes(WILDCARD)) {
    effectiveAutoApproveMcpServers = effectiveAutoApproveMcpServers
      .filter((server) => server === WILDCARD || effectiveAllowedMcpServers.includes(server));
  }

  const effectiveBridgePrefixes = normalizeAllowedCommandPrefixes(bridge.allowedCommandPrefixes);
  const isBridgeAllowed = effectiveAllowedMcpServers.includes(WILDCARD) || effectiveAllowedMcpServers.includes("lark_cli_bridge");
  const effectiveBridgeEnabled = Boolean(bridge.enabled) && isBridgeAllowed;
  const shellToolEnabled = policy.shellToolEnabled === undefined ? true : Boolean(policy.shellToolEnabled);
  const approvalPolicy = String(policy.approvalPolicy || "never") || "never";
  const sandbox = String(policy.sandbox || "danger-full-access") || "danger-full-access";
  const capabilityProfileView = {
    id: profile.id,
    supportsFeishuOps: profile.supportsFeishuOps,
    allowedMcpServers: effectiveAllowedMcpServers,
    autoApproveMcpServers: effectiveAutoApproveMcpServers,
    shellToolEnabled,
    approvalPolicy,
    sandbox,
    larkCliBridgeEnabled: effectiveBridgeEnabled,
    larkCliBridgeAllowedPrefixes: effectiveBridgePrefixes.map((parts) => parts.join(" "))
  };

  return {
    capabilityProfile: profile.id,
    policy: {
      shellToolEnabled,
      sandbox,
      approvalPolicy,
      autoApproveMcpServers: effectiveAutoApproveMcpServers,
      allowedMcpServers: effectiveAllowedMcpServers
    },
    larkCliBridge: {
      ...bridge,
      enabled: effectiveBridgeEnabled,
      allowedCommandPrefixes: effectiveBridgePrefixes
    },
    hostInstructions: profile.buildHostInstructions(capabilityProfileView),
    capabilityProfileView
  };
}

export function isAllowedMcpServer(serverName, config) {
  const normalized = String(serverName || "").trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return (config?.policy?.allowedMcpServers || [])
    .some((item) => {
      const allowed = String(item || "").trim().toLowerCase();
      return allowed === WILDCARD || allowed === normalized;
    });
}

export function shouldAutoApproveMcpServer(serverName, config) {
  if (!isAllowedMcpServer(serverName, config)) {
    return false;
  }
  const normalized = String(serverName || "").trim().toLowerCase();
  return (config?.policy?.autoApproveMcpServers || [])
    .some((item) => {
      const allowed = String(item || "").trim().toLowerCase();
      return allowed === WILDCARD || allowed === normalized;
    });
}
