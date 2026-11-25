const wv = document.getElementById('db');
const statusEl = document.getElementById('status');
const promptEl = document.getElementById('prompt');
const btnRun = document.getElementById('btnRun');
const btnPing = document.getElementById('btnPing');
const maskEl = document.getElementById('maskMode');

let lastExport = null;

// 蒙版模式：记住上次选择
const MASK_KEY = 'dy.maskMode';
try {
  const saved = localStorage.getItem(MASK_KEY);
  if (saved) maskEl.value = saved;
} catch (e) {}
maskEl.addEventListener('change', () => {
  try { localStorage.setItem(MASK_KEY, maskEl.value); } catch (e) {}
});
function maskMode() {
  const v = maskEl.value;
  return ['none', 'reveal', 'clip'].includes(v) ? v : 'clip';
}

const MASK_LABEL = { none: '未加蒙版', reveal: '已加蒙版（显示全部）', clip: '已加蒙版（只保留选区内）' };

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = cls || '';
}

const PROBE_CODE = `(() => {
  const pick = (el, n) => {
    const o = { tag: el.tagName };
    o.cls = (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').toString().slice(0, 120);
    o.id = el.id || '';
    o.ph = el.getAttribute && (el.getAttribute('placeholder') || '') || '';
    o.aria = el.getAttribute && (el.getAttribute('aria-label') || '') || '';
    o.txt = (el.innerText || el.textContent || '').trim().slice(0, 30);
    const r = el.getBoundingClientRect();
    o.box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    if (n) o.name = n;
    return o;
  };
  const q = (sel, lim) => Array.from(document.querySelectorAll(sel)).slice(0, lim || 30).map(e => pick(e));
  return JSON.stringify({
    url: location.href,
    title: document.title,
    bodyLen: document.body ? document.body.innerText.length : 0,
    textareas: q('textarea'),
    editables: q('[contenteditable="true"]'),
    fileInputs: Array.from(document.querySelectorAll('input[type=file]')).map(e => ({
      accept: e.accept, multiple: e.multiple,
      cls: (e.className || '').toString().slice(0, 100),
      hidden: e.offsetParent === null
    })),
    buttons: q('button', 50),
    imgs: Array.from(document.querySelectorAll('img')).slice(0, 25).map(i => ({
      src: (i.src || '').slice(0, 120),
      nw: i.naturalWidth, nh: i.naturalHeight,
      cls: (i.className || '').toString().slice(0, 60)
    })),
    loginHints: /登录|扫码|手机号/.test((document.body && document.body.innerText || '').slice(0, 2000))
  }, null, 1);
})()`;

async function probe() {
  try {
    const raw = await wv.executeJavaScript(PROBE_CODE);
    await window.dy.writeDebug('dom_probe.json', raw);
    const info = JSON.parse(raw);
    setStatus(`已连接 · 输入框 ${info.textareas.length + info.editables.length} · 文件口 ${info.fileInputs.length} · 按钮 ${info.buttons.length}`, 'ok');
    await window.dy.log('probe ok textareas=' + info.textareas.length + ' editables=' + info.editables.length + ' files=' + info.fileInputs.length);
  } catch (e) {
    setStatus('页面探测失败: ' + e.message, 'err');
    await window.dy.log('probe fail ' + e.message);
  }
}

wv.addEventListener('dom-ready', async () => {
  setStatus('豆包页面已加载，等待渲染…');
  await window.dy.log('webview dom-ready');
  setTimeout(probe, 3500);
});

wv.addEventListener('did-finish-load', () => window.dy.log('webview did-finish-load'));
wv.addEventListener('did-fail-load', (e) => {
  setStatus('页面加载失败: ' + (e.errorDescription || e.errorCode), 'err');
  window.dy.log('webview fail ' + e.errorCode + ' ' + e.errorDescription);
});

btnPing.addEventListener('click', async () => {
  setStatus('正在检查 Photoshop…');
  const r = await window.dy.ping();
  if (r.ok) setStatus('PS 连接正常 · ' + r.version, 'ok');
  else setStatus('PS 连接失败: ' + r.error, 'err');
});

btnRun.addEventListener('click', async () => {
  const prompt = (promptEl.value || '').trim();
  if (!prompt) { setStatus('先写一句你要怎么改', 'err'); promptEl.focus(); return; }
  btnRun.disabled = true;
  btnRun.textContent = '进行中';
  try {
    setStatus('开始…');
    const r = await window.dy.runFlow({ prompt: prompt, maskMode: maskMode() });
    if (!r.ok) { setStatus('失败: ' + r.error, 'err'); return; }
    const b = r.bounds || [0, 0, 0, 0];
    setStatus(`已贴回 ${b[2] - b[0]}×${b[3] - b[1]} @ (${b[0]},${b[1]}) · ${MASK_LABEL[r.mask] || r.mask}`, 'ok');
    promptEl.value = '';
    await window.dy.log('flow ok ' + JSON.stringify(r));
  } finally {
    btnRun.disabled = false;
    btnRun.textContent = '执行';
  }
});

// 主进程推过来的进度
if (window.dy.onStep) {
  window.dy.onStep((msg) => setStatus(msg));
}

promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnRun.click();
});

// ---------------- × 把图拖进来 = 贴回 + 加蒙版 ----------------
let dropHintEl = null;
function showDropHint(on) {
  if (!dropHintEl) {
    dropHintEl = document.createElement('div');
    dropHintEl.style.cssText = 'position:fixed;inset:0;z-index:99;display:none;align-items:center;justify-content:center;'
      + 'background:rgba(20,21,25,.86);color:#b8bec9;font-size:13px;border:2px dashed #3f7bff;border-radius:10px;pointer-events:none';
    dropHintEl.textContent = '松手 → 作为新图层贴回，并加图层蒙版';
    document.body.appendChild(dropHintEl);
  }
  dropHintEl.style.display = on ? 'flex' : 'none';
}

window.addEventListener('dragover', (e) => { e.preventDefault(); showDropHint(true); });
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) showDropHint(false);
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  showDropHint(false);
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (!file) return;
  if (!/\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)) {
    setStatus('只支持图片文件：' + file.name, 'err');
    return;
  }
  const filePath = window.dy.pathForFile(file);
  if (!filePath) { setStatus('拿不到文件路径，换「浏览器打开」再试', 'err'); return; }

  btnRun.disabled = true;
  setStatus('正在导入并加蒙版…');
  try {
    // 拖图进来时还没取过选区，就先向 PS 要一次，作为贴回基准
    if (!lastExport) {
      setStatus('先向 PS 取一次选区…');
      const ex = await window.dy.exportSelection();
      if (!ex.ok) { setStatus('取选区失败: ' + ex.error, 'err'); return; }
      lastExport = ex;
    }
    const r = await window.dy.place({
      path: filePath,
      square: lastExport.square.join(','),
      sel: lastExport.sel.join(','),
      maskMode: maskMode(),
    });
    if (!r.ok) { setStatus('贴回失败: ' + r.error, 'err'); return; }
    const b = r.bounds || [0, 0, 0, 0];
    setStatus(`已贴回 ${b[2] - b[0]}×${b[3] - b[1]} @ (${b[0]},${b[1]}) · ${MASK_LABEL[r.mask] || r.mask}`, 'ok');
    await window.dy.log('place ' + JSON.stringify(r));
  } catch (err) {
    setStatus('贴回异常: ' + err.message, 'err');
  } finally {
    btnRun.disabled = false;
  }
});

setStatus('正在启动…');
