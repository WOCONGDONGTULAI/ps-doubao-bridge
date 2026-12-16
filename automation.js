// 豆包页面自动化：选区图 → 上传 → 填提示词 → 发送 → 等出图 → 取图 → 回填 PS
const fs = require('node:fs');
const path = require('node:path');
const { session, webContents, nativeImage } = require('electron');
const bridge = require('./ps/bridge');
const stitch = require('./stitch');
const align = require('./align');

const PARTITION = 'persist:doubao';

// ---------------- 全图分块三档 ----------------
// tile = 每块长边上限（px），overlap = 相邻块的重叠像素（重叠区拼合时羽化过渡）。
// 块越小越清晰，但块数越多、等得越久：豆包一张实测约 18～30 秒，而且只能串行。
// 以 5472×3648 为例（含开新对话/上传/下载每块约 25～35 秒）：高 6×4=24 块 ≈ 12～15 分钟；中 4×3=12 块 ≈ 6～8 分钟；低 3×2=6 块 ≈ 3～4 分钟。
const TILE_TIERS = {
  high: { key: 'high', label: '高', tile: 1024, overlap: 96 },
  mid: { key: 'mid', label: '中', tile: 1536, overlap: 96 },
  low: { key: 'low', label: '低', tile: 2048, overlap: 96 },
};

// 分块进度落盘：每跑完一块写一次，失败/取消后「重试」可以接着跑，不用让豆包把改好的块重画
const JOB_FILE = path.join(bridge.BRIDGE_DIR, 'tile_job.json');
let tileJob = null;

function saveJob(job) {
  tileJob = job;
  try {
    bridge.ensureDir();
    fs.writeFileSync(JOB_FILE, JSON.stringify(job));
  } catch (e) {
    log('保存分块进度失败: ' + (e && e.message));
  }
}

function loadJob(fresh) {
  if (!fresh && tileJob) return tileJob;
  try {
    tileJob = JSON.parse(fs.readFileSync(JOB_FILE, 'utf8'));
  } catch (e) {
    tileJob = null;
  }
  return tileJob;
}

// 参考图（可选）：拖进面板的那张「照着这个来」的图。
// 面板给的是本机文件路径（UXP 里把整张图 base64 塞 HTTP body 太重），这里读成 base64
function readRef(refOpt) {
  if (!refOpt || !(refOpt.base64 || refOpt.path)) return null;
  const ref = Object.assign({}, refOpt);
  if (!ref.base64) {
    const rp = String(ref.path);
    const ext = path.extname(rp).toLowerCase();
    if (!/^\.(png|jpe?g|webp|gif|bmp)$/.test(ext)) throw new Error('参考图格式不支持，用 png / jpg / webp');
    let st = null;
    try { st = fs.statSync(rp); } catch (e) { throw new Error('读不到参考图：' + rp); }
    if (st.size > 24 * 1024 * 1024) throw new Error('参考图太大了（超过 24MB）');
    ref.base64 = fs.readFileSync(rp).toString('base64');
    ref.type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
    ref.name = ref.name || path.basename(rp);
  }
  return ref;
}

function log(...args) {
  try {
    fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [flow] ${args.join(' ')}\n`);
  } catch (e) {}
}

// ---------------- 「最近一张能贴回的图」 ----------------
// 图一落到本地就记账，之后任何一步挂掉（PS 弹着对话框、脚本超时、用户点了取消、
// 甚至后台被重启）都还能点「回传」把这张图重新贴进去 —— 不用让豆包重画一遍。
// 必须落盘：卡死时用户的下一步往往就是重启 App，只放内存里等于没有。
const SHOT_FILE = path.join(bridge.BRIDGE_DIR, 'last_shot.json');
let lastShot = null;

function saveShot(shot) {
  lastShot = shot;
  try {
    bridge.ensureDir();
    fs.writeFileSync(SHOT_FILE, JSON.stringify(shot));
  } catch (e) {
    log('保存回传记录失败: ' + (e && e.message));
  }
}

// fresh=true：绕过内存缓存，直接从磁盘读。
// /state 必须这么做 —— 否则后台已经落盘的记录被清掉（或换了一单）之后，
// 面板还会拿着内存里的旧记录骗人，按钮亮着却贴不出来
function loadShot(fresh) {
  if (!fresh && lastShot) return lastShot;
  try {
    lastShot = JSON.parse(fs.readFileSync(SHOT_FILE, 'utf8'));
  } catch (e) {
    lastShot = null;
  }
  return lastShot;
}

// 贴成功了就把记录标一下：面板据此知道「这张已经贴过了」，
// 再点回传等于多贴一层（用户按了 Ctrl+Z 时正好需要）
function markPlaced(placed) {
  const s = loadShot();
  if (!s) return;
  saveShot(Object.assign({}, s, {
    placed: true,
    bounds: placed && placed.bounds,
    hasMask: placed && placed.hasMask,
  }));
}

// 给 /state 用：面板要知道「现在有没有一张能回传的图」
function shotInfo() {
  const s = loadShot(true);
  if (!s) return { has: false };
  let fileOk = false;
  try { fileOk = !!(s.file && fs.existsSync(s.file)); } catch (e) {}
  return {
    has: true,
    file: fileOk, // false = 图还没下下来，回传时要先去豆包页面取
    placed: !!s.placed,
    ts: Number(s.ts) || 0,
    px: [Number(s.w) || 0, Number(s.h) || 0],
  };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 用户点了「取消」不算故障，流程按这个错误体面收场（面板会显示「已取消」而不是报错）
function abortError() {
  const e = new Error('已取消');
  e.aborted = true;
  return e;
}

function findGuest() {
  return webContents.getAllWebContents().find(w => w.getType() === 'webview' && /doubao\.com/.test(w.getURL()));
}

// 在豆包页面里跑一段代码
//
// 必须带超时。踩过的坑：豆包页面一旦被系统文件框挡住、或者渲染进程假死，
// executeJavaScript 会永远不 resolve 也永远不 reject —— 调用方就卡在 await 上，
// 整个任务停在「等豆包出图…」，进度条不动、状态不复位，只能重启才能再干活。
// 页面偶尔慢半拍是正常的，所以超时给到 20s，比人眼能忍受的久，比永久挂死短。
const PAGE_TIMEOUT = 20000;

function withTimeout(promise, ms, msg) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function inPage(code, wc, timeoutMs) {
  const target = wc || findGuest();
  if (!target) throw new Error('豆包页面还没加载好');
  return withTimeout(
    target.executeJavaScript(code, true),
    timeoutMs || PAGE_TIMEOUT,
    '豆包页面没响应（可能被弹窗挡住或页面卡死，可点「取消」后重试）'
  );
}

// ---------------- 一张图开一次新对话 ----------------
// 分块模式下，**一整张图**（它的全部块）只开一次新对话：先离开豆包之前那段旧对话，
// 然后这张图的所有块按顺序在同一个新对话里连着发完，块与块之间保留上下文、前后衔接。
// 不是每块都另开（那会把刚建立的上下文又清掉）。
// 先点页面上的「新对话」；点不动就把豆包页切回起始地址（/chat/），
// 两种路都要等到编辑器+输入框出来、页面上没有旧生成图/旧附件，才算干净的新对话。
const NEW_CHAT_URL = 'https://www.doubao.com/chat/';

// 读当前页面「干不干净」：编辑器在不在、有没有旧生成图 / 旧附件 / 旧消息
async function chatFreshness(wc) {
  let raw = '';
  try {
    raw = await inPage(`(function(){
      var ed = document.querySelector('div.tiptap.ProseMirror') || document.querySelector('[contenteditable="true"]');
      var inp = document.querySelector('[data-testid="chat_input"]');
      var gens = [].slice.call(document.querySelectorAll('img')).filter(function(i){ return /rc_gen_image/.test(i.src||''); }).length;
      var msgs = document.querySelectorAll('[data-testid="message_text_content"]').length;
      var atts = inp ? inp.querySelectorAll('img[src^="blob:"]').length : 0;
      return JSON.stringify({
        path: location.pathname,
        ready: document.readyState,
        ed: !!ed,
        input: !!inp,
        msgs: msgs,
        gens: gens,
        atts: atts
      });
    })()`, wc, 8000);
  } catch (e) {
    return null;
  }
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// 干净的新对话：编辑器就绪，且页面上没有生成过的图、没有挂着待发的附件。
// 旧文本消息不作硬性要求 —— 新会话的欢迎语也可能被豆包塞进 message_text_content
function isFreshChat(st) {
  return !!(st && st.ed && st.gens === 0 && st.atts === 0);
}

async function waitFreshChat(wc, timeoutMs, shouldAbort) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    if (shouldAbort && shouldAbort()) throw abortError();
    const st = await chatFreshness(wc);
    if (st) last = st;
    if (isFreshChat(st)) return st;
    await sleep(500);
  }
  log('waitFreshChat 超时，最后状态 ' + JSON.stringify(last));
  return null;
}

// 点页面上的「新对话」按钮。豆包改版/侧栏收起时可能找不到，返回 '' 由调用方走重载兜底
async function clickNewChat(wc) {
  try {
    const raw = await inPage(`(function(){
      function visible(el) {
        if (!el) return false;
        var r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        var s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05;
      }
      // 1) 常见的 data-testid
      var ids = ['create_conversation_button', 'new_chat_button', 'new_conversation_button', 'new_chat', 'create_conversation'];
      for (var i = 0; i < ids.length; i++) {
        var el = document.querySelector('[data-testid="' + ids[i] + '"]');
        if (visible(el)) { el.click(); return JSON.stringify({ok:true, how:'testid:' + ids[i]}); }
      }
      // 2) 按文字找按钮 / 链接 / role=button / tabindex
      var labels = ['新对话', '新建对话', '开启新对话', '新聊天', '新会话', '发起新对话'];
      var nodes = document.querySelectorAll('button, a, [role="button"], [tabindex]');
      for (var k = 0; k < nodes.length; k++) {
        var n = nodes[k];
        var t = (n.innerText || n.getAttribute('aria-label') || n.title || '').replace(/\\s+/g, '');
        if (!t || t.length > 8 || labels.indexOf(t) < 0) continue;
        if (!visible(n)) continue;
        n.click();
        return JSON.stringify({ok:true, how:'text:' + t});
      }
      // 3) 兜底：类名里带 new-chat / new_chat 的
      var cls = document.querySelectorAll('[class*="new-chat"], [class*="newChat"], [class*="new_chat"]');
      for (var j = 0; j < cls.length; j++) {
        if (visible(cls[j])) { cls[j].click(); return JSON.stringify({ok:true, how:'class'}); }
      }
      return JSON.stringify({ok:false});
    })()`, wc, 8000);
    const r = JSON.parse(raw);
    return r.ok ? r.how : '';
  } catch (e) {
    log('clickNewChat 异常: ' + (e && e.message));
    return '';
  }
}

// 开一个干净的新对话，返回 'already' | 'testid:...' | 'text:...' | 'class' | 'reload'
async function newChat(wc, shouldAbort) {
  const checkAbort = () => { if (shouldAbort && shouldAbort()) throw abortError(); };
  checkAbort();

  const cur = await chatFreshness(wc);
  if (isFreshChat(cur)) {
    log('newChat: 当前已是新对话，不用动');
    return 'already';
  }

  const how = await clickNewChat(wc);
  log('newChat click=' + (how || 'not-found'));
  if (how) {
    const st = await waitFreshChat(wc, 12000, shouldAbort);
    if (st) { log('newChat ready(' + how + ') path=' + st.path); return how; }
  }

  // 点不动就直接把页面切回起始地址：等同于点「新对话」，只是要重载一次页面
  checkAbort();
  log('newChat fallback loadURL ' + NEW_CHAT_URL);
  try { await wc.loadURL(NEW_CHAT_URL); } catch (e) { log('newChat loadURL 异常: ' + (e && e.message)); }
  const st = await waitFreshChat(wc, 40000, shouldAbort);
  if (st) { log('newChat ready(reload) path=' + st.path); return 'reload'; }

  throw new Error('豆包没能开出干净的新对话（页面还停在上一块），点「重试」接着跑，或把「豆包」窗口点开看一眼');
}

// 把图片写成 File 塞进 page 里已有的 input[type=file]
// files: [{base64, name, type}] —— 支持一次塞多张（豆包的 input 是 multiple 的），
// 顺序就是附件顺序：参考图在前、待改的图在后
function injectCode(files) {
  const list = (files || []).map(f => `{b:${JSON.stringify(f.base64)},n:${JSON.stringify(f.name || 'image.png')},t:${JSON.stringify(f.type || 'image/png')}}`).join(',');
  return `(function(){
    var input = document.querySelector('input[type=file]');
    if (!input) return JSON.stringify({ok:false, why:'页面里没有文件输入口'});
    var list = [${list}];
    var dt = new DataTransfer();
    for (var k = 0; k < list.length; k++) {
      var it = list[k];
      var bin = atob(it.b);
      var u8 = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      dt.items.add(new File([u8], it.n, {type: it.t}));
    }
    input.files = dt.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
    return JSON.stringify({ok:true, count:dt.files.length, bytes:list.map(function(x){return x.b.length})});
  })()`;
}

// 点「上传」按钮，用 CDP 拦下随后弹出的系统文件框，拿到它临时创建的那个 input
// 为什么非得这么绕：豆包的 input[type=file] 不是预置的，点按钮那一刻才创建。
// 而按钮内部会调 input.click()，系统文件选择框一弹出来，渲染进程就被挂住 ——
// 之后所有 executeJavaScript 都只会返回 null，整个面板看起来像死了。
// Page.setInterceptFileChooserDialog 正好能在「弹框」这一步截住，拿到 backendNodeId。
async function pickFileChooser(target) {
  let backendNodeId = 0;
  const onMsg = (_e, method, params) => {
    if (method === 'Page.fileChooserOpened') backendNodeId = params.backendNodeId;
  };
  try { target.debugger.attach('1.3'); } catch (e) {}
  await target.debugger.sendCommand('Page.enable');
  await target.debugger.sendCommand('DOM.enable');
  await target.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
  target.debugger.on('message', onMsg);
  try {
    const clicked = await inPage(`(function(){
      var b = document.querySelector('[data-testid="upload_file_button"]')
           || document.querySelector('[data-testid*="upload"]');
      if (!b) return false;
      b.click();
      return true;
    })()`, target);
    if (!clicked) throw new Error('找不到上传按钮（豆包可能又改版了）');
    for (let i = 0; i < 30 && !backendNodeId; i++) await sleep(120);
    if (!backendNodeId) throw new Error('点了上传按钮，文件选择框没弹出来');
  } finally {
    target.debugger.removeListener('message', onMsg);
  }
  return backendNodeId;
}

// 把导出的图（和可选的参考图）送进豆包的上传入口
// 顺序很关键：参考图先、待改的图后。豆包按附件顺序当成「第一张 / 第二张」
async function uploadImage(ex, wc, ref) {
  const target = wc || findGuest();
  if (!target) throw new Error('豆包页面还没加载好');

  const files = [];
  if (ref && ref.base64) files.push({ base64: ref.base64, name: ref.name || 'reference.png', type: ref.type || 'image/png' });
  files.push({ base64: ex.base64, name: 'ps_selection.png', type: 'image/png' });

  const has = await inPage('(function(){return !!document.querySelector(\'input[type=file]\')})()', target);
  if (has) {
    const r = JSON.parse(await inPage(injectCode(files), target));
    if (!r.ok) throw new Error('上传失败: ' + r.why);
    log('uploaded(js) count=' + r.count + ' bytes=' + JSON.stringify(r.bytes));
    return r.count;
  }

  const backendNodeId = await pickFileChooser(target);
  try {
    const paths = [ex.png];
    if (ref && ref.base64) {
      if (!ref.path) {
        const p = path.join(bridge.ensureDir(), 'ref_' + Date.now().toString(36) + '.png');
        fs.writeFileSync(p, Buffer.from(ref.base64, 'base64'));
        ref.path = p;
      }
      paths.unshift(ref.path);
    }
    await target.debugger.sendCommand('DOM.setFileInputFiles', { files: paths, backendNodeId });
    log('uploaded(cdp) paths=' + paths.join(','));
    return paths.length;
  } finally {
    try { await target.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }); } catch (e) {}
    try { target.debugger.detach(); } catch (e) {}
  }
}

// 等附件真正挂到输入区（出现 blob: 预览）
async function waitAttachment(wc, expect, timeoutMs) {
  const want = expect || 1;
  const started = Date.now();
  let seen = 0;
  while (Date.now() - started < (timeoutMs || 25000)) {
    try {
      const n = await inPage(`(function(){
        var c = document.querySelector('[data-testid="chat_input"]');
        if (!c) return 0;
        return c.querySelectorAll('img[src^="blob:"]').length;
      })()`, wc);
      seen = Number(n) || 0;
    } catch (e) {
      // 页面短暂无响应不该直接判失败，下一轮再看
      if (e && e.aborted) throw e;
    }
    if (seen >= want) return seen;
    await sleep(500);
  }
  // 只挂上了一部分也算失败：少一张参考图，出来的东西完全不是要的
  throw new Error('只挂上 ' + seen + '/' + want + ' 张图，豆包没接收完整（点「重试」再发一次）');
}

// 填提示词
async function setPrompt(text, wc) {
  const code = `(function(){
    var ed = document.querySelector('div.tiptap.ProseMirror') || document.querySelector('[contenteditable="true"]');
    if (!ed) return JSON.stringify({ok:false, why:'找不到输入框'});
    ed.focus();
    var sel = window.getSelection();
    var range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    try { ed.dispatchEvent(new InputEvent('beforeinput', {bubbles:true, cancelable:true, inputType:'insertText', data:${JSON.stringify(text)}})); } catch(e) {}
    var done = false;
    try { done = document.execCommand('insertText', false, ${JSON.stringify(text)}); } catch(e) {}
    return JSON.stringify({ok:true, done:done, now:(ed.innerText||'').trim().slice(0,60)});
  })()`;
  const raw = await inPage(code, wc);
  const r = JSON.parse(raw);
  if (!r.ok) throw new Error('填提示词失败: ' + r.why);
  log('prompt set done=' + r.done + ' text=' + r.now);
  return r.now;
}

// 记录发送前已有的生成图，之后只认新出现的
async function snapshotImages(wc) {
  const raw = await inPage(`JSON.stringify([].slice.call(document.querySelectorAll('img')).filter(function(i){return /rc_gen_image/.test(i.src||'');}).map(function(i){return i.src;}))`, wc);
  return JSON.parse(raw);
}

async function clickSend(wc) {
  const raw = await inPage(`(function(){
    var b = document.querySelector('[data-testid="chat_input_send_button"]');
    if (!b) return JSON.stringify({ok:false, why:'没找到发送按钮'});
    b.click();
    return JSON.stringify({ok:true});
  })()`, wc);
  const r = JSON.parse(raw);
  if (!r.ok) throw new Error('发送失败: ' + r.why);
  log('send clicked');
}

// 等新图出现且生成结束
// 三个要点：
//  1. 豆包自己失败时会显示「出了点问题，请稍后重试。」—— 必须立刻识别并报出来，
//     否则会傻等到超时，用户只看到「超时」，根本不知道锅在豆包那边
//  2. 判断「新错误」靠消息条数变化，不能只比文字：豆包每次的错误文案一模一样，
//     重试时文本没变会被当成旧消息，又白等一轮
//  3. 正常出图实测约 18～30 秒（今天三次 18.2 / 19.4 / 27.9 秒），超时给 5 分钟留足余量
const RESULT_TIMEOUT = 300000;
const ERR_RE = /出了点问题|请稍后重试|生成失败|无法生成|换个描述|试试别的描述|内容不合规/;

// 点发送前记一下「最后一条回复」的状态，用来区分新错误和页面上的旧错误
async function replyState(wc) {
  const raw = await inPage(`(function(){
    var boxes = document.querySelectorAll('[data-testid="message_text_content"]');
    var last = boxes.length ? (boxes[boxes.length-1].innerText||'').replace(/\\s+/g,' ').trim() : '';
    return JSON.stringify({ count: boxes.length, last: last.slice(0, 80) });
  })()`, wc);
  try { return JSON.parse(raw); } catch (e) { return { count: 0, last: '' }; }
}

async function waitResult(wc, before, beforeReply, timeoutMs, onTick, shouldAbort) {
  const limit = timeoutMs || RESULT_TIMEOUT;
  const seen = new Set(before || []);
  const base = beforeReply || { count: 0, last: '' };
  const started = Date.now();
  let candidate = null;
  let stable = 0;
  let tick = 0;
  let lastReport = 0;
  let readFails = 0;
  // 这一单新出现的所有候选图：url -> 像素面积。下载阶段会按它逐个试
  const pool = new Map();

  while (Date.now() - started < limit) {
    if (shouldAbort && shouldAbort()) throw abortError();
    const sec = Math.round((Date.now() - started) / 1000);
    // 等待期间把已等秒数打到面板上：进度条不动的时候，用户不知道该不该继续等
    if (onTick && sec - lastReport >= 5) {
      lastReport = sec;
      try { onTick(sec); } catch (e) {}
    }

    // 单次读不到页面不等于失败：页面偶尔会短时间无响应。
    // 但也不能让异常冲出去 —— 那样等于把「等图」变成「立刻失败」。
    // 连续读不到才真报错（这时页面多半已经挂了）
    let d = null;
    try {
      const raw = await inPage(`(function(){
        var imgs = [].slice.call(document.querySelectorAll('img')).filter(function(i){return /rc_gen_image/.test(i.src||'') && i.naturalWidth >= 128;});
        var boxes = document.querySelectorAll('[data-testid="message_text_content"]');
        var last = boxes.length ? (boxes[boxes.length-1].innerText||'').replace(/\\s+/g,' ').trim() : '';
        var tail = (document.body.innerText||'').replace(/\\s+/g,' ');
        return JSON.stringify({
          items: imgs.map(function(i){return {u:i.src, w:i.naturalWidth, h:i.naturalHeight};}),
          count: boxes.length,
          reply: last.slice(0, 80),
          generating: /正在生成|生成中|正在绘制|正在创作/.test(tail.slice(-260))
        });
      })()`, wc);
      d = JSON.parse(raw);
      readFails = 0;
    } catch (e) {
      if (e && e.aborted) throw e;
      readFails += 1;
      log('waitResult 读取页面失败 ' + readFails + ' 次: ' + (e && e.message));
      if (readFails >= 3) throw new Error('豆包页面连续 ' + readFails + ' 次没响应，已停在这里（可点「重试」，仍不行就把「豆包」窗口打开看一眼）');
      await sleep(1500);
      continue;
    }

    // 豆包自己报错了：新冒出来的消息、很短、命中错误话术 → 直接失败，别耗着
    // 只比 count 不比文字：豆包每次的错误文案一模一样，重试时会因为文本相同而被漏判
    if (d.count > base.count && d.reply && d.reply.length < 80 && ERR_RE.test(d.reply)) {
      log('doubao error bubble: ' + d.reply);
      throw new Error('豆包返回：' + d.reply + '（点「重试」再发一次）');
    }

    // 新出现的生成图按「像素面积」排队，不是按 DOM 顺序。
    // 踩过的坑：豆包一次会给好几张候选（日志里 imgs=4），以前直接取最后一个，
    // 经常拿到最小的那张缩略图（实测 339×384），贴回画布被放大 8 倍，糊到没法用。
    //
    // 注意 seen 只能装「发送前就存在的」那批，绝不能把新图加进去 ——
    // 加了之后下一轮 fresh 就永远是空，stable 再也涨不上去，流程会一直停在「等豆包出图」。
    const items = (d.items || []).filter((it) => it && it.u && !seen.has(it.u));
    if (items.length) {
      for (const it of items) pool.set(it.u, (it.w || 0) * (it.h || 0));
      const ranked = rankPool(pool);
      const best = ranked[0];
      if (best === candidate) stable++; else { candidate = best; stable = 0; }
      if (stable >= 2 && !d.generating) return { best: candidate, pool: ranked };
    }

    if (++tick % 12 === 0) {
      log('waiting result ' + Math.round((Date.now() - started) / 1000) + 's imgs=' + pool.size + ' gen=' + d.generating);
    }
    await sleep(1200);
  }

  if (candidate) return { best: candidate, pool: rankPool(pool) };
  throw new Error('等豆包出图超时（已等 ' + Math.round(limit / 1000) + ' 秒，点「重试」再发一次）');
}

// 候选图按像素面积从大到小排 —— 大的一定比小的清晰，越靠前越优先下载
function rankPool(pool) {
  return [...pool.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
}

// 豆包 CDN 的图带图片处理模板（...png~tplv-a9rns2rl98-image-q75.image）和查询参数。
// 页面 DOM 里拿到的 src 是「展示用」的变体，不一定是原图 —— 实测出现过 339×384。
// 把模板后缀和 query 去掉就是原图，通常能拿到真正的出图尺寸。
function originalOf(u) {
  let s = String(u || '');
  const t = s.indexOf('~tplv-');
  if (t > 0) s = s.slice(0, t);
  const q = s.indexOf('?');
  if (q > 0) s = s.slice(0, q);
  return s;
}

// 不装 sharp 也能量尺寸：Electron 自带 nativeImage，png / jpeg 都认
function sizeOf(buf) {
  try {
    const s = nativeImage.createFromBuffer(buf).getSize();
    if (s && s.width > 0 && s.height > 0) return s;
  } catch (e) {}
  return null;
}

// 用窗口自己的会话下载图片（CDN 需要 cookie + referer）
// 超时不能省：CDN 偶尔会把连接挂住，ses.fetch 会一直等下去，流程就停在这一步
async function fetchImage(url) {
  const ses = session.fromPartition(PARTITION);
  const res = await withTimeout(
    ses.fetch(url, {
      headers: { 'Referer': 'https://www.doubao.com/', 'Accept': 'image/*,*/*' },
    }),
    40000,
    '下载生成图超时（网络慢或 CDN 挂了，点「重试」再发一次）'
  );
  if (!res.ok) throw new Error('下载生成图失败 HTTP ' + res.status);
  const buf = Buffer.from(await withTimeout(res.arrayBuffer(), 40000, '读取生成图超时'));
  if (buf.length < 1000) throw new Error('下载到的图太小: ' + buf.length);
  return buf;
}

/**
 * 逐个候选试下载，留下像素最大的那张
 * @param {string[]} urls 候选 URL（waitResult 已按面积从大到小排好）
 * @param {number} want   贴回目标的长边像素；够到这个数就不必再试别的
 * @returns {Promise<{file:string,w:number,h:number}>}
 */
async function downloadImage(urls, want) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  const wantLong = Number(want) || 0;
  const tries = [];
  for (const u of list) {
    const o = originalOf(u);
    if (o && o !== u) tries.push(o); // 先试「去模板的原图」
    tries.push(u); // 再退回页面上那个变体
  }

  let best = null;
  let lastErr = null;
  for (const u of tries) {
    try {
      const buf = await fetchImage(u);
      const sz = sizeOf(buf);
      const long = sz ? Math.max(sz.width, sz.height) : 0;
      if (!best || long > best.long) best = { buf, size: sz, long, url: u };
      // 够用就收手：别为了多几百像素把整轮下载拖长
      if (wantLong ? long >= wantLong * 0.9 : long >= 1024) break;
      log('候选图偏小 ' + (sz ? sz.width + '×' + sz.height : buf.length + 'B') + '，换下一个');
    } catch (e) {
      lastErr = e;
      log('候选图下载失败: ' + (e && e.message) + ' (' + String(u).slice(0, 80) + ')');
    }
  }
  if (!best) throw lastErr || new Error('没下到生成图（豆包那边可能还没出完，点「重试」再发一次）');

  const out = path.join(bridge.BRIDGE_DIR, 'result_' + Date.now().toString(36) + '.png');
  fs.writeFileSync(out, best.buf);
  log('downloaded ' + best.buf.length + ' bytes ' +
      (best.size ? best.size.width + '×' + best.size.height : '尺寸未知') + ' -> ' + out);
  return { file: out, w: best.size ? best.size.width : 0, h: best.size ? best.size.height : 0 };
}

/**
 * 主流程
 * @param {{prompt:string, maskMode:string, uploadScope:string, ref:object, onStep?:Function, shouldAbort?:Function}} opts
 *   shouldAbort：返回 true 表示用户点了「取消」，流程在下一个检查点体面退出
 */
async function runSingle(opts) {
  const prompt = String(opts.prompt || '').trim();
  const step = opts.onStep || (() => {});
  const shouldAbort = opts.shouldAbort || (() => false);
  const checkAbort = () => { if (shouldAbort()) throw abortError(); };
  const wc = findGuest();
  if (!wc) throw new Error('豆包页面不在');

  const ref = readRef(opts.ref);

  checkAbort();
  step('读取 PS 选区…');
  // auto：PS 里有矩形选框就只传框住的那块，没框就整幅。
  // 「有没有选区」只能在跑于 PS 内部的 jsx 里判断 —— 后台进程看不见画布，
  // 所以这里只传策略，真正的判断在 core.jsx 的 dayuExport 里做
  const ex = await bridge.exportSelection(opts.uploadScope || 'auto');
  log('export scope=' + ex.scope + ' sel=' + ex.sel + ' rect=' + ex.rect + ' kb=' + Math.round(ex.base64.length / 1365) + ' ref=' + (ref ? Math.round(ref.base64.length / 1365) + 'kb' : 'none'));

  checkAbort();
  const onlySel = ex.scope === 'sel';
  // 蒙版策略在这里就定下来（而不是贴回那一刻），因为「回传」要用同一个 ——
  // 不然同一张图两次贴回，蒙版行为不一样，用户会以为出了问题
  const wanted = opts.maskMode || 'clip';
  const maskMode = onlySel ? (wanted === 'none' ? 'none' : 'reveal') : wanted;
  // 贴回要多长边，就按框选的实际像素来定：豆包出图有尺寸上限，
  // 框得越大越需要放大，这个数直接报到面板上，别让用户以为是自己框错了
  const needLong = Math.max(Number(ex.rect[2]) || 0, Number(ex.rect[3]) || 0);
  step(onlySel ? '把框住的这块发给豆包…' : ref ? '把参考图和原图发给豆包…' : '把整张图发给豆包…');
  await uploadImage(ex, wc, ref);

  checkAbort();
  step('等豆包接收图片…');
  const attached = await waitAttachment(wc, ref ? 2 : 1);
  log('attached=' + attached);

  checkAbort();
  step('填写描述…');
  // 两张图时必须交代顺序，否则豆包分不清哪张要改
  const finalPrompt = ref
    ? '第一张是参考图，第二张是要修改的图。' + (prompt || '照着第一张的质感来改第二张') + '（保持第二张图里的人不要换脸）'
    : (prompt || '按这个描述修改图片');
  await setPrompt(finalPrompt, wc);

  checkAbort();
  const before = await snapshotImages(wc);
  const beforeReply = await replyState(wc);

  // 发送前就记一笔「这一单应该贴回哪、之前页面上有哪些图」。
  // 这样即使卡在「等豆包出图」这一步（图其实已经画好了、代码没收到），
  // 点「回传」也能拿着 beforeUrls 去页面上把新出的那张捞回来。
  saveShot({
    file: null,
    w: 0,
    h: 0,
    rect: ex.rect,
    sel: ex.sel,
    scope: ex.scope,
    needLong,
    maskMode,
    beforeUrls: before,
    placed: false,
    ts: Date.now(),
  });

  step('发送，等豆包出图…');
  await clickSend(wc);

  const got = await waitResult(wc, before, beforeReply, RESULT_TIMEOUT, (sec) => {
    step('等豆包出图… ' + sec + 's');
  }, shouldAbort);
  const url = String(got.best || '');
  log('result url=' + url.slice(0, 90) + ' candidates=' + got.pool.length);

  checkAbort();
  step('下载生成图…');
  const dl = await downloadImage(got.pool.length ? got.pool : [url], needLong);
  const file = dl.file;
  const upscale = (dl.w && needLong) ? needLong / Math.max(dl.w, dl.h) : 1;
  if (upscale > 1.25) {
    log('生成图 ' + dl.w + '×' + dl.h + ' 小于贴回 ' + needLong + 'px，需放大 ' + upscale.toFixed(1) + '×，细节会偏软');
  }

  // 自动对位（默认开）：豆包是整幅重新画，人物常被放大/挪位（实测 3648×5472 上放大 4.5%、
  // 右移 95px、上移 152px）。贴回前拿导出的原图做配准，求缩放+平移把主体对回原图位置；
  // 没把握（相似度不足 / 变化太大）就原样贴回，不乱动
  let placedFile = file;
  let alignInfo = null;
  if (opts.autoAlign !== false) {
    checkAbort();
    step('自动对位（对齐原图主体位置）…');
    try {
      const est = await align.estimate(ex.png, file, ex.rect[2], ex.rect[3]);
      log('align est ' + JSON.stringify(est));
      if (est && est.apply) {
        const af = path.join(bridge.ensureDir(), 'aligned_' + Date.now().toString(36) + '.png');
        await stitch.bakeAligned({
          imgFile: file,
          outW: Number(ex.rect[2]),
          outH: Number(ex.rect[3]),
          s: est.s,
          dx: est.dx,
          dy: est.dy,
        }, af);
        placedFile = af;
        alignInfo = {
          applied: true,
          s: Math.round(est.s * 1000) / 1000,
          dx: Math.round(est.dx),
          dy: Math.round(est.dy),
          corr: Math.round(est.corr * 1000) / 1000,
        };
      } else {
        alignInfo = {
          applied: false,
          why: (est && est.why) || 'no-gain',
          corr: est ? Math.round(est.corr * 1000) / 1000 : 0,
        };
      }
    } catch (eA) {
      const msg = eA && eA.message ? eA.message : String(eA);
      log('align fail: ' + msg);
      alignInfo = { applied: false, why: 'error: ' + msg };
    }
  }

  // 图到手就立刻记账 —— 从这一行往后，最坏情况也只是「没贴回」，不会「白跑一单」
  // 同时记下对位后的文件：失败后点「回传」直接用对好位的那张，不再漂一次
  saveShot({
    file,
    w: dl.w,
    h: dl.h,
    rect: ex.rect,
    sel: ex.sel,
    scope: ex.scope,
    needLong,
    maskMode,
    beforeUrls: before,
    selPng: ex.png,
    autoAlign: opts.autoAlign !== false,
    align: alignInfo,
    alignFile: placedFile !== file ? placedFile : null,
    placed: false,
    ts: Date.now(),
  });

  // 最后一个检查点：取消之后绝不再往用户画布上贴图层
  checkAbort();
  step('贴回图层并加蒙版…');
  // 只传选区时，回来的图层本身就严格等于框住那一块，
  // 「只保留选区内」的蒙版在这里等于全白，还会因为坐标取整把边缘啃掉 1px ——
  // 这种情况一律用「显示全部」，让蒙版留给用户自己用画笔修
  const placed = await bridge.placeResult(placedFile, ex.rect, ex.sel, maskMode);
  log('placed ' + JSON.stringify(placed));
  markPlaced(placed);

  return {
    ok: true,
    file,
    selPng: ex.png,
    sel: ex.sel,
    rect: ex.rect,
    scope: ex.scope,
    bounds: placed.bounds,
    mask: placed.mask,
    hasMask: placed.hasMask,
    // 豆包实际给了多大 / 贴回需要多大：面板据此提醒「这张是放大过的」
    resultPx: [dl.w, dl.h],
    needPx: needLong,
    upscale: Number(upscale.toFixed(2)),
    align: alignInfo,
  };
}

/**
 * 主流程入口：面板带了「全图分块」档位就先探测画布 ——
 *   · 没选区 → 走分块流程（runTiled）
 *   · 有选区 → 选区优先，退回原来的单张流程（只改框内）
 * 没带档位 → 就是原来的单张流程。
 */
async function runFlow(opts) {
  const tierKey = String(opts.tileFull || '');
  const tier = TILE_TIERS[tierKey];
  if (!tier) return runSingle(opts);

  const step = opts.onStep || (() => {});
  const shouldAbort = opts.shouldAbort || (() => false);
  const checkAbort = () => { if (shouldAbort()) throw abortError(); };
  const wc = findGuest();
  if (!wc) throw new Error('豆包页面不在');

  step('检查画布和选区…');
  const probe = await bridge.probe();
  if (probe.hasSel) {
    log('tileFull=' + tierKey + ' 但画布上有选区，退回单张选区流程');
    const r = await runSingle(opts);
    return Object.assign({}, r, { tileSkip: 'selection' });
  }
  // 带参考图不走分块：实测每块都带参考图发过去时，豆包会按参考图的画幅比例出图
  // （切片 1888×1888 方形，回来却是 1280×1920 竖图，拼合只能裁掉上下 1/4），
  // 而且会把参考图里的人/场景重画进来（白墙块回来一张全身站姿人像）。
  // 「只换背景、人物不变」这类整图语义任务本来就该整张发，切块必崩 —— 退回整幅单张。
  if (opts.ref && (opts.ref.base64 || opts.ref.path)) {
    log('tileFull=' + tierKey + ' 但带了参考图，退回整幅单张（参考图分块会被参考图带跑）');
    const r = await runSingle(opts);
    return Object.assign({}, r, { tileSkip: 'ref' });
  }
  checkAbort();
  return runTiled(opts, tier, tierKey, probe, step, shouldAbort, wc);
}

/**
 * 全图分块：整幅切块 → 逐块发给豆包 → 拼回整图 → 贴回一层。
 * 选区优先由调用方保证（有选区不会进来）。
 */
async function runTiled(opts, tier, tierKey, probe, step, shouldAbort, wc) {
  const checkAbort = () => { if (shouldAbort()) throw abortError(); };
  const prompt = String(opts.prompt || '').trim();
  const docW = Number(probe.doc && probe.doc[0]) || 0;
  const docH = Number(probe.doc && probe.doc[1]) || 0;
  if (!(docW > 0 && docH > 0)) throw new Error('读不到画布尺寸，没法切图');
  const rectFull = [0, 0, docW, docH];

  // 断点续跑：同一档位 + 同一句描述 + 同一画布尺寸 + 上次还没贴完，而且切好的块都还在，
  // 就跳过已经跑完的块（每块半分钟上下，12 块跑到第 10 块失败也不用从头再来）
  let job = null;
  const prev = loadJob(true);
  const prevOk = prev && prev.placed !== true &&
    prev.tier === tierKey && prev.prompt === prompt &&
    prev.doc && prev.doc[0] === docW && prev.doc[1] === docH &&
    Array.isArray(prev.tiles) && prev.tiles.length > 0 &&
    prev.tiles.every((t) => { try { return fs.existsSync(t.png); } catch (e) { return false; } });
  if (prevOk) {
    job = prev;
    const doneN = job.tiles.filter((t) => {
      const d = job.done && job.done[String(t.i)];
      try { return !!(d && d.file && fs.existsSync(d.file)); } catch (e) { return false; }
    }).length;
    log('resume tile job ' + job.id + ' done=' + doneN + '/' + job.tiles.length);
    if (doneN > 0 && doneN < job.tiles.length) step('接着上次跑：已完成 ' + doneN + '/' + job.tiles.length + ' 块');
  } else {
    step('按像素切图（' + tier.label + '档 · 每块 ' + tier.tile + 'px）…');
    const plan = await bridge.exportTiles(tier.tile, tier.overlap);
    if (plan.hasSel) {
      // 极端情况：探测之后用户又框了选区 —— 还是选区优先
      log('exportTiles 发现选区，退回单张选区流程');
      const r = await runSingle(opts);
      return Object.assign({}, r, { tileSkip: 'selection' });
    }
    job = {
      id: 'tile_' + Date.now().toString(36),
      ts: Date.now(),
      tier: tierKey,
      prompt,
      maskMode: opts.maskMode || 'clip',
      doc: [docW, docH],
      cols: plan.cols,
      rows: plan.rows,
      tilePx: plan.tilePx,
      overlap: plan.overlap,
      tiles: plan.tiles,
      done: {},
      outFile: null,
      placed: false,
    };
    saveJob(job);
    log('tile plan ' + job.id + ' ' + job.cols + 'x' + job.rows + '=' + job.tiles.length +
        ' tilePx=' + JSON.stringify(job.tilePx) + ' doc=' + docW + 'x' + docH);
  }

  const total = job.tiles.length;
  const wanted = opts.maskMode || 'clip';
  // 全图分块铺满整张画布，没有「只保留选区内」可言：不加蒙版 或 显示全部
  const maskMode = wanted === 'none' ? 'none' : 'reveal';
  const ref = readRef(opts.ref);

  // 先记一笔「这一单在跑」：中途失败/取消时面板的「回传」能给出准确提示，
  // 所有块跑完后这里会被替换成拼好的整图
  saveShot({
    tiled: true,
    jobId: job.id,
    tier: tierKey,
    cols: job.cols,
    rows: job.rows,
    count: total,
    file: null,
    w: 0,
    h: 0,
    rect: rectFull.slice(),
    sel: rectFull.slice(),
    scope: 'doc',
    needLong: Math.max(docW, docH),
    maskMode,
    placed: false,
    ts: Date.now(),
  });

  // 一整张图只开一次新对话（不是每块都开）：整张图的块在这个新对话里按顺序连着发，
  // 块与块之间保留上下文、前后衔接连贯。断点续跑时沿用上次那段对话，不再另开。
  if (prevOk) {
    log('tile resume：沿用上次那段豆包对话继续发剩下的块');
  } else {
    step('开新对话（这张图 ' + total + ' 块都在这个新对话里发）…');
    await newChat(wc, shouldAbort);
    checkAbort();
  }

  for (let k = 0; k < total; k++) {
    const t = job.tiles[k];
    const prevDone = job.done[String(t.i)];
    if (prevDone && prevDone.file && fs.existsSync(prevDone.file)) {
      log('skip tile ' + (k + 1) + '/' + total + '（上次已完成）');
      continue;
    }
    checkAbort();
    const tag = '第 ' + (k + 1) + '/' + total + ' 块';

    step(tag + ' · 发给豆包…');
    let base64 = '';
    try {
      base64 = fs.readFileSync(t.png).toString('base64');
    } catch (e) {
      throw new Error('切好的块找不到了：' + t.png + '（点「重试」重新切图）');
    }
    const exTile = { base64, png: t.png, rect: [t.x, t.y, t.w, t.h], sel: null, scope: 'tile', doc: [docW, docH] };
    await uploadImage(exTile, wc, ref);
    checkAbort();

    step(tag + ' · 等豆包接收图片…');
    const attached = await waitAttachment(wc, ref ? 2 : 1);
    log('tile ' + (k + 1) + ' attached=' + attached);

    checkAbort();
    step(tag + ' · 填写描述…');
    // 每块都补一句上下文：豆包默认会「重新画一遍」，不交代清楚就会把这一块当独立小图重构图，
    // 拼回去接缝全对不上
    const ctxLine = '这是整幅图切成的其中一块（第 ' + (k + 1) + '/' + total + ' 块，第 ' +
      (t.row + 1) + ' 行第 ' + (t.col + 1) + ' 列）。请只修改并输出这一块本身：' +
      '保持原有构图、主体位置与透视，光影和色调要和相邻区域一致；' +
      '不要重新构图，不要加边框、水印或文字。修改要求：';
    const finalPrompt = ref
      ? '第一张是参考图，第二张是要修改的图。' + ctxLine + (prompt || '照着参考图的感觉改这一块') + '（保持图里的人不要换脸）'
      : ctxLine + (prompt || '按这个描述修改这一块');
    await setPrompt(finalPrompt, wc);

    checkAbort();
    const before = await snapshotImages(wc);
    const beforeReply = await replyState(wc);

    step(tag + ' · 发送，等豆包出图…');
    await clickSend(wc);
    const got = await waitResult(wc, before, beforeReply, RESULT_TIMEOUT, (sec) => {
      step(tag + ' · 等豆包出图… ' + sec + 's');
    }, shouldAbort);
    const url = String(got.best || '');
    log('tile ' + (k + 1) + ' result url=' + url.slice(0, 90) + ' candidates=' + got.pool.length);

    checkAbort();
    step(tag + ' · 下载生成图…');
    const dl = await downloadImage(got.pool.length ? got.pool : [url], Math.max(t.w, t.h));
    // 回图比例必须和切片一致：豆包被别的画幅带跑时（比如带着参考图，方形切片回来 1280×1920）
    // 拼回去会被裁掉一大半，画面直接废掉 —— 与其拼出一张错的，不如现在停在这里说清楚
    if (dl.w > 0 && dl.h > 0) {
      const wantRatio = t.w / t.h;
      const gotRatio = dl.w / dl.h;
      const dev = Math.abs(gotRatio - wantRatio) / wantRatio;
      if (dev > 0.08) {
        log('tile ' + (k + 1) + ' 比例异常：切片 ' + t.w + '×' + t.h + '，回图 ' + dl.w + '×' + dl.h);
        throw new Error('第 ' + (k + 1) + ' 块豆包回图比例不对（回 ' + dl.w + '×' + dl.h +
          '，切片是 ' + t.w + '×' + t.h + '），拼回去会被裁掉大半，已停在这里。' +
          '多半是带了参考图或提示词把画幅带跑 —— 把「全图分块」切回「关闭」，用整幅单张重跑');
      }
    }
    job.done[String(t.i)] = { file: dl.file, w: dl.w, h: dl.h };
    saveJob(job);
    log('tile ' + (k + 1) + '/' + total + ' done ' + dl.w + '×' + dl.h + ' -> ' + dl.file);
  }

  checkAbort();
  let outFile = job.outFile && fs.existsSync(job.outFile) ? job.outFile : null;
  if (!outFile) {
    step('把 ' + total + ' 块拼合整图（' + docW + '×' + docH + '）…');
    outFile = path.join(bridge.ensureDir(), 'full_' + job.id + '.png');
    await stitch.stitchTiles(job, outFile);
    job.outFile = outFile;
    saveJob(job);
  }

  // 拼好了：回传记录换成这张整图，之后「回传」可以直接把它再贴一次
  saveShot(Object.assign({}, loadShot(), {
    file: outFile,
    w: docW,
    h: docH,
    placed: false,
    ts: Date.now(),
  }));

  checkAbort();
  step('贴回图层并加蒙版…');
  const placed = await bridge.placeResult(outFile, rectFull, rectFull, maskMode, 300000);
  job.placed = true;
  job.placedAt = Date.now();
  saveJob(job);
  markPlaced(placed);
  log('tiled placed ' + JSON.stringify(placed));

  return {
    ok: true,
    tiled: {
      tier: tierKey,
      label: tier.label,
      cols: job.cols,
      rows: job.rows,
      count: total,
      tilePx: job.tilePx,
      overlap: job.overlap,
    },
    file: outFile,
    selPng: job.tiles[0].png,
    sel: rectFull.slice(),
    rect: rectFull.slice(),
    scope: 'doc',
    bounds: placed.bounds,
    mask: placed.mask,
    hasMask: placed.hasMask,
    resultPx: [docW, docH],
    needPx: Math.max(docW, docH),
    upscale: 1,
  };
}

// 把豆包页面上「这一单新出的图」按像素大小排出来。
// beforeUrls 是发送前就存在的那批，必须排掉 —— 否则会把上一单的图当成本单结果
async function pageImages(wc, beforeUrls) {
  const raw = await inPage(`(function(){
    var imgs = [].slice.call(document.querySelectorAll('img')).filter(function(i){
      return /rc_gen_image/.test(i.src||'') && i.naturalWidth >= 128;
    });
    return JSON.stringify(imgs.map(function(i){return {u:i.src, w:i.naturalWidth, h:i.naturalHeight};}));
  })()`, wc);
  let list = [];
  try { list = JSON.parse(raw) || []; } catch (e) { list = []; }

  const old = new Set(beforeUrls || []);
  const pool = new Map();
  for (const it of list) {
    if (!it || !it.u || old.has(it.u)) continue;
    pool.set(it.u, (it.w || 0) * (it.h || 0));
  }
  const fresh = rankPool(pool);
  if (fresh.length) return fresh;

  // 一张新的都没有：多半是隔太久、页面已经翻走了。
  // 退一步拿「页面上最大的那张」，宁可用错也别让用户连试的机会都没有
  const all = new Map();
  for (const it of list) if (it && it.u) all.set(it.u, (it.w || 0) * (it.h || 0));
  return rankPool(all);
}

/**
 * 回传：把上一单拿到的图（或豆包页面上已经生成的那张）重新贴回 PS。
 *
 * 为什么需要它：贴回那一步失败的原因几乎都在 PS 侧（弹着对话框、脚本被拦、
 * 超时、用户点了取消），而图其实已经在我们手里了。没有这个按钮，用户唯一
 * 的出路是让豆包重画一遍 —— 多等几十秒，而且题图还会变。
 *
 * 与 runFlow 的区别：不碰豆包输入框、不发消息，只做「取图 + 贴回」两件事。
 */
async function rescue(opts) {
  const o = opts || {};
  const step = o.onStep || (() => {});
  const shouldAbort = o.shouldAbort || (() => false);
  const checkAbort = () => { if (shouldAbort()) throw abortError(); };

  const shot = loadShot();
  if (!shot) throw new Error('还没有可回传的图：先跑一单，等豆包出图后再点「回传」');
  if (!Array.isArray(shot.rect) || shot.rect.length < 4) {
    throw new Error('回传记录里没有选区位置，没法贴（重新跑一单吧）');
  }
  // 全图分块的「回传」走另一条路：所有块都在就拼合后贴回；还差块就告诉用户接着跑
  if (shot.tiled) return rescueTiled(shot, step, shouldAbort, checkAbort);

  let file = null;
  try { file = shot.file && fs.existsSync(shot.file) ? shot.file : null; } catch (e) { file = null; }
  let w = Number(shot.w) || 0;
  let h = Number(shot.h) || 0;

  // 图还没落盘（卡在等图/下载那一步）：现在去页面上把最大的一张拿回来。
  // 这是「卡死不回传」最常见的样子 —— 豆包早就出图了，代码却没收到
  if (!file) {
    step('图还没下下来，去豆包页面找…');
    const wc = findGuest();
    if (!wc) throw new Error('豆包页面不在，没法取图（点顶部「豆包」打开窗口）');
    const ranked = await pageImages(wc, shot.beforeUrls || []);
    if (!ranked.length) throw new Error('豆包页面上没找到新出的图（可能还没画完，等一会儿再点「回传」）');
    log('rescue 候选 ' + ranked.length + ' 张');
    checkAbort();
    step('下载生成图…');
    const dl = await downloadImage(ranked, shot.needLong);
    file = dl.file;
    w = dl.w;
    h = dl.h;
  }

  // 上一单做过自动对位：回传就直接贴对好位的那张，别再漂一次
  if (shot.alignFile && fs.existsSync(shot.alignFile)) {
    file = shot.alignFile;
  }

  checkAbort();
  step('贴回图层并加蒙版…');
  const placed = await bridge.placeResult(file, shot.rect, shot.sel, shot.maskMode || 'clip');
  log('rescued ' + JSON.stringify(placed));

  const needLong = Number(shot.needLong) || Math.max(Number(shot.rect[2]) || 0, Number(shot.rect[3]) || 0);
  const upscale = (w && needLong) ? needLong / Math.max(w, h) : 1;

  saveShot(Object.assign({}, shot, {
    file, w, h,
    placed: true,
    bounds: placed.bounds,
    hasMask: placed.hasMask,
    rescuedAt: Date.now(),
  }));

  return {
    ok: true,
    rescued: true,
    file,
    sel: shot.sel,
    rect: shot.rect,
    scope: shot.scope,
    bounds: placed.bounds,
    mask: placed.mask,
    hasMask: placed.hasMask,
    resultPx: [w, h],
    needPx: needLong,
    upscale: Number(upscale.toFixed(2)),
    align: shot.align || null,
  };
}

/**
 * 全图分块的回传：不碰豆包。
 *   · 所有块都改完（只是拼合或贴回失败）→ 拼合（若还没拼）并贴回整图
 *   · 还有块没跑完 → 说明还差几块，让用户点「重试」接着跑
 */
async function rescueTiled(shot, step, shouldAbort, checkAbort) {
  const job = loadJob(true);
  if (!job || job.id !== shot.jobId) {
    throw new Error('找不到这一单的分块记录，点「重试」重新跑吧');
  }
  const total = job.tiles.length;
  const missing = [];
  for (const t of job.tiles) {
    const d = job.done && job.done[String(t.i)];
    try {
      if (!d || !d.file || !fs.existsSync(d.file)) missing.push(t.i + 1);
    } catch (e) { missing.push(t.i + 1); }
  }
  if (missing.length) {
    throw new Error('分块还差 ' + missing.length + ' 块没跑完（已完成 ' + (total - missing.length) + '/' + total + '），点「重试」接着跑');
  }

  const docW = Number(job.doc && job.doc[0]) || 0;
  const docH = Number(job.doc && job.doc[1]) || 0;
  const rectFull = [0, 0, docW, docH];

  let outFile = job.outFile && fs.existsSync(job.outFile) ? job.outFile : null;
  if (!outFile) {
    checkAbort();
    step('把 ' + total + ' 块拼合整图…');
    outFile = path.join(bridge.ensureDir(), 'full_' + job.id + '.png');
    await stitch.stitchTiles(job, outFile);
    job.outFile = outFile;
    saveJob(job);
  }

  checkAbort();
  step('贴回图层并加蒙版…');
  // 蒙版策略沿用发起那一单时定下的（全图分块只有 none / reveal 两种）
  const mask = shot.maskMode === 'none' ? 'none' : 'reveal';
  const placed = await bridge.placeResult(outFile, rectFull, rectFull, mask, 300000);
  job.placed = true;
  job.placedAt = Date.now();
  saveJob(job);
  log('tiled rescued ' + JSON.stringify(placed));

  saveShot(Object.assign({}, shot, {
    file: outFile,
    w: docW,
    h: docH,
    placed: true,
    bounds: placed.bounds,
    hasMask: placed.hasMask,
    rescuedAt: Date.now(),
  }));

  return {
    ok: true,
    rescued: true,
    tiled: {
      tier: job.tier,
      label: (TILE_TIERS[job.tier] || {}).label || '',
      cols: job.cols,
      rows: job.rows,
      count: total,
      tilePx: job.tilePx,
      overlap: job.overlap,
    },
    file: outFile,
    sel: rectFull.slice(),
    rect: rectFull.slice(),
    scope: 'doc',
    bounds: placed.bounds,
    mask: placed.mask,
    hasMask: placed.hasMask,
    resultPx: [docW, docH],
    needPx: Math.max(docW, docH),
    upscale: 1,
  };
}

module.exports = { runFlow, rescue, shotInfo, findGuest, inPage, downloadImage, TILE_TIERS, newChat, chatFreshness };
