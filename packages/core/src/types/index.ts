/**
 * 领域类型：会话 / 机器 / 权限请求等三端共享的数据形状。
 * 用 zod 定义并导出推断类型，protocol 层直接复用这些 schema。
 */
import { z } from 'zod';
import { MachineExtensionsSummarySchema, SessionLinkSchema } from './ext.ts';

export * from './ext.ts';

/** epoch 毫秒时间戳 */
export const TimestampSchema = z.number().int().nonnegative();
export type Timestamp = z.infer<typeof TimestampSchema>;

/** 会话运行状态（列表页状态 pill 与 run.state 同源） */
export const SessionStateSchema = z.enum([
  'idle',
  'running',
  'waiting_permission',
  'error',
  'stopped',
]);
export type SessionState = z.infer<typeof SessionStateSchema>;

/** 权限模式，对应 SDK setPermissionMode / CLI --permission-mode */
export const PermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/**
 * 会话等待的是哪一类人工决定（`SessionMeta.waitingFor`）：
 * - `question` — AskUserQuestion（Claude 在提问）
 * - `plan` — ExitPlanMode（等待批准计划）
 * - `permission` — 其余工具的普通权限请求
 *
 * 由「最早一条挂起的权限请求」的 toolName 推出，映射见 permission/waiting.ts。
 */
export const WaitingForSchema = z.enum(['permission', 'question', 'plan']);
export type WaitingFor = z.infer<typeof WaitingForSchema>;

/** 心跳所处阶段 */
export const RunPhaseSchema = z.enum(['run', 'tool', 'wait']);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

/** 工具调用结果状态（工具卡右侧 ✓/⚠/✗） */
export const ToolResultStatusSchema = z.enum(['ok', 'warn', 'error']);
export type ToolResultStatus = z.infer<typeof ToolResultStatusSchema>;

/**
 * 会话 context 用量（usage-display 新增；源：SDK `Query.getContextUsage()`，主 agent
 * 每轮结束后取一次）。子进程回收后保留最后一次的值，`at` 是取值时间。
 */
export const ContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  /** 用量的分母，旧 agent 可能只提供自动压缩窗口 */
  maxTokens: z.number().int().positive(),
  compactWindowTokens: z.number().int().positive().optional(),
  /** usedTokens / maxTokens 的百分比，超窗时可 > 100 */
  percent: z.number().nonnegative(),
  at: TimestampSchema,
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

/** Claude Code 的引擎 id；`SessionMeta.engine` 省略时就是它 */
export const CLAUDE_ENGINE_ID = 'claude';
/** Claude SDK 接受的具名强度；模型支持范围与降档由 Claude Code 处理。 */
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * 引擎 id（multi-engine，DECISIONS D20）。「引擎」是真正跑模型的编码 agent（Claude Code、
 * Codex）。用开放字符串而不是枚举：帧是整体校验的，枚举里多一个值会让旧 client 丢掉整帧。
 */
export const EngineIdSchema = z.string().min(1).max(64);

/** 引擎自己的权限模式 id，含义由该引擎解释（见 SessionMeta.engineMode） */
export const EngineModeSchema = z.string().min(1).max(64);

/** 推理强度 id，取值由引擎和模型决定（Codex 实测有 max、ultra），不能当封闭枚举 */
export const EngineEffortSchema = z.string().min(1).max(32);

/** 会话列表条目 / 会话元数据快照 */
export const SessionMetaSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  state: SessionStateSchema,
  /** 最近一条事件的单行摘要 */
  lastEvent: z.string().optional(),
  lastActivityAt: TimestampSchema,
  cwd: z.string(),
  model: z.string(),
  permissionMode: PermissionModeSchema,
  /** 会话级累计成本（USD） */
  costUsd: z.number().nonnegative(),
  /**
   * 以下均可选（session-list-v2 新增）：旧 agent 不发、旧 client 收到会被 strip，
   * 两个方向都兼容（SessionMetaSchema 非 strict）。
   *
   * 是否已归档。标记存在 agent 的 flags store（DECISIONS D12），省略 = 未归档。
   */
  archived: z.boolean().optional(),
  /** 归档时间（archived 为 true 时带） */
  archivedAt: TimestampSchema.optional(),
  /** 会话创建时间（SDK：转录首条记录的时间戳） */
  createdAt: TimestampSchema.optional(),
  /** git 分支（SDK：会话结束时的分支） */
  gitBranch: z.string().optional(),
  /** 首条有意义的用户输入（SDK firstPrompt，搜索用） */
  firstPrompt: z.string().optional(),
  /**
   * state 为 `waiting_permission` 时，最早一条挂起请求的类型（exit-plan-mode
   * 新增，可选）。非等待态不带；旧 agent 不发——client 缺省按 `permission` 处理。
   */
  waitingFor: WaitingForSchema.optional(),
  /**
   * 正在运行的后台任务数（background-tasks 新增，可选；agent ≥ 0.7.0）。
   * 会话 idle 但子进程里还有后台 Bash / 子 agent 在跑时 > 0——列表行 / 头部据此
   * 给「后台 N」的弱提示，不显示成运行中。省略 = 0 / 旧 agent。
   */
  bgRunning: z.number().int().nonnegative().optional(),
  /**
   * 非交互会话（session-ux 新增，可选）：转录出身是 `claude -p` / Python SDK
   * 之类的脚本调用，不是终端交互或 trine 开的。client 默认把它归为临时会话、
   * 不在列表里显示。省略 = 不是 / 不知道 / 旧 agent。
   */
  headless: z.boolean().optional(),
  /**
   * 会话当前在 agent 上有子进程（占一个活跃名额；live-sessions 新增，可选，
   * agent ≥ 0.10.0）。空闲回收 / 满额腾位后变回省略。省略 = 没有 / 旧 agent。
   */
  live: z.boolean().optional(),
  /** 最近一次已知的 context 用量（usage-display 新增，可选；agent ≥ 0.12.0）。省略 = 还没取到 / 旧 agent */
  context: ContextUsageSchema.optional(),
  /**
   * 置顶时间（sidebar-pin 新增，可选；agent ≥ 0.14.0）。标记存在 agent 的 flags store，
   * 与 archived 同源；省略 = 未置顶。列表里置顶会话排在所属组 / 平铺列表的最前，越晚置顶越靠上。
   */
  pinnedAt: TimestampSchema.optional(),
  /**
   * 扩展写下的会话关联（extensions 新增，可选；agent ≥ 0.16.0）。存在 agent 的
   * session-links.json；省略 = 没有关联 / 旧 agent。
   */
  links: z.array(SessionLinkSchema).max(64).optional(),
  /** 会话所属引擎（multi-engine 新增，可选）。创建后不变；省略 = Claude Code */
  engine: EngineIdSchema.optional(),
  /**
   * 引擎自己的权限模式（multi-engine 新增，可选）。带了就以它为准，`permissionMode` 只是给旧
   * client 看的近似值；Claude 会话不带，`permissionMode` 就是真值。
   */
  engineMode: EngineModeSchema.optional(),
  /** 推理强度（agent ≥ 0.25.0）；省略 = 跟随引擎自己的配置 */
  effort: EngineEffortSchema.optional(),
});
export type SessionMeta = z.infer<typeof SessionMetaSchema>;

/** 后台任务摘要（完成时的一行）长度上限 */
export const BG_TASK_SUMMARY_MAX = 200;

/**
 * 会话里的一个后台任务（Bash `run_in_background` / 后台子 agent；background-tasks
 * 新增）。来源是 SDK 的 task_started / task_progress / task_updated /
 * task_notification / background_tasks_changed 五种 system 消息，agent 侧汇总成
 * 快照（`bgtask.snapshot`）整体下发，client 直接替换、不做增量合并。
 *
 * - `kind`：local_bash → bash、local_agent → agent、其余 other
 * - `status`：running → completed / failed / stopped（stopped = 被 TaskStop /
 *   `bgtask.stop` 杀掉，或随子进程一起结束）
 * - `summary`：结束时的一行摘要（限长 BG_TASK_SUMMARY_MAX）
 * - `lastToolName` / `toolUses` / `durationMs`：子 agent 的进度（task_progress）
 */
export const BgTaskSchema = z.object({
  taskId: z.string().min(1),
  kind: z.enum(['bash', 'agent', 'other']),
  description: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'stopped']),
  startedAt: TimestampSchema,
  endedAt: TimestampSchema.optional(),
  /** 发起它的那次工具调用（与时间线上的工具卡关联） */
  toolUseId: z.string().optional(),
  summary: z.string().max(BG_TASK_SUMMARY_MAX).optional(),
  lastToolName: z.string().optional(),
  toolUses: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type BgTask = z.infer<typeof BgTaskSchema>;

/**
 * 用户消息附件（图片 / 文件）。
 *
 * 字节不走 E2E 帧：发送端用一次性 key 加密成 blob 传到 relay，帧里只带引用
 * （`blobId` + `key`，都在 E2E 密文里）。blob 有 TTL，过期或根本没有 blob 的
 * 附件（本机 CLI 里直接粘贴的图片）由 agent 按需重新上传，见 `attachment.fetch`。
 *
 * - `image`：agent 尽量作为 image 内容块直接交给模型，超出 API 限制时退化为文件路径
 * - `file`：agent 落盘后在消息末尾附上路径，由 Claude 用 Read 读取
 */
export const AttachmentKindSchema = z.enum(['image', 'file']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

/** 单条消息附件个数的协议硬上限（用户可调的默认值见 ATTACHMENTS_DEFAULT_*） */
export const ATTACHMENTS_MAX_COUNT = 32;
/** 默认每条消息最多附件个数（web 设置可调，不超过 ATTACHMENTS_MAX_COUNT） */
export const ATTACHMENTS_DEFAULT_MAX_COUNT = 10;
/** 默认每条消息附件合计字节上限（web 设置可调，不超过 relay 的 blob 上限） */
export const ATTACHMENTS_DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** 文件名长度上限（字符） */
export const ATTACHMENT_NAME_MAX = 255;

/** blobId：relay 生成的不透明 id（只含 URL 安全字符，可直接拼进路径） */
export const BlobIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const AttachmentMetaSchema = z.object({
  name: z.string().min(1).max(ATTACHMENT_NAME_MAX),
  mime: z.string().max(255),
  /** 原始字节数（明文） */
  size: z.number().int().nonnegative(),
  kind: AttachmentKindSchema,
});
export type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;

/** 带 blob 引用的附件：拿着它就能从 relay 下载并解密 */
export const AttachmentRefSchema = AttachmentMetaSchema.extend({
  blobId: BlobIdSchema,
  /** secretstream key（base64url，32 字节） */
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** 历史条目里的附件：引用可能缺（从没上传过 / agent 不知道），点击时再按需拉 */
export const HistoryAttachmentSchema = AttachmentMetaSchema.extend({
  blobId: BlobIdSchema.optional(),
  key: AttachmentRefSchema.shape.key.optional(),
});
export type HistoryAttachment = z.infer<typeof HistoryAttachmentSchema>;

/** ToolArgDetailSchema 的长度上限（agent 超出时截断并在尾部写明） */
export const TOOL_ARG_DETAIL_MAX = 16_000;

/**
 * 工具调用的完整参数（tool.start / history tool 条目的 `argDetail`，agent ≥ 0.25.0）：
 * Bash / Shell 的命令原文等，保留换行。argSummary 是压成单行、限长 120 的摘要，长命令
 * 在卡片上看不全；agent 只在摘要与原文不同时带这个字段。旧 client 忽略。
 */
export const ToolArgDetailSchema = z.string().min(1).max(TOOL_ARG_DETAIL_MAX + 64);

/**
 * 子 agent 的目标状态（与「启动它的那次工具调用」的结果分开表达）。
 *
 * - Claude：后台子 agent 的 running → completed / failed / stopped；历史里拿不到结束证据时
 *   为 `unknown`（状态未知）；只知道已结束（子转录 meta.json 的 finished）、不知成败时为 `ended`。
 * - Codex：CollabAgentStatus 全部枚举一一对应：pendingInit → pending、running、interrupted、
 *   completed、errored → failed、shutdown、notFound → not_found。
 */
export const SubagentStateSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'stopped',
  'interrupted',
  'shutdown',
  'not_found',
  'ended',
  'unknown',
]);
export type SubagentState = z.infer<typeof SubagentStateSchema>;

/** SubagentInfo 里短文本字段的上限 */
export const SUBAGENT_LABEL_MAX = 128;
const SubagentLabelSchema = z.string().min(1).max(SUBAGENT_LABEL_MAX);

/**
 * 子 agent 卡的附加信息（tool.start / tool.end / history tool 条目的 `subagent`，加法字段，
 * 旧 client 忽略）。同一张卡可多次下发，client 按字段合并（后到的覆盖），所以每次只带
 * 知道的字段。
 *
 * - `agentType`：Claude 的 `subagent_type` / Codex 的角色（agentRole）
 * - `background`：Claude 子 agent 在后台跑（启动工具立即返回，任务另行结束）
 * - `state`：目标子 agent 的状态（见 SubagentStateSchema）；Claude 后台运行中的状态由
 *   client 从 `bgtask.snapshot` 派生，agent 只在结束 / 历史回填时给
 * - `nickname` / `model` / `agentId`：Codex 子 thread 的昵称、模型、thread id（显示短 id 兜底）
 */
export const SubagentInfoSchema = z.object({
  agentType: SubagentLabelSchema.optional(),
  background: z.boolean().optional(),
  state: SubagentStateSchema.optional(),
  nickname: SubagentLabelSchema.optional(),
  model: SubagentLabelSchema.optional(),
  agentId: SubagentLabelSchema.optional(),
});
export type SubagentInfo = z.infer<typeof SubagentInfoSchema>;

/** 按组读取卡头的单次上限。超长 id 的工具保留原卡头。 */
export const TOOL_SUMMARY_BATCH_MAX = 100;
export const TOOL_SUMMARY_ID_MAX = 512;

export const HistoryTextSchema = z.object({
  total: z.number().int().positive(),
  version: z.string().regex(/^[a-f0-9]{64}$/),
});

/**
 * 历史回看条目（`session.history.response`，决策 D8：agent 读本机会话存储按需拉取）。
 *
 * 形状刻意贴着 web 时间线的三种内容条目，id 与实时流同源，client 才能去重：
 * - `user` — 转录里的用户消息（id = 转录行 uuid）
 * - `assistant` — 同一 SDK `message.id`（`msg_…`）的全部文本块合并；
 *   id 与实时流 `assistant.*` 的 messageId 同源
 * - `tool` — 一次工具调用（id = toolUseId，与实时流 `tool.*` 同源），
 *   结果字段来自后续配对的 tool_result；没配到结果时省略
 *
 * `ts` 取转录行的 `timestamp`（ISO → epoch 毫秒）。
 */
export const HistoryItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    origin: z.literal('cli').optional(),
    id: z.string().min(1),
    text: z.string(),
    historyText: HistoryTextSchema.optional(),
    /** 附件（agent ≥ 0.11.0）；下标即 `attachment.fetch.request` 的 index */
    attachments: z.array(HistoryAttachmentSchema).max(ATTACHMENTS_MAX_COUNT).optional(),
    ts: TimestampSchema,
  }),
  z.object({
    kind: z.literal('assistant'),
    id: z.string().min(1),
    text: z.string(),
    historyText: HistoryTextSchema.optional(),
    ts: TimestampSchema,
  }),
  z.object({
    kind: z.literal('tool'),
    id: z.string().min(1),
    toolName: z.string().min(1),
    argSummary: z.string(),
    /** 文件类工具（Read/Write/Edit…）的完整路径，见 ToolStartSchema.filePath（agent ≥ 0.20.0） */
    filePath: z.string().min(1).max(4096).optional(),
    /** 完整参数，见 ToolArgDetailSchema */
    argDetail: ToolArgDetailSchema.optional(),
    status: ToolResultStatusSchema.optional(),
    /** tool_use 到 tool_result 两行 timestamp 之差（配到结果才有） */
    durationMs: z.number().int().nonnegative().optional(),
    resultSummary: z.string().optional(),
    outputPreview: z.string().optional(),
    /** 子 agent 卡的附加信息（见 SubagentInfoSchema；agent 回填最终状态 / 状态未知） */
    subagent: SubagentInfoSchema.optional(),
    /**
     * 紧凑历史模式下省略了 argDetail / outputPreview（仅在原条目确实有详情时为 true）。
     * client 展开该工具卡时按需发 `session.history.detail.request` 拉取；旧 client 忽略。
     */
    detailsOmitted: z.boolean().optional(),
    /** 折叠组只保留分组元数据。argSummary 置空，filePath 和 resultSummary 在展开时一起取回。 */
    summaryOmitted: z.literal(true).optional(),
    ts: TimestampSchema,
  }),
]);
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

/** 一个订阅限额窗口的用量（5 小时 / 7 天） */
export const RateLimitWindowSchema = z.object({
  /** 已用百分比，0–100 */
  percent: z.number().nonnegative(),
  /** 窗口重置时间；未知时省略 */
  resetsAt: TimestampSchema.optional(),
});
export type RateLimitWindow = z.infer<typeof RateLimitWindowSchema>;

/** 按模型计的限额窗口：`name` 是服务端给的模型桶名（如「Fable」） */
export const ModelRateLimitWindowSchema = RateLimitWindowSchema.extend({
  name: z.string().min(1).max(40),
});
export type ModelRateLimitWindow = z.infer<typeof ModelRateLimitWindowSchema>;

/**
 * 机器上登录的 Claude 账号的订阅限额用量（usage-display 新增）。账号级数据：同一
 * 台机器的所有会话共用。会话活动时随 SDK 的限额事件刷新，或由 client 手动请求
 * （`machine.usage.request`）。API key / Bedrock / Vertex 等没有订阅限额的账号不带。
 */
export const RateLimitsSchema = z.object({
  fiveHour: RateLimitWindowSchema.optional(),
  sevenDay: RateLimitWindowSchema.optional(),
  /**
   * 按模型单独计的周限额（agent ≥ 0.25.0，如 Fable）。来源：usage 接口的 `model_scoped`
   * （带模型名），以及 `rate_limit_event` 的 `unifiedWindows.seven_day_overage_included`。
   * 账号没有这类限额时省略。旧 client 忽略。
   */
  models: z.array(ModelRateLimitWindowSchema).max(8).optional(),
  /** agent 最近一次拿到这份数据的时间 */
  updatedAt: TimestampSchema,
});
export type RateLimits = z.infer<typeof RateLimitsSchema>;

/** 字节数 / 速率等非负整数（资源数据用） */
const BytesSchema = z.number().int().nonnegative();

/** 资源快照里的一个文件系统（home、`/` 所在的，去重后最多几个） */
export const MachineDiskSchema = z.object({
  /** 展示用标签：`/`、`~`，不是完整挂载路径 */
  label: z.string().min(1).max(64),
  totalBytes: BytesSchema,
  usedBytes: BytesSchema,
  /** 普通用户可用（statfs bavail），可能小于 total - used */
  availBytes: BytesSchema,
});
export type MachineDisk = z.infer<typeof MachineDiskSchema>;

/**
 * agent 机器的资源快照（machine-stats 新增，agent ≥ 0.14.0；`machine.stats` 事件）。
 * 各块都可选：某项采不到（平台不支持、命令失败）就省略那一块，不影响其余。
 */
export const MachineStatsSchema = z.object({
  /** 采样时间 */
  at: TimestampSchema,
  cpu: z
    .object({
      /** 自上次采样以来的总体占用，0–100 */
      percent: z.number().min(0).max(100),
      cores: z.number().int().positive(),
      /** 1 / 5 / 15 分钟平均负载 */
      load: z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]).optional(),
    })
    .optional(),
  memory: z
    .object({
      totalBytes: BytesSchema,
      /** total - 可用（Linux MemAvailable；macOS free + inactive + speculative） */
      usedBytes: BytesSchema,
      swapTotalBytes: BytesSchema.optional(),
      swapUsedBytes: BytesSchema.optional(),
    })
    .optional(),
  disks: z.array(MachineDiskSchema).max(8).optional(),
  /** 物理网卡合计速率（排除回环与容器 / VPN 等虚拟网卡），自上次采样以来 */
  network: z.object({ rxBytesPerSec: BytesSchema, txBytesPerSec: BytesSchema }).optional(),
  uptimeSec: z.number().int().nonnegative().optional(),
  /** agent 的全部子孙进程（claude CLI 及其拉起的 MCP server 等）：个数与 RSS 合计 */
  claude: z.object({ processes: z.number().int().nonnegative(), rssBytes: BytesSchema }).optional(),
});
export type MachineStats = z.infer<typeof MachineStatsSchema>;

/**
 * agent 自重启（agent-restart，agent ≥ 0.18.0）：运行版本与进行中的重启。
 *
 * 重启 = 预检 → 等全部会话空闲（排空）→ agent 自行退出、由 supervisor 拉起。会话的 claude
 * 子进程随 agent 一起结束，之后发消息按 resume 接上；所以要排空，不打断进行中的轮次。
 */
export const MachineRestartInfoSchema = z.object({
  /** 能否远程重启：agent 由 supervisor（systemd 等）拉起时才行 */
  available: z.boolean(),
  /** available 为 false 的原因（给人看） */
  unavailableReason: z.string().max(300).optional(),
  /** 运行中的代码版本（启动时工作区的 git HEAD，短 sha）；读不到不给 */
  revision: z.string().max(64).optional(),
  /** 工作区当前的 git HEAD（短 sha）；与 revision 不同 = 有更新还没生效 */
  workspaceRevision: z.string().max(64).optional(),
  /** 进行中的重启；没有就省略 */
  pending: z
    .object({
      /** checking：在跑预检；draining：预检通过，等会话空闲 */
      phase: z.enum(['checking', 'draining']),
      requestedAt: TimestampSchema,
      /** 排空的截止时刻：到点仍有会话在忙就取消这次重启 */
      deadline: TimestampSchema.optional(),
      /** 还在忙的会话数（排空时） */
      busySessions: z.number().int().nonnegative(),
    })
    .optional(),
});
export type MachineRestartInfo = z.infer<typeof MachineRestartInfoSchema>;

/**
 * claude 最新版本（claude-latest，agent ≥ 0.19.0）：agent 向 claude 自更新所用的发布源
 * （`downloads.claude.ai/claude-code-releases/<channel>`）查到的版本，与 claudeVersion 比较
 * 即知有没有新版本。启动后与每 6 小时自动查一次，也可手动 `machine.claude.check.request`。
 */
export const EngineInstallSchema = z.object({
  /** 包管理器（brew、apt）；开放字符串，client 不认识就原样显示 */
  manager: z.string().min(1).max(32),
  /** 机器上实际会跑的更新命令，给人看 */
  command: z.string().min(1).max(300),
});
export type EngineInstall = z.infer<typeof EngineInstallSchema>;

/** 引擎自动更新的状态（EngineSummary.autoUpdate） */
export const EngineAutoUpdateSchema = z.object({
  enabled: z.boolean(),
  /** 最近一次自动更新（手动更新不记在这里）；还没自动更新过就省略 */
  last: z
    .object({
      at: TimestampSchema,
      ok: z.boolean(),
      fromVersion: z.string().max(64),
      toVersion: z.string().max(64),
      /** ok 为 false 时的原因 */
      error: z.string().max(300).optional(),
    })
    .optional(),
});
export type EngineAutoUpdate = z.infer<typeof EngineAutoUpdateSchema>;

export const MachineClaudeLatestSchema = z.object({
  /** 查询的渠道：claude settings 的 `autoUpdatesChannel`，默认 latest */
  channel: z.enum(['latest', 'stable']),
  /** 最近一次查到的版本（如 `2.1.308`）；还没查成功过就省略 */
  version: z.string().max(64).optional(),
  /** version 的查询时刻 */
  checkedAt: TimestampSchema.optional(),
  /** 最近一次查询失败的原因（给人看）；之后查成功就清掉 */
  error: z.string().max(300).optional(),
  /** 由包管理器安装时才有（agent ≥ 0.23.0）：更新走它，version 也是它能装上的版本 */
  install: EngineInstallSchema.optional(),
});
export type MachineClaudeLatest = z.infer<typeof MachineClaudeLatestSchema>;

/** 文件查看能力（fs.list / fs.read，见 protocol §1.10） */
/** 会话 cwd 之外的可浏览根目录：`env` = TRINE_FILES_ALLOW（只能在机器上改），`trusted` = 信任目录（可远程增删） */
/** machine.info.files.roots 的条数上限（TRINE_FILES_ALLOW 不限条数，agent 超出时截断并在日志里说明） */
export const FILES_ROOTS_MAX = 256;

export const FilesRootSchema = z.object({
  path: z.string().min(1).max(4096),
  source: z.enum(['env', 'trusted']),
  /** 加入时间（trusted 才有） */
  addedAt: z.number().int().nonnegative().optional(),
});
export type FilesRoot = z.infer<typeof FilesRootSchema>;

/** 每台机器最多的文件书签数（超出时 agent 丢最旧的） */
export const FILES_BOOKMARKS_MAX = 50;

/** 文件书签：绝对路径 + 目录 / 文件。只是快捷入口，不扩大可浏览范围 */
export const FileBookmarkSchema = z.object({
  path: z.string().startsWith('/').max(4096),
  kind: z.enum(['dir', 'file']),
  /** 加入时间（agent 端记录） */
  addedAt: z.number().int().nonnegative().optional(),
});
export type FileBookmark = z.infer<typeof FileBookmarkSchema>;

export const MachineFilesInfoSchema = z.object({
  /** 单个文件可预览的字节上限 */
  maxBytes: z.number().int().positive(),
  /**
   * 会话 cwd 之外的可浏览目录（trusted-browse-dirs，agent ≥ 0.24.0）。缺失 = 旧 agent，
   * client 隐藏信任目录的管理与「位置」菜单；空数组 = 支持但还没配置。
   */
  roots: z.array(FilesRootSchema).max(FILES_ROOTS_MAX).optional(),
  /** agent 用户的 home（同上版本起）；client 据此对「信任 home 或其上级」加强提示 */
  home: z.string().max(4096).optional(),
  /**
   * 文件书签（file-bookmarks，agent ≥ 0.30.0）：机器级、所有已配对设备共享，新加的在前。
   * 缺失 = 旧 agent，client 退回只存本设备；空数组 = 支持但还没有书签。增删见 `files.bookmark.*`。
   */
  bookmarks: z.array(FileBookmarkSchema).max(FILES_BOOKMARKS_MAX).optional(),
});
export type MachineFilesInfo = z.infer<typeof MachineFilesInfoSchema>;

/** 回退能恢复的内容，对应回退对话框的选项 */
export const EngineRewindTargetSchema = z.enum(['code', 'conversation', 'both']);
export type EngineRewindTarget = z.infer<typeof EngineRewindTargetSchema>;

/**
 * 引擎能力（multi-engine）。只描述「这个引擎能不能做」；旧 agent 能不能做仍由 client 按
 * agentVersion 判断，两者都满足才显示入口。agent 端同样校验，client 隐藏入口只是体验。
 * 全部可选、缺省为不支持：新增能力时，旧 agent 不发就是没有。
 */
export const EngineCapabilitiesSchema = z.object({
  sideChat: z.literal(true).optional(),
  /** 能在 trine 里发消息；否则会话只读 */
  interactive: z.boolean().optional(),
  rewind: z.array(EngineRewindTargetSchema).max(3).optional(),
  backgroundTasks: z.boolean().optional(),
  planMode: z.boolean().optional(),
  /** 回报美元费用（D12：不回报就不显示，不填 0） */
  cost: z.boolean().optional(),
  subagentHistory: z.boolean().optional(),
  attachments: z.boolean().optional(),
  /** 能重命名、永久删除会话（归档、置顶是 trine 自己的标记，所有引擎都能用） */
  mutations: z.boolean().optional(),
  /** 能手动刷新 context 用量 */
  contextRefresh: z.boolean().optional(),
  /** 能选推理强度（session.setEffort，选项在 EngineModel / EngineSummary.efforts） */
  effort: z.boolean().optional(),
  /** 能从机器页更新引擎（machine.engine.update.request、machine.engine.check.request） */
  update: z.boolean().optional(),
  /** 能从机器页重启引擎的后台进程、重新加载登录（machine.engine.restart.request，agent ≥ 0.28.0） */
  restart: z.boolean().optional(),
});
export type EngineCapabilities = z.infer<typeof EngineCapabilitiesSchema>;

/** 引擎的一个权限模式；含义由引擎解释，见 SessionMeta.engineMode */
export const EngineModeOptionSchema = z.object({
  id: EngineModeSchema,
  label: z.string().min(1).max(32),
  description: z.string().max(200).optional(),
  /** 选中前要两击确认 */
  dangerous: z.boolean().optional(),
  /** 新会话默认选它 */
  default: z.boolean().optional(),
});
export type EngineMode = z.infer<typeof EngineModeOptionSchema>;

/** 引擎提供的模型 */
export const EngineModelSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(128),
  /** 这个模型支持的推理强度；省略 = 不能选 */
  efforts: z.array(EngineEffortSchema).max(16).optional(),
  defaultEffort: EngineEffortSchema.optional(),
  /** 不指定模型时用的就是它 */
  isDefault: z.boolean().optional(),
});
export type EngineModel = z.infer<typeof EngineModelSchema>;

/** 引擎的一个限额窗口。窗口数量和时长因账号而异，不能假设固定是 5 小时 + 7 天 */
export const EngineRateWindowSchema = z.object({
  id: z.string().min(1).max(64),
  /** 账号有多个限额桶时的桶名；只有一个桶时省略 */
  bucket: z.string().max(64).optional(),
  /** 窗口时长（分钟）；未知时省略 */
  durationMins: z.number().int().positive().optional(),
  /** 已用百分比 */
  percent: z.number().nonnegative(),
  resetsAt: TimestampSchema.optional(),
});
export type EngineRateWindow = z.infer<typeof EngineRateWindowSchema>;

/** 机器上的一个引擎 */
export const EngineSummarySchema = z.object({
  id: EngineIdSchema,
  displayName: z.string().min(1).max(64),
  version: z.string().max(64).optional(),
  /** 能新建和续接会话 */
  available: z.boolean(),
  /** available 为 false 的原因（给人看） */
  unavailableReason: z.string().max(300).optional(),
  capabilities: EngineCapabilitiesSchema,
  /** 模型目录；省略 = 由 client 自己的已知模型列表决定（Claude） */
  models: z.array(EngineModelSchema).max(64).optional(),
  /** 没有模型目录时可选的强度（Claude）；具体模型的支持范围由引擎处理 */
  efforts: z.array(EngineEffortSchema).max(16).optional(),
  /** 权限模式目录；省略 = 协议的四档 PermissionMode（Claude） */
  modes: z.array(EngineModeOptionSchema).max(16).optional(),
  /** 账号限额。Claude 的仍在 MachineInfo.rateLimits，这里不重复 */
  rateLimits: z
    .object({ windows: z.array(EngineRateWindowSchema).max(16), updatedAt: TimestampSchema })
    .optional(),
  /** 发布源上的最新版本；capabilities.update 为真才有。Claude 的在 MachineInfo.claudeLatest */
  latest: z
    .object({
      version: z.string().max(64).optional(),
      checkedAt: TimestampSchema.optional(),
      /** 最近一次检查失败的原因 */
      error: z.string().max(300).optional(),
    })
    .optional(),
  /** 由包管理器安装时才有（agent ≥ 0.23.0）：更新走它，latest 也是它能装上的版本 */
  install: EngineInstallSchema.optional(),
  /**
   * 自动更新（agent ≥ 0.31.0）：有这个字段 = 支持，可用 machine.engine.autoupdate.set 开关。
   * 开着时 agent 每次查到新版本（启动后约 30 秒、之后每 6 小时，或手动检查）就自动更新。
   */
  autoUpdate: EngineAutoUpdateSchema.optional(),
});
export type EngineSummary = z.infer<typeof EngineSummarySchema>;

// Sent with machine snapshots, so bound the entire serialized list.
export const PromptLibrarySchema = z.object({
  revision: z.string().uuid(),
  items: z.array(z.string().min(1)).max(256).refine(
    items => new TextEncoder().encode(JSON.stringify(items)).length <= 32 * 1024,
  ),
});
export type PromptLibrary = z.infer<typeof PromptLibrarySchema>;

export const SPEECH_PROFILE_MAX_BYTES = 32 * 1024;
export const SpeechReplacementSchema = z.object({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
}).strict();
export type SpeechReplacement = z.infer<typeof SpeechReplacementSchema>;

/** 跨设备共享的语音词典、本地替换规则与润色默认开关（随 machine.info 同步） */
export const SpeechProfileSchema = z.object({
  revision: z.string().uuid(),
  vocab: z.array(z.string().trim().min(1).max(64)).max(200),
  replacements: z.array(SpeechReplacementSchema).max(200),
  polishDefault: z.boolean(),
}).strict().refine(
  profile => new TextEncoder().encode(JSON.stringify(profile)).length <= SPEECH_PROFILE_MAX_BYTES,
);
export type SpeechProfile = z.infer<typeof SpeechProfileSchema>;

/** 机器信息（E2E 密文内） */
export const MachineInfoSchema = z.object({
  longTasks: z.literal(true).optional(),
  /** 启动能力单独探测，目录不可用时仍可查询、暂停或清除已登记任务。 */
  longTaskStart: z.boolean().optional(),
  promptLibrary: PromptLibrarySchema.optional(),
  // `superAgent` (removed Super Agent capabilities) is no longer declared. The
  // schema is not strict, so an older agent's field is stripped, not rejected.
  name: z.string(),
  platform: z.string(),
  osVersion: z.string(),
  agentVersion: z.string(),
  claudeVersion: z.string(),
  activeSessionCount: z.number().int().nonnegative(),
  /** 活跃会话上限（live-sessions 新增，可选；旧 agent 不发） */
  maxSessions: z.number().int().positive().optional(),
  /** 订阅限额用量（usage-display 新增，可选；agent ≥ 0.12.0）。省略 = 还没拿到 / 账号没有订阅限额 / 旧 agent */
  rateLimits: RateLimitsSchema.optional(),
  /**
   * 扩展摘要（extensions 新增，可选；agent ≥ 0.16.0）。缺失 = agent 不支持扩展，client 隐藏全部
   * 扩展入口；完整目录按 rev 另拉 `ext.catalog.request`。
   */
  extensions: MachineExtensionsSummarySchema.optional(),
  /** agent 自重启（agent-restart 新增，可选；agent ≥ 0.18.0）。缺失 = 不支持，client 隐藏重启入口 */
  restart: MachineRestartInfoSchema.optional(),
  /** claude 最新版本（claude-latest 新增，可选；agent ≥ 0.19.0）。缺失 = 不支持，client 隐藏检查入口 */
  claudeLatest: MachineClaudeLatestSchema.optional(),
  /** 文件查看（file-viewer 新增，可选；agent ≥ 0.20.0）。缺失 = 不支持或已关闭，client 隐藏文件入口 */
  files: MachineFilesInfoSchema.optional(),
  /** 机器上的引擎（multi-engine 新增，可选；agent ≥ 0.21.0）。缺失 = 旧 agent，只有 Claude Code */
  engines: z.array(EngineSummarySchema).max(16).optional(),
  /**
   * 工作目录能力（pin-order 新增，可选）。`pinOrder: true` = 认识 `cwd.pin.move`、cwd 快照带
   * `pinOrder`；缺失 = 旧 agent，client 只按置顶时间排、不显示重排入口。`create: true`（cwd-create，
   * agent ≥ 0.27.0）= 认识 `cwd.prepare.request`；缺失 = client 不预检 cwd，新建会话照旧
   */
  /**
   * 历史回看支持按需加载工具详情（`session.history.request.omitToolDetails` 与
   * `session.history.detail.request`）。缺失 = 旧 agent，历史页照旧内联全部详情。
   */
  historyDetails: z.literal(true).optional(),
  /** 支持 omitToolSummaries 与 toolSummaryIds，旧客户端仍按原格式取历史。 */
  historyToolSummaries: z.literal(true).optional(),
  /** 按消息版本与正文偏移分段取回长消息。 */
  historyTextChunks: z.literal(true).optional(),
  /** 本机离线语音听写能力（voice-input 新增，可选）。省略 = 未配置或不可用，client 隐藏语音入口 */
  speech: z.object({
    maxAudioBytes: z.number().int().positive(),
    maxDurationSec: z.number().int().positive(),
    polishAvailable: z.boolean().optional(),
    profile: SpeechProfileSchema.optional(),
  }).optional(),
  cwd: z.object({ pinOrder: z.boolean().optional(), create: z.boolean().optional() }).optional(),
});
export type MachineInfo = z.infer<typeof MachineInfoSchema>;

/** 机器在线状态（服务端可见——在线状态本身就是服务端知道的） */
export const MachineStatusSchema = z.object({
  machineId: z.string().min(1),
  online: z.boolean(),
  lastSeenAt: TimestampSchema,
});
export type MachineStatus = z.infer<typeof MachineStatusSchema>;

/** MCP server 状态（源：SDK system/init 的 mcp_servers） */
export const McpServerStatusSchema = z.object({
  name: z.string(),
  state: z.enum(['connected', 'failed', 'needs_auth']),
  toolCount: z.number().int().nonnegative(),
});
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

/** slash command 条目（源：SDK system/init 的 slash_commands） */
export const SlashCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  source: z.enum(['project', 'user', 'skill', 'plugin']),
});
export type SlashCommand = z.infer<typeof SlashCommandSchema>;

/**
 * 推送提示（信封外明文元数据，零知识边界）：
 * 只含事件类型，服务端据此触发脱敏推送（机器名 + 事件类型，不含正文/会话名）。
 */
export const PushHintSchema = z.enum([
  'permission_pending',
  'run_done',
  'run_error',
  /**
   * 以下两项 exit-plan-mode 新增：AskUserQuestion / ExitPlanMode 的挂起请求。
   *
   * **部署顺序**：pushHint 走 transport 层的 RelayFrame，旧 server 用旧枚举
   * `TransportFrameSchema.parse` 整帧校验，遇到不认识的值会把**整条 relay
   * 帧**当 malformed 丢掉（连密文一起，且不回 relay.reject）——即那条
   * permission.request 根本到不了 client。所以必须先部署 server，再升级 agent。
   */
  'question_pending',
  'plan_pending',
]);
export type PushHint = z.infer<typeof PushHintSchema>;
