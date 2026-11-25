const { app, BrowserWindow, ipcMain, shell, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const bridge = require('./ps/bridge');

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
}
