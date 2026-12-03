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

// 参考图要用系统的「打开文件」框。uxp 模块拿不到就降级（参考图区提示不可用），
// 不能让它把整个面板脚本带崩
let lfs = null;
try { lfs = require('uxp').storage.localFileSystem; } catch (e) { lfs = null; }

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

// 把键盘还给 Photoshop。
// 踩过的坑：跑完自动 focus 回描述框，用户接着按 B / V / 空格想切 PS 工具，
// 按键全打进面板里 —— 日志里 focus 之后紧跟一条 input len=0，描述词直接被删光。
// 所以：面板永远不主动抢焦点，只有用户自己点描述框才进入输入态。
function releaseFocus() {
  try {
    const a = document.activeElement;
    if (a && a !== document.body && typeof a.blur === 'function') a.blur();
  } catch (e) {}
  // 只 blur 还不够：面板窗口仍然是 key window，PS 的快捷键照样进不来。
  // 把 Photoshop 主窗口提到前台，键盘才会回到画布。
  try {
    const ps = require('photoshop');
    if (ps && ps.app && typeof ps.app.bringToFront === 'function') ps.app.bringToFront();
  } catch (e) {}
}

function setRunning(on) {
  busy = on;
  const b = el('btnRun');
  b.textContent = on ? '执行中…' : '执行';
  b.disabled = on;
  // 描述框全程保持可编辑：执行完要能接着改一句话再跑，不能变成死框。
  // 但可编辑 ≠ 抢焦点：开跑和跑完都把键盘交回 PS，别在输入框里卡着。
  const t = el('prompt');
  if (t) {
    t.disabled = false;
    t.readOnly = false;
  }
  releaseFocus();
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
// 面板底部的提示语必须跟着真实状态走。
// 之前踩过：启动流程里 ping 一次、当时豆包页面还没加载完（no-editor），就写死成
// 「豆包没登录，点顶部『豆包』登录」再也不改 —— 后台其实早就就绪了，底部还挂着这句假警报。
const HINT_STEPS = [
  '',
  '等待指令',
  '后台已连接，可以执行了',
  '后台已连接 · 豆包没登录，点顶部「豆包」登录',
  '正在连接豆包页面…',
  '豆包没登录，点「豆包」登录',
  '豆包页面卡住，点「豆包」看看',
  '豆包还没登录，正在打开窗口…',
];

let lastPing = null;

function refreshHint(r) {
  const cur = (el('step').textContent || '').trim();
  if (HINT_STEPS.indexOf(cur) < 0) return; // 任务结果 / 错误信息不覆盖
  if (r.busy) return;
  if (r.doubaoReady) setStep('等待指令');
  else if (r.needLogin) setStep('豆包没登录，点「豆包」登录');
  else if (r.why === 'unresponsive') setStep('豆包页面卡住，点「豆包」看看');
  else setStep('正在连接豆包页面…');
}

async function ping() {
  try {
    const r = await get('/ping');
    lastPing = r;
    // 绿灯只代表「现在真的能跑」：后台通着但豆包没登录/页面卡住，一样是跑不了，
    // 显示绿灯会让人白点一次执行
    setDot((r.doubaoReady || r.busy) ? 'on' : 'off');
    setLaunchVisible(false);
    if (r.busy) el('status').textContent = '已连接 · 正在执行';
    else if (r.doubaoReady) el('status').textContent = '已连接 · 豆包就绪';
    else if (r.needLogin) el('status').textContent = '已连接 · 请点「豆包」登录';
    else if (r.why === 'unresponsive') el('status').textContent = '豆包页面卡住了';
    else el('status').textContent = '已连接 · 豆包没准备好';
    refreshHint(r);
    // 收起态会藏掉「豆包」按钮，但没就绪时它正是唯一能救场的入口，得露出来
    syncShowBtn();
    return r;
  } catch (e) {
    setDot('off');
    el('status').textContent = '后台没启动';
    setLaunchVisible(true);
    ensureBackend();
    return false;
  }
}

// 收起态：豆包没就绪时把「豆包」按钮显示出来，否则保持隐藏
function syncShowBtn() {
  const compact = document.body.className === 'compact';
  const need = !(lastPing && lastPing.doubaoReady);
  const b = el('btnShow');
  if (!b) return;
  b.style.display = (compact && !need) ? 'none' : 'inline-block';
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
  try {
    shell = require('uxp').shell;
  } catch (e) {
    setStep('这个面板拿不到系统接口：' + errText(e));
    return;
  }

  // 先筛出真实存在的路径再试。
  // 否则会把不存在的候选也 openPath 一遍，"找不到文件" 这种噪音就混进错误信息里，
  // 让人误以为是 App 装坏了。
  const existing = [];
  for (const p of APP_CANDIDATES) {
    if (await fileExists(p)) existing.push(p);
  }
  if (existing.length === 0) {
    setStep('没找到 App：请确认 ~/Applications/AIDirect.app 存在（Finder 里显示为「AI直联」）');
    return;
  }

  let launched = false;
  const tried = [];

  // openPath 是唯一可行的一条：.app 本质是目录，目录没有扩展名，
  // 所以 manifest 的 launchProcess.extensions 里必须有空字符串 ""，否则必然报
  // Extension "" is not accepted。第二个参数是授权框里给用户看的说明文字。
  // （openExternal 用 file:// 打开 app 不行 —— 只会开一个 Finder 窗口，Adobe 官方也确认不支持）
  const NOTE = 'AI 直联需要在后台启动一个常驻服务（豆包网页 + 自动贴回），面板才能把改好的图送回 Photoshop';
  for (const p of existing) {
    if (launched) break;
    try {
      const r = await shell.openPath(p, NOTE);
      // 官方约定：成功 resolve 空字符串，失败 resolve 错误信息（个别情况才抛异常）
      if (r === '' || r === undefined || r === null) launched = true;
      else tried.push(p.split('/').pop() + ' → ' + String(r).slice(0, 80));
    } catch (e) {
      tried.push(p.split('/').pop() + ' → ' + errText(e));
    }
  }

  // 不管上面成功与否，都追一轮 ping —— 系统授权框可能要等用户点「允许」，
  // App 是过几秒才真的起来，当场报错不代表没打开
  let tries = 0;
  const maxTries = launched ? 40 : 20;
  clearTimeout(launchTimer);
  const chase = async () => {
    tries += 1;
    const r = await ping();
    if (r) {
      // 只说当前确实成立的话：后台刚起来时豆包页面可能还没加载完，
      // 那一刻就写死「没登录」会变成假警报，之后再也刷不掉
      if (r.doubaoReady) setStep('后台已连接，可以执行了');
      else if (r.needLogin) setStep('豆包没登录，点「豆包」登录');
      else setStep('正在连接豆包页面…');
      return;
    }
    if (tries < maxTries) {
      launchTimer = setTimeout(chase, 1000);
      return;
    }
    if (!launched) {
      setStep('启动失败：' + tried.join('；') + '（首次会弹授权框，点「允许」并勾上记住选择，之后就一键直连）');
    } else {
      // openPath 返回成功 ≠ 系统真的把 app 启动起来了。
      // 实测：PS 的插件进程把请求交给系统后会被静默丢掉，app 根本没起来。
      setStep('系统没让 Photoshop 直接启动后台：请到「应用程序」里双击一次「AI直联」；登录过一次系统后它会自动随 PS 起来');
    }
  };
  launchTimer = setTimeout(chase, 900);
}

function errText(e) {
  if (!e) return '未知错误';
  return String(e.message || e.error || e).slice(0, 120);
}

// 查一个路径在不在。拿不到本地文件系统接口时按「存在」处理，
// 让 openPath 自己去试，失败报错也更准。
async function fileExists(p) {
  try {
    const fs = require('uxp').storage.localFileSystem;
    await fs.getEntryWithUrl('file://' + p);
    return true;
  } catch (e) {
    const msg = errText(e);
    // 明确是「不存在」才算不存在；权限等其它问题不拦，交给 openPath
    return !/not found|no such|ENOENT|不存在/i.test(msg);
  }
}

// ---------- 执行 ----------
async function run() {
  if (busy) return;
  const prompt = el('prompt').value.trim();
  // 只拖了参考图、没写描述也放行：后台会给一句默认的「照着第一张的感觉改」
  if (!prompt && !refFile) {
    setStep('先写一句描述词，或者选一张参考图');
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
    // uploadScope=auto：PS 里框了矩形选框就只改框住那块，没框就改整幅。
    // 这个判断得由 PS 侧的脚本做（面板这边读不到选区边界）
    const payload = { prompt, maskMode: el('maskMode').value, uploadScope: 'auto' };
    if (refFile && refFile.path) payload.ref = { path: refFile.path, name: refFile.name };
    const r = await post('/run', payload);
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
    // 说清楚这次到底改了多大范围：框了选框就是「只改框内」，没框就是整幅。
    // 用户框完又按了 Ctrl+D 的情况不少，这里能把误操作直接亮出来
    const scope = r.scope === 'sel' ? '只改框内' : '改整幅';
    const m = r.hasMask === 1 ? '已加蒙版' : '';
    setStep(['完成', scope, m].filter(Boolean).join(' · '));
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

// ---------- 收起 / 展开 ----------
// 面板被拖成浮动窗口、缩到画布角落时，收成只有「写描述 + 执行」的窄条。
// 注意：浮动/停靠和关闭按钮是 Photoshop 自己的面板行为，插件改不了它，
// 这里只控制面板内部的内容多少。
const FOLD_KEY = 'aiFoldCompact';

function setCompact(on, save) {
  document.body.className = on ? 'compact' : '';
  el('btnFold').textContent = on ? '还原面板' : '浮动按钮';
  el('btnFold').title = on ? '展开回完整面板' : '把面板收成窄条，方便浮在画布角落';
  el('btnFold').className = 'fold' + (on ? ' on' : '');

  // 除了上面的 class，再直接控一遍 display ——
  // UXP 对 `body.compact .label` 这类后代选择器支持得没那么稳，
  // 收不起来就等于没做，所以这里不赌 CSS。
  const labels = document.querySelectorAll('.label');
  for (let i = 0; i < labels.length; i++) labels[i].style.display = on ? 'none' : '';
  el('btnShow').style.display = on ? 'none' : 'inline-block';
  el('btnPing').style.display = on ? 'none' : 'inline-block';
  el('maskMode').style.display = on ? 'none' : '';
  el('foot').style.display = on ? 'none' : '';
  if (on) syncShowBtn();
  el('prompt').style.height = on ? '54px' : '96px';
  el('prompt').style.marginBottom = on ? '8px' : '10px';
  el('btnRun').style.height = on ? '28px' : '32px';
  el('btnRun').style.marginBottom = on ? '8px' : '10px';

  if (save) {
    try { localStorage.setItem(FOLD_KEY, on ? '1' : '0'); } catch (e) {}
  }
}

// ---------- 参考图 ----------
// 用户把一张「照着这个来」的图丢进来，后台会把它和 PS 里的图一起发给豆包：
// 第一张是参考图，第二张待修改。豆包按附件顺序理解，所以顺序不能反。
let refFile = null;

function renderRef() {
  const picked = !!refFile;
  const pick = el('btnRef');
  const item = el('refItem');
  if (pick) pick.style.display = picked ? 'none' : 'block';
  if (item) {
    item.className = picked ? 'refitem on' : 'refitem';
    item.style.display = picked ? 'flex' : 'none';
  }
  if (picked) el('refName').textContent = refFile.name;
}

async function pickRef() {
  if (!lfs) { setStep('这个 PS 版本的 UXP 不支持选文件，参考图暂时用不了'); return; }
  try {
    const f = await lfs.getFileForOpening({ types: ['png', 'jpg', 'jpeg', 'webp', 'gif'] });
    if (!f) return;
    refFile = { path: f.nativePath || f.url || '', name: f.name || 'reference' };
    if (!refFile.path) {
      refFile = null;
      setStep('拿不到这个文件的路径，换一张试试');
      renderRef();
      return;
    }
    renderRef();
    setStep('参考图已选：' + refFile.name + '（第一张是参考图，第二张是 PS 里的图）');
  } catch (e) {
    setStep('选参考图失败：' + errText(e));
  }
}

function clearRef() {
  refFile = null;
  renderRef();
  setStep('参考图已移除');
}

// UXP 能不能接住从 Finder 拖进来的文件，各版本不一样 —— 挂上试试，接不到就提示用按钮
function bindRefDrop() {
  const box = el('refBox');
  if (!box) return;
  ['dragenter', 'dragover'].forEach((t) => {
    box.addEventListener(t, (e) => { try { e.preventDefault(); } catch (err) {} });
  });
  box.addEventListener('drop', (e) => {
    try { e.preventDefault(); } catch (err) {}
    try {
      const dt = e.dataTransfer;
      const f = dt && dt.files && dt.files[0];
      const p = f && (f.nativePath || f.path);
      if (!p) { setStep('拖进来的文件读不到路径，点上面那行按钮选一张'); return; }
      refFile = { path: p, name: f.name || 'reference' };
      renderRef();
      setStep('参考图已选：' + refFile.name);
    } catch (err) {
      setStep('拖入失败，点按钮选一张');
    }
  });
}

// ---------- 初始化 ----------
function init() {
  el('btnRun').addEventListener('click', run);
  el('btnPing').addEventListener('click', async () => { await ping(); });
  el('btnLaunch').addEventListener('click', launchBackend);
  el('btnShow').addEventListener('click', showBackend);
  el('btnRef').addEventListener('click', pickRef);
  el('btnRefDel').addEventListener('click', clearRef);
  bindRefDrop();
  renderRef();
  el('btnFold').addEventListener('click', () => {
    setCompact(document.body.className !== 'compact', true);
  });
  setLaunchVisible(false);

  // 记住上次是收起还是展开
  try {
    if (localStorage.getItem(FOLD_KEY) === '1') setCompact(true, false);
  } catch (e) {}

  el('maskMode').addEventListener('change', () => {
    try { localStorage.setItem('doubaoMaskMode', el('maskMode').value); } catch (e) {}
  });

  try {
    const saved = localStorage.getItem('doubaoMaskMode');
    if (saved) el('maskMode').value = saved;
  } catch (e) {}

  // 诊断：查「描述框打不进字」到底是按键没到、还是到了但值没变。
  // 排查完这段可以直接删，不影响功能
  let lastLog = 0;
  const diag = (m) => {
    const now = Date.now();
    if (now - lastLog < 250) return;
    lastLog = now;
    try { fetch(BASE + '/log?m=' + encodeURIComponent(m)).catch(() => {}); } catch (e) {}
  };
  el('prompt').addEventListener('focus', () => diag('prompt focus'));
  el('prompt').addEventListener('blur', () => diag('prompt blur'));

  // 输入态提示：UXP 的光标很淡，光靠光标分不清「到底有没有在输入」，
  // 所以聚焦时整块变浅底深字 + 标签改成「正在输入…」，一眼能确认
  const pl = el('promptLabel');
  const plDefault = pl ? pl.textContent : '';
  el('prompt').addEventListener('focus', () => {
    if (!pl) return;
    pl.textContent = '正在输入…（回车执行 · Shift+回车换行）';
    pl.className = 'label on';
  });
  el('prompt').addEventListener('blur', () => {
    if (!pl) return;
    pl.textContent = plDefault;
    pl.className = 'label';
  });
  el('prompt').addEventListener('keydown', (e) => diag('prompt key=' + e.key));
  el('prompt').addEventListener('input', () => diag('prompt input len=' + el('prompt').value.length));

  // 回车直接执行（Shift+回车换行）
  el('prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      run();
    }
  });

  // 点面板里别的地方（按钮、空白、下拉）就把描述框的键盘交出去：
  // 有人会觉得「没点输入框却在输入」，实际是焦点一直留在框里
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t && (t.id === 'prompt' || (t.closest && t.closest('#prompt')))) return;
    try { if (document.activeElement === el('prompt')) el('prompt').blur(); } catch (err) {}
  }, true);

  // 面板刚打开时也别带着焦点进来：先清一次，键盘留在 PS
  setTimeout(() => {
    try {
      const a = document.activeElement;
      if (a && a !== document.body && typeof a.blur === 'function') a.blur();
    } catch (e) {}
  }, 400);

  // 描述词存一份：万一被误触清空、或者 PS 重启面板重载，写好的话不用重打
  const PROMPT_KEY = 'doubaoPromptDraft';
  let savePromptT = null;
  el('prompt').addEventListener('input', () => {
    clearTimeout(savePromptT);
    savePromptT = setTimeout(() => {
      try { localStorage.setItem(PROMPT_KEY, el('prompt').value); } catch (e) {}
    }, 400);
  });
  try {
    if (!el('prompt').value) {
      const draft = localStorage.getItem(PROMPT_KEY);
      if (draft) el('prompt').value = draft;
    }
  } catch (e) {}

  ping();
  pingTimer = setInterval(() => { if (!busy) ping(); }, 6000);

  // 面板一加载就报个到：后台日志里能看到「panel v16」，据此判断 PS 到底加载了哪一版。
  // 排查「改了面板却没生效」时，这一行能省掉很多猜。
  fetch(BASE + '/hi?v=26').catch(() => {});
}

init();
