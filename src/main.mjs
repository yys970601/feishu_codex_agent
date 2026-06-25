import process from "node:process";
import { loadConfig } from "./config.mjs";
import { FileLogger } from "./logging.mjs";
import { createFeishuAgentApp } from "./app.mjs";
import { acquireSingleInstanceLock } from "./infra/runtime/single_instance_guard.mjs";

function resolveConfigPath(argv) {
  const index = argv.indexOf("--config");
  if (index >= 0 && argv[index + 1]) {
    return argv[index + 1];
  }
  throw new Error("Missing --config <path>");
}

async function main() {
  const configPath = resolveConfigPath(process.argv);
  const config = await loadConfig(configPath);
  const logger = new FileLogger(config.logging.logDir, config.logging);
  const instanceLock = await acquireSingleInstanceLock({
    lockFilePath: config.logging.instanceLockFile,
    metadata: {
      configPath: config.configPath
    }
  });
  const app = createFeishuAgentApp({
    config,
    logger
  });

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    await logger.lifecycle("info", "Feishu agent service stopping", { signal });
    await app.stop();
    await instanceLock.release();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void stop("SIGINT");
  });
  process.on("SIGTERM", () => {
    void stop("SIGTERM");
  });

  try {
    await app.start();
  } catch (error) {
    await instanceLock.release().catch(() => undefined);
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
