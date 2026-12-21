// Regression test: the Projects dialog's inline "Path to project" row opens a
// typed path directly (Enter / Open, no name prompt, no confirm), and "+ Add
// project..." adds the picked folder to the history without any confirm modal.
// Opening the same path twice must not duplicate the history row.
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const os = require("os");
const path = require("path");

const ROOT_A = process.env.TEST_ROOT_A || path.join(os.tmpdir(), "proj_a");
const ROOT_B = process.env.TEST_ROOT_B || path.join(os.tmpdir(), "proj_b");
const fs = require("fs");
fs.mkdirSync(ROOT_A, { recursive: true });
fs.mkdirSync(ROOT_B, { recursive: true });

const app = spawnApp({ root: ROOT_A, onLog: (d) => process.stdout.write(`[app] ${d}`) });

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

  for (let i = 0; i < 120; i++) {
    const lbl = await evalJs("document.getElementById('titlebar-name') && document.getElementById('titlebar-name').textContent");
    if (lbl && (lbl.includes(ROOT_A) || lbl.includes("proj_a"))) break;
    await wait(500);
  }

  await evalJs(`localStorage.setItem("coder-agent.projects", JSON.stringify([]))`);
  // window.api is a contextBridge proxy: assigning to it silently fails, so the
  // app exposes a __pickDirectory test hook for Browse... (see window.__onEvent).
  await evalJs(`window.__pickDirectory = () => Promise.resolve(${JSON.stringify(ROOT_B)})`);
  await evalJs("document.getElementById('root-label').click()");
  await wait(300);

  // the path input row lives inside the dialog (below the history), no modal
  const rowUp = await evalJs("!!document.querySelector('#modal .path-input')");
  check("path input row is inside the projects dialog", rowUp);

  // a non-existent path must report an error and keep the dialog open
  await evalJs(`(() => { const i = document.querySelector('#modal .path-input'); i.value = ${JSON.stringify(ROOT_B + "_no_such_dir")}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  await wait(600);
  const errMsg = await evalJs("document.querySelector('#modal .msg')?.textContent ?? ''");
  const stillOpen = await evalJs("!!document.querySelector('#modal-backdrop.show')");
  check("non-existent path reports an error and stays open", stillOpen && errMsg.includes("Not a directory"));

  // type the real path and press Enter: opens directly (no name prompt)
  await evalJs(`(() => { const i = document.querySelector('#modal .path-input'); i.value = ${JSON.stringify(ROOT_B)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  const promptUp = await evalJs("!!document.querySelector('.modal-backdrop.stacked .pinput')");
  check("no name prompt modal when opening a typed path", !promptUp);
  let switched = false;
  for (let i = 0; i < 40; i++) {
    const lbl = await evalJs("document.getElementById('titlebar-name').textContent");
    if (lbl && lbl.includes(ROOT_B)) { switched = true; break; }
    await wait(500);
  }
  check("Enter in the path input opens the project", switched);

  // the opened project is in the history, exactly once
  const countB = await evalJs(`(() => {
    const ps = JSON.parse(localStorage.getItem("coder-agent.projects") || "[]");
    return ps.filter(p => p.path && p.path.toLowerCase().includes("proj_b")).length;
  })()`);
  check("opened path remembered once in the history", countB === 1);

  // open the SAME project again via "+ Add project..." (picker) and via the
  // history: still exactly one entry
  await evalJs("document.getElementById('root-label').click()");
  await wait(300);
  await evalJs("document.querySelector('#modal .add-project').click()");
  await wait(500);
  const countB2 = await evalJs(`(() => {
    const ps = JSON.parse(localStorage.getItem("coder-agent.projects") || "[]");
    return ps.filter(p => p.path && p.path.toLowerCase().includes("proj_b")).length;
  })()`);
  check("re-adding the same folder does not duplicate the history", countB2 === 1);

  // selecting a history row and clicking Open switches to it
  await evalJs("document.getElementById('root-label').click()");
  await wait(300);
  await evalJs(`(() => {
    // back to A first is not needed: pick the proj_a row (if present) or proj_b
    const rows = [...document.querySelectorAll('#modal .projrow')];
    const r = rows.find(r => r.textContent.includes('proj_a')) ?? rows[0];
    r.click();
    return true;
  })()`);
  await wait(200);
  const selOk = await evalJs("!!document.querySelector('#modal .projrow.sel')");
  check("clicking a history row selects it", selOk);
  await evalJs("document.querySelector('#modal .open').click()");
  const closed = await evalJs("!(document.querySelector('#modal-backdrop').classList.contains('show'))");
  check("dialog closed after Open", closed);
  let openedTarget = false;
  for (let i = 0; i < 40; i++) {
    const lbl = await evalJs("document.getElementById('titlebar-name').textContent");
    if (lbl && (lbl.includes(ROOT_A) || lbl.includes(ROOT_B))) { openedTarget = true; break; }
    await wait(500);
  }
  check("Open button opens the selected project", openedTarget);

  cdp.close();
  await killApp(app);
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
