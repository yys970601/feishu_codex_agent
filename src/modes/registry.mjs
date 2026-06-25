import { feishuAssistantMode } from "./feishu_assistant/index.mjs";

const MODES = new Map([
  [feishuAssistantMode.id, feishuAssistantMode]
]);

export function isRegisteredModeId(value) {
  return MODES.has(String(value ?? "").trim());
}

function normalizeModeId(value) {
  const modeId = String(value ?? "").trim();
  return isRegisteredModeId(modeId) ? modeId : feishuAssistantMode.id;
}

export function resolveMode(modeId) {
  return MODES.get(normalizeModeId(modeId)) || feishuAssistantMode;
}

export function resolveConfiguredModeId(rawConfig) {
  return normalizeModeId(rawConfig?.mode);
}

function normalizeBindingMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, modeId]) => [String(key ?? "").trim(), normalizeModeId(modeId)])
      .filter(([key]) => key)
  );
}

export function normalizeModeRouting(rawConfig) {
  const rawRouting = rawConfig?.modeRouting || {};
  return {
    defaultMode: normalizeModeId(rawRouting.defaultMode || rawConfig?.mode),
    chatBindings: normalizeBindingMap(rawRouting.chatBindings),
    senderBindings: normalizeBindingMap(rawRouting.senderBindings),
    commandBindings: normalizeBindingMap(rawRouting.commandBindings),
    allowIntentFallback: false
  };
}

export function resolveModeForEvent(event, config, currentModeId = null) {
  if (currentModeId && MODES.has(currentModeId)) {
    return currentModeId;
  }

  const routing = config?.modeRouting || normalizeModeRouting(config);
  const chatId = String(event?.chatId ?? "").trim();
  if (chatId && routing.chatBindings[chatId]) {
    return routing.chatBindings[chatId];
  }

  const senderId = String(event?.senderId ?? "").trim();
  if (senderId && routing.senderBindings[senderId]) {
    return routing.senderBindings[senderId];
  }

  const command = String(event?.text ?? "").trim().split(/\s+/)[0] || "";
  if (command && routing.commandBindings[command]) {
    return routing.commandBindings[command];
  }

  return routing.defaultMode;
}
