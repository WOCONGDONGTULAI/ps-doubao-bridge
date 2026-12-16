# AI 直联

面板直接停在 PS 的「增效工具」里，跟飞鱼图灵那些并排：**PS 里框住一块 → 说一句话 → 出图自动贴回原位并加图层蒙版**。

不需要 API Key，不花钱，也不用管豆包装的是哪个版本。

没框选时还能选 **全图分块（高 / 中 / 低三档）**：按画布像素把整幅图切成多块，逐块发给豆包改，再拼成整图贴回（见下面「全图分块」）。

贴回前默认开 **自动对位**：拿回图和原图做配准，自动缩放/平移把主体对回原图位置（见下面「自动对位」）。

## 两个部件

| 部件 | 在哪 | 干什么 |
|---|---|---|
| **UXP 面板**（`uxp/`） | PS 增效工具里 | 就四样东西：状态条（启动 / 豆包 / 自检）、描述词输入、贴回方式、执行按钮 + 进度 |
| **后台 App**（`.`） | 独立进程，可收到后台 | 真正干活：读 PS 选区、操作豆包网页、取图、贴回加蒙版 |

面板不碰豆包，后台不碰 UI，两边靠 `127.0.0.1:17860` 上的几个 HTTP 接口说话：

```
GET  /ping     还活着吗 / 豆包页面就绪没 / 忙不忙
POST /run      {prompt, maskMode, uploadScope} → 起一单，立刻返回 taskId
POST /cancel   取消当前这一单：立刻复位状态，流程在下一个检查点收手
GET  /state    当前步骤（含 updatedAt）、是否完成、结果（bounds / mask / 选区图路径）
GET  /img      把桥目录里的 PNG 转成 data URI（旧版缩略图接口，面板现已不用）
POST /show     把后台窗口亮出来（同时恢复 Dock 图标）
POST /quit     优雅退出：走 app.quit() 让 Chromium 把 cookie 落盘，别直接 kill
```

## 为什么面板只做 UI，不直接嵌豆包网页

UXP 的 `<webview>` 是**完全隔离**的：没有 `executeScript`，也没有 preload，只能 `postMessage` 跟页面说话。豆包页面不是我们的，它不会响应我们的消息 —— 上传选区、点发送、抓生成图，一样都做不了。

所以豆包只能待在能执行 JS 的容器里（Electron），面板就当遥控器。这样面板里干净、能 dock、不挡画布，豆包缩到后台继续跑。

另一条被否掉的路是 CEP（窗口 > 扩展旧版）：内核停在 Chromium 99，跑不动现在的豆包前端，而且本机得用 Rosetta 起 PS。


## 链路

```
[PS 画布]
   ① 看有没有矩形选框：框了就只导框住那块，没框就导整幅（长边缩到 2048）
                    ↓
[Electron 窗口]
   ② 图片塞进豆包附件栏 + 填提示词 + 发送
   ③ 轮询等出图 → 拿到图片
                    ↓
[PS 画布]
   ④ 新图层贴回 → 缩放到原方块并对齐（误差 0）
   ⑤ 加图层蒙版（只改框内时默认「显示全部」，改整幅时默认「只保留选区内」）
```

范围是**自动**的：你在 PS 里用矩形选框框住一块，豆包就只收到那一块，改完也只贴在那一块；什么都没框，就是把整幅画面交给它改。

只改框内时，回来的图层本身严格等于框住那块，蒙版默认「显示全部」—— 边缘要收一点、要羽化，直接用画笔在蒙版上涂就行。

改整幅时，豆包改的是整张画面，回来先按画布尺寸铺满对齐，再用蒙版把范围锁死在你框的那一块 —— 你看到的只有框内变了，其他像素一个都没动。

## 全图分块（没框选区时，高 / 中 / 低三档）

整幅图只有一张发给豆包时，长边被压到 2048，豆包回来的图实测约 1280×1920 —— 大画布贴回要放大好几倍，糊，而且构图会被重画。分块解决的就是这个：**每块单独发、单独回，每块都能用足豆包的分辨率，最后拼回一张和画布同像素的整图。**

面板上「全图分块（没框选时）」选一档：

| 档位 | 每块长边上限 | 3648×5472 的块数 | 预计耗时 | 效果 |
|---|---|---|---|---|
| 关 | — | 1（整幅单张） | 约 20～30 秒（实测） | 原来的行为 |
| 高 | 1024px | 4×6 = 24 块 | 约 12～15 分钟（最慢） | 最清晰 |
| 中 | 1536px | 3×4 = 12 块 | 约 6～8 分钟（推荐） | 清晰 |
| 低 | 2048px | 2×3 = 6 块 | 约 3～4 分钟（最快） | 比整幅单张好一截 |

**规则**

- 只有在 **没框选区** 且档位不是「关闭」时才走分块。**框了选区就是选区优先**，仍然只改框内（面板结果里会注明「有选区，按框内改，全图分块没生效」）。
- 切图在 PS 侧做（`dayuExportTiles`）：每块尽量切成正方形（豆包出图比例固定几种，方形最稳），块与块之间留 96px 重叠。
- 每块发给豆包时自动补一句上下文：「这是整幅图的第 i/N 块（第 r 行第 c 列），只修改并输出这一块，保持构图、光影、色调与相邻区域一致，不要重新构图/加边框/加文字」+ 你的描述。
- **一整张图开一次新对话**（不是每块都开）：开跑前先点豆包页面的「新对话」（找不到按钮就把页面切回 `https://www.doubao.com/chat/` 重载兜底），确认页面上没有旧生成图和旧附件后，再把这张图的全部块按顺序在同一个对话里连着发完 —— 块与块之间保留上下文、前后衔接。断点续跑沿用上次那段对话，不再另开。
- **带参考图时不走分块**：自动退回整幅单张（结果里注明「带了参考图，按整幅单张改（全图分块没生效）」）。实测分块 + 参考图：豆包按参考图的 2:3 画幅出图（切片是 1888×1888 方形，回来却是 1280×1920），还把参考图里的人重画进每一块，拼出来完全对不上。
- **回图比例守卫**：任一块回来的比例和切片差超过 8% 就直接停住报错（说明是画幅被带跑、拼回去会裁掉大半），不会悄悄拼出一张错的。
- 回图拼合在后台隐藏窗口的 canvas 里做（`stitch.js` + `ui/stitch.html`）：按原坐标等比铺满每块矩形，重叠区在左/上侧做线性羽化，后画的块淡入盖上去。
- 拼好的整图用 `dayuPlace` 一次性贴回，`rect = 画布全幅`，生成一层「豆包AI_xxx」；蒙版只有 `none` / `reveal` 两种（分块铺满全图，默认「显示全部」）。
- 进度显示「第 3/12 块 · 等豆包出图 45s」；取消在块与块之间生效。
- **断点续跑**：每跑完一块把进度写进 `/tmp/dy_bridge/tile_job.json`。同档位 + 同描述 + 同画布尺寸再点「重试」时，跳过已完成的块接着跑（沿用上次那段对话）。**续跑前别改画布内容。**
- 「回传」：所有块都跑完但贴回失败 → 直接把拼好的整图再贴一次；还没跑完 → 明确提示还差几块，让点「重试」接着跑。
- 硬超时按档位放宽（高 110 分钟 / 中 65 分钟 / 低 35 分钟），不再被 8 分钟的默认上限掐死。

**已知风险**

- 豆包是「重新画一遍」不是局部重绘：相邻块交界处的内容/色调可能对不上，重叠 + 羽化只能缓解，不能保证完全无痕。块越大（低档）接缝越少，块越小（高档）越清晰。
- 同一张图的所有块共用一个对话，上下文会越滚越长；如果实测出现串味或变慢，再考虑改成每几块开一次新对话。

## 自动对位（贴回前对齐原图主体位置）

豆包是**整幅重新画一遍**，不是局部重绘：人物/主体常被放大几个点、整体挪位几十上百像素（实测 3648×5472 一张：放大 ~4.5%、右移 ~95px、上移 ~152px）。直接贴回就和原图对不齐 —— 图层 100% 时还能看，一但和底图叠在一起就是重影；开「显示全部」蒙版时尤其明显。

面板上「自动对位」默认 **开**，贴回前自动做一次配准：

1. 拿 PS 导出的原图（`sel_*.png`）和豆包回图，都转成 96px 长边的低分辨率**边缘图**（Sobel 梯度幅值）—— 不看颜色，所以换背景/改色调不影响配准。
2. 在「缩放 0.82～1.10、平移 ±8%」范围里搜归一化互相关（NCC）最高的 `(s, dx, dy)`，粗搜（缩放步长 0.02、平移步长 1.5 格）后再细搜（0.004 / 0.25 格）。
3. 只认「明显比不动更好」的结果：`NCC ≥ 0.32` 且比不动（identity）高 `0.03` 以上，且变换在安全范围内（缩放差 ≤ 22%、平移 ≤ 画布 12%）；否则**原样贴回**，不乱动（相似度太低会在面板提示「自动对位没生效」）。
4. 要让回图对齐原图，变换公式（画布坐标）：`out(x,y) = res( c + ((x,y) - (dx,dy) - c) / s )`，`c` 为画面中心；即 `s<1` 是回图偏大、要缩小，`dx/dy` 是要把回图内容平移多少像素（负 = 左/上）。
5. 用 `stitch.js` 的隐藏 canvas 烘成一张和画布同像素的 PNG（`aligned_*.png`），盖不满的边角用最外一圈像素拉伸补满（换背景这类任务不会有透明缝），再交给 `dayuPlace` 贴回 —— 贴回那步等于 1:1 铺满，不再缩放。

- 实测（20MP 画布）：配准约 140ms、烘焙约 0.5s；输出 `s=0.94, dx=-85.5, dy=142.5`，边缘相关从 0.27 提到 0.51。
- 面板结果会写明「已自动对位：回图缩小 6%、平移 x -86px / y 143px」；关了开关就原样贴回。
- 「回传」会直接用上一单对好位的那张（`shot.alignFile`），不再漂一次。
- 局限：只能修**整体缩放 + 平移**；如果豆包把人换了姿势/比例变形，局部还是对不齐，只能再靠下面的校准行推一推。分块模式不做自动对位（每块本来就按格子摆）。
- 「只换背景、人物一点不能变」这类需求，自动对位只能把回图的人物对齐到原图位置；人物本身仍被豆包重画过，细节会变。要求像素级不变只能走 PS 选区/蒙版合成，不在本工具范围内。

## PS 侧接口

`ps/core.jsx` 由 `ps/bridge.js` 通过 `open -a <PS.app> <wrap.jsx>` 调用，结果写入 `/tmp/dy_bridge/<taskId>.json`。

| 函数 | 作用 |
|---|---|
| `dayuExport(taskId, outDir, scope)` | `scope=auto`（默认）有选区只导框住那块、没选区导整幅 / `doc` 强制整幅 / `sel` 想只导选区；长边超 2048 缩小、框太小（长边 < 1024）放大到 1024。返回 `sel / rect / scope / doc / hasSel` |
| `dayuProbe(taskId, outDir)` | 轻量探测：返回 `doc / hasSel / sel`，不导图（全图分块前先问有没有选区） |
| `dayuExportTiles(taskId, outDir, tileLong, overlap)` | 全图分块切图：按画布像素切正方形网格，每块一张 PNG，返回 `doc / cols / rows / tilePx / overlap / tiles[{i,col,row,x,y,w,h,png}]`；有有效选区时只返回 `hasSel:1` 不切图 |
| `dayuPlace(taskId, outDir, img, rect, sel, maskMode)` | 按 `rect` 缩放对齐贴回，然后加蒙版 |
| `dayuMaskStep(doc, mode, sel)` | `none` / `reveal` / `clip` |
| `dayuAddMask(revealAll)` | ActionManager 建蒙版 |
| `dayuPing(taskId, outDir)` | 自检，返回 PS 版本与文档数 |

`maskMode`：
- `clip` —— 显示选区（改整幅时的默认）。用原选区建蒙版，只保留框住那块
- `reveal` —— 显示全部（只改框内时的默认）。整层可见，蒙版留给你自己用画笔修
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

**7. UXP 插件只在 PS 启动时扫一次**
装进 `External/` 之后不重启 PS，增效工具里永远看不到。改代码也一样，改完得重启 PS（或每次用 UXP Developer Tool 重载）。

**8. 插件目录名要和 manifest 的 id 对齐**
目录是 `<id>_<version>`。同一个 id 放两份会互相顶掉，升级前先把旧目录挪走。

**9. `shell.openPath` 打开 .app 必须靠 `""`（最大的坑）**
写 `"extensions": [".app"]` 一定失败，报：

```
Extension "" is not accepted for the path /Users/.../AIDirect.app
```

因为 `.app` 在系统眼里是**目录**，目录没有扩展名，UXP 算出来的 ext 就是空串。必须在数组里加空字符串：

```json
"launchProcess": { "schemes": ["https"], "extensions": [".app", ""] }
```

Adobe 官方文档原话：「Add an empty string `""` when the plugin needs to open folders」。这个坑踩了很久，报错信息里那个 `Extension ""` 就是全部线索。

**10. `openPath` 有第二个参数，别浪费**
`shell.openPath(path, developerText)` —— 第二个参数会显示在 PS 的授权弹窗里。不给的话用户只看到一个裸路径和「允许/阻止」，多半会点阻止。给了就能写清楚为什么。

另外返回值也反直觉：**成功是 `resolve('')`，失败是 `resolve(错误字符串)`**，不是只有 reject。两种都得判。

**11. `openExternal('file://...')` 打不开 .app**
只会弹一个授权框，允许之后系统打开一个 Finder 窗口 —— app 根本没启动。Adobe 官方也确认 `file` scheme 这条路不通。想启动 app 只有 `openPath`。

**12. 改完 manifest 必须 unload + load**
reload 插件不够，改动的权限声明不会生效，表现为「代码改了但行为没变」。最省事的做法就是重启 PS。

**13. 别把不存在的候选路径也丢给 `openPath`**
候选列表里放了个备用路径 `/Applications/AIDirect.app`（App 其实在 `~/Applications`）。旧代码不打筛就挨个试，结果把系统的「找不到文件」混进了错误汇总里，看起来像 App 装坏了。现在先用 `localFileSystem.getEntryWithUrl` 筛一遍，只试真实存在的路径；全都不存在就直说该把 App 放哪儿。

**14. `BrowserWindow` 不写 `show: false` 就是「启动即弹窗」**
窗口在创建那一刻就自己显示，后面 `if (!SILENT) win.show()` 那套判断根本没机会生效。表现是「静默模式做了，但每次都弹」。必须构造时就 `show: false`，要显示时再调 `win.show()`。

**15. 用 `open` 拉起 app 会触发一次 `activate`**
`app.on('activate')` 本来是给「点 Dock 图标把窗口叫回来」用的，但 `open` 启动 app 时系统也会发一次 `activate`，于是窗口又被叫出来了 —— 静默启动失败的第二层原因。
处理：记下 `readyAt`，激活发生在启动后 4 秒内的直接忽略。Dock 点击是之后才发生的，不受影响。

**16. 想彻底不进 Dock，要改 Info.plist**
`app.dock.hide()` 只是运行时藏起来，启动瞬间可能还会闪一下。写 `LSUIElement = true` 才是从系统层面就不注册 Dock 图标，`lsappinfo` 里能看到 `type="UIElement"`。
副作用：菜单栏图标成了唯一入口，所以那个图标必须**够粗够明显**。第一版画的是 1.5px 细环，缩到 22pt 几乎看不见，等于把自己锁在门外；改成外径 15 / 内径 9 的环形 + 中心点，才看得清。

**17. 连焦点都别抢：`open -g`**
`open` 默认会把 app 激活到前台，菜单栏会跳成「AI 直联」。`open -g`（background）只启动不激活，菜单栏不动，用户正在看的窗口也不被打断。

**18. `.command` 脚本想当兜底，结果是死路**
试过让面板去 `open` 一个 `StartAIDirect.command`（里面就一句 `open AIDirect.app`），想让终端代劳。实际会撞上两种拒绝：未签名的 `.command` 被 Gatekeeper 拦，或者沙箱里的进程被禁止「在终端中打开文稿」。而且它会弹一个终端窗口。已删 —— 而且就算它能跑，也救不了「PS 拉不起外部 App」这个根本问题，最后还是回到 launchd 监听（见上文「随 PS 启动」）。

**19. 菜单栏图标怎么都不出现？先看 Bartender**
新加的 status item 在菜单栏里找不到，`tray.getBounds()` 返回 `x=-3262`（在屏幕外）。换图标、换尺寸、去掉 `setTemplateImage`、改 `dock.show/hide` 的顺序，全都没用。
真正原因是装了 **Bartender 4**：它把没有被点名的第三方图标一律塞进 `special.AllOtherItems` 藏起来。它自己的配置就写着：
```
Hide = [..., "special.AllOtherItems"]
Show = ["com.mowglii.ItsycalApp-ItsycalStatusItem", ...]
```
处理：往 `~/Library/Preferences/com.surteesstudios.Bartender.plist` 的 `ProfileSettings:activeProfile:Show` 里加一条 `<bundleID>-Item-0`（这里是 `com.wocongdongtulai.aidirect-Item-0`），然后 **退出 Bartender → 改 plist → `killall cfprefsd` → 重新打开 Bartender**。顺序不能反，Bartender 退出时会把内存里的配置写回去覆盖改动。
教训：菜单栏图标消失先 `pgrep -fl Bartender`，别在 Electron 那边瞎调。

**20. 菜单栏图标要给 22pt 和 @2x 两个文件**
只放一张 44×44 的 png，macOS 会当成 44pt 去排版，比菜单栏本身还高。正确做法是 `trayTemplate.png`（22×22）配 `trayTemplate@2x.png`（44×44），文件名以 `Template` 结尾 + `setTemplateImage(true)`，系统会按深浅色自动反白，只用一份灰度图就够。

**21. App 图标别把 200px 的 logo 直接塞进 icns**
`assets/make-icons.py` 干两件事：① 彩色 logo 缩到 1024 画布的 824×824 圆角底上（Big Sur 图标网格），logo 占内容区 78%；② 灰度版按「越黑越不透明」映射成纯黑 + alpha 的模板图给菜单栏用。
换完图标要重新 `codesign --force --deep --sign -` 并 `lsregister -f` 刷 LaunchServices 缓存，否则 Finder 里还是旧图。

**22. `curl /quit` 之后立刻再启动，会静默退出**
后台刚通过 `/quit` 退出，单例锁还没完全释放，这时 `open` 或直接跑二进制都是「进程闪一下就没了」——连 `boot` 日志都不写，看起来像启动失败。等 10～12 秒再 `open -g -n` 就正常。排查这类问题时别急着改代码。

**23. 面板的浮动/停靠/关闭按钮，插件管不了**
UXP 的 `entrypoints` 只有 `panel` 和 `command`，没有「设置面板以浮动形式出现」这类接口。面板标签拖出面板组就是浮动窗口，点 × 就是关闭，全是 Photoshop 自己的行为。插件能做的只是控制**面板内部**显示多少内容 —— 所以做了「收起 / 展开」，收起后只剩状态点、描述框和执行按钮，适合缩在画布角落。

**24. 窗口一藏，出图就变慢 —— macOS App Nap，不是网络问题**
后台窗口收起来之后，同一个流程要等很久；一开窗口，图「唰」地就出来了。一开始以为是 Chromium 的后台节流（`document.visibilityState`、rAF、定时器精度），逐个测下来全正常 —— 隐藏时 rAF 仍是 61 帧，`setTimeout` 漂移 51ms，页面根本没被冻结。真因在更外面一层：**macOS 的 App Nap**。窗口不可见 + 没音频 → 系统认为这个 app 在「闲着」，把整个进程的定时器精度和 CPU 时间片都往下压；豆包出图是流式渲染加一路网络回调，被压住就慢好几倍。开窗口时 Nap 立刻解除，积压的数据一次性补完，所以看着像「一打开就加载好了」。

修法是两颗药一起吃：

- `powerSaveBlocker.start('prevent-app-suspension')` —— 让系统别对这个后台进程施加 App Nap。只拦 suspension，不拦 display sleep，不影响息屏
- Chromium 这边也照旧按住：`disable-renderer-backgrounding`、`disable-background-timer-throttling`、`disable-backgrounding-occluded-windows`，外加对 webview 的 guest 单独 `setBackgroundThrottling(false)`

验证：隐藏状态下拿 `pmset -g assertions` 能看到本进程的 `NoIdleSleepAssertion`；同时在隐藏状态跑完整流程，24 秒出图贴回，和前台速度一致。

```bash
# 断言里应该出现自己的 Electron 进程
pmset -g assertions | grep -i electron
```

**25. Chrome 的开关要能被 Electron 真的传下去，得看渲染进程命令行**
`app.commandLine.appendSwitch(...)` 加完，别只看主进程的 `argv`。真正生效的证据在子进程命令行里：

```bash
pgrep -fl "Electron Helper (Renderer)" | head -1
# 能看到 --disable-background-timer-throttling 才算传到渲染进程
```

另外自定 `--xxx` 参数直接传给 Electron 二进制会报 `bad option: --xxx` 然后退出，临时调试开关别用命令行参数，改成硬编码一个常量更省事。

**26. 面板别抢键盘：跑完不能 focus 回描述框**
之前为了让「跑完能接着改一句话」，`setRunning(false)` 里 `prompt.focus()`。结果用户的真实操作是：出图后直接按 `B` / `V` / 空格切 PS 工具 —— 按键全进了面板，日志里清晰可见 `prompt focus` 紧跟 `input len=0`，写好的描述词被一格一格删光。

正确做法（v24）：

- 开跑、跑完都调用 `releaseFocus()`：先 `activeElement.blur()`，再 `app.bringToFront()` 把键盘交回 Photoshop 主窗口（只 blur 不够，面板窗口仍是 key window，PS 快捷键照样进不来）
- 面板里点在描述框以外的地方 → 主动 `blur()`，不会出现「没点输入框却在输入」
- 面板打开时清一次焦点，别带着输入态进来
- 描述词顺手存 `localStorage`（`doubaoPromptDraft`），被误触清空/重载面板都还在

判断面板到底加载了哪一版：打开面板后看 `grep '\[panel\]' /tmp/dy-app.log`，或者面板右下角 `vXX`。

**27. UXP 里的输入光标是深色的，深底上等于没有**
`<textarea>` 背景 `#141519`、文字浅色，看着没问题，但插入光标压根看不见 —— 用户边打边不确定自己写到哪了。`caret-color` 写了也未必生效（UXP 对它的支持不稳）。

能落地的办法是**换底**：`:focus` 时整块改成浅底深字（`#e9ecf1` / `#11141a`）。光标的颜色不管是硬编码黑还是跟随 `color`，浅底上都必然看得见；顺带一眼就知道「现在在输入」。再配一条标签提示「正在输入…（回车执行 · Shift+回车换行）」，输入态就完全不含糊了。别忘了 `::placeholder` 也要跟着改深，否则白字印白底。

**28. 取图不能信 DOM 里的 `img.src`**
豆包 CDN 的图带图片处理模板（`...png~tplv-a9rns2rl98-image-q75.image`）和查询串，页面里挂的那个 `src` 是**展示用变体**，不一定是原图。一单出 4 张候选时，直接取最后一张，拿到的常常是最小的缩略图 —— 实测 **339×384**，贴回 2843 宽的选区等于放大 **8.4 倍**，糊到不能用。现在做三件事：① 去掉 `~tplv-*` 后缀和 query，先试原图；② 候选按 `naturalWidth × naturalHeight` 从大到小逐个下载；③ 下完用 Electron 的 `nativeImage` 量一次真实尺寸，长边够到选区 90% 就收手，不够才继续试下一张。

**29. 贴回必须等比，否则人像会被压扁**
豆包出图的比例不保证等于框选比例（实测回来 1280×1920，要贴进 1801×1943）。老代码 `resize(W/cw*100, H/ch*100)` 是两个方向各算一个百分比 —— 那是非等比拉伸，横向被压 28%，观感上就是「又糊又变形」。现在统一乘 `max(W/cw, H/ch)` 铺满矩形、居中，再把框外的像素清掉（矩形选区 → 反选 → `selection.clear()`），「框外一个像素都不动」这条才继续成立。放大时临时把 `app.preferences.interpolation` 切成 `BICUBICSHARPER`，用完还原。

**30. 豆包出图有尺寸上限，框太大必然要放大**
实测出图长边在 **1280～1920** 之间（约 2MP）。框得比它大，贴回就一定是放大，细节必然偏软 —— 这不是 bug，是上游能力的上限。所以面板现在会把真实像素和放大倍数写出来（`豆包给的是 1280×1920，放大约 2.2× 贴回`）。**想让细节更清楚，就把框框小一点**：框 800×900 这种局部，回来是缩小的，反而锐。

**31. 「图到手了但没贴回去」必须有一条独立通道，不能只有「重试」**
贴回那一步失败的原因几乎都在 PS 侧：弹着对话框、脚本被系统拦、`open -a` 超时、用户等不及点了取消。这些时候**图其实已经在手里了**，但老版本只有「重试」——那是让豆包重画一遍，白等 2～3 分钟，而且画面还会变。现在多一个「回传」按钮：
- 图一落盘就写 `/tmp/dy_bridge/last_shot.json`（file / rect / sel / scope / needLong / maskMode / placed），**落盘**而不是只放内存 —— 卡死之后用户往往直接重启 App，记录必须活过重启
- 发送**之前**先写一条待回传记录（`file:null` + `beforeUrls`）。这样卡在「等豆包出图」时点回传，能拿着发送前的图列表去页面上把新出的那张捞回来 —— 这是「豆包早就画好了、代码没收到」的唯一救法
- `POST /rescue` 走和 `/run` 同一套 `launch()`：任务号、硬超时、取消都一致；但**不碰豆包输入框、不发消息**，所以不需要描述词
- 面板只有 `GET /state` 报 `rescue.has` 时才亮按钮；贴回成功后立刻收起（再点就是多贴一层）

**32. `/state` 不能读缓存，必须每次读磁盘**
`loadShot()` 带内存缓存，结果第一次测试时：磁盘上的 `last_shot.json` 已经删了，`/state` 还在报 `has:true, file:true` —— 按钮亮着、点下去贴不出来。`shotInfo()` 现在固定走 `loadShot(true)` 重新读盘。**只要状态的权威来源是文件，就别在状态查询路径上加缓存。**

**33. 「没对齐」多半不是坐标错，是画面被重新构图了**
日志里 `rect=2360,2174,543,601` → `placed bounds=2360,2174,2903,2775`，**边界一个像素不差**，用户还是说「没对齐」。原因是豆包做的是**重新画一遍**，不是局部重绘：外框能对上，但里面的人/物会被它重新构图，差几像素到十几像素很正常。这个靠改坐标修不好，只有两条路 —— 让它重画（2～3 分钟，还会再变一次），或者把那一层推一推。所以加了**校准行**：方向键粗档 8px / Shift 细档 1px，缩放 1% / 0.2%，点一下动一下，直接在画布上看着调。`dayuNudge` 只动当前选中层，缩放锚点设在图层中心（用户看的是这块内容，不是左上角）。

**34. 「有图才显示」的按钮，等于在最需要的时候消失**
回传按钮第一版是「`rescue.has` 为真才出现」，而且贴回成功后立刻收起（怕用户误按多贴一层）。结果用户第一反应是「没看到回传按钮」—— 因为他那一单**成功了**，而他想再贴一次正是因为贴完发现错位。现在按钮常驻：没图时变灰（`.rescue.dim`，点下去给一句提示），有图时是琥珀色。**救急型入口不要按「结果好坏」显示，按「有没有可用的东西」显示。**

**35. 校准走 `/nudge` 同步返回，不进任务队列**
`/run`、`/rescue` 都走 `launch()` 那套状态机（任务号、硬超时、取消）。校准不能走：它要「点一下就看到画布动」，而且会被「上一单还在跑」挡住。所以 `/nudge` 直接 `bridge.nudgeLayer()` 同步等 PS 返回（30 秒上限），`dx=dy=0 && scale=100` 直接 `skipped`，连 PS 都不启动。

**36. 收起态应该只有一个入口，但「救急」不能因此彻底失联**
面板收成窄条浮在画布角落时，「回传」和校准行还占一行，把「执行」挤掉将近一半宽度 —— 收起态本来就是为了不挡画布，结果自己先挤成一团。现在收起时这两块一律不显示（JS 内联 `display` + CSS 双保险），只留「写描述 → 执行」。
但这里有个真问题：收着的时候图卡在后台，用户连「有东西没贴回来」都看不见，根本想不起要去展开。
解法不是把按钮塞回去，而是**让「还原面板」这个钮自己报警**：收起态下只要后台还攥着一张没贴回的图（`/state` 的 `rescue.has` 为真），`#btnFold` 就变琥珀色（`.fold.alert`）。一格颜色既是提示又不占位置。
→ **折叠态的规矩：只留主流程；次要入口收起来，但要留一个「有事」的信号。**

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

- ✅ PS 增效工具里的原生面板（UXP），可停靠可浮动，标签名「AI 直联」
- ✅ 随 PS 启动：面板加载时后台没起就自动拉起，起不来时状态栏会出现蓝色「启动」按钮，点一下就行
- ✅ 启动全程静默：不弹窗、不抢焦点、**不进 Dock**（`LSUIElement`），只在菜单栏留一个环形图标；想看豆包界面点面板顶部「豆包」按钮，或点菜单栏图标
- ✅ 框了矩形选框就只把那一块发给豆包（自动判断），没框就是整幅
- ✅ 整幅模式下用蒙版锁定选区，框内变、框外一个像素都不动
- ✅ 贴回对齐，误差 0
- ✅ 导入后加图层蒙版，像素级验证
- ✅ 上传 → 填词 → 发送 → 等图 → 下载 → 贴回，全链路实测通过（200×150 选区换成木质纹理，边界严格落在原选区）
- ✅ 执行中按钮变「取消」，失败/取消后出现「重试」—— 卡住不用再重启
- ✅ 取图只认像素最大的那张，并去掉 CDN 模板拿原图（v28）
- ✅ 等比贴回 + 清掉框外像素，不再拉伸变形（v28）
- ✅ 面板写明「豆包给了多少像素 / 放大几倍」（v28）
- ✅ 「回传」按钮：图已经拿到但没贴进 PS 时，一步贴回去，不用让豆包重画（v29）
- ✅ 回传记录落盘，扛得住后台重启；发送前就记账，卡在等图也能捞（v29）
- ✅ 回传按钮常驻，没图时变灰而不是消失（v30）
- ✅ 校准行：贴回的图层能直接推（8px / Shift 1px）和缩放（1% / Shift 0.2%），实时看画布（v30）
- ✅ 收起态（浮动按钮）只留「描述 + 执行」，回传与校准行收起后才出来（v31）
- ✅ 收起态有图没贴回时，「还原面板」按钮变琥珀色提示（v31）
- ⏳ 一次只跑一张，多图/局部重绘（框选交互）未做
- ⏳ 豆包出图约 2MP：框得比它大就必然放大，只能靠框小一点规避

## App 为什么叫 AIDirect.app

`~/Applications/AIDirect.app` —— 目录名是纯英文，但 Finder 里显示的是「AI直联」（靠 `CFBundleDisplayName`）。

原因：UXP 的 `shell.openPath` 对含中文的路径不一定稳，面板要能从 PS 里把后台拉起来，路径就不能有非 ASCII 字符。启动失败时面板会把每一步的真实报错直接打在进度行上，不用猜。

真正让启动跑通的是 manifest 里 `extensions` 那个空字符串 —— 详见「踩过的坑」第 9 条。

同时加了单实例锁：面板连点时不会起出两个后台互相抢端口和登录态。

## 随 PS 启动：为什么用 LaunchAgent 而不是 openPath

实测结论（2026-11-25，PS 26.2 / macOS 12）：

**PS 的插件进程能把 `openPath` 请求发出去，系统会收下并返回成功，但目标 app 根本不会启动。**

冷启动实测：退出 PS 和后台 → 启动 PS → 面板被恢复、JS 正常执行（日志里 `doubao-ps-panel ... status as enabled`）→ openPath 返回空串（成功）→ 等 60 秒，后台进程始终为 0。同一时刻在终端里 `open` 同一个 app，2 秒就起来了。所以不是 App 本身的问题，是 PS 那边发的启动请求被系统静默丢弃。

manifest 权限、空扩展名、授权框这几关都过了，问题只在最后一跳。

**改用 launchd 监听：**

| 文件 | 作用 |
|---|---|
| `launcher/start-backend.sh` | 已在跑就直接退出（幂等），否则 `open` 拉起来 |
| `launcher/com.wocongdongtulai.aidirect.watch.plist` | `WatchPaths` 盯着 `~/Library/Logs/Adobe/Adobe Photoshop 2025` |

PS 每次启动都会在那个目录新建一个 `UXPLogs_<时间>.log`，目录内容一变 launchd 就触发脚本。于是「PS 启动 → 后台起来」成立，且不依赖 PS 的启动权限。

安装：

```bash
cp launcher/start-backend.sh "$HOME/Library/Application Support/AIDirect/start-backend.sh"
chmod +x "$HOME/Library/Application Support/AIDirect/start-backend.sh"
cp launcher/com.wocongdongtulai.aidirect.watch.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.wocongdongtulai.aidirect.watch.plist
```

最后那句 `bootstrap` 如果报 `5: Input/output error`，说明当前会话拿不到 launchd 服务域（本机沙箱就是这样）。plist 放进 `~/Library/LaunchAgents` 后，**下次登录/重启会由系统自己加载**，不需要再手动 bootstrap。

脚本里必须 `unset ELECTRON_RUN_AS_NODE`：从带这个变量的 shell 里执行时，Electron 会当成 node 跑，起来就退出（表现为「脚本跑了但没进程」）。

## 装法

### 用打好的包（推荐）

从 [Releases](https://github.com/WOCONGDONGTULAI/ps-doubao-bridge/releases) 下 `AIDirect-*-mac-arm64.zip`，解压后：

```bash
cd AIDirect-22
sh install.sh          # 或者双击 install.command
```

脚本会做完这五件事：装 App 到 `~/Applications`、去掉下载隔离标记、装随 PS 启动的 LaunchAgent、注册 UXP 面板、把后台上起来。装完**重启一次 Photoshop**，在 `增效工具 → AI 直联` 里点开面板。

第一次用要在面板顶部点「豆包」登录一次，之后不用再登。

### 从源码跑

1. **面板**：把 `uxp/` 整个拷到
   `~/Library/Application Support/Adobe/UXP/Plugins/External/doubao-ps-panel_1.0.0`
2. **后台**：`npm install`，然后
   ```bash
   env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron . --no-sandbox --disable-gpu
   ```
   （`env -u ELECTRON_RUN_AS_NODE` 不能省，否则 Electron 会把自己当 node 跑）
3. **重启 Photoshop** —— UXP 插件只在启动时扫一次，装完不重启是不会出现的
4. 打开「窗口 > 增效工具」（或插件面板停靠区），点「AI 直联」
5. 面板右上角圆点变绿就通了。**如果圆点是红的、状态写着「后台没启动」，点状态栏那颗蓝色「启动」按钮** —— 面板会自己把 `~/Applications/AIDirect.app` 拉起来，连上就自动停
6. 第一次用要在豆包窗口里登一次（点顶部「豆包」按钮），登录态存在 `persist:doubao` 分区，之后不用再登

## 打包

`build.sh` 一条命令出分发包，不需要 electron-builder / electron-packager：

```bash
sh build.sh 27        # 参数是版本号，跟 Release tag 对齐
```

产物在 `dist/`：

```
dist/AIDirect.app                     280MB   可直接双击
dist/AIDirect-27-mac-arm64.zip        128MB   带 install.sh 的完整分发包
```

做的事：拿 `node_modules/electron/dist/Electron.app` 当底座 → 换可执行名 `Electron` → `AIDirect`（活动监视器里显示的就是 `AIDirect`，不再是 `Electron`）→ 写 Info.plist（`CFBundleDisplayName=AI直联`、`LSUIElement=true` 从系统层面不进 Dock）→ 换图标 → 把代码放进 `Contents/Resources/app` → ad-hoc 重签 → `ditto` 压缩。

几个容易踩的点：

- **`cp -a` 而不是 `cp -R`**：`Frameworks/` 里全是符号链接，`cp -R` 会实体化，体积从 280MB 涨到 700MB+
- **`ditto -c -k --keepParent` 而不是 `zip -r`**：同理，`zip` 会破坏符号链接和签名
- **重签要 `--deep`**：改了 Info.plist 之后不重签，双击会被 Gatekeeper 直接拦
- **自签名 App 从网上下载仍会被拦**：install.sh 里 `xattr -dr com.apple.quarantine` 就是干这个的，用户手动解压后也要跑一次

## 用法

1. PS 里用**矩形选框**框住要改的地方（不框就是整幅画面）
2. 面板里写一句：`把这块换成老木头纹理，保留原来的光影`
3. 执行
4. 回来的时候已经是一张新图层贴在原位：框了选框就只有框内那块被换掉，没框就是整张图。面板底部会写明这次是「只改框内」还是「改整幅」

`Enter` 直接执行，`Shift+Enter` 换行。整个流程 20～40 秒，主要卡在豆包出图。

**框小一点更清楚**：豆包出图长边大约 1280～1920（约 2MP）。框住的区域比这个还大，贴回时就得放大，细节一定偏软。想要锐，就只框要改的那一小块。

### 卡住 / 失败怎么办

- **执行中**，那个蓝按钮会变成红色的「取消」。点了立刻收手，面板马上解锁，不用等流程自己反应
- **失败或取消之后**，旁边会多出按钮：
  - 「重试」——原样把上一单再发一次（描述、蒙版设置、参考图都沿用）
  - 「回传」——**豆包已经出图、只是没贴进 PS** 时用这个：直接把手里的那张贴回去，不再等 2～3 分钟，画面也不会变。它比「重试」快得多，优先点它

  「回传」是**常驻**的：没有图时变灰，有图时亮起。卡在「等豆包出图…」时先点「取消」，它会去页面上把新出的图捞回来（图其实早就画好了，只是没收到）

- **贴完之后发现内容错位**（豆包是重新画，不是局部重绘，图层外框能对上但画面会被重新构图）：
  用「执行」下面那排**校准键** —— `← → ↑ ↓` 每次 8px（按住 Shift 是 1px），`缩小 / 放大` 每次 1%（Shift 0.2%）。
  它推的是当前选中的那一层（就是刚贴回来的那张），点一下动一下，盯着画布调到对得上为止。**不要去重跑一单**，那是两三分钟且画面还会再变
  这两块（回传 + 校准）**只在展开态出现**。收成窄条后只留「写描述 → 执行」，不挡画布。
  收着的时候如果后台还攥着一张没贴回去的图，「浮动按钮」那个钮会变琥珀色 —— 看到就点它展开
- 后台自己也盯着：8 分钟还没跑完就强制收尾；上一单超过 3 分钟没有任何进度，新任务可以直接覆盖它。所以**任何情况下都不需要重启 PS**

以前不是这样：豆包页面一旦假死，`executeJavaScript` 会永远不返回，「等豆包出图」就停在那儿不动，状态永远是「执行中」，只能重启。现在所有页面调用都有 20 秒超时，连续 3 次读不到就报错退出。

### 想让它像浮动工具条

把面板标签从面板组里拖出来，它就是一个浮在画布上的窗口，可以拉到画布角落。再点状态栏最右边那颗 `⌃`，面板会收成只剩「描述框 + 执行」的窄条（宽 260px 也能正常用），`⌄` 展开回完整形态，收起状态会记住。

浮动和关闭是 Photoshop 自己的面板行为，插件改不了；关掉面板不影响后台，`增效工具 → AI 直联` 随时能再打开。

面板状态栏右侧那颗按钮是活的：连不上时它叫「启动」，点了会拉起后台并一直在旁边等它连上；连上后自动隐藏，只留「自检」。

**启动不会弹窗，也不进 Dock。** 想要豆包窗口出现只有两个入口：面板顶部「豆包」按钮，或点菜单栏那个环形图标（点一下出菜单：打开窗口 / 收起到后台 / 退出）。唯一会自动亮窗口的情况是：你点了「执行」但豆包还没登录 —— 这时才会把窗口推出来让你登，因为不登也跑不下去。

