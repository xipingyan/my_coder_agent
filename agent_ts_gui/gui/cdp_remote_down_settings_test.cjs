// Remote-down -> settings (fields must render from built-in defaults) ->
// switch to local (Apply) -> reopen settings -> Save must succeed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("/mnt/data_nvme1n1p1/xiping_workpath/my_coder_agent/agent_ts_gui/gui/cdp_test_lib.cjs");

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cdp-ud-"));
fs.writeFileSync(path.join(userDataDir, "connection.json"),
  JSON.stringify({ mode: "remote", host: "127.0.0.1", port: 1, token: "" }, null, 2));

const app = spawnApp({ userDataDir });
let cdp;
(async () => {
  const url = await getWsUrl(app.port);
  cdp = connectCdp(url);
  await cdp.opened;

  // wait for the remote-down banner
  const deadline = Date.now() + 30000;
  let bannerText = "";
  while (Date.now() < deadline) {
    bannerText = await cdp.evalJs(`(() => { const b = document.getElementById('backend-banner'); return b ? b.textContent : ''; })()`);
    if (bannerText) break;
    await wait(100);
  }
  assert.ok(bannerText.includes("Cannot connect to remote server"), `banner: "${bannerText}"`);

  // 1) settings opens quickly with FULL fields (from built-in defaults)
  await cdp.evalJs(`document.getElementById('settings-btn').click();`);
  const dl1 = Date.now() + 5000;
  let fields = false;
  while (Date.now() < dl1) {
    fields = await cdp.evalJs(`!!document.querySelector('#modal input[data-s="server"][data-k="base_url"]')`);
    if (fields) break;
    await wait(50);
  }
  assert.ok(fields, "Model page fields did not render from defaults");
  const modelVal = await cdp.evalJs(`document.querySelector('#modal input[data-s="server"][data-k="model"]').value`);
  assert.ok(modelVal.length > 0, "model field should have a default value");

  // 2) switch to local and Apply
  await cdp.evalJs(`document.querySelector('#modal .settings .tabs button[data-p="connection"]').click();`);
  await wait(200);
  await cdp.evalJs(`(() => {
    document.querySelector('#modal .c-mode').value = 'local';
    document.querySelector('#modal .c-host').value = '127.0.0.1';
    document.querySelector('#modal .c-apply').click();
  })()`);
  const dl2 = Date.now() + 30000;
  let applied = false;
  while (Date.now() < dl2) {
    const st = await cdp.evalJs(`(() => {
      const btn = document.querySelector('#modal .c-apply');
      const m = document.querySelector('#modal .page[data-p="connection"] .msg');
      return JSON.stringify({ disabled: btn ? btn.disabled : null, msg: m ? m.textContent : '' });
    })()`);
    if (st.includes('"disabled":false') && st.includes("Connected")) { applied = true; break; }
    await wait(200);
  }
  assert.ok(applied, `Apply & reconnect did not succeed: ${app.getLog().split("\n").slice(-10).join(" | ")}`);

  // dialog closes after apply; wait for it
  const dl3 = Date.now() + 5000;
  while (Date.now() < dl3) {
    if (await cdp.evalJs(`!document.getElementById('modal-backdrop').classList.contains('show')`)) break;
    await wait(100);
  }

  // 3) reopen settings and click Save - it must succeed (dialog closes)
  await cdp.evalJs(`document.getElementById('settings-btn').click();`);
  const dl4 = Date.now() + 10000;
  let opened2 = false;
  while (Date.now() < dl4) {
    opened2 = await cdp.evalJs(`!!document.querySelector('#modal input[data-s="server"][data-k="base_url"]')`);
    if (opened2) break;
    await wait(100);
  }
  assert.ok(opened2, "Settings did not reopen");
  await cdp.evalJs(`document.querySelector('#modal .yes').click();`);
  const dl5 = Date.now() + 15000;
  let saved = false;
  while (Date.now() < dl5) {
    const st = await cdp.evalJs(`(() => {
      const backdrop = document.getElementById('modal-backdrop');
      const m = document.querySelector('#modal .page[data-p="model"] .msg');
      return JSON.stringify({ shown: backdrop.classList.contains('show'), msg: m ? m.textContent : '' });
    })()`);
    if (!st.includes('"shown":true')) { saved = true; break; }
    if (st.includes('"msg":"')) { console.error("save error msg:", st); }
    await wait(200);
  }
  assert.ok(saved, `Save did not complete: ${app.getLog().split("\n").slice(-15).join(" | ")}`);

  console.log("PASS: remote-down settings -> switch local -> Save works");
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  if (cdp) cdp.close();
  await killApp(app);
  process.exit(process.exitCode || 0);
});
