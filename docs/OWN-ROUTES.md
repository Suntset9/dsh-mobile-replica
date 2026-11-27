# 自有服务器与更新

## 美国 VPS 线路

手机打开自有域名，VPS 上的 Caddy 提供 HTTPS。Mac 主动建立 SSH 反向隧道，VPS 只连接自己的回环端口。会话、模型凭据、配对密钥和工作区文件在 Mac。VPS 提供可执行的 PWA 页面，应由自己的账号管理。

1. 将域名的 A 记录指向 VPS。如果配置 AAAA，IPv6 也应能访问。为 Caddy 开放 TCP 80/443 及 UDP 443。SSH 保留自己的登录端口。在 Mac 配好 SSH 主机别名和公钥登录，按 VPS 控制台的指纹核验服务器主机密钥。专用 SSH 账号可在 sshd 的 Match User 段设置 `AllowTcpForwarding remote`、`GatewayPorts no`、`PermitListen 127.0.0.1:14344`。
2. 在实际运行的项目目录生成部署文件。下面的域名和 SSH 别名是示例。

   ```sh
   node scripts/prepare-vps.js --domain mobile.example.com --ssh-host my-us-vps
   ```

3. 将生成的 `.local/deployment/Caddyfile` 作为站点片段装到 VPS，使用该机已有 Caddy 配置的 `import` 加载。执行 `caddy validate --config /etc/caddy/Caddyfile` 后重载 Caddy 服务。Caddy 自动办理及续期证书，向支持的客户端提供 HTTP/3，静态页面可用 zstd 或 gzip 压缩。手机管理面板仅在 Mac 回环地址提供。[Caddy HTTPS](https://caddyserver.com/docs/automatic-https) · [Caddy 压缩](https://caddyserver.com/docs/caddyfile/directives/encode)
4. 在 Mac 登录用户的 GUI 会话安装两个独立守护任务，分别维持本机手机入口和反向隧道。仅第一次安装需要 bootstrap。更新时先对相应服务执行 `launchctl bootout gui/$(id -u)/服务名`，再安装新版。

   ```sh
   mkdir -p ~/Library/LaunchAgents
   for job in local.dsh-mobile-replica.relay local.dsh-mobile-replica.tunnel; do
     install -m 600 ".local/deployment/$job.plist" "$HOME/Library/LaunchAgents/$job.plist"
     launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$job.plist"
   done
   ```

5. Mac 唤醒或网络切换后，SSH 连续三次未收到保活响应会退出，launchd 会重新拉起进程。日志在 `.local/local.dsh-mobile-replica.*.err.log`。可用 `launchctl print gui/$(id -u)/local.dsh-mobile-replica.tunnel` 检查状态。Mac 睡眠、关机或退出登录期间，手机可查看已经缓存的对话。[OpenSSH 保活设置](https://man.openbsd.org/ssh_config#ServerAliveInterval)
6. 用蜂窝网络打开域名下的 `/api/m/v1/health`，核对版本。正式长期使用建议将自有域名的 `/m/` 添加到主屏幕，首次在这个新来源配对。随后用同一图标在 Wi-Fi 和蜂窝网络各发一条不同的消息，确认都进入同一会话且各只有一条。在「通知设置」启用后，给当前会话发送测试通知，立即锁屏，约十秒后查收，再点通知回到该会话。

## 同一台 Mac 的线路和其他服务

在 Mac 的 `.local/mobile-services.json` 登记所有允许互通的 HTTPS 入口，包括保存配对的主屏幕来源和备用线路。每条 `route` 都应指向同一台 Mac。手机收到更新的登记后，在「切换 Mac → 远程电脑与自有线路」可设为自动或固定线路。自动模式并发校验公钥指纹，采用最先通过验证的入口。页面地址、密钥、离线历史与发件箱都属于当前主屏幕来源。新登记的来源需要主屏幕在联网时重新打开，使缓存页面获得更新后的连接策略。

```json
[
  {"id":"home","kind":"route","name":"家中 Wi-Fi","url":"https://192.168.50.26:3443/m/"},
  {"id":"us","kind":"route","name":"美国 VPS","url":"https://mobile.example.com/m/"},
  {"id":"second","kind":"computer","name":"第二台 Mac","url":"https://second.example.com/m/"},
  {"id":"dev","kind":"preview","name":"本地开发页面","url":"http://127.0.0.1:5173/"}
]
```

完整管理设备还可以打开其他电脑、桌面网页和预览服务。不同 Mac 各自配对。`scripts/relay-https.js` 也可用于自己管理证书的入口，支持 SIGHUP 重载证书。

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

