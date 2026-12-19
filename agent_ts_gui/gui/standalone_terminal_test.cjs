// Exercise a packaged backend's PTY through the same WebSocket RPCs as the GUI.
// Usage: node standalone_terminal_test.cjs <path-to-backend-executable> [shell-id]
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const exe = process.argv[2];
if (!exe) throw new Error('backend executable path required');
const proc = spawn(exe, [], { env: { ...process.env, CODER_AGENT_GUI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '', output = '', socket, nextId = 0;
let finished = false;
const pending = new Map();
const timeout = setTimeout(() => finish(new Error('timeout: ' + log + '\n' + output)), 20000);
function finish(err) {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  socket?.terminate();
  if (process.platform === 'win32' && proc.pid) {
    require('node:child_process').spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else proc.kill();
  if (err) { console.error(err); process.exitCode = 1; }
  else console.log('STANDALONE TERMINAL PASS');
}
function call(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
proc.stderr.on('data', d => { log += d; });
proc.stdout.on('data', d => {
  log += d;
  const match = /WS_URL=(ws:\/\/[^\s]+)/.exec(log);
  if (!match || socket) return;
  socket = new WebSocket(match[1]);
  socket.on('error', finish);
  socket.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg.result);
    }
    if (msg.event === 'term_output') {
      output += msg.data.data;
      if ((output.match(/PACKAGED_PTY_OK/g) || []).length >= 2) finish();
    }
    if (msg.event === 'term_exit') finish(new Error('terminal exited: ' + JSON.stringify(msg.data) + '\n' + output));
  });
  socket.on('open', async () => {
    try {
      const shellId = process.argv[3] || (process.platform === 'win32' ? 'powershell' : 'default');
      const opened = await call('term_open', { shell_id: shellId });
      if (opened.shell.id !== shellId) throw new Error(`requested ${shellId}, got ${opened.shell.id}`);
      await call('term_input', { term_id: opened.term_id, data: 'echo PACKAGED_PTY_OK\r' });
    } catch (e) { finish(e); }
  });
});
proc.on('error', finish);
proc.on('exit', code => { if (!finished) finish(new Error('backend exited ' + code + ': ' + log + '\n' + output)); });
