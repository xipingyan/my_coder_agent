// CDP smoke test for the embedded Terminal tab in #input-zone.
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
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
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
    ws.send(JSON.stringify({ id: mid, method: "Runtime.evaluate", params: { expression, returnByValue: true }, sessionId }));
  });
  const get = async (expr) => {
    const msg = await evalIn(expr);
    if (msg.result && msg.result.exceptionDetails) throw new Error("page: " + JSON.stringify(msg.result.exceptionDetails).slice(0, 300));
    return msg.result && msg.result.result && msg.result.result.value;
  };

  // Wait for backend connection & UI boot
  for (let i = 0; i < 60; i++) {
    if (await get("!!document.getElementById('term-new-btn')")) break;
    await wait(200);
  }
  await wait(800);

  // The "+" button (rightmost in the input tab bar) is the only entry point:
  // there is no Terminal tab anymore, and no shell dropdown.
  const plusVisible = await get(`(() => {
    const el = document.getElementById('term-new-btn'), r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
  })()`);
  if (!plusVisible) throw new Error("+ button is not visible");
  if (await get("!!document.querySelector('#input-tabs .tab[data-inputtab=\"terminal\"]')")) throw new Error("Terminal tab still exists");
  if (await get("!!document.getElementById('term-shell-select')")) throw new Error("shell dropdown still exists");
  if (await get("!!document.getElementById('terminal-btn')")) throw new Error("toolbar still has a Terminal button");

  // A backend failure must be visible and retryable rather than a blank pane.
  await get(`window.__terminalEvents = []; window.api.onEvent(ev => { if (ev.event.startsWith('term_')) window.__terminalEvents.push(ev); });`);
  await get(`window.__sendHook = (method) => { if (method === 'term_shells') throw new Error('test terminal failure'); }`);
  await get(`document.getElementById('term-new-btn').click()`);
  let errorShown = false;
  for (let i = 0; i < 50; i++) {
    errorShown = await get("!document.getElementById('term-retry-btn').classList.contains('hidden') && document.getElementById('term-status').textContent.includes('test terminal failure')");
    if (errorShown) break;
    await wait(100);
  }
  if (!errorShown) throw new Error("terminal error and retry are not visible");
  await get("delete window.__sendHook; document.getElementById('term-retry-btn').click()");

  // Wait for shells & first terminal tab to appear
  let shells = [];
  for (let i = 0; i < 50; i++) {
    shells = await get("(window.__termShells ? window.__termShells() : []).map(s => s.id)");
    const tabs = await get("document.querySelectorAll('#term-tabs .term-tab').length");
    if (shells.length > 0 && tabs > 0) break;
    await wait(200);
  }
  console.log("available shells:", shells);
  if (!shells.length) throw new Error("no shells populated");

  const termVisible = await get("!document.getElementById('term-pane').classList.contains('hidden')");
  const xtermRendered = await get("!!document.querySelector('#term-container .xterm-screen')");
  if (!termVisible || !xtermRendered) throw new Error(`termVisible=${termVisible} xtermRendered=${xtermRendered}`);

  await get(`window.__terminalReplies = []; window.api.onReply(m => { if (m.error) window.__terminalReplies.push(m.error); });`);

  // Send a command and verify actual shell output, not merely xterm markup.
  await get("document.querySelector('#term-container textarea.xterm-helper-textarea').focus()");
  await new Promise((res) => {
    const mid = ++id;
    const handler = (buf) => { const m = JSON.parse(buf); if (m.id === mid) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id: mid, method: "Input.insertText", params: { text: "echo CDP_TERM_OK" }, sessionId }));
  });
  await new Promise((res) => {
    const mid = ++id;
    const handler = (buf) => { const m = JSON.parse(buf); if (m.id === mid) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id: mid, method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId }));
  });
  // Read the terminal BUFFER, not the DOM: xterm 6 renders with the canvas
  // renderer by default (no .xterm-rows element; the DOM renderer only
  // appears as a fallback), so a DOM-based assertion passes on some machines
  // and fails on others. The buffer API is renderer-agnostic and still
  // verifies actual shell output: the echoed command line + the output line.
  const bufferText = `(() => {
    const b = window.__activeTerm()?.buffer.active;
    if (!b) return "";
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) ?? "").join("\\n");
  })()`;
  let outputSeen = false;
  for (let i = 0; i < 75; i++) {
    outputSeen = await get(`(${bufferText}.match(/CDP_TERM_OK/g) || []).length >= 2`);
    if (outputSeen) break;
    await wait(200);
  }
  if (!outputSeen) {
    const output = await get("(() => { const b = window.__activeTerm()?.buffer.active; return b && Array.from({length: b.length}, (_, i) => b.getLine(i)?.translateToString(true)).join('\\n'); })()");
    const errors = await get("window.__terminalReplies");
    const events = await get("window.__terminalEvents");
    throw new Error(`shell command output not received; terminal=${JSON.stringify(output)}; errors=${JSON.stringify(errors)}; events=${JSON.stringify(events)}; app log=${app.getLog()}`);
  }

  // Switch back to Prompt tab and verify prompt-pane is visible
  await get("document.querySelector('#input-tabs .tab[data-inputtab=\"prompt\"]').click()");
  const promptVisible = await get("!document.getElementById('prompt-pane').classList.contains('hidden')");
  if (!promptVisible) throw new Error("prompt-pane did not become visible");

  console.log("TERMINAL TEST PASS");
  ws.close();
  await killApp(app);
  process.exit(0);
})().catch(async (err) => {
  console.error("TERMINAL TEST FAIL:", err);
  await killApp(app);
  process.exit(1);
});
