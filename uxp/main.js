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

// 手动点「启动」走这里：不节流，点了就等
async function launchBackend() {
  const btn = el('btnLaunch');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '启动中';
  await doLaunch(true);
  btn.textContent = '启动';
  btn.disabled = false;
}

async function doLaunch(manual) {
  lastLaunchTry = Date.now();
  if (manual) setStep('正在启动后台，第一次可能要几秒…');

  let launched = false;
  try {
    const shell = require('uxp').shell;
    try {
      await shell.openPath(APP_PATH);
      launched = true;
    } catch (e1) {
      try {
        await shell.openExternal('file://' + encodeURI(APP_PATH));
        launched = true;
      } catch (e2) {}
    }
  } catch (e3) {}

  if (!launched) {
    setStep('没权限拉起后台，请手动打开「应用程序 > AI直联」');
    return;
  }

  // 起来后立刻追一轮，连上就停，不用等下一次定时 ping
  // 注意：启动全程静默，不主动弹窗 —— 想看就点右下角「显示后台窗口」
  let tries = 0;
  clearTimeout(launchTimer);
  const chase = async () => {
    tries += 1;
    const r = await ping();
    if (r) {
      if (r.doubaoReady) setStep('后台已连接，可以执行了');
      else setStep('后台已连接 · 豆包没登录，点右下角「显示后台窗口」');
      return;
    }
    if (tries < 40) launchTimer = setTimeout(chase, 1000);
    else setStep('还是连不上：从菜单栏原子图标退出后，再点一次「启动」');
  };
  launchTimer = setTimeout(chase, 900);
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
    // 这是唯一会主动弹窗的时机：用户真的要干活了，才把窗口亮出来让他登录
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
    // 连不上就先当作没启动，直接帮用户拉起来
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
