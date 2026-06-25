import { isKnownSectionHeadingLabel, parseKnownSectionHeadingLine } from "./section_headings.mjs";

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

function isBlankLine(line) {
  return !String(line ?? "").trim();
}

function isMarkdownHeading(line) {
  return /^(#{1,6})\s+(.+?)\s*$/.test(line);
}

function parseMarkdownHeading(line) {
  const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
  if (!match) {
    return null;
  }
  return {
    level: match[1].length,
    text: match[2].trim()
  };
}

function isSectionHeading(lines, index) {
  const line = String(lines[index] ?? "");
  const text = line.trim();
  if (!text) {
    return false;
  }
  if (isBulletLine(line) || isOrderedLine(line)) {
    return false;
  }
  if (isMarkdownHeading(line)) {
    return false;
  }
  const knownSectionHeading = parseKnownSectionHeadingLine(line);
  if (knownSectionHeading) {
    const next = index < lines.length - 1 ? lines[index + 1] : "";
    return !isBlankLine(next);
  }
  if (text.length > 24) {
    return false;
  }
  if (/[。！？!?]/u.test(text) || /[:：]/u.test(text)) {
    return false;
  }
  const previous = index > 0 ? lines[index - 1] : "";
  const next = index < lines.length - 1 ? lines[index + 1] : "";
  return isBlankLine(previous) && !isBlankLine(next);
}

function isBulletLine(line) {
  return /^\s*(?:[-*+]|[•◦‣▪▫])\s+/.test(line);
}

function isOrderedLine(line) {
  return /^\s*\d+[.)]\s+/.test(line);
}

function isSameListLine(kind, line) {
  return kind === "bullet" ? isBulletLine(line) : isOrderedLine(line);
}

function isOtherTopLevelListLine(kind, line) {
  return kind === "bullet" ? isOrderedLine(line) : false;
}

function parseListBlock(lines, startIndex, kind) {
  const items = [];
  let index = startIndex;

  while (index < lines.length && !isBlankLine(lines[index]) && isSameListLine(kind, lines[index])) {
    const itemLines = [lines[index]];
    index += 1;

    while (index < lines.length && !isBlankLine(lines[index])) {
      const current = lines[index];
      if (
        isSameListLine(kind, current)
        || isOtherTopLevelListLine(kind, current)
        || startsFence(current)
        || parseMarkdownHeading(current)
        || isSectionHeading(lines, index)
      ) {
        break;
      }
      itemLines.push(current);
      index += 1;
    }

    items.push(itemLines.join("\n"));
  }

  return { items, nextIndex: index };
}

function isKvLine(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || isBulletLine(trimmed) || isOrderedLine(trimmed)) {
    return false;
  }
  if (/^(https?:\/\/|[A-Za-z]:\\)/i.test(trimmed)) {
    return false;
  }
  if (parseKnownSectionKvLine(trimmed)) {
    return true;
  }
  return /^([^:：]{1,32})[:：]\s+\S.+$/.test(trimmed);
}

function parseKnownSectionKvLine(line) {
  const match = /^([^:：]{1,32})[:：]\s*(\S.*)$/.exec(String(line ?? "").trim());
  if (!match) {
    return null;
  }
  const key = match[1].trim();
  if (!isKnownSectionHeadingLabel(key)) {
    return null;
  }
  return {
    key,
    value: match[2].trim()
  };
}

function parseKvLine(line) {
  const knownSectionKv = parseKnownSectionKvLine(line);
  if (knownSectionKv) {
    return knownSectionKv;
  }
  const match = /^([^:：]{1,32})[:：]\s+(.+)$/.exec(String(line ?? "").trim());
  if (!match) {
    return null;
  }
  return {
    key: match[1].trim(),
    value: match[2].trim()
  };
}

function startsFence(line) {
  return /^\s*`{3,}/.test(line);
}

function parseFenceLanguage(line) {
  const match = /^\s*`{3,}\s*([A-Za-z0-9_+-]+)?/.exec(String(line ?? ""));
  return String(match?.[1] ?? "").trim().toUpperCase() || null;
}

function looksLikeStructuredBlock(lines) {
  const joined = lines.join("\n");
  if (/^\s*[{[]/.test(lines[0] || "")) {
    return true;
  }
  if (lines.some((line) => /^\s+/.test(line))) {
    return true;
  }
  if (lines.some((line) => /^\s*at\s+/i.test(line))) {
    return true;
  }
  return /(Exception|Traceback|ERROR|WARN|INFO|SELECT|INSERT|UPDATE|DELETE)/.test(joined);
}

export function parseReplyBlocks(rawText) {
  const text = normalizeNewlines(rawText);
  if (!text) {
    return [];
  }

  const lines = text.split("\n");
  const blocks = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    if (isBlankLine(line)) {
      let blankCount = 1;
      index += 1;
      while (index < lines.length && isBlankLine(lines[index])) {
        blankCount += 1;
        index += 1;
      }
      blocks.push({
        type: "blank",
        count: blankCount
      });
      continue;
    }

    if (startsFence(line)) {
      const language = parseFenceLanguage(line);
      const contentLines = [];
      index += 1;
      while (index < lines.length && !startsFence(lines[index])) {
        contentLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length && startsFence(lines[index])) {
        index += 1;
      }
      blocks.push({
        type: "code_or_log_block",
        language,
        fenced: true,
        text: contentLines.join("\n")
      });
      continue;
    }

    const markdownHeading = parseMarkdownHeading(line);
    if (markdownHeading) {
      blocks.push({
        type: "heading",
        level: markdownHeading.level,
        text: markdownHeading.text
      });
      index += 1;
      continue;
    }

    if (isSectionHeading(lines, index)) {
      blocks.push({
        type: "heading",
        level: 2,
        text: line.trim()
      });
      index += 1;
      continue;
    }

    if (isBulletLine(line)) {
      const { items, nextIndex } = parseListBlock(lines, index, "bullet");
      index = nextIndex;
      blocks.push({
        type: "bullet_list",
        items
      });
      continue;
    }

    if (isOrderedLine(line)) {
      const { items, nextIndex } = parseListBlock(lines, index, "ordered");
      index = nextIndex;
      blocks.push({
        type: "ordered_list",
        items
      });
      continue;
    }

    if (isKvLine(line)) {
      const items = [];
      while (index < lines.length && !isBlankLine(lines[index]) && isKvLine(lines[index])) {
        const item = parseKvLine(lines[index]);
        if (!item) {
          break;
        }
        items.push(item);
        index += 1;
      }
      if (items.length) {
        blocks.push({
          type: "kv_list",
          items
        });
        continue;
      }
    }

    const paragraphLines = [];
    while (index < lines.length && !isBlankLine(lines[index])) {
      const current = lines[index];
      if (
        startsFence(current)
        || parseMarkdownHeading(current)
        || isSectionHeading(lines, index)
        || isBulletLine(current)
        || isOrderedLine(current)
        || isKvLine(current)
      ) {
        break;
      }
      paragraphLines.push(current);
      index += 1;
    }

    if (paragraphLines.length) {
      const blockType = looksLikeStructuredBlock(paragraphLines) ? "code_or_log_block" : "paragraph";
      blocks.push({
        type: blockType,
        language: blockType === "code_or_log_block" ? null : undefined,
        fenced: false,
        text: paragraphLines.join("\n")
      });
      continue;
    }

    index += 1;
  }

  return blocks;
}
