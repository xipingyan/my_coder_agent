// Verify the history fields in Settings > Model use the custom combobox
// (input + ▾ + floating list), NOT a native datalist: a datalist popup only
// shows options containing the current input text, so with a full URL already
// in the box the dropdown showed just that one entry. The combobox arrow must
// list ALL history, typing must filter it, and picking must fill the input.
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = process.env.TEST_ROOT || path.resolve(__dirname, "..");

// isolated HOME so ~/.coder_agent/config_settings_remote_server.json is seeded
// and read without touching the developer's file
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cdp-combo-"));
const settingsFile = path.join(fakeHome, ".coder_agent", "config_settings_remote_server.json");
fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
fs.writeFileSync(settingsFile, JSON.stringify({
  base_url_history: ["http://hist-b:11434/v1", "http://hist-a:8000/v1"],
}));

const app = spawnApp({ root: ROOT, env: { HOME: fakeHome, USERPROFILE: fakeHome } });

let failed = false;
function check(label, ok) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed = true;
}

(async () => {
  const url = await getWsUrl(app.port);
  if (!url) throw new Error("no devtools url");
  const cdp = connectCdp(url);
  await cdp.opened;
  const evalJs = cdp.evalJs;

  // wait for the project to open
  for (let i = 0; i < 150; i++) {
    const lbl = await evalJs("document.getElementById('titlebar-name') && document.getElementById('titlebar-name').textContent");
    if (lbl && lbl.includes("Coder Agent:")) break;
    await wait(200);
  }

  // open settings (Model tab is the default)
  await evalJs("document.getElementById('settings-btn').click()");
  for (let i = 0; i < 50; i++) {
    if (await evalJs("!!document.querySelector('#modal .settings')")) break;
    await wait(100);
  }

  const baseSel = '#modal input[data-s="server"][data-k="base_url"]';
  const md = (s) => evalJs(`(() => { ${s} })()`);

  try {
    // 1) structure: input wrapped in .combo with a ▾ button, no datalist left
    const st = JSON.parse(await md(`return JSON.stringify({
      inCombo: !!document.querySelector('${baseSel}') && !!document.querySelector('${baseSel}').closest('.combo'),
      btn: !!document.querySelector('${baseSel}') && !!document.querySelector('${baseSel}').closest('.combo').querySelector('.combo-btn'),
      listAttr: document.querySelector('${baseSel}') ? document.querySelector('${baseSel}').getAttribute('list') : 'NOINPUT',
      // the connection tab still uses its own host-dl datalist (not in scope)
      datalists: document.querySelectorAll('.page[data-p="model"] datalist').length,
    })`));
    check("base_url wrapped in .combo with .combo-btn", st.inCombo && st.btn);
    check("no datalist attribute / element left on the model page", st.listAttr === null && st.datalists === 0);

    // 2) the arrow lists ALL history (current value pinned first), even though
    //    the input already holds a full URL - the exact bug datalist had
    await md(`document.querySelector('${baseSel}').closest('.combo').querySelector('.combo-btn')
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))`);
    await wait(200);
    let items = JSON.parse(await md(`return JSON.stringify([...document.querySelectorAll('.combo-list .combo-item')].map(d => d.textContent))`));
    check("arrow opens the list with ALL history (current pinned first)",
      items.length === 3 && items[0].startsWith("http://") &&
      items.includes("http://hist-b:11434/v1") && items.includes("http://hist-a:8000/v1"));

    // 3) typing filters the open list (case-insensitive substring). The value
    //    typed is itself pinned first (current value is always offered), so
    //    hist-a matches twice, hist-b disappears.
    await md(`(() => {
      const i = document.querySelector('${baseSel}');
      i.value = "HIST-A";
      i.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await wait(200);
    items = JSON.parse(await md(`return JSON.stringify([...document.querySelectorAll('.combo-list .combo-item')].map(d => d.textContent))`));
    check("typing filters the list",
      items.length === 2 && items[0] === "HIST-A" && items[1] === "http://hist-a:8000/v1");

    // 4) picking an item fills the input, fires change, closes the list
    await md(`(() => {
      const it = [...document.querySelectorAll('.combo-list .combo-item')].find(d => d.textContent === "http://hist-a:8000/v1");
      it.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    })()`);
    await wait(200);
    const after = JSON.parse(await md(`return JSON.stringify({
      val: document.querySelector('${baseSel}').value,
      open: !!document.querySelector('.combo-list'),
    })`));
    check("picking fills the input and closes the list",
      after.val === "http://hist-a:8000/v1" && !after.open);

    // 5) clicking outside closes the list
    await md(`document.querySelector('${baseSel}').closest('.combo').querySelector('.combo-btn')
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))`);
    await wait(150);
    await md(`document.querySelector('#modal .head').dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))`);
    await wait(150);
    check("outside click closes the list",
      !(await evalJs("!!document.querySelector('.combo-list')")));

    // 6) model + api_key fields are comboboxes too
    const others = JSON.parse(await md(`return JSON.stringify({
      model: !!document.querySelector('#modal .combo input[data-k="model"]'),
      apiKey: !!document.querySelector('#modal .combo input[data-k="api_key"]'),
    })`));
    check("model and api_key are comboboxes", others.model && others.apiKey);
  } finally {
    await evalJs("document.querySelector('#modal .no') && document.querySelector('#modal .no').click()");
    cdp.close();
    await killApp(app);
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  }
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
