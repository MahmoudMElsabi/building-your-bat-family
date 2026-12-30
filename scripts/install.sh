#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${1:-${HOME}/.gemini/config/plugins/local-ai-workers}"

echo "Installing local-ai-workers to ${TARGET_DIR} ..."
mkdir -p "${TARGET_DIR}"

for file in plugin.json mcp_config.json README.md; do
  if [[ -f "${REPO_ROOT}/${file}" ]]; then
    cp -f "${REPO_ROOT}/${file}" "${TARGET_DIR}/${file}"
  fi
done

for dir in server rules skills tests; do
  if [[ -d "${REPO_ROOT}/${dir}" ]]; then
    rm -rf "${TARGET_DIR}/${dir}"
    cp -R "${REPO_ROOT}/${dir}" "${TARGET_DIR}/${dir}"
  fi
done

echo ""
echo "Installed successfully (existing state/ preserved if present)."
echo "Verify MCP protocol:  node \"${TARGET_DIR}/tests/verify_mcp.mjs\" --offline"
echo "Verify live workers:  node \"${TARGET_DIR}/tests/verify_mcp.mjs\""
echo "Restart Antigravity if the plugin does not appear immediately."
