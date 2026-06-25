import fs from "node:fs/promises";
import path from "node:path";
import { buildTimestampFields, formatError, sanitizeFileSegment } from "./util.mjs";

const REDACTED = "[redacted]";
const SENSITIVE_KEY_PATTERN = /(authorization|cookie|token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|app[_-]?secret)/i;
const SECRET_VALUE_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g
];

function redactString(value) {
  let text = String(value ?? "");
  for (const pattern of SECRET_VALUE_PATTERNS) {
    text = text.replace(pattern, REDACTED);
  }
  return text;
}

function redactLogValue(value, key = "", visited = new Set()) {
  if (SENSITIVE_KEY_PATTERN.test(String(key || ""))) {
    return REDACTED;
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value == null || typeof value !== "object") {
    return value;
  }
  if (visited.has(value)) {
    return "[circular]";
  }
  visited.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, "", visited));
  }
  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      redactLogValue(entryValue, entryKey, visited)
    ])
  );
}

function redactMeta(meta = {}) {
  return redactLogValue(meta) || {};
}

function toLine(level, message, meta = {}) {
  const timestamp = buildTimestampFields();
  return JSON.stringify({
    ts: timestamp.utc,
    tsLocal: timestamp.local,
    level,
    message,
    ...redactMeta(meta)
  });
}

export class FileLogger {
  constructor(logDir, options = {}) {
    this.logDir = logDir;
    this.maxFileBytes = Number.isInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes
      : 0;
    this.maxBackupFiles = Number.isInteger(options.maxBackupFiles) && options.maxBackupFiles >= 0
      ? options.maxBackupFiles
      : 0;
    this.maxTraceFiles = Number.isInteger(options.maxTraceFiles) && options.maxTraceFiles >= 0
      ? options.maxTraceFiles
      : 0;
    this.maxTraceAgeMs = Number.isInteger(options.maxTraceAgeMs) && options.maxTraceAgeMs >= 0
      ? options.maxTraceAgeMs
      : 0;
    this.writeChains = new Map();
  }

  async init() {
    await fs.mkdir(this.logDir, { recursive: true });
    await fs.mkdir(path.join(this.logDir, "conversations"), { recursive: true });
    await fs.mkdir(path.join(this.logDir, "traces"), { recursive: true });
    await this.#pruneTraceFiles();
  }

  async lifecycle(level, message, meta = {}) {
    await this.#write("service-lifecycle.log", level, message, meta);
  }

  async adapter(level, message, meta = {}) {
    await this.#write("feishu-adapter-events.log", level, message, meta);
  }

  async host(level, message, meta = {}) {
    await this.#write("codex-host-rpc.log", level, message, meta);
  }

  async trace(eventName, meta = {}) {
    const traceId = String(meta?.traceId || "").trim();
    if (!traceId) {
      return;
    }
    const { level: eventLevel, ...payloadMeta } = meta;
    await this.#write(
      path.join("traces", `${sanitizeFileSegment(traceId)}.jsonl`),
      eventLevel || "info",
      eventName,
      {
        event: eventName,
        ...payloadMeta
      }
    );
  }

  async traceIndex(meta = {}) {
    const traceId = String(meta?.traceId || "").trim();
    if (!traceId) {
      return;
    }
    const { level: eventLevel, ...payloadMeta } = meta;
    await this.#write("trace-index.jsonl", eventLevel || "info", "trace index", {
      event: meta.event || "trace.indexed",
      ...payloadMeta
    });
    await this.#pruneTraceFiles();
  }

  async conversationError(conversationKey, message, error, meta = {}) {
    await this.#write(
      path.join("conversations", `${sanitizeFileSegment(conversationKey)}.log`),
      "error",
      message,
      {
        ...meta,
        error: formatError(error)
      }
    );
  }

  async #write(relativeFile, level, message, meta) {
    const targetFile = path.join(this.logDir, relativeFile);
    const payload = `${toLine(level, message, meta)}\n`;
    const writeTask = async () => {
      await fs.mkdir(path.dirname(targetFile), { recursive: true });
      await this.#rotateIfNeeded(targetFile, Buffer.byteLength(payload, "utf8"));
      await fs.appendFile(targetFile, payload, "utf8");
    };
    const previous = this.writeChains.get(targetFile) || Promise.resolve();
    const next = previous.catch(() => undefined).then(writeTask);
    this.writeChains.set(targetFile, next);
    await next;

    if (relativeFile === "service-lifecycle.log" || level === "error") {
      const stream = level === "error" ? console.error : console.log;
      stream(toLine(level, message, meta));
    }
  }

  async #rotateIfNeeded(targetFile, incomingBytes) {
    if (this.maxFileBytes <= 0) {
      return;
    }

    let currentSize = 0;
    try {
      const stat = await fs.stat(targetFile);
      currentSize = stat.size;
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      throw error;
    }

    if (currentSize + incomingBytes <= this.maxFileBytes) {
      return;
    }

    for (let index = this.maxBackupFiles; index >= 1; index -= 1) {
      const source = `${targetFile}.${index}`;
      const destination = `${targetFile}.${index + 1}`;
      if (index === this.maxBackupFiles) {
        await fs.rm(source, { force: true }).catch(() => undefined);
        continue;
      }
      await fs.rename(source, destination).catch((error) => {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      });
    }

    if (this.maxBackupFiles > 0) {
      await fs.rename(targetFile, `${targetFile}.1`).catch((error) => {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      });
      return;
    }

    await fs.rm(targetFile, { force: true });
  }

  async #pruneTraceFiles() {
    if (this.maxTraceFiles <= 0 && this.maxTraceAgeMs <= 0) {
      return;
    }

    const traceDir = path.join(this.logDir, "traces");
    let entries;
    try {
      entries = await fs.readdir(traceDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      throw error;
    }

    const now = Date.now();
    const traceFiles = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      const file = path.join(traceDir, entry.name);
      try {
        const stat = await fs.stat(file);
        traceFiles.push({ file, mtimeMs: stat.mtimeMs });
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
    }

    const deleteSet = new Set();
    if (this.maxTraceAgeMs > 0) {
      for (const item of traceFiles) {
        if (now - item.mtimeMs > this.maxTraceAgeMs) {
          deleteSet.add(item.file);
        }
      }
    }

    if (this.maxTraceFiles > 0) {
      const remaining = traceFiles
        .filter((item) => !deleteSet.has(item.file))
        .sort((left, right) => right.mtimeMs - left.mtimeMs);
      for (const item of remaining.slice(this.maxTraceFiles)) {
        deleteSet.add(item.file);
      }
    }

    await Promise.all(Array.from(deleteSet, (file) => fs.rm(file, { force: true }).catch((error) => {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    })));
  }
}

export function createNoopLogger() {
  const noop = async () => undefined;
  return {
    init: noop,
    lifecycle: noop,
    adapter: noop,
    host: noop,
    conversationError: noop,
    trace: noop,
    traceIndex: noop
  };
}
