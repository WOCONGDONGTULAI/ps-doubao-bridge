// 豆包页面自动化：选区图 → 上传 → 填提示词 → 发送 → 等出图 → 取图 → 回填 PS
const fs = require('node:fs');
const path = require('node:path');
const { session, webContents } = require('electron');
const bridge = require('./ps/bridge');

const PARTITION = 'persist:doubao';

function log(...args) {
  try {
    fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [flow] ${args.join(' ')}\n`);
  } catch (e) {}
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
//  3. 正常出图约 2 分 46 秒（实测），超时给到 5 分钟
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
        var imgs = [].slice.call(document.querySelectorAll('img')).filter(function(i){return /rc_gen_image/.test(i.src||'') && i.naturalWidth >= 256;});
        var boxes = document.querySelectorAll('[data-testid="message_text_content"]');
        var last = boxes.length ? (boxes[boxes.length-1].innerText||'').replace(/\\s+/g,' ').trim() : '';
        var tail = (document.body.innerText||'').replace(/\\s+/g,' ');
        return JSON.stringify({
          urls: imgs.map(function(i){return i.src;}),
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

    const fresh = d.urls.filter(u => !seen.has(u));
    if (fresh.length) {
      const u = fresh[fresh.length - 1];
      if (u === candidate) stable++; else { candidate = u; stable = 0; }
      if (stable >= 2 && !d.generating) return u;
    }

    if (++tick % 12 === 0) {
      log('waiting result ' + Math.round((Date.now() - started) / 1000) + 's imgs=' + d.urls.length + ' gen=' + d.generating);
    }
    await sleep(1200);
  }

  if (candidate) return candidate;
  throw new Error('等豆包出图超时（已等 ' + Math.round(limit / 1000) + ' 秒，点「重试」再发一次）');
}

// 用窗口自己的会话下载图片（CDN 需要 cookie + referer）
// 超时不能省：CDN 偶尔会把连接挂住，ses.fetch 会一直等下去，流程就停在这一步
async function downloadImage(url) {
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
  const out = path.join(bridge.BRIDGE_DIR, 'result_' + Date.now().toString(36) + '.png');
  fs.writeFileSync(out, buf);
  log('downloaded ' + buf.length + ' bytes -> ' + out);
  return out;
}

/**
 * 主流程
 * @param {{prompt:string, maskMode:string, uploadScope:string, ref:object, onStep?:Function, shouldAbort?:Function}} opts
 *   shouldAbort：返回 true 表示用户点了「取消」，流程在下一个检查点体面退出
 */
async function runFlow(opts) {
  const prompt = String(opts.prompt || '').trim();
  const step = opts.onStep || (() => {});
  const shouldAbort = opts.shouldAbort || (() => false);
  const checkAbort = () => { if (shouldAbort()) throw abortError(); };
  const wc = findGuest();
  if (!wc) throw new Error('豆包页面不在');

  // 参考图（可选）：拖进面板的那张「照着这个来」的图。
  // 面板给的是本机文件路径（UXP 里把整张图 base64 塞 HTTP body 太重），这里读成 base64
  let ref = null;
  if (opts.ref && (opts.ref.base64 || opts.ref.path)) {
    ref = Object.assign({}, opts.ref);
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
  }

  checkAbort();
  step('读取 PS 选区…');
  // auto：PS 里有矩形选框就只传框住的那块，没框就整幅。
  // 「有没有选区」只能在跑于 PS 内部的 jsx 里判断 —— 后台进程看不见画布，
  // 所以这里只传策略，真正的判断在 core.jsx 的 dayuExport 里做
  const ex = await bridge.exportSelection(opts.uploadScope || 'auto');
  log('export scope=' + ex.scope + ' sel=' + ex.sel + ' rect=' + ex.rect + ' kb=' + Math.round(ex.base64.length / 1365) + ' ref=' + (ref ? Math.round(ref.base64.length / 1365) + 'kb' : 'none'));

  checkAbort();
  const onlySel = ex.scope === 'sel';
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
  step('发送，等豆包出图…');
  await clickSend(wc);

  const url = await waitResult(wc, before, beforeReply, RESULT_TIMEOUT, (sec) => {
    step('等豆包出图… ' + sec + 's');
  }, shouldAbort);
  log('result url=' + url.slice(0, 90));

  checkAbort();
  step('下载生成图…');
  const file = await downloadImage(url);

  // 最后一个检查点：取消之后绝不再往用户画布上贴图层
  checkAbort();
  step('贴回图层并加蒙版…');
  // 只传选区时，回来的图层本身就严格等于框住那一块，
  // 「只保留选区内」的蒙版在这里等于全白，还会因为坐标取整把边缘啃掉 1px ——
  // 这种情况一律用「显示全部」，让蒙版留给用户自己用画笔修
  const wanted = opts.maskMode || 'clip';
  const maskMode = onlySel ? (wanted === 'none' ? 'none' : 'reveal') : wanted;
  const placed = await bridge.placeResult(file, ex.rect, ex.sel, maskMode);
  log('placed ' + JSON.stringify(placed));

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
  };
}

module.exports = { runFlow, findGuest, inPage, downloadImage };
