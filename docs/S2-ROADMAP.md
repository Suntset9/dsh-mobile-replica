# S2 路线图 · 独立产品（2026-11-26 裁定）

裁定：走 **S2 独立产品**。自有协议 `/api/m/v1`、自有会话库、iOS 免签 PWA。
上游 `dsh-mobile-plugin` = 只读行为参照，**不追求端点兼容，不跟随其新功能**。

分片依据：对上游 `lib/` 实测统计，`/api/mobile/v1` 前缀共 **225** 个端点字面量（`grep -rhoE "'/api/mobile/v1[^']*'" lib/ | sort -u | wc -l`），按首段分布：

```
git 43  session 31  plugin 19  relay 11  workspace 10  schedule 10
extension 10  skill 7  channels 6  file 5  agent-presets 5  upload 4
directory 4  device-credential 4  subagents 3  pet 3  inbox 3
credentials 3  approval 3  …其余 ≤2
```

**结论：全量 225 个端点里，本项目只做 34 个（15%）。** 其余 191 个明确不做。

---

## 分片表

### P0 · 会话核心（8 个，已完成）

| 端点 | 现状 |
|---|---|
| `GET /api/m/v1/health` | 有 |
| `GET /api/m/v1/info` | 已完成（`hostId` / `publicKey` / `epoch` / `pairTtlMs` / `clockSkewMs`） |
| `POST /api/m/v1/pair` | 已完成（独立路径） |
| `POST /api/m/v1/sessions` | 有 |
| `GET /api/m/v1/session/messages` | 已完成（`limit` 1..200 缺省 40，回 `hasMore` / `cursor` / `busy` / `stop`） |
| `POST /api/m/v1/session/send` | 已完成（`messageId` 幂等；同编号同正文重投不重复写） |
| `POST /api/m/v1/session/stop` | 已完成（超时状态机，未确认时历史留标记且不阻塞后续发送） |
| `GET /api/m/v1/events/stream` | 已完成（SSE + 每帧独立 IV + 递增帧序号） |

验收：配对 → 列会话 → 新建 → 发 3 条 → 中途 stop → 刷新页面恢复历史 → 撤销设备后全部拒绝。全部有 `node --test` 用例。

进度：`test/contract.test.js` 7 例覆盖 8 条端点、方法与 AAD 绑定、`limit` 夹取、stop 未确认路径、旧壳双挂；
`test/host-e2e.js` 已在真实宿主上跑通 `session/messages` 与 `session/stop`。字段级事实见 `docs/CONTRACT.md`。
旧壳 `POST create/send/events` 双挂到 N2 结束。

### P1 · 会话管理（8 个，已完成）

`session/rename`、`session/archive`、`session/head`、`session/search`、`session/models`、`session/select-model`、`session/fork`、`session/queue/update`

验收：改名/归档在列表即时反映；搜索命中标题与正文；切换模型后下一条消息用新模型；fork 产生独立会话不共享后续消息。

进度：八条端点全部落地（`session/rename`、`session/search`、`session/fork`、`session/queue`、
`session/archive`、`session/pin`、`models`、`session/select-model`），字段与宿主映射见 `docs/CONTRACT.md` §3.5。
真实宿主实测：rename/pin/fork/models 走通；`session/search` 因本部署 `session-query` 索引
`openAt: never` 回 `501 search-disabled`（宿主如实报错，不是空结果）。PWA 已提供标题就地改名、
抽屉搜索（先本地标题匹配，再回落宿主正文检索）和每行「归档」。

### P2 · 文件与附件（9 个，已完成）

`upload/begin|chunk|finish|abort`、`session/attachment`、`session/file`、`file/read`、`file/stat`、`file/delete`

验收：手机选图上传 → 桌面数据目录出现文件 → 会话里能引用 → 删除后引用失效且不崩。

进度：九条端点已落地（实现 `lib/files.js`，字段 `docs/CONTRACT.md` §3.6）。真宿主实测：上传
880 字节落到工作区、按区间读回字节完全一致、`/etc/hosts` 回 403、`session/attachment` 缺字段回 400。
PWA 抽屉里有「上传文件到工作区」；`file/delete` 只删文件，目录一律 400。

### P3 · 扩展宿主（已完成，9 个，另 10 条 `extension/*` 判定不做）

**已落地**：`ext/list`、`ext/meta`、`ext/grant`、`ext/revoke`、`GET /ext/<slug>/…`（页面托管）、
桥协议 `dsh-extension/1`（`ready` / `request` / `reply` / `close`）、`<stateRoot>/extensions/<slug>/grants.json`。

**判定不做**：`extension/catalog`（3 个）、`extension/dev/packages`（3 个）、`extension/cards`（2 个）、
`extension/action`、`extension/data`。理由：这 10 条是给**原生 App 的管理面**用的（安装包下载、
解压、启停、原生卡片渲染、动作白名单）。PWA 里管理面就是本地目录 + 一个设置页，没有第二个
客户端需要调 HTTP 去管扩展；卡片直接由父页面渲染，不需要宿主往返。

验收：`node test/host-e2e.js` 里 `P3 /ext/ → 200 page-ok`、`ext/meta` 回 `consent: ['host.data']`、
未声明能力 400、`ext/grant` 落盘；`examples/hello-ext` 在真宿主列表里可见可开。

> 这一片是「`hello-dsh` 是否白做」的分水岭：宿主在，扩展页就能跑，只是能力面比原生 App 窄
> （`host.action` / `host.data` / `net.fetch` 只有授权记录，没有兑现路径）。

### P4 · 明确不做（191 个）

`git` 43 / `plugin` 19 / `relay` 11 / `workspace` 10 / `schedule` 10 / `skill` 7 / `channels` 6 / `directory` 4 / `agent-presets` 5 / `credentials` 3 / `approval` 3 / `subagents` 3 / `pet` 3 / `inbox` 3 / `sync` 2 / `remote-computers` 2 / `model-meta` 2 / `llm` 2 / `jobs` 2 / `host-settings` 2 及单例若干。

需要其中某项时：**单独评估并开新分片**，不允许「顺手带上」。git 那 43 个尤其不能碰——它是上游最重的模块，牵动凭据与出网点。

---

## 横向任务

| 编号 | 任务 | 验收 |
|---|---|---|
| T1 | 跨网通道（G3）：Cellular 下连回，自建 WireGuard 或自建 relay，不经第三方 | 关 Wi-Fi 用蜂窝完成一次配对与发消息 |
| T2 | 可搬迁（G6）：换 `DSH_HOME` 起无头宿主，数据根整体搬迁后会话可读 | 搬迁后列表/历史/设备凭证仍在 |
| T3 | 通知：iOS 主屏 PWA 的可行方案（Web Push 需 HTTPS + 可见性限制） | 明确「能做到什么程度」，写进文档而非承诺 |
| T4 | 云端化（可选，属 G6 延伸）：网关跑在美国 VPS，Mac 只做执行端 | TLS 终止点在 VPS 时，明示「VPS 可见明文」或改为端到端到 Mac |

---

## 里程碑

| 里程碑 | 内容 | 门 |
|---|---|---|
| N1 | P0 齐 + 契约文档 + 契约测试 | 上表 8 条全绿；真机走通一次完整回路 |
| N2 | P1 齐 | 会话管理可用，无明显缺失操作 |
| N3 | P2 齐 | 图片/文件能进能出 |
| N4 | P3 齐 | `hello-dsh` 在 PWA 里跑起来 |

N1 是硬门槛：**没过 N1 不要碰 P1/P2/P3**，也不要做 VPS。

---

## 本路线放弃了什么（写在这里防止遗忘）

1. **上游新功能不再自动到手**。作者发版加了卡片/审批/新扩展 API，本项目要自己重写。
2. **接不上桌面正在聊的会话**。手机看到的是自有 `.local/home` 里的会话（除非日后做「接桌面 session API」的桥，那是 S1 的能力）。
3. **作者 App 的扩展生态**。`hello-dsh` 需等 P3 才有宿主；在此之前扩展页只能在原 App 里用。
4. **git / plugin / relay / workspace / schedule 等 191 个端点**。手机上不能管插件、不能看 git、不能配中继。
5. **原插件的加固积累**。上游 76k 行里的边界处理（重投、断流恢复、并发 turn）本项目要重新踩一遍。
