/**
 * TrineClient：协议层门面（方案 §4.4 / §4.2 / §4.3 的装配点）。
 *
 * 持有全部客户端状态（identity / peer / 机器 / 会话列表 / 时间线 / 能力），
 * 装配 Connection（连接）、Inbound（入站管线）、Outbox（出站自愈），把变化以
 * 事件的形式吐给上层（zustand store 只是它的镜像）。**只有主标签页**该创建
 * 并 start() 它——单主选举在 leader.ts，由应用层衔接。
 *
 * ## 几条贯穿始终的规则
 *
 * - **onOpen 里不 await 任何 I/O**：sync.request 的 sinceSeq 从内存态取，
 *   与 hello 在同一同步栈里发出，live 帧没有机会抢在前面（评审 B1）。
 * - **游标与 outSeq 落盘取 max**（storage.persistPeer）。恢复有缓存的会话
 *   以文档里的 lastAppliedSeq 为准，即使 peer 更靠前（评审 A1）。
 * - **request() 按机器和 reqId 关联，历史读取还校验目标会话**：session.create.response 走机器级流。
 *   目标机器 `online === false` 时本地立即失败、不发帧——机器级帧离线被
 *   服务端静默 ignore，会话级会被 parked 占并发名额（评审 C4）。
 * - **同步范围**：机器级 '' 一律同步（新配对设备要靠它拿 machine.info）；
 *   重连优先打开的会话和少量最近缓存。其他缓存等打开或新消息到达后再补。
 *   先恢复缓存再处理 live，防止跳过空缺或重复拼接 delta。
 */
import { PromptLibrarySchema } from '@trine/core';
import { sodiumReady } from '@trine/core/crypto';
import { AuthClient, BlobClient, BlobClientError, httpBase, type AuthToken, type BlobConfig } from '@trine/core/net';
import { ATTACHMENT_NAME_MAX, SpeechProfileSchema, TOOL_SUMMARY_BATCH_MAX, type SpeechProfile } from '@trine/core/types';
import { movePinOrder, normalizePinOrder } from '@trine/core/protocol';
import { attachmentKind, attachmentRefs } from './attachment-model.ts';
import { encryptFile, maybeCompressImage, xhrUpload, type UploadFn } from './attachment-transfer.ts';
import type {
  AgentToClientEvent,
  AttachmentRef,
  CwdPinMoveErrorCode,
  CwdPrepareErrorCode,
  CwdPrepareStatus,
  FsEntry,
  FilesBookmarkErrorCode,
  FilesTrustErrorCode,
  FsDeniedReason,
  FsErrorCode,
  FsFile,
  HistoryItem,
  LongTaskCommand,
  LongTaskResult,
  LongTaskSummary,
  PermissionMode,
  RewindErrorCode,
  RewindMode,
  SessionMeta,
  SessionMutateErrorCode,
  TransportFrame,
} from '@trine/core';
import type { Clock, DocStore, KvAdapter, SocketFactory } from './adapters.ts';
import { Connection, type ConnectionSnapshot } from './connection.ts';
import { PushChannel } from './push.ts';
import { SideChannel } from './side-chat.ts';
import { SpeechChannel } from './speech.ts';
import { SideReplySchema, SpeechReplySchema } from '@trine/core/protocol';
import { openLive, sealLive } from '@trine/core/crypto';
import { FileCache, type FileLease } from './file-cache.ts';
import { Inbound, type Delivery, type DroppedInfo } from './envelope.ts';
import { ensureIdentity } from './identity.ts';
import { Outbox, OutboxScopeFatalError, type OutboundBody } from './outbox.ts';
import { PairingFlow, type PairingDeps } from './pairing.ts';
import {
  addLocalUserEntry,
  applyEvent,
  applyMachineEvent,
  applyMachineStatus,
  applyParkedCount,
  applySessionsEvent,
  canConfirmLocal,
  confirmLocalIdentity,
  emptyMachine,
  emptyTimeline,
  expireParked,
  isDeletedResponse,
  expireParkedBySeq,
  failSendingEntries,
  clearStaleRecalls,
  markRecalling,
  RECALL_PENDING_MS,
  removeLocalEntry,
  markSendingAsFailed,
  agentSupportsCommands,
  agentSupportsHistory,
  agentSupportsHistoryDetails,
  isHistoryEntry,
  isPendingEntry,
  HISTORY_INITIAL_LIMIT,
  mergeCommandDescriptions,
  mergeHistory,
  mergeSubagentHistory,
  mergeToolDetail,
  mergeToolSummaries,
  appendHistoryText,
  legacyHistoryText,
  type AssistantEntry,
  nextParkedExpiry,
  setLocalStatus,
  setUserAttachment,
  transcriptIds,
  type Capabilities,
  type MachineState,
  type Timeline,
  type UserEntry,
} from './reducer.ts';
import {
  clearPeer,
  deleteAllMachineDocs,
  deleteAllTimelines,
  deleteMachineDoc,
  deleteTimeline,
  listTimelineKeys,
  loadMachineDoc,
  loadPeer,
  loadPrefs,
  loadTimeline,
  parseTimelineKey,
  persistPeer,
  saveMachineDoc,
  savePrefs,
  saveTimeline,
  timelineKey,
  type Identity,
  type MachinePeer,
  type PeerState,
  type Prefs,
} from './storage.ts';

export interface ClientDeps {
  kv: KvAdapter;
  docs: DocStore;
  createSocket: SocketFactory;
  clock: Clock;
  uuid?: () => string;
  random?: () => number;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** request() 默认超时 */
  requestTimeoutMs?: number;
  /** 「30 天内活跃」的窗口 */
  sessionActiveWindowMs?: number;
  /** 落盘去抖（trailing） */
  persistDebounceMs?: number;
  /** 时间线落盘的最大等待（流式期间也要周期落盘） */
  persistMaxWaitMs?: number;
  /** 附件密文上传（默认 XMLHttpRequest，测试注入假实现） */
  uploadBlob?: UploadFn;
}

type TaskNotice = Extract<AgentToClientEvent, { type: 'longTask.notice' }>;

export type ClientNotice =
  | ({ kind: 'long_task'; machineId: string } & Pick<TaskNotice, 'sessionId' | 'taskId' | 'outcome' | 'revision' | 'reason'>)
  | { kind: 'cursor_regression'; machineId: string; scope: string }
  | { kind: 'scope_fatal'; machineId: string; scope: string; detail: string }
  | { kind: 'outbox_gave_up'; machineId: string; scope: string; detail: string }
  | { kind: 'machine_error'; machineId: string; error: NonNullable<MachineState['lastError']> }
  | { kind: 'dropped'; info: DroppedInfo };

export type SyncMode = 'normal' | 'backfill';

export interface ClientEvents {
  connection: (snapshot: ConnectionSnapshot) => void;
  /** 各 scope 同步/回填进行中的全量快照：key = 会话 timelineKey / 机器级 machineId */
  sync: (syncing: Record<string, SyncMode>) => void;
  /** 待发队列长度变化 */
  queue: (count: number) => void;
  peer: (peer: PeerState | null) => void;
  machine: (machine: MachineState) => void;
  sessions: (machineId: string, sessions: Record<string, SessionMeta>) => void;
  timeline: (machineId: string, sessionId: string, timeline: Timeline) => void;
  capabilities: (machineId: string, sessionId: string, capabilities: Capabilities) => void;
  prefs: (prefs: Prefs) => void;
  notice: (notice: ClientNotice) => void;
  /** 排队消息为编辑而撤回成功（或未送达的消息点了编辑）：把文本放回该会话的输入框 */
  restoreDraft: (machineId: string, sessionId: string, text: string) => void;
  /** 每条已应用的 a2c 事件（调试 / e2e 断言用） */
  event: (machineId: string, event: AgentToClientEvent) => void;
  /**
   * 会话被永久删除、本地缓存已清（`session.removed` 广播、本设备删除成功、或
   * agent 以 `deleted` 回应任何请求）。每个会话只报一次；正开着它的视图据此跳走。
   */
  sessionRemoved: (machineId: string, sessionId: string) => void;
}

/** request() 在超时内没等到应答 */
export class RequestTimeoutError extends Error {
  constructor(
    readonly requestType: string,
    readonly timeoutMs: number,
    message = `请求 ${requestType} 超时（${timeoutMs}ms），请先核对结果再重试`,
  ) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

/**
 * agent 以 `session.mutate.response{ok:false}` 拒绝了请求。`message` 是 agent
 * 给的人话（`busy` 等业务拒绝原样展示）；`deleted` 表示会话已被永久删除——
 * 任何带 reqId 的会话级请求（含 session.status.request）都可能收到它。
 */
export class SessionMutateError extends Error {
  constructor(
    readonly code: SessionMutateErrorCode,
    message: string,
    readonly sessionId: string,
  ) {
    super(message);
    this.name = 'SessionMutateError';
  }
}

/** 回退被 agent 拒绝（`ok:false`）：message 是 agent 给的人话，原样展示 */
export class RewindError extends Error {
  constructor(
    readonly code: RewindErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RewindError';
  }
}

export type RewindPreviewResult = Extract<AgentToClientEvent, { type: 'session.rewind.preview.response' }>;
export type RewindResult = Extract<AgentToClientEvent, { type: 'session.rewind.response' }>;

/** 回退请求的超时：会话没有子进程时 agent 要临时起一个读文件快照（冷启动一两秒） */
const REWIND_TIMEOUT_MS = 45_000;

/** 会话元数据命令等不到应答时的说法：旧 agent 会静默丢弃未知帧（协议 §2 互操作） */
export const MUTATE_TIMEOUT_HINT = '未收到 agent 应答，可能是 agent 版本过旧或离线，请先核对结果再重试';

/**
 * `claude update` 的客户端等待上限：agent 侧 5 分钟超时 kill，再加上前后两次
 * `claude --version` 与中转延迟，给到 6 分钟——比 agent 短就会出现「agent 还在
 * 跑、web 已报超时」。
 */
export const CLAUDE_UPDATE_TIMEOUT_MS = 6 * 60_000;

/**
 * 重启 agent 的等待上限：应答在预检结束后才发，预检含 `bun install`（agent 侧 5 分钟超时）
 * 与加载检查（1 分钟），再留余量
 */
export const AGENT_RESTART_TIMEOUT_MS = 7 * 60_000;

/** 检查 claude 最新版本的等待上限：agent 侧请求发布源 15 秒超时，留余量 */
// 包管理器安装时 agent 要先刷新 brew 索引（最长各 60 秒）
export const CLAUDE_CHECK_TIMEOUT_MS = 130_000;

/** 手动刷新限额用量的等待上限：agent 可能要临时起一个 claude 进程（agent 侧 30s 超时） */
export const USAGE_REFRESH_TIMEOUT_MS = 45_000;

/** 扩展请求超时：扩展进程最长 30s（action），留出余量 */
export const EXT_REQUEST_TIMEOUT_MS = 45_000;

/** `session.context.response`（ok 为 false 也照常返回，由调用方展示原因） */
export type ContextRefreshResult = Extract<AgentToClientEvent, { type: 'session.context.response' }>;

/** `machine.usage.response`（ok 为 false 也照常返回，由调用方展示原因） */
export type UsageRefreshResult = Extract<AgentToClientEvent, { type: 'machine.usage.response' }>;

/** `machine.agent.restart.response`（ok 为 false 也照常返回，由调用方展示原因） */
export type AgentRestartResult = Extract<AgentToClientEvent, { type: 'machine.agent.restart.response' }>;

/** `machine.claude.check.response`（ok 为 false 也照常返回，由调用方展示原因） */
export type ClaudeCheckResult = Extract<AgentToClientEvent, { type: 'machine.claude.check.response' }>;

/** `machine.claude.update.response`（ok 为 false 也照常返回，由调用方展示原因） */
export type ClaudeUpdateResult = Extract<AgentToClientEvent, { type: 'machine.claude.update.response' }>;

/** 其他引擎的更新、检查应答；ok 为 false 也照常返回 */
export type EngineUpdateResult = Extract<AgentToClientEvent, { type: 'machine.engine.update.response' }>;
export type EngineCheckResult = Extract<AgentToClientEvent, { type: 'machine.engine.check.response' }>;
export type EngineRestartResult = Extract<AgentToClientEvent, { type: 'machine.engine.restart.response' }>;
export type EngineAutoUpdateResult = Extract<AgentToClientEvent, { type: 'machine.engine.autoupdate.response' }>;

/** 重启引擎后台进程要等新进程起来、daemon 重启（agent 侧 daemon 上限 60 秒） */
export const ENGINE_RESTART_TIMEOUT_MS = 2 * 60_000;

/** 配对流程（pairing.ts）成功后交给 client 的结果 */
export interface PairingResult {
  serverUrl: string;
  agentBoxPubKey: string;
  machineId?: string | undefined;
  token: AuthToken;
}

type HistoryTool = Extract<HistoryItem, { kind: 'tool' }>;
type HistoryPage = Extract<AgentToClientEvent, { type: 'session.history.response' }>;
type UserEcho = Extract<AgentToClientEvent, { type: 'user.message' }>;
type LocalReceipts = Map<string, UserEcho | Pick<UserEntry, 'messageId' | 'uuid' | 'ts'>>;

// 仅对账预览里已有的本地输入。回显能给出 clientMsgId ↔ 转录 UUID，
// 也可能确认读取转录期间刚发出的消息，不能把无关的旧轮次追加到末尾。
function reconcilePreviewEcho(view: Timeline, echo: UserEcho): Timeline {
  return echo.clientMsgId && view.entries.some(e => e.id === echo.clientMsgId && canConfirmLocal(e))
    ? applyEvent(view, echo) : view;
}

// 断线或等待转录时仍能展示本轮已核实的本地输入。只替换还在等待的原条目，
// 不恢复已被撤回、回退或删除的内容，也不采用预览的游标。
function withLocalReceipts(view: Timeline, receipts?: LocalReceipts, identityOnly = false): Timeline {
  if (!receipts?.size) return view;
  const original = view;
  for (const [id, receipt] of receipts) {
    if (!identityOnly && 'type' in receipt) {
      view = reconcilePreviewEcho(view, receipt);
    } else {
      const index = view.entries.findIndex(e => e.id === id && canConfirmLocal(e));
      const entry = view.entries[index];
      if (entry?.kind !== 'user') continue;
      const entries = view.entries.slice();
      entries[index] = confirmLocalIdentity(entry, receipt);
      view = { ...view, entries };
    }
  }
  return view === original ? view : { ...view, lastAppliedSeq: original.lastAppliedSeq };
}

function validPage(page: HistoryPage, before?: string): boolean {
  if (before !== undefined && (!page.items.length || page.items.some(item => item.id === before))) return false;
  return !page.hasMore || (!!page.nextBefore && page.nextBefore === page.items[0]?.id);
}

/** 最新页与旧窗口首尾连续时保留已核对的翻页进度；缺口仍通过原有游标逐页核对。 */
function mergeRecent(tl: Timeline, page: HistoryPage): Timeline {
  if (!page.items.length && tl.history) return tl;
  const merged = mergeHistory(tl, page, {});
  const prior = tl.historyWindow;
  const latest = merged.historyWindow;
  if (!page.hasMore || !tl.history || !prior?.length || !latest?.length) return merged;
  const start = prior.indexOf(latest[0]!);
  if (start < 0 || !prior.slice(start).every((id, i) => id === latest[i])) return merged;
  return { ...merged, history: tl.history, historyWindow: [...prior.slice(0, start), ...latest] };
}

interface HistoryRead {
  sessionId: string;
  key: string;
  kind: 'text' | 'page' | 'detail' | 'fallback' | 'subagent' | 'summaries';
  latest?: boolean;
  previewed?: boolean;
  toolIds?: readonly string[];
}

interface PendingRequest {
  connectionBound: boolean;
  historyRead?: HistoryRead;
  machineId: string;
  resolve: (event: AgentToClientEvent) => void;
  reject: (err: Error) => void;
  timer: unknown;
}

const MACHINE_SCOPE = '';
// 限制启动时的 IndexedDB 读取和后台回放，避免长会话挤占当前会话的主线程与带宽。
const RECENT_SESSIONS = 3;
const PROBE_INTERVAL_MS = 60_000;
const SYNC_STALL_MS = 25_000;
// 同流 live 与补发在旧协议里不可区分。即使持续有新帧，也不能无限等 done。
const SYNC_HEAD_LIMIT_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * 本地「已删会话」记忆的保留期，与 agent 墓碑 TTL 一致（8 天 = 服务端 park 24h +
 * relay 留存 7d）：过了这个期限，指向它的旧帧在服务端也已不复存在。
 */
export const REMOVED_SESSION_TTL_MS = 8 * DAY_MS;

type Listener = (...args: unknown[]) => void;

export class TrineClient {
  /** 本设备 id（唯一暴露给 UI 的身份信息；私钥留在 lib 内部） */
  readonly deviceId: string;
  readonly push: PushChannel;
  readonly sideChat: SideChannel;
  readonly speech: SpeechChannel;
  /** 两把公钥（测试封帧 / 配对展示用）；私钥不暴露 */
  readonly publicKeys: { readonly sign: string; readonly box: string };
  readonly #identity: Identity;
  #peer: PeerState | null;
  #prefs: Prefs;
  readonly #machines = new Map<string, MachineState>();
  readonly #sessions = new Map<string, Record<string, SessionMeta>>();
  readonly #timelines = new Map<string, Timeline>();
  /** 只有索引的缓存，以及首个入站帧和打开会话共用的读取。 */
  readonly #cold = new Map<string, Promise<boolean> | null>();
  /** 最新转录和随后的实时帧只供显示，绝不拿它们的 seq 续传或写入缓存。 */
  readonly #previews = new Map<string, { page?: HistoryPage; view: Timeline }>();
  #replaying: string | undefined;
  readonly #capabilities = new Map<string, Capabilities>();
  /** 用户当前打开的会话（即便游标 0 无时间线也要同步） */
  readonly #openSessions = new Set<string>();
  /** 撤回乐观态的结算定时器，每个会话至多一个（评审 C-2） */
  readonly #recallTimers = new Map<string, unknown>();
  /** 没有本地条目的 input.cancelled（key = machine\nsession\nclientMsgId → reason），见 adoptAgentSentInput */
  readonly #orphanCancels = new Map<string, string>();
  readonly #pending = new Map<string, PendingRequest>();
  /** 进行中的历史拉取（timelineKey → promise），同一会话同时只一发 */
  readonly #historyInflight = new Map<string, Promise<void>>();
  /** 进行中的斜杠命令拉取（timelineKey → promise），同一会话同时只一发 */
  readonly #commandsInflight = new Map<string, Promise<void>>();
  /** 子 agent 回看的在途请求：key = timelineKey + toolUseId */
  readonly #subagentInflight = new Map<string, Promise<void>>();
  /** 单条历史工具详情的在途请求：key = timelineKey + toolUseId */
  readonly #toolDetailInflight = new Map<string, Promise<{ found: boolean }>>();
  readonly #textInflight = new Map<string, Promise<void>>();
  readonly #summaryInflight = new Map<string, Promise<void>>();
  /** 附件明文的 objectURL（blobId → url），页面生命周期内复用 */
  readonly #attachmentUrls = new Map<string, string>();
  /** 附件加载的在途请求：key = timelineKey + 条目 id + 下标 */
  readonly #attachmentInflight = new Map<string, Promise<string>>();
  /**
   * 文件预览缓存：`machine#session#请求路径` → 已下载的文件。LRU + 引用计数（见 file-cache.ts）：
   * 可见的视图占着的 URL 不会被淘汰 / 刷新释放掉
   */
  readonly #files = new FileCache<OpenedFile>({
    maxEntries: FILE_CACHE_MAX_ENTRIES,
    maxBytes: FILE_CACHE_MAX_BYTES,
    sizeOf: (f) => f.file.size,
    revoke: (url) => URL.revokeObjectURL(url),
  });
  #blobClient: BlobClient | null = null;
  #blobConfig: Promise<BlobConfig> | null = null;
  readonly #listeners = new Map<keyof ClientEvents, Set<Listener>>();
  readonly #machineWaiters: { resolve: (machineId: string) => void }[] = [];
  // 断线时只丢暂存，保留请求参数。期间新增本地消息不应把回填变成增量。
  readonly #deferredSync = new Map<string, string>();
  readonly #unfinished = new Map<string, {
    machineId: string; scope: string; sinceSeq: number; mode: SyncMode;
    cancel?: boolean; paged?: boolean; refreshed?: boolean;
    receipts?: LocalReceipts;
  }>();
  readonly #restartSync = new Set<string>();
  #hidden = false;
  #foregroundSince = 0;
  readonly #taskNotices = new Map<string, Pick<TaskNotice, 'revision' | 'outcome' | 'ts'>>();
  readonly #taskWaits = new Map<string, { revision: number; waiting: boolean }>();
  #syncTimer: unknown = null;
  #headDeadline = 0;
  #connection: Connection | null = null;
  #syncing: Record<string, SyncMode> = {};
  #lastQueued = 0;
  #connectionSnapshot: ConnectionSnapshot = { status: 'idle', attempt: 0, nextRetryAt: null, lastCloseCode: null, lastError: null };
  readonly #inbound: Inbound;
  readonly #outbox: Outbox;
  readonly #saveTimers = new Map<string, { handle: unknown; firstAt: number }>();
  /** 机器快照落盘的去抖定时器（machineId → 定时器） */
  readonly #machineSaveTimers = new Map<string, { handle: unknown; firstAt: number }>();
  /** 有待落盘变更的机器；空跑的 flush 不写盘 */
  readonly #machineDocDirty = new Set<string>();
  readonly #maxWaitMs: number;
  #peerSaveTimer: unknown = null;
  #parkedTimer: unknown = null;
  readonly #log: (line: string) => void;
  readonly #uuid: () => string;
  readonly #requestTimeoutMs: number;
  readonly #activeWindowMs: number;
  readonly #debounceMs: number;
  #started = false;

  private constructor(
    private readonly deps: ClientDeps,
    identity: Identity,
    peer: PeerState | null,
    prefs: Prefs,
  ) {
    this.#identity = identity;
    this.deviceId = identity.deviceId;
    this.publicKeys = { sign: identity.sign.publicKey, box: identity.box.publicKey };
    this.#peer = peer;
    this.#prefs = prefs;
    this.#log = deps.log ?? (() => {});
    this.#uuid = deps.uuid ?? (() => crypto.randomUUID());
    this.sideChat = new SideChannel(deps.clock, this.#uuid, (machineId, body) => {
      const key = this.#peer?.machines[machineId]?.agentBoxPubKey;
      const machine = this.#machines.get(machineId);
      if (!key || !machine?.online || !machine.liveRelay || !this.#connection?.isOpen) return false;
      const route = { machineId, deviceId: this.deviceId };
      return this.#connection.send(sealLive(route, body, key, this.#identity.box.secretKey));
    });
    this.speech = new SpeechChannel(deps.clock, this.#uuid, (machineId, body) => {
      const key = this.#peer?.machines[machineId]?.agentBoxPubKey;
      const machine = this.#machines.get(machineId);
      if (!key || !machine?.online || !machine.liveRelay || !this.#connection?.isOpen) return false;
      const route = { machineId, deviceId: this.deviceId };
      return this.#connection.send(sealLive(route, body, key, this.#identity.box.secretKey));
    });
    this.push = new PushChannel(deps.clock, this.#uuid, frame => this.#connection?.send(frame) ?? false);
    this.#requestTimeoutMs = deps.requestTimeoutMs ?? 10_000;
    this.#activeWindowMs = deps.sessionActiveWindowMs ?? 30 * DAY_MS;
    this.#debounceMs = deps.persistDebounceMs ?? 200;
    this.#maxWaitMs = deps.persistMaxWaitMs ?? 1_000;

    for (const [machineId, m] of Object.entries(peer?.machines ?? {})) {
      this.#machines.set(machineId, emptyMachine(machineId, m.name));
    }

    this.#inbound = new Inbound({
      boxSecretKey: identity.box.secretKey,
      agentKeyFor: (machineId) => this.#peer?.machines[machineId]?.agentBoxPubKey,
      cursor: {
        get: (machineId, scope) => this.#machinePeer(machineId)?.inCursors[scope] ?? 0,
        set: (machineId, scope, seq) => {
          const mp = this.#machinePeer(machineId);
          if (!mp) return;
          mp.inCursors[scope] = Math.max(mp.inCursors[scope] ?? 0, seq);
          this.#schedulePeerSave();
        },
      },
      apply: (machineId, event, delivery) => this.#apply(machineId, event, delivery),
      beforeLive: (machineId, scope) => {
        if (this.#deferredSync.has(timelineKey(machineId, scope))) {
          this.#syncSession(machineId, scope);
        }
      },
      onStaged: (machineId, event) => this.#showRecent(machineId, event),
      onSyncProgress: (progress) => this.#armSyncTimer(progress === 'frame'),
      onDropped: (info) => this.#emit('notice', { kind: 'dropped', info }),
      onCursorRegression: (machineId, scope) => this.#emit('notice', { kind: 'cursor_regression', machineId, scope }),
      log: this.#log,
    });

    this.#outbox = new Outbox({
      seq: {
        get: (machineId, scope) => this.#machinePeer(machineId)?.outSeq[scope] ?? 0,
        set: (machineId, scope, last) => {
          const mp = this.#machinePeer(machineId);
          if (!mp) return;
          mp.outSeq[scope] = last;
          this.#schedulePeerSave();
        },
      },
      agentKeyFor: (machineId) => this.#peer?.machines[machineId]?.agentBoxPubKey,
      boxSecretKey: identity.box.secretKey,
      transmit: (frame) => this.#connection?.send(frame) ?? false,
      now: () => deps.clock.now(),
      onGaveUp: (machineId, scope, detail, clientMsgIds) => {
        this.#failSending(machineId, scope, clientMsgIds, '出站序号自愈失败，请重发');
        this.#emit('notice', { kind: 'outbox_gave_up', machineId, scope, detail });
      },
      onScopeFatal: (machineId, scope, detail, clientMsgIds) => {
        this.#failSending(machineId, scope, clientMsgIds, '该会话出站计数器失效，重置后可重发');
        this.#emit('notice', { kind: 'scope_fatal', machineId, scope, detail });
      },
      onInputRejected: (machineId, sessionId, clientMsgId, reason) =>
        this.#updateTimeline(machineId, sessionId, (tl) => setLocalStatus(tl, clientMsgId, 'failed', { failReason: reason })),
      log: this.#log,
    });
  }

  static async create(deps: ClientDeps): Promise<TrineClient> {
    await sodiumReady();
    const identity = ensureIdentity(deps.kv, deps.uuid ?? (() => crypto.randomUUID()));
    const client = new TrineClient(deps, identity, loadPeer(deps.kv), loadPrefs(deps.kv));
    client.#pruneRemovedSessions();
    await client.#loadMachineDocs();
    await client.#loadTimelines();
    return client;
  }

  // -------------------------------------------------------------------------
  // 事件
  // -------------------------------------------------------------------------

  on<K extends keyof ClientEvents>(type: K, listener: ClientEvents[K]): () => void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener as Listener);
    return () => void set!.delete(listener as Listener);
  }

  #emit<K extends keyof ClientEvents>(type: K, ...args: Parameters<ClientEvents[K]>): void {
    for (const listener of this.#listeners.get(type) ?? []) {
      try {
        listener(...(args as unknown[]));
      } catch (err) {
        this.#log(`[client] 监听器出错 ${type}：${String(err)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 快照
  // -------------------------------------------------------------------------

  get peer(): PeerState | null {
    return this.#peer;
  }
  get prefs(): Prefs {
    return this.#prefs;
  }
  get connection(): ConnectionSnapshot {
    return this.#connectionSnapshot;
  }
  /** 当前同步/回填中的 scope（key 同 sync 事件） */
  get syncing(): Record<string, SyncMode> {
    return { ...this.#syncing };
  }
  get isPaired(): boolean {
    return this.#peer !== null && Object.keys(this.#peer.machines).length > 0;
  }
  machines(): MachineState[] {
    return [...this.#machines.values()];
  }
  machine(machineId: string): MachineState | undefined {
    return this.#machines.get(machineId);
  }
  sessions(machineId: string): Record<string, SessionMeta> {
    return this.#sessions.get(machineId) ?? {};
  }
  timeline(machineId: string, sessionId: string): Timeline {
    return this.#timelines.get(timelineKey(machineId, sessionId)) ?? emptyTimeline();
  }
  visibleTimeline(machineId: string, sessionId: string): Timeline {
    const key = timelineKey(machineId, sessionId);
    const preview = this.#previews.get(key);
    if (preview?.page) return preview.view;
    return withLocalReceipts(preview?.view ?? this.timeline(machineId, sessionId), this.#unfinished.get(key)?.receipts);
  }
  capabilities(machineId: string, sessionId: string): Capabilities | undefined {
    return this.#capabilities.get(timelineKey(machineId, sessionId));
  }
  /** 待发队列长度（连接不在时积压的帧数） */
  get queuedCount(): number {
    return this.#outbox.queuedCount;
  }
  isScopeFatal(machineId: string, scope: string): boolean {
    return this.#outbox.isScopeFatal(machineId, scope);
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /** 已配对则接入服务端；未配对什么也不做（等 completePairing） */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#connect();
    this.#armParkedExpiry();
  }

  /** 断连并落盘；待发队列里的 input.send 标 failed */
  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    this.#disconnect();
  }

  /** 断连 + 待发队列 failed + 落盘；**不改** #started（resetLocalState 复用，重置后再配对要能自动建连） */
  #disconnect(): void {
    this.push.close();
    this.#connection?.stop();
    this.#connection = null;
    this.#endLiveRequests();
    // 旧主标签释放锁后不能再用迟到的文档写回 peer、覆盖新主的游标和发送序号。
    for (const [key, pending] of this.#cold) if (pending) this.#cold.set(key, null);
    this.#deferredSync.clear();
    this.#unfinished.clear();
    this.#resetSyncing();
    for (const item of this.#outbox.dropQueue()) {
      if ((item.event.type === 'input.send' || item.event.type === 'longTask.input') && item.event.sessionId !== undefined) {
        this.#updateTimeline(item.machineId, item.event.sessionId, (tl) =>
          setLocalStatus(tl, (item.event as { clientMsgId: string }).clientMsgId, 'failed', { failReason: '连接断开前未能发出' }),
        );
      }
    }
    this.#emitQueue();
    this.#flushSaves();
    if (this.#parkedTimer !== null) {
      this.deps.clock.clearTimeout(this.#parkedTimer);
      this.#parkedTimer = null;
    }
    for (const handle of this.#recallTimers.values()) this.deps.clock.clearTimeout(handle);
    this.#recallTimers.clear();
  }

  setHidden(hidden: boolean): void {
    if (this.#hidden === hidden) return;
    this.#hidden = hidden;
    if (!hidden) this.#foregroundSince = this.deps.clock.now();
    if (hidden) this.#clearSyncTimer();
    else if (this.connection.status !== 'backoff' || this.connection.nextRetryAt !== null) this.wake();
  }

  wake(): void {
    this.#connection?.wake();
    this.#probe();
  }

  /** 用现有机器流的增量同步验证双向链路。离线 agent 也有 relay 的 done。 */
  #probe(): void {
    if (this.#hidden || !this.#connection?.isOpen) return;
    if (this.#inbound.syncingCount > 0) {
      if (this.#syncTimer === null) this.#armSyncTimer();
      return;
    }
    const machineId = Object.keys(this.#peer?.machines ?? {})[0];
    if (machineId === undefined) return;
    this.#requestSync(machineId, MACHINE_SCOPE, this.#machinePeer(machineId)?.inCursors[MACHINE_SCOPE] ?? 0, 'normal');
  }

  #clearSyncTimer(): void {
    if (this.#syncTimer !== null) this.deps.clock.clearTimeout(this.#syncTimer);
    this.#syncTimer = null;
  }

  #armSyncTimer(continuing = false): void {
    this.#clearSyncTimer();
    const waiting = this.#inbound.syncingCount > 0;
    if (!continuing) this.#connection?.setSyncPending(waiting);
    if (this.#hidden || !this.#connection?.isOpen) return;
    const now = this.deps.clock.now();
    if (!continuing) this.#headDeadline = now + SYNC_HEAD_LIMIT_MS;
    const remaining = Math.max(0, this.#headDeadline - now);
    this.#syncTimer = this.deps.clock.setTimeout(() => {
      this.#syncTimer = null;
      if (waiting) this.#connection?.syncFailed();
      else this.#probe();
    }, waiting ? Math.min(remaining, SYNC_STALL_MS) : PROBE_INTERVAL_MS);
  }

  #connect(): void {
    const peer = this.#peer;
    if (peer === null || !this.#started) return;
    if (this.#connection !== null) return;
    const auth = new AuthClient({
      baseUrl: httpBase(peer.serverUrl),
      deviceId: this.#identity.deviceId,
      signKeys: this.#identity.sign,
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
    });
    this.#connection = new Connection({
      serverUrl: peer.serverUrl,
      deviceId: this.#identity.deviceId,
      authenticate: (signal) => auth.authenticate({ signal }),
      token: peer.authToken ?? null,
      onToken: (token) => {
        if (this.#peer === null) return;
        if (token === null) delete this.#peer.authToken;
        else this.#peer.authToken = token;
        this.#schedulePeerSave();
      },
      createSocket: this.deps.createSocket,
      clock: this.deps.clock,
      ...(this.deps.random === undefined ? {} : { random: this.deps.random }),
      onOpen: () => {
        // Invalidate live approvals before any reconnect work or replay.
        this.#liveGeneration++;
        this.#onOpen();
      },
      onFrame: (frame) => this.#onFrame(frame),
      onClose: () => { this.push.close(); this.#endLiveRequests(); this.#resetSyncing(); },
      onStatus: (snapshot) => {
        this.#connectionSnapshot = snapshot;
        this.#emit('connection', snapshot);
      },
      log: this.#log,
    });
    this.#connection.start();
  }

  /** hello 已发出：同步栈内逐 scope 发 sync.request，再冲待发队列 */
  #liveGeneration = 0;
  get liveGeneration() { return this.#liveGeneration; }

  #onOpen(): void {
    this.#foregroundSince = this.deps.clock.now();
    this.push.onOpen?.();
    this.#resetSyncing();
    this.#syncMachines(Object.keys(this.#peer?.machines ?? {}));
    // 未完成的流可能已不在活跃窗口内。
    for (const { machineId, scope, sinceSeq, mode } of this.#unfinished.values()) {
      if (!this.#inbound.isSyncing(machineId, scope)) this.#requestSync(machineId, scope, sinceSeq, mode);
    }
    this.#outbox.flush();
    this.#emitQueue();
  }

  #endLiveRequests(): void {
    this.sideChat.close();
    this.speech.close();
    this.#cancelHistoryReads();
    for (const [id, pending] of this.#pending) {
      if (!pending.connectionBound) continue;
      this.#pending.delete(id);
      this.deps.clock.clearTimeout(pending.timer);
      pending.reject(new Error('连接已断开，请刷新并核对操作结果'));
    }
  }

  // 断链释放分页和详情；仅详情能力降级时，普通翻页及旧版回退仍有效。
  #cancelHistoryReads(machineId?: string, nativeOnly = false): void {
    for (const [id, pending] of this.#pending) {
      const read = pending.historyRead;
      if (!read || (machineId !== undefined && pending.machineId !== machineId) ||
          (nativeOnly && read.kind !== 'detail')) continue;
      this.#pending.delete(id);
      this.deps.clock.clearTimeout(pending.timer);
      this.#outbox.forgetHistoryRead(pending.machineId, read.sessionId, id);
      if (read.kind === 'page') {
        this.#historyInflight.delete(read.key);
        this.#releaseWaitingView(pending.machineId, read.sessionId);
      } else if (read.kind === 'subagent') this.#subagentInflight.delete(read.key);
      else if (read.kind === 'text') this.#textInflight.delete(read.key);
      else if (read.kind === 'summaries') this.#summaryInflight.delete(read.key);
      else this.#toolDetailInflight.delete(read.key);
      pending.reject(new Error(nativeOnly ? '历史详情能力已变化，请重试' : '连接已断开，请重试'));
    }
    this.#emitQueue();
  }

  #resetSyncing(): void {
    this.#clearSyncTimer();
    this.#restartSync.clear();
    this.#inbound.onConnectionReset();
    for (const key of this.#previews.keys()) {
      const parsed = parseTimelineKey(key)!;
      this.#previews.delete(key);
      this.#emit('timeline', parsed.machineId, parsed.sessionId, this.visibleTimeline(parsed.machineId, parsed.sessionId));
    }
    if (Object.keys(this.#syncing).length > 0) {
      this.#syncing = {};
      this.#emitSync();
    }
  }

  #syncMachines(machineIds: string[]): void {
    // relay 串行响应。所有机器的控制流和已打开的会话先排队，避免被其他机器的缓存挡住。
    for (const machineId of machineIds) {
      const mp = this.#machinePeer(machineId);
      if (mp) this.#requestSync(machineId, MACHINE_SCOPE, mp.inCursors[MACHINE_SCOPE] ?? 0, 'normal');
    }
    const background: [string, string, number][] = [];
    const activeSince = this.deps.clock.now() - this.#activeWindowMs;
    for (const machineId of machineIds) {
      const mp = this.#machinePeer(machineId);
      if (!mp) continue;
      for (const [sessionId, meta] of Object.entries(mp.sessions)) {
        if (this.#isRemoved(machineId, sessionId)) continue;
        const key = timelineKey(machineId, sessionId);
        const cursor = mp.inCursors[sessionId] ?? 0;
        if (this.#cold.has(key)) {
          if (this.#openSessions.has(key)) void this.#hydrate(key);
          continue;
        }
        if (this.#openSessions.has(key)) {
          this.#syncSession(machineId, sessionId);
        } else if (this.#timelines.get(key)?.entries.length) {
          this.#deferredSync.set(key, machineId);
          background.push([machineId, sessionId, meta.lastActivityAt]);
        } else if (meta.lastActivityAt >= activeSince && cursor > 0) {
          this.#deferredSync.set(key, machineId);
        } else {
          this.#deferredSync.delete(key);
        }
      }
    }
    background.sort((a, b) => b[2] - a[2]);
    for (const [machineId, sessionId] of background.slice(0, RECENT_SESSIONS)) {
      this.#syncSession(machineId, sessionId);
    }
  }

  #syncSession(machineId: string, sessionId: string): void {
    const key = timelineKey(machineId, sessionId);
    const cursor = this.#machinePeer(machineId)?.inCursors[sessionId] ?? 0;
    // 读盘期间也可以发送。只有本地待发送条目时，仍需从头恢复丢失的缓存。
    const backfill = cursor > 0 && !this.#timelines.get(key)?.entries.some(e => e.seq > 0 || isHistoryEntry(e));
    this.#requestSync(machineId, sessionId, backfill ? 0 : cursor, backfill ? 'backfill' : 'normal');
  }

  // 多页补发时提前取最新页。小增量等补发结束，仍有待确认的本地输入才核对一次：
  // agent 掉线期间的回显可能根本没进 relay，已有历史缓存会挡住视图的自动读取。
  #refreshRecent(machineId: string, sessionId: string): void {
    const key = timelineKey(machineId, sessionId);
    const request = this.#unfinished.get(key);
    const machine = this.machine(machineId);
    const timeline = this.#timelines.get(key);
    if (!this.#openSessions.has(key) || !timeline?.history || this.#previews.has(key) ||
        !machine?.online || !agentSupportsHistory(machine.info?.agentVersion)) return;
    if (request) {
      if (!request.paged || request.refreshed) return;
    } else if (!timeline.entries.some(e => e.kind === 'user' && e.local &&
        (e.status === 'sending' || e.status === 'queued'))) return;
    void this.loadHistory(machineId, sessionId, {
      limit: HISTORY_INITIAL_LIMIT, omitToolDetails: agentSupportsHistoryDetails(machine.info),
    }).catch(() => {}); // 已有缓存，读取失败不改状态、不重发输入。
  }

  #syncKey(machineId: string, scope: string): string {
    return scope === MACHINE_SCOPE ? machineId : timelineKey(machineId, scope);
  }

  #emitSync(): void {
    this.#emit('sync', { ...this.#syncing });
  }

  #emitQueue(): void {
    const count = this.#outbox.queuedCount;
    if (count === this.#lastQueued) return;
    this.#lastQueued = count;
    this.#emit('queue', count);
  }

  #requestSync(machineId: string, scope: string, sinceSeq: number, mode: SyncMode): void {
    if (!this.#connection?.isOpen) return;
    const key = this.#syncKey(machineId, scope);
    if (this.#inbound.isSyncing(machineId, scope)) return;
    this.#deferredSync.delete(key);
    const previous = this.#unfinished.get(key);
    if (previous) {
      ({ sinceSeq, mode } = previous);
      previous.refreshed = false;
    } else this.#unfinished.set(key, { machineId, scope, sinceSeq, mode });
    this.#inbound.beginSync(machineId, scope, mode, mode === 'backfill' ? sinceSeq : 0);
    if (this.#inbound.syncingCount === 1) this.#armSyncTimer();
    this.#syncing[key] = mode;
    this.#emitSync();
    const sent = this.#connection.send({
      type: 'sync.request', paged: true,
      machineId,
      ...(scope === MACHINE_SCOPE ? {} : { sessionId: scope }),
      sinceSeq,
    });
    if (!sent) this.#connection.syncFailed();
  }

  // -------------------------------------------------------------------------
  // 入站
  // -------------------------------------------------------------------------

  // 最新页为空、失败或机器离线时，立即展示已提交的内容，继续接收 relay 的补发。
  #releaseWaitingView(machineId: string, sessionId: string): void {
    const key = timelineKey(machineId, sessionId);
    const preview = this.#previews.get(key);
    if (!preview || preview.page) return;
    this.#previews.delete(key);
    this.#emit('timeline', machineId, sessionId, this.visibleTimeline(machineId, sessionId));
  }

  // 补发时仍可先读最新一页。只接受本次定向请求的响应，历史里旧的响应、
  // 已提交的帧以及别的会话都不能改变预览。真正的提交仍走 #apply。
  #showRecent(machineId: string, event: AgentToClientEvent): void {
    const { sessionId } = event;
    if (!sessionId) return;
    const key = timelineKey(machineId, sessionId);
    if (this.#restartSync.has(key) || this.#isRemoved(machineId, sessionId)) return;
    const preview = this.#previews.get(key);
    const request = this.#unfinished.get(key);
    if (request && event.type === 'user.message' && event.clientMsgId) {
      const local = this.#localEntry(machineId, sessionId, event.clientMsgId);
      if (local && canConfirmLocal(local)) {
        (request.receipts ??= new Map()).set(event.clientMsgId, event);
        if (!preview?.page) {
          this.#emit('timeline', machineId, sessionId, this.visibleTimeline(machineId, sessionId));
          return;
        }
      }
    }
    if (preview?.page && event.seq <= preview.view.lastAppliedSeq) {
      if (event.type === 'user.message') {
        const next = reconcilePreviewEcho(preview.view, event);
        if (next !== preview.view) {
          preview.view = next;
          this.#emit('timeline', machineId, sessionId, next);
        }
      }
      return;
    }
    // 排队条目上的撤回、编辑也读正式时间线。仅同步本地状态，不跳过旧帧；
    // 撤回成功的草稿恢复和拒收重试仍由按序处理的回执负责。
    if (event.type === 'input.queued' && this.#localEntry(machineId, sessionId, event.clientMsgId)?.status === 'sending') {
      this.#updateTimeline(machineId, sessionId, tl => setLocalStatus(tl, event.clientMsgId, 'queued'));
    }
    if (preview?.page) {
      if (event.type === 'input.rejected') return;
      if (event.type === 'input.cancelled' && event.reason !== 'recalled') {
        this.#updateTimeline(machineId, sessionId, tl => setLocalStatus(tl, event.clientMsgId, 'cancelled', {
          failReason: event.reason === 'stopped' ? '已停止，未发送' : '会话关闭，未发送',
        }));
      }
      preview.view = applyEvent(preview.view, event);
      // 展开的是尚未提交的最新页。只把本次请求的工具补到预览，正式合并等 #apply 按序兑现请求。
      if ((event.type === 'session.history.response' || event.type === 'session.history.detail.response') && !event.error) {
        const pending = this.#pending.get(event.reqId);
        const read = pending?.historyRead;
        if (pending?.machineId === machineId && read?.sessionId === sessionId && read.toolIds) {
          if (event.type === 'session.history.response' && read.kind === 'summaries') {
            const ids = new Set(read.toolIds);
            preview.view = mergeToolSummaries(preview.view, event.items.filter(item => ids.has(item.id)));
          } else if (event.type === 'session.history.detail.response' && read.kind === 'detail' &&
              event.found && read.toolIds[0] === event.toolUseId) {
            preview.view = mergeToolDetail(preview.view, event.toolUseId, event);
          }
        }
      }
      this.#emit('timeline', machineId, sessionId, preview.view);
      return;
    }
    if (event.type !== 'session.history.response') return;
    const pending = this.#pending.get(event.reqId);
    const read = pending?.historyRead;
    if (!pending || pending.machineId !== machineId || !read?.latest || read.key !== key) return;
    if (event.error || !event.items.length || !validPage(event)) {
      this.#releaseWaitingView(machineId, sessionId);
      return;
    }
    // 主时间线这时可能只回放到几天前，不能把那一段当成最新页的尾部。
    const current = this.timeline(machineId, sessionId);
    const entries = current.entries.filter(e =>
      (e.kind === 'user' && e.local && request?.receipts?.has(e.id)) ||
      isPendingEntry(e, true) || (e.kind === 'permission' && e.state === 'pending'));
    let view = mergeHistory({
      ...emptyTimeline(), lastAppliedSeq: event.seq, entries,
      state: this.#sessions.get(machineId)?.[sessionId]?.state ?? current.state,
      ...(current.bgTasks && { bgTasks: current.bgTasks }),
    }, event);
    if (request && entries.length) {
      // 转录本身也可凭同一个用户消息 ID 确认。只记本地条目，不保留未提交的其他历史。
      for (const e of view.entries) {
        if (e.kind === 'user' && e.local && e.status === 'confirmed' && e.seq === 0 && !request.receipts?.has(e.id)) {
          (request.receipts ??= new Map()).set(e.id, { messageId: e.messageId, uuid: e.uuid, ts: e.ts });
        }
      }
      view = withLocalReceipts(view, request.receipts);
    }
    this.#previews.set(key, { page: event, view });
    read.previewed = true;
    this.#pending.delete(event.reqId);
    this.deps.clock.clearTimeout(pending.timer);
    pending.resolve(event);
    this.#emit('timeline', machineId, sessionId, view);
  }

  // 每页只通知和安排保存一次。业务事件、回执及游标仍逐帧按原顺序处理。
  #commitPage(frame: Extract<TransportFrame, { type: 'sync.done' }>, receipts?: LocalReceipts): boolean {
    const { machineId, sessionId } = frame;
    const key = this.#syncKey(machineId, sessionId ?? MACHINE_SCOPE);
    const before = this.#timelines.get(key);
    const visible = this.#previews.get(key)?.view ?? before;
    this.#replaying = key;
    try {
      if (frame.more) return this.#inbound.onPage(frame);
      this.#inbound.onSyncDone(frame);
      // 断线前核实的输入可能没有对应的补发帧（例如旧 reqId 已失效）。只保留本地确认。
      if (sessionId && receipts?.size) {
        this.#updateTimeline(machineId, sessionId, tl => withLocalReceipts(tl, receipts, true));
      }
      return true;
    } finally {
      this.#replaying = undefined;
      const current = this.#timelines.get(key);
      if (sessionId && current) {
        if (current !== before) this.#scheduleTimelineSave(key);
        // 转录页后可能已显示了更新的回显、运行状态和流式回复，等补发追上它们再切回。
        const preview = this.#previews.get(key);
        if (!frame.more || (preview?.page && current.lastAppliedSeq >= preview.view.lastAppliedSeq)) {
          this.#previews.delete(key);
        }
        const next = this.#previews.get(key)?.view ?? current;
        if (next !== visible) this.#emit('timeline', machineId, sessionId, this.visibleTimeline(machineId, sessionId));
      }
    }
  }

  #onFrame(frame: TransportFrame): void {
    if ((frame.type === 'relay' || frame.type === 'park.expired') && frame.sessionId) {
      const key = timelineKey(frame.machineId, frame.sessionId);
      if (this.#cold.has(key)) {
        const generation = this.#liveGeneration;
        void this.#hydrate(key).then(valid => {
          // 等本地文档时先到的帧仍经过完整的解密、绑定检查和按序补发。
          if (valid && this.#connection?.isOpen && this.#liveGeneration === generation) this.#onFrame(frame);
        });
        return;
      }
    }
    switch (frame.type) {
      case 'live': {
        const key = this.#peer?.machines[frame.machineId]?.agentBoxPubKey;
        if (!key || frame.deviceId !== this.deviceId) return;
        const body = openLive(frame, key, this.#identity.box.secretKey);
        const side = SideReplySchema.safeParse(body);
        if (side.success) {
          this.sideChat.receive(frame.machineId, side.data);
          return;
        }
        const speech = SpeechReplySchema.safeParse(body);
        if (speech.success) this.speech.receive(frame.machineId, speech.data);
        return;
      }
      case 'push.state':
        this.push.receive(frame);
        return;
      case 'push.probe':
        if (!this.#hidden) this.#connection?.send({ type: 'push.visible', requestId: frame.requestId });
        return;
      case 'relay':
        this.#inbound.onRelay(frame);
        return;
      case 'relay.reject':
        this.#outbox.onReject(frame);
        this.#emitQueue();
        return;
      case 'sync.done': {
        const scope = frame.sessionId ?? MACHINE_SCOPE;
        const key = this.#syncKey(frame.machineId, scope);
        if (this.#restartSync.delete(key)) {
          // 重置游标时上一轮仍在途。等旧 done 划清边界，旧暂存不能推进新游标。
          this.#inbound.discardSync(frame.machineId, scope);
          this.#requestSync(frame.machineId, scope, 0, 'normal');
          return;
        }
        const request = this.#unfinished.get(key);
        if (frame.more && request) {
          if (request.cancel && request.mode === 'backfill' && !this.#openSessions.has(key) &&
              this.#inbound.canPause(frame.machineId, scope)) {
            this.#inbound.discardSync(frame.machineId, scope);
            this.#deferredSync.set(key, frame.machineId);
            delete this.#syncing[key];
            this.#emitSync();
            if (!this.#inbound.syncingCount) this.#sweepParked();
            return;
          } else {
            if (frame.upTo <= request.sinceSeq || !this.#commitPage(frame)) {
              this.#connection?.syncFailed();
              return;
            }
            if (!this.#unfinished.has(key)) return;
            request.sinceSeq = frame.upTo;
            request.paged = true;
            if (scope) this.#refreshRecent(frame.machineId, scope);
            if (frame.upTo >= (this.#machinePeer(frame.machineId)?.inCursors[scope] ?? 0)) {
              request.mode = 'normal';
              this.#syncing[key] = 'normal';
            }
            if (!this.#connection?.send({
              type: 'sync.request', machineId: frame.machineId, paged: true,
              ...(scope ? { sessionId: scope } : {}), sinceSeq: frame.upTo,
            })) this.#connection?.syncFailed();
            return;
          }
        }
        this.#unfinished.delete(key);
        this.#commitPage(frame, request?.receipts);
        if (scope && request && !request.refreshed) this.#refreshRecent(frame.machineId, scope);
        if (key in this.#syncing) {
          delete this.#syncing[key];
          this.#emitSync();
        }
        if (this.#inbound.syncingCount === 0) this.#sweepParked();
        return;
      }
      case 'machine.status': {
        // 旧 QR 无 machineId 的回落：配对期任何在线机器都是候选，此时 #machines 为空，
        // waiter 结算必须在「未配对机器」守卫**之前**（评审阶段 1 B2）
        if (frame.online && this.#machineWaiters.length > 0) {
          for (const w of this.#machineWaiters.splice(0)) w.resolve(frame.machineId);
        }
        if (!this.#machines.has(frame.machineId)) return; // 未配对的机器（服务端对全部 agent 推）
        this.#updateMachine(frame.machineId, (m) => applyMachineStatus(m, frame));
        if (!frame.online) {
          this.sideChat.close(frame.machineId);
          this.speech.close(frame.machineId);
          this.#cancelHistoryReads(frame.machineId);
        }
        return;
      }
      case 'parked.count':
        if (!this.#machines.has(frame.machineId)) return;
        this.#updateMachine(frame.machineId, (m) => applyParkedCount(m, frame.parkedCount));
        if (frame.parkedCount === 0) this.#sweepParked();
        return;
      case 'input.parked': {
        const clientMsgId = this.#outbox.clientMsgIdForSeq(frame.machineId, frame.sessionId, frame.seq);
        if (clientMsgId === undefined) return;
        this.#updateTimeline(frame.machineId, frame.sessionId, (tl) =>
          setLocalStatus(tl, clientMsgId, 'parked', { parkedSeq: frame.seq, expiresAt: frame.expiresAt }),
        );
        this.#armParkedExpiry();
        return;
      }
      case 'park.expired':
        this.#updateTimeline(frame.machineId, frame.sessionId, (tl) => expireParkedBySeq(tl, frame.seq));
        return;
      case 'pair.confirm':
      case 'pair.abort':
        // 服务端把 agent 发的 pair.* 广播给全部 client：与本连接无关，静默忽略
        return;
      default:
        this.#log(`[client] 忽略未处理的 transport 帧 ${frame.type}`);
    }
  }

  // 等待人工决定只有机器级更新和会话里的审批卡。列表与补发只作为基线，
  // 避免第一次进度更新把早已存在的等待当作新请求。
  #observeTaskWait(machineId: string, task: LongTaskSummary, ts: number, live: boolean): void {
    const { id: taskId, sessionId, revision, reason } = task;
    const key = timelineKey(machineId, taskId);
    const previous = this.#taskWaits.get(key);
    if (previous && revision <= previous.revision) return;
    const waiting = task.status === 'waiting';
    this.#taskWaits.delete(key);
    this.#taskWaits.set(key, { revision, waiting });
    if (this.#taskWaits.size > 512) this.#taskWaits.delete(this.#taskWaits.keys().next().value!);
    if (!waiting || previous?.waiting || !live || this.#isRemoved(machineId, sessionId)) return;
    // 正打开的会话已显示审批卡。静默登记该版本，切换会话或重发也不再弹。
    this.#notifyTask(machineId, { taskId, sessionId, revision, ts, outcome: 'blocked', reason },
      this.#openSessions.has(timelineKey(machineId, sessionId)));
  }

  #notifyTask(machineId: string,
    event: Pick<TaskNotice, 'taskId' | 'sessionId' | 'revision' | 'ts' | 'outcome' | 'reason'>,
    silent = false): void {
    const { taskId, sessionId, ts, revision, outcome, reason } = event;
    const key = timelineKey(machineId, taskId);
    const previous = this.#taskNotices.get(key);
    // 同一状态可能因 Agent 重发而带上新 seq。旧回执没有 revision，短时按结果去重。
    if (previous && (revision !== undefined && previous.revision !== undefined
      ? revision <= previous.revision
      : ts < previous.ts || (outcome === previous.outcome && ts - previous.ts < 120_000))) return;
    this.#taskNotices.delete(key);
    this.#taskNotices.set(key, { revision, outcome, ts });
    if (this.#taskNotices.size > 512) this.#taskNotices.delete(this.#taskNotices.keys().next().value!);
    // 重连时积压的状态只补进记录。同步中也可能混入刚到的实时帧，不能整批忽略。
    if (silent || this.#hidden || Math.abs(this.deps.clock.now() - ts) >= 120_000 ||
        (this.#syncing[timelineKey(machineId, sessionId)] && ts < this.#foregroundSince)) return;
    this.#emit('notice', { kind: 'long_task', machineId, taskId, sessionId, revision, outcome, reason });
  }

  /** Inbound 校验通过、游标已推进后的落点 */
  #apply(machineId: string, event: AgentToClientEvent, delivery: Delivery): void {
    // 读历史还要匹配会话。墓碑拒绝通过机器级响应返回目标会话。
    if ('reqId' in event && event.reqId !== undefined) {
      const pending = this.#pending.get(event.reqId);
      const target = event.type === 'session.mutate.response' ? event.targetSessionId : event.sessionId;
      if (pending?.machineId === machineId && (!pending.historyRead || pending.historyRead.sessionId === target)) {
        this.#pending.delete(event.reqId);
        this.deps.clock.clearTimeout(pending.timer);
        // 业务拒绝（含墓碑命中的 deleted）一律 reject：调用方不必各自认这帧
        if (event.type === 'session.mutate.response' && !event.ok) {
          const error = event.error ?? { code: 'io' as const, message: 'agent 拒绝了请求（未给原因）' };
          pending.reject(new SessionMutateError(error.code, error.message, event.targetSessionId));
        } else {
          pending.resolve(event);
        }
      }
    }

    if (event.sessionId !== undefined && this.#isRemoved(machineId, event.sessionId)) {
      // 已永久删除的会话（评审 CM1）：sync 回放 / 迟到的会话级帧一律丢弃，不重建
      // 时间线、不写回 peer.sessions。游标已由 Inbound 推进，免得反复补发
    } else if (event.sessionId !== undefined) {
      const sessionId = event.sessionId;
      this.#touchSession(machineId, sessionId, event.ts);
      // 为编辑而撤回的：条目随这帧删除，删之前取文本放回输入框
      const restore =
        event.type === 'input.cancelled' && event.reason === 'recalled' ? this.#editableText(machineId, sessionId, event.clientMsgId, true) : undefined;
      if (event.type === 'input.cancelled' && !this.timeline(machineId, sessionId).entries.some((e) => e.kind === 'user' && e.local && e.id === event.clientMsgId)) {
        // 没有本地条目的取消回执：可能是扩展代发、动作结果还没到的那条（见 adoptAgentSentInput）
        this.#orphanCancels.set(`${machineId}\n${sessionId}\n${event.clientMsgId}`, event.reason);
        if (this.#orphanCancels.size > 100) this.#orphanCancels.delete(this.#orphanCancels.keys().next().value!);
      }
      const key = timelineKey(machineId, sessionId);
      const preview = this.#previews.get(key);
      const page = preview?.page;
      if (page === event) {
        this.#updateTimeline(machineId, sessionId, tl => mergeRecent(applyEvent(tl, event), page));
      } else {
        this.#updateTimeline(machineId, sessionId, (tl) => applyEvent(tl, event));
        // 预览沿用了本地发送条目和待审批卡。旧页提交回执后同步结果，重试和草稿恢复仍只走正式时间线。
        if (preview) {
          const receipt = (event.type === 'input.queued' || event.type === 'input.cancelled' || event.type === 'input.rejected') &&
            preview.view.entries.some(e => e.id === event.clientMsgId && canConfirmLocal(e));
          const resolved = (event.type === 'permission.resolved' || event.type === 'permission.invalidated') &&
            preview.view.entries.some(e => e.kind === 'permission' && e.id === event.requestId && e.state === 'pending');
          if (receipt || resolved) preview.view = applyEvent(preview.view, event);
        }
      }
      if (restore !== undefined) this.#emit('restoreDraft', machineId, sessionId, restore);
      if (event.type === 'longTask.notice' && delivery !== 'replay') this.#notifyTask(machineId, event);
      if (event.type === 'run.state') {
        // 机器流可能已经给出较新的会话快照。旧状态仍按序进入时间线，但不倒退列表和预览的状态。
        const meta = this.#sessions.get(machineId)?.[sessionId];
        if (delivery === 'live' || !meta || event.ts >= meta.lastActivityAt) {
          this.#updateSessions(machineId, (s) => applySessionsEvent(s, event));
        }
      }
      if (event.type === 'session.capabilities') {
        const key = timelineKey(machineId, sessionId);
        // init 只给命令名：按 name 把 session.commands.response 带来的描述并回去
        const known = this.#capabilities.get(key)?.slashCommands ?? [];
        const caps: Capabilities = {
          slashCommands: mergeCommandDescriptions(event.slashCommands, known),
          models: event.models,
          mcpServers: event.mcpServers,
        };
        this.#capabilities.set(key, caps);
        this.#emit('capabilities', machineId, sessionId, caps);
        // models 不并入 knownModels：init 上报的是别名解析后的具体 ID，并进去
        // 预置列表又会长回具体版本（别名的意义就没了）。会话设置里单独显示。
      }
    } else {
      switch (event.type) {
        case 'session.list.response': {
          // 已删会话不许回来（agent 墓碑本已过滤，这里是本地的第二道）
          const listed = event.sessions.filter((s) => !this.#isRemoved(machineId, s.sessionId));
          const filtered = listed.length === event.sessions.length ? event : { ...event, sessions: listed };
          for (const s of filtered.sessions) this.#touchSession(machineId, s.sessionId, s.lastActivityAt);
          this.#updateSessions(machineId, (s) => applySessionsEvent(s, filtered));
          break;
        }
        case 'session.created':
        case 'session.create.response':
        case 'session.updated':
          if (this.#isRemoved(machineId, event.session.sessionId)) break;
          this.#touchSession(machineId, event.session.sessionId, event.session.lastActivityAt);
          this.#updateSessions(machineId, (s) => applySessionsEvent(s, event));
          break;
        case 'machine.info':
        case 'machine.stats':
        case 'cwd.list.response':
        case 'cwd.updated':
          this.#updateMachine(machineId, (m) => applyMachineEvent(m, event));
          if (event.type === 'machine.info') {
            if (!agentSupportsHistoryDetails(event.info)) this.#cancelHistoryReads(machineId, true);
            const mp = this.#machinePeer(machineId);
            if (mp && mp.name !== event.info.name) {
              mp.name = event.info.name;
              this.#schedulePeerSave();
            }
          }
          break;
        case 'error.fatal': {
          this.#updateMachine(machineId, (m) => applyMachineEvent(m, event));
          const error = this.#machines.get(machineId)?.lastError;
          if (error) this.#emit('notice', { kind: 'machine_error', machineId, error });
          break;
        }
        case 'session.removed':
          this.#removeSession(machineId, event.targetSessionId);
          break;
        case 'session.mutate.response':
          // 墓碑命中视同 removed（评审 B4）；其他应答只给 request() 关联
          if (isDeletedResponse(event)) this.#removeSession(machineId, event.targetSessionId);
          break;
        default:
          // session.status.response / mcp.status.response 等：request() 已关联；无挂起请求则是补发迟到，忽略
          break;
      }
    }
    this.#emit('event', machineId, event);
    // 先把摘要同步到 store，提醒按相同的任务版本展示原因及操作。
    if (event.type === 'longTask.updated') {
      this.#observeTaskWait(machineId, event.task, event.ts, delivery === 'live');
    } else if (event.type === 'longTask.response' && event.result.ok) {
      if (event.result.task) this.#observeTaskWait(machineId, event.result.task, event.ts, false);
      for (const task of event.result.tasks ?? []) this.#observeTaskWait(machineId, task, event.ts, false);
    }
  }

  // -------------------------------------------------------------------------
  // 出站 API
  // -------------------------------------------------------------------------

  /**
   * 发一条用户消息：立即以 sending 入时间线，返回 clientMsgId。附件须已上传
   * （`uploadAttachment`），这里只带引用。
   */
  sendInput(machineId: string, sessionId: string, text: string, attachments: AttachmentRef[] = [], task?: UserEntry['task']): string {
    const clientMsgId = this.#uuid();
    this.#sendInputWith(machineId, sessionId, clientMsgId, text, attachments, task && { id: task.id, revision: task.revision });
    return clientMsgId;
  }

  /** 重发一条 failed 的本地消息（沿用 clientMsgId，agent 按它去重） */
  retryInput(machineId: string, sessionId: string, clientMsgId: string): boolean {
    const entry = this.#pendingInput(machineId, sessionId, clientMsgId);
    if (!entry || entry.status !== 'failed') return false;
    this.#sendInputWith(machineId, sessionId, clientMsgId, entry.text, attachmentRefs(entry), entry.task);
    return true;
  }

  #sendInputWith(
    machineId: string,
    sessionId: string,
    clientMsgId: string,
    text: string,
    attachments: AttachmentRef[],
    task?: UserEntry['task'],
  ): void {
    // 已删除的会话：不入时间线、不发（agent 墓碑只会忽略它，条目会永远停在「发送中」）
    if (!this.openSession(machineId, sessionId)) return;
    this.#updateTimeline(machineId, sessionId, (tl) =>
      addLocalUserEntry(tl, { clientMsgId, text, ts: this.deps.clock.now(), attachments, task }),
    );
    const body: OutboundBody = {
      ...(task ? { type: 'longTask.input' as const, task } : { type: 'input.send' as const }),
      sessionId,
      clientMsgId,
      text,
      ...(attachments.length === 0 ? {} : { attachments }),
    };
    if (!this.#safeSend(machineId, body)) {
      // fatal scope：不发，条目立即 failed（可在重置计数器后重发）
      this.#updateTimeline(machineId, sessionId, (tl) =>
        setLocalStatus(tl, clientMsgId, 'failed', { failReason: '该会话出站计数器失效，重置后可重发' }),
      );
    }
  }

  /** outbox.send 的安全封装：fatal scope 不发帧、发 notice、返回 false；其他错误照抛 */
  #safeSend(machineId: string, body: OutboundBody): boolean {
    try {
      this.#outbox.send(machineId, body);
      this.#emitQueue();
      return true;
    } catch (err) {
      if (err instanceof OutboxScopeFatalError) {
        this.#emit('notice', { kind: 'scope_fatal', machineId, scope: err.scope, detail: err.message });
        return false;
      }
      throw err;
    }
  }

  #failSending(machineId: string, scope: string, clientMsgIds: string[], reason: string): void {
    if (scope === MACHINE_SCOPE || clientMsgIds.length === 0) return;
    this.#updateTimeline(machineId, scope, (tl) => failSendingEntries(tl, clientMsgIds, reason));
  }

  /** 本设备的一条本地条目 */
  #localEntry(machineId: string, sessionId: string, clientMsgId: string): UserEntry | undefined {
    return this.timeline(machineId, sessionId).entries.find(
      (e): e is UserEntry => e.kind === 'user' && e.local && e.id === clientMsgId,
    );
  }

  /** 旧按钮的操作也必须服从已收到的执行确认，不能等正式时间线追上再禁用。 */
  #pendingInput(machineId: string, sessionId: string, clientMsgId: string): UserEntry | undefined {
    if (this.#unfinished.get(timelineKey(machineId, sessionId))?.receipts?.has(clientMsgId)) return undefined;
    return this.#localEntry(machineId, sessionId, clientMsgId);
  }

  /** 可以放回输入框的文本（带附件的放不回去：草稿附件要原始文件）；`onlyIfMarked` = 只认为编辑而撤回的 */
  #editableText(machineId: string, sessionId: string, clientMsgId: string, onlyIfMarked = false): string | undefined {
    const entry = this.#localEntry(machineId, sessionId, clientMsgId);
    if (entry === undefined || (onlyIfMarked && entry.recallForEdit !== true)) return undefined;
    if (entry.attachments !== undefined && entry.attachments.length > 0) return undefined;
    return entry.text;
  }

  /**
   * 撤回排队在服务端的消息（park.recall）。服务端对它没有回执，所以直接删掉本地条目；
   * 万一撤回与上线投递撞上、消息其实送到了，随后的回显会以普通消息出现在时间线里。
   * 也因为没有回执，不提供「撤回并编辑」：撞上时旧消息照样执行，再发就是两条。
   */
  recallParked(machineId: string, sessionId: string, clientMsgId: string): boolean {
    const entry = this.#pendingInput(machineId, sessionId, clientMsgId);
    if (!entry || entry.status !== 'parked' || entry.parkedSeq === undefined) return false;
    const sent = this.#connection?.send({ type: 'park.recall', machineId, sessionId, seq: entry.parkedSeq }) ?? false;
    if (sent) this.#updateTimeline(machineId, sessionId, (tl) => removeLocalEntry(tl, clientMsgId));
    return sent;
  }

  /**
   * 撤回 agent 端排队中的消息（`input.recall`）。
   *
   * 条目先进「撤回中…」：成功的回执是 `input.cancelled(recalled)`（条目删除，`edit` 的
   * 把文本放回输入框）；来不及的信号是这条的 `user.message` 回显（升 confirmed、
   * 移进时间线）。都等不到就在 RECALL_PENDING_MS 后恢复按钮。
   */
  recallQueued(machineId: string, sessionId: string, clientMsgId: string, options: { edit?: boolean } = {}): void {
    if (this.#pendingInput(machineId, sessionId, clientMsgId)?.status !== 'queued') return;
    if (!this.#safeSend(machineId, { type: 'input.recall', sessionId, clientMsgId })) return;
    this.#updateTimeline(machineId, sessionId, (tl) =>
      markRecalling(tl, clientMsgId, this.deps.clock.now(), options.edit === true),
    );
    this.#armRecallSettle(machineId, sessionId);
  }

  /**
   * 没送进对话的消息（cancelled / expired / failed）：放回输入框（`edit`）或直接丢弃，
   * 两种都删掉本地条目。排队中 / 离线暂存的要先撤回，走 recallQueued / recallParked。
   */
  discardPending(machineId: string, sessionId: string, clientMsgId: string, options: { edit?: boolean } = {}): boolean {
    const entry = this.#pendingInput(machineId, sessionId, clientMsgId);
    if (!entry || (entry.status !== 'cancelled' && entry.status !== 'expired' && entry.status !== 'failed')) return false;
    const text = options.edit === true ? this.#editableText(machineId, sessionId, clientMsgId) : undefined;
    this.#updateTimeline(machineId, sessionId, (tl) => removeLocalEntry(tl, clientMsgId));
    if (text !== undefined) this.#emit('restoreDraft', machineId, sessionId, text);
    return true;
  }

  /**
   * 重发没送进对话的消息。failed 沿用 clientMsgId（agent 没收下过，去重表里没有它）；
   * cancelled / expired 换新 clientMsgId（agent 的去重表可能还记着旧的），旧条目删掉。
   */
  resendPending(machineId: string, sessionId: string, clientMsgId: string): boolean {
    const entry = this.#pendingInput(machineId, sessionId, clientMsgId);
    if (!entry) return false;
    if (entry.status === 'failed') return this.retryInput(machineId, sessionId, clientMsgId);
    if (entry.status !== 'cancelled' && entry.status !== 'expired') return false;
    this.#updateTimeline(machineId, sessionId, (tl) => removeLocalEntry(tl, clientMsgId));
    this.sendInput(machineId, sessionId, entry.text, attachmentRefs(entry), entry.task);
    return true;
  }

  /**
   * 「撤回中…」的超时（见 RECALL_PENDING_MS）：成功 / 失败都有入站事件，只有「等不到」
   * 没有，得靠定时器把按钮恢复。放在 client 而不是视图里：它是条目状态的真实迁移
   * （要落盘、要让别的视图也看到），不该依赖「恰好有人在看这个会话」。
   */
  #armRecallSettle(machineId: string, sessionId: string): void {
    const key = timelineKey(machineId, sessionId);
    if (this.#recallTimers.has(key)) return; // 同一会话共用一个，到点统一结算
    const handle = this.deps.clock.setTimeout(() => {
      this.#recallTimers.delete(key);
      this.#updateTimeline(machineId, sessionId, (tl) =>
        clearStaleRecalls(tl, this.deps.clock.now() - RECALL_PENDING_MS),
      );
      // 还有没到点的撤回（这次结算期间又点了一次）就再排一轮
      const rest = this.#timelines.get(key)?.entries.some((e) => e.kind === 'user' && e.recallingAt !== undefined);
      if (rest === true) this.#armRecallSettle(machineId, sessionId);
    }, RECALL_PENDING_MS);
    this.#recallTimers.set(key, handle);
  }

  respondPermission(
    machineId: string,
    sessionId: string,
    requestId: string,
    verdict: 'allow' | 'deny',
    options: {
      updatedInput?: unknown;
      remember?: { scope: 'session'; pattern: string };
      /** 拒绝附言（agent ≥ 0.6.0 生效；旧 agent 会 strip 掉，不拒帧） */
      message?: string;
      /** 批准同时切权限模式（同上） */
      setMode?: PermissionMode;
      optionId?: string;
    } = {},
  ): void {
    this.#safeSend(machineId, {
      type: 'permission.respond',
      sessionId,
      requestId,
      verdict,
      ...(options.updatedInput === undefined ? {} : { updatedInput: options.updatedInput }),
      ...(options.remember === undefined ? {} : { remember: options.remember }),
      ...(options.message === undefined ? {} : { message: options.message }),
      ...(options.setMode === undefined ? {} : { setMode: options.setMode }),
      ...(options.optionId === undefined ? {} : { optionId: options.optionId }),
    });
  }

  stopRun(machineId: string, sessionId: string): void {
    this.#safeSend(machineId, { type: 'run.stop', sessionId });
  }

  /**
   * 停止一个后台任务（`bgtask.stop`，agent ≥ 0.7.0）。应答复用机器级
   * session.mutate.response：agent 拒绝（not_found / io）时按 reqId 关联的
   * pending 已 reject 成 SessionMutateError，这里只认成功应答的形状。
   */
  async stopBgTask(machineId: string, sessionId: string, taskId: string): Promise<void> {
    // 与 #mutate 同款写法：显式标注的窄类型让 request 的泛型推断落在这一种帧上
    const body: { type: 'bgtask.stop'; sessionId: string; taskId: string } = { type: 'bgtask.stop', sessionId, taskId };
    const res = await this.request(machineId, body);
    if (res.type !== 'session.mutate.response') throw new Error(`意外的应答 ${res.type}`);
  }

  /**
   * 回退预览（`session.rewind.preview`，agent ≥ 0.9.0；版本门控由调用方做）。
   * 不改任何东西；`ok:false`（busy / not_found / io）抛 RewindError。
   * 响应是定向帧，只有本设备收得到。
   */
  async previewRewind(machineId: string, sessionId: string, targetMessageId: string): Promise<RewindPreviewResult> {
    const body: { type: 'session.rewind.preview'; sessionId: string; targetMessageId: string } = {
      type: 'session.rewind.preview',
      sessionId,
      targetMessageId,
    };
    const res = await this.request(machineId, body, { timeoutMs: Math.max(this.#requestTimeoutMs, REWIND_TIMEOUT_MS) });
    if (res.type !== 'session.rewind.preview.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok) throw rewindError(res.error);
    return res;
  }

  /**
   * 执行回退（`session.rewind`）。成功时 agent 已先广播 `session.rewound`，各设备的
   * 时间线由它截断；这里只返回结果（还原的文件、原消息文本供预填）。
   */
  async rewind(machineId: string, sessionId: string, targetMessageId: string, mode: RewindMode): Promise<RewindResult> {
    const body: { type: 'session.rewind'; sessionId: string; targetMessageId: string; mode: RewindMode } = {
      type: 'session.rewind',
      sessionId,
      targetMessageId,
      mode,
    };
    const res = await this.request(machineId, body, { timeoutMs: Math.max(this.#requestTimeoutMs, REWIND_TIMEOUT_MS) });
    if (res.type !== 'session.rewind.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok) throw rewindError(res.error);
    return res;
  }

  // -------------------------------------------------------------------------
  // 附件（relay blob，见 attachment-transfer.ts）
  // -------------------------------------------------------------------------

  /** relay 的 blob 配置（单个上限 / 保留时长）；失败不缓存，下次重试 */
  blobConfig(): Promise<BlobConfig> {
    if (this.#blobConfig === null) {
      const task = this.#blobs().config();
      this.#blobConfig = task;
      task.catch(() => {
        if (this.#blobConfig === task) this.#blobConfig = null;
      });
    }
    return this.#blobConfig;
  }

  /**
   * （按需压缩后）加密并上传一个文件，返回引用（之后随 sendInput 发出）。
   * `compressAboveBytes` > 0 时，超过它的图片先在浏览器里缩小重编码。
   */
  async uploadAttachment(
    original: File,
    options: { onProgress?: (fraction: number) => void; signal?: AbortSignal; compressAboveBytes?: number } = {},
  ): Promise<AttachmentRef> {
    const peer = this.#peer;
    if (peer === null) throw new Error('尚未配对');
    const file = await maybeCompressImage(original, options.compressAboveBytes ?? 0);
    const { key, body } = await encryptFile(file);
    const upload = this.deps.uploadBlob ?? xhrUpload;
    const url = `${httpBase(peer.serverUrl)}/blobs`;
    const attempt = async (refresh: boolean) =>
      upload({
        url,
        token: await this.#blobToken(refresh),
        body,
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    let res = await attempt(false);
    if (res.status === 401) res = await attempt(true);
    const payload = (res.body ?? {}) as { blobId?: unknown; error?: unknown; maxBytes?: unknown };
    if (res.status !== 200 || typeof payload.blobId !== 'string') {
      throw new Error(uploadErrorText(res.status, payload));
    }
    const mime = file.type === '' ? 'application/octet-stream' : file.type;
    const ref: AttachmentRef = {
      name: (file.name === '' ? 'file' : file.name).slice(0, ATTACHMENT_NAME_MAX),
      mime,
      size: file.size,
      kind: attachmentKind(mime),
      blobId: payload.blobId,
      key,
    };
    // 本机已有明文：直接缓存预览，自己发的图片点开不用再下载
    const preview = createObjectUrl(file);
    if (preview !== undefined) this.#attachmentUrls.set(ref.blobId, preview);
    return ref;
  }

  /** 已在本机的附件明文 URL（刚上传的 / 加载过的）；没有返回 undefined */
  attachmentUrl(blobId: string | undefined): string | undefined {
    return blobId === undefined ? undefined : this.#attachmentUrls.get(blobId);
  }

  /**
   * 取某条用户消息第 index 个附件的明文 URL：有引用就从 relay 下载解密；引用过期
   * （404）或根本没有（历史里 CLI 粘贴的图片）就请 agent 重新上传，新引用写回条目。
   */
  openAttachment(machineId: string, sessionId: string, entryId: string, index: number): Promise<string> {
    const entry = this.visibleTimeline(machineId, sessionId).entries.find(
      (e): e is UserEntry => e.kind === 'user' && e.id === entryId,
    );
    const att = entry?.attachments?.[index];
    if (entry === undefined || att === undefined) return Promise.reject(new Error('找不到这个附件'));
    const cached = this.attachmentUrl(att.blobId);
    if (cached !== undefined) return Promise.resolve(cached);
    const key = `${timelineKey(machineId, sessionId)}#${entryId}#${index}`;
    const inflight = this.#attachmentInflight.get(key);
    if (inflight !== undefined) return inflight;
    const task = (async () => {
      if (att.blobId !== undefined && att.key !== undefined) {
        try {
          return await this.#downloadAttachment({ ...att, blobId: att.blobId, key: att.key });
        } catch (err) {
          if (!(err instanceof BlobClientError && err.status === 404)) throw err;
        }
      }
      const uuid = entry.uuid;
      if (uuid === undefined) throw new Error('这条消息还没被 agent 确认，暂时无法加载附件');
      const body: { type: 'attachment.fetch.request'; sessionId: string; messageId: string; index: number } = {
        type: 'attachment.fetch.request',
        sessionId,
        messageId: uuid,
        index,
      };
      const res = await this.request(machineId, body, { timeoutMs: Math.max(this.#requestTimeoutMs, 60_000) });
      if (res.type !== 'attachment.fetch.response') throw new Error(`意外的应答 ${res.type}`);
      if (!res.ok || res.attachment === undefined) throw new Error(res.error?.message ?? '附件拉取失败');
      const fresh = res.attachment;
      this.#updateTimeline(machineId, sessionId, (tl) => setUserAttachment(tl, entryId, index, fresh));
      return this.#downloadAttachment(fresh);
    })().finally(() => {
      this.#attachmentInflight.delete(key);
    });
    this.#attachmentInflight.set(key, task);
    return task;
  }

  async #downloadAttachment(ref: AttachmentRef): Promise<string> {
    const parts: Uint8Array[] = [];
    await this.#blobs().downloadDecrypted(ref.blobId, ref.key, (chunk) => {
      parts.push(chunk);
    }, { maxBytes: ref.size });
    const blob = new Blob(parts as BlobPart[], { type: ref.mime === '' ? 'application/octet-stream' : ref.mime });
    const url = createObjectUrl(blob);
    if (url === undefined) throw new Error('当前环境无法显示附件');
    this.#attachmentUrls.set(ref.blobId, url);
    return url;
  }

  /**
   * 列目录（fs.list，agent ≥ 0.20.0，machine.info.files 存在才支持）。`path` 省略 = 会话 cwd。
   * agent 拒绝（不在范围内 / 不存在…）抛 `FsRequestError`。
   */
  async listFiles(machineId: string, sessionId: string, path?: string): Promise<FsListing> {
    const res = await this.request<Extract<OutboundBody, { type: 'fs.list.request' }>>(machineId, {
      type: 'fs.list.request',
      sessionId,
      ...(path === undefined ? {} : { path }),
    });
    if (res.type !== 'fs.list.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok || res.path === undefined || res.root === undefined || res.entries === undefined) {
      throw new FsRequestError(res.error?.code ?? 'io', res.error?.message ?? '读取目录失败', res.error?.reason);
    }
    return { path: res.path, root: res.root, entries: res.entries, truncated: res.truncated === true };
  }

  /**
   * 打开文件预览（fs.read）：agent 读文件、加密上传 blob，这里下载解密。同一路径默认用缓存，
   * `refresh` 时重新向 agent 要（旧的对象 URL 释放）。
   */
  openFile(machineId: string, sessionId: string, path: string, options: { refresh?: boolean } = {}): Promise<OpenedFile> {
    // 不需要占用（测试 / 一次性读取）：拿到即释放租约，URL 由缓存照常管理
    return this.openFileLease(machineId, sessionId, path, options).then(({ value, release }) => {
      release();
      return value;
    });
  }

  /**
   * 打开文件并占住它的对象 URL（租约在结果交给调用方之前就已取得，见 file-cache.ts）：
   * 显示它的视图在取消加载、卸载、换内容时调 `release`。占用期间 LRU 不淘汰它，
   * 刷新替换后也等最后一个使用者释放才 revoke。
   */
  openFileLease(machineId: string, sessionId: string, path: string, options: { refresh?: boolean } = {}): Promise<FileLease<OpenedFile>> {
    const key = `${machineId}#${sessionId}#${path}`;
    return this.#files.load(key, () => this.#downloadFile(machineId, sessionId, path), options);
  }

  async #downloadFile(machineId: string, sessionId: string, path: string): Promise<OpenedFile> {
    const res = await this.request<Extract<OutboundBody, { type: 'fs.read.request' }>>(
      machineId,
      { type: 'fs.read.request', sessionId, path },
      { timeoutMs: Math.max(this.#requestTimeoutMs, 60_000) },
    );
    if (res.type !== 'fs.read.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok || res.file === undefined) {
      throw new FsRequestError(res.error?.code ?? 'io', res.error?.message ?? '读取文件失败', res.error?.reason);
    }
    const file = res.file;
    const parts: Uint8Array[] = [];
    await this.#blobs().downloadDecrypted(file.blobId, file.key, (chunk) => {
      parts.push(chunk);
    }, { maxBytes: file.size });
    const blob = new Blob(parts as BlobPart[], { type: file.mime === '' ? 'application/octet-stream' : file.mime });
    const url = createObjectUrl(blob);
    if (url === undefined) throw new Error('当前环境无法显示文件');
    return { file, blob, url };
  }

  #blobs(): BlobClient {
    const peer = this.#peer;
    if (peer === null) throw new Error('尚未配对');
    this.#blobClient ??= new BlobClient({
      baseUrl: httpBase(peer.serverUrl),
      getToken: (refresh) => this.#blobToken(refresh),
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
    });
    return this.#blobClient;
  }

  /** blob 端点用的 token：沿用 WS 那张（未过期时），否则重新挑战-应答并存回 peer */
  async #blobToken(refresh: boolean): Promise<string> {
    const peer = this.#peer;
    if (peer === null) throw new Error('尚未配对');
    const current = peer.authToken;
    if (!refresh && current !== undefined && current.expiresAt - 60_000 > this.deps.clock.now()) return current.token;
    const auth = new AuthClient({
      baseUrl: httpBase(peer.serverUrl),
      deviceId: this.#identity.deviceId,
      signKeys: this.#identity.sign,
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
    });
    const token = await auth.authenticate({ signal: AbortSignal.timeout(15_000) });
    if (this.#peer === peer) {
      peer.authToken = token;
      this.#schedulePeerSave();
    }
    return token.token;
  }

  /** 任意 c2a 事件（不等应答）；返回是否发出（fatal scope 为 false） */
  send(machineId: string, body: OutboundBody): boolean {
    return this.#safeSend(machineId, body);
  }

  /**
   * 请求-应答：按机器和 reqId 关联。目标机器已知离线 → 立即失败不发帧。
   * body 里没给 reqId 会自动生成。
   */
  request<T extends Extract<OutboundBody, { reqId: string }>>(
    machineId: string,
    body: Omit<T, 'reqId'> & { reqId?: string },
    options: { timeoutMs?: number; historyRead?: PendingRequest['historyRead'] } = {},
  ): Promise<AgentToClientEvent> {
    const machine = this.#machines.get(machineId);
    if (machine === undefined) return Promise.reject(new Error(`机器 ${machineId} 未配对`));
    if (machine.online === false) return Promise.reject(new Error(`机器 ${machine.name} 离线，请求未发送`));
    const connectionBound = body.type === 'longTask.request';
    const { historyRead } = options;
    if ((connectionBound || historyRead) && !this.#connection?.isOpen) return Promise.reject(new Error('连接已断开'));
    const reqId = body.reqId ?? this.#uuid();
    if (this.#pending.has(reqId)) return Promise.reject(new Error('请求 ID 正在使用'));
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs;
    const connection = this.#connection;
    return new Promise<AgentToClientEvent>((resolve, reject) => {
      const timer = this.deps.clock.setTimeout(() => {
        this.#pending.delete(reqId);
        // Connection-bound requests are never queued (see Outbox.send).
        const queued = !connectionBound && this.#outbox.cancelQueued(machineId, (e) => 'reqId' in e && e.reqId === reqId);
        if (queued) this.#emitQueue();
        else if (connection === this.#connection) this.#probe();
        reject(new RequestTimeoutError((body as { type: string }).type, timeoutMs));
      }, timeoutMs);
      this.#pending.set(reqId, { machineId, connectionBound, resolve, reject, timer, ...(historyRead && { historyRead }) });
      try {
        this.#outbox.send(machineId, { ...body, reqId } as OutboundBody);
        this.#emitQueue();
      } catch (err) {
        this.#pending.delete(reqId);
        this.deps.clock.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 长时任务只能在线提交。断线后先重新读取记录，不能重新发出操作。 */
  async longTask(machineId: string, command: LongTaskCommand): Promise<Extract<LongTaskResult, { ok: true }>> {
    const machine = this.machine(machineId);
    if (!machine?.info?.longTasks) throw new Error('这台机器尚不支持长时任务，请检查 Agent 和 Codex 版本。');
    if (machine.online !== true || !this.#connection?.isOpen) throw new Error('连接已断开，操作未发送。');
    const res = await this.request<Extract<OutboundBody, { type: 'longTask.request' }>>(
      machineId, { type: 'longTask.request', command }, { timeoutMs: 45_000 },
    );
    if (res.type !== 'longTask.response') throw new Error('未收到长时任务回执，请刷新后核对。');
    if (!res.result.ok) throw new Error(res.result.error);
    if (command.action === 'inspect') {
      if (res.result.native === undefined) throw new Error('此 Agent 未返回原生目标，无法确认是否可以接管。');
    } else if (command.action === 'list' ? !res.result.tasks : res.result.task?.id !== command.id) {
      throw new Error('长时任务回执不完整，请刷新后核对。');
    }
    return res.result;
  }

  async replacePrompts(machineId: string, revision: string, items: string[]): Promise<void> {
    const machine = this.machine(machineId);
    if (!machine?.info?.promptLibrary || machine.online !== true || !this.#connection?.isOpen) {
      throw new Error('请连接支持片段同步的 agent 后保存');
    }
    const library = { revision, items };
    if (!PromptLibrarySchema.safeParse(library).success) throw new Error('共享片段最多 256 条，合计不超过 32 KiB（含 JSON 格式）');
    const reqId = this.#uuid();
    try {
      const res = await this.request<Extract<OutboundBody, { type: 'prompt.replace' }>>(machineId, { type: 'prompt.replace', reqId, library });
      if (res.type !== 'prompt.replace.response' || res.status === 'failed') throw new Error('保存共享片段失败');
      if (res.status === 'conflict') throw new Error('片段已在其他设备更新，请核对后重试');
    } finally {
      if (this.#outbox.cancelQueued(machineId, e => e.type === 'prompt.replace' && e.reqId === reqId)) this.#emitQueue();
    }
  }

  async replaceSpeechProfile(machineId: string, profile: SpeechProfile): Promise<void> {
    const machine = this.machine(machineId);
    if (!machine?.info?.speech?.profile || machine.online !== true || !this.#connection?.isOpen) {
      throw new Error('请连接支持语音词典同步的 agent 后保存');
    }
    if (!SpeechProfileSchema.safeParse(profile).success) {
      throw new Error('语音词典超出上限（专有词与替换规则各最多 200 条，总大小不超过 32 KiB）');
    }
    const reqId = this.#uuid();
    try {
      const res = await this.request<Extract<OutboundBody, { type: 'speech.profile.replace' }>>(machineId, {
        type: 'speech.profile.replace',
        reqId,
        profile,
      });
      if (res.type !== 'speech.profile.replace.response' || res.status === 'failed') {
        throw new Error('保存语音词典配置失败');
      }
      if (res.status === 'conflict') throw new Error('语音词典已在其他设备更新，请核对后重试');
    } finally {
      if (this.#outbox.cancelQueued(machineId, e => e.type === 'speech.profile.replace' && e.reqId === reqId)) {
        this.#emitQueue();
      }
    }
  }

  async listSessions(machineId: string): Promise<SessionMeta[]> {
    // 列表要按置顶工作区排（cwd.updated.pinned），而 cwd 快照平时只在打开新建会话 / 聊天页时拉：
    // 顺带拉一次，失败不影响列表
    void this.request(machineId, { type: 'cwd.list.request' }).catch(() => undefined);
    const res = await this.request(machineId, { type: 'session.list.request' });
    return res.type === 'session.list.response' ? res.sessions : [];
  }

  async createSession(
    machineId: string,
    args: {
      cwd: string;
      model: string;
      permissionMode: SessionMeta['permissionMode'];
      engine?: string;
      engineMode?: string;
      effort?: string;
    },
  ): Promise<SessionMeta> {
    const res = await this.request(machineId, { type: 'session.create', ...args });
    if (res.type !== 'session.create.response') throw new Error(`意外的应答 ${res.type}`);
    this.openSession(machineId, res.session.sessionId);
    return res.session;
  }

  /**
   * 会话元数据命令（session-list-v2 §2）：rename / archive / pin / delete。
   *
   * 走 `request()`，应答是机器级 `session.mutate.response`（按 reqId 关联）。
   * 业务拒绝抛 `SessionMutateError`（message 是 agent 的原话）；超时抛
   * `RequestTimeoutError`，message 换成 `MUTATE_TIMEOUT_HINT`——旧 agent 不认识
   * 这些帧、只会静默丢弃，超时是它唯一的表现。
   *
   * 成功时列表的变化**不在这里改**：agent 在应答之前已在同一条机器级流上广播
   * `session.updated` / `session.removed`（流内有序），到这里时已经落地。
   * delete 例外地再清一次本地缓存（幂等），防广播那帧因故没到。
   */
  async renameSession(machineId: string, sessionId: string, title: string): Promise<void> {
    await this.#mutate(machineId, { type: 'session.rename', sessionId, title });
  }

  async archiveSession(machineId: string, sessionId: string, archived: boolean): Promise<void> {
    await this.#mutate(machineId, { type: 'session.archive', sessionId, archived });
  }

  async pinSession(machineId: string, sessionId: string, pinned: boolean): Promise<void> {
    await this.#mutate(machineId, { type: 'session.pin', sessionId, pinned });
  }

  /**
   * 置顶 / 取消置顶工作区（sidebar-pin）。fire-and-forget（同 cwd.add）：agent 广播的
   * `cwd.updated` 带来新的 pinned。机器离线时发不出去返回 false。
   */
  pinWorkspace(machineId: string, cwd: string, pinned: boolean): boolean {
    return this.send(machineId, { type: 'cwd.pin', path: cwd, pinned });
  }

  /**
   * 调整置顶工作区的顺序（pin-order，只对 `machine.info.cwd.pinOrder` 为真的 agent 调）：把 cwd 移到
   * before 之前（null = 末尾）。先乐观改本地 pinOrder，以 agent 的应答 / `cwd.updated` 广播为准；
   * 失败（被拒、超时）时若本地仍是这次的乐观值就回滚，再重拉一次 cwd 快照，然后抛出
   * （被拒是 `CwdPinMoveError`）。cwd / before 按目录身份认（core normalizeCwdPath / movePinOrder，与 agent 同一规则）。
   *
   * - **不进离线队列**：与 relay 的连接不在（或机器离线）就直接拒绝，不做乐观更新——排队的移动在重连后
   *   补发，可能覆盖用户之后在别的设备上调好的顺序。万一帧仍落进了待发队列，超时时撤掉它。
   * - **每台机器同时只有一个在途移动**（`MachineState.pinMoving`）：快照永远是已确认的状态，失败回滚
   *   不会恢复到上一个已失败的乐观值。在途时再调直接拒绝，界面据 pinMoving 禁用入口。
   */
  async movePinnedWorkspace(
    machineId: string,
    cwd: string,
    before: string | null,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    const machine = this.#machines.get(machineId);
    if (this.#connection?.isOpen !== true) throw new Error('与中继的连接已断开，暂不能调整顺序');
    if (machine?.online !== true) throw new Error('机器离线，暂不能调整顺序');
    if (machine.pinMoving === true) throw new Error('上一次调整还没完成');
    const snap = machine.cwd;
    let optimistic: string[] | undefined;
    if (snap?.pinned !== undefined) {
      const next = movePinOrder(normalizePinOrder(snap.pinOrder, snap.pinned), cwd, before);
      if (Array.isArray(next)) optimistic = next;
    }
    this.#updateMachine(machineId, (m) => ({
      ...m,
      pinMoving: true,
      ...(optimistic === undefined || m.cwd === null ? {} : { cwd: { ...m.cwd, pinOrder: optimistic } }),
    }));
    const reqId = this.#uuid();
    try {
      const res = await this.request<Extract<OutboundBody, { type: 'cwd.pin.move' }>>(machineId, {
        type: 'cwd.pin.move',
        reqId,
        path: cwd,
        before,
      }, options);
      if (res.type !== 'cwd.pin.move.response') throw new Error(`意外的应答 ${res.type}`);
      if (!res.ok) throw new CwdPinMoveError(res.error?.code ?? 'failed', res.error?.message ?? '调整顺序失败');
    } catch (err) {
      // 还在待发队列里（断线后入队）的就撤掉：失败已经报给用户，重连后不能再补发
      if (this.#outbox.cancelQueued(machineId, (e) => e.type === 'cwd.pin.move' && e.reqId === reqId)) this.#emitQueue();
      this.#updateMachine(machineId, (m) => {
        const { pinMoving: _done, ...rest } = m;
        if (optimistic === undefined || rest.cwd === null || rest.cwd.pinOrder !== optimistic) return rest;
        const { pinOrder: _drop, ...cwdRest } = rest.cwd;
        return { ...rest, cwd: snap?.pinOrder === undefined ? cwdRest : { ...cwdRest, pinOrder: snap.pinOrder } };
      });
      if (this.#connection?.isOpen === true) void this.request(machineId, { type: 'cwd.list.request' }).catch(() => undefined);
      throw err;
    }
    this.#updateMachine(machineId, (m) => {
      const { pinMoving: _done, ...rest } = m;
      return rest;
    });
  }

  async deleteSession(machineId: string, sessionId: string): Promise<void> {
    await this.#mutate(machineId, { type: 'session.delete', sessionId });
    this.#removeSession(machineId, sessionId);
  }

  async #mutate(
    machineId: string,
    body:
      | { type: 'session.rename'; sessionId: string; title: string }
      | { type: 'session.archive'; sessionId: string; archived: boolean }
      | { type: 'session.pin'; sessionId: string; pinned: boolean }
      | { type: 'session.delete'; sessionId: string },
  ): Promise<void> {
    let res: AgentToClientEvent;
    try {
      res = await this.request(machineId, body);
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'session.mutate.response') throw new Error(`意外的应答 ${res.type}`);
  }

  /**
   * 会话已被永久删除：清掉本地关于它的一切（评审 B4 的 web 清单）——
   * sessions 条目、时间线（内存 + 文档 + 挂着的落盘/撤回定时器）、
   * `peer.sessions[sid]`、`inCursors[sid]`、capabilities、openSessions、
   * 同步中标记、outbox 里该 scope 的待发帧与重发缓冲。本地 parked 条目活在
   * 时间线里，随时间线一起走（parked 过期定时器随后重排）。
   *
   * 幂等：广播与本设备的删除应答都会走到这里，只有第一次真清到东西时才发
   * `sessionRemoved`（视图据此跳回列表）。`outSeq[sid]` 刻意保留，理由见
   * `Outbox.dropScope`。
   */
  #removeSession(machineId: string, sessionId: string): void {
    if (sessionId === MACHINE_SCOPE) return;
    const key = timelineKey(machineId, sessionId);
    let changed = false;

    const sessions = this.#sessions.get(machineId);
    if (sessions !== undefined && sessionId in sessions) {
      changed = true;
      const { [sessionId]: _gone, ...rest } = sessions;
      this.#sessions.set(machineId, rest);
      this.#scheduleMachineDocSave(machineId);
      this.#emit('sessions', machineId, rest);
    }

    const mp = this.#machinePeer(machineId);
    if (mp !== undefined) {
      // 记住「已删」（评审 CM1）：之后的回放帧 / 深链 / 同步都据此拦下
      const firstTime = mp.removedSessions?.[sessionId] === undefined;
      if (firstTime) mp.removedSessions = { ...mp.removedSessions, [sessionId]: this.deps.clock.now() };
      if (sessionId in mp.sessions || sessionId in mp.inCursors) {
        changed = true;
        delete mp.sessions[sessionId];
        delete mp.inCursors[sessionId];
        // 删键必须 force：persistPeer 默认与存储现值按键取 max，会把游标合回来
        this.#savePeerNow(true);
      } else if (firstTime) {
        this.#savePeerNow();
      }
    }

    const saveTimer = this.#saveTimers.get(key);
    if (saveTimer !== undefined) {
      this.deps.clock.clearTimeout(saveTimer.handle);
      this.#saveTimers.delete(key);
    }
    const recallTimer = this.#recallTimers.get(key);
    if (recallTimer !== undefined) {
      this.deps.clock.clearTimeout(recallTimer);
      this.#recallTimers.delete(key);
    }
    this.#previews.delete(key);
    this.#cold.delete(key);
    if (this.#timelines.delete(key)) changed = true;
    void deleteTimeline(this.deps.docs, key).catch((err: unknown) =>
      this.#log(`[client] 删除时间线文档失败 ${key}：${String(err)}`),
    );

    if (this.#capabilities.delete(key)) changed = true;
    if (this.#openSessions.delete(key)) changed = true;
    this.#deferredSync.delete(key);
    this.#unfinished.delete(key);
    this.#restartSync.delete(key);
    this.#inbound.discardSync(machineId, sessionId);
    if (key in this.#syncing) {
      delete this.#syncing[key];
      this.#emitSync();
    }
    if (this.#outbox.dropScope(machineId, sessionId).length > 0) changed = true;
    this.#emitQueue();
    this.#armParkedExpiry();

    if (changed) this.#emit('sessionRemoved', machineId, sessionId);
  }

  /**
   * 用户打开某会话：记入 peer.sessions，若游标 0 且无时间线则立刻同步
   * （否则永远看不到该会话的历史）。
   *
   * 已永久删除的会话（浏览器后退 / 书签深链回来）返回 false、什么都不做——
   * 否则会把它加回 peer.sessions 并从 relay 留存里 backfill 出整份时间线（评审 CM1）。
   * 视图据此提示并跳回列表。
   */
  openSession(machineId: string, sessionId: string): boolean {
    if (this.#isRemoved(machineId, sessionId)) return false;
    const key = timelineKey(machineId, sessionId);
    const wasOpen = this.#openSessions.has(key);
    this.#openSessions.add(key);
    const mp = this.#machinePeer(machineId);
    if (!mp) return true;
    if (mp.sessions[sessionId] === undefined) {
      mp.sessions[sessionId] = { lastActivityAt: this.deps.clock.now() };
      this.#schedulePeerSave();
    }
    if (this.#cold.has(key)) {
      void this.#hydrate(key);
      return true;
    }
    if (!this.#timelines.has(key)) {
      this.#timelines.set(key, emptyTimeline());
      this.#emit('timeline', machineId, sessionId, emptyTimeline());
    }
    if (!wasOpen && this.#connection?.isOpen && !this.#inbound.isSyncing(machineId, sessionId)) {
      if (this.#deferredSync.has(key) || !this.#timelines.get(key)?.entries.length) this.#syncSession(machineId, sessionId);
    }
    if (!wasOpen) this.#refreshRecent(machineId, sessionId);
    return true;
  }

  #isRemoved(machineId: string, sessionId: string): boolean {
    const at = this.#machinePeer(machineId)?.removedSessions?.[sessionId];
    return at !== undefined && this.deps.clock.now() - at < REMOVED_SESSION_TTL_MS;
  }

  /**
   * 启动时清过期的「已删」记忆。连同它残留的入站游标一起清（回放帧被丢弃时
   * Inbound 仍会推进游标，把 inCursors[sid] 写回来）——过期后服务端也没有它的帧了。
   */
  #pruneRemovedSessions(): void {
    if (this.#peer === null) return;
    const now = this.deps.clock.now();
    let changed = false;
    for (const mp of Object.values(this.#peer.machines)) {
      if (mp.removedSessions === undefined) continue;
      for (const [sid, at] of Object.entries(mp.removedSessions)) {
        if (now - at < REMOVED_SESSION_TTL_MS) continue;
        delete mp.removedSessions[sid];
        if (mp.sessions[sid] === undefined) delete mp.inCursors[sid];
        changed = true;
      }
      if (Object.keys(mp.removedSessions).length === 0) delete mp.removedSessions;
    }
    // 删了游标键：必须 force，否则 persistPeer 按键取 max 合回来
    if (changed) this.#savePeerNow(true);
  }

  /**
   * 向 agent 拉一页本机转录历史并并进时间线（按标识去重、按游标前插）。
   *
   * - 默认拉最新一页（打开会话时由视图调一次，见 shouldAutoLoadHistory）；
   * - `older: true` 按时间线里记的游标翻更早一页，没有更多时直接返回；
   * - 同一会话进行中的拉取复用同一个 promise（自动触发与按钮连点都不会重复发）。
   *
   * 读取转录可能比普通请求耗时。补发中到达的最新页会先显示，按序到达时才正式合并。
   */
  loadHistory(
    machineId: string,
    sessionId: string,
    options: { older?: boolean; limit?: number; omitToolDetails?: boolean } = {},
  ): Promise<void> {
    const key = timelineKey(machineId, sessionId);
    if (this.#cold.has(key)) {
      return this.#hydrate(key).then(valid => {
        if (valid && (options.older || !this.#timelines.get(key)?.history)) {
          return this.loadHistory(machineId, sessionId, options);
        }
      });
    }
    const inflight = this.#historyInflight.get(key);
    if (inflight !== undefined) return inflight;
    const { entries, history } = this.timeline(machineId, sessionId);
    if (options.older === true && history?.hasMore !== true) return Promise.resolve();
    const cursor = options.older === true ? history?.cursor : undefined;
    const before = cursor && entries.some(e => transcriptIds(e).includes(cursor)) ? cursor : undefined;
    const request = this.#unfinished.get(key);
    if (request && !options.older) {
      request.refreshed = true;
      // 先保留当前内容，避免把补发的第一批旧消息短暂当成最新一页。
      if (!this.#previews.has(key)) this.#previews.set(key, { view: this.timeline(machineId, sessionId) });
    }
    const read: HistoryRead = { sessionId, key, kind: 'page', latest: !options.older };
    const task = this.request(
      machineId,
      {
        type: 'session.history.request',
        sessionId,
        ...(before === undefined ? {} : { before }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(this.machine(machineId)?.info?.historyTextChunks && { textChunks: true }),
        ...(options.omitToolDetails === true ? { omitToolDetails: true } : {}),
        ...(options.omitToolDetails && this.machine(machineId)?.info?.historyToolSummaries && { omitToolSummaries: true }),
      },
      { timeoutMs: Math.max(this.#requestTimeoutMs, 30_000), historyRead: read },
    )
      .then((res) => {
        if (res.type !== 'session.history.response') throw new Error(`意外的应答 ${res.type}`);
        // agent ≥ 0.29.1 读取出错时回空页带 error：不合并（否则会当成「已读完、没有更早的」），按失败处理可重试
        if (res.error !== undefined) throw new Error(res.error.message);
        if (this.#isRemoved(machineId, sessionId)) return;
        // An unknown cursor also returns an empty "final" page on older agents.
        if (read.previewed) return; // 由按序回放到此响应的 #apply 负责最终校对
        if (res.sessionId !== sessionId || !validPage(res, before))
          throw new Error('历史分页游标无效，请刷新历史后重试');
        this.#updateTimeline(machineId, sessionId, (tl) =>
          options.older ? mergeHistory(tl, res, { before }) : mergeRecent(tl, res));
      })
      .finally(() => {
        if (this.#historyInflight.get(key) !== task) return;
        this.#historyInflight.delete(key);
        this.#releaseWaitingView(machineId, sessionId);
      });
    this.#historyInflight.set(key, task);
    return task;
  }

  /** 展开时只取缺少的工具卡头。大组按协议上限拆批，与正在进行的历史翻页互不影响。 */
  loadToolSummaries(machineId: string, sessionId: string, ids: readonly string[]): Promise<void> {
    const wanted = new Set(ids);
    const missing = this.visibleTimeline(machineId, sessionId).entries.filter(
      e => e.kind === 'tool' && e.summaryOmitted && wanted.has(e.id),
    ).map(e => e.id);
    if (!missing.length) return Promise.resolve();
    const key = JSON.stringify([machineId, sessionId, missing]);
    const inflight = this.#summaryInflight.get(key);
    if (inflight) return inflight;
    const task = this.#fetchToolSummaries(machineId, sessionId, missing, key).then(items => {
      if (this.#isRemoved(machineId, sessionId)) return;
      this.#updateTimeline(machineId, sessionId, tl => mergeToolSummaries(tl, items));
      if (this.timeline(machineId, sessionId).entries.some(e => e.kind === 'tool' && e.summaryOmitted && wanted.has(e.id)))
        throw new Error('部分工具记录未找到，请刷新历史或重试');
    }).finally(() => {
      if (this.#summaryInflight.get(key) === task) this.#summaryInflight.delete(key);
    });
    this.#summaryInflight.set(key, task);
    return task;
  }

  loadHistoryText(machineId: string, sessionId: string, entry: UserEntry | AssistantEntry): Promise<void> {
    const { id, kind, historyText } = entry;
    if (!historyText && !legacyHistoryText(entry)) return Promise.resolve();
    const offset = historyText ? entry.text.length : 0;
    if (offset === historyText?.total) return Promise.resolve();
    const textRange = { id, kind, offset, ...historyText };
    const key = JSON.stringify([machineId, sessionId, textRange]);
    const running = this.#textInflight.get(key);
    if (running) return running;
    const body = { type: 'session.history.request', sessionId, textRange } as const;
    const task = this.request(machineId, body, {
      timeoutMs: Math.max(this.#requestTimeoutMs, 30_000), historyRead: { sessionId, key, kind: 'text' },
    }).then(res => {
      if (res.type !== 'session.history.response' || res.sessionId !== sessionId) throw new Error('正文应答不匹配');
      if (res.error) throw new Error(res.error.message);
      const chunk = res.textChunk;
      if (!chunk || chunk.id !== id || chunk.kind !== kind || chunk.offset !== offset ||
          !chunk.text || offset + chunk.text.length > chunk.total ||
          (historyText && (chunk.version !== historyText.version || chunk.total !== historyText.total)))
        throw new Error('正文应答不匹配');
      if (!this.#isRemoved(machineId, sessionId))
        this.#updateTimeline(machineId, sessionId, tl => appendHistoryText(tl, chunk));
    }).finally(() => {
      if (this.#textInflight.get(key) === task) this.#textInflight.delete(key);
    });
    this.#textInflight.set(key, task);
    return task;
  }

  async #fetchToolSummaries(machineId: string, sessionId: string, ids: string[], key: string): Promise<HistoryTool[]> {
    if (!this.machine(machineId)?.info?.historyToolSummaries)
      return this.#legacyTools(machineId, sessionId, ids, key, 'summaries');
    const items: HistoryTool[] = [];
    const pending = new Set(ids);
    while (pending.size && !this.#isRemoved(machineId, sessionId)) {
      const toolSummaryIds = [...pending].slice(0, TOOL_SUMMARY_BATCH_MAX);
      const body = { type: 'session.history.request', sessionId, toolSummaryIds, omitToolDetails: true } as const;
      const res = await this.request(machineId, body, {
        timeoutMs: Math.max(this.#requestTimeoutMs, 30_000), historyRead: { sessionId, key, kind: 'summaries', toolIds: toolSummaryIds },
      });
      if (res.type !== 'session.history.response' || res.sessionId !== sessionId) throw new Error('工具摘要应答不匹配');
      if (res.error) throw new Error(res.error.message);
      const batch = new Set(toolSummaryIds);
      for (const row of res.items) {
        if (row.kind !== 'tool' || row.summaryOmitted || !batch.delete(row.id)) throw new Error('工具摘要应答不匹配');
        items.push(row);
        pending.delete(row.id);
      }
      // 字节封顶只返回了部分卡头时，下一批再取余下的 id。确实不存在的记录留给手动重试。
      if (!res.hasMore || !res.items.length) for (const id of batch) pending.delete(id);
    }
    return items;
  }

  /**
   * 按需拉取某条紧凑历史工具调用的完整详情（`argDetail` / `outputPreview`）。
   * 仅在能力明确时发详情请求，降级后用普通历史补齐；同一工具并发复用同一 promise。
   * 读取出错（`res.error`）抛错且不清除 `detailsOmitted`，卡片可重试；`found: false` 则清掉省略标记。
   */
  loadToolDetail(machineId: string, sessionId: string, toolUseId: string): Promise<{ found: boolean }> {
    const key = `${timelineKey(machineId, sessionId)}#${toolUseId}`;
    const inflight = this.#toolDetailInflight.get(key);
    if (inflight !== undefined) return inflight;
    const task = this.#fetchToolDetail(machineId, sessionId, toolUseId, key)
      .then((res) => {
        if (this.#isRemoved(machineId, sessionId)) return { found: false };
        this.#updateTimeline(machineId, sessionId, (tl) =>
          mergeToolDetail(tl, toolUseId, { argDetail: res.argDetail, outputPreview: res.outputPreview }),
        );
        return { found: res.found };
      })
      .finally(() => {
        if (this.#toolDetailInflight.get(key) === task) this.#toolDetailInflight.delete(key);
      });
    this.#toolDetailInflight.set(key, task);
    return task;
  }

  async #fetchToolDetail(machineId: string, sessionId: string, toolUseId: string, key: string) {
    const info = this.machine(machineId)?.info;
    const timeoutMs = Math.max(this.#requestTimeoutMs, 30_000);
    if (agentSupportsHistoryDetails(info)) {
      const body = {
        type: 'session.history.detail.request', sessionId, toolUseId,
      } as const;
      const res = await this.request(machineId, body, { timeoutMs, historyRead: { sessionId, key, kind: 'detail', toolIds: [toolUseId] } });
      if (res.type !== 'session.history.detail.response' || res.sessionId !== sessionId || res.toolUseId !== toolUseId)
        throw new Error('工具详情应答不匹配');
      if (res.error !== undefined) throw new Error(res.error.message);
      return res;
    }
    const [item] = await this.#legacyTools(machineId, sessionId, [toolUseId], key, 'fallback');
    if (!item) throw new Error('未能从旧版 Agent 恢复工具详情，请刷新历史后重试');
    return { found: true, argDetail: item.argDetail, outputPreview: item.outputPreview };
  }

  /** Agent 降级后，缓存中的卡头和详情都能从普通转录页恢复。 */
  async #legacyTools(machineId: string, sessionId: string, ids: string[], key: string, kind: 'summaries' | 'fallback') {
    const info = this.machine(machineId)?.info;
    if (!agentSupportsHistory(info?.agentVersion)) throw new Error('当前 Agent 不支持历史读取');
    const timeoutMs = Math.max(this.#requestTimeoutMs, 30_000);
    const pending = new Set(ids);
    const items: HistoryTool[] = [];
    // Ask for the row immediately preceding its known successor. A cached tail
    // may have moved onto an older page. Never advance the main history cursor.
    const entries = this.visibleTimeline(machineId, sessionId).entries;
    const index = entries.findIndex(e => e.kind === 'tool' && e.id === ids.at(-1));
    const next = index < 0 ? undefined : entries[index + 1];
    let before = next && isHistoryEntry(next) ? next.id : undefined;
    const seen = new Set<string | undefined>();
    while (!seen.has(before) && !this.#isRemoved(machineId, sessionId)) {
      seen.add(before);
      const body = {
        type: 'session.history.request', sessionId,
        ...(before === undefined ? {} : { before }),
        limit: before && seen.size === 1 ? Math.min(ids.length, 500) : 100,
        ...(kind === 'summaries' && info?.historyDetails && { omitToolDetails: true }),
      } as const;
      const res = await this.request(machineId, body, { timeoutMs, historyRead: { sessionId, key, kind, toolIds: ids } });
      if (res.type !== 'session.history.response' || res.sessionId !== sessionId)
        throw new Error('历史应答不匹配');
      if (res.error !== undefined) throw new Error(res.error.message);
      for (const item of res.items) {
        if (item.kind === 'tool' && !item.summaryOmitted && (kind === 'summaries' || !item.detailsOmitted) &&
            pending.delete(item.id)) items.push(item);
      }
      if (!pending.size) break;
      if (!res.hasMore || !res.nextBefore) {
        if (seen.has(undefined)) break;
        // The cached successor may be stale or from a misordered legacy page.
        before = undefined;
        continue;
      }
      before = res.nextBefore;
    }
    return items;
  }

  /**
   * 拉某次子 agent 调用（父 Agent/Task 的 toolUseId）的过程并挂到父工具条目下
   * （`subagent.history.request`，agent ≥ 0.8.0；版本门控由调用方做）。
   *
   * 历史回看里的 Task 卡没有实时收到的子工具卡，展开时由卡片调这里。同一调用并发
   * 复用同一个 promise。响应是定向帧；agent 读文件，超时给得同历史拉取。
   */
  loadSubagentHistory(machineId: string, sessionId: string, toolUseId: string): Promise<void> {
    const key = `${timelineKey(machineId, sessionId)}#${toolUseId}`;
    const inflight = this.#subagentInflight.get(key);
    if (inflight !== undefined) return inflight;
    // 显式标注的窄类型让 request 的泛型推断落在这一种帧上（同 stopBgTask）
    const body: { type: 'subagent.history.request'; sessionId: string; toolUseId: string } = {
      type: 'subagent.history.request',
      sessionId,
      toolUseId,
    };
    const task = this.request(machineId, body, {
      timeoutMs: Math.max(this.#requestTimeoutMs, 30_000), historyRead: { sessionId, key, kind: 'subagent' },
    })
      .then((res) => {
        if (res.type !== 'subagent.history.response' || res.sessionId !== sessionId || res.toolUseId !== toolUseId)
          throw new Error('子工具历史应答不匹配');
        if (this.#isRemoved(machineId, sessionId)) return;
        this.#updateTimeline(machineId, sessionId, (tl) => mergeSubagentHistory(tl, toolUseId, res.items, res));
      })
      .finally(() => {
        if (this.#subagentInflight.get(key) === task) this.#subagentInflight.delete(key);
      });
    this.#subagentInflight.set(key, task);
    return task;
  }

  /**
   * 打开会话时补拉斜杠命令清单（`session.commands.request`，agent ≥ 0.5.0）。
   *
   * `session.capabilities` 只在 agent 那边会话进程起来（首条消息）后才来，且
   * capabilities 只存内存——刷新 / agent 重启后、发消息前斜杠菜单是空的。
   * 只在「机器在线、agent 支持、该会话还没有命令清单」时发；同会话并发复用同一个
   * promise。拿到后写入 capabilities（保留已有 models / mcpServers，没有就空数组）；
   * 期间 init 先到了的，以 init 的命令名为准、只把描述并进去。
   *
   * 响应是定向帧；agent 冷探测要起一次 claude（一两秒），超时给得同历史拉取。
   */
  loadCommands(machineId: string, sessionId: string): Promise<void> {
    const key = timelineKey(machineId, sessionId);
    const inflight = this.#commandsInflight.get(key);
    if (inflight !== undefined) return inflight;
    const machine = this.#machines.get(machineId);
    if (machine === undefined || machine.online !== true) return Promise.resolve();
    if (!agentSupportsCommands(machine.info?.agentVersion)) return Promise.resolve();
    if ((this.#capabilities.get(key)?.slashCommands.length ?? 0) > 0) return Promise.resolve();
    const task = this.request(
      machineId,
      { type: 'session.commands.request', sessionId },
      { timeoutMs: Math.max(this.#requestTimeoutMs, 30_000) },
    )
      .then((res) => {
        if (res.type !== 'session.commands.response') throw new Error(`意外的应答 ${res.type}`);
        if (this.#isRemoved(machineId, sessionId)) return;
        const cur = this.#capabilities.get(key);
        const slashCommands =
          cur !== undefined && cur.slashCommands.length > 0
            ? mergeCommandDescriptions(cur.slashCommands, res.slashCommands)
            : res.slashCommands;
        const caps: Capabilities = {
          slashCommands,
          models: cur?.models ?? [],
          mcpServers: cur?.mcpServers ?? [],
        };
        this.#capabilities.set(key, caps);
        this.#emit('capabilities', machineId, sessionId, caps);
      })
      .finally(() => {
        this.#commandsInflight.delete(key);
      });
    this.#commandsInflight.set(key, task);
    return task;
  }

  /** 该会话是否有进行中的历史拉取 */
  isLoadingHistory(machineId: string, sessionId: string): boolean {
    return this.#historyInflight.has(timelineKey(machineId, sessionId));
  }

  closeSession(machineId: string, sessionId: string): void {
    const key = timelineKey(machineId, sessionId);
    this.#openSessions.delete(key);
    const request = this.#unfinished.get(key);
    if (request?.mode === 'backfill') request.cancel = true;
  }

  // -------------------------------------------------------------------------
  // 配对 / 重置
  // -------------------------------------------------------------------------

  /**
   * 造一个配对流程：identity（含签名私钥）由 lib 内部注入，UI 拿不到私钥。
   * serverUrl 的单服务端校验用当前 peer。
   */
  createPairingFlow(options: Omit<PairingDeps, 'identity' | 'currentServerUrl' | 'fetchImpl'>): PairingFlow {
    return new PairingFlow({
      ...options,
      identity: this.#identity,
      currentServerUrl: this.#peer?.serverUrl ?? null,
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
    });
  }

  /**
   * 配对完成（authenticate 已成功）：写 peer、接入、缺 machineId 时等首条
   * 在线 machine.status（10s）。返回最终 machineId。
   */
  async completePairing(result: PairingResult, options: { machineWaitMs?: number } = {}): Promise<string> {
    if (this.#peer !== null && httpBase(this.#peer.serverUrl) !== httpBase(result.serverUrl)) {
      throw new Error(`MVP 只支持单服务端：已配对 ${this.#peer.serverUrl}，无法再配对 ${result.serverUrl}`);
    }
    if (this.#peer === null) {
      this.#peer = { v: 1, serverUrl: result.serverUrl, authToken: result.token, machines: {} };
    } else {
      this.#peer.authToken = result.token;
    }
    this.#savePeerNow();
    this.#emit('peer', this.#peer);

    let machineId = result.machineId;
    if (machineId === undefined) {
      // 旧 QR：接入后等第一条在线 machine.status（多机场景可能记错，UI 提示核对）
      this.#started = true;
      this.#connect();
      machineId = await this.#waitForOnlineMachine(options.machineWaitMs ?? 10_000);
    }

    const existing = this.#peer.machines[machineId];
    const mp: MachinePeer = existing
      ? { ...existing, agentBoxPubKey: result.agentBoxPubKey, pairedAt: this.deps.clock.now() }
      : {
          agentBoxPubKey: result.agentBoxPubKey,
          pairedAt: this.deps.clock.now(),
          outSeq: {},
          inCursors: {},
          sessions: {},
        };
    this.#peer.machines[machineId] = mp;
    if (!this.#machines.has(machineId)) this.#machines.set(machineId, emptyMachine(machineId, mp.name));
    this.#savePeerNow();
    this.#emit('peer', this.#peer);
    this.#emit('machine', this.#machines.get(machineId)!);

    // 配对完成即视为「要连」：无论此前是否 start 过，都确保接入并挂上 parked 过期检查
    this.#started = true;
    if (this.#connection?.isOpen) this.#syncMachines([machineId]);
    else this.#connect();
    this.#armParkedExpiry();
    return machineId;
  }

  #waitForOnlineMachine(timeoutMs: number): Promise<string> {
    const online = this.machines().find((m) => m.online === true);
    if (online) return Promise.resolve(online.machineId);
    return new Promise<string>((resolve, reject) => {
      const timer = this.deps.clock.setTimeout(() => {
        const idx = this.#machineWaiters.findIndex((w) => w.resolve === wrapped);
        if (idx >= 0) this.#machineWaiters.splice(idx, 1);
        reject(new Error('没有看到在线的 agent，无法确定 machineId；请确认 agent 仍在运行后重试'));
      }, timeoutMs);
      const wrapped = (machineId: string) => {
        this.deps.clock.clearTimeout(timer);
        resolve(machineId);
      };
      this.#machineWaiters.push({ resolve: wrapped });
    });
  }

  /** 忘记服务端与全部时间线，保留 identity（免重配对时换设备身份） */
  async resetLocalState(): Promise<void> {
    await this.push.onReset?.();
    // 只断连不清 #started：重置是「忘记服务端」，不是「关掉客户端」——
    // 紧接着的 completePairing 必须无需刷新就自动建连（评审阶段 1 B1）
    this.#disconnect();
    this.#peer = null;
    clearPeer(this.deps.kv);
    for (const timer of this.#machineSaveTimers.values()) this.deps.clock.clearTimeout(timer.handle);
    this.#machineSaveTimers.clear();
    this.#machineDocDirty.clear();
    this.#cold.clear();
    await deleteAllTimelines(this.deps.docs);
    await deleteAllMachineDocs(this.deps.docs);
    this.#timelines.clear();
    this.#machines.clear();
    this.#sessions.clear();
    this.#capabilities.clear();
    this.#openSessions.clear();
    for (const p of this.#pending.values()) {
      this.deps.clock.clearTimeout(p.timer);
      p.reject(new Error('本地状态已重置'));
    }
    this.#pending.clear();
    this.#emit('peer', null);
  }

  /** 服务端序号重置后的恢复：该 scope 游标置 0、时间线清空、重新同步 */
  resetScopeCursor(machineId: string, scope: string): void {
    const mp = this.#machinePeer(machineId);
    if (!mp) return;
    this.#resetScopeInMemory(mp, machineId, scope);
    this.#savePeerNow(true);
    if (this.#connection?.isOpen) this.#requestSync(machineId, scope, 0, 'normal');
  }

  /**
   * 一个 scope 的内存态重置：游标归零 + 清时间线 + 通知 UI + 排落盘。
   *
   * 与 `resetScopeCursor` 拆开，是为了让 `resetMachineCursors` 能把
   * **全量 PeerState 落盘**与 `sync.request` 挪到循环外（评审 N6）。
   */
  #resetScopeInMemory(mp: MachinePeer, machineId: string, scope: string): void {
    const keyToReset = this.#syncKey(machineId, scope);
    this.#deferredSync.delete(keyToReset);
    this.#previews.delete(keyToReset);
    this.#cold.delete(keyToReset);
    if (this.#unfinished.has(keyToReset)) {
      this.#unfinished.set(keyToReset, { machineId, scope, sinceSeq: 0, mode: 'normal' });
      if (this.#inbound.isSyncing(machineId, scope)) this.#restartSync.add(keyToReset);
    }
    mp.inCursors[scope] = 0;
    if (scope === MACHINE_SCOPE) return;
    const key = timelineKey(machineId, scope);
    // 旧纪元的条目 id（type:seq）会与新序号撞车导致新事件被当重复吞掉，所以清空
    this.#timelines.set(key, emptyTimeline());
    this.#emit('timeline', machineId, scope, emptyTimeline());
    this.#scheduleTimelineSave(key);
  }

  /**
   * 重置这台机器**全部**流的入站游标（机器级 + 名下每个会话）。
   *
   * 为什么必须在 lib 做（评审 M7）：UI 早先按 store 里的 `sessions[machineId]`
   * 迭代，而这个按钮的适用场景（服务端库被删 → 用户刷新页面）里它恰好可能
   * 不全——`sessions` 只有拉过 `session.list` 才有，且不含「本地有时间线但
   * agent 列表里已经没有」的会话。lib 这里能看到三个来源的并集：
   * 持久化的 `peer.sessions`、已加载的时间线、当前打开的会话。
   *
   * @returns 实际重置的流数（含机器级那一条），供 UI 报数
   */
  resetMachineCursors(machineId: string): number {
    const mp = this.#machinePeer(machineId);
    if (!mp) return 0;
    const scopes = new Set<string>(Object.keys(mp.sessions));
    for (const key of [...this.#timelines.keys(), ...this.#cold.keys()]) {
      const parsed = parseTimelineKey(key);
      if (parsed?.machineId === machineId) scopes.add(parsed.sessionId);
    }
    for (const key of this.#openSessions) {
      const parsed = parseTimelineKey(key);
      if (parsed?.machineId === machineId) scopes.add(parsed.sessionId);
    }
    // **循环内只改内存**（评审 N6）：早先每个 scope 都各自
    // `#savePeerNow(true)`（clear + 全量 PeerState 序列化写 localStorage）
    // + `#requestSync` + emit。这个按钮的适用场景恰恰是「会话很多且全乱了」
    // ——真机 339 个会话就是 339 次全量序列化同步写，主线程冻结数秒，
    // 手机上表现为点一下按钮页面假死。落盘与 sync 一律挪到循环外。
    for (const sessionId of scopes) this.#resetScopeInMemory(mp, machineId, sessionId);
    this.#resetScopeInMemory(mp, machineId, MACHINE_SCOPE);
    this.#savePeerNow(true); // 全部 scope 改完，写一次
    if (this.#connection?.isOpen) {
      for (const sessionId of scopes) this.#requestSync(machineId, sessionId, 0, 'normal');
      this.#requestSync(machineId, MACHINE_SCOPE, 0, 'normal');
    }
    return scopes.size + 1;
  }

  /** seq_too_far_ahead 的恢复：出站计数器归零 */
  resetOutSeq(machineId: string, scope: string): void {
    this.#outbox.resetScope(machineId, scope);
    this.#savePeerNow(true);
  }

  /** 本地改机器展示名（乐观）并发 machine.rename */
  renameMachine(machineId: string, name: string): void {
    const mp = this.#machinePeer(machineId);
    if (!mp) return;
    mp.name = name;
    this.#schedulePeerSave();
    this.#updateMachine(machineId, (m) => ({ ...m, name }));
    this.#safeSend(machineId, { type: 'machine.rename', name });
  }

  /**
   * 在代理机上跑 `claude update`（agent >= 0.4.0，调用方先做能力探测）。
   *
   * 业务失败（busy / not_found / timeout / failed）**不抛**，原样返回应答让界面
   * 展示原因与输出尾部；只有发不出去（离线 / 未配对）与等不到应答才抛。成功时
   * agent 已先广播过新版本的 machine.info（同一条机器级流，有序），机器卡到这里
   * 已是新版本。
   */
  async updateClaude(machineId: string): Promise<ClaudeUpdateResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request(machineId, { type: 'machine.claude.update.request' }, { timeoutMs: CLAUDE_UPDATE_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.claude.update.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /**
   * 立即检查 claude 最新版本（machine.info.claudeLatest 存在才支持，调用方先做能力探测）。
   * 结果随 agent 先广播的 machine.info.claudeLatest 到达；业务失败不抛，发不出去 / 超时才抛。
   */
  async checkClaude(machineId: string): Promise<ClaudeCheckResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request(machineId, { type: 'machine.claude.check.request' }, { timeoutMs: CLAUDE_CHECK_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.claude.check.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /** 更新其他引擎（capabilities.update 为真才支持）；失败处理同 updateClaude */
  async updateEngine(machineId: string, engine: string): Promise<EngineUpdateResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request<Extract<OutboundBody, { type: 'machine.engine.update.request' }>>(
        machineId,
        { type: 'machine.engine.update.request', engine },
        { timeoutMs: CLAUDE_UPDATE_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.engine.update.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /** 重启引擎的后台进程（capabilities.restart 为真才支持）；ok 为 false 也照常返回 */
  async restartEngine(machineId: string, engine: string): Promise<EngineRestartResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request<Extract<OutboundBody, { type: 'machine.engine.restart.request' }>>(
        machineId,
        { type: 'machine.engine.restart.request', engine },
        { timeoutMs: ENGINE_RESTART_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.engine.restart.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /** 打开 / 关闭引擎自动更新（EngineSummary.autoUpdate 存在才支持）；ok 为 false 也照常返回 */
  async setEngineAutoUpdate(machineId: string, engine: string, enabled: boolean): Promise<EngineAutoUpdateResult> {
    const res = await this.request<Extract<OutboundBody, { type: 'machine.engine.autoupdate.set' }>>(machineId, {
      type: 'machine.engine.autoupdate.set',
      engine,
      enabled,
    });
    if (res.type !== 'machine.engine.autoupdate.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /** 立即查其他引擎的最新版本；失败处理同 checkClaude */
  async checkEngine(machineId: string, engine: string): Promise<EngineCheckResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request<Extract<OutboundBody, { type: 'machine.engine.check.request' }>>(
        machineId,
        { type: 'machine.engine.check.request', engine },
        { timeoutMs: CLAUDE_CHECK_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.engine.check.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /**
   * 检查（`create: false`）或创建（`create: true`）新会话的工作目录（cwd-create，只对
   * `machine.info.cwd.create` 为真的 agent 调）。返回解析后的路径与状态；被拒抛 `CwdPrepareError`。
   * 创建失败（超时、断线）时撤掉仍在待发队列里的帧：用户已经看到失败，重连后不该再悄悄建目录。
   */
  async prepareCwd(machineId: string, path: string, create: boolean): Promise<CwdPrepareResult> {
    const reqId = this.#uuid();
    let res: AgentToClientEvent;
    try {
      res = await this.request<Extract<OutboundBody, { type: 'cwd.prepare.request' }>>(machineId, {
        type: 'cwd.prepare.request',
        reqId,
        path,
        create,
      });
    } catch (err) {
      if (this.#outbox.cancelQueued(machineId, (e) => e.type === 'cwd.prepare.request' && e.reqId === reqId)) this.#emitQueue();
      throw err;
    }
    if (res.type !== 'cwd.prepare.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok || res.path === undefined || res.status === undefined) {
      throw new CwdPrepareError(res.error?.code ?? 'failed', res.error?.message ?? '检查工作目录失败');
    }
    return { path: res.path, status: res.status, missing: res.missing ?? [] };
  }

  /**
   * 增删信任目录（agent ≥ 0.24.0，machine.info.files.roots 存在才支持）。成功后 agent 重发
   * machine.info（列表以那里为准）；add 返回 agent 实际存下的路径。被拒抛 `FilesTrustError`。
   */
  async setDirTrusted(machineId: string, path: string, trusted: boolean): Promise<string> {
    const res = await this.request<Extract<OutboundBody, { type: 'files.trust.add' | 'files.trust.remove' }>>(machineId, {
      type: trusted ? 'files.trust.add' : 'files.trust.remove',
      path,
    });
    if (res.type !== 'files.trust.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok) throw new FilesTrustError(res.error?.code ?? 'failed', res.error?.message ?? '操作失败');
    return res.path ?? path;
  }

  /**
   * 增删文件书签（agent ≥ 0.30.0，machine.info.files.bookmarks 存在才支持）。成功后 agent 重发
   * machine.info（列表以那里为准，所有设备同步）；返回 agent 规范化后的路径。被拒抛 `FilesBookmarkError`。
   */
  async setFileBookmark(machineId: string, path: string, kind: 'dir' | 'file' | null): Promise<string> {
    const res =
      kind === null
        ? await this.request<Extract<OutboundBody, { type: 'files.bookmark.remove' }>>(machineId, { type: 'files.bookmark.remove', path })
        : await this.request<Extract<OutboundBody, { type: 'files.bookmark.add' }>>(machineId, { type: 'files.bookmark.add', path, kind });
    if (res.type !== 'files.bookmark.response') throw new Error(`意外的应答 ${res.type}`);
    if (!res.ok) throw new FilesBookmarkError(res.error?.code ?? 'failed', res.error?.message ?? '操作失败');
    return res.path ?? path;
  }

  /**
   * 重启 agent（machine.info.restart 存在才支持，调用方先做能力探测）：`schedule` 等会话空闲后重启，
   * `now` 立即重启，`cancel` 取消。应答在预检结束后到达；排空进度随 machine.info.restart 广播。
   * 业务失败不抛，发不出去 / 超时才抛。
   */
  async restartAgent(machineId: string, action: 'schedule' | 'now' | 'cancel'): Promise<AgentRestartResult> {
    let res: AgentToClientEvent;
    try {
      res = await this.request<Extract<OutboundBody, { type: 'machine.agent.restart.request' }>>(
        machineId,
        { type: 'machine.agent.restart.request', action },
        action === 'cancel' ? {} : { timeoutMs: AGENT_RESTART_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw new RequestTimeoutError(err.requestType, err.timeoutMs, MUTATE_TIMEOUT_HINT);
      throw err;
    }
    if (res.type !== 'machine.agent.restart.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /**
   * 取一次资源快照（agent >= 0.14.0，调用方先做能力探测），可选订阅定时推送（见 core
   * `machine.stats.request`）。快照经 #apply 落进 machines[id].stats；这里只等应答，超时才抛。
   */
  async requestMachineStats(machineId: string, watch?: { intervalMs: number; ttlMs: number }): Promise<void> {
    const res = await this.request(machineId, {
      type: 'machine.stats.request',
      ...(watch === undefined ? {} : { watch }),
    });
    if (res.type !== 'machine.stats') throw new Error(`意外的应答 ${res.type}`);
  }

  /**
   * 手动刷新这台机器的订阅限额用量（agent >= 0.12.0，调用方先做能力探测）。新数据随
   * agent 先广播的 machine.info 到达；这里只返回成败。业务失败不抛，发不出去 / 超时才抛。
   */
  async refreshUsage(machineId: string): Promise<UsageRefreshResult> {
    const res = await this.request(machineId, { type: 'machine.usage.request' }, { timeoutMs: USAGE_REFRESH_TIMEOUT_MS });
    if (res.type !== 'machine.usage.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /**
   * 手动刷新会话的 context 用量（agent >= 0.13.0，调用方先做能力探测）。新值随 agent
   * 先广播的 session.updated 到达；这里只返回成败。业务失败不抛，发不出去 / 超时才抛。
   */
  // -------------------------------------------------------------------------
  // 扩展（ext.*，agent 带 machine.info.extensions 时才支持；视图模型见 lib/ext-model.ts）
  // -------------------------------------------------------------------------

  /** 扩展请求-应答：agent 定向回本设备，按 reqId 关联 */
  extRequest<T extends AgentToClientEvent['type']>(
    machineId: string,
    body: Extract<OutboundBody, { reqId: string }> extends infer B ? Omit<B & { type: string }, 'reqId'> : never,
    expect: readonly T[],
    timeoutMs = EXT_REQUEST_TIMEOUT_MS,
  ): Promise<Extract<AgentToClientEvent, { type: T }>> {
    return this.request(machineId, body as never, { timeoutMs }).then((res) => {
      if (!(expect as readonly string[]).includes(res.type)) throw new Error(`意外的应答 ${res.type}`);
      return res as Extract<AgentToClientEvent, { type: T }>;
    });
  }

  /** 发而不等应答（ext.action.cancel、退订） */
  extSend(machineId: string, body: OutboundBody): boolean {
    return this.#safeSend(machineId, body);
  }

  /**
   * agent 代发的消息（扩展的 prompt.send）在会话忙时排队：排队回执只对有本地条目的设备生效，
   * 所以发起设备补一条本地「排队中」条目，撤回 / 停止恢复文字照常工作。已有同 id 条目
   * （回显先到了）就不补。
   */
  adoptAgentSentInput(machineId: string, sessionId: string, clientMsgId: string, text: string): void {
    const exists = this.timeline(machineId, sessionId).entries.some((e) => e.kind === 'user' && e.id === clientMsgId);
    if (exists) return;
    // 取消回执比动作结果先到：按它的结局补条目（撤回的不补；停止 / 关闭的显示为未发送，可重发或编辑）
    const key = `${machineId}\n${sessionId}\n${clientMsgId}`;
    const cancelled = this.#orphanCancels.get(key);
    this.#orphanCancels.delete(key);
    if (cancelled === 'recalled') return;
    // 扩展动作结果走机器流。会话流的回显可能已通过校验，但当时还没有本地条目可匹配。
    const scope = timelineKey(machineId, sessionId);
    const request = this.#unfinished.get(scope);
    if (request && !cancelled && !this.#restartSync.has(scope)) {
      const echo = this.#inbound.stagedUserMessage(machineId, sessionId, clientMsgId);
      if (echo) (request.receipts ??= new Map()).set(clientMsgId, echo);
    }
    this.#updateTimeline(machineId, sessionId, (tl) => {
      if (tl.entries.some(e => e.kind === 'user' && e.id === clientMsgId)) return tl;
      const added = addLocalUserEntry(tl, { clientMsgId, text, ts: this.deps.clock.now() });
      return cancelled === undefined
        ? setLocalStatus(added, clientMsgId, 'queued')
        : setLocalStatus(added, clientMsgId, 'cancelled', { failReason: cancelled === 'stopped' ? '已停止，未发送' : '会话关闭，未发送' });
    });
  }

  async refreshContext(machineId: string, sessionId: string): Promise<ContextRefreshResult> {
    const res = await this.request(
      machineId,
      { type: 'session.context.request', sessionId },
      { timeoutMs: USAGE_REFRESH_TIMEOUT_MS },
    );
    if (res.type !== 'session.context.response') throw new Error(`意外的应答 ${res.type}`);
    return res;
  }

  /** 仅本地移除机器（agent 未实现 machine.unpair） */
  async forgetMachine(machineId: string): Promise<void> {
    if (!this.#peer) return;
    delete this.#peer.machines[machineId];
    for (const [key, owner] of this.#deferredSync) {
      if (owner === machineId) this.#deferredSync.delete(key);
    }
    for (const [key, request] of this.#unfinished) {
      if (request.machineId !== machineId) continue;
      this.#unfinished.delete(key);
      this.#previews.delete(key);
      this.#restartSync.delete(key);
      this.#inbound.discardSync(machineId, request.scope);
      delete this.#syncing[key];
    }
    this.#emitSync();
    this.sideChat.close(machineId);
    this.speech.close(machineId);
    this.#machines.delete(machineId);
    this.#sessions.delete(machineId);
    // 先撤掉待落盘的写，否则去抖回调会把刚删的文档写回来
    const timer = this.#machineSaveTimers.get(machineId);
    if (timer) {
      this.deps.clock.clearTimeout(timer.handle);
      this.#machineSaveTimers.delete(machineId);
    }
    this.#machineDocDirty.delete(machineId);
    await deleteMachineDoc(this.deps.docs, machineId);
    for (const key of new Set([...this.#timelines.keys(), ...this.#cold.keys()])) {
      if (key.startsWith(`${machineId}/`)) {
        this.#cold.delete(key);
        this.#timelines.delete(key);
        await this.deps.docs.del(`timeline:${key}`);
      }
    }
    this.#savePeerNow(true);
    this.#emit('peer', this.#peer);
  }

  updatePrefs(patch: Partial<Omit<Prefs, 'v'>>): void {
    this.#prefs = { ...this.#prefs, ...patch };
    savePrefs(this.deps.kv, this.#prefs);
    this.#emit('prefs', this.#prefs);
  }

  // -------------------------------------------------------------------------
  // 状态更新与持久化
  // -------------------------------------------------------------------------

  #machinePeer(machineId: string): MachinePeer | undefined {
    return this.#peer?.machines[machineId];
  }

  #touchSession(machineId: string, sessionId: string, at: number): void {
    const mp = this.#machinePeer(machineId);
    if (!mp) return;
    const cur = mp.sessions[sessionId];
    if (cur === undefined || cur.lastActivityAt < at) {
      mp.sessions[sessionId] = { lastActivityAt: at };
      this.#schedulePeerSave();
    }
  }

  #updateTimeline(machineId: string, sessionId: string, fn: (tl: Timeline) => Timeline): void {
    const key = timelineKey(machineId, sessionId);
    const cur = this.#timelines.get(key) ?? emptyTimeline();
    const next = fn(cur);
    if (next === cur) return;
    this.#timelines.set(key, next);
    if (this.#replaying === key) return;
    this.#scheduleTimelineSave(key);
    // 同步期间新写的本地条目（发送、撤回等）在预览与正式时间线上同时可见。
    const preview = this.#previews.get(key);
    if (preview) {
      preview.view = fn(preview.view);
      if (preview.page) preview.view = withLocalReceipts(preview.view, this.#unfinished.get(key)?.receipts);
    }
    this.#emit('timeline', machineId, sessionId, this.visibleTimeline(machineId, sessionId));
  }

  #updateSessions(machineId: string, fn: (s: Record<string, SessionMeta>) => Record<string, SessionMeta>): void {
    const cur = this.#sessions.get(machineId) ?? {};
    const next = fn(cur);
    if (next === cur) return;
    this.#sessions.set(machineId, next);
    // SessionMeta 同样是快照型：session.list.response 只在请求时来，
    // 机器离线时刷新页面就再也拉不到——列表会空成 0 行
    this.#scheduleMachineDocSave(machineId);
    this.#emit('sessions', machineId, next);
  }

  #updateMachine(machineId: string, fn: (m: MachineState) => MachineState): void {
    const cur = this.#machines.get(machineId) ?? emptyMachine(machineId, this.#machinePeer(machineId)?.name);
    const next = fn(cur);
    if (next === cur) return;
    this.#machines.set(machineId, next);
    // info / cwd 是快照型事件，游标越过后服务端不会再补，必须落盘（否则刷新即丢）。
    // online / lastSeenAt / parkedCount 是 transport 帧，每次接入都会重来，不落。
    if (next.info !== cur.info || next.cwd !== cur.cwd) this.#scheduleMachineDocSave(machineId);
    this.#emit('machine', next);
    if (next.online && (!cur.online || !agentSupportsHistory(cur.info?.agentVersion)) &&
        agentSupportsHistory(next.info?.agentVersion)) {
      for (const key of this.#openSessions) {
        const parsed = parseTimelineKey(key)!;
        if (parsed.machineId === machineId) this.#refreshRecent(machineId, parsed.sessionId);
      }
    }
  }

  /**
   * 加载每机器快照（`machine.info` / cwd / SessionMeta）。
   *
   * 必须在 `#loadTimelines` **之前**：后者会给没有 SessionMeta 的会话补一条
   * 只有 lastActivityAt 的占位，先加载快照才能让完整 meta 占住位置。
   *
   * 只加载已配对机器的快照；`removeMachine` 之后残留的孤儿文档顺手删掉。
   */
  async #loadMachineDocs(): Promise<void> {
    if (this.#peer === null) return;
    for (const machineId of Object.keys(this.#peer.machines)) {
      const doc = await loadMachineDoc(this.deps.docs, machineId, (n) =>
        // 静默丢弃正是 M10 那个 bug 当初难查的原因，留一行（评审 N7）
        this.#log(`[client] 机器快照 ${machineId} 丢弃 ${n} 条无法解析的会话行，其余保留`),
      );
      if (doc === null) continue;
      this.#machineDocDirty.delete(machineId);
      if (doc.info !== null || doc.cwd !== null) {
        const cur = this.#machines.get(machineId) ?? emptyMachine(machineId, this.#machinePeer(machineId)?.name);
        this.#machines.set(machineId, {
          ...cur,
          info: doc.info,
          cwd: doc.cwd,
          ...(doc.info === null ? {} : { name: doc.info.name }),
        });
      }
      if (Object.keys(doc.sessions).length > 0) {
        this.#sessions.set(machineId, { ...doc.sessions });
        // peer.sessions 是同步范围的判据（30 天活跃），落盘 meta 要能喂回去
        const mp = this.#machinePeer(machineId);
        if (mp) {
          for (const meta of Object.values(doc.sessions)) {
            const cur = mp.sessions[meta.sessionId]?.lastActivityAt ?? 0;
            if (meta.lastActivityAt > cur) mp.sessions[meta.sessionId] = { lastActivityAt: meta.lastActivityAt };
          }
        }
      }
    }
  }

  async #loadTimelines(): Promise<void> {
    if (this.#peer === null) return;
    const docs: { key: string; at: number }[] = [];
    for (const key of await listTimelineKeys(this.deps.docs)) {
      const parsed = parseTimelineKey(key);
      if (!parsed || this.#isRemoved(parsed.machineId, parsed.sessionId)) continue;
      const mp = this.#machinePeer(parsed.machineId);
      if (!mp) continue;
      docs.push({ key, at: mp.sessions[parsed.sessionId]?.lastActivityAt ?? 0 });
      this.#cold.set(key, null);
    }
    docs.sort((a, b) => b.at - a.at);
    await Promise.all(docs.slice(0, RECENT_SESSIONS).map(({ key }) => this.#hydrate(key, true)));
    this.#savePeerNow(true);
  }

  #hydrate(key: string, boot = false): Promise<boolean> {
    const pending = this.#cold.get(key);
    if (pending) return pending;
    const { machineId, sessionId } = parseTimelineKey(key)!;
    const task = loadTimeline(this.deps.docs, key).catch(err => {
      this.#log(`[client] 读取时间线失败 ${key}：${String(err)}`);
      return null;
    }).then(loaded => {
      const mp = this.#machinePeer(machineId);
      if (!mp || this.#cold.get(key) !== task) return false; // 删除、重置或取消配对
      this.#cold.delete(key);
      if (loaded) {
        // 只有缓存的 entries 与 lastAppliedSeq 是原子写入，peer 可能领先一截。
        const restored = markSendingAsFailed(loaded);
        const local = this.#timelines.get(key)?.entries ?? [];
        const tl = local.length ? { ...restored, entries: [...restored.entries, ...local] } : restored;
        this.#timelines.set(key, tl);
        const previous = mp.inCursors[sessionId];
        mp.inCursors[sessionId] = tl.lastAppliedSeq;
        mp.sessions[sessionId] ??= { lastActivityAt: tl.entries.at(-1)?.ts ?? 0 };
        if (tl !== loaded) this.#scheduleTimelineSave(key);
        if (!boot) {
          if (previous !== tl.lastAppliedSeq) this.#savePeerNow(true);
          this.#emit('timeline', machineId, sessionId, tl);
          this.#armParkedExpiry();
        }
      }
      if (!loaded && this.#timelines.has(key)) this.#scheduleTimelineSave(key);
      if (!boot && this.#connection?.isOpen) {
        if (this.#openSessions.has(key)) this.#syncSession(machineId, sessionId);
        else this.#deferredSync.set(key, machineId);
      }
      return true;
    });
    this.#cold.set(key, task);
    return task;
  }

  /**
   * 时间线落盘：trailing 去抖 + 最大等待。纯 trailing 去抖在流式 delta 密集
   * （间隔 < debounce）时会被无限推后，而 peer 游标每个周期都落盘——刷新后
   * 游标领先时间线一截，那一截就是 A1 的缺口。maxWait 保证再密集也周期落盘。
   */
  #scheduleTimelineSave(key: string): void {
    const now = this.deps.clock.now();
    const existing = this.#saveTimers.get(key);
    const firstAt = existing?.firstAt ?? now;
    if (existing !== undefined) this.deps.clock.clearTimeout(existing.handle);
    const delay = Math.max(0, Math.min(this.#debounceMs, firstAt + this.#maxWaitMs - now));
    const handle = this.deps.clock.setTimeout(() => {
      this.#saveTimers.delete(key);
      this.#saveTimelineNow(key);
    }, delay);
    this.#saveTimers.set(key, { handle, firstAt });
  }

  /**
   * 机器快照落盘：与时间线同一套 trailing 去抖 + 最大等待。
   *
   * 去抖的理由和时间线一样——`run.state` 会把 SessionMeta 改得很密，
   * 每条都写一次 IndexedDB 没必要；maxWait 保证再密集也周期落盘。
   */
  #scheduleMachineDocSave(machineId: string): void {
    this.#machineDocDirty.add(machineId);
    const now = this.deps.clock.now();
    const existing = this.#machineSaveTimers.get(machineId);
    const firstAt = existing?.firstAt ?? now;
    if (existing !== undefined) this.deps.clock.clearTimeout(existing.handle);
    const delay = Math.max(0, Math.min(this.#debounceMs, firstAt + this.#maxWaitMs - now));
    const handle = this.deps.clock.setTimeout(() => {
      this.#machineSaveTimers.delete(machineId);
      this.#saveMachineDocNow(machineId);
    }, delay);
    this.#machineSaveTimers.set(machineId, { handle, firstAt });
  }

  #saveMachineDocNow(machineId: string): void {
    if (!this.#machineDocDirty.delete(machineId)) return;
    // 已移除的机器不再落盘（removeMachine 已删文档，这里避免把它写回来）
    if (this.#machinePeer(machineId) === undefined) return;
    const machine = this.#machines.get(machineId);
    void saveMachineDoc(this.deps.docs, machineId, {
      info: machine?.info ?? null,
      cwd: machine?.cwd ?? null,
      sessions: this.#sessions.get(machineId) ?? {},
    }).catch((err: unknown) => this.#log(`[client] 机器快照落盘失败 ${machineId}：${String(err)}`));
  }

  #saveTimelineNow(key: string): void {
    if (this.#cold.has(key)) return; // 不能用读取期间新增的本地消息覆盖尚未恢复的缓存
    const tl = this.#timelines.get(key);
    if (tl) void saveTimeline(this.deps.docs, key, tl).catch((err: unknown) => this.#log(`[client] 时间线落盘失败 ${key}：${String(err)}`));
  }

  #schedulePeerSave(): void {
    if (this.#peerSaveTimer !== null) return;
    this.#peerSaveTimer = this.deps.clock.setTimeout(() => {
      this.#peerSaveTimer = null;
      this.#savePeerNow();
    }, this.#debounceMs);
  }

  /** 立即落盘；默认与存储现值取 max，`force` 用于游标/计数器人工归零 */
  #savePeerNow(force = false): void {
    if (this.#peerSaveTimer !== null) {
      this.deps.clock.clearTimeout(this.#peerSaveTimer);
      this.#peerSaveTimer = null;
    }
    if (this.#peer === null) return;
    if (force) {
      clearPeer(this.deps.kv);
    }
    this.#peer = persistPeer(this.deps.kv, this.#peer);
  }

  /** stop / 页面卸载前：把所有去抖中的落盘立刻做掉 */
  flushSaves(): void {
    this.#flushSaves();
  }

  #flushSaves(): void {
    this.#savePeerNow();
    for (const [key, timer] of this.#saveTimers) {
      this.deps.clock.clearTimeout(timer.handle);
      this.#saveTimelineNow(key);
    }
    this.#saveTimers.clear();
    for (const [machineId, timer] of this.#machineSaveTimers) {
      this.deps.clock.clearTimeout(timer.handle);
      this.#saveMachineDocNow(machineId);
    }
    this.#machineSaveTimers.clear();
  }

  // -------------------------------------------------------------------------
  // parked 本地过期
  // -------------------------------------------------------------------------

  #sweepParked(): void {
    const now = this.deps.clock.now();
    for (const key of [...this.#timelines.keys()]) {
      const parsed = parseTimelineKey(key);
      if (!parsed) continue;
      this.#updateTimeline(parsed.machineId, parsed.sessionId, (tl) => expireParked(tl, now));
    }
    this.#armParkedExpiry();
  }

  /** 按最近一个 expiresAt 定时；没有 parked 条目就不挂定时器 */
  #armParkedExpiry(): void {
    if (this.#parkedTimer !== null) {
      this.deps.clock.clearTimeout(this.#parkedTimer);
      this.#parkedTimer = null;
    }
    if (!this.#started) return;
    let next: number | null = null;
    for (const tl of this.#timelines.values()) {
      const at = nextParkedExpiry(tl);
      if (at !== null && (next === null || at < next)) next = at;
    }
    if (next === null) return;
    const delay = Math.max(0, next - this.deps.clock.now());
    this.#parkedTimer = this.deps.clock.setTimeout(() => {
      this.#parkedTimer = null;
      this.#sweepParked();
    }, delay);
  }
}

function rewindError(error: { code: RewindErrorCode; message: string } | undefined): RewindError {
  return error === undefined ? new RewindError('io', 'agent 拒绝了回退（未给原因）') : new RewindError(error.code, error.message);
}

function uploadErrorText(status: number, payload: { error?: unknown; maxBytes?: unknown }): string {
  if (status === 413) {
    const max = typeof payload.maxBytes === 'number' ? `（上限 ${Math.floor(payload.maxBytes / 1024 / 1024)}MB）` : '';
    return `文件超过服务端上限${max}`;
  }
  if (status === 503) return '服务端没有启用附件';
  if (status === 401) return '认证失败，请稍后重试';
  return `上传失败：HTTP ${status}${typeof payload.error === 'string' ? ` ${payload.error}` : ''}`;
}

/** 文件预览缓存上限：条数与解密后的总字节 */
const FILE_CACHE_MAX_ENTRIES = 24;
const FILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** 一次目录列表 */
export interface FsListing {
  path: string;
  root: string;
  entries: FsEntry[];
  truncated: boolean;
}

/** 已下载解密的文件：url 是对象 URL（client 持有，刷新时释放） */
export interface OpenedFile {
  file: FsFile;
  blob: Blob;
  url: string;
}

/** agent 拒绝了文件查看请求（code 见协议 FsErrorCode） */
export class FsRequestError extends Error {
  readonly code: FsErrorCode;
  /** denied 的细分（agent ≥ 0.24.0）：out_of_scope 可以去信任，sensitive 不行；旧 agent 不带 */
  readonly reason: FsDeniedReason | undefined;
  constructor(code: FsErrorCode, message: string, reason?: FsDeniedReason) {
    super(message);
    this.name = 'FsRequestError';
    this.code = code;
    this.reason = reason;
  }
}

/** agent 拒绝了置顶重排（code 见协议 CwdPinMoveErrorCode） */
export class CwdPinMoveError extends Error {
  readonly code: CwdPinMoveErrorCode;
  constructor(code: CwdPinMoveErrorCode, message: string) {
    super(message);
    this.name = 'CwdPinMoveError';
    this.code = code;
  }
}

/** cwd.prepare 的结果（见 CwdPrepareResponseSchema） */
export interface CwdPrepareResult {
  path: string;
  status: CwdPrepareStatus;
  /** missing / created：要新建（已新建）的各级目录，从浅到深 */
  missing: string[];
}

/** agent 拒绝了工作目录的检查 / 创建（code 见协议 CwdPrepareErrorCode） */
export class CwdPrepareError extends Error {
  readonly code: CwdPrepareErrorCode;
  constructor(code: CwdPrepareErrorCode, message: string) {
    super(message);
    this.name = 'CwdPrepareError';
    this.code = code;
  }
}

/** agent 拒绝了书签的增删（code 见协议 FilesBookmarkErrorCode） */
export class FilesBookmarkError extends Error {
  readonly code: FilesBookmarkErrorCode;
  constructor(code: FilesBookmarkErrorCode, message: string) {
    super(message);
    this.name = 'FilesBookmarkError';
    this.code = code;
  }
}

/** agent 拒绝了信任目录的增删（code 见协议 FilesTrustErrorCode） */
export class FilesTrustError extends Error {
  readonly code: FilesTrustErrorCode;
  constructor(code: FilesTrustErrorCode, message: string) {
    super(message);
    this.name = 'FilesTrustError';
    this.code = code;
  }
}

function createObjectUrl(blob: Blob): string | undefined {
  return typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : undefined;
}
