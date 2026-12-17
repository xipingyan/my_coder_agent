#!/usr/bin/env bash
# Repair "Electron failed to install correctly" (missing node_modules/electron/dist + path.txt).
# Usage: bash repair_electron.sh [path-to-gui-dir]
#   gui dir = the directory containing node_modules (default: search upward from cwd).
set -u

MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
GUI_DIR="${1:-}"

if [ -z "$GUI_DIR" ]; then
  GUI_DIR=""
  d="$(pwd)"
  # search upward, then one level down (node_modules may live in a gui/ subdir)
  while [ "$d" != "/" ]; do
    for c in "$d" "$d"/*/; do
      [ -d "$c/node_modules/electron" ] && GUI_DIR="$c" && break 2
    done
    d="$(dirname "$d")"
  done
  if [ -z "$GUI_DIR" ]; then
    echo "error: no node_modules/electron found; pass the gui dir as \$1" >&2
    exit 1
  fi
  GUI_DIR="${GUI_DIR%/}"
fi
cd "$GUI_DIR" || exit 1
echo "gui dir: $GUI_DIR"

ok() { [ -f node_modules/electron/dist/electron ] && [ -f node_modules/electron/path.txt ]; }

if ok; then
  echo "electron already fine"
  exit 0
fi

echo "dist/path.txt missing -> rebuilding with mirror: $MIRROR"
if ELECTRON_MIRROR="$MIRROR" npm rebuild electron && ok; then
  echo "fixed (npm rebuild)"
  exit 0
fi

echo "rebuild failed -> full reinstall"
rm -rf node_modules/electron
ELECTRON_MIRROR="$MIRROR" npm install electron --no-save && ok \
  && echo "fixed (reinstall)" \
  && exit 0

echo "error: still broken; check network / mirror" >&2
exit 1
