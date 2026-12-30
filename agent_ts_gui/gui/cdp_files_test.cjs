// Smoke test for the Files tree + file editor (left "Files" tab, mid Chat + editor tabs).
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

// a scratch project with one file, plus a pre-seeded session whose turn t1
// modified src/mod.txt (snapshot of the original content stored in .agent)
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-files-test-"));
fs.mkdirSync(path.join(testRoot, "src"), { recursive: true });
fs.writeFileSync(path.join(testRoot, "src", "hello.txt"), "line1\nline2\nline3\n");
fs.writeFileSync(path.join(testRoot, "src", "mod.txt"), "changed line\n");
fs.writeFileSync(path.join(testRoot, "plain.txt"), "untouched\n");
const sid = "20260101-000000-test01";
const cache = path.join(testRoot, ".agent");
fs.mkdirSync(path.join(cache, "sessions"), { recursive: true });
fs.mkdirSync(path.join(cache, "snapshots", sid, "t1", "blobs"), { recursive: true });
fs.writeFileSync(path.join(cache, "snapshots", sid, "t1", "blobs", "blob1"), "old line\n");
fs.writeFileSync(path.join(cache, "snapshots", sid, "t1", "manifest.json"),
  JSON.stringify({ files: { "src/mod.txt": { existed: true, blob: "blob1" } } }));
fs.writeFileSync(path.join(cache, "sessions", sid + ".json"), JSON.stringify({
  id: sid, head: "t1",
  turns: [{ id: "t1", parent_id: null, prompt: "seed turn", task_type: "general",
    messages: [], base_messages: null, archive: [], files_changed: ["src/mod.txt"],
    ran_commands: false, status: "done", final_text: "", subtasks: [], created: 1 }],
}));

const app = spawnApp({ root: testRoot });
const backendLog = () => app.getLog();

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

  // wait for the project to open (tree loaded)
  let opened = false;
  for (let i = 0; i < 120; i++) {
    opened = !!(await evalJs(`document.querySelector('#file-tree .tree-row') ? true : false`));
    if (opened) break;
    await wait(500);
  }
  check("project opened, tree has rows", opened);

  // 1) Files tab exists in the left tabs
  check("left Files tab exists", !!(await evalJs(`!!document.querySelector('#left-tabs .tab[data-tab="files"]')`)));

  // 1b) open the seeded session (the boot session is fresh, the seeded one holds the turn)
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="sessions"]').click()`);
  let seeded = false;
  for (let i = 0; i < 40; i++) {
    seeded = !!(await evalJs(`(() => {
      const li = Array.from(document.querySelectorAll('#session-list li')).find(e => e.textContent.includes('seed turn'));
      if (!li) return false;
      li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`));
    if (seeded) break;
    await wait(500);
  }
  check("seeded session opened", seeded);
  await wait(800);

  // 2) switch to the Files tab and verify the tree shows src/
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="files"]').click()`);
  await wait(300);
  const treeNames = await evalJs(`Array.from(document.querySelectorAll('#file-tree .tree-row')).map(e => e.textContent)`);
  check("tree shows src dir", (treeNames ?? []).some((n) => n.includes("src")), JSON.stringify(treeNames));

  // 2b) src/ contains a changed file: it must be auto-expanded (arrow ▾, children visible)
  let autoOpen = false;
  for (let i = 0; i < 20; i++) {
    autoOpen = !!(await evalJs(`(() => {
      const row = Array.from(document.querySelectorAll('#file-tree .tree-row.dir')).find(e => e.textContent.includes('src'));
      if (!row) return false;
      const child = row.nextElementSibling;
      return row.querySelector('.tree-arrow').textContent === '▾'
        && child && !child.classList.contains('hidden')
        && child.textContent.includes('mod.txt');
    })()`));
    if (autoOpen) break;
    await wait(300);
  }
  check("dir with changes is auto-expanded", autoOpen);
  check("changed file has changed style + icon", !!(await evalJs(`(() => {
      const row = Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('mod.txt'));
      return row && row.classList.contains('changed') && row.querySelector('.tree-ico').textContent === '✎';
    })()`)));
  check("unchanged file has plain icon", !!(await evalJs(`(() => {
      const row = Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('hello.txt'));
      return row && !row.classList.contains('changed') && row.querySelector('.tree-ico').textContent === '📄';
    })()`)));

  // 3) expand a plain dir (hello.txt already visible via auto-expand; toggle it closed and open)
  await evalJs(`document.querySelector('#file-tree .tree-row.dir').click()`); // collapse
  await wait(200);
  await evalJs(`document.querySelector('#file-tree .tree-row.dir').click()`); // re-expand
  let fileRow = false;
  for (let i = 0; i < 20; i++) {
    fileRow = !!(await evalJs(`Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('hello.txt'))`));
    if (fileRow) break;
    await wait(300);
  }
  check("collapsing/expanding src keeps working", fileRow);

  // 4) click a file -> mid switches to the editor, an editable tab opens.
  // the editor must take EXACTLY the rect chat had (opening the first file
  // must not change the mid-pane layout; splitters are user-controlled only)
  const chatRect = await evalJs(`(() => { const b = document.getElementById('chat').getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), Math.round(b.top)]; })()`);
  await evalJs(`Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('hello.txt')).click()`);
  let editorShown = false;
  for (let i = 0; i < 20; i++) {
    editorShown = !!(await evalJs(`!document.getElementById('editor-view').classList.contains('hidden')`));
    if (editorShown) break;
    await wait(300);
  }
  check("mid switched to editor view", editorShown);
  const edRect = await evalJs(`(() => { const b = document.getElementById('editor-view').getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), Math.round(b.top)]; })()`);
  check("editor reuses the chat rect (no size change on first open)",
    JSON.stringify(edRect) === JSON.stringify(chatRect), `chat=${JSON.stringify(chatRect)} editor=${JSON.stringify(edRect)}`);
  let taText = "";
  for (let i = 0; i < 20; i++) {
    taText = await evalJs(`(() => { const ta = document.querySelector('.editor-pane:not(.hidden) .editor-ta'); return ta ? ta.value : ''; })()`) ?? "";
    if (taText.includes("line2")) break;
    await wait(300);
  }
  check("editor shows file content", taText.includes("line2"), taText.slice(0, 40));
  check("editor tab opened for the file", !!(await evalJs(`(() => {
    const t = document.querySelector('#editor-tabs .etab');
    return t && t.classList.contains('active') && t.querySelector('.ename').textContent === 'hello.txt';
  })()`)));
  // gutter must RENDER one number per visual line (regression: missing
  // white-space:pre collapsed the \n and showed ~3 numbers per row)
  check("line-number gutter populated", !!(await evalJs(`(() => {
    const g = document.querySelector('.editor-pane:not(.hidden) .editor-gutter');
    return g && g.textContent.split('\\n')[0] === '1';
  })()`)));
  check("gutter renders one line number per row, aligned with the text", !!(await evalJs(`(() => {
    const g = document.querySelector('.editor-pane:not(.hidden) .editor-gutter');
    const ta = document.querySelector('.editor-pane:not(.hidden) .editor-ta');
    if (!g) return false;
    const cs = getComputedStyle(g);
    if (cs.whiteSpace !== 'pre') return false;
    // rendered line boxes of the gutter text: one per file line (hello.txt has
    // 3 text lines). With the bug ("1 2 3 4" collapsed) they wrap to <= 2 rows.
    const r = document.createRange();
    r.selectNodeContents(g);
    const rects = Array.from(r.getClientRects()).filter((x) => x.width > 0 || x.height > 0);
    const ys = new Set(rects.map((x) => Math.round(x.top)));
    if (ys.size < 3) return false;
    // first number must sit on the same row as the text area's first line
    const taTop = ta.getBoundingClientRect().top + parseFloat(getComputedStyle(ta).paddingTop);
    return Math.abs(Math.min(...rects.map((x) => x.top)) - taTop) < 2;
  })()`)));

  // 4b) edit -> tab goes dirty (dot); Save writes to disk and clears the dirty flag
  await evalJs(`(() => {
    const ta = document.querySelector('.editor-pane:not(.hidden) .editor-ta');
    ta.value = 'line1\\nline2 edited\\nline3\\n';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(200);
  check("edited tab is dirty", !!(await evalJs(`document.querySelector('#editor-tabs .etab').classList.contains('dirty')`)));
  await evalJs(`document.getElementById('editor-save-btn').click()`);
  let saved = false;
  for (let i = 0; i < 20; i++) {
    saved = fs.readFileSync(path.join(testRoot, "src", "hello.txt"), "utf8").includes("line2 edited");
    if (saved) break;
    await wait(300);
  }
  check("Ctrl+S save writes the file to disk", saved);
  check("saved tab is clean again", !!(await evalJs(`!document.querySelector('#editor-tabs .etab').classList.contains('dirty')`)));

  // 4c) open a second file: two tabs, switching between them works
  await evalJs(`Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('mod.txt')).click()`);
  let twoTabs = false;
  for (let i = 0; i < 20; i++) {
    twoTabs = !!(await evalJs(`document.querySelectorAll('#editor-tabs .etab').length === 2`));
    if (twoTabs) break;
    await wait(300);
  }
  check("second file opens a second tab", twoTabs);
  check("second tab is active and shows its content", !!(await evalJs(`(() => {
    const t = Array.from(document.querySelectorAll('#editor-tabs .etab')).find(e => e.querySelector('.ename').textContent === 'mod.txt');
    const ta = document.querySelector('.editor-pane:not(.hidden) .editor-ta');
    return t && t.classList.contains('active') && ta && ta.value.includes('changed line');
  })()`)));

  // 5) Chat tab still works: switch back and forth between chat and the editor
  await evalJs(`document.querySelector('#mid-tabs .tab[data-midtab="chat"]').click()`);
  await wait(200);
  check("back to chat works", !!(await evalJs(`!document.getElementById('chat').classList.contains('hidden') && document.getElementById('editor-view').classList.contains('hidden')`)));
  await evalJs(`Array.from(document.querySelectorAll('#editor-tabs .etab')).find(e => e.querySelector('.ename').textContent === 'hello.txt').click()`);
  await wait(200);
  check("back to editor works", !!(await evalJs(`(() => {
    const ta = document.querySelector('.editor-pane:not(.hidden) .editor-ta');
    return !document.getElementById('editor-view').classList.contains('hidden') && ta && ta.value.includes('line2 edited');
  })()`)));

  // 5b) closing a clean tab removes it and activates the remaining one
  await evalJs(`(() => {
    const t = Array.from(document.querySelectorAll('#editor-tabs .etab')).find(e => e.querySelector('.ename').textContent === 'mod.txt');
    t.querySelector('.eclose').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  })()`);
  await wait(300);
  check("close button removes the tab", !!(await evalJs(`document.querySelectorAll('#editor-tabs .etab').length === 1`)));

  // 5c) right-click a file tab: menu with Close / Close all; Close all clears and shows chat
  await evalJs(`(() => {
    const t = document.querySelector('#editor-tabs .etab');
    t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }));
  })()`);
  await wait(200);
  check("tab context menu shows Close / Close all", !!(await evalJs(`(() => {
    const items = Array.from(document.querySelectorAll('#ctxmenu .item')).map(e => e.textContent);
    return document.getElementById('ctxmenu').style.display === 'block'
      && items.includes('Close') && items.includes('Close all');
  })()`)));
  await evalJs(`Array.from(document.querySelectorAll('#ctxmenu .item')).find(e => e.textContent === 'Close all').click()`);
  await wait(300);
  check("Close all closes every tab and shows chat", !!(await evalJs(`document.querySelectorAll('#editor-tabs .etab').length === 0
    && !document.getElementById('chat').classList.contains('hidden')
    && document.getElementById('editor-view').classList.contains('hidden')`)));

  // 6) tree refresh button does not break
  await evalJs(`document.getElementById('tree-refresh-btn').click()`);
  await wait(500);
  check("tree refresh keeps rows", !!(await evalJs(`document.querySelectorAll('#file-tree .tree-row').length > 0`)));

  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(failed ? "\nRESULT: FAILED" : "\nRESULT: OK");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
