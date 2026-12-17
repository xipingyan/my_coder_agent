// Smoke test for image attachment: the 🖼 Image button, the read-image IPC
// (data URL round-trip) and paste-into-prompt chip rendering.
const { spawnApp, killApp, getWsUrl, connectCdp, wait } = require("./cdp_test_lib.cjs");
const fs = require("fs");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-img-test-"));
fs.writeFileSync(path.join(testRoot, "README.md"), "x");
// a tiny valid 1x1 red PNG
const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const imgPath = path.join(testRoot, "dot.png");
fs.writeFileSync(imgPath, Buffer.from(pngB64, "base64"));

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

  let opened = false;
  for (let i = 0; i < 120; i++) {
    opened = !!(await evalJs(`!!document.querySelector('#file-tree .tree-row')`));
    if (opened) break;
    await wait(500);
  }
  check("project opened", opened);

  // 1) the Image button exists next to the File button
  check("Image button exists", !!(await evalJs(`!!document.querySelector('#attach-img-btn')`)));

  // 2) read-image IPC returns a data URL for a png
  const r = await evalJs(`window.api.readImage(${JSON.stringify(imgPath)})`);
  check("read-image returns dataUrl", !!r && !!r.dataUrl && r.dataUrl.startsWith("data:image/png;base64,"), r && r.dataUrl && r.dataUrl.slice(0, 30));
  check("read-image returns name", r && r.name === "dot.png", r && r.name);

  // 3) non-image path is rejected
  const bad = await evalJs(`window.api.readImage(${JSON.stringify(path.join(testRoot, "README.md"))})`);
  check("read-image rejects non-image", bad && !!bad.error, bad && bad.error);

  // 4) paste an image into the prompt -> chip appears
  const pasted = await evalJs(`new Promise((res) => {
    const file = new File([Uint8Array.from(atob(${JSON.stringify(pngB64)}), c => c.charCodeAt(0))], "dot.png", { type: "image/png" });
    const dt = new DataTransfer();
    dt.items.add(file);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    const el = document.querySelector("#input");
    el.dispatchEvent(ev);
    setTimeout(() => res(document.querySelectorAll("#img-attach .img-chip").length), 300);
  })`);
  check("paste renders a chip", pasted === 1, `chips=${pasted}`);
  check("chip shows filename", !!(await evalJs(`document.querySelector("#img-attach .img-chip .nm") && document.querySelector("#img-attach .img-chip .nm").textContent === "dot.png"`)));

  // 5) removing the chip clears the bar
  const afterRm = await evalJs(`(() => {
    document.querySelector("#img-attach .img-chip .rm").click();
    return document.querySelectorAll("#img-attach .img-chip").length;
  })()`);
  check("remove chip works", afterRm === 0, `chips=${afterRm}`);

  killApp(app);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("ERROR", e); killApp(app); process.exit(1); });
