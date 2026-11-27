# 自有服务器与更新

## 美国 VPS 线路

手机使用自己的 HTTPS 域名。VPS 终止 TLS，反向 SSH 隧道将流量送到 Mac 上只提供手机页面和加密 API 的回环端口。模型调用、桌面会话、配对身份和文件都在 Mac。VPS 可以提供手机页面，属于受信任的发布环境。部署前核对 VPS 上的脚本与自己验收过的版本。

1. 为自己的域名设置指向 VPS 的 DNS 记录，准备该域名的 TLS 证书链及私钥。下面以 `mobile.example.com` 表示自己的域名。
2. Mac 启动手机回环入口。它从本项目私有存储读取宿主公钥，桌面换端口时会重新发现身份相同的监听器。

   ```sh
   REPLICA_PUBLIC_ORIGIN=https://mobile.example.com node scripts/relay-origin.js
   ```

3. 用自己的 SSH 主机别名、专用账号或密钥把 VPS 的回环端口转到 Mac。把 SSH 服务器设置为仅允许该账号监听所需的回环端口。隧道中断后可由自己的服务管理器重启这条命令。

   ```sh
   ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
     -R 127.0.0.1:14344:127.0.0.1:4344 my-us-vps
   ```

4. 在 VPS 安装自己的 Node.js 24 运行环境，把本版 `scripts/relay-https.js` 放到受控目录，在可绑定 443 的服务账号下启动。证书续签完成后给该进程发 `SIGHUP` 即可重新加载证书。

   ```sh
   REPLICA_PUBLIC_ORIGIN=https://mobile.example.com \
     REPLICA_TLS_CERT=/etc/mobile/tls/fullchain.pem REPLICA_TLS_KEY=/etc/mobile/tls/privkey.pem \
     node scripts/relay-https.js
   ```

5. 用蜂窝网络访问 `https://mobile.example.com/m/`，从 Mac 获取一次性码，为这个来源配对。用一条带唯一标记的消息验证双向收发，切回 Wi-Fi 再查看同一条记录。在公网确认 `/m/panel/status` 返回 403。使用现有局域网 IP 和新域名分别进入时，iOS 分别保存配对。

希望同一个主屏图标随网络切线，可始终使用同一个 HTTPS 域名。内网 DNS 指向 Mac，公网 DNS 指向 VPS。Mac 用对同一域名有效的证书启动 `relay-https.js`，设置 `REPLICA_TUNNEL_PORT=4344` 和 `REPLICA_BIND=<Mac 局域网地址>`。iOS 在两个网络上使用同一来源、同一宿主公钥和同一份发件箱。实际 DNS、证书、美国 VPS 及蜂窝往返需要在用户提供的基础设施上验收。

## 管理电脑、网页及开发服务

Mac 管理员可在项目 `.local/mobile-services.json` 登记来源，使用 `REPLICA_DATA` 时放在该数据目录。手机打开「工作区与会话工具 → 电脑与线路」。`computer` 和 `route` 进入目标 PWA，初次使用该来源时用对应 Mac 的码配对。`desktop` 指向管理员已经配置独立认证的 HTTPS 桌面入口。`preview` 的 HTTPS 地址可交互，本地回环 HTTP 地址展示该页快照。完整管理设备才能查看这个目录。

```json
[
  {"id":"home","kind":"route","name":"自有公网入口","url":"https://mobile.example.com/m/"},
  {"id":"second","kind":"computer","name":"第二台 Mac","url":"https://second.example.com/m/"},
  {"id":"dev","kind":"preview","name":"本地开发页面","url":"http://127.0.0.1:5173/"}
]
```

## 上游功能与候选发布

1. 从上游挑选一个用户操作，记录参照版本和输入输出。在自有仓库实现适配及所需最低权限。隔离 DSH 验证成功、失败、权限不足、重连和旧数据，手机浏览器复验后再组成候选包。
2. 自己保管 Ed25519 签名私钥，将其公钥放入 Mac 的 `.local/release-feed/trusted-ed25519.pem`。候选压缩包由自己构建，功能清单是 JSON 字符串数组。用自己的签名密钥发布候选。

   ```sh
   REPLICA_RELEASE_SIGNING_KEY=/private/path/signing.pem \
     node scripts/release-candidate.js publish /private/path/replica.tgz 0.19.0 /private/path/features.json
   node scripts/release-candidate.js verify
   ```

3. 手机「自有网关版本」展示正在运行的版本、候选功能和签名状态。可以延后或请求在 Mac 应用。Mac 管理员复核包摘要、保留当前源码备份，再通过自有发布流程替换本插件并重载。应用结果以网关返回的实际运行版本为准。候选包不可混入 `.local`、配对信息或模型凭据。

## 归档维护

手机「项目整理 → 归档列表整理」支持收起和恢复显示，也可确认整批归档进入停机清理计划。Mac 退出提交计划的 DSH 后，使用与网关相同的 `REPLICA_DATA` 运行 `node scripts/archive-maintenance.js`。维护程序核对归档集合、JSONL 路径和文件标识，再移出日志，更新工作区登记，并在宿主的 `storages/mobile-archived-logs` 保留回收文件与记录。会话存储为共享数据库时，手机会说明当前宿主的限制。

