import { clipText } from "../../util.mjs";

export const FEISHU_IMAGE_CONTEXT_LIMITS = Object.freeze({
  maxImagesPerTurn: 3,
  maxImageCandidatesPerTurn: 12,
  maxLineChars: 800,
  maxTotalChars: 3_000
});

const IMAGE_KEY_PATTERN = /\bimg_[A-Za-z0-9_=-]+\b/g;

function firstScalarText(candidates = []) {
  for (const candidate of candidates) {
    if (candidate == null || typeof candidate === "object") {
      continue;
    }
    const text = String(candidate).trim();
    if (text) {
      return text;
    }
  }
  return "";
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function stringifyValue(value) {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function getMessageId(message) {
  return firstScalarText([
    message?.messageId,
    message?.message_id,
    message?.id
  ]);
}

function getMessageType(message) {
  return firstScalarText([
    message?.messageType,
    message?.message_type,
    message?.msg_type,
    message?.type
  ]).toLowerCase();
}

function isInteractiveMessage(message) {
  return getMessageType(message) === "interactive";
}

function getSenderId(message) {
  return firstScalarText([
    message?.senderId,
    message?.sender_id,
    message?.sender?.id,
    message?.sender?.open_id,
    message?.sender?.sender_id?.open_id,
    message?.sender?.sender_id?.user_id,
    message?.sender?.sender_id
  ]);
}

function getSenderName(message) {
  return firstScalarText([
    message?.senderName,
    message?.sender_name,
    message?.sender?.name,
    message?.sender?.display_name,
    message?.sender?.user?.name
  ]) || getSenderId(message) || "unknown";
}

function getMessageTime(message) {
  const rawValue = firstScalarText([
    message?.createTime,
    message?.create_time,
    message?.timestamp,
    message?.updateTime,
    message?.update_time
  ]);
  if (!rawValue) {
    return "unknown_time";
  }
  if (/^\d+$/.test(rawValue)) {
    const numeric = Number(rawValue);
    const ms = rawValue.length <= 10 ? numeric * 1000 : numeric;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) {
      const pad = (value) => String(value).padStart(2, "0");
      return [
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
      ].join(" ");
    }
  }
  return rawValue;
}

function collectImageKeys(value, keys = new Set(), visited = new Set()) {
  if (value == null) {
    return keys;
  }
  if (typeof value === "string") {
    const parsed = safeParseJson(value);
    if (parsed && typeof parsed === "object") {
      collectImageKeys(parsed, keys, visited);
    }
    for (const match of value.matchAll(IMAGE_KEY_PATTERN)) {
      keys.add(match[0]);
    }
    return keys;
  }
  if (typeof value !== "object") {
    return keys;
  }
  if (visited.has(value)) {
    return keys;
  }
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectImageKeys(item, keys, visited);
    }
    return keys;
  }
  for (const key of ["image_key", "imageKey", "img_key", "imgKey", "file_key", "fileKey"]) {
    const text = firstScalarText([value[key]]);
    if (text.startsWith("img_")) {
      keys.add(text);
    }
  }
  for (const item of Object.values(value)) {
    collectImageKeys(item, keys, visited);
  }
  return keys;
}

function parseJsonValue(value) {
  if (typeof value === "string") {
    return safeParseJson(value);
  }
  if (value && typeof value === "object") {
    return value;
  }
  return null;
}

function getRawCardContent(message) {
  return firstScalarText([
    message?.body?.content,
    message?.raw?.body?.content,
    message?.content,
    message?.raw?.content
  ]);
}

function collectBodyImageIds(value, imageIds = [], visited = new Set()) {
  if (value == null || typeof value !== "object") {
    return imageIds;
  }
  if (visited.has(value)) {
    return imageIds;
  }
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectBodyImageIds(item, imageIds, visited);
    }
    return imageIds;
  }

  const tag = firstScalarText([value.tag]).toLowerCase();
  const imageId = firstScalarText([
    value?.property?.imageID,
    value?.property?.imageId,
    value?.imageID,
    value?.imageId
  ]);
  if (tag === "img" && imageId) {
    imageIds.push(imageId);
  }

  for (const item of Object.values(value)) {
    collectBodyImageIds(item, imageIds, visited);
  }
  return imageIds;
}

export function extractCardBodyImageResources(message) {
  const content = parseJsonValue(getRawCardContent(message));
  if (!content || typeof content !== "object") {
    return [];
  }
  const jsonCard = parseJsonValue(content.json_card);
  const images = content?.json_attachment?.images;
  if (!jsonCard?.body || !images || typeof images !== "object") {
    return [];
  }

  const seenKeys = new Set();
  const resources = [];
  for (const imageId of collectBodyImageIds(jsonCard.body)) {
    const originKey = firstScalarText([
      images?.[imageId]?.origin_key,
      images?.[imageId]?.originKey,
      images?.[imageId]?.image_key,
      images?.[imageId]?.imageKey
    ]);
    if (!originKey.startsWith("img_") || seenKeys.has(originKey)) {
      continue;
    }
    seenKeys.add(originKey);
    resources.push({
      fileKey: originKey,
      cardImageId: imageId,
      resourceKind: "card_body_image"
    });
  }
  return resources;
}

function extractImageKeysFromMessage(message) {
  return [...collectImageKeys({
    content: message?.content,
    body: message?.body,
    raw: message?.raw,
    text: message?.text,
    sourceText: message?.sourceText
  })];
}

function resourceKey(messageId, fileKey) {
  return `${messageId}:${fileKey}`;
}

function createResource(message, source, rawCardMessage = null) {
  const messageId = getMessageId(message);
  if (!messageId) {
    return [];
  }
  const cardImageResources = isInteractiveMessage(message) && rawCardMessage
    ? extractCardBodyImageResources(rawCardMessage)
    : [];
  const imageResources = cardImageResources.length
    ? cardImageResources
    : extractImageKeysFromMessage(message).map((fileKey) => ({ fileKey, resourceKind: "message_image" }));
  return imageResources.map((item) => ({
    key: resourceKey(messageId, item.fileKey),
    messageId,
    fileKey: item.fileKey,
    source,
    sender: getSenderName(message),
    time: getMessageTime(message),
    cardImageId: item.cardImageId || "",
    resourceKind: item.resourceKind || "message_image"
  }));
}

function isEligibleThreadImageMessage(message, event, selfSenderIds, hasProcessedMessage) {
  const messageId = getMessageId(message);
  if (!messageId || messageId === String(event?.messageId || "").trim()) {
    return false;
  }
  const senderId = getSenderId(message);
  if (senderId && selfSenderIds.has(senderId)) {
    return false;
  }
  if (hasProcessedMessage(messageId)) {
    return false;
  }
  if (["system", "unsupported"].includes(getMessageType(message))) {
    return false;
  }
  return true;
}

function buildRawCardMessageMap(rawCardMessages = []) {
  const map = new Map();
  for (const message of Array.isArray(rawCardMessages) ? rawCardMessages : []) {
    const messageId = getMessageId(message);
    if (messageId) {
      map.set(messageId, message);
    }
  }
  return map;
}

export function collectFeishuRawCardMessageIds({
  event,
  threadMessages = [],
  selfSenderIds = [],
  hasProcessedMessage = () => false
}) {
  const ids = [];
  const seen = new Set();
  const selfSenderIdSet = new Set((selfSenderIds || [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean));
  const add = (messageId) => {
    const normalized = String(messageId || "").trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    ids.push(normalized);
  };

  if (isInteractiveMessage({
    messageId: event?.messageId,
    message_type: event?.messageType
  })) {
    add(event?.messageId);
  }

  for (const message of Array.isArray(threadMessages) ? threadMessages : []) {
    if (!isInteractiveMessage(message)) {
      continue;
    }
    if (!isEligibleThreadImageMessage(message, event, selfSenderIdSet, hasProcessedMessage)) {
      continue;
    }
    add(getMessageId(message));
  }
  return ids;
}

export function collectFeishuImageResources({
  event,
  threadMessages = [],
  rawCardMessages = [],
  selfSenderIds = [],
  hasProcessedMessage = () => false
}) {
  const resources = [];
  const seen = new Set();
  const rawCardMessageMap = buildRawCardMessageMap(rawCardMessages);
  const selfSenderIdSet = new Set((selfSenderIds || [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean));
  const addResources = (items) => {
    for (const item of items) {
      if (!item?.messageId || !item?.fileKey || seen.has(item.key)) {
        continue;
      }
      seen.add(item.key);
      resources.push(item);
    }
  };
  const currentMessageId = String(event?.messageId || "").trim();

  addResources(createResource({
    ...event?.raw,
    messageId: event?.messageId,
    message_id: event?.messageId,
    senderId: event?.senderId,
    sender_id: event?.senderId,
    sender_type: event?.senderType,
    messageType: event?.messageType,
    message_type: event?.messageType,
    text: event?.text,
    sourceText: event?.sourceText
  }, "current_message", rawCardMessageMap.get(currentMessageId)));

  for (const message of Array.isArray(threadMessages) ? threadMessages : []) {
    if (!isEligibleThreadImageMessage(message, event, selfSenderIdSet, hasProcessedMessage)) {
      continue;
    }
    addResources(createResource(message, "thread_context", rawCardMessageMap.get(getMessageId(message))));
  }

  const omittedCount = Math.max(0, resources.length - FEISHU_IMAGE_CONTEXT_LIMITS.maxImageCandidatesPerTurn);
  return {
    resources: resources.slice(0, FEISHU_IMAGE_CONTEXT_LIMITS.maxImageCandidatesPerTurn),
    omittedCount
  };
}

export function buildFeishuImageContext({ attachments = [], omittedCount = 0 }) {
  const lines = [];
  let totalLength = 0;
  let totalOmitted = omittedCount;
  for (const attachment of attachments) {
    const processingNote = attachment.processingNote ? `; ${attachment.processingNote}` : "";
    const line = clipText(
      `- ${attachment.time} ${attachment.sender} image ${attachment.fileKey} from ${attachment.source}: attached as ${attachment.inputRef}${processingNote}; analyze it as user-provided visual context.`,
      FEISHU_IMAGE_CONTEXT_LIMITS.maxLineChars
    );
    const nextLength = totalLength + line.length + 1;
    if (nextLength > FEISHU_IMAGE_CONTEXT_LIMITS.maxTotalChars) {
      totalOmitted += 1;
      continue;
    }
    lines.push(line);
    totalLength = nextLength;
  }
  if (!lines.length) {
    return "";
  }
  const contextLines = [
    "[Feishu Image Context]",
    "source: live_feishu_message_images",
    "note: These image attachments are user-provided visual context.",
    ...lines
  ];
  if (totalOmitted > 0) {
    contextLines.push(`[truncated: ${totalOmitted} image attachments omitted]`);
  }
  return contextLines.join("\n");
}
