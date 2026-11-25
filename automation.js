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

function findGuest() {
  return webContents.getAllWebContents().find(w => w.getType() === 'webview' && /doubao\.com/.test(w.getURL()));
}

// 在豆包页面里跑一段代码
async function inPage(code, wc) {
  const target = wc || findGuest();
  if (!target) throw new Error('豆包页面还没加载好');
  return target.executeJavaScript(code, true);
}

// 把 base64 图片塞进附件入口
async function uploadImage(base64, wc) {
  const code = `(function(){
    var input = document.querySelector('input[type=file]');
    if (!input) return JSON.stringify({ok:false, why:'页面里没有文件输入口'});
    var bin = atob(${JSON.stringify(base64)});
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    var f = new File([u8], 'ps_selection.png', {type:'image/png'});
    var dt = new DataTransfer();
    dt.items.add(f);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
    return JSON.stringify({ok:true, bytes:u8.length});
  })()`;
  const raw = await inPage(code, wc);
  const r = JSON.parse(raw);
  if (!r.ok) throw new Error('上传失败: ' + r.why);
  log('uploaded bytes=' + r.bytes);
}

// 等附件真正挂到输入区（出现 blob: 预览）
async function waitAttachment(wc, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < (timeoutMs || 25000)) {
    const ok = await inPage(`(function(){
      var c = document.querySelector('[data-testid="chat_input"]');
      if (!c) return false;
      return !!c.querySelector('img[src^="blob:"]');
    })()`, wc);
    if (ok) return true;
    await sleep(500);
  }
  return false;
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
async function waitResult(wc, before, timeoutMs) {
  const seen = new Set(before || []);
  const started = Date.now();
  let candidate = null;
  let stable = 0;
  while (Date.now() - started < (timeoutMs || 180000)) {
    const raw = await inPage(`(function(){
      var imgs = [].slice.call(document.querySelectorAll('img')).filter(function(i){return /rc_gen_image/.test(i.src||'') && i.naturalWidth >= 256;});
      var tail = (document.body.innerText||'').replace(/\\s+/g,' ');
      return JSON.stringify({
        urls: imgs.map(function(i){return i.src;}),
        sizes: imgs.map(function(i){return i.naturalWidth;}),
        generating: /正在生成|生成中|正在绘制|正在创作/.test(tail.slice(-260))
      });
    })()`, wc);
    const d = JSON.parse(raw);
    const fresh = d.urls.filter(u => !seen.has(u));
    if (fresh.length) {
      const u = fresh[fresh.length - 1];
      if (u === candidate) stable++; else { candidate = u; stable = 0; }
      if (stable >= 2 && !d.generating) return u;
    }
    await sleep(1200);
  }
  if (candidate) return candidate;
  throw new Error('等生成结果超时（3 分钟）');
}

// 用窗口自己的会话下载图片（CDN 需要 cookie + referer）
async function downloadImage(url) {
  const ses = session.fromPartition(PARTITION);
  const res = await ses.fetch(url, {
    headers: { 'Referer': 'https://www.doubao.com/', 'Accept': 'image/*,*/*' },
  });
  if (!res.ok) throw new Error('下载生成图失败 HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw new Error('下载到的图太小: ' + buf.length);
  const out = path.join(bridge.BRIDGE_DIR, 'result_' + Date.now().toString(36) + '.png');
  fs.writeFileSync(out, buf);
  log('downloaded ' + buf.length + ' bytes -> ' + out);
  return out;
}

/**
 * 主流程
 * @param {{prompt:string, maskMode:string, onStep?:Function}} opts
 */
async function runFlow(opts) {
  const prompt = String(opts.prompt || '').trim();
  const maskMode = opts.maskMode || 'clip';
  const step = opts.onStep || (() => {});
  const wc = findGuest();
  if (!wc) throw new Error('豆包页面不在');

  step('读取 PS 选区…');
  const ex = await bridge.exportSelection(opts.uploadScope || 'doc');
  log('export scope=' + ex.scope + ' sel=' + ex.sel + ' rect=' + ex.rect + ' kb=' + Math.round(ex.base64.length / 1365));

  step('把选区图发到豆包…');
  await uploadImage(ex.base64, wc);

  step('等豆包接收图片…');
  const attached = await waitAttachment(wc);
  if (!attached) throw new Error('图片没能挂到豆包输入区（可能是登录态失效）');

  step('填写描述…');
  await setPrompt(prompt || '按这个描述修改图片', wc);

  const before = await snapshotImages(wc);
  step('发送，等豆包出图…');
  await clickSend(wc);

  const url = await waitResult(wc, before);
  log('result url=' + url.slice(0, 90));

  step('下载生成图…');
  const file = await downloadImage(url);

  step('贴回图层并加蒙版…');
  const placed = await bridge.placeResult(file, ex.rect, ex.sel, maskMode);
  log('placed ' + JSON.stringify(placed));

  return {
    ok: true,
    file,
    selPng: ex.png,
    sel: ex.sel,
    rect: ex.rect,
    bounds: placed.bounds,
    mask: placed.mask,
    hasMask: placed.hasMask,
  };
}

module.exports = { runFlow, findGuest, inPage, downloadImage };
