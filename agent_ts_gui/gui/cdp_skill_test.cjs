// Smoke test for the "/" skill picker in the prompt input.
//
// Typing "/" at the start of the prompt must open a menu listing all skills
// (builtin < user < project) with name + description; typing a prefix filters
// it; Tab/Enter selects (pinning the skill as a chip, removing the "/name"
// token); the chip is removable; and the pinned skill is sent with `submit`
// (verified by hooking the ws-send bridge and checking the turn list shows it).
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skill-test-"));
fs.writeFileSync(path.join(testRoot, "hello.txt"), "hi\n");
fs.mkdirSync(path.join(testRoot, ".github", "skills", "sk-proj"), { recursive: true });
fs.writeFileSync(
  path.join(testRoot, ".github", "skills", "sk-proj", "SKILL.md"),
  "---\nname: sk-proj\ndescription: project test skill\n---\nproj body\n",
);

const app = spawnApp({ root: testRoot });

let failed = false;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`);
  if (!ok) failed = true;
};

(async () => {
  const url = await getWsUrl(app.port);
  if (!url) throw new Error("no devtools url");
  const cdp = connectCdp(url);
  await cdp.opened;
  const evalJs = cdp.evalJs;

  // wait for the project to open and the skill index to load
  let ready = false;
  for (let i = 0; i < 120; i++) {
    ready = !!(await evalJs(`document.querySelector('#file-tree .tree-row') && window.__skillReady`));
    if (ready) break;
    await wait(500);
  }
  check("project opened + skills loaded", ready);

  // 1) typing "/" opens the menu with builtin + project skills
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.focus();
    inp.value = '/';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  let menuOpen = false;
  for (let i = 0; i < 20; i++) {
    menuOpen = !!(await evalJs(`document.querySelector('.skill-menu')`));
    if (menuOpen) break;
    await wait(200);
  }
  check("menu opens on '/'", menuOpen);
  check("menu lists builtin skill", !!(await evalJs(`
    Array.from(document.querySelectorAll('.skill-row .nm')).some(e => e.textContent === 'debug-cpp')`)));
  check("menu lists project skill", !!(await evalJs(`
    Array.from(document.querySelectorAll('.skill-row .nm')).some(e => e.textContent === 'sk-proj')`)));
  check("menu shows description", !!(await evalJs(`
    Array.from(document.querySelectorAll('.skill-row .desc')).some(e => e.textContent.includes('project test skill'))`)));
  check("menu shows source badge", !!(await evalJs(`
    Array.from(document.querySelectorAll('.skill-row .src')).some(e => e.textContent === 'project')`)));

  // 2) typing a prefix filters
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.value = '/sk-';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(300);
  check("prefix filters to sk-proj only", !!(await evalJs(`(() => {
    const rows = Array.from(document.querySelectorAll('.skill-row .nm')).map(e => e.textContent);
    return rows.length === 1 && rows[0] === 'sk-proj';
  })()`)));

  // 3) Tab selects: chip appears, "/name" token removed
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(300);
  check("chip shown after Tab", !!(await evalJs(`
    document.querySelector('#skill-attach .skill-chip') &&
    document.querySelector('#skill-attach .skill-chip .nm').textContent.includes('sk-proj')`)));
  check("menu closed after select", !!(await evalJs(`!document.querySelector('.skill-menu')`)));
  check("input token cleared", !!(await evalJs(`document.getElementById('input').value === ''`)));

  // 4) Escape closes an open menu without selecting
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.value = '/';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(300);
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(300);
  check("Escape closes menu", !!(await evalJs(`!document.querySelector('.skill-menu')`)));

  // 5) ArrowDown moves the highlight
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.value = '/';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(300);
  check("ArrowDown moves highlight", !!(await evalJs(`(() => {
    const rows = Array.from(document.querySelectorAll('.skill-row'));
    return rows.length > 2 && rows[2].classList.contains('hi') && !rows[0].classList.contains('hi');
  })()`)));

  // 6) sending with a pinned skill: the ws-send payload carries `skill`,
  //    the chip is cleared, and the turn list shows the skill tag
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.value = '/sk-proj do the thing';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(300);
  await evalJs(`(() => {
    const inp = document.getElementById('input');
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(300);
  await evalJs(`(() => {
    window.__sentPayloads = [];
    window.__sendHook = (method, params) => { window.__sentPayloads.push({ method, params }); };
    document.getElementById('send-btn').click();
    return true;
  })()`);
  let sent = false;
  for (let i = 0; i < 40; i++) {
    sent = !!(await evalJs(`window.__sentPayloads.some(p => p.method === 'submit' && p.params && p.params.skill === 'sk-proj')`));
    if (sent) break;
    await wait(300);
  }
  check("submit payload carries skill", sent);
  check("chip cleared after send", !!(await evalJs(`!document.querySelector('#skill-attach .skill-chip')`)));
  check("prompt text kept after token", !!(await evalJs(`window.__sentPayloads.some(p => p.params && p.params.prompt === 'do the thing')`)));

  // the turn (fake/real backend) started: the turn list marks it with the skill
  let tagged = false;
  for (let i = 0; i < 40; i++) {
    tagged = !!(await evalJs(`Array.from(document.querySelectorAll('#turn-list li')).some(e => e.textContent.includes('sk-proj'))`));
    if (tagged) break;
    await wait(500);
  }
  check("turn list shows skill tag", tagged);

  // cancel the turn so the app can be killed cleanly
  await evalJs(`(() => { const b = document.getElementById('stop-btn'); if (!b.disabled) b.click(); return true; })()`);
  await wait(500);

  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(failed ? "\nRESULT: FAILED" : "\nRESULT: OK");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
