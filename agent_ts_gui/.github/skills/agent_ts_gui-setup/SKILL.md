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

## Windows + China network (proven, 2026-12)

The checked-in `gui\install_cn.bat` handles the GUI side (npmmirror registry,
`ELECTRON_SKIP_BINARY_DOWNLOAD=1`, electron binary from cdn.npmmirror.com,
esbuild mirror, `npm run build`). It works - just run it. The parts it does
NOT cover, and the pitfalls actually hit:

1. **Node 20+ not installed**: download the zip from npmmirror and extract to
   `%USERPROFILE%\nodejs`, then add that dir to the user PATH:
   ```bat
   powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://registry.npmmirror.com/-/binary/node/v22.9.0/node-v22.9.0-win-x64.zip' -OutFile \"%USERPROFILE%\node.zip\""
   powershell -NoProfile -Command "Expand-Archive -LiteralPath \"%USERPROFILE%\node.zip\" -DestinationPath \"%USERPROFILE%\nodejs\""
   rem flatten: move nodejs\node-v22.9.0-win-x64\* up one level, remove subdir
   rem then: [Environment]::SetEnvironmentVariable('Path', $cur+';%USERPROFILE%\nodejs','User')
   ```
   (The `latest-v22.x` listing at
   `https://registry.npmmirror.com/-/binary/node/latest-v22.x/` shows available
   versions; the zip is ~30 MB.)

2. **Python 3.11+**: use the py launcher (`py -3.13 -m venv .venv`); the
   default `python` on many CN machines is an old 3.8 - check `py -0` first.

3. **pip mirror: tuna is broken, aliyun works.** On one machine
   `pypi.tuna.tsinghua.edu.cn` returned `from versions: none` for EVERYTHING
   (even `pip download setuptools`), while `mirrors.aliyun.com/pypi/simple/`
   worked fine. Use aliyun:
   ```bat
   cd backend
   py -3.13 -m venv .venv
   .venv\Scripts\python -m pip install --upgrade "setuptools>=68" -i https://mirrors.aliyun.com/pypi/simple/
   .venv\Scripts\python -m pip install -i https://mirrors.aliyun.com/pypi/simple/ "openai>=1.40" "pydantic>=2.5" "websockets>=12.0"
   .venv\Scripts\python -m pip install --no-build-isolation -e .
   ```

4. **Why `pip install -e .` fails by default (all three hit in sequence)**:
   - The venv ships setuptools ~56 (no `build_editable`) and pip says
     "Requirement already satisfied: setuptools" so it never upgrades it ->
     `BackendUnavailable: Cannot import 'setuptools.build_meta'`. Fix:
     `pip install --upgrade "setuptools>=68"` first.
   - Build isolation spawns a FRESH pip that does NOT inherit `-i` /
     `PIP_INDEX_URL` reliably -> `setuptools>=68 (from versions: none)`.
     Fix: `--no-build-isolation` (with setuptools pre-installed from step 3).
   - With the mirror, the resolver BACKTRACKS through dozens of pydantic
     versions checking pydantic-core cp313 wheels and can take minutes (or
     time out). Fix: install the three runtime deps explicitly first (step 3),
     so the editable install finds them already satisfied and skips resolution.

5. **GUI**: `cd gui && install_cn.bat` (needs node on PATH; in the same
   session that just installed node, `set PATH=%USERPROFILE%\nodejs;%PATH%`
   first).

6. **Verify**: `cd backend && .venv\Scripts\python -m pytest tests -q`
   (18 passed), `cd gui && npm run build && npx tsc --noEmit`,
   `node cdp_boot_test.cjs`. Then `start_gui.bat` from the repo root.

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
