#!/bin/bash
# 把复刻网关挂进桌面 profile：手机看到的会话就是这台 Mac 桌面上的会话。
set -euo pipefail
PROFILE="$HOME/.dsh/profiles/desktop"
PATCH="$PROFILE/cordis.patch.yml"
PLUGIN="/Users/hml/project/dsh-mobile-replica/lib/plugin.js"

[ -f "$PATCH" ] || { echo "找不到 $PATCH"; exit 1; }
[ -f "$PLUGIN" ] || { echo "找不到 $PLUGIN"; exit 1; }

if grep -q "replica-mobile" "$PATCH"; then
  echo "已经挂载过了，无需重复操作"
  exit 0
fi

cp "$PATCH" "$PATCH.bak-replica-$(date +%Y%m%d%H%M%S)"

python3 - "$PATCH" "$PLUGIN" <<'PY'
import sys
patch, plugin = sys.argv[1], sys.argv[2]
block = "- insert:\n    - id: replica-mobile\n      name: '%s'\n" % plugin
text = open(patch).read()
if not text.endswith("\n"):
    text += "\n"
open(patch, "w").write(text + block)

import yaml
data = yaml.safe_load(open(patch))
ids = [i["id"] for e in data if isinstance(e, dict) and "insert" in e for i in e["insert"]]
print("挂载点:", ids)
PY

echo "已写入 $PATCH"
echo "下一步：重启 DeepSeek Desktop（Cmd+Q 后重开），插件才会载入"
