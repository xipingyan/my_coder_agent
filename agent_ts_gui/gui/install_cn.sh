#!/usr/bin/env bash
# One-shot `npm install` for the GUI on China / restricted networks (Linux).
#
# Plain `npm install` usually hangs in electron's postinstall, which downloads
# the electron binary from GitHub (ETIMEDOUT). This script:
#   1. points the npm registry at npmmirror (writes gui/.npmrc, gitignored)
#   2. installs deps with ELECTRON_SKIP_BINARY_DOWNLOAD=1 (no postinstall hang)
#   3. downloads the electron binary from cdn.npmmirror.com and unpacks it
#   4. verifies electron + esbuild, then runs `npm run build`
#
# Usage: bash install_cn.sh     (from anywhere; it cds into its own directory)
set -euo pipefail

GUI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NPM_REGISTRY="https://registry.npmmirror.com"
ELECTRON_MIRROR="https://cdn.npmmirror.com/binaries/electron/"
ESBUILD_MIRROR="https://npmmirror.com/mirrors/esbuild"

cd "$GUI_DIR"
echo "==> 工作目录: $(pwd)"

# ---- 1) 只设 registry，不设 electron_mirror 到 .npmrc ----
# (npm 11 会警告 Unknown project config "electron_mirror"，且会覆盖生效的镜像)
npm config set registry "$NPM_REGISTRY" --location=project

# esbuild 二进制走国内镜像（环境变量方式，合法）
export npm_config_esbuild_binary_host="$ESBUILD_MIRROR"

# ---- 2) 清理 ----
echo "==> 清理 node_modules / package-lock.json"
rm -rf node_modules package-lock.json
npm cache verify || true

# ---- 3) 先跳过 electron 二进制下载，避免 postinstall 卡死 ----
echo "==> 安装依赖（跳过 electron 二进制下载）"
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install \
  --registry="$NPM_REGISTRY" \
  --no-audit --no-fund --foreground-scripts

# ---- 4) 手动补 electron 二进制（走 cdn.npmmirror.com） ----
ELECTRON_VERSION=$(node -p "require('./node_modules/electron/package.json').version")
echo "==> electron 版本: $ELECTRON_VERSION"

DIST_DIR="node_modules/electron/dist"
ZIP_URL="${ELECTRON_MIRROR}v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-linux-x64.zip"
TMP_ZIP="${TMPDIR:-/tmp}/electron-v${ELECTRON_VERSION}-linux-x64.zip"

if [ ! -x "$DIST_DIR/electron" ]; then
  echo "==> 下载 electron 二进制: $ZIP_URL"
  rm -rf "$DIST_DIR"
  mkdir -p "$DIST_DIR"
  curl -L --retry 5 --retry-delay 2 -C - -o "$TMP_ZIP" "$ZIP_URL"
  echo "==> 解压到 $DIST_DIR"
  if command -v unzip >/dev/null 2>&1; then
    unzip -oq "$TMP_ZIP" -d "$DIST_DIR"
  elif command -v bsdtar >/dev/null 2>&1; then
    bsdtar -xf "$TMP_ZIP" -C "$DIST_DIR"
  else
    echo "!! 需要 unzip 或 bsdtar，请先安装: sudo apt install unzip"
    exit 1
  fi
  chmod +x "$DIST_DIR/electron" || true
  if [ -f "$DIST_DIR/electron.d.ts" ]; then
    mv -f "$DIST_DIR/electron.d.ts" node_modules/electron/electron.d.ts
  fi
  printf 'electron' > node_modules/electron/path.txt
else
  echo "==> electron 二进制已存在，跳过下载"
fi

# ---- 5) 验证 electron ----
echo "==> 验证 electron"
node -e "console.log(require('electron'))"

# ---- 6) 确保 esbuild 可用 ----
if ! grep -q '"esbuild"' package.json; then
  echo "==> 补装 esbuild devDependency"
  npm install --save-dev esbuild --registry="$NPM_REGISTRY" --no-audit --no-fund
fi
npx --no-install esbuild --version || {
  echo "!! esbuild 二进制不可用，补装平台包"
  npm install --save-dev @esbuild/linux-x64 --registry="$NPM_REGISTRY" --no-audit --no-fund
  npx --no-install esbuild --version
}

# ---- 7) 构建 ----
echo "==> npm run build"
npm run build

echo "==> 完成 ✅"
