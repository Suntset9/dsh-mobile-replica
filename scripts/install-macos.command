#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
if command -v node >/dev/null 2>&1; then exec node scripts/desktop-install.js; fi
for runtime in "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/node/bin/node" "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
  if [ -x "$runtime" ]; then exec "$runtime" scripts/desktop-install.js; fi
done
echo "请先安装 Node.js 24 或更高版本，然后重新运行安装器。" >&2
exit 1
