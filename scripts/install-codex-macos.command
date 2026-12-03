#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
for runtime in node "/Applications/Codex.app/Contents/Resources/cua_node/bin/node" "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if "$runtime" -e 'process.exit(Number(process.versions.node.split(".")[0])>=24?0:1)' >/dev/null 2>&1; then
    exec "$runtime" scripts/install-codex.js "$@"
  fi
done
echo '请安装 Node.js 24 或更新版本，再打开安装器。' >&2
exit 1
