// CDP smoke test for the ↻ resend icon on every chat prompt, and for the two
// buttons it replaces / sits next to:
//
//   * the toolbar must NOT have a second Terminal button (the Terminal tab
//     right of the Prompt tab is the single entry point),
//   * the send row must NOT have a bottom "Re-send" button any more,
//   * each user prompt keeps its ORIGINAL format (raw text, pre-wrap),
//   * clicking a prompt's icon rewinds to THAT turn (keep_branch = false, so
//     everything after it is dropped) and re-runs that prompt.
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resend-test-"));
fs.writeFileSync(path.join(testRoot, "hello.txt"), "hi\n");
const sid = "20260101-000000-resendtest";
const cache = path.join(testRoot, ".agent");
fs.mkdirSync(path.join(cache, "sessions"), { recursive: true });
// Two turns on the active path. The first prompt carries newlines, indentation
// and markdown markers: they must reach the chat verbatim.
const prompt1 = "first prompt\nline two\n  indented\n# not a heading";
const prompt2 = "second prompt";
fs.writeFileSync(path.join(cache, "sessions", sid + ".json"), JSON.stringify({
  id: sid, head: "t2",
  turns: [
    { id: "t1", parent_id: null, prompt: prompt1, task_type: "general",
      messages: [{ role: "assistant", content: "reply one" }],
      base_messages: null, archive: [], files_changed: [],
      ran_commands: false, status: "done", final_text: "", subtasks: [], created: 1 },
    { id: "t2", parent_id: "t1", prompt: prompt2, task_type: "general",
      messages: [{ role: "assistant", content: "reply two" }],
      base_messages: null, archive: [], files_changed: [],
      ran_commands: false, status: "done", final_text: "", subtasks: [], created: 2 },
  ],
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

  // open the seeded 2-turn session (the boot session is fresh)
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="sessions"]').click()`);
  let seeded = false;
  for (let i = 0; i < 40; i++) {
    seeded = !!(await evalJs(`(() => {
      const li = Array.from(document.querySelectorAll('#session-list li')).find(e => e.textContent.includes('first prompt'));
      if (!li) return false;
      li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`));
    if (seeded) break;
    await wait(500);
  }
  check("seeded session opened", seeded);
  await wait(800);

  // 1) the removed buttons stay removed
  check("toolbar has no Terminal button", !(await evalJs(`!!document.getElementById('terminal-btn')`)));
  check("send row has no Re-send button", !(await evalJs(`!!document.getElementById('resend-btn')`)));
  check("new-terminal (+) button next to the Prompt tab, no Terminal tab",
    !!(await evalJs(`!!document.getElementById('term-new-btn')
      && !document.querySelector('#input-tabs .tab[data-inputtab="terminal"]')`)));

  // 2) one resend icon per user prompt, in prompt order, and actually visible
  check("one resend icon per prompt", !!(await evalJs(`(() => {
    const msgs = Array.from(document.querySelectorAll('#chat .user-msg'));
    return msgs.length === 2
      && msgs.every(m => m.querySelectorAll('.msg-resend').length === 1)
      && msgs[0].textContent.includes('first prompt')
      && msgs[1].textContent.includes('second prompt');
  })()`)));
  check("resend icon is visible and clickable", !!(await evalJs(`(() => {
    const b = document.querySelector('#chat .msg-resend'), r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0
      && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
  })()`)));

  // 3) the prompt keeps the format it was typed in: raw text, newlines and
  //    indentation intact, no markdown elements generated from '#'
  check("prompt keeps its original format", !!(await evalJs(`(() => {
    const m = document.querySelector('#chat .user-msg');
    return m.textContent.includes(${JSON.stringify(prompt1)})
      && getComputedStyle(m).whiteSpace === 'pre-wrap'
      && !m.querySelector('h1, strong, pre');
  })()`)));
  check("newlines render as real line breaks", !!(await evalJs(`(() => {
    const m = document.querySelector('#chat .user-msg');
    const one = document.createElement('div');
    one.className = 'user-msg';
    one.textContent = 'first prompt line two indented';
    m.parentElement.appendChild(one);
    const single = one.getBoundingClientRect().height;
    const multi = m.getBoundingClientRect().height;
    one.remove();
    return multi > single * 2.5;
  })()`)));

  // 4) clicking the FIRST prompt's icon confirms first, naming that prompt and
  //    the fact that later turns are dropped
  await evalJs(`(() => {
    window.__sentPayloads = [];
    window.__sendHook = (method, params) => { window.__sentPayloads.push({ method, params }); };
    return true;
  })()`);
  const clickFirstIcon = `(() => { document.querySelectorAll('#chat .user-msg .msg-resend')[0].click(); return true; })()`;
  const modalShown = `(() => {
    const bd = document.getElementById('modal-backdrop');
    const head = document.querySelector('#modal .head');
    const body = document.querySelector('#modal .body');
    return bd.classList.contains('show') && head.textContent === 'Re-send from here'
      && body.textContent.includes('first prompt') && body.textContent.includes('discarded');
  })()`;
  await evalJs(clickFirstIcon);
  let asked = false;
  for (let i = 0; i < 30; i++) {
    asked = !!(await evalJs(modalShown));
    if (asked) break;
    await wait(200);
  }
  check("resend confirms and names that prompt", asked);
  check("resend asks about the right turn", !!(await evalJs(
    `window.__sentPayloads.some(p => p.method === 'rewind_impact' && p.params.turn_id === 't1')`)));

  // 5) Cancel: nothing is re-submitted and the chat is untouched
  await evalJs(`document.querySelector('#modal .no').click()`);
  await wait(400);
  check("cancel re-sends nothing",
    !!(await evalJs(`!window.__sentPayloads.some(p => p.method === 'edit_and_resubmit')`)));
  check("cancel keeps both turns",
    !!(await evalJs(`document.querySelectorAll('#chat .user-msg').length === 2`)));

  // 6) confirming rewinds to THAT turn (dropping the later ones) and re-runs it
  await evalJs(clickFirstIcon);
  let ready = false;
  for (let i = 0; i < 30; i++) {
    ready = !!(await evalJs(modalShown));
    if (ready) break;
    await wait(200);
  }
  check("confirm dialog shown again", ready);
  await evalJs(`document.querySelector('#modal .yes').click()`);
  let resubmitted = false;
  for (let i = 0; i < 40; i++) {
    resubmitted = !!(await evalJs(`window.__sentPayloads.some(p =>
      p.method === 'edit_and_resubmit' && p.params.turn_id === 't1'
      && p.params.prompt === ${JSON.stringify(prompt1)}
      && p.params.keep_branch === false)`));
    if (resubmitted) break;
    await wait(200);
  }
  check("confirm rewinds to that turn and re-runs its prompt", resubmitted);

  // the re-run turn replaced the chat: 'second prompt' is gone from the turns
  let dropped = false;
  for (let i = 0; i < 40; i++) {
    dropped = !!(await evalJs(`(() => {
      const lis = Array.from(document.querySelectorAll('#turn-list li'));
      return lis.length === 1 && lis[0].textContent.includes('first prompt');
    })()`));
    if (dropped) break;
    await wait(300);
  }
  check("later turns are discarded", dropped);

  // stop the re-run turn so the app can be killed cleanly
  await evalJs(`(() => { const b = document.getElementById('stop-btn'); if (!b.disabled) b.click(); return true; })()`);
  await wait(500);

  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(failed ? "\nRESULT: FAILED" : "\nRESULT: OK");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
