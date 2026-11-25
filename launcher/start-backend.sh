#!/bin/sh
# 由 launchd 在 Photoshop 写日志（= PS 启动）时触发，负责把后台拉起来。
# 要求：幂等 —— 已经在跑就立刻退出，绝不放第二个实例。

# 这个变量一旦被 Electron 带进来，node 会以「只跑脚本」模式启动，整个 app 起不来
unset ELECTRON_RUN_AS_NODE

APP=""
for CAND in "$HOME/Applications/AIDirect.app" "/Applications/AIDirect.app"; do
  if [ -d "$CAND" ]; then APP="$CAND"; break; fi
done
[ -n "$APP" ] || exit 0

# 已经在跑就不重复拉起
if /usr/bin/pgrep -f "AIDirect.app/Contents/MacOS/AIDirect" >/dev/null 2>&1; then
  exit 0
fi

# -g：后台启动，不激活、不抢焦点，菜单栏也不会跳成它的名字
/usr/bin/open -g "$APP"
