// 全图分块：把豆包逐块改完的图拼回一张和画布同像素的整图。
// 用隐藏的 Chromium 窗口里的 canvas 2D 来拼：零原生依赖，渐变色保真，
// 重叠区按「左 / 上」做线性羽化，块与块交界自然交叉过渡。
const { BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let win = null;

function log(...args) {
  try { fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [stitch] ${args.join(' ')}\n`); } catch (e) {}
}

function ensureWindow() {
  if (win && !win.isDestroyed()) return win;
  win = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      // 页面要从 file:// 载入 /tmp/dy_bridge 里的 PNG 再 drawImage，
      // 必须关掉同源限制，否则画布被污染，toDataURL 会直接抛 SecurityError
      webSecurity: false,
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.on('closed', () => { win = null; });
  return win;
}

function tileSpec(job) {
  const by = {};
  for (const t of job.tiles) by[t.col + ',' + t.row] = t;
  return job.tiles.map((t) => {
    const d = job.done[String(t.i)] || {};
    const left = by[(t.col - 1) + ',' + t.row];
    const above = by[t.col + ',' + (t.row - 1)];
    // 左侧 / 上侧和邻居重叠的宽度，就是这一块要淡入的羽化宽度
    const fl = left ? Math.max(0, Math.min(t.w, left.x + left.w - t.x)) : 0;
    const ft = above ? Math.max(0, Math.min(t.h, above.y + above.h - t.y)) : 0;
    return {
      col: t.col, row: t.row, x: t.x, y: t.y, w: t.w, h: t.h,
      fl, ft,
      url: pathToFileURL(d.file).href,
    };
  });
}

/**
 * 把 job 里所有已完成的分块拼成整图，写到 outFile
 */
async function stitchTiles(job, outFile) {
  const missing = [];
  for (const t of job.tiles) {
    const d = job.done[String(t.i)];
    if (!d || !d.file || !fs.existsSync(d.file)) missing.push(t.i + 1);
  }
  if (missing.length) {
    throw new Error('还有 ' + missing.length + ' 块没跑完（缺第 ' + missing.join(',') + ' 块）');
  }

  const w = ensureWindow();
  await w.loadFile(path.join(__dirname, 'ui', 'stitch.html'));
  const spec = { w: job.doc[0], h: job.doc[1], tiles: tileSpec(job) };
  const t0 = Date.now();
  let dataUrl = '';
  try {
    dataUrl = await w.webContents.executeJavaScript(`window.dyStitch(${JSON.stringify(spec)})`, true);
  } catch (e) {
    throw new Error('拼合失败：' + (e && e.message ? e.message : String(e)));
  }
  const head = 'data:image/png;base64,';
  if (!dataUrl || dataUrl.indexOf(head) !== 0) throw new Error('拼合失败：返回内容不是图片');
  const buf = Buffer.from(dataUrl.slice(head.length), 'base64');
  if (buf.length < 1000) throw new Error('拼合失败：整图太小（' + buf.length + 'B）');
  fs.writeFileSync(outFile, buf);
  log('stitched ' + job.tiles.length + ' tiles -> ' + outFile + ' ' + buf.length + 'B ' + (Date.now() - t0) + 'ms');
  return { file: outFile, bytes: buf.length, ms: Date.now() - t0 };
}

/**
 * 自动对位：把回图按 (s, dx, dy) 缩放平移后铺到 outW×outH 的画布上，烘成一张 PNG。
 * 盖不满画布的边角用边缘像素拉伸补满，避免透明缝／露出底图。
 * 变换和 align.js 的估计公式一致：out(x,y) = res( c + ((x,y) - (dx,dy) - c) / s )
 */
async function bakeAligned(spec, outFile) {
  const w = ensureWindow();
  await w.loadFile(path.join(__dirname, 'ui', 'stitch.html'));
  const payload = {
    url: pathToFileURL(spec.imgFile).href,
    w: Math.round(spec.outW),
    h: Math.round(spec.outH),
    s: Number(spec.s),
    dx: Number(spec.dx),
    dy: Number(spec.dy),
  };
  const t0 = Date.now();
  let dataUrl = '';
  try {
    dataUrl = await w.webContents.executeJavaScript(`window.dyAlign(${JSON.stringify(payload)})`, true);
  } catch (e) {
    throw new Error('自动对位渲染失败：' + (e && e.message ? e.message : String(e)));
  }
  const head = 'data:image/png;base64,';
  if (!dataUrl || dataUrl.indexOf(head) !== 0) throw new Error('自动对位渲染失败：返回内容不是图片');
  const buf = Buffer.from(dataUrl.slice(head.length), 'base64');
  if (buf.length < 1000) throw new Error('自动对位渲染失败：结果太小（' + buf.length + 'B）');
  fs.writeFileSync(outFile, buf);
  log('aligned -> ' + outFile + ' ' + buf.length + 'B ' + (Date.now() - t0) + 'ms');
  return { file: outFile, bytes: buf.length, ms: Date.now() - t0 };
}

function closeWindow() {
  try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
  win = null;
}

module.exports = { stitchTiles, bakeAligned, closeWindow };
