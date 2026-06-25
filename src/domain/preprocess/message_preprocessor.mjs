export function preprocessMessageText(messageType, readableText) {
  return String(readableText ?? "").trim();
}
