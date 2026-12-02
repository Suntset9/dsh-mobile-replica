# 自有服务器与更新

## 当前使用的 Cloudflare 多电脑入口

`dsh.sunsetfield.xyz/m/` 的页面与 `/directory/v1/` 的加密地址目录部署在账号内的 `dsh-mobile-directory` Worker。家里 Mac 的移动 API 沿用已有命名隧道，家中 Wi-Fi 可以直连局域网 HTTPS。其他电脑在插件启动时自动取得各自的 Quick Tunnel 地址。手机首次配对时核对电脑公钥，随后使用保存的密钥读取地址公告并再次核验电脑身份。

新电脑生成的二维码都打开上述固定域名，配对票据位于链接的片段中。只有新电脑的网关持有对应的私钥。iPhone 保存配对后，通过所选电脑的线路收发消息。新电脑的安装包只携带公共域名，安装时在当前用户下生成电脑身份。

要发布挑选好的新版本，在家里 Mac 的现有副本目录运行下列命令。准备脚本从原数据目录读取已登记电脑的标识，再从该目录的 `mobile-services.json` 提取已配置的局域网 HTTPS 线路，生成 Worker 配置。Worker 的 `/directory/v1/shell-origins` 提供这些已获准打开手机页面的来源，旧局域网图标凭此访问其他电脑。变更这些来源时重新部署 Worker 即可。每台电脑通过自己的加密线路公告指定聊天目的地。Cloudflare 登录只在发布电脑上使用。

```sh
node scripts/prepare-directory.js .local/deployment/cloudflare-worker
pnpm dlx wrangler@4 deploy --config .local/deployment/cloudflare-worker/wrangler.json
```

将数据迁往另一台发布电脑时，应安全迁移原安装的 `home/storages/mobile-replica`，其中包含网关身份与地址目录密钥。普通新增电脑直接安装发行包，在手机上配对后自动登记。

### Codex 自动局域网直连

Codex Mobile 0.4.0 为每台已登记电脑分配 `h-….lan.sunsetfield.xyz`。目录只向持有该电脑写入密钥的网关开放两个 DNS 操作。一个维护实际监听网卡的 DNS-only A 记录，另一个维护这台电脑的 DNS-01 验证记录。家庭内网地址会出现在该名称的公共 DNS 答案里。电脑在本机生成 TLS 私钥，使用 Let's Encrypt 签发和续期。iPhone 在同一 Wi-Fi 下直连电脑的私有地址。网络无法访问该地址时，自动模式沿用同一配对切到公网。[Let's Encrypt DNS-01](https://letsencrypt.org/docs/challenge-types/)

部署者在自己的 Cloudflare 中创建仅限此域名的 DNS 编辑令牌，并通过 Wrangler 的交互输入设置 Worker 的两个密钥。令牌和区域编号只需配置一次。之后运行常规部署命令即可。每台电脑的安装包只携带目录地址。[Cloudflare DNS 写入权限](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)

```sh
pnpm dlx wrangler@4 secret put LAN_DNS_ZONE_ID --name dsh-mobile-directory
pnpm dlx wrangler@4 secret put LAN_DNS_TOKEN --name dsh-mobile-directory
```

## 美国 VPS 线路

手机打开自有域名，VPS 上的 Caddy 提供 HTTPS。Mac 主动建立 SSH 反向隧道，VPS 只连接自己的回环端口。会话、模型凭据、配对密钥和工作区文件在 Mac。VPS 提供可执行的 PWA 页面，应由自己的账号管理。

1. 将公网子域名的 A 记录直接指向 VPS。如果配置 AAAA，IPv6 也应能访问。Caddy 使用 TCP 80/443，启用 HTTP/3 时还用 UDP 443。保留 SSH 登录端口，14344 只监听 VPS 回环。在 Mac 配好 SSH 主机别名、公钥登录，并用 VPS 控制台的指纹核验服务器主机密钥。
2. 在实际运行的项目目录生成部署文件。下面的域名和 SSH 别名是示例。

   ```sh
   node scripts/prepare-vps.js --domain mobile.example.com --ssh-host my-us-vps --ssh-user dsh-tunnel
   ```

3. `--ssh-host` 是 Mac 的 SSH 别名，`--ssh-user` 是 VPS 已建立的专用隧道账号。将生成的 `.local/deployment/sshd-tunnel.conf` 的 `Match User` 段合并到 VPS 的 `sshd_config` 末尾。以后更新这一段即可。省略用户名时生成器仍沿用 SSH 别名中的用户，sshd 文件只含注释。保留一个已连接的管理终端，执行 `sshd -t`，再查看 `sshd -T -C user=dsh-tunnel,host=localhost,addr=127.0.0.1`。核对该用户的 `clientaliveinterval 15`、`clientalivecountmax 3`、`permitlisten 127.0.0.1:14344` 和 `allowtcpforwarding remote`，验证通过后重载系统实际使用的 sshd 服务。服务端可回收失联客户端占用的反向端口。[OpenSSH 服务端保活](https://man.openbsd.org/sshd_config#ClientAliveInterval)

   将生成的 `.local/deployment/Caddyfile` 作为站点片段装到 VPS，使用已有 Caddy 配置的 `import` 加载。执行 `caddy validate --config /etc/caddy/Caddyfile` 后重载 Caddy。Caddy 办理及续期公网证书，完整桌面管理面板只在 Mac 回环地址提供。[Caddy HTTPS](https://caddyserver.com/docs/automatic-https)
4. 在 Mac 登录用户的 GUI 会话安装两个独立守护任务，分别维持本机手机入口和反向隧道。仅第一次安装需要 bootstrap。更新时先对相应服务执行 `launchctl bootout gui/$(id -u)/服务名`，再安装新版。

   ```sh
   mkdir -p ~/Library/LaunchAgents
   for job in local.dsh-mobile-replica.relay local.dsh-mobile-replica.tunnel; do
     install -m 600 ".local/deployment/$job.plist" "$HOME/Library/LaunchAgents/$job.plist"
     launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$job.plist"
   done
   ```

5. Mac 唤醒或网络切换后，SSH 连续三次未收到保活响应会退出，launchd 会重新拉起进程。日志在 `.local/local.dsh-mobile-replica.*.err.log`。可用 `launchctl print gui/$(id -u)/local.dsh-mobile-replica.tunnel` 检查状态。Mac 睡眠、关机或退出登录期间，手机可查看已经缓存的对话。[OpenSSH 保活设置](https://man.openbsd.org/ssh_config#ServerAliveInterval)
6. 用蜂窝网络打开域名下的 `/api/m/v1/health`，核对版本。正式长期使用时将公网域名的 `/m/` 添加到主屏幕，在这个新来源配对并启用通知。具体切线和锁屏验收见下文。

## 家中 Wi-Fi 的长期证书

Mac 上的局域网域名可以和现有 IP 入口并行。现有 IP 服务使用 30 天的测试证书，签发时已销毁测试 CA 的签名私钥。长期线路由这台 Mac 的 Caddy 通过 DNS-01 为自己的域名签发及续期。Mac 不需要接收公网的证书验证连接。公网 VPS 和 Mac 各保管自己的证书私钥。[Caddy DNS 验证](https://caddyserver.com/docs/automatic-https#dns-challenge)

1. 在家中 DNS 将独立子域名（示例为 `lan.example.com`）解析到 Mac 稳定的局域网 IP。Mac 应能向该域名的公共权威 DNS 写入 ACME 验证用的 TXT 记录。公网主屏幕入口继续用 `mobile.example.com`。
2. 在 Mac 安装含实际 DNS 服务商模块的 Caddy，用 `caddy list-modules` 核实。将对应的 `dns` 指令放入只允许自己读取的本机文件，例如项目的 `.local/acme-dns.caddy`。若使用 Cloudflare，该文件可用 `dns cloudflare <限定到目标域的 API 令牌>`，真实值只在 Mac 上填写。其他服务商按本机模块的参数填写。[DNS 模块说明](https://caddyserver.com/docs/caddyfile/directives/tls#dns)
3. 在将长期保留的项目目录运行下面的命令，按实际情况替换参数。配置绑定 Mac 的局域网 IP 和端口 3444，转发到前文生成的本机 relay（127.0.0.1:4344）。Mac 和公网 Caddy 共用移动接口的访问限制。

   ```sh
   node scripts/prepare-lan.js --ip 192.168.1.42 --domain lan.example.com \
     --caddy "$(command -v caddy)" --dns-config "$PWD/.local/acme-dns.caddy"
   caddy validate --adapter caddyfile --config .local/deployment/Caddyfile.lan
   ```

4. 在下一节的服务登记里填写真实公网和局域网来源，再按公网步骤 4 的同一方法安装 `local.dsh-mobile-replica.lan-domain.plist`。Caddy 的证书状态保存在 `.local/lan-caddy`。在 iPhone 的家中 Wi-Fi 打开 `https://lan.example.com:3444/api/m/v1/health`，检查系统信任证书且版本与公网相同。

Mac 运行 `node scripts/prepare-lan.js` 生成 `com.dsh.mobile.lan.plist`，按同一标签安装到当前用户的 LaunchAgents 后，Bonjour 直连会在登录时启动。默认绑定 Wi-Fi 和以太网接口上实际分配的私有 IPv4。每次监听成功后更新本机状态，停网或进程退出后会撤下线路。局域网入口以电脑的 `.local` 名称公告给已配对手机。`tls/bonjour/DSH-Mobile-Local.cer` 是可传给手机的公开根证书。签发密钥保存在本机，服务会在叶证书到期前续签。曾经使用过的数字 IP 证书在原地址仍适用其有效期。要明确固定 IP，可给准备命令传 `--ip`。

## 同一台 Mac 的线路和其他服务

在 Mac 的 `.local/mobile-services.json` 登记所有允许互通的 HTTPS 入口，包括保存配对的主屏幕来源和备用线路。每条 `route` 都应指向同一台 Mac。手机收到更新的登记后，在「切换 Mac → 远程电脑与自有线路」可设为自动或固定线路。自动模式并发校验公钥指纹，采用最先通过验证的入口。页面地址、密钥、离线历史与发件箱都属于当前主屏幕来源。新登记的来源需要主屏幕在联网时重新打开，使缓存页面获得更新后的连接策略。

升级以前手工登记的数字 IP 线路时，可以将同一条目的 URL 改为本机 Bonjour 入口，设置 `autoLan` 为 `true`，并把旧主屏幕的精确 HTTPS 来源放入 `legacyOrigins` 数组。旧来源继续用于已安装页面的跨来源访问，候选聊天线路使用正在监听的名称。同步一次部署的页面来源后，日常 DHCP 换址由 Bonjour 自动处理。

```json
[
  {"id":"home","kind":"route","name":"家中 Wi-Fi","url":"https://lan.example.com:3444/m/"},
  {"id":"us","kind":"route","name":"美国 VPS","url":"https://mobile.example.com/m/"},
  {"id":"second","kind":"computer","name":"第二台 Mac","url":"https://second.example.com/m/"},
  {"id":"dev","kind":"preview","name":"本地开发页面","url":"http://127.0.0.1:5173/"}
]
```

完整管理设备还可以打开其他电脑、桌面网页和预览服务。不同 Mac 各自配对。`scripts/relay-https.js` 也可用于自己管理证书的入口，支持 SIGHUP 重载证书。

## 正式域名的 iPhone 验收

1. 在公网主屏幕图标打开同一会话。在家中 Wi-Fi 固定「家中 Wi-Fi」发一条可辨认的消息，再关闭 Wi-Fi、固定「美国 VPS」发第二条。核对两条各出现一次，并记录实际线路和握手时间。
2. 改回「自动」。在断网时发送第三条，恢复蜂窝网络后核对同一会话补发一次。再让 Mac 实际睡眠、唤醒。待 VPS 回环端口和公网健康接口恢复后，重新打开原图标接着聊。
3. 由真实会话各触发一次回复完成和一次计划评审。每次先停留在另一会话、划掉 PWA 并锁屏。点通知应直接回到目标会话，评审通知还应展开可提交的评审卡。在 Mac 确认收到批准。使用同一局域网 IP 图标的旧推送验收记录见[实施进度](MILESTONES.md)。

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

