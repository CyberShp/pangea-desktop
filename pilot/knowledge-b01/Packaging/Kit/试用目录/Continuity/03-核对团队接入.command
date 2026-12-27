#!/bin/bash
set -eu
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
unset NODE_OPTIONS
cd "$(dirname "$0")"
status=0
node rollout.mjs guided || status=$?
if [ "$status" -ne 0 ]; then echo "请核对个人连接和批次。"; fi
echo "按回车键关闭窗口"
read -r answer || true
exit "$status"
