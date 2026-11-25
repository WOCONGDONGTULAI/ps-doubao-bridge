// AI 直联 · PS 面板
// 面板只负责「发指令 + 看进度」，真正的选区导出、豆包操作、贴回蒙版都在后台的 App 里做
const BASE = 'http://127.0.0.1:17860';

// 后台 App 的可能位置：先试纯 ASCII 路径（UXP 的 openPath 对中文路径不一定稳），再试中文路径
const APP_CANDIDATES = [
  '/Users/xiaominr/Applications/AIDirect.app',
  '/Applications/AIDirect.app',
];
let lastLaunchTry = 0;

const el = (id) => document.getElementById(id);

let busy = false;
let pollTimer = null;
let pingTimer = null;
let launchTimer = null;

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
    setLaunchVisible(false);
    if (r.busy) el('status').textContent = '已连接 · 正在执行';
    else if (r.doubaoReady) el('status').textContent = '已连接 · 豆包就绪';
    else el('status').textContent = '已连接 · 请登录豆包';
    return r;
  } catch (e) {
    setDot('off');
    el('status').textContent = '后台没启动';
    setLaunchVisible(true);
    ensureBackend();
    return false;
  }
}

// 「启动」按钮只在后台没起来时出现
function setLaunchVisible(on) {
  const b = el('btnLaunch');
  if (!b) return;
  b.style.display = on ? 'inline-block' : 'none';
}

// 自动拉起（1 分钟内只尝试一次，失败也不刷屏）
async function ensureBackend() {
  if (Date.now() - lastLaunchTry < 60000) return;
  await doLaunch(false);
}

// 手动点「启动」：不节流，点了就等
async function launchBackend() {
  const btn = el('btnLaunch');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '启动中';
  await doLaunch(true);
  btn.textContent = '启动';
  btn.disabled = false;
}

// 逐条尝试所有可行的拉起方式，失败时把每一步的真实报错留在界面上
async function doLaunch(manual) {
  lastLaunchTry = Date.now();
  if (manual) setStep('正在启动后台…');

  let shell = null;
  let launchErr = '';
  try {
    shell = require('uxp').shell;
  } catch (e) {
    setStep('这个面板拿不到系统接口：' + errText(e));
    return;
  }

  let launched = false;
  const tried = [];

  // ① openPath：最正规的方式，需要 manifest 里的 launchProcess 权限
  for (const p of APP_CANDIDATES) {
    if (launched) break;
    try {
      await shell.openPath(p);
      launched = true;
    } catch (e) {
      tried.push('openPath ' + p.split('/').pop() + ' → ' + errText(e));
    }
  }

  // ② openExternal：退路，需要 file scheme 权限
  if (!launched) {
    for (const p of APP_CANDIDATES) {
      if (launched) break;
      try {
        await shell.openExternal('file://' + encodeURI(p));
        launched = true;
      } catch (e) {
        tried.push('openExternal → ' + errText(e));
      }
    }
  }

  if (!launched) {
    setStep('启动失败：' + tried.join('；'));
    return;
  }

  // 起来后追一轮，连上就停。启动全程静默，不主动弹窗
  let tries = 0;
  clearTimeout(launchTimer);
  const chase = async () => {
    tries += 1;
    const r = await ping();
    if (r) {
      if (r.doubaoReady) setStep('后台已连接，可以执行了');
      else setStep('后台已连接 · 豆包没登录，点顶部「豆包」登录');
      return;
    }
    if (tries < 40) launchTimer = setTimeout(chase, 1000);
    else setStep('发出了启动请求但连不上：从应用程序里手动打开一次「AI直联」，之后点 Dock 图标即可');
  };
  launchTimer = setTimeout(chase, 900);
}

function errText(e) {
  if (!e) return '未知错误';
  return String(e.message || e.error || e).slice(0, 120);
}

// ---------- 执行 ----------
async function run() {
  if (busy) return;
  const prompt = el('prompt').value.trim();
  if (!prompt) {
    setStep('先写一句描述词');
    return;
  }

  // 先确认后台和豆包都活着，别跑到一半才失败
  let st = null;
  try {
    st = await get('/ping');
  } catch (e) {
    setStep('后台没启动，先点上面的「启动」');
    setLaunchVisible(true);
    return;
  }
  if (!st.doubaoReady) {
    // 唯一会主动弹窗的时机：真要干活了，才把窗口亮出来让他登录
    setStep('豆包还没登录，正在打开窗口…');
    try { await post('/show', {}); } catch (e) {}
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

// ---------- 豆包窗口 ----------
async function showBackend() {
  try {
    const r = await post('/show', {});
    setStep('豆包窗口已打开');
  } catch (e) {
    // 连不上说明后台没起来，直接帮他拉
    await doLaunch(true);
  }
}

// ---------- 初始化 ----------
function init() {
  el('btnRun').addEventListener('click', run);
  el('btnPing').addEventListener('click', async () => { await ping(); });
  el('btnLaunch').addEventListener('click', launchBackend);
  el('btnShow').addEventListener('click', showBackend);
  setLaunchVisible(false);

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
