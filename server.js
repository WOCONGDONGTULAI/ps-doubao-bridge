// 本地控制服务：给 PS 里的 UXP 面板调用
// 只监听 127.0.0.1，端口固定，面板通过它下发指令、读进度、取缩略图
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const flow = require('./automation');
const bridge = require('./ps/bridge');

const PORT = 17860;

// 单任务硬上限：真跑完一单通常 20～40 秒，等豆包最久 5 分钟。
// 超过 8 分钟还没收尾，肯定是哪一步挂死了 —— 这时必须把状态强行复位，
// 否则面板会永远停在「执行中…」，只能重启才能再干活。
const HARD_TIMEOUT = 8 * 60 * 1000;
// 多久没有任何进度更新，就认为上一单已经死了，允许新任务直接覆盖它
const STALE_RESET = 3 * 60 * 1000;

const state = {
  taskId: null,
  step: '',
  running: false,
  done: false,
  success: false,
  error: null,
  result: null,
  startedAt: 0,
  updatedAt: 0,
};

// 正在跑的那一单的「取消开关」。流程在每个步骤边界看它一眼，
// 置 true 之后就自己收场，不再往用户画布上贴东西
let currentAbort = null;

function setStep(m) {
  state.step = m;
  state.updatedAt = Date.now();
}

// 收尾。taskId 守卫很关键：取消或超时之后旧流程还挂在某个 await 上，
// 它醒来时不能再回写状态，否则新任务会被上一单的结局覆盖
function finish(taskId, ok, err, result) {
  if (state.taskId !== taskId) {
    // 已经取消或已被新任务接管：旧流程醒来后只记一笔，绝不动当前状态
    if (err) log('旧流程收尾（已忽略）: ' + err);
    return;
  }
  state.running = false;
  state.done = true;
  state.success = !!ok;
  state.error = ok ? null : (err || '未知错误');
  state.result = ok ? result : null;
  state.step = ok ? '已贴回 PS' : (err === '已取消' ? '已取消' : '失败');
  state.updatedAt = Date.now();
  log('finish ' + (ok ? 'ok' : 'fail') + ' task=' + taskId + (ok ? '' : ' err=' + err));
  if (currentAbort) currentAbort.cancelled = true;
  currentAbort = null;
}

function log(msg) {
  try {
    fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [srv] ${msg}\n`);
  } catch (e) {}
}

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

// 问豆包页面自己：登录了没、编辑器在不在。
// 只看 findGuest() 是不够的 —— 登录掉了 webview 照样活着，面板却会显示「豆包就绪」，
// 然后用户点执行，跑到上传那步才报错，前面白等一轮。
async function guestState() {
  const wc = flow.findGuest();
  if (!wc) return { ready: false, needLogin: false, why: 'no-page' };
  try {
    const raw = await Promise.race([
      wc.executeJavaScript(`(function(){
        try {
          var login = !!document.querySelector('[data-testid="to_login_button"]');
          var ed = !!document.querySelector('div.tiptap.ProseMirror, [contenteditable="true"]');
          return JSON.stringify({ login: login, ed: ed });
        } catch (e) { return ''; }
      })()`, false),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1200)),
    ]);
    const s = JSON.parse(raw || '{}');
    if (s.login) return { ready: false, needLogin: true, why: 'need-login' };
    if (!s.ed) return { ready: false, needLogin: false, why: 'no-editor' };
    return { ready: true, needLogin: false, why: '' };
  } catch (e) {
    // 页面被系统文件框挂住时就会走到这里
    return { ready: false, needLogin: false, why: 'unresponsive' };
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    // 带参考图时 body 会到几 MB（base64 膨胀 4/3），上限给到 32MB
    req.on('data', (c) => { raw += c; if (raw.length > 32e6) raw = raw.slice(0, 32e6); });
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
let hideWin = () => {};
let quitApp = () => {};

// 卡死的上一单：清掉状态放行新任务。
// taskId 故意不动 —— 旧流程醒来时会被 finish 的 taskId 守卫挡住，不会污染新任务
function clearStale() {
  const stale = Date.now() - (state.updatedAt || state.startedAt || 0);
  if (stale < STALE_RESET) return false;
  log('watchdog: 上一单 ' + Math.round(stale / 1000) + 's 没进度，强制复位');
  if (currentAbort) currentAbort.cancelled = true;
  state.running = false;
  state.done = true;
  state.success = false;
  state.error = '上一单卡住了，已自动复位';
  currentAbort = null;
  return true;
}

// 分块全图每一块都要单独等豆包出图（约 2.5～3 分钟，串行），硬超时必须按档位放宽：
// 高 24 块级、中 12 块级、低 6 块级（按 3648×5472），每块再留出上传/下载/重试的余量
const TILE_HARD_TIMEOUT = {
  high: 110 * 60 * 1000,
  mid: 65 * 60 * 1000,
  low: 35 * 60 * 1000,
};

// 起一单：任务号、状态复位、硬超时都在这里，具体干什么由 fn 决定。
// 「执行」和「回传」共用这套 —— 两者都会有卡死的可能，出口也得一样
function launch(label, busyMsg, fn, timeoutMs) {
  if (state.running && !clearStale()) return { ok: false, error: busyMsg };
  const hardMs = timeoutMs || HARD_TIMEOUT;

  const taskId = 'p' + Date.now().toString(36);
  const run = { cancelled: false };
  currentAbort = run;

  state.taskId = taskId;
  state.running = true;
  state.done = false;
  state.success = false;
  state.error = null;
  state.result = null;
  state.startedAt = Date.now();
  setStep(label + '…');

  const guard = setTimeout(() => {
    if (state.taskId === taskId && state.running) {
      log('watchdog: 任务超过 ' + Math.round(hardMs / 60000) + ' 分钟，强制收尾');
      run.cancelled = true;
      finish(taskId, false, '任务超时（已等 ' + Math.round(hardMs / 60000) + ' 分钟），可点「重试」或「回传」');
    }
  }, hardMs);

  (async () => {
    try {
      const r = await fn({
        // 进度只写给「还是自己这一单」的状态，避免旧流程污染新任务
        onStep: (m) => { if (state.taskId === taskId) setStep(m); },
        shouldAbort: () => run.cancelled,
      });
      finish(taskId, true, null, r);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      // 用户点了取消：这不是故障，别当成错误吓人
      finish(taskId, false, e && e.aborted ? '已取消' : msg);
    } finally {
      clearTimeout(guard);
    }
  })();

  return { ok: true, taskId };
}

function startRun(payload) {
  const payloadTier = String(payload.tileFull || '');
  return launch('准备中', '上一单还在跑，先点「取消」再执行', (h) => flow.runFlow({
    prompt: payload.prompt,
    maskMode: payload.maskMode,
    uploadScope: payload.uploadScope,
    tileFull: payload.tileFull,
    // 自动对位：默认开（面板传 false 才关）
    autoAlign: payload.autoAlign !== false,
    ref: payload.ref,
    onStep: h.onStep,
    shouldAbort: h.shouldAbort,
  }), TILE_HARD_TIMEOUT[payloadTier] || HARD_TIMEOUT);
}

// 回传：图已经在手里（或豆包页面上已经生成），只是没贴进 PS。
// 不重新让豆包出图 —— 不碰输入框、不发消息，所以也不需要描述词。
// 面板上的「执行」卡住时可以先用「取消」脱身，再点「回传」把这一单捞回来
function startRescue(payload) {
  return launch('回传上一张', '上一单还在跑，先点「取消」再回传', (h) => flow.rescue({
    maskMode: payload && payload.maskMode,
    onStep: h.onStep,
    shouldAbort: h.shouldAbort,
  }));
}

// 取消：立刻把面板解放出来（不等流程自己醒），同时通知流程收手
function cancelRun() {
  const wasRunning = state.running;
  const tid = state.taskId;
  if (currentAbort) currentAbort.cancelled = true;
  if (wasRunning) {
    log('cancel requested task=' + tid);
    finish(tid, false, '已取消');
    // 清掉 taskId：底层流程可能还挂在某个 await 上，它醒来时不能再改写结局
    state.taskId = null;
  } else {
    state.done = true;
    state.running = false;
    state.success = false;
    state.error = '已取消';
    state.step = '已取消';
    state.updatedAt = Date.now();
  }
  return { ok: true, cancelled: wasRunning };
}

function handler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1:' + PORT);

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  // 面板侧诊断上报：只在面板里用得到，用来查「文本框打了字却进不去」这类问题
  if (url.pathname === '/log') {
    try { fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [panel] ${url.searchParams.get('m')}\n`); } catch (e) {}
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/hi') {
    // 面板加载时报到，用来确认 Photoshop 加载的是哪一版插件代码
    try { fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [panel] loaded v=${url.searchParams.get('v')}\n`); } catch (e) {}
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/ping') {
    // 别拿「有 webview」当「能用」：登录掉了页面照样在，得问页面本身。
    // 加超时是因为渲染进程一旦被系统文件框挂住，executeJavaScript 会永远不返回。
    return guestState().then((g) => send(res, 200, {
      ok: true,
      app: 'AI 直联',
      doubaoReady: g.ready,
      needLogin: g.needLogin,
      why: g.why,
      busy: state.running,
      port: PORT,
    }));
  }

  if (url.pathname === '/state') {
    // 顺带告诉面板「手里有没有一张能回传的图」：
    // 失败/取消之后，面板据此把「回传」按钮亮出来，不用用户自己去猜还有没有救
    let shot = { has: false };
    try { shot = flow.shotInfo(); } catch (e) {}
    return send(res, 200, { ok: true, ...state, rescue: shot });
  }

  if (url.pathname === '/run' && req.method === 'POST') {
    return readBody(req).then((body) => {
      if (!String(body.prompt || '').trim() && !body.allowEmpty) {
        return send(res, 400, { ok: false, error: '先写一句要怎么改' });
      }
      send(res, 200, startRun(body));
    });
  }

  // 回传：把上一单拿到的图重新贴回 PS。卡死不回传时的唯一出路，
  // 不需要描述词、不重新出图，所以不校验 prompt
  if (url.pathname === '/rescue' && req.method === 'POST') {
    return readBody(req).then((body) => send(res, 200, startRescue(body)));
  }

  // 校准：把刚贴回来那一层推几个像素 / 缩放一点。
  // 同步等 PS 返回，不进任务队列 —— 用户点一下要马上看到画布动，
  // 走 /run 那套状态机会被「上一单还在跑」挡住
  if (url.pathname === '/nudge' && req.method === 'POST') {
    return readBody(req).then(async (body) => {
      const dx = Number(body.dx) || 0;
      const dy = Number(body.dy) || 0;
      const scale = Number(body.scale) || 100;
      if (!dx && !dy && Math.abs(scale - 100) < 0.001) {
        return send(res, 200, { ok: true, skipped: true });
      }
      try {
        const r = await bridge.nudgeLayer(dx, dy, scale);
        log('nudge dx=' + dx + ' dy=' + dy + ' scale=' + scale + ' -> ' + JSON.stringify(r.bounds || r));
        return send(res, 200, { ok: true, ...r });
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        log('nudge 失败: ' + msg);
        return send(res, 500, { ok: false, error: msg });
      }
    });
  }

  // 取消：面板上「执行」在执行中会变成「取消」。
  // 立刻复位状态，不等底层流程醒过来 —— 否则用户还得再等一次超时
  if (url.pathname === '/cancel' && req.method === 'POST') {
    return send(res, 200, cancelRun());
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

  // 收起到后台。以前只有托盘菜单能点，加个 HTTP 口方便自动化验证
  if (url.pathname === '/hide') {
    try { hideWin(); } catch (_) {}
    return send(res, 200, { ok: true });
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
  if (opts && typeof opts.hideWindow === 'function') hideWin = opts.hideWindow;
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
