const { app, BrowserWindow, ipcMain, shell, session, webContents, Tray, Menu, nativeImage, powerSaveBlocker } = require('electron');

// 这台机器上 Electron 起不了自己的沙箱（sandbox initialization failed: Operation not permitted），
// 放在这里程序化关掉，双击启动就不用带任何参数
app.commandLine.appendSwitch('no-sandbox');
app.disableHardwareAcceleration();

// 窗口 hide() 之后 Chromium 会把窗口标记为「被遮挡」，把渲染进程降到后台优先级：
// 定时器被拉长到秒级甚至分钟级、rAF 直接停，豆包那种流式出图就跟着卡住。
// 现象很典型 —— 后台藏着跑要等很久，一旦把窗口点开，图立刻刷出来。
// 这四个开关是让「看不见的窗口」照常按前台优先级跑。
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'IntensiveWakeUpThrottling');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const bridge = require('./ps/bridge');
const flow = require('./automation');
const server = require('./server');

const BRIDGE_DIR = bridge.BRIDGE_DIR;
let win = null;
let tray = null;
let readyAt = 0;

// 只允许一个实例：面板点「启动」可能重复拉起，两份同时跑会抢同一个端口和登录态
if (!app.requestSingleInstanceLock()) {
  // 已经有实例在跑，交给它去响应（它会被 second-instance 唤起）
  process.exit(0);
}
app.on('second-instance', () => { showMain(); });

// 默认静默：不弹窗、不抢焦点，只留 Dock + 菜单栏图标。
// app.isPackaged 在这种「Electron 底座 + Resources/app」的手工打包结构里并不为真，
// 所以不用它判断，改成「除非显式带 --show，一律静默」
const SILENT = !process.argv.includes('--show');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

function log(...args) {
  try { fs.appendFileSync('/tmp/dy-app.log', `[${new Date().toISOString()}] ${args.join(' ')}\n`); } catch (e) {}
}

function showMain() {
  if (!win) return false;
  // 窗口本身是 alwaysOnTop 的，即使不抢焦点也会浮在最上面，
  // 所以不为了焦点去 app.dock.show() —— 那会把 Dock 图标又亮出来
  try { win.show(); } catch (_) {}
  try { win.focus(); } catch (_) {}
  try { app.focus({ steal: true }); } catch (_) {}
  try { return win.isVisible(); } catch (_) { return false; }
}

function makeTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'assets/trayTemplate.png'));
    // 灰度图 + 纯黑 RGB + alpha，交给系统按深浅色自动反白
    icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip('AI 直联 · 后台运行中');
    tray.on('click', () => showMain());
    log('tray ok', 'icon=' + (icon.isEmpty() ? 'EMPTY' : 'valid'), 'size=' + JSON.stringify(icon.getSize()));
    setTimeout(() => {
      try { log('tray bounds', JSON.stringify(tray.getBounds())); }
      catch (e) { log('tray bounds fail', e.message); }
    }, 1500);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开窗口', click: () => showMain() },
      { label: '收起到后台', click: () => { try { win.hide(); } catch (_) {} } },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
    ]));
  } catch (e) { log('tray fail', e.message); }
}

app.setName('AI 直联');
app.isQuitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });

  app.whenReady().then(async () => {
    bridge.ensureDir();

    log('boot', 'isPackaged=' + app.isPackaged, 'SILENT=' + SILENT, 'exec=' + process.execPath);

    // 注册为登录项：开机就静默起来，PS 打开时它已经在
    // 用 execPath 是否在 .app 包里判断，不依赖 isPackaged
    if (process.execPath.indexOf('.app/Contents/MacOS/') >= 0) {
      try {
        app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true });
        log('login item =', JSON.stringify(app.getLoginItemSettings()));
      } catch (e) { log('login item fail', e.message); }
    }

    // 给 PS 面板用的本地接口（127.0.0.1:17860）
    readyAt = Date.now();

    // macOS 的 App Nap：窗口不可见 + 没音频 → 系统判定这个 app 在「闲着」，
    // 把定时器精度和 CPU 时间片一起往下压。豆包出图是流式渲染 + 一路网络回调，
    // 被 Nap 压住就慢好几倍；一开窗口 Nap 立刻解除，积压的数据瞬间补完，
    // 所以看起来是「打开马上就加载出来」。这颗 blocker 就是让系统别对后台进程下手。
    // 注意只拦 suspension，不拦 display sleep —— 别影响用户息屏。
    try {
      const id = powerSaveBlocker.start('prevent-app-suspension');
      log('powerSaveBlocker started id=' + id + ' active=' + powerSaveBlocker.isStarted(id));
    } catch (e) {
      log('powerSaveBlocker fail', e.message);
    }

    server.start({
      showWindow: () => showMain(),
      hideWindow: () => { try { if (win) win.hide(); } catch (_) {} return true; },
      quitApp: () => { app.isQuitting = true; app.quit(); },
    });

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
        const r = await bridge.placeResult(payload.path, payload.rect, payload.sel, payload.maskMode);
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
      title: 'AI 直联',
      backgroundColor: '#141519',
      // 关键：不写 show:false 的话窗口在创建时就自己弹出来，
      // 后面「静默就不 show」的逻辑根本没机会生效
      show: false,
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

    // webview 里的豆包页面是独立的 webContents，父窗口的 webPreferences 管不到它，
    // 必须单独关掉它自己的后台节流，否则窗口一藏，豆包那边就掉到后台优先级
    win.webContents.on('did-attach-webview', (_e, guest) => {
      try {
        guest.setBackgroundThrottling(false);
        log('webview attached, throttling off', guest.getURL().slice(0, 40));
      } catch (err) {
        log('webview throttling fail', err.message);
      }
      // 豆包在页面被判定 hidden 时会主动降频，顺手把 visibility 状态也顶住
      guest.on('did-finish-load', () => {
        try { guest.setBackgroundThrottling(false); } catch (_) {}
      });
    });

    win.webContents.on('console-message', (e) => {
      const m = (e && e.message) || '';
      if (m) log('console:', m.slice(0, 300));
    });

    win.setAlwaysOnTop(true, 'floating');
    win.center();

    // 关窗口只是收起来，不退出：后台要一直替 PS 干活
    // Dock 图标留着 —— 用户习惯从 Dock 点回来，藏掉反而找不着
    win.on('close', (e) => {
      if (!app.isQuitting) {
        e.preventDefault();
        win.hide();
      }
    });


    // 静默 = 不弹窗口 + 不进 Dock，只留菜单栏一个图标。
    // Dock 里那一格对「后台常驻」这种工具是纯噪音，用户明确要求藏掉。
    if (SILENT) {
      // 不碰 app.dock：Info.plist 的 LSUIElement=true 已经让 app 不进 Dock。
      // 一旦调用 dock.show()/dock.hide()，NSStatusBar 会重新排布，
      // 刚建好的菜单栏图标就被挪到屏幕外（getBounds 返回负 x，实测）。
      log('silent: dock handled by LSUIElement');
      makeTray();
    } else {
      win.show();
      win.focus();
    }

    win.loadFile(path.join(__dirname, 'ui/index.html'));

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  }).catch(e => log('STARTUP FAIL', e && e.stack ? e.stack : String(e)));

  // 常驻后台：窗口全关也不退出
  app.on('window-all-closed', () => {});

  app.on('before-quit', () => { app.isQuitting = true; });

  // 点 Dock 图标把窗口叫回来
  // 点 Dock 图标把窗口叫回来。
  // 但用 `open` 拉起 app 时系统也会发一次 activate —— 那一次必须忽略，
  // 否则「静默启动」就变成了「启动就弹窗」。
  app.on('activate', () => {
    if (Date.now() - readyAt < 4000) return;
    showMain();
  });
}
