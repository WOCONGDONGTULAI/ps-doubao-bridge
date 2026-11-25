#!/bin/sh
# 由 launchd 在 Photoshop 写日志（= PS 启动）时触发
unset ELECTRON_RUN_AS_NODE
APP="/Users/xiaominr/Applications/AIDirect.app"
if /usr/bin/pgrep -f "AIDirect.app/Contents/MacOS/Electron" >/dev/null 2>&1; then
  exit 0
fi
/usr/bin/open "$APP"
