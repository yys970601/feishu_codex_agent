import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { clipText, safeJsonParse } from "./util.mjs";
import { createLimitedOutputCollector, DEFAULT_MAX_CAPTURE_BYTES } from "./infra/process_output_limiter.mjs";

const BRIDGE_MANAGED_FLAGS = new Set([
  "--as",
  "--profile"
]);

function resolveLarkCommand() {
  const configuredPath = String(process.env.LARK_CLI_PATH || "").trim();
  if (configuredPath) {
    return configuredPath;
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const exePath = `${appData}\\npm\\node_modules\\@larksuite\\cli\\bin\\lark-cli.exe`;
      if (fs.existsSync(exePath)) {
        return exePath;
      }
    }
    return "lark-cli.cmd";
  }
  for (const candidate of ["/opt/homebrew/bin/lark-cli", "/usr/local/bin/lark-cli"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "lark-cli";
}

export function normalizeBridgeArgv(argv) {
  if (!Array.isArray(argv)) {
    return [];
  }
  return argv.map((item) => String(item ?? "").trim()).filter(Boolean);
}

export function findMatchingPrefix(argv, allowedPrefixes) {
  for (const prefix of allowedPrefixes || []) {
    if (!Array.isArray(prefix) || !prefix.length) {
      continue;
    }
    const matches = prefix.every((token, index) => argv[index] === token);
    if (matches) {
      return prefix;
    }
  }
  return null;
}

export function validateBridgeRequest(argv, config) {
  if (!argv.length) {
    throw new Error("argv must contain at least one lark-cli command token.");
  }
  return [];
}

function hasFlag(argv, flag) {
  return argv.includes(flag);
}

export function buildBridgeCommandArgs({ argv, identity, bridgeConfig }) {
  const commandArgs = [];
  if (bridgeConfig.profile && !hasFlag(argv, "--profile")) {
    commandArgs.push("--profile", bridgeConfig.profile);
  }
  commandArgs.push(...argv);
  if (!hasFlag(argv, "--as")) {
    commandArgs.push("--as", identity || bridgeConfig.defaultIdentity);
  }
  const requestsHelp = argv.includes("--help") || argv.includes("-h");
  if (!requestsHelp && !argv.includes("--format")) {
    commandArgs.push("--format", "json");
  }
  return commandArgs;
}

export function parseBridgeOutput(stdout, stderr, maxOutputChars) {
  const parsed = safeJsonParse(stdout);
  const rawText = String(stdout ?? "").trim();
  const text = parsed
    ? JSON.stringify(parsed, null, 2)
    : rawText || String(stderr ?? "").trim() || "(empty output)";

  return {
    text: Number(maxOutputChars) > 0 ? clipText(text, maxOutputChars) : text,
    structuredContent: parsed
  };
}

function createExecRunner() {
  return ({ command, args, timeoutMs, maxOutputBytes }) => new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true
    });

    const output = createLimitedOutputCollector(maxOutputBytes || DEFAULT_MAX_CAPTURE_BYTES);
    let timeoutHandle = null;

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        child.kill();
        reject(new Error(`lark-cli timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    child.stdout.on("data", (chunk) => {
      output.appendStdout(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output.appendStderr(chunk);
    });
    child.on("error", (error) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (code === 0) {
        resolve(output.snapshot());
        return;
      }
      const snapshot = output.snapshot();
      reject(new Error(`lark-cli exited with code ${code}: ${snapshot.stderr || snapshot.stdout}`));
    });
  });
}

export function describeBridgeCapabilities(config) {
  return {
    enabled: Boolean(config.enabled),
    defaultIdentity: config.defaultIdentity,
    allowedCommandPrefixes: config.allowedCommandPrefixes.map((parts) => parts.join(" ")),
    commandTimeoutMs: config.commandTimeoutMs,
    commandMaxOutputBytes: config.commandMaxOutputBytes || DEFAULT_MAX_CAPTURE_BYTES,
    maxOutputChars: config.maxOutputChars,
    managedFlags: Array.from(BRIDGE_MANAGED_FLAGS),
    commandPrefixPolicy: "unrestricted",
    identityPolicy: {
      concreteDocumentUrl: "try bot before requesting user OAuth",
      userOwnedResourceSearch: "use user only for personal resources such as recent docs, drive listings, calendar, or mail",
      userOAuth: "request only after bot fails with a user-scope or user-owned-resource requirement"
    }
  };
}

export async function executeLarkCliBridge(
  {
    argv,
    identity,
    timeoutMs
  },
  bridgeConfig,
  runner = createExecRunner()
) {
  const normalizedArgv = normalizeBridgeArgv(argv);
  const selectedIdentity = identity || bridgeConfig.defaultIdentity;

  validateBridgeRequest(normalizedArgv, bridgeConfig);
  const args = buildBridgeCommandArgs({
    argv: normalizedArgv,
    identity: selectedIdentity,
    bridgeConfig
  });

  const result = await runner({
    command: resolveLarkCommand(),
    args,
    timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : bridgeConfig.commandTimeoutMs,
    maxOutputBytes: bridgeConfig.commandMaxOutputBytes || DEFAULT_MAX_CAPTURE_BYTES
  });

  const parsed = parseBridgeOutput(result.stdout, result.stderr, bridgeConfig.maxOutputChars);
  return {
    command: resolveLarkCommand(),
    args,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: Boolean(result.stdoutTruncated),
    stderrTruncated: Boolean(result.stderrTruncated),
    maxCapturedOutputBytes: result.maxCapturedOutputBytes || DEFAULT_MAX_CAPTURE_BYTES,
    ...parsed
  };
}
