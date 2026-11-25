// 豆包直连 · PS 面板
// 面板只负责「发指令 + 看进度」，真正的选区导出、豆包操作、贴回蒙版都在后台的 App 里做
const BASE = 'http://127.0.0.1:17860';
// 随 PS 启动：插件被 PS 加载时就检查后台，不在就拉起来
const APP_PATH = '/Users/xiaominr/Applications/AI直联.app';
let lastLaunchTry = 0;

const el = (id) => document.getElementById(id);

let busy = false;
let pollTimer = null;
let pingTimer = null;

function setDot(kind) {
  const d = el('dot');
  d.className = 'dot' + (kind ? ' ' + kind : '');
}

function setStep(t) {
  el('step').textContent = t || '';
}

function setBar(kind) {
  const f = el('fill');
  f.className = 'fill' + (kind ? ' ' + kind : '');
}

function setRunning(on) {
  busy = on;
  const b = el('btnRun');
  b.textContent = on ? '执行中…' : '执行';
  b.disabled = on;
}

async function get(path) {
  const res = await fetch(BASE + path, { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

// ---------- 连接状态 ----------
async function ping() {
  try {
    const r = await get('/ping');
    setDot('on');
    if (r.busy) el('status').textContent = '已连接 · 正在执行';
    else if (r.doubaoReady) el('status').textContent = '已连接 · 豆包就绪';
    else el('status').textContent = '已连接 · 豆包页面没开';
    return true;
  } catch (e) {
    setDot('off');
    el('status').textContent = '后台没起，正在拉起…';
    ensureBackend();
    return false;
  }
}

// 把后台 App 拉起来（1 分钟内只尝试一次，失败也不刷屏）
async function ensureBackend() {
  if (Date.now() - lastLaunchTry < 60000) return;
  lastLaunchTry = Date.now();
  try {
    const uxp = require('uxp');
    await uxp.shell.openPath(APP_PATH);
    setStep('后台启动中，几秒后自动连上…');
  } catch (err) {
    setStep('没能自动启动，请手动打开「应用程序 > AI直联」');
  }
}

// ---------- 缩略图 ----------
async function showThumb(path) {
  if (!path) return;
  try {
    const r = await get('/img?path=' + encodeURIComponent(path));
    if (r.ok && r.dataUri) {
      const img = el('thumb');
      img.src = r.dataUri;
      img.className = 'show';
      el('emptyTip').style.display = 'none';
    }
  } catch (e) {}
}

// ---------- 执行 ----------
async function run() {
  if (busy) return;
  const prompt = el('prompt').value.trim();
  if (!prompt) {
    setStep('先写一句要豆包怎么改');
    return;
  }

  setRunning(true);
  setBar('run');
  setStep('正在发给后台…');

  try {
    const r = await post('/run', { prompt, maskMode: el('maskMode').value });
    if (!r.ok) throw new Error(r.error || '后台拒绝了这个任务');
    startPoll();
  } catch (e) {
    fail(e.message || String(e));
  }
}

function startPoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(tick, 700);
}

async function tick() {
  let s = null;
  try {
    s = await get('/state');
  } catch (e) {
    return;
  }

  if (s.step) setStep(s.step);

  if (s.running) {
    if (!busy) setRunning(true);
    return;
  }

  if (!s.done) return;

  clearInterval(pollTimer);
  pollTimer = null;

  if (s.success && s.result) {
    setBar('done');
    const r = s.result;
    const b = r.bounds ? '贴回位置 ' + r.bounds.join(',') : '';
    const m = r.hasMask === 1 ? '已加蒙版' : '';
    setStep(['完成', b, m].filter(Boolean).join(' · '));
    if (r.selPng) showThumb(r.selPng);
    setRunning(false);
  } else {
    fail(s.error || '执行失败');
  }
}

function fail(msg) {
  setRunning(false);
  setBar('fail');
  setStep(msg);
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ---------- 后台窗口 ----------
async function showBackend() {
  try {
    await post('/show', {});
    setStep('后台窗口已叫出来');
  } catch (e) {
    setStep('后台没开：先从「豆包直连 PS」启动一次');
  }
}

// ---------- 初始化 ----------
function init() {
  el('btnRun').addEventListener('click', run);
  el('btnPing').addEventListener('click', async () => { await ping(); });
  el('btnShow').addEventListener('click', showBackend);

  el('maskMode').addEventListener('change', () => {
    try { localStorage.setItem('doubaoMaskMode', el('maskMode').value); } catch (e) {}
  });

  try {
    const saved = localStorage.getItem('doubaoMaskMode');
    if (saved) el('maskMode').value = saved;
  } catch (e) {}

  // 回车直接执行（Shift+回车换行）
  el('prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      run();
    }
  });

  ping();
  pingTimer = setInterval(() => { if (!busy) ping(); }, 6000);
}

init();
