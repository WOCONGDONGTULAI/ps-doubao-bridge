#!/bin/sh
# AI 直联 安装脚本
# 用法：把整个文件夹放到任意位置，双击 install.command，或在终端里 sh install.sh
set -e

HERE=$(cd "$(dirname "$0")" && pwd)
APP_SRC="$HERE/AIDirect.app"
APP_DST="$HOME/Applications/AIDirect.app"
SUP="$HOME/Library/Application Support/AIDirect"
UXP_DIR="$HOME/Library/Application Support/Adobe/UXP/Plugins/External/doubao-ps-panel_1.0.0"

[ -d "$APP_SRC" ] || { echo "找不到 $APP_SRC，请在解压后的文件夹里运行本脚本"; exit 1; }

echo "==> 1/5 安装 App 到 ~/Applications"
mkdir -p "$HOME/Applications"
if [ -d "$APP_DST" ]; then
  # 不删旧的，改名留作备份：装坏了还能拿回来。攒多了自己删就行
  BAK="$HOME/Applications/.AIDirect.app.bak.$(date +%Y%m%d%H%M%S)"
  mv "$APP_DST" "$BAK"
  echo "    旧版备份：$BAK"
fi
# ditto 保留签名和 Frameworks 里的符号链接，cp -R 会把链接撑成实体文件
ditto "$APP_SRC" "$APP_DST"

echo "==> 2/5 去掉下载隔离标记（自签名 App 不加这步会被 Gatekeeper 拦）"
xattr -dr com.apple.quarantine "$APP_DST" 2>/dev/null || true

echo "==> 3/5 安装随 PS 启动的 LaunchAgent"
mkdir -p "$SUP" "$HOME/Library/LaunchAgents"
cp "$HERE/launcher/start-backend.sh" "$SUP/start-backend.sh"
chmod +x "$SUP/start-backend.sh"
# 把 plist 里的用户名换成当前用户
sed "s#/Users/xiaominr#$HOME#g" "$HERE/launcher/com.wocongdongtulai.aidirect.watch.plist" \
  > "$HOME/Library/LaunchAgents/com.wocongdongtulai.aidirect.watch.plist"
launchctl bootout "gui/$(id -u)/com.wocongdongtulai.aidirect.watch" 2>/dev/null || true
if launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.wocongdongtulai.aidirect.watch.plist" 2>/dev/null; then
  echo "    已加载（PS 一启动就会拉起后台）"
else
  echo "    本次加载没成功，不用管：下次登录会自动加载"
fi

echo "==> 4/5 安装 Photoshop 面板（UXP）"
if [ -d "$HOME/Library/Application Support/Adobe/UXP" ]; then
  mkdir -p "$UXP_DIR"
  cp "$HERE/uxp/manifest.json" "$HERE/uxp/index.html" "$HERE/uxp/style.css" "$HERE/uxp/main.js" "$UXP_DIR/"
  python3 - <<'PY'
import json, os

p = os.path.expanduser('~/Library/Application Support/Adobe/UXP/PluginsInfo/v1/PS.json')
entry = {
    "hostMinVersion": "24.0.0",
    "name": "AI 直联",
    # Adobe 自己的路径变量，比写死绝对路径更稳（换用户/换盘都不怕）
    "path": "$localPlugins/External/doubao-ps-panel_1.0.0",
    "pluginId": "doubao-ps-panel",
    "status": "enabled",
    "type": "uxp",
    "versionString": "1.0.0",
}

try:
    data = json.load(open(p))
except Exception:
    data = {"plugins": []}

plugins = data.get('plugins')
if not isinstance(plugins, list):
    plugins = []

# 老版本可能留下重复条目，先全部摘掉再补一条干净的
plugins = [x for x in plugins if not (isinstance(x, dict) and x.get('pluginId') == 'doubao-ps-panel')]
plugins.append(entry)
data['plugins'] = plugins

os.makedirs(os.path.dirname(p), exist_ok=True)
json.dump(data, open(p, 'w'), ensure_ascii=False, indent=1)
print("    已注册，重启 Photoshop 后在 增效工具 里能看到「AI 直联」")
PY
else
  echo "    这台机器没装 Photoshop 的 UXP 运行时，跳过"
fi

echo "==> 5/5 启动后台（不弹窗、不进 Dock）"
if pgrep -f "AIDirect.app/Contents/MacOS/AIDirect" >/dev/null 2>&1; then
  echo "    已经在跑"
else
  open -g "$APP_DST"
  sleep 3
fi
if curl -s -m 3 http://127.0.0.1:17860/ping | grep -q '"ok":true'; then
  echo "    后台就绪：http://127.0.0.1:17860/ping"
else
  echo "    后台还没起来，试着双击一次 ~/Applications/AIDirect.app"
fi

echo
echo "装好了。"
echo "  · Photoshop 里：增效工具 → AI 直联"
echo "  · 菜单栏有个豆包图标，点它可以打开后台窗口 / 收起 / 退出"
echo "  · 第一次用要先把豆包登录一次（面板顶部「豆包」按钮）"
