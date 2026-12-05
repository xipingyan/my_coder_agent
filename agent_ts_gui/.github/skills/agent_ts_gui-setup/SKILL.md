# agent_ts_gui fresh-machine setup (Linux)

Use when setting up the agent_ts_gui dev environment (Electron GUI + Python
backend) on a fresh machine, or when `npm install` / `npm run build` /
`npx tsc --noEmit` fails in `gui/`.

## One-shot scripts

- `./setup_env.sh` at the repo root does everything below (idempotent, safe to
  re-run). `./setup_env.sh --test` also runs the CDP boot smoke test.
- **China / restricted networks**: `cd gui && bash install_cn.sh` (checked in,
  works from any checkout). It is the proven, fast path for a full GUI install
  there: sets the npmmirror registry in `gui/.npmrc`, installs with
  `ELECTRON_SKIP_BINARY_DOWNLOAD=1` (postinstall can't hang), downloads the
  electron binary from `cdn.npmmirror.com` (unzip, falling back to bsdtar),
  writes `path.txt` = `electron` (no trailing newline), verifies electron and
  esbuild (installs `@esbuild/linux-x64` if the binary is missing), then runs
  `npm run build`. Idempotent: skips the binary download if already present.
  It also exports `npm_config_esbuild_binary_host=https://npmmirror.com/mirrors/esbuild`
  so esbuild's binary comes from the mirror too.

## Manual steps (what the scripts do)

1. **Prereqs**: Python 3.11+, Node 20+ (nvm at `~/.nvm` is picked up
   automatically, same as `start_gui.sh`).
2. **Backend**: `cd backend && python3 -m venv .venv && .venv/bin/pip install -e .`
3. **GUI**: `cd gui`, create `.npmrc` with
   `registry=https://registry.npmmirror.com` (the file is gitignored), then
   `npm install` (or `bash install_cn.sh` on restricted networks).

## The electron postinstall pitfall (the main reason installs hang)

`npm install` dies/hangs in electron's `postinstall`, which downloads the
binary from GitHub. In restricted/China networks that times out
(`ETIMEDOUT`/`ECONNRESET`). The mirror that works is
`https://cdn.npmmirror.com/binaries/electron/` (already configured via the
`config` block in `gui/package.json` - do NOT put `electron_mirror` in
`.npmrc`; npm warns and it overrides the working mirror).

For a full install (fresh `node_modules`), just run `bash install_cn.sh` in
`gui/` - it does exactly the manual steps below plus the esbuild binary mirror
and a build. The manual recipe below is for repairing an existing install.

Manual binary install (Linux; the npm package is already on disk when
postinstall fails):

```bash
cd gui
VER=$(node -p "require('./node_modules/electron/package.json').version")
curl -L --retry 5 -o /tmp/electron.zip \
  https://cdn.npmmirror.com/binaries/electron/v${VER}/electron-v${VER}-linux-x64.zip
mkdir -p node_modules/electron/dist
unzip -q -o /tmp/electron.zip -d node_modules/electron/dist   # or: python3 -m zipfile -e
[ -f node_modules/electron/dist/electron.d.ts ] && mv -f node_modules/electron/dist/electron.d.ts node_modules/electron/
printf 'electron' > node_modules/electron/path.txt            # no trailing newline
node -e "console.log(require('electron'))"                    # must print .../dist/electron
```

Windows uses `electron-v${VER}-win32-x64.zip` and `path.txt` = `electron.exe`;
macOS writes `Electron.app/Contents/MacOS/Electron`.

## tsc TS7016 "no declaration file for module 'electron'"

Two causes, both seen in practice:
- The mirror zip did NOT contain `electron.d.ts` -> fetch it separately:
  `curl -sL -o node_modules/electron/electron.d.ts https://cdn.npmmirror.com/binaries/electron/v${VER}/electron.d.ts`
- `node_modules/electron/package.json` is a stub (`{"name","version","main"}`
  only, no `"types"` field) -> add `"types": "electron.d.ts"` to it.

## Verify

```bash
cd gui && npm run build && npx tsc --noEmit
node cdp_boot_test.cjs        # window boots, backend starts, no crash banner
```

Then run: `./start_gui.sh [--root /path/to/project]` from the repo root.
`--no-sandbox` is required on this Linux machine (start_gui.sh passes it).
