// throwaway: measure mid-pane rects before/after opening the first file
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-size-test-"));
fs.writeFileSync(path.join(testRoot, "a.txt"), "x".repeat(500) + "\n");

const app = spawnApp({ root: testRoot });
(async () => {
  const url = await getWsUrl(app.port);
  const cdp = connectCdp(url);
  await cdp.opened;
  const evalJs = cdp.evalJs;
  let opened = false;
  for (let i = 0; i < 120; i++) {
    opened = !!(await evalJs(`document.querySelector('#file-tree .tree-row') ? true : false`));
    if (opened) break;
    await wait(500);
  }
  if (!opened) throw new Error("no tree");
  const rects = () => evalJs(`(() => {
    const r = (id) => { const e = document.getElementById(id); const b = e.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), Math.round(b.top)]; };
    return { mid: r('mid'), tabs: r('mid-tabs'), chat: r('chat'), ed: r('editor-view'), input: r('input-zone'), win: [window.innerWidth, window.innerHeight] };
  })()`);
  await evalJs(`document.querySelector('#left-tabs .tab[data-tab="files"]').click()`);
  await wait(300);
  const before = await rects();
  await evalJs(`Array.from(document.querySelectorAll('#file-tree .tree-row')).find(e => e.textContent.includes('a.txt')).click()`);
  await wait(600);
  const after = await rects();
  console.log("before:", JSON.stringify(before));
  console.log("after :", JSON.stringify(after));
  cdp.close();
  await killApp(app);
  fs.rmSync(testRoot, { recursive: true, force: true });
})().catch(async (e) => { console.error(e); await killApp(app); process.exit(1); });
