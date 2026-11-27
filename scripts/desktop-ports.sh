#!/bin/bash
# 列出桌面宿主正在监听的本地端口（插件挂进去后，网关就挂在这些端口上）
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk '/DeepSeekRuntime|node/ {print $1, $2, $9}' | grep 127.0.0.1 | sort -u
