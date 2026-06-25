function hasBotMention(event, config) {
  const mentionIds = new Set((config.botMentionIds || []).map((item) => String(item ?? "").trim()).filter(Boolean));
  const mentions = Array.isArray(event.mentions) ? event.mentions : [];

  for (const mention of mentions) {
    const id = String(mention?.id || "").trim();
    if (id && mentionIds.has(id)) {
      return true;
    }
  }
  return false;
}

function acceptsWithoutMention(event, config) {
  const acceptedTypes = new Set(
    (config.acceptWithoutMentionMessageTypes || [])
      .map((item) => String(item ?? "").trim().toLowerCase())
      .filter(Boolean)
  );
  const messageType = String(event?.messageType || "").trim().toLowerCase();
  return Boolean(messageType) && acceptedTypes.has(messageType);
}

function isPrivateChat(event) {
  const chatType = String(event?.chatType || "").trim().toLowerCase();
  return chatType === "p2p" || chatType === "private";
}

export function shouldAcceptEvent(event, config, recentMessages) {
  if (!event) {
    return { ok: false, reason: "invalid_event" };
  }
  const privateChat = isPrivateChat(event);
  if (!privateChat && !config.allowedChatIds.includes(event.chatId)) {
    return { ok: false, reason: "chat_not_whitelisted" };
  }
  if (config.selfSenderIds.includes(event.senderId)) {
    return { ok: false, reason: "self_sender" };
  }
  if (config.allowedSenderIds.length && !config.allowedSenderIds.includes(event.senderId)) {
    if (!(event.senderType === "bot" && config.allowedBotSenderIds.includes(event.senderId))) {
      return { ok: false, reason: "sender_not_whitelisted" };
    }
  }
  if (event.senderType === "bot") {
    if (!config.allowedBotSenderIds.includes(event.senderId)) {
      return { ok: false, reason: "bot_sender_not_whitelisted" };
    }
  } else if (event.senderType && event.senderType !== "user") {
    return { ok: false, reason: "sender_type_not_supported" };
  }
  if (recentMessages.has(event.messageId)) {
    return { ok: false, reason: "duplicate_message_id" };
  }
  if (!privateChat && !acceptsWithoutMention(event, config) && !hasBotMention(event, config)) {
    return { ok: false, reason: "bot_not_mentioned" };
  }
  return { ok: true, reason: "" };
}
