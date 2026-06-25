const META_INTENT_RULES = [
  {
    id: "capability_intro",
    patterns: [
      /你能做什么/u,
      /你会什么/u,
      /你可以做什么/u,
      /能做什么/u,
      /what can you do/i,
      /what do you do/i
    ]
  },
  {
    id: "help",
    patterns: [
      /^help$/i,
      /^帮助$/u,
      /^说明$/u
    ]
  },
  {
    id: "cancel",
    patterns: [
      /^cancel$/i,
      /^取消$/u
    ]
  },
  {
    id: "reset",
    patterns: [
      /^reset$/i,
      /^重置$/u
    ]
  }
];

export function detectMetaIntent(text) {
  const rawText = String(text ?? "").trim();
  if (!rawText) {
    return null;
  }
  const matchedRule = META_INTENT_RULES.find((rule) => rule.patterns.some((pattern) => pattern.test(rawText)));
  return matchedRule ? matchedRule.id : null;
}
