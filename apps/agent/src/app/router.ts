/**
 * 入站路由：已解密的 `ClientToAgentEvent` → SessionManager / cwd-store / identity。
 *
 * ## 每会话命令链
 *
 * 会话级事件一律挂到该 sessionId 的 Promise 链上串行执行。ClaudeSession 的
 * stop / setModel / setPermissionMode / close 都是 async，而 send / recall 是同步的：
 * 不串行的话「stop 紧接着 send」两帧同批到达时，send 会在 stop 的 interrupt
 * 还没落地前执行，新消息被半拆的 query 吃掉。链上任何异常捕获后转 error.fatal，
 * **不断链**——一条坏帧不能让这个会话此后全部命令都卡死。
 *
 * 机器级事件（session.create / list / cwd.* / machine.*）走一条独立的机器级链，
 * 同样串行：它们都会碰文件（cwd.json / identity.json）或并发名额，串行最省心。
 * 例外是 `machine.claude.update.request`：`claude update` 可能跑几分钟，在链上
 * await 会把 session.create / list 全堵住——链上只负责把它**发起**，执行在链外
 * （单飞由 ClaudeUpdater 保证），跑完再发机器级应答。`machine.usage.request` 同理
 * （可能要临时起一个 claude 进程，几秒到几十秒）。
 *
 * ## resolveSession：按需 resume + 去重 + 三级参数来源
 *
 * 远端对一个本进程没有活跃实例的 sessionId 发消息时，要把它 resume 起来。
 * 参数（cwd / model / permissionMode）按代价从低到高找：本地 state.json →
 * manager 的 meta 缓存 → SDK `listSessions`（慢，结果缓存 5s）。都没有 →
 * 机器级 `error.fatal(config)`——**不为不存在的会话开 seq 流**，否则任何
 * client 随手编个 sessionId 就能让服务端多一条流（可被膨胀）。
 * 并发两帧同 sid 只 acquire 一次：命令链已经串行化了同 sid 的处理，
 * in-flight 表是给链外调用者（resumeAt 定时器）的第二道保险。
 *
 * ## 会话元数据命令（rename / archive / delete）
 *
 * 挂会话链（与同 sid 的 input.send 串行，delete 尤其需要），但**绝不**
 * resolveSession（见 session-mutations.ts）。应答一律机器级
 * `session.mutate.response`；handler 内的异常在这里转成 `io` 应答，不交给链的
 * 兜底——那会发会话级 error.fatal，进聊天时间线且关联不到请求。
 *
 * ## 墓碑
 *
 * 永久删除过的会话（flags store 的 deleted）收到的**任何**会话级帧都不
 * resolve：带 reqId 的回机器级 `session.mutate.response{code:'deleted'}`
 * （client 的 request() 只按 reqId 关联）；不带的（input.send、parked 的旧帧、
 * 补发回来的旧帧……）log 后忽略，并对该 sid 广播 `session.removed`（按 sid
 * 限频，60s 至多一次），让还缓存着它的设备自清。
 *
 * ## 不 resolve 的会话级读命令：session.history.request
 *
 * 历史回看读的是本机转录（SDK `getSessionMessages`，纯文件读），**不拉起会话进程**、
 * 不占并发名额，也不走 resolveSession——否则打开一个老会话看一眼历史就会起一个
 * claude 子进程。会话链只负责检查墓碑和安排读取，同会话的历史页、工具详情与子转录
 * 在独立的读链上串行执行。发送、停止、审批不用等读盘，回退与删除使旧读失效。
 * 响应只定向发给请求方设备（大帧，别的设备用不上）。
 *
 * ## 不 resolve 的会话级读命令：subagent.history.request
 *
 * 子 agent 过程回看：同 session.history.request，只读本机子转录
 * （subagent-history.ts 定位 + history.ts 转换），不拉起会话进程、定向回请求方。
 * 找不到 → 空 items。子转录截断时优先保留失败工具，截了置 truncated。
 *
 * ## 带附件的 input.send
 *
 * 附件要先从 relay 下载、解密、落盘（attachments.ts）才能交给会话，几十 MB 要好一会儿。
 * 这一步放在**命令链外**做，免得堵住同会话的 run.stop / permission.respond；但同会话的
 * input.send 之间要保序，所以另有一条「输入准备链」：有附件的消息、以及排在它后面的
 * 消息都先过这条链，准备好了再挂上命令链走正常的 send。准备失败回 `input.rejected`
 * （没进队列也没进去重表，用户可原样重试）。
 *
 * ## 不 resolve 的会话级命令：attachment.fetch.request
 *
 * 附件按需重新上传（blob 过期 / CLI 里粘贴的图片）：读 manifest 或转录，不拉起会话进程，
 * 上传放链外跑，只定向回请求方。
 *
 * ## 不 resolve 的会话级读命令：fs.list.request / fs.read.request
 *
 * 文件查看（files/）：范围是会话 cwd（取法同 #readTranscript）加白名单，不拉起会话进程，
 * 读盘与上传放链外跑，只定向回请求方。
 *
 * ## 不 resolve 的会话级读命令：session.commands.request
 *
 * 斜杠命令清单：同样不拉起会话进程、不走 resolveSession，交给 CommandsProbe
 * （按 cwd 起一个不发消息的探测 query 取 supportedCommands，带缓存与单飞）。
 * 墓碑判定仍在会话链上做；探测本身（冷启动一两秒，最坏到超时）放到**链外**
 * 跑，不堵同会话紧随其后的 input.send。尽力而为：探测失败只 log、回空数组，
 * 不发 error.fatal（菜单拉取失败不该进聊天时间线）。只定向回请求方。
 *
 * ## 回退：session.rewind.preview / session.rewind
 *
 * 编排在 rewind.ts。要 resolveSession（读文件快照可能要起临时 query，会话实例是
 * 入口），但不发消息、不占着进程。应答会话级、只定向回请求方；成功的回退先对全部
 * 设备广播 `session.rewound` 再应答。处理中的异常收敛成 `io` 应答，不走链的兜底
 * （那会发 error.fatal 进时间线，且关联不到请求）。待生效的截断点存在 state.json，
 * 期间 session.history.request 按它截掉被撤的尾巴。
 *
 * ## 手动刷新 context：session.context.request
 *
 * 同回退：要 resolveSession（会话实例是入口，进程被回收时由它起临时 query），挂在会话
 * 链上执行（约 2 秒），不发消息。新值经 session.updated 广播，应答只定向回请求方；
 * 会话打不开时同回退一样回机器级 `not_found`。
 */
import { randomUUID } from 'node:crypto';
import { taskThreadMode, type LongTaskCommand, type LongTaskResult } from '@trine/core';
import { pairingOwner } from '../long-task/host.ts';
import type { LongTasks } from '../long-task/service.ts';
import { getSessionMessages, type SessionMessage, type SlashCommand as SdkSlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentToClientEvent,
  ClientToAgentEvent,
  FsDeniedReason,
  FsErrorCode,
  HistoryItem,
  MachineInfo,
  PermissionMode,
  McpServerStatus,
  RewindMode,
  SlashCommand,
} from '@trine/core';
import { CLAUDE_ENGINE_ID } from '@trine/core';
import { GEMINI_ENGINE_ID } from '../engine/gemini/ids.ts';
import { modeFromLegacy as geminiMode, isGeminiMode } from '../engine/gemini/modes.ts';
import { CODEX_DEFAULT_MODEL, CODEX_ENGINE_ID } from '../engine/codex/ids.ts';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { SessionReceipt, SessionRequest } from '../control/session.ts';
import { isCodexMode, modeFromLegacy } from '../engine/codex/modes.ts';
import { AttachmentError, type AttachmentStore, type PreparedInput } from '../bridge/attachments.ts';
import { FileAccessError } from '../files/access.ts';
import { TrustError, type FileService } from '../files/service.ts';
import { BookmarkError } from '../files/bookmark-store.ts';
import type { EventEmitter } from '../bridge/emitter.ts';
import {
  cutAtRewind,
  paginateHistory,
  HISTORY_TEXT_MAX,
  splitsSurrogatePair,
  textSegment,
  textVersion,
  subagentHistoryPage,
  toHistoryItems,
  toSubagentHistoryItems,
  transcriptImages,
} from '../bridge/history.ts';
import { finishedSubagents, readSubagentTranscript } from '../bridge/subagent-history.ts';
import { resumePreferences } from '../bridge/resume-preferences.ts';
import { readTranscriptOrigins, type TranscriptOrigins } from '../bridge/task-notification.ts';

/** 默认的来源信息读取：主转录的 origin / 附件通知 + 子转录 meta.json 的 finished */
async function readRealOrigins(sessionId: string, options: { cwd?: string | undefined }): Promise<TranscriptOrigins | undefined> {
  const [origins, finished] = await Promise.all([
    readTranscriptOrigins(sessionId, options),
    finishedSubagents(sessionId, options).catch(() => new Set<string>()),
  ]);
  if (origins === undefined && finished.size === 0) return undefined;
  return { ...(origins ?? { origins: new Map(), notices: [] }), finished };
}
import {
  ConcurrencyLimitError,
  seedFromInfo,
  type SessionManager,
  type SessionSeed,
} from '../bridge/manager.ts';
import { isRewindable, isThreadRewindable, type EngineSession } from '../engine/types.ts';
import type { EventBody, EventBodyOf } from '../bridge/types.ts';
import { LinkLimitError, type SessionLinksStore } from '../ext/links-store.ts';
import type { SessionRecordsStore } from '../ext/records-store.ts';
import type { ExtensionService, ExtHost } from '../ext/service.ts';
import type { Recipient } from '../net/recipients.ts';
import type { MachineStatsWatcher } from './machine-stats.ts';
import { CwdPinMoveError, type CwdStore } from './cwd-store.ts';
import { CwdPrepareError, type CwdPreparer } from './cwd-prepare.ts';
import type { ClaudeUpdateOutcome } from './claude-cli.ts';
import type { EngineDaemonRestart, EngineRestartErrorCode } from '@trine/core';
import type { EngineCheckOutcome } from '../engine/codex/update.ts';
import type { ClaudeCheckOutcome } from './claude-latest.ts';
import type { RestartOutcome } from './restart.ts';
import type { AutoUpdateSetOutcome } from './engine-auto-update.ts';
import type { PlanUsageRefreshOutcome } from './plan-usage.ts';
import type { SessionFlagsStore } from './session-flags.ts';
import { executeRewind, previewRewind, type RewindDeps } from './rewind.ts';
import { SessionMutations, type MutationOutcome } from './session-mutations.ts';
import type { AgentState, SessionParams } from './state.ts';

/** 重启引擎后台进程的结果（machine.engine.restart.response 去掉帧头） */
export type EngineRestartOutcome =
  | { ok: true; daemon?: EngineDaemonRestart; daemonMessage?: string }
  | { ok: false; error: { code: EngineRestartErrorCode; message: string } };

/** resumeAt 最长等多久（协议里 retryAt 是额度重置时间，不该超过一天） */
export const RESUME_AT_MAX_DELAY_MS = 24 * 60 * 60 * 1000;
/** listSessions 结果缓存时长 */
export const LIST_CACHE_MS = 5_000;
/** 墓碑命中时为同一会话广播 session.removed 的最小间隔 */
export const REMOVED_ANNOUNCE_INTERVAL_MS = 60_000;

/** run.resumeAt 到点后发给会话的提示语（与 session.ts 的续跑提示同一取向：先核实再继续） */
export const RESUME_AT_PROMPT =
  '（额度已重置，自动续跑）请先核实上一步操作是否已经完成，再继续未完成的工作，不要重复已完成的修改。';

/** 斜杠命令 description 截断上限：菜单只显示一两行，插件的长描述没必要整段过 E2E */
export const COMMAND_DESCRIPTION_MAX = 300;

/** 机器级链在 chains 表里的键（sessionId 不可能为空串） */
const MACHINE_CHAIN = '';

/** 机器级事件类型：按类型而不是按 sessionId 有无判定，client 多带了 sessionId 也不当会话级处理 */
const MACHINE_LEVEL_TYPES = new Set<ClientToAgentEvent['type']>([
  'session.list.request',
  'session.create',
  'prompt.replace',
  'speech.profile.replace',
  'machine.rename',
  'machine.unpair',
  'machine.claude.update.request',
  'machine.claude.check.request',
  'machine.engine.update.request',
  'machine.engine.check.request',
  'machine.engine.restart.request',
  'machine.engine.autoupdate.set',
  'machine.usage.request',
  'machine.agent.restart.request',
  'machine.stats.request',
  'cwd.list.request',
  'cwd.add',
  'cwd.remove',
  'cwd.setDefault',
  'cwd.pin',
  'cwd.pin.move',
  'cwd.prepare.request',
  'files.trust.add',
  'files.trust.remove',
  'files.bookmark.add',
  'files.bookmark.remove',
  'ext.catalog.request',
  'ext.read',
  'ext.action.prepare',
  'ext.action.commit',
  'ext.action.cancel',
  'ext.action.status',
  'ext.config.set',
  'session.links.update',
  'ext.records.request',
]);

/** 扩展帧：机器级，但不占机器链（扩展进程可能跑好几秒），见 ext/service.ts */
const EXT_TYPES = new Set<ClientToAgentEvent['type']>([
  'ext.catalog.request',
  'ext.read',
  'ext.action.prepare',
  'ext.action.commit',
  'ext.action.cancel',
  'ext.action.status',
  'ext.config.set',
  'session.links.update',
  'ext.records.request',
]);

/**
 * 会话元数据命令：挂会话链、**不** resolveSession、应答走机器级
 * session.mutate.response（见文件头）
 */
const SESSION_META_TYPES = new Set<ClientToAgentEvent['type']>([
  'session.rename',
  'session.archive',
  'session.pin',
  'session.delete',
]);

/** 有副作用的会话级操作才 resume；这些只作用于**已活跃**的实例，没有就 log */
const ACTIVE_ONLY_TYPES = new Set<ClientToAgentEvent['type']>([
  'permission.respond',
  'run.stop',
  'input.recall',
]);

/**
 * 旁路截获 `session.capabilities`，给 mcp.status.request 答复用。
 * ClaudeSession 只在 SDK init 时吐一次能力清单，之后 client 随时可能问 MCP 状态，
 * 得有人记着。按 sid 覆盖式更新（一次 init 一份）。
 */
export class CapabilitiesCache {
  readonly #mcp = new Map<string, McpServerStatus[]>();

  observe(event: AgentToClientEvent): void {
    if (event.type !== 'session.capabilities' || event.sessionId === undefined) return;
    this.#mcp.set(event.sessionId, event.mcpServers);
  }

  mcpServers(sessionId: string): McpServerStatus[] | undefined {
    return this.#mcp.get(sessionId);
  }

  /** 会话被永久删除时清掉 */
  forget(sessionId: string): void {
    this.#mcp.delete(sessionId);
  }
}

/** router 对 Codex 引擎要用的部分 */
export interface RouterCodexEngine {
  owns(sessionId: string): Promise<boolean>;
  history(sessionId: string): Promise<HistoryItem[]>;
  /** 斜杠菜单的内容；不抛，读不到 skills 时也有引擎自带的命令 */
  slashCommands?(cwd: string): Promise<SlashCommand[]>;
  startThread(args: { cwd: string; model: string; engineMode?: string | undefined; effort?: string }): Promise<{
    threadId: string;
    model: string;
    engineMode: string;
    permissionMode: PermissionMode;
  }>;
}

/** Claude 之外的一个引擎（router 只按这张表分派，不按具体引擎写死） */
export interface RouterEngineEntry {
  id: string;
  /** 报错文案里的名字 */
  label: string;
  /** 不知道会话模型时用的值 */
  defaultModel: string;
  /** 这个引擎认识的权限模式；明确给了却不认识就拒绝，不悄悄放宽 */
  isMode(mode: string): boolean;
  engine: RouterCodexEngine;
}

export interface RouterDeps {
  cliOrigins?: import('../control/origins.ts').CliOrigins;
  sessionControl?: boolean;
  taskControl?: boolean;
  /** Codex 引擎；不给 = 没有 Codex */
  codexEngine?: RouterCodexEngine | undefined;
  /** 其他引擎（Gemini 等） */
  engines?: readonly RouterEngineEntry[] | undefined;
  manager: SessionManager;
  /** 原生主控的内部会话（与 manager 用同一个判断）：所有按 id 的入口都当它不存在 */
  isInternalSession?: (sessionId: string) => boolean;
  emitter: EventEmitter;
  state: AgentState;
  prompts?: import('./prompt-store.ts').PromptStore | undefined;
  speechProfile?: import('../speech/profile-store.ts').SpeechProfileStore | undefined;
  cwdStore: CwdStore;
  /** 新会话工作目录的检查与创建（cwd.prepare.request）；不给 = 应答 failed（测试） */
  cwdPreparer?: CwdPreparer;
  /** 会话标记（归档 / 墓碑 / 未落盘标题），与 manager 的 flags 是同一个实例 */
  flags: SessionFlagsStore;
  capabilities: CapabilitiesCache;
  /** 组当前 MachineInfo（machine.rename 后广播用） */
  machineInfo: () => MachineInfo;
  /** 改 identity.name 并落盘 */
  renameMachine: (name: string) => Promise<void>;
  /**
   * 跑一次 `claude update`（app 的 ClaudeUpdater：单飞、超时、跑完刷新版本并
   * 广播 machine.info）。不抛——失败以 outcome 表达；万一抛了 router 兜成 failed。
   */
  updateClaude: () => Promise<ClaudeUpdateOutcome>;
  /**
   * 查一次 claude 最新版本（app 的 ClaudeLatestChecker：单飞；查完先广播 machine.info）。
   * 不抛。不给 = 不支持（测试）。
   */
  checkClaude?: () => Promise<ClaudeCheckOutcome>;
  /** 更新其他引擎（单飞、超时，同 updateClaude）；这台机器不能更新它时回 undefined */
  updateEngine?: (engine: string) => Promise<ClaudeUpdateOutcome | undefined>;
  /** 查其他引擎的最新版本（查完先广播 machine.info）；不能查时回 undefined */
  checkEngine?: (engine: string) => Promise<EngineCheckOutcome | undefined>;
  /** 重启引擎的后台进程（machine.engine.restart.request）；不能重启它时回 undefined。不抛 */
  restartEngine?: (engine: string) => Promise<EngineRestartOutcome | undefined>;
  /** 引擎自动更新开关（machine.engine.autoupdate.set，见 engine-auto-update.ts）；不给 = 不支持。不抛 */
  setAutoUpdate?: (engine: string, enabled: boolean) => Promise<AutoUpdateSetOutcome>;
  /**
   * 手动刷新订阅限额用量（app 的 PlanUsageTracker：单飞、超时；拿到后先广播
   * machine.info）。不抛——失败以 outcome 表达。不给 = 不支持（测试）。
   */
  refreshUsage?: () => Promise<PlanUsageRefreshOutcome>;
  /**
   * 重启 agent（machine.agent.restart.request，见 restart.ts）。不给 = 不支持（测试）。
   * schedule/now 在预检结束后才 resolve；cancel 同步
   */
  restartAgent?: (action: 'schedule' | 'now' | 'cancel') => Promise<RestartOutcome>;
  /** 资源数据（machine.stats.request，见 machine-stats.ts）。不给 = 不支持（测试） */
  machineStats?: Pick<MachineStatsWatcher, 'request'>;
  /** listSessions 查不到模型时的兜底 */
  defaultModel: string;
  now?: () => number;
  log?: (line: string) => void;
  /** 注入定时器（resumeAt），测试用 */
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (handle: unknown) => void;
  listCacheMs?: number;
  /** Only used for Claude sessions without saved parameters. */
  resumePreferences?: typeof resumePreferences;
  /** 读本机转录（session.history.request）；测试注入假实现，默认走 SDK */
  getSessionMessagesFn?: typeof getSessionMessages;
  /** 读子 agent 转录（subagent.history.request）；测试注入假实现，默认读本机文件 */
  readSubagentTranscriptFn?: typeof readSubagentTranscript;
  /**
   * 读原始转录里的来源信息（任务通知的 origin、被吸收进轮次的通知，见 task-notification.ts）。
   * 缺省：getSessionMessagesFn 是真实现时读本机文件；注入了假转录（测试）时不读，按结构校验
   */
  readTranscriptOriginsFn?: typeof readTranscriptOrigins;
  /**
   * 斜杠命令探测（session.commands.request，见 commands-probe.ts）。
   * 缺省 = 不探测、一律回空数组（测试 / 无 claude 场景）
   */
  commandsProbe?: { commands(cwd: string): Promise<SdkSlashCommand[]> };
  /** 附件（下载落盘 / 历史还原 / 按需重新上传）；缺省 = 带附件的消息一律拒收 */
  attachments?: AttachmentStore;
  /** 文件查看（fs.list / fs.read）；缺省 = 不支持或已关闭，回 unavailable */
  files?: FileService;
  /** 会话关联（扩展）；缺省 = 不支持扩展 */
  links?: SessionLinksStore;
  /** 时间线记录卡（扩展）；缺省 = 不支持，ext.records.request 回空 */
  records?: SessionRecordsStore;
  /** 本机 machineId（扩展上下文用） */
  machineId?: string;
}

type SessionEvent = Extract<ClientToAgentEvent, { sessionId?: string }>;
type HistoryRequest = Extract<ClientToAgentEvent, {
  type: 'session.history.request' | 'session.history.detail.request' | 'subagent.history.request';
}>;
type SessionMetaEvent = Extract<
  ClientToAgentEvent,
  { type: 'session.rename' | 'session.archive' | 'session.pin' | 'session.delete' }
>;

/** listSessions 结果缓存的每条：resume 参数 + resume 时种进 meta 的字段 */
interface ListedSession {
  params: SessionParams;
  seed: SessionSeed;
}

/** 展开工具组和单卡共用同一份转录工具记录，避免逐卡重复读盘或回放。 */
type ToolDetailEntry = Extract<HistoryItem, { kind: 'tool' }>;
const HISTORY_DETAIL_CACHE_MAX_SESSIONS = 4;
const HISTORY_DETAIL_CACHE_TTL_MS = 5 * 60_000;

export class Router {
  readonly #deps: RouterDeps;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #setTimeout: (fn: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #listCacheMs: number;

  /** 命令链：key = sessionId 或 MACHINE_CHAIN */
  readonly #chains = new Map<string, Promise<void>>();
  /** 正在 resume 中的会话（链外去重） */
  readonly #resolving = new Map<string, Promise<EngineSession | undefined>>();
  /** run.resumeAt 定时器，同会话覆盖 */
  readonly #resumeTimers = new Map<string, unknown>();
  #listCache: { at: number; promise: Promise<Map<string, ListedSession>> } | undefined =
    undefined;
  /**
   * 墓碑命中时上次为该会话广播 session.removed 的时刻：按 sid 限频
   * （REMOVED_ANNOUNCE_INTERVAL_MS），而不是整个进程只广播一次——评审 CM1：
   * 旧缓存的 web 深链回来又发消息时，第二次也得让它收到 removed 自清
   */
  readonly #removedAnnouncedAt = new Map<string, number>();
  readonly #mutations: SessionMutations;
  /** 链外执行中的长任务（claude update），idle() 也等它们 */
  readonly #background = new Set<Promise<void>>();
  /** 输入准备链（见文件头「带附件的 input.send」）：key = sessionId */
  readonly #inputPrep = new Map<string, Promise<void>>();
  /** 已准备好、等命令链 send 的附件内容：key = `${sessionId}\n${clientMsgId}` */
  readonly #prepared = new Map<string, PreparedInput>();
  /** 扩展服务：app 在构造后接上（它要用 extHost()） */
  #extensions: ExtensionService | undefined = undefined;
  readonly #historyReads = new Map<string, { tail: Promise<void>; revision: number }>();
  // 同一条消息连续翻段时避免反复读取整份转录。按 UTF-16 长度限制总缓存。
  readonly #texts = new Map<string, { sessionId: string; text: string; at: number }>();
  #textUnits = 0;

  /** 紧凑历史页已剥离的工具详情缓存（sessionId → { at, details }，有界且受 TTL 与回退/删除失效约束） */
  readonly #historyDetailCache = new Map<string, { at: number; details: Map<string, ToolDetailEntry> }>();

  /** Claude 之外的引擎：id → 引擎（Codex 来自 codexEngine，其余来自 engines） */
  readonly #engines = new Map<string, RouterEngineEntry>();

  constructor(deps: RouterDeps) {
    this.#deps = deps;
    if (deps.codexEngine !== undefined) {
      this.#engines.set(CODEX_ENGINE_ID, {
        id: CODEX_ENGINE_ID,
        label: 'Codex',
        defaultModel: CODEX_DEFAULT_MODEL,
        isMode: isCodexMode,
        engine: deps.codexEngine,
      });
    }
    for (const entry of deps.engines ?? []) this.#engines.set(entry.id, entry);
    this.#now = deps.now ?? (() => Date.now());
    this.#log = deps.log ?? (() => {});
    this.#setTimeout = deps.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimeout = deps.clearTimeoutImpl ?? ((h) => clearTimeout(h as never));
    this.#listCacheMs = deps.listCacheMs ?? LIST_CACHE_MS;
    this.#mutations = new SessionMutations({
      manager: deps.manager,
      emitter: deps.emitter,
      state: deps.state,
      flags: deps.flags,
      capabilities: deps.capabilities,
      now: this.#now,
      log: this.#log,
      cancelPending: (sid) => this.#cancelPending(sid),
      setTimer: (fn, ms) => {
        const handle = this.#setTimeout(fn, ms);
        // 后台兜底，不拖住进程退出（真定时器才有 unref；测试注入的假句柄没有）
        (handle as { unref?: () => void } | null)?.unref?.();
        return handle;
      },
      clearTimer: (handle) => this.#clearTimeout(handle),
      onChain: (sid, task) => void this.#enqueue(sid, task),
    });
  }

  /**
   * 还在处理中的入站命令数：命令链、历史读取、附件准备、会话 resume。
   * agent 重启的排空要等它们归零——它们还没进 manager，busyCount 看不到（见 restart.ts）
   */
  get inFlight(): number {
    return this.#chains.size + this.#historyReads.size + this.#inputPrep.size + this.#resolving.size;
  }

  get hasPendingWork(): boolean {
    return this.inFlight > 0 || this.#background.size > 0 || this.pendingResumeCount > 0 || this.pendingRecheckCount > 0;
  }

  /** 删除后复查定时器数（测试用） */
  get pendingRecheckCount(): number {
    return this.#mutations.pendingRecheckCount;
  }

  /**
   * 复查一个已删除会话：转录又冒出来就再删（评审 CB1）。挂到该会话链上串行。
   * app 在启动 / 每日 sweep 时对全部墓碑调一次。
   */
  recheckDeleted(sessionId: string): Promise<void> {
    return this.#enqueue(sessionId, () => this.#mutations.recheckDeleted(sessionId));
  }

  /**
   * 入口：把一帧挂到对应命令链上。返回的 Promise 在该帧处理完后 resolve
   * （测试与 resumeAt 用；网络回调直接忽略返回值即可，异常已在链内兜住）。
   */
  tasks?: LongTasks;

  scheduleTask(sid: string, fn: () => Promise<void>) {
    void this.#enqueue(sid, fn);
  }

  #internal(sessionId: string): boolean {
    return this.#deps.isInternalSession?.(sessionId) === true;
  }

  async taskCommand(cmd: LongTaskCommand, owner: string, allowBypass = false): Promise<LongTaskResult> {
    const tasks = this.tasks;
    if (!tasks) return { ok: false, error: '这台机器未启用 Codex 长任务' };
    if (cmd.action === 'list' || cmd.action === 'get') return tasks.command(cmd, owner);
    if (cmd.action === 'inspect') {
      if (this.#deps.flags.isDeleted(cmd.sessionId)) return { ok: false, error: '会话已删除' };
      if (this.#internal(cmd.sessionId)) return { ok: false, error: '找不到会话' };
      return tasks.command(cmd, owner);
    }
    const sid = cmd.action === 'start' ? cmd.sessionId : tasks.read(cmd.id)?.sessionId;
    if (!sid) return { ok: false, error: '找不到任务' };
    // A long task can never adopt an internal thread.
    if (this.#internal(sid)) return { ok: false, error: cmd.action === 'start' ? '找不到会话' : '找不到任务' };
    return this.#onChain(sid, async () => {
      if (owner === 'local' && !allowBypass && (
        ((cmd.action === 'start' || cmd.action === 'edit') && cmd.spec.engineMode === 'full') ||
        (cmd.action === 'resume' && tasks.read(cmd.id)?.spec.engineMode === 'full')))
        return { ok: false, error: '完全访问需要 --allow-bypass-permissions' };
      if (cmd.action === 'start') {
        if (owner !== 'local' && !cmd.expectedCwd) return { ok: false, error: '请先确认工作目录' };
        if (this.#resumeTimers.has(sid) || this.#inputPrep.has(sid) || this.#deps.flags.isDeleted(sid) ||
            this.#deps.flags.archivedAt(sid) !== undefined || this.#deps.state.pendingRewind(sid))
          return { ok: false, error: '请先核对归档、待处理消息、回退或续跑计划' };
      }
      return tasks.command(cmd, owner);
    });
  }

  async localTask(cmd: LongTaskCommand, cwd?: string, allowBypass = false): Promise<LongTaskResult> {
    if (!this.#deps.taskControl) return { ok: false, error: '请先为 agent 设置 TRINE_LONG_TASK_CONTROL=on' };
    if (!allowBypass && cmd.action === 'start' && cmd.spec.engineMode === 'full')
      return { ok: false, error: '完全访问需要 --allow-bypass-permissions' };
    if (cwd && cmd.action === 'start') {
      return this.#onChain(MACHINE_CHAIN, async () => {
        const task = this.tasks?.read(cmd.id);
        if (task && task.cwd !== cwd) return { ok: false, error: '任务 ID 已被使用' };
        const entry = this.#engines.get(CODEX_ENGINE_ID);
        if (!entry || !this.tasks || !isAbsolute(cwd) || !(await stat(cwd)).isDirectory())
          return { ok: false, error: 'Codex 或工作目录不可用' };
        const { model, effort, engineMode } = cmd.spec;
        const sessionId = task?.sessionId ?? await this.#createEngineSession(entry, cwd, model, taskThreadMode(engineMode), effort);
        return this.taskCommand({ ...cmd, sessionId, expectedCwd: cwd }, 'local', allowBypass);
      });
    }
    return this.taskCommand(cmd, 'local', allowBypass);
  }

  handle(event: ClientToAgentEvent, sender: Recipient): Promise<void> {
    if (event.type === 'longTask.request') {
      const task = this.taskCommand(event.command, pairingOwner(sender))
        .catch((): LongTaskResult => ({ ok: false, error: '操作未确认，请刷新' }))
        .then(result => {
          this.#deps.emitter.emit({ type: 'longTask.response', reqId: event.reqId, result }, null, { to: sender.deviceId });
        });
      this.#runBackground(task);
      return task;
    }
    if (EXT_TYPES.has(event.type)) {
      const task = this.#handleExt(event, sender);
      this.#runBackground(task);
      return task.catch(() => {});
    }
    if (MACHINE_LEVEL_TYPES.has(event.type)) {
      return this.#enqueue(MACHINE_CHAIN, () => this.#handleMachine(event, sender));
    }
    const sessionId = event.sessionId;
    if (sessionId === undefined) {
      // 会话级事件缺 sessionId：schema 上 optional 是给机器级用的，这里是对端 bug
      this.#log(`[router] 丢弃缺 sessionId 的会话级事件 type=${event.type} from=${sender.deviceId}`);
      return Promise.resolve();
    }
    if (event.type === 'input.send' || event.type === 'longTask.input') return this.#handleInput(sessionId, event, sender);
    if (event.type === 'session.history.request' || event.type === 'session.history.detail.request' ||
        event.type === 'subagent.history.request') {
      // handle() 仍在响应发出后完成，只有会话命令链提前放行。
      let read: Promise<void> | undefined;
      return this.#enqueue(sessionId, async () => {
        if (!this.#sessionBlocked(sessionId, event)) read = this.#queueHistory(sessionId, event, sender);
      }).then(() => read);
    }
    return this.#enqueue(sessionId, () => this.#handleSession(sessionId, event, sender));
  }

  /** 等全部链跑空（测试用） */
  async idle(): Promise<void> {
    while (this.#chains.size > 0 || this.#background.size > 0 || this.#inputPrep.size > 0) {
      await Promise.all([...this.#chains.values(), ...this.#background, ...this.#inputPrep.values()]);
    }
  }

  /** input.send：没有附件、前面也没有在准备的 → 直接上命令链；否则走输入准备链 */
  #handleInput(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'input.send' | 'longTask.input' }>,
    sender: Recipient,
  ): Promise<void> {
    const refs = event.attachments ?? [];
    const pending = this.#inputPrep.get(sessionId);
    if (refs.length === 0 && pending === undefined) {
      return this.#enqueue(sessionId, () => this.#handleSession(sessionId, event, sender));
    }
    const next = (pending ?? Promise.resolve())
      .then(async () => {
        if (refs.length > 0 && !this.#deps.flags.isDeleted(sessionId) && !this.#internal(sessionId)) {
          const prepared = await this.#prepareInput(sessionId, event);
          if (prepared === undefined) return;
          this.#prepared.set(`${sessionId}\n${event.clientMsgId}`, prepared);
        }
        await this.#enqueue(sessionId, () => this.#handleSession(sessionId, event, sender));
      })
      .catch((err: unknown) => {
        this.#log(`[router] 输入准备失败 session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    this.#inputPrep.set(sessionId, next);
    void next.finally(() => {
      if (this.#inputPrep.get(sessionId) === next) this.#inputPrep.delete(sessionId);
    });
    return next;
  }

  /** 下载落盘附件；失败回 input.rejected 并返回 undefined */
  async #prepareInput(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'input.send' | 'longTask.input' }>,
  ): Promise<PreparedInput | undefined> {
    const store = this.#deps.attachments;
    let reason: string;
    if (store === undefined) {
      reason = '这台 agent 没有启用附件';
    } else {
      try {
        return await store.prepare({
          sessionId,
          clientMsgId: event.clientMsgId,
          text: event.text,
          refs: event.attachments ?? [],
        });
      } catch (err) {
        reason = err instanceof AttachmentError ? err.message : `附件处理失败：${err instanceof Error ? err.message : String(err)}`;
        this.#log(`[router] 附件准备失败 session=${sessionId}: ${reason}`);
      }
    }
    this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId, reason: reason.slice(0, 300) });
    return undefined;
  }

  /**
   * manager 报「一轮跑完」时调（app 把 SessionManager 的 onRunEnd 接到这里）：
   * 有 pendingTitle 就挂到该会话链上补写。首条消息的转录要等子进程处理后才
   * 落盘，input.send 那一刻补写多半还找不到文件。
   */
  onRunEnd(sessionId: string): void {
    this.#extensions?.onRunEnd(sessionId);
    if (this.#deps.flags.pendingTitle(sessionId) === undefined) return;
    void this.#enqueue(sessionId, () => this.#mutations.flushPendingTitle(sessionId));
  }

  /**
   * manager 报「活跃会话权限模式变了」时调（app 接线）：写进 state.json。
   *
   * 与 `session.setPermissionMode` 分支写的是同一条 `state.updateSession` 路径；
   * 那条分支自己也写一次（幂等，rememberSession 值相同即不落盘），这里补上的是
   * **没有 client 命令经过 router** 的来源——CLI 在 ExitPlanMode 批准后自行
   * 切回 default / acceptEdits（session.ts #syncCliPermissionMode）。不落盘的话
   * state.json 停在 plan，下次 resume 会又以 plan 模式拉起。
   */
  onPermissionModeChange(sessionId: string, mode: PermissionMode): void {
    this.#deps.state.updateSession(sessionId, { permissionMode: mode });
  }

    /** 清掉 resumeAt 定时器与删除复查定时器（进程退出） */
  dispose(): void {
    for (const handle of this.#resumeTimers.values()) this.#clearTimeout(handle);
    this.#resumeTimers.clear();
    this.#mutations.dispose();
  }

  // -------------------------------------------------------------------------
  // 命令链
  // -------------------------------------------------------------------------

  #enqueue(key: string, task: () => Promise<void>): Promise<void> {
    const prev = this.#chains.get(key) ?? Promise.resolve();
    // 每个任务自己兜异常：链上任何一环炸了都不能让后面的命令永远排不上
    const next = prev.then(task).catch((err: unknown) => this.#onChainError(key, err));
    this.#chains.set(key, next);
    void next.finally(() => {
      // 只有自己还是链尾时才收表，否则会把后来者的链头删掉
      if (this.#chains.get(key) === next) this.#chains.delete(key);
    });
    return next;
  }

  #onChainError(key: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.#log(`[router] 处理失败 chain=${key === MACHINE_CHAIN ? '(machine)' : key}: ${message}`);
    const body: EventBody = {
      type: 'error.fatal',
      kind: 'other',
      message: `agent 处理命令时出错：${message}`.slice(0, 300),
    };
    this.#deps.emitter.emit(body, key === MACHINE_CHAIN ? null : key);
  }

  // -------------------------------------------------------------------------
  // 会话级
  // -------------------------------------------------------------------------

  #sessionBlocked(sessionId: string, event: SessionEvent): boolean {
    // 在链上判：排在 delete 后面的帧要看到它刚写的墓碑
    if (this.#deps.flags.isDeleted(sessionId)) {
      this.#onTombstoned(sessionId, event);
      return true;
    }
    // 原生主控的内部会话：对普通会话的每一种操作都当它不存在（统一在分流入口拦，不按事件名枚举）
    if (this.#internal(sessionId)) {
      this.#onTombstoned(sessionId, event, { ok: false, code: 'not_found', message: '找不到会话' });
      return true;
    }
    return false;
  }

  async #handleSession(
    sessionId: string,
    event: SessionEvent,
    sender: Recipient,
  ): Promise<void> {
    if (this.#sessionBlocked(sessionId, event)) return;
    // Attachments and parked frames may arrive after a cancel or replacement.
    // Never reinterpret a delayed steering message as a fresh ordinary turn.
    const binding = event.type === 'longTask.input' ? event.task : undefined;
    const matches = this.tasks ? this.tasks.matchesInput(sessionId, binding) : !binding;
    if (!matches && (event.type === 'input.send' || event.type === 'longTask.input' || event.type === 'run.stop')) {
      const message = '任务已变化，请刷新后重新确认操作';
      if (event.type !== 'run.stop') {
        this.#prepared.delete(sessionId + '\n' + event.clientMsgId);
        this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId, reason: message });
      } else this.#deps.emitter.emit({ type: 'error.fatal', kind: 'config', message }, null, { to: sender.deviceId });
      return;
    }
    if (event.type === 'session.delete' && this.tasks?.holds(sessionId)) {
      this.#emitMutateResponse(event.reqId, sessionId, { ok: false, code: 'busy', message: '请先清除长时任务的原生目标' });
      return;
    }
    if (this.tasks?.owns(sessionId)) {
      const message = '该会话由长时任务管理，请在任务面板操作';
      if (event.type === 'run.stop') return this.tasks.interrupt(sessionId);
      if (event.type === 'session.archive' || event.type === 'session.delete') {
        this.#emitMutateResponse(event.reqId, sessionId, { ok: false, code: 'busy', message });
        return;
      }
      if (event.type === 'session.rewind' || event.type === 'session.rewind.preview') {
        this.#deps.emitter.emit({
          type: event.type === 'session.rewind' ? 'session.rewind.response' : 'session.rewind.preview.response',
          reqId: event.reqId, ok: false, error: { code: 'busy', message },
        }, null, { to: sender.deviceId });
        return;
      }
      if ((event.type === 'input.send' || event.type === 'longTask.input') && !this.tasks.canSend(sessionId)) {
        this.#prepared.delete(sessionId + '\n' + event.clientMsgId);
        this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId, reason: message });
        return;
      }
      if (['session.setModel', 'session.setEffort', 'session.setPermissionMode', 'session.setCwd', 'run.resumeAt'].includes(event.type)) {
        this.#deps.emitter.emit({ type: 'error.fatal', kind: 'config', message }, null, { to: sender.deviceId });
        return;
      }
    }
    if (SESSION_META_TYPES.has(event.type)) {
      await this.#handleMetaCommand(sessionId, event as SessionMetaEvent);
      return;
    }
    if (ACTIVE_ONLY_TYPES.has(event.type)) {
      const session = this.#deps.manager.get(sessionId);
      if (session === undefined) {
        this.#log(`[router] ${event.type} 指向的会话 ${sessionId} 没有活跃实例，忽略`);
        return;
      }
      await this.#dispatchActive(session, event, sender);
      return;
    }
    if (event.type === 'run.resumeAt') {
      this.#scheduleResumeAt(sessionId, event.at);
      return;
    }
    if (event.type === 'bgtask.stop') {
      // 只作用于已活跃实例（不为它拉起会话——没有子进程就没有后台任务），
      // 但与 ACTIVE_ONLY 那三类不同，它有 reqId，必须应答（复用 mutate.response）
      await this.#stopBgTask(sessionId, event);
      return;
    }
    if (event.type === 'attachment.fetch.request') {
      // 不拉起会话；上传放链外跑（见文件头）
      this.#runBackground(this.#fetchAttachment(sessionId, event, sender));
      return;
    }
    if (event.type === 'fs.list.request' || event.type === 'fs.read.request') {
      // 不拉起会话；读盘 / 上传放链外跑（见文件头）
      this.#runBackground(this.#files(sessionId, event, sender));
      return;
    }
    if (event.type === 'session.commands.request') {
      // 同上：不拉起会话；探测放链外跑，不堵同会话后续命令（见文件头）
      this.#runBackground(this.#commands(sessionId, event.reqId, sender));
      return;
    }

    const session = await this.resolveSession(sessionId);
    if (session === undefined) {
      // 回退带 reqId：resolve 失败（会话不存在 / 并发已满）也要应答，否则 client 干等到超时。
      // 走机器级（不为可能不存在的会话开 seq 流，见文件头）；client 只按 reqId 关联
      if (event.type === 'session.context.request') {
        this.#deps.emitter.emit(
          {
            type: 'session.context.response',
            reqId: event.reqId,
            ok: false,
            error: { code: 'not_found', message: '无法打开这个会话（会话不存在，或活跃会话已达上限）' },
          },
          null,
          { to: sender.deviceId },
        );
      }
      if (event.type === 'session.rewind.preview' || event.type === 'session.rewind') {
        this.#deps.emitter.emit(
          {
            type: event.type === 'session.rewind' ? 'session.rewind.response' : 'session.rewind.preview.response',
            reqId: event.reqId,
            ok: false,
            error: { code: 'not_found', message: '无法打开这个会话（会话不存在，或活跃会话已达上限）' },
          },
          null,
          { to: sender.deviceId },
        );
      }
      return;
    }

    switch (event.type) {
      case 'longTask.input':
      case 'input.send': {
        const key = `${sessionId}\n${event.clientMsgId}`;
        const prepared = this.#prepared.get(key);
        this.#prepared.delete(key);
        const inputEngine = this.#deps.manager.metaOf(sessionId)?.engine;
        // 重启后内存去重表已空，不能允许复用 CLI ID。
        if (this.#deps.cliOrigins && (inputEngine === CODEX_ENGINE_ID || inputEngine === GEMINI_ENGINE_ID)) {
          try {
            if (this.#deps.cliOrigins.has(inputEngine, sessionId, event.clientMsgId)) {
              this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId, reason: '消息 ID 已被本机命令使用' });
              return;
            }
          } catch {
            this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId, reason: '消息来源索引不可读' });
            return;
          }
        }
        if (event.type === 'input.send' && 'needsGoalRelease' in session && session.needsGoalRelease) {
          try { await this.#releaseDetached(session); }
          catch {
            this.#emitSession(sessionId, { type: 'input.rejected', clientMsgId: event.clientMsgId,
              reason: '无法确认会话已停止且原生目标已清除，请核对后重发' });
            return;
          }
        }
        // duplicate 由 session 内部回执处理，这里不区分
        const sent = session.send(event.clientMsgId, event.text, prepared);
        if (prepared !== undefined && sent.uuid !== undefined) {
          // 历史回看按转录 uuid 找回附件列表
          await this.#deps.attachments?.bindUuid(sessionId, event.clientMsgId, sent.uuid);
        }
        // 发过消息即有转录：之后（含重启后）对它都该 resume 而非新建
        this.#deps.state.updateSession(sessionId, { started: true });
        // 未落盘时设的标题：先试一次补写（转录多半还没写出来，那就等 onRunEnd）
        if (this.#deps.flags.pendingTitle(sessionId) !== undefined) {
          await this.#mutations.flushPendingTitle(sessionId);
        }
        return;
      }
      case 'session.setModel':
        await session.setModel(event.model);
        // 换模型可能把强度调回新模型的默认值，要一起记下
        this.#deps.state.updateSession(sessionId, {
          model: event.model,
          ...(session.setEffort === undefined ? {} : { effort: session.effort }),
        });
        return;
      case 'session.setEffort':
        // 不支持的引擎（旧标签页发来的）不理；能力在 agent 端强制
        if (session.setEffort !== undefined) {
          await session.setEffort(event.effort);
          this.#deps.state.updateSession(sessionId, { effort: session.effort });
        }
        return;
      case 'session.setPermissionMode':
        if (this.#deps.manager.metaOf(sessionId)?.engine === CODEX_ENGINE_ID &&
            event.engineMode !== undefined && !isCodexMode(event.engineMode)) {
          this.#emitSession(sessionId, { type: 'error.fatal', kind: 'config', message: '不支持的 Codex 权限模式' });
          return;
        }
        await session.setPermissionMode(event.mode, event.engineMode);
        {
          // Codex 的 event.mode 可能只是近似值，以会话实际采用的为准
          const applied = session.meta();
          this.#deps.state.updateSession(sessionId, {
            permissionMode: applied.permissionMode,
            ...(applied.engineMode === undefined ? {} : { engineMode: applied.engineMode }),
          });
        }
        return;
      case 'session.setCwd':
        await this.#setCwd(sessionId, session, event.cwd);
        return;
      case 'session.status.request': {
        const meta = session.meta();
        // 实例刚 resume、还没取过时用 manager 缓存里上次的值
        const context = meta.context ?? this.#deps.manager.metaOf(sessionId)?.context;
        const info = this.#deps.machineInfo();
        this.#emitSession(sessionId, {
          type: 'session.status.response',
          reqId: event.reqId,
          model: meta.model,
          cwd: meta.cwd,
          permissionMode: meta.permissionMode,
          costUsd: meta.costUsd,
          // 最近一次已知的值（每轮结束 / 手动刷新时取）；还没取到为 0/0
          contextUsedTokens: context?.usedTokens ?? 0,
          contextLimitTokens: context?.maxTokens ?? 0,
          agentVersion: info.agentVersion,
          claudeVersion: info.claudeVersion,
        });
        // 状态同步顺带给一帧后台任务快照（可能为空）：client 据此对账落盘的陈旧快照
        this.#emitSession(sessionId, { type: 'bgtask.snapshot', tasks: session.bgTasks() });
        return;
      }
      case 'mcp.status.request':
        this.#emitSession(sessionId, {
          type: 'mcp.status.response',
          reqId: event.reqId,
          servers: this.#deps.capabilities.mcpServers(sessionId) ?? [],
        });
        return;
      case 'session.rewind.preview':
      case 'session.rewind':
        await this.#rewind(sessionId, session, event, sender);
        return;
      case 'session.context.request': {
        const reply = (body: EventBody): void => {
          this.#deps.emitter.emit(body, sessionId, { to: sender.deviceId });
        };
        try {
          if (session.refreshContextNow === undefined) throw new Error('这个引擎不支持刷新 context 用量');
          const context = await session.refreshContextNow();
          reply({ type: 'session.context.response', reqId: event.reqId, ok: true, context });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.#log(`[router] 刷新 context 失败 session=${sessionId}: ${message}`);
          reply({
            type: 'session.context.response',
            reqId: event.reqId,
            ok: false,
            error: { code: 'failed', message: message.slice(0, 300) },
          });
        }
        return;
      }
      default:
        this.#log(`[router] 未处理的会话级事件 type=${event.type}`);
    }
  }

  /** rename / archive / pin / delete：业务结果与意外异常都收敛成一帧机器级应答 */
  async #handleMetaCommand(sessionId: string, event: SessionMetaEvent): Promise<void> {
    let outcome: MutationOutcome;
    try {
      switch (event.type) {
        case 'session.rename':
          outcome = await this.#mutations.rename(sessionId, event.title);
          break;
        case 'session.archive':
          outcome = await this.#mutations.archive(sessionId, event.archived);
          break;
        case 'session.pin':
          outcome = await this.#mutations.pin(sessionId, event.pinned);
          break;
        case 'session.delete':
          outcome = await this.#mutations.delete(sessionId);
          if (outcome.ok) {
            this.#invalidateHistory(sessionId);
            this.#deps.links?.forget(sessionId);
            this.#deps.records?.forget(sessionId);
            await this.#deps.attachments?.removeSession(sessionId).catch((err: unknown) => {
              this.#log(`[router] 清理会话附件失败 session=${sessionId}: ${String(err)}`);
            });
          }
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#log(`[router] ${event.type} 失败 session=${sessionId}: ${message}`);
      outcome = { ok: false, code: 'io', message: `agent 处理失败：${message}`.slice(0, 300) };
    }
    this.#emitMutateResponse(event.reqId, sessionId, outcome);
  }

  /** 停止后台任务：SDK 结果 → 机器级 session.mutate.response（协议 §1.6） */
  async #stopBgTask(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'bgtask.stop' }>,
  ): Promise<void> {
    const session = this.#deps.manager.get(sessionId);
    if (session === undefined) {
      this.#emitMutateResponse(event.reqId, sessionId, {
        ok: false,
        code: 'not_found',
        message: '会话没有活跃实例，后台任务已随子进程结束',
      });
      return;
    }
    const result = await session.stopBgTask(event.taskId);
    this.#emitMutateResponse(event.reqId, sessionId, result.ok ? { ok: true } : result);
  }

  #emitMutateResponse(reqId: string, sessionId: string, outcome: MutationOutcome): void {
    this.#emitMachine({
      type: 'session.mutate.response',
      reqId,
      targetSessionId: sessionId,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { error: { code: outcome.code, message: outcome.message } }),
    });
  }

  /** 墓碑命中（见文件头「墓碑」） */
  #onTombstoned(
    sessionId: string,
    event: SessionEvent,
    reason: Extract<MutationOutcome, { ok: false }> = { ok: false, code: 'deleted', message: '该会话已被永久删除' },
  ): void {
    if ('reqId' in event) {
      this.#emitMutateResponse(event.reqId, sessionId, reason);
      return;
    }
    this.#log(`[router] 忽略指向${reason.code === 'deleted' ? '已删除' : '不存在的'}会话 ${sessionId} 的 ${event.type}`);
    const now = this.#now();
    const last = this.#removedAnnouncedAt.get(sessionId);
    if (last === undefined || now - last >= REMOVED_ANNOUNCE_INTERVAL_MS) {
      this.#removedAnnouncedAt.set(sessionId, now);
      this.#emitMachine({ type: 'session.removed', targetSessionId: sessionId });
    }
  }

  /** 删除第 2 步：清 resumeAt 定时器与 in-flight resolve */
  #cancelPending(sessionId: string): void {
    const timer = this.#resumeTimers.get(sessionId);
    if (timer !== undefined) {
      this.#clearTimeout(timer);
      this.#resumeTimers.delete(sessionId);
    }
    this.#resolving.delete(sessionId);
  }

  #forgetText(key: string): void {
    this.#textUnits -= this.#texts.get(key)?.text.length ?? 0;
    this.#texts.delete(key);
  }

  #rememberText(sessionId: string, item: Exclude<HistoryItem, { kind: 'tool' }>, version: string): void {
    const budget = 4 * 1024 * 1024;
    if (item.text.length <= HISTORY_TEXT_MAX || item.text.length > budget) return;
    const key = JSON.stringify([sessionId, item.kind, item.id, version]);
    this.#forgetText(key);
    this.#texts.set(key, { sessionId, text: item.text, at: this.#now() });
    this.#textUnits += item.text.length;
    for (const id of this.#texts.keys()) {
      if (this.#textUnits <= budget) break;
      this.#forgetText(id);
    }
  }

  #invalidateHistory(sessionId: string): void {
    for (const [id, cached] of this.#texts) if (cached.sessionId === sessionId) this.#forgetText(id);
    this.#historyDetailCache.delete(sessionId);
    const queue = this.#historyReads.get(sessionId);
    if (queue) queue.revision++;
  }

  #queueHistory(sessionId: string, event: HistoryRequest, sender: Recipient): Promise<void> {
    const queue = this.#historyReads.get(sessionId) ?? { tail: Promise.resolve(), revision: 0 };
    const { revision } = queue;
    // 在排队结束和读盘结束时都检查，旧数据不能应答或重新填入工具详情缓存。
    const current = (): boolean => {
      if (this.#sessionBlocked(sessionId, event)) return false;
      if (queue.revision === revision) return true;
      this.#deps.emitter.emit({
        type: 'session.mutate.response', reqId: event.reqId, targetSessionId: sessionId,
        ok: false, error: { code: 'busy', message: '会话历史已变化，请重新加载' },
      }, null, { to: sender.deviceId });
      return false;
    };
    const read = this.#runBackground(queue.tail.then(() => {
      if (!current()) return;
      switch (event.type) {
        case 'session.history.request': return this.#history(sessionId, event, sender, current);
        case 'session.history.detail.request': return this.#historyDetail(sessionId, event, sender, current);
        case 'subagent.history.request': return this.#subagentHistory(sessionId, event, sender, current);
      }
    }));
    queue.tail = read;
    this.#historyReads.set(sessionId, queue);
    void read.finally(() => {
      if (queue.tail === read) this.#historyReads.delete(sessionId);
    });
    return read;
  }

  /**
   * 历史回看：读转录 → HistoryItem[] → 按 before/limit 分页 + 体积封顶 → 定向回给请求方。
   *
   * 转录读取见 #readTranscript（为了一个 dir 去跑 listSessions 不值）。有待生效的
   * 回退截断点时先截掉被撤的尾巴。会话不存在 → 空页，不报错。
   * 读取抛错：空页带 error，只回给请求方。不交给命令链兜底——那会发会话级 error.fatal，
   * 所有设备都把正在跑的一轮显示成出错 / 已停止，请求方还得等到超时。
   */
  async #history(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'session.history.request' }>,
    sender: Recipient,
    current: () => boolean,
  ): Promise<void> {
    const ids = event.toolSummaryIds && new Set(event.toolSummaryIds);
    const cached = ids && this.#cachedTools(sessionId);
    const hit = cached && ids && [...ids].every(id => cached.has(id));
    let items: HistoryItem[];
    try {
      const range = event.textRange;
      if (range) {
        const { id, kind, offset } = range;
        let { version, total } = range;
        const key = JSON.stringify([sessionId, kind, id, version]);
        const cachedText = offset > 0 ? this.#texts.get(key) : undefined;
        let text: string;
        if (cachedText && this.#now() - cachedText.at < HISTORY_DETAIL_CACHE_TTL_MS) {
          text = cachedText.text;
        } else {
          const item = (await this.#historyItems(sessionId)).find(row => row.kind === kind && row.id === id);
          if (!current()) return;
          if (!item || item.kind === 'tool') throw new Error('未找到消息');
          const actual = textVersion(item.text);
          if (offset === 0) {
            version = actual;
            total = item.text.length;
          }
          if (actual !== version) throw new Error('消息已变化，请刷新历史');
          text = item.text;
          this.#rememberText(sessionId, item, version);
        }
        if (!version || text.length !== total || offset >= total || splitsSurrogatePair(text, offset))
          throw new Error('正文位置无效，请刷新历史');
        this.#deps.emitter.emit({
          type: 'session.history.response', reqId: event.reqId, items: [], hasMore: false,
          textChunk: { id, kind, offset, version, total, text: textSegment(text, offset) },
        }, sessionId, { to: sender.deviceId });
        return;
      }
      items = hit ? [...ids].map(id => cached.get(id)!) : await this.#historyItems(sessionId);
    } catch (err) {
      if (!current()) return;
      const message = err instanceof Error ? err.message : String(err);
      this.#log(`[router] 读取历史失败 session=${sessionId}: ${message}`);
      this.#deps.emitter.emit(
        {
          type: 'session.history.response',
          reqId: event.reqId,
          items: [],
          hasMore: false,
          error: { message: `读取历史失败：${message}`.slice(0, 300) },
        },
        sessionId,
        { to: sender.deviceId },
      );
      return;
    }
    if (!current()) return;
    if (!hit && (ids || event.omitToolDetails)) this.#cacheToolDetails(sessionId, items);
    const page = ids ? paginateHistory(
      hit ? items : items.filter(item => item.kind === 'tool' && ids.has(item.id)),
      { omitToolDetails: true, limit: ids.size },
    ) : paginateHistory(items, {
      before: event.before,
      limit: event.limit,
      textChunks: event.textChunks,
      rememberText: (item, version) => this.#rememberText(sessionId, item, version),
      omitToolDetails: event.omitToolDetails,
      omitToolSummaries: event.omitToolSummaries,
    });
    if (!ids && this.#deps.cliOrigins) {
      try {
        const engine = this.#deps.state.sessionParams(sessionId)?.engine ?? this.#deps.manager.metaOf(sessionId)?.engine ?? CLAUDE_ENGINE_ID;
        // ACP 回放的 ID 按位置合成，不能与本机提交 ID 关联。
        if (engine !== GEMINI_ENGINE_ID) page.items = this.#deps.cliOrigins.mark(engine, sessionId, page.items);
      } catch { this.#log('[cli] 消息来源索引不可读'); }
    }
    this.#deps.emitter.emit(
      {
        type: 'session.history.response',
        reqId: event.reqId,
        items: page.items,
        hasMore: page.hasMore,
        ...(page.nextBefore === undefined ? {} : { nextBefore: page.nextBefore }),
      },
      sessionId,
      { to: sender.deviceId },
    );
  }

  #cachedTools(sessionId: string): Map<string, ToolDetailEntry> | undefined {
    const cached = this.#historyDetailCache.get(sessionId);
    if (!cached) return undefined;
    if (this.#now() - cached.at < HISTORY_DETAIL_CACHE_TTL_MS) return cached.details;
    this.#historyDetailCache.delete(sessionId);
    return undefined;
  }

  /** 缓存已结束工具项，供用户随即展开时命中（只保留最近 N 个会话） */
  #cacheToolDetails(sessionId: string, items: readonly HistoryItem[]): void {
    const details = new Map<string, ToolDetailEntry>();
    for (const item of items) {
      if (item.kind !== 'tool' || item.status === undefined) continue;
      details.set(item.id, item);
    }
    this.#historyDetailCache.delete(sessionId);
    if (details.size === 0) return;
    this.#historyDetailCache.set(sessionId, { at: this.#now(), details });
    while (this.#historyDetailCache.size > HISTORY_DETAIL_CACHE_MAX_SESSIONS) {
      const oldest = this.#historyDetailCache.keys().next().value;
      if (oldest !== undefined) this.#historyDetailCache.delete(oldest);
    }
  }

  /**
   * 单条历史工具详情的按需拉取（不拉起会话、定向回给请求方）。
   * 先查短时缓存，未命中则读历史定位；读取失败走 response.error，不发会话级 error.fatal。
   */
  async #historyDetail(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'session.history.detail.request' }>,
    sender: Recipient,
    current: () => boolean,
  ): Promise<void> {
    const hit = this.#cachedTools(sessionId)?.get(event.toolUseId);
    if (hit !== undefined) {
      this.#deps.emitter.emit(
        {
          type: 'session.history.detail.response',
          reqId: event.reqId,
          toolUseId: event.toolUseId,
          found: true,
          ...(hit.argDetail === undefined ? {} : { argDetail: hit.argDetail }),
          ...(hit.outputPreview === undefined ? {} : { outputPreview: hit.outputPreview }),
        },
        sessionId,
        { to: sender.deviceId },
      );
      return;
    }

    let items: HistoryItem[];
    try {
      items = await this.#historyItems(sessionId);
    } catch (err) {
      if (!current()) return;
      const message = err instanceof Error ? err.message : String(err);
      this.#log(`[router] 读取工具详情失败 session=${sessionId} tool=${event.toolUseId}: ${message}`);
      this.#deps.emitter.emit(
        {
          type: 'session.history.detail.response',
          reqId: event.reqId,
          toolUseId: event.toolUseId,
          found: false,
          error: { message: `读取工具详情失败：${message}`.slice(0, 300) },
        },
        sessionId,
        { to: sender.deviceId },
      );
      return;
    }
    if (!current()) return;
    this.#cacheToolDetails(sessionId, items);
    const match = items.find((i): i is Extract<HistoryItem, { kind: 'tool' }> => i.kind === 'tool' && i.id === event.toolUseId);
    this.#deps.emitter.emit(
      {
        type: 'session.history.detail.response',
        reqId: event.reqId,
        toolUseId: event.toolUseId,
        found: match !== undefined,
        ...(match?.argDetail === undefined ? {} : { argDetail: match.argDetail }),
        ...(match?.outputPreview === undefined ? {} : { outputPreview: match.outputPreview }),
      },
      sessionId,
      { to: sender.deviceId },
    );
  }

  async #historyItems(sessionId: string): Promise<HistoryItem[]> {
    const entry = await this.#engineOf(sessionId);
    if (entry !== undefined) {
      // 还没发过消息的 thread 没落盘，没有历史可读
      if (this.#deps.state.sessionParams(sessionId)?.started === false) return [];
      return entry.engine.history(sessionId);
    }
    const live = this.#deps.manager.get(sessionId);
    const pending =
      (live !== undefined && isRewindable(live) ? live.pendingRewind : undefined) ?? this.#deps.state.pendingRewind(sessionId);
    const [all, origins] = await Promise.all([this.#readTranscript(sessionId), this.#readOrigins(sessionId)]);
    const messages = cutAtRewind(all, pending?.dropFrom);
    const attachments = (await this.#deps.attachments?.historyIndex(sessionId)) ?? new Map();
    return toHistoryItems(messages, attachments, origins, { cutAtRewind: messages.length !== all.length });
  }

  /** 原始转录的来源信息（见 readTranscriptOriginsFn）；读不到 undefined，调用方退回结构校验 */
  async #readOrigins(sessionId: string): Promise<TranscriptOrigins | undefined> {
    const read =
      this.#deps.readTranscriptOriginsFn ?? (this.#deps.getSessionMessagesFn === undefined ? readRealOrigins : undefined);
    if (read === undefined) return undefined;
    const cwd = this.#deps.state.sessionParams(sessionId)?.cwd ?? this.#deps.manager.metaOf(sessionId)?.cwd;
    return read(sessionId, { cwd }).catch(() => undefined);
  }

  /**
   * 这个会话属于哪个非 Claude 引擎（undefined = Claude 或不认识）。本机记过的直接看记录；
   * 问不到（引擎进程不可用）按不是处理，请求接着走 Claude 那条路，结果是「会话不存在」，
   * 不会误操作。
   */
  async #engineOf(sessionId: string): Promise<RouterEngineEntry | undefined> {
    if (this.#engines.size === 0) return undefined;
    const params = this.#deps.state.sessionParams(sessionId);
    if (params !== undefined) return params.engine === undefined ? undefined : this.#engines.get(params.engine);
    const known = this.#deps.manager.metaOf(sessionId)?.engine;
    if (known !== undefined) return this.#engines.get(known);
    if (this.#deps.manager.has(sessionId)) return undefined;
    for (const entry of this.#engines.values()) {
      const owned = await entry.engine.owns(sessionId).catch((err: unknown) => {
        this.#log(`[router] 查询引擎会话失败 engine=${entry.id} session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (owned) return entry;
    }
    return undefined;
  }

  /** 附件按需重新上传（见文件头），结果只发给请求方 */
  async #fetchAttachment(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'attachment.fetch.request' }>,
    sender: Recipient,
  ): Promise<void> {
    let body: EventBody;
    const store = this.#deps.attachments;
    if (store === undefined) {
      body = {
        type: 'attachment.fetch.response',
        reqId: event.reqId,
        ok: false,
        error: { code: 'unavailable', message: '这台 agent 没有启用附件' },
      };
    } else {
      try {
        const attachment = await store.fetchRef(sessionId, event.messageId, event.index, async () => {
          const message = (await this.#readTranscript(sessionId)).find((m) => m.uuid === event.messageId);
          const raw = message?.message as { content?: unknown } | undefined;
          return message === undefined ? undefined : transcriptImages(raw?.content);
        });
        body = { type: 'attachment.fetch.response', reqId: event.reqId, ok: true, attachment };
      } catch (err) {
        const code = err instanceof AttachmentError ? err.code : 'io';
        const message = err instanceof Error ? err.message : String(err);
        this.#log(`[router] 附件拉取失败 session=${sessionId}: ${message}`);
        body = { type: 'attachment.fetch.response', reqId: event.reqId, ok: false, error: { code, message: message.slice(0, 300) } };
      }
    }
    this.#deps.emitter.emit(body, sessionId, { to: sender.deviceId });
  }

  /** 文件查看（见文件头），结果只发给请求方 */
  async #files(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'fs.list.request' | 'fs.read.request' }>,
    sender: Recipient,
  ): Promise<void> {
    const files = this.#deps.files;
    const cwd = this.#deps.state.sessionParams(sessionId)?.cwd ?? this.#deps.manager.metaOf(sessionId)?.cwd;
    const fail = (code: FsErrorCode, message: string, reason?: FsDeniedReason): EventBody => {
      const error = { code, message, ...(reason === undefined ? {} : { reason }) };
      return event.type === 'fs.list.request'
        ? { type: 'fs.list.response', reqId: event.reqId, ok: false, error }
        : { type: 'fs.read.response', reqId: event.reqId, ok: false, error };
    };
    let body: EventBody;
    if (files === undefined) {
      body = fail('unavailable', '这台 agent 关闭了文件查看');
    } else {
      try {
        if (event.type === 'fs.list.request') {
          const r = await files.list(cwd, event.path);
          body = { type: 'fs.list.response', reqId: event.reqId, ok: true, ...r };
        } else {
          body = { type: 'fs.read.response', reqId: event.reqId, ok: true, file: await files.read(cwd, event.path) };
        }
      } catch (err) {
        const code = err instanceof FileAccessError ? err.code : 'io';
        const message = err instanceof Error ? err.message : String(err);
        if (code === 'io') this.#log(`[router] 文件查看失败 session=${sessionId}: ${message}`);
        body = fail(code, message.slice(0, 300), err instanceof FileAccessError ? err.reason : undefined);
      }
    }
    this.#deps.emitter.emit(body, sessionId, { to: sender.deviceId });
  }

  /**
   * 置顶工作区重排（pin-order）。应答只给请求方；成功（含幂等的重复请求）广播 cwd.updated——
   * 发起端做了乐观更新，以广播为准收敛；失败不广播，发起端按应答回滚。
   */
  async #movePin(event: Extract<ClientToAgentEvent, { type: 'cwd.pin.move' }>, sender: Recipient): Promise<void> {
    const { cwdStore } = this.#deps;
    let body: EventBody;
    try {
      await cwdStore.movePin(event.path, event.before);
      body = { type: 'cwd.pin.move.response', reqId: event.reqId, ok: true };
    } catch (err) {
      const code = err instanceof CwdPinMoveError ? err.code : 'failed';
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (code === 'failed') this.#log(`[router] 置顶重排失败：${message}`);
      body = { type: 'cwd.pin.move.response', reqId: event.reqId, ok: false, error: { code, message } };
    }
    this.#deps.emitter.emit(body, null, { to: sender.deviceId });
    if (body.ok) this.#emitMachine({ type: 'cwd.updated', ...cwdStore.snapshot() });
  }

  /**
   * 新会话工作目录的检查 / 创建（cwd-create）。应答只给请求方，不广播：目录不是收藏，
   * 其他设备不需要知道；建好的目录由随后的 session.create 带出去。
   */
  async #prepareCwd(event: Extract<ClientToAgentEvent, { type: 'cwd.prepare.request' }>, sender: Recipient): Promise<void> {
    let body: EventBody;
    try {
      const preparer = this.#deps.cwdPreparer;
      if (preparer === undefined) throw new CwdPrepareError('failed', '这台 agent 不支持新建工作目录');
      const result = await preparer.prepare(event.path, event.create);
      body = {
        type: 'cwd.prepare.response',
        reqId: event.reqId,
        ok: true,
        path: result.path,
        status: result.status,
        ...(result.missing.length === 0 ? {} : { missing: result.missing }),
      };
    } catch (err) {
      const code = err instanceof CwdPrepareError ? err.code : 'failed';
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (!(err instanceof CwdPrepareError)) this.#log(`[router] 准备工作目录失败：${message}`);
      body = { type: 'cwd.prepare.response', reqId: event.reqId, ok: false, error: { code, message } };
    }
    this.#deps.emitter.emit(body, null, { to: sender.deviceId });
  }

  /** 信任目录增删（机器级链上串行：都写 files.json）。成功后重发 machine.info，应答只给请求方 */
  async #filesTrust(event: Extract<ClientToAgentEvent, { type: 'files.trust.add' | 'files.trust.remove' }>, sender: Recipient): Promise<void> {
    const files = this.#deps.files;
    let body: EventBody;
    if (files?.roots() === undefined) {
      body = { type: 'files.trust.response', reqId: event.reqId, ok: false, error: { code: 'failed', message: '这台 agent 关闭了文件查看' } };
    } else {
      try {
        let path = event.path;
        if (event.type === 'files.trust.add') path = await files.trust(event.path);
        else await files.untrust(event.path);
        this.#log(`[files] ${event.type === 'files.trust.add' ? '信任' : '取消信任'} ${path}（设备 ${sender.deviceId}）`);
        body = { type: 'files.trust.response', reqId: event.reqId, ok: true, path };
        this.#emitMachine({ type: 'machine.info', info: this.#deps.machineInfo() });
      } catch (err) {
        const code = err instanceof TrustError ? err.code : 'failed';
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        body = { type: 'files.trust.response', reqId: event.reqId, ok: false, error: { code, message } };
      }
    }
    this.#deps.emitter.emit(body, null, { to: sender.deviceId });
  }

  /** 文件书签增删（机器级链上串行：都写 bookmarks.json）。成功后重发 machine.info，应答只给请求方 */
  async #filesBookmark(
    event: Extract<ClientToAgentEvent, { type: 'files.bookmark.add' | 'files.bookmark.remove' }>,
    sender: Recipient,
  ): Promise<void> {
    const files = this.#deps.files;
    let body: EventBody;
    if (files?.bookmarks() === undefined) {
      body = { type: 'files.bookmark.response', reqId: event.reqId, ok: false, error: { code: 'failed', message: '这台 agent 关闭了文件查看' } };
    } else {
      try {
        const path = event.type === 'files.bookmark.add' ? await files.addBookmark(event.path, event.kind) : await files.removeBookmark(event.path);
        this.#log(`[files] ${event.type === 'files.bookmark.add' ? '加入书签' : '移出书签'} ${path}（设备 ${sender.deviceId}）`);
        body = { type: 'files.bookmark.response', reqId: event.reqId, ok: true, path };
        this.#emitMachine({ type: 'machine.info', info: this.#deps.machineInfo() });
      } catch (err) {
        const code = err instanceof BookmarkError ? err.code : 'failed';
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        body = { type: 'files.bookmark.response', reqId: event.reqId, ok: false, error: { code, message } };
      }
    }
    this.#deps.emitter.emit(body, null, { to: sender.deviceId });
  }

  /**
   * 读会话主链：cwd 只从零成本来源取（state.json / manager meta），拿不到就不传 dir、
   * 让 SDK 搜全部项目；给了 dir 却没读到（会话切过 cwd）再不带 dir 兜一次。
   */
  async #readTranscript(sessionId: string): Promise<SessionMessage[]> {
    const read = this.#deps.getSessionMessagesFn ?? getSessionMessages;
    const cwd = this.#deps.state.sessionParams(sessionId)?.cwd ?? this.#deps.manager.metaOf(sessionId)?.cwd;
    const messages = await read(sessionId, cwd === undefined || cwd === '' ? {} : { dir: cwd });
    if (messages.length === 0 && cwd !== undefined && cwd !== '') return read(sessionId, {});
    return messages;
  }

  /** 回退预览 / 执行（见文件头「回退」） */
  async #rewind(
    sessionId: string,
    session: EngineSession,
    event: Extract<ClientToAgentEvent, { type: 'session.rewind.preview' | 'session.rewind' }>,
    sender: Recipient,
  ): Promise<void> {
    const deps: RewindDeps = {
      readMessages: (sid) => this.#readTranscript(sid),
      readOrigins: async (sid) => (await this.#readOrigins(sid))?.origins,
      setPendingRewind: (sid, point) => {
        this.#deps.manager.cancelAutoTitle(sid);
        this.#deps.state.setPendingRewind(sid, point);
      },
    };
    const reply = (body: EventBody): void => {
      this.#deps.emitter.emit(body, sessionId, { to: sender.deviceId });
    };
    const failed = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.#log(`[router] ${event.type} 失败 session=${sessionId}: ${message}`);
      return { ok: false as const, error: { code: 'io' as const, message: `agent 处理失败：${message}`.slice(0, 300) } };
    };
    // 引擎自己能回退（Codex）：定位和执行都交给它
    const engine = isThreadRewindable(session)
      ? {
          preview: () => session.previewThreadRewind(event.targetMessageId),
          execute: (mode: RewindMode) => session.rewindThread(event.targetMessageId, mode),
        }
      : isRewindable(session)
        ? {
            preview: () => previewRewind(deps, session, event.targetMessageId),
            execute: (mode: RewindMode) => executeRewind(deps, session, event.targetMessageId, mode),
          }
        : undefined;
    // 能力在 agent 端强制：旧标签页可能对不支持回退的引擎发请求
    if (engine === undefined) {
      const error = { code: 'unavailable' as const, message: '这个引擎不支持回退' };
      reply(
        event.type === 'session.rewind.preview'
          ? { type: 'session.rewind.preview.response', reqId: event.reqId, ok: false, error }
          : { type: 'session.rewind.response', reqId: event.reqId, ok: false, error },
      );
      return;
    }
    if (event.type === 'session.rewind.preview') {
      const result = await engine.preview().catch(failed);
      reply({ type: 'session.rewind.preview.response', reqId: event.reqId, ...result });
      return;
    }
    const result = await engine.execute(event.mode).catch(failed);
    if (!result.ok) {
      reply({ type: 'session.rewind.response', reqId: event.reqId, ok: false, error: result.error });
      return;
    }
    this.#invalidateHistory(sessionId);
    this.#log(`[router] 会话 ${sessionId} 已回退（${event.mode}）`);
    this.#emitSession(sessionId, { type: 'session.rewound', ...result.rewound });
    reply({
      type: 'session.rewind.response',
      reqId: event.reqId,
      ok: true,
      text: result.text,
      ...(result.files === undefined ? {} : { files: result.files }),
    });
  }

  /** 子 agent 过程回看（见文件头）：cwd 取法同 #history，猜不中由定位器扫描兜底 */
  async #subagentHistory(
    sessionId: string,
    event: Extract<ClientToAgentEvent, { type: 'subagent.history.request' }>,
    sender: Recipient,
    current: () => boolean,
  ): Promise<void> {
    const read = this.#deps.readSubagentTranscriptFn ?? readSubagentTranscript;
    const cwd = this.#deps.state.sessionParams(sessionId)?.cwd ?? this.#deps.manager.metaOf(sessionId)?.cwd;
    const lines = await read(sessionId, event.toolUseId, { cwd });
    if (!current()) return;
    const page = subagentHistoryPage(toSubagentHistoryItems(lines));
    this.#deps.emitter.emit(
      {
        type: 'subagent.history.response',
        reqId: event.reqId,
        toolUseId: event.toolUseId,
        ...page,
      },
      sessionId,
      { to: sender.deviceId },
    );
  }

  /**
   * 斜杠命令清单：cwd 取法同 #history（零成本来源），都没有就用机器默认 cwd。
   * 探测失败 → 空数组（见文件头），source 统一 'project'（与 translate.ts 一致）。
   */
  async #commands(sessionId: string, reqId: string, sender: Recipient): Promise<void> {
    // 先问归属：外部 Codex 会话的 cwd 要查过才在 manager 里
    const entry = await this.#engineOf(sessionId);
    const known = this.#deps.state.sessionParams(sessionId)?.cwd ?? this.#deps.manager.metaOf(sessionId)?.cwd;
    const cwd = known === undefined || known === '' ? this.#deps.cwdStore.snapshot().defaultCwd : known;
    // Codex 的清单来自它自己（skills + 压缩）；探测会起 claude，也不该拿 Claude 的命令充数
    if (entry !== undefined) {
      const slashCommands = (await entry.engine.slashCommands?.(cwd)) ?? [];
      this.#deps.emitter.emit({ type: 'session.commands.response', reqId, slashCommands }, sessionId, {
        to: sender.deviceId,
      });
      return;
    }
    let slashCommands: SlashCommand[] = [];
    const probe = this.#deps.commandsProbe;
    if (probe !== undefined) {
      try {
        slashCommands = toSlashCommands(await probe.commands(cwd));
      } catch (err) {
        this.#log(
          `[router] session.commands.request 探测失败 session=${sessionId} cwd=${cwd}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    this.#deps.emitter.emit({ type: 'session.commands.response', reqId, slashCommands }, sessionId, {
      to: sender.deviceId,
    });
  }

  /** 链外任务：登记到 #background（idle() 等它），异常只 log */
  #runBackground(task: Promise<void>): Promise<void> {
    const tracked = task.catch((err: unknown) => {
      this.#log(`[router] 后台任务失败：${err instanceof Error ? err.message : String(err)}`);
    });
    this.#background.add(tracked);
    void tracked.finally(() => this.#background.delete(tracked));
    return tracked;
  }

  /** 只作用于已活跃实例的三类事件 */
  async #dispatchActive(
    session: EngineSession,
    event: SessionEvent,
    sender: Recipient,
  ): Promise<void> {
    switch (event.type) {
      case 'permission.respond': {
        const hit = session.respondPermission({
          requestId: event.requestId,
          verdict: event.verdict,
          ...(event.updatedInput === undefined ? {} : { updatedInput: event.updatedInput }),
          ...(event.remember === undefined ? {} : { remember: event.remember }),
          ...(event.message === undefined ? {} : { message: event.message }),
          ...(event.setMode === undefined ? {} : { setMode: event.setMode }),
          ...(event.optionId === undefined ? {} : { optionId: event.optionId }),
          resolvedBy: sender.deviceId,
        });
        if (!hit) {
          this.#log(
            `[router] permission.respond 没命中挂起项 requestId=${event.requestId}（重复应答或已失效）`,
          );
        }
        return;
      }
      case 'run.stop':
        await session.stop();
        return;
      case 'input.recall': {
        const ok = session.recall(event.clientMsgId);
        // 成功由会话发 input.cancelled；未命中（多半已开始执行，回显早已发出）只 log
        if (!ok) this.#log(`[router] input.recall 未命中排队消息 clientMsgId=${event.clientMsgId}`);
        return;
      }
      default:
        return;
    }
  }

  /**
   * 切换工作目录 = 关掉当前实例再以新 cwd resume（SDK 的 cwd 是 query 级参数，
   * 运行中改不了）。运行中 / 等权限 / 有排队消息时拒绝：release 会作废挂起的
   * 权限请求、丢掉排队消息，那是「静默丢用户输入」，宁可让用户等跑完再切。
   */
  async #setCwd(sessionId: string, session: EngineSession, cwd: string): Promise<void> {
    const busy =
      session.state === 'running' ||
      session.state === 'waiting_permission' ||
      session.queueLength > 0;
    if (busy) {
      this.#emitSession(sessionId, {
        type: 'error.fatal',
        kind: 'config',
        message: '会话运行中或有排队消息，不能改工作目录；请等它跑完或先停止',
      });
      return;
    }
    const meta = session.meta();
    const { manager, state } = this.#deps;
    if (session.setCwd !== undefined) {
      session.setCwd(cwd);
      state.updateSession(sessionId, { cwd });
      const changed = manager.metaOf(sessionId);
      if (changed !== undefined) this.#emitMachine({ type: 'session.updated', session: changed });
      // skills 随目录变；client 有清单就不再拉，所以主动推新的
      const entry = await this.#engineOf(sessionId);
      if (entry !== undefined) {
        const slashCommands = (await entry.engine.slashCommands?.(cwd)) ?? [];
        this.#emitSession(sessionId, { type: 'session.capabilities', slashCommands, models: [], mcpServers: [] });
      }
      return;
    }
    // 有转录才 resume；一条消息都没发过的新会话就以新建方式重开（会多广播一次
    // session.created，client 按 sessionId 幂等）。「发过消息」持久化在 state.sessions
    // 里（省略 = 历史会话，有转录），起过子进程也算
    const started = session.hasProcess || (state.sessionParams(sessionId)?.started ?? true);
    await manager.release(sessionId, '切换工作目录');
    const params: SessionParams = {
      cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      ...(session.effort === undefined ? {} : { effort: session.effort }),
      started,
    };
    const rewindPoint = isRewindable(session) ? session.pendingRewind : undefined;
    manager.acquire({ sessionId, ...params, resume: started, ...(rewindPoint === undefined ? {} : { rewindPoint }) });
    state.rememberSession(sessionId, params);
    // acquire(resume:true) 不广播，这里手动发 session.updated 让所有 client 看到新 cwd
    const updated = manager.metaOf(sessionId);
    if (updated !== undefined) {
      this.#emitMachine({ type: 'session.updated', session: updated });
    }
  }

  #scheduleResumeAt(sessionId: string, at: number): void {
    const existing = this.#resumeTimers.get(sessionId);
    if (existing !== undefined) this.#clearTimeout(existing);
    const delay = Math.min(Math.max(at - this.#now(), 0), RESUME_AT_MAX_DELAY_MS);
    const handle = this.#setTimeout(() => {
      this.#resumeTimers.delete(sessionId);
      // 到点走正常命令链，与其他命令串行
      void this.#enqueue(sessionId, async () => {
        const session = await this.resolveSession(sessionId);
        if (!this.tasks?.owns(sessionId)) session?.send(randomUUID(), RESUME_AT_PROMPT);
      });
    }, delay);
    this.#resumeTimers.set(sessionId, handle);
    this.#log(`[router] 已安排 ${Math.round(delay / 1000)}s 后自动续跑会话 ${sessionId}`);
  }

  /** 当前挂着的 resumeAt 定时器数（测试用） */
  get pendingResumeCount(): number {
    return this.#resumeTimers.size;
  }

  // -------------------------------------------------------------------------
  // resolveSession
  // -------------------------------------------------------------------------

  /**
   * 取活跃实例；没有就按需 resume（见文件头）。返回 undefined 表示已向 client
   * 报了机器级 error.fatal，调用方直接返回即可。
   */
  resolveSession(sessionId: string): Promise<EngineSession | undefined> {
    // 永久删除过的会话绝不复活（链上的帧已在 #handleSession 拦下，这里兜链外调用者）
    if (this.#deps.flags.isDeleted(sessionId)) {
      this.#log(`[router] 拒绝 resume 已删除的会话 ${sessionId}`);
      return Promise.resolve(undefined);
    }
    // 链外调用者（扩展、控制通道、续跑）同样不能把内部会话拉成普通会话
    if (this.#internal(sessionId)) return Promise.resolve(undefined);
    const existing = this.#deps.manager.get(sessionId);
    if (existing !== undefined) return Promise.resolve(existing);
    const inflight = this.#resolving.get(sessionId);
    if (inflight !== undefined) return inflight;

    const task = this.#resume(sessionId).finally(() => {
      this.#resolving.delete(sessionId);
    });
    this.#resolving.set(sessionId, task);
    return task;
  }

  async #resume(sessionId: string): Promise<EngineSession | undefined> {
    // 让目录记住它：下面的 #lookupParams 经 metaOf 拿到引擎。thread 没加载，不占名额
    await this.#engineOf(sessionId);
    let params: SessionParams | undefined;
    try {
      params = await this.#lookupParams(sessionId);
    } catch (err) {
      // listSessions 抛错：**机器级** fatal。交给命令链的兜底会按 sid 发会话级
      // fatal，等于为一个尚不知存在与否的 sid 开了 seq 流（可被膨胀）
      this.#emitMachine({
        type: 'error.fatal',
        kind: 'other',
        message: `查询会话列表失败，无法恢复会话 ${sessionId}：${
          err instanceof Error ? err.message : String(err)
        }`.slice(0, 300),
      });
      return undefined;
    }
    // 不认识的引擎绝不能当 Claude 会话 resume。引擎可能只在 meta 上（归属查询失败、列表却命中），
    // 也要带进 params，否则走到 Claude 的工厂
    const known = this.#deps.manager.metaOf(sessionId);
    const engineId = params?.engine ?? known?.engine;
    if (engineId !== undefined && !this.#engines.has(engineId)) {
      this.#emitMachine({ type: 'error.fatal', kind: 'config', message: `这台机器不支持引擎 ${engineId}` });
      return undefined;
    }
    if (engineId !== undefined && params !== undefined && params.engine === undefined) {
      params = {
        ...params,
        engine: engineId,
        model: known?.model || this.#engines.get(engineId)!.defaultModel,
        ...(known?.engineMode === undefined ? {} : { engineMode: known.engineMode }),
      };
    }
    if (params === undefined) {
      this.#emitMachine({
        type: 'error.fatal',
        kind: 'config',
        message: `会话 ${sessionId} 不存在`,
      });
      return undefined;
    }
    // Saved choices always win. A native Claude transcript may narrow permissions, never raise them.
    if (engineId === undefined && !this.#deps.state.sessionParams(sessionId) && !this.#deps.state.pendingRewind(sessionId)) {
      const read = this.#deps.resumePreferences ?? (this.#deps.getSessionMessagesFn ? undefined : resumePreferences);
      const hint = await read?.(sessionId, params.cwd);
      if (hint) {
        params = {
          ...params,
          ...(hint.plan && params.permissionMode === 'default' ? { permissionMode: 'plan' } : {}),
          ...(hint.effort && params.effort === undefined ? { effort: hint.effort } : {}),
        };
      }
    }
    try {
      // started 省略 = 历史会话有转录 → resume；本进程 create 出来还没发过消息的
      // （started:false，进程重启后仍记着）→ 无转录，以新建方式起
      // Codex 走到这里说明会话没有活跃实例：thread 要重新加载。没落盘的（首条消息前 agent 重启）
      // 会在 thread/resume 失败，用户看得到原因
      const resume = params.engine !== undefined || params.started !== false;
      // resume 历史会话：带上 title / firstPrompt 等，否则 meta 里这些是空的，
      // 第一次状态迁移就把空标题广播出去（评审 B3）
      const seed = resume ? await this.#seedFor(sessionId) : undefined;
      if (this.#deps.manager.has(sessionId)) return this.#deps.manager.get(sessionId);
      await this.#deps.manager.makeRoom();
      if (this.#deps.manager.has(sessionId)) return this.#deps.manager.get(sessionId);
      const rewindPoint = resume ? this.#deps.state.pendingRewind(sessionId) : undefined;
      const { session } = this.#deps.manager.acquire({
        sessionId,
        ...params,
        resume,
        ...(seed === undefined ? {} : { seed }),
        ...(rewindPoint === undefined ? {} : { rewindPoint }),
      });
      this.#deps.state.rememberSession(sessionId, params);
      return session;
    } catch (err) {
      if (err instanceof ConcurrencyLimitError) {
        this.#emitMachine({ type: 'error.fatal', kind: 'config', message: err.message });
        return undefined;
      }
      throw err;
    }
  }

  /** 三级参数来源：state.json → manager meta → listSessions（缓存 5s） */
  async #lookupParams(sessionId: string): Promise<SessionParams | undefined> {
    const local = this.#deps.state.sessionParams(sessionId);
    if (local !== undefined) return local;
    const meta = this.#deps.manager.metaOf(sessionId);
    if (meta !== undefined) {
      const fallbackModel = meta.engine === undefined ? this.#deps.defaultModel : (this.#engines.get(meta.engine)?.defaultModel ?? '');
      return {
        cwd: meta.cwd,
        model: meta.model || fallbackModel,
        permissionMode: meta.permissionMode,
        ...(meta.engine === undefined ? {} : { engine: meta.engine }),
        ...(meta.engineMode === undefined ? {} : { engineMode: meta.engineMode }),
        ...(meta.effort === undefined ? {} : { effort: meta.effort }),
      };
    }
    const listed = await this.#listAll();
    return listed.get(sessionId)?.params;
  }

  /**
   * resume 种子：listSessions 缓存还新鲜就用它（#lookupParams 刚查过的情形），
   * 否则 getSessionInfo。都拿不到就不种——manager 会保留已有 meta 里的值。
   */
  async #seedFor(sessionId: string): Promise<SessionSeed | undefined> {
    const known = this.#deps.manager.metaOf(sessionId);
    if (known?.engine !== undefined) {
      return {
        title: known.title,
        ...(known.firstPrompt === undefined ? {} : { firstPrompt: known.firstPrompt }),
        ...(known.gitBranch === undefined ? {} : { gitBranch: known.gitBranch }),
        ...(known.createdAt === undefined ? {} : { createdAt: known.createdAt }),
      };
    }
    const cache = this.#listCache;
    if (cache !== undefined && this.#now() - cache.at < this.#listCacheMs) {
      const hit = await cache.promise.then((m) => m.get(sessionId)).catch(() => undefined);
      if (hit !== undefined) return hit.seed;
    }
    try {
      const info = await this.#deps.manager.sessionInfo(sessionId);
      return info === undefined ? undefined : seedFromInfo(info);
    } catch (err) {
      this.#log(`[router] 查会话 ${sessionId} 的信息失败，resume 不带种子：${(err as Error).message}`);
      return undefined;
    }
  }

  #listAll(): Promise<Map<string, ListedSession>> {
    const now = this.#now();
    if (this.#listCache !== undefined && now - this.#listCache.at < this.#listCacheMs) {
      return this.#listCache.promise;
    }
    const promise = this.#deps.manager.list().then((sessions) => {
      const map = new Map<string, ListedSession>();
      for (const s of sessions) {
        // listSessions 不带模型（''），cwd 也可能缺——缺 cwd 的会话无法 resume，跳过
        if (s.cwd === '') continue;
        map.set(s.sessionId, {
          params: {
            cwd: s.cwd,
            model: s.model || this.#deps.defaultModel,
            permissionMode: s.permissionMode,
          },
          seed: {
            title: s.title,
            ...(s.firstPrompt === undefined ? {} : { firstPrompt: s.firstPrompt }),
            ...(s.gitBranch === undefined ? {} : { gitBranch: s.gitBranch }),
            ...(s.createdAt === undefined ? {} : { createdAt: s.createdAt }),
          },
        });
      }
      return map;
    });
    this.#listCache = { at: now, promise };
    // 查询失败不缓存，下次重试
    promise.catch(() => {
      if (this.#listCache?.promise === promise) this.#listCache = undefined;
    });
    return promise;
  }

  // -------------------------------------------------------------------------
  // 机器级
  // -------------------------------------------------------------------------

  async #handleMachine(event: ClientToAgentEvent, sender: Recipient): Promise<void> {
    const { manager, cwdStore } = this.#deps;
    switch (event.type) {
      case 'session.create': {
        const codex = event.engine === undefined ? undefined : this.#engines.get(event.engine);
        if (event.engine !== undefined && event.engine !== CLAUDE_ENGINE_ID && codex === undefined) {
          this.#emitMachine({ type: 'error.fatal', kind: 'config', message: `这台机器不支持引擎 ${event.engine}` });
          return;
        }
        let sessionId: string;
        try {
          sessionId =
            codex === undefined
              ? await this.#createSession(event.cwd, event.model, event.permissionMode, event.effort)
              : await this.#createEngineSession(codex, event.cwd, event.model, event.engineMode, event.effort);
        } catch (err) {
          if (err instanceof ConcurrencyLimitError) {
            this.#emitMachine({ type: 'error.fatal', kind: 'config', message: err.message });
            return;
          }
          if (codex !== undefined) {
            const message = err instanceof Error ? err.message : String(err);
            this.#emitMachine({ type: 'error.fatal', kind: 'other', message: `新建 ${codex.label} 会话失败：${message}`.slice(0, 300) });
            return;
          }
          throw err;
        }
        const meta = manager.metaOf(sessionId);
        if (meta === undefined) throw new Error('acquire 成功却没有 meta（不该发生）');
        // 机器级：与 bridge 自发的 session.created 各占一个机器级 seq，发起端按 sessionId 去重
        this.#emitMachine({
          type: 'session.create.response',
          reqId: event.reqId,
          session: meta,
        });
        return;
      }
      case 'session.list.request': {
        const sessions = await manager.list();
        // 定向补发最新 machine.info：避免旧版 Web 升级刷新前 strip 掉新能力字段后长期滞留旧缓存
        this.#deps.emitter.emit(
          { type: 'machine.info', info: this.#deps.machineInfo() },
          null,
          { to: sender.deviceId },
        );
        this.#emitMachine({ type: 'session.list.response', reqId: event.reqId, sessions });
        return;
      }
      case 'cwd.list.request':
        this.#emitMachine({
          type: 'cwd.list.response',
          reqId: event.reqId,
          ...cwdStore.snapshot(),
        });
        return;
      case 'cwd.add':
        await cwdStore.add(event.path);
        this.#emitMachine({ type: 'cwd.updated', ...cwdStore.snapshot() });
        return;
      case 'cwd.remove':
        await cwdStore.remove(event.path);
        this.#emitMachine({ type: 'cwd.updated', ...cwdStore.snapshot() });
        return;
      case 'cwd.setDefault':
        await cwdStore.setDefault(event.path);
        this.#emitMachine({ type: 'cwd.updated', ...cwdStore.snapshot() });
        return;
      case 'cwd.pin':
        await cwdStore.setPinned(event.path, event.pinned, this.#now());
        // 幂等的重复请求也广播：发起端可能是因为本地状态过期才重发
        this.#emitMachine({ type: 'cwd.updated', ...cwdStore.snapshot() });
        return;
      case 'cwd.pin.move':
        await this.#movePin(event, sender);
        return;
      case 'cwd.prepare.request':
        await this.#prepareCwd(event, sender);
        return;
      case 'files.trust.add':
      case 'files.trust.remove':
        await this.#filesTrust(event, sender);
        return;
      case 'files.bookmark.add':
      case 'files.bookmark.remove':
        await this.#filesBookmark(event, sender);
        return;
      case 'prompt.replace': {
        let status: 'saved' | 'conflict' | 'failed' = 'failed';
        try {
          if (this.#deps.prompts) status = await this.#deps.prompts.replace(event.library) ? 'saved' : 'conflict';
        } catch {
          this.#log('[prompts] 保存片段失败');
        }
        if (status !== 'failed') this.#emitMachine({ type: 'machine.info', info: this.#deps.machineInfo() });
        this.#deps.emitter.emit({ type: 'prompt.replace.response', reqId: event.reqId, status }, null, { to: sender.deviceId });
        return;
      }
      case 'speech.profile.replace': {
        let status: 'saved' | 'conflict' | 'failed' = 'failed';
        try {
          if (this.#deps.speechProfile) {
            status = await this.#deps.speechProfile.replace(event.profile) ? 'saved' : 'conflict';
          }
        } catch {
          this.#log('[speech] 保存语音词典配置失败');
        }
        if (status !== 'failed') this.#emitMachine({ type: 'machine.info', info: this.#deps.machineInfo() });
        this.#deps.emitter.emit({ type: 'speech.profile.replace.response', reqId: event.reqId, status }, null, { to: sender.deviceId });
        return;
      }
      case 'machine.rename':
        await this.#deps.renameMachine(event.name);
        this.#emitMachine({ type: 'machine.info', info: this.#deps.machineInfo() });
        return;
      case 'machine.claude.update.request': {
        // 不 await：见文件头「机器级链」的例外说明
        const task = this.#runClaudeUpdate(event.reqId);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.claude.check.request': {
        // 不 await：要等网络（最长 15 秒）
        const task = this.#runClaudeCheck(event.reqId);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.engine.update.request': {
        // 不 await：同 machine.claude.update.request
        const task = this.#runEngineUpdate(event.reqId, event.engine);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.engine.check.request': {
        // 不 await：要等网络
        const task = this.#runEngineCheck(event.reqId, event.engine);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.engine.autoupdate.set': {
        // 只写一个小文件：在机器链上串行即可
        let outcome: AutoUpdateSetOutcome;
        try {
          outcome = (await this.#deps.setAutoUpdate?.(event.engine, event.enabled)) ?? {
            ok: false,
            enabled: false,
            error: { code: 'not_found', message: `这台机器不能自动更新引擎 ${event.engine}`.slice(0, 300) },
          };
        } catch (err) {
          outcome = { ok: false, enabled: false, error: { code: 'failed', message: `agent 保存自动更新设置出错：${(err as Error).message}`.slice(0, 300) } };
        }
        this.#emitMachine({
          type: 'machine.engine.autoupdate.response',
          reqId: event.reqId,
          engine: event.engine,
          ok: outcome.ok,
          enabled: outcome.enabled,
          ...(outcome.ok ? {} : { error: { code: outcome.error.code, message: outcome.error.message.slice(0, 300) } }),
        });
        return;
      }
      case 'machine.engine.restart.request': {
        // 不 await：daemon 重启要等几秒
        const task = this.#runEngineRestart(event.reqId, event.engine);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.usage.request': {
        // 不 await：同 machine.claude.update.request
        const task = this.#runUsageRefresh(event.reqId);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.agent.restart.request': {
        // 不 await：预检要跑 bun install，别堵机器级链
        const task = this.#runAgentRestart(event.reqId, event.action);
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.stats.request': {
        const watcher = this.#deps.machineStats;
        if (watcher === undefined) {
          this.#log('[router] 不支持 machine.stats.request，忽略');
          return;
        }
        // 不 await：首次采样要等约 1 秒，别堵机器级链
        const task = watcher.request(sender.deviceId, event.reqId, event.watch).catch((err: unknown) => {
          this.#log(`[router] machine.stats.request 失败：${err instanceof Error ? err.message : String(err)}`);
        });
        this.#background.add(task);
        void task.finally(() => this.#background.delete(task));
        return;
      }
      case 'machine.unpair':
        // 撤销流程未设计（DECISIONS backlog）：不动名册，只留痕
        this.#log(`[router] 收到 machine.unpair from=${sender.deviceId}，本版本不实现，忽略`);
        return;
      default:
        this.#log(`[router] 未处理的机器级事件 type=${event.type}`);
    }
  }

  /** 新建会话（session.create 与扩展的 session.create 效果共用）；满额抛 ConcurrencyLimitError */
  async #createSession(cwd: string, model: string, permissionMode: PermissionMode, effort?: string): Promise<string> {
    const sessionId = randomUUID();
    const params: SessionParams = {
      cwd,
      model,
      permissionMode,
      ...(effort === undefined ? {} : { effort }),
      // 还没发过消息、SDK 侧无转录：之后若要重开必须以新建方式
      started: false,
    };
    await this.#deps.manager.makeRoom();
    this.#deps.manager.acquire({ sessionId, ...params, newClaude: true });
    this.#deps.state.rememberSession(sessionId, params);
    return sessionId;
  }

  /** Codex / Gemini 的会话 id 只能由引擎生成，所以要先让引擎建好（thread/start、session/new），再把会话挂上去 */
  async #createEngineSession(
    entry: RouterEngineEntry,
    cwd: string,
    model: string,
    engineMode: string | undefined,
    effort: string | undefined,
  ): Promise<string> {
    // 引擎对不认识的模式会退回默认（完全访问）：明确给了却不认识就拒绝，不悄悄放宽
    if (engineMode !== undefined && !entry.isMode(engineMode)) throw new Error(`${entry.label} 不认识权限模式 ${engineMode}`);
    await this.#deps.manager.makeRoom();
    const started = await entry.engine.startThread({ cwd, model, engineMode, ...(effort && entry.id === CODEX_ENGINE_ID ? { effort } : {}) });
    const id = started.threadId;
    if (!id.trim() || this.#deps.state.sessionParams(id) || this.#deps.manager.get(id) || this.#deps.flags.isDeleted(id) ||
        this.#internal(id)) {
      throw new Error('引擎返回的会话 ID 无效或已使用');
    }
    const params: SessionParams = {
      cwd,
      model: started.model === '' ? entry.defaultModel : started.model,
      permissionMode: started.permissionMode,
      engine: entry.id,
      engineMode: started.engineMode,
      ...(effort === undefined ? {} : { effort }),
      started: false,
    };
    this.#deps.manager.acquire({
      sessionId: started.threadId,
      cwd,
      model: params.model,
      permissionMode: params.permissionMode,
      engine: entry.id,
      engineMode: started.engineMode,
      ...(effort === undefined ? {} : { effort }),
    });
    this.#deps.state.rememberSession(started.threadId, params);
    return started.threadId;
  }

  // -------------------------------------------------------------------------
  // 扩展（ext/service.ts；不占命令链，提交动作经 extHost 进链）
  // -------------------------------------------------------------------------

  attachExtensions(service: ExtensionService): void {
    this.#extensions = service;
  }

  async #handleExt(event: ClientToAgentEvent, sender: Recipient): Promise<void> {
    const service = this.#extensions;
    const deviceId = sender.deviceId;
    // 手动关联只要有 links store，不依赖扩展服务
    if (event.type === 'session.links.update') {
      await this.#updateLinks(event, deviceId);
      return;
    }
    if (event.type === 'ext.records.request') {
      await this.#replyRecords(event, deviceId);
      return;
    }
    if (service === undefined) {
      this.#log(`[router] 不支持扩展，忽略 ${event.type}`);
      return;
    }
    switch (event.type) {
      case 'ext.catalog.request':
        service.catalog(deviceId, event.reqId);
        return;
      case 'ext.read':
        await service.read(deviceId, event);
        return;
      case 'ext.action.prepare':
        await service.prepare(deviceId, event);
        return;
      case 'ext.action.commit':
        await service.commit(deviceId, event);
        return;
      case 'ext.action.cancel':
        service.cancel(deviceId, event.planId);
        return;
      case 'ext.action.status':
        service.status(deviceId, event);
        return;
      case 'ext.config.set':
        await service.setConfig(deviceId, event);
        return;
      default:
        return;
    }
  }

  /**
   * 某会话的时间线记录卡。会话已不存在时回空并清掉残留（例如回滚到旧版期间删掉的会话，
   * 旧版不认识记录文件、没替我们清）。
   */
  async #replyRecords(event: Extract<ClientToAgentEvent, { type: 'ext.records.request' }>, deviceId: string): Promise<void> {
    const sid = event.targetSessionId;
    const store = this.#deps.records;
    let records = store?.of(sid) ?? [];
    if (records.length > 0 && (this.#deps.flags.isDeleted(sid) || !(await this.#sessionKnown(sid)))) {
      store?.forget(sid);
      records = [];
    }
    this.#deps.emitter.emit({ type: 'ext.records.response', reqId: event.reqId, targetSessionId: sid, records }, null, { to: deviceId });
  }

  /** 本机认得这个会话：活跃实例、缓存的 meta、记过参数，或磁盘上有转录 */
  async #sessionKnown(sid: string): Promise<boolean> {
    if (this.#internal(sid)) return false;
    return (
      this.#deps.manager.has(sid) ||
      this.#deps.manager.metaOf(sid) !== undefined ||
      this.#deps.state.sessionParams(sid) !== undefined ||
      (await this.#deps.manager.sessionInfo(sid).catch(() => undefined)) !== undefined
    );
  }

  /** 宿主界面上的手动关联：用户本人的操作，不受扩展权限约束（见协议注释） */
  async #updateLinks(event: Extract<ClientToAgentEvent, { type: 'session.links.update' }>, deviceId: string): Promise<void> {
    const reply = (body: Omit<EventBodyOf<'session.links.update.response'>, 'type' | 'reqId'>): void => {
      this.#deps.emitter.emit({ type: 'session.links.update.response', reqId: event.reqId, ...body }, null, { to: deviceId });
    };
    const links = this.#deps.links;
    const sid = event.targetSessionId;
    if (links === undefined) {
      reply({ ok: false, error: { code: 'unsupported', message: '这台 agent 不支持会话关联' } });
      return;
    }
    // 挂到会话链上：与同会话的删除串行（删了的会话不该再被关联上）
    await this.#enqueue(sid, async () => {
      if (this.#deps.flags.isDeleted(sid)) {
        reply({ ok: false, error: { code: 'not_found', message: '会话已删除' } });
        return;
      }
      if (!(await this.#sessionKnown(sid))) {
        reply({ ok: false, error: { code: 'not_found', message: '找不到会话' } });
        return;
      }
      try {
        const changed = await links.update(sid, event.ext, event.add ?? [], event.remove ?? [], this.#now());
        if (changed) {
          this.#extensions?.onLinksChanged(event.ext);
          await this.#broadcastSession(sid);
        }
        reply({ ok: true });
      } catch (err) {
        reply({
          ok: false,
          error: err instanceof LinkLimitError ? { code: 'denied', message: err.message } : { code: 'io', message: String(err).slice(0, 300) },
        });
      }
    });
  }

  async #broadcastSession(sessionId: string): Promise<void> {
    const meta = await this.#deps.manager.snapshot(sessionId).catch(() => undefined);
    if (meta !== undefined) this.#deps.emitter.emit({ type: 'session.updated', session: meta }, null);
  }

  /** 扩展服务用的宿主接口 */
  extHost(): ExtHost {
    const deps = this.#deps;
    return {
      machine: () => ({ id: deps.machineId ?? '', name: deps.machineInfo().name }),
      sessionMeta: (sid) => deps.manager.snapshot(sid).catch(() => undefined),
      cachedMeta: (sid) => deps.manager.metaOf(sid),
      // 扩展眼里内部会话与已删除的会话一样：不能读、不能关联、不能代发
      isDeleted: (sid) => deps.flags.isDeleted(sid) || this.#internal(sid),
      broadcastSession: (sid) => this.#broadcastSession(sid),
      emitTo: (deviceId, body) => {
        deps.emitter.emit(body, null, { to: deviceId });
      },
      createSession: async (args) => {
        // 建会话占机器链（与 session.create 串行，名额判断才可靠）
        const sessionId = await this.#onChain(MACHINE_CHAIN, async () => {
          args.precheck?.();
          // 用户在确认框里可能换了引擎（ext.action.commit.edits）
          const codex = args.engine === undefined ? undefined : this.#engines.get(args.engine);
          if (args.engine !== undefined && args.engine !== CLAUDE_ENGINE_ID && codex === undefined) {
            throw new Error(`这台机器不支持引擎 ${args.engine}`);
          }
          const sid =
            codex === undefined
              ? await this.#createSession(args.cwd, args.model, args.permissionMode, args.effort)
              : await this.#createEngineSession(codex, args.cwd, args.model, args.engineMode, args.effort);
          if (args.title !== undefined && args.title.trim() !== '') {
            await deps.flags.setPendingTitle(sid, args.title.trim().slice(0, 200), this.#now()).catch(() => {});
          }
          if (args.links.length > 0) await deps.links?.update(sid, args.ext, args.links, [], this.#now());
          await this.#broadcastSession(sid);
          return sid;
        });
        // 会话已建好：首条消息发送失败也保留会话（用户可在新会话里重发），不重新创建，失败原因交回调用方
        try {
          const sent = await this.#onChain(sessionId, () => this.#sendNow(sessionId, args.prompt));
          return { sessionId, clientMsgId: sent.clientMsgId };
        } catch (err) {
          this.#log(`[router] 扩展新建会话的首条消息发送失败 session=${sessionId}: ${String(err)}`);
          return { sessionId, sendError: err instanceof Error ? err.message : String(err) };
        }
      },
      // 在会话链上执行：前置条件复查与提交在同一环里，排在它前面的改权限 / 改目录 / 删除都已生效
      withSession: (sid, fn) =>
        this.#onChain(sid, () =>
          fn({
            meta: async () =>
              deps.flags.isDeleted(sid) || this.#internal(sid) ? undefined : deps.manager.snapshot(sid).catch(() => undefined),
            send: (text) => this.#sendNow(sid, text),
          }),
        ),
    };
  }

  /** 把一个有返回值的任务挂到命令链上，失败原样抛给调用方（不走链的 error.fatal 兜底） */
  async #onChain<T>(key: string, task: () => Promise<T>): Promise<T> {
    let result: { value: T } | undefined;
    let failure: unknown;
    await this.#enqueue(key, async () => {
      try {
        result = { value: await task() };
      } catch (err) {
        failure = err;
      }
    });
    if (result === undefined) throw failure instanceof Error ? failure : new Error(String(failure));
    return result.value;
  }

  async cliSession(request: SessionRequest): Promise<SessionReceipt> {
    if (!this.#deps.sessionControl || !this.#deps.cliOrigins) throw new Error('请先为 agent 设置 TRINE_SESSION_CONTROL=on');
    const sessionId = request.op === 'session.send' ? request.sessionId : await this.#onChain(MACHINE_CHAIN, async () => {
      if (request.permissionMode === 'bypassPermissions' && !request.allowBypass)
        throw new Error('完全访问需要 --allow-bypass-permissions');
      if (!isAbsolute(request.cwd) || !(await stat(request.cwd)).isDirectory()) throw new Error('无效的会话目录');
      if (request.engine === 'claude')
        return this.#createSession(request.cwd, request.model ?? this.#deps.defaultModel, request.permissionMode);
      const entry = this.#engines.get(request.engine);
      if (!entry) throw new Error('此引擎不可用');
      if (request.engine === GEMINI_ENGINE_ID) {
        return this.#createEngineSession(entry, request.cwd, request.model ?? entry.defaultModel, geminiMode(request.permissionMode), undefined);
      }
      if (request.permissionMode === 'acceptEdits') throw new Error('Codex 不支持 acceptEdits');
      return this.#createEngineSession(entry, request.cwd, request.model ?? entry.defaultModel, modeFromLegacy(request.permissionMode), undefined);
    });
    const pending = this.#inputPrep.get(sessionId);
    if (pending) await pending;
    try {
      const sent = await this.#onChain(sessionId, () => this.#sendNow(sessionId, request.text, request));
      return { sessionId, ...sent };
    } catch (err) {
      if (request.op === 'session.new') throw new Error(`会话 ${sessionId} 已创建，首条消息未确认：${String(err)}`);
      throw err;
    }
  }

  /** The previous task can be unlinked before another client clears its
   * replacement. Recheck both owners on the session chain before sending. */
  async #releaseDetached(session: EngineSession) {
    if (!this.tasks || this.tasks.owns(session.sessionId) || this.tasks.holds(session.sessionId) ||
        !('releaseEmptyGoal' in session) || typeof session.releaseEmptyGoal !== 'function')
      throw new Error('长时任务还未解除关联');
    await session.releaseEmptyGoal();
  }

  /** 代发一条消息（调用方已在该会话链上）：与 input.send 相同的路径 */
  async #sendNow(sessionId: string, text: string, cli?: SessionRequest): Promise<{ clientMsgId: string; queued: boolean }> {
    if (this.#deps.flags.isDeleted(sessionId)) throw new Error('会话已删除');
    if (this.#internal(sessionId)) throw new Error('无法打开这个会话（会话不存在，或活跃会话已达上限）');
    if (this.tasks?.owns(sessionId)) throw new Error('长任务只接受配对设备主动追加的消息');
    if (cli) {
      const known = this.#deps.state.sessionParams(sessionId);
      if (known?.engine && known.engine !== CLAUDE_ENGINE_ID && known.engine !== CODEX_ENGINE_ID &&
          (known.engine !== GEMINI_ENGINE_ID || !isGeminiMode(known.engineMode)))
        throw new Error('无法确认该引擎的 CLI 消息来源');
      if (!cli.allowBypass && (known?.permissionMode === 'bypassPermissions' || known?.engineMode === 'full'))
        throw new Error('完全访问需要 --allow-bypass-permissions');
    }
    const session = await this.resolveSession(sessionId);
    if (session === undefined) throw new Error('无法打开这个会话（会话不存在，或活跃会话已达上限）');
    if ('needsGoalRelease' in session && session.needsGoalRelease) await this.#releaseDetached(session);
    const clientMsgId = randomUUID();
    const queued = session.state === 'running' || session.state === 'waiting_permission';
    if (cli) {
      const meta = this.#deps.manager.metaOf(sessionId);
      const params = this.#deps.state.sessionParams(sessionId);
      const engine = meta?.engine ?? params?.engine ?? CLAUDE_ENGINE_ID;
      if (!meta || !params || (params.engine ?? CLAUDE_ENGINE_ID) !== engine ||
          (engine !== CLAUDE_ENGINE_ID && engine !== CODEX_ENGINE_ID && engine !== GEMINI_ENGINE_ID) ||
          (engine === GEMINI_ENGINE_ID && (!isGeminiMode(meta.engineMode) || meta.engineMode !== params.engineMode)))
        throw new Error('无法确认该引擎的 CLI 消息来源');
      if ((!cli.allowBypass || (cli.op === 'session.new' && cli.permissionMode !== 'bypassPermissions')) && (session.permissionMode === 'bypassPermissions' || params.permissionMode === 'bypassPermissions'
        || meta.engineMode === 'full' || (engine === CODEX_ENGINE_ID && !meta.engineMode)))
        throw new Error('完全访问需要 --allow-bypass-permissions');
      this.#deps.cliOrigins!.record(engine, sessionId, clientMsgId);
      session.send(clientMsgId, text, { content: text, attachments: [], cliId: clientMsgId });
    } else session.send(clientMsgId, text);
    this.#deps.state.updateSession(sessionId, { started: true });
    if (this.#deps.flags.pendingTitle(sessionId) !== undefined) await this.#mutations.flushPendingTitle(sessionId);
    return { clientMsgId, queued };
  }

  /** 跑 claude update 并回机器级应答（广播：别的设备按 reqId 对不上会忽略） */
  async #runClaudeUpdate(reqId: string): Promise<void> {
    let outcome: ClaudeUpdateOutcome;
    try {
      outcome = await this.#deps.updateClaude();
    } catch (err) {
      const version = this.#deps.machineInfo().claudeVersion;
      outcome = {
        ok: false,
        fromVersion: version,
        toVersion: version,
        output: '',
        outputTruncated: false,
        error: { code: 'failed', message: `agent 执行 claude update 出错：${(err as Error).message}`.slice(0, 300) },
      };
    }
    this.#emitMachine({
      type: 'machine.claude.update.response',
      reqId,
      ok: outcome.ok,
      fromVersion: outcome.fromVersion,
      toVersion: outcome.toVersion,
      output: outcome.output,
      ...(outcome.outputTruncated ? { outputTruncated: true } : {}),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
  }

  /** 查 claude 最新版本并回机器级应答（新结果已随 machine.info.claudeLatest 广播） */
  async #runClaudeCheck(reqId: string): Promise<void> {
    let outcome: ClaudeCheckOutcome;
    try {
      outcome = this.#deps.checkClaude === undefined
        ? { ok: false, message: '这个 agent 不支持检查 claude 最新版本' }
        : await this.#deps.checkClaude();
    } catch (err) {
      outcome = { ok: false, message: `agent 检查 claude 最新版本出错：${(err as Error).message}` };
    }
    this.#emitMachine({
      type: 'machine.claude.check.response',
      reqId,
      ok: outcome.ok,
      currentVersion: this.#deps.machineInfo().claudeVersion,
      ...(outcome.ok
        ? { latest: { version: outcome.version, channel: outcome.channel } }
        : { error: { code: 'failed', message: outcome.message.slice(0, 300) } }),
    });
  }

  /** 更新其他引擎并回机器级应答；这台机器不能更新它时如实回 not_found */
  async #runEngineUpdate(reqId: string, engine: string): Promise<void> {
    let outcome: ClaudeUpdateOutcome;
    try {
      const run = this.#deps.updateEngine;
      outcome =
        (await run?.(engine)) ?? {
          ok: false,
          fromVersion: '',
          toVersion: '',
          output: '',
          outputTruncated: false,
          error: { code: 'not_found', message: `这台机器不能更新引擎 ${engine}`.slice(0, 300) },
        };
    } catch (err) {
      outcome = {
        ok: false,
        fromVersion: '',
        toVersion: '',
        output: '',
        outputTruncated: false,
        error: { code: 'failed', message: `agent 更新 ${engine} 出错：${(err as Error).message}`.slice(0, 300) },
      };
    }
    this.#emitMachine({
      type: 'machine.engine.update.response',
      reqId,
      engine,
      ok: outcome.ok,
      fromVersion: outcome.fromVersion,
      toVersion: outcome.toVersion,
      output: outcome.output,
      ...(outcome.outputTruncated ? { outputTruncated: true } : {}),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
  }

  /** 重启引擎的后台进程并回机器级应答 */
  async #runEngineRestart(reqId: string, engine: string): Promise<void> {
    let outcome: EngineRestartOutcome;
    try {
      outcome = (await this.#deps.restartEngine?.(engine)) ?? {
        ok: false,
        error: { code: 'unavailable', message: `这台机器不能重启引擎 ${engine}`.slice(0, 300) },
      };
    } catch (err) {
      outcome = { ok: false, error: { code: 'failed', message: `agent 重启 ${engine} 出错：${(err as Error).message}`.slice(0, 300) } };
    }
    this.#emitMachine({
      type: 'machine.engine.restart.response',
      reqId,
      engine,
      ok: outcome.ok,
      ...(outcome.ok
        ? {
            ...(outcome.daemon === undefined ? {} : { daemon: outcome.daemon }),
            ...(outcome.daemonMessage === undefined ? {} : { daemonMessage: outcome.daemonMessage.slice(0, 300) }),
          }
        : { error: { code: outcome.error.code, message: outcome.error.message.slice(0, 300) } }),
    });
  }

  /** 查其他引擎的最新版本并回机器级应答（新结果已随 machine.info 广播） */
  async #runEngineCheck(reqId: string, engine: string): Promise<void> {
    let outcome: EngineCheckOutcome;
    try {
      outcome = (await this.#deps.checkEngine?.(engine)) ?? { ok: false, message: `这台机器不能检查引擎 ${engine} 的版本` };
    } catch (err) {
      outcome = { ok: false, message: `agent 检查 ${engine} 最新版本出错：${(err as Error).message}` };
    }
    const current = this.#deps.machineInfo().engines?.find((e) => e.id === engine)?.version;
    this.#emitMachine({
      type: 'machine.engine.check.response',
      reqId,
      engine,
      ok: outcome.ok,
      ...(current === undefined ? {} : { currentVersion: current }),
      ...(outcome.ok
        ? { latest: { version: outcome.version } }
        : { error: { code: 'failed', message: outcome.message.slice(0, 300) } }),
    });
  }

  /** 重启 agent 并回机器级应答（进度另随 machine.info.restart 广播） */
  async #runAgentRestart(reqId: string, action: 'schedule' | 'now' | 'cancel'): Promise<void> {
    let outcome: RestartOutcome;
    try {
      outcome = this.#deps.restartAgent === undefined
        ? { ok: false, code: 'unavailable', message: '这个 agent 不支持重启' }
        : await this.#deps.restartAgent(action);
    } catch (err) {
      outcome = { ok: false, code: 'failed', message: `agent 重启出错：${(err as Error).message}`.slice(0, 300) };
    }
    this.#emitMachine({
      type: 'machine.agent.restart.response',
      reqId,
      ok: outcome.ok,
      ...(outcome.ok
        ? { phase: outcome.phase, ...(outcome.toVersion === undefined ? {} : { toVersion: outcome.toVersion }) }
        : {
            error: {
              code: outcome.code,
              message: outcome.message.slice(0, 500),
              ...(outcome.output === undefined ? {} : { output: outcome.output }),
            },
          }),
    });
  }

  /**
   * 以用户消息的身份往会话里发一条（agent 重启后的续跑提示）：排在该会话的命令链上，
   * 与 input.send 同一条路径；会话不在内存里就 resume。
   */
  sendAsUser(sessionId: string, text: string): Promise<{ clientMsgId: string; queued: boolean }> {
    return this.#onChain(sessionId, () => this.#sendNow(sessionId, text));
  }

  /** 刷新订阅限额用量并回机器级应答（新数据已随 machine.info 广播） */
  async #runUsageRefresh(reqId: string): Promise<void> {
    let outcome: PlanUsageRefreshOutcome;
    try {
      outcome = this.#deps.refreshUsage === undefined
        ? { ok: false, code: 'failed', message: 'agent 不支持刷新用量' }
        : await this.#deps.refreshUsage();
    } catch (err) {
      outcome = { ok: false, code: 'failed', message: `agent 刷新用量出错：${(err as Error).message}`.slice(0, 300) };
    }
    this.#emitMachine({
      type: 'machine.usage.response',
      reqId,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { error: { code: outcome.code, message: outcome.message } }),
    });
  }

  // -------------------------------------------------------------------------

  #emitMachine(body: EventBody): void {
    this.#deps.emitter.emit(body, null);
  }

  #emitSession(sessionId: string, body: EventBody): void {
    this.#deps.emitter.emit(body, sessionId);
  }
}

/** SDK 命令清单 → 协议 SlashCommand：去重、空描述省略、长描述截断 */
export function toSlashCommands(commands: readonly SdkSlashCommand[]): SlashCommand[] {
  const seen = new Set<string>();
  const out: SlashCommand[] = [];
  for (const c of commands) {
    if (c.name === '' || seen.has(c.name)) continue;
    seen.add(c.name);
    const description = (c.description ?? '').trim();
    out.push({
      name: c.name,
      ...(description === ''
        ? {}
        : {
            description:
              description.length > COMMAND_DESCRIPTION_MAX
                ? `${description.slice(0, COMMAND_DESCRIPTION_MAX - 1)}…`
                : description,
          }),
      source: 'project',
    });
  }
  return out;
}
