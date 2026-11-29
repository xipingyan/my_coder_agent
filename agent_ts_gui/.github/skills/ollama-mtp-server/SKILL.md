---
name: ollama-mtp-server
description: Use for anything related to the local Ollama/llama-server deployment in server/ (MTP speculative decoding, fixed num_ctx such as 100k, mmproj/VLM vision layer, offline manifest/blob surgery, patched Ollama). Proven recipe and pitfalls from the agent_ts_gui server (manage_ollma_mtp.sh, 3090 24GB, Swift-Qwen3.8-27B Q4_K_M).
---

# Ollama Server 部署（MTP / 固定 num_ctx / mmproj）

本 skill 覆盖 `server/` 目录下 Ollama server 的所有部署经验：MTP 投机解码、固定 num_ctx、
mmproj（VLM 视觉层）、离线修改 manifest/blob。以后 Ollama server 相关经验都追加到这里。

## 背景事实（本仓库 server/ 目录）

- 启动脚本：`server/manage_ollma_mtp.sh`（start/stop/restart/status/log [gpu_id]）
- 自包含模型库：`server/ollama_models/`（manifests + blobs），`OLLAMA_MODELS` 指向它
- 模型：`smtek/Swift-Qwen3.8-27B:map-k4v`（Q4_K_M，18 GB，qwen35 架构，带 MTP 层 `blk.64.nextn.*`）
- 补丁版 Ollama 0.33.0-rc2（stock Ollama 不转发 `draft_*` 参数，MTP 不生效）
- 3090 24 GB 显存预算（100k ctx + q8_0 KV + MTP + mmproj）：
  模型 16184 + KV 3998 + MTP draft ctx 400 + 计算 580 + mmproj ~630 ≈ 21.8 GB，余量 ~480 MiB（紧但可跑）

## 核心规则：num_ctx 必须显式固定，绝不用 Ollama 默认值

Ollama 0.32+ 有 "vram-based default context"：按显存自动选（3090 上 = 32768），日志里可见
`vram-based default context ... default_num_ctx=32768`。若客户端不传 num_ctx，llama-server 就按这个默认值启动，**你以为的 100k 根本没生效**。

必须同时满足两处一致（不一致会触发模型重新加载，浪费 60s+）：

1. **模型 params 里写死**（Modelfile / params blob）：`num_ctx 102400`
2. **启动脚本预热请求带 options**（`manage_ollma_mtp.sh` 的 `warmup_model`）：
   ```json
   {"model": "...", "prompt": "warmup", "keep_alive": -1, "options": {"num_ctx": 102400}}
   ```
3. 脚本里 `NUM_CTX="102400"` 是单一事实来源；改上下文长度只改这一处，然后重建模型 params（见下）并重启。

**任何修改模型 tag 的操作（加 layer、重建 params、ollama create）后，都必须复核 num_ctx 没被冲掉**——
重建 tag 是 num_ctx 回落到默认值的最常见途径。

验证生效：`ollama_server_mtp.log` 中 llama-server 启动命令行含 `-c 102400`，且
`llama_context: n_ctx = 102400`、`llama_kv_cache: size = ... (102400 cells ...)`。

## MTP 生效的判定

MTP 配置存在**模型 params**里（不是环境变量、不是启动参数）：

```json
{"draft_spec_type": "draft-mtp,ngram-map-k4v",
 "draft_num_predict": 3,
 "draft_ngram_map_k4v_size_m": 48,
 "draft_ngram_map_k4v_size_n": 12,
 "draft_ngram_map_k4v_min_hits": 1, ...}
```

- 生效：启动命令行出现 `--spec-type draft-mtp --spec-draft-n-max 3`；日志有
  `adding speculative implementation 'draft-mtp'`；`slot print_timing` 出现
  `draft acceptance = 0.8x, mean len = 3.x`；速度从 37 t/s 提升到 ~62 t/s（+66%）
- **未生效的典型日志**：
  ```
  spec common_specu: no implementations specified for speculative decoding
  ```
  且加载时 `model has unused tensor blk.64.nextn.* -- ignoring`（MTP 层被丢弃）。
- 脚本自带检查：`./manage_ollma_mtp.sh status` 里的 `show_mtp_state`（grep 日志中的 draft-mtp/spec 参数）。
- 已知限制：当前补丁版 Ollama 只转发 `draft-mtp` 部分，`ngram-map-k4v` 参数会被丢弃
  （日志有 `invalid option provided: draft_ngram_map_k4v_*` 警告，无害），实际是纯 MTP 投机解码。

## mmproj / VLM 视觉层

- vision projector 是独立 blob（本仓库 `sha256-2e968a6a...`，629 MB，CLIP 编码器），
  以 vision layer 挂在 manifest 上；**没有这个 layer 的 tag 不能处理图片**。
- **mediaType 必须是 `application/vnd.ollama.image.projector`**（Ollama 0.33.0-rc2 二进制只认
  `image.projector`，不认 `image.vision`）。写成 `image.vision` 时 Ollama 静默跳过该 layer，
  llama-server 命令行没有 `--mmproj`，图片请求返回 500
  `image input is not supported - hint: ... provide the mmproj`，日志无任何报错——
  2026-11-29 实测踩坑，已把两个 tag 的 manifest 改成 `image.projector` 后正常。
- 启用方法（离线，不下载）：把 vision layer 条目（`{"mediaType":"application/vnd.ollama.image.projector","digest":"sha256:...","size":<字节数>}`）
  追加到目标 tag manifest 的 `layers` 数组。追加前确认：
  1. blob 本地存在且 `sha256sum` 与 digest 一致；
  2. vision 层与当前 model 权重兼容（看 `latest` manifest 的 `"from"` 字段和 model blob 大小是否一致）；
  3. 追加后 params 层（含 num_ctx）原样保留；
  4. mediaType 写 `application/vnd.ollama.image.projector`（不是 `image.vision`）。
- 显存影响：mmproj 常驻 ~630 MiB，与 ctx 无关；图片 token 正常占用 KV cells。
  加载时 llama-server 的 fit 步骤会自动核算显存，放不下会主动降级（减 ctx/减层）而不是 crash——
  **重启后必须看 fit 日志**：`will leave N >= 1024 MiB ... no changes needed` 才说明 ctx 没被压缩。

## 故障修复：params blob 丢了 draft_* 配置（2026-11 事故）

**症状**：服务正常、请求 200，但速度掉回无 MTP 水平；日志有 "no implementations specified"。

**根因**：模型 tag 被重新 `ollama create` 过，新 Modelfile 没带 `draft_*` 参数，params blob 被换掉。
仓库里的 `ollama_models/Modelfile` 是 `ollama show` 的快照，**和实际 blob 可能不一致，以 blob 为准**。

**离线修复法（不重启正在跑的 server，不重新下载）**：

1. 找到正确参数的参照 blob（如 `latest` tag 的 params blob），读出全部 `draft_*` 参数。
2. 生成新 params JSON = 参照参数 + **本 tag 的 num_ctx（如 102400，不要照抄参照的 143360）**，
   末尾带换行符（`\n`），与 ollama 生成的格式一致。
3. `sha256sum` 得到新 digest，保存为 `blobs/sha256-<digest>`。
4. 编辑 `manifests/registry.ollama.ai/<ns>/<model>/<tag>`：把 params layer 的 `digest` 和 `size` 改成新值（size = 文件字节数，含换行）。
5. 备份原 manifest 到 /tmp；旧 params blob 保留不删。
6. 让用户重启脚本；验证：启动命令行有 `-c 102400` 和 `--spec-type` 参数，`status` 显示 MTP 生效。

**在线修复法**（server 空闲时）：写 Modelfile（`FROM <model>:<tag>` + 全部 PARAMETER，含 draft_* 和 num_ctx），
`OLLAMA_MODELS=<dir> ollama create <model>:<tag> -f Modelfile`，layer 自动复用 blob。

## 检查清单（改完部署后逐项确认）

- [ ] 日志 llama-server 命令行：`-c 102400`（或目标值），`--cache-type-k q8_0 --cache-type-v q8_0 --flash-attn on`
- [ ] MTP：`--spec-type draft-mtp` 在命令行；日志有 `adding speculative implementation`
- [ ] 日志无 "no implementations specified for speculative decoding"
- [ ] fit 步骤：`no changes needed`（ctx 未被显存压缩）
- [ ] `status` 的 show_mtp_state 显示 draft-mtp
- [ ] 生成速度相对无 MTP 基线（3090 上约 37 t/s）有明显提升（MTP 后 ~62 t/s）
- [ ] 客户端请求的 num_ctx 与预热一致（否则模型重载）

## 坑

- **3090 上 num_ctx 上限约 100k**：模型自带 143360 会 OOM crash，任何"恢复模型默认值"的操作都要把 num_ctx 改回 102400。
- Ollama 按显存自动选默认 ctx（`vram-based default context`），不显式传 num_ctx 就永远拿不到 100k。
- **改 manifest（换 params、加 vision layer）后 num_ctx 可能被冲掉**：改完必须复核 params 层 digest 指向的 blob 里 num_ctx 仍是目标值。
- `OLLAMA_KEEP_ALIVE=-1` 让模型常驻显存，重启脚本后 60s+ 的加载只发生一次。
- 补丁版 Ollama 通过 `OLLAMA_BIN` 指定；换回 stock ollama 后 MTP 静默失效（不报错）。
- `OLLAMA_VULKAN=false` 必须保留，否则 Vulkan 后端无视 CUDA_VISIBLE_DEVICES 可能选到 V100。
- manifest 编辑保持紧凑 JSON（`separators=(',',':')`），size 字段 = blob 实际字节数（含末尾换行）。
