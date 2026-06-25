function createToken(type, text, extra = {}) {
  return {
    type,
    text: String(text ?? ""),
    ...extra
  };
}

function isHttpUrl(url) {
  return /^https?:\/\/\S+$/i.test(url);
}

function flushText(buffer, tokens) {
  if (!buffer) {
    return "";
  }
  tokens.push(createToken("text", buffer));
  return "";
}

export function parseInlineTokens(input) {
  const text = String(input ?? "");
  const tokens = [];
  let buffer = "";
  let index = 0;

  while (index < text.length) {
    const rest = text.slice(index);

    if (rest.startsWith("**")) {
      const end = text.indexOf("**", index + 2);
      const value = end >= 0 ? text.slice(index + 2, end) : "";
      if (end >= 0 && value && !value.includes("\n")) {
        buffer = flushText(buffer, tokens);
        tokens.push(createToken("strong", value));
        index = end + 2;
        continue;
      }
    }

    if (text[index] === "`") {
      const end = text.indexOf("`", index + 1);
      const value = end >= 0 ? text.slice(index + 1, end) : "";
      if (end >= 0 && value && !value.includes("\n")) {
        buffer = flushText(buffer, tokens);
        tokens.push(createToken("code", value));
        index = end + 1;
        continue;
      }
    }

    if (text[index] === "[") {
      const closeLabel = text.indexOf("]", index + 1);
      if (closeLabel > index + 1 && text[closeLabel + 1] === "(") {
        const closeUrl = text.indexOf(")", closeLabel + 2);
        if (closeUrl > closeLabel + 2) {
          const label = text.slice(index + 1, closeLabel);
          const url = text.slice(closeLabel + 2, closeUrl);
          if (!label.includes("\n") && !url.includes("\n") && isHttpUrl(url)) {
            buffer = flushText(buffer, tokens);
            tokens.push(createToken("link", label, { url }));
            index = closeUrl + 1;
            continue;
          }
        }
      }
    }

    buffer += text[index];
    index += 1;
  }

  flushText(buffer, tokens);
  return tokens.length ? tokens : [createToken("text", text)];
}

