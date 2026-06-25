#!/usr/bin/env bash
set -euo pipefail

LABEL="com.feishu.codex.agent"

while [[ $# -gt 0 ]]; do
  case "$1" in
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

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "launchd stop is only supported on macOS. If the service is running in the foreground, stop it with Ctrl+C." >&2
  exit 1
fi

if launchctl print "gui/$(id -u)/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "gui/$(id -u)/${LABEL}"
  echo "Stopped ${LABEL}. The plist remains installed; run install_launch_agent.sh --run-now to load it again."
else
  echo "${LABEL} is not loaded. If the service is running in the foreground, stop it with Ctrl+C."
fi

