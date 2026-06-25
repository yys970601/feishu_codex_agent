const SECTION_HEADING_LABELS = new Set([
  "摘要",
  "要点",
  "结论",
  "初步结论",
  "背景",
  "需求",
  "方案",
  "计划",
  "进展",
  "风险",
  "下一步",
  "待办",
  "补充",
  "补充说明",
  "说明",
  "建议",
  "建议动作",
  "建议答复",
  "使用工具",
  "已用工具",
  "本次使用",
  "风险说明"
]);

function stripTrailingHeadingColon(text) {
  return String(text ?? "").trim().replace(/[:：]\s*$/, "").trim();
}

export function normalizeSectionHeadingLabel(text) {
  return stripTrailingHeadingColon(text)
    .replace(/^【(.+)】$/, "$1")
    .trim();
}

export function isKnownSectionHeadingLabel(text) {
  const label = normalizeSectionHeadingLabel(text);
  return SECTION_HEADING_LABELS.has(label);
}

export function parseKnownSectionHeadingLine(line) {
  const text = String(line ?? "").trim();
  if (!text || text.length > 32) {
    return null;
  }
  const hasTrailingColon = /[:：]\s*$/.test(text);
  const label = normalizeSectionHeadingLabel(text);
  if (!SECTION_HEADING_LABELS.has(label)) {
    return null;
  }
  return {
    label,
    hasTrailingColon
  };
}
