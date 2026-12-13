# trine

Trine 是面向个人开发者的自托管编程智能体客户端，会话内容端到端加密。你可以在手机或桌面浏览器中继续 Claude Code、Codex 或 Gemini 会话，查看工具活动并处理权限请求。引擎运行在你自己的机器上，每个 relay 供一位所有者使用。

[English](README.md) · [产品定位与边界](docs/PRODUCT.zh-CN.md) · [部署指南](apps/server/deploy/README.md) · [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

## 能力与定位

- 流式消息、工具调用、子代理过程和历史回看。子 agent 卡片标明类型和前台/后台（如「Agent · Explore · 后台」）；后台运行时显示「后台运行中」和各自的计时，直到结束；重新加载后显示最终结果，历史判断不了时显示「状态未知」或「已结束 · 结果未知」；展开可以看到提示词。需要 agent 0.26.0 及以上。
- 回退到某条消息之前：可以还原代码、对话，或两者一起还原。
- 显示用量：会话的 context 占用，以及每台机器 5 小时 / 每周订阅限额的用量和重置时间（仅订阅账号）。限额在会话运行时自动更新，也可手动刷新。
- `/usage`、`/cost` 等本地命令的输出以卡片显示，保留终端排版；`/usage` 显示为各限额的进度条。
- 「/」菜单按命令名模糊匹配：前缀优先，其次词首、子串和首字母，如 `/dep` 能找到 `/local-deploy`。会话设置（模型、权限模式、工作目录）可从页头元信息行或会话菜单的「会话设置…」打开，手机窄屏上也点得到。
- 消息可以带图片和文件：点回形针选择、粘贴剪贴板里的图片或文件，或直接拖到页面上。附件在浏览器里加密后经 relay 中转；小图直接交给 Claude，其他文件存到 agent 所在机器上，以路径交给 Claude 读取。
- 不用登录服务器就能看 agent 机器上的文件：Read/Write/Edit 工具卡上有预览按钮，消息里的文件路径（含本机 `file://` 链接）可以点开，会话菜单「浏览文件」从工作目录开始浏览，可以往上走到上级目录。Markdown 渲染显示（文档里的相对链接直接打开对应文件），文本和代码带高亮，PDF 用浏览器自带阅读器，图片直接显示，其他文件可以下载。只读；范围是会话工作目录（仓库根在范围内时自动包含经双向校验的 linked git worktree，主仓里找不到的相对/仓库路径会自动回退到活跃 worktree，已删除的嵌套 worktree 路径也会回退到主仓）加上这台机器的信任目录，`.env`、私钥等密钥类文件一律不给看。走到范围外的目录时会说明信任的影响并提供「信任此目录」，「位置」菜单可以跳到会话目录、书签或任一信任目录。目录和文件头部的书签按钮把它加入书签（按机器分组，同一台机器的会话共用；不改变可浏览范围。agent 0.30.0 起书签存在 agent 上，所有已配对设备同步，升级前存在本设备的书签下次打开文件面板时自动搬过去；更旧的 agent 只存本设备），在「位置」菜单里点一下就能跳过去。需要 agent 0.20.0 及以上（信任目录需要 0.24.0）。Markdown 预览带目录（宽时在右侧，窄时是浮动按钮），跟随阅读位置高亮；`#标题` 链接可在文档内或跨文件跳转；开头的 front matter 显示为一个小的元数据块；```` ```mermaid ```` 代码块渲染成图（可全屏、缩放），预览和已结束的聊天回复里都生效（回复还在流式输出时先显示源码），引用外部图片或 `url()` 样式的图只显示源码，图表不会让浏览器连接其他站点；切换源码/渲染或调整窗口宽度时保持阅读位置。桌面端还可以把文件放到聊天右侧的工作区：文件抽屉里的「在工作区打开」、工具卡上的「在侧边打开」，或按住 Alt 点击路径。工作区的用法和编辑器一样：每组一排 tab，tab 拖到边缘就分栏，拖分隔条调宽高；单击打开的是预览 tab，下一个文件会替换它，点「保留打开」后保留。工作区可以收起（tab 留在「文件（N）」里）或最大化，布局按机器和工作目录记住；窗口窄时自动收起，手机上仍是抽屉。
- 常用 prompt 片段存在本设备：在设置里增删、编辑、复制；在输入区回形针旁的 prompt 按钮里点选插入光标处，或直接复制。手机上附件和片段收在「+」里，不挤占输入框宽度。
- 多台机器的会话列表、继续会话、重命名和归档；右键菜单、多选（Ctrl/Cmd/Shift 点击）或目录菜单批量归档，复制会话工作目录。
- 可以在还不存在的目录里新建会话：新建会话面板会标出「将新建」，点「开始会话」时先列出 agent 要新建的各级目录请你确认（`mkdir -p`，最多 16 级）。不会建在 `.ssh`、`.git` 等密钥类目录、agent 自己的 home 或 `/proc`、`/sys`、`/dev` 下，也不用 `sudo`。需要 agent 0.27.0 及以上；旧 agent 照旧直接新建会话。
- 显示每台机器的 CPU、内存、磁盘、网络和 claude 子进程占用（列表顶部、机器卡、机器详情页），只在页面可见时刷新，间隔可在设置里调（默认 1 分钟），也可手动刷新。
- 会话和工作区可以置顶，最近置顶的在最上面；按工作区分组时，组的位置固定（新工作区在上），不随会话状态跳动。置顶的工作区没有会话时也保留在列表里；每个工作区的组头都有「+」，点开新建会话并自动选好这台机器和目录。置顶工作区可以在组菜单里调整顺序（上移 / 下移 / 移到本机最前），桌面端也可以拖动；顺序存在 agent 上，配对这台机器的所有设备看到的顺序一致（需要 agent 0.26.0 及以上）。
- 扩展：agent 机器上的程序可以给会话页和输入框加面板、徽章和操作按钮（例如项目的任务列表，「在新会话里接续这个任务」），会话可以关联到它的条目；列表行上显示关联，工作区分组的菜单不进会话也能打开同一个面板。新建会话时可以从扩展的条目开始（预填首条消息并自动关联），关联变化和扩展的操作会在会话时间线留一条记录。浏览器不执行扩展的任何代码，只渲染 agent 返回的数据，操作在点击后由 agent 执行。用 `trine-agent ext add <目录>` 安装，见[扩展](docs/EXTENSIONS.md)。需要 agent 0.16.0 及以上（从条目开始、时间线记录需要 0.17.0）。agent 0.31.0 起，扩展的操作要新建会话（如「在新会话里接续这个任务」）时，确认弹窗里可以切换引擎、模型、推理强度和权限模式，并编辑首条消息。agent 0.26.0 起，会话内扩展面板的按钮可以在文件查看里打开文件或目录（例如任务目录），照常受文件范围和信任规则约束，扩展不能替你信任任何目录。
- 显示各机器上会话所用的 Claude Code 版本，并可远程更新（`claude update`）。agent 启动后不久及每 6 小时向 Claude Code 自更新所用的发布渠道（`autoUpdatesChannel`，默认 `latest`）检查一次最新版本，有新版本时机器卡上会提示；机器详情页的「检查更新」立即检查。设置了 `DISABLE_AUTOUPDATER` 或 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 时不自动检查。检查需要 agent ≥ 0.19.0。agent 0.31.0 起每个引擎卡上有「自动更新」开关（默认关，存在 agent 上，所有已配对设备同步）：检查到 Claude Code 或 Codex 有新版本时，agent 按「更新」按钮同样的方式自动更新，不重启运行中的会话，卡片上显示最近一次自动更新的结果；Claude Code 只在 agent 用的是全局 `claude` 时提供（SDK 内置版本无法更新）。
- 更新 agent 的工作区后可以安全重启：在机器详情页操作，或运行 `trine-agent restart`（在 trine 会话里也可以）。先预检新代码，等没有会话在忙再退出，由服务管理器拉起。用其他方式重启 agent 会结束所有运行中的会话，包括执行命令的那个。需要 agent ≥ 0.18.0，且由 systemd 等服务管理器托管，见[安全重启 agent](docs/AGENT-ENROLLMENT.zh-CN.md#安全重启-agent升级后换上新代码)。
- 机器上有已登录的 `codex` CLI 时可同时使用 Codex：新建和续接会话（包括 CLI、VS Code 里开的）、流式回复、审批、停止、排队、切换模型和权限模式、图片和文件附件、重命名和删除。
  新建会话时选引擎，列表可按引擎筛选。Codex 新会话默认完全访问，可在设置里改。计划模式、后台任务、费用和回退时还原文件目前只有 Claude 支持。
  `TRINE_ENGINES=claude` 可关闭 Codex，`TRINE_CODEX_BIN` 可指定可执行文件。需要 agent 0.21.0 或更高版本。
- agent 0.23.0 起，更新和版本检查按引擎的安装方式走：Homebrew（cask 或 formula）和 apt 用包管理器，机器页显示实际执行的命令，最新版本也是该包管理器能装上的版本。apt 需要 agent 所在用户有免密 `sudo`，没有时错误信息会给出要在机器上运行的命令。
- agent 0.22.0 起，Codex 会话还能回退对话（不还原文件，对话框会写明）、用 `/compact` 压缩、从 `/` 菜单运行 skill、选择推理强度；子 agent 的操作显示为工具卡（agent 0.26.0 起显示子 agent 的昵称、角色和状态；子 agent 发起的审批出现在父会话里，标注「来自子 agent」）。机器页每个引擎一张卡，可查看 Codex 版本并更新（`codex update`）。agent 启动后不久及每 6 小时向 GitHub 查询一次 Codex 最新版本。
- agent 0.28.0 起，Codex 卡片上有「重启 Codex 进程」：换掉 agent 的 `codex app-server`，这台机器上 Codex 自己的常驻 daemon（`codex app-server daemon`，Codex 终端界面用的那个）在运行时一并重启。用 `codex login` 换了账号后，运行中的 Codex 进程不会重新加载登录，这时用它。有 Codex 会话在回复或有排队消息时不重启；空闲会话发下一条消息即可继续。
- agent 0.32.0 起，机器上有已登录的 Antigravity CLI（`agy`）时可使用 Gemini 引擎（经 `agy acp` 接入）：新建和续接会话（包括 agy 终端里开的）、流式回复、审批、交互提问（`ask_question` 经 ACP form elicitation 走提问卡，完全访问下同样可用）、停止、排队、图片和文件附件。新建会话和会话设置里可选 agy 提供的模型（Gemini 及 agy 提供的其他模型）和思考强度，权限模式有计划 / 询问 / 自动改文件 / 自动 / 完全访问。Gemini 新会话默认「完全访问」，可在设置里改；ACP 没有这一档，所以这类会话跑在另一个带 `--dangerously-skip-permissions` 的 agy 进程里，切进切出从下一条消息起生效。列表、标题和历史都来自 agy 本身（`session/list`；历史在单独的只读 agy 进程里重放读取），会话头部显示 context 用量。agy 不记录消息时间，旧历史里的时间都是会话的最后更新时间。改名、删除、回退、限额和更新暂不支持。agy 没有登录时引擎卡上会写明，在机器上运行 `agy` 登录后点「重启 Gemini 进程」。`TRINE_ENGINES` 列出要启用的引擎（默认 `claude,codex,gemini`），`TRINE_GEMINI_BIN` 可指定 `agy` 可执行文件。
- 默认隐藏临时会话（工作目录在系统临时目录下，或 `claude -p` 等非交互运行），列表筛选里可以重新显示。
- 配对码/二维码与人工校验码确认，浏览器到 agent 的应用消息端到端加密。
- 可选 Bark 通知，仅包含通用事件类型和机器标识/别名。

当前是早期、单所有者自托管项目，界面为中文。主要使用场景是 macOS agent + Linux relay；Windows 尚未验证。没有多租户隔离、官方托管服务或预编译安装包。项目不隶属于 Anthropic。

## 本机启动

准备 Bun **1.3.11**、已安装并通过授权登录的 Claude Code、现代浏览器。模型费用及使用资格由你自己的账户/提供方决定。

```bash
git clone https://github.com/smokecat/trine.git
cd trine
bun install --frozen-lockfile
mkdir -p .dev
```

依次打开三个终端，均在仓库根运行：

```bash
# 终端 1：中转服务
TRINE_DB=.dev/relay.sqlite bun run dev:server
```

```bash
# 终端 2：Web 界面与同源代理
bun run dev:web
```

```bash
# 终端 3：签发一次性邀请，然后在 agent 的隐藏提示中粘贴
bun run agent:invite create --db .dev/relay.sqlite
# 选择你的账户可访问的模型
TRINE_DEFAULT_MODEL=sonnet bun run dev:agent --   --server http://localhost:5173 --home .dev/agent --enroll --pair
```

浏览器打开 <http://localhost:5173>，粘贴终端中的配对码，对比两端校验码；完全一致时才在 agent 的交互式终端确认。浏览器和 agent 必须使用相同主机名。

`.dev/agent` 只隔离 trine 的身份和状态；agent 仍能使用你的真实 Claude 工作空间、设置与权限。建议先在可丢弃的项目里体验。

## 公网使用

按[部署指南](apps/server/deploy/README.md)配置 HTTPS/WSS。首台与新增 agent 均由 relay 管理员签发短期、单次邀请，然后用 `--enroll` 启动并隐藏输入邀请；不需要注册窗口、重启 relay 或切换 SSH 隧道地址。空库也拒绝无邀请注册，旧的 `TRINE_OPEN_REGISTRATION` 开关不再生效。

以后保留同一 `--home`，启动时省略 `--enroll`；浏览器仍须单独配对并人工确认校验码。agent 已在运行（例如作为常驻服务）时，用 `bun run dev:agent -- pair --home <目录>` 增加浏览器，不要再起第二个 agent。邀请管理、失败恢复、升级兼容和安全边界见[中文注册指南](docs/AGENT-ENROLLMENT.zh-CN.md)。

不要把它作为多人共享的中转服务。Web 私钥保存在 localStorage，缓存聊天在 IndexedDB；端到端加密不能防止恶意前端脚本或受控终端读取它们。完整边界见 [SECURITY.md](SECURITY.md)。

## Agent 启动与恢复

新身份在连接前创建仅自己可读写的 `state.json`。升级沿用合法 v1 的权限、模型偏好、
回退点和防重放游标。已有身份时，文件缺失、不可读、损坏、版本不支持或身份不符都会
阻止 agent 连接，避免直接接走待发输入。首次安装在身份创建后、状态落盘前中断也会触发保护。

请保持 agent 停止并保留原件，核对 `--home`、文件权限、剩余空间及 agent 版本。
恢复对当前匹配文件的访问后再启动。不要删除文件、回拷旧快照或降级绕过检查，旧游标
可能导致命令重放。当前不会自动恢复备份，也无法识别所有格式合法但过时的状态。
无法核实当前状态时，先核对未决输入，再考虑[重置](SECURITY.md#lost-devices-and-recovery)。

## 配置、开发与文档

- agent：`--server` / `TRINE_SERVER` 必填；`--home` / `TRINE_HOME` 指定状态目录，默认 `~/.trine`；`--claude-bin` 选择 CLI；`TRINE_DEFAULT_MODEL` 指定兜底模型（默认 `opus[1m]`）；`TRINE_SUPERVISED=1` 声明由 systemd 以外的服务管理器托管（允许从 trine 重启）。`TRINE_MAX_SESSIONS`（默认 10）与 `TRINE_IDLE_TIMEOUT_MS`（默认 15 分钟）控制活跃会话（有 Claude Code 子进程的会话）：名额满时先回收最久未活动的空闲会话的子进程（转录保留，下次发消息自动恢复），全都在忙才拒绝；归档会话也会顺带回收它的空闲子进程。Web 列表把这类会话标为「驻留」，并显示机器的「子进程 n/上限」。
- 模型：可以填 Claude Code 的家族别名（`fable`、`opus`、`sonnet`、`haiku`，以及 `opus[1m]` 这类带后缀的写法），由 Claude Code 解析到该家族最新版本；也可以填具体模型 ID。Web 端的预置模型只有别名。
- 新会话默认值：在「设置 → 新会话默认值」里按引擎设置模型、权限模式和 effort / 推理强度。Claude 初始模型和权限仍为 `opus[1m]`、`bypassPermissions`；强度默认跟随引擎自己的配置。偏好只保存在本浏览器，只用于新会话预选，不影响已有会话；Codex 模型不支持已保存的强度时回到默认。旧 agent 未声明 effort 能力时不发送该参数。不希望跳过工具审批的话，请修改默认权限。
- Claude 会话也可在创建时、会话设置里选择 `low`、`medium`、`high`、`xhigh`、`max`，更改从下一轮生效，具体模型支持范围由 Claude Code 处理。设置页按会话、外观输入、附件扩展、设备连接、维护分区，桌面和手机均可快速跳转。
- 发送键：手机、平板等触屏设备上，键盘回车总是换行，点发送按钮发送；电脑键盘在「设置 → 发送键」里二选一：Enter 发送、Shift+Enter 换行（默认），或 Cmd/Ctrl+Enter 发送、Enter 换行。两种模式下 Cmd/Ctrl+Enter 都能发送。
- 排队消息：Claude 工作时发出的消息在输入框上方排队，当前任务结束后按顺序执行。排着的消息可以撤回，也可以撤回后放回输入框修改；输入框为空时按 ↑ 编辑最后一条。消息开始执行时才进入对话。停止任务时被丢下的排队消息留在排队区，可以重发、编辑或丢弃。机器离线时暂存在 relay 的消息只能撤回。撤回和这些回执需要 agent 0.15.0 及以上；旧 agent 上排队的消息会直接出现在对话里，不能撤回。升级时先更新 web，再重启 agent：旧版 web 不认识新的回执，停止任务时丢下的消息会一直显示为排队中。
- 回退：鼠标悬停（触屏上点一下）自己发的消息，选「回退到这里」（需要 agent 0.9.0 及以上，且会话空闲）。对话框先预览改动，再提供与 Claude Code `/rewind` 相同的三个选项：还原代码和对话、只回退对话、只还原代码。回退对话会在所有设备上撤掉这条消息及之后的内容，并把这条消息填回输入框。代码按 Claude Code 的文件快照还原，agent 现在为每个会话开启快照（由 Claude Code 存在它自己的配置目录里）。只能还原 Claude 用编辑工具做的改动，Bash 命令和手工改动无法还原；开启快照之前的轮次只能回退对话，会话的第一条消息只能还原代码。
- 附件：默认每条消息最多 10 个、合计 64MB，可在「设置 → 附件」里调整，但单个附件不能超过 relay 的上限（`TRINE_BLOB_MAX_BYTES`，默认 256MB）。图片默认原样上传，也可以在设置里给压缩阈值。relay 把加密后的附件存在 `TRINE_BLOB_DIR`（默认数据库旁边的 `blobs/`），保留 `TRINE_BLOB_TTL_MS`（默认 7 天）；过期后再点开，会请 agent 用它在 `<home>/uploads` 下的副本重新上传。约 3.75MB、2000px 以内的图片直接交给 Claude，更大的图片和其他文件以路径交给 Claude 读取。需要 agent 0.11.0 及以上。
- 文件查看：已配对的设备可以列出、读取会话工作目录和这台机器信任目录里的文件。信任目录有两个来源：agent 的 `TRINE_FILES_ALLOW`（`:` 分隔，绝对路径或 `~` 开头；浏览器里只读），以及存在 `<home>/files.json` 里的列表，任何已配对设备都能在文件面板或机器详情页增删（agent 0.24.0 及以上）。信任对这台机器的所有会话和已配对设备生效；`/` 不能信任，信任 home 或其上级前浏览器会醒目提示。`TRINE_FILES=off` 关闭这个功能。符号链接只有指向范围内才能打开；密钥类文件一律拒绝：`.env` 文件（`.env.example` 这类模板除外）、私钥和证书、`.netrc` / `.npmrc` / `.pypirc`、`.ssh` / `.gnupg` / `.aws` / `.git` / `.docker` / `.kube` 下的一切，agent 自己的 home，以及 `/proc`、`/sys`、`/dev`（agent 0.24.0 起）。20MiB 以内的文件由 agent 加密后像附件一样经 relay 传给浏览器（同样按 `TRINE_BLOB_TTL_MS` 保留）。需要 agent 0.20.0 及以上。
- relay：[配置模板](apps/server/deploy/trine-server.env.example)，复制到仓库外再填写真实值。
- 验证：`bun run typecheck`、`bun test`、`bun run build`，或 `bun run check`。
- 架构：[STRUCTURE](docs/STRUCTURE.md)；决策：[DECISIONS](docs/DECISIONS.md)；协议：[PROTOCOL-REQUIREMENTS](docs/PROTOCOL-REQUIREMENTS.md)。

自有代码采用 [MIT](LICENSE)。Claude Code / Agent SDK 有独立条款；字体、UI 基件及依赖保留各自许可，见[第三方声明](THIRD_PARTY_NOTICES.md)。
