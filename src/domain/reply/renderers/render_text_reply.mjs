function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

export function renderTextReply(rawText, { maxChars = Number.MAX_SAFE_INTEGER } = {}) {
  const normalized = normalizeNewlines(rawText)
    .replace(/\u0000/g, "")
    .replace(/^\n+|\n+$/g, "");
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return normalized.slice(0, maxChars).replace(/\n+$/g, "");
}

