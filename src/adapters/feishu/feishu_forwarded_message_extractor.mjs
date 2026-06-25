const TIME_ZONE_LABEL = "Asia/Shanghai";
const DEFAULT_MAX_CONTEXT_MESSAGES = 30;
const DEFAULT_MAX_OUTPUT_CHARS = 12_000;

function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function stripMarkdownDecorations(line) {
  return String(line ?? "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/g, "")
    .replace(/^\s*[-*+]\s+/g, "");
}

function stripForwardedContainer(text) {
  const value = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  const matched = value.match(/<forwarded_messages>\s*([\s\S]*?)\s*<\/forwarded_messages>/i);
  return matched ? matched[1].trim() : "";
}

function normalizeLarkTime(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return "";
  }
  if (/^\d{13,}$/.test(raw)) {
    const date = new Date(Number(raw));
    if (!Number.isNaN(date.getTime())) {
      return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0")
      ].join("-") + " " + [
        String(date.getHours()).padStart(2, "0"),
        String(date.getMinutes()).padStart(2, "0"),
        String(date.getSeconds()).padStart(2, "0")
      ].join(":");
    }
  }

  let normalized = raw
    .replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/, "$1 $2")
    .replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/, "$1 $2:00");
  normalized = normalized.replace(/\//g, "-");
  return normalized;
}

function parseForwardedEntries(text) {
  const content = stripForwardedContainer(text);
  if (!content) {
    return [];
  }

  const entries = [];
  let current = null;
  for (const line of content.split("\n")) {
    const matched = line.match(/^\[([^\]]+)\]\s+(.+?):\s*$/);
    if (matched) {
      current = {
        sourceMessageTime: normalizeLarkTime(matched[1]),
        sender: matched[2].trim(),
        bodyLines: []
      };
      entries.push(current);
      continue;
    }
    if (current) {
      current.bodyLines.push(line.replace(/^\s{0,4}/, ""));
    }
  }

  return entries.map((entry) => ({
    ...entry,
    body: entry.bodyLines.join("\n").trim()
  })).filter((entry) => entry.body);
}

function countImages(text) {
  return (String(text ?? "").match(/\[Image:[^\]]+\]|\bImage\b/gi) || []).length;
}

function removeImageTokens(text) {
  return String(text ?? "")
    .replace(/\[Image:[^\]]+\]/gi, " ")
    .replace(/🖼️/g, " ")
    .replace(/\bImage\b/gi, " ");
}

function sanitizeCardLine(line) {
  let cleaned = String(line ?? "");
  cleaned = cleaned.replace(/<[^>\n]+>/g, " ");
  cleaned = stripMarkdownDecorations(cleaned);
  cleaned = cleaned.replace(/@\S+/g, " ");
  cleaned = removeImageTokens(cleaned);
  cleaned = cleaned.replace(/\{[^{}\n]*▼[^{}\n]*\}/g, " ");
  return normalizeWhitespace(cleaned);
}

function extractCardTitle(body) {
  return String(body ?? "").match(/<card\b[^>]*\btitle="([^"]*)"/i)?.[1]?.trim() || "";
}

function extractCardText(body) {
  return String(body ?? "")
    .replace(/<\/?card\b[^>]*>/gi, "\n")
    .trim();
}

function parseCard(entry) {
  if (!/<card\b/i.test(entry.body)) {
    return null;
  }
  const cardText = extractCardText(entry.body);
  const title = extractCardTitle(entry.body);
  const text = cardText
    .split("\n")
    .map((line) => sanitizeCardLine(line))
    .filter(Boolean)
    .filter((line, index, lines) => lines.indexOf(line) === index)
    .join(" ");
  return {
    title,
    text,
    imageCount: countImages(entry.body)
  };
}

function summarizeTextBody(body) {
  const imageCount = countImages(body);
  const text = removeImageTokens(body)
    .split("\n")
    .map((line) => normalizeWhitespace(stripMarkdownDecorations(line)))
    .filter(Boolean)
    .join(" ");
  return [
    text,
    imageCount ? `[图片 x${imageCount}，暂未解析]` : ""
  ].filter(Boolean).join(" ").trim();
}

function formatCardContext(entry, card) {
  const parts = [];
  if (card.title) {
    parts.push(`<card title="${card.title}">`);
  } else {
    parts.push("<card>");
  }
  if (card.text) {
    parts.push(card.text);
  }
  if (card.imageCount) {
    parts.push(`[图片 x${card.imageCount}，暂未解析]`);
  }
  return formatContextLine(entry, parts.join(" "));
}

function formatContextLine(entry, text) {
  const prefix = [
    entry.sourceMessageTime,
    entry.sender
  ].filter(Boolean).join(" ");
  return `- ${prefix ? `${prefix}: ` : ""}${text}`.trim();
}

function formatMessages(entries, maxMessages) {
  const lines = ["[Forwarded Messages]"];
  const visibleEntries = entries.slice(0, maxMessages);
  for (const entry of visibleEntries) {
    const card = parseCard(entry);
    if (card) {
      lines.push(formatCardContext(entry, card));
      continue;
    }
    const text = summarizeTextBody(entry.body);
    if (text) {
      lines.push(formatContextLine(entry, text));
    }
  }
  if (entries.length > visibleEntries.length) {
    lines.push(`[truncated: ${entries.length - visibleEntries.length} forwarded messages omitted]`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function truncateOutput(text, maxChars) {
  const value = String(text ?? "").trim();
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n[truncated]`;
}

export function extractForwardedMessagesText(readableText, options = {}) {
  const entries = parseForwardedEntries(readableText);
  if (!entries.length) {
    return String(readableText ?? "").trim();
  }

  const maxContextMessages = Number.isInteger(options.maxContextMessages)
    ? options.maxContextMessages
    : DEFAULT_MAX_CONTEXT_MESSAGES;
  const maxOutputChars = Number.isInteger(options.maxOutputChars)
    ? options.maxOutputChars
    : DEFAULT_MAX_OUTPUT_CHARS;
  const forwardedAt = normalizeLarkTime(options.forwardedAt);

  const topicLines = [
    "[Forwarded Topic]",
    "messageType: merge_forward"
  ];
  if (forwardedAt) {
    topicLines.push(`forwardedAt: ${forwardedAt}`);
  }
  topicLines.push(`timeZone: ${TIME_ZONE_LABEL}`);
  if (forwardedAt) {
    topicLines.push("timeSemantics: forwardedAt is when this topic was forwarded to the bot.");
  }

  const sections = [topicLines.join("\n")];
  const messages = formatMessages(entries, maxContextMessages);
  if (messages) {
    sections.push(messages);
  }

  return truncateOutput(sections.join("\n\n"), maxOutputChars);
}
