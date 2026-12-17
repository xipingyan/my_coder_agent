// Smoke test: Settings > Remote server host history.
// - the host field offers a datalist of previously used hosts
// - picking a host fills the matching port
// - everything is persisted in <HOME>/.coder_agent/config_settings_remote_server.json
//   (HOME is faked per test run, so the developer's real file is untouched)
// - the file must never contain tokens
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = process.env.TEST_ROOT || path.resolve(__dirname, "..");

// isolated HOME so ~/.coder_agent/... does not touch the developer's settings
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cdp-guiset-"));
const settingsFile = path.join(fakeHome, ".coder_agent", "config_settings_remote_server.json");
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch { return null; }
}

const app = spawnApp({
  root: ROOT,
  onLog: (d) => process.stdout.write(`[app] ${d}`),
  env: { HOME: fakeHome, USERPROFILE: fakeHome },
});
const appLog = () => app.getLog();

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

  // wait for the project to open (Settings needs S.config)
  for (let i = 0; i < 150; i++) {
    const lbl = await evalJs("document.getElementById('titlebar-name') && document.getElementById('titlebar-name').textContent");
    if (lbl && lbl.includes("Coder Agent:")) break;
    await wait(200);
  }

  // open the connection tab
  const openConnTab = async () => {
    await evalJs("document.getElementById('settings-btn').click()");
    await wait(600);
    await evalJs("[...document.querySelectorAll('#modal .tabs button')].find(b => b.dataset.p === 'connection').click()");
    await wait(600);
  };
  const closeDialog = async () => {
    await evalJs("document.querySelector('#modal .no').click()");
    await wait(400);
  };
  const datalistOpts = () => evalJs(`JSON.stringify([...document.querySelectorAll('#host-dl option')].map(o => ({ v: o.value, p: o.dataset.port })))`);

  try {
    // 1) empty history: the datalist pins the current host:port (local: 127.0.0.1)
    await openConnTab();
    let opts = JSON.parse(await datalistOpts());
    check("empty history: current host pinned in datalist",
      opts.length === 1 && opts[0].v === "127.0.0.1");

    // 2) pre-seed the history file (as a previous run would have), reload so
    //    the renderer reads it fresh, reopen: the recorded hosts appear,
    //    newest first
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({
      host_history: [
        { host: "10.0.0.2", port: 9002 },
        { host: "10.0.0.1", port: 9001 },
      ],
    }));
    await closeDialog();
    await cdp.send("Page.reload");
    for (let i = 0; i < 100; i++) {
      if (await evalJs("!!document.getElementById('toolbar')")) break;
      await wait(200);
    }
    for (let i = 0; i < 150; i++) {
      const lbl = await evalJs("document.getElementById('titlebar-name') && document.getElementById('titlebar-name').textContent");
      if (lbl && lbl.includes("Coder Agent:")) break;
      await wait(200);
    }
    await openConnTab();
    opts = JSON.parse(await datalistOpts());
    // the current host (127.0.0.1, not in the seeded history) is pinned first
    check("history appears in the datalist, newest first",
      opts.length === 3 && opts[0].v === "127.0.0.1"
      && opts[1].v === "10.0.0.2" && opts[1].p === "9002"
      && opts[2].v === "10.0.0.1" && opts[2].p === "9001");

    // 3) picking a host fills the matching port
    const portAfterPick = await evalJs(`(() => {
      const h = document.querySelector('#modal .c-host');
      h.value = "10.0.0.1";
      h.dispatchEvent(new Event("change"));
      return document.querySelector('#modal .c-port').value;
    })()`);
    check("picking a host fills the matching port", portAfterPick === "9001");

    // 4) theme is persisted to the settings file, not localStorage
    const theme = await evalJs(`(() => {
      [...document.querySelectorAll('#modal .tabs button')].find(b => b.dataset.p === 'appearance').click();
      const s = document.querySelector('#modal .theme-sel');
      s.value = "dark";
      s.dispatchEvent(new Event("change"));
      return s.value;
    })()`);
    await closeDialog();
    await wait(400);
    const s = readSettings();
    check("theme saved to the settings file", theme === "dark" && s && s.theme === "dark");
    check("settings file has no token", JSON.stringify(s).indexOf("token") === -1);
    check("host history survived the theme write", s && s.host_history && s.host_history[0].host === "10.0.0.2");
  } finally {
    cdp.close();
    await killApp(app);
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  }
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
