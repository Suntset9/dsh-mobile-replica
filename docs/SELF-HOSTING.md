# 把 DSH Mobile 分享给别人

先确定谁来管理这些电脑。原仓库发布的安装包使用 `dsh.sunsetfield.xyz`，网页后台的管理员是 GitHub 用户 `@Suntset9`。安装同一个包，不会为每位使用者自动创建各自的后台。

| 我想做什么 | 我需要准备什么 |
| --- | --- |
| 把电脑接到一个我信任的现有后台 | 使用这位管理员提供的安装包和手机入口即可，电脑上无需改代码。见「把一台电脑接进现有服务」。 |
| 我只想在自己的 Mac 上试用 | 克隆仓库并启动本机回环服务即可。见「先在本机试用」。 |
| 我想独立管理自己的电脑，也要从外网使用 | Fork 仓库，准备自己的域名、Cloudflare 账户和 GitHub 账号，部署自己的 Worker，再分发自己构建的包。见「部署自己的服务」。 |

## 把一台电脑接进现有服务

1. 在 Windows x64 或 macOS 安装并打开一次 DeepSeek Harness。在「插件 → 添加插件 → 包名或地址」粘贴管理员提供的 `dsh-mobile-replica-<版本>.tgz` 发行包链接。也可下载同一发行版的 ZIP，解压到长期保留的目录，运行 `scripts/install-windows.cmd` 或 `scripts/install-macos.command`。宿主提示重启时，完全退出再打开。[原仓库发行版](https://github.com/Suntset9/dsh-mobile-replica/releases)
2. 要接入 Codex，先在这台电脑上安装并登录兼容的 Codex。打开 DeepSeek Harness 的「手机网关 → Codex 服务」，确认显示运行和登记状态。只使用 Codex 的电脑也可使用管理员发布的独立 Codex Mobile 安装包。[Codex 安装说明](CODEX-MOBILE.md)
3. 在 iPhone 的 Safari 打开管理员给的 `https://域名/m/`，添加到主屏幕，从图标打开。在要连接的电脑和服务上点「生成配对码」，用手机扫码。每个码五分钟内可用一次，DeepSeek 和 Codex 各自配对。管理员在自己的 `/admin` 查看该服务，如出现在「待批准申请」里，确认电脑和服务名称后点「批准登记」。

**先看清授予谁什么权限。** 手机扫码是把当前手机授权给该网关，新配对默认有「完整管理」，可在「已配对设备 → 访问权限」调低或撤销。网页管理员有单独的授权，位置是这台电脑的「手机网关 → 网页后台」。启用「允许后台聊天」后，管理员能查看会话、收发消息。再启用「完整工作台」，还能使用该网关提供的文件、终端和审批功能。原个人部署对已获准登记的网关默认开启完整工作台。分享软件时，给对方安装包和入口地址，配对码由对方在自己的电脑上生成。

## 先在本机试用

以下命令适用于已安装 DeepSeek Harness 的 Mac，需 Node.js 24 和 pnpm。在克隆的仓库根目录运行。

```sh
pnpm install --frozen-lockfile --ignore-scripts
REPLICA_DISCOVERY=off node scripts/start.js
```

在同一仓库另开终端运行 `node scripts/device.js pair`，在这台 Mac 的浏览器打开 `http://127.0.0.1:3081/m/`，粘贴配对码。这个入口只在本机可达，使用独立的开发 profile 和工作目录。需要发送真实模型消息时，按 README 的本地模型配置步骤操作。[本地运行和模型配置](../README.md)

## 部署自己的服务

下面以 `mobile.example.com` 为主屏幕和后台入口、`lan.example.com` 为局域网子域。替换为自己在 Cloudflare 托管的域名。每套后台绑定一个 GitHub 管理员。以下修改和构建都在你自己的 Fork 里完成。

### 1. 更换入口和管理员

| 位置 | 需要填写的值 |
| --- | --- |
| [public/computer-routes.js](../public/computer-routes.js) | 把 `directoryOrigin` 设为 `https://mobile.example.com`，只填 HTTPS 来源。手机入口会自动拼出 `/m/`。把 `lanDomain` 改为 `lan.example.com`。 |
| [public/computers.html](../public/computers.html) | 把「全局管理后台」链接改为 `https://mobile.example.com/admin`，让人从局域网页面也能返回自己的后台。 |
| [public/admin-chat-policy.js](../public/admin-chat-policy.js) | 把 `chatOwner.login` 改为你的 GitHub 用户名，`chatOwner.id` 改为你的**数字用户 ID 的字符串**。在已登录 GitHub CLI 的终端用 `gh api user --jq '{login,id}'` 查看。后面配置 Worker 时要使用同一个 ID。 |

要让通知也使用自己的联系方式，可给网关进程设置 `REPLICA_PUSH_CONTACT`，或修改打包时的默认联系人。网页标题和后台品牌文字可按需更名。[推送配置](../lib/push.js) · [后台页面](../public/admin.html)

### 2. 部署手机入口和电脑管理后台

1. 在自己的 Cloudflare 账户里为 `mobile.example.com` 配置**已代理**的 DNS 记录。如果该主机名专供 Worker、没有源站，可在 `example.com` 的 DNS 中添加一条 `AAAA` 记录，名称填 `mobile`，地址填 `100::`，打开代理。下方脚本给这个例子生成的 zone 是 `example.com`。若使用更多层的子域名，请在生成配置后核对每项 `routes[].zone_name`，填实际托管的 zone。[Cloudflare Workers 路由](https://developers.cloudflare.com/workers/configuration/routing/routes/) · [无源站时的 DNS 设置](https://developers.cloudflare.com/workers/best-practices/)
2. 在自己的 GitHub 账号下新建 GitHub App。Homepage URL 填 `https://mobile.example.com`，Callback URL 填 **`https://mobile.example.com/directory/v1/admin/github/callback`**，取消 Webhook 的「Active」。登录流程使用 Client ID 和生成的 Client secret，无需授予仓库写权限。用户 ID、App ID、Client ID 是三个不同的值。[GitHub App 注册说明](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
3. 在准备作为首台 DeepSeek 网关的电脑上，从仓库根目录运行以下命令。示例使用 macOS/Linux shell 语法，`REPLICA_DATA` 指向该桌面网关实际使用的数据目录。生成器从本机登记身份计算首台网关的 `OWNER_SLOT`，并打包 PWA 静态文件、Worker 路由和 Durable Object 配置。保留这个数据目录，以后重新部署时仍使用它。如果从单独的构建机部署，或只使用独立 Codex 网关，可在后台的「待批准申请」中批准实际电脑，无需在电脑间复制身份文件。[配置生成脚本](../scripts/prepare-directory.js)

```sh
pnpm install --frozen-lockfile --ignore-scripts
cfg=".local/deployment/cloudflare-worker/wrangler.json"
REPLICA_DATA="$HOME/.dsh-mobile-replica" node scripts/prepare-directory.js "$(dirname "$cfg")"
pnpm dlx wrangler@4 login
pnpm dlx wrangler@4 deploy --dry-run --config "$cfg"
pnpm dlx wrangler@4 deploy --config "$cfg"
```

4. 在同一个终端设置这三个 Worker 绑定，按提示分别输入你的 GitHub **数字用户 ID**、GitHub App **Client ID** 和 **Client secret**。后台在服务端向 GitHub 核对登录人的数字 ID，网关也会核对管理员身份和本机授予的权限。[Worker 登录校验](../cloud/admin-github.js) · [网关权限](../lib/admin-chat.js) · [Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

```sh
pnpm dlx wrangler@4 secret put ADMIN_GITHUB_USER_ID --config "$cfg"
pnpm dlx wrangler@4 secret put ADMIN_GITHUB_CLIENT_ID --config "$cfg"
pnpm dlx wrangler@4 secret put ADMIN_GITHUB_SECRET --config "$cfg"
```

按上面的命令部署时，在每台电脑的「网页后台」里选择是否允许聊天和完整工作台。如果这是个人实例，且希望**你批准登记的电脑默认授予你完整工作台**，在第 3 步生成配置时给同一条 `node scripts/prepare-directory.js` 命令再加上环境变量 `REPLICA_DEFAULT_WORKSPACE=1`，然后部署。每台网关仍可在本机关闭后台访问或调低权限。[授权条件](../cloud/admin-chat.js)

### 3. 选择手机连接线路

手机主屏幕入口是 `https://mobile.example.com/m/`，管理入口是 `https://mobile.example.com/admin`。Worker 提供页面、登录和电脑目录。会话连接使用电脑上报的网关地址。外网可用网关的 Cloudflare 自动隧道，需要电脑保持唤醒、网关运行、隧道已连接。自建固定隧道或自有反向代理可按线路文档配置。[自有线路说明](OWN-ROUTES.md)

如果还希望 iPhone 在同一 Wi-Fi 自动使用受信任的局域网 HTTPS，给 Worker 增加以下两个绑定。分别填入你自己的 Cloudflare **Zone ID** 和权限限定在该 zone 的 **Zone → DNS → Edit** 令牌。Worker 为获准的电脑维护各自的 DNS 记录和证书验证记录，令牌保存在 Worker。仅使用公网隧道时可跳过这一步。[局域网 DNS 实现](../cloud/lan-dns.js)

```sh
pnpm dlx wrangler@4 secret put LAN_DNS_ZONE_ID --config "$cfg"
pnpm dlx wrangler@4 secret put LAN_DNS_TOKEN --config "$cfg"
```

### 4. 构建安装包，把后续更新也指向自己的 Fork

只部署 Worker，已经发布的桌面包仍会连接原域名。要分发自己的安装包，请在构建前完成上面的域名和管理员修改，同时更换下列更新来源，否则「检查更新」仍会找到原作者的发行版。

| 功能 | 需要修改的文件 |
| --- | --- |
| DeepSeek 查找新版和下载安装包 | 在 [lib/github-release.js](../lib/github-release.js) 修改 `repo`，在 [lib/plugin-update.js](../lib/plugin-update.js) 修改 `download` 的 GitHub 所有者和仓库路径。若 Fork 改过仓库名，下载路径也要对应。保留安装包名 `dsh-mobile-replica`。 |
| Codex 查找和下载新版 | 在 [lib/codex/update.js](../lib/codex/update.js) 修改 `repo`。 |
| 网关里的「GitHub 发行版」链接 | 更新 [client/desktop.js](../client/desktop.js) 和 [public/settings.js](../public/settings.js) 中的仓库链接，以及后者校验发行页 URL 的规则。随后运行 `pnpm build:client`，将生成的 `lib/client.js` 随 Fork 提交。 |
| 安装时验证签名 | 生成你自己的 Ed25519 密钥对，把**公钥**导出到 [lib/release-public.pem](../lib/release-public.pem)。设置 `REPLICA_RELEASE_SIGNING_KEY` 为仓库外**私钥文件的绝对路径**。私钥只由发行者保管，两种包共用这把公钥。[签名脚本](../scripts/sign-release.js) |

首次打包时，可以用 Node.js 24 生成密钥。在自己的 Fork 根目录执行一次。私钥文件已存在时，`wx` 会中止写入。后续发行沿用同一把私钥，新终端只需重新设置 `REPLICA_RELEASE_SIGNING_KEY`。

```sh
mkdir -p "$HOME/.config/dsh-mobile-replica"
export REPLICA_RELEASE_SIGNING_KEY="$HOME/.config/dsh-mobile-replica/fork-ed25519.pem"
node --input-type=module <<'JS'
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(process.env.REPLICA_RELEASE_SIGNING_KEY,
  privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
writeFileSync('lib/release-public.pem', publicKey.export({ format: 'pem', type: 'spki' }));
JS
```

以下在发行用 Mac 上执行。DeepSeek 版本取自 `package.json` 的 `version`，Codex 版本取自 `lib/codex/version.js`。发布更新时递增相应版本。当前更新器从公开 GitHub Releases 匿名下载文件。

```sh
pnpm build:client
node scripts/package-desktop.js
node scripts/package-desktop.js --codex

dsh_ver=$(node -p "require('./package.json').version")
codex_ver=$(node --input-type=module -e "import {codexMobileVersion} from './lib/codex/version.js'; console.log(codexMobileVersion)")
node scripts/sign-release.js ".local/releases/dsh-mobile-replica-${dsh_ver}.tgz"
node scripts/sign-release.js ".local/releases/codex-mobile-${codex_ver}.zip" --codex
```

| 在自己的 GitHub 仓库创建发行版 | 上传 `.local/releases/` 下的文件 |
| --- | --- |
| DeepSeek，标签 `v<DeepSeek 版本>`，设为 Latest | `dsh-mobile-replica-<版本>.tgz`、同版本的 `.zip`、`release-signature.json` |
| 独立 Codex，标签 `codex-v<Codex 版本>`，取消「Set as the latest release」 | `codex-mobile-<版本>.zip`、`codex-release-signature.json` |

给使用者的是这些发行包和自己的 `/m/` 入口。每台网关首次启动会生成自己的身份。保留各电脑自己的配对和会话，不要随安装包分发 `.local/`、`~/.dsh/`、`~/.dsh-mobile-replica/`、`~/.dsh-mobile-codex/`、OAuth secret、DNS 令牌或签名私钥。

### 5. 用一台新电脑验收

- 打开自己的 `/admin`，用配置的 GitHub 账号登录，核对右上角的用户名。另一个 GitHub 账号应无法进入该后台。
- 安装自己构建的包，核对「手机网关」里的主屏幕地址。后台按电脑名、服务类型和电脑编号核对登记。电脑同时启用两种服务时，应分别看到 DeepSeek Harness 和 Codex。用已授权的服务打开一条会话，确认读写范围符合本机设置。
- 在自己的 `/m/` 添加主屏幕图标并完成首次配对。关闭 iPhone 的 Wi-Fi，在测试会话发一句话，确认回复出现在同一条会话。原来使用过其他域名的 iPhone 需要为新域名另行配对。
- 在 DeepSeek 和 Codex 各点一次「检查更新」，核对「GitHub 发行版」指向自己的仓库。发布下个版本时，从一个旧版本实际安装一次，验证包和签名。

当前仓库未附项目级 `LICENSE` 文件。准备把修改版再分发给他人时，请和维护者确认授权范围。[GitHub 对仓库许可证的说明](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)
