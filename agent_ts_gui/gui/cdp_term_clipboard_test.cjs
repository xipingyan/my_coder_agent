// CDP end-to-end test: terminal text selection -> copy to clipboard,
// right-click context menu, and paste back into the terminal.
//
// Flow:
//   1. open the Terminal tab, run `echo CDP_CLIP_OK`
//   2. selectAll() in xterm -> selection text available, Copy button removed
//   3. right-click context menu shows Copy/Paste/Select All; Copy works and
//      reaches the native clipboard (via preload bridge) with a "Copied" flash
//   5. write a marker to the clipboard, dispatch a paste event on xterm's
//      helper textarea with EMPTY clipboardData (simulates a blocked web
//      clipboard) -> the fallback path reads the native clipboard and the
//      marker appears in the terminal output
const { spawnApp, killApp, getWsUrl, wait } = require("./cdp_test_lib.cjs");
const WebSocket = require("ws");

const app = spawnApp({});

(async () => {
  let url = null;
  for (let i = 0; i < 50; i++) { url = await getWsUrl(app.port, "/json/version"); if (url) break; await wait(200); }
  if (!url) throw new Error("no devtools url");

  const ws = new WebSocket(url, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  ws.on("message", (buf) => {
    const msg = JSON.parse(buf);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  const send = (method, params = {}, sessionId) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  await new Promise((r) => ws.on("open", r));

  let pageId = null;
  for (let i = 0; i < 50 && !pageId; i++) {
    const { targetInfos } = (await send("Target.getTargets")).result;
    const t = targetInfos.find((t) => t.type === "page" && /index\.html/.test(t.url));
    if (t) pageId = t.targetId;
    else await wait(200);
  }
  if (!pageId) throw new Error("no page target");
  const attach = await send("Target.attachToTarget", { targetId: pageId, flatten: true });
  const sessionId = attach.result.sessionId;

  const evalIn = (expression) => new Promise((res) => {
    const mid = ++id;
    const handler = (buf) => {
      const msg = JSON.parse(buf);
      if (msg.id === mid) { ws.off("message", handler); res(msg); }
    };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id: mid, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true }, sessionId }));
  });
  const get = async (expr) => {
    const msg = await evalIn(expr);
    if (msg.result && msg.result.exceptionDetails) throw new Error("page: " + JSON.stringify(msg.result.exceptionDetails).slice(0, 300));
    return msg.result && msg.result.result && msg.result.result.value;
  };

  // Wait for backend connection & UI boot
  for (let i = 0; i < 60; i++) {
    if (await get("!!document.querySelector('#input-tabs .tab[data-inputtab=\"terminal\"]')")) break;
    await wait(200);
  }
  await wait(800);

  // Open the terminal
  await get("document.querySelector('#input-tabs .tab[data-inputtab=\"terminal\"]').click()");
  let tabs = 0;
  for (let i = 0; i < 50; i++) {
    tabs = await get("document.querySelectorAll('#term-tabs .term-tab').length");
    if (tabs > 0) break;
    await wait(200);
  }
  if (!tabs) throw new Error("no terminal tab appeared");

  // 1. run a command whose output we will copy
  await get("document.querySelector('#term-container textarea.xterm-helper-textarea').focus()");
  await new Promise((res) => {
    const mid = ++id;
    const handler = (buf) => { const m = JSON.parse(buf); if (m.id === mid) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id: mid, method: "Input.insertText", params: { text: "echo CDP_CLIP_OK\r" }, sessionId }));
  });
  // wait until the echo output actually lands in the xterm buffer (shell startup
  // can take longer than a fixed wait)
  for (let i = 0; i < 40; i++) {
    const buf = await get("(() => { const b = window.__activeTerm().buffer.active; const lines = []; for (let j = 0; j < b.length; j++) { const l = b.getLine(j); if (l) lines.push(l.translateToString(true)); } return lines.join('\\n'); })()");
    if (/CDP_CLIP_OK/.test(buf)) break;
    await wait(200);
  }

  // 2. select all -> selection text available; the old Copy button is gone
  await get("window.__activeTerm().selectAll()");
  await wait(200);
  if (await get("!!document.getElementById('term-copy-btn')")) throw new Error("term-copy-btn should have been removed");
  const selText = await get("window.__activeTerm().getSelection()");
  if (!/CDP_CLIP_OK/.test(selText)) throw new Error("selection does not contain the output: " + JSON.stringify(selText).slice(0, 200));

  // 3. right-click context menu
  await get(`(() => {
    const el = document.querySelector('#term-container .xterm-screen');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 40 }));
  })()`);
  await wait(200);
  const menu = await get(`(() => {
    const m = document.getElementById('term-ctxmenu');
    if (!m) return null;
    return Array.from(m.querySelectorAll('.ctx-item')).map(i => ({ label: i.textContent, disabled: i.classList.contains('disabled') }));
  })()`);
  if (!menu || menu.length !== 3) throw new Error("context menu missing or wrong: " + JSON.stringify(menu));
  const labels = menu.map((m) => m.label);
  if (!labels.includes("Copy") || !labels.includes("Paste") || !labels.includes("Select All"))
    throw new Error("context menu items wrong: " + JSON.stringify(labels));
  const copyItem = menu.find((m) => m.label === "Copy");
  if (copyItem.disabled) throw new Error("context-menu Copy should be enabled (selection active)");

  // clear clipboard, then copy via the context menu
  await get("window.api.clipboardWrite('')");
  await get(`Array.from(document.querySelectorAll('#term-ctxmenu .ctx-item')).find(i => i.textContent === 'Copy').click()`);
  await wait(300);
  const clip2 = await get("window.api.clipboardRead()");
  if (!/CDP_CLIP_OK/.test(clip2)) throw new Error("context-menu copy did not reach the clipboard");
  const menuGone = await get("!document.getElementById('term-ctxmenu')");
  if (!menuGone) throw new Error("context menu did not close after click");
  const flash = await get("(() => { const t = document.querySelector('#term-container .term-toast'); return t ? t.textContent : null; })()");
  if (!/Copied/.test(flash ?? "")) throw new Error("copy did not flash a 'Copied' toast, got: " + JSON.stringify(flash));
  console.log("  context menu copy OK");

  // 4. paste fallback: native clipboard has a marker, but the web paste event
  //    carries NO text (simulates a blocked navigator.clipboard)
  await get("window.api.clipboardWrite('CDP_PASTE_MARKER')");
  await get(`(() => {
    const ta = document.querySelector('#term-container textarea.xterm-helper-textarea');
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: new DataTransfer() });
    ta.dispatchEvent(ev);
  })()`);
  await wait(1200);
  const out2 = await get("(() => { const b = window.__activeTerm().buffer.active; const lines = []; for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) lines.push(l.translateToString(true)); } return lines.join('\\n'); })()");
  if (!/CDP_PASTE_MARKER/.test(out2)) throw new Error("paste fallback did not insert the marker into the terminal");
  console.log("  paste fallback (native clipboard) OK");

  // Ctrl+Insert and Ctrl+C with a selection copy; Ctrl+C without one must
  // still reach the shell as the interrupt character.
  await get("window.__activeTerm().selectAll(); window.api.clipboardWrite('')");
  await get(`document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', ctrlKey: true, bubbles: true, cancelable: true }))`);
  await wait(300);
  if (!/CDP_CLIP_OK/.test(await get("window.api.clipboardRead()"))) throw new Error("Ctrl+Insert did not copy selection");
  await get("window.api.clipboardWrite('')");
  await get(`document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }))`);
  await wait(300);
  const clipAfterCtrlC = await get("window.api.clipboardRead()");
  if (!/CDP_CLIP_OK/.test(clipAfterCtrlC)) {
    const sel = await get("window.__activeTerm().hasSelection()");
    throw new Error(`Ctrl+C did not copy selection (hasSelection=${sel})`);
  }
  await get("window.__activeTerm().clearSelection(); window.__termInputData = []; window.__activeTerm().onData(data => window.__termInputData.push(data));");
  await get(`document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true, bubbles: true, cancelable: true }))`);
  await wait(100);
  if (!(await get("window.__termInputData")).includes("\x03")) throw new Error("Ctrl+C without selection did not send interrupt");

  // Paste through xterm, including bracketed-paste framing and newline
  // normalization, rather than forwarding raw clipboard text to the PTY.
  await get("window.__activeTerm().write('\\x1b[?2004h'); window.api.clipboardWrite('FIRST\\nSECOND'); window.__termInputData = [];");
  await wait(100);
  await get(`document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', shiftKey: true, bubbles: true, cancelable: true }))`);
  await wait(300);
  const paste = (await get("window.__termInputData")).join("");
  if (paste !== "\x1b[200~FIRST\rSECOND\x1b[201~") throw new Error("Shift+Insert did not use bracketed paste: " + JSON.stringify(paste));
  // closing the last terminal: its element (and with it the contextmenu
  // listener) is gone -> right-clicking the container must do nothing, not throw
  await get("document.querySelector('#term-tabs .term-tab .close').click()");
  await wait(300);
  await get(`(() => {
    const el = document.getElementById('term-container');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 40 }));
  })()`);
  await wait(200);
  if (await get("!!document.getElementById('term-ctxmenu')")) throw new Error("context menu appeared after closing the last terminal");
  console.log("  keyboard shortcuts and bracketed paste OK");

  console.log("TERM CLIPBOARD TEST PASS");
  ws.close();
  await killApp(app);
  process.exit(0);
})().catch(async (err) => {
  console.error("TERM CLIPBOARD TEST FAIL:", err);
  await killApp(app);
  process.exit(1);
});
