import { NativeOperationSchema, NativeViewSchema } from './native.ts';
/**
 * E2E 事件帧：client ↔ agent 之间加密信封内的明文 payload。
 * 服务端永远看不到这些帧——但路由字段必须**同时**出现在密文里，
 * 见下方「信封绑定」。
 *
 * 命名约定：`域.动作`；req/resp 成对的帧用 `.request` / `.response` 后缀，
 * 以 `reqId` 关联。
 *
 * ## 信封绑定（防恶意服务端反射 / 重放 / 跨会话拼接）
 *
 * crypto_box 的双向共享密钥相同（X25519 ECDH，A→B 与 B→A 同一 key），
 * 因此只把路由元数据放在明文信封（RelayFrame）上是不够的：
 *
 * - **反射**：server 把 client 发的密文原样回发给 client，client 用同一
 *   共享密钥能解开，会把自己的指令当成 agent 的回复；
 * - **重放**：seq 只在信封上，等于让攻击者自己校验自己——server 改掉信封
 *   seq 就能重放旧密文；
 * - **跨会话拼接**：A 会话的密文挂上 B 会话的 sessionId 转发。
 *
 * 因此每帧密文内都带 `{ ts, seq, dir, sessionId? }`：
 *
 * - `dir` — 方向标记，各帧 schema 上用 `z.literal` 钉死
 *   （agent→client 恒为 `'a2c'`，client→agent 恒为 `'c2a'`）。
 *   解密后与本端角色比对：client 只接受 `a2c`，agent 只接受 `c2a`。
 * - `seq` — **密文内的 seq 才是可信值**；信封（RelayFrame）上的 seq 仅供
 *   服务端排序与断线补发路由，解密后必须比对两者一致，且相对同一
 *   (machineId, sessionId) 序列单调递增。
 * - `sessionId` — 会话级帧必带，机器级帧（machine.*、cwd.*、配对后的
 *   machine.info 等）省略；必须与信封的 sessionId 一致（含「都省略」）。
 *
 * 接收方解密后的校验顺序：dir 符合期望方向 → sessionId 与信封一致 →
 * seq 与信封一致 → seq 单调递增；任一不符即**丢弃整帧**（不要试图修复）。
 * 前三步由 `assertEnvelopeBinding()` 封装，三端复用；seq 单调性需要接收方
 * 自己持有的游标，由调用方在 assert 通过后自行推进。
 */
import { WatchSchema, ResourceNameSchema, ActionPreviewSchema, SuperChangeSchema, SuperCommandSchema, SuperQuerySchema, SuperProjectsSchema, SuperViewSchema, SuperResultSchema } from './super-agent.ts';
import { z } from 'zod';
import { LongTaskCommandSchema, LongTaskResultSchema, LongTaskSummarySchema } from './long-task.ts';
import { SeqSchema } from './transport.ts';
import {
  ATTACHMENTS_MAX_COUNT,
  AttachmentRefSchema,
  BlobIdSchema,
  BgTaskSchema,
  ContextUsageSchema,
  EXT_LIMITS,
  EXT_RECORDS_PER_SESSION,
  ExtBadgeSchema,
  ExtErrorSchema,
  ExtFeatureListSchema,
  ExtIdSchema,
  ExtLinkRefSchema,
  ExtLocalEffectSchema,
  ExtPlanSchema,
  ExtPointSchema,
  ExtPolicySchema,
  ExtRecordSchema,
  ExtWirePickItemSchema,
  ExtWireViewSchema,
  HistoryItemSchema,
  EngineIdSchema,
  EngineEffortSchema,
  EngineModeSchema,
  PromptLibrarySchema,
  MachineInfoSchema,
  MachineStatsSchema,
  McpServerStatusSchema,
  PermissionModeSchema,
  RunPhaseSchema,
  SessionMetaSchema,
  SessionStateSchema,
  SlashCommandSchema,
  SubagentInfoSchema,
  TimestampSchema,
  ToolArgDetailSchema,
  ToolResultStatusSchema,
} from '../types/index.ts';

/**
 * 帧方向：`c2a` = client → agent，`a2c` = agent → client。
 * 解密后与本端角色比对，防止恶意服务端把密文反射回发送方。
 */
export const FrameDirSchema = z.enum(['c2a', 'a2c']);
export type FrameDir = z.infer<typeof FrameDirSchema>;

/**
 * 每帧通用字段（不含 dir——dir 由各方向的 base 用 z.literal 钉死）：
 * - `ts` 事件时间戳（心跳/耗时计算基准）
 * - `seq` 与信封 seq 比对的可信副本（见文件头「信封绑定」）
 * - `sessionId` 会话级帧必带，机器级帧省略
 */
const commonBase = {
  ts: TimestampSchema,
  seq: SeqSchema,
  sessionId: z.string().min(1).optional(),
} as const;

/**
 * agent → client 帧的通用字段。dir 用 `z.literal('a2c')` 而非 enum：
 * 方向本就由帧类型唯一确定，写成字面量后 schema 层面就拒绝了方向错误的帧，
 * 无需每处再写运行时判断，类型推断也能直接得到具体方向。
 */
const a2cBase = { ...commonBase, dir: z.literal('a2c') } as const;

/** client → agent 帧的通用字段（同上，方向钉死为 `c2a`） */
const c2aBase = { ...commonBase, dir: z.literal('c2a') } as const;

// 只走机器级密文。显式拒绝会话字段，避免错误地进入普通会话的序列。
const superBase = { reqId: z.string().min(1).max(128), sessionId: z.never().optional() };
const superRequest = { ...c2aBase, ...superBase };
const superResponse = { ...a2cBase, ...superBase };
const superCursor = z.int().nonnegative();
const resourceName = ResourceNameSchema;
const location = z.string().min(1).max(1024).regex(/^[^\x00-\x1f]+$/);
const note = { space: resourceName, name: resourceName };
export const ResourceOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('catalog') }),
  z.strictObject({ kind: z.literal('index'), root: location }),
  z.strictObject({ kind: z.literal('handoff'), root: location, name: resourceName }),
  z.strictObject({ kind: z.literal('document'), root: location, name: location }),
  z.strictObject({ kind: z.literal('note'), ...note }),
  z.strictObject({ kind: z.literal('save'), ...note, version: superCursor, text: z.string().min(1).max(16384) }),
  z.strictObject({ kind: z.literal('stop'), task: z.uuid(), attempt: z.uuid(), branch: z.enum(['branchA','branchB']) }),
]);
export type ResourceOperation = z.infer<typeof ResourceOperationSchema>;
export const ResourceResultSchema = z.strictObject({
  items: z.array(location).max(256).optional(), notes: z.array(location).max(256).optional(),
  text: z.string().max(16384).optional(), version: superCursor.optional(), identity: location.optional(),
});
export type ResourceResult = z.infer<typeof ResourceResultSchema>;
const superRequests = [
  z.strictObject({ ...superRequest, type: z.literal('super.native.request'), token: z.uuid(), epoch: z.uuid(),
    settingsRevision: z.int().nonnegative(), operation: NativeOperationSchema,
    known: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  z.strictObject({ ...superRequest, type: z.literal('super.resource.request'), token: z.uuid(), epoch: z.uuid(),
    expires: superCursor, operation: ResourceOperationSchema }),
  z.strictObject({ ...superRequest, type: z.literal('super.action.request'), token: z.uuid(),
    ticket: z.union([ActionPreviewSchema.shape.ticket, z.string().regex(/^subscription:[0-9a-f-]{36}$/)]), challenge: z.uuid().optional(), allow: z.boolean().optional() })
    .refine(v => (v.allow === undefined) === (v.challenge === undefined)),
  z.strictObject({ ...superRequest, type: z.literal('super.read.request'), token: z.uuid(), epoch: z.uuid(), query: SuperQuerySchema }),
  z.strictObject({ ...superRequest, type: z.literal('super.open.request'), development: z.enum(['local','metered']).optional(), modelPolicy: z.literal(true).optional(), watches: z.literal(true).optional(), briefing: z.literal(true).optional(), briefNotice: z.literal(true).optional(), liveSession: z.uuid().optional(), version: z.literal(1), paidText: z.literal(true).optional(), subscriptionText: z.literal(true).optional(), automaticText: z.literal(true).optional(), mobileApproval: z.literal(true).optional() }),
  z.strictObject({ ...superRequest, type: z.literal('super.command.request'), token: z.uuid(), command: SuperCommandSchema }),
  z.strictObject({
    ...superRequest, type: z.literal('super.sync.request'), token: z.uuid(),
    epoch: z.uuid(), after: superCursor, limit: z.int().min(1).max(100),
  }),
] as const;
const superResponses = [
  z.strictObject({ ...superResponse, type: z.literal('super.native.response'), epoch: z.uuid(),
    digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    view: NativeViewSchema.optional(), error: z.string().max(500).optional() })
    .refine(r => r.error ? !r.digest && !r.view : !!r.view || !!r.digest),
  z.strictObject({ ...superResponse, type: z.literal('super.resource.response'), epoch: z.uuid(), result: ResourceResultSchema.nullable() }),
  z.strictObject({ ...superResponse, type: z.literal('super.action.response'), challenge: z.uuid().optional(),
    accepted: z.boolean().optional() }).refine(v => (v.accepted === undefined) !== (v.challenge === undefined)),
  z.strictObject({ ...superResponse, type: z.literal('super.read.response'), epoch: z.uuid(), cursor: superCursor, view: SuperViewSchema }),
  z.strictObject({
    ...superResponse, type: z.literal('super.open.response'),
    sourceProject: z.strictObject({ pin: z.string().regex(/^[a-f0-9]{64}$/),
      files: z.array(z.string().min(1).max(160)).min(1).max(16),
      candidates: z.array(z.strictObject({ candidate: z.string().regex(/^[a-f0-9]{64}$/),
        phase: z.enum(['reviewed', 'delivered', 'accepted']) })).max(5) }).optional(),
    projectNotes: z.array(z.strictObject({
      conversationId: z.uuid(), cursor: z.int().positive(), sourceRevision: z.int().positive(),
      text: z.string().min(1).max(8192),
    })).max(5).optional(),
    mobileApproval: z.strictObject({
      ticket: z.string().regex(/^subscription:[0-9a-f-]{36}$/),
      preview: z.string().min(1).max(131072), stage: z.enum(['prepare','share']),
    }).optional(),
    liveActions: z.array(ActionPreviewSchema).max(32).optional(), version: z.literal(1),
    modelPolicy: z.strictObject({
      revision: superCursor, preset: z.enum(['balanced','conservative','aggressive']),
      trial: z.strictObject({ maxTasks: superCursor, maxPlannerMicros: superCursor }).optional(),
      mode: z.enum(['manual','recommend','automatic']), scene: z.enum(['answer','planning','evidence']),
      analytics: z.boolean(), frozen: z.boolean(), blocked: z.boolean(), recommended: z.boolean(),
      adopted: z.boolean(), automaticAllowed: z.boolean(), baseline: z.string().max(48), candidate: z.string().max(48),
      comparison: z.array(z.strictObject({ passed: superCursor, medianMicros: z.number().nonnegative(),
        medianLatency: z.number().nonnegative() }).nullable()).length(2).optional(),
      baselineSamples: superCursor, candidateSamples: superCursor, calls: superCursor, used: superCursor,
      expanded: superCursor, lost: superCursor,
      models: z.array(z.strictObject({ id: z.string().max(48), version: z.string().max(48),
        tier: z.enum(['fast','standard','deep']), available: z.boolean(), ceiling: superCursor })).max(12),
    }).optional(),
    watches: z.array(WatchSchema).max(12).optional(),
    briefing: z.strictObject({
      enabled: z.boolean(), revision: superCursor, next: superCursor.nullable(),
      history: z.array(z.strictObject({
        id: z.uuid(), at: superCursor, retry: superCursor.nullable(),
        status: z.enum(['pending','reading','partial','silent','ready','cancelled']),
        calendar: z.string().max(1024).nullable(), todos: z.string().max(1024).nullable(),
        summary: z.string().max(1024).nullable(),
      })).max(8),
    }).optional(),
    projects: SuperProjectsSchema.optional(),
    token: z.uuid(), enabled: z.boolean(), revision: superCursor, epoch: z.uuid(), cursor: superCursor,
  }),
  z.strictObject({ ...superResponse, type: z.literal('super.command.response'), result: SuperResultSchema }),
  z.strictObject({
    ...superResponse, type: z.literal('super.sync.response'), epoch: z.uuid(), cursor: superCursor,
    reset: z.boolean(), changes: z.array(SuperChangeSchema).max(100),
  }),
  z.strictObject({ ...superResponse, type: z.literal('super.error'), reason: z.enum(['unavailable', 'reopen', 'disabled']) }),
] as const;

const ReqIdSchema = z.string().min(1);

// ---------------------------------------------------------------------------
// §1.1 聊天视图 · 流式回复（agent → client）
// ---------------------------------------------------------------------------

/** 文本增量（token 级，SDK includePartialMessages）；messageId 定位原地追加目标 */
export const AssistantDeltaSchema = z.object({
  type: z.literal('assistant.delta'),
  ...a2cBase,
  messageId: z.string().min(1),
  text: z.string(),
});

/** 一条 assistant 消息完成：终态全文覆盖，防增量乱序 */
export const AssistantDoneSchema = z.object({
  type: z.literal('assistant.done'),
  ...a2cBase,
  messageId: z.string().min(1),
  text: z.string(),
  /**
   * 本条不是模型回复，而是本地斜杠命令（`/usage`、`/cost` 等，CLI 直接给出输出、
   * 不调模型）的输出（agent ≥ 0.12.0，可选）。值是命令名（不带 `/`）；agent 不知道
   * 命令名时为空串。text 是纯文本（已去 ANSI），换行与缩进有意义，client 不要按
   * Markdown 渲染。旧 client 会 strip 掉它、照普通回复显示。
   */
  command: z.string().max(64).optional(),
});

/** 思考开始信号（MVP 只显示「思考中…」占位，不传 thinking 正文） */
export const ThinkingStartSchema = z.object({
  type: z.literal('thinking.start'),
  ...a2cBase,
  messageId: z.string().min(1),
});

/** 用户消息回显：多客户端设备时，别的设备发的消息本设备也要看到 */
export const UserMessageSchema = z.object({
  type: z.literal('user.message'),
  origin: z.literal('cli').optional(),
  ...a2cBase,
  messageId: z.string().min(1),
  /** 发起端的 clientMsgId，发起设备据此把本地暂存条目升级为已确认 */
  clientMsgId: z.string().optional(),
  text: z.string(),
  /** 附件引用（agent ≥ 0.11.0）：其他设备据此从 relay 下载并解密 */
  attachments: z.array(AttachmentRefSchema).max(ATTACHMENTS_MAX_COUNT).optional(),
  /**
   * 这条消息在本机转录里的 uuid（= 历史回看里 user 条目的 id）。回退
   * （`session.rewind`）以它定位目标消息；agent ≥ 0.9.0 才带，省略时 client 用
   * messageId 兜底（agent 进程内还记得 clientMsgId → uuid 的映射）。
   */
  uuid: z.string().min(1).optional(),
});

// ---------------------------------------------------------------------------
// §1.2 工具调用卡（原地更新，toolUseId 关联 start/end）
// ---------------------------------------------------------------------------

/**
 * 子 agent 归属（subagent-view，agent ≥ 0.8.0，可选）：子 agent 里的工具调用照常发
 * tool.start / tool.end，带上**父 Agent/Task 工具调用的 toolUseId**。client 据此把
 * 它挂到父工具卡下面而不是进顶层时间线；嵌套子 agent 自然成树（孙工具的 parent 是
 * 子 agent 里那次 Agent 调用）。省略 = 主线程工具。
 *
 * 互操作：旧 client 不认识这个字段（zod strip），会把子工具卡当顶层卡平铺——
 * 部署时须**先升级 web 再重启 agent**。
 */
const ParentToolUseIdSchema = z.string().min(1);

export const ToolStartSchema = z.object({
  type: z.literal('tool.start'),
  ...a2cBase,
  toolUseId: z.string().min(1),
  toolName: z.string().min(1),
  /** 单行参数摘要（Bash→命令、Edit→文件路径），由 agent 端生成 */
  argSummary: z.string(),
  /**
   * 文件类工具（Read / Write / Edit / MultiEdit / NotebookEdit）的完整路径（agent ≥ 0.20.0）。
   * argSummary 会把长路径缩成 `…/a/b`，client 要打开文件预览得用这个。旧 client 忽略。
   */
  filePath: z.string().min(1).max(4096).optional(),
  /** 完整参数（命令原文，保留换行）；只在 argSummary 被压成单行或截断时带，见 ToolArgDetailSchema */
  argDetail: ToolArgDetailSchema.optional(),
  /** 子 agent 的工具调用：父 Agent/Task 工具的 toolUseId（见 ParentToolUseIdSchema） */
  parentToolUseId: ParentToolUseIdSchema.optional(),
  /**
   * 子 agent 卡的附加信息（类型、前台/后台、目标状态、昵称…，见 SubagentInfoSchema）。
   * 同一 toolUseId 可重发 tool.start 只为更新它（client 原地合并，结果与子树保留）。
   */
  subagent: SubagentInfoSchema.optional(),
});

export const ToolEndSchema = z.object({
  type: z.literal('tool.end'),
  ...a2cBase,
  toolUseId: z.string().min(1),
  status: ToolResultStatusSchema,
  durationMs: z.number().int().nonnegative(),
  /** 单行结果摘要（`✓ +9 −2` / `⚠ 1 failed · 3.5s`） */
  resultSummary: z.string(),
  /** 尾部截断的输出文本（~2KB），展开查看用 */
  outputPreview: z.string().optional(),
  /** 同 tool.start：子 agent 的工具调用带父 toolUseId */
  parentToolUseId: ParentToolUseIdSchema.optional(),
  /**
   * 同 tool.start 的 subagent。启动工具返回（tool.end）≠ 子 agent 结束：后台启动时带
   * `background: true`；后台子 agent 结束时 agent 再发一帧同 id 的 tool.end 收尾并带 `state`
   */
  subagent: SubagentInfoSchema.optional(),
});

// ---------------------------------------------------------------------------
// §1.3 心跳与运行状态（agent → client）
// ---------------------------------------------------------------------------

/** 周期心跳（决策 4：agent 发，2-5s，仅运行中） */
export const RunHeartbeatSchema = z.object({
  type: z.literal('run.heartbeat'),
  ...a2cBase,
  runElapsedMs: z.number().int().nonnegative(),
  currentTool: z
    .object({
      toolUseId: z.string(),
      name: z.string(),
      elapsedMs: z.number().int().nonnegative(),
    })
    .optional(),
  /** 无输出静默毫秒数 */
  silentMs: z.number().int().nonnegative(),
  phase: RunPhaseSchema,
});

/**
 * 会话运行状态迁移（列表页状态 pill 同源）。
 *
 * `detail`：附加说明。`state: 'running'` 且带 `detail` 是**自发轮**的开始标记
 * （background-tasks 新增语义）：后台任务完成后 CLI 自己开的一轮，没有用户消息
 * 触发；`detail` 是触发说明（如「后台任务“xxx”已完成」），client 据此在时间线上
 * 该轮第一条内容前插一行「⟳ …，Claude 继续」。这一帧即使状态没变（自发轮在
 * 用户轮进行中开始）也会发；旧 client 对 running 的 run.state 不画东西，无害。
 */
export const RunStateSchema = z.object({
  type: z.literal('run.state'),
  ...a2cBase,
  state: SessionStateSchema,
  detail: z.string().optional(),
});

/** 完成卡（costUsd 源：SDK result message 的 total_cost_usd） */
export const RunDoneSchema = z.object({
  autonomous: z.literal(true).optional(),
  type: z.literal('run.done'),
  ...a2cBase,
  durationMs: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  /** 引擎不回报费用：costUsd 只是占位的 0，不显示（D12） */
  costUnknown: z.boolean().optional(),
  toolCount: z.number().int().nonnegative(),
  permissionCount: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative().optional(),
});

// ---------------------------------------------------------------------------
// §1.4 权限卡
// ---------------------------------------------------------------------------

/**
 * 引擎提供的决定选项（multi-engine，可选）。带了就由 client 按它显示按钮，并把选中的 id 放进
 * permission.respond.optionId；旧 client 忽略它，allow / deny 仍然有效。
 * 没有 updatedInput：这些引擎不支持改参数后批准，client 也不给编辑入口。
 */
export const PermissionOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(64),
  kind: z.enum(['allow_once', 'allow_session', 'reject']),
});
export type PermissionOption = z.infer<typeof PermissionOptionSchema>;

/** agent → client：canUseTool 转发 */
export const PermissionRequestSchema = z.object({
  type: z.literal('permission.request'),
  ...a2cBase,
  requestId: z.string().min(1),
  toolName: z.string().min(1),
  /** 完整工具参数（Bash 即完整命令），结构随工具而异 */
  input: z.unknown(),
  /** SDK canUseTool 提供的建议（权限规则建议等），原样透传 */
  suggestions: z.array(z.unknown()).optional(),
  requestedAt: TimestampSchema,
  /**
   * 子 agent 发起的权限请求：父 Agent/Task 工具的 toolUseId（subagent-view，
   * agent ≥ 0.8.0，可选）。agent 由 canUseTool 的 agentID（= task_id）经
   * task_started 建的映射查得；查不到就不带。client 据此在卡片上标注来源。
   */
  parentToolUseId: ParentToolUseIdSchema.optional(),
  /**
   * 来自子 agent 但对不上派生卡时（Codex 子 thread 经 rootTurnId / thread/read 认亲）：子 thread 的 id，
   * client 显示「来自子 agent · 短 id」，不让它看起来像父会话自己的审批。可选，旧 client 忽略
   */
  subagentId: z.string().min(1).max(128).optional(),
  options: z.array(PermissionOptionSchema).max(8).optional(),
});

/** 拒绝附言上限：够写几段反馈，又不让单帧无界膨胀 */
export const PERMISSION_MESSAGE_MAX = 4000;

/**
 * 拒绝附言：只限长（按原始长度——限的是帧大小，不是有效字数）。
 * 「trim 后空串视同未给」由 agent 应用时判断（permission.ts），schema 不做
 * transform：帧经过多次 parse（发送前、接收后）时保持值原样更好推理。
 */
const PermissionMessageSchema = z.string().max(PERMISSION_MESSAGE_MAX);

/** client → agent：批准/拒绝（决策 3：remember 仅本会话 + 模式串） */
export const PermissionRespondSchema = z.object({
  type: z.literal('permission.respond'),
  ...c2aBase,
  requestId: z.string().min(1),
  verdict: z.enum(['allow', 'deny']),
  /** 改参数后批准 */
  updatedInput: z.unknown().optional(),
  remember: z
    .object({
      scope: z.literal('session'),
      pattern: z.string().min(1),
    })
    .optional(),
  /**
   * 拒绝时给 Claude 的附言（exit-plan-mode 新增，可选）：agent 用它代替默认的
   * 拒绝文案，作为 tool_result 送给 Claude（如「继续规划」的反馈）。
   * trim 后为空视同未给（agent 判断）；只在 deny 时生效。
   */
  message: PermissionMessageSchema.optional(),
  /**
   * 批准的同时切换会话权限模式（exit-plan-mode 新增，可选，只在 allow 时生效）。
   * agent 把它作为 `updatedPermissions:[{type:'setMode', destination:'session'}]`
   * 交给 CLI——由 CLI 在批准这一刻原子地切模式。不要改成「批准后再发
   * session.setPermissionMode」：ExitPlanMode 批准后 CLI 自己会切回 default，
   * 两者竞态。
   */
  setMode: PermissionModeSchema.optional(),
  /** 选中的决定（permission.request.options 的 id）；只能细化 verdict，不能改变它 */
  optionId: z.string().min(1).max(64).optional(),
});

/** agent → client：多设备同步——谁批的、结果（其余设备把卡片置为已响应） */
export const PermissionResolvedSchema = z.object({
  type: z.literal('permission.resolved'),
  ...a2cBase,
  requestId: z.string().min(1),
  verdict: z.enum(['allow', 'deny']),
  /** 响应设备标识（展示用） */
  resolvedBy: z.string().optional(),
  /**
   * 用户「改参数后批准」时**实际交给 SDK 执行**的那份 input。
   *
   * 没有它的话，各端拿到的只有最初的 `permission.request.input`——改后的值
   * 仅存在于批准那台设备的组件 state 里，刷新即丢，其余设备根本不知道实际
   * 批准了什么（对一个「rm -rf x 被改成 ls」的记录来说这是要命的失真）。
   *
   * 可选，向后兼容：旧 agent 不发这个字段，新 client 照常按 `input` 显示。
   * 零知识不受影响——它在 E2E 密文内，服务端看不见。
   */
  updatedInput: z.unknown().optional(),
  /**
   * 拒绝时实际送给 Claude 的附言（仅当 client 给了非空 message；默认拒绝文案
   * 不回报）。其余设备 / 刷新后据此显示「继续规划」的反馈原文。可选，向后兼容。
   */
  message: PermissionMessageSchema.optional(),
  /** 批准时实际随之切换到的权限模式（仅 allow 且 respond 带了 setMode）。可选 */
  setMode: PermissionModeSchema.optional(),
});

/** agent 重启 / run 中止导致 pending 请求失效 */
export const PermissionInvalidatedSchema = z.object({
  type: z.literal('permission.invalidated'),
  ...a2cBase,
  requestId: z.string().min(1),
  reason: z.string(),
});

// ---------------------------------------------------------------------------
// §1.5 输入与排队
// ---------------------------------------------------------------------------

/**
 * client → agent：clientMsgId 幂等去重。
 *
 * 带附件时 text 可以为空（只发图片），但两者不能都空。附件先由发送端加密上传
 * 到 relay，这里只带引用；agent 下载、解密、落盘后再交给模型（agent ≥ 0.11.0，
 * 旧 agent 会因为不认识 attachments 之外的空 text 拒收，client 按版本探测）。
 */
const inputFields = {
  ...c2aBase,
  clientMsgId: z.string().min(1),
  /** 以 `/` 开头即项目 slash command，原样进 SDK query，agent 不解析 */
  text: z.string(),
  attachments: z.array(AttachmentRefSchema).min(1).max(ATTACHMENTS_MAX_COUNT).optional(),
};
const hasInput = (e: { text: string; attachments?: unknown[] }) => !!e.text || !!e.attachments?.length;
const emptyInput = { message: 'text and attachments cannot both be empty' };
export const InputSendSchema = z.object({
  type: z.literal('input.send'), ...inputFields, task: z.never().optional(),
}).refine(hasInput, emptyInput);

/** An old agent must reject parked steering input after a downgrade. A new
 * field on input.send alone would be stripped by older object schemas. */
export const LongTaskInputSchema = z.object({
  type: z.literal('longTask.input'), ...inputFields, sessionId: z.string().min(1),
  task: z.strictObject({ id: z.string().uuid(), revision: z.number().int().nonnegative() }),
}).refine(hasInput, emptyInput);

/**
 * agent → client：会话运行中，agent 端已排队的回执。排队期间可 `input.recall` 撤回；
 * 出队开始执行时 agent 才发这条消息的 `user.message` 回显（agent ≥ 0.15.0）。
 */
export const InputQueuedSchema = z.object({
  type: z.literal('input.queued'),
  ...a2cBase,
  clientMsgId: z.string().min(1),
});

/**
 * agent → client：一条排队中的消息**没有执行**就离开了 agent 队列（agent ≥ 0.15.0）。
 *
 * - `recalled`：`input.recall` 撤回成功。撤回没赶上（消息已开始执行）时不发本帧——
 *   那条消息的 `user.message` 回显早于撤回到达，client 据回显判定「来不及了」。
 * - `stopped`：`run.stop` 停止当前任务时，后面排着的消息一并丢弃（不再执行）。
 * - `closed`：会话被关闭（agent 退出、空闲回收、会话删除），队列随之清空。
 *
 * 排队中的消息 agent 不回显 `user.message`，出队开始执行时才回显（agent ≥ 0.15.0；
 * 更早的 agent 入队即回显）。所有设备都收到本帧，只有发起端有对应的本地条目。
 */
export const InputCancelledSchema = z.object({
  type: z.literal('input.cancelled'),
  ...a2cBase,
  clientMsgId: z.string().min(1),
  reason: z.enum(['recalled', 'stopped', 'closed']),
});

/**
 * agent → client：这条消息没被接受（agent ≥ 0.11.0；目前只有附件准备失败——
 * blob 下载 / 解密 / 落盘出错）。没进队列、也没进去重表，client 把本地条目标为
 * 失败，用户可原样重试。所有设备都收到，只有发起端有对应的本地条目。
 */
export const InputRejectedSchema = z.object({
  type: z.literal('input.rejected'),
  ...a2cBase,
  clientMsgId: z.string().min(1),
  reason: z.string(),
});

/**
 * client → agent：撤回 **agent 端**排队中的消息（收到过 input.queued 回执的）。
 *
 * 两级排队 → 两级撤回，各管各的：
 * - **agent 在线、会话运行中排队**（回执 `input.queued`）→ 用本帧，走 E2E 密文，
 *   服务端读不到内容，由 agent 按 clientMsgId 从自己的队列里删。
 * - **agent 离线、帧 parked 在 server**（回执 transport 层 `input.parked`）→
 *   用 transport.ts 的 `park.recall`：此时密文根本到不了 agent，撤回指令必须是
 *   服务端可读的明文，按 `input.parked` 回执给出的 seq 定位待删帧。
 */
export const InputRecallSchema = z.object({
  type: z.literal('input.recall'),
  ...c2aBase,
  clientMsgId: z.string().min(1),
});

/** client → agent：停止当前任务（agent 回 run.state: stopped，已产出内容保留） */
export const RunStopSchema = z.object({
  type: z.literal('run.stop'),
  ...c2aBase,
  task: z.never().optional(),
});

/** client → agent：额度重置后自动续跑（配合 error.fatal 的 retryAt） */
export const RunResumeAtSchema = z.object({
  type: z.literal('run.resumeAt'),
  ...c2aBase,
  at: TimestampSchema,
});

// ---------------------------------------------------------------------------
// §1.6 后台任务（background-tasks，agent ≥ 0.7.0）
// ---------------------------------------------------------------------------

/**
 * agent → client：会话当前所有后台任务的**全量快照**（会话级帧）。变化即发，
 * client 直接替换本地列表，不做增量合并——重连 / 补发也就不需要对账。
 * 已结束的任务只保留最近若干条（agent 侧封顶），更早的不再出现。
 *
 * 互操作：旧 client 不认识本 type，schema 层丢弃该帧（游标不推进，下一帧照常），
 * 不影响其余事件。
 */
export const BgTaskSnapshotSchema = z.object({
  type: z.literal('bgtask.snapshot'),
  ...a2cBase,
  tasks: z.array(BgTaskSchema),
});

/**
 * client → agent：停止一个后台任务（会话级帧，只作用于**已活跃**的实例，不会为它
 * 拉起会话）。agent 调 SDK `Query.stopTask(taskId)`，结果经随后的
 * `bgtask.snapshot` 体现（status 变 stopped）。
 *
 * 应答复用机器级 `session.mutate.response`（reqId 关联，targetSessionId = 本会话）：
 * 成功 `ok:true`；没有活跃实例 / 子进程 → `not_found`；SDK 调用抛错 → `io`。
 * 不另造应答帧。旧 agent 不认识本 type，schema 层丢弃 → client 只能等超时；
 * client 应按 machine.info.agentVersion 探测（≥ 0.7.0），否则不显示停止按钮。
 */
export const BgTaskStopSchema = z.object({
  type: z.literal('bgtask.stop'),
  ...c2aBase,
  reqId: ReqIdSchema,
  taskId: z.string().min(1),
});

// ---------------------------------------------------------------------------
// §1.7 子 agent 过程回看（subagent-view，agent ≥ 0.8.0）
// ---------------------------------------------------------------------------

/**
 * client → agent：拉取某次子 agent 调用（父 Agent/Task 工具的 `toolUseId`）的过程
 * ——历史回看里的 Task 卡没有实时收到的子工具卡，展开时按需拉。会话级帧，但与
 * session.history.request 一样**不拉起会话进程**：agent 只读本机子转录
 * （`<会话转录目录>/subagents/agent-<agentId>.jsonl`，按旁边 meta.json 的
 * toolUseId 找）。
 *
 * 互操作：旧 agent 不认识本 type，schema 层丢弃 → client 只能等超时；client 应按
 * machine.info.agentVersion 探测（≥ 0.8.0）。
 */
export const SubagentHistoryRequestSchema = z.object({
  type: z.literal('subagent.history.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  toolUseId: z.string().min(1),
});

/**
 * agent → client：子 agent 的过程条目（旧 → 新），**只发给请求方设备**。
 * `items` 以工具项为主（子工具卡；其中的 Agent/Task 项可再按它的 id 展开，嵌套同理），
 * 可含子 agent 的最终回复文字（assistant 项）。体积封顶同 session.history.response
 * （超了优先保留失败和在途记录，并置 `truncated`）。找不到子转录 → 空 items，不报错。
 */
export const SubagentHistoryResponseSchema = z.object({
  type: z.literal('subagent.history.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  toolUseId: z.string().min(1),
  items: z.array(HistoryItemSchema),
  /** 体积或条数封顶。旧 agent 只给 truncated，缺失数量未知。 */
  truncated: z.boolean().optional(),
  totalTools: z.number().int().nonnegative().optional(),
  omittedFailures: z.number().int().nonnegative().optional(),
  omittedRunning: z.number().int().nonnegative().optional(),
  /** 被截掉的后台启动中，结果仍未知的数量，不计入运行或失败。 */
  omittedUnknown: z.number().int().nonnegative().optional(),
});

// ---------------------------------------------------------------------------
// §1.9 附件按需拉取（agent ≥ 0.11.0）
// ---------------------------------------------------------------------------

/**
 * client → agent：取某条用户消息第 `index` 个附件的（新）blob 引用。
 *
 * 用于 blob 已过期（relay 按 TTL 清理）或从没上传过（本机 CLI 里直接粘贴的
 * 图片，只存在于转录里）的附件：agent 从本机副本或转录取出字节，重新加密上传，
 * 回一个新引用。与 session.history.request 一样**不拉起会话进程**。
 *
 * `messageId` 是历史 user 条目的 id（转录 uuid），`index` 是它 attachments 的下标。
 */
export const AttachmentFetchRequestSchema = z.object({
  type: z.literal('attachment.fetch.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  messageId: z.string().min(1),
  index: z.number().int().nonnegative().max(ATTACHMENTS_MAX_COUNT - 1),
});

export const AttachmentFetchErrorCodeSchema = z.enum(['not_found', 'io', 'unavailable']);
export type AttachmentFetchErrorCode = z.infer<typeof AttachmentFetchErrorCodeSchema>;

/** agent → client：只发给请求方设备 */
export const AttachmentFetchResponseSchema = z.object({
  type: z.literal('attachment.fetch.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  attachment: AttachmentRefSchema.optional(),
  error: z.object({ code: AttachmentFetchErrorCodeSchema, message: z.string() }).optional(),
});

// ---------------------------------------------------------------------------
// §1.10 文件查看（agent ≥ 0.20.0，client 按 machine.info.files 有无判断）
// ---------------------------------------------------------------------------

/**
 * 在会话上下文里浏览 / 预览 agent 机器上的文件（只读）。
 *
 * 范围由 agent 决定：会话 cwd 及其子目录，加上信任目录（agent 环境变量 `TRINE_FILES_ALLOW`
 * 与可远程增删的 `files.trust.*` 列表）；符号链接按真实路径判断；密钥类文件（`.env`、私钥、`.ssh`、`.git` 内部、
 * trine 自己的 home）一律拒绝。与 attachment.fetch 一样**不拉起会话进程**，只定向回请求方。
 *
 * `path` 可以是绝对路径、`~` 开头，或相对会话 cwd 的相对路径。
 */
export const FS_PATH_MAX = 4096;
/** 目录列表最多返回的条目数（超出置 truncated） */
export const FS_LIST_MAX_ENTRIES = 2000;
/** 单个文件可预览的默认字节上限（agent 在 machine.info.files.maxBytes 里报实际值） */
export const FS_READ_DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

export const FsErrorCodeSchema = z.enum(['not_found', 'denied', 'too_large', 'is_dir', 'not_dir', 'io', 'unavailable']);
export type FsErrorCode = z.infer<typeof FsErrorCodeSchema>;

/**
 * `denied` 的细分（trusted-browse-dirs，agent ≥ 0.24.0；旧 agent 不带）：
 * - `out_of_scope` 不在会话目录 / 信任目录之内（client 可以提供「信任此目录」入口）
 * - `sensitive`    密钥类路径、系统伪文件系统等不可覆盖的拒绝（不提供信任入口）
 */
export const FsDeniedReasonSchema = z.enum(['out_of_scope', 'sensitive']);
export type FsDeniedReason = z.infer<typeof FsDeniedReasonSchema>;

const FsErrorSchema = z.object({ code: FsErrorCodeSchema, message: z.string().max(500), reason: FsDeniedReasonSchema.optional() });

/** 预览方式：markdown 渲染 / 文本（含源码）/ pdf / 图片 / 其他（只能下载） */
export const FsFileKindSchema = z.enum(['markdown', 'text', 'pdf', 'image', 'binary']);
export type FsFileKind = z.infer<typeof FsFileKindSchema>;

export const FsEntrySchema = z.object({
  name: z.string().min(1).max(1024),
  type: z.enum(['file', 'dir', 'other']),
  /** 文件字节数（目录省略） */
  size: z.number().int().nonnegative().optional(),
  mtime: TimestampSchema.optional(),
  /** 列出但不允许打开（密钥类文件 / 指向范围外的符号链接） */
  denied: z.boolean().optional(),
});
export type FsEntry = z.infer<typeof FsEntrySchema>;

export const FsListRequestSchema = z.object({
  type: z.literal('fs.list.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  /** 省略 = 会话 cwd */
  path: z.string().min(1).max(FS_PATH_MAX).optional(),
});

export const FsListResponseSchema = z.object({
  type: z.literal('fs.list.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** 解析后的绝对路径 */
  path: z.string().max(FS_PATH_MAX).optional(),
  /**
   * 命中的根目录（会话 cwd、TRINE_FILES_ALLOW 或信任目录里的一项）。根之上能不能浏览由 agent
   * 按请求判断（往上走到范围外回 denied + reason out_of_scope）。
   */
  root: z.string().max(FS_PATH_MAX).optional(),
  entries: z.array(FsEntrySchema).max(FS_LIST_MAX_ENTRIES).optional(),
  truncated: z.boolean().optional(),
  error: FsErrorSchema.optional(),
});

export const FsReadRequestSchema = z.object({
  type: z.literal('fs.read.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
});

/** 读到的文件：内容在 relay blob 里（agent 用一次性 key 加密上传，同附件） */
export const FsFileSchema = z.object({
  path: z.string().min(1).max(FS_PATH_MAX),
  /** 命中的根目录（同 fs.list.response.root） */
  root: z.string().max(FS_PATH_MAX),
  name: z.string().min(1).max(1024),
  size: z.number().int().nonnegative(),
  mtime: TimestampSchema,
  mime: z.string().max(255),
  kind: FsFileKindSchema,
  blobId: BlobIdSchema,
  key: AttachmentRefSchema.shape.key,
});
export type FsFile = z.infer<typeof FsFileSchema>;

export const FsReadResponseSchema = z.object({
  type: z.literal('fs.read.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  file: FsFileSchema.optional(),
  error: FsErrorSchema.optional(),
});

/**
 * 信任目录（trusted-browse-dirs，agent ≥ 0.24.0，client 按 machine.info.files.roots 有无判断）：
 * 机器级、agent 端持久化的目录列表，除会话 cwd 外这些目录及其子目录也可浏览（密钥类照样拒绝）。
 * 对这台机器的所有会话、所有已配对设备生效。增删成功后 agent 重发 `machine.info`。
 *
 * `path` 须为绝对路径或 `~` 开头；agent 校验存在且是目录、不是 `/`、不在密钥类路径里。
 * remove 按 add 时存下的路径（machine.info.files.roots[].path）匹配。
 */
export const FILES_TRUSTED_MAX = 64;

export const FilesTrustAddSchema = z.object({
  type: z.literal('files.trust.add'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
});

export const FilesTrustRemoveSchema = z.object({
  type: z.literal('files.trust.remove'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
});

/**
 * 失败原因：
 * - `invalid`   路径格式不对（相对路径、含 NUL）
 * - `not_found` 不存在或不是目录
 * - `denied`    `/`、密钥类路径、trine home 之内
 * - `limit`     已到上限 FILES_TRUSTED_MAX
 * - `not_trusted` remove 时不在列表里（含 TRINE_FILES_ALLOW 来源，网页不能删）
 * - `failed`    其他错误（写文件失败）
 */
export const FilesTrustErrorCodeSchema = z.enum(['invalid', 'not_found', 'denied', 'limit', 'not_trusted', 'failed']);
export type FilesTrustErrorCode = z.infer<typeof FilesTrustErrorCodeSchema>;

export const FilesTrustResponseSchema = z.object({
  type: z.literal('files.trust.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** 成功时：实际存下的路径（resolve 过、`~` 已展开） */
  path: z.string().max(FS_PATH_MAX).optional(),
  error: z.object({ code: FilesTrustErrorCodeSchema, message: z.string().max(500) }).optional(),
});

/**
 * 文件书签（file-bookmarks，agent ≥ 0.30.0，client 按 machine.info.files.bookmarks 有无判断）：
 * 机器级、agent 端持久化（`~/.trine/bookmarks.json`），所有已配对设备共享。增删成功后 agent
 * 重发 `machine.info`。书签只是快捷入口，不扩大可浏览范围，agent 不检查路径是否存在。
 *
 * - add：`path` 须为绝对路径（不含 NUL），agent 规范化（去掉 `.`/`..`、末尾 `/`）后存下；
 *   已存在则移到最前（kind 以这次为准）；超出 FILES_BOOKMARKS_MAX 丢最旧的
 * - remove：按存下的路径匹配；不在列表里也算成功（多设备同时删不报错）
 */
export const FilesBookmarkAddSchema = z.object({
  type: z.literal('files.bookmark.add'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
  kind: z.enum(['dir', 'file']),
});

export const FilesBookmarkRemoveSchema = z.object({
  type: z.literal('files.bookmark.remove'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
});

/** `invalid` 路径不是绝对路径或含 NUL；`failed` 其他（关闭了文件查看、写文件失败） */
export const FilesBookmarkErrorCodeSchema = z.enum(['invalid', 'failed']);
export type FilesBookmarkErrorCode = z.infer<typeof FilesBookmarkErrorCodeSchema>;

export const FilesBookmarkResponseSchema = z.object({
  type: z.literal('files.bookmark.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** 成功时：实际存下 / 删掉的路径（规范化过） */
  path: z.string().max(FS_PATH_MAX).optional(),
  error: z.object({ code: FilesBookmarkErrorCodeSchema, message: z.string().max(500) }).optional(),
});

// ---------------------------------------------------------------------------
// §1.8 回退（rewind，agent ≥ 0.9.0）
// ---------------------------------------------------------------------------

/**
 * 回退模式，对应 Claude Code `/rewind` 的三个选项：
 * - `both`         代码 + 对话
 * - `conversation` 只回退对话（模型上下文截断到目标消息之前，文件不动）
 * - `code`         只还原文件（对话不动）
 */
export const RewindModeSchema = z.enum(['both', 'conversation', 'code']);
export type RewindMode = z.infer<typeof RewindModeSchema>;

/**
 * 回退失败原因：
 * - `busy`        会话运行中 / 等待批准 / 有排队消息 / 有后台任务在跑
 * - `not_found`   目标消息不在当前对话主链上（或会话不存在）
 * - `invalid`     请求的模式不适用（如回退对话到第一条消息之前）
 * - `unavailable` 没有可用的文件快照（开启 checkpoint 之前的轮次等）
 * - `io`          读转录 / 调 SDK 失败，或 agent 内部异常
 */
export const RewindErrorCodeSchema = z.enum(['busy', 'not_found', 'invalid', 'unavailable', 'io']);
export type RewindErrorCode = z.infer<typeof RewindErrorCodeSchema>;

const RewindErrorSchema = z.object({ code: RewindErrorCodeSchema, message: z.string() });

/**
 * 回退的目标消息 id：user 条目的转录 uuid（`user.message.uuid` / 历史条目 id），
 * 或者实时回显的 messageId（= clientMsgId，agent 进程内能映射回 uuid）。
 * 语义是「回到这条消息发出之前」：这条消息本身也被撤掉。
 */
const RewindTargetSchema = z.string().min(1);

/** 文件改动统计（SDK rewindFiles 的结果）；路径相对会话 cwd，cwd 之外的保持绝对路径 */
export const RewindFilesStatSchema = z.object({
  filesChanged: z.array(z.string()),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type RewindFilesStat = z.infer<typeof RewindFilesStatSchema>;

/**
 * client → agent：预览一次回退（不改任何东西）。会话级帧；会话没有子进程时
 * agent 会临时起一个（不发消息）来读文件快照，所以可能要一两秒。
 */
export const SessionRewindPreviewSchema = z.object({
  type: z.literal('session.rewind.preview'),
  ...c2aBase,
  reqId: ReqIdSchema,
  targetMessageId: RewindTargetSchema,
});

/**
 * agent → client：预览结果，**只发给请求方设备**。会话根本打不开（不存在 / 并发已满）
 * 时以机器级帧（不带 sessionId）回 `not_found`——client 只按 reqId 关联，两种都收得到。
 * `ok:false` 表示整个请求不成立（busy / not_found / io），此时其余字段省略。
 * `ok:true` 时分别给出对话与代码两部分能不能回退：
 * - `conversation.available` false 时 `reason` 说明原因（如目标是第一条消息）；
 * - `files.available` false 时 `reason` 说明原因（如没有快照）；true 时带改动统计。
 * `text` 是目标消息原文，供确认界面展示、回退后预填输入框。
 */
export const SessionRewindPreviewResponseSchema = z.object({
  type: z.literal('session.rewind.preview.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  error: RewindErrorSchema.optional(),
  text: z.string().optional(),
  conversation: z.object({ available: z.boolean(), reason: z.string().optional() }).optional(),
  files: z
    .object({ available: z.boolean(), reason: z.string().optional() })
    .extend(RewindFilesStatSchema.partial().shape)
    .optional(),
});

/**
 * client → agent：执行回退。`both` 先还原文件、再截断对话；文件还原失败则整体失败、
 * 对话不动。成功后 agent 先广播 `session.rewound`，再回 `session.rewind.response`。
 */
export const SessionRewindSchema = z.object({
  type: z.literal('session.rewind'),
  ...c2aBase,
  reqId: ReqIdSchema,
  targetMessageId: RewindTargetSchema,
  mode: RewindModeSchema,
});

/**
 * agent → client：回退结果，**只发给请求方设备**。`files` 只在还原了文件时带；
 * `skippedLinks` 是因符号链接等原因没敢还原的文件数。`text` 同 preview。
 */
export const SessionRewindResponseSchema = z.object({
  type: z.literal('session.rewind.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  error: RewindErrorSchema.optional(),
  text: z.string().optional(),
  files: RewindFilesStatSchema.extend({ skippedLinks: z.number().int().nonnegative().optional() }).optional(),
});

/**
 * agent → client：会话已回退（会话级广播，所有设备）。`conversation` 为 true 时
 * client 把时间线从目标消息起（含）截掉：`targetMessageIds` 列出这条消息可能的
 * 各种 id（转录 uuid、clientMsgId），哪个能对上本地条目就用哪个；都对不上就清空
 * 时间线重新拉历史。只回退了代码时时间线不动。
 *
 * 互操作：旧 client 不认识本 type，schema 层丢弃——它的时间线会保留已回退的消息，
 * 刷新历史后恢复正确。
 */
export const SessionRewoundSchema = z.object({
  type: z.literal('session.rewound'),
  ...a2cBase,
  targetMessageIds: z.array(z.string().min(1)).min(1),
  mode: RewindModeSchema,
  /** 还原的文件数（只回退对话时省略） */
  filesChanged: z.number().int().nonnegative().optional(),
});

// ---------------------------------------------------------------------------
// §2 会话列表与会话管理
// ---------------------------------------------------------------------------

export const SessionListRequestSchema = z.object({
  type: z.literal('session.list.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

export const SessionListResponseSchema = z.object({
  type: z.literal('session.list.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  sessions: z.array(SessionMetaSchema),
});

/**
 * agent → client：列表增量（新会话）——广播给该机器的所有客户端设备。
 * 与 `session.create.response` 分工：发起端靠 response 的 reqId 关联自己那次
 * 请求（拿到 sessionId 才能跳转进会话），其余设备靠本广播刷新列表。
 * 发起端两帧都会收到，按 sessionId 幂等去重即可。
 */
export const SessionCreatedSchema = z.object({
  type: z.literal('session.created'),
  ...a2cBase,
  session: SessionMetaSchema,
});

/** agent → client：列表增量（标题生成、状态迁移、成本累计），全量快照覆盖 */
export const SessionUpdatedSchema = z.object({
  type: z.literal('session.updated'),
  ...a2cBase,
  session: SessionMetaSchema,
});

/** client → agent：新建会话（cwd 默认值 = 该机器 defaultCwd） */
export const SessionCreateSchema = z.object({
  type: z.literal('session.create'),
  ...c2aBase,
  reqId: ReqIdSchema,
  cwd: z.string().min(1),
  model: z.string().min(1),
  permissionMode: PermissionModeSchema,
  /** 新建到哪个引擎（multi-engine，agent ≥ 0.21.0）；省略 = Claude Code */
  engine: EngineIdSchema.optional(),
  /** 非 Claude 引擎自己的权限模式，见 SessionMeta.engineMode；Claude 忽略 */
  engineMode: EngineModeSchema.optional(),
  /** 推理强度（agent ≥ 0.22.0，capabilities.effort）；省略 = 跟随引擎自己的配置 */
  effort: EngineEffortSchema.optional(),
});

/**
 * agent → client：session.create 的应答，以 reqId 关联发起端那次请求。
 * 会话本身的存在性通知走 `session.created` 广播（见其注释）。
 */
export const SessionCreateResponseSchema = z.object({
  type: z.literal('session.create.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  session: SessionMetaSchema,
});

// --- §2 会话元数据命令：重命名 / 归档 / 永久删除（session-list-v2） ---
//
// 三条 c2a 都是**会话级**帧（带 sessionId，与同会话的 input.send 在 agent 的
// 命令链上串行），但 agent **不会**因此把会话 resume 起来（不占并发名额）。
// 应答统一走**机器级** `session.mutate.response`（reqId 关联），业务拒绝也在
// 这里表达，不用 error.fatal——后者会进聊天时间线且无法关联请求。
// 成功时另有广播：rename/archive/pin → `session.updated`；delete → `session.removed`。
//
// 互操作：旧 agent 不认识这些 type，schema 层静默丢弃 → client 的 request()
// 只能等超时；client 应按 machine.info.agentVersion 做能力探测（>= 0.2.0）。

/**
 * client → agent：重命名（与 CLI `/rename` 写同一条 custom-title 记录）。
 * agent 侧按 SDK 读取时的同款规则规范化 title，规范化后为空 → `invalid`。
 */
export const SessionRenameSchema = z.object({
  type: z.literal('session.rename'),
  ...c2aBase,
  sessionId: z.string().min(1),
  reqId: ReqIdSchema,
  title: z.string(),
});

/** client → agent：归档 / 取消归档。运行中、等待批准、有排队消息 → `busy` */
export const SessionArchiveSchema = z.object({
  type: z.literal('session.archive'),
  ...c2aBase,
  sessionId: z.string().min(1),
  reqId: ReqIdSchema,
  archived: z.boolean(),
});

/**
 * client → agent：置顶 / 取消置顶（sidebar-pin，agent 0.14.0 起）。不看会话忙不忙；
 * 归档会顺带清掉置顶。成功时广播 `session.updated`（带或不带 pinnedAt）。
 */
export const SessionPinSchema = z.object({
  type: z.literal('session.pin'),
  ...c2aBase,
  sessionId: z.string().min(1),
  reqId: ReqIdSchema,
  pinned: z.boolean(),
});

/**
 * client → agent：永久删除（删本机转录，不可逆）。只允许删**已归档**的会话
 * （否则 `not_archived`），忙或本机 60s 内有写入 → `busy`。
 */
export const SessionDeleteSchema = z.object({
  type: z.literal('session.delete'),
  ...c2aBase,
  sessionId: z.string().min(1),
  reqId: ReqIdSchema,
});

/**
 * 会话元数据命令的失败原因：
 * - `busy`         会话运行中 / 等待批准 / 有排队消息；删除时还含「本机 60s 内写过转录」
 * - `not_found`    agent 找不到这个会话（无活跃实例、无本地记录、SDK 也查不到）
 * - `not_archived` 删除未归档的会话（协议层兜底：只能删已归档的）
 * - `invalid`      参数不合法（如规范化后标题为空）
 * - `io`           读写转录 / 本地状态文件失败，或 agent 内部异常
 * - `deleted`      该会话已被永久删除（agent 墓碑命中）
 */
export const SessionMutateErrorCodeSchema = z.enum([
  'busy',
  'not_found',
  'not_archived',
  'invalid',
  'io',
  'deleted',
]);
export type SessionMutateErrorCode = z.infer<typeof SessionMutateErrorCodeSchema>;

/**
 * agent → client：rename / archive / delete 共用的应答（**机器级**帧，reqId 关联）。
 *
 * 目标会话放在 `targetSessionId` 而**不是** `sessionId`：密文里的 `sessionId`
 * 是信封绑定字段（见文件头），带上它这帧就成了会话级帧——既违背「应答走机器级」
 * （client 会把它当成该会话时间线里的事件），也会为一个可能从没打开过的会话
 * 开一条 a2c seq 流。
 *
 * 墓碑命中时，agent 对**任何**带 reqId 的会话级请求（含 session.status.request
 * 等）都回本帧 `ok:false, code:'deleted'`——client 的 request() 只按 reqId 关联。
 */
export const SessionMutateResponseSchema = z.object({
  type: z.literal('session.mutate.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  targetSessionId: z.string().min(1),
  ok: z.boolean(),
  /** ok 为 false 时必带 */
  error: z
    .object({
      code: SessionMutateErrorCodeSchema,
      message: z.string(),
    })
    .optional(),
});

/**
 * agent → client：会话已被永久删除（机器级广播，所有设备据此清掉本地缓存）。
 * 字段名用 `targetSessionId` 的原因同 `session.mutate.response`。
 * 旧 client 不认识本 type 会静默丢弃，该行保留到下次刷新列表。
 */
export const SessionRemovedSchema = z.object({
  type: z.literal('session.removed'),
  ...a2cBase,
  targetSessionId: z.string().min(1),
});

// --- §6.1 会话控制命令（协议级，不走文本，本地即时响应零成本） ---

export const SessionSetModelSchema = z.object({
  type: z.literal('session.setModel'),
  ...c2aBase,
  model: z.string().min(1),
});

/**
 * client → agent：改推理强度，下一轮生效（agent ≥ 0.22.0，只在 capabilities.effort 为真时发）。
 * 省略 effort = 回到模型的默认强度。结果随 session.updated 回来。
 */
export const SessionSetEffortSchema = z.object({
  type: z.literal('session.setEffort'),
  ...c2aBase,
  effort: EngineEffortSchema.optional(),
});

export const SessionSetPermissionModeSchema = z.object({
  type: z.literal('session.setPermissionMode'),
  ...c2aBase,
  mode: PermissionModeSchema,
  /** 非 Claude 引擎自己的权限模式，见 SessionMeta.engineMode；Claude 忽略 */
  engineMode: EngineModeSchema.optional(),
});

export const SessionSetCwdSchema = z.object({
  type: z.literal('session.setCwd'),
  ...c2aBase,
  cwd: z.string().min(1),
});

export const SessionStatusRequestSchema = z.object({
  type: z.literal('session.status.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

export const SessionStatusResponseSchema = z.object({
  type: z.literal('session.status.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  model: z.string(),
  cwd: z.string(),
  permissionMode: PermissionModeSchema,
  costUsd: z.number().nonnegative(),
  /** 最近一次已知的 context 用量（SessionMeta.context）；还没取到时两者都是 0 */
  contextUsedTokens: z.number().int().nonnegative(),
  contextLimitTokens: z.number().int().nonnegative(),
  agentVersion: z.string(),
  claudeVersion: z.string(),
});

/**
 * client → agent：重新取一次本会话的 context 用量（手动刷新，agent ≥ 0.13.0）。
 * 会话级帧。会话有子进程就直接查；没有就临时起一个 resume 该会话、不发消息的
 * claude 查完即关（约 2 秒，不写转录）。新值随 `session.updated`（SessionMeta.context）
 * 广播给所有设备，再回 `session.context.response`。
 */
export const SessionContextRequestSchema = z.object({
  type: z.literal('session.context.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * agent → client：`session.context.request` 的应答，**只发给请求方设备**。会话打不开
 * （不存在 / 并发已满）时以机器级帧回 `not_found`，client 只按 reqId 关联。运行中也能查
 * （查的是当前进程里的上下文）。
 */
export const SessionContextResponseSchema = z.object({
  type: z.literal('session.context.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  context: ContextUsageSchema.optional(),
  error: z.object({ code: z.enum(['not_found', 'failed']), message: z.string() }).optional(),
});

export const McpStatusRequestSchema = z.object({
  type: z.literal('mcp.status.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

export const McpStatusResponseSchema = z.object({
  type: z.literal('mcp.status.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  servers: z.array(McpServerStatusSchema),
});

/**
 * client → agent：拉取本机转录历史（决策 D8：历史回看由 agent 读本机会话存储
 * 按需拉取）。会话级帧（sessionId 在信封），但 agent **不会**为它拉起会话进程。
 *
 * - `before` — 不透明游标：上一页响应的 `nextBefore`（实为某条目 id）；省略 = 最新一页
 * - `limit` — 每页条数上限，省略由 agent 定（默认 200）
 */
export const SessionHistoryRequestSchema = z.object({
  type: z.literal('session.history.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  before: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /**
   * 紧凑模式：历史工具项省略 argDetail / outputPreview（保留失败工具，原条目有详情时置
   * `detailsOmitted: true`），展开时经 `session.history.detail.request` 按需拉取。
   * 省略 / false = 原样内联全部详情（旧 client 行为不变）。
   */
  omitToolDetails: z.boolean().optional(),
});

/**
 * client → agent：按需拉取某条历史工具调用的详情（`argDetail` / `outputPreview`）。
 * 会话级帧，但与 `session.history.request` 一样**不拉起会话进程**；应答只定向发给请求方设备。
 * client 仅在 `machine.info.historyDetails === true` 时使用。
 */
export const SessionHistoryDetailRequestSchema = z.object({
  type: z.literal('session.history.detail.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  toolUseId: z.string().min(1),
});

/**
 * agent → client：单条历史工具调用的按需详情，**只发给请求方设备**。
 * 找不到该工具调用时 `found: false`；读取出错时 `found: false` 并带 `error`（不发会话级 error.fatal）。
 */
export const SessionHistoryDetailResponseSchema = z.object({
  type: z.literal('session.history.detail.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  toolUseId: z.string().min(1),
  found: z.boolean(),
  argDetail: ToolArgDetailSchema.optional(),
  outputPreview: z.string().optional(),
  error: z.object({ message: z.string().max(300) }).optional(),
});

/**
 * agent → client：历史一页，`items` 按时间正序（旧 → 新），是 `before` 之前
 * 最近的若干条。**只发给请求方设备**（其余设备那条子流跳一号，协议允许）。
 *
 * 整帧体积由 agent 封顶（会进服务端离线补发存储），超了就少给几条并置
 * `hasMore`；`hasMore` 时 `nextBefore` 即翻下一页用的游标。
 * 会话不存在 / 无转录 → 空 items、hasMore false，不报错。
 *
 * 读取出错（agent ≥ 0.29.1）：空 items、hasMore false，并带 `error`，只回给请求方；
 * 不再走会话级 error.fatal（那会把正在跑的一轮误显示成出错 / 已停止）。旧 agent
 * 出错时不应答，client 只能等超时。
 */
export const SessionHistoryResponseSchema = z.object({
  type: z.literal('session.history.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  items: z.array(HistoryItemSchema),
  hasMore: z.boolean(),
  nextBefore: z.string().min(1).optional(),
  error: z.object({ message: z.string().max(300) }).optional(),
});

/**
 * client → agent：拉取会话 cwd 下可用的斜杠命令（项目/用户 skill 与命令）。
 * 会话级帧（sessionId 在信封），但 agent **不会**为它拉起会话进程——
 * 用一个不发消息的探测 query 取 `supportedCommands()`，按 cwd 缓存。
 *
 * 用途：`session.capabilities` 只在会话进程起来（首条消息）后才有，刷新 /
 * agent 重启后打开会话、发消息前斜杠菜单就能拿到命令清单。
 */
export const SessionCommandsRequestSchema = z.object({
  type: z.literal('session.commands.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * agent → client：斜杠命令清单（带 description，SDK init 那份没有）。
 * **只发给请求方设备**。探测失败 / 无 cwd → 空数组，不报错。
 */
export const SessionCommandsResponseSchema = z.object({
  type: z.literal('session.commands.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  slashCommands: z.array(SlashCommandSchema),
});

/** agent → client：会话就绪时推能力清单（源：SDK system/init） */
export const SessionCapabilitiesSchema = z.object({
  type: z.literal('session.capabilities'),
  ...a2cBase,
  slashCommands: z.array(SlashCommandSchema),
  /** 可用模型列表，以 agent 上报为准 */
  models: z.array(z.string()),
  mcpServers: z.array(McpServerStatusSchema),
});

// ---------------------------------------------------------------------------
// §3 机器管理（E2E 部分；在线状态在 transport 层）
// ---------------------------------------------------------------------------

export const MachineInfoEventSchema = z.object({
  type: z.literal('machine.info'),
  ...a2cBase,
  info: MachineInfoSchema,
});

export const PromptReplaceSchema = z.object({
  type: z.literal('prompt.replace'),
  ...c2aBase,
  reqId: ReqIdSchema,
  library: PromptLibrarySchema,
});

export const PromptReplaceResponseSchema = z.object({
  type: z.literal('prompt.replace.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  status: z.enum(['saved', 'conflict', 'failed']),
});

export const MachineRenameSchema = z.object({
  type: z.literal('machine.rename'),
  ...c2aBase,
  name: z.string().min(1),
});

export const MachineUnpairSchema = z.object({
  type: z.literal('machine.unpair'),
  ...c2aBase,
});

// --- §3.1 远程更新代理机上的 claude（claude-update，agent 0.4.0 起） ---
//
// 语义：agent 用它解析出的 claude 可执行文件（与会话实际拉起的是同一个）跑
// `claude update`，完成后重新探测版本、广播 `machine.info`，再回应答。
// **运行中的会话不重启**——它们的子进程还是旧版，只有此后新起（含空闲回收后
// 重新 resume）的会话才用新版。
//
// 互操作：旧 agent 不认识本 type，schema 层静默丢弃 → client 只能等超时；
// client 应按 machine.info.agentVersion 做能力探测（>= 0.4.0）。

/** `machine.claude.update.response.output` 的长度上限（字符数，尾部截断） */
export const CLAUDE_UPDATE_OUTPUT_MAX = 4096;

/** client → agent：在代理机上执行 `claude update`（机器级帧） */
export const MachineClaudeUpdateRequestSchema = z.object({
  type: z.literal('machine.claude.update.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * `claude update` 的失败原因：
 * - `busy`      已有一次更新在进行中（单飞，不排队）
 * - `not_found` 代理机上没解析到全局 claude（会话在用 SDK 内置版本，无从更新）
 * - `timeout`   超时被 kill（agent 侧上限 5 分钟）
 * - `failed`    起不来 / 非零退出
 */
export const ClaudeUpdateErrorCodeSchema = z.enum(['busy', 'not_found', 'timeout', 'failed']);
export type ClaudeUpdateErrorCode = z.infer<typeof ClaudeUpdateErrorCodeSchema>;

/**
 * agent → client：`machine.claude.update.request` 的应答（机器级，reqId 关联）。
 *
 * - `fromVersion` / `toVersion` 是 `claude --version` 的首行（与 machine.info
 *   的 claudeVersion 同口径）；两者相等 = 已是最新。`busy` / `not_found` 时
 *   两者都是 agent 当前记着的版本。
 * - `output` 是 stdout+stderr 按到达顺序合并、去 ANSI 后的**尾部**，至多
 *   `CLAUDE_UPDATE_OUTPUT_MAX` 字符；`outputTruncated` 表示前面有被截掉的部分。
 */
export const MachineClaudeUpdateResponseSchema = z.object({
  type: z.literal('machine.claude.update.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  fromVersion: z.string(),
  toVersion: z.string(),
  output: z.string().max(CLAUDE_UPDATE_OUTPUT_MAX),
  outputTruncated: z.boolean().optional(),
  /** ok 为 false 时必带 */
  error: z
    .object({
      code: ClaudeUpdateErrorCodeSchema,
      message: z.string(),
    })
    .optional(),
});

// --- §3.1b 更新其他引擎（agent 0.22.0 起，capabilities.update 为真才发） ---

/** client → agent：在代理机上更新引擎（机器级帧，语义同 machine.claude.update.request） */
export const MachineEngineUpdateRequestSchema = z.object({
  type: z.literal('machine.engine.update.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
});

export const MachineEngineUpdateResponseSchema = MachineClaudeUpdateResponseSchema.extend({
  type: z.literal('machine.engine.update.response'),
  engine: EngineIdSchema,
});

/** client → agent：立即查一次引擎的最新版本；结果先随 machine.info 广播，再回应答 */
export const MachineEngineCheckRequestSchema = z.object({
  type: z.literal('machine.engine.check.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
});

export const MachineEngineCheckResponseSchema = z.object({
  type: z.literal('machine.engine.check.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
  ok: z.boolean(),
  /** 引擎当前版本；未知时省略 */
  currentVersion: z.string().max(64).optional(),
  latest: z.object({ version: z.string().max(64) }).optional(),
  error: z.object({ code: z.enum(['failed']), message: z.string().max(300) }).optional(),
});

// --- §3.1b' 引擎自动更新开关（agent 0.31.0 起，EngineSummary.autoUpdate 存在才发） ---
//
// 开关存在 agent（机器级，所有已配对设备共享），新状态随 machine.info 广播后再回应答。
// 打开时 agent 立即查一次最新版本，有新版就更新；之后每次版本检查查到新版都自动更新。

/** client → agent：打开 / 关闭某个引擎的自动更新（机器级帧） */
export const MachineEngineAutoUpdateSetSchema = z.object({
  type: z.literal('machine.engine.autoupdate.set'),
  ...c2aBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
  enabled: z.boolean(),
});

/**
 * - `not_found` 这台机器不能自动更新这个引擎
 * - `failed`    保存设置失败
 */
export const MachineEngineAutoUpdateResponseSchema = z.object({
  type: z.literal('machine.engine.autoupdate.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
  ok: z.boolean(),
  /** 应答时的开关状态（失败时是原来的状态） */
  enabled: z.boolean(),
  error: z.object({ code: z.enum(['not_found', 'failed']), message: z.string().max(300) }).optional(),
});

// --- §3.1c 重启引擎的后台进程（agent 0.28.0 起，capabilities.restart 为真才发） ---
//
// 语义：换掉 trine 自己的引擎进程（Codex 是 `codex app-server`），下次调用起新进程、重新读登录；
// 机器上的 Codex 常驻 daemon（本机 Codex TUI 用的那个）在跑时一并重启。用途：换账号后旧进程
// 不重新加载登录（Codex 认账号 id 不同就不热加载）。有会话在回复时拒绝（busy），不打断轮次；
// 空闲的已加载会话下一条消息自动 resume。

/** client → agent：重启引擎的后台进程（机器级帧） */
export const MachineEngineRestartRequestSchema = z.object({
  type: z.literal('machine.engine.restart.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
});

/**
 * - `busy`         有会话在回复或有排队消息，没有重启
 * - `unavailable`  这台机器不能重启这个引擎
 * - `failed`       重启出错
 */
export const EngineRestartErrorCodeSchema = z.enum(['busy', 'unavailable', 'failed']);
export type EngineRestartErrorCode = z.infer<typeof EngineRestartErrorCodeSchema>;

/**
 * 机器上的常驻 daemon：`restarted` 已重启；`not_running` 没在跑（不替用户拉起）；
 * `failed` 重启失败（`daemonMessage` 带原因）。trine 自己的进程已经换掉，ok 仍为 true。
 */
export const EngineDaemonRestartSchema = z.enum(['restarted', 'not_running', 'failed']);
export type EngineDaemonRestart = z.infer<typeof EngineDaemonRestartSchema>;

/** agent → client：`machine.engine.restart.request` 的应答（机器级，reqId 关联） */
export const MachineEngineRestartResponseSchema = z.object({
  type: z.literal('machine.engine.restart.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  engine: EngineIdSchema,
  ok: z.boolean(),
  /** ok 时：机器上常驻 daemon 的处理结果；引擎没有 daemon 时省略 */
  daemon: EngineDaemonRestartSchema.optional(),
  daemonMessage: z.string().max(300).optional(),
  /** ok 为 false 时必带 */
  error: z.object({ code: EngineRestartErrorCodeSchema, message: z.string().max(300) }).optional(),
});

// --- §3.1a 检查 claude 最新版本（claude-latest，agent 0.19.0 起） ---
//
// 语义：agent 立即向发布源查一次最新版本（不安装），先广播带新 `claudeLatest` 的
// `machine.info`，再回应答。agent 平时也会自动查（启动后与每 6 小时），client 不必定时发。
//
// 互操作：旧 agent 不认识本 type → client 只能等超时；client 按 machine.info.claudeLatest 有无探测。

/** client → agent：立即检查 claude 最新版本（机器级帧） */
export const MachineClaudeCheckRequestSchema = z.object({
  type: z.literal('machine.claude.check.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/** agent → client：`machine.claude.check.request` 的应答（机器级，reqId 关联） */
export const MachineClaudeCheckResponseSchema = z.object({
  type: z.literal('machine.claude.check.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** agent 当前记着的会话所用版本（与 machine.info.claudeVersion 同口径） */
  currentVersion: z.string(),
  /** ok 时：查到的最新版本与渠道 */
  latest: z.object({ version: z.string().max(64), channel: z.enum(['latest', 'stable']) }).optional(),
  /** ok 为 false 时必带（网络 / 返回内容不认识） */
  error: z.object({ code: z.enum(['failed']), message: z.string().max(300) }).optional(),
});

// --- §3.2 手动刷新订阅限额用量（usage-display，agent 0.12.0 起） ---
//
// 语义：agent 向 Claude 查一次当前账号的 5 小时 / 7 天用量。有活跃会话进程时借用它，
// 没有就临时起一个不发消息的 claude 进程，用完即关——所以只给手动刷新用，client
// 不要定时发。拿到后先广播 `machine.info`（带新的 rateLimits），再回应答。
//
// 互操作：旧 agent 不认识本 type → client 只能等超时；client 按 agentVersion 探测。

/** client → agent：刷新订阅限额用量（机器级帧） */
export const MachineUsageRequestSchema = z.object({
  type: z.literal('machine.usage.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * 刷新失败原因：
 * - `unavailable` 账号没有订阅限额（API key / Bedrock / Vertex 等）
 * - `failed`      查询出错 / 超时 / 返回形状不认识
 */
export const UsageErrorCodeSchema = z.enum(['unavailable', 'failed']);
export type UsageErrorCode = z.infer<typeof UsageErrorCodeSchema>;

/** agent → client：`machine.usage.request` 的应答（机器级，reqId 关联） */
export const MachineUsageResponseSchema = z.object({
  type: z.literal('machine.usage.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** ok 为 false 时必带 */
  error: z
    .object({
      code: UsageErrorCodeSchema,
      message: z.string(),
    })
    .optional(),
});

// --- §3.2a 重启 agent（agent-restart，agent 0.18.0 起） ---
//
// 语义：`schedule` 先预检（依赖与工作区代码能否加载），通过后进入排空：等全部会话
// 不在跑、没有排队消息和后台任务，再退出由 supervisor 拉起；`now` 预检通过后不等，立即
// 重启（进行中的轮次会被打断）；`cancel` 取消还没执行的重启。应答在预检结束（或取消）后
// 发；进度与结果另以 `machine.info.restart` 广播，重启后的新进程会再发一份 machine.info。
//
// 互操作：旧 agent 不认识本 type → client 只能等超时；client 按 machine.info.restart 有无探测。

/** `machine.agent.restart.response.error.output` 的长度上限（预检输出尾部） */
export const AGENT_RESTART_OUTPUT_MAX = 4096;

/** client → agent：重启 agent（机器级帧） */
export const MachineAgentRestartRequestSchema = z.object({
  type: z.literal('machine.agent.restart.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  action: z.enum(['schedule', 'now', 'cancel']),
});

/**
 * 重启失败原因：
 * - `unavailable`  agent 不是由 supervisor 拉起的，退出后没人拉起
 * - `busy`         已有一次预检在进行中
 * - `check_failed` 预检没通过（依赖装不上 / 工作区代码加载失败），没有重启
 * - `not_pending`  cancel 时没有待执行的重启
 * - `failed`       其他错误
 */
export const AgentRestartErrorCodeSchema = z.enum(['unavailable', 'busy', 'check_failed', 'not_pending', 'failed']);
export type AgentRestartErrorCode = z.infer<typeof AgentRestartErrorCodeSchema>;

/** agent → client：`machine.agent.restart.request` 的应答（机器级，reqId 关联） */
export const MachineAgentRestartResponseSchema = z.object({
  type: z.literal('machine.agent.restart.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /**
   * ok 时：`draining` 已排期、等会话空闲；`restarting` 马上退出；`cancelled` 已取消
   */
  phase: z.enum(['draining', 'restarting', 'cancelled']).optional(),
  /** 预检里新代码报的 agent 版本（schedule / now 成功时） */
  toVersion: z.string().max(64).optional(),
  /** ok 为 false 时必带 */
  error: z
    .object({
      code: AgentRestartErrorCodeSchema,
      message: z.string().max(500),
      /** 预检输出的尾部（check_failed） */
      output: z.string().max(AGENT_RESTART_OUTPUT_MAX).optional(),
    })
    .optional(),
});

// --- §3.3 机器资源数据（machine-stats，agent 0.14.0 起） ---
//
// 按需订阅，不常驻广播：机器级流还承载 session.updated 等，relay 每条子流只留存有限帧，
// 定时广播会挤掉断线补发的窗口，还会给离线设备堆一堆没用的帧。
//
// client 在资源数据可见时发 `machine.stats.request`：agent 立刻采样一次，以带 reqId 的
// `machine.stats` 只回给请求设备；带 `watch` 时再按 intervalMs 给该设备定时推（不带 reqId），
// 直到 ttlMs 到期——client 在到期前重发续租，同一设备的新 watch 覆盖旧的；`ttlMs: 0` 立即退订。
// 首次采样要两次读数算 CPU / 网速，会多等约 1 秒。
//
// 互操作：旧 agent 不认识本 type → client 只能等超时；client 按 agentVersion 探测。

/** 订阅的推送间隔下限 / 上限，与租约上限 */
export const MACHINE_STATS_MIN_INTERVAL_MS = 2_000;
export const MACHINE_STATS_MAX_INTERVAL_MS = 10 * 60_000;
export const MACHINE_STATS_MAX_TTL_MS = 30 * 60_000;

/** client → agent：取一次资源快照，可选订阅定时推送（机器级帧） */
export const MachineStatsRequestSchema = z.object({
  type: z.literal('machine.stats.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  watch: z
    .object({
      intervalMs: z.number().int().min(MACHINE_STATS_MIN_INTERVAL_MS).max(MACHINE_STATS_MAX_INTERVAL_MS),
      ttlMs: z.number().int().min(0).max(MACHINE_STATS_MAX_TTL_MS),
    })
    .optional(),
});

/** agent → 请求设备：资源快照（应答带 reqId；订阅期间的定时推送不带） */
export const MachineStatsEventSchema = z.object({
  type: z.literal('machine.stats'),
  ...a2cBase,
  reqId: ReqIdSchema.optional(),
  stats: MachineStatsSchema,
});

// ---------------------------------------------------------------------------
// §3.4 扩展（extensions，agent 0.16.0 起；契约见 docs/EXTENSIONS.md）
// ---------------------------------------------------------------------------
//
// 全部是**机器级**帧：扩展不属于任何会话的时间线（client 会把带 sessionId 的帧送进时间线），
// 目标会话放在密文内的 targetSessionId。应答与推送只定向发给请求设备。
//
// 安全底线：agent 不会因为读取 / 刷新 / 推送执行任何效果。需要 agent 执行的动作在视图里只是
// 一个一次性 token（只对签发设备有效、10 分钟过期、agent 重启即失效），点击后经
// prepare →（需要确认时）plan → commit 执行；relay 留存的旧帧在重连后迟到也只会因 token
// 过期被拒，不会在用户离开后突然执行。
//
// 互操作：machine.info.extensions 缺失 = agent 不支持，client 不发这些帧。

/** 页面实例 id（ext.read / ext.action.prepare 的 client） */
const ExtClientInstanceSchema = z.string().min(1).max(64);

/** 读取订阅（租约）上限 */
export const EXT_WATCH_MAX_TTL_MS = 10 * 60_000;

/** client → agent：取扩展目录 */
export const ExtCatalogRequestSchema = z.object({
  type: z.literal('ext.catalog.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * agent → 请求设备：扩展目录。items 逐条由 client 用 ExtCatalogItemSchema 宽松解析
 * （parseExtCatalog）：将来某条带了新能力 / 新贡献点，只禁用那一条，不拒整帧。
 */
export const ExtCatalogResponseSchema = z.object({
  type: z.literal('ext.catalog.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  rev: z.string().min(1).max(64),
  items: z.array(z.unknown()).max(64),
});

export const ExtReadOpSchema = z.enum(['view', 'badge', 'pick']);

/** client → agent：读一次扩展视图；带 watch 时之后有变化就推（ttlMs 0 = 退订） */
export const ExtReadSchema = z.object({
  type: z.literal('ext.read'),
  ...c2aBase,
  reqId: ReqIdSchema,
  ext: ExtIdSchema,
  op: ExtReadOpSchema,
  point: ExtPointSchema,
  targetSessionId: z.string().min(1).optional(),
  /** 没有会话时（工作区面板）的上下文目录；有会话时以会话 cwd 为准 */
  cwd: z.string().min(1).max(4096).optional(),
  args: z.object({ query: z.string().max(200).optional() }).optional(),
  /** 界面语言（如 zh-CN），原样传给扩展 */
  locale: z.string().max(35).optional(),
  watch: z.object({ ttlMs: z.number().int().min(0).max(EXT_WATCH_MAX_TTL_MS) }).optional(),
  /** force：绕过缓存（手动刷新） */
  force: z.boolean().optional(),
  /**
   * 本 web 能执行的特性（如 `files.open`）。agent 取与自己支持、贡献点可执行的交集，
   * 作为 context.features 给扩展，并过滤输出；缺省 = 空（旧 web）。旧 agent 忽略此字段。
   */
  features: ExtFeatureListSchema.optional(),
  /**
   * 发起页面实例（每次加载页面生成）。同一设备换了实例（另一个标签页接管、旧版页面接管）时，
   * agent 废弃旧实例的订阅，带特性的在途结果也不再投递。旧 web 不带 = 空实例。
   */
  client: ExtClientInstanceSchema.optional(),
});

/** agent → 请求设备：读取结果（带 reqId = 应答；订阅期间的推送不带） */
export const ExtReadResponseSchema = z.object({
  type: z.literal('ext.read.response'),
  ...a2cBase,
  reqId: ReqIdSchema.optional(),
  ext: ExtIdSchema,
  op: ExtReadOpSchema,
  point: ExtPointSchema,
  targetSessionId: z.string().min(1).optional(),
  cwd: z.string().optional(),
  /** 单调递增：client 丢弃比已显示内容旧的结果 */
  rev: z.number().int().nonnegative(),
  ok: z.boolean(),
  view: ExtWireViewSchema.optional(),
  badge: ExtBadgeSchema.nullable().optional(),
  items: z.array(ExtWirePickItemSchema).max(EXT_LIMITS.pickItems).optional(),
  error: ExtErrorSchema.optional(),
  /** 这份结果的有效特性集（空时省略）：client 按它区分缓存，不同特性集的结果互不顶替 */
  features: ExtFeatureListSchema.optional(),
});

/** 新会话默认值：session.create 效果用发起设备的设置，扩展不能指定 */
const NewSessionDefaultsSchema = z.object({ model: z.string().min(1), permissionMode: PermissionModeSchema });

/** client → agent：用户点了一个带 token 的动作 */
export const ExtActionPrepareSchema = z.object({
  type: z.literal('ext.action.prepare'),
  ...c2aBase,
  reqId: ReqIdSchema,
  /** client 生成；同一 invocationId 只执行一次，重复到达返回已有结果 */
  invocationId: z.string().min(1).max(64),
  token: z.string().min(1).max(128),
  newSession: NewSessionDefaultsSchema.optional(),
  /** 发起设备此刻能执行的特性：与 token 签发时的有效集再取交集（见 ext.read.features） */
  features: ExtFeatureListSchema.optional(),
  /** 发起页面实例（见 ext.read.client） */
  client: ExtClientInstanceSchema.optional(),
});

/** agent → 请求设备：需要用户确认的执行计划（确认的就是这里的内容，commit 不会重新计算） */
export const ExtActionPlanSchema = z.object({
  type: z.literal('ext.action.plan'),
  ...a2cBase,
  reqId: ReqIdSchema,
  invocationId: z.string().min(1),
  planId: z.string().min(1).max(64),
  plan: ExtPlanSchema,
  expiresAt: TimestampSchema,
});

/**
 * 确认时对计划里一个 session.create 步骤的修改（用户在确认框里改的，agent 校验后按它执行）。
 * 只能改新会话的配置与首条消息；目录、标题、关联仍按计划。省略的字段不变。
 * 换引擎时 model / permissionMode / engineMode 应一并给出（另一个引擎的模型名没有意义）。
 */
export const ExtPlanEditSchema = z.object({
  /** plan.steps 的下标，必须是 session.create */
  step: z.number().int().nonnegative().max(16),
  prompt: z.string().min(1).max(EXT_LIMITS.prompt).optional(),
  /** 引擎；Claude Code 写 `claude` */
  engine: EngineIdSchema.optional(),
  model: z.string().min(1).max(128).optional(),
  permissionMode: PermissionModeSchema.optional(),
  engineMode: EngineModeSchema.optional(),
  /** null = 跟随引擎配置 */
  effort: EngineEffortSchema.nullable().optional(),
});
export type ExtPlanEdit = z.infer<typeof ExtPlanEditSchema>;

/** client → agent：确认执行 */
export const ExtActionCommitSchema = z.object({
  type: z.literal('ext.action.commit'),
  ...c2aBase,
  reqId: ReqIdSchema,
  invocationId: z.string().min(1).max(64),
  planId: z.string().min(1).max(64),
  /** 用户在确认框里的修改（MachineExtensionsSummary.planEdit 为真才发）；省略 = 按原计划 */
  edits: z.array(ExtPlanEditSchema).max(EXT_LIMITS.effectsPerAction + 1).optional(),
});

/** client → agent：放弃确认（不应答） */
export const ExtActionCancelSchema = z.object({
  type: z.literal('ext.action.cancel'),
  ...c2aBase,
  planId: z.string().min(1).max(64),
});

/** client → agent：查询一次执行的结果（应答超时后用） */
export const ExtActionStatusSchema = z.object({
  type: z.literal('ext.action.status'),
  ...c2aBase,
  reqId: ReqIdSchema,
  invocationId: z.string().min(1).max(64),
});

/** agent → 请求设备：执行结果 */
export const ExtActionResultSchema = z.object({
  type: z.literal('ext.action.result'),
  ...a2cBase,
  reqId: ReqIdSchema,
  invocationId: z.string().min(1),
  ok: z.boolean(),
  error: ExtErrorSchema.optional(),
  /** 扩展给的结果说明（纯文本） */
  message: z.string().max(500).optional(),
  /** session.create 建出的会话 */
  createdSessionId: z.string().min(1).optional(),
  /** invoke 返回的本地效果，由发起设备执行 */
  local: z.array(ExtLocalEffectSchema).max(EXT_LIMITS.effectsPerAction).optional(),
  /** invoke 返回的新视图（只给发起设备）；viewRev 同 ext.read.response.rev */
  view: ExtWireViewSchema.optional(),
  viewRev: z.number().int().nonnegative().optional(),
  /**
   * agent 代发的消息（prompt.send）。queued = 会话正忙、已排队：发起设备据此补一条本地排队条目
   * （排队回执只对有本地条目的设备生效），撤回 / 停止恢复文字照常工作。
   */
  sent: z
    .object({ targetSessionId: z.string().min(1), clientMsgId: z.string().min(1), text: z.string(), queued: z.boolean() })
    .optional(),
  /** ext.action.status 的应答：还在执行 / 等待确认（此时带 plan）时 ok 为 false 且无 error */
  state: z.enum(['running', 'awaiting_confirmation', 'done']).optional(),
  pending: z.object({ planId: z.string().min(1), plan: ExtPlanSchema, expiresAt: TimestampSchema }).optional(),
  /**
   * invoke 已经执行（扩展的副作用已发生），但它返回的效果用到了发起设备执行不了的特性，
   * 全部丢弃（ok 仍为 true，message 说明原因）。client 应提示「请勿直接重试」。
   */
  effectsDropped: z.boolean().optional(),
});

/** client → agent：启用 / 停用扩展、改权限（本机器、全部设备生效） */
export const ExtConfigSetSchema = z.object({
  type: z.literal('ext.config.set'),
  ...c2aBase,
  reqId: ReqIdSchema,
  ext: ExtIdSchema,
  enabled: z.boolean().optional(),
  policy: ExtPolicySchema.optional(),
});

export const ExtConfigResponseSchema = z.object({
  type: z.literal('ext.config.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  error: ExtErrorSchema.optional(),
});

/**
 * client → agent：宿主界面上的「关联…」（关联选择器、面板里的关联开关）。按 (ext, ref) 增删，
 * 不做整体覆盖，多设备同时改不会互相吞掉。结果随 session.updated 广播。
 * 这是用户本人在 trine 界面上的操作，不受扩展权限约束（扩展动作产生的 links.* 才按 links.write 判定）。
 */
export const SessionLinksUpdateSchema = z.object({
  type: z.literal('session.links.update'),
  ...c2aBase,
  reqId: ReqIdSchema,
  targetSessionId: z.string().min(1),
  ext: ExtIdSchema,
  add: z.array(ExtLinkRefSchema).max(EXT_LIMITS.linksPerUpdate).optional(),
  remove: z.array(z.string().min(1).max(EXT_LIMITS.ref)).max(EXT_LIMITS.linksPerUpdate).optional(),
});

export const SessionLinksUpdateResponseSchema = z.object({
  type: z.literal('session.links.update.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  error: ExtErrorSchema.optional(),
});

/**
 * agent → 全部设备：某会话新增了一条时间线记录卡（agent 0.17.0 起，见 ExtRecordSchema）。
 * 机器级广播：记录不是会话进程产出的，不进会话的时间线游标；client 按 targetSessionId 归位。
 * 旧 client 不认识本 type，schema 层丢弃。
 */
export const ExtRecordEventSchema = z.object({
  type: z.literal('ext.record'),
  ...a2cBase,
  targetSessionId: z.string().min(1),
  record: ExtRecordSchema,
});

/** client → agent：拉某会话的时间线记录卡（machine.info.extensions.records 为 true 时才发） */
export const ExtRecordsRequestSchema = z.object({
  type: z.literal('ext.records.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  targetSessionId: z.string().min(1),
});

/** agent → 请求设备：该会话的记录卡（按时间正序，最多 EXT_RECORDS_PER_SESSION 条） */
export const ExtRecordsResponseSchema = z.object({
  type: z.literal('ext.records.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  targetSessionId: z.string().min(1),
  records: z.array(ExtRecordSchema).max(EXT_RECORDS_PER_SESSION),
});

// ---------------------------------------------------------------------------
// §6.2 工作目录管理（决策 7：agent 端持久化，每机器一份）
// ---------------------------------------------------------------------------

export const CwdListRequestSchema = z.object({
  type: z.literal('cwd.list.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
});

/**
 * 置顶的工作区：cwd（去尾 `/`）→ 置顶时间（sidebar-pin，agent 0.14.0 起；旧 agent 不带）。
 * 工作区不是实体，是会话列表按 (机器, cwd) 分出来的组；置顶的组排在最前，越晚置顶越靠上。
 */
export const PinnedCwdsSchema = z.record(z.string(), TimestampSchema);

/**
 * 置顶工作区的手动顺序（pin-order，`machine.info.cwd.pinOrder` 为真的 agent 才带）：pinned 的键，
 * 越前越靠上。agent 保证它与 pinned 的键一一对应（去重、只含置顶的、缺的按置顶时间倒序补齐）；
 * 缺省 = 旧 agent，client 按置顶时间倒序排。
 */
export const PinOrderSchema = z.array(z.string());

export const CwdListResponseSchema = z.object({
  type: z.literal('cwd.list.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  favorites: z.array(z.string()),
  defaultCwd: z.string(),
  pinned: PinnedCwdsSchema.optional(),
  pinOrder: PinOrderSchema.optional(),
});

export const CwdAddSchema = z.object({
  type: z.literal('cwd.add'),
  ...c2aBase,
  path: z.string().min(1),
});

export const CwdRemoveSchema = z.object({
  type: z.literal('cwd.remove'),
  ...c2aBase,
  path: z.string().min(1),
});

export const CwdSetDefaultSchema = z.object({
  type: z.literal('cwd.setDefault'),
  ...c2aBase,
  path: z.string().min(1),
});

/**
 * client → agent：置顶 / 取消置顶工作区（sidebar-pin，agent 0.14.0 起）。path 按 client
 * 分组用的规范化 cwd 发；agent 按字面存（与 favorites 一样不做存在性校验），广播 `cwd.updated`。
 */
export const CwdPinSchema = z.object({
  type: z.literal('cwd.pin'),
  ...c2aBase,
  path: z.string().min(1),
  pinned: z.boolean(),
});

/**
 * client → agent：调整置顶工作区的顺序（pin-order，只发给 `machine.info.cwd.pinOrder` 为真的 agent；
 * 旧 agent 会判 schema_invalid）。把 `path` 移到 `before` 之前；`before = null` = 移到末尾。
 * 两者都必须已置顶且不相同，否则应答错误——不隐式置顶。重复请求幂等。
 * 应答 `cwd.pin.move.response`，成功另广播 `cwd.updated`（带新的 pinOrder）。
 */
export const CwdPinMoveSchema = z.object({
  type: z.literal('cwd.pin.move'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1),
  before: z.string().min(1).nullable(),
});

/**
 * 失败原因：
 * - `not_pinned`        path 没有置顶
 * - `before_not_pinned` before 没有置顶
 * - `invalid`           path 与 before 相同
 * - `failed`            其他错误（写文件失败）
 */
export const CwdPinMoveErrorCodeSchema = z.enum(['not_pinned', 'before_not_pinned', 'invalid', 'failed']);
export type CwdPinMoveErrorCode = z.infer<typeof CwdPinMoveErrorCodeSchema>;

export const CwdPinMoveResponseSchema = z.object({
  type: z.literal('cwd.pin.move.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  error: z.object({ code: CwdPinMoveErrorCodeSchema, message: z.string().max(500) }).optional(),
});

/**
 * client → agent：检查（`create: false`）或创建（`create: true`）新会话要用的工作目录（cwd-create，只发给
 * `machine.info.cwd.create` 为真的 agent；旧 agent 会判 schema_invalid）。
 *
 * `path` 须为绝对路径或 `~` 开头。创建 = `mkdir -p`，已存在算成功（`status: 'exists'`）。拒绝 `/`、密钥类路径
 * （`.ssh`、`.git` 等目录段）、trine 自己的 home 与系统伪文件系统（`/proc` 等），按字面路径和最深已存在祖先的
 * 真实路径各判一次。不改 session.create：新建会话仍按原样发，cwd 不存在时由 client 先走这里。
 * 应答只回请求方，不广播。
 */
export const CwdPrepareRequestSchema = z.object({
  type: z.literal('cwd.prepare.request'),
  ...c2aBase,
  reqId: ReqIdSchema,
  path: z.string().min(1).max(FS_PATH_MAX),
  create: z.boolean(),
});

/**
 * 失败原因：
 * - `invalid`  路径格式不对（相对路径、含 NUL）
 * - `denied`   `/`、密钥类路径、trine home 之内、系统伪文件系统
 * - `not_dir`  路径本身或某级祖先是文件
 * - `failed`   其他错误（没有权限、只读文件系统、磁盘满……message 说明）
 */
export const CwdPrepareErrorCodeSchema = z.enum(['invalid', 'denied', 'not_dir', 'failed']);
export type CwdPrepareErrorCode = z.infer<typeof CwdPrepareErrorCodeSchema>;

/** 一次最多新建的目录层数（`missing` 的上限），防止手误的长路径一口气建出一串目录 */
export const CWD_CREATE_MAX_DEPTH = 16;

export const CwdPrepareStatusSchema = z.enum(['exists', 'missing', 'created']);
export type CwdPrepareStatus = z.infer<typeof CwdPrepareStatusSchema>;

export const CwdPrepareResponseSchema = z.object({
  type: z.literal('cwd.prepare.response'),
  ...a2cBase,
  reqId: ReqIdSchema,
  ok: z.boolean(),
  /** 成功时：解析后的绝对路径（`~` 已展开）；新建会话用它 */
  path: z.string().max(FS_PATH_MAX).optional(),
  /** exists = 已是目录；missing = 不存在（只在 create: false 时）；created = 本次新建 */
  status: CwdPrepareStatusSchema.optional(),
  /** missing / created 时：要新建（已新建）的各级目录，从浅到深 */
  missing: z.array(z.string().max(FS_PATH_MAX)).max(CWD_CREATE_MAX_DEPTH).optional(),
  error: z.object({ code: CwdPrepareErrorCodeSchema, message: z.string().max(500) }).optional(),
});

/** agent → client：目录变更广播，多客户端设备保持一致 */
export const CwdUpdatedSchema = z.object({
  type: z.literal('cwd.updated'),
  ...a2cBase,
  favorites: z.array(z.string()),
  defaultCwd: z.string(),
  pinned: PinnedCwdsSchema.optional(),
  pinOrder: PinOrderSchema.optional(),
});

// ---------------------------------------------------------------------------
// §5 异常（agent → client）
// ---------------------------------------------------------------------------

/** 瞬时错误 + 自动 resume 中（聊天流里的一行痕迹） */
export const ErrorTransientSchema = z.object({
  type: z.literal('error.transient'),
  ...a2cBase,
  attempt: z.number().int().positive(),
  reason: z.string(),
});

export const ErrorFatalSchema = z.object({
  type: z.literal('error.fatal'),
  ...a2cBase,
  autonomous: z.literal(true).optional(),
  kind: z.enum(['quota', 'auth', 'config', 'other']),
  message: z.string(),
  /** 额度重置时间，支撑「xx:xx 后自动续跑」按钮（→ run.resumeAt） */
  retryAt: TimestampSchema.optional(),
});

// ---------------------------------------------------------------------------
// 联合
// ---------------------------------------------------------------------------

/** agent → client 事件帧 */
export const AgentToClientEventSchema = z.discriminatedUnion('type', [
  ...superResponses,
  z.strictObject({ ...superResponse, type: z.literal('longTask.response'), result: LongTaskResultSchema }),
  z.strictObject({ ...a2cBase, type: z.literal('longTask.updated'), sessionId: z.never().optional(), task: LongTaskSummarySchema }),
  z.strictObject({ ...a2cBase, type: z.literal('longTask.notice'), sessionId: z.string().min(1),
    revision: z.number().int().nonnegative().optional(), reason: z.string().max(500).optional(),
    taskId: z.string().uuid(), outcome: z.enum(['passed', 'review', 'blocked']) }),
  z.strictObject({ ...a2cBase, type: z.literal('super.brief.notice'), sessionId: z.never().optional(),
    status: z.enum(['ready', 'partial']) }),
  AssistantDeltaSchema,
  AssistantDoneSchema,
  ThinkingStartSchema,
  UserMessageSchema,
  ToolStartSchema,
  ToolEndSchema,
  RunHeartbeatSchema,
  RunStateSchema,
  RunDoneSchema,
  PermissionRequestSchema,
  PermissionResolvedSchema,
  PermissionInvalidatedSchema,
  InputQueuedSchema,
  InputCancelledSchema,
  InputRejectedSchema,
  BgTaskSnapshotSchema,
  SessionListResponseSchema,
  SessionCreatedSchema,
  SessionCreateResponseSchema,
  SessionUpdatedSchema,
  SessionMutateResponseSchema,
  SessionRemovedSchema,
  SessionStatusResponseSchema,
  SessionContextResponseSchema,
  McpStatusResponseSchema,
  SessionHistoryResponseSchema,
  SessionHistoryDetailResponseSchema,
  SubagentHistoryResponseSchema,
  SessionCommandsResponseSchema,
  SessionRewindPreviewResponseSchema,
  SessionRewindResponseSchema,
  SessionRewoundSchema,
  AttachmentFetchResponseSchema,
  FsListResponseSchema,
  FsReadResponseSchema,
  FilesTrustResponseSchema,
  FilesBookmarkResponseSchema,
  SessionCapabilitiesSchema,
  MachineInfoEventSchema,
  MachineClaudeUpdateResponseSchema,
  MachineClaudeCheckResponseSchema,
  MachineEngineUpdateResponseSchema,
  MachineEngineCheckResponseSchema,
  MachineEngineAutoUpdateResponseSchema,
  MachineEngineRestartResponseSchema,
  MachineUsageResponseSchema,
  MachineAgentRestartResponseSchema,
  MachineStatsEventSchema,
  ExtCatalogResponseSchema,
  ExtReadResponseSchema,
  ExtActionPlanSchema,
  ExtActionResultSchema,
  ExtConfigResponseSchema,
  SessionLinksUpdateResponseSchema,
  ExtRecordEventSchema,
  ExtRecordsResponseSchema,
  CwdListResponseSchema,
  CwdUpdatedSchema,
  PromptReplaceResponseSchema,
  CwdPinMoveResponseSchema,
  CwdPrepareResponseSchema,
  ErrorTransientSchema,
  ErrorFatalSchema,
]);
export type AgentToClientEvent = z.infer<typeof AgentToClientEventSchema>;

/** client → agent 事件帧 */
export const ClientToAgentEventSchema = z.discriminatedUnion('type', [
  ...superRequests,
  z.strictObject({ ...c2aBase, ...superBase, type: z.literal('longTask.request'), command: LongTaskCommandSchema }),
  InputSendSchema,
  LongTaskInputSchema,
  InputRecallSchema,
  RunStopSchema,
  RunResumeAtSchema,
  BgTaskStopSchema,
  PermissionRespondSchema,
  SessionListRequestSchema,
  SessionCreateSchema,
  SessionRenameSchema,
  SessionArchiveSchema,
  SessionPinSchema,
  SessionDeleteSchema,
  SessionSetModelSchema,
  SessionSetEffortSchema,
  SessionSetPermissionModeSchema,
  SessionSetCwdSchema,
  SessionStatusRequestSchema,
  SessionContextRequestSchema,
  McpStatusRequestSchema,
  SessionHistoryRequestSchema,
  SessionHistoryDetailRequestSchema,
  SubagentHistoryRequestSchema,
  SessionCommandsRequestSchema,
  SessionRewindPreviewSchema,
  SessionRewindSchema,
  AttachmentFetchRequestSchema,
  FsListRequestSchema,
  FsReadRequestSchema,
  FilesTrustAddSchema,
  FilesTrustRemoveSchema,
  FilesBookmarkAddSchema,
  FilesBookmarkRemoveSchema,
  PromptReplaceSchema,
  MachineRenameSchema,
  MachineUnpairSchema,
  MachineClaudeUpdateRequestSchema,
  MachineClaudeCheckRequestSchema,
  MachineEngineUpdateRequestSchema,
  MachineEngineCheckRequestSchema,
  MachineEngineAutoUpdateSetSchema,
  MachineEngineRestartRequestSchema,
  MachineUsageRequestSchema,
  MachineAgentRestartRequestSchema,
  MachineStatsRequestSchema,
  ExtCatalogRequestSchema,
  ExtReadSchema,
  ExtActionPrepareSchema,
  ExtActionCommitSchema,
  ExtActionCancelSchema,
  ExtActionStatusSchema,
  ExtConfigSetSchema,
  SessionLinksUpdateSchema,
  ExtRecordsRequestSchema,
  CwdListRequestSchema,
  CwdAddSchema,
  CwdRemoveSchema,
  CwdSetDefaultSchema,
  CwdPinSchema,
  CwdPinMoveSchema,
  CwdPrepareRequestSchema,
]);
export type ClientToAgentEvent = z.infer<typeof ClientToAgentEventSchema>;

/** 双向合集：解密后统一入口校验用 */
export const E2eEventSchema = z.discriminatedUnion('type', [
  ...AgentToClientEventSchema.options,
  ...ClientToAgentEventSchema.options,
]);
export type E2eEvent = z.infer<typeof E2eEventSchema>;

// ---------------------------------------------------------------------------
// 信封绑定校验（三端复用；原理见文件头「信封绑定」）
// ---------------------------------------------------------------------------

/** 绑定校验失败：调用方应当**丢弃整帧**，不要尝试修复或降级处理 */
export class EnvelopeBindingError extends Error {
  constructor(
    message: string,
    /** 机器可读的失败原因，便于上层分类计数/告警 */
    readonly reason: 'dir' | 'sessionId' | 'seq',
  ) {
    super(message);
    this.name = 'EnvelopeBindingError';
  }
}

/** 校验只用得到信封的这几个路由字段（RelayFrame 的子集） */
export interface EnvelopeBinding {
  sessionId?: string | undefined;
  seq: number;
}

/**
 * 解密并 schema 校验后，比对密文内的绑定字段与明文信封是否一致。
 *
 * 校验三项（顺序即失败归因顺序）：
 * 1. `dir` 是否等于本端期望方向——client 传 `'a2c'`，agent 传 `'c2a'`；
 *    不等说明密文被反射回了发送方；
 * 2. `sessionId` 是否与信封一致（两边都省略也算一致）——不等说明帧被挂到了
 *    别的会话上；
 * 3. `seq` 是否与信封一致——**密文内的才是可信值**，不等说明服务端动过信封 seq。
 *
 * 不校验 seq 单调性：那需要接收方自己维护的每序列游标，由调用方在本函数
 * 通过后自行比较并推进（信封与密文已确认一致，用哪个都行）。
 *
 * @throws {EnvelopeBindingError} 任一项不符
 */
export function assertEnvelopeBinding(
  event: E2eEvent,
  envelope: EnvelopeBinding,
  expectedDir: FrameDir,
): void {
  if (event.dir !== expectedDir) {
    throw new EnvelopeBindingError(
      `帧方向不符：期望 ${expectedDir}，实际 ${event.dir}（疑似密文反射）`,
      'dir',
    );
  }
  if (event.sessionId !== envelope.sessionId) {
    throw new EnvelopeBindingError(
      `sessionId 与信封不符：密文 ${event.sessionId ?? '(省略)'}，` +
        `信封 ${envelope.sessionId ?? '(省略)'}（疑似跨会话拼接）`,
      'sessionId',
    );
  }
  if (event.seq !== envelope.seq) {
    throw new EnvelopeBindingError(
      `seq 与信封不符：密文 ${event.seq}，信封 ${envelope.seq}（疑似重放）`,
      'seq',
    );
  }
}
