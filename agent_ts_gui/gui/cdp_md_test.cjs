// Smoke test for markdown rendering in the chat pane (user prompts +
// assistant replies, live streaming and session replay).
//
// The seeded turn's prompt and assistant content contain markdown (heading,
// bold, fenced code, table) plus a <script> tag that must be escaped, not
// executed. The live path is exercised by calling window.__onEvent directly
// (no backend turn needed).
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-md-test-"));
fs.writeFileSync(path.join(testRoot, "hello.txt"), "hi\n");
const sid = "20260101-000000-mdtest";
const cache = path.join(testRoot, ".agent");
fs.mkdirSync(path.join(cache, "sessions"), { recursive: true });
const mdPrompt =
  "# Prompt Title\n\n**bold word** and a link\n\n```\nplain code\n```\n\n<script>window.__mdXSS=1</script>";
const mdContent =
  "## Reply\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```python\ndef f():\n    return 1\n```\n";
fs.writeFileSync(path.join(cache, "sessions", sid + ".json"), JSON.stringify({
  id: sid, head: "t1",
  turns: [{ id: "t1", parent_id: null, prompt: mdPrompt, task_type: "general",
    messages: [{ role: "assistant", content: mdContent }],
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

  // open the seeded session (the boot session is fresh)
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="sessions"]').click()`);
  let seeded = false;
  for (let i = 0; i < 40; i++) {
    seeded = !!(await evalJs(`(() => {
      const li = Array.from(document.querySelectorAll('#session-list li')).find(e => e.textContent.includes('Prompt Title'));
      if (!li) return false;
      li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`));
    if (seeded) break;
    await wait(500);
  }
  check("seeded session opened", seeded);
  await wait(800);

  // 1) replay: the user prompt keeps its ORIGINAL format - raw text, no
  //    markdown parsing (so no h1/strong from '#'/'**') and newlines preserved
  let replay = false;
  for (let i = 0; i < 20; i++) {
    replay = !!(await evalJs(`(() => {
      const m = document.querySelector('#chat .user-msg');
      if (!m) return false;
      return m.textContent.includes('# Prompt Title')
        && m.textContent.includes('**bold word**')
        && m.textContent.includes('\\nplain code\\n')
        && getComputedStyle(m).whiteSpace === 'pre-wrap'
        && !m.querySelector('h1, strong, pre');
    })()`));
    if (replay) break;
    await wait(300);
  }
  check("replayed prompt: original format kept (raw, pre-wrap)", replay);

  // 2) replay: assistant content rendered (table + highlighted code)
  let assistant = false;
  for (let i = 0; i < 20; i++) {
    assistant = !!(await evalJs(`(() => {
      const chat = document.getElementById('chat');
      return chat.querySelector('.md table') && chat.querySelector('.md th')
        && chat.querySelector('.md pre code.lang-python')
        && chat.querySelector('.md pre .hljs-keyword');
    })()`));
    if (assistant) break;
    await wait(300);
  }
  check("replayed assistant: table + hljs code rendered", assistant);

  // 3) XSS: the <script> in the prompt must be escaped, not executed
  check("script tag not executed", (await evalJs(`window.__mdXSS === undefined`)));
  check("script tag shown as text", (await evalJs(`document.getElementById('chat').textContent.includes('<script>')`)));
  check("no script element in chat", !!(await evalJs(`!document.getElementById('chat').querySelector('script')`)));

  // 4) live streaming: feed events directly (no backend turn needed). The
  //    heading goes into the assistant reply (user prompts stay raw text).
  await evalJs(`(() => {
    window.__mdOpenRequests = [];
    window.__onEvent({ event: 'turn_started', agent_id: 'main', ts: Date.now()/1000,
      data: { prompt: 'Live Prompt\\nsecond  line' } });
    window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
      data: { text: '# Live Heading\\n\\n' } });
    window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
      data: { text: '**par' } });
    window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
      data: { text: 'tial bold** done [link](https://example.com/x) ' } });
    var fence = String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96);
    window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
      data: { text: '\\n\\n' + fence + 'python\\ns = "a & b"\\n' + fence + '\\n' } });
    return true;
  })()`);
  let live = false;
  for (let i = 0; i < 20; i++) {
    live = !!(await evalJs(`(() => {
      const chat = document.getElementById('chat');
      const h = Array.from(chat.querySelectorAll('.md h1')).find(e => e.textContent === 'Live Heading');
      const s = Array.from(chat.querySelectorAll('.md strong')).find(e => e.textContent === 'partial bold');
      return h && s;
    })()`));
    if (live) break;
    await wait(300);
  }
  check("streaming: h1 + split-bold rendered", live);

  // 4a) the live user prompt keeps the format it was typed in: raw text,
  //     newline + double space preserved, no markdown elements
  check("live prompt keeps original format", !!(await evalJs(`(() => {
    const m = Array.from(document.querySelectorAll('#chat .user-msg')).find(e => e.textContent.includes('Live Prompt'));
    return m && m.textContent.includes('Live Prompt\\nsecond  line')
      && getComputedStyle(m).whiteSpace === 'pre-wrap' && !m.querySelector('h1, strong');
  })()`)));

  // 4b) link in markdown opens via external browser, not in the app window
  await evalJs(`(() => {
    const a = Array.from(document.querySelectorAll('#chat .md a')).find(e => e.textContent === 'link');
    if (a) a.click();
    return true;
  })()`);
  check("link click routed to openExternal", (await evalJs(`(window.__mdOpenRequests || []).includes('https://example.com/x')`)));

  // 4c) code fence: the raw & in source is highlighted, not shown as &amp;
  let codeOk = false;
  for (let i = 0; i < 10; i++) {
    codeOk = !!(await evalJs(`(() => {
      const pres = document.querySelectorAll('#chat .md pre code');
      const c = pres[pres.length - 1];
      return c && c.textContent.includes('a & b') && !c.textContent.includes('&amp;');
    })()`));
    if (codeOk) break;
    await wait(200);
  }
  check("code fence: & kept literal (not &amp;)", codeOk);

  // 4d) auto-scroll: while streaming (including code fences) the chat must
  // stay pinned to the bottom on every append. Regression: mdBlock used to
  // capture atBottom once at creation, so a height jump from a code block
  // froze the scroll for the rest of the reply. (Assert scrollTop ===
  // scrollHeight right after each append: the gap is only meaningful after
  // layout, and the browser clamps scrollTop asynchronously.)
  await evalJs(`(() => {
    const chat = document.getElementById('chat');
    chat.scrollTop = chat.scrollHeight; // ensure pinned before streaming
    window.__onEvent({ event: 'turn_started', agent_id: 'main', ts: Date.now()/1000,
      data: { prompt: 'scroll test' } });
    const fence = String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96);
    let stuck = 0;
    for (let i = 0; i < 30; i++) {
      const chunk = i < 5
        ? '\\n\\n' + fence + 'python\\nline ' + i + '\\n' + fence + '\\n' // code fence appears mid-stream
        : '\\n\\nmore paragraph text ' + i + ' to grow the height\\n';
      window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
        data: { text: chunk } });
      // scrollTop is clamped to scrollHeight - clientHeight, so assert the
      // gap instead of equality
      if (chat.scrollHeight - chat.scrollTop - chat.clientHeight > 8) stuck++;
    }
    window.__scrollStuck = stuck;
    return true;
  })()`);
  check("streaming stays pinned to bottom (incl. code fence)",
    (await evalJs(`window.__scrollStuck === 0`)));
  check("pinned flag still true after streaming", (await evalJs(`window.__chatPinned()`)));

  // 4e) user intent: wheeling up unpins (no auto-scroll), wheeling back to
  // the bottom re-pins
  await evalJs(`(() => {
    const chat = document.getElementById('chat');
    chat.scrollTop = 0;
    chat.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    window.__unpinned = !window.__chatPinned();
    window.__onEvent({ event: 'content_delta', agent_id: 'main', ts: Date.now()/1000,
      data: { text: '\\n\\nshould not auto-scroll' } });
    window.__noJump = chat.scrollTop === 0;
    chat.scrollTop = chat.scrollHeight;
    chat.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }));
    window.__repinned = window.__chatPinned();
    return true;
  })()`);
  check("wheel up unpins", (await evalJs(`window.__unpinned`)));
  check("unpinned: no auto-scroll", (await evalJs(`window.__noJump`)));
  check("wheel to bottom re-pins", (await evalJs(`window.__repinned`)));

  // 5) non-run_command tool lines stay plain mono text (not markdown)
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_call', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'read_file', args: { path: '/tmp/x.md' }, id: 't1' } });
    return true;
  })()`);
  await wait(300);
  check("tool line is plain span, not md", !!(await evalJs(`(() => {
    const spans = Array.from(document.getElementById('chat').children);
    const t = spans.find(e => e.tagName === 'SPAN' && e.textContent.includes('read_file'));
    return t && !t.querySelector('.md');
  })()`)));

  // 6) run_command: rendered as a tool block with bash-highlighted command
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_call', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', args: { command: 'echo hello && ls -la' }, id: 'cmd1' } });
    return true;
  })()`);
  await wait(300);
  check("run_command block created", !!(await evalJs(`(() => {
    const t = document.querySelector('#chat .tool');
    return t && t.querySelector('.tool-cmd code')
      && t.querySelector('.tool-cmd').textContent.includes('echo hello');
  })()`)));
  check("run_command: bash highlighting applied", !!(await evalJs(`(() => {
    const c = document.querySelector('#chat .tool .tool-cmd code');
    return c && c.querySelector('.hljs-built_in');
  })()`)));

  // 7) run_command result fills the block: exit code colored, output in pane
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_result', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', ok: true, text: 'exit code: 0\\nhello\\ntotal 8', id: 'cmd1' } });
    return true;
  })()`);
  await wait(300);
  check("result filled into tool block", !!(await evalJs(`(() => {
    const t = document.querySelector('#chat .tool');
    return t && t.querySelector('.tool-exit.c-ok')
      && t.querySelector('.tool-exit').textContent === 'exit code: 0'
      && t.querySelector('.tool-out pre').textContent.includes('hello');
  })()`)));
  check("running placeholder removed", !!(await evalJs(`!document.querySelector('#chat .tool .tool-ph')`)));

  // 8) long command collapses via <details>, summary shows first line
  const longCmd = Array.from({ length: 5 }, (_, i) => `echo line${i} && sleep 0`).join("\n");
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_call', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', args: { command: ${JSON.stringify(longCmd)} }, id: 'cmd2' } });
    return true;
  })()`);
  await wait(300);
  check("long command collapsed", !!(await evalJs(`(() => {
    const d = document.querySelectorAll('#chat .tool-cmd-d');
    const t = d[d.length - 1];
    return t && !t.open
      && t.querySelector('summary').textContent.includes('echo line0')
      && t.querySelector('summary').textContent.includes('5 lines');
  })()`)));

  // 9) long output collapses via <details>
  const longOut = "exit code: 0\n" + Array.from({ length: 20 }, (_, i) => `out line ${i}`).join("\n");
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_result', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', ok: true, text: ${JSON.stringify(longOut)}, id: 'cmd2' } });
    return true;
  })()`);
  await wait(300);
  check("long output collapsed", !!(await evalJs(`(() => {
    const d = document.querySelectorAll('#chat .tool-out-d');
    const t = d[d.length - 1];
    return t && !t.open
      && t.querySelector('summary').textContent.includes('20 lines')
      && t.querySelector('pre').textContent.includes('out line 19');
  })()`)));

  // 10) failed command: exit code colored as error
  await evalJs(`(() => {
    window.__onEvent({ event: 'tool_call', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', args: { command: 'false' }, id: 'cmd3' } });
    window.__onEvent({ event: 'tool_result', agent_id: 'main', ts: Date.now()/1000,
      data: { name: 'run_command', ok: true, text: 'exit code: 1', id: 'cmd3' } });
    return true;
  })()`);
  await wait(300);
  check("non-zero exit code colored as error", !!(await evalJs(`(() => {
    const els = document.querySelectorAll('#chat .tool .tool-exit');
    const e = els[els.length - 1];
    return e && e.classList.contains('c-error') && e.textContent === 'exit code: 1';
  })()`)));

  // 10b) copy button copies ONLY the command, never the output
  await evalJs(`(() => {
    navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve(); };
    const btn = document.querySelector('#chat .tool .tool-copy');
    if (btn) btn.click();
    return true;
  })()`);
  await wait(300);
  check("copy button copies command only", !!(await evalJs(`(() => {
    const c = window.__copied;
    return c === 'echo hello && ls -la';
  })()`)));
  check("copied text has no output", !!(await evalJs(`!String(window.__copied).includes('hello\\n')`)));

  // 11) textContent still carries the content (other tests rely on it)
  check("textContent has prompt + reply", !!(await evalJs(`(() => {
    const t = document.getElementById('chat').textContent;
    return t.includes('Prompt Title') && t.includes('bold word') && t.includes('partial bold');
  })()`)));

  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(failed ? "\nRESULT: FAILED" : "\nRESULT: OK");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
