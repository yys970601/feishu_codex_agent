import fs from "node:fs/promises";
import path from "node:path";

export class SessionSnapshotPersistence {
  constructor({
    persistenceFile,
    sessionStore,
    logger,
    idleTtlMs = 0
  }) {
    this.persistenceFile = persistenceFile;
    this.sessionStore = sessionStore;
    this.logger = logger;
    this.idleTtlMs = idleTtlMs;
    this.writeChain = Promise.resolve();
  }

  async load() {
    const target = this.persistenceFile;
    if (!target) {
      return;
    }
    try {
      const snapshot = JSON.parse(await fs.readFile(target, "utf8"));
      this.sessionStore.importSnapshot(snapshot);
      const pruned = this.sessionStore.reapIdleSessions(this.idleTtlMs);
      await this.logger.lifecycle("info", "loaded Feishu session snapshot", {
        persistenceFile: target,
        sessionCount: this.sessionStore.sessions.size,
        prunedExpiredSessionCount: pruned.length
      });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        await this.logger.lifecycle("warn", "failed to load Feishu session snapshot", {
          persistenceFile: target,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  async persist() {
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(() => this.#persistOnce());
    return this.writeChain;
  }

  async #persistOnce() {
    const target = this.persistenceFile;
    if (!target) {
      return;
    }
    try {
      this.sessionStore.reapIdleSessions(this.idleTtlMs);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tempFile = `${target}.tmp`;
      const content = `${JSON.stringify(this.sessionStore.exportSnapshot(), null, 2)}\n`;
      await fs.writeFile(tempFile, content, "utf8");
      await fs.rename(tempFile, target);
    } catch (error) {
      await this.logger.lifecycle("warn", "failed to persist Feishu session snapshot", {
        persistenceFile: target,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
