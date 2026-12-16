
### Claude 上下文窗口

根据 [@kizenY 的反馈 #11](https://github.com/smokecat/trine/issues/11)，上下文百分比优先按 SDK 的 rawMaxTokens 计算，缺失时沿用 maxTokens。模型名带 [1m] 时按至少一百万 token 估算。较小的自动压缩窗口单独显示在提示中，仍触发颜色预警。旧版客户端只显示主百分比。此处不调整引擎压缩策略。

### Claude 恢复后的费用

根据 [@kizenY 的反馈 #12](https://github.com/smokecat/trine/issues/12)，恢复时在发送首条输入前读取 SDK 的会话总费用。此操作使用实验性用量查询，不调用生成模型，最多等待 1.5 秒。读不到基线时首次无法确认的费用标为未知，下一次有效累计重新建立基线。错误结果中的零值不重置计数。累计下降时从零计入新一轮，当前进程已记录的总额保留。

agent 在原有会话状态中保存已确认的累计美元金额，重启后列表直接显示。恢复时取本地和 SDK 总额中的较大值，本轮仍按 SDK 基线作差。删除会话时一并清除。升级前 SDK 已丢弃且本地没有记录的费用无法重建。

### Claude 列表标题

针对 [@kizenY 报告的标题漂移 #13](https://github.com/smokecat/trine/issues/13)，已有正式标题继续优先。无正式标题时先用首条非空输入，再回退到 SDK 摘要。刷新列表和重新启动不改写转录，不增加模型调用。

### 引擎与会话标识

[多引擎会话控制 #9](https://github.com/smokecat/trine/issues/9) 的前置保护适用于现有入口。显式选择的引擎不可用时创建失败。外部引擎返回空标识、已记录的标识、活动会话标识或删除记录中的标识时，agent 拒绝本次创建，保留原有设置。外部引擎已经创建的空会话可能仍留在其原生列表。

### 长时任务

Agent 0.33.0 支持 Codex 原生目标和独立验收。浏览器可直接管理，脚本另需在常驻进程设置 `TRINE_LONG_TASK_CONTROL=on`。例如在仓库根目录运行 `bun run dev:agent -- task list`。详见[操作、预算、权限和恢复说明](../../docs/LONG_TASKS.zh-CN.md)。

### 本机会话命令

常驻 agent 设置 `TRINE_SESSION_CONTROL=on` 后，同一系统用户可以通过控制套接字向 Claude、Codex 和 Gemini 会话发送文字。默认关闭。

```sh
trine-agent session new --cwd . --prompt '说明项目结构'
trine-agent session new --engine codex --cwd . --text-file prompt.txt
trine-agent session send --id SESSION --text '补充测试'
```

新建默认使用 Claude 和 default 权限，支持 `--model` 和 `--permission-mode`。Codex 默认使用 workspace，plan 对应 read-only，不支持 acceptEdits。新建或向完全访问会话发送时须显式加 `--allow-bypass-permissions`。两条命令均可用 UTF-8 普通文件代替行内文本，上限 32 KiB，去掉末尾空白。行内文本可能进入 shell 历史和进程列表。

成功输出 JSON，含 sessionId、clientMsgId 和 queued。忙碌时消息排队，空闲时交给引擎，回执不代表模型已完成。连接中断时先检查会话，重复提交可能再次计费。

Gemini 使用 `--engine gemini`，通过本机命令新建时默认询问权限。三种引擎都在消息出队后显示 CLI 标记，Trine 已保存的时间线重新加载后保留标记。来源信息不会写入提示词。agent 的 `cli-origins.sqlite` 仅记录引擎、会话和消息 ID，不保存正文或正文摘要。

从原生历史重新加载时，Claude 和 Codex 可以通过稳定 ID 与本机索引核对来源。Gemini 的 ACP 回放可能合并相邻消息，缺少稳定的消息 ID。若只有这份历史，Trine 省略 CLI 标记，不按正文或位置猜测。没有标记不能证明消息由人手动输入。

### 可选的 Claude 主题名（#13）

默认关闭。启用前请确认首条消息可以发给另一服务并接受额外费用。常驻 agent 同时设置
`TRINE_AUTO_TITLE=on`、`TRINE_AUTO_TITLE_BASE_URL`（HTTPS 根地址，追加
`/v1/messages`）、`TRINE_AUTO_TITLE_MODEL` 和 `TRINE_AUTO_TITLE_API_KEY`，
重启生效。仅支持 Anthropic Messages 格式，不继承引擎凭据，缺项跳过。

只对新建 Claude 会话的首次成功用户轮尝试一次，取首条输入前 1200 个 Unicode
码点，不附加文件、工具输出或后续消息。命令行与扩展创建的会话也适用。
单并发，最多 16 个待处理和执行中的任务，请求超时 8 秒。过载、失败或超时
沿用原标题，不重试或补历史。额外调用不计入 Claude SDK 会话费用。
正式标题和手动名优先。结果和尝试标记保存在 sessions.json，不写转录。
移除开关并重启可停止生成，保留已有结果。旧版写入标记文件时可能丢弃新增字段。
