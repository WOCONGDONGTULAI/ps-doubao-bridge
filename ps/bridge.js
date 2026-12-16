const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const BRIDGE_DIR = '/tmp/dy_bridge';
const CORE = path.join(__dirname, 'core.jsx');

function ensureDir() {
  if (!fs.existsSync(BRIDGE_DIR)) fs.mkdirSync(BRIDGE_DIR, { recursive: true });
  return BRIDGE_DIR;
}

function findPhotoshop() {
  const base = '/Applications';
  let names = [];
  try {
    names = fs.readdirSync(base).filter(n => /^Adobe Photoshop \d{4}$/.test(n)).sort().reverse();
  } catch (e) { return null; }
  for (const n of names) {
    const p = path.join(base, n, n + '.app');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function esc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

let queue = Promise.resolve();

/**
 * 让 Photoshop 执行 core.jsx 里的某个函数。
 * PS 26.2 的 AppleScript `do javascript` 被系统策略拦（-10004），
 * 所以这里走 open -a <jsx>：PS 会把它当脚本运行，结果通过文件回传。
 */
function runTask(fn, args, timeoutMs) {
  const task = queue.then(() => new Promise((resolve, reject) => {
    const psApp = findPhotoshop();
    if (!psApp) return reject(new Error('没找到 Photoshop，请先安装'));

    const dir = ensureDir();
    // 落盘文件名必须用调用方传进来的 PS 端 taskId（args[0]），
    // core.jsx 是按那个名字写结果的；两边不一致会永远等不到文件。
    const psTaskId = String(args[0]);
    const taskId = psTaskId;
    const outFile = path.join(dir, taskId + '.json');
    const wrapFile = path.join(dir, 'wrap_' + taskId + '.jsx');

    try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (e) {}

    const call = `dayu${fn}(${args.map(a => JSON.stringify(String(a))).join(', ')})`;
    const wrap = `$.evalFile("${esc(CORE)}");\n${call};\n`;
    fs.writeFileSync(wrapFile, wrap, 'utf8');

    execFile('open', ['-a', psApp, wrapFile], (err) => {
      if (err) return reject(new Error('启动 Photoshop 脚本失败: ' + err.message));
    });

    const started = Date.now();
    const timer = setInterval(() => {
      let txt = null;
      try { txt = fs.readFileSync(outFile, 'utf8'); } catch (e) {}
      if (txt !== null) {
        clearInterval(timer);
        try { fs.unlinkSync(outFile); } catch (e) {}
        try { fs.unlinkSync(wrapFile); } catch (e) {}
        let data = null;
        try { data = JSON.parse(txt); } catch (e) {}
        if (!data) return reject(new Error('Photoshop 返回内容无法解析: ' + txt.slice(0, 200)));
        if (!data.ok) return reject(new Error(data.error || 'Photoshop 执行失败'));
        return resolve(data);
      }
      if (Date.now() - started > (timeoutMs || 60000)) {
        clearInterval(timer);
        reject(new Error('Photoshop 超时未响应。请确认 PS 没有弹出对话框挡着。'));
      }
    }, 150);
  }));
  queue = task.catch(() => {});
  return task;
}

async function ping() {
  return runTask('Ping', ['ping_' + Date.now(), ensureDir()], 8000);
}

/**
 * 导出给豆包看的图。
 * scope: 'auto'（默认）PS 里有矩形选框就只导框住的那块，没有就整幅；
 *        'doc' 强制整幅；'sel' 想只导选区（真的没框时 PS 会退化成整幅）
 */
async function exportSelection(scope) {
  const dir = ensureDir();
  const taskId = 'sel_' + Date.now().toString(36);
  const s = ['auto', 'sel', 'doc'].includes(scope) ? scope : 'auto';
  const data = await runTask('Export', [taskId, dir, s], 60000);
  const b64 = fs.readFileSync(data.png).toString('base64');
  return { ...data, taskId, base64: b64 };
}

/**
 * 轻量探测当前文档：画布尺寸 + 有没有有效选区（不导出图）
 */
async function probe() {
  const dir = ensureDir();
  const taskId = 'probe_' + Date.now().toString(36);
  return runTask('Probe', [taskId, dir], 15000);
}

/**
 * 全图分块：把当前文档按像素切成网格 PNG。
 * 有有效选区时不会切图，返回 { hasSel: 1 }，调用方退回单张选区流程。
 */
async function exportTiles(tileLong, overlap) {
  const dir = ensureDir();
  const taskId = 'tiles_' + Date.now().toString(36);
  return runTask('ExportTiles', [taskId, dir, String(tileLong || 1536), String(overlap || 96)], 600000);
}

/**
 * 贴回生成图，并在导入完成后加图层蒙版。
 * maskMode: 'none' | 'reveal' | 'clip'
 * timeoutMs: 分块拼出来的整图可能有几十 MB，PS 打开需要更久，可由调用方放宽
 */
async function placeResult(imgPath, rect, sel, maskMode, timeoutMs) {
  const dir = ensureDir();
  const taskId = 'gen_' + Date.now().toString(36);
  const mode = ['none', 'reveal', 'clip'].includes(maskMode) ? maskMode : 'clip';
  return runTask('Place', [taskId, dir, imgPath, rect, sel, mode], timeoutMs || 60000);
}

/**
 * 校准：把当前图层推 dx/dy 像素、按 scalePct 缩放（100 = 不缩放）。
 * 只动「当前选中的那一层」—— 用户贴着看就是刚贴回来的那层，不用指名道姓。
 */
async function nudgeLayer(dx, dy, scalePct) {
  const dir = ensureDir();
  const taskId = 'adj_' + Date.now().toString(36);
  return runTask('Nudge', [
    taskId, dir, String(dx || 0), String(dy || 0), String(scalePct || 100),
  ], 30000);
}

module.exports = { ping, probe, exportSelection, exportTiles, placeResult, nudgeLayer, findPhotoshop, BRIDGE_DIR, ensureDir };
