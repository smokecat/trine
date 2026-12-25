# trine 协议事件与字段需求清单

> 协议与界面行为参考；以 packages/core 的 schema 和三端实现为准。
> 由 Web 客户端界面原型逐屏推导：界面要显示什么 → 协议要携带什么。是 scaffold-core
> 设计 `packages/core` 消息帧 schema 的输入——本清单描述需求语义，不约束帧的最终命名与编码。
> 约定：以下均为 E2E 密文信封内的明文 payload（client ↔ agent），另标注 † 的是服务端可见的路由/元数据字段（零知识边界）。

## 0. 信封与通用字段

每帧通用：

- `type` — 事件类型（下文各节）
- `sessionId`† — 路由用（服务端需要按会话路由/补发，不可加密）
- `machineId`† — 路由用
- `seq`† — 单调序号，断线补发与去重的依据（服务端存密文 + seq）
- `ts` — 事件时间戳（心跳/耗时计算的基准）

> 开放：seq 由谁分配（agent 发出方分配，服务端只校验单调）；client→agent 上行同样带 seq。

### 0.1 在线侧聊

普通消息使用上述可重放的 `relay`。侧聊需同时收到中转的 `machine.status.liveRelay` 和引擎的 `capabilities.sideChat`。它使用独立的 `live` 帧，旧端不识别时不降级为普通消息。

- 外层只有帧类型、`machineId`†、`deviceId`†、nonce 和密文。中转按连接身份核对发送者，定向转给在线对端，不写库、不更新序号、不排队补发、不推送。
- 两端用配对密钥加解密，核对内外层帧类型、机器、设备和方向。请求 ID、会话 ID、问题、上下文、应答均在密文中。
- 每轮 `side.hello` 用全新请求 ID，`side.ready` 给出 15 秒有效的一次性随机令牌。只有同一设备匹配 ID 和令牌的首个 `side.ask` 能启动调用。agent 断线清空令牌和调用。
- `side.delta` 按序显示进度，`side.done` 用完整答案收尾，`side.error` 只给通用提示。每 10 秒发送 `side.keep`，只接受递增心跳。关闭发 `side.cancel`，30 秒未收到心跳或单轮达到 3 分钟也停止。每个 agent 最多并行 3 个侧聊请求。
- 主会话快照与侧聊历史各自上限 40 条和 24,000 个 UTF-16 码元，每个问题上限 8,000，回答上限 32,000。Web 只保留面板内存状态，agent 每轮重新调用同一引擎，没有可恢复的侧聊会话。

## 1. 聊天视图

### 1.1 流式回复

- `assistant.delta` — 文本增量：`{ text }`（token 级，SDK includePartialMessages）
- `assistant.done` — 一条 assistant 消息完成：`{ messageId, text, command? }`（终态覆盖，防乱序）
  - `command?: string`（agent ≥ 0.12.0）— 本条是本地斜杠命令（`/usage`、`/cost` 等，CLI 直接输出、不调模型）的输出：值是命令名（不带 `/`，不知道时为空串），text 是去掉 ANSI 的纯文本。来源：SDK 合成的 assistant 消息带 `local_command_source`（类型定义里没有的字段）；命令名取本轮推送的用户消息。client 按命令卡渲染（等宽原样，`/usage` 解析成用量进度条），不当 Markdown；紧跟的 0 轮、0 工具的 `run.done` 不出完成卡。历史回看里没有这类输出：SDK 的 `getSessionMessages` 不返回转录里的 `system/local_command` 行
- `thinking.start` / `thinking.delta`? — 原型只显示「思考中…」占位，MVP 可只要 start 信号，不传 thinking 正文
- `user.message` 回显 — 多客户端设备时，别的设备发的消息本设备也要看到；带附件时附 `attachments`（引用，见 §1.9）

### 1.2 工具调用卡（原地更新）

- `tool.start` — `{ toolUseId, toolName, argSummary, filePath?, argDetail? }`
  - argSummary：单行摘要（Bash→命令、Edit→文件路径），由 agent 端生成，避免 client 理解每种工具的参数结构
  - filePath（agent ≥ 0.20.0）：Read / Write / Edit / MultiEdit / NotebookEdit 的完整路径（argSummary 会把长路径缩成 `…/a/b`），
    client 据此打开文件预览（§1.10）。history 的 tool 条目同样带。旧 client 忽略
  - argDetail（agent ≥ 0.25.0）：完整参数原文（Bash / Codex Shell 的命令，WebFetch 的 URL、WebSearch 的查询、
    Grep / Glob 的模式），保留换行，上限 16000 字符（超出截断并在尾部写明原长）。只在 argSummary 看不全原文
    （被压成单行或截断）时带；Codex 被识别成 Read 的命令也带原命令。Agent / Task 的 argDetail 是写给子 agent 的 prompt。
    client 展开工具卡时显示、可复制。history 的 tool 条目同样带。旧 client 忽略
  - subagent（可选，旧 client 忽略）：子 agent 卡的附加信息 `{ agentType?, background?, state?, nickname?, model?, agentId? }`。
    同一 toolUseId 可以重发 tool.start 只为更新它，client 按字段合并、结果与子树保留。state 取值
    pending / running / completed / failed / stopped / interrupted / shutdown / not_found / ended / unknown（Codex 的 CollabAgentStatus 一一对应；
    ended = 只知道已结束、不知成败，如子转录 meta.json 的 finished）。历史页对已有卡片的 subagent 状态是对账来源：client 用它修正缓存，
    但已是最终状态的不被改回运行中 / 状态未知。permission.request 另有可选 `subagentId`：来自子 agent 但对不上派生卡时的子 thread id
- `tool.end` — `{ toolUseId, status: ok|warn|error, durationMs, resultSummary, outputPreview, subagent? }`
  - resultSummary：单行（`✓ +9 −2` / `⚠ 1 failed · 3.5s` 的数据源：exit code、diff stat、耗时）
  - outputPreview：尾部截断的输出文本（阈值待定，~2KB），展开查看用
  - 子 agent：tool.end 表示「启动它的工具调用返回了」，不表示子 agent 结束。后台启动时带 `subagent.background: true`，
    后台子 agent 结束时 agent 再发一帧同 id 的 tool.end 收尾并带 `subagent.state`；运行中的状态由 client 从 `bgtask.snapshot` 派生。
    history 的 tool 条目回填最终状态，没有结束证据时 `state: unknown`

### 1.3 心跳 footer

- `run.heartbeat` — 周期（1s？运行中才发）：`{ runElapsedMs, currentTool?: { toolUseId, name, elapsedMs }, silentMs, phase: run|tool|wait }`
  - 备选：不发心跳帧，client 本地根据最近事件时间自行计时（省流量，但「无输出秒数」在断连时会失真）→ **倾向 agent 发**，频率可降到 2-5s
- `run.state` — 会话运行状态迁移：`{ state: idle|running|waiting_permission|error|stopped, … }`（列表页状态 pill 同源）

### 1.4 权限卡

- `permission.request` — `{ requestId, toolName, input（完整参数，Bash 即完整命令）, suggestions?（SDK canUseTool 提供的建议）, requestedAt }`
- `permission.respond`（client→agent）— `{ requestId, verdict: allow|deny, updatedInput?（改参数后批准）, remember?: { scope: session, pattern } }`
- `permission.resolved` — 多设备同步：谁批的、结果（别的设备把卡片置为已响应）
- `permission.invalidated` — agent 重启/run 中止导致 pending 请求失效：`{ requestId, reason }`
- 派生需求：等待时长 = now − requestedAt，client 本地算，无需专门字段

### 1.5 输入与排队

- `input.send`（client→agent）— `{ clientMsgId（幂等去重）, text, attachments? }`；带附件时 text 可以为空（见 §1.9）
- 排队语义：**会话运行中**由 agent 端排队（回执 `input.queued`）；**agent 离线**由 server 排队†（server 只见密文帧 + 目标，回执由 server 发 `input.parked`？）
  - 开放：两级排队的回执如何区分显示（原型统一显示「已排队」+ 不同副文案）
- `input.recall`（client→server/agent）— 撤回排队消息：`{ clientMsgId }`
- 回显时机（agent ≥ 0.15.0）：排队中的消息在**出队开始执行**时才回显 `user.message`（此前入队即回显，client 收到回显就当已确认，撤回入口永远不出现）
- Web 的待发送区分开统计等待发送确认和已收到 `input.queued` 的消息。执行回显或同一用户消息的转录确认到达后，输入进入会话记录，旧排队回执不能使它重新排队。
- `input.cancelled`（agent→client，agent ≥ 0.15.0）— 排队消息没执行就离开了队列：`{ clientMsgId, reason: recalled | stopped | closed }`。撤回成功、停止任务清队、会话关闭时发；撤回没赶上不发（回显已先到）
- `run.stop`（client→agent）— 停止当前任务；agent 回 `run.state: stopped` + 已产出内容保留

### 1.6 完成卡

- `run.done` — `{ durationMs, costUsd, toolCount, permissionCount, turns? }`
  - costUsd 来源：SDK result message 的 total_cost_usd

### 1.7 历史回看（agent 读本机转录，按需拉取）

relay 默认保留 7 天内经 trine 中转的事件。对于终端创建、配对前或超出留存期的会话，
Web 按决策 D8 向 agent 读取本机转录。打开会话时，若尚未缓存历史页且 agent 在线并支持回看，
Web 在请求 relay 补发的同时请求最新一页，最多 60 条。已有历史页的打开会话遇到
`sync.done.more: true` 时会提前取一次最新页。短补发结束后，若仍有发送中或排队中的输入，
也会取一次最新页核对，弥补 agent 断线期间回显未到达 relay 的情况。再次打开缓存会话或
agent 恢复在线时也做同样的检查。同一会话复用进行中的读取，不轮询、不自动重发输入。

- `session.history.request`（client→agent，会话级）— `{ reqId, before?, limit?(1..500), omitToolDetails?, omitToolSummaries?, toolSummaryIds? }`。
  `before` 是上一页响应给的不透明游标，省略即最新一页。若 agent 声明 `historyDetails` 能力，
  Web 可请求省略部分工具详情，展开时再发 `session.history.detail.request`。
  当 agent 同时声明 `historyToolSummaries` 时，Web 在紧凑页请求中附加 `omitToolSummaries: true`。
  同一页内相邻的已完成普通工具可再省略卡头，标记 `summaryOmitted: true`，`argSummary` 留空，
  不发 `filePath` 和 `resultSummary`。保留 id、名称、状态、时长和时间，供去重、分组和警告计数。
  运行中、失败和子 agent 卡头照常发送。旧版客户端不请求此选项，旧版 agent 不声明能力。
- 展开工具组或分隔线使卡片单独露出时，Web 用 `toolSummaryIds` 批量读取缺少的卡头，
  每次 1 至 100 个 id，每个最多 512 字符。更长的 id 随历史页内联卡头。此模式优先于分页参数，
  只返回匹配的工具，仍省略可按需读取的详情。若字节限制触发 `hasMore`，仅重取缺少的 id。
  Web 只原位填充工具，保持分页进度。已取回的卡头随时间线缓存，agent 降级后可从普通历史页补齐。
  补发中先更新预览，按序提交后才持久化。实时事件和 relay 补发格式不变。
- `session.history.response`（agent→client，**只发给请求方设备**）— `{ reqId, items[], hasMore, nextBefore?, error? }`。
  读取出错（agent ≥ 0.29.1）回空页带 `error{message}`，不发会话级 `error.fatal`，client 可重试。
  会话找不到时返回空页。`items` 按转录顺序从旧到新排列，包含 `user{id,text,attachments?,origin?,ts}`、
  `assistant{id,text,ts}` 和 `tool{id,toolName,argSummary,filePath?,argDetail?,status?,durationMs?,resultSummary?,outputPreview?,subagent?,detailsOmitted?,summaryOmitted?,ts}`。
  每页条目预算为 512 KiB，
  超出时减少条数并设置 `hasMore`。加密后的响应进入 relay 补发存储。
- `machine.info.historyTextChunks` 为真时，Web 在请求历史页时传入 `textChunks: true`。
  用户和助手长消息先发最多 8192 个 UTF-16 码元，附带 `historyText{total,version}`。
  旧客户端或旧 agent 仍显示截断提示。新版可识别旧缓存的提示，使用偏移 0 重新读取首段。
  消息可见时，Web 通过 `session.history.request.textRange{kind,id,offset,total?,version?}`
  续读，每次最多 32768 个码元，避免切开代理对。正偏移必须带总长度和全文版本。
  定向应答的 `textChunk` 包含以上定位字段及 `text`，`items` 为空，不改变历史翻页游标。
  仅在版本、长度、偏移都匹配时追加，已加载的部分随时间线保存，重连后可继续。
  续段同样经过加密和补发存储，增加传输量与本地缓存占用。全文到齐后可复制或导出该条消息。
- Web 按转录顺序、条目标识和翻页游标合并历史与实时事件。点「加载更早」先展开本地条目，
  每次最多 100 条。展开完且补发结束后，若 `hasMore` 为真，可向 agent 请求更早的一页。
- agent 将同一会话的历史页、工具详情和子转录读取放在独立队列中串行执行，发送、停止和审批
  可同时进行。回退或删除成功后，在途的旧结果和详情缓存失效。部分引擎仍会读取完整转录。

### 1.8 回退（rewind，agent ≥ 0.9.0）

对应 Claude Code `/rewind`：回到某条用户消息发出之前，可选「代码 + 对话」「只回退对话」「只还原代码」。

- `user.message` 增加可选 `uuid` — 这条消息在本机转录里的 uuid（与历史回看 user 条目的 id 同源），
  回退以它指认目标；client 也用它与历史页去重。旧 agent 不带，client 退回用 messageId
- `session.rewind.preview`（client→agent，会话级）— `{ reqId, targetMessageId }`，不改任何东西
- `session.rewind.preview.response`（agent→client，**只发给请求方设备**）—
  `{ reqId, ok, error?, text?, conversation?: { available, reason? }, files?: { available, reason?, filesChanged?, insertions?, deletions? } }`；
  `text` 是目标消息原文。目标是第一条消息时对话不可回退；没有文件快照时代码不可还原
- `session.rewind`（client→agent，会话级）— `{ reqId, targetMessageId, mode: both|conversation|code }`
- `session.rewind.response`（agent→client，只发给请求方设备）— `{ reqId, ok, error?, text?, files?: { filesChanged, insertions, deletions, skippedLinks? } }`
- `session.rewound`（agent→client，会话级广播）— `{ targetMessageIds[], mode, filesChanged? }`；
  `mode` 不是 `code` 时 client 把时间线从目标消息起（含）截掉，`targetMessageIds` 里任一 id
  （转录 uuid / clientMsgId）能对上本地条目即可；都对不上就清空时间线重拉历史。成功的回退先广播再应答
- 失败码 `busy | not_found | invalid | unavailable | io`：运行中、等待批准、有排队消息或有后台任务 → `busy`；
  目标不在当前对话主链上 → `not_found`；不是用户消息、或回退对话到第一条消息之前 → `invalid`；没有文件快照 → `unavailable`
- `targetMessageId` 可以是转录 uuid，也可以是实时回显的 messageId（agent 进程内能映射回 uuid）
- agent 实现：所有会话开启 SDK `enableFileCheckpointing`，代码经 `Query.rewindFiles()` 还原（会话没有子进程时
  临时起一个不发消息的 query）；对话经下次起 query 时的 `resumeSessionAt` 截断。截断点存在 `~/.trine/state.json`，
  直到新分支上收到第一条回复才清除，期间历史回看按它截掉被撤的尾巴。`both` 先还原文件，失败则对话不动
- 互操作：旧 agent 不认识这些 type，client 按 `agentVersion ≥ 0.9.0` 决定显不显示入口；旧 client 丢弃
  `session.rewound`，时间线保留已回退的消息，刷新历史后恢复正确

### 1.9 附件（agent ≥ 0.11.0）

- 字节不走 E2E 帧。发送端为每个附件生成随机 key，用 libsodium secretstream（XChaCha20-Poly1305，
  64KB 分块，最后一块 FINAL）加密成 `header(24B) ‖ chunks…`，经 HTTP 上传到 relay：
  - `POST /blobs`（bearer token，请求体为密文）→ `{ blobId, size }`；超过 `TRINE_BLOB_MAX_BYTES` 回 413
  - `GET /blobs/:id` → 密文；不存在或已过期回 404
  - `GET /blobs/config` → `{ maxBytes, ttlMs }`
  任一已认证设备都能读写任一 blob（relay 单一所有者；blobId 为 128 位随机数，内容只有持 key 的一方能解）
- 引用 `AttachmentRef = { name, mime, size, kind: image|file, blobId, key }`，放在 `input.send.attachments`
  与 `user.message.attachments`（每条至多 32 个；默认上限 10 个 / 64MB 由 client 设置）。
  历史 user 条目的 `attachments` 可能不带 `blobId/key`（CLI 里直接粘贴的图片只在转录里）
- agent 收到 `input.send` 后先下载、解密、落盘（`<home>/uploads/<会话>/<消息>/`），再入队；这一步在命令链外、
  按会话保序。失败回 `input.rejected { clientMsgId, reason }`（没进队列也没进去重表，client 标失败、可原样重试）
- 交给 SDK：png/jpeg/gif/webp、原始 ≤ 3.75MB、长边 ≤ 2000px 的图片作为 image 内容块（类型以文件头为准）；
  其余在文字末尾附 `<attached-files>` 路径清单，由 Claude 用 Read 读取（会话的上传目录在 `additionalDirectories` 里）。
  历史回看时按 manifest 还原附件列表并去掉路径清单
- `attachment.fetch.request`（client→agent，会话级，不拉起会话进程）— `{ reqId, messageId（转录 uuid）, index }`；
  `attachment.fetch.response`（只发给请求方）— `{ reqId, ok, attachment?, error?: { code: not_found|io|unavailable, message } }`。
  agent 从本机副本（有 manifest）或转录里的图片块重新加密上传，返回新引用。client 在 blob 404 或没有引用时使用
- 互操作：旧 agent 丢弃 `attachments` 字段、拒收空 text 的 `input.send`，client 按 `agentVersion ≥ 0.11.0` 决定给不给附件入口

### 1.10 文件查看（agent ≥ 0.20.0）

在会话里浏览、预览 agent 机器上的文件（只读）。两个请求都是会话级、不拉起会话进程、应答只发给请求方：

- `fs.list.request { reqId, path? }` → `fs.list.response { reqId, ok, path?, root?, entries?, truncated?, error? }`
  - `path` 省略 = 会话 cwd；可以是绝对路径、`~` 开头或相对 cwd 的路径。`path` 是解析后的绝对路径，`root` 是命中的根目录
  - `entries: [{ name, type: file|dir|other, size?, mtime?, denied? }]`，目录在前、按名字排，至多 2000 条（超出置 `truncated`）。
    符号链接按目标报类型；`denied` = 列出但不能打开：密钥类条目不带 size / mtime，指向范围外的链接与断链只给名字（type `other`）
- `fs.read.request { reqId, path }` → `fs.read.response { reqId, ok, file?, error? }`
  - `file: { path, root, name, size, mtime, mime, kind: markdown|text|pdf|image|binary, blobId, key }`：内容同附件（§1.9），
    agent 用一次性 key 加密后上传 relay blob，引用随应答返回；单文件上限 20MiB（`machine.info.files.maxBytes`）
  - kind 先看扩展名，文本类扩展名与未知扩展名再嗅探前 8KB（无 NUL 且是合法 UTF-8 → text，否则 binary）
- 错误码：`not_found | denied | too_large | is_dir | not_dir | io | unavailable`
- 范围：会话 cwd 及其子目录，加上信任目录：agent 环境变量 `TRINE_FILES_ALLOW`（`:` 分隔的绝对路径或 `~` 开头的路径），
  以及 `<home>/files.json` 里的列表（agent ≥ 0.24.0，见下文 `files.trust.*`）。往上浏览不另设限制，范围外的请求回 `denied`。请求路径先按字面判断范围
  （范围外直接 `denied`，不碰文件系统），再按 realpath 判断一次（挡符号链接逃逸）；不存在的路径要最深的已存在祖先在范围内才回
  `not_found`，否则也是 `denied`（不能经指向范围外的链接探测文件是否存在）。密钥类判断对字面路径与真实路径都做，目录名不分大小写。
  读文件用 `O_NONBLOCK | O_NOFOLLOW` 打开（命名管道不会挂住），打开后再解析一次路径、比对 inode，检查之后被换掉的回 `denied`。
  密钥类文件始终拒绝，不能配置放开：`.env` / `.env.*`（`.env.example` 等模板除外）、`*.pem` / `*.key` / `*.p12` / `*.pfx` 等、
  `id_rsa` 等 SSH 私钥、`.netrc` / `.npmrc` / `.pypirc` / `.pgpass` / `.git-credentials`、`credentials*.json`，
  路径中任一段是 `.ssh` / `.gnupg` / `.aws` / `.git` / `.docker` / `.kube` 的，agent 自己的 home，以及 `/proc` / `/sys` / `/dev`（0.24.0 起）
- `denied` 的 `error.reason?`（0.24.0 起）：`out_of_scope`（不在会话 cwd / 信任目录之内，client 可提供信任入口）或
  `sensitive`（上面这些不可覆盖的拒绝）
- `machine.info.files?: { maxBytes, roots?, home? }` — 有 = 支持；`TRINE_FILES=off` 时不带，请求回 `unavailable`。
  `roots: { path, source: 'env' | 'trusted', addedAt? }[]`（0.24.0 起，有 = 支持信任目录），`home` 是 agent 用户的 home，
  client 用来对「信任 home 或其上级」加强提示
- 信任目录（机器级，0.24.0 起）：`files.trust.add { reqId, path }` / `files.trust.remove { reqId, path }` →
  `files.trust.response { reqId, ok, path?, error?: { code: invalid | not_found | denied | limit | not_trusted | failed, message } }`，
  只回请求方；成功后广播 `machine.info`。add 要求绝对路径或 `~` 开头、存在且是目录、不是 `/`（字面与真实路径）、不是密钥类；
  重复加或已在 `TRINE_FILES_ALLOW` 里算成功；最多 64 个。信任目录每次请求按当前真实路径复查，之后被换成指向 `/` 或密钥类目录的链接就不再当根；`roots` 最多 256 条（过长的 `TRINE_FILES_ALLOW` 截断）。remove 按存下的路径匹配，`TRINE_FILES_ALLOW` 来源的回 `not_trusted`
- 文件书签（机器级，0.30.0 起，存 `<home>/bookmarks.json`）：`machine.info.files.bookmarks: { path, kind: 'dir' | 'file', addedAt? }[]`
  （有 = 支持，新加的在前，最多 50 个）。`files.bookmark.add { reqId, path, kind }` / `files.bookmark.remove { reqId, path }` →
  `files.bookmark.response { reqId, ok, path?, error?: { code: invalid | failed, message } }`，只回请求方；成功后广播 `machine.info`。
  path 须为绝对路径，agent 规范化（`.`/`..`、末尾 `/`）后存；重复加移到最前；超出丢最旧的；remove 不在列表里也算成功。
  书签不扩大可浏览范围，agent 不查路径是否存在。client：没有 `bookmarks` 的旧 agent 退回存本设备 prefs；
  有了之后把本设备的旧书签从最旧的开始补传（agent 已有的跳过），成功的从 prefs 删掉
- client：入口是工具卡的预览按钮（`filePath`）、消息里像路径的行内代码与相对链接、会话菜单「浏览文件」；按 `machine.info.files` 有无决定显示。
  html 只显示源码；svg 只经 `<img>` 显示；PDF 放进 `<iframe>`（Blob 强制 `application/pdf`，静态响应的 CSP 因此带 `frame-src 'self' blob:`）

## 2. 会话列表

- `session.list`（client→agent 请求 / agent 推增量）— 每条：
  `{ sessionId, title, state, lastEvent（单行摘要）, lastActivityAt, cwd, model, permissionMode, costUsd }`
- `session.created` / `session.updated` — 列表增量更新（标题生成、状态迁移、成本累计）
- `session.create`（client→agent）— `{ cwd, model, permissionMode }`（新建表单字段；cwd 默认值 = 该机器 defaultCwd，见 §6；model / permissionMode 默认值取 client 设置「新会话默认值」，初值 opus[1m] / bypassPermissions；model 可为家族别名如 opus、opus[1m]；permissionMode 含 bypassPermissions 档，UI 改选时两击确认）
- 标题：首条消息时先用首条用户消息占位；引擎自动起的标题（agent ≥ 0.29.0）随 `session.updated` 推送，client 不用重新列会话。Claude Code：每轮结束时 agent 查一次转录里的正式标题（`/rename` 的标题或自动生成的 aiTitle），没有就隔 5 秒再查一次，拿到后该会话不再查；有待落盘的用户标题时不查。Codex：agent 收到 app-server 的 `thread/name/updated` 即广播

### 2.1 会话元数据字段扩展（session-list-v2，2026-09-25）

SessionMeta 新增**可选**字段（旧 agent 不发、旧 client 收到会被 schema strip，双向兼容）：

- `archived?: boolean`、`archivedAt?: Timestamp` — 归档标记，来源是 agent 的 `~/.trine/sessions.json`（见 DECISIONS D12），省略 = 未归档
- `createdAt?: Timestamp` / `gitBranch?: string` / `firstPrompt?: string` — 来自 SDK 会话信息（创建时间、会话结束时的分支、首条有意义的输入），供搜索与分组
- `lastEvent` 语义不变

- `headless?: boolean`（session-ux，2026-10-20）— 非交互会话：转录里第一条带 `entrypoint` 的行是 `sdk-cli`（`claude -p`）或 `sdk-py`（Python SDK）。终端交互（`cli`）与 trine 自己开的会话（TS SDK，`sdk-ts`）都不算。agent 读转录开头判定、按 sessionId 缓存；省略 = 不是 / 不知道 / 旧 agent。client 把它与「cwd 在系统临时目录下」一起归为临时会话，列表默认隐藏
- `live?: boolean`（live-sessions，agent ≥ 0.10.0）— 会话当前在 agent 上有子进程，占一个活跃名额（上限见 `machine.info.maxSessions`）。子进程拉起（新建 / resume）与关闭（空闲回收、满额腾位、归档、切目录）后都会广播一次 `session.updated`；归档会话时若它不忙且没有后台任务，顺带回收子进程；省略 = 没有 / 旧 agent。名额满时 agent 先回收最久未活动且不忙（不在跑、不等批准、无排队输入、无后台任务）的会话，全都在忙才回 `error.fatal(config)`
- `context?: { usedTokens, maxTokens, percent, at }`（usage-display，agent ≥ 0.12.0）— 最近一次已知的 context 用量。agent 在主 agent 每轮结束（result）后，在同一个 SDK query 上调 `getContextUsage()` 取值（不消耗模型 token），也可由 client 发 `session.context.request { reqId }`（会话级，agent ≥ 0.13.0）手动刷新：有子进程就直接查，没有就临时起一个 resume 该会话、不发消息的 claude 查完即关（约 2 秒，不写转录；有待生效的截断点时从截断点 resume）。新值随 `session.updated` 广播，应答 `session.context.response { reqId, ok, context?, error?: { code: not_found|failed, message } }` 只发给请求方（会话打不开时为机器级 `not_found`）。`session.status.response` 的 `contextUsedTokens / contextLimitTokens` 填这个最近值（0.13.0 之前恒为 0/0）；`maxTokens` 是自动压缩窗口，`percent` 超窗时可 > 100。子进程回收后保留最后一次的值（agent 重启后清空，等下一轮再取）；省略 = 还没取到 / 旧 agent

- `pinnedAt?: Timestamp`（sidebar-pin，agent ≥ 0.14.0）— 置顶时间，与归档标记存在同一个 `~/.trine/sessions.json`（`pinned: {sid: ts}`）；省略 = 未置顶。见 §2.3
- `links?: [{ ext, ref, label, at }]`（extensions，agent ≥ 0.16.0）— 扩展的会话关联，存在 agent 的 `~/.trine/session-links.json`（单独成文件：旧版 agent 全量重写 sessions.json 时不会把它剥掉）；归档不清，永久删除时清掉。见 §3.1

agent 侧所有产出 SessionMeta 的出口（list、session.created、session.updated、各命令成功后的广播）都经同一处合并归档 / 置顶标记、`headless` 与 `live`，活跃会话的状态迁移不会冲掉 title / firstPrompt / archived 等非运行时字段。

### 2.2 重命名 / 归档 / 永久删除

三条 c2a 都是**会话级**帧（带 `sessionId`、`reqId`），在 agent 上与同会话的 `input.send` 串行执行，但 agent **不会**因此把会话 resume 起来（不占并发名额）：

- `session.rename { sessionId, reqId, title }` — 写转录的 custom-title 记录，与 CLI `/rename` 同格式、互通。agent 写入前按 CLI 显示标题时的同款规则规范化：trim → 控制/格式字符换空格 → 去 `\x00-\x1f\x7f-\x9f` → 按码点截 200 → trim；结果为空 → `invalid`。SDK 的 `listSessions` / `getSessionInfo` 读取时**不**规范化、原样返回；在写入端先对齐，是为了与 CLI 的显示一致，并让广播出去的标题与之后读回的逐字相等（列表不闪）。client 不必自己截断（按 UTF-16 码元截会把 emoji 提前截掉），交给 agent。从未发过消息的会话还没有转录，标题先记在 agent 本地，首条消息落盘后补写。改名会刷新转录 mtime，会话会跳到列表顶部（接受）
- `session.archive { sessionId, reqId, archived: boolean }` — 归档 / 取消归档。运行中、等待批准、有排队消息 → `busy`（与改工作目录同口径）。**自动取消归档**：已归档会话进入 running（本机远端任一设备发消息、`run.resumeAt` 续跑等）时 agent 自动清标记，随同一次 `session.updated` 广播。本机终端 `claude --resume` 继续已归档会话**不会**自动取消归档（agent 看不到），非目标
- `session.delete { sessionId, reqId }` — 永久删除本机转录，不可逆。只能删**已归档**的（否则 `not_archived`，协议层兜底）；忙 → `busy`；转录 60 秒内被 trine 以外的进程写过 → `busy`（本机终端可能正开着它；trine 自己刚做的改名不算）。删除成功约 8 秒后 agent 会复查一次：CLI 子进程退出时会补写元数据（SDK 关闭子进程是先等 2 秒再 SIGTERM），可能重建一个只含元数据的转录，查到且其修改时间落在删除时刻后 15 秒内就再删一次；启动与每日清理时也对仍在期内的墓碑复查。修改时间更晚的转录视为用户删除后在本机终端又用了这个会话：不删，并撤掉墓碑，它重新作为合法会话出现在 agent 的列表里

应答统一走**机器级** `session.mutate.response { reqId, targetSessionId, ok, error?: { code, message } }`，`code ∈ busy | not_found | not_archived | invalid | io | deleted`。业务拒绝一律在这里表达，不用 `error.fatal`（那会进聊天时间线且关联不到请求）。目标会话字段叫 `targetSessionId` 而不是 `sessionId`：密文里的 `sessionId` 是信封绑定字段，带上它这帧就成了会话级帧。

成功时另有机器级广播给所有设备：rename / archive → `session.updated`（整份快照，含 `archived`/`archivedAt`）；delete → `session.removed { targetSessionId }`。client 收到 `session.removed` 应清掉该会话的列表条目、时间线、游标、能力缓存、待发帧与 parked 条目，当前正打开它则跳回列表。

### 2.3 置顶（sidebar-pin，agent ≥ 0.14.0）

- `session.pin { sessionId, reqId, pinned: boolean }` — 会话置顶 / 取消置顶。会话级帧，与 §2.2 同一套处理：不 resume、应答走 `session.mutate.response`（未知会话 → `not_found`），成功广播 `session.updated`（带或不带 `pinnedAt`）。不看会话忙不忙；重复置顶保留原时间。**归档会清掉置顶**，取消归档不恢复；删除一并清掉
- `cwd.pin { path, pinned: boolean }` — 工作区置顶 / 取消置顶（机器级，fire-and-forget，同 `cwd.add`）。工作区不是实体，是 client 按（机器, 去尾 `/` 的 cwd）分出来的组；path 按这个规范化 cwd 发，agent 按字面存进 `~/.trine/cwd.json` 的 `pinned: {cwd: ts}`（最多 100 条，超出丢最早置顶的），随 `cwd.updated` / `cwd.list.response` 的 `pinned` 下发
- 置顶顺序（pin-order，`machine.info.cwd.pinOrder: true` 的 agent）：`cwd.json` 另存可选的 `pinOrder: string[]`（pinned 的键，越前越靠上），随 `cwd.updated` / `cwd.list.response` 的 `pinOrder` 下发，同一台机器的各设备一致。agent 读取时规范化：去重、剔除没置顶的、缺的按置顶时间倒序补到末尾；`pinOrder` 坏了只退化它自己（回到时间序），不连带清空收藏 / 默认目录。新置顶插最前，取消置顶移除，100 条上限从 `pinOrder` 末尾淘汰。旧 agent 重写文件会丢掉 `pinOrder`（退回时间序）
- `cwd.pin.move { reqId, path, before: string | null }` — 把置顶的 path 移到 before 之前（`null` = 末尾）。应答 `cwd.pin.move.response { reqId, ok, error?: { code, message } }` 只回请求方，`code ∈ not_pinned | before_not_pinned | invalid（path = before）| failed（写盘失败）`，不隐式置顶；成功（含顺序没变的重复请求）另广播 `cwd.updated`。agent 先在候选快照上算好、写盘成功才替换内存。目录身份是去尾 `/` 的路径（core `normalizeCwdPath`）：agent 读入时把同一目录的多种拼写合并成一条（保留较早的置顶时间），置顶 / 取消 / 移动和 client 的乐观更新都先规范化（同一目录的不同拼写也算 `invalid`）。只发给有能力位的 agent（旧 agent 会判 `schema_invalid`）。client 不让它进离线队列：与中继断开或机器离线时直接拒绝；每台机器同时只有一个在途移动；超时时撤掉仍在待发队列里的帧
- 排序（client）：分组时组序 = 置顶组 → 工作区创建时间倒序。置顶组按 `pinOrder`（没有就按置顶时间倒序）；「全部机器」视图下置顶区先按机器分段（机器名、再 machineId 的稳定顺序），段内按该机器的 `pinOrder`。重排入口（组菜单「上移 / 下移 / 移到本机最前」、桌面拖柄）只在 agent 有能力位、机器在线、没有搜索 / 筛选时可用；乐观更新，失败回滚并重拉 `cwd.list`
- 排序（client，续）：非置顶组按工作区创建时间倒序（该机器该 cwd 下**全部**会话含已归档的最早 `createdAt`，缺省退回 `lastActivityAt`）；不再看组内状态与最后活动，组不随会话状态跳动。组内 / 平铺时：置顶会话（越晚置顶越靠上）→ 等待批准 → 运行中 → 其余按最后活动时间
- client 拉会话列表时顺带发一次 `cwd.list.request`，拿到置顶工作区
- 互操作：按 `machine.info.agentVersion` ≥ 0.14.0 探测，版本不够时隐藏置顶菜单；旧 client 丢弃不认识的 `pinnedAt` / `pinned`

**墓碑**：删除后 agent 保留墓碑 8 天（= 服务端默认 parked 24h + relay 留存 7 天：一帧指向已删会话的旧命令最晚在这个窗口内到达）。命中墓碑的**任何**会话级帧都不会让会话复活：带 `reqId` 的（含 `session.status.request` 等）回 `session.mutate.response{ok:false, code:'deleted'}`；不带的（`input.send`、park 队列或断线补发回来的旧帧）agent 丢弃，并对该会话广播 `session.removed`（按会话限频，60 秒至多一次），让还缓存着它的设备自清。client 侧也记住已删会话 8 天：此后指向它的会话级帧（断线补发回放、迟到帧）直接丢弃，不再对它发 sync，也不能再打开（深链 / 后退回来时提示并跳回列表）。删除后 seq 计数不重置（D10 保守取向）。

**互操作**：

- 新 client + 旧 agent：旧 agent 不认识这三个 type，schema 层静默丢弃 → client 的请求只能等超时，应提示「agent 版本过旧或离线」。client 应按 `machine.info.agentVersion`（semver，**≥ 0.2.0** 支持）做能力探测，版本不够时隐藏菜单项
- 旧 client + 新 agent：旧 client 丢弃不认识的 `session.mutate.response` / `session.removed`；被删的会话在它的列表里保留到下次刷新（`session.list.request` 的结果里已经没有它）

## 3. 机器管理

- `machine.status`† — 服务端可见（在线状态本身就是服务端知道的）：`{ machineId, online, lastSeenAt }`
- `machine.info` — E2E 内容：`{ name, platform, osVersion, agentVersion, claudeVersion, activeSessionCount, maxSessions?, rateLimits?, extensions?, restart?, claudeLatest?, files? }`（maxSessions 自 0.10.0，rateLimits 自 0.12.0，extensions 自 0.16.0、其中 records 自 0.17.0，见 §3.1；restart 自 0.18.0，claudeLatest 自 0.19.0，见下；files 自 0.20.0，见 §1.10）（常用目录另见 §6）
- `rateLimits?: { fiveHour?, sevenDay?: { percent(0–100), resetsAt? }, models?: { name, percent, resetsAt? }[], updatedAt }`（usage-display）— 机器上登录账号的订阅限额用量，账号级、同机所有会话共用。来源：会话活动时 CLI 每次 API 请求发的 `rate_limit_event`（取其 `unifiedWindows`，类型定义里没有的字段；没有时退回顶层的单个窗口），值变了（或值不变但距上次广播超过 5 分钟）就广播一次 `machine.info`。API key / Bedrock / Vertex 等没有订阅限额的账号不带。agent 不落盘，重启后等下一次会话活动或手动刷新
  - `models`（agent ≥ 0.25.0）：按模型单独计的周限额（如 Fable），`name` 是服务端给的桶名。来源：usage 接口的
    `rate_limits.model_scoped`（带名字，空数组 = 没有这类限额，清掉已知值），以及 `rate_limit_event` 的
    `unifiedWindows.seven_day_overage_included`（不带名字：已知恰好一个桶时更新它，还不知道时记作 `Fable`，
    多个桶时无法对应、不动）。旧 client 忽略
- `machine.claude.update.request { reqId }`（client→agent，机器级，agent ≥ 0.4.0）— 用会话所用的同一个 claude 可执行文件跑 `claude update`（单飞，5 分钟超时），跑完重新探测版本、先广播 `machine.info` 再回 `machine.claude.update.response { reqId, ok, fromVersion, toVersion, output, outputTruncated?, error?: { code: busy|not_found|timeout|failed, message } }`。运行中的会话不重启，新起的会话才用新版
- `claudeLatest?: { channel: latest|stable, version?, checkedAt?, error? }`（agent ≥ 0.19.0）— 发布源上的 claude 最新版本：agent 查 `https://downloads.claude.ai/claude-code-releases/<channel>`（claude 原生安装自更新用的同一个地址，返回体就是版本号），渠道取 claude settings（`$CLAUDE_CONFIG_DIR` 或 `~/.claude`）的 `autoUpdatesChannel`，每次检查重读。启动后约 30 秒与每 6 小时自动查一次（环境里设了 `DISABLE_AUTOUPDATER` / `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 时不自动查），每次查完广播 `machine.info`。失败保留上次的 version / checkedAt 并带 `error`。client 拿 version 与 claudeVersion 开头的版本号比较，判断有没有新版本。缺失 = 不支持，client 隐藏检查入口
- `machine.claude.check.request { reqId }`（client→agent，机器级，agent ≥ 0.19.0）— 立即检查一次（单飞，15 秒超时），先广播带新 claudeLatest 的 `machine.info`，再回 `machine.claude.check.response { reqId, ok, currentVersion, latest?: { version, channel }, error?: { code: failed, message } }`。旧 agent 静默丢弃，client 按 `machine.info.claudeLatest` 有无探测
- `machine.usage.request { reqId }`（client→agent，机器级，agent ≥ 0.12.0）— 手动刷新限额用量：agent 借一个活跃会话的 query 调 SDK 的实验性 usage 接口；没有活跃子进程就临时起一个不发消息、不落转录的 claude（不占会话名额，30 秒超时），用完即关。只给手动刷新用，client 不要定时发。拿到后先广播 `machine.info`，再回 `machine.usage.response { reqId, ok, error?: { code: unavailable|failed, message } }`（`unavailable` = 账号没有订阅限额，agent 同时清掉已有的 rateLimits）。旧 agent 静默丢弃，client 按 agentVersion 探测
- `machine.stats.request { reqId, watch?: { intervalMs, ttlMs } }`（client→agent，机器级，agent ≥ 0.14.0）— 机器资源数据。agent 立刻采样一次，以带 reqId 的 `machine.stats { reqId, stats }` **只回给请求设备**；带 `watch` 时再按 `intervalMs`（2 秒–10 分钟）给该设备定时推 `machine.stats { stats }`（不带 reqId），直到 `ttlMs`（≤ 30 分钟）到期。同一设备的新 watch 覆盖旧的，`ttlMs: 0` 立即退订。不做常驻广播：机器级流还承载 `session.updated` 等，relay 每条子流只留存有限帧，定时广播会挤掉断线补发窗口、给离线设备堆积无用帧。首次采样要两次读数算 CPU 与网速，多等约 1 秒；结果在 1.5 秒内复用
  - `stats: { at, cpu?: { percent, cores, load? }, memory?: { totalBytes, usedBytes, swapTotalBytes?, swapUsedBytes? }, disks?: [{ label, totalBytes, usedBytes, availBytes }], network?: { rxBytesPerSec, txBytesPerSec }, uptimeSec?, claude?: { processes, rssBytes } }`，各块采不到就省略。CPU 用 `os.cpus()` 计数差；内存 Linux 用 MemAvailable、macOS 用 `vm_stat`（free + inactive + speculative）；磁盘是 `/` 与 home 所在文件系统（同一个只报一次，标签只给 `/`、`~`）；网速只算物理网卡（Linux 排除回环、容器、VPN 网卡，macOS 只算 `en*`）；`claude` 是 agent 全部子孙进程的个数与 RSS
  - client：资源数据可见且页面可见时订阅（取本设备各处需求里最短的间隔），在 ttl 一半时续租，不再需要时退订；机器离线不发。列表顶部 / 机器卡的间隔来自设置（5 秒 / 10 秒 / 30 秒 / 1 分钟 / 关闭，默认 1 分钟），机器详情页打开时 5 秒（设置为关闭时只在打开时取一次）。快照只在内存，不落盘
- `restart?: { available, unavailableReason?, revision?, workspaceRevision?, pending?: { phase: checking|draining, requestedAt, deadline?, busySessions } }`（agent ≥ 0.18.0）— 自重启。`available` = agent 由服务管理器托管（systemd 的 `INVOCATION_ID` 或 `TRINE_SUPERVISED=1`），退出后会被拉起；`revision` 是启动时工作区的 git HEAD、`workspaceRevision` 是当前的（短 sha，读不到省略，不同 = 有更新未生效）；`pending` 是进行中的重启，状态变化（含排空时忙碌会话数变化）都广播 `machine.info`。缺失 = 不支持，client 隐藏入口
- `machine.agent.restart.request { reqId, action: schedule|now|cancel }`（client→agent，机器级，agent ≥ 0.18.0）— 重启 agent。会话的 claude 子进程随 agent 一起结束（之后发消息按 resume 接上），所以 `schedule` 先**预检**（工作区 `bun install --frozen-lockfile` + `trine-agent selfcheck` 加载全部代码，不通过不重启），再**排空**：等全部会话不在跑、没有排队消息与后台任务，15 分钟等不到就取消；然后写 `<home>/restart.json`、以退出码 75 退出，由服务管理器拉起。`now` 预检通过即退出；`cancel` 取消未执行的重启（预检中也可取消）。预检结束（或取消）后回 `machine.agent.restart.response { reqId, ok, phase?: draining|restarting|cancelled, toVersion?, error?: { code: unavailable|busy|check_failed|not_pending|failed, message, output? } }`（`output` 是预检输出尾部，≤ 4096 字符），应答先于退出发出。新进程读到标记后给发起会话（本机 `trine-agent restart` 子命令按 `TRINE_SESSION_ID` 指定，网页发起的没有）留一条 `ext.record`（`ext: "trine"`，kind `agent.restart` / `agent.restart.cancelled`），带续跑提示的再以用户消息发进该会话。旧 agent 静默丢弃，client 按 `machine.info.restart` 有无探测
- `machine.rename` / `machine.unpair`（client→…）— 原型未画界面但 MVP 需要
- 离线排队计数：server 按 machineId 报排队帧数†（`{ machineId, parkedCount }`，不泄露内容）

### 3.1 扩展（agent ≥ 0.16.0）

契约与作者指南见 [EXTENSIONS.md](EXTENSIONS.md)。下面是协议帧。全部是**机器级**帧（扩展不属于任何会话的时间线），目标会话放在密文内的 `targetSessionId`；应答与推送只定向发给请求设备（`ext.record` 例外，广播给全部设备）。

- `machine.info.extensions?: { api, rev, count, records?, features? }` — 缺失 = agent 不支持扩展，client 隐藏全部扩展入口（按这个判断，不按版本号）。`rev` 变化时重拉目录。`records: true`（agent ≥ 0.17.0）= 支持时间线记录卡。`features`（如 `["files.open"]`）= agent 支持的宿主特性，web 只声明这里列出的
- `ext.catalog.request { reqId }` → `ext.catalog.response { reqId, rev, items[] }` — `items` 由 client 逐条宽松解析，不认识的条目只禁用那一条：`{ id, name, version, description?, apiVersion, contributes, capabilities, enabled, policy: { trust: full|custom, capabilities }, status: ok|disabled|error, lastError? }`
- `ext.read { reqId, ext, op: view|badge|pick, point, targetSessionId?, cwd?, args?: { query? }, locale?, watch?: { ttlMs }, force?, features?: string[], client? }` → `ext.read.response { reqId?, ext, op, point, targetSessionId?, cwd?, rev, ok, view? | badge? | items?, error?, features? }`
  - `client`：页面实例 id（每次加载页面生成，≤ 64）。同一设备换了实例（读取或 prepare 带的 `client` 变了，旧 web 不带 = 空实例）时，agent 作废旧实例的订阅与 token，带特性的在途读取结果不再投递，动作结果去掉 `local` / `view`，迟到的读取不给旧实例签发 token；token 只能由签发实例在 prepare 使用。退订（`ttlMs: 0`）不算换实例，且只删属于发起实例的订阅
  - 应答 / 推送带回有效特性集 `features`（空时省略），是结果身份的一部分：client 的缓存键包含它
  - 带 `watch` 时建立订阅（同一设备、扩展、贡献点、目标、有效特性集覆盖旧的，`ttlMs` ≤ 10 分钟，`0` 退订——退订要带同样的 `features`）；之后有变化（动作完成、关联变化、会话一轮结束）就防抖 1 秒推送同类型帧（不带 reqId）。client 在面板可见、页面可见时续租，续租同样带 `features`
  - `rev` 单调递增，client 丢弃比已显示内容旧的结果
  - 视图里需要 agent 执行的动作只带一次性 `token`；只含本地效果的动作带 `local`
  - `features`：web 能执行的宿主特性（目前只有 `files.open`，最多 16 项，不认识的忽略）。有效集 = 声明 ∩ agent 支持 ∩ 贡献点可执行（`files.open` 只在 `sessionPanel`），缺省为空；作为 `context.features` 传给扩展，并在输出边界整条过滤用到有效集之外特性的动作。旧 agent 会 strip 这个字段（等于空集），旧 web 不带（同样空集），给它的结果里不会有 `files.open`；同一设备新旧页面切换的窗口期内旧页面可能收到并丢弃一帧，重新读取后恢复，不涉及权限。详见 [EXTENSIONS.md §特性协商](EXTENSIONS.md#特性协商)
  - 本地效果 `local[]`：`prompt.insert { text }`、`copy { text }`、`refresh`、`files.open { path, dir? }`（path ≤ 4096、不含 NUL；只在协商出 `files.open` 时出现）
- `ext.action.prepare { reqId, invocationId, token, newSession?: { model, permissionMode }, features?: string[], client? }` → 需要确认时 `ext.action.plan { reqId, invocationId, planId, plan, expiresAt }`，否则直接 `ext.action.result`
  - `features` 与 token 签发时的有效集取交集（只收窄），用于 `invoke` 的扩展输入和返回效果的检查。扩展在 `invoke.requires` 里事先声明的特性不在交集里时，启动扩展进程之前回 `unsupported`；执行后才发现返回效果用到交集之外的特性时，效果全部丢弃，结果 `ok: true` 且带 `effectsDropped: true`，`message` 说明「已执行、未回滚、勿直接重试」
  - `token` 只对签发设备有效、10 分钟过期、一次性；agent 重启、扩展 reload / 停用 / 改权限后作废。relay 留存的旧帧重连后迟到，也只会因过期被拒
  - `newSession` 是发起设备的新会话默认值，`session.create` 效果用它
  - `plan.steps[]`：`session.create { cwd, title?, prompt, model, permissionMode, links, engine?, engineMode?, effort? }`、`prompt.send { targetSessionId, sessionTitle, cwd, permissionMode, busy, text }`、`links.add / links.remove`、`invoke { actionLabel, destructive, confirm? }`
- `ext.action.commit { reqId, invocationId, planId, edits? }` → `ext.action.result`；`ext.action.cancel { planId }`（不应答）。commit 只认 planId，不重新运行扩展；执行前复查目标会话的 cwd 与权限模式、扩展代次，变了回 `stale`。plan 2 分钟过期
  - `edits[]`（agent ≥ 0.31.0，`machine.info.extensions.planEdit` 为真才发）：用户在确认框里对 `session.create` 步骤的修改，`{ step, prompt?, engine?, model?, permissionMode?, engineMode?, effort?: string | null }`，`step` 是 `plan.steps` 下标。只能改新会话的引擎配置（引擎、模型、推理强度、权限模式，`effort: null` = 跟随引擎配置）与首条消息，目录、标题、关联不变；换引擎必须同时给 `model`（回 `denied`），落在别的步骤上、下标重复也回 `denied`。引擎不可用、模式不认识时建会话失败。旧 agent 会 strip `edits`、按原计划执行，所以 web 只在有能力位时开放编辑
- `ext.action.status { reqId, invocationId }` → `ext.action.result`：执行中 / 等待确认时 `ok: false` 带 `state`（等待确认时带 `pending: { planId, plan, expiresAt }`）；查不到回 `unknown_outcome`。重放的结果不带 `local`
- `ext.action.result { reqId, invocationId, ok, error?, message?, createdSessionId?, local?, view?, viewRev?, sent?: { targetSessionId, clientMsgId, text, queued }, state?, pending?, effectsDropped? }` — `createdSessionId` 是新建的会话，只有发起设备跳转过去；`sent.queued` 时发起设备补一条本地排队条目（排队回执只对有本地条目的设备生效）
- `ext.config.set { reqId, ext, enabled?, policy? }` → `ext.config.response { reqId, ok, error? }`；成功后 `machine.info.extensions.rev` 变化
- `session.links.update { reqId, targetSessionId, ext, add?: [{ ref, label }], remove?: [ref] }` → `session.links.update.response { reqId, ok, error? }`；结果随 `session.updated` 广播（`SessionMeta.links`）。这是用户在 trine 界面上的手动关联，不受扩展权限约束
- 贡献点 `newSession`（agent ≥ 0.17.0）：新建会话 sheet 用 `ext.read { op: pick, point: newSession, cwd }` 列候选项（没有 `targetSessionId`）；agent 只给候选项留 `prompt.insert`（作为 `local`），不签发 token。用户点「开始会话」后 client 依次发 `session.create` → `session.links.update`（候选项的 `link`）→ `input.send`（sheet 里可编辑的首条消息），都是现有帧
- `ext.record { targetSessionId, record }`（agent ≥ 0.17.0，广播）— 某会话新增一条时间线记录卡。`record: { id, at, ext, extName, kind, label, subject?, message? }`；`kind` 是宽松字符串，目前有 `linked` / `unlinked`（关联增删，任何来源；`label` 是关联名）和 `action`（会话面板里扩展的 invoke 动作成功；`label` 是动作名、`subject` 是条目标题、`message` 是扩展给的说明）。记录由 agent 产生，存在 `~/.trine/session-ext-records.json`，每会话保留最近 50 条，永久删除会话时清掉；不进 Claude 转录和 `session.history`
- `ext.records.request { reqId, targetSessionId }` → `ext.records.response { reqId, targetSessionId, records[] }`（按时间正序）— client 打开会话时拉一次，之后靠 `ext.record` 追加，按 `id` 去重；渲染时按 `at` 插进时间线
- 错误码：`unsupported`、`disabled`、`denied`、`stale`、`not_found`、`busy`、`timeout`、`invalid_output`、`output_limit`、`io`、`unknown_outcome`、`extension_error`。扩展错误只显示在面板或 toast 里，不进 `error.fatal`
- 互操作：新 client + 旧 agent 不显示扩展入口；旧 client + 新 agent 不发扩展帧，`SessionMeta.links` 被 strip，`ext.record` 被 schema 丢弃。新 client + 0.16.x agent：目录里没有 `newSession`、摘要里没有 `records`，不出现「从任务开始」、不拉记录卡。agent 回滚到旧版时 `extensions.json`、`session-links.json`、`session-ext-records.json` 被忽略但保留

## 4. 配对

- 带外（QR/配对码）内容：`{ serverUrl, agentPubKey, pairingToken（一次性）}`
- `pair.begin`（client→server→agent）— client 用 token 提交自己的公钥
- 双端 SAS 短认证串：由双方公钥派生（协议细节 scaffold-core 定），UI 需要 emoji/短码渲染约定
- `pair.confirm` / `pair.abort` — 人工比对结果
- 完成后 server 登记：设备指纹†、machineId†——不含任何密钥私有部分

## 5. 连接与异常

- client↔server WS：断线重连（指数退避），重连后按 `seq` 请求补发：`sync.request { sessionId, sinceSeq }`†
- seq 子流：每条流（机器级 + 每个会话）在服务端再按设备分子流，各子流各自单调、seq 互不相干。a2c 按**收件人**分（agent 对每个已配对 client 各 seal 一份）；c2a 按**发送方**分（服务端取连接的已认证 deviceId，帧上不自报）。早先 c2a 全体 client 共用一条序列，多台同时在线时计数器互相撞号，交替发送每次切换都被拒一次、竞争激烈时整批帧在自愈中被放弃（issue #3）
  - agent 补 c2a：对有过往来的每条流，按 (流 × 发送方) 各发一条 `sync.request`，带 `senderDeviceId`†与该发送方自己的游标；该流上已配对但还没收到过一帧的设备也问一条（`sinceSeq: 0`）。省略 `senderDeviceId`（旧 agent）时服务端补该流全部发送方子流里 `seq > sinceSeq` 的帧（逐子流分页）。client 发的 `sync.request` 带 `senderDeviceId` 会被拒
  - 离线排队按 (机器, 会话, 发送方, seq) 定位：`park.recall` 只能撤回自己排的帧，`park.expired` 只发给该帧的发送设备
  - 升级衔接：每台 client 的新子流以升级前共享流的高水位为起点——各 client 在切换后至多被拒一次、跳号到共享高水位之后，此后互不影响；这样回退了的计数器仍会被拒（不会被 agent 当重放静默丢弃），新 seq 也不会与升级前的排队帧撞号。升级前的排队帧（发送方未知）原设备仍可撤回，过期告知仍广播；带 `senderDeviceId` 且 `sinceSeq > 0` 的补发请求会一并补升级前共享子流里还没送到的帧
  - 互操作：**先升服务端，再升 agent**。新 agent + 旧服务端：每条请求都退化为补整条共享流，多出的按发送方游标丢弃，正确但流量大。新服务端 + 旧 agent：旧 agent 的 sinceSeq 是全部已知发送方游标的最小值，新配对设备（子流 seq 低）在 agent 断线期间发的机器级帧可能补不回来，升级 agent 后消除
- `error.transient` — 瞬时错误 + 自动 resume 中：`{ attempt, reason }`（一行痕迹）
- `error.fatal` — `{ kind: quota|auth|config|…, message, retryAt?（额度重置时间）}`
  - `retryAt` 支撑「14:30 后自动续跑」按钮 → 对应指令 `run.resumeAt`（client→agent）
- 消息/事件全链路幂等：三段 WS 都可能复推，按 `seq`/`clientMsgId`/`requestId` 去重

## 6. 命令面板与工作目录管理

### 6.1 「/」命令菜单的三组来源

1. **会话控制命令（协议级，不走文本）**——UI 上以 `/model` `/cwd` `/permission` `/status` `/mcp` 呈现，但实现为独立协议消息，本地即时响应、不往返 Claude、零成本：
   - `session.setModel`（client→agent）— `{ model }`，下一轮生效（SDK streaming input 的 setModel / 下一次 query options）
   - `session.setPermissionMode` — `{ mode: default|acceptEdits|plan|bypassPermissions }`（对应 SDK setPermissionMode / CLI --permission-mode；bypass 已拍板保留，client UI 强制两击确认）
   - `session.setCwd` — `{ cwd }`，下一轮 query 生效
   - `session.status`（req/resp）— resp：`{ model, cwd, permissionMode, costUsd, contextUsedTokens, contextLimitTokens, agentVersion, claudeVersion }`
   - `mcp.status`（req/resp 或并入 session.status）— `[{ name, state: connected|failed|needs_auth, toolCount }]`（源：SDK system/init 的 mcp_servers）
2. **项目 slash commands / skills（agent 下发）**：
   - `session.capabilities`（agent→client，会话就绪时推）— `{ slashCommands: [{ name, description, source: project|user|skill|plugin }], models[]（如 fable/opus/sonnet/haiku，以 agent 上报为准）, mcpServers[] }`（源：SDK system/init 的 slash_commands + capabilities 特性检测）
   - 选中后作为普通文本透传：`input.send` 的 text 以 `/` 开头即原样进 SDK query，agent 不解析
3. **常用 prompt 片段**：加密的 `machine.info.promptLibrary` 可选字段携带 `{revision, items}`。每台 agent 最多 256 条，数组 JSON 的 UTF-8 编码最多 32 KiB。客户端发 `prompt.replace` 携带 reqId、library（原版本和新列表），agent 串行比对版本并原子写入。成功或冲突时先广播最新快照，再单发 `prompt.replace.response`（saved / conflict / failed）。缺少该字段时只用本机片段。

### 6.2 工作目录管理（agent 端持久化，每机器一份）

- `cwd.list`（req/resp）— `{ favorites: [path], defaultCwd, pinned?, pinOrder? }`；机器详情/新建会话/会话设置三处共用；`pinned` 是置顶工作区、`pinOrder` 是它们的手动顺序（§2.3）
- `cwd.add` / `cwd.remove` — `{ path }`
- `cwd.setDefault` — `{ path }`；新建会话表单以 defaultCwd 预选
- `cwd.pin` — `{ path, pinned }`；置顶工作区（§2.3）
- `cwd.pin.move`（req/resp）— `{ path, before }`；调整置顶工作区顺序（§2.3）
- `cwd.prepare.request { reqId, path, create }`（cwd-create，`machine.info.cwd.create: true` 的 agent ≥ 0.27.0）— 新建会话前检查（`create: false`）或创建（`create: true`，`mkdir -p`）工作目录。应答 `cwd.prepare.response { reqId, ok, path?, status?: exists | missing | created, missing?: [path], error?: { code, message } }` 只回请求方、不广播；`path` 是解析后的绝对路径（`~` 已展开），新建会话用它；`missing` 是要新建（已新建）的各级目录，从浅到深，最多 16 级。`code ∈ invalid（相对路径、含 NUL、超过 16 级）| denied | not_dir（路径或某级祖先是文件、失效的符号链接）| failed（没有权限、只读、磁盘满等）`。已存在的目录一律 `exists`，不做别的判断（预检不能把 session.create 原本能用的目录拦下）；要新建时，字面路径和「最深已存在祖先的真实路径 + 其余段」都不能落在密钥类路径、trine home 或 `/proc` `/sys` `/dev` 里（同文件查看），建完按真实路径复查。不提权。`session.create` 不变：client（新建会话面板）开始前先检查，`missing` 时弹确认框列出各级目录，确认后创建再建会话；失败时撤掉仍在待发队列里的帧。没有能力位的 agent 不预检，行为同以前
- 变更广播 `cwd.updated` — 多客户端设备保持一致
- 会话内当前 cwd 的展示：会话头部元信息行（低优先级折叠态），点开会话设置 sheet 查看/切换——数据即 `session.status.cwd`，无需独立事件

## 7. 推送（服务端触发，脱敏）†

服务端无法读密文，推送触发依赖 agent 发的**明文事件类型标记**（信封外元数据，仅事件类型 + 会话名 hash/别名，不含正文）：

- `push_hint: permission_pending` → Bark「[trine] mbp-m3 · 会话等待权限确认」
- `push_hint: run_done | run_error` → 同理
- 开放：会话名要进推送就得让 server 知道明文名 → 折衷：client 配对时给每个会话生成推送别名？或推送只报机器名（原型文案按机器名 + 事件类型即可成立）

## 8. 多引擎（agent ≥ 0.21.0）

- `machine.info.engines[]`：机器上的引擎（`id`、`displayName`、`version`、`available`、`capabilities`）。缺失 = 旧 agent，只有 Claude Code。
- `SessionMeta.engine`：创建后不变，省略 = Claude Code。`SessionMeta.engineMode`：非 Claude 引擎自己的权限模式，这类会话以它为准，`permissionMode` 只是给旧 client 的近似值。Claude 会话不用它：Claude 引擎忽略收到的 `engineMode`，以 `permissionMode` 为准。
- `session.create` 可带 `engine`、`engineMode`；不支持的引擎回 `error.fatal`（`kind: config`），不建会话。`session.setPermissionMode` 可带 `engineMode`。
- 引擎 id 和 `engineMode` 是开放字符串，不做枚举；原因见 DECISIONS D20。
- 引擎不支持的请求由 agent 拒绝：回退回 `unavailable`，刷新 context 回 `failed`。
- `session.create` 带 `engine: codex` 时 thread 由 Codex 生成，id 随应答返回。`model: default` 表示不指定，跟随用户的 Codex 配置。
- `permission.request.options`：引擎给的决定选项（`allow_once`、`allow_session`、`reject`）。client 按它显示按钮，选中的 id 放进 `permission.respond.optionId`。`optionId` 只能细化 `verdict`，不能改变它；不认识的 id 按单次批准。带 options 的请求不支持 `updatedInput` 和 `remember`。
- `EngineSummary.models`、`modes`：引擎的模型和权限模式目录。省略时 client 用自己的已知模型列表和四档 `PermissionMode`（Claude）。
- `run.done.costUnknown`：引擎不回报费用，`costUsd` 只是占位的 0，不显示。
- Codex 不支持的请求（后台任务、刷新 context）由 agent 拒绝。
- 回退（agent ≥ 0.22.0）：`capabilities.rewind` 列出支持的模式，Codex 只有 `conversation`，`code`、`both` 回 `unavailable`。Codex 第一条消息也能回退；一轮中追加的消息回 `invalid`，因为撤掉的是整轮；旧格式 thread 回 `unavailable`。预览的 `files` 恒为不可用。
- 压缩和 skill 不加帧：`session.commands.response` 给出清单（`compact` + 启用的 skill），client 照常把 `/name …` 当文本发送，Codex 引擎在 agent 端转成压缩或 skill 调用。不是 skill 的文本原样发给模型。
- `session.setEffort`、`session.create.effort`、`SessionMeta.effort`（agent ≥ 0.22.0，`capabilities.effort`）：推理强度，开放字符串，选项在 `EngineModel.efforts`；无模型目录的引擎可在 `EngineSummary.efforts` 提供统一选项（Claude），具体模型降档交给引擎处理。Codex 模型不支持的值不采用。`session.setEffort` 省略 `effort` = 回到模型默认值。
- `MachineClaudeLatest.install`、`EngineSummary.install`（agent ≥ 0.23.0）：引擎由包管理器安装时才有，`manager` 是开放字符串，`command` 是实际执行的命令，只用于显示。这时最新版本来自包管理器；Claude 的 `channel` 优先取 cask 名或 apt 源地址。
- `machine.engine.update.request`、`machine.engine.check.request` 及其应答（agent ≥ 0.22.0，`capabilities.update`）：语义同 `machine.claude.*`，多一个 `engine`。最新版本在 `EngineSummary.latest`，先随 `machine.info` 广播再回应答。
- `machine.engine.autoupdate.set { reqId, engine, enabled }`（agent ≥ 0.31.0，`EngineSummary.autoUpdate` 有 = 支持）→ `machine.engine.autoupdate.response { reqId, engine, ok, enabled, error?: { code: not_found | failed, message } }`。开关存在 `<home>/engine-auto-update.json`，机器级、所有设备共享，成功后先广播 `machine.info` 再回应答；默认关。`EngineSummary.autoUpdate: { enabled, last?: { at, ok, fromVersion, toVersion, error? } }`，`last` 是最近一次自动更新的结果。开着时每次版本检查成功（启动后约 30 秒、之后每 6 小时，或手动检查）查到比当前新的版本就跑一次该引擎的更新（与手动更新同一个单飞执行器；手动更新进行中则跳过、不记结果）；打开时立即检查一次。没有退避：失败等下一次检查再试。Claude 只在找到全局 `claude` 时提供（SDK 内置版本无从更新）。运行中的会话不受影响，同手动更新
- `machine.engine.restart.request { reqId, engine }`（agent ≥ 0.28.0，`capabilities.restart`）：重启引擎的后台进程。应答 `machine.engine.restart.response { reqId, engine, ok, daemon?: restarted | not_running | failed, daemonMessage?, error?: { code: busy | unavailable | failed, message } }`。Codex：该引擎有会话在回复、有排队消息时回 `busy`，不打断轮次；否则立即换掉 agent 的 `codex app-server`（加载着的 thread 按进程退出处理，下一条消息 resume），在新进程上刷新登录状态与限额（随 `machine.info` 广播）；机器上的常驻 daemon 在运行时执行 `codex app-server daemon restart`，没在运行不拉起。daemon 失败不影响 `ok`，原因在 `daemonMessage`。用途：Codex 换账号后运行中的进程不重新读 `auth.json`。
- `EngineSummary.rateLimits.windows`：引擎的限额窗口，数量和时长因账号而异（实测有只给周窗口的账号），不能假设是 5 小时 + 7 天。Claude 的限额仍在 `MachineInfo.rateLimits`。

## 协议约定汇总

1. ✅ **离线态**：方案 A（排队发送 + 可撤回 + 默认 24h TTL 可配置）
2. ✅ **权限超时**：不自动拒绝，只计时 + 推送；超时策略留 agent 配置项
3. ✅ **记住批准作用域**：MVP 只做「本会话 + 该工具/模式串」，不做永久
4. ✅ **心跳**：agent 周期发 heartbeat 帧（2-5s），而非 client 本地推算
5. ✅ **成本展示**：会话级累计（列表 + 完成卡），机器/日汇总不进 MVP
6. ✅ **推送文案**：只含机器名 + 事件类型（不含会话名，避免明文泄露给 server）

7. ✅ **常用目录/默认目录存 agent 端**（每机器一份，跨客户端设备一致）——目录是机器属性，client 只缓存
8. ✅ **常用 prompt 片段按 agent 共享**。输入面板合并显示，旧本机片段由用户选择迁移。
9. ✅ **bypass 档保留**（会话设置与新建会话均可选，等同 `claude --permission-mode bypassPermissions`），client UI 强制两击确认

### Relay 写入与重连

每条连接按顺序发送。Bun 返回 -1 表示当前帧已入发送缓冲，后续帧等 drain。
背压期间发往浏览器的历史补发按收件人固定序号清单，每批最多 1024 个，drain 时
逐帧回读。若等待期间帧已被裁剪，断开且不发完成标记。实时帧仍按原顺序排队。
单连接额外等待队列上限为 4096 项或 8 MiB（按帧内容或序号数组计算）。超过任一上限、等待 drain 达 30 秒、
写入返回 0 或抛错时关闭该连接，停止发送本批剩余帧和结束标记。客户端仍按已应用的
游标重连补发。大批次反复超限可能无法完成同步。

等待写入 agent 的会话帧使用原有离线队列和配额，可在等待时撤回。机器级请求不进入
持久队列。入发送缓冲只表示 relay 已交给传输层，不能证明对端收到或执行。协议和
数据库格式不变，旧端无需升级。此处理不保证跨流顺序、留存期外恢复或恰好执行一次。

离线或背压排队时，relay 在同一事务中写入密文、高水位和排队决定。在线写失败转排队
也遵循相同的拒收规则。发出 `parked_quota_exceeded` 前须移除该帧的补发副本，保留
发送方子流高水位。排队记录结算后至少保留一个排队 TTL。若对应的 c2a 密文仍在，
`recalled` 和 `expired` 记录必须继续阻止补发，包括旧共享流。已投递的帧仍可按游标补发。
旧版本已丢失的终态和拒收记录无法通过密文重建，升级不会批量删除无排队记录的帧。

### 试验性受保护接收

仅显式离线登记的测试机器使用独立的 `POST /recovery/v2`。正常数据库仍为 v6，登记后为 v7，旧进程必须在登记前退出。请求均以 agent bearer token 认证，禁止跨机器和 client 访问。登记的配对版本只用不透明随机标识。此入口不兼容 v1 WebSocket，没有自动降级。普通机器保持原有接入方式。

- 实验 HTTP 接口双方须同步升级，旧接口停用。每次请求发送 `{requestId, body}`，成功应答为 `{requestId, result}`。每次重试都生成新的 UUID，缺失或不匹配时拒绝应答。请求标识仅用于关联应答，不能证明执行或防止同步回滚。离线核对见[操作说明](RECOVERY-REVIEW.md)。
- `take` 校验机器、签名身份和配对版本，返回单调代次和随机票据。此后各步核对当前租约。批次中的代次记录冻结时的连接，新连接可以重取原批次。
- `next` 返回固定切点、SHA-256 清单摘要和页数。`page` 按索引取页。明文元数据限路由坐标、队列状态与到期时间、高水位、批次和确认标识、代次、页号、摘要与认证所需字段。正文始终是原密文。未完成批次不随 live 表变化重新生成。
- `decide` 按冻结帧顺序返回接收、已撤回或已过期。结果先持久化，确认丢失时按原批次重查。`confirm` 校验原批次与裁决摘要，幂等返回同一回执。回执不证明执行或计费。
- 机器侧独立接收库先整批暂存，再核实来源、覆盖范围及游标，原子写入裁决和游标后确认。没有可靠发送方证据时停止。仅保存传输记录，禁止据此自动执行。未接生产见证与签名发送历史。

发送端可单独注入单写者密文日志，先持久保存再发送。签名覆盖机器、配对版本、冻结代次、批次、双方加密公钥、发送方和按会话及序号排序的本地未确认密文集合。每台已配对设备都须出证，空集亦签名。机器使用该设备的密钥解封并核对方向、会话与序号。机器先见证接收、再保存 relay 确认，之后方可按原签名签发登记证明。发送端仅释放对应前缀，保留下批写入。首次签名时发送端与 relay 的冻结集合不一致必须隔离，禁止依照 relay 提供的清单删改本地历史。普通 Web 发件箱未接入此试验，设备间证明交换仍需独立可信通道。

## Optional Web Push transport

[Issues #5](https://github.com/smokecat/trine/issues/5) and [#6](https://github.com/smokecat/trine/issues/6) were split from @kizenY's [proposal](https://github.com/smokecat/trine/pull/2).
These optional frames run on the authenticated client socket. They carry relay metadata outside the encrypted session stream. Agents and pairing connections cannot manage subscriptions.

- The client sends `push.request` with a fresh UUID, the last observed subscription version (null when absent) and one action. `config` reads the current state. `subscribe` includes the VAPID public key, HTTPS endpoint and browser p256dh/auth material. `mute` sets a boolean for a machine/session pair. `unsubscribe` removes the device subscription and its mutes.
- The relay derives the device from the connection. `push.state` echoes the UUID and returns the VAPID public key, version, up to 256 muted pairs and an optional error. A stale version rejects the write. The client expires requests after five seconds, discards them on disconnect and reconciles the browser subscription after reconnect.
- For a subscribed recipient of a live a2c hint the relay can send `push.probe` with a random UUID. A visible client responds with `push.visible`. Only the target device can acknowledge it. Without confirmation within 800 ms the relay attempts delivery. No probe contains session content. Probes and push failures do not gate ordinary frames.
- The encrypted push contains a short machine label, event description, recipient, route identifiers and a tag scoped to machine, session and pending/result class. Only the browser reads the cached title. Separate Bark delivery retains its existing policy.

Delivery is best effort. Concurrent identical device/machine/session/hint events share one attempt, and success suppresses repeats for 30 seconds. This can coalesce distinct same-kind events within the window. A replayed approval with a new frame after that interval may notify again. HTTP 404/410 removes the matching subscription. Other failures allow the next event to try again.

### 本机命令的消息来源

agent 在 `user.message` 与历史 user 项中可附加 `origin: "cli"`。缺失表示来源未标注。客户端不能通过 input.send 指定此字段。历史标记按引擎、会话和 Claude uuid 或 Codex clientUserMessageId 匹配。控制命令只走本机套接字，relay 不接受 session.new 或 session.send。

### Web 分页补发（#4）

Web 启动时只预读 IndexedDB 中最近活跃的三份时间线缓存。重连时先请求已配对机器的更新，
再请求已打开的会话，随后从其他缓存会话中选取最近活跃的至多三个进行同步。其余会话可等打开或收到新活动
再同步。中断的分页补发在同一页面重连后从上次提交的边界继续。

Web 的 a2c 请求可带 `paged: true`。relay 每页最多 32 帧，累计编码长度达到
1 MiB 或出现背压就停止追加（单帧可越过阈值）。`sync.done.more: true`
表示本页边界，客户端从 upTo 继续，最后一页可能为空。高于边界的实时帧
继续暂存。冷回填按页提交，原游标不倒退。关闭会话且没有新实时帧时可在页边界暂停，
再次打开从已提交的边界继续。旧 relay 忽略请求扩展，旧 Web 和 agent 仍走整流补发。

补发期间，已通过解密、结构和信封校验的非空最新页可先显示为预览。该页还须与当前请求的
机器、会话和 `reqId` 匹配并通过分页游标检查。预览仅在内存中显示，不提前推进或持久化
补发游标。按序回放到该响应时才正式合并。若预览已显示后续的回显、运行状态或流式回复，
则等补发追上这些事件后再切回正式时间线。连接重置时丢弃未提交的历史预览。

Web 用同一会话内的消息标识确认本地输入。Codex 的转录条目可直接匹配 `clientMsgId`。
转录另有 UUID 时，Web 用 `user.message` 里的映射对账，无论回显和最新页哪个先到。
等待最新页或只补发事件时也立即显示已核实的本地输入。同一页面内重连保留这项确认，
旧操作不能撤回或重发已确认的输入。补发结束后若没有对应回显帧，只把已经核对过的标识
和时间用于本地确认，保留本地正文和附件，不用暂存帧的序号续传。
刷新前没收到回执的输入也能据此恢复确认。相同正文或时间不能证明是同一次发送。
补发的旧 `run.state` 仍进入时间线，但不覆盖会话列表里活动时间更晚的状态。
这些处理沿用现有协议，无需升级 relay 或增加模型调用。

### 本地 CLI 来源（#9）

启用本地控制后，三种引擎在 CLI 消息出队时发送带 `origin: "cli"` 的
`user.message`，Trine 时间线持久化该字段。来源只通过元数据传递，不改写提示词。
Claude 和 Codex 的历史 user 条目可通过稳定 ID 恢复来源。Gemini 的 ACP 回放
缺少稳定 ID，可能合并相邻消息，原生历史条目省略该字段。禁止根据正文、摘要
或位置猜测。标记不授予权限，字段缺失也不能证明操作者身份。
