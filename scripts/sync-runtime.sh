#!/usr/bin/env bash
# sync-runtime.sh — mirror the built gateway into WSL's native filesystem.
#
# NOTE: this script does NOT restart anything. Restart separately:
#   sudo systemctl restart gemini-workspace.service
#
# WHY: /mnt/<drive> is served over the 9p/plan9 protocol from Windows. Node's
# module loader makes ~15k small stat/open calls at startup, which can cost
# ~19s on /mnt vs ~0.25s on WSL's native ext4 filesystem (~78x faster).
# Keep the source and git history wherever convenient on Windows or WSL, and
# run the compiled artefacts from a native ext4 runtime directory.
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

# dist and node_modules are the only things the runtime loads — plus bin/,
# which supplies the --import shim referenced by ExecStart.
rm -rf "$DST/dist"
cp -r "${SRC}/dist" "$DST/dist"
rm -rf "$DST/bin"
cp -r "${SRC}/bin" "$DST/bin"
cp "${SRC}/package.json" "$DST/package.json"

# node_modules changes rarely; only re-copy when it looks stale/absent.
if [ ! -d "$DST/node_modules" ] || [ "${SRC}/package.json" -nt "$DST/node_modules" ]; then
  echo "[sync] node_modules (one-off copy)"
  rm -rf "$DST/node_modules"
  cp -r "${SRC}/node_modules" "$DST/node_modules"
fi

echo "[sync] done. runtime tree: $(du -sh "$DST" | cut -f1)"

# Keep ownership aligned with the service user when run via sudo/root.
if [ "$(id -un)" = "root" ] && [ -n "$SERVICE_USER" ]; then
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "$DST" 2>/dev/null || true
fi
