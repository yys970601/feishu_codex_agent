#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CONFIG_PATH=""
LABEL="com.feishu.codex.agent"
RUN_NOW=0
UNLOAD=0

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
    --run-now)
      RUN_NOW=1
      shift
      ;;
    --unload)
      UNLOAD=1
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
START_SCRIPT="${AGENT_ROOT}/scripts/mac/start_feishu_agent.sh"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${LAUNCH_AGENTS_DIR}/${LABEL}.plist"
PATH_VALUE="/opt/homebrew/bin:/usr/local/bin:${HOME}/.npm-global/bin:${HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
LOG_DIR="${AGENT_ROOT}/logs"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "launchd install is only supported on macOS." >&2
  exit 1
fi
if [[ ! -f "${START_SCRIPT}" ]]; then
  echo "Start script not found: ${START_SCRIPT}" >&2
  exit 1
fi
if [[ ! -f "${CONFIG_PATH}" ]]; then
  echo "Feishu agent config not found: ${CONFIG_PATH}" >&2
  exit 1
fi

mkdir -p "${LAUNCH_AGENTS_DIR}" "${LOG_DIR}"
chmod +x "${START_SCRIPT}"

if [[ "${UNLOAD}" == "1" ]]; then
  launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
  rm -f "${PLIST_PATH}"
  echo "Removed ${PLIST_PATH}"
  exit 0
fi

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  value="${value//\'/&apos;}"
  printf '%s' "${value}"
}

cat >"${PLIST_PATH}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "${LABEL}")</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml_escape "${START_SCRIPT}")</string>
    <string>--agent-root</string>
    <string>$(xml_escape "${AGENT_ROOT}")</string>
    <string>--config</string>
    <string>$(xml_escape "${CONFIG_PATH}")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "${AGENT_ROOT}")</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "${PATH_VALUE}")</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${LOG_DIR}/launchd.out.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${LOG_DIR}/launchd.err.log")</string>
</dict>
</plist>
PLIST

plutil -lint "${PLIST_PATH}" >/dev/null
launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl load "${PLIST_PATH}"
if [[ "${RUN_NOW}" == "1" ]]; then
  launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
fi

echo "Installed ${PLIST_PATH}"
