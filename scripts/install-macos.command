#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
for runtime in node /opt/homebrew/bin/node /usr/local/bin/node; do
  if "$runtime" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' >/dev/null 2>&1; then
    exec "$runtime" scripts/desktop-install.js
  fi
done

for app in "/Applications/DeepSeek Harness.app" "$HOME/Applications/DeepSeek Harness.app"; do
  desktop="$app/Contents/MacOS/DeepSeek Harness"
  if [ -x "$desktop" ] && [ -f "$app/Contents/Resources/runtime/bin/node" ]; then
    export ELECTRON_RUN_AS_NODE=1
    exec "$desktop" scripts/desktop-install.js
  fi
done
echo "请将 DeepSeek Harness 放到“应用程序”目录，或安装 Node.js 24 后再打开安装器。" >&2
exit 1
