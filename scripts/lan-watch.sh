#!/bin/sh
# 常驻代理：进程退出就重启，最多 5 秒一次；日志追加写入 .local/lan.log
cd "$(dirname "$0")/.." || exit 1
NODE=/Applications/ChatGPT.app/Contents/Resources/node
mkdir -p .local
while :; do
  "$NODE" scripts/lan.js >> .local/lan.log 2>&1
  echo "[watch] 代理退出（$?），2 秒后重启" >> .local/lan.log
  sleep 2
done
