#!/bin/bash
# 重启桌面宿主之后跑这个：自动找出网关现在挂在哪个端口，顺便打印新的配对码。
set -uo pipefail
NODE=/Applications/ChatGPT.app/Contents/Resources/node
REPO=/Users/hml/project/dsh-mobile-replica

ports=$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk '$9 ~ /^127\.0\.0\.1:/ {split($9, a, ":"); print a[2]}' | sort -un)

found=""
for p in $ports; do
  if curl -sf --max-time 1 "http://127.0.0.1:$p/api/m/v1/health" >/dev/null 2>&1; then
    found=$p
    break
  fi
done

if [ -z "$found" ]; then
  echo "没找到网关路由。可能宿主还没重启，或插件没被载入（看应用日志里的 plugin tree）。"
  echo "当前监听端口：$(echo $ports | tr '\n' ' ')"
  exit 1
fi

echo "网关端口: $found"
curl -s "http://127.0.0.1:$found/api/m/v1/info" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("hostId:",j.hostId);console.log("版本:",j.protocol)})'
echo
echo "配对码："
cd "$REPO" && "$NODE" scripts/device.js pair 2>&1 | grep -E '^[A-Za-z0-9_.-]{60,}$' | tail -1
echo
echo "局域网入口（REPLICA_UPSTREAM 指向上面的端口）："
echo "  REPLICA_UPSTREAM=http://127.0.0.1:$found $NODE $REPO/scripts/lan.js"
