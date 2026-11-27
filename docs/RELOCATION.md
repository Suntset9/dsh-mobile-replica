# 数据根与搬迁

目标：把网关从 Mac 挪到无头宿主（或另一个用户目录）时，**复制一个目录就够**，
会话、设备配对、发送回执、工作区全部跟着走，不需要重新配对。

## 布局

```
$DSH_HOME/
  storages/
    mobile-replica/
      identity.json      # 网关身份与私钥指纹
      devices/           # 已配对设备（含撤销状态）
      invites/           # 一次性邀请码与过期时间
      chats/             # 对话元数据（标题、创建时间、最后一条）
      sends/             # 发送回执，messageId → 结果（幂等去重）
  workspace/             # 会话工作目录（dshAdapter 的 cwd）
  sessions/ …            # 宿主自己的会话库，本来就在 DSH_HOME 里
```

`REPLICA_DATA` 只留应用层产物（overlay patch、TLS 证书、日志），**不含**任何需要搬走的状态。

## 旧布局的缺陷

0.1.x 把 `identity.json`、`devices/`、`chats/` 直接写在 `REPLICA_DATA` 裸层。
只复制 `DSH_HOME` 的结果是：宿主身份换了、会话列表空、旧邀请码全失效——
`test/relocation.test.js` 第一条用例就是这个反例。

## 迁移

`lib/relocate.js` 在插件 `apply()`、`scripts/start.js`、`scripts/device.js` 启动时各跑一次：

1. 逐个检查 `identity.json`、`devices`、`invites`、`chats`、`sends`、`workspace`；
2. 目标已存在 → 跳过（**绝不覆盖**，宁可少搬也不破坏现网数据）；
3. 不存在 → `rename`；跨设备（`EXDEV`）才 `cp -r` + `rm -rf`；
4. 幂等：跑第二遍什么都不做，可以安全地重复启动。

## 优先级约定

`dshHome(root)`：

- 传了 `root` → `join(root, 'home')`，**不看环境变量**；
- 不传 → `DSH_HOME` → `join(dataRoot(), 'home')`。

显式 root 永远赢。踩过的坑：本机 Shell 导出了 `DSH_HOME=~/.dsh`，
早期实现让环境变量压过显式 root，`scripts/start.js` 把 `home` 算成了用户真实目录，
身份写进了 `~/.dsh/storages/mobile-replica`，端到端测试随即报
「此网关与配对的 Mac 身份不符」。任何调试都必须 `REPLICA_DATA=$(mktemp -d)` 起隔离根。

## 搬迁前的核对单

```bash
NODE=/Applications/ChatGPT.app/Contents/Resources/node
$NODE --test test/relocation.test.js        # 三条迁移用例
cp -a "$DSH_HOME" /path/to/new/home        # 整份复制，不挑子目录
REPLICA_DATA=/tmp/fresh DSH_HOME=/path/to/new/home $NODE scripts/start.js
curl -s http://127.0.0.1:3081/api/m/v1/info # hostId/publicKey 应与搬迁前一致
```

搬迁后手机端不需要重新配对：设备凭据在 `devices/` 里随目录一起走。
`epoch` 会变（进程重启即换），客户端收到 `409 epoch-changed` 后自动重连并重试一次。
