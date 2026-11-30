# 移动端契约（P0）

本文件是 `dsh-mobile-replica` 与手机之间的**唯一协议事实源**。改动端点、字段、错误码，先改这里，
再改 `test/contract.test.js`，最后才动实现。宿主侧的实测结论以 `lib/dsh.js` 注释为准。

- 协议名：`dsh-replica/2`（`public/protocol.js` 的 `protocol`；`/info` 与客户端握手都校验它）
- 传输：逐请求加密信封，AEAD 的 AAD 把**方法 + 路径 + 请求 id + 帧号**一起绑死
- 数据根：`DSH_HOME`；移动私有状态在 `<DSH_HOME>/storages/mobile-replica/`，
  工作区在 `<DSH_HOME>/workspace/`。搬迁只搬 `DSH_HOME` 一个目录即可（见 `docs/RELOCATION.md`）

## 1. 路由于方法

| 端点 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/api/m/v1/health` | GET | 无 | 存活探针，返回 `service` / `version` / `protocol` |
| `/api/m/v1/info` | GET | 无 | 配对标量：`hostId` / `publicKey` / `epoch` / `pairTtlMs` / `clockSkewMs` |
| `/api/m/v1/pair` | POST | 邀请码 | 一次性配对，回 `device` 句柄 |
| `/api/m/v1/sessions` | POST | 设备 | 会话列表 |
| `/api/m/v1/session/new` | POST | 设备 | 建会话，回 `{ id }` |
| `/api/m/v1/session/messages` | **GET** | 设备 | 尾窗口历史 + `hasMore` / `cursor` / `busy` |
| `/api/m/v1/session/send` | POST | 设备 | 发一条用户消息（幂等键 `messageId`） |
| `/api/m/v1/session/stop` | POST | 设备 | 打断当前 turn |
| `/api/m/v1/events/stream` | **GET** | 设备 | SSE，首帧 `snapshot` |
| `/api/m/v1/models` | **GET** | 设备 | 宿主模型目录（可选 `session` 参数原样回带） |
| `/api/m/v1/session/rename` | POST | 设备 | 改名，1–200 字，显式覆盖自动标题 |
| `/api/m/v1/session/search` | POST | 设备 | 正文检索，宿主未开索引时回 `501 search-disabled` |
| `/api/m/v1/session/fork` | POST | 设备 | 派生会话，可选 `atSeq` |
| `/api/m/v1/session/turns` | POST | 所有已配对设备 | 按 `session` 与最多 100 个助手消息 `seqs` 查询已完成轮。含消息时间、可用的 `branchSeq`、宿主用量与已提交的反馈，响应另含 `feedbackAvailable` 和 `canWrite` |
| `/api/m/v1/session/turn-context` | POST | 所有已配对设备 | 按 `{session, seq, offset?}` 读取该轮输入、步骤、工具结果、回复及已记录的模型。每页至多 36 行，每行最多 2,000 字，`next` 可为 null |
| `/api/m/v1/session/feedback` | POST | 日常或完整管理 | `{session, seq, rating, ifVersion, category?, note?}`。首次提交的 `ifVersion` 为 null，更改或撤回须使用已读版本。评价为 positive 或 negative，撤回用 null；冲突返回 409，非已完成回复返回 404 |
| `/api/m/v1/session/queue` | POST | 设备 | 队列条目 `{itemId, action}` |
| `/api/m/v1/session/archive` | POST | 设备 | 归档/取消归档（宿主 workspace 命名空间） |
| `/api/m/v1/session/pin` | POST | 设备 | 置顶/取消置顶（同上） |
| `/api/m/v1/session/select-model` | POST | 设备 | 只切当前会话的模型 |
| `/api/m/v1/upload/begin` | POST | 设备 | 登记一次上传，回 `uploadId` 与片长 |
| `/api/m/v1/upload/chunk` | POST | 设备 | 一片 base64（体积上限 4MB 请求体） |
| `/api/m/v1/upload/finish` | POST | 设备 | 收口落盘，同一 `uploadId` 重发回放结果 |
| `/api/m/v1/upload/abort` | POST | 设备 | 放弃，删暂存 |
| `/api/m/v1/session/attachment` | POST | 设备 | 把完整附件引用挂进会话（透传宿主） |
| `/api/m/v1/session/file` | POST | 设备 | 同 `file/read`，但要求会话存在 |
| `/api/m/v1/file/stat` | POST | 设备 | 大小 / 类型 / mtime |
| `/api/m/v1/file/read` | POST | 设备 | 区间读取，一次 ≤1MB，回 base64 + sha256 |
| `/api/m/v1/file/delete` | POST | 设备 | 只删文件（目录回 400），可选 `session` |
| `/api/m/v1/ext/list` | POST | 设备 | 扩展清单：`slug` / `name` / `version` / 已授权能力 |
| `/api/m/v1/ext/meta` | POST | 设备 | 单个扩展的 manifest、待同意能力、页面 URL |
| `/api/m/v1/ext/grant` | POST | 设备 | 写授权，只接受 manifest 声明过的能力 |
| `/api/m/v1/ext/revoke` | POST | 设备 | 清空该扩展的全部授权 |
| `/ext/<slug>/…` | GET/HEAD | **无** | 扩展页静态资源（HTML/JS/CSS/图片），不走信封 |

旧壳的 `POST /api/m/v1/{create,send,events}` 仍双挂，行为等价于
`session/new`、`session/send`、`events/stream`。**删除版本：N2 结束**（`docs/S2-ROADMAP.md`）。
双挂期内客户端新代码只许用新路径；旧路径仅用于让 `0.1.x` 的 PWA 缓存自更新时不至于白屏。

动词错配一律 `405`，不做「GET 也能写」的兼容；方法在 AAD 里，所以把同一段密文搬到另一个
动词/路径上也解不开（`401`）。

## 2. 信封

写端点（POST）：

```json
{ "id": "<uuid>", "epoch": "<info.epoch>", "device": "<deviceId|devicePublicKey>", "publicKey": "…", "box": "<b64(iv).b64(密文)>" }
```

读端点（GET）用查询串，字段同名；配对请求额外带 `publicKey`（设备临时公钥）。

- AAD = `associated(epoch, method, action, id, frame)`
  - `method`：`'GET'` 或 `'POST'`
  - `action`：`'session/messages'`、`'pair'` 这类**不含** `/api/m/v1/` 前缀的路径
  - `frame`：请求是 `'request'`，响应是帧号 `0,1,2…`（SSE 逐帧递增）
- 明文必须带 `time`；`|now - time| > clockSkewMs` 直接 `409 clock-changed`（客户端收到后
  重新 `connect()` 再重试一次，`public/client.js` 已实现）。
- `epoch` 不匹配 → `409 {code:'epoch-changed'}`，同样是重新握手后重试。
- 重放：同一 `id` 只消费一次；未配对设备读任何设备端点 → `401`；信封坏 → `400`。

## 3. 字段

`session/messages`

- 入参：`{ session, limit? }`，`limit` 缺省 `40`，夹在 `1..200`
- 回包：`{ messages:[{role,text,seq}], hasMore, cursor, limit, busy, stop? }`
- `stop`：`{confirmed:true}` 表示宿主确认了上一轮中断；`{confirmed:false}` 表示只有本地状态机
  记了「已中断（未确认）」，历史里会出现标记，但不阻塞继续发送

`session/send`

- 入参：`{ session, text, messageId }`
- 回包：`{ accepted:true, messageId }`；同 `messageId` 重投返回同一结果，不重复写
- 宿主侧走 `session/prompt`，`mode:'queue'`、`requestId:messageId`

`session/stop`

- 入参：`{ session }`
- 回包：`{ stopped:true }`（宿主确认）或 `{ stopped:false, unconfirmed:true, hint }`（等待超时）
- 超时预算 `REPLICA_STOP_MS` 毫秒，缺省 `5000`；宿主明确拒绝才是 `502`

`events/stream`

- 入参：`{ session }`；`Accept: text/event-stream`，每帧 `data: <信封 JSON>`
- 帧序：`snapshot` → `message|working|delta…` → 流不主动关闭，客户端 abort 即退订
- `snapshot.messages` 是尾窗口；`hasMore` 为真时客户端用 `session/messages` 调大 `limit` 翻页

## 3.5 P1 字段（会话管理）

- `session/rename`：入 `{ session, title }`，回 `{ session, title }`。改名走
  `store.rename()`，**不再受**「只有默认标题才自动覆盖」的限制；自动标题仍走 `store.title()`。
- `session/search`：入 `{ query }`（1–200 字），回 `{ items:[{sessionId, snippet}], hasMore }`。
  宿主只给 `sessionId` + `snippet`（≤240 码点、最多 20 条），标题由客户端回自己的列表取。
  本部署的宿主把 `session-query` 索引配成 `openAt: never`，检索会**报错而不是空结果**，
  网关把它翻成 `501 {code:'search-disabled'}`，让客户端能区分「没命中」与「没开检索」。
- `session/fork`：入 `{ session, atSeq? }`，回 `{ session, from, atSeq }`；宿主不返回编号时回 502。
- `session/queue`：入 `{ session, itemId, action }`（都必填，原样透传宿主 `session/updateQueue`）。
- `session/archive` / `session/pin`：入 `{ session, archived?|pinned? }`，缺省为 `true`；
  非布尔值一律 400。宿主侧分别是 `workspace.archiveSession|unarchiveSession` 与
  `workspace.pinSession|unpinSession`。
- `models`：宿主全局目录，`args` 是空对象（不是 `{request}`）；回包形如
  `{ default:{provider,model}, routableProviders:[…], groups:[{id,name,models:[…]}], session }`。
- `session/select-model`：入 `{ session, provider, model, reasoningEffort? }`。宿主没有
  `session/select-model` 方法，得从 `sessionController.resolveAgent()` 拿 agent 再 `model.select()`；
  服务缺失或能力不足回 502，模型不在目录里回 502 `session/model-unavailable`。

## 3.6 P2 字段（附件与文件）

上传四步（与上游 `lib/mobile/uploads.js` 的 JSON 分支同口径）：

- `upload/begin`：入 `{ name, destPath? }` → `{ uploadId, chunkSize:262144, maxChunkSize:2097152, name }`。
  `name` 里的路径分隔符被剥掉（只留文件名）；`destPath` 相对 workspace 解析，必须已存在且落在允许区。
- `upload/chunk`：入 `{ uploadId, index, data }`。`index` 必须非负整数，**只接受下一片**：
  重发同一片回成功（不推进计数），跳号回 `409 out-of-order`，非法 base64 回 `400`。
- `upload/finish`：入 `{ uploadId }` → `{ path, name, bytes }`，落在 `destPath` 或
  `<stateRoot>/inbox/<YYYY-MM-DD>/`，重名自动加 `-1` 后缀；**同一 `uploadId` 再收一次回放同一结果**
  （网络丢了回包时手机只能重发，不能因此判失败）。
- `upload/abort`：入 `{ uploadId }` → `{ aborted:true }`；之后 chunk/finish 都是 404。

文件读取：

- `file/read`：入 `{ path, offset?, length? }`，回 `{ path, bytes, offset, total, eof, data, sha256 }`。
  区间按**字节**算（UTF-8 一个汉字 3 字节，切在字符中间会切碎），`length` 上限 1MB。
- `file/stat`：入 `{ path }` → `{ path, kind, bytes, mtimeMs, dir }`；`kind ∈ image|text|pdf|file|directory`。
- `file/delete`：入 `{ path }` → `{ removed:true, path }`。**只删普通文件**，目录一律 400；
  越界同样 403。手机端一次误触不该让某个目录连内容一起消失。
- 允许区＝workspace 一个根；相对路径相对 workspace，绝对路径也必须在允许区内，符号链接会
  `realpath` 再判一次。越界 `403`，不存在 `404`，不是普通文件 `400`。

会话附件：

- `session/attachment`：入 `{ session, attachment:{ attachmentId, mediaType, bytes, width?, height? } }`。
  宿主只认完整引用，缺 `mediaType`/`bytes` 会回 `400`（而上游 notes：这类 400 常被客户端吞掉，
  表现成「图没了」，所以网关先自己校验一遍，错误直接说清楚）。

## 3.7 P3 字段（页面托管与桥）

- `ext/list` 的 `items[]` 只含通过校验的扩展：`apiVersion` 必须是 `1`，`slug` 必须匹配
  `^[a-z0-9][a-z0-9-]{0,63}$`，manifest 坏掉的目录直接跳过而不是让整个清单 500。
- `ext/meta` 回 `{ slug, name, version, capabilities, granted, consent, url }`；`consent` 是
  「声明了但还没同意」的能力，`granted` 是已同意的。`url` 形如 `/ext/<slug>/index.html`。
- `ext/grant` 请求 `{ slug, capabilities: [...] }`，回 `{ slug, granted: [...] }`。落盘顺序按
  **manifest 的声明顺序**，不按调用方传的顺序，这样同一集合不会看起来不一样。未声明能力 `400`。
- `ext/revoke` 只清 `grants.json`，不动 `storage`（扩展自己的键值）。
- 静态分支 `/ext/`：只允许 GET/HEAD，其他方法 `405`；路径先拒绝对路径与 `..`，再用
  `realpath` 双向比对（macOS 上 `/var` 与 `/private/var` 是同一目录，只对一侧取 realpath
  会把合法文件判成越界）；响应带
  `Content-Security-Policy: default-src 'self' data: blob: 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'`，
  即扩展页不能自己发网络请求，数据只能经桥。

## 4. 错误码

| HTTP | 场景 |
| --- | --- |
| 400 | 缺信封 / 信封无法解码 / 缺必填字段 |
| 401 | 未配对、指纹不符、密文或 AAD 不匹配 |
| 405 | 动词与路由不符（回 `Allow`） |
| 409 | `epoch-changed` / `clock-changed`（客户端重连后重试一次） |
| 429 | 配对尝试过频 |
| 403 | 路径越出允许区（`file/read`、`file/stat`、`upload/begin` 的 `destPath`） |
| 404 | 文件或上传会话不存在 |
| 413 | 请求体超限（分片 base64 上限 4MB） |
| 501 | 宿主没有这项能力（如 `search-disabled`：正文检索索引未开） |
| 502 | 宿主拒绝或不可用（附带人话提示，不回传宿主原始错误） |

## 5. 宿主侧实测约束

- `session/follow` 的 `request` **不能**带 `assistantStream: false`（strict codec 回
  `gateway/input-invalid`）；要增量才显式写 `true`，否则省略该键。
- `session/list` 的空请求键名是 `_request`；其他方法一律 `request`。
- `session/cancel` 用 `{ request: { sessionId } }`，宿主确认 `ok`，无 turn 时也回 `ok`。

## 6. 桥协议（`dsh-extension/1`）

扩展页在 `sandbox="allow-scripts allow-forms"` 的 iframe 里跑，**没有同源权限**，
也没有设备密钥。父页面与它只用 `postMessage` 说话：

```
host → page   { kind: 'ready', context: { protocol, slug, version, capabilities, device, session } }
page → host   { kind: 'request', id, cap, args }
host → page   { kind: 'reply', id, ok: true, data }
              { kind: 'reply', id, ok: false, error: { code, message } }
page → host   { kind: 'close' }        → host 回 { kind: 'closed' }
```

父页面回消息前校验 `event.source === frame.contentWindow`；扩展页回消息前校验
`event.source === parent`。`id` 由扩展页自增，父页面按 `id` 配对。

能力分两档：

| 档 | 能力 | 说明 |
| --- | --- | --- |
| 装完即有 | `content.read` `card.write` `file.pick` `file.save` `storage` | 全部由父页面兑现，`file.pick` 在浏览器里降级成 `<input type=file>`，`file.save` 降级成 `a[download]` |
| 需同意 | `host.action` `host.data` `net.fetch` | 只记录授权，调用回 `capability-unknown`：这三项需要宿主侧的兑现路径，本路线没做，不假装能跑 |

`storage` 的键在 `localStorage` 里按 `replica-ext:<slug>:<key>` 命名空间隔离，一个扩展看不到
另一个的键。`content.read` 走 `session/messages`，`limit` 上限 200。

`host.action` 里唯一真实存在的是 `chat.draft`（把草稿塞进输入框，不发送）；PWA 侧当前没接，
所以同样回 `capability-unknown`。

## 7. 验收

```bash
NODE=/Applications/ChatGPT.app/Contents/Resources/node
$NODE --test test/*.test.js      # 契约 + 搬迁 + 模型凭据，14 例
$NODE test/host-e2e.js           # 真实 DSH 宿主 + 本地模型夹具，端到端
```

> **events/stream 的收尾语义**：宿主的事件游标在没有活动轮次时会「首帧快照后结束」。
> 网关**不跟着关** SSE —— 保持连接只发心跳（15s 一次 `: ping`），最长 10 分钟后主动收尾，
> 让客户端重连一次避免僵死。客户端把「正常结束」当软重连（静默 300ms 后重连），
> 只有真正的传输错误才显示「连接中断 · 正在重连」。真机踩过的坑：跟着关闭会变成 2 次/秒重连。

## 3.9 执行链与思考过程

`session/messages` 与 `events/stream` 的 `messages` 数组里，`role` 现在有四种：

| role | 字段 | 说明 |
|---|---|---|
| `user` | `text` | 用户原话，纯文本 |
| `assistant` | `text` | 助手正文（客户端按 Markdown 渲染） |
| `thinking` | `text`（≤1200 字） | 该轮的思考摘要，客户端默认折叠 |
| `tool` | `name`、`phase`、`callId?`、`brief?`、`isError?` | 工具调用链 |

`tool` 行按 `callId` 配对：`phase:'start'` 是调用（`brief` = 参数摘要，≤240 字），
`phase:'end'` 是结果（`brief` = 输出摘要，≤400 字，`isError` 表示失败）。
没有 `callId` 的行（宿主个别工具不给）就单条渲染，不配对。

实时流另有三种帧：`thinking`（思考增量）、`tool-live`（`{name}`，正在调用哪个工具）、
以及原有 `delta` / `draft` / `working`。

体积是刻意的：手机上只看「做了什么、成没成」，完整参数和输出留在 Mac 上看。

## 3.10 图片

发送：`session/send` 的 `images: [{ mediaType, data(base64) }]`（最多 4 张，单张 base64 ≤ 11MB）。
宿主把它当 `content` 块收 —— `session/prompt` 的 `content:[{type:'text'},{type:'image',mediaType,data}]`。
**不要走 `session/attachment`**：宿主那个方法叫「读回图片字节」，不是「发图片」，传进来只会
502（本轮踩过：合成附件引用被拒，会话里什么也没出现）。

读取：`attachment/get` 的 `{ attachmentId: 'sha256:<64hex>' }` → `{ data(base64) }`。
同机直读 `<DSH_HOME>/attachments/v1/objects/<前两位>/<完整哈希>`，不问宿主。
`session/messages` 里的图片条目形状是 `{ role:'image', attachmentId, mediaType, width, height }`。

## 3.11 命令、文件列目录、审批

- `command/run`：`{ session, line }`，`line` 必须以 `/` 开头。走宿主 `commands.execute`
  （`{agentId, line, submittedAttachments: []}`），**不发给模型**，执行结果随事件流回来。
  `session/send` 里恰好只有一个以 `/` 开头的文本块时按同一口径处理。
- `session/send` 可带 `modelSelection: { provider, model, reasoningEffort? }`：只作用于这一发。
- `file/list`：`{ path }`，只列一层，目录优先，最多 200 条；越界 403。
- `approval/list`（GET）：`{ items: [{ id, session, tool, reason, createdAt, expiresAt }] }`。
- `approval/respond`：`{ id, outcome }`，`outcome ∈ allowed-once | rejected`；编号失效 409。

审批靠宿主进程内的 `approval/request` waterfall 钩子：手机最近一分钟内有请求流过（说明在看在用）
就由手机作答，否则立刻 `next()` 交回桌面。握手上限 90 秒，超时同样交回 —— 不然一次工具调用会白等。


## 3.12 图片、附件与工作区（0.9.0 修的三处）

**图片块的形状**：会话事件里 `content[].type === 'image'`，引用在 `content[].attachment` 里——
`{ attachmentId, mediaType, width, height, bytes, name }`。老实现只读扁平的 `part.attachmentId`，
结果桌面会话里的图片一张都解析不出来（手机端表现为"看不到图"）。两种形状现在都认。

**附件字节在哪**：对象库在 `<宿主 home>/attachments/v1/objects/<前两位>/<64hex>`。
插件挂进桌面宿主时，宿主 home 是 `~/.dsh`，和我们自己的沙箱 `REPLICA_DATA/home` 不是一个地方，
所以 `attachment/get` 按候选目录依次探测（sandbox → 宿主 home），谁有这个对象就用谁。

**工作区**：`storages/workspace.json` 里 `tables.workspaces[*].path` 才是 agent 真正在看的目录
（`global.defaultWorkspaceId` 优先）。插件启动时读它作为 `file/*`、`upload/*` 的根，
否则手机上"上传成功"的文件会落在沙箱里，agent 找不到。

**置顶/归档**：权威来源是同一份 `workspace.json` 的 `global.pinnedSessionIds / archivedSessionIds`，
网关自己的 `store.mark()` 只做兜底。`GET sessions` 每行返回 `pinned/archived`。

**版本号**：`health.version` 从 `package.json` 读，不再手写。判断"宿主是不是旧代码"要用路由探测
（`POST file/list` 在旧代码上回 404 `接口不存在`），不要比较版本字符串——手写版本号骗过一次。


## 3.13 工作区、模型别名与审批动词（0.9.1）

**workspace/list（GET）**：直接读宿主 `storages/workspace.json`，返回
`{ items:[{id,name,path,default}], defaultId, roots }`。手机端「在哪个项目里新建对话」就是这份列表。

**session/new 带 cwd**：`{ cwd }` 必须是 `roots` 里登记过的目录或其子目录，否则 403
`这个目录不在登记过的工作区里`。没带 cwd 就用插件启动时的默认工作区。手机不能拿这个接口当跳板写任意目录。

**模型字段别名**：`session/select-model` 同时接受 `model` / `modelId` 与 `provider` / `providerId`。
宿主的 `modelCatalog` 返回的条目字段名是 `id`，页面以前只读 `model` 会拿到 undefined，
submit 出去就是 400「缺少模型名」——两端都要宽容，不然换一个宿主就断。

**审批动词**：`approval/list` 只认 GET，`approval/respond` 只认 POST。客户端以前把 list 也发 POST，
网关按 405 挡回，而页面把错误静默丢了，表现成「审批永远不出现」。轮询失败至少提示一次。


## 3.14 桌面设置页与扫码配对（0.10.0）

**明文、只认回环**（不套加密信封，因为打开页面的是 Mac 本机的浏览器，没有设备身份）：

| 路径 | 方法 | 用途 |
|---|---|---|
| `/m/settings.html` | GET | 设置页本身（静态文件，和壳一起发） |
| `/m/panel/status` | GET | 版本、hostId、工作区、已配对设备、局域网地址 |
| `/m/panel/release` | GET | 检查自己仓库的 GitHub 稳定版。`?force=1` 绕过结果缓存，并发请求共用一次查询。失败时标记 `unavailable` |
| `/m/panel/release/notice` | GET | 读取本机的检查结果、该版本的略过状态和安装进度 |
| `/m/panel/release/dismiss` | POST | 用 JSON `{version}` 略过本机当前检测到的新版聊天提醒，手动安装入口仍可用 |
| `/m/panel/pair` | POST | 生成一次性配对码 + 二维码 SVG（5 分钟） |
| `/m/panel/access` | POST | `{id, tier}` 保存该设备的访问权限 |
| `/m/panel/revoke` | POST | `{id}` 撤销一台设备 |

非回环请求一律 403 `设置页只允许在本机打开`。这几条路由必须排在 `/m/` 静态资源分支**之前**，
否则会被当成找不到的静态文件（踩过一次）。

桌面安装版的二维码使用固定手机入口 `https://dsh.sunsetfield.xyz/m/#pair=<配对码>`。iPhone 可在现有主屏幕图标内扫码。仅在局域网运行的开发宿主会使用本机局域网地址。桌面侧栏的「手机网关」直接显示设置；本机也可用 `sh scripts/settings.sh` 自动发现宿主端口并打开同一页面。

**多台 Mac**：手机把配对身份按 `hostId` 存在 IndexedDB（`device` store 的 `hosts` 键），
「设置与工具 → 切换 Mac」可在多台之间切换；配对成功自动记入，切换即重建连接、重读会话。


## 3.15 桌面手机网关页面

客户端模块通过宿主的 `slots` 服务注册侧栏入口和主页面。

| 槽位 | id / key | 内容 |
|---|---|---|
| `sidebar.panellist` | `mobile-replica`，顺序 31 | 「手机网关」和鲸鱼图标 |
| `main` | `mobile-replica` | 设备配对、访问权限和本机连接信息 |
| `shell.overlay` | `dsh-mobile-replica-release-notice` | 桌面各页的新版提醒，提供安装和按版本略过 |
| `plugins.detail.actions` | `dsh-mobile-replica-release` | 本插件有新稳定版时显示发行说明，受支持的桌面 profile 同时提供安装按钮 |

选择侧栏条目后，宿主将主区域切换到网关。选择会话或其他侧栏条目可离开。主区域与本机 `/m/settings.html` 共用同一套设置界面。设备权限通过 `POST /m/panel/access` 保存，撤销前可在设备行内确认或取消。

## 手机选择电脑目录

这三项均为加密 POST，要求设备具有「完整管理」权限。

| 接口 | 入参和结果 |
|---|---|
| `workspace/directories` | 手机打开时传 `path: "/"`，兼容旧调用时省略路径仍表示主目录。可传 `showHidden` 和 `after`。返回 `path`、`parent`、`home`、本页 `folders` 和下一页游标 `next`。Windows 的 `/` 返回 `roots: true` 及实际盘符，具体目录的 `crumbs` 保留盘根或 UNC 共享根。 |
| `workspace/create-directory` | 传已存在的父目录 `path` 和单个文件夹名 `name`，返回新目录的完整路径。和已有条目重名返回 409。 |
| `workspace/register` | 传最终确认的 `path`，按实际目录向宿主登记或复用已有工作区。仅浏览或新建文件夹不会登记。 |


## 跨电脑推送与桌面更新

网关在推送正文中附上自己的 `hostId`。手机按电脑登记推送订阅，原主作用域已登记的订阅继续服务对应电脑。点击后访问 `/m/open/<sessionId>?computer=<hostId>`，通过已保存的配对打开指定电脑。只带会话编号的历史通知沿用原先的处理方式。

本机 `GET /m/panel/release` 返回最新稳定版和 `canUpdate`。`POST /m/panel/update` 接受 JSON 中的 `version`，仅允许安装自己仓库的最新稳定版。`GET /m/panel/status` 中的 `update` 提供当前步骤、错误和日志。局域网与公网入口仅向手机提供会话功能。
