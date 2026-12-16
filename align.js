// 自动对位：贴回前把豆包回图和原图做配准，求一组「缩放 + 平移」把主体对齐回原图位置。
//
// 为什么需要：豆包是整幅重新画一遍，不是局部重绘 —— 人物/主体常被放大几个百分点、
// 整体挪位几十上百像素（实测 3648×5472 的一张：放大 ~4.5%、右移 ~95px、上移 ~152px）。
// 直接贴回就会和底图对不齐，蒙版/混着看就是重影。
//
// 做法（零依赖，纯 JS）：两边都转成低分辨率边缘图（Sobel 梯度幅值），
// 在「缩放 0.82～1.10、平移 ±8%」的范围里搜归一化互相关（NCC）最高的 (s, dx, dy)，
// 先粗搜再细搜。只认「明显比不动更好」的结果，置信度不够就原样贴回、不乱动。
// 变换公式（画布坐标）：out(x, y) = res( c + ((x, y) - (dx, dy) - c) / s )，c 为画面中心。
const { nativeImage } = require('electron');

const LONG = 96; // 配准用的低分辨率长边
const PAD = 6;   // 边缘图四周留的边，避免采样越界

function logger(...args) {
  try {
    require('node:fs').appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] [align] ${args.join(' ')}\n`);
  } catch (e) {}
}

// 把 nativeImage 变成低分辨率边缘图（0..255 浮点）
function edgeMap(img) {
  const sz = img.getSize();
  const W = sz.width, H = sz.height;
  const bmp = img.toBitmap ? img.toBitmap() : img.getBitmap();
  const gray = new Float32Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    // 不看通道顺序，直接取三通道均值当亮度
    gray[i] = (bmp[p] + bmp[p + 1] + bmp[p + 2]) / 3;
  }
  const out = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = -gray[i - W - 1] + gray[i - W + 1] - 2 * gray[i - 1] + 2 * gray[i + 1] - gray[i + W - 1] + gray[i + W + 1];
      const gy = -gray[i - W - 1] - 2 * gray[i - W] - gray[i - W + 1] + gray[i + W - 1] + 2 * gray[i + W] + gray[i + W + 1];
      out[i] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return { W, H, data: out };
}

// 把回图按「铺满并居中裁切」（和贴回时同一套 cover 规则）裁成目标比例
function coverCrop(img, aspect) {
  const sz = img.getSize();
  const iw = sz.width, ih = sz.height;
  const cur = iw / ih;
  if (Math.abs(cur - aspect) < 0.01) return img;
  let cw, ch;
  if (cur > aspect) {
    ch = ih;
    cw = Math.max(1, Math.round(ih * aspect));
  } else {
    cw = iw;
    ch = Math.max(1, Math.round(iw / aspect));
  }
  return img.crop({
    x: Math.max(0, Math.floor((iw - cw) / 2)),
    y: Math.max(0, Math.floor((ih - ch) / 2)),
    width: cw,
    height: ch,
  });
}

// 归一化互相关：o 为原图边缘，r 为回图边缘；(s, dx, dy) 都是 o 网格坐标单位
function corr(o, r, s, dx, dy) {
  const W = o.W, H = o.H;
  const cx = W / 2, cy = H / 2;
  const rx = (r.W - 1) / (W - 1);
  const ry = (r.H - 1) / (H - 1);
  let sO = 0, sO2 = 0, sR = 0, sR2 = 0, sOR = 0, n = 0;
  for (let y = PAD; y < H - PAD; y++) {
    const v = (y - dy - cy) / s + cy;
    const v0 = Math.floor(v), fv = v - v0;
    if (v0 < 0 || v0 >= H - 1) continue;
    const r0 = Math.round(v0 * ry) * r.W;
    const r1 = Math.round((v0 + 1) * ry) * r.W;
    const rowO = y * W;
    for (let x = PAD; x < W - PAD; x++) {
      const u = (x - dx - cx) / s + cx;
      const u0 = Math.floor(u), fu = u - u0;
      if (u0 < 0 || u0 >= W - 1) continue;
      const c0 = Math.round(u0 * rx);
      const c1 = Math.round((u0 + 1) * rx);
      const rv = r.data[r0 + c0] * (1 - fu) * (1 - fv) + r.data[r0 + c1] * fu * (1 - fv) +
                 r.data[r1 + c0] * (1 - fu) * fv + r.data[r1 + c1] * fu * fv;
      const ov = o.data[rowO + x];
      sO += ov; sO2 += ov * ov; sR += rv; sR2 += rv * rv; sOR += ov * rv; n++;
    }
  }
  if (n < 50) return -1;
  const num = sOR - sO * sR / n;
  const den = Math.sqrt(Math.max(0, sO2 - sO * sO / n) * Math.max(0, sR2 - sR * sR / n)) || 1e-9;
  return num / den;
}

/**
 * 估计回图相对原图的配准变换。
 * @returns {Promise<{apply:boolean, s:number, dx:number, dy:number, corr:number, identity:number, why?:string}>}
 *   s < 1 表示回图内容整体偏大、要缩小 s 倍；dx/dy 是要把回图内容平移多少画布像素（负 = 往左/往上）。
 */
async function estimate(srcPng, resPng, rectW, rectH) {
  const W0 = Math.max(1, Math.round(Number(rectW) || 0));
  const H0 = Math.max(1, Math.round(Number(rectH) || 0));
  const srcImg0 = nativeImage.createFromPath(srcPng);
  const resImg0 = nativeImage.createFromPath(resPng);
  if (srcImg0.isEmpty()) throw new Error('读不到原图（导出的那张）: ' + srcPng);
  if (resImg0.isEmpty()) throw new Error('读不到生成图: ' + resPng);
  const ssz = srcImg0.getSize();
  const aspect = ssz.width / ssz.height;
  let gw, gh;
  if (aspect >= 1) { gw = LONG; gh = Math.max(16, Math.round(LONG / aspect)); }
  else { gh = LONG; gw = Math.max(16, Math.round(LONG * aspect)); }

  const src = edgeMap(srcImg0.resize({ width: gw, height: gh, quality: 'good' }));
  const res = edgeMap(coverCrop(resImg0, aspect).resize({ width: gw, height: gh, quality: 'good' }));
  const W = src.W, H = src.H;

  const identity = corr(src, res, 1, 0, 0);

  // 粗搜：缩放 0.82～1.10（步长 0.02），平移 ±8%（步长 1.5 格）
  const dxMax = Math.max(2, Math.round(W * 0.08));
  const dyMax = Math.max(2, Math.round(H * 0.08));
  const dxList = [0], dyList = [0];
  for (let d = 1.5; d <= dxMax + 1e-6; d += 1.5) { dxList.push(d, -d); }
  for (let d = 1.5; d <= dyMax + 1e-6; d += 1.5) { dyList.push(d, -d); }

  let best = { c: identity, s: 1, dx: 0, dy: 0 };
  for (let i = 0; i <= 14; i++) {
    const s = 0.82 + 0.02 * i;
    for (const dx of dxList) {
      for (const dy of dyList) {
        const c = corr(src, res, s, dx, dy);
        if (c > best.c) best = { c, s, dx, dy };
      }
    }
  }

  // 细搜：在粗搜结果附近收紧
  let fine = { c: best.c, s: best.s, dx: best.dx, dy: best.dy };
  for (let i = -5; i <= 5; i++) {
    const s = best.s + 0.004 * i;
    if (s < 0.80 || s > 1.12) continue;
    for (let j = -7; j <= 7; j++) {
      const dx = best.dx + 0.25 * j;
      for (let k = -7; k <= 7; k++) {
        const dy = best.dy + 0.25 * k;
        const c = corr(src, res, s, dx, dy);
        if (c > fine.c) fine = { c, s, dx, dy };
      }
    }
  }

  const dxFull = fine.dx * W0 / W;
  const dyFull = fine.dy * H0 / H;
  const s = fine.s;
  const moved = Math.abs(1 - s) >= 0.006 ||
                Math.abs(dxFull) >= Math.max(6, W0 * 0.002) ||
                Math.abs(dyFull) >= Math.max(6, H0 * 0.002);
  const good = fine.c >= 0.32 && fine.c >= identity + 0.03;
  const safe = Math.abs(1 - s) <= 0.22 &&
               Math.abs(dxFull) <= W0 * 0.12 && Math.abs(dyFull) <= H0 * 0.12;

  logger('estimate rect=' + W0 + 'x' + H0 + ' grid=' + W + 'x' + H +
         ' identity=' + identity.toFixed(3) + ' best=' + fine.c.toFixed(3) +
         ' s=' + s.toFixed(3) + ' dx=' + dxFull.toFixed(1) + ' dy=' + dyFull.toFixed(1));

  if (!good) {
    return { apply: false, s: 1, dx: 0, dy: 0, corr: fine.c, identity, why: fine.c < 0.32 ? 'low-corr' : 'no-gain' };
  }
  if (!moved) {
    return { apply: false, s: 1, dx: 0, dy: 0, corr: fine.c, identity, why: 'no-gain' };
  }
  if (!safe) {
    logger('变换超出安全范围，放弃对齐');
    return { apply: false, s: 1, dx: 0, dy: 0, corr: fine.c, identity, why: 'unsafe' };
  }
  return { apply: true, s, dx: dxFull, dy: dyFull, corr: fine.c, identity };
}

module.exports = { estimate };
