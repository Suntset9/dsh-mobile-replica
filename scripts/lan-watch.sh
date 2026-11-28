#!/bin/sh
# 前台兼容入口。登录自启使用 prepare-lan.js 生成的 LaunchAgent。
cd "$(dirname "$0")/.." || exit 1
NODE=/Applications/ChatGPT.app/Contents/Resources/node
export REPLICA_LAN_LOG="${REPLICA_LAN_LOG:-${REPLICA_DATA:-$PWD/.local}/lan.log}"
while :; do
  "$NODE" scripts/lan.js "$@"
  sleep 5
done
