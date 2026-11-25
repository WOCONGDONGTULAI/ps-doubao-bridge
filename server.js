// 本地控制服务：给 PS 里的 UXP 面板调用
// 只监听 127.0.0.1，端口固定，面板通过它下发指令、读进度、取缩略图
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const flow = require('./automation');
const bridge = require('./ps/bridge');

const PORT = 17860;

const state = {
  taskId: null,
  step: '',
  running: false,
  done: false,
  success: false,
  error: null,
  result: null,
  startedAt: 0,
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

function send(res, code, obj) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 4e6) raw = raw.slice(0, 4e6); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// 只在桥目录里找图，避免任意路径读取
function safePath(p) {
  const dir = bridge.ensureDir();
  const abs = path.resolve(String(p || ''));
  if (!abs.startsWith(dir + path.sep)) return null;
  return abs;
}

let showWin = () => {};
let quitApp = () => {};

function startRun(payload) {  if (state.running) return { ok: false, error: '上一单还在跑，等它完成' };

  const taskId = 'p' + Date.now().toString(36);
  state.taskId = taskId;
  state.running = true;
  state.done = false;
  state.success = false;
  state.error = null;
  state.result = null;
  state.step = '准备中…';
  state.startedAt = Date.now();

  (async () => {
    try {
      const r = await flow.runFlow({
        prompt: payload.prompt,
        maskMode: payload.maskMode,
        uploadScope: payload.uploadScope,
        onStep: (m) => { state.step = m; },
      });
      state.result = r;
      state.success = true;
      state.step = '已贴回 PS';
    } catch (e) {
      state.error = e && e.message ? e.message : String(e);
      state.success = false;
      state.step = '失败';
    } finally {
      state.running = false;
      state.done = true;
    }
  })();

  return { ok: true, taskId };
}

function handler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1:' + PORT);

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  if (url.pathname === '/ping') {
    return send(res, 200, {
      ok: true,
      app: 'AI 直联',
      doubaoReady: !!flow.findGuest(),
      busy: state.running,
      port: PORT,
    });
  }

  if (url.pathname === '/state') {
    return send(res, 200, { ok: true, ...state });
  }

  if (url.pathname === '/run' && req.method === 'POST') {
    return readBody(req).then((body) => {
      if (!String(body.prompt || '').trim() && !body.allowEmpty) {
        return send(res, 400, { ok: false, error: '先写一句要怎么改' });
      }
      send(res, 200, startRun(body));
    });
  }

  // 优雅退出：走 app.quit() 让 Chromium 把 cookie/登录态落盘，
  // 直接 kill 会丢掉未 flush 的登录信息
  if (url.pathname === '/quit') {
    send(res, 200, { ok: true });
    setTimeout(() => { try { quitApp(); } catch (_) {} }, 200);
    return;
  }

  if (url.pathname === '/show') {
    let visible = null;
    try { visible = showWin(); } catch (_) {}
    return send(res, 200, { ok: true, visible: visible });
  }

  // 面板要显示的选区/结果缩略图，转成 data URI 直接给 img
  if (url.pathname === '/img') {
    const p = safePath(url.searchParams.get('path'));
    if (!p) return send(res, 400, { ok: false, error: '路径不合法' });
    try {
      const buf = fs.readFileSync(p);
      return send(res, 200, { ok: true, dataUri: 'data:image/png;base64,' + buf.toString('base64') });
    } catch (e) {
      return send(res, 404, { ok: false, error: '读不到图' });
    }
  }

  return send(res, 404, { ok: false, error: 'no route' });
}

function start(opts) {
  if (opts && typeof opts.showWindow === 'function') showWin = opts.showWindow;
  if (opts && typeof opts.quitApp === 'function') quitApp = opts.quitApp;
  const srv = http.createServer(handler);
  srv.on('error', (e) => {
    if (e.code === 'EADDRINUSE') return; // 已经有一个在跑，忽略
    try { fs.appendFileSync('/tmp/dy-app.log', `[srv] ${e.message}\n`); } catch (_) {}
  });
  srv.listen(PORT, '127.0.0.1');
  return srv;
}

module.exports = { start, PORT, state };
