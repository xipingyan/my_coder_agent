// Smoke test for the "compact context" button in the status bar:
// disabled on an empty session, enabled once a session has turns, and a
// click runs the compact_context RPC (confirmation modal -> OK -> the
// context_compressed line shows up in the chat).
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-compact-test-"));
fs.writeFileSync(path.join(testRoot, "hello.txt"), "hi\n");
const sid = "20260101-000000-compact";
const cache = path.join(testRoot, ".agent");
fs.mkdirSync(path.join(cache, "sessions"), { recursive: true });
fs.writeFileSync(path.join(cache, "sessions", sid + ".json"), JSON.stringify({
  id: sid, head: "t1",
  turns: [{ id: "t1", parent_id: null, prompt: "do something", task_type: "general",
    messages: [{ role: "assistant", content: "done" }],
    base_messages: null, archive: [], files_changed: [],
    ran_commands: false, status: "done", final_text: "", subtasks: [], created: 1 }],
}));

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

  // wait for the project to open
  let opened = false;
  for (let i = 0; i < 120; i++) {
    opened = !!(await evalJs(`document.querySelector('#file-tree .tree-row') ? true : false`));
    if (opened) break;
    await wait(500);
  }
  check("project opened", opened);

  // 1) fresh session: button exists and is disabled (nothing to compact)
  check("compact button exists", !!(await evalJs(`!!document.getElementById('compact-btn')`)));
  check("compact button has an svg icon", !!(await evalJs(`!!document.querySelector('#compact-btn svg')`)));
  check("compact button disabled on empty session", !!(await evalJs(`document.getElementById('compact-btn').disabled`)));

  // 2) open the seeded session: the estimate arrives and the button enables
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="sessions"]').click()`);
  let seeded = false;
  for (let i = 0; i < 40; i++) {
    seeded = !!(await evalJs(`(() => {
      const li = Array.from(document.querySelectorAll('#session-list li')).find(e => e.textContent.includes('do something'));
      if (!li) return false;
      li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`));
    if (seeded) break;
    await wait(500);
  }
  check("seeded session opened", seeded);
  let enabled = false;
  for (let i = 0; i < 40; i++) {
    enabled = !!(await evalJs(`!document.getElementById('compact-btn').disabled`));
    if (enabled) break;
    await wait(500);
  }
  check("compact button enabled with turns", enabled);
  check("tooltip shows current/max tokens", !!(await evalJs(`/Current: [\\d,]+ \\/ [\\d,]+ tokens/.test(document.getElementById('compact-btn').title)`)));

  // 3) click -> confirmation modal -> OK -> compact runs, chat gets the line
  await evalJs(`document.getElementById('compact-btn').click()`);
  let modalShown = false;
  for (let i = 0; i < 20; i++) {
    modalShown = !!(await evalJs(`document.getElementById('modal-backdrop').classList.contains('show')
      && document.getElementById('modal').textContent.includes('Compact context')`));
    if (modalShown) break;
    await wait(200);
  }
  check("confirmation modal shown", modalShown);
  await evalJs(`document.querySelector('#modal .yes').click()`);

  let compressed = false;
  for (let i = 0; i < 60; i++) {
    compressed = !!(await evalJs(`document.getElementById('chat').textContent.includes('[context compressed:')`));
    if (compressed) break;
    await wait(500);
  }
  check("context compressed line in chat", compressed);
  check("no compact error in chat", !!(await evalJs(`!document.getElementById('chat').textContent.includes('[compact failed]')`)));
  check("compact button disabled while compacting is over", !!(await evalJs(`!document.getElementById('compact-btn').classList.contains('busy')`)));

  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(failed ? "\nRESULT: FAILED" : "\nRESULT: OK");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
