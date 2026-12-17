---
name: agent_img_support
description: Use when adding or modifying image (vision) attachment support in the agent_ts_gui Electron GUI - the Image button, paste/drag-drop, read-image IPC (data URL), OpenAI vision content parts, turn persistence and re-rendering of attached images in chat. Proven recipe from the agent_ts_gui project.
triggers: image|attach|vision|screenshot|paste image|drag drop image|data_url|image_url|attach-img
---
# GUI image attachment (vision input): design, wire up, test

Working reference: `agent_ts_gui` —
`gui/src/main/index.ts` (`pick-images` / `read-image` IPC), `gui/src/preload/index.ts`,
`gui/src/renderer/app.ts` (chip UI + send), `gui/src/renderer/index.html` (`#img-attach`,
`#attach-img-btn`), `backend/coder_agent/engine.py` (`submit(images=...)`),
`backend/coder_agent/session/session.py` (`new_turn(content=...)`),
`gui/cdp_image_test.cjs` (CDP smoke test).
Every pitfall below was actually hit.

## 1. Data flow (the shape that works)

```
renderer S.images: {name, dataUrl}[]
  -> submit IPC {prompt, task_type, images: [{name, data_url}]}
  -> engine.submit(images=...) builds OpenAI content-part list:
       [{"type":"text","text":prompt}, {"type":"image_url","image_url":{"url":"data:..."}}, ...]
  -> session.new_turn(prompt, task_type, content)  # user message stores the FULL part list
  -> turn_started event carries images: [names only]  (NOT the data URLs)
  -> renderer re-fetches data URLs from session_detail for display
```

Key decisions:
- **Images travel as data URLs** (`data:image/png;base64,...`), never as file paths —
  the backend may run on a remote server where the GUI's paths don't exist.
- **The prompt text stays unchanged** in the event stream; images ride along as content
  parts. This keeps history/rewind/resend logic intact (rewind just replays the stored
  turn, which already contains the image parts).
- **`turn_started` carries only image *names***. Data URLs are large; don't duplicate
  them through the event bus. The renderer fetches them from the saved turn.

## 2. Main process (Electron) — two IPC handlers

```ts
ipcMain.handle("pick-images", async () => {
  const r = await dialog.showOpenDialog(window, {
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "Images", extensions: ["png","jpg","jpeg","webp","gif","bmp"] }],
  });
  return r.canceled ? [] : r.filePaths;
});

const IMG_MIME: Record<string,string> = { ".png":"image/png", ".jpg":"image/jpeg",
  ".jpeg":"image/jpeg", ".webp":"image/webp", ".gif":"image/gif", ".bmp":"image/bmp" };

ipcMain.handle("read-image", (_e, p: string) => {
  try {
    const ext = path.extname(p).toLowerCase();
    const mime = IMG_MIME[ext];
    if (!mime) return { error: `not a supported image (${ext})` };
    const buf = fs.readFileSync(p);
    if (buf.length > 20*1024*1024) return { error: "image too large (max 20 MB)" };
    return { dataUrl: `data:${mime};base64,${buf.toString("base64")}`, name: path.basename(p) };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
});
```

Pitfalls:
- **Cap file size in the main process** (20 MB here) — a huge screenshot would otherwise
  bloat the IPC payload and the model context. The renderer duplicates the cap for the
  paste path (which bypasses read-image); keep the two constants in sync.
- **Return `{error}` instead of throwing** — the renderer shows it as a chat warning and
  continues with the other files.
- MIME from extension, not `fs.stat`/magic bytes; unsupported extension → explicit error.
- Expose both in `preload/index.ts` with typed signatures; no `any`.

## 3. Renderer — three attach paths, one state

State: `S.images: {name, dataUrl}[]`. All paths funnel into `addImage(name, dataUrl)`
which pushes + re-renders the chip bar (`#img-attach`, hidden when empty).

1. **🖼 Image button** (`#attach-img-btn`, next to the File button): `pickImages()` →
   `readImage(p)` per file → `addImage`. Focus the input afterwards.
2. **Paste**: `inputEl.addEventListener("paste", ...)` — filter
   `clipboardData.items` by `type.startsWith("image/")`, `getAsFile()`, check size,
   `FileReader.readAsDataURL`. Default file name: `pasted-${Date.now()}.png`.
   Must `e.preventDefault()` when an image is found, else the raw blob leaks into the textarea.
3. **Drag & drop**: `drop` event — in Electron, files arrive as paths
   (`(f: any) => f.path`). Match `IMG_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i` → image
   attach via `readImage`; anything else falls through to the existing text-file
   `<file>` insertion. Need `dragover` + `preventDefault` + `dropEffect="copy"` for
   drops to be allowed.

Chip UI: thumbnail (32px, `object-fit:cover`) + truncated name + `✕` remove button.
Keep it small — the chip bar sits above the prompt and must not steal vertical space.

## 4. Sending

```ts
const images = S.images.length
  ? S.images.map((im) => ({ name: im.name, data_url: im.dataUrl })) : undefined;
S.images = []; renderImgChips();
call("submit", { prompt, task_type: taskType, images }).then(afterSubmit);
```

- Clear the state **before** the IPC so a failed submit doesn't silently re-send stale
  images on the next prompt (trade-off: a rejected submit loses the attachments; surface
  the error loudly).
- **Plan mode has no vision**: if `S.mode === 1`, strip the images with a visible
  `chat.line(..., "c-warn")` warning — silent dropping confuses users.

## 5. Backend

`engine.submit(prompt, task_type, images=None)`:
```python
content = None
if images:
    content = [{"type": "text", "text": prompt}] + [
        {"type": "image_url", "image_url": {"url": im["data_url"]}}
        for im in images if im.get("data_url")]
turn = self.session.new_turn(prompt, tt.name, content)
self.bus.emit("turn_started", ..., images=[im.get("name","") for im in images] if images else [])
```
- `session.new_turn(prompt, task_type, content)`: user message stores `content` (the
  full part list) when given, else the plain prompt string. `build_messages()` then
  replays it verbatim, so **multi-turn history keeps the images for free**.
- Server bridge: `images = p.get("images") or None` → `e.submit(prompt, task_type, images)`.
  `or None` matters: an empty list must become `None` so non-vision turns stay plain strings.
- Works with any OpenAI-compatible provider that accepts `image_url` parts (Ollama
  included — see the `ollama-mtp-server` skill for the vision/mmproj side; a model
  without a vision layer will 500 on image input, and the GUI just shows the error line).

## 6. Displaying attached images in the chat

On `turn_started`, `d.images` is names only. To show the actual pictures:
```ts
async function renderTurnImages() {
  const r = await call("session_detail");
  const turns = r?.turns ?? [];
  const last = turns[turns.length - 1];
  const content = last?.messages?.[0]?.content;
  if (!Array.isArray(content)) return;
  const urls = content.filter((p) => p?.type === "image_url")
                      .map((p) => p.image_url?.url).filter(Boolean);
  for (const url of urls) { /* <img> max-width:240px;max-height:160px into #chat */ }
}
```
- The turn is saved **before** `turn_started` is emitted, so `session_detail` already
  has the data URLs by the time the event arrives.
- Constrain size (240x160, border-radius) — a full-res screenshot must not blow up the
  chat column.
- On session reload / turn switch you can re-run the same fetch per turn id if needed;
  the data URLs live in the persisted session JSON.

## 7. Testing (CDP smoke test, no real model needed)

Reference: `gui/cdp_image_test.cjs` (pattern from `cdp_test_lib.cjs`). Checks:
1. `#attach-img-btn` exists in the DOM.
2. `window.api.readImage(path)` round-trips a 1x1 PNG → `data:image/png;base64,...` + name.
3. `readImage` on a non-image path returns `{error}`.
4. Dispatch a synthetic `ClipboardEvent("paste")` with a `File` in a `DataTransfer` on
   `#input` → one `.img-chip` appears with the right filename.
5. Clicking the chip's `.rm` clears the bar.

Tiny 1x1 red PNG as base64 (no test fixture files needed):
`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==`

Run: `node gui/cdp_image_test.cjs` (spawns the app with a temp project root).

## 8. Pitfall list (all hit in this project)

- Forgot `e.preventDefault()` on paste → blob URL text lands in the textarea.
- Renderer size cap out of sync with main-process cap → paste path accepts what
  read-image rejects (or vice versa). Keep one constant value, comment the link.
- Emitted data URLs in `turn_started` → event bus / log bloat; names only there.
- `images: []` passed through the server bridge instead of `None` → plain turns got a
  content-part list and broke providers that expect a string.
- Plan mode silently kept images → user thought they were seen; warn + strip.
- Drag & drop: without `dragover` preventDefault the `drop` event never fires in Chromium.
- Unconstrained `<img>` in chat → one screenshot fills the whole window.
