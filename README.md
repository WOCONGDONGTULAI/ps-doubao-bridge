# 豆包直连 PS

一个独立的 Electron 窗口，把豆包网页和自己写的 Photoshop 桥接拼在一起：**PS 里框住一块 → 说一句话 → 出图自动贴回原位并加图层蒙版**。

不需要 API Key，不花钱，也不用管豆包装的是哪个版本。

## 为什么是独立窗口，而不是 PS 插件

PS 的两种插件容器都卡死在这件事上：

| 容器 | 卡在哪 |
|---|---|
| UXP（增效工具） | `<webview>` 完全隔离，只开放 `postMessage`，**读不到页面 DOM**，抓不到豆包出的图 |
| CEP（窗口 > 扩展旧版） | 内核停在 Chromium 99，跑不动 2026 年的豆包前端；且本机需 Rosetta |

所以这里把容器踢开：自己开一个 BrowserWindow 加载 `www.doubao.com`，窗口归我们所有，`executeJavaScript` 想读什么读什么；PS 那一侧走 AppleScript/`open -a` 让 PS 自己跑 ExtendScript，结果用文件回传。

## 链路

```
[PS 画布]
   ① 读矩形选区 → 摊成正方形 → 导出透明 PNG
                    ↓
[Electron 窗口]
   ② 图片塞进豆包附件栏 + 填提示词 + 发送
   ③ 轮询等出图 → 拿到图片
                    ↓
[PS 画布]
   ④ 新图层贴回 → 缩放到原方块并对齐（误差 0）
   ⑤ 加图层蒙版（默认「只保留选区内」）
```

⑤ 就是这一步：正方形补边出来的上下两条 padding 会被蒙版裁掉，所以最终只改了你框选的那一块，周围像素原样保留。

## PS 侧接口

`ps/core.jsx` 由 `ps/bridge.js` 通过 `open -a <PS.app> <wrap.jsx>` 调用，结果写入 `/tmp/dy_bridge/<taskId>.json`。

| 函数 | 作用 |
|---|---|
| `dayuExport(taskId, outDir)` | 取选区 → 摊方 → 导出 PNG，返回 `sel / square / doc / hasSel` |
| `dayuPlace(taskId, outDir, img, square, sel, maskMode)` | 贴回图层并对齐，然后加蒙版 |
| `dayuMaskStep(doc, mode, sel)` | `none` / `reveal` / `clip` |
| `dayuAddMask(revealAll)` | ActionManager 建蒙版 |
| `dayuPing(taskId, outDir)` | 自检，返回 PS 版本与文档数 |

`maskMode`：
- `clip` —— 显示选区（默认）。用原选区建蒙版，只保留框住那块
- `reveal` —— 显示全部。整层可见，蒙版留给你自己用画笔修
- `none` —— 不加

## 踩过的坑

**1. AppleScript `do javascript` 在 PS 26.2 被拦**
报 `-10004 权限违例`，`do javascript` / `do javascript file` / `with arguments` 三种形式全拒。改走 `open -a <PS.app> <script.jsx>`，PS 当脚本执行，结果用文件回传，不需要任何额外授权。

**2. 建蒙版的 ActionManager key 不能写 `null`**
```js
// ✗ 报「命令"建立:"当前不可用」
d.putReference(charIDToTypeID('null'), r)

// ✓
d.putClass(charIDToTypeID('Nw  '), charIDToTypeID('Chnl'))
d.putReference(charIDToTypeID('At  '), r)   // At 后面有两个空格
```
`Usng` 用 `UsrM/RvlS` 是显示选区，`UsrM/RvlA` 是显示全部。

**3. 桥接的文件名必须两边一致**
PS 端按 `args[0]` 写 `<taskId>.json`，中间层若自己另生成一个 taskId 去轮询，就永远等不到文件，表现为「Photoshop 超时未响应」。现在统一用调用方传进来的 taskId。

**4. Electron 版本**
macOS 12 最高只能跑 Electron 43。Electron 44 起要求 macOS 13+。

**5. 沙箱里跑 Electron**
需要 `--no-sandbox --disable-gpu`，并且要 `env -u ELECTRON_RUN_AS_NODE`，否则会被当成 node 跑。

**6. `File.path` 已移除**
Electron 32+ 拿不到 `File.path`，preload 里改用 `webUtils.getPathForFile(file)`。

## 页面自动化（automation.js）

豆包页面里用到的句柄，都是实测抓出来的：

| 用途 | 选择器 |
|---|---|
| 输入区 | `[data-testid="chat_input"]` |
| 编辑器 | `div.tiptap.ProseMirror` |
| 上传按钮 / 文件口 | `[data-testid="upload_file_button"]` / `input[type=file]`（隐藏，accept 含 png/jpeg/webp） |
| 发送按钮 | `[data-testid="chat_input_send_button"]` |
| 结果图 | `img[src*="rc_gen_image"]`，宽度 ≥ 256 |

流程：

1. `bridge.exportSelection()` 取选区 PNG（base64）
2. 页面内 `atob` → `Uint8Array` → `File` → `DataTransfer` → 塞给 `input.files`，派发 `change`
3. 等输入区出现 `img[src^="blob:"]` 预览，确认附件挂上了
4. 编辑器聚焦 + 全选尾部 + `execCommand('insertText')` 写入描述
5. 点发送
6. 轮询新出现的 `rc_gen_image`，连续两次稳定且「正在生成」消失 → 取 URL
7. **下载必须走窗口自己的会话**：`session.fromPartition('persist:doubao').fetch(url, {headers:{Referer:'https://www.doubao.com/'}})`
8. `bridge.placeResult()` 贴回 + 加蒙版

### 这一步踩到的坑

**页面内 `fetch` 取不到图** —— CDN 是另一个域，CORS 直接 `Failed to fetch`；用 curl 裸请求是 403（缺 cookie 和 referer）。只有 `session.fetch` 三者齐备才下得来。也试过 `crossOrigin=anonymous` + canvas，同样过不去。

**发送后会换 URL** —— `/chat/` 变成 `/chat/<id>`，页面里挂的 `window.__xxx` 状态会被清掉，所以流程里不能跨步骤依赖页面全局变量，每步都重新查 DOM。

**提示词必须用 `execCommand`** —— 直接改 `innerText` 不会进 ProseMirror 的文档模型，发送出去是空的。

## 当前进度

- ✅ 选区导出（摊方）
- ✅ 贴回对齐，误差 0
- ✅ 导入后加图层蒙版，像素级验证
- ✅ 上传 → 填词 → 发送 → 等图 → 下载 → 贴回，全链路实测通过（200×150 选区换成木质纹理，边界严格落在原选区）
- ⏳ 一次只跑一张，多图/局部重绘（框选交互）未做

## 启动

```bash
npm install
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron .
```
