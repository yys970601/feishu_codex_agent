#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CONFIG_PATH=""
LABEL="com.feishu.codex.agent"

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
    --label)
      LABEL="$2"
      shift 2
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
LOG_DIR="${AGENT_ROOT}/logs"
RUNTIME_STATUS_FILE="${LOG_DIR}/runtime-status.json"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"

echo "Feishu Codex Agent status"
echo "agentRoot: ${AGENT_ROOT}"
echo "configPath: ${CONFIG_PATH}"
echo "launchdLabel: ${LABEL}"
echo "plistPath: ${PLIST_PATH}"

if [[ "$(uname -s)" == "Darwin" ]]; then
  if launchctl print "gui/$(id -u)/${LABEL}" >/dev/null 2>&1; then
    echo "launchd: loaded"
  else
    echo "launchd: not loaded"
  fi
else
  echo "launchd: unsupported on $(uname -s)"
fi

if [[ -f "${RUNTIME_STATUS_FILE}" ]]; then
  echo "runtimeStatusFile: ${RUNTIME_STATUS_FILE}"
  tail -n 40 "${RUNTIME_STATUS_FILE}"
else
  echo "runtimeStatusFile: missing (${RUNTIME_STATUS_FILE})"
fi

LATEST_LOG="$(find "${LOG_DIR}" -maxdepth 1 -type f -name '*.log' -exec ls -t {} + 2>/dev/null | head -n 1 || true)"
if [[ -n "${LATEST_LOG}" ]]; then
  echo "latestLog: ${LATEST_LOG}"
else
  echo "latestLog: none"
fi

MATCHING_PROCESSES="$(pgrep -fl "node .*${AGENT_ROOT}/src/main.mjs" || true)"
if [[ -n "${MATCHING_PROCESSES}" ]]; then
  echo "matchingNodeProcesses:"
  echo "${MATCHING_PROCESSES}"
else
  echo "matchingNodeProcesses: none"
fi
