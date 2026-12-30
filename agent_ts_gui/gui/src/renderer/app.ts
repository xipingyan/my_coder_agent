// Coder Agent GUI - main window: layout, RPC client, live event rendering.
import type { AgentEvent, ReplyMsg } from "../types";
import { marked } from "marked";
import hljs from "highlight.js";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { attachCombobox, type Combobox } from "./combobox";

// ------------------------------------------------------------------ helpers
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ------------------------------------------------------------------- theme
// legacy localStorage keys - migrated once into the gui settings file
const THEME_KEY = "agent_ts_gui.theme";
const MODEL_HIST_KEY = "agent_ts_gui.model_history";
const BASE_URL_HIST_KEY = "agent_ts_gui.base_url_history";
const API_KEY_HIST_KEY = "agent_ts_gui.api_key_history";

// GUI settings persisted in ~/.coder_agent/config_settings_remote_server.json
// (owned by the main process). Cached here; writes go through updateGuiSettings.
let guiSettingsCache: Record<string, any> | null = null;
async function guiSettings(): Promise<Record<string, any>> {
  if (guiSettingsCache) return guiSettingsCache;
  let s: Record<string, any> = {};
  try { s = (await window.api.getGuiSettings()) ?? {}; } catch { /* ignore */ }
  // one-time migration from the legacy localStorage keys
  const patch: Record<string, any> = {};
  const migrate = (lsKey: string, fileKey: string, parse: (v: string) => any) => {
    if (s[fileKey]) return;
    const raw = localStorage.getItem(lsKey);
    if (raw) { try { patch[fileKey] = parse(raw); } catch { /* ignore */ } }
  };
  migrate(MODEL_HIST_KEY, "model_history", (v) => JSON.parse(v));
  migrate(BASE_URL_HIST_KEY, "base_url_history", (v) => JSON.parse(v));
  migrate(API_KEY_HIST_KEY, "api_key_history", (v) => JSON.parse(v));
  migrate(THEME_KEY, "theme", (v) => v);
  if (Object.keys(patch).length) { s = { ...s, ...patch }; void window.api.saveGuiSettings(patch); }
  guiSettingsCache = s;
  return s;
}
function updateGuiSettings(patch: Record<string, any>) {
  guiSettingsCache = { ...(guiSettingsCache ?? {}), ...patch };
  void window.api.saveGuiSettings(patch);
}
const THEMES = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "solarized", label: "Solarized Light" },
] as const;
type ThemeId = (typeof THEMES)[number]["id"];

interface TermInstance {
  id: string;
  label: string;
  term: Terminal;
  fit: FitAddon;
  el: HTMLElement;
  tab: HTMLElement;
  exited: boolean;
}
const TERMS = new Map<string, TermInstance>();

function xtermTheme(id: ThemeId): ITheme {
  if (id === "dark") {
    return {
      background: "#1e1e1e", foreground: "#d4d4d4", cursor: "#d4d4d4",
      selectionBackground: "#264f78",
    };
  }
  if (id === "solarized") {
    return {
      background: "#fdf6e3", foreground: "#586e75", cursor: "#586e75",
      selectionBackground: "#d8cfa8",
    };
  }
  return {
    background: "#ffffff", foreground: "#222222", cursor: "#222222",
    selectionBackground: "#cfe3f7",
  };
}

function currentTheme(): ThemeId {
  const t = localStorage.getItem(THEME_KEY);
  return THEMES.some((x) => x.id === t) ? (t as ThemeId) : "light";
}
function applyTheme(id: ThemeId) {
  if (id === "light") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
  for (const inst of TERMS.values()) inst.term.options.theme = xtermTheme(id);
}
applyTheme(currentTheme());
// the theme now lives in the gui settings file: re-apply once it is loaded
// (the localStorage value above is only the pre-load fallback)
void (async () => {
  const s = await guiSettings();
  const t = s.theme as string;
  if (THEMES.some((x) => x.id === t) && t !== currentTheme()) applyTheme(t as ThemeId);
})();

function short(text: string, n: number): string {
  const t = String(text).replace(/\s+/g, " ");
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
}

function argsSummary(name: string, args: Record<string, any>): string {
  if (name === "run_command") return String(args.command ?? "");
  if (name === "read_file" || name === "list_dir" || name === "write_file" || name === "apply_patch") {
    let extra = "";
    if (name === "read_file" && args.start_line) extra = ` [${args.start_line}-${args.end_line ?? ""}]`;
    return String(args.path ?? ".") + extra;
  }
  return short(JSON.stringify(args), 140);
}

function fmtTok(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)}k` : String(Math.round(n));
}

// ------------------------------------------------------------- markdown
// The chat renders user prompts and assistant replies as markdown (marked),
// with syntax highlighting for fenced code (highlight.js). The source text is
// HTML-escaped BEFORE parsing, so nothing in the model output can inject
// markup: <file ...> attachments, HTML in prompts, etc. all show as text.
// marked v18: a partial renderer passed to marked.use() is merged, so only
// the code hook needs to be provided.
marked.use({
  gfm: true,
  renderer: {
    code({ text, lang }) {
      const raw = String(text)
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
      const L = lang && hljs.getLanguage(lang) ? lang : "plaintext";
      const html = hljs.highlight(raw, { language: L, ignoreIllegals: true }).value;
      return `<pre><code class="lang-${L}">${html}</code></pre>`;
    },
  },
});

function mdToHtml(text: string): string {
  return marked.parse(esc(String(text))) as string;
}

// ------------------------------------------------- streaming render coalescing
// Streaming markdown blocks re-render on every append. During a fast token
// stream that re-parsed the whole accumulated reply per delta (marked +
// highlight.js + innerHTML + forced layout), which saturated the renderer
// main thread - the terminal and every other pane froze while the agent ran.
// Re-renders are coalesced to at most one per MD_RENDER_MS; flushMd() forces
// pending renders (turn end), dropMd() cancels them (views reset).
const MD_RENDER_MS = 100;
const pendingMd = new Set<{ flush: () => void; cancel: () => void }>();
function flushMd() { for (const p of [...pendingMd]) p.flush(); }
function dropMd() { for (const p of [...pendingMd]) p.cancel(); pendingMd.clear(); }

// log panes: append-only, stick to the bottom while the user is at the bottom
class Pane {
  el: HTMLElement;
  maxChildren: number; // 0 = unlimited; above this the oldest lines are trimmed
  constructor(el: HTMLElement, maxChildren = 0) { this.el = el; this.maxChildren = maxChildren; }
  clear() { this.el.textContent = ""; }
  write(text: string, cls = "", mono = false) {
    const atBottom = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 8;
    const span = document.createElement("span");
    if (cls) span.className = cls;
    if (mono) span.classList.add("m");
    span.textContent = text;
    this.el.appendChild(span);
    // bounded DOM: a long turn must not grow the pane without limit -
    // thousands of spans make every append slower and leak memory
    if (this.maxChildren && this.el.childElementCount > this.maxChildren) {
      const keep = Math.floor(this.maxChildren * 0.75);
      let excess = this.el.childElementCount - keep;
      while (excess-- > 0 && this.el.firstChild) this.el.removeChild(this.el.firstChild);
    }
    if (this.el === chat.el) pinChatBottom();
    else if (atBottom) this.el.scrollTop = this.el.scrollHeight;
  }
  line(text = "", cls = "", mono = false) {
    this.write(text + "\n", cls, mono);
  }
  // A markdown block: a <div class="md"> that is re-rendered from the
  // accumulated raw text on append (used for streaming replies). The first
  // paint is synchronous; later appends are coalesced (see pendingMd) so a
  // token flood cannot block the renderer main thread.
  mdBlock(): { append: (text: string) => void; el: HTMLElement } {
    const div = document.createElement("div");
    div.className = "md";
    let acc = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const render = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      pendingMd.delete(entry);
      div.innerHTML = mdToHtml(acc);
      if (this.el === chat.el) pinChatBottom();
      else if (this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 8)
        this.el.scrollTop = this.el.scrollHeight;
    };
    const entry = {
      flush: render,
      cancel: () => { if (timer !== null) clearTimeout(timer); timer = null; pendingMd.delete(entry); },
    };
    this.el.appendChild(div);
    render();
    // markdown links open in the OS browser, never inside the app window
    div.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a");
      if (!a) return;
      const href = a.getAttribute("href") ?? "";
      if (!/^(https?:|mailto:)/i.test(href)) return;
      e.preventDefault();
      // recorded for CDP tests (window.api is a frozen contextBridge object,
      // so it cannot be stubbed from the page)
      (window as any).__mdOpenRequests = (window as any).__mdOpenRequests ?? [];
      (window as any).__mdOpenRequests.push(href);
      window.api?.openExternal(href);
    });
    return {
      append: (text: string) => {
        acc += text;
        if (timer === null) {
          timer = setTimeout(render, MD_RENDER_MS);
          pendingMd.add(entry);
        }
      },
      el: div,
    };
  }
}

const chat = new Pane($("chat"));
// "pinned to bottom" flag for the chat, driven by USER intent only:
// wheel/touch/keys unpinned it, scrolling back to the bottom re-pins it.
// Measuring the gap after an append is unreliable — the browser clamps
// scrollTop asynchronously after a layout change, so a synchronous check
// sees a stale scrollTop (e.g. still 0) and would freeze auto-scroll as
// soon as content overflows.
let chatPinned = true;
(window as any).__chatPinned = () => chatPinned; // for CDP tests
// force layout before assigning scrollTop: assigning to the pre-layout
// scrollHeight gets clamped to the old max, leaving the view one frame
// behind whenever the append grew the content
function pinChatBottom() {
  if (!chatPinned) return;
  void chat.el.offsetHeight;
  chat.el.scrollTop = chat.el.scrollHeight;
}
{
  const gap = () => chat.el.scrollHeight - chat.el.scrollTop - chat.el.clientHeight;
  chat.el.addEventListener("wheel", () => { chatPinned = gap() < 8; }, { passive: true });
  chat.el.addEventListener("touchmove", () => { chatPinned = gap() < 8; }, { passive: true });
  chat.el.addEventListener("keydown", (e) => {
    if (["ArrowUp", "PageUp", "Home"].includes(e.key)) chatPinned = false;
    if (["ArrowDown", "PageDown", "End"].includes(e.key)) chatPinned = gap() < 8;
  });
  chat.el.addEventListener("scroll", () => { if (gap() < 8) chatPinned = true; });
}
// log panes are bounded: a build or a long turn streams thousands of lines,
// unbounded DOM would slow every append down and grow memory without limit
const activity = new Pane($("tab-activity"), 4000);
const thinking = new Pane($("tab-thinking"), 4000);
const commands = new Pane($("tab-commands"), 4000);
const docs = new Pane($("tab-docs"), 4000);
const planView = $("tab-plan");

// ------------------------------------------------------------------- state
const S = {
  root: null as string | null,
  pendingRoot: null as string | null, // project picked while the backend was not ready
  taskTypes: [] as string[],
  effort: "medium",
  mode: 0, // 0 = single agent, 1 = plan & subtasks
  busy: false,
  ctxMax: 131072,
  ctxTokens: 0,
  ctxExact: false,
  compacting: false,
  compressThreshold: 0.95,
  compressTarget: 0.5,
  config: null as Record<string, any> | null,
  state: "idle",
  stateDetail: "",
  stateSince: 0,
  thinkChars: 0,
  block: null as string | null,
  blockFirst: false,
  mdBlock: null as { append: (text: string) => void; el: HTMLElement } | null,
  pendingDocs: new Map<string, string>(),
  planDict: null as Record<string, any> | null,
  images: [] as { name: string; dataUrl: string }[],
  skills: [] as { name: string; description: string; path: string; source: string }[],
  pendingSkill: null as string | null, // skill pinned via the "/" picker, sent with the next prompt
};

// --------------------------------------------------------------- rpc client
let nextId = 0;
const pending = new Map<number, (r: any) => void>();
window.api.onReply((msg: ReplyMsg) => {
  const cb = pending.get(msg.id);
  if (!cb) return;
  pending.delete(msg.id);
  if (msg.error) cb({ __error: msg.error });
  else cb(msg.result);
});

function call(method: string, params: Record<string, any> = {}, opts: { waitReady?: boolean } = {}): Promise<any> {
  const id = ++nextId;
  (window as any).__sendHook?.(method, params); // CDP-test hook
  return new Promise((resolve) => {
    const send = () => {
      const p = window.api.send({ id, method, params });
      if (p && typeof p.catch === "function") {
        p.catch((e: any) => {
          if (pending.has(id)) { pending.delete(id); resolve({ __error: `backend not connected (${e?.message ?? e})` }); }
        });
      }
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); resolve({ __error: "request timed out" }); }
      }, 120000);
    };
    pending.set(id, resolve);
    // the dialog may be opened while the backend is still starting (boot):
    // wait for a connection URL before sending, so the first RPCs succeed
    if (opts.waitReady) {
      const deadline = Date.now() + 35000;
      const poll = async () => {
        const u = await window.api.getBackendUrl().catch(() => null);
        if (u) send();
        else if (Date.now() < deadline) setTimeout(poll, 300);
        else send(); // give up waiting; the send's own error/timeout applies
      };
      void poll();
    } else send();
  });
}

// ------------------------------------------------------------------- status
const STATE_TEXT: Record<string, string> = {
  waiting_model: "Waiting",
  running_tool: "Running tool",
  waiting_user: "Waiting for your approval",
  idle: "Idle",
};

function setState(state: string, detail: string) {
  S.state = state;
  S.stateDetail = detail;
  S.stateSince = Date.now();
  tick();
}

function tick() {
  let text = STATE_TEXT[S.state] ?? S.state;
  if (S.state !== "idle") {
    if (S.stateDetail) text += `: ${S.stateDetail}`;
    text += `  (${Math.floor((Date.now() - S.stateSince) / 1000)}s)`;
    if (S.state === "waiting_model" && S.thinkChars) text += `  thinking ${S.thinkChars} chars`;
  }
  $("state-label").textContent = text;
}
setInterval(tick, 1000);

function setCtxBar(tokens: number, max: number, exact: boolean) {
  const pct = Math.min(100, Math.round((tokens / Math.max(1, max)) * 100));
  $("ctx-fill").style.width = pct + "%";
  const mark = exact ? "" : "~";
  $("ctx-text").textContent = tokens
    ? `context ${mark}${fmtTok(tokens)} / ${fmtTok(max)} (${pct}%)`
    : `context 0 / ${fmtTok(max)}`;
  S.ctxTokens = tokens;
  S.ctxExact = exact;
  updateCompactBtn();
  $("ctx-bar").title =
    `Current cache length: ${tokens.toLocaleString()} tokens (${exact ? "reported by the server" : "local estimate"})\n` +
    `Configured maximum (context.max_tokens): ${max.toLocaleString()}\n` +
    `Compression starts at ${Math.round(S.compressThreshold * 100)}% = ${Math.round(max * S.compressThreshold).toLocaleString()} tokens` +
    ` and shrinks to ${Math.round(S.compressTarget * 100)}%.`;
}

function refreshContextEstimate() {
  call("context_estimate").then((r) => {
    if (r && !r.__error) setCtxBar(r.tokens, r.max_tokens, false);
  });
}

async function refreshServerInfo() {
  const btn = $("server-ctx-btn");
  btn.textContent = "server cache: checking...";
  btn.className = "flat";
  btn.title = "";
  const r = await call("context_info");
  if (r && r.__error) { btn.textContent = "server cache: ?"; return; }
  const info = r.context;
  const mx = r.configured_max;
  if (!info.loaded && !info.model_max) {
    btn.textContent = "server cache: unknown";
    btn.title = `${r.context_text}\nClick to retry.`;
    return;
  }
  const parts: string[] = [];
  if (info.loaded) parts.push(`server cache ${fmtTok(info.loaded)}` + (info.loaded_is_configured ? " (configured)" : ""));
  if (info.model_max) parts.push(`model max ${fmtTok(info.model_max)}`);
  btn.textContent = parts.join(" | ");
  const tip = [r.context_text, `Configured context.max_tokens: ${mx.toLocaleString()}`];
  if (info.loaded && mx > info.loaded) {
    btn.className = "flat bad";
    tip.push("WARNING: the configured maximum is larger than the server's cache, so compression would start " +
      "too late and requests may be truncated. Settings > Context & agent > Detect.");
  } else if (info.loaded && mx !== info.loaded) {
    btn.className = "flat warn";
    tip.push("The configured maximum is smaller than the server's cache (safe, but part of it is unused). " +
      "Settings > Context & agent > Detect.");
  }
  tip.push("Click to refresh.");
  btn.title = tip.join("\n");
}

function updateCompactBtn() {
  const btn = $("compact-btn") as HTMLButtonElement;
  const over = S.ctxTokens >= S.ctxMax * S.compressThreshold;
  btn.disabled = S.busy || S.compacting || !S.root || S.ctxTokens === 0;
  btn.classList.toggle("busy", S.compacting);
  btn.title = S.compacting
    ? "Compacting context…"
    : `Compact context now (summarise the older history to free up space)\n` +
      `Current: ${S.ctxTokens.toLocaleString()} / ${S.ctxMax.toLocaleString()} tokens` +
      (over ? "\nWARNING: at/above the automatic compression threshold." : "") +
      (S.ctxTokens === 0 ? "\nNothing to compact (empty session)." : "");
}

async function compactContext() {
  if (S.busy || S.compacting) return;
  const est = S.ctxExact ? "" : "~";
  const ok = await confirmModal("Compact context",
    `Summarise the older history now to free up context space?\n\n` +
    `Current: ${est}${S.ctxTokens.toLocaleString()} / ${S.ctxMax.toLocaleString()} tokens` +
    ` (automatic compression starts at ${Math.round(S.compressThreshold * 100)}%).\n` +
    `This calls the model once and takes a few seconds.`);
  if (!ok) return;
  S.compacting = true;
  updateCompactBtn();
  chat.line(`\n[compact: summarising older context…]`, "c-warn");
  const r = await call("compact_context");
  S.compacting = false;
  if (r && r.__error) {
    chat.line(`\n[compact failed] ${r.__error}`, "c-error");
  } else {
    setCtxBar(r.after, r.max_tokens, false);
  }
  updateCompactBtn();
  void refreshContextEstimate();
}

// ------------------------------------------------------------------ toolbar
function setBusy(busy: boolean) {
  S.busy = busy;
  ($("send-btn") as HTMLButtonElement).disabled = busy;
  ($("stop-btn") as HTMLButtonElement).disabled = !busy;
  ($("input") as HTMLTextAreaElement).readOnly = busy;
  // the per-prompt resend icons are created while the chat is (re)rendered, so
  // their enabled state is refreshed here rather than only at creation time
  document.querySelectorAll<HTMLButtonElement>("#chat .msg-resend")
    .forEach((b) => { b.disabled = busy; });
  updateCompactBtn();
}

function reloadTaskTypes() {
  const sel = $("task-combo") as HTMLSelectElement;
  const cur = sel.value;
  sel.innerHTML = "<option>(auto)</option>" + S.taskTypes.map((n) => `<option>${n}</option>`).join("");
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function savedProjectFor(root: string): SavedProject | null {
  const key = normalizeProjPath(root);
  return loadProjects().find((p) => normalizeProjPath(p.path) === key) ?? null;
}

async function openProject(root: string, sessionId: string | null = null) {
  const r = await call("open_project", { root, session_id: sessionId });
  if (r && r.__error) { chat.line(`\n[error] open project: ${r.__error}`, "c-error"); return; }
  if (backendDown) {
    backendDown = false;
    const banner = document.getElementById("backend-banner");
    if (banner) banner.remove();
  }
  S.root = r.root;
  S.taskTypes = r.task_types;
  S.effort = r.effort;
  S.ctxMax = r.config?.context?.max_tokens ?? S.ctxMax;
  S.compressThreshold = r.config?.context?.compress_threshold ?? 0.95;
  S.compressTarget = r.config?.context?.compress_target ?? 0.5;
  S.config = r.config;
  S.ctxTokens = 0;
  S.ctxExact = false;
  let saved = savedProjectFor(r.root);
  if (!saved) {
    // a project opened outside the dialog (e.g. --root at boot): remember it
    // under its folder name so it can be re-opened by name next time. The
    // mode follows the connection: the path is on the machine the backend
    // runs on (this machine in local mode, the server in remote mode).
    const connMode = (await window.api.getConnMode().catch(() => "local")) as "local" | "remote";
    saved = { name: r.root.split(/[\\/]/).filter(Boolean).pop() ?? r.root, mode: connMode, path: r.root };
    rememberProject(saved.name, saved.mode, saved.path);
  }
  setLastProjectName(saved.name);
  // the open project's path lives in the title bar, not on the Project button
  $("titlebar-name").textContent = `Coder Agent: ${r.root}`;
  $("root-label").title = `${saved ? saved.name + " (" + saved.mode + ")\n" : ""}${r.root}`;
  document.title = `Coder Agent: ${r.root}`;
  ($("effort-combo") as HTMLSelectElement).value = S.effort;
  // the last-project record is only meaningful for local paths; in remote mode
  // the project lives on the server machine (remembered by name in localStorage)
  window.api.getConnMode().then((m) => { if (m === "local") window.api.setLastProject(r.root); }).catch(() => {});
  reloadTaskTypes();
  void refreshSkills();
  resetViews();
  await replaySession();
  await refreshTurnList();
  await refreshSessionList();
  refreshContextEstimate();
  refreshServerInfo();
  closeAllFileTabs();
  void refreshFileTree();
}

function resetViews() {
  dropMd(); // cancel pending markdown renders: their blocks are about to be cleared
  chat.clear(); activity.clear(); thinking.clear(); docs.clear();
  planView.innerHTML = "";
  S.planDict = null;
  S.pendingDocs.clear();
  S.block = null;
  S.mdBlock = null;
  S.thinkChars = 0;
  toolBlocks.clear();
  $("llm-label").textContent = "";
  setState("idle", "");
}

// ------------------------------------------------------- chat rendering
// run_command gets a dedicated block: the command rendered like a markdown
// code fence (bash-highlighted), the result in its own pane, both collapsible
// via <details> when long. Other tools stay on a single plain line.
const CMD_COLLAPSE_CHARS = 120;
const OUT_COLLAPSE_LINES = 12;
const OUT_COLLAPSE_CHARS = 800;
const toolBlocks = new Map<string, { out: HTMLElement; placeholder: HTMLElement }>();

function hlCode(text: string, lang: string): string {
  const L = lang && hljs.getLanguage(lang) ? lang : "plaintext";
  return hljs.highlight(text, { language: L, ignoreIllegals: true }).value;
}

// GitHub-style copy icon (two overlapping rectangles) + a check for success
const COPY_ICON = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill-rule="evenodd" d="M2 2.75A.75.75 0 0 1 2.75 2h4.5a.75.75 0 0 1 0 1.5h-4.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-4.5a.75.75 0 0 1 1.5 0v4.5A1.75 1.75 0 0 1 11.25 14h-8.5A1.75 1.75 0 0 1 1 12.25v-8.5c0-.138.112-.25.25-.25Zm6.5 0a.75.75 0 0 1 .75-.75h4.5c.966 0 1.75.784 1.75 1.75v4.5a.75.75 0 0 1-1.5 0v-4.5a.25.25 0 0 0-.25-.25h-4.5a.75.75 0 0 1-.75-.75ZM3.25 5.5a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1-.75-.75Zm0 2.5a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1-.75-.75Zm0 2.5a.75.75 0 0 1 .75-.75h2.25a.75.75 0 0 1 0 1.5h-2.25a.75.75 0 0 1-.75-.75Z"/></svg>`;
const CHECK_ICON = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill-rule="evenodd" d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>`;

function chatTool(name: string, args: Record<string, any>, agent = "main", id?: string) {
  const who = agent === "main" ? "" : `[${agent}] `;
  if (name !== "run_command") {
    chat.line(`\n> ${who}${name}  ${short(argsSummary(name, args), 160)}`, "c-tool", true);
    S.block = null;
    S.mdBlock = null;
    return;
  }
  const cmd = String(args.command ?? "");
  const lines = cmd.split("\n");
  const collapsed = cmd.length > CMD_COLLAPSE_CHARS || lines.length > 1;
  const div = document.createElement("div");
  div.className = "tool";
  const cmdHtml = hlCode(cmd, "bash");
  if (collapsed) {
    div.innerHTML = `<details class="tool-cmd-d"><summary class="c-tool m">$ ${esc(short(lines[0], 100))}` +
      (lines.length > 1 ? ` …(${lines.length} lines)` : "") +
      `</summary><pre class="tool-cmd"><code>${cmdHtml}</code></pre></details>`;
  } else {
    // the pre scrolls horizontally on its own; the button lives on the wrapper
    // so it stays pinned to the right edge when the scrollbar is dragged
    div.innerHTML = `<div class="tool-cmd-wrap"><pre class="tool-cmd"><span class="c-tool">$ </span><code>${cmdHtml}</code></pre></div>`;
  }
  // copy button: copies ONLY the command (never the output), for re-running locally
  const copyBtn = document.createElement("button");
  copyBtn.className = "tool-copy";
  copyBtn.title = "Copy command";
  copyBtn.innerHTML = COPY_ICON;
  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(cmd).then(() => {
      copyBtn.innerHTML = CHECK_ICON;
      setTimeout(() => { copyBtn.innerHTML = COPY_ICON; }, 1200);
    }).catch(() => {
      copyBtn.classList.add("bad");
      setTimeout(() => { copyBtn.classList.remove("bad"); }, 1200);
    });
  });
  if (collapsed) {
    (div.querySelector("summary") as HTMLElement).appendChild(copyBtn);
  } else {
    (div.querySelector(".tool-cmd-wrap") as HTMLElement).appendChild(copyBtn);
  }
  const out = document.createElement("div");
  out.className = "tool-out";
  const ph = document.createElement("span");
  ph.className = "tool-ph";
  ph.textContent = "running…";
  out.appendChild(ph);
  div.appendChild(out);
  chat.el.appendChild(div);
  S.block = null;
  S.mdBlock = null;
  if (id) toolBlocks.set(id, { out, placeholder: ph });
}

function chatResult(ok: boolean, text: string, id?: string) {
  const block = id ? toolBlocks.get(id) : undefined;
  if (!block) {
    chat.line("  " + short(text, 300), ok ? "c-muted" : "c-error", true);
    return;
  }
  if (id) toolBlocks.delete(id);
  const t = String(text);
  const lines = t.split("\n");
  const m = /^exit code: (-?\d+)/.exec(t);
  const exitOk = ok && m && m[1] === "0";
  const out = block.out;
  out.innerHTML = "";
  if (m) {
    const head = document.createElement("div");
    head.className = `tool-exit ${exitOk ? "c-ok" : "c-error"}`;
    head.textContent = lines[0];
    out.appendChild(head);
  }
  const body = lines.slice(m ? 1 : 0).join("\n").replace(/\n+$/, "");
  if (body) {
    const long = lines.length > OUT_COLLAPSE_LINES || t.length > OUT_COLLAPSE_CHARS;
    if (long) {
      const det = document.createElement("details");
      det.className = "tool-out-d";
      const sum = document.createElement("summary");
      sum.className = "c-muted m";
      sum.textContent = `${body.split("\n").length} lines of output`;
      const pre = document.createElement("pre");
      pre.textContent = body;
      det.appendChild(sum);
      det.appendChild(pre);
      out.appendChild(det);
    } else {
      const pre = document.createElement("pre");
      pre.textContent = body;
      out.appendChild(pre);
    }
  }
  pinChatBottom();
}


// A user prompt in the chat: shown EXACTLY as typed - no markdown parsing, so
// single newlines, indentation, '#' and '*' stay literal (#chat is pre-wrap).
// A resend icon follows the text: clicking it rewinds to this turn (this turn
// and everything after it are discarded) and runs the same prompt again.
const RESEND_ICON = "↻";

function chatUserPrompt(prompt: string, turnId: string, taskType: string) {
  const div = document.createElement("div");
  div.className = "user-msg";
  div.textContent = prompt;
  if (turnId) {
    const btn = document.createElement("button");
    btn.className = "msg-resend";
    btn.textContent = RESEND_ICON;
    btn.title = "Re-send from here: discard this turn and everything after it, then run this prompt again";
    btn.disabled = S.busy;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void resendTurn(turnId, prompt, taskType);
    });
    div.appendChild(btn);
  }
  chat.el.appendChild(div);
  pinChatBottom();
}

function renderTurn(t: { id?: string; prompt: string; task_type: string; messages: any[]; status: string; created?: number; skill?: string }) {
  chat.line(`\nYou  [${t.task_type}]${t.skill ? `  ⚡ ${t.skill}` : ""}${t.created ? "  " + stampOf(t.created) : ""}`, "c-user");
  chatUserPrompt(t.prompt, t.id ?? "", t.task_type);
  for (const m of t.messages) {
    if (m.role === "assistant") {
      if (m.content) {
        // m.ts is set for new sessions; old saved sessions fall back to the turn's start time
        chat.line(`\nAssistant${m.ts ? "  " + stampOf(m.ts) : t.created ? "  " + stampOf(t.created) : ""}`, "c-ok b");
        chat.mdBlock().append(String(m.content).replace(/^\n+/, ""));
      }
      for (const tc of m.tool_calls ?? []) {
        let args: any = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch { args = { raw: tc.function.arguments }; }
        chatTool(tc.function.name, typeof args === "object" && args ? args : {}, "main", tc.id);
      }
    } else if (m.role === "tool") {
      const c = m.content ?? "";
      chatResult(!c.startsWith("ERROR") && !c.startsWith("DENIED") && !c.startsWith("REJECTED"), c, m.tool_call_id);
    }
  }
  chat.line(`-- ${t.status} --`, "c-muted");
}

async function replaySession() {
  const r = await call("session_detail");
  if (!r || r.__error) return;
  for (const t of r.turns) renderTurn(t);
  chat.el.scrollTop = chat.el.scrollHeight;
}

// ------------------------------------------------- left panels (turns / sessions)
async function refreshTurnList() {
  const r = await call("session_turns");
  if (!r || r.__error) return;
  const ul = $("turn-list");
  (ul as any).__turns = r.turns;
  ul.innerHTML = "";
  for (const t of r.turns) {
    const li = document.createElement("li");
    li.dataset.id = t.id;
    li.title = t.prompt;
    const skillTag = t.skill ? ` ⚡${t.skill}  ` : "";
    li.textContent = t.active
      ? `${t.index}. [${t.status}] ${skillTag}${short(t.prompt, 60)}`
      : `(branch) [${t.status}] ${skillTag}${short(t.prompt, 54)}`;
    if (!t.active) li.classList.add("branch");
    ul.appendChild(li);
  }
}

async function refreshSessionList() {
  const r = await call("session_summaries");
  if (!r || r.__error) return;
  const ul = $("session-list");
  ul.innerHTML = "";
  let lastClicked: HTMLElement | null = null;
  for (const s of r.sessions) {
    const when = new Date(s.updated * 1000);
    const stamp = `${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")} ` +
      `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
    const li = document.createElement("li");
    li.textContent = `${s.id === r.current ? "● " : ""}${stamp}  ${s.title || "(empty)"}`;
    li.title = `${s.title}\n${s.turns} turn(s), last status: ${s.status}\n${s.id}`;
    if (s.id === r.current) li.classList.add("current");
    li.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey) {
        li.classList.toggle("selected");
      } else if (e.shiftKey && lastClicked) {
        const items = Array.from(ul.children) as HTMLElement[];
        const a = items.indexOf(lastClicked), b = items.indexOf(li);
        for (const it of items.slice(Math.min(a, b), Math.max(a, b) + 1)) it.classList.add("selected");
      } else {
        for (const it of ul.children) it.classList.remove("selected");
        li.classList.add("selected");
      }
      lastClicked = li;
    });
    li.addEventListener("dblclick", () => {
      if (S.busy || s.id === r.current) return;
      openProject(S.root!, s.id).then(() => switchLeftTab("turns"));
    });
    li.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();  // the document-level handler would hide the menu right away
      const sel = Array.from(ul.querySelectorAll("li.selected")).map((el) => (el as HTMLElement).dataset.id!);
      if (!sel.includes(s.id)) {
        for (const it of ul.children) it.classList.remove("selected");
        li.classList.add("selected");
        sel.push(s.id);
      }
      showMenu(e.clientX, e.clientY, [
        { label: "Open", enabled: !S.busy && s.id !== r.current,
          fn: () => openProject(S.root!, s.id).then(() => switchLeftTab("turns")) },
        { label: sel.length > 1 ? `Delete ${sel.length} selected sessions...` : "Delete session...",
          enabled: !S.busy, fn: () => deleteSessions(sel) },
      ]);
    });
    li.dataset.id = s.id;
    ul.appendChild(li);
  }
}

async function deleteSessions(ids: string[]) {
  const n = ids.length;
  const ok = await confirmModal("Delete session" + (n > 1 ? "s" : ""),
    `Delete ${n} session${n > 1 ? "s" : ""} and their file snapshots?\n` +
    "Files in the project are not touched, but these sessions can no longer be rewound.");
  if (!ok) return;
  const r = await call("delete_sessions", { session_ids: ids });
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  if (r.new_session) {
    // the current session was deleted: the backend started a fresh one
    resetViews();
    await refreshTurnList();
    await refreshSessionList();
    refreshContextEstimate();
    chat.line("\n[new session started]", "c-muted");
  } else {
    await refreshSessionList();
  }
}

// ------------------------------------------------- file tree (left pane)
// Lazy tree of the project (VS Code explorer style): one level per click,
// loaded through the file_tree RPC (works for local and remote backends).

async function loadTreeLevel(container: HTMLElement, relPath: string, depth: number) {
  const r = await call("file_tree", { path: relPath });
  if (r && r.__error) {
    const err = document.createElement("div");
    err.className = "tree-err";
    err.textContent = r.__error;
    container.appendChild(err);
    return;
  }
  for (const e of r.entries) {
    const row = document.createElement("div");
    row.className = "tree-row" + (e.dir ? " dir" : "") + (e.changed ? " changed" : "");
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.title = (relPath ? relPath + "/" : "") + e.name + (e.changed ? "\nmodified in this session" : "");
    const ico = document.createElement("span");
    ico.className = "tree-ico";
    ico.textContent = e.dir ? (e.changed ? "📂" : "📁") : (e.changed ? "✎" : "📄");
    row.appendChild(ico);
    const name = document.createElement("span");
    name.textContent = e.name;
    row.appendChild(name);
    if (e.changed) {
      const dot = document.createElement("span");
      dot.className = "tree-dot";
      dot.title = "modified in this session";
      row.appendChild(dot);
    }
    container.appendChild(row);
    if (e.dir) {
      // arrow toggles the (lazily created) child container; dirs that contain
      // changed files are auto-expanded so they are never hidden
      const arrow = document.createElement("span");
      arrow.className = "tree-arrow";
      const open = e.changed;
      arrow.textContent = open ? "▾" : "▸";
      row.insertBefore(arrow, ico);
      const child = document.createElement("div");
      child.className = "tree-children" + (open ? "" : " hidden");
      container.appendChild(child);
      let loaded = false;
      if (open) {
        loaded = true;
        void loadTreeLevel(child, relPath ? relPath + "/" + e.name : e.name, depth + 1);
      }
      row.addEventListener("click", async () => {
        const hidden = child.classList.toggle("hidden");
        arrow.textContent = hidden ? "▸" : "▾";
        if (!hidden && !loaded) {
          loaded = true;
          await loadTreeLevel(child, relPath ? relPath + "/" + e.name : e.name, depth + 1);
        }
      });
    } else {
      row.addEventListener("click", () => {
        for (const el of document.querySelectorAll(".tree-row.sel")) el.classList.remove("sel");
        row.classList.add("sel");
        void openFileTab(relPath ? relPath + "/" + e.name : e.name);
      });
    }
  }
}

async function refreshFileTree() {
  const root = $("file-tree");
  root.innerHTML = "";
  if (!S.root) { root.innerHTML = '<div class="muted" style="padding:8px">no project open</div>'; return; }
  await loadTreeLevel(root, "", 0);
}

// ------------------------------------------------- file editor (mid pane)
// Clicking a file in the Files tree opens it in an editable tab next to Chat
// (VS Code style): a dirty tab shows a dot that turns into a close "x" on
// hover; Ctrl+S saves the active file through the save_file RPC.
type EditorFile = {
  path: string;
  saved: string; // content as last saved on disk
  tabEl: HTMLElement;
  paneEl: HTMLElement;
  ta: HTMLTextAreaElement;
  gutter: HTMLElement;
  dirty: boolean;
};
const S_EDIT = {
  files: new Map<string, EditorFile>(),
  order: [] as string[],
  active: null as string | null,
};

// path === null shows the Chat view; otherwise activates that file's pane
function showMidView(path: string | null) {
  const chatBtn = document.querySelector('#mid-tabs .tab[data-midtab="chat"]') as HTMLElement;
  const isChat = path === null;
  $("chat").classList.toggle("hidden", !isChat);
  $("editor-view").classList.toggle("hidden", isChat);
  chatBtn.classList.toggle("active", isChat);
  if (isChat) {
    S_EDIT.active = null;
    for (const f of S_EDIT.files.values()) {
      f.paneEl.classList.add("hidden");
      f.tabEl.classList.remove("active");
    }
    return;
  }
  const ef = S_EDIT.files.get(path);
  if (!ef) return;
  S_EDIT.active = path;
  for (const f of S_EDIT.files.values()) {
    f.paneEl.classList.toggle("hidden", f.path !== path);
    f.tabEl.classList.toggle("active", f.path === path);
  }
  $("editor-file-label").textContent = path;
  updateGutter(ef);
  updateEditorStatus(ef);
  ef.ta.focus();
}

function updateGutter(ef: EditorFile) {
  const lines = ef.ta.value.split("\n").length;
  if (ef.gutter.dataset.lines !== String(lines)) {
    ef.gutter.dataset.lines = String(lines);
    let s = "";
    for (let i = 1; i <= lines; i++) s += i + "\n";
    ef.gutter.textContent = s;
  }
  ef.gutter.scrollTop = ef.ta.scrollTop;
}

function updateEditorStatus(ef: EditorFile) {
  const st = $("editor-status");
  st.textContent = ef.dirty ? "modified - Ctrl+S to save" : "saved";
  st.classList.toggle("dirty", ef.dirty);
}

function setDirty(ef: EditorFile) {
  const dirty = ef.ta.value !== ef.saved;
  if (dirty === ef.dirty) return;
  ef.dirty = dirty;
  ef.tabEl.classList.toggle("dirty", dirty);
  ef.tabEl.title = dirty ? `${ef.path} (unsaved changes)` : ef.path;
  if (S_EDIT.active === ef.path) updateEditorStatus(ef);
}

async function openFileTab(relPath: string) {
  const existing = S_EDIT.files.get(relPath);
  if (existing) { showMidView(relPath); return; }
  const r = await call("file_content", { path: relPath });
  if (!r || r.__error) {
    chat.line(`[editor] cannot open ${relPath}: ${(r && r.__error) || "error"}`, "c-error");
    return;
  }
  const tab = document.createElement("button");
  tab.className = "tab etab";
  tab.title = relPath;
  const name = document.createElement("span");
  name.className = "ename";
  name.textContent = relPath.split("/").pop() ?? relPath;
  const dot = document.createElement("span");
  dot.className = "edot";
  dot.textContent = "\u25cf"; // shown while dirty
  const close = document.createElement("span");
  close.className = "eclose";
  close.textContent = "\u00d7"; // shown on hover (replaces the dot when dirty)
  close.title = "Close this file";
  tab.append(name, dot, close);
  tab.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).classList.contains("eclose")) { void closeFileTab(relPath); return; }
    showMidView(relPath);
  });
  tab.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation(); // the document-level handler would hide the menu right away
    showMenu(e.clientX, e.clientY, [
      { label: "Close", fn: () => void closeFileTab(relPath) },
      { label: "Close all", fn: () => closeAllFilesInteractive() },
    ]);
  });
  $("editor-tabs").appendChild(tab);

  const pane = document.createElement("div");
  pane.className = "editor-pane hidden";
  const gutter = document.createElement("div");
  gutter.className = "editor-gutter mono";
  const ta = document.createElement("textarea");
  ta.className = "editor-ta mono";
  ta.spellcheck = false;
  ta.value = r.content;
  pane.append(gutter, ta);
  $("editor-body").appendChild(pane);

  const ef: EditorFile = { path: relPath, saved: r.content, tabEl: tab, paneEl: pane, ta, gutter, dirty: false };
  S_EDIT.files.set(relPath, ef);
  S_EDIT.order.push(relPath);
  ta.addEventListener("input", () => { setDirty(ef); updateGutter(ef); });
  ta.addEventListener("scroll", () => { gutter.scrollTop = ta.scrollTop; });
  ta.addEventListener("keydown", (e) => {
    // Tab indents instead of moving focus out of the editor
    if (e.key === "Tab") {
      e.preventDefault();
      ta.setRangeText("  ", ta.selectionStart, ta.selectionEnd, "end");
      setDirty(ef);
      updateGutter(ef);
    }
  });
  showMidView(relPath);
}

async function closeFileTab(relPath: string) {
  const ef = S_EDIT.files.get(relPath);
  if (!ef) return;
  if (ef.dirty && !confirm(`${relPath} has unsaved changes.\nClose anyway and discard them?`)) return;
  ef.tabEl.remove();
  ef.paneEl.remove();
  S_EDIT.files.delete(relPath);
  S_EDIT.order = S_EDIT.order.filter((p) => p !== relPath);
  if (S_EDIT.active === relPath) {
    const last = S_EDIT.order[S_EDIT.order.length - 1];
    showMidView(last ?? null);
  }
}

// discard everything (project switch / new session: the files belong elsewhere)
function closeAllFileTabs() {
  for (const ef of S_EDIT.files.values()) { ef.tabEl.remove(); ef.paneEl.remove(); }
  S_EDIT.files.clear();
  S_EDIT.order = [];
  S_EDIT.active = null;
  $("editor-file-label").textContent = "";
  $("editor-status").textContent = "";
  $("editor-status").classList.remove("dirty");
  showMidView(null); // back to Chat: no file is open anymore
}

// "Close all" from the tab context menu: ask once before dropping unsaved work
function closeAllFilesInteractive() {
  const dirty = [...S_EDIT.files.values()].filter((f) => f.dirty);
  if (dirty.length && !confirm(`Discard unsaved changes in ${dirty.length} file(s)?\n` + dirty.map((f) => f.path).join("\n"))) return;
  closeAllFileTabs();
}

async function saveFile(ef: EditorFile) {
  if (!ef.dirty) { updateEditorStatus(ef); return; }
  const r = await call("save_file", { path: ef.path, content: ef.ta.value });
  if (!r || r.__error) {
    const st = $("editor-status");
    st.textContent = `save failed: ${(r && r.__error) || "error"}`;
    st.classList.add("dirty");
    return;
  }
  ef.saved = ef.ta.value;
  setDirty(ef);
  const now = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  $("editor-status").textContent = `saved ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`;
  $("editor-status").classList.remove("dirty");
}

async function reloadActiveFile() {
  const ef = S_EDIT.active ? S_EDIT.files.get(S_EDIT.active) : null;
  if (!ef) return;
  if (ef.dirty && !confirm(`${ef.path} has unsaved changes.\nReload from disk and discard them?`)) return;
  const r = await call("file_content", { path: ef.path });
  if (!r || r.__error) {
    $("editor-status").textContent = `reload failed: ${(r && r.__error) || "error"}`;
    return;
  }
  const pos = ef.ta.selectionStart;
  ef.saved = r.content;
  ef.ta.value = r.content;
  ef.ta.selectionStart = ef.ta.selectionEnd = Math.min(pos, r.content.length);
  ef.dirty = false;
  ef.tabEl.classList.remove("dirty");
  ef.tabEl.title = ef.path;
  updateGutter(ef);
  updateEditorStatus(ef);
}

// after a turn (or a rewind) the agent may have changed files we have open:
// silently refresh the clean ones; dirty (user-edited) tabs are never touched
async function refreshOpenFiles() {
  for (const ef of S_EDIT.files.values()) {
    if (ef.dirty) continue;
    const r = await call("file_content", { path: ef.path });
    if (!r || r.__error || r.content === ef.saved) continue;
    ef.saved = r.content;
    ef.ta.value = r.content;
    updateGutter(ef);
    if (S_EDIT.active === ef.path) updateEditorStatus(ef);
  }
}

// Ctrl+S / Cmd+S saves the active file from anywhere in the window
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "s" && S_EDIT.active) {
    e.preventDefault();
    const ef = S_EDIT.files.get(S_EDIT.active);
    if (ef) void saveFile(ef);
  }
});

// ------------------------------------------------- context menu + modal
function showMenu(x: number, y: number, items: { label: string; enabled?: boolean; fn?: () => void }[]) {
  const menu = $("ctxmenu");
  menu.innerHTML = "";
  for (const it of items) {
    const el = document.createElement("div");
    el.className = "item" + (it.enabled === false ? " disabled" : "");
    el.textContent = it.label;
    if (it.enabled !== false && it.fn) el.addEventListener("click", () => { hideMenu(); it.fn!(); });
    menu.appendChild(el);
  }
  menu.style.display = "block";
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - rect.width - 4) + "px";
  menu.style.top = Math.min(y, window.innerHeight - rect.height - 4) + "px";
}
function hideMenu() { $("ctxmenu").style.display = "none"; }
document.addEventListener("click", hideMenu);
document.addEventListener("contextmenu", (e) => {
  // close the menu unless the event is on the menu itself
  if (!(e.target as HTMLElement).closest("#ctxmenu")) hideMenu();
});
window.addEventListener("blur", hideMenu);

// Electron has no window.prompt (it silently returns null), so the projects
// dialog needs its own input modal. It is a separate overlay appended to the
// body, so it can stack on top of the projects dialog.
function promptModal(title: string, initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const bd = document.createElement("div");
    bd.className = "modal-backdrop stacked show";
    bd.innerHTML = `<div class="modal prompt"><div class="head"></div>` +
      `<div class="body"><input type="text" class="pinput"/></div>` +
      `<div class="foot"><button class="no">Cancel</button><button class="primary yes">OK</button></div></div>`;
    bd.querySelector(".head")!.textContent = title;
    const input = bd.querySelector<HTMLInputElement>(".pinput")!;
    input.value = initial;
    document.body.appendChild(bd);
    input.focus();
    input.select();
    const done = (v: string | null) => { bd.remove(); resolve(v); };
    bd.querySelector(".yes")!.addEventListener("click", () => done(input.value.trim() || null));
    bd.querySelector(".no")!.addEventListener("click", () => done(null));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") done(input.value.trim() || null);
      if (e.key === "Escape") done(null);
    });
  });
}

function confirmModal(title: string, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.innerHTML = `<div class="head"></div><div class="body"></div>` +
      `<div class="foot"><button class="no">Cancel</button><button class="primary yes">OK</button></div>`;
    modal.querySelector(".head")!.textContent = title;
    modal.querySelector(".body")!.textContent = text;
    $("modal-backdrop").classList.add("show");
    const done = (v: boolean) => { $("modal-backdrop").classList.remove("show"); resolve(v); };
    modal.querySelector(".yes")!.addEventListener("click", () => done(true));
    modal.querySelector(".no")!.addEventListener("click", () => done(false));
  });
}

function editPromptModal(title: string, info: string, prompt: string): Promise<{ prompt: string; keepBranch: boolean } | null> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.innerHTML =
      `<div class="head"></div>` +
      `<div class="body"><div class="info"></div><textarea></textarea>` +
      `<label class="check"><input type="checkbox" class="keep"/> Keep the discarded turns as an inactive branch (instead of deleting them)</label></div>` +
      `<div class="foot"><button class="no">Cancel</button><button class="primary yes">Run again</button></div>`;
    modal.querySelector(".head")!.textContent = title;
    modal.querySelector(".info")!.textContent = info;
    const ta = modal.querySelector("textarea")!;
    ta.value = prompt;
    $("modal-backdrop").classList.add("show");
    const done = (v: { prompt: string; keepBranch: boolean } | null) => {
      $("modal-backdrop").classList.remove("show");
      resolve(v);
    };
    modal.querySelector(".yes")!.addEventListener("click", () => {
      const p = ta.value.trim();
      if (!p) return;
      done({ prompt: p, keepBranch: (modal.querySelector(".keep") as HTMLInputElement).checked });
    });
    modal.querySelector(".no")!.addEventListener("click", () => done(null));
  });
}

// ------------------------------------------------- approval / plan / stage
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function diffHtml(text: string): string {
  return text.split("\n").map((ln) => {
    if (ln.startsWith("+") && !ln.startsWith("+++")) return `<span class="add">${esc(ln)}</span>`;
    if (ln.startsWith("-") && !ln.startsWith("---")) return `<span class="del">${esc(ln)}</span>`;
    if (ln.startsWith("@@")) return `<span class="hunk">${esc(ln)}</span>`;
    return esc(ln);
  }).join("\n");
}

function approvalDialog(req: Record<string, any>): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.className = "modal";
    const what = req.kind === "command" ? "Run command" : "Write file";
    modal.innerHTML =
      `<div class="head"></div>` +
      `<div class="body"><div class="diff"></div>` +
      `<div class="row"><label>Remember rule:</label><input type="text" class="rule"/><select class="scope"><option>project</option><option>user</option></select></div>` +
      `<input type="text" class="full feedback" placeholder="Optional feedback sent to the model when rejecting"/>` +
      `<div class="foot"><button class="reject">Reject</button><button class="allow">Allow once</button><button class="primary remember">Allow && remember rule</button></div>`;
    modal.querySelector(".head")!.textContent = `${what}: ${req.title ?? ""}`;
    modal.querySelector(".diff")!.innerHTML = diffHtml(req.detail ?? "");
    (modal.querySelector(".rule") as HTMLInputElement).value = req.suggested_rule ?? "";
    (modal.querySelector(".feedback") as HTMLInputElement).value = "";
    $("modal-backdrop").classList.add("show");
    const done = (resp: Record<string, any>) => { $("modal-backdrop").classList.remove("show"); resolve(resp); };
    modal.querySelector(".allow")!.addEventListener("click", () => done({ allow: true }));
    modal.querySelector(".remember")!.addEventListener("click", () => done({
      allow: true,
      remember_rule: (modal.querySelector(".rule") as HTMLInputElement).value.trim(),
      remember_scope: (modal.querySelector(".scope") as HTMLSelectElement).value,
    }));
    modal.querySelector(".reject")!.addEventListener("click", () => done({
      allow: false,
      feedback: (modal.querySelector(".feedback") as HTMLInputElement).value.trim(),
    }));
  });
}

function stageDialog(report: Record<string, any>): Promise<string> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.className = "modal";
    const subs: any[] = report.subtasks ?? [];
    let anyFailed = false;
    const rows = subs.map((s) => {
      const bad = ["failed", "skipped", "cancelled"].includes(s.status);
      anyFailed = anyFailed || bad;
      const cls = bad ? "c-error" : "c-ok";
      return `<div class="${cls} b">${esc(s.id)}  [${esc(s.status ?? "")}]  ${esc(s.title ?? "")}</div>` +
        `<div>${esc(s.summary || "(no summary)")}</div><div>&nbsp;</div>`;
    }).join("");
    modal.innerHTML =
      `<div class="head"></div>` +
      `<div class="body">${rows}` +
      `<div class="b">Files changed so far by this plan:</div><div class="diff"></div></div>` +
      `<div class="foot"><button class="stop">Stop here</button><button class="retry">Retry failed</button><button class="primary cont">Continue</button></div>`;
    modal.querySelector(".head")!.textContent = `Stage ${(report.index ?? 0) + 1}/${report.total ?? 0} finished`;
    modal.querySelector(".diff")!.textContent = (report.changed_files ?? []).join("\n") || "(none)";
    const cont = modal.querySelector(".cont") as HTMLButtonElement;
    cont.textContent = report.is_last ? "Finish" : `Continue to stage ${(report.index ?? 0) + 2}`;
    (modal.querySelector(".retry") as HTMLButtonElement).disabled = !anyFailed;
    $("modal-backdrop").classList.add("show");
    const done = (v: string) => { $("modal-backdrop").classList.remove("show"); resolve(v); };
    modal.querySelector(".cont")!.addEventListener("click", () => done("continue"));
    modal.querySelector(".retry")!.addEventListener("click", () => done("retry"));
    modal.querySelector(".stop")!.addEventListener("click", () => done("stop"));
  });
}

function planDialog(plan: Record<string, any>, typeNames: string[]): Promise<Record<string, any> | null> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.className = "modal wide";
    const subs: any[] = ((plan.subtasks ?? []) as any[]).map((s: any) => ({
      id: s.id ?? "", title: s.title ?? "", goal: s.goal ?? "",
      depends_on: (s.depends_on ?? []).join(", "), task_type: s.task_type ?? "general",
      files: (s.files ?? []).join(", "),
    }));
    const opts = typeNames.map((n) => `<option>${esc(n)}</option>`).join("");
    modal.innerHTML =
      `<div class="head"></div>` +
      `<div class="body"><div class="info">The plan below was generated for your goal. Edit, add or remove subtasks, then run it. Subtasks without dependencies between them may run in parallel.</div>` +
      `<table class="plan-table"><thead><tr><th>id</th><th>title</th><th>depends on</th><th>task type</th><th>files</th><th class="goal-cell">goal</th></tr></thead><tbody></tbody></table>` +
      `<div class="table-tools"><button class="add">Add subtask</button><button class="rem">Remove selected</button></div></div>` +
      `<div class="foot"><button class="no">Cancel</button><button class="primary yes">Run plan</button></div>`;
    modal.querySelector(".head")!.textContent = "Review plan";
    const tbody = modal.querySelector("tbody")!;
    subs.forEach((s) => tbody.insertAdjacentHTML("beforeend", planRow(s, opts)));

    function planRow(s: any, o: string): string {
      const sel = o.replace(new RegExp(`<option>${esc(s.task_type)}</option>`), `<option selected>${esc(s.task_type)}</option>`);
      return `<tr><td><input class="c-id" value="${esc(s.id)}"/></td>` +
        `<td><input class="c-title" value="${esc(s.title)}"/></td>` +
        `<td><input class="c-deps" value="${esc(s.depends_on)}"/></td>` +
        `<td><select class="c-type">${sel}</select></td>` +
        `<td><input class="c-files" value="${esc(s.files)}"/></td>` +
        `<td class="goal-cell"><input class="c-goal" value="${esc(s.goal)}"/></td></tr>`;
    }

    modal.querySelector(".add")!.addEventListener("click", () => {
      const n = tbody.rows.length + 1;
      tbody.insertAdjacentHTML("beforeend", planRow({ id: `T${n}`, title: "", goal: "", depends_on: "", task_type: typeNames[0] ?? "general", files: "" }, opts));
    });
    modal.querySelector(".rem")!.addEventListener("click", () => {
      const sel = [...tbody.querySelectorAll("tr.selected")];
      if (sel.length) sel.forEach((tr) => tr.remove());
    });
    tbody.addEventListener("click", (e) => {
      const tr = (e.target as HTMLElement).closest("tr");
      if (!tr) return;
      const was = tr.classList.contains("selected");
      tbody.querySelectorAll("tr.selected").forEach((x) => x.classList.remove("selected"));
      if (!was) tr.classList.add("selected");
    });

    $("modal-backdrop").classList.add("show");
    const done = (v: Record<string, any> | null) => { $("modal-backdrop").classList.remove("show"); resolve(v); };
    modal.querySelector(".no")!.addEventListener("click", () => done(null));
    modal.querySelector(".yes")!.addEventListener("click", () => {
      const out = [...tbody.rows].map((tr) => {
        const g = (c: string) => (tr.querySelector(c) as HTMLInputElement | HTMLSelectElement).value.trim();
        return {
          id: g(".c-id"), title: g(".c-title"),
          depends_on: g(".c-deps") ? g(".c-deps").split(",").map((x) => x.trim()).filter(Boolean) : [],
          task_type: g(".c-type"),
          files: g(".c-files") ? g(".c-files").split(",").map((x) => x.trim()).filter(Boolean) : [],
          goal: g(".c-goal"),
        };
      }).filter((s) => s.id || s.goal);
      done({ goal: plan.goal ?? "", subtasks: out });
    });
  });
}

// ------------------------------------------------------------- settings
const SETTINGS_TIPS: Record<string, string> = {
  effort: "reasoning_effort sent to the server ('default' = send nothing)",
  send_effort: "Send the reasoning_effort request field",
  enable_thinking: "chat_template_kwargs.enable_thinking (blank = server default)",
  token_budget: "thinking_token_budget (vLLM). 0/blank = unset",
  max_think_chars: "Abort thinking and retry without it if it exceeds this many chars. 0 = unlimited",
  extra_body: "JSON merged into the request body, e.g. {\"top_k\": 20}",
  max_tokens: "Server-side context length (cache size). Compression is based on this.",
  compress_threshold: "Compress when usage reaches this fraction (0.95 = 95%)",
  compress_target: "Compress down to this fraction",
  parallelism: "Concurrent sub-agents. Keep 1 for a single-GPU Ollama.",
  bypass_proxy: "Ignore HTTP(S)_PROXY environment variables (LAN server)",
  planner_thinking: "Allow thinking while planning (slower)",
  doc_analysis: "Summarise relevant MODULE.md files before each subtask",
  confirm_each_stage: "Ask for confirmation after every stage",
  prompt_dump: "Write every request sent to the LLM server to a JSON file (Settings > Debug > View dumps)",
  api_key: "Auth key for the LLM server (OpenAI-compatible endpoints). Previously used keys are offered as suggestions; stored locally in this app only.",
};

// ------------------------------------------------- prompt dumps viewer
async function openDumpsDialog(): Promise<void> {
  const bd = document.createElement("div");
  bd.className = "modal-backdrop stacked show";
  bd.innerHTML =
    `<div class="modal dumps">` +
    `<div class="head">Prompt dumps <span style="font-weight:normal;color:var(--text-soft2)" class="ddir"></span></div>` +
    `<div class="dbody"><div class="dlist"></div><div class="dview"><pre class="muted" style="border:none;background:none;padding:0">select a dump on the left</pre></div></div>` +
    `<div class="foot"><button class="d-refresh">&#10227; Refresh</button><span class="flex1"></span><button class="no">Close</button></div>` +
    `</div>`;
  document.body.appendChild(bd);
  const list = bd.querySelector(".dlist")!;
  const view = bd.querySelector(".dview")!;
  const close = () => bd.remove();
  bd.querySelector(".no")!.addEventListener("click", close);
  bd.addEventListener("click", (e) => { if (e.target === bd) close(); });

  async function load() {
    const r = await call("prompt_dumps", {}, { waitReady: true });
    if (r && r.__error) { list.innerHTML = `<div class="drow">error: ${esc(String(r.__error))}</div>`; return; }
    bd.querySelector(".ddir")!.textContent = r.dir;
    list.innerHTML = "";
    if (!r.files.length) { list.innerHTML = `<div class="drow muted" style="cursor:default">no dumps yet (enable in Settings &gt; Debug)</div>`; return; }
    for (const f of r.files) {
      const row = document.createElement("div");
      row.className = "drow";
      const kb = (f.size / 1024).toFixed(1) + " KB";
      const ts = new Date(f.mtime * 1000).toLocaleString();
      row.innerHTML = `<div class="dname">${esc(f.name)}</div><div class="dmeta">${kb} &middot; ${esc(ts)}</div>`;
      row.addEventListener("click", async () => {
        list.querySelectorAll(".drow").forEach((x) => x.classList.remove("sel"));
        row.classList.add("sel");
        view.innerHTML = `<pre class="muted" style="border:none;background:none;padding:0">loading...</pre>`;
        const c = await call("prompt_dump_content", { name: f.name });
        if (c && c.__error) { view.innerHTML = `<pre style="border:none">error: ${esc(String(c.__error))}</pre>`; return; }
        view.innerHTML = `<pre></pre>`;
        view.querySelector("pre")!.textContent = c.text;
      });
      list.appendChild(row);
    }
  }
  bd.querySelector(".d-refresh")!.addEventListener("click", () => void load());
  void load();
}

// built-in defaults mirroring backend AppConfig (config.py): used as the
// dialog base when the backend is down (e.g. remote server unreachable and no
// project was ever opened), so the fields render and Save produces a complete
// config the backend will accept.
const DEFAULT_SETTINGS = {
  server: { provider: "openai_compat", base_url: "http://127.0.0.1:11434/v1", api_key: "EMPTY", model: "qwen3.8-27b", timeout: 900, connect_timeout: 10, bypass_proxy: true },
  thinking: { effort: "medium", send_effort: true, enable_thinking: null, token_budget: null, max_think_chars: 0, extra_body: {} },
  sampling: { temperature: 0.6, top_p: 0.95, max_tokens: null },
  context: { max_tokens: 131072, compress_threshold: 0.95, compress_target: 0.6, algorithm: "summarize", keep_recent_units: 10, tool_output_max_chars: 12000 },
  agent: { max_steps: 120, parallelism: 1, loop_limit: 3, auto_skills: true, failure_hint_after: 2, gdb_hint_after: 4 },
  orchestrator: { max_subtasks: 8, subtask_max_steps: 20, planner_thinking: false, doc_analysis: true, confirm_each_stage: true },
  paths: { project_root: "", prompt_dirs: [] },
  debug: { prompt_dump: false },
};

async function settingsDialog(initialTab = "model"): Promise<boolean> {
  // the dialog may be opened while the backend is still starting / reconnecting
  // (boot, local<->remote switch): queue these RPCs until the socket is ready,
  // otherwise the Server/Model fields render empty and Save fails.
  // But when the backend is DOWN (e.g. remote server unreachable) the RPCs can
  // never succeed - waiting would leave the dialog open for 35s with no
  // feedback. Open immediately and use the built-in fallbacks instead.
  const backendReady = !backendDown && !!(await window.api.getBackendUrl().catch(() => null));
  // load the gui settings file (histories, theme) before rendering the dialog
  await guiSettings();
  let strategies: string[] = ["summarize", "truncate"];
  if (backendReady) {
    const strategiesR = await call("context_strategies", {}, { waitReady: true });
    if (strategiesR && !strategiesR.__error) strategies = strategiesR.strategies;
  }
  // no project open yet: fall back to the built-in defaults so the Server /
  // Model fields are editable (saving then writes the user-wide config only)
  let base = S.config;
  if (!base && backendReady) {
    const d = await call("default_config", {}, { waitReady: true });
    base = (d && !d.__error) ? d : null;
  }
  if (!base) base = DEFAULT_SETTINGS;
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.className = "modal wide anchored";
    modal.innerHTML =
      `<div class="head">Settings</div>` +
      `<div class="settings">` +
      `<div class="tabs"><button data-p="model"${initialTab === "model" ? " class=\"active\"" : ""}>Model</button><button data-p="context"${initialTab === "context" ? " class=\"active\"" : ""}>Context &amp; agent</button><button data-p="prompts"${initialTab === "prompts" ? " class=\"active\"" : ""}>Task prompts</button><button data-p="approval"${initialTab === "approval" ? " class=\"active\"" : ""}>Approval</button><button data-p="connection"${initialTab === "connection" ? " class=\"active\"" : ""}>Remote server</button><button data-p="appearance"${initialTab === "appearance" ? " class=\"active\"" : ""}>Appearance</button><button data-p="debug"${initialTab === "debug" ? " class=\"active\"" : ""}>Debug</button><button class="close-x" title="Close">&#10005;</button></div>` +
      `<div class="pages"><div class="page${initialTab === "model" ? " active" : ""}" data-p="model"></div><div class="page${initialTab === "context" ? " active" : ""}" data-p="context"></div><div class="page${initialTab === "prompts" ? " active" : ""}" data-p="prompts"></div><div class="page${initialTab === "approval" ? " active" : ""}" data-p="approval"></div><div class="page${initialTab === "connection" ? " active" : ""}" data-p="connection"></div><div class="page${initialTab === "appearance" ? " active" : ""}" data-p="appearance"></div><div class="page${initialTab === "debug" ? " active" : ""}" data-p="debug"></div></div>` +
      `</div>` +
      `<div class="foot"><button class="no">Cancel</button><button class="primary yes">Save</button></div>`;

    const cfg = JSON.parse(JSON.stringify(base ?? {}));
    const choices: Record<string, string[]> = {
      provider: ["openai_compat", "ollama"],
      algorithm: strategies,
    };
    const skip = new Set(["project_root"]);
    const dirtyPrompts = new Map<string, string>();

    function fieldHtml(sec: string, key: string, val: any): string {
      if (skip.has(key)) return "";
      const tip = SETTINGS_TIPS[key] ? `<span class="tip">${SETTINGS_TIPS[key]}</span>` : "";
      const label = `<span class="lbl">${key}${tip}</span>`;
      const opts = choices[key];
      if (opts) {
        return `<div class="field">${label}<select data-s="${sec}" data-k="${key}">` +
          opts.map((o) => `<option${o === val ? " selected" : ""}>${o}</option>`).join("") + `</select></div>`;
      }
      if (typeof val === "boolean") {
        return `<div class="field">${label}<input type="checkbox" data-s="${sec}" data-k="${key}"${val ? " checked" : ""}/></div>`;
      }
      if (val === null || val === undefined) {
        return `<div class="field">${label}<input type="text" data-s="${sec}" data-k="${key}" data-null="1" value=""/></div>`;
      }
      if (typeof val === "number") {
        return `<div class="field">${label}<input type="number" step="any" data-s="${sec}" data-k="${key}" value="${val}"/></div>`;
      }
      if (typeof val === "object") {
        // extra_body (dict) / prompt_dirs (list)
        const text = Array.isArray(val) ? val.join(", ") : JSON.stringify(val);
        return `<div class="field">${label}<input type="text" data-s="${sec}" data-k="${key}" data-obj="1" value="${esc(text)}"/></div>`;
      }
      return `<div class="field">${label}<input type="text" data-s="${sec}" data-k="${key}" value="${esc(String(val))}"/></div>`;
    }

    function group(sec: string, title: string): string {
      const body = Object.entries(cfg[sec] ?? {}).map(([k, v]) => fieldHtml(sec, k, v)).join("");
      return `<fieldset class="grp"><legend>${title}</legend>${body}</fieldset>`;
    }

    const modelPage = modal.querySelector<HTMLElement>('.page[data-p="model"]')!;
    modelPage.innerHTML =
      group("server", "Server") +
      `<div class="btnrow"><button class="test">Test connection / list models</button></div>` +
      `<div class="msg"></div>` +
      group("thinking", "Thinking") +
      group("sampling", "Sampling");

    // ---- model history (per provider, gui settings file)
    function modelHistory(): Record<string, string[]> {
      return (guiSettingsCache?.model_history as Record<string, string[]>) ?? {};
    }
    function recordModel(provider: string, model: string) {
      if (!model) return;
      const h = modelHistory();
      const list = h[provider] ?? [];
      h[provider] = [model, ...list.filter((x) => x !== model)].slice(0, 50);
      updateGuiSettings({ model_history: h });
    }
    // guard: if the config has not loaded yet (Settings opened before the
    // project finished opening) the server fields may be absent - skip the
    // model-history combobox instead of crashing the whole dialog
    const modelInput = modelPage.querySelector<HTMLInputElement>('[data-s="server"][data-k="model"]');
    let modelCb: Combobox | null = null;
    if (modelInput) {
      // per-provider history; the current value is pinned first even if it is
      // not recorded yet (the getter runs on every open/filter, so a provider
      // switch or a fresh recordModel is picked up without extra plumbing)
      modelCb = attachCombobox(modelInput, () => {
        const provider = cfg.server?.provider ?? "";
        const cur = modelInput.value.trim();
        const list = modelHistory()[provider] ?? [];
        return cur && !list.includes(cur) ? [cur, ...list] : list;
      });
    }
    const refreshComboboxes = () => modelCb?.refresh();

    // ---- base_url history (gui settings file): quick-pick previously used URLs
    function baseUrlHistory(): string[] {
      return (guiSettingsCache?.base_url_history as string[]) ?? [];
    }
    function recordBaseUrl(url: string) {
      if (!url) return;
      const list = baseUrlHistory();
      updateGuiSettings({ base_url_history: [url, ...list.filter((x) => x !== url)].slice(0, 50) });
    }
    const baseUrlInput = modelPage.querySelector<HTMLInputElement>('[data-s="server"][data-k="base_url"]');
    if (baseUrlInput) {
      attachCombobox(baseUrlInput, () => {
        const cur = baseUrlInput.value.trim();
        const list = baseUrlHistory();
        return cur && !list.includes(cur) ? [cur, ...list] : list;
      });
    }

    // ---- api_key history (gui settings file): quick-pick previously used keys
    function apiKeyHistory(): string[] {
      return (guiSettingsCache?.api_key_history as string[]) ?? [];
    }
    function recordApiKey(key: string) {
      if (!key) return;
      const list = apiKeyHistory();
      updateGuiSettings({ api_key_history: [key, ...list.filter((x) => x !== key)].slice(0, 50) });
    }
    const apiKeyInput = modelPage.querySelector<HTMLInputElement>('[data-s="server"][data-k="api_key"]');
    if (apiKeyInput) {
      attachCombobox(apiKeyInput, () => {
        const cur = apiKeyInput.value.trim();
        const list = apiKeyHistory();
        return cur && !list.includes(cur) ? [cur, ...list] : list;
      });
    }

    const ctxPage = modal.querySelector<HTMLElement>('.page[data-p="context"]')!;
    ctxPage.innerHTML =
      group("context", "Context / compression") +
      `<div class="btnrow"><button class="detect">Detect server context length and use it for max_tokens</button></div>` +
      `<div class="msg"></div>` +
      group("agent", "Agent") +
      group("orchestrator", "Subtask planning") +
      group("paths", "Paths");

    // ---- prompts tab
    const pPage = modal.querySelector<HTMLElement>('.page[data-p="prompts"]')!;
    pPage.innerHTML =
      `<div class="toprow"><select class="ptype"></select><button class="pnew">New type...</button><button class="prevert">Revert to default</button></div>` +
      `<textarea class="code"></textarea>` +
      `<div class="tip" style="font-size:11px;color:var(--text-soft2);margin-top:6px">Front-matter keys: name, description, keywords, globs, effort, tools. Saved to the user prompts folder; a project can override in &lt;project&gt;/.agent/prompts/.</div>`;
    const pType = pPage.querySelector(".ptype") as HTMLSelectElement;
    const pEdit = pPage.querySelector("textarea") as HTMLTextAreaElement;
    let pCurrent: string | null = null;

    async function pSwitch(name: string) {
      if (pCurrent && pEdit.value !== (dirtyPrompts.get(pCurrent) ?? (await pText(pCurrent)))) dirtyPrompts.set(pCurrent, pEdit.value);
      pCurrent = name;
      pEdit.value = dirtyPrompts.get(name) ?? (await pText(name));
    }
    async function pText(name: string): Promise<string> {
      const r = await call("prompt_source", { name });
      return r && r.__error ? "" : r.text;
    }
    async function pLoad() {
      const names = ["base", ...S.taskTypes];
      pType.innerHTML = names.map((n) => `<option>${esc(n)}</option>`).join("");
      await pSwitch(names[0]);
    }
    pType.addEventListener("change", () => void pSwitch(pType.value));
    pPage.querySelector(".pnew")!.addEventListener("click", async () => {
      const name = window.prompt("New task type name (letters, digits, _):");
      if (!name || !/^[A-Za-z0-9_]+$/.test(name)) return;
      if (!dirtyPrompts.has(name)) {
        dirtyPrompts.set(name, `---\nname: ${name}\ndescription: \nkeywords: \nglobs: \neffort: medium\n---\nTask type: ${name}.\n`);
      }
      if (![...pType.options].some((o) => o.value === name)) pType.add(new Option(name, name));
      pType.value = name;
      await pSwitch(name);
    });
    pPage.querySelector(".prevert")!.addEventListener("click", async () => {
      if (!pCurrent) return;
      dirtyPrompts.delete(pCurrent);
      await call("revert_prompt", { name: pCurrent });
      pEdit.value = await pText(pCurrent);
    });
    void pLoad();

    // ---- approval tab
    const aPage = modal.querySelector<HTMLElement>('.page[data-p="approval"]')!;
    aPage.innerHTML = `<div class="apath" style="font-size:12px;color:var(--text-soft);margin-bottom:6px"></div><textarea class="code"></textarea>`;
    const aEdit = aPage.querySelector("textarea") as HTMLTextAreaElement;
    let approvalText = "";
    void (async () => {
      const r = await call("approval_policy");
      if (r && r.__error) return;
      approvalText = r.text;
      aEdit.value = r.text;
      aPage.querySelector(".apath")!.textContent = `User-wide approval policy: ${r.path} (projects can add rules in <project>/.agent/approval.toml)`;
    })();

    // ---- connection tab (GUI <-> agent server; independent of the LLM "server" above)
    const cPage = modal.querySelector<HTMLElement>('.page[data-p="connection"]')!;
    cPage.innerHTML =
      `<fieldset class="grp"><legend>Remote server</legend>` +
      `<div class="field"><span class="lbl">mode</span><select class="c-mode"><option value="local">local (this machine, auto-started)</option><option value="remote">remote (coder-agent-server on another machine)</option></select></div>` +
      `<div class="field"><span class="lbl">host</span><input type="text" class="c-host" list="host-dl"/></div>` +
      `<datalist id="host-dl"></datalist>` +
      `<div class="field"><span class="lbl">port</span><input type="number" class="c-port"/></div>` +
      `<div class="field"><span class="lbl">token</span><input type="text" class="c-token" placeholder="shared secret (server started with --token)"/></div>` +
      `</fieldset>` +
      `<div class="btnrow"><button class="c-apply">Apply &amp; reconnect</button></div>` +
      `<div class="msg"></div>` +
      `<div class="tip" style="font-size:11px;color:var(--text-soft2)">Local mode: the backend runs on this machine and is started automatically. ` +
      `Remote mode: run "coder-agent-server --host 0.0.0.0 --port &lt;port&gt; --token &lt;secret&gt;" on the server machine, ` +
      `then connect here. One server serves one GUI; the project paths are on the server machine. ` +
      `The connection is saved in this app's user data and used at next start.</div>`;
    void (async () => {
      const c = await window.api.getConnection();
      (cPage.querySelector(".c-mode") as HTMLSelectElement).value = c.mode;
      (cPage.querySelector(".c-host") as HTMLInputElement).value = c.host;
      (cPage.querySelector(".c-port") as HTMLInputElement).value = String(c.port);
      (cPage.querySelector(".c-token") as HTMLInputElement).value = c.token;
      // host history (gui settings file): quick-pick previously used hosts.
      // The current host:port is pinned first even if it is not recorded yet.
      const hist: { host: string; port: number }[] = (guiSettingsCache?.host_history) ?? [];
      const cur = { host: c.host, port: c.port };
      const opts = hist.some((h) => h.host === cur.host && h.port === cur.port)
        ? hist
        : [cur, ...hist];
      const dl = cPage.querySelector("#host-dl")!;
      dl.innerHTML = opts.map((h) =>
        `<option value="${esc(h.host)}" data-port="${h.port}">${esc(h.host)}:${h.port}</option>`).join("");
    })();
    // picking a host from the history also fills the matching port
    (cPage.querySelector(".c-host") as HTMLInputElement).addEventListener("change", (e) => {
      const opt = (cPage.querySelector("#host-dl") as HTMLDataListElement)
        .querySelector(`option[value="${(e.target as HTMLInputElement).value}"]`) as HTMLOptionElement | null;
      if (opt?.dataset.port)
        (cPage.querySelector(".c-port") as HTMLInputElement).value = opt.dataset.port;
    });
    // local mode always talks to this machine: keep the host field in sync
    (cPage.querySelector(".c-mode") as HTMLSelectElement).addEventListener("change", (e) => {
      if ((e.target as HTMLSelectElement).value === "local")
        (cPage.querySelector(".c-host") as HTMLInputElement).value = "127.0.0.1";
    });
    cPage.querySelector(".c-apply")!.addEventListener("click", async () => {
      const m = cPage.querySelector(".msg") as HTMLElement;
      const btn = cPage.querySelector(".c-apply") as HTMLButtonElement;
      btn.disabled = true;
      m.className = "msg"; m.textContent = "Reconnecting...";
      const r = await window.api.setConnection({
        mode: (cPage.querySelector(".c-mode") as HTMLSelectElement).value as "local" | "remote",
        host: (cPage.querySelector(".c-host") as HTMLInputElement).value.trim() || "127.0.0.1",
        port: Number((cPage.querySelector(".c-port") as HTMLInputElement).value) || 8931,
        token: (cPage.querySelector(".c-token") as HTMLInputElement).value,
        // the project currently open: the new local backend is started with it
        root: S.root,
      });
      btn.disabled = false;
      if (!r.ok) { showMsg(cPage, false, String(r.error)); return; }
      if (r.reconnected) {
        showMsg(cPage, true, `Connected to ${r.url}. The current project will be reopened.`);
      } else {
        showMsg(cPage, true, "No change.");
      }
      // close the dialog: the connection is applied and saved (or unchanged).
      // If the dialog was opened while the backend was down (fields rendered
      // from the built-in defaults), the reconnected backend re-opens the
      // project, which re-reads the real config - so the next time Settings is
      // opened the fields show the saved values.
      void refreshRemoteLabel();
      setTimeout(() => done(false), r.reconnected ? 400 : 1200);
    });

    // ---- appearance tab (GUI-local; applied immediately, persisted in localStorage)
    const apPage = modal.querySelector<HTMLElement>('.page[data-p="appearance"]')!;
    apPage.innerHTML =
      `<fieldset class="grp"><legend>Theme</legend>` +
      `<div class="field"><span class="lbl">theme</span><select class="theme-sel" style="flex:1;min-width:0">` +
      THEMES.map((t) => `<option value="${t.id}">${t.label}</option>`).join("") +
      `</select></div>` +
      `</fieldset>` +
      `<div class="tip" style="font-size:11px;color:var(--text-soft2)">Applies immediately and is remembered for the next start. ` +
      `Light = the original look, Dark = VS Code style, Solarized Light = warm cream tones.</div>`;
    const themeSel = apPage.querySelector(".theme-sel") as HTMLSelectElement;
    themeSel.value = (guiSettingsCache?.theme as ThemeId) ?? currentTheme();
    themeSel.addEventListener("change", () => {
      const id = themeSel.value as ThemeId;
      applyTheme(id);
      updateGuiSettings({ theme: id });
    });

    // ---- debug tab (prompt dumps: every request sent to the LLM server)
    const dPage = modal.querySelector<HTMLElement>('.page[data-p="debug"]')!;
    dPage.innerHTML =
      group("debug", "Prompt dump") +
      `<div class="btnrow"><button class="d-view">View dumps</button><button class="d-clear">Clear all</button></div>` +
      `<div class="dpath" style="font-size:12px;color:var(--text-soft);margin-bottom:6px"></div>` +
      `<div class="msg"></div>` +
      `<div class="tip" style="font-size:11px;color:var(--text-soft2)">When enabled, every request sent to the LLM server ` +
      `(full messages, tools, sampling params) is written to a JSON file in the dump directory. ` +
      `Files are numbered in call order and labelled with the agent (main / planner / sub:N). ` +
      `The switch takes effect after Save.</div>`;
    void (async () => {
      const r = await call("prompt_dumps", {}, { waitReady: true });
      if (r && !r.__error) (dPage.querySelector(".dpath") as HTMLElement).textContent = `Dump directory: ${r.dir}`;
    })();
    dPage.querySelector(".d-view")!.addEventListener("click", () => void openDumpsDialog());
    // standalone confirm: confirmModal() reuses #modal and would destroy this dialog
    dPage.querySelector(".d-clear")!.addEventListener("click", () => {
      const m = dPage.querySelector(".msg") as HTMLElement;
      const bd = document.createElement("div");
      bd.className = "modal-backdrop stacked show";
      bd.innerHTML = `<div class="modal prompt"><div class="head">Clear prompt dumps</div>` +
        `<div class="body">Delete all dump files?</div>` +
        `<div class="foot"><button class="no">Cancel</button><button class="primary yes">Clear</button></div></div>`;
      document.body.appendChild(bd);
      const done = () => bd.remove();
      bd.querySelector(".no")!.addEventListener("click", done);
      bd.querySelector(".yes")!.addEventListener("click", async () => {
        done();
        const r = await call("clear_prompt_dumps");
        if (r && r.__error) { m.className = "msg err"; m.textContent = String(r.__error); return; }
        m.className = "msg ok"; m.textContent = `Deleted ${r.deleted} file(s).`;
      });
    });

    // ---- tabs
    modal.querySelectorAll(".settings .tabs button[data-p]").forEach((b) => {
      b.addEventListener("click", () => {
        modal.querySelectorAll(".settings .tabs button[data-p]").forEach((x) => x.classList.remove("active"));
        (b as HTMLElement).classList.add("active");
        const name = (b as HTMLElement).dataset.p!;
        modal.querySelectorAll(".settings .page").forEach((pg) => pg.classList.toggle("active", (pg as HTMLElement).dataset.p === name));
        (modal.querySelector(".settings .pages") as HTMLElement).scrollTop = 0;
      });
    });

    // ---- collect / save
    function collect(): Record<string, any> {
      const out: Record<string, any> = JSON.parse(JSON.stringify(cfg));
      modal.querySelectorAll<HTMLElement>("[data-s]").forEach((el) => {
        const anyEl = el as HTMLInputElement & HTMLSelectElement;
        const sec = anyEl.dataset.s!, k = anyEl.dataset.k!;
        let v: any;
        if ((anyEl as HTMLInputElement).type === "checkbox") v = (anyEl as HTMLInputElement).checked;
        else if (anyEl.dataset.obj === "1") {
          const t = (anyEl as HTMLInputElement).value.trim();
          const base = cfg[sec]?.[k];
          if (!t) v = Array.isArray(base) ? [] : {};
          else if (Array.isArray(base)) v = t.split(",").map((x) => x.trim()).filter(Boolean);
          else v = JSON.parse(t);
        } else if (anyEl.dataset.null === "1") {
          const t = (anyEl as HTMLInputElement).value.trim();
          if (!t) v = null;
          else if (!isNaN(Number(t))) v = Number(t);
          else v = t;
        } else if (typeof cfg[sec]?.[k] === "number") {
          const t = (anyEl as HTMLInputElement).value.trim();
          v = t === "" ? cfg[sec][k] : Number(t);
        } else v = (anyEl as HTMLInputElement).value;
        out[sec] = out[sec] ?? {};
        out[sec][k] = v;
      });
      return out;
    }

    function showMsg(page: HTMLElement, ok: boolean, text: string) {
      const m = page.querySelector(".msg") as HTMLElement;
      m.className = "msg " + (ok ? "ok" : "err");
      m.textContent = text;
    }

    modelPage.querySelector(".test")!.addEventListener("click", async () => {
      const m = modelPage.querySelector(".msg") as HTMLElement;
      m.className = "msg"; m.textContent = "Testing...";
      const r = await call("test_connection", { config: collect() });
      if (r && r.__error) { showMsg(modelPage, false, String(r.__error)); return; }
      const c = collect();
      const provider = c.server?.provider ?? "";
      recordBaseUrl(c.server?.base_url ?? "");
      recordApiKey(c.server?.api_key ?? "");
      for (const m of r.models ?? []) recordModel(provider, m);
      refreshComboboxes();
      showMsg(modelPage, true, `Models:\n${(r.models ?? []).join("\n")}\n\n${r.context_text ?? ""}`);
    });
    ctxPage.querySelector(".detect")!.addEventListener("click", async () => {
      const m = ctxPage.querySelector(".msg") as HTMLElement;
      m.className = "msg"; m.textContent = "Detecting...";
      const r = await call("test_connection", { config: collect() });
      if (r && r.__error) { showMsg(ctxPage, false, String(r.__error)); return; }
      const info = r.context ?? {};
      if (info.loaded) {
        cfg.context.max_tokens = info.loaded;
        const inp = ctxPage.querySelector('[data-s="context"][data-k="max_tokens"]') as HTMLInputElement;
        inp.value = String(info.loaded);
        showMsg(ctxPage, true, `${r.context_text ?? ""}\n\ncontext.max_tokens set to ${info.loaded.toLocaleString()}.`);
      } else {
        showMsg(ctxPage, false, r.context_text ?? "could not detect server context length");
      }
    });

    $("modal-backdrop").classList.add("show");
    const done = (saved: boolean) => { $("modal-backdrop").classList.remove("show"); resolve(saved); };
    modal.querySelector(".no")!.addEventListener("click", () => done(false));
    modal.querySelector(".close-x")!.addEventListener("click", () => done(false));
    modal.querySelector(".yes")!.addEventListener("click", async () => {
      // stash the prompt editor
      if (pCurrent) dirtyPrompts.set(pCurrent, pEdit.value);
      const btn = modal.querySelector(".yes") as HTMLButtonElement;
      btn.disabled = true;
      try {
        // persist the connection (Remote server tab) too: Save must not only
        // save the LLM config, otherwise a mode change (local<->remote) is
        // lost when the dialog closes without "Apply & reconnect"
        const cConn: { mode: "local" | "remote"; host: string; port: number; token: string } = {
          mode: (cPage.querySelector(".c-mode") as HTMLSelectElement).value as "local" | "remote",
          host: (cPage.querySelector(".c-host") as HTMLInputElement).value.trim() || "127.0.0.1",
          port: Number((cPage.querySelector(".c-port") as HTMLInputElement).value) || 8931,
          token: (cPage.querySelector(".c-token") as HTMLInputElement).value,
        };
        const cr = await window.api.setConnection({ ...cConn, root: S.root });
        // the new connection is persisted to disk even when the (re)connect
        // fails (e.g. remote server unreachable): it is used at next start, so
        // warn on the connection page but still save the LLM config
        if (!cr.ok) showMsg(cPage, false, `saved, but reconnect failed: ${String(cr.error)}`);
        void refreshRemoteLabel();
        const r = await call("save_config", { config: collect() });
        if (r && r.__error) throw new Error(String(r.__error));
        for (const [name, text] of dirtyPrompts) await call("save_prompt", { name, text });
        if (aEdit.value !== approvalText) {
          const ar = await call("save_approval_policy", { text: aEdit.value });
          if (ar && ar.__error) throw new Error("approval policy: " + ar.__error);
        }
        S.config = collect();
        recordModel(S.config.server?.provider ?? "", S.config.server?.model ?? "");
        recordBaseUrl(S.config.server?.base_url ?? "");
        recordApiKey(S.config.server?.api_key ?? "");
        S.taskTypes = r.task_types ?? S.taskTypes;
        S.effort = S.config.thinking?.effort ?? S.effort;
        S.ctxMax = S.config.context?.max_tokens ?? S.ctxMax;
        S.compressThreshold = S.config.context?.compress_threshold ?? 0.95;
        S.compressTarget = S.config.context?.compress_target ?? 0.5;
        ($("effort-combo") as HTMLSelectElement).value = S.effort;
        reloadTaskTypes();
        setCtxBar(0, S.ctxMax, false);
        refreshContextEstimate();
        refreshServerInfo();
        done(true);
      } catch (e: any) {
        showMsg(modelPage, false, String(e?.message ?? e));
        btn.disabled = false;
      }
    });
  });
}

// ------------------------------------------------- turn actions (rewind / edit)
async function impactText(turnId: string): Promise<string> {
  const r = await call("rewind_impact", { turn_id: turnId });
  if (r && r.__error) return r.__error;
  let txt = `${r.turns} turn(s) will be discarded.\n`;
  txt += "Files restored to their earlier state:\n  " + (r.files.length ? r.files.join("\n  ") : "(none)");
  if (r.ran_commands) {
    txt += "\n\nNote: shell commands ran in these turns; their side effects (build output, installs...) are NOT reverted.";
  }
  return txt;
}

async function rewindTurn(turnId: string, keepBranch: boolean) {
  const info = await impactText(turnId);
  if (info.startsWith("RuntimeError") || info.startsWith("turn not on")) { chat.line(`\n[error] ${info}`, "c-error"); return; }
  const ok = await confirmModal("Rewind", info + "\n\nContinue?");
  if (!ok) return;
  const r = await call("rewind", { turn_id: turnId, keep_branch: keepBranch });
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  chat.line(`\n[rewound; restored ${(r.restored ?? []).length} file(s)]`, "c-warn");
  await replaySession();
  await refreshTurnList();
  await refreshSessionList();
  refreshContextEstimate();
}

async function editTurn(turnId: string) {
  const turns = await call("session_turns");
  if (turns && turns.__error) return;
  const t = (turns.turns ?? []).find((x: any) => x.id === turnId);
  if (!t) return;
  const info = await impactText(turnId);
  const res = await editPromptModal("Edit prompt and run again", info, t.prompt);
  if (!res) return;
  const wasPlan = t.task_type === "plan";
  const task = ($("task-combo") as HTMLSelectElement).value;
  const taskType = task === "(auto)" ? null : task;
  const r = await call("edit_and_resubmit", {
    turn_id: turnId, prompt: res.prompt, task_type: taskType,
    keep_branch: res.keepBranch, plan_mode: wasPlan,
  });
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  setBusy(true);
  S.thinkChars = 0;
}

function wireTurnList() {
  const ul = $("turn-list");
  ul.addEventListener("contextmenu", (e) => {
    const li = (e.target as HTMLElement).closest("li");
    if (!li || S.busy) return;
    e.preventDefault();
    const turns = (ul as any).__turns as any[] | undefined;
    const t = turns?.find((x) => x.id === li.dataset.id);
    if (!t || !t.active) return;
    showMenu(e.clientX, e.clientY, [
      { label: "Edit this prompt and run again...", fn: () => editTurn(t.id) },
      { label: "Rewind to before this turn (delete it and later turns)", fn: () => rewindTurn(t.id, false) },
      { label: "Rewind to before this turn (keep later turns as branch)", fn: () => rewindTurn(t.id, true) },
    ]);
  });
}
wireTurnList();

// ------------------------------------------------------------------ sending
function send() {
  const input = $("input") as HTMLTextAreaElement;
  const prompt = input.value.trim();
  if (!prompt || S.busy || !S.root) return;
  input.value = "";
  const task = ($("task-combo") as HTMLSelectElement).value;
  const taskType = task === "(auto)" ? null : task;
  const skill = S.pendingSkill;
  S.pendingSkill = null;
  renderSkillChip();
  if (S.mode === 1) {
    if (S.images.length) chat.line("\n[images are not supported in plan mode - removing them]", "c-warn");
    S.images = [];
    renderImgChips();
    if (skill) chat.line(`\n[pinned skill "${skill}" is not supported in plan mode - ignoring it]`, "c-warn");
    call("submit_plan", { goal: prompt }).then((r) => afterSubmit(r));
  } else {
    const images = S.images.length
      ? S.images.map((im) => ({ name: im.name, data_url: im.dataUrl })) : undefined;
    S.images = [];
    renderImgChips();
    call("submit", { prompt, task_type: taskType, images, skill: skill ?? undefined }).then((r) => afterSubmit(r));
  }
}

// Re-send from a given turn (the ↻ icon on that prompt): rewind to it, which
// discards it and every later turn and restores the files those turns changed,
// then submit the same prompt again.
async function resendTurn(turnId: string, prompt: string, taskType: string) {
  if (S.busy || !S.root) return;
  const info = await impactText(turnId);
  if (info.startsWith("RuntimeError") || info.startsWith("turn not on")) { chat.line(`\n[error] ${info}`, "c-error"); return; }
  const ok = await confirmModal("Re-send from here",
    `Rewind to this prompt and run it again. This turn and everything after it will be discarded:\n\n` +
    `"${short(prompt, 500)}"\n\n${info}\n\nContinue?`);
  if (!ok) return;
  const wasPlan = taskType === "plan";
  const r = await call("edit_and_resubmit", {
    turn_id: turnId, prompt,
    task_type: wasPlan ? null : (taskType || null),
    keep_branch: false, plan_mode: wasPlan,
  });
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  setBusy(true);
  S.thinkChars = 0;
}

// Render the images attached to the turn that just started: the data URLs
// live in the turn's user message (session_turns), so fetch them by turn id.
async function renderTurnImages() {
  const r = await call("session_detail");
  const turns = r?.turns ?? [];
  const last = turns[turns.length - 1];
  const content = last?.messages?.[0]?.content;
  if (!Array.isArray(content)) return;
  const urls = content
    .filter((p: any) => p?.type === "image_url")
    .map((p: any) => p.image_url?.url)
    .filter(Boolean);
  for (const url of urls) {
    const div = document.createElement("div");
    const img = document.createElement("img");
    img.src = url;
    img.style.cssText = "max-width:240px;max-height:160px;border-radius:6px;margin:4px 0;";
    div.appendChild(img);
    $("chat").appendChild(div);
  }
}

function afterSubmit(r: any) {
  if (r && r.__error) {
    chat.line(`\n[error] ${r.__error}`, "c-error");
    setBusy(false);
    return;
  }
  setBusy(true);
  S.thinkChars = 0;
}

// ------------------------------------------------------------------- events
window.api.onEvent(onEvent);
// exposed for automated UI tests (CDP)
(window as any).__onEvent = onEvent;

function onEvent(ev: AgentEvent) {
  const k = ev.event;
  const d = ev.data;
  if (k === "turn_started") {
    S.block = null;
    S.mdBlock = null;
    thinking.clear();
    S.thinkChars = 0;
    chat.line(`\nYou  [${d.task_type}]${d.skill ? `  ⚡ ${d.skill}` : ""}  ${stampOf(ev.ts)}`, "c-user");
    chatUserPrompt(d.prompt ?? "", d.turn_id ?? "", d.task_type ?? "");
    // show attached images (names only: the data URLs live in the turn's
    // messages; fetch them from the saved turn's user message for display)
    if ((d.images ?? []).length) void renderTurnImages();
    log(ev, `task type ${d.task_type}`);
    refreshTurnList();
    refreshSessionList();
  } else if (k === "thinking_delta") {
    S.thinkChars += (d.text ?? "").length;
    thinking.write(d.text, "c-muted");
  } else if (k === "content_delta") {
    if (S.block !== ev.agent_id) {
      const who = ev.agent_id === "main" ? "" : ` (${ev.agent_id})`;
      chat.line(`\nAssistant${who}  ${stampOf(ev.ts)}`, "c-ok b");
      S.block = ev.agent_id;
      S.blockFirst = true;
    }
    // the header line already ends with a newline; drop the leading newlines
    // of the first content chunk so there is no double blank line
    if (S.blockFirst) {
      S.mdBlock = chat.mdBlock();
      S.mdBlock.append((d.text ?? "").replace(/^\n+/, ""));
    } else {
      S.mdBlock?.append(d.text ?? "");
    }
    S.blockFirst = false;
  } else if (k === "tool_call") {
    chatTool(d.name, d.args ?? {}, ev.agent_id, d.id);
    log(ev, `${d.name} ${argsSummary(d.name, d.args ?? {})}`, "c-tool");
    const p = String((d.args ?? {}).path ?? "");
    if (d.name === "read_file" && p.toLowerCase().endsWith(".md")) S.pendingDocs.set(d.id ?? "", p);
  } else if (k === "tool_result") {
    chatResult(!!d.ok, d.text ?? "", d.id);
    log(ev, (d.ok ? "ok " : "FAILED ") + (d.text ?? ""), d.ok ? "" : "c-error");
    const doc = S.pendingDocs.get(d.id ?? "");
    if (doc) {
      S.pendingDocs.delete(d.id ?? "");
      if (d.ok) {
        docs.line(`=== ${doc} ===`, "", true);
        docs.line(String(d.text ?? "").slice(0, 4000), "", true);
        docs.line();
      }
    }
  } else if (k === "command_output") {
    commands.write(d.text ?? "", "", true);
  } else if (k === "status") {
    setState(d.state, d.detail ?? "");
    if (d.state === "running_tool") commands.line(`\n$ (${d.detail ?? ""})`, "c-tool", true);
    log(ev, `${d.state} ${d.detail ?? ""}`, "c-muted");
  } else if (k === "approval_resolved") {
    const who = d.auto ? "auto" : "user";
    log(ev, `${d.allow ? "allowed" : "denied"} by ${who}: ${d.reason ?? ""}`, d.allow ? "c-ok" : "c-warn");
  } else if (k === "llm_done") {
    flushMd(); // the streamed reply is complete: render any coalesced delta now
    const u = d.usage ?? {};
    const el = d.elapsed ?? 0;
    const ttft = d.ttft;
    const tps = el && u ? (u.completion ?? 0) / el : 0;
    $("llm-label").textContent = ttft != null
      ? `ttft ${ttft.toFixed(1)}s | ${tps.toFixed(1)} tok/s | ${u.prompt ?? "?"} prompt tok`
      : "";
    log(ev, `${el.toFixed(1)}s ttft=${ttft == null ? "?" : ttft.toFixed(1)} usage=${JSON.stringify(u)} finish=${d.finish}`);
    S.thinkChars = 0;
  } else if (k === "context_usage") {
    setCtxBar(d.tokens, d.max_tokens, !!d.exact);
  } else if (k === "context_compressed") {
    chat.line(`\n[context compressed: ${d.before} -> ${d.after} tokens (${d.algorithm})]`, "c-warn");
    log(ev, `${d.before} -> ${d.after} tokens via ${d.algorithm}`, "c-warn");
  } else if (k === "warning" || k === "error") {
    chat.line(`\n[${k}] ${d.text ?? ""}`, k === "error" ? "c-error" : "c-warn");
    log(ev, d.text ?? "", k === "error" ? "c-error" : "c-warn");
  } else if (k === "turn_finished") {
    flushMd(); // never leave a coalesced markdown delta unrendered
    chat.line(`\n-- ${d.status} --`, "c-muted");
    log(ev, d.status);
    setBusy(false);
    setState("idle", "");
    refreshTurnList();
    refreshSessionList();
    refreshServerInfo();
    void refreshFileTree();
    void refreshOpenFiles();
  } else if (k === "agent_finished") {
    log(ev, `${d.status} after ${d.steps} step(s)`);
  } else if (k === "plan_created" || k === "plan_started" || k === "subtask_started" || k === "subtask_finished" || k === "plan_finished") {
    S.planDict = d.plan;
    renderPlan();
    const extra = d.id ?? d.status ?? "";
    log(ev, `${extra} (${(d.plan?.subtasks ?? []).length} subtasks)`);
    if (k === "plan_created") chat.line(`\n[plan: ${(d.plan?.subtasks ?? []).length} subtasks]`, "c-tool");
  } else if (k === "stage_started" || k === "stage_finished") {
    log(ev, `stage ${d.index + 1}` + (k === "stage_started" ? `/${d.total} ids=${(d.ids ?? []).join(", ")}` : ""));
    if (k === "stage_started") {
      chat.line(`\n== stage ${d.index + 1}/${d.total}: ${(d.ids ?? []).join(", ") || "nothing to run"} ==`, "c-tool b");
      S.block = null;
      S.mdBlock = null;
    }
  } else if (k === "doc_analysis") {
    docs.line(`=== ${d.subtask}: ${(d.docs ?? []).join(", ")}  (${d.source}) ===`, "b", true);
    docs.line(d.summary || "(empty)", "", true);
    docs.line();
    log(ev, `${d.subtask} read ${(d.docs ?? []).join(", ")} (${d.source})`);
  } else if (k === "session_rewound") {
    void (async () => {
      await replaySession();
      await refreshTurnList();
      await refreshSessionList();
      refreshContextEstimate();
      await refreshFileTree();
      await refreshOpenFiles();
    })();
  } else if (k === "approval_requested") {
    log(ev, `approval requested: ${d.title ?? d.kind}`, "c-warn");
    void (async () => {
      const resp = await approvalDialog(d);
      await call("answer", { req_id: d.req_id, response: resp });
    })();
  } else if (k === "plan_review_requested") {
    log(ev, "plan review requested", "c-warn");
    void (async () => {
      const plan = await planDialog(d, S.taskTypes);
      // null = cancelled (plan rejected); otherwise the (possibly edited) plan dict
      await call("answer", { req_id: d.req_id, response: plan });
    })();
  } else if (k === "stage_confirm_requested") {
    log(ev, "stage confirm requested", "c-warn");
    void (async () => {
      const decision = await stageDialog(d);
      await call("answer", { req_id: d.req_id, response: decision });
    })();
  } else if (k === "term_output") {
    const inst = TERMS.get(d.term_id);
    if (inst) inst.term.write(String(d.data ?? ""));
  } else if (k === "term_exit") {
    const inst = TERMS.get(d.term_id);
    if (inst) {
      inst.exited = true;
      const code = d.code !== null && d.code !== undefined ? ` (${d.code})` : "";
      inst.term.write(`\r\n\x1b[90m[process exited${code}]\x1b[0m\r\n`);
      const lbl = inst.tab.querySelector(".lbl");
      if (lbl) lbl.textContent = `${inst.label} (exited)`;
    }
  }
}

function log(ev: AgentEvent, text: string, cls = "") {
  activity.line(`${stampOf(ev.ts)} [${ev.agent_id}] ${ev.event}: ${short(text, 220)}`, cls, true);
}

function stampOf(epochSec: number): string {
  const ts = new Date(epochSec * 1000);
  return `${String(ts.getHours()).padStart(2, "0")}:${String(ts.getMinutes()).padStart(2, "0")}:${String(ts.getSeconds()).padStart(2, "0")}`;
}

// -------------------------------------------------------------------- plan
const PLAN_COLORS: Record<string, string> = {
  done: "c-ok", running: "c-tool", failed: "c-error", skipped: "c-warn", cancelled: "c-warn",
};

function renderPlan() {
  planView.innerHTML = "";
  if (!S.planDict) return;
  const plan = S.planDict;
  const subs: any[] = plan.subtasks ?? [];
  const line = (text: string, cls = "", bold = false) => {
    const div = document.createElement("div");
    if (cls) div.className = cls;
    if (bold) div.classList.add("b");
    div.textContent = text;
    planView.appendChild(div);
  };
  line(`Goal: ${plan.goal ?? ""}`, "", true);
  // group into stages by dependency level (same as the backend Plan.stages())
  const done = new Set<string>();
  const remaining = new Map(subs.map((s) => [s.id, s]));
  let stageNo = 0;
  while (remaining.size) {
    const level = [...remaining.values()].filter((s) => (s.depends_on ?? []).every((x: string) => done.has(x)));
    if (!level.length) { // broken deps: show the rest as one stage
      line(`\nStage ${++stageNo}`, "", true);
      for (const s of remaining.values()) renderSubtask(s);
      break;
    }
    line(`\nStage ${++stageNo}`, "", true);
    for (const s of level) { done.add(s.id); remaining.delete(s.id); renderSubtask(s); }
  }
  function renderSubtask(s: any) {
    line(`  ${s.id} [${s.status ?? "pending"}] (${s.task_type}) ${s.title ?? ""}`, PLAN_COLORS[s.status] ?? "c-muted");
    if ((s.depends_on ?? []).length) line(`      after: ${(s.depends_on as string[]).join(", ")}`, "c-muted");
    if (s.summary) line(`      ${short(s.summary, 200)}`, "c-muted");
  }
}

// -------------------------------------------------------------------- tabs
function bindTabs(barId: string, pagePrefix: string) {
  const bar = $(barId);
  bar.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      bar.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const name = (btn as HTMLElement).dataset.tab!;
      const parent = bar.parentElement!;
      parent.querySelectorAll(".tabpage").forEach((p) => p.classList.add("hidden"));
      $(pagePrefix + name).classList.remove("hidden");
    });
  });
}
bindTabs("left-tabs", "tab-");
bindTabs("right-tabs", "tab-");
// mid pane: Chat / Diff views

// ----------------------------------------------------------------- terminal
let activeTermId: string | null = null;
let termShellsLoaded = false;
let openingTerminal = false;

function setTerminalStatus(message: string, error = false) {
  const status = $("term-status");
  $("term-status-text").textContent = message;
  status.classList.toggle("hidden", !message);
  status.classList.toggle("error", error);
  $("term-retry-btn").classList.toggle("hidden", !error);
}

let termShells: { id: string; label: string }[] = [];

async function loadTermShells() {
  const r = await call("term_shells", {}, { waitReady: true });
  if (!r || r.__error) throw new Error(String(r?.__error ?? "No response from server"));
  termShells = (r.shells ?? []) as { id: string; label: string }[];
  termShellsLoaded = true;
}
// CDP-test hook: inspect the cached shell list (see window.__activeTerm)
(window as any).__termShells = () => termShells;

function fitActiveTerminal() {
  if (!activeTermId || $("term-pane").classList.contains("hidden")) return;
  const inst = TERMS.get(activeTermId);
  if (!inst) return;
  try {
    inst.fit.fit();
  } catch { /* ignore when container has 0 dimensions */ }
}

function activateTerminal(termId: string) {
  activeTermId = termId;
  for (const [id, inst] of TERMS) {
    const on = id === termId;
    inst.el.classList.toggle("hidden", !on);
    inst.tab.classList.toggle("active", on);
  }
  requestAnimationFrame(() => {
    fitActiveTerminal();
    TERMS.get(termId)?.term.focus();
  });
}

async function closeTerminal(termId: string) {
  const inst = TERMS.get(termId);
  if (!inst) return;
  TERMS.delete(termId);
  inst.term.dispose();
  inst.el.remove();
  inst.tab.remove();
  if (!inst.exited) void call("term_close", { term_id: termId });
  if (activeTermId === termId) {
    const next = TERMS.keys().next().value as string | undefined;
    activeTermId = next ?? null;
    if (next) activateTerminal(next);
  }
  if (!TERMS.size) showPromptView(); // no terminal left: go back to the prompt
}

async function openTerminal(shellId?: string) {
  if (openingTerminal) return;
  openingTerminal = true;
  setTerminalStatus("Starting terminal…");
  showTerminalView(); // the status line (and Retry) live inside the term pane
  try {
    await createTerminal(shellId);
    setTerminalStatus("");
  } catch (e: any) {
    setTerminalStatus(`Unable to open terminal: ${e?.message ?? e}`, true);
  } finally {
    openingTerminal = false;
  }
}

async function createTerminal(shellId?: string) {
  if (!termShellsLoaded || !termShells.length) await loadTermShells();
  const chosen = shellId || termShells[0]?.id || undefined;

  const container = $("term-container");
  const el = document.createElement("div");
  el.className = "term-instance";
  container.appendChild(el);

  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: 'Consolas, "Cascadia Mono", "Fira Code", "DejaVu Sans Mono", monospace',
    theme: xtermTheme(currentTheme()),
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  let cols = 80;
  let rows = 24;
  try {
    fit.fit();
    if (term.cols > 0) cols = term.cols;
    if (term.rows > 0) rows = term.rows;
  } catch { /* ignore */ }

  const r = await call("term_open", { shell_id: chosen, cols, rows });
  if (!r || r.__error) {
    term.dispose();
    el.remove();
    throw new Error(String(r?.__error ?? "No response from server"));
  }
  const termId: string = r.term_id;
  const label: string = r.shell?.label ?? "Terminal";

  const tab = document.createElement("span");
  tab.className = "term-tab";
  const lbl = document.createElement("span");
  lbl.className = "lbl";
  lbl.textContent = label;
  const closeBtn = document.createElement("span");
  closeBtn.className = "close";
  closeBtn.textContent = "×";
  closeBtn.title = "Close terminal";
  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    void closeTerminal(termId);
  });
  tab.append(lbl, closeBtn);
  tab.addEventListener("click", () => {
    activateTerminal(termId);
    showTerminalView();
  });
  $("term-tabs").appendChild(tab);

  const inst: TermInstance = { id: termId, label, term, fit, el, tab, exited: false };
  TERMS.set(termId, inst);
  setTerminalStatus("");

  term.onData((data) => {
    if (!inst.exited) void call("term_input", { term_id: termId, data }).then((r) => {
      if (r?.__error && TERMS.has(termId)) setTerminalStatus(`Terminal input failed: ${r.__error}`, true);
    });
  });
  term.onResize((sz) => {
    if (!inst.exited) void call("term_resize", { term_id: termId, cols: sz.cols, rows: sz.rows });
  });

  // ------------------------------------------------- selection & clipboard
  // xterm renders its own text layer, so the browser cannot copy from it.
  // Expose the selection through: a right-click context menu
  // (Copy / Paste / Select All) and the standard Ctrl+C (with a selection),
  // Ctrl+Shift+C / V and Ctrl+Insert / Shift+Insert.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    if (e.altKey || e.metaKey) return true;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && (k === "c" || (k === "insert" && !e.shiftKey)) && term.hasSelection()) {
      void copyTermSelection(); e.preventDefault(); return false;
    }
    if ((e.ctrlKey && e.shiftKey && k === "v") || (!e.ctrlKey && e.shiftKey && k === "insert")) {
      void pasteIntoTerm(); e.preventDefault(); return false;
    }
    return true;
  });
  // xterm's hidden textarea receives the browser paste; when the web clipboard
  // API is blocked (no user-gesture/focus) its data is empty - fall back to
  // the native clipboard via the preload bridge.
  const helper = el.querySelector("textarea.xterm-helper-textarea") as HTMLTextAreaElement | null;
  helper?.addEventListener("paste", (e) => {
    const data = e.clipboardData?.getData("text/plain") ?? "";
    if (data) return; // xterm handles it through the textarea
    e.preventDefault();
    void (async () => {
      let text = "";
      try { text = await window.api.clipboardRead(); } catch { /* ignore */ }
      if (text && !inst.exited) term.paste(text);
    })();
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showTermCtxMenu(e.clientX, e.clientY);
  });

  activateTerminal(termId);
  // CDP-test hook: expose the live xterm instance (see window.__pickDirectory)
  (window as any).__activeTerm = () => activeTerm()?.term ?? null;
}

function activeTerm(): TermInstance | null {
  return activeTermId ? TERMS.get(activeTermId) ?? null : null;
}

// Transient success feedback as an overlay toast inside #term-container.
// It must NOT go through #term-status: that bar is a sibling in the flex
// column, so showing it resizes the xterm container -> ResizeObserver ->
// fit() -> the current selection gets cleared (breaking e.g. copy-then-
// Ctrl+C flows), and the terminal visibly jumps.
function flashTerminalStatus(message: string) {
  const toast = document.createElement("div");
  toast.className = "term-toast";
  toast.textContent = message;
  $("term-container").appendChild(toast);
  setTimeout(() => toast.remove(), 1200);
}

async function copyTermSelection(): Promise<void> {
  const t = activeTerm();
  if (!t || !t.term.hasSelection()) return;
  const text = t.term.getSelection();
  try {
    // native clipboard via the preload bridge: works even when the window
    // is not focused (the web navigator.clipboard API requires a user gesture
    // and can be blocked)
    await window.api.clipboardWrite(text);
  } catch {
    try { await navigator.clipboard.writeText(text); } catch {
      setTerminalStatus("Unable to copy terminal selection to the clipboard.", true);
      return;
    }
  }
  flashTerminalStatus("Copied to clipboard");
}

async function pasteIntoTerm(): Promise<void> {
  const t = activeTerm();
  if (!t || t.exited) return;
  let text: string;
  try {
    text = await window.api.clipboardRead();
  } catch {
    try { text = await navigator.clipboard.readText(); } catch { text = ""; }
  }
  if (text && !t.exited) t.term.paste(text);
}

// ------------------------------------------------- right-click context menu
let termCtxMenu: HTMLDivElement | null = null;
function hideTermCtxMenu() {
  termCtxMenu?.remove();
  termCtxMenu = null;
}
function showTermCtxMenu(x: number, y: number) {
  hideTermCtxMenu();
  const t = activeTerm();
  const hasSel = !!t && t.term.hasSelection();
  const menu = document.createElement("div");
  menu.id = "term-ctxmenu";
  const mk = (label: string, enabled: boolean, fn: () => void) => {
    const item = document.createElement("div");
    item.className = "ctx-item" + (enabled ? "" : " disabled");
    item.textContent = label;
    if (enabled) item.addEventListener("click", () => { hideTermCtxMenu(); fn(); });
    menu.appendChild(item);
  };
  mk("Copy", hasSel, () => void copyTermSelection());
  mk("Paste", !!t && !t.exited, () => void pasteIntoTerm());
  mk("Select All", !!t, () => { t!.term.selectAll(); t!.term.focus(); });
  menu.style.left = `${Math.min(x, window.innerWidth - 160)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 120)}px`;
  document.body.appendChild(menu);
  termCtxMenu = menu;
}
document.addEventListener("mousedown", (e) => {
  // clicks on "+" must not pre-hide the shell menu (its toggle lives in
  // onNewTerminalClicked); everywhere else dismisses any open menu
  const t = e.target as HTMLElement;
  if (termCtxMenu && !termCtxMenu.contains(t) && t.id !== "term-new-btn") hideTermCtxMenu();
});
window.addEventListener("blur", hideTermCtxMenu);
window.addEventListener("resize", hideTermCtxMenu);

// ------------------------------------------------- prompt / terminal views
// VS Code-style: the tab bar holds the fixed Prompt tab, one tab per open
// terminal, and a "+" pinned to the right. There is no dedicated Terminal
// tab: clicking "+" opens a terminal (or a shell picker when several shells
// exist), clicking Prompt switches back to the prompt.
function setPromptTabActive(active: boolean) {
  const btn = document.querySelector("#input-tabs .tab[data-inputtab='prompt']");
  btn?.classList.toggle("active", active);
}

function showPromptView() {
  setPromptTabActive(true);
  for (const inst of TERMS.values()) inst.tab.classList.remove("active");
  $("prompt-pane").classList.remove("hidden");
  $("term-pane").classList.add("hidden");
  ($("input") as HTMLTextAreaElement).focus();
}

function showTerminalView() {
  setPromptTabActive(false);
  $("prompt-pane").classList.add("hidden");
  $("term-pane").classList.remove("hidden");
  requestAnimationFrame(() => {
    fitActiveTerminal();
    if (activeTermId) TERMS.get(activeTermId)?.term.focus();
  });
}

document
  .querySelector("#input-tabs .tab[data-inputtab='prompt']")!
  .addEventListener("click", showPromptView);

// "+" button: single shell -> open directly; several shells (e.g. Windows
// PowerShell / Git Bash / CMD) -> popup menu above the button.
async function onNewTerminalClicked() {
  if (termCtxMenu) { hideTermCtxMenu(); return; } // second click closes the menu
  if (!termShellsLoaded || !termShells.length) {
    // a failing term_shells RPC must not block the click: openTerminal()
    // retries the load and surfaces the error with a Retry button
    try { await loadTermShells(); } catch { termShells = []; }
  }
  if (termShells.length <= 1) {
    void openTerminal();
    return;
  }
  showShellMenu($("term-new-btn"));
}

function showShellMenu(anchor: HTMLElement) {
  hideTermCtxMenu();
  const menu = document.createElement("div");
  menu.id = "term-ctxmenu";
  for (const s of termShells) {
    const item = document.createElement("div");
    item.className = "ctx-item";
    item.textContent = s.label;
    item.dataset.shell = s.id;
    item.addEventListener("click", () => {
      hideTermCtxMenu();
      void openTerminal(s.id);
    });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, r.top - menu.offsetHeight - 4)}px`;
  termCtxMenu = menu;
}

$("term-new-btn").addEventListener("click", () => void onNewTerminalClicked());
$("term-retry-btn").addEventListener("click", () => void openTerminal());

const termResizeObserver = new ResizeObserver(() => {
  fitActiveTerminal();
});
termResizeObserver.observe($("term-container"));

(document.querySelector('#mid-tabs .tab[data-midtab="chat"]') as HTMLElement)
  .addEventListener("click", () => showMidView(null));
$("tree-refresh-btn").addEventListener("click", () => void refreshFileTree());
$("editor-save-btn").addEventListener("click", () => {
  const ef = S_EDIT.active ? S_EDIT.files.get(S_EDIT.active) : null;
  if (ef) void saveFile(ef);
});
$("editor-reload-btn").addEventListener("click", () => void reloadActiveFile());

function switchLeftTab(name: string) {
  const btn = document.querySelector(`#left-tabs .tab[data-tab="${name}"]`) as HTMLElement;
  btn?.click();
}

// --------------------------------------------------------------- file attach
// Insert a file's content into the prompt so it is part of the message
// sent to the agent. Only text-like files are accepted.
const MAX_FILE_CHARS = 100_000; // keep the prompt manageable
const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".log", ".text",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".scss", ".less",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte",
  ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hxx", ".hh", ".cs", ".rs",
  ".go", ".java", ".kt", ".swift", ".m", ".mm", ".rb", ".php", ".lua", ".pl",
  ".py", ".sh", ".bash", ".zsh", ".bat", ".ps1", ".sql", ".r", ".dart",
  ".tex", ".proto", ".cmake", ".makefile",
]);

function isTextFile(p: string): boolean {
  const ext = p.slice(p.lastIndexOf(".")).toLowerCase();
  return TEXT_EXTS.has(ext);
}

async function insertFile(p: string) {
  if (!isTextFile(p)) {
    chat.line(`\n[skipped ${p}: only text files can be inserted]`, "c-warn");
    return;
  }
  const r = await window.api.readFile(p);
  if (r.error) {
    chat.line(`\n[could not read ${p}: ${r.error}]`, "c-error");
    return;
  }
  let content = r.content!;
  let note = "";
  if (content.length > MAX_FILE_CHARS) {
    content = content.slice(0, MAX_FILE_CHARS);
    note = `\n... (truncated, ${content.length} of ${r.content!.length} chars)`;
  }
  const input = $("input") as HTMLTextAreaElement;
  const cur = input.value;
  const sep = cur && !cur.endsWith("\n") ? "\n" : "";
  input.value = `${cur}${sep}\n<file ${p}>\n${content}${note}\n</file>\n`;
  input.focus();
}

$("attach-btn").addEventListener("click", async () => {
  const files = await window.api.pickFiles();
  for (const f of files) await insertFile(f);
});

const inputEl = $("input") as HTMLTextAreaElement;

// ------------------------------------------------------------- skill picker
// Typing "/" at the very start of the prompt opens a picker over all skills
// (builtin < user < project, from the skill_index RPC). Selecting one pins the
// skill for the next prompt: it is sent as `skill` and the backend injects its
// body into the system prompt. A chip above the textarea shows the pending
// skill and can be removed.
async function refreshSkills() {
  if (!S.root) return;
  const r = await call("skill_index");
  if (r && r.__error) return;
  S.skills = r.skills ?? [];
  (window as any).__skillReady = true; // CDP-test hook
}

const SKILL_MENU = { el: null as HTMLElement | null, items: [] as typeof S.skills, hi: 0 };

function skillMenuVisible(): boolean {
  return !!(SKILL_MENU.el && SKILL_MENU.el.parentElement);
}

function skillMenuQuery(): string | null {
  const v = inputEl.value;
  if (!v.startsWith("/") || v.includes("\n")) return null;
  const sp = v.indexOf(" ");
  return sp === -1 ? v.slice(1) : v.slice(1, sp);
}

function updateSkillMenu() {
  const q = skillMenuQuery();
  if (q === null || S.busy) { closeSkillMenu(); return; }
  const items = S.skills.filter((s) => s.name.toLowerCase().startsWith(q.toLowerCase()));
  if (!items.length) { closeSkillMenu(); return; }
  if (!SKILL_MENU.el) {
    const el = document.createElement("div");
    el.className = "skill-menu";
    inputEl.parentElement!.insertBefore(el, inputEl);
    SKILL_MENU.el = el;
  }
  SKILL_MENU.items = items;
  SKILL_MENU.hi = 0;
  renderSkillMenu();
}

function renderSkillMenu() {
  const el = SKILL_MENU.el!;
  el.innerHTML = "";
  SKILL_MENU.items.forEach((s, i) => {
    const row = document.createElement("div");
    row.className = "skill-row" + (i === SKILL_MENU.hi ? " hi" : "");
    row.title = s.path;
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = s.name;
    const src = document.createElement("span");
    src.className = "src";
    src.textContent = s.source;
    const desc = document.createElement("span");
    desc.className = "desc";
    desc.textContent = s.description;
    row.append(nm, src, desc);
    row.addEventListener("mouseenter", () => { SKILL_MENU.hi = i; renderSkillMenu(); });
    row.addEventListener("mousedown", (e) => { e.preventDefault(); selectSkill(s); }); // mousedown: keep textarea focus
    el.appendChild(row);
  });
  el.querySelector(".hi")?.scrollIntoView({ block: "nearest" });
}

function closeSkillMenu() {
  SKILL_MENU.el?.remove();
  SKILL_MENU.el = null;
  SKILL_MENU.items = [];
}

function selectSkill(s: { name: string; description: string; path: string; source: string }) {
  S.pendingSkill = s.name;
  // drop the "/name" token from the prompt, keep the rest
  const v = inputEl.value;
  const sp = v.indexOf(" ");
  inputEl.value = sp === -1 ? "" : v.slice(sp + 1);
  renderSkillChip();
  closeSkillMenu();
  inputEl.focus();
}

function renderSkillChip() {
  const el = $("skill-attach");
  el.innerHTML = "";
  if (!S.pendingSkill) { el.classList.add("hidden"); return; }
  const s = S.skills.find((x) => x.name === S.pendingSkill);
  el.classList.remove("hidden");
  const chip = document.createElement("span");
  chip.className = "skill-chip";
  chip.title = s ? `${s.name} - ${s.description}\n${s.path}` : S.pendingSkill;
  const nm = document.createElement("span");
  nm.className = "nm";
  nm.textContent = `⚡ ${S.pendingSkill}`;
  const rm = document.createElement("span");
  rm.className = "rm";
  rm.textContent = "✕";
  rm.title = "Remove pinned skill";
  rm.addEventListener("click", () => { S.pendingSkill = null; renderSkillChip(); });
  chip.append(nm, rm);
  el.appendChild(chip);
}

inputEl.addEventListener("input", updateSkillMenu);
inputEl.addEventListener("blur", () => setTimeout(closeSkillMenu, 150)); // let the mousedown land first

// ------------------------------------------------------------- image attach
// Images are kept as data URLs in S.images and sent as OpenAI vision content
// parts with the prompt (the model sees them; the prompt text is unchanged).
interface ImgAttach { name: string; dataUrl: string; }
const MAX_IMG_BYTES = 20 * 1024 * 1024; // must match the main-process read-image cap
const IMG_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

function renderImgChips() {
  const el = $("img-attach");
  el.innerHTML = "";
  if (!S.images.length) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  S.images.forEach((im, i) => {
    const chip = document.createElement("span");
    chip.className = "img-chip";
    chip.title = im.name;
    const img = document.createElement("img");
    img.src = im.dataUrl;
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = im.name;
    const rm = document.createElement("span");
    rm.className = "rm";
    rm.textContent = "✕";
    rm.title = "Remove";
    rm.addEventListener("click", () => { S.images.splice(i, 1); renderImgChips(); });
    chip.append(img, nm, rm);
    el.appendChild(chip);
  });
}

function addImage(name: string, dataUrl: string) {
  S.images.push({ name, dataUrl });
  renderImgChips();
}

$("attach-img-btn").addEventListener("click", async () => {
  const files = await window.api.pickImages();
  for (const f of files) {
    const r = await window.api.readImage(f);
    if (r.error) { chat.line(`\n[could not attach ${f}: ${r.error}]`, "c-error"); continue; }
    addImage(r.name!, r.dataUrl!);
  }
  ($("input") as HTMLTextAreaElement).focus();
});

// Paste an image from the clipboard into the prompt.
inputEl.addEventListener("paste", (e) => {
  const items = Array.from(e.clipboardData?.items ?? []);
  const imgs = items.filter((it) => it.type.startsWith("image/"));
  if (!imgs.length) return;
  e.preventDefault();
  for (const it of imgs) {
    const f = it.getAsFile();
    if (!f) continue;
    if (f.size > MAX_IMG_BYTES) { chat.line(`\n[image ${f.name || "pasted"} too large (max 20 MB)]`, "c-warn"); continue; }
    const reader = new FileReader();
    reader.onload = () => addImage(f.name || `pasted-${Date.now()}.png`, String(reader.result));
    reader.readAsDataURL(f);
  }
});

// Drag & drop files onto the prompt: images become attachments, text files
// are inserted as <file> blocks.
inputEl.addEventListener("dragover", (e) => {
  e.preventDefault();
  e.dataTransfer!.dropEffect = "copy";
});
inputEl.addEventListener("drop", async (e) => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer!.files).map((f: any) => f.path).filter(Boolean);
  if (!files.length) return; // plain text drop: let the browser handle it
  for (const f of files) {
    if (IMG_EXT.test(f)) {
      const r = await window.api.readImage(f);
      if (r.error) chat.line(`\n[could not attach ${f}: ${r.error}]`, "c-error");
      else addImage(r.name!, r.dataUrl!);
    } else {
      await insertFile(f);
    }
  }
});

// ------------------------------------------------------------------ wiring
$("send-btn").addEventListener("click", send);
$("input").addEventListener("keydown", (e) => {
  // ignore Enter while an IME (e.g. Chinese pinyin) composition is in progress
  if (e.isComposing || e.keyCode === 229) return;
  // the "/" skill picker owns the navigation keys while it is open
  if (skillMenuVisible()) {
    if (e.key === "ArrowDown") { e.preventDefault(); SKILL_MENU.hi = (SKILL_MENU.hi + 1) % SKILL_MENU.items.length; renderSkillMenu(); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); SKILL_MENU.hi = (SKILL_MENU.hi - 1 + SKILL_MENU.items.length) % SKILL_MENU.items.length; renderSkillMenu(); return; }
    if (e.key === "Tab") { e.preventDefault(); selectSkill(SKILL_MENU.items[SKILL_MENU.hi]); return; }
    if (e.key === "Escape") { e.preventDefault(); closeSkillMenu(); return; }
    if ( e.key === "Enter" && !e.shiftKey) { e.preventDefault(); selectSkill(SKILL_MENU.items[SKILL_MENU.hi]); return; }
  }
  // Enter sends; Shift+Enter inserts a newline
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
$("stop-btn").addEventListener("click", () => {
  call("cancel");
  chat.line("\n[stopping...]", "c-warn");
});
$("mode-combo").addEventListener("change", (e) => {
  S.mode = (e.target as HTMLSelectElement).selectedIndex;
});
$("effort-combo").addEventListener("change", (e) => {
  S.effort = (e.target as HTMLSelectElement).value;
});
$("server-ctx-btn").addEventListener("click", refreshServerInfo);
$("compact-btn").addEventListener("click", compactContext);
$("new-session-btn").addEventListener("click", async () => {
  if (S.busy || !S.root) return;
  const r = await call("new_session");
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  resetViews();
  await refreshTurnList();
  await refreshSessionList();
  refreshContextEstimate();
  closeAllFileTabs();
  void refreshFileTree();
  switchLeftTab("turns");
});
// window controls (frameless window: the page draws its own title bar)
$("win-min").addEventListener("click", () => void window.api.winMinimize());
$("win-close").addEventListener("click", () => void window.api.winClose());
// window maximize/restore icons: single square (maximize) and the VS Code-style
// "restore" glyph - two overlapping squares (front one filled with the panel
// color so the overlap reads as a shadow/ghost of the back window).
const ICON_MAX = '<svg width="12" height="12" viewBox="0 0 16 16" style="display:block"><rect x="2.5" y="2.5" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
const ICON_RESTORE = '<svg width="12" height="12" viewBox="0 0 16 16" style="display:block">'
  + '<rect x="5" y="2.5" width="8.5" height="8.5" fill="none" stroke="currentColor" stroke-width="1.3"/>'
  + '<rect x="2.5" y="5" width="8.5" height="8.5" fill="var(--panel)" stroke="currentColor" stroke-width="1.3"/></svg>';
function setMaxIcon(maxed: boolean) {
  const b = $("win-max") as HTMLButtonElement;
  b.innerHTML = maxed ? ICON_RESTORE : ICON_MAX;
  b.title = maxed ? "Restore" : "Maximize";
}
void window.api.winIsMaximized().then(setMaxIcon);
$("win-max").addEventListener("click", async () => {
  setMaxIcon(await window.api.winToggleMaximize());
});

$("settings-btn").addEventListener("click", () => {
  if (S.busy) { chat.line("\n[settings disabled while a turn is running]", "c-muted"); return; }
  void settingsDialog().then((saved) => { if (saved) chat.line("\n[settings saved]", "c-ok"); });
});

// ------------------------------------------------ remote server indicator
// shown in the toolbar next to the project label while connected to a remote
// agent server; clicking it opens Settings > Remote server
async function refreshRemoteLabel() {
  const el = $("remote-label");
  const mode = await window.api.getConnMode().catch(() => "local");
  if (mode !== "remote") { el.classList.add("hidden"); el.textContent = ""; return; }
  const c = await window.api.getConnection().catch(() => null);
  if (!c) { el.classList.add("hidden"); return; }
  const text = `remote: ${c.host}:${c.port}`;
  el.textContent = text;
  el.title = `Connected to remote agent server ${c.host}:${c.port}${c.token ? " (token set)" : ""}\nClick to change the connection.`;
  el.classList.remove("hidden");
}
$("remote-label").addEventListener("click", () => {
  if (S.busy) { chat.line("\n[settings disabled while a turn is running]", "c-muted"); return; }
  void settingsDialog("connection").then((saved) => { if (saved) chat.line("\n[settings saved]", "c-ok"); });
});
void refreshRemoteLabel();
$("sp-btn").addEventListener("click", async () => {
  const task = ($("task-combo") as HTMLSelectElement).value;
  const taskType = task === "(auto)" ? "general" : task;
  const r = await call("system_prompt", { task_type: taskType });
  if (r && r.__error) { chat.line(`\n[error] ${r.__error}`, "c-error"); return; }
  // read-only modal
  const modal = $("modal");
  modal.className = "modal wide";
  modal.innerHTML =
    `<div class="head">System prompt (${esc(taskType)})</div>` +
    `<div class="body"><pre class="diff" style="max-height:60vh"></pre></div>` +
    `<div class="foot"><button class="primary yes">Close</button></div>`;
  modal.querySelector("pre")!.textContent = r.text;
  $("modal-backdrop").classList.add("show");
  modal.querySelector(".yes")!.addEventListener("click", () => $("modal-backdrop").classList.remove("show"));
});

// ------------------------------------------------------------- projects
// Saved projects are remembered by name (localStorage): {name, mode, path}.
// mode "local"  = path on the machine the GUI runs on (native pick dialog).
// mode "remote" = path on the machine the backend runs on (browsed via the
// list_dir RPC). In the current local-server build both resolve to the same
// machine, but the split keeps the remote build a pure renderer change.
interface SavedProject { name: string; mode: "local" | "remote"; path: string; }

const PROJECTS_KEY = "coder-agent.projects";
const LAST_PROJECT_KEY = "coder-agent.last-project";

function loadProjects(): SavedProject[] {
  try { return JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? "[]"); } catch { return []; }
}
function saveProjects(list: SavedProject[]) {
  try { localStorage.setItem(PROJECTS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}
function lastProjectName(): string | null {
  try { return localStorage.getItem(LAST_PROJECT_KEY); } catch { return null; }
}
function setLastProjectName(name: string | null) {
  try { if (name) localStorage.setItem(LAST_PROJECT_KEY, name); else localStorage.removeItem(LAST_PROJECT_KEY); } catch { /* ignore */ }
}

function rememberProject(name: string, mode: "local" | "remote", path: string) {
  // never keep two entries for the same folder: opening the same path twice
  // (even with a different trailing slash / separator style) must not add a
  // duplicate row to the history
  const key = normalizeProjPath(path);
  const list = loadProjects().filter((p) => normalizeProjPath(p.path) !== key);
  list.push({ name, mode, path });
  saveProjects(list);
}

async function openProjectNamed(name: string, mode: "local" | "remote", path: string) {
  // a "local" project is a path on THIS machine; in remote mode the server
  // lives on another machine and cannot see it
  const connMode = await window.api.getConnMode().catch(() => "local");
  if (connMode === "remote" && mode === "local") {
    chat.line(`\n[error] project "${name}" (${path}) is on this machine, but the agent server runs remotely. Remove it and add the folder on the server instead.`, "c-error");
    return;
  }
  rememberProject(name, mode, path);
  setLastProjectName(name);
  if (!(await window.api.getBackendUrl())) {
    // backend not ready yet: queue it, boot / the backend-url listener opens it
    S.pendingRoot = path;
    chat.line(`\nProject queued: ${path} (will open when the backend is ready)`, "c-muted");
    return;
  }
  openProject(path);
}

// "user@host:~/path" is the ssh-style way users write remote paths; the
// host part is already the connection config, so only the path after the
// last colon is sent to the server.
function remoteBasePath(s: string): string {
  const i = s.lastIndexOf(":");
  if (i > 0 && s.slice(0, i).includes("@")) return s.slice(i + 1);
  return s;
}

// remote "add project": a text input (the fast path - most users know the
// path on the server) validated through the list_dir RPC, with the directory
// browser as a "Browse..." fallback. No password here: the connection's
// token (Settings > Connection) is what authenticates against the server.
const lastRemotePath = (): string | null => {
  const last = lastProjectName();
  if (!last) return null;
  const p = loadProjects().find((x) => x.name === last && x.mode === "remote");
  return p ? p.path : null;
};

// Normalise a project path for duplicate detection: same separators, no
// trailing slash (case-insensitive on Windows).
function normalizeProjPath(p: string): string {
  let s = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

// remote directory browser: a simple path bar + entry list via the list_dir RPC
function browseRemoteDir(initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const modal = $("modal");
    modal.className = "modal wide";
    modal.innerHTML =
      `<div class="head">Choose a directory (on the backend machine)</div>` +
      `<div class="body"><div class="field"><input type="text" class="pathbar" placeholder="/path/to/project"/></div>` +
      `<div class="dirlist"></div><div class="msg"></div></div>` +
      `<div class="foot"><button class="up">..</button><span class="flex1"></span>` +
      `<button class="no">Cancel</button><button class="primary yes">Use this folder</button></div>`;
    const pathbar = modal.querySelector<HTMLInputElement>(".pathbar")!;
    const listEl = modal.querySelector(".dirlist")!;
    const msg = modal.querySelector(".msg")!;
    let cur = "";

    async function load(dir: string) {
      const r = await call("list_dir", { path: dir });
      if (r && r.__error) {
        msg.className = "msg err";
        msg.textContent = r.__error;
        return;
      }
      msg.textContent = "";
      cur = r.path;
      pathbar.value = cur;
      listEl.innerHTML = r.entries.map((e: any) =>
        `<div class="dirent${e.dir ? " dir" : ""}"><span class="ico">${e.dir ? "📁" : "📄"}</span>${esc(e.name)}</div>`).join("");
      listEl.querySelectorAll(".dirent").forEach((el, idx) => {
        (el as HTMLElement).dataset.name = r.entries[idx].name;
        if (r.entries[idx].dir) {
          el.addEventListener("dblclick", () => void load(cur + (cur.endsWith("/") ? "" : "/") + r.entries[idx].name));
        }
      });
    }

    pathbar.addEventListener("keydown", (e) => { if (e.key === "Enter") void load(remoteBasePath(pathbar.value.trim()) || cur); });
    modal.querySelector(".up")!.addEventListener("click", () => {
      const parent = cur.replace(/[\\/][^\\/]+$/, "");
      if (parent && parent !== cur) void load(parent);
    });
    modal.querySelector(".yes")!.addEventListener("click", () => { $("modal-backdrop").classList.remove("show"); resolve(cur); });
    modal.querySelector(".no")!.addEventListener("click", () => { $("modal-backdrop").classList.remove("show"); resolve(null); });
    $("modal-backdrop").classList.add("show");
    void load(remoteBasePath(initial));
  });
}

async function projectsDialog(): Promise<void> {
  // in remote mode the project paths live on the server machine, so a native
  // folder dialog on this machine would pick paths the server cannot see; the
  // dialog therefore only shows projects matching the current connection mode
  const remoteMode = (await window.api.getConnMode().catch(() => "local")) === "remote";
  // snapshot of localStorage: the dialog works on this copy and merges its
  // changes back by path, so entries the backend added meanwhile (a project
  // opened outside the dialog) are not lost
  const list = loadProjects().filter((p) => p.mode === (remoteMode ? "remote" : "local"));
  const last = lastProjectName();
  const modal = $("modal");
  modal.className = "modal wide";
  modal.innerHTML =
    `<div class="head">Projects</div>` +
    `<div class="body"><div class="projlist"></div>` +
    `<div class="msg"></div>` +
    // path input lives right below the history: type/pick a path, then Open
    // opens it directly (no confirm / name dialog)
    `<div class="addrow"><input type="text" class="path-input" placeholder="Path to project (${remoteMode ? "on the server machine" : "on this machine"}, ~ is expanded)"/>` +
    `<button class="browse">Browse...</button><button class="primary open-path">Open</button></div>` +
    `<div class="btnrow"><button class="add-project">+ Add project...</button>` +
    `<button class="rename">Rename</button><button class="del">Delete</button></div>` +
    `<div class="tip" style="font-size:11px;color:var(--text-soft2)">${remoteMode
      ? "Projects live on the machine the agent server runs on (type the path, e.g. ~/mygitee/tmp). "
      : "Projects live on this machine (type the path, e.g. ~/mygitee/tmp, or Browse...). "}Projects are remembered by name.</div></div>` +
    `<div class="foot"><button class="open">Open</button><span class="flex1"></span><button class="primary yes">Close</button></div>`;
  const listEl = modal.querySelector(".projlist")!;
  const msg = modal.querySelector(".msg")!;
  const pathInput = modal.querySelector<HTMLInputElement>(".path-input")!;
  const openPathBtn = modal.querySelector(".open-path") as HTMLButtonElement;
  const browseBtn = modal.querySelector(".browse") as HTMLButtonElement;
  let selected: SavedProject | null = null;

  function render() {
    listEl.innerHTML = list.length
      ? list.map((p, i) =>
        `<div class="projrow${p === selected ? " sel" : ""}" data-idx="${i}" title="Double-click to open">` +
        `<span class="pname">${esc(p.name)}${p.name === last ? "  (last)" : ""}</span>` +
        `<span class="pmode">${p.mode}</span><span class="ppath">${esc(p.path)}</span></div>`).join("")
      : `<div class="muted" style="padding:8px 10px">no projects yet</div>`;
  }
  render();

  // event delegation: render() rebuilds the rows, so listeners must live on
  // the container (per-row listeners are lost on re-render and the old
  // double-click handler never fired after the selection re-render).
  listEl.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".projrow");
    if (!row) return;
    const was = row.classList.contains("sel");
    listEl.querySelectorAll(".projrow.sel").forEach((x) => x.classList.remove("sel"));
    if (!was) {
      row.classList.add("sel");
      selected = list[Number(row.dataset.idx)] ?? null;
    } else {
      selected = null;
    }
  });
  listEl.addEventListener("dblclick", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".projrow");
    if (!row) return;
    const p = list[Number(row.dataset.idx)];
    if (!p) return;
    $("modal-backdrop").classList.remove("show");
    void openProjectNamed(p.name, p.mode, p.path);
  });
  modal.querySelector(".open")!.addEventListener("click", () => {
    if (!selected) return;
    $("modal-backdrop").classList.remove("show");
    void openProjectNamed(selected.name, selected.mode, selected.path);
  });

  // open the typed/picked path straight away: no name prompt, no confirm.
  // openProjectNamed remembers it in the history (duplicates are merged by
  // path in rememberProject) and closes over to the chat.
  let openingPath = false;
  async function openTypedPath(): Promise<void> {
    if (openingPath) return;
    const raw = pathInput.value.trim();
    if (!raw) {
      msg.className = "msg err";
      msg.textContent = "Enter a path first.";
      return;
    }
    openingPath = true;
    openPathBtn.disabled = true;
    const prevLabel = openPathBtn.textContent;
    openPathBtn.textContent = "Checking...";
    // validate + canonicalise through list_dir (also expands ~)
    const probe = remoteMode ? remoteBasePath(raw) : raw;
    const r = await call("list_dir", { path: probe });
    openingPath = false;
    openPathBtn.disabled = false;
    openPathBtn.textContent = prevLabel;
    if (!r || r.__error) {
      msg.className = "msg err";
      msg.textContent = `Not a directory${remoteMode ? " on the server" : " on this machine"}: ${probe}` +
        (r && r.__error ? `\n${r.__error}` : "");
      return;
    }
    msg.className = "msg"; msg.textContent = "";
    const name = probe.split(/[\\/]/).filter(Boolean).pop() ?? r.path;
    $("modal-backdrop").classList.remove("show");
    void openProjectNamed(name, remoteMode ? "remote" : "local", r.path);
  }
  openPathBtn.addEventListener("click", () => void openTypedPath());
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void openTypedPath(); });
  browseBtn.addEventListener("click", async () => {
    browseBtn.disabled = true;
    let dir: string | null = null;
    if (remoteMode) {
      dir = await browseRemoteDir(pathInput.value.trim());
    } else {
      // __pickDirectory is a CDP-test hook (see window.__onEvent); defaults to
      // the native picker, which a headless test cannot drive.
      const pick: () => Promise<string | null> = (window as any).__pickDirectory ?? window.api.pickDirectory;
      dir = await pick();
    }
    browseBtn.disabled = false;
    if (dir) {
      pathInput.value = dir;
      if (remoteMode) {
        // browseRemoteDir reuses #modal, so this dialog's markup is gone; the
        // picked path is already in the input for the next time it opens
        $("modal-backdrop").classList.remove("show");
      } else {
        void openTypedPath(); // picking a folder opens it right away
      }
    }
  });

  // "+ Add project..." goes directly to folder browsing (native picker in
  // local mode, directory browser on the server in remote mode); picking a
  // folder adds it to the history without any confirm dialog.
  modal.querySelector(".add-project")!.addEventListener("click", async () => {
    let dir: string | null = null;
    if (remoteMode) {
      dir = await browseRemoteDir(lastRemotePath() ?? "");
    } else {
      const pick: () => Promise<string | null> = (window as any).__pickDirectory ?? window.api.pickDirectory;
      dir = await pick();
    }
    if (!dir) return;
    const key = normalizeProjPath(dir);
    let p = list.find((x) => normalizeProjPath(x.path) === key);
    if (!p) {
      p = { name: dir.split(/[\\/]/).filter(Boolean).pop() ?? dir, mode: remoteMode ? "remote" : "local", path: dir };
      list.push(p);
    }
    // merge into localStorage by path (keeps entries added meanwhile)
    const stored = loadProjects().filter((x) => normalizeProjPath(x.path) !== key);
    stored.push(p);
    saveProjects(stored);
    selected = p;
    if (remoteMode) {
      // browseRemoteDir reuses #modal, so the dialog markup is gone: reopen it
      // (fresh from localStorage) with the new row already saved
      void projectsDialog();
    } else {
      render();
    }
  });
  modal.querySelector(".rename")!.addEventListener("click", async () => {
    if (!selected) return;
    const name = await promptModal("New name:", selected.name);
    if (!name) return;
    selected.name = name;
    saveProjects(list);
    render();
  });
  modal.querySelector(".del")!.addEventListener("click", () => {
    if (!selected) return;
    const i = list.indexOf(selected);
    if (i >= 0) {
      list.splice(i, 1);
      saveProjects(list);
      if (selected.name === lastProjectName()) setLastProjectName(null);
      selected = null;
      render();
    }
  });
  modal.querySelector(".yes")!.addEventListener("click", () => $("modal-backdrop").classList.remove("show"));
  $("modal-backdrop").classList.add("show");
}

async function chooseProject() {
  if (S.busy) return;
  void projectsDialog();
}

$("root-label").style.cursor = "pointer";
$("root-label").title = "Click to switch / manage projects";
$("root-label").addEventListener("click", chooseProject);

// ------------------------------------------------------- resizable splitters
const SPLIT_DEFAULTS = { left: 260, right: 520, input: 130 };
const SPLIT_LIMITS = {
  left: [180, 600] as const,
  right: [260, 1000] as const,
  input: [80, 400] as const,
};
const SPLIT_STORE = "coder-agent-panel-widths";

function loadSplitSizes(): { left?: number; right?: number; input?: number } {
  try {
    const raw = localStorage.getItem(SPLIT_STORE);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveSplitSizes() {
  const sizes = {
    left: Math.round($("left").getBoundingClientRect().width),
    right: Math.round($("right").getBoundingClientRect().width),
    input: Math.round($("input-zone").getBoundingClientRect().height),
  };
  try { localStorage.setItem(SPLIT_STORE, JSON.stringify(sizes)); } catch { /* ignore */ }
}

function setSplitLeft(w: number) { ($("left") as HTMLElement).style.width = `${w}px`; }
function setSplitRight(w: number) { ($("right") as HTMLElement).style.width = `${w}px`; }
function setSplitInput(h: number) { ($("input-zone") as HTMLElement).style.height = `${h}px`; }

function initSplitter(splitId: "split-left" | "split-right") {
  const splitter = $(splitId);
  const isLeft = splitId === "split-left";
  const limits = SPLIT_LIMITS[isLeft ? "left" : "right"];
  const body = $("body");

  splitter.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.classList.add("dragging");
    document.body.classList.add("resizing");
    // where inside the handle the mouse grabbed it, so the pane does not
    // jump on the first move
    const grab = e.clientX - (splitter.getBoundingClientRect().left + 1);

    const onMove = (ev: MouseEvent) => {
      // position the pane absolutely from the cursor: the handle's center
      // stays at (cursor - grab) at all times.
      //   4px body padding + 2px splitter margin + 1px half splitter width = 7px
      // (w is the border-box width, so the pane border is already inside it)
      const bodyRect = body.getBoundingClientRect();
      let w = isLeft
        ? ev.clientX - grab - bodyRect.left - 7
        : bodyRect.right - (ev.clientX - grab) - 7;
      // clamp: within limits and leave at least 120px for the middle pane.
      // non-mid space = 2x padding(4) + 4x margins(2) + 2x splitters(2) = 22
      const room = bodyRect.width - 22 - 120;
      const otherW = isLeft
        ? ($("right") as HTMLElement).offsetWidth
        : ($("left") as HTMLElement).offsetWidth;
      const maxByMid = Math.max(limits[0], room - otherW);
      w = Math.min(Math.max(w, limits[0]), maxByMid, limits[1]);
      if (isLeft) setSplitLeft(w); else setSplitRight(w);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      splitter.classList.remove("dragging");
      document.body.classList.remove("resizing");
      saveSplitSizes();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  splitter.addEventListener("dblclick", () => {
    const w = SPLIT_DEFAULTS[isLeft ? "left" : "right"];
    if (isLeft) setSplitLeft(w); else setSplitRight(w);
    saveSplitSizes();
  });
}

function initInputSplitter() {
  const splitter = $("split-input");
  const mid = $("mid");
  const zone = $("input-zone");
  const limits = SPLIT_LIMITS.input;

  splitter.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.classList.add("dragging");
    document.body.classList.add("resizing-h");
    const grab = e.clientY - (splitter.getBoundingClientRect().top + 1);

    const onMove = (ev: MouseEvent) => {
      // zone height from the cursor: the handle center is 2px (zone margin)
      // + 1px (half splitter) above the zone top
      const midRect = mid.getBoundingClientRect();
      let h = midRect.bottom - (ev.clientY - grab) - 3;
      h = Math.min(Math.max(h, limits[0]), limits[1]);
      setSplitInput(h);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      splitter.classList.remove("dragging");
      document.body.classList.remove("resizing-h");
      saveSplitSizes();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  splitter.addEventListener("dblclick", () => {
    setSplitInput(SPLIT_DEFAULTS.input);
    saveSplitSizes();
  });
}

const savedSplits = loadSplitSizes();
if (savedSplits.left) setSplitLeft(savedSplits.left);
if (savedSplits.right) setSplitRight(savedSplits.right);
if (savedSplits.input) setSplitInput(savedSplits.input);
initSplitter("split-left");
initSplitter("split-right");
initInputSplitter();

// ------------------------------------------------------------------- boot
let backendDown = false;

async function showBackendBanner(code: number | null) {
  backendDown = true;
  setBusy(false);
  if (document.getElementById("backend-banner")) return; // never stack two banners
  const bar = document.createElement("div");
  bar.id = "backend-banner";
  // remote mode: no local process died - the remote server is unreachable
  const mode = await window.api.getConnMode().catch(() => "local");
  if (mode === "remote") {
    const c = await window.api.getConnection().catch(() => null);
    bar.innerHTML = `Cannot connect to remote server${c ? ` (${c.host}:${c.port})` : ""}. <button class="primary restart">Retry connection</button>`;
  } else {
    bar.innerHTML = `Backend process exited (code=${code}). <button class="primary restart">Restart backend</button>`;
  }
  bar.querySelector(".restart")!.addEventListener("click", async () => {
    // remove the banner first: while the restart is in flight the main process
    // sends "backend-url", and the onBackendUrl listener must not race with us
    bar.remove();
    backendDown = false;
    try {
      await window.api.restartBackend(S.root);
    } catch (e) {
      showBackendBanner(null);
      return;
    }
    // S.root is null when the first start failed (no project was ever opened);
    // the main process may have started the backend with the last project instead
    const r = S.root || S.pendingRoot || (await window.api.getBackendRoot());
    S.pendingRoot = null;
    if (r) await openProject(r);
  });
  // insert between the title bar and the toolbar: the banner must push the
  // toolbar down instead of covering it (covering it hid the Settings button
  // and made it unreachable while the remote server was down)
  $("toolbar").before(bar);
}

let bootDone = false; // boot() owns backend-exit handling until it finishes
window.api.onBackendExit((code) => {
  if (backendDown || !bootDone) return;
  chat.line(`\n[backend exited (code=${code})]`, "c-error");
  showBackendBanner(code);
});

// last backend URL we (re)connected to: a change means a new backend process /
// server (boot, restart, local<->remote switch), so the current project must
// be re-opened on it (the server-side engine does not survive a switch).
let lastBackendUrl: string | null = null;

// true once boot() has finished re-opening the project; until then the
// global backend-url listener must not race with the boot's own openProject.
let bootProjectDone = false;

// pick the project to (re)open: the remembered last project, then the one
// queued while the backend was down, then whatever the main process started
// with. In remote mode a remembered "local" project (path on this machine)
// cannot be auto-opened: the server lives on another machine.
async function resolveProjectRoot(): Promise<string | null> {
  const last = lastProjectName();
  const savedLast = last ? loadProjects().find((p) => p.name === last) : null;
  const remoteConn = (await window.api.getConnMode().catch(() => "local")) === "remote";
  let root: string | null = null;
  if (savedLast && (!remoteConn || savedLast.mode === "remote")) root = savedLast.path;
  if (!root) root = S.pendingRoot;
  if (!root) root = await window.api.getLastProject();
  if (!root) root = await window.api.getBackendRoot();
  S.pendingRoot = null;
  return root;
}

// the backend (re)connected: keep the remote indicator in sync, and if the
// banner is up (or the connection URL changed) re-open the project on the new
// backend so a local<->remote switch restores the working session.
window.api.onBackendUrl(async (url: string) => {
  void refreshRemoteLabel();
  if (!bootDone || !bootProjectDone) return; // boot() opens the first project itself
  const urlChanged = url !== lastBackendUrl;
  lastBackendUrl = url;
  if (!backendDown && !urlChanged) return;
  if (backendDown) {
    backendDown = false;
    const banner = document.getElementById("backend-banner");
    if (banner) banner.remove();
  }
  const r = S.root || (await resolveProjectRoot());
  if (!r) { $("state-label").textContent = "Connected"; return; }
  await openProject(r);
  // a turn may have kept running on the server while the link was down
  if (S.root) {
    const t = await call("session_turns");
    const running = !t?.__error && (t.turns as any[]).some((x) => x.status === "running");
    if (running) {
      chat.line("\n[connection restored - a task is still running on the server]", "c-ok");
      setState("running_tool", "task running on the server");
    }
  }
});

(async function boot() {
  // from here on, backend-exit / backend-url are handled by the global
  // listeners (banner etc.), so bootDone is set before the first await
  bootDone = true;
  // version shown at the right end of the status bar
  window.api.getAppVersion().then((v) => { $("version-label").textContent = `v${v}`; }).catch(() => {});
  $("state-label").textContent = "Starting backend...";
  // the page loads before the Python backend is up: wait for the "backend-url"
  // event (or the "backend-exit" / timeout if it failed to start).
  const url = await new Promise<string | null>((resolve) => {
    let done = false;
    const finish = (u: string | null) => { if (!done) { done = true; resolve(u); } };
    window.api.onBackendUrl(finish);
    window.api.onBackendExit(() => finish(null));
    setTimeout(() => finish(null), 35000); // slightly past main's 30s start timeout
    // snapshot: covers the case where the backend was already ready and the
    // event was sent before this listener was registered
    window.api.getBackendUrl().then((u) => u && finish(u));
  });
  if (!url) {
    showBackendBanner(null);
    $("state-label").textContent = "Backend not running";
    bootProjectDone = true;
    return;
  }
  lastBackendUrl = url; // the global listener must not re-open for this connection
  // reopen the last project by its remembered name (falls back to the old
  // plain-path record, then to whatever the main process started with)
  const root = await resolveProjectRoot();
  if (root) {
    await openProject(root);
  } else {
    chat.line("No project open yet. Click the Projects button above to choose one.", "c-muted");
    $("state-label").textContent = "No project";
  }
  bootProjectDone = true;
})();
