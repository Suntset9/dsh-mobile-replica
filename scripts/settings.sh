#!/bin/sh
# 打开桌面设置页：网关挂在这个 DSH 宿主的 webServer 上，端口每次重启都可能变，所以现找。
set -e
NODE=${NODE:-/Applications/ChatGPT.app/Contents/Resources/node}
cd "$(dirname "$0")/.."

port=$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk '$1 ~ /DeepSeek/ && $9 ~ /127\.0\.0\.1:/ {split($9, a, ":"); print a[2]}' | sort -u)
for candidate in $port; do
  if "$NODE" -e "fetch('http://127.0.0.1:$candidate/api/m/v1/health').then(r=>r.json()).then(d=>{if(d.service==='dsh-mobile-replica')process.exit(0);process.exit(1)}).catch(()=>process.exit(1))" 2>/dev/null; then
    url="http://127.0.0.1:$candidate/m/settings.html"
    echo "$url"
    command -v open >/dev/null 2>&1 && open "$url"
    exit 0
  fi
done
echo "没找到网关。确认 DSH Desktop 开着、并且装了 dsh-mobile-replica 插件。" >&2
exit 1
