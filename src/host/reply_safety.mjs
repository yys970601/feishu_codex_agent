import { buildReplyFallbackMeta, createReplyFallbackChain } from "../domain/reply/reply_fallbacks.mjs";

const AUDIT_BLOCKED_TEXT = "回复已生成，但群内回帖被飞书审核拦截。请联系维护同学查看本地日志或稍后重试。";
const GENERIC_FAILURE_TEXT = "当前处理失败，请稍后重试；如持续失败，请联系维护同学查看本地日志。";

function normalizeSensitiveReplacements(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => ({
      word: String(item?.word ?? ""),
      replacement: String(item?.replacement ?? "")
    }))
    .filter((item) => item.word && item.replacement);
}

function replaceAllLiteral(text, word, replacement) {
  return String(text ?? "").split(word).join(replacement);
}

function applySensitiveReplacements(text, replacements) {
  let replacedText = String(text ?? "");
  const matchedWords = [];
  let replacementCount = 0;

  for (const { word, replacement } of normalizeSensitiveReplacements(replacements)) {
    const parts = replacedText.split(word);
    const count = parts.length - 1;
    if (count <= 0) {
      continue;
    }
    replacementCount += count;
    matchedWords.push(word);
    replacedText = replaceAllLiteral(replacedText, word, replacement);
  }

  return {
    text: replacedText,
    replacementCount,
    matchedWords: Array.from(new Set(matchedWords))
  };
}

function isRenderedReply(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (value.type === "text") {
    return typeof value.text === "string" && typeof value.fallbackLevel === "string";
  }
  if (value.type === "post") {
    return typeof value.content === "string" && typeof value.fallbackLevel === "string";
  }
  return false;
}

function normalizeReplyPackage(reply) {
  if (!reply || typeof reply !== "object") {
    return null;
  }
  const primaryReply = isRenderedReply(reply.primaryReply) ? reply.primaryReply : null;
  const fallbackReplies = Array.isArray(reply.fallbackReplies)
    ? reply.fallbackReplies.filter((item) => isRenderedReply(item))
    : [];
  const safeText = String(reply.safeText ?? "").trim();
  const minimalText = String(reply.minimalText ?? safeText).trim();
  if (!primaryReply && !safeText) {
    return null;
  }
  const normalizedPrimaryReply = primaryReply || {
    type: "text",
    text: safeText,
    fallbackLevel: "safe_text"
  };
  const normalizedFallbackReplies = fallbackReplies.length
    ? fallbackReplies
    : [minimalText && minimalText !== normalizedPrimaryReply.text
      ? {
          type: "text",
          text: minimalText,
          fallbackLevel: "minimal_text"
        }
      : null].filter(Boolean);
  return {
    primaryReply: normalizedPrimaryReply,
    fallbackReplies: normalizedFallbackReplies,
    safeText,
    minimalText: minimalText || safeText,
    replyMeta: {
      ...(reply.replyMeta || {})
    }
  };
}

export function buildSafeFeishuReply(rawText, options = {}) {
  const prebuilt = normalizeReplyPackage(rawText);
  if (prebuilt) {
    return prebuilt;
  }

  const mode = options.kind || "plain";
  if (mode === "failure") {
    return buildFeishuFailureReply(options.error || null, options);
  }
  const replacementResult = applySensitiveReplacements(rawText, options.sensitiveReplacements);
  const chain = createReplyFallbackChain(replacementResult.text, {
    kind: mode,
    replyStyle: options.replyStyle,
    mentionUserId: options.mentionUserId,
    mentionUserName: options.mentionUserName
  });
  const safeText = chain.safeText || "";
  const minimalText = chain.minimalText || safeText;
  const originalText = chain.originalText || "";
  const primaryReply = chain.primaryReply || {
    type: "text",
    text: safeText,
    fallbackLevel: "safe_text"
  };
  const fallbackReplies = chain.fallbackReplies || [];
  const downgraded = ["safe_text", "minimal_text", "emergency_text"].includes(primaryReply.fallbackLevel);

  return {
    primaryReply,
    fallbackReplies,
    safeText,
    minimalText,
    replyMeta: {
      ...buildReplyFallbackMeta(chain),
      originalLength: originalText.length,
      safeLength: safeText.length,
      minimalLength: minimalText.length,
      downgraded,
      sensitiveReplacementCount: replacementResult.replacementCount,
      sensitiveReplacementWords: replacementResult.matchedWords
    }
  };
}

export function isFeishuAuditError(error) {
  const message = String(error?.message || error || "");
  return /230028|do not pass the audit/i.test(message);
}

export function buildFeishuFailureReply(error, options = {}) {
  const reason = isFeishuAuditError(error) || options.reason === "audit_blocked"
    ? "audit_blocked"
    : "generic_failure";
  const safeText = reason === "audit_blocked" ? AUDIT_BLOCKED_TEXT : GENERIC_FAILURE_TEXT;
  return {
    primaryReply: {
      type: "text",
      text: safeText,
      fallbackLevel: "safe_text"
    },
    fallbackReplies: [],
    safeText,
    minimalText: safeText,
    replyMeta: {
      kind: "failure",
      replyStyle: "text",
      reason,
      originalLength: String(error?.message || error || "").length,
      safeLength: safeText.length,
      minimalLength: safeText.length,
      downgraded: true
    }
  };
}

export {
  AUDIT_BLOCKED_TEXT,
  GENERIC_FAILURE_TEXT
};
