const { app, BrowserWindow, ipcMain, shell, session, webContents } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const bridge = require('./ps/bridge');
const flow = require('./automation');
const server = require('./server');

const BRIDGE_DIR = bridge.BRIDGE_DIR;
let win = null;

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

function log(...args) {
  try { fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] ${args.join(' ')}\n`); } catch (e) {}
}

app.setName('豆包直连 PS');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });

  app.whenReady().then(async () => {
    bridge.ensureDir();

    // 给 PS 面板用的本地接口（127.0.0.1:17860）
    server.start({ showWindow: () => { if (win) { win.show(); win.focus(); } } });

    session.defaultSession.setUserAgent(UA);
    try { session.fromPartition('persist:doubao').setUserAgent(UA); } catch (e) { log('ua fail', e.message); }

    // 允许远程页面使用较新的能力；同时把上传/下载交给默认行为
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
      cb(['clipboard-read', 'clipboard-sanitized-write', 'media', 'notifications'].includes(permission));
    });

    ipcMain.handle('ps:ping', async () => {
      try { return { ok: true, ...(await bridge.ping()) }; }
      catch (e) { return { ok: false, error: e.message }; }
    });

    ipcMain.handle('ps:export', async () => {
      try {
        const r = await bridge.exportSelection();
        log('export ok', r.png);
        return { ok: true, ...r };
      } catch (e) { log('export fail', e.message); return { ok: false, error: e.message }; }
    });

    ipcMain.handle('ps:place', async (_e, payload) => {
      try {
        const r = await bridge.placeResult(payload.path, payload.square, payload.sel, payload.maskMode);
        log('place ok', JSON.stringify(r));
        return { ok: true, ...r };
      } catch (e) { log('place fail', e.message); return { ok: false, error: e.message }; }
    });

    ipcMain.handle('debug:write', async (_e, name, content) => {
      try {
        fs.writeFileSync(path.join(BRIDGE_DIR, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
        return { ok: true, path: path.join(BRIDGE_DIR, name) };
      } catch (e) { return { ok: false, error: e.message }; }
    });

    ipcMain.handle('debug:log', async (_e, msg) => { log(String(msg)); return { ok: true }; });

    // 收回后台：面板在 PS 里跑，窗口没必要一直占着
    ipcMain.handle('app:hide', async () => { try { win.hide(); } catch (_) {} return { ok: true }; });

    // ---- 主流程：选区 → 上传 → 发送 → 等图 → 贴回 + 蒙版 ----
    ipcMain.handle('flow:run', async (e, payload) => {
      try {
        const send = (msg) => { try { e.sender.send('flow:step', msg); } catch (_) {} };
        return await flow.runFlow({ ...payload, onStep: send });
      } catch (err) {
        log('flow fail', err.message);
        return { ok: false, error: err.message };
      }
    });

    // 开发用：文件触发整条流程（/tmp/dy_bridge/run.json）
    const RUN_IN = path.join(BRIDGE_DIR, 'run.json');
    const RUN_OUT = path.join(BRIDGE_DIR, 'run.out');
    setInterval(async () => {
      if (!fs.existsSync(RUN_IN)) return;
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(RUN_IN, 'utf8')); } catch (e) { return; }
      try { fs.unlinkSync(RUN_IN); } catch (e) {}
      const steps = [];
      try {
        const r = await flow.runFlow({ ...cfg, onStep: (m) => { steps.push(m); log('step', m); } });
        try { fs.writeFileSync(RUN_OUT, JSON.stringify({ ok: true, ...r, steps }), 'utf8'); } catch (e) {}
      } catch (err) {
        try { fs.writeFileSync(RUN_OUT, JSON.stringify({ ok: false, error: err.message, steps }), 'utf8'); } catch (e) {}
      }
    }, 500);

    // 开发用：文件驱动的页面求值通道
    // 把 JS 写进 /tmp/dy_bridge/eval.js，主进程在 webview 里执行，结果写 eval.out
    const EVAL_IN = path.join(BRIDGE_DIR, 'eval.js');
    const EVAL_OUT = path.join(BRIDGE_DIR, 'eval.out');
    setInterval(async () => {
      if (!fs.existsSync(EVAL_IN)) return;
      let code = '';
      try { code = fs.readFileSync(EVAL_IN, 'utf8'); } catch (e) { return; }
      try { fs.unlinkSync(EVAL_IN); } catch (e) {}
      let out = '';
      try {
        const wc = webContents.getAllWebContents().find(w => w.getType() === 'webview' && /doubao\.com/.test(w.getURL()));
        if (!wc) throw new Error('没找到豆包 webview');
        const r = await wc.executeJavaScript(code, true);
        out = JSON.stringify({ ok: true, result: r === undefined ? null : r });
      } catch (e) {
        out = JSON.stringify({ ok: false, error: e.message });
      }
      try { fs.writeFileSync(EVAL_OUT, out, 'utf8'); } catch (e) {}
    }, 400);

    win = new BrowserWindow({
      width: 440,
      height: 900,
      minWidth: 380,
      minHeight: 600,
      title: '豆包直连 PS',
      backgroundColor: '#141519',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.on('did-fail-load', (_e, code, desc) => log('renderer fail', code, desc));
    win.webContents.on('console-message', (e) => {
      const m = (e && e.message) || '';
      if (m) log('console:', m.slice(0, 300));
    });

    win.setAlwaysOnTop(true, 'floating');
    win.center();
    win.show();
    win.focus();

    win.loadFile(path.join(__dirname, 'ui/index.html'));

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  }).catch(e => log('STARTUP FAIL', e && e.stack ? e.stack : String(e)));

  app.on('window-all-closed', () => app.quit());

  // 点 Dock 图标把窗口叫回来
  app.on('activate', () => { if (win) { win.show(); win.focus(); } });
}
