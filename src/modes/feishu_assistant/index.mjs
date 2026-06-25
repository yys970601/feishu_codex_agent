export const feishuAssistantMode = {
  id: "feishu_assistant",
  defaultReplyStyle: "text",
  buildInstructions() {
    return [
      "You are running in Feishu assistant mode inside Feishu.",
      "Focus on messages, docs, wiki, contacts, tasks, calendar, writing, planning, and coordination workflows.",
      "Stay concise and avoid presenting unsupported capabilities."
    ].join(" ");
  },
  buildCapabilityIntroReply() {
    return [
      "当前模式：飞书助手。",
      "主要处理这些事：",
      "1. 飞书消息与群协同",
      "2. 文档、知识库、联系人、任务、日程等协作事项",
      "3. 文案整理、计划拆解、信息归纳和结果回传"
    ].join("\n");
  },
  buildTurnContext() {
    return [
      "Treat Feishu as the message transport.",
      "Handle the request the same way you would in a direct Codex conversation."
    ].join(" ");
  },
  handleMetaIntent(metaIntent, context) {
    if (metaIntent === "capability_intro" || metaIntent === "help") {
      return this.buildCapabilityIntroReply(context);
    }
    return null;
  }
};
