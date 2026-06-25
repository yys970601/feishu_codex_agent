import { FeishuAdapter } from "./feishu_adapter.mjs";
import { FileLogger } from "./logging.mjs";
import { CodexAppServerHost } from "./host/codex_host.mjs";
import { FeishuAgentService } from "./host/service.mjs";
import { SessionStore } from "./host/session_store.mjs";
import { RuntimeStatusTracker } from "./infra/runtime/runtime_status.mjs";

export function createFeishuAgentApp({
  config,
  logger = null,
  adapter = null,
  host = null,
  sessionStore = null,
  fetchImpl = globalThis.fetch
}) {
  const resolvedLogger = logger || new FileLogger(config.logging.logDir, config.logging);
  const resolvedAdapter = adapter || new FeishuAdapter({
    config: config.feishuAdapter,
    logger: resolvedLogger
  });
  const resolvedHost = host || new CodexAppServerHost({
    config,
    logger: resolvedLogger
  });
  const resolvedSessionStore = sessionStore || new SessionStore();
  const runtimeStatus = new RuntimeStatusTracker({
    statusFilePath: config.logging.runtimeStatusFile
  });

  const service = new FeishuAgentService({
    config,
    logger: resolvedLogger,
    adapter: resolvedAdapter,
    host: resolvedHost,
    sessionStore: resolvedSessionStore,
    fetchImpl,
    runtimeStatus
  });

  return {
    async start() {
      await service.start();
    },
    async stop() {
      await service.stop();
    },
    _testing: {
      service,
      adapter: resolvedAdapter,
      host: resolvedHost,
      logger: resolvedLogger,
      sessionStore: resolvedSessionStore,
      runtimeStatus
    }
  };
}
