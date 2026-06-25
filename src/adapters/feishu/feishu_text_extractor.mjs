import { safeJsonParse } from "../../util.mjs";
import { preprocessMessageText } from "../../domain/preprocess/message_preprocessor.mjs";
import { extractForwardedMessagesText } from "./feishu_forwarded_message_extractor.mjs";

function pushTextFragment(fragments, value) {
  const text = String(value ?? "").trim();
  if (!text) {
    return;
  }
  if (fragments.at(-1) === text) {
    return;
  }
  fragments.push(text);
}

function collectStructuredText(value, fragments, visited = new Set()) {
  if (value == null) {
    return;
  }
  if (typeof value === "string") {
    pushTextFragment(fragments, value);
    return;
  }
  if (typeof value !== "object") {
    return;
  }
  if (visited.has(value)) {
    return;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStructuredText(item, fragments, visited);
    }
    return;
  }

  const knownTextKeys = [
    "text",
    "title",
    "subtitle",
    "content",
    "label",
    "name",
    "placeholder",
    "value"
  ];
  for (const key of knownTextKeys) {
    const item = value[key];
    if (typeof item === "string") {
      pushTextFragment(fragments, item);
    }
  }

  const knownNestedKeys = [
    "text",
    "title",
    "subtitle",
    "content",
    "elements",
    "extra",
    "fields",
    "actions",
    "header",
    "body",
    "card",
    "data",
    "items",
    "options",
    "columns",
    "rows",
    "children",
    "post",
    "zh_cn",
    "en_us",
    "i18n_elements",
    "i18n_header"
  ];
  for (const key of knownNestedKeys) {
    if (value[key] && typeof value[key] === "object") {
      collectStructuredText(value[key], fragments, visited);
    }
  }
}

export function extractReadableText(content) {
  if (content == null) {
    return "";
  }
  if (typeof content === "string") {
    const parsed = safeJsonParse(content);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.text === "string") {
        return parsed.text;
      }
      if (Array.isArray(parsed.content)) {
        const combined = parsed.content
          .map((item) => (item && typeof item.text === "string" ? item.text : ""))
          .filter(Boolean)
          .join("");
        if (combined) {
          return combined;
        }
      }
      const fragments = [];
      collectStructuredText(parsed, fragments);
      if (fragments.length) {
        return fragments.join("\n");
      }
    }
    return content;
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") {
      return content.text;
    }
    if (content.content) {
      const nestedText = extractReadableText(content.content);
      if (nestedText) {
        return nestedText;
      }
    }
    const fragments = [];
    collectStructuredText(content, fragments);
    if (fragments.length) {
      return fragments.join("\n");
    }
  }
  return String(content);
}

export function extractMessageTextParts(messageType, content, options = {}) {
  const readableText = extractReadableText(content).trim();
  if (String(messageType || "").trim().toLowerCase() === "merge_forward") {
    return {
      text: extractForwardedMessagesText(readableText, options).trim(),
      sourceText: readableText
    };
  }
  return {
    text: preprocessMessageText(messageType, readableText),
    sourceText: readableText
  };
}

export function extractMessageText(messageType, content, options = {}) {
  return extractMessageTextParts(messageType, content, options).text;
}
