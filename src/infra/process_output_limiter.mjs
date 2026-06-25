const DEFAULT_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

function normalizeLimit(value, fallback = DEFAULT_MAX_CAPTURE_BYTES) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function appendLimited(buffer, chunk, maxBytes) {
  const text = chunk.toString();
  const currentBytes = Buffer.byteLength(buffer.text, "utf8");
  const remainingBytes = maxBytes - currentBytes;
  if (remainingBytes <= 0) {
    buffer.truncated = true;
    return;
  }

  const chunkBytes = Buffer.byteLength(text, "utf8");
  if (chunkBytes <= remainingBytes) {
    buffer.text += text;
    return;
  }

  buffer.text += Buffer.from(text, "utf8").subarray(0, remainingBytes).toString("utf8");
  buffer.truncated = true;
}

export function createLimitedOutputCollector(maxBytes) {
  const limit = normalizeLimit(maxBytes);
  const stdout = { text: "", truncated: false };
  const stderr = { text: "", truncated: false };
  return {
    appendStdout(chunk) {
      appendLimited(stdout, chunk, limit);
    },
    appendStderr(chunk) {
      appendLimited(stderr, chunk, limit);
    },
    snapshot() {
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        maxCapturedOutputBytes: limit
      };
    }
  };
}

export { DEFAULT_MAX_CAPTURE_BYTES };
