import { parseInlineTokens } from "./parse_inline_tokens.mjs";
import { isKnownSectionHeadingLabel, normalizeSectionHeadingLabel } from "./section_headings.mjs";

function toTextNode(text, style = []) {
  return {
    tag: "text",
    text: String(text ?? ""),
    ...(style.length ? { style } : {})
  };
}

function toLinkNode(text, href, style = []) {
  return {
    tag: "a",
    text: String(text ?? ""),
    href: String(href ?? ""),
    ...(style.length ? { style } : {})
  };
}

function toAtNode(userId, userName = "") {
  const node = {
    tag: "at",
    user_id: String(userId ?? "")
  };
  const name = String(userName ?? "").trim();
  if (name) {
    node.user_name = name;
  }
  return node;
}

function compactText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function compactInlineText(text) {
  return String(text ?? "").replace(/[^\S\n]+/g, " ").trim();
}

function buildMdRow(text) {
  return [{
    tag: "md",
    text: String(text ?? "")
  }];
}

function buildSpacerRow() {
  return [{ tag: "hr" }];
}

function buildSoftBreakRow() {
  return [toTextNode(" ")];
}

function isSpacerRow(row) {
  return Array.isArray(row)
    && row.length === 1
    && row[0]?.tag === "hr";
}

function pushSpacerRow(rows) {
  if (!rows.length || isSpacerRow(rows.at(-1))) {
    return;
  }
  rows.push(buildSpacerRow());
}

function tokenToNode(token, inheritedStyle = []) {
  if (!token || !token.text) {
    return null;
  }

  if (token.type === "strong") {
    return toTextNode(token.text, [...inheritedStyle, "bold"]);
  }

  if (token.type === "code") {
    return toTextNode(token.text, inheritedStyle);
  }

  if (token.type === "link") {
    return toLinkNode(token.text, token.url, inheritedStyle);
  }

  return toTextNode(token.text, inheritedStyle);
}

function shouldUseMarkdownInline(text) {
  return /`[^`\n]+`/.test(String(text ?? ""));
}

function buildTextRow(text, style = []) {
  const compacted = compactInlineText(text);
  if (!compacted) {
    return null;
  }
  const nodes = parseInlineTokens(compacted)
    .map((token) => tokenToNode(token, style))
    .filter(Boolean);
  return nodes.length ? nodes : null;
}

function buildInlineRows(text, style = []) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = [];
  for (const line of lines) {
    if (shouldUseMarkdownInline(line) && !style.length) {
      rows.push(buildMdRow(line));
      continue;
    }
    const row = buildTextRow(line, style);
    if (row) {
      rows.push(row);
    }
  }
  return rows;
}

function buildHeadingRow(text) {
  const label = normalizeSectionHeadingLabel(compactText(text));
  if (!label) {
    return null;
  }
  return [toTextNode(`【${label}】`, ["bold"])];
}

function buildKvRow(item) {
  const key = String(item?.key ?? "").trim();
  const value = compactText(item?.value);
  if (!key && !value) {
    return null;
  }
  const row = [];
  if (key) {
    row.push(toTextNode(`${key}: `, ["bold"]));
  }
  if (value) {
    const valueNodes = buildTextRow(value);
    if (valueNodes?.length) {
      row.push(...valueNodes);
    }
  }
  return row.length ? row : null;
}

function buildSectionKvRows(item) {
  const key = normalizeSectionHeadingLabel(item?.key);
  const value = compactText(item?.value);
  const rows = [];
  const headingRow = buildHeadingRow(key);
  if (headingRow) {
    rows.push(headingRow);
  }
  if (value) {
    rows.push(...buildInlineRows(value));
  }
  return rows;
}

function shouldUseCodeBlock(block, options) {
  const text = String(block?.text ?? "");
  if (!text.trim()) {
    return false;
  }
  return text.length <= options.maxCodeChars && text.split("\n").length <= options.maxCodeLines;
}

function buildCodeBlockRow(text, config) {
  const codeText = String(text ?? "").replace(/^\n+|\n+$/g, "");
  const block = {
    type: "code_or_log_block",
    text: codeText,
    language: null
  };
  if (!shouldUseCodeBlock(block, config)) {
    return null;
  }
  return [{
    tag: "code_block",
    text: codeText
  }];
}

function buildMentionRow(options = {}) {
  const userId = String(options.mentionUserId ?? "").trim();
  if (!userId) {
    return null;
  }
  return [
    toAtNode(userId, options.mentionUserName),
    toTextNode(" ")
  ];
}

function parseWrappedInlineCode(line) {
  const match = /^`([^`]+)`$/.exec(String(line ?? "").trim());
  return match ? match[1] : null;
}

function parseListLine(line) {
  const original = String(line ?? "").replace(/\s+$/u, "");
  const match = /^(\s*)((?:[-*+]|[•◦‣▪▫]|\d+[.)])\s+)(.*)$/u.exec(original);
  if (!match) {
    const leading = /^(\s*)/u.exec(original)?.[1] ?? "";
    return {
      indent: leading,
      marker: "",
      body: original.slice(leading.length).trim(),
      original
    };
  }
  return {
    indent: match[1],
    marker: match[2],
    body: match[3].trim(),
    original
  };
}

function normalizeListCodeLine(line) {
  const { indent, marker, body, original } = parseListLine(line);
  if (!marker) {
    const wrapped = parseWrappedInlineCode(original.trim());
    return wrapped === null ? original : `${indent}${wrapped}`;
  }
  return `${indent}${parseWrappedInlineCode(body) ?? body}`;
}

function indentContinuationLine(line) {
  const text = String(line ?? "");
  if (!text.trim() || /^\s/.test(text)) {
    return text;
  }
  return `  ${text}`;
}

function buildListCodeBlockRow(lines, config) {
  const codeText = lines
    .flatMap((line) => String(line ?? "").replace(/\r\n?/g, "\n").split("\n"))
    .map((line) => normalizeListCodeLine(line))
    .map((line) => String(line ?? "").replace(/\s+$/u, ""))
    .filter(Boolean)
    .join("\n");
  if (!codeText) {
    return null;
  }
  return buildCodeBlockRow(codeText, config);
}

function buildListRows(block, config) {
  const items = Array.isArray(block?.items) ? block.items : [];
  if (!items.length) {
    return [];
  }
  if (block.type === "bullet_list") {
    const codeRow = buildListCodeBlockRow(items, config);
    return codeRow ? [codeRow] : [];
  }
  const hasContinuation = items.some((item) => String(item ?? "").includes("\n"));
  if (!hasContinuation) {
    const mdText = items.join("\n").trim();
    return mdText ? [buildMdRow(mdText)] : [];
  }

  const rows = [];
  for (const [index, item] of items.entries()) {
    const lines = String(item ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .filter((line) => line.trim());
    const [firstLine, ...continuationLines] = lines;
    if (firstLine) {
      rows.push(buildMdRow(firstLine.trim()));
    }
    if (continuationLines.length) {
      const codeRow = buildListCodeBlockRow(continuationLines.map((line) => indentContinuationLine(line)), config);
      if (!codeRow) {
        return null;
      }
      rows.push(codeRow);
    }
    if (index < items.length - 1) {
      rows.push(buildSoftBreakRow());
    }
  }
  return rows;
}

function buildCombinedBulletRows(blocks, startIndex, config) {
  const codeLines = [];
  let index = startIndex;

  while (index < blocks.length) {
    const block = blocks[index];
    if (!block || block.type === "blank") {
      index += 1;
      continue;
    }
    if (block.type === "bullet_list") {
      codeLines.push(...(block.items || []));
      index += 1;
      continue;
    }
    if (block.type === "code_or_log_block") {
      codeLines.push(String(block.text ?? ""));
      index += 1;
      continue;
    }
    break;
  }

  const codeRow = buildListCodeBlockRow(codeLines, config);
  if (!codeRow) {
    return null;
  }
  return {
    nextIndex: index,
    rows: [codeRow]
  };
}

export function renderPostReply(blocks, options = {}) {
  const config = {
    locale: "zh_cn",
    maxCodeChars: 1200,
    maxCodeLines: 24,
    ...options
  };

  const list = Array.isArray(blocks) ? blocks : [];
  const hasMention = Boolean(String(config.mentionUserId ?? "").trim());
  let title = "";
  const rows = [];

  for (let blockIndex = 0; blockIndex < list.length; blockIndex += 1) {
    const block = list[blockIndex];
    if (!block || block.type === "blank") {
      continue;
    }

    if (block.type === "heading") {
      if (!hasMention && !title && !rows.length) {
        title = compactText(block.text);
        continue;
      }
      pushSpacerRow(rows);
      const headingRow = buildHeadingRow(block.text);
      if (headingRow) {
        rows.push(headingRow);
      }
      continue;
    }

    if (block.type === "paragraph") {
      rows.push(...buildInlineRows(block.text));
      continue;
    }

    if (block.type === "kv_list") {
      for (const item of block.items || []) {
        if (isKnownSectionHeadingLabel(item?.key)) {
          pushSpacerRow(rows);
          rows.push(...buildSectionKvRows(item));
          continue;
        }
        const row = buildKvRow(item);
        if (row) {
          rows.push(row);
        }
      }
      continue;
    }

    if (block.type === "bullet_list") {
      const combinedRows = buildCombinedBulletRows(list, blockIndex, config);
      if (combinedRows === null) {
        return {
          supported: false,
          reason: "list_code_or_log_block_too_large",
          content: null
        };
      }
      rows.push(...combinedRows.rows);
      blockIndex = combinedRows.nextIndex - 1;
      continue;
    }

    if (block.type === "ordered_list") {
      const listRows = buildListRows(block, config);
      if (listRows === null) {
        return {
          supported: false,
          reason: "list_code_or_log_block_too_large",
          content: null
        };
      }
      rows.push(...listRows);
      continue;
    }

    if (block.type === "code_or_log_block") {
      if (!shouldUseCodeBlock(block, config)) {
        return {
          supported: false,
          reason: "code_or_log_block_too_large",
          content: null
        };
      }
      rows.push([{
        tag: "code_block",
        language: String(block.language || "").trim() || undefined,
        text: String(block.text ?? "")
      }]);
      continue;
    }
  }

  if (!rows.length && !title) {
    return {
      supported: false,
      reason: "empty_post_content",
      content: null
    };
  }

  const mentionRow = buildMentionRow(config);
  if (mentionRow) {
    rows.unshift(mentionRow);
  }

  const payload = {
    [config.locale]: {
      title,
      content: rows.length ? rows : [[toTextNode(" ")]]
    }
  };

  return {
    supported: true,
    content: JSON.stringify(payload),
    title,
    rowCount: rows.length
  };
}
