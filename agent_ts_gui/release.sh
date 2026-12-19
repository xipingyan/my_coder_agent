#!/usr/bin/env bash
# Build the Linux AppImage for the Coder Agent GUI.
#
# Usage:
#   ./release.sh   # -> release/coder-agent-<ver>.AppImage
#
# Windows: use release.ps1 (on Windows; PyInstaller cannot cross-compile).
#
# Requirements:
#   - Node 20+ (npm) and Python 3.11+ with a venv in backend/.venv
#   - PyInstaller in the backend venv:  backend/.venv/bin/pip install pyinstaller
#   - AppImage tooling is downloaded by electron-builder automatically
set -euo pipefail
cd "$(dirname "$0")"

# ---- network detection ------------------------------------------------------
# On CN networks the default download hosts (registry.npmjs.org, github.com,
# pypi.org) are usually unreachable and the build HANGS on the first download
# (electron / electron-builder binaries, npm packages, pip). Detect that and
# switch to mirrors automatically. Manual override: FORCE_CN_MIRROR=1 ./release.sh
USE_CN_MIRROR="${FORCE_CN_MIRROR:-}"
if [ -z "$USE_CN_MIRROR" ]; then
    if curl -fsS -m 5 -o /dev/null https://registry.npmjs.org 2>/dev/null \
       && curl -fsS -m 5 -o /dev/null https://github.com 2>/dev/null; then
        USE_CN_MIRROR=0
    else
        USE_CN_MIRROR=1
    fi
fi
if [ "$USE_CN_MIRROR" = "1" ]; then
    echo "==> CN network detected (or forced): using mirrors"
    echo "    npm registry: https://registry.npmmirror.com"
    echo "    electron / electron-builder binaries: npmmirror.com"
    echo "    pip: aliyun mirror"
    export npm_config_registry=https://registry.npmmirror.com
    export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
    export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
    PIP_MIRROR=(-i https://mirrors.aliyun.com/pypi/simple/)
else
    echo "==> default network: using official download sources"
    PIP_MIRROR=()
fi

# clean old artifacts BEFORE building (the AppImage is produced into release/
# by electron-builder; cleaning afterwards would delete it and leave the
# "coder-agent" symlink dangling)
rm -rf release/coder-agent-* release/linux-unpacked release/win-unpacked \
       release/builder-debug.yml release/builder-effective-config.yaml

echo "==> building backend standalone executable"
# PyInstaller is a build-time tool, not a runtime dependency, so it may be
# missing from a freshly created venv.
if ! backend/.venv/bin/python -m PyInstaller --version >/dev/null 2>&1; then
    echo "PyInstaller not found in backend/.venv, installing..."
    # ${PIP_MIRROR[@]+...} keeps set -u happy on bash < 4.4 with an empty array
    backend/.venv/bin/python -m pip install ${PIP_MIRROR[@]+"${PIP_MIRROR[@]}"} pyinstaller
fi
backend/.venv/bin/python backend/build_standalone.py gui/build-resources/backend
ls -l gui/build-resources/backend

echo "==> building GUI (electron-builder)"
cd gui
npm run dist:linux

echo "==> collecting server artifact"
cd ..
VER=$(node -p "require('./gui/package.json').version")
OUTDIR=release
mkdir -p "$OUTDIR"
# electron-builder's debug dump, not a release artifact
rm -f "$OUTDIR/builder-debug.yml" "$OUTDIR/builder-effective-config.yaml"
# unpacked runnable binary (release/coder-agent-<ver>-linux)
cp -r "$OUTDIR/linux-unpacked" "$OUTDIR/coder-agent-${VER}-linux"
rm -rf "$OUTDIR/linux-unpacked"
cp gui/build-resources/backend/coder-agent-server "$OUTDIR/coder-agent-server-${VER}.linux"
# plain-name launcher so customers can just run "coder-agent"; it auto-adds
# --no-sandbox (chrome-sandbox cannot be SUID-configured in a user-built
# AppImage, see guide.txt). rm -f first: an old "coder-agent" may be a
# symlink pointing AT the AppImage, and "cat >" would follow it.
rm -f "$OUTDIR/coder-agent"
# The launcher also owns ~/.local/share/applications/coder-agent.desktop so the
# app can be pinned to the dock and re-launched from it:
#   - Exec= points at THIS versionless launcher, so the pin survives upgrades
#   - StartupWMClass=CoderAgent matches the --class=CoderAgent we pass to the
#     AppImage (the AppImage's own entry says "Coder Agent" with a space, which
#     GNOME's WM_CLASS matching does not use for Electron)
#   - Icon= uses the current version's unpacked icon.png; the entry is
#     rewritten on every start, so the path is always up to date
# Dev mode (start_gui.sh) must NOT touch this file (see its comment).
cat > "$OUTDIR/coder-agent" <<EOF
#!/usr/bin/env bash
# GUI 默认后台启动: terminal 立即返回, 关闭 terminal 也不会杀掉程序
DIR="\$(cd "\$(dirname "\$0")" && pwd)"
# keep the dock/pin entry valid (stable Exec, no version in the name)
mkdir -p "\$HOME/.local/share/applications"
cat > "\$HOME/.local/share/applications/coder-agent.desktop" <<DESKTOPEOF
[Desktop Entry]
Type=Application
Name=Coder Agent
Comment=AI coding agent (Electron GUI + Python backend)
Exec=\$DIR/coder-agent
Icon=\$DIR/coder-agent-${VER}-linux/resources/icon.png
StartupWMClass=CoderAgent
DESKTOPEOF
update-desktop-database "\$HOME/.local/share/applications" 2>/dev/null || true
nohup "\$DIR/coder-agent-${VER}.AppImage" --no-sandbox --class=CoderAgent "\$@" >>"\$DIR/coder-agent.log" 2>&1 &
echo "coder-agent started in background (pid \$!, log \$DIR/coder-agent.log)"
EOF
chmod +x "$OUTDIR/coder-agent"
# server launcher (no version in name): starts the server in the background,
# idempotent (safe to call from .bashrc), supports "stop"
cat > "$OUTDIR/coder-agent-server.sh" <<'EOF'
#!/usr/bin/env bash
# Coder Agent server launcher (Linux, background).
# Usage:
#   coder-agent-server.sh [start] [port] [token]   start in background (default)
#   coder-agent-server.sh stop                     stop the running server
# then in the GUI: Settings > Connection > mode "remote", host, port, token.
# Only one server per machine: "start" fails if one is already running.
set -euo pipefail
cd "$(dirname "$0")"
BIN="__SERVER_BIN__"
PIDFILE="$(pwd)/coder-agent-server.pid"
LOG="$(pwd)/coder-agent-server.log"

is_running() {
    [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

port_in_use() {
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$1$"
}

case "${1:-start}" in
stop)
    if is_running; then
        kill "$(cat "$PIDFILE")" && rm -f "$PIDFILE"
        echo "coder-agent-server stopped"
    else
        rm -f "$PIDFILE"
        echo "coder-agent-server not running"
    fi
    # Also kill any stray server process (e.g. started before the pidfile existed,
    # or one whose pidfile was lost) - it would keep holding the port.
    STRAY="$(pgrep -f "coder-agent-server-[0-9.]*\.linux" 2>/dev/null || true)"
    if [ -n "$STRAY" ]; then
        kill $STRAY 2>/dev/null || true
        sleep 1
        echo "stray coder-agent-server process(es) killed: $STRAY"
    fi
    ;;
start)
    if is_running; then
        echo "coder-agent-server already running (pid $(cat "$PIDFILE")); one server per machine, use 'stop' first" >&2
        exit 1
    fi
    PORT="${2:-8931}"
    if port_in_use "$PORT"; then
        echo "port $PORT is already in use - another server (or program) is holding it." >&2
        echo "run '$0 stop' first, or start on another port: '$0 start $((PORT+1))'" >&2
        exit 1
    fi
    TOKEN="${3:-}"
    TOKENFILE="$(pwd)/coder-agent-server.token"
    if [ -z "$TOKEN" ] && [ -f "$TOKENFILE" ]; then
        TOKEN="$(cat "$TOKENFILE")"
    fi
    if [ -z "$TOKEN" ]; then
        TOKEN="$(head -c 16 /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n')"
        [ -n "$TOKEN" ] || TOKEN="token-$(date +%s)-$$"
        printf '%s' "$TOKEN" > "$TOKENFILE"
        chmod 600 "$TOKENFILE"
        echo "generated a new token (saved to $TOKENFILE)"
    fi
    ARGS=(--host 0.0.0.0 --port "$PORT" --token "$TOKEN")
    nohup "./$BIN" "${ARGS[@]}" >>"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    echo "coder-agent-server started (pid $!, log $LOG)"
    echo "token: $TOKEN   <- put this into the GUI: Settings > Connection"
    ;;
*)
    echo "usage: $0 [start [port] [token] | stop]" >&2
    exit 1
    ;;
esac
EOF
sed -i "s/__SERVER_BIN__/coder-agent-server-${VER}.linux/" "$OUTDIR/coder-agent-server.sh"
chmod +x "$OUTDIR/coder-agent-server-${VER}.linux" "$OUTDIR/coder-agent-server.sh"
# systemd unit for running the server as a service on the Linux target machine
cp coder-agent-server.service "$OUTDIR/coder-agent-server.service"
# usage guide for the end user
cp guide_release.txt "$OUTDIR/guide.txt"

echo "==> done, artifacts in release/"
ls -l "$OUTDIR"
