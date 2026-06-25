import { extractMessageTextParts } from "./feishu_text_extractor.mjs";

const SUPPORTED_MESSAGE_TYPES = new Set(["text", "post", "interactive", "merge_forward", "image"]);

function normalizeMentions(rawMentions) {
  if (!Array.isArray(rawMentions)) {
    return [];
  }
  return rawMentions.map((item) => ({
    id: String(item?.id || item?.open_id || "").trim(),
    name: String(item?.name || "").trim()
  })).filter((item) => item.id || item.name);
}

function extractRootId(raw) {
  const candidates = [
    raw?.root_id,
    raw?.rootId
  ];
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function extractParentId(raw) {
  const candidates = [
    raw?.parent_id,
    raw?.parentId
  ];
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function extractThreadRootId(raw) {
  const candidates = [
    raw?.thread_root_id,
    raw?.threadRootId,
    raw?.root_id,
    raw?.rootId
  ];
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function extractThreadId(raw) {
  const candidates = [
    raw?.thread_id,
    raw?.threadId
  ];
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function firstText(candidates = []) {
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function extractReference(raw) {
  const quote = raw?.quote || raw?.quoted_message || raw?.quotedMessage || null;
  const reference = raw?.reference || raw?.referenced_message || raw?.referencedMessage || null;
  const replyTo = raw?.reply_to || raw?.replyTo || null;
  const detail = raw?.message_detail || raw?.messageDetail || null;
  const referencedMessageId = firstText([
    raw?.referencedMessageId,
    raw?.referenced_message_id,
    raw?.quote_message_id,
    raw?.quoteMessageId,
    raw?.quoted_message_id,
    raw?.quotedMessageId,
    raw?.reply_to_message_id,
    raw?.replyToMessageId,
    raw?.reference_message_id,
    raw?.referenceMessageId,
    quote?.message_id,
    quote?.messageId,
    reference?.message_id,
    reference?.messageId,
    replyTo?.message_id,
    replyTo?.messageId,
    detail?.referenced_message_id,
    detail?.referencedMessageId
  ]);
  const referencedRootId = firstText([
    raw?.referencedRootId,
    raw?.referenced_root_id,
    raw?.quote_root_id,
    raw?.quoteRootId,
    raw?.quoted_root_id,
    raw?.quotedRootId,
    quote?.root_id,
    quote?.rootId,
    reference?.root_id,
    reference?.rootId,
    detail?.referenced_root_id,
    detail?.referencedRootId
  ]);
  const referencedThreadId = firstText([
    raw?.referencedThreadId,
    raw?.referenced_thread_id,
    raw?.quote_thread_id,
    raw?.quoteThreadId,
    raw?.quoted_thread_id,
    raw?.quotedThreadId,
    quote?.thread_id,
    quote?.threadId,
    reference?.thread_id,
    reference?.threadId,
    detail?.referenced_thread_id,
    detail?.referencedThreadId
  ]);
  return {
    referencedMessageId,
    referencedRootId,
    referencedThreadId,
    referenceSource: referencedMessageId || referencedRootId || referencedThreadId ? "event" : ""
  };
}

function extractSenderType(raw) {
  return String(raw?.sender?.sender_type || raw?.sender_type || "").trim();
}

function extractChatType(raw) {
  return String(raw?.chat_type || raw?.chatType || raw?.message?.chat_type || raw?.message?.chatType || "").trim();
}

function unwrapEventPayload(rawEvent) {
  const raw = rawEvent || {};
  const message = raw?.event?.message;
  const sender = raw?.event?.sender;
  if (!message || typeof message !== "object") {
    return raw;
  }

  const senderId = sender?.sender_id;
  return {
    ...raw,
    ...message,
    sender: {
      ...(message.sender || {}),
      ...(sender || {}),
      id: message?.sender?.id
        || sender?.sender_id?.open_id
        || sender?.sender_id?.user_id
        || sender?.sender_id?.union_id
        || sender?.sender_id
        || message?.sender?.sender_id
        || null,
      sender_id: message?.sender?.sender_id
        || sender?.sender_id?.open_id
        || sender?.sender_id?.user_id
        || sender?.sender_id?.union_id
        || senderId
        || null
    },
    sender_id: raw.sender_id
      || message?.sender_id
      || sender?.sender_id?.open_id
      || sender?.sender_id?.user_id
      || sender?.sender_id?.union_id
      || senderId
      || null,
    sender_type: raw.sender_type || sender?.sender_type || message?.sender_type || null,
    chat_type: raw.chat_type || raw.chatType || message.chat_type || message.chatType || raw?.event?.chat_type || null,
    chat_id: raw.chat_id || message.chat_id || raw?.event?.chat_id || null,
    message_id: raw.message_id || message.message_id || raw?.event?.message_id || null,
    message_type: raw.message_type || message.message_type || raw.msg_type || null,
    content: raw.content || message.content || null
  };
}

export function normalizeAdapterEvent(rawEvent, source) {
  const raw = unwrapEventPayload(rawEvent);
  const messageType = String(raw.message_type || raw.msg_type || "").trim();
  const messageId = String(raw.message_id || raw.messageId || "").trim();
  const chatId = String(raw.chat_id || raw.chatId || "").trim();
  const rootId = extractRootId(raw);
  const parentId = extractParentId(raw);
  const threadId = extractThreadId(raw);
  const reference = extractReference(raw);
  const senderId = String(raw.sender_id || raw.senderId || raw.sender?.id || raw.sender?.sender_id || "").trim();
  const senderType = extractSenderType(raw);
  const chatType = extractChatType(raw);
  const textParts = extractMessageTextParts(messageType, raw.content || raw.text, {
    forwardedAt: raw.create_time || raw.createTime || raw.timestamp
  });
  const isImageMessage = messageType.toLowerCase() === "image";
  const text = isImageMessage ? "[Feishu Image Message]\n用户发送了一张图片。" : textParts.text;
  if (!messageId || !chatId || !senderId || !text) {
    return null;
  }
  if (messageType && !SUPPORTED_MESSAGE_TYPES.has(messageType)) {
    return null;
  }
  return {
    messageId,
    chatId,
    chatType,
    senderId,
    senderType,
    messageType,
    text,
    rootId,
    parentId,
    threadId,
    threadRootId: extractThreadRootId(raw),
    referencedMessageId: reference.referencedMessageId,
    referencedRootId: reference.referencedRootId,
    referencedThreadId: reference.referencedThreadId,
    referenceSource: reference.referenceSource,
    mentions: normalizeMentions(raw.mentions),
    sourceText: textParts.sourceText || text,
    source,
    raw
  };
}
