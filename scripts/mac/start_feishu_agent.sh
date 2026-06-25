#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CONFIG_PATH=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent-root|--repository-root)
      AGENT_ROOT="$2"
      shift 2
      ;;
    --config)
      CONFIG_PATH="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

AGENT_ROOT="$(cd "${AGENT_ROOT}" && pwd)"
if [[ -z "${CONFIG_PATH}" ]]; then
  CONFIG_PATH="${AGENT_ROOT}/config/feishu_agent.json"
fi
CONFIG_PATH="$(cd "$(dirname "${CONFIG_PATH}")" && pwd)/$(basename "${CONFIG_PATH}")"
SERVICE_SCRIPT="${AGENT_ROOT}/src/main.mjs"

if [[ ! -f "${CONFIG_PATH}" ]]; then
  echo "Feishu agent config not found: ${CONFIG_PATH}" >&2
  exit 1
fi
if [[ ! -f "${SERVICE_SCRIPT}" ]]; then
  echo "Feishu agent script not found: ${SERVICE_SCRIPT}" >&2
  exit 1
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.npm-global/bin:${HOME}/.local/bin:${PATH}"

NODE_COMMAND="${NODE_BIN:-}"
if [[ -z "${NODE_COMMAND}" ]]; then
  NODE_COMMAND="$(command -v node || true)"
fi
if [[ -z "${NODE_COMMAND}" ]]; then
  echo "Node.js not found. Install Node.js, or set NODE_BIN to the node executable." >&2
  exit 1
fi

LOG_DIR="$("${NODE_COMMAND}" --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const configPath = process.argv[1];
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const configDir = path.dirname(configPath);
const logDir = config?.logging?.logDir || "../logs";
console.log(path.resolve(configDir, logDir));
' "${CONFIG_PATH}")"
mkdir -p "${LOG_DIR}"
LOG_FILE="${LOG_DIR}/service-host-$(date +%Y%m%d).log"

if [[ "${DRY_RUN}" == "1" ]]; then
  "${NODE_COMMAND}" --input-type=module -e '
const data = {
  agentRoot: process.argv[1],
  configPath: process.argv[2],
  serviceScript: process.argv[3],
  logDir: process.argv[4],
  logFile: process.argv[5],
  nodeCommand: process.argv[6],
  path: process.env.PATH,
  larkCliPath: process.env.LARK_CLI_PATH || "",
  codexCliPath: process.env.CODEX_CLI_PATH || ""
};
console.log(JSON.stringify(data, null, 2));
' "${AGENT_ROOT}" "${CONFIG_PATH}" "${SERVICE_SCRIPT}" "${LOG_DIR}" "${LOG_FILE}" "${NODE_COMMAND}"
  exit 0
fi

cd "${AGENT_ROOT}"
exec "${NODE_COMMAND}" "${SERVICE_SCRIPT}" --config "${CONFIG_PATH}" >>"${LOG_FILE}" 2>&1
