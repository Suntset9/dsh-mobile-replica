#!/bin/sh
# Mount this checkout as a native desktop bundle, including its desktop client.
set -eu
repo=$(CDPATH= cd -P -- "$(dirname -- "$0")/.." && pwd)
exec node "$repo/scripts/desktop-install.js"
