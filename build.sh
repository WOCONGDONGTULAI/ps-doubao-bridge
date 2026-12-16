#!/bin/sh
# 把仓库里的源码 + Electron 底座打成一个可双击的 .app，并压成可上传的 zip。
# 用法：sh build.sh [版本号]        版本号只写数字，跟 Release tag 对齐
set -e

cd "$(dirname "$0")"
ROOT=$(pwd)
VER=${1:-1.0.0}
BASE="$ROOT/node_modules/electron/dist/Electron.app"
OUT="$ROOT/dist"
APP="$OUT/AIDirect.app"
ZIP="$OUT/AIDirect-$VER-mac-arm64.zip"

[ -d "$BASE" ] || { echo "缺少 Electron 底座：$BASE"; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT"

echo "==> 复制 Electron 底座"
# -a 保留符号链接（Frameworks 里有大量 symlink，cp -R 会撑大体积）
cp -a "$BASE" "$APP"

echo "==> 清掉底座自带的默认应用"
rm -f "$APP/Contents/Resources/default_app.asar"
rm -rf "$APP/Contents/Resources/app"

echo "==> 换可执行文件名"
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/AIDirect"

echo "==> 写入 Info.plist"
PL="$APP/Contents/Info.plist"
pb() { /usr/libexec/PlistBuddy -c "$1" "$PL" >/dev/null 2>&1 || true; }
pb "Set :CFBundleExecutable AIDirect"
pb "Set :CFBundleName AI直联"
pb "Set :CFBundleDisplayName AI直联"
pb "Set :CFBundleIdentifier com.wocongdongtulai.aidirect"
pb "Set :CFBundleShortVersionString $VER"
pb "Set :CFBundleVersion $VER"
pb "Set :CFBundleIconFile app.icns"
# LSUIElement：从系统层面就不进 Dock，比 app.dock.hide() 干净
pb "Add :LSUIElement bool true"
pb "Set :NSHumanReadableCopyright Copyright © 2026 CONGDONGTULAI"

echo "==> 图标"
cp "$ROOT/assets/icon.icns" "$APP/Contents/Resources/app.icns"
rm -f "$APP/Contents/Resources/electron.icns"

echo "==> 放入应用代码"
mkdir -p "$APP/Contents/Resources/app"
for f in main.js preload.js server.js automation.js align.js stitch.js package.json README.md; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$APP/Contents/Resources/app/"
done
cp -a "$ROOT/ps"    "$APP/Contents/Resources/app/"
cp -a "$ROOT/ui"    "$APP/Contents/Resources/app/"
cp -a "$ROOT/uxp"   "$APP/Contents/Resources/app/"
cp -a "$ROOT/launcher" "$APP/Contents/Resources/app/"
mkdir -p "$APP/Contents/Resources/app/assets"
cp "$ROOT/assets/trayTemplate.png" "$ROOT/assets/trayTemplate@2x.png" "$ROOT/assets/icon.icns" \
   "$APP/Contents/Resources/app/assets/"

# package.json 是给 Electron 找入口用的，里面的 dependencies 在包里没意义
cat > "$APP/Contents/Resources/app/package.json" <<JSON
{
  "name": "ai-direct",
  "productName": "AI 直联",
  "version": "$VER",
  "description": "豆包网页版接进 Photoshop，选中区域一句话改完贴回新图层",
  "main": "main.js"
}
JSON

echo "==> 重签名（ad-hoc）"
rm -rf "$APP/Contents/_CodeSignature"
codesign --force --deep --sign - --identifier com.wocongdongtulai.aidirect "$APP" >/dev/null 2>&1
codesign --verify --deep --strict "$APP" && echo "    签名校验通过"

echo "==> 组装分发包"
# 整个文件夹一起压：app + 安装脚本 + 面板源码，别人解压后跑一次 install.sh 就能用
PKG="$OUT/AIDirect-$VER"
rm -rf "$PKG"
mkdir -p "$PKG"
cp -a "$APP" "$PKG/"
cp "$ROOT/install.sh" "$PKG/install.sh"
cp "$ROOT/install.sh" "$PKG/install.command"   # 双击也能跑
cp "$ROOT/README.md" "$PKG/README.md"
cp -a "$ROOT/launcher" "$ROOT/uxp" "$PKG/"
chmod +x "$PKG/install.sh" "$PKG/install.command" "$PKG/launcher/start-backend.sh"

echo "==> 压缩"
# ditto 保留符号链接、权限、签名和扩展属性；zip 会把 Frameworks 里的 symlink 实体化
ditto -c -k --sequesterRsrc --keepParent "$PKG" "$ZIP"

echo
echo "产物："
du -sh "$APP" "$ZIP" | sed 's/^/    /'
echo "    $APP"
echo "    $ZIP"
