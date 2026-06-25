import fs from "node:fs/promises";
import path from "node:path";

function buildLockPayload(metadata = {}) {
  return {
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
    ...metadata
  };
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") {
      return true;
    }
    if (error?.code === "ESRCH") {
      return false;
    }
    return false;
  }
}

async function readExistingLock(lockFilePath) {
  try {
    const content = await fs.readFile(lockFilePath, "utf8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

export async function acquireSingleInstanceLock({
  lockFilePath,
  metadata = {},
  attempt = 0
}) {
  const targetPath = path.resolve(lockFilePath);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });

  const payload = buildLockPayload(metadata);
  let handle;
  try {
    handle = await fs.open(targetPath, "wx");
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }

    const existingLock = await readExistingLock(targetPath);
    const existingPid = Number(existingLock?.pid);
    if (isProcessRunning(existingPid)) {
      throw new Error(
        `Another feishu_agent instance is already running (pid ${existingPid}) with lock ${targetPath}.`
      );
    }

    if (attempt >= 1) {
      throw new Error(`Failed to replace stale feishu_agent lock file: ${targetPath}`);
    }

    await fs.unlink(targetPath).catch((unlinkError) => {
      if (unlinkError?.code !== "ENOENT") {
        throw unlinkError;
      }
    });
    return acquireSingleInstanceLock({
      lockFilePath: targetPath,
      metadata,
      attempt: attempt + 1
    });
  }

  let released = false;
  return {
    lockFilePath: targetPath,
    metadata: payload,
    async release() {
      if (released) {
        return;
      }
      released = true;
      await handle?.close().catch(() => undefined);
      await fs.unlink(targetPath).catch((error) => {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      });
    }
  };
}
