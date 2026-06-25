import { normalizeAdapterEvent } from "./adapters/feishu/feishu_event_normalizer.mjs";
import { shouldAcceptEvent } from "./adapters/feishu/feishu_message_filter.mjs";
import { createProcessRunner, FeishuTransport } from "./adapters/feishu/feishu_transport.mjs";

export { normalizeAdapterEvent, shouldAcceptEvent, createProcessRunner };

export class FeishuAdapter {
  constructor({
    config,
    logger,
    runner = createProcessRunner(),
    restartDelayMs
  }) {
    this.config = config;
    this.logger = logger;
    this.transport = new FeishuTransport({
      config,
      logger,
      runner,
      restartDelayMs,
      normalizer: normalizeAdapterEvent,
      filter: shouldAcceptEvent
    });
  }

  async start(eventHandler) {
    await this.transport.start(eventHandler);
  }

  async stop() {
    await this.transport.stop();
  }

  async replyToEvent(event, text, options = {}) {
    return this.reply(event.messageId, text, this.config.replyMode, options);
  }

  async reply(messageId, text, replyMode = this.config.replyMode, options = {}) {
    return this.transport.reply(messageId, text, replyMode, options);
  }

  async listChatMessages(chatId) {
    return this.transport.listChatMessages(chatId);
  }

  async getThreadMessages(threadRef, options = {}) {
    return this.transport.getThreadMessages(threadRef, options);
  }

  async getMessagesByIds(messageIds) {
    return this.transport.getMessagesByIds(messageIds);
  }

  async getRawCardMessagesByIds(messageIds) {
    return this.transport.getRawCardMessagesByIds(messageIds);
  }

  async downloadMessageImage(messageId, imageKey, options = {}) {
    return this.transport.downloadMessageImage(messageId, imageKey, options);
  }

  getRuntimeState() {
    return this.transport.getRuntimeState();
  }
}
