#!/usr/bin/env bash
# sync-runtime.sh — mirror the built gateway into WSL's native filesystem.
#
# NOTE: this script does NOT restart anything. Restart separately:
#   sudo systemctl restart gemini-workspace.service
#
# Optional environment variables:
#   GEMINI_WORKSPACE_SRC          Source repo root (default: parent of this script)
#   GEMINI_WORKSPACE_RUNTIME_DIR  Target runtime dir on WSL ext4 (default: $HOME/gs-runtime)
#   GEMINI_WORKSPACE_USER         Linux user that owns the runtime dir (default: current user)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${GEMINI_WORKSPACE_SRC:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
SERVICE_USER="${GEMINI_WORKSPACE_USER:-${SUDO_USER:-$(id -un)}}"
DEFAULT_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6 || echo "$HOME")"
DST="${GEMINI_WORKSPACE_RUNTIME_DIR:-${DEFAULT_HOME}/gs-runtime}"

echo "[sync] ${SRC} -> ${DST}"
mkdir -p "$DST"

rm -rf "$DST/dist"
cp -r "${SRC}/dist" "$DST/dist"
rm -rf "$DST/bin"
cp -r "${SRC}/bin" "$DST/bin"
cp "${SRC}/package.json" "$DST/package.json"

if [ ! -d "$DST/node_modules" ] || [ "${SRC}/package.json" -nt "$DST/node_modules" ]; then
  echo "[sync] node_modules (one-off copy)"
  rm -rf "$DST/node_modules"
  cp -r "${SRC}/node_modules" "$DST/node_modules"
fi

echo "[sync] done. runtime tree: $(du -sh "$DST" | cut -f1)"

if [ "$(id -un)" = "root" ] && [ -n "$SERVICE_USER" ]; then
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "$DST" 2>/dev/null || true
fi
