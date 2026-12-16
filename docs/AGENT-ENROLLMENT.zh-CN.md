# Agent 注册、部署与恢复

[English deployment guide](../apps/server/deploy/README.md) · [安全说明](../SECURITY.md)

首台与新增 agent 现在都只需要两项注册操作：管理员签发邀请，新机器启动后输入邀请。
不再需要关闭公网入口、临时开放注册、两次重启 relay，或通过隧道注册后切换 URL。
已注册机器保留原身份即可重连；浏览器仍须配对并人工确认校验码。

## 本机开发

先按 [README](../README.zh-CN.md)启动 relay 和 Web 开发服务，再在仓库根目录运行：

```bash
bun run agent:invite create --db .dev/relay.sqlite
TRINE_DEFAULT_MODEL=sonnet bun run dev:agent -- --server http://localhost:5173 --home .dev/agent --enroll --pair
```

第一条命令输出一次邀请；第二条命令仅在身份尚未注册时要求隐藏输入。粘贴邀请本身并按 Enter。
然后浏览器打开相同 origin，扫码或粘贴配对载荷，比对两端校验码，完全一致才确认。

## 公网部署：首次和新增机器相同

先按[部署指南](../apps/server/deploy/README.md)启动新版 relay、配置 Caddy 和 HTTPS。
relay 保持只监听回环。新版空库也拒绝无邀请注册，因此可以先配置 HTTPS，再登记首台 agent。
如果当前运行的是旧版空库，升级完成前仍须阻断公网注册入口。

以下路径和域名均为部署模板示例。必须使用实际运行服务的数据库和对应版本源码。
在可信、私密的 relay SSH 终端运行：

```bash
cd /opt/trine
sudo -u trine /usr/local/bin/bun run agent:invite create --db /var/lib/trine/trine.sqlite
```

在新机器的交互式终端运行：

```bash
TRINE_DEFAULT_MODEL=sonnet bun run dev:agent -- --server https://trine.example.com --home ~/.trine --enroll --pair
```

输入邀请，完成浏览器配对。下一台机器重复这两步即可，无需改环境变量或重启 relay。
后续启动保留同一 `--home`，省略 `--enroll`。即使保留 `--enroll`，已注册身份也不会请求或消耗邀请。
同一 `--home` 只能运行一个 agent：第二个进程会因 `<home>/agent.lock` 直接报错退出，
否则两边会在 relay 上互相顶替（日志里表现为 `code=4005` 和反复重连）。

`--enroll` 也支持从私密 stdin 管道读取一行，便于 SSH 管道交付。不要把凭据作为参数、环境变量、
URL 或持久配置传递。非交互管道无法人工确认浏览器配对；之后用下面的 `pair` 子命令配对即可。

## 给运行中的 agent 增加浏览器（无需停机）

agent 作为常驻服务（systemd、launchd 等）运行时，不要停服务，也不要用同一 `--home` 再起一个 `--pair`。
在该机器的交互式终端里运行：

```bash
bun run dev:agent -- pair --home ~/.trine
```

命令通过 `<home>/control.sock` 连接运行中的 agent 并打出二维码和配对码。浏览器扫码后，终端显示本端校验码；
**与浏览器上显示的完全一致才输入 `y`**。配对码 5 分钟内有效，到期前 1 分钟提醒，过期或中止后按 Enter 可生成新码；
Ctrl-C 退出会同时作废未完成的配对。比对期间若又收到新的配对请求，旧的作废，须按最新显示的校验码重新比对。

控制通道是只对本机同一用户开放的 Unix socket（文件 0600，位于 0700 的 home 目录下），不监听网络端口。
能访问它的人可以发起配对和移除设备，权限与能读取 `identity.json` 私钥相同。
只用 `--pair` 前台启动 agent 的旧方式仍然可用。

## 安全重启 agent（升级后换上新代码）

会话是 agent 的子进程：停止或重启 agent 会结束它拉起的全部 Claude Code 进程，包括正在执行重启命令的那个会话。
所以改用 trine 自己的重启（agent ≥ 0.18.0）：

```bash
bun run dev:agent -- restart --home ~/.trine                     # 等全部会话空闲后重启
bun run dev:agent -- restart --continue "核实 agent 状态"          # 在 trine 会话里运行
bun run dev:agent -- restart --now --home ~/.trine               # 不等会话空闲
bun run dev:agent -- restart cancel --home ~/.trine
```

网页的机器详情页有同样的按钮，并显示运行中的版本与工作区当前 `HEAD`（不同说明有更新还没生效）。
重启先预检工作区（`bun install --frozen-lockfile`，再用 `trine-agent selfcheck` 加载全部代码），不通过就不重启；
然后等到没有会话在回复、没有排队消息和后台任务，15 分钟内等不到就自动取消；最后 agent 以退出码 75 退出，
由服务管理器拉起新代码。会话的对话上下文不受影响，下次发消息时接上。agent 不执行 git：先把工作区更新好。

在 trine 会话里运行时命令立即返回，本轮回复结束后才重启；重启后该会话的时间线里会有一条记录，
带 `--continue` 的内容会作为一条新消息发进去，让 Claude 接着核实。会话子进程的环境里有 `TRINE_HOME` 与
`TRINE_SESSION_ID`，命令据此找到 agent 和发起的会话。

有续跑提示时，新版写 v2 标记，并在系统临时目录创建一次性空文件，文件名绑定随机值、标记内容和绝对路径。
两次进程需使用同一用户和临时目录。凭据已消费或缺失、标记时间在未来或超过一小时均跳过续跑。
旧版忽略 v2，新版也跳过旧版的续跑请求，首次跨版本重启请勿带 `--continue`。中断可能丢失续跑或留下空文件。
不要从备份恢复重启标记和临时凭据，两者一起回滚仍可能重复执行。

只有退出后会被拉起时才能重启：systemd 会设 `INVOCATION_ID`；其他服务管理器请设 `TRINE_SUPERVISED=1`。
systemd 用户服务的示例见[部署指南](../apps/server/deploy/README.md#run-the-agent-as-a-service-and-restart-it-safely)，
要点是 `Restart=on-failure`（退出码 75 会被拉起）与 `KillMode=control-group`。

使用 [Codex 长时任务](LONG_TASKS.zh-CN.md) 时，机器应保持唤醒。维护前先核对执行和验收中的任务，需要尽快排空时可先暂停。已配对浏览器无需另开权限。本机脚本需在常驻 Agent 的环境中增加 `TRINE_LONG_TASK_CONTROL=on`，按上述流程安全重启后生效。该开关授权同一系统用户管理任务，无需脚本时保持关闭。

## 管理已配对浏览器

```bash
bun run dev:agent -- status --home ~/.trine           # 运行状态、连接状态、已配对数量
bun run dev:agent -- devices --home ~/.trine          # 列出已配对浏览器
bun run dev:agent -- devices revoke web-1a2b --home ~/.trine   # 完整 deviceId 或唯一前缀
```

`devices revoke` 从 agent 的名册（`recipients.json`）移除该设备：agent 在运行时立即生效，不在运行时直接修改文件。
之后 agent 不再为它加密事件，它发来的消息也会被丢弃。relay 上的设备登记不变；设备丢失或疑似受控时，
仍按[设备恢复说明](../SECURITY.md#lost-devices-and-recovery)评估是否需要整体重置。要恢复使用须重新配对。

## 邀请有效期与撤销

默认 10 分钟，可用 `--ttl 300` 改为 5 分钟；范围 1–3600 秒。每份邀请只允许新增一个 agent，
不能直接注册浏览器。最多保留 100 份有效待使用邀请。签发命令将凭据写到 stdout，非秘密 ID 和
过期时间写到 stderr；请保护终端滚动记录、剪贴板历史和终端录制，不要截图分享。

```bash
sudo -u trine /usr/local/bin/bun run agent:invite list --db /var/lib/trine/trine.sqlite
sudo -u trine /usr/local/bin/bun run agent:invite revoke INVITATION_ID --db /var/lib/trine/trine.sqlite
```

列表仅包含 ID 和到期时间。`INVITATION_ID` 来自签发提示或列表，不是邀请凭据。
撤销只影响尚未使用的邀请，不能撤销已经注册的设备。设备丢失或受控请按
[设备恢复说明](../SECURITY.md#lost-devices-and-recovery)处理；从单台 agent 移除某个浏览器见上文「管理已配对浏览器」。

## 失败恢复

| 情况 | 操作 |
| --- | --- |
| 尚未注册，提示 `--enroll` | 核对 `--server`、`--home`；确为新机器时签发邀请并重跑。 |
| `invalid_invitation` | 邀请已过期、撤销、被另一身份使用，或发自另一 relay；签发新邀请，保留原身份重试。 |
| 注册时断网或响应丢失 | 保留原 `--home` 重试。若服务端已登记，直接用私钥认证；尚未登记且邀请未过期时可重用原邀请。 |
| `registration_closed` | 新设备没有有效注册授权；升级 relay 和 agent 后使用邀请，不能通过旧开关绕过。 |
| `rate_limited` | 等至少一分钟再试；持续出现时核对可信代理与异常流量。 |
| 身份、公钥或角色冲突 | 检查正确的身份备份和 relay；不要覆盖私钥强行注册。 |
| `device_revoked` | 邀请不能恢复已撤销身份，按设备恢复流程处理。 |
| 签发命令失败 | 核对数据库是否已由匹配版本 relay 初始化、文件权限、TTL 和待使用邀请上限。 |
| 启动报「已有 agent 在使用这个身份目录」 | 已有同身份进程在运行；配对用 `pair` 子命令。确认锁文件中的 PID 不是 agent 后才可删除该锁。 |
| `pair` 提示 agent 在运行但连不上控制通道 | 运行中的是不带控制通道的旧版本；升级后重启该服务再试。 |
| 日志出现 `code=4005` 被顶替 | 另一个进程或另一台机器在用同一份身份；只保留一个。被顶替的一方每 30 秒重试一次。 |

身份文件在注册之前生成并保留。网络失败后不要删除它或改用新的 `--home`，否则会变成另一台设备，
无法利用已提交注册的幂等恢复。邀请过期或撤销不会影响已注册设备的日常认证。

## 安全与信任边界

- 初始信任来自 relay 主机的 OS/SSH 权限。没有公网签发接口，也没有新增常驻管理员密码。
  SSH 主机身份和 HTTPS 证书必须可信。持有未使用邀请的人可注册 agent，邀请应仅交给自己控制的机器。
- 邀请使用 256 位随机值；SQLite 仅保存 SHA-256 摘要、撤销 ID 和到期时间，不保存原文。
  核销与设备插入通过 IMMEDIATE 事务原子提交；多个进程竞争时只允许一个身份成功，写入失败会回滚邀请。
- 同一设备 ID、公钥和角色的重试返回成功但不签发认证 token，也不再消耗邀请。
  真正连接仍需要 Ed25519 私钥挑战应答；换公钥、换角色或已撤销身份均不能通过。
- agent 隐藏输入、不落盘，仅通过 HTTPS（本机开发可回环 HTTP）POST body 传递邀请，拒绝重定向。
  不要开启会记录认证请求体的反代追踪。保护数据库、备份和系统时钟。
- 注册请求最大 4 KiB；每来源每分钟 20 次、全局每分钟 200 次。伪造 deviceId 不能绕过。
  无可信反代时 HTTP 来源共用保守配额。限流可能暂时影响新注册，但不会降低授权要求。
  新版已注册 agent 直接挑战认证，不占注册配额。
- 浏览器人工配对、client-to-agent 加密、设备角色校验、权限检查和防重放仍有效。
  relay 仍是单所有者服务，邀请不提供多租户隔离；恶意前端和受控终端仍在既有威胁边界内。

## 升级与回退

升级前用 SQLite 的备份机制取得一致副本并独立记录切点。仅复制主库或 WAL 损坏时，即使完整性检查通过，
也可能把已撤回输入读成待发。本版启动时自动升级至 schema v6，保留 v5 数据并增加保护撤回和过期记录的触发器。
先停旧写入者，不要降低版本号，也不要让旧版离线清理原库。优先向前修复。

恢复、克隆或来源不明时，先停所有相关服务与自动拉起，在备份之外给两端服务和管理终端设置
`TRINE_RECOVERY_HOLD=1`。变量只要存在（含 `0`）就阻止 relay 启动、邀请操作和 agent CLI，
仅保留 selfcheck 和 review-preferences。旧版和运行中的进程不受此开关保护。
保留原件及伴随文件，独立核对发送记录、游标、撤回、续跑、原生轮次与实际操作结果。
双边回滚无法仅靠文件自证，未决时保持隔离，禁止自动重试。确认状态连续或完成主动重置后才移除变量。
旧 agent 若已经注册，可继续用原身份连接；尚未注册的旧 agent 必须升级才能输入邀请。
`TRINE_OPEN_REGISTRATION` 保留配置兼容但已失效，设为 `1` 也不能开放注册；启动时会提示废弃。

旧 relay 拒绝较新的 schema，回退需要匹配版本的升级前备份，会丢失备份后的新状态。
恢复备份也可能恢复仍未到期的旧邀请：在重新开放公网入口前，列出并撤销所有待使用邀请，再重新签发。
本功能不自动修改运行中的部署，也不提供数据库降级。
