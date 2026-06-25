import { renderReply } from "./renderers/render_reply.mjs";

const DEFAULT_MINIMAL_REPLY_MAX_CHARS = 180;
const DEFAULT_SAFE_REPLY_MAX_CHARS = 12_000;
const DEFAULT_EMERGENCY_TEXT = "已收到，请补充更具体信息后继续。";

const BLOCKED_LINE_PATTERNS = [
  /command failed/i,
  /lark-cli/i,
  /--reply-in-thread/i,
  /bot policy:/i,
  /http\s*400/i,
  /api_error/i,
  /do not pass the audit/i,
  /"ok"\s*:/i,
  /"error"\s*:/i,
  /"message"\s*:/i,
  /^\s*tools?:/i,
  /^\s*用到的工具/u
];

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

function createTextReply(text, fallbackLevel) {
  return {
    type: "text",
    text,
    fallbackLevel
  };
}

function getRenderedReplyLength(reply) {
  if (!reply) {
    return 0;
  }
  if (reply.type === "post") {
    return String(reply.content ?? "").length;
  }
  return String(reply.text ?? "").length;
}

function shouldDropLine(line) {
  const trimmed = String(line ?? "");
  if (!trimmed.trim()) {
    return false;
  }
  return BLOCKED_LINE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function compressBlankLines(text) {
  return normalizeNewlines(text).replace(/\n{3,}/g, "\n\n");
}

function finalizeSafeText(text, maxChars = DEFAULT_SAFE_REPLY_MAX_CHARS) {
  const normalized = compressBlankLines(text)
    .replace(/[^\S\n]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return normalized.slice(0, maxChars).replace(/\n+$/g, "");
}

function buildSafeReplyText(text) {
  const keptLines = normalizeNewlines(text)
    .split("\n")
    .filter((line) => !shouldDropLine(line));
  return finalizeSafeText(keptLines.join("\n"));
}

function buildMinimalReplyFromText(text) {
  const lines = buildSafeReplyText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const picked = lines.slice(0, 3);
  if (!picked.length) {
    return DEFAULT_EMERGENCY_TEXT;
  }
  const normalized = picked.join("\n");
  if (normalized.length <= DEFAULT_MINIMAL_REPLY_MAX_CHARS) {
    return normalized;
  }
  return normalized.slice(0, DEFAULT_MINIMAL_REPLY_MAX_CHARS).trim();
}

function buildOrderedReplies(renderedReplies, safeText, minimalText, emergencyText) {
  const replies = [...renderedReplies];
  if (safeText) {
    replies.push(createTextReply(safeText, "safe_text"));
  }
  if (minimalText) {
    replies.push(createTextReply(minimalText, "minimal_text"));
  }
  if (emergencyText) {
    replies.push(createTextReply(emergencyText, "emergency_text"));
  }
  return replies.filter(Boolean);
}

export function createReplyFallbackChain(rawText, { kind = "plain", replyStyle, mentionUserId = "", mentionUserName = "" } = {}) {
  const originalText = String(rawText ?? "");
  const renderResult = renderReply(originalText, {
    kind,
    replyStyle,
    mentionUserId,
    mentionUserName
  });
  const safeText = buildSafeReplyText(originalText);
  const minimalText = buildMinimalReplyFromText(originalText);
  const emergencyText = DEFAULT_EMERGENCY_TEXT;
  const fallbackChain = buildOrderedReplies(
    renderResult.renderedReplies,
    safeText,
    minimalText,
    emergencyText
  );

  return {
    kind,
    replyStyle: renderResult.replyStyle,
    originalText,
    blocks: renderResult.blocks,
    safeText,
    minimalText,
    emergencyText,
    primaryReply: fallbackChain[0] || null,
    fallbackReplies: fallbackChain.slice(1),
    fallbackChain,
    originalReply: createTextReply(originalText, "original")
  };
}

export function buildReplyFallbackMeta(chain) {
  const levels = [{
    level: "original",
    type: "text",
    length: String(chain.originalText ?? "").length
  }];
  for (const reply of chain.fallbackChain || []) {
    levels.push({
      level: reply.fallbackLevel,
      type: reply.type,
      length: getRenderedReplyLength(reply)
    });
  }
  return {
    kind: chain.kind,
    replyStyle: chain.replyStyle,
    levels
  };
}
