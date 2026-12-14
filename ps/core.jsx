// 豆包直连 PS · Photoshop 侧核心脚本
// 由主进程通过 open -a 调用（bridge.js 生成 wrap.jsx），结果写入 outDir/<taskId>.json
// ExtendScript 是 ES3：不能用 let/const/箭头函数/JSON

function dayuEsc(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n');
}

function dayuW(path, text) {
    var f = new File(path);
    f.encoding = 'UTF-8';
    f.open('w');
    f.write(text);
    f.close();
}

function dayuR(path) {
    var f = new File(path);
    if (!f.exists) return '';
    f.encoding = 'UTF-8';
    f.open('r');
    var s = f.read();
    f.close();
    return s;
}

// ---------------- 图层蒙版 ----------------
// 用 ActionManager 建蒙版：等价于菜单「图层 > 图层蒙版 > 显示选区 / 显示全部」
// 建完之后 PS 会自动把蒙版设为编辑目标，用户可以直接用画笔修
// 注意：key 必须是 "Nw  "（新建），写成 "null" 会报「命令建立当前不可用」
function dayuAddMask(revealAll) {
    var d = new ActionDescriptor();
    d.putClass(charIDToTypeID('Nw  '), charIDToTypeID('Chnl'));
    var r = new ActionReference();
    r.putEnumerated(charIDToTypeID('Chnl'), charIDToTypeID('Chnl'), charIDToTypeID('Msk '));
    d.putReference(charIDToTypeID('At  '), r);
    d.putEnumerated(
        charIDToTypeID('Usng'),
        charIDToTypeID('UsrM'),
        revealAll ? charIDToTypeID('RvlA') : charIDToTypeID('RvlS')
    );
    executeAction(charIDToTypeID('Mk  '), d, DialogModes.NO);
}

// 当前图层有没有像素蒙版：1 有 / 0 没有 / -1 查不到
function dayuHasMask() {
    try {
        var ref = new ActionReference();
        ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
        var d = executeActionGet(ref);
        var key = stringIDToTypeID('hasUserMask');
        if (d.hasKey(key)) return d.getBoolean(key) ? 1 : 0;
        return -1;
    } catch (e) {
        return -1;
    }
}

// mode: 'none' 不加 / 'reveal' 显示全部 / 'clip' 只保留选区内
// 返回实际生效的模式
function dayuMaskStep(doc, mode, selStr) {
    var m = String(mode || 'none');
    if (m === 'none') return 'none';

    var ml = 0, mt = 0, mr = 0, mb = 0, ok = 0;
    if (m === 'clip' && selStr && String(selStr).length > 3) {
        var sa = String(selStr).split(',');
        ml = parseFloat(sa[0]); mt = parseFloat(sa[1]);
        mr = parseFloat(sa[2]); mb = parseFloat(sa[3]);
        if (mr - ml > 1 && mb - mt > 1) ok = 1;
    }

    if (m === 'clip' && ok) {
        // 反锯齿关掉，羽化 0，保证蒙版边缘和原选区严格一致
        doc.selection.select([[ml, mt], [mr, mt], [mr, mb], [ml, mb]], SelectionType.REPLACE, 0, false);
        dayuAddMask();
        doc.selection.deselect();
        return 'clip';
    }

    // 没有有效选区时退化成「显示全部」，避免白干
    try { doc.selection.deselect(); } catch (eD) {}
    dayuAddMask(true);
    return 'reveal';
}

// ---------------- 导出选区 ----------------
// scope: 'auto' 有选区就只传框住的那块，没有就整幅（默认）
//        'doc'  强制整幅   'sel' 强制只传选区
function dayuExport(taskId, outDir, scope) {
    var out = '';
    var ok = 0;
    var err = '';
    var oldUnits = app.preferences.rulerUnits;
    var oldDialogs = app.displayDialogs;
    var dup = null;
    try {
        app.preferences.rulerUnits = Units.PIXELS;
        app.displayDialogs = DialogModes.NO;
        if (app.documents.length < 1) throw new Error('Photoshop 里没有打开的文档');

        var doc = app.activeDocument;
        var docW = Math.round(doc.width.value);
        var docH = Math.round(doc.height.value);

        var l = 0, t = 0, r = docW, b = docH, hasSel = 0;
        try {
            // 只认「真的有框住东西」的选区：整张画布全选、1px 误点都不算，
            // 否则用户没框也会被当成局部处理，出来的图只剩一小块
            var sb = doc.selection.bounds;
            var sl = sb[0].value, st = sb[1].value, sr = sb[2].value, sbb = sb[3].value;
            if (sr - sl >= 2 && sbb - st >= 2) {
                l = Math.round(sl); t = Math.round(st);
                r = Math.round(sr); b = Math.round(sbb);
                // 贴边越界会让 crop 报错，收进画布里
                if (l < 0) l = 0;
                if (t < 0) t = 0;
                if (r > docW) r = docW;
                if (b > docH) b = docH;
                // 选满整张画布等于没选
                if (r - l < docW - 1 || b - t < docH - 1) hasSel = 1;
            }
        } catch (eSel) { hasSel = 0; }

        var w = r - l, h = b - t;
        if (w < 2 || h < 2) throw new Error('选区太小');

        // auto / sel 都要看有没有真的框住东西；doc 永远整幅。
        // 强制只导选区但确实没框（或框满全图）时退化成整幅，别报错白跑一轮
        var scopeStr = String(scope || 'auto');
        var wantSel = scopeStr !== 'doc';
        var useSel = (wantSel && hasSel) ? 1 : 0;
        var scopeOut = useSel ? 'sel' : 'doc';

        var RL = useSel ? l : 0;
        var RT = useSel ? t : 0;
        var RW = useSel ? w : docW;
        var RH = useSel ? h : docH;

        dup = doc.duplicate('dayu_dup_' + taskId);
        if (useSel) dup.crop([l, t, r, b]);

        // 豆包出图固定 1536，输入长边超过 2048 纯属浪费：
        // 整幅 3648×5472 直接导是 57MB，塞进页面会把上传卡死。
        // 反过来太小也不行：框一小块（比如 200×150）原样传上去，
        // 豆包按 1536 出图再压回 200 宽，细节全糊 —— 先放大到 1024 再送
        var maxSide = 2048;
        var minSide = 1024;
        var curW = useSel ? w : docW;
        var curH = useSel ? h : docH;
        var longSide = Math.max(curW, curH);
        if (longSide > maxSide) {
            var k = maxSide / longSide;
            dup.resizeImage(
                UnitValue(Math.round(curW * k), 'px'),
                UnitValue(Math.round(curH * k), 'px'),
                72,
                ResampleMethod.BICUBICSHARPER
            );
        } else if (useSel && longSide < minSide) {
            var k2 = minSide / longSide;
            dup.resizeImage(
                UnitValue(Math.round(curW * k2), 'px'),
                UnitValue(Math.round(curH * k2), 'px'),
                72,
                ResampleMethod.BICUBIC
            );
        }

        var pngPath = outDir + '/sel_' + taskId + '.png';
        dup.saveAs(new File(pngPath), new PNGSaveOptions(), true, Extension.LOWERCASE);
        dup.close(SaveOptions.DONOTSAVECHANGES);
        dup = null;
        app.activeDocument = doc;

        out = '{' +
            '"ok":1,' +
            '"png":"' + dayuEsc(pngPath) + '",' +
            '"sel":[' + l + ',' + t + ',' + r + ',' + b + '],' +
            '"rect":[' + RL + ',' + RT + ',' + RW + ',' + RH + '],' +
            '"scope":"' + scopeOut + '",' +
            '"doc":[' + docW + ',' + docH + '],' +
            '"hasSel":' + hasSel +
            '}';
        ok = 1;
    } catch (e) {
        err = e.message + ' @line ' + e.line;
        if (dup) { try { dup.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {} }
    }
    try { app.preferences.rulerUnits = oldUnits; } catch (e3) {}
    try { app.displayDialogs = oldDialogs; } catch (e4) {}
    if (!ok) out = '{"ok":0,"error":"' + dayuEsc(err) + '"}';
    dayuW(outDir + '/' + taskId + '.json', out);
}

// ---------------- 回填生成图 ----------------
// rect: "l,t,w,h"（原选区矩形）   sel: "l,t,r,b"   maskMode: none|reveal|clip
function dayuPlace(taskId, outDir, imgPath, rectStr, selStr, maskMode) {
    var out = '{"ok":0,"error":"unknown"}';
    var oldUnits = app.preferences.rulerUnits;
    var oldDialogs = app.displayDialogs;
    var srcDoc = null;
    try {
        app.preferences.rulerUnits = Units.PIXELS;
        app.displayDialogs = DialogModes.NO;

        var tf = new File(imgPath);
        if (!tf.exists) throw new Error('生成图不存在: ' + imgPath);
        if (app.documents.length < 1) throw new Error('没有目标文档');

        var doc = app.activeDocument;
        var rc = String(rectStr).split(',');
        var L = parseFloat(rc[0]), T = parseFloat(rc[1]);
        var W = parseFloat(rc[2]), H = parseFloat(rc[3]);
        if (!(W > 0 && H > 0)) throw new Error('目标尺寸无效');

        srcDoc = app.open(tf);
        srcDoc.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        try { srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (eC) {}
        srcDoc = null;
        app.activeDocument = doc;

        var lay = doc.activeLayer;
        lay.name = '豆包AI_' + taskId;

        var b = lay.bounds;
        var cw = b[2].value - b[0].value;
        var ch = b[3].value - b[1].value;
        if (!(cw > 0 && ch > 0)) throw new Error('图层尺寸异常');
        var srcW = Math.round(cw), srcH = Math.round(ch);

        // 等比贴回。豆包出图的比例常常不等于框选的比例（实测 1280×1920 贴 1801×1943），
        // 老代码按 W/cw、H/ch 各算一个百分比 —— 那等于非等比拉伸，人像会被横向压扁，
        // 观感上就更「糊」。现在统一乘同一个比例把矩形铺满，多出来的部分裁掉。
        var sc = Math.max(W / cw, H / ch);
        if (Math.abs(sc - 1) > 0.002) {
            // 放大时用「两次立方（较锐利）」，缩小用默认，别让放大糊上加糊。
            // 偏好读写都裹一层：万一某个 PS 版本不给这个字段，也不能因此贴不回去
            var oldInterp = null;
            try { oldInterp = app.preferences.interpolation; } catch (eI0) {}
            try {
                if (sc > 1 && oldInterp !== null) {
                    try { app.preferences.interpolation = ResampleMethod.BICUBICSHARPER; } catch (eI1) {}
                }
                lay.resize(sc * 100, sc * 100, AnchorPosition.TOPLEFT);
            } finally {
                if (oldInterp !== null) {
                    try { app.preferences.interpolation = oldInterp; } catch (eI2) {}
                }
            }
        }
        b = lay.bounds;
        // 摆到目标矩形的中心（铺满之后只在一个方向有富余）
        lay.translate(
            L + (W - (b[2].value - b[0].value)) / 2 - b[0].value,
            T + (H - (b[3].value - b[1].value)) / 2 - b[1].value
        );

        // 铺满会把图层顶出矩形，框外的像素必须清掉 ——
        // 不然「框选只改框内」这个承诺就破了（这是这个工具最核心的保证）
        try {
            doc.selection.select(
                [[L, T], [L + W, T], [L + W, T + H], [L, T + H]],
                SelectionType.REPLACE,
                0,
                false
            );
            doc.selection.invert();
            doc.activeLayer = lay;
            doc.selection.clear();
            doc.selection.deselect();
        } catch (eSelClr) {
            try { doc.selection.deselect(); } catch (eD2) {}
        }
        b = lay.bounds;

        // 导入完成后的固定一步：加图层蒙版
        var applied = 'none';
        var hasMask = -1;
        try {
            app.activeDocument = doc;
            doc.activeLayer = lay;
            applied = dayuMaskStep(doc, maskMode, selStr);
            hasMask = dayuHasMask();
        } catch (eM) {
            applied = 'error:' + eM.message;
        }

        b = lay.bounds;
        out = '{"ok":1,"bounds":[' + Math.round(b[0].value) + ',' + Math.round(b[1].value) +
              ',' + Math.round(b[2].value) + ',' + Math.round(b[3].value) + '],' +
              '"mask":"' + dayuEsc(applied) + '","hasMask":' + hasMask + ',' +
              '"srcPx":[' + srcW + ',' + srcH + '],"scale":' + Math.round(sc * 1000) / 1000 + '}';
    } catch (e) {
        out = '{"ok":0,"error":"' + dayuEsc(e.message) + '"}';
        if (srcDoc) { try { srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {} }
    }
    try { app.preferences.rulerUnits = oldUnits; } catch (e5) {}
    try { app.displayDialogs = oldDialogs; } catch (e6) {}
    dayuW(outDir + '/' + taskId + '.json', out);
}

// ---------------- 微调已贴回的图层（校准） ----------------
// 为什么需要：豆包是「重新画一遍」，不是「局部重绘」。图层边界我们能对到像素级
// （实测 rect 与 bounds 完全相等），但画面内容会被它重新构图 —— 差几像素到十几像素
// 很常见。要修只有两条路：让豆包重画（2～3 分钟，还会再变一次），或者直接把那一层
// 推一推。这里做后者：点一下动一下，用户在画布上直接看着调。
function dayuNudge(taskId, outDir, dxStr, dyStr, scaleStr) {
    var out = '{"ok":0,"error":"unknown"}';
    var oldUnits = app.preferences.rulerUnits;
    var oldDialogs = app.displayDialogs;
    try {
        app.preferences.rulerUnits = Units.PIXELS;
        app.displayDialogs = DialogModes.NO;
        if (app.documents.length < 1) throw new Error('没有目标文档');

        var doc = app.activeDocument;
        var lay = doc.activeLayer;
        if (!lay) throw new Error('没有选中图层');
        var isBg = false;
        try { isBg = lay.isBackgroundLayer === true; } catch (eBg) { isBg = false; }
        if (isBg) throw new Error('当前是背景层，先在图层面板里选回豆包那一层');

        var dx = parseFloat(dxStr) || 0;
        var dy = parseFloat(dyStr) || 0;
        var sc = parseFloat(scaleStr) || 100;

        if (dx !== 0 || dy !== 0) lay.translate(dx, dy);
        // 缩放锚点定在图层中心：校准的时候用户看的是「这块内容」，不是左上角
        if (Math.abs(sc - 100) > 0.001) lay.resize(sc, sc, AnchorPosition.MIDDLECENTER);

        var b = lay.bounds;
        out = '{"ok":1,"name":"' + dayuEsc(lay.name) + '","bounds":[' +
              Math.round(b[0].value) + ',' + Math.round(b[1].value) + ',' +
              Math.round(b[2].value) + ',' + Math.round(b[3].value) + ']}';
    } catch (e) {
        out = '{"ok":0,"error":"' + dayuEsc(e.message) + '"}';
    }
    try { app.preferences.rulerUnits = oldUnits; } catch (e2) {}
    try { app.displayDialogs = oldDialogs; } catch (e3) {}
    dayuW(outDir + '/' + taskId + '.json', out);
}

// ---------------- 连接自检 ----------------
function dayuPing(taskId, outDir) {
    var s = '{"ok":1,"version":"' + dayuEsc(app.version) + '","docs":' + app.documents.length + '}';
    dayuW(outDir + '/' + taskId + '.json', s);
}
