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
    if (await get("!!document.querySelector('#input-tabs .tab[data-inputtab=\"terminal\"]')")) break;
    await wait(200);
  }
  await wait(800);

  // Click Terminal tab
  await get("document.querySelector('#input-tabs .tab[data-inputtab=\"terminal\"]').click()");

  // Wait for shells & first terminal tab to appear
  let shells = [];
  for (let i = 0; i < 50; i++) {
    shells = await get("Array.from(document.querySelectorAll('#term-shell-select option')).map(o => o.value)");
    const tabs = await get("document.querySelectorAll('#term-tabs .term-tab').length");
    if (shells.length > 0 && tabs > 0) break;
    await wait(200);
  }
  console.log("available shells:", shells);
  if (!shells.length) throw new Error("no shells populated");

  const termVisible = await get("!document.getElementById('term-pane').classList.contains('hidden')");
  const xtermRendered = await get("!!document.querySelector('#term-container .xterm-screen')");
  if (!termVisible || !xtermRendered) throw new Error(`termVisible=${termVisible} xtermRendered=${xtermRendered}`);

  // Send a command via xterm textarea / CDP Input.insertText + Enter
  await get("document.querySelector('#term-container textarea.xterm-helper-textarea').focus()");
  await new Promise((res) => {
    const mid = ++id;
    const handler = (buf) => { const m = JSON.parse(buf); if (m.id === mid) { ws.off("message", handler); res(m); } };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id: mid, method: "Input.insertText", params: { text: "echo CDP_TERM_OK\r" }, sessionId }));
  });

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
