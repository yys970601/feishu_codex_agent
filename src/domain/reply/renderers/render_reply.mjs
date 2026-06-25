import { parseReplyBlocks } from "./parse_reply_blocks.mjs";
import { renderTextReply } from "./render_text_reply.mjs";
import { renderPostReply } from "./render_post_reply.mjs";

function createTextReply(text, fallbackLevel) {
  return {
    type: "text",
    text,
    fallbackLevel
  };
}

function createPostReply(content, fallbackLevel) {
  return {
    type: "post",
    content,
    fallbackLevel
  };
}

function normalizeReplyStyle(replyStyle, kind) {
  const style = String(replyStyle ?? "").trim();
  if (["post", "mixed", "text"].includes(style)) {
    return style;
  }
  if (kind === "failure" || kind === "plain") {
    return "text";
  }
  return "mixed";
}

function shouldPreferText(blocks, rawText) {
  const text = String(rawText ?? "");
  if (/^\s*`{3,}/m.test(text) || /^\s*at\s+/im.test(text)) {
    return true;
  }
  if (/^\s*[\[{]/m.test(text) && /[\]}]\s*$/m.test(text)) {
    return true;
  }
  if (blocks.some((block) => block?.type === "code_or_log_block")) {
    return true;
  }
  return /^\s{2,}\S/m.test(text);
}

export function renderReply(rawText, { kind = "plain", replyStyle, mentionUserId = "", mentionUserName = "" } = {}) {
  const normalizedReplyStyle = normalizeReplyStyle(replyStyle, kind);
  const blocks = parseReplyBlocks(rawText);
  const renderedText = renderTextReply(rawText);
  const renderedTextReply = renderedText
    ? createTextReply(renderedText, "rendered_text")
    : null;

  const postResult = renderPostReply(blocks, {
    mentionUserId,
    mentionUserName
  });
  const renderedPostReply = postResult.supported && postResult.content
    ? createPostReply(postResult.content, "rendered_post")
    : null;

  let orderedReplies = [];
  if (normalizedReplyStyle === "post") {
    orderedReplies = [renderedPostReply, renderedTextReply];
  } else if (normalizedReplyStyle === "text") {
    orderedReplies = [renderedTextReply];
  } else {
    orderedReplies = shouldPreferText(blocks, rawText)
      ? [renderedTextReply, renderedPostReply]
      : [renderedPostReply, renderedTextReply];
  }

  return {
    kind,
    replyStyle: normalizedReplyStyle,
    blocks,
    renderedReplies: orderedReplies.filter(Boolean),
    postSupported: Boolean(renderedPostReply),
    postReason: postResult.supported ? null : postResult.reason
  };
}
