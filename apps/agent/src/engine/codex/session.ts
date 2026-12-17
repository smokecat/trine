/**
 * 一个活跃的 Codex 会话：trine 的会话语义 ↔ app-server 的 thread / turn / item。
 *
 * 帧序列对齐 ClaudeSession（client 不区分引擎）：user.message 在消息出队时发，
 * running → 工具与文本 → run.done → idle。普通消息排队可撤回；活动 Goal 不另开轮，
 * 向明确的当前 turn 追加，轮间消息排队等下一次 started。
 *
 * 权限模式缺省时不传覆盖：续接 CLI 里开的 thread 不能悄悄改掉它自己的沙箱设置。
 * 仅在明确选择自动审核时才交给审核者，避免隐式继承自动审核。
 */
import { randomUUID } from 'node:crypto';
import type {
  BgTask,
  ContextUsage,
  PermissionMode,
  PermissionOption,
  RewindErrorCode,
  RewindMode,
  SessionState,
  SubagentInfo,
  SubagentState,
} from '@trine/core';
import type { RewindDone, RewindFailure, RewindPreview } from '../../app/rewind.ts';
import type { PreparedInput } from '../../bridge/attachments.ts';
import { Heartbeat } from '../../bridge/heartbeat.ts';
import { AppServerError } from './app-server.ts';
import {
  GoalChannel, GoalConflictError, goalFrom, sameGoalBinding, type GoalActivation,
  type CodexGoal, type CodexGoalEvent, type CodexGoalSession, type GoalOrigin, type GoalPatch,
} from './goal.ts';
import type { PendingPermissionSnapshot, PermissionVerdict } from '../../bridge/permission.ts';
import { InputQueue } from '../../bridge/queue.ts';
import type { SessionRuntimeMeta, StopBgTaskResult } from '../../bridge/session.ts';
import { toSingleLine } from '../../bridge/summarize.ts';
import type { EventBody } from '../../bridge/types.ts';
import type { EngineSession } from '../types.ts';
import { childStatesOf, codexItemToHistory, spawnOf, subagentLabels, unwrapShellCommand } from './history.ts';
import { CODEX_DEFAULT_MODEL } from './ids.ts';
import {
  isCodexMode,
  legacyFromMode,
  modeFromLegacy,
  modeFromThreadResponse,
  threadModeParams,
  turnModeParams,
  type CodexModeId,
} from './modes.ts';

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null;
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export interface CodexSessionClient {
  call(method: string, params: unknown): Promise<unknown>;
  lockOfflineGoal?(threadId: string): Promise<() => void>;
  /** 注册这个 thread 的通知与服务端请求；持有期间 app-server 不会空闲退出 */
  attach(threadId: string, session: CodexSessionEvents): void;
  /** 只解绑自己：回收等待期间可能已经建了新实例。返回是否真的解绑了 */
  detach(threadId: string, session: CodexSessionEvents): boolean;
  /** thread 的全部 item（旧的在前），带 turnId */
  readItems(threadId: string): Promise<unknown[]>;
  /** 这个目录下能用的 skill */
  skills(cwd: string): Promise<CodexSkill[]>;
  /** 模型支持的推理强度；模型目录还没拿到或没有这个模型时为 undefined */
  effortsOf(model: string): { efforts: readonly string[]; defaultEffort?: string | undefined } | undefined;
  requirePersistent(model: string): Promise<void>;
  assertPersistent(model: string): void;
  ensureModelCatalog(): Promise<void>;
  /** 至今收到的服务端请求个数（停止时记下，用来认出停止前就到了的请求） */
  requestSeq?(): number;
  /** 子 agent thread 的昵称 / 角色 / 模型（thread/read）；不支持或读不到 undefined */
  describeThread?(threadId: string): Promise<{ nickname?: string; role?: string; model?: string } | undefined>;
}

export interface CodexSkill {
  name: string;
  description: string;
  path: string;
  scope: string;
}

export interface CodexSessionEvents {
  readonly hasProcess?: boolean;
  onNotification(method: string, params: Rec): void;
  /**
   * 返回 false 表示不处理，由调用方回错误。`childThreadId`：请求来自这个会话的子 agent thread
   * （引擎按归属表转来），卡片挂在本会话，回复与撤销仍按子 thread 的请求处理
   */
  onServerRequest(
    id: unknown,
    method: string,
    params: Rec,
    reply: (result: unknown) => void,
    childThreadId?: string,
    /** 引擎给的到达序号（见 CodexSessionClient.requestSeq） */
    seq?: number,
  ): boolean;
  /** 子 agent thread 的通知（引擎按归属表转来）：只更新卡片与审批，不动本会话的轮 */
  onChildNotification?(childThreadId: string, method: string, params: Rec): void;
  /** turnId 是不是本会话当前的轮（子 turn 的 rootTurnId 认亲用） */
  ownsTurn?(turnId: string): boolean;
  /** 子 agent 当前状态（读历史时校正派生卡用） */
  childStates?(): ReadonlyMap<string, SubagentState>;
  onExit(): void;
}

export interface CodexSessionOptions {
  sessionId: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  engineMode?: string | undefined;
  effort?: string | undefined;
  /** true = 磁盘上已有的 thread，要先 thread/resume；false = 刚 thread/start 的，已加载 */
  resume: boolean;
  client: CodexSessionClient;
  initialSettings?: Rec | undefined;
  /** Require the acknowledged settings before sending a managed prompt. */
  strictSettings?: boolean;
  beforePrompt?: () => void;
  onTokenUsage?: (usage: unknown) => void;
  emit: (body: EventBody) => void;
  onMeta?: ((meta: SessionRuntimeMeta) => void) | undefined;
  onIdle?: (() => void) | undefined;
  log?: ((line: string) => void) | undefined;
  now?: () => number;
}

interface PendingApproval {
  requestId: string;
  rpcId: unknown;
  /** 请求所属的 thread（本会话，或它的子 agent thread）与 turn：撤销按它们判断 */
  threadId: string;
  turnId: string | undefined;
  /** 来自子 agent：它的派生卡 id（permission.request 的 parentToolUseId） */
  parentToolUseId: string | undefined;
  /** 来自子 agent 但对不上派生卡：子 thread id（permission.request 的 subagentId） */
  subagentId: string | undefined;
  /** 已了结记录的键（见 #handled） */
  key: string;
  toolName: string;
  input: Record<string, unknown>;
  requestedAt: number;
  options: PermissionOption[];
  decide: (verdict: 'allow' | 'deny', optionId: string | undefined) => unknown;
  reply: (result: unknown) => void;
}

/** 本会话时间线上的一张子 agent 派生卡 */
interface ChildAgent {
  cardId: string;
  argSummary: string;
  info: SubagentInfo;
  /** 已去查过昵称 / 角色（只查一次） */
  described: boolean;
}

/** 子 agent 记录上限（超了丢最早的） */
const MAX_CHILD_AGENTS = 200;
const TURN_STATUS_PAGE = 4;

/** 审批请求属于哪个 thread / turn，来自子 agent 时挂哪张派生卡 */
interface RequestOrigin {
  threadId: string;
  turnId: string | undefined;
  parentToolUseId: string | undefined;
  subagentId: string | undefined;
  key: string;
  /** 已被停止取消：不发布卡片，直接回拒绝 */
  cancelled: boolean;
}

/** 已了结请求 / 已结束轮记录的上限 */
const MAX_HANDLED = 500;
/** 改文件审批缺 diff 时补读子 thread item 的等待上限 */
const DIFF_LOOKUP_TIMEOUT_MS = 3_000;
/** 补不到 diff 时卡上显示的说明（只给拒绝） */
const NO_PREVIEW = '（无法预览改动内容：没有收到这次改动的详情，只能拒绝）';

const ALLOW_ONCE: PermissionOption = { id: 'accept', label: '批准', kind: 'allow_once' };
const ALLOW_SESSION: PermissionOption = { id: 'acceptForSession', label: '本会话都批准', kind: 'allow_session' };
const DENY: PermissionOption = { id: 'decline', label: '拒绝', kind: 'reject' };

/** Codex 给的可选决定 → trine 的选项；只认识的才显示，带修改策略的先不给 */
function optionsFrom(available: unknown): PermissionOption[] {
  if (!Array.isArray(available)) return [ALLOW_ONCE, ALLOW_SESSION, DENY];
  const out = [ALLOW_ONCE, ALLOW_SESSION, DENY].filter((o) => available.includes(o.id));
  // 协议变了也要能批准和拒绝
  if (!out.some((o) => o.kind === 'reject')) out.push(DENY);
  if (!out.some((o) => o.kind !== 'reject')) out.unshift(ALLOW_ONCE);
  return out;
}

function terminalTurn(status: unknown): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

function errorKind(info: unknown): 'quota' | 'auth' | 'config' | 'other' {
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded' || info === 'sessionBudgetExceeded') return 'quota';
  if (info === 'unauthorized') return 'auth';
  if (info === 'modelNotFound' || info === 'badRequest') return 'config';
  return 'other';
}

/** 压缩不是消息：Codex 有单独的接口。带参数时当普通消息，因为接口不接受压缩指引 */
const COMPACT_COMMAND = '/compact';
/** 消息开头的 `/name` 或 `$name`（路径如 /tmp/x 不算：名字后面必须是空白或结尾） */
const SKILL_INVOCATION = /^[/$]([A-Za-z0-9_:.-]+)(?=\s|$)/;
/** thread 级错误里表示「旧格式 thread 没有这个接口」 */
const METHOD_NOT_FOUND = -32601;

function rewindFail(code: RewindErrorCode, message: string): RewindFailure {
  return { ok: false, error: { code, message: toSingleLine(message, 300) } };
}

/** 带附件的内容（Claude 的内容块）→ Codex 的 UserInput */
export function toUserInput(text: string, prepared: PreparedInput['content'] | undefined): unknown[] {
  const textInput = (value: string): Rec => ({ type: 'text', text: value, text_elements: [] });
  if (prepared === undefined || typeof prepared === 'string') return [textInput(prepared ?? text)];
  const out: unknown[] = [];
  for (const block of prepared as unknown[]) {
    if (!isRecord(block)) continue;
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      out.push(textInput(block['text']));
    } else if (block['type'] === 'image' && isRecord(block['source'])) {
      const { media_type: media, data } = block['source'];
      if (typeof media === 'string' && typeof data === 'string') out.push({ type: 'image', url: `data:${media};base64,${data}` });
    }
  }
  return out.length === 0 ? [textInput(text)] : out;
}

export class CodexSession implements EngineSession, CodexSessionEvents, CodexGoalSession {
  readonly sessionId: string;
  readonly #client: CodexSessionClient;
  readonly #emit: (body: EventBody) => void;
  readonly #onMeta: ((meta: SessionRuntimeMeta) => void) | undefined;
  readonly #onIdle: (() => void) | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #queue: InputQueue;
  readonly #heartbeat: Heartbeat;

  /** 这几个 Map 按轮清空 */
  readonly #pending = new Map<string, PendingApproval>();
  readonly #inFlightTools = new Map<string, number>();
  /** 改文件审批的请求里没有 diff，要从 item/started 取 */
  readonly #fileChanges = new Map<string, Rec>();
  /** 子 agent thread 的改文件 item（按子 thread 的轮清，不随本会话的轮清） */
  readonly #childFileChanges = new Map<string, Rec>();
  /**
   * 子 agent（直接子 thread）→ 它在本会话时间线上的派生卡。子 thread 的动态只更新这张卡的
   * subagent 信息（重发 tool.start），不另出卡；跨轮保留（子 agent 可能比派生它的轮活得久）
   */
  readonly #childAgents = new Map<string, ChildAgent>();
  /** 孙辈及更深的 thread → 它所属的直接子 thread（审批卡的来源标注用） */
  readonly #descendants = new Map<string, string>();
  /** 子 thread 正在进行的 turn（停止时按它中断；turn/completed 时删） */
  readonly #childTurns = new Map<string, string>();
  /**
   * app-server 进程代际：进程退出加一。请求 id 只在一个连接内唯一，新进程会复用同样的 id，
   * 所以已处理记录、已结束的轮都按代际隔离（评审 高1 / 中3）
   */
  #procGen = 0;
  /** 派生卡注册前就到了的子 thread 状态（见 #noteChildState） */
  readonly #earlyStates = new Map<string, SubagentState>();
  /** 停止代际：每次停止加一。停止之前到达、停止之后才查完的请求按停止处理（评审复审 部分4 / 新中1） */
  #stopGen = 0;
  /** 停止时引擎已收到的服务端请求序号：序号不大于它的请求是停止前到的（归属查询中的那种） */
  #stopBarrier = 0;
  /** 补读 diff 中的请求（键见 #handled）→ 所属 thread / turn */
  readonly #lookups = new Map<string, { threadId: string; turnId: string | undefined }>();
  /**
   * 已了结的请求（代际 + thread + 请求 id）→ 当时的回复（被撤销 / 作废的为 null）。同一请求
   * 再到达（重放）不再进 pending：答过的照原样再回一次，撤销过的不理（评审 中3）
   */
  readonly #handled = new Map<string, unknown>();
  /** 已结束的子 thread 轮（代际 + thread + turn）：之后才到的这一轮的请求 Codex 已不在等 */
  readonly #endedTurns = new Set<string>();

  readonly permissions = {
    snapshot: (): readonly PendingPermissionSnapshot[] =>
      [...this.#pending.values()].map((p) => ({
        requestId: p.requestId,
        toolName: p.toolName,
        input: p.input,
        requestedAt: p.requestedAt,
        options: p.options,
        // 重连补发时来源不能丢（评审 中8）
        ...(p.parentToolUseId === undefined ? {} : { parentToolUseId: p.parentToolUseId }),
        ...(p.subagentId === undefined ? {} : { subagentId: p.subagentId }),
      })),
  };

  #state: SessionState = 'idle';
  #cwd: string;
  #model: string;
  /** 用户明确选的模式，才会传给 Codex 覆盖；没选过就不传 */
  #mode: CodexModeId | undefined;
  /** thread 自己的设置对应哪一档，只用来显示 */
  #reportedMode: CodexModeId | undefined;
  #legacyMode: PermissionMode;
  /** 用户明确选的推理强度，才会传给 Codex 覆盖 */
  #effort: string | undefined;
  /** thread 自己的推理强度，只用来显示 */
  #reportedEffort: string | undefined;
  #context: ContextUsage | undefined;
  #loaded: boolean;
  #lastActivityAt: number;
  #turnId: string | undefined;
  /** 这一轮还在进行（含 turn/start 的 await 期间）*/
  #running = false;
  /** 已计入排空、尚未提交给 Codex。本地准备期间到达的轮次不属于这条消息。 */
  #preparing: string | undefined;
  /** 收到自主轮的起止事件也得等在途的 thread/resume 收尾，不能同时加载两次。 */
  #resuming: { settled?: SessionState } | undefined;
  #unconfirmedActive = false;
  #settingsRevision = 0;
  #settingsNotices = 0;
  #stopping = false;
  #closed = false;
  #turnStartedAt = 0;
  #toolCount = 0;
  #permissionCount = 0;
  #firstPrompt: string | undefined;
  /** 每轮结束加一：await 回来发现代际变了，说明那一轮已结束（退出、关闭），不能再动状态 */
  #generation = 0;
  readonly #goal: GoalChannel;
  #settings: Rec | undefined;
  #goalFenced = false;
  #localFence = false;
  #goalRevision = 0;
  #controls: Promise<void> = Promise.resolve();
  #controlling = 0;
  #stagingGoal = false;
  #hasTurn = false;
  #steering = false;
  /** 这些消息只能追加给授权的活动 Goal，绝不能降级成普通 turn/start。 */
  readonly #goalInputs = new Set<string>();
  #reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  #interrupting: string | undefined;
  #turnRevision = 0;

  readonly #strictSettings: boolean;
  readonly #beforePrompt?: () => void;
  #strictConflict = false;
  // A complete turn can arrive in the same transport batch as turn/start.
  // Wait for the RPC reply before trusting the turn ID of the notifications.
  #strictPending?: { completed?: Rec };
  #strictModel?: string;
  #strictEffort?: string;
  readonly #onTokenUsage: CodexSessionOptions['onTokenUsage'];

  constructor(options: CodexSessionOptions) {
    this.#strictSettings = options.strictSettings === true;
    this.#beforePrompt = options.beforePrompt;
    this.#onTokenUsage = options.onTokenUsage;
    this.sessionId = options.sessionId;
    this.#client = options.client;
    this.#emit = options.emit;
    this.#onMeta = options.onMeta;
    this.#onIdle = options.onIdle;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#queue = new InputQueue({ now: this.#now });
    this.#heartbeat = new Heartbeat({ emit: this.#emit, now: this.#now });
    this.#cwd = options.cwd;
    this.#model = options.model;
    this.#mode = isCodexMode(options.engineMode) ? options.engineMode : undefined;
    this.#legacyMode = this.#mode === undefined ? options.permissionMode : legacyFromMode(this.#mode);
    this.#effort = options.effort === 'persistent' ? options.effort : this.#supportedEffort(options.effort);
    this.#loaded = !options.resume;
    this.#settings = options.initialSettings;
    if (this.#strictSettings && !options.resume) this.#pinSettings(options.initialSettings);
    this.#goal = new GoalChannel(this.sessionId, this.#client, (goal) => this.#goalChanged(goal));
    this.#lastActivityAt = this.#now();
    this.#client.attach(this.sessionId, this);
  }

  get state(): SessionState {
    return this.#state;
  }
  get costUsd(): number {
    return 0;
  }
  get lastActivityAt(): number {
    return this.#lastActivityAt;
  }
  get queueLength(): number {
    return this.#queue.length;
  }
  get hasProcess(): boolean {
    return this.#loaded;
  }
  get bgRunningCount(): number {
    return this.#childTurns.size;
  }
  get permissionMode(): PermissionMode {
    return this.#legacyMode;
  }
  /** 用户选的推理强度，要持久化的是它；thread 自己的只显示（meta().effort），不能变成覆盖 */
  get effort(): string | undefined {
    return this.#effort;
  }

  meta(): SessionRuntimeMeta {
    return {
      sessionId: this.sessionId,
      state: this.#state,
      costUsd: 0,
      lastActivityAt: this.#lastActivityAt,
      cwd: this.#cwd,
      model: this.#model,
      permissionMode: this.#legacyMode,
      ...((this.#mode ?? this.#reportedMode) === undefined ? {} : { engineMode: (this.#mode ?? this.#reportedMode)! }),
      ...((this.#effort ?? this.#reportedEffort) === undefined ? {} : { effort: (this.#effort ?? this.#reportedEffort)! }),
      ...(this.#state === 'waiting_permission' && this.#pending.size > 0 ? { waitingFor: 'permission' as const } : {}),
      ...(this.#context === undefined ? {} : { context: this.#context }),
      ...(this.#firstPrompt === undefined ? {} : { firstPrompt: this.#firstPrompt }),
    };
  }

  bgTasks(): BgTask[] {
    return [];
  }

  async stopBgTask(): Promise<StopBgTaskResult> {
    return { ok: false, code: 'not_found', message: '这个引擎没有后台任务' };
  }

  observeGoal(handler: (event: CodexGoalEvent) => void): () => void {
    return this.#goal.observe(handler);
  }

  getGoal(): Promise<CodexGoal | null> {
    return this.#goal.sync();
  }

  /** 运行授权与磁盘目标分开：例如重启后仅查看 active 目标不能加载它。 */
  get #activeGoal(): boolean {
    return this.#loaded && !this.#goalFenced && this.#goal.current?.status === 'active';
  }

  #goalChanged(goal: CodexGoal | null): void {
    if (!this.#activeGoal) this.#cancelGoalInputs();
    if (this.#closed || !this.#loaded) return;
    this.#touch();
    if (goal?.status === 'active' && !this.#goalFenced) {
      if (this.#pending.size === 0) this.#setState('running');
    } else if (!this.#running && !this.#controlling && this.#state === 'running') {
      this.#setState(this.#goalFenced ? 'stopped' : 'idle');
      this.#continueOrIdle();
    }
  }

  /** 所有可能写目标的操作串行。pause/clear 发起时立即设停止屏障，等待中的激活也必须重检。 */
  #control<T>(run: (check: () => void) => Promise<T>, activate = false): Promise<T> {
    const revision = this.#goalRevision;
    const settings = this.#settingsRevision;
    const proc = this.#procGen;
    const check = () => {
      if (this.#closed || proc !== this.#procGen || (activate && (revision !== this.#goalRevision || settings !== this.#settingsRevision)))
        throw new AppServerError('会话进程已变化或目标已停止');
    };
    this.#controlling++;
    if (activate && this.#pending.size === 0) this.#setState('running');
    const promise = this.#controls.then(async () => {
      check();
      try { return await run(check); }
      catch (error) {
        // Never issue a Goal write against a replacement, even to pause it.
        // Interrupt our own turns and reject any that arrive late.
        if (activate && error instanceof GoalConflictError) await this.fenceGoal().catch(() => {});
        throw error;
      }
    }).finally(() => {
      this.#controlling--;
      if (!this.#closed && !this.#controlling && !this.#running && !this.#activeGoal) {
        if (this.#state === 'running') this.#setState(this.#goalFenced ? 'stopped' : 'idle');
        this.#continueOrIdle();
      }
    });
    this.#controls = promise.then(() => {}, () => {});
    return promise;
  }

  // The controller uses a fresh connection for each turn. Even a later valid
  // notification cannot erase a period spent with a different authorization.
  #pinSettings(settings: Rec | undefined): void {
    this.#strictModel = str(settings?.['model']);
    this.#strictEffort = str(settings?.['reasoningEffort'] ?? settings?.['effort']);
    if (!this.#strictModel || !this.#matchesSettings(settings)) this.#strictConflict = true;
  }

  #matchesSettings(settings: Rec | undefined): boolean {
    if (this.#strictSettings && (this.#strictConflict ||
        (this.#strictModel && settings?.['model'] !== this.#strictModel) ||
        (this.#strictEffort && (settings?.['reasoningEffort'] ?? settings?.['effort']) !== this.#strictEffort))) return false;
    if (!settings || !this.#mode || modeFromThreadResponse(settings) !== this.#mode) return false;
    if (this.#strictSettings) {
      for (const sandbox of [settings['sandbox'], settings['sandboxPolicy']]) {
        if (sandbox === undefined) continue;
        if (!isRecord(sandbox)) return false;
        if (this.#mode === 'full') {
          if (sandbox['type'] !== 'dangerFullAccess' || sandbox['networkAccess'] === false) return false;
        } else if (sandbox['type'] !== 'readOnly' || sandbox['networkAccess'] !== false) return false;
      }
    }
    const reviewer = settings['approvalsReviewer'];
    if (this.#mode === 'workspace-auto-review' ? reviewer !== 'auto_review' && reviewer !== 'guardian_subagent' : reviewer !== 'user') return false;
    if (settings['cwd'] !== this.#cwd) return false;
    if (this.#model !== CODEX_DEFAULT_MODEL && this.#model !== '' && settings['model'] !== this.#model) return false;
    if (this.#effort === 'persistent' && !this.#client.effortsOf(str(settings['model']) ?? this.#model)?.efforts.includes('persistent')) return false;
    return this.#effort === undefined || this.#effort === (settings['reasoningEffort'] ?? settings['effort']);
  }

  async #assertGoalMode(): Promise<void> {
    if (!this.#mode) throw new AppServerError('请先明确选择长时任务的权限模式');
    if (this.#effort === 'persistent') await this.#client.requirePersistent(this.#model);
  }

  /** 已加载的 thread 直接 resume 会忽略覆盖。新建未发过消息的 thread 先用 paused 目标落盘。 */
  async #prepareGoal(patch: GoalPatch, origin: GoalOrigin, check: () => void, expected?: CodexGoal | null) {
    await this.#assertGoalMode();
    check();
    if (this.#running || this.#resuming || this.#unconfirmedActive || this.#pending.size || this.#childTurns.size)
      throw new AppServerError('请先暂停正在执行的任务');
    if (this.#loaded && this.#matchesSettings(this.#settings)) return expected;
    let prior = await this.#goal.readStable(expected);
    check();
    if (prior?.status === 'active') throw new AppServerError('这个会话有活动目标，请先核对后恢复或暂停');
    if (this.#loaded) {
      if (!prior && !this.#hasTurn) {
        if (!patch.objective) throw new AppServerError('请先设置目标');
        this.#stagingGoal = true;
        try {
          const staged = await this.#goal.set({ ...patch, status: 'paused' }, origin, false);
          if (staged.status !== 'paused' || staged.objective !== patch.objective ||
              (patch.tokenBudget !== undefined && patch.tokenBudget !== staged.tokenBudget)) throw new GoalConflictError();
          prior = staged;
        } finally { this.#stagingGoal = false; }
        check();
      }
      await this.#client.call('thread/unsubscribe', { threadId: this.sessionId });
      this.#loaded = false;
      check();
      // Unsubscribing releases the writer. A new active goal would start
      // immediately on resume, before the following set could reject it.
      await this.#goal.readStable(prior);
      check();
    }
    await this.#ensureLoaded('inactive', check);
    check();
    return prior;
  }

  setGoal(patch: GoalPatch, origin: GoalOrigin, guard?: GoalActivation): Promise<CodexGoal> {
    return this.#control(async (checkSession) => {
      const check = () => { checkSession(); guard?.check?.(); };
      const prior = await this.#prepareGoal(patch, origin, check, guard?.expected);
      if (prior !== undefined) await this.#goal.readStable(prior);
      check();
      if (!this.#matchesSettings(this.#settings)) throw new AppServerError('激活前会话设置与授权不符');
      this.#goalFenced = false;
      this.#localFence = false;
      this.#stopping = false;
      const goal = await this.#goal.set(patch, origin);
      if ((prior && prior.createdAt !== goal.createdAt) ||
          (patch.objective !== undefined && goal.objective !== patch.objective) ||
          (patch.tokenBudget !== undefined && goal.tokenBudget !== patch.tokenBudget)) throw new GoalConflictError();
      check();
      if (!this.#matchesSettings(this.#settings)) throw new AppServerError('激活时会话设置与授权不符');
      return goal;
    }, true);
  }

  /** 已由管理器核实自动恢复授权。只续接 active，避免用 set 篡改其他写入者的目标。 */
  recoverGoal(guard?: GoalActivation): Promise<CodexGoal | null> {
    return this.#control(async (checkSession) => {
      const check = () => { checkSession(); guard?.check?.(); };
      await this.#assertGoalMode();
      check();
      const saved = await this.#goal.readStable(guard?.expected);
      check();
      if (saved?.status !== 'active') {
        this.#goal.update(saved);
        return saved;
      }
      if (this.#loaded && !this.#matchesSettings(this.#settings)) throw new AppServerError('请暂停并核对执行设置后再恢复');
      this.#goalFenced = false;
      this.#localFence = false;
      this.#stopping = false;
      if (!this.#loaded) await this.#ensureLoaded('active', check, saved);
      const latest = await this.reconcileGoal();
      if (!latest || !sameGoalBinding(saved, latest)) throw new GoalConflictError();
      check();
      if (!this.#matchesSettings(this.#settings)) throw new AppServerError('恢复时会话设置与授权不符');
      return latest;
    }, true);
  }

  /** 不等候可能卡住的目标读取。仍须立即拒绝审批和中断已知轮次，迟到的轮次也不能放行。 */
  fenceGoal(): Promise<void> {
    this.#goalFenced = true;
    this.#localFence = true;
    this.#goalRevision++;
    return this.#stopTurns();
  }

  get needsGoalRelease(): boolean {
    return this.#localFence || (this.#goalFenced && !!this.#goal.current);
  }

  releaseEmptyGoal(): Promise<void> {
    const revision = this.#goalRevision;
    return this.#control(async (check) => {
      const checkIdle = () => {
        check();
        if (revision !== this.#goalRevision || this.#controlling !== 1 || this.#running || this.#resuming ||
            this.#unconfirmedActive || this.#childTurns.size ||
            this.#pending.size || this.#lookups.size || this.#steering || this.#queue.length ||
            this.#state === 'running' || this.#state === 'waiting_permission')
          throw new AppServerError('会话仍在执行或停止状态已变化，请稍后重试');
      };
      checkIdle();
      await this.#goal.confirmEmpty();
      checkIdle();
      if (this.#goal.current !== null) throw new AppServerError('原生目标已变化，请重新核对');
      // 和 clearGoal 同样保留迟到轮次的停止屏障，由下一条明确的普通消息重新开轮。
      this.#localFence = false;
    });
  }

  /** 不能用 thread/read 的 notLoaded 判断另一个进程是否持有它。原生没有目标版本条件写入，写前必须再比对。 */
  #stopGoal<T>(origin: GoalOrigin, expected: CodexGoal | undefined, change: (saved: CodexGoal | null) => Promise<T>): Promise<T> {
    this.#goalFenced = true;
    this.#goalRevision++;
    return this.#control(async (check) => {
      let release: (() => void) | undefined;
      try {
        // user 会由 Codex 自己获取 writer 并记录用户指令；替它持锁会导致它误判已有其他进程。
        // automatic 不记录用户指令，必须由调用者保证独占，不能用伪造 user 来源代替。
        if (!this.#loaded && origin !== 'user') {
          if (!this.#client.lockOfflineGoal) throw new AppServerError('无法确认 Codex 写入权限');
          release = await this.#client.lockOfflineGoal(this.sessionId);
          check();
        }
        const saved = await this.#goal.readStable();
        check();
        if (saved && expected && !sameGoalBinding(saved, expected))
          throw new AppServerError('原生目标已变化，未修改目标');
        return await change(saved);
      } catch (err) {
        this.#localFence = true;
        throw err;
      } finally {
        try { release?.(); }
        finally { await this.#stopTurns(); }
      }
    });
  }

  pauseGoal(origin: GoalOrigin, expected?: CodexGoal): Promise<void> {
    return this.#stopGoal(origin, expected, async (saved) => {
      if (saved?.status === 'active') {
        const paused = await this.#goal.set({ status: 'paused' }, origin);
        if (paused.status === 'active') throw new AppServerError('Codex 未暂停目标');
      } else this.#goal.update(saved);
    });
  }

  clearGoal(origin: GoalOrigin, expected?: CodexGoal): Promise<boolean> {
    return this.#stopGoal(origin, expected, async (saved) => {
      if (!saved) this.#goal.update(null);
      const cleared = saved ? await this.#goal.clear(origin) : false;
      if (this.#goal.current === null) this.#localFence = false;
      return cleared;
    });
  }

  async reconcileGoal(): Promise<CodexGoal | null> {
    await this.#goal.sync();
    if (this.#loaded && !this.#closed) {
      await this.#reconcileTurns();
      await this.#reconcileChildren();
    }
    return this.#goal.current ?? null;
  }

  send(clientMsgId: string, text: string, prepared?: PreparedInput): { duplicate: boolean; uuid?: string } {
    this.#touch();
    if (this.#localFence || (!this.#activeGoal && (this.#goal.observed || this.#controlling)) || (this.#goalFenced && this.#goal.current)) {
      this.#emit({ type: 'input.rejected', clientMsgId, reason: '目标正在暂停、收尾或恢复，请核对任务状态后再追加指令' });
      return { duplicate: false };
    }
    // 停止还在进行时（turn id 没到、中断没回）不能撤销它，否则原来那一轮会接着跑
    if (!this.#running && !this.#unconfirmedActive) this.#stopping = false;
    const result = this.#queue.enqueue(clientMsgId, text, prepared?.content);
    if (result.duplicate) {
      this.#emit({ type: 'input.queued', clientMsgId });
      return { duplicate: true };
    }
    if (this.#activeGoal) this.#goalInputs.add(clientMsgId);
    this.#attachments.set(clientMsgId, { attachments: prepared?.attachments ?? [], cli: !!prepared?.cliId });
    if (this.#running || this.#activeGoal || this.#controlling || this.#resuming || this.#unconfirmedActive) {
      this.#emit({ type: 'input.queued', clientMsgId });
      void this.#steer();
    } else void this.#runNext();
    return { duplicate: false };
  }

  readonly #attachments = new Map<string, { attachments: PreparedInput['attachments']; cli: boolean }>();

  /** 消息按提交时的设置授权。不能把排队中的脚本或其他设备的消息带到新目录或新权限下。 */
  #settingsChanged(): void {
    this.#settingsRevision++;
    this.#cancelQueued('会话设置已变化');
  }

  #cancelQueued(why: string): void {
    const dropped = this.#queue.clear();
    for (const { clientMsgId } of dropped) {
      this.#attachments.delete(clientMsgId);
      this.#goalInputs.delete(clientMsgId);
      // 已入去重表的消息需要让客户端使用新 ID 重发，不能回 input.rejected。
      this.#emit({ type: 'input.cancelled', clientMsgId, reason: 'stopped' });
    }
    if (dropped.length) this.#emit({
      type: 'error.transient', attempt: 1, reason: `${why}，${dropped.length} 条排队消息未发送，请核对后重新发送`,
    });
  }

  recall(clientMsgId: string): boolean {
    this.#touch();
    if (!this.#queue.recall(clientMsgId)) return false;
    this.#goalInputs.delete(clientMsgId);
    this.#attachments.delete(clientMsgId);
    this.#emit({ type: 'input.cancelled', clientMsgId, reason: 'recalled' });
    return true;
  }

  #cancelGoalInputs(): void {
    for (const clientMsgId of this.#goalInputs) {
      if (!this.#queue.recall(clientMsgId)) continue;
      this.#attachments.delete(clientMsgId);
      this.#emit({ type: 'input.cancelled', clientMsgId, reason: 'stopped' });
    }
    this.#goalInputs.clear();
  }

  /** 不把活跃目标的追加指令变成第二个写入者。只向已知的当前轮 steer，轮间先排队。 */
  async #steer(): Promise<void> {
    if (!this.#activeGoal || !this.#turnId || this.#steering || this.#closed || this.#stopping) return;
    const next = this.#queue.items[0];
    if (!next || !this.#goalInputs.has(next.clientMsgId)) return;
    this.#steering = true;
    try {
      const input = await this.#withSkill(toUserInput(next.text, next.content));
      if (this.#queue.items[0] !== next || !this.#activeGoal || this.#closed || this.#stopping || !this.#turnId) return;
      const turnId = this.#turnId;
      this.#queue.takeNext();
      this.#goalInputs.delete(next.clientMsgId);
      const prepared = this.#attachments.get(next.clientMsgId);
      this.#attachments.delete(next.clientMsgId);
      try {
        const result = await this.#client.call('turn/steer', {
          threadId: this.sessionId, expectedTurnId: turnId, clientUserMessageId: next.clientMsgId, input,
        });
        if (!isRecord(result) || result['turnId'] !== turnId) throw new AppServerError('Codex 返回了不同的轮次');
        this.#emit({
          type: 'user.message', messageId: next.clientMsgId, clientMsgId: next.clientMsgId, text: next.text,
          ...(prepared?.cli && { origin: 'cli' as const }),
          ...(prepared?.attachments.length ? { attachments: prepared.attachments } : {}),
        });
      } catch {
        // 轮次可能刚切换，也可能仅回包丢失。不能盲目重发有副作用的指令。
        this.#emit({ type: 'input.rejected', clientMsgId: next.clientMsgId, reason: '追加指令未获确认，请先查看会话再决定是否重发' });
      }
    } finally {
      this.#steering = false;
      if (this.#queue.length) void this.#steer();
    }
  }

  #beginTurn(): void {
    this.#touch();
    this.#running = true;
    this.#queue.setRunning(true);
    this.#turnId = undefined;
    this.#turnStartedAt = this.#now();
    this.#toolCount = 0;
    this.#permissionCount = 0;
  }

  #cancelPreparing(reason: 'stopped' | 'closed' = 'stopped'): void {
    if (this.#preparing === undefined) return;
    const clientMsgId = this.#preparing;
    this.#preparing = undefined;
    this.#emit({ type: 'input.cancelled', clientMsgId, reason });
  }

  #turnStarted(id: string, alreadyEnded = false): void {
    if (this.#closed || !id || this.#endedTurns.has(this.#turnKey(this.sessionId, id))) return;
    if (this.#turnId === id) return;
    if (this.#turnId !== undefined) {
      // 看见新轮却没看到上一轮结束，或是迟到的旧 started。查询当前轮，不能直接换掉中断目标。
      this.#scheduleReconcile();
      return;
    }
    this.#clearReconcile();
    this.#hasTurn = true;
    this.#unconfirmedActive = false;
    if (this.#preparing !== undefined) {
      // 另一轮已在运行。跟踪它，撤销尚未发出的输入，不能重复 turn/start 或自动把消息转给它。
      this.#cancelPreparing();
      this.#generation++;
      const reason = 'Codex 正在处理另一轮，本条消息未发送，请核对后重新发送';
      this.#emit({ type: 'error.transient', attempt: 1, reason });
    }
    if (!this.#running) {
      this.#beginTurn();
      this.#heartbeat.start();
      if (this.#pending.size) this.#heartbeat.setPhase('wait');
      this.#setState(this.#pending.size ? 'waiting_permission' : 'running');
    }
    this.#turnId = id;
    this.#goal.emit({ type: 'started', turnId: id });
    if (alreadyEnded) return;
    if (this.#stopping || this.#goalFenced) {
      this.#stopping = true;
      void this.#interrupt();
    } else void this.#steer();
  }

  #rememberEnd(threadId: string, id: string): void {
    this.#endedTurns.add(this.#turnKey(threadId, id));
    while (this.#endedTurns.size > MAX_HANDLED) this.#endedTurns.delete(this.#endedTurns.values().next().value!);
  }

  #clearReconcile(): void {
    if (this.#reconcileTimer !== undefined) clearTimeout(this.#reconcileTimer);
    this.#reconcileTimer = undefined;
  }

  #scheduleReconcile(attempt = 0): void {
    if (this.#reconcileTimer !== undefined || this.#closed) return;
    // status 通知一般比同一轮的 started/completed 先到，等配套通知，不为每一轮多读历史。
    this.#reconcileTimer = setTimeout(() => {
      this.#reconcileTimer = undefined;
      void this.#reconcileTurns().catch(() => {}).finally(() => {
        if (!this.#unconfirmedActive || this.#closed) return;
        if (attempt < 4) this.#scheduleReconcile(attempt + 1);
        else this.#emit({ type: 'error.transient', attempt: attempt + 1, reason: '仍无法确认 Codex 轮次，已保留运行状态。可点停止重新核对' });
      });
    }, 250 * 2 ** attempt);
    this.#reconcileTimer.unref?.();
  }

  async #turnSummaries(threadId: string): Promise<Rec[]> {
    const response = await this.#client.call('thread/turns/list', { threadId, limit: TURN_STATUS_PAGE, sortDirection: 'desc', itemsView: 'summary' });
    if (!isRecord(response) || !Array.isArray(response['data'])) throw new AppServerError('Codex 没有返回轮次状态');
    return response['data'].filter(isRecord);
  }

  /** 跟踪的轮次已不在最近一页，且整页都已结束时，再核对实时状态。不能据此推断执行成功。 */
  async #idleBeyondPage(threadId: string, turns: Rec[]): Promise<boolean> {
    if (turns.length < TURN_STATUS_PAGE || !turns.every((t) => str(t['id']) && terminalTurn(t['status']))) return false;
    return this.#threadIdle(threadId);
  }

  async #threadIdle(threadId: string): Promise<boolean> {
    const response = await this.#client.call('thread/read', { threadId, includeTurns: false }).catch(() => undefined);
    const thread = isRecord(response) ? response['thread'] : undefined;
    return isRecord(thread) && thread['id'] === threadId && isRecord(thread['status']) && thread['status']['type'] === 'idle';
  }

  /** 中断回包并非子轮结束。每次轮询核对至多八个子轮，未能核实的保留 busy，避免误验收或重启。 */
  async #reconcileChildren(): Promise<void> {
    if (this.#closed || !this.#loaded) return;
    const proc = this.#procGen;
    await Promise.all([...this.#childTurns].slice(0, 8).map(async ([threadId, turnId]) => {
      this.#childTurns.delete(threadId);
      this.#childTurns.set(threadId, turnId);
      const turns = await this.#turnSummaries(threadId).catch(() => []);
      if (proc !== this.#procGen || this.#closed || this.#childTurns.get(threadId) !== turnId) return;
      const turn = turns.find((t) => t['id'] === turnId);
      if (turn && terminalTurn(turn['status'])) this.onChildNotification(threadId, 'turn/completed', { turn });
      const active = turns.find((t) => t['status'] === 'inProgress');
      if (!turn && (active || await this.#idleBeyondPage(threadId, turns))) {
        if (proc !== this.#procGen || this.#closed || this.#childTurns.get(threadId) !== turnId) return;
        this.#endChildTurn(threadId, turnId, 'unknown');
      }
      if (active && active['id'] !== turnId) this.onChildNotification(threadId, 'turn/started', { turn: active });
    }));
  }

  async #reconcileTurns(): Promise<void> {
    const generation = this.#generation;
    const id = this.#turnId;
    const proc = this.#procGen;
    const revision = this.#turnRevision;
    const stale = () => this.#closed || !this.#loaded || generation !== this.#generation || id !== this.#turnId ||
      proc !== this.#procGen || revision !== this.#turnRevision;
    const turns = await this.#turnSummaries(this.sessionId);
    if (stale()) return;
    const current = turns.find((t) => t['id'] === id);
    const active = turns.find((t) => t['status'] === 'inProgress');
    const runningId = active && str(active['id']);
    // active 和 turns 列表可能短暂不同步。确认空闲之前保留忙碌，也不能在旧轮收尾时抢在新轮前发出队列。
    if (this.#unconfirmedActive && !runningId && (!await this.#threadIdle(this.sessionId) || stale())) return;
    this.#unconfirmedActive = !!runningId && runningId !== id;
    if (id && !current && !runningId && await this.#idleBeyondPage(this.sessionId, turns)) {
      if (stale()) return;
      this.#endTurn();
    }
    if (id && current && terminalTurn(current['status'])) this.#turnCompleted(current);
    if (runningId) {
      if (id && !current && this.#turnId === id) {
        // 已落后超过一页，旧轮没有可核实的完成结果。只收掉它的工具和审批，不宣称成功。
        this.#endTurn();
      }
      this.#turnStarted(runningId);
    } else if (!this.#running && !this.#activeGoal && !this.#controlling && this.#state === 'running') {
      this.#heartbeat.stop();
      this.#setState(this.#goalFenced || this.#stopping ? 'stopped' : 'idle');
      this.#stopping = false;
      this.#continueOrIdle();
    }
  }

  async #runNext(): Promise<void> {
    if (this.#running || this.#closed || this.#activeGoal || this.#controlling || this.#resuming || this.#unconfirmedActive) return;
    const next = this.#queue.takeNext();
    if (next === undefined) return;
    this.#goalFenced = false;
    this.#beginTurn();
    this.#preparing = next.clientMsgId;
    const settings = this.#settingsRevision;
    const prepared = this.#attachments.get(next.clientMsgId);
    const attachments = prepared?.attachments ?? [];
    // 带附件就是普通消息：压缩接口不接受输入，附件会被吞掉
    const compact = next.text.trim() === COMPACT_COMMAND && attachments.length === 0;
    this.#attachments.delete(next.clientMsgId);
    let announced = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      this.#setState('running');
      this.#heartbeat.start();
    };
    const generation = this.#generation;
    const stale = (): boolean => generation !== this.#generation || this.#closed;
    const check = () => {
      if (stale() || this.#stopping) throw new AppServerError('本轮已停止');
      if (settings !== this.#settingsRevision || this.#activeGoal || this.#goalFenced || this.#localFence)
        throw new AppServerError('会话设置或目标已变化，本条消息未发送，请核对后重新发送');
      if (this.#effort === 'persistent') this.#client.assertPersistent(this.#model);
    };
    try {
      if (this.#effort === 'persistent' || !this.#loaded) announce();
      if (this.#effort === 'persistent') await this.#client.requirePersistent(this.#model);
      check();
      if (!this.#loaded) {
        this.#resuming = {};
        try {
          await this.#ensureLoaded(undefined, check);
        } finally {
          const { settled } = this.#resuming;
          this.#resuming = undefined;
          if (settled && !this.#closed && !this.#running) {
            this.#setState(settled);
            this.#continueOrIdle();
          }
        }
        check();
      }
      const preparedInput = compact ? [] : this.#withSkill(toUserInput(next.text, next.content));
      if (!Array.isArray(preparedInput)) announce();
      const input = Array.isArray(preparedInput) ? preparedInput : await preparedInput;
      check();
      if (this.#unconfirmedActive) {
        // active 先于 started 到达或 started 丢失。若查询也没有结论，保留忙碌状态，不能猜测空闲。
        await this.#reconcileTurns().catch(() => {});
        check();
        if (this.#unconfirmedActive) {
          this.#cancelPreparing();
          this.#running = false;
          this.#queue.setRunning(false);
          this.#scheduleReconcile();
          this.#emit({ type: 'error.transient', attempt: 1, reason: '无法确认 Codex 当前轮次，本条消息未发送，请核对后重新发送' });
          return;
        }
      }
      if (this.#strictSettings && !this.#matchesSettings(this.#settings))
        throw new AppServerError('主控会话设置未确认，已阻止执行');
      this.#beforePrompt?.();
      // 回显才是发送确认。准备失败的输入发 cancelled，让网页能以新 ID 重试。
      this.#preparing = undefined;
      this.#hasTurn = true;
      if (!compact) this.#firstPrompt ??= toSingleLine(next.text);
      this.#emit({
        type: 'user.message',
        ...(prepared?.cli && { origin: 'cli' as const }),
        messageId: next.clientMsgId,
        clientMsgId: next.clientMsgId,
        text: next.text,
        ...(attachments.length === 0 ? {} : { attachments }),
      });
      announce();
      if (compact) {
        // 回 {}，这一轮的 id 从 turn/started 来；之后和普通一轮一样以 turn/completed 结束
        await this.#client.call('thread/compact/start', { threadId: this.sessionId });
        if (stale()) return;
        if (this.#stopping) await this.#interrupt();
        return;
      }
      if (!this.#strictSettings) this.#settings = undefined; // 普通轮可能覆盖 thread 设置。下次开目标前重新验证。
      if (this.#strictSettings) this.#strictPending = {};
      const result = await this.#client.call('turn/start', {
        threadId: this.sessionId,
        clientUserMessageId: next.clientMsgId,
        cwd: this.#cwd,
        input,
        ...(this.#model === CODEX_DEFAULT_MODEL || this.#model === '' ? {} : { model: this.#model }),
        ...(this.#effort === undefined ? {} : { effort: this.#effort }),
        ...(this.#mode === undefined ? { approvalsReviewer: 'user' } : turnModeParams(this.#mode)),
      });
      if (stale()) return;
      const turn = isRecord(result) ? result['turn'] : undefined;
      const id = isRecord(turn) ? str(turn['id']) : undefined;
      if (this.#strictSettings && (!id || (this.#turnId !== undefined && id !== this.#turnId)))
        throw new AppServerError('主控轮次身份未确认');
      if (id !== undefined) this.#turnStarted(id);
      if (this.#strictPending) {
        const { completed } = this.#strictPending;
        this.#strictPending = undefined;
        if (completed) this.#turnCompleted(completed);
      }
    } catch (err) {
      // 这一轮已经结束了（比如进程退出时已报过），迟到的异常不能算到下一轮头上
      if (stale()) return;
      if (this.#stopping && this.#preparing) { this.#turnCompleted({ status: 'interrupted' }); return; }
      this.#failTurn('other', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * 消息以 `/name` 或 `$name` 开头且 name 是这个目录下的 skill：按 Codex 的形式调用，文本写成
   * `$name …` 并带上 skill 条目。读不到 skill 列表或没有这个 skill 就原样当普通消息发。
   */
  #withSkill(input: unknown[]): unknown[] | Promise<unknown[]> {
    const first = input.find((part): part is Rec => isRecord(part) && part['type'] === 'text');
    const text = first === undefined ? undefined : str(first['text']);
    const match = text === undefined ? null : SKILL_INVOCATION.exec(text);
    if (first === undefined || text === undefined || match === null) return input;
    const name = match[1]!;
    return this.#client.skills(this.#cwd).then(skills => {
      const skill = skills.find((s) => s.name === name);
      if (skill === undefined) return input;
      first['text'] = `$${name}${text.slice(match[0].length)}`;
      return [...input, { type: 'skill', name: skill.name, path: skill.path }];
    }).catch(() => input);
  }

  /** 这个模型支持才用；模型目录没拿到时信任调用方（不支持的话 Codex 会在 turn/start 报错并显示） */
  #supportedEffort(effort: string | undefined): string | undefined {
    if (effort === undefined) return undefined;
    const catalog = this.#client.effortsOf(this.#model);
    return catalog === undefined || catalog.efforts.includes(effort) ? effort : undefined;
  }

  async #ensureLoaded(goal?: 'active' | 'inactive', check?: () => void, expected?: CodexGoal): Promise<void> {
    if (this.#loaded) return;
    const proc = this.#procGen;
    if (!goal) {
      // 0.178：resume 一个 active 目标就会自动开轮。普通消息和回退没有恢复授权。
      const saved = await this.#goal.readStable().catch((err: unknown) => {
        // 未提供 Goal API 或明确关闭 features.goals 的版本不会自动开轮；其他错误不能跳过检查。
        if (err instanceof AppServerError && (err.code === METHOD_NOT_FOUND ||
            (err.code === -32600 && /^goals feature is disabled$/i.test(err.message)))) return null;
        throw err;
      });
      if (saved?.status === 'active') throw new AppServerError('会话仍有活动目标，请先在长时任务中核对并恢复或暂停');
    }
    if (this.#closed || this.#procGen !== proc) throw new AppServerError('会话进程已变化');
    check?.();
    const revision = this.#settingsRevision;
    const notices = this.#settingsNotices;
    const generation = this.#generation;
    const response = await this.#client.call('thread/resume', {
      threadId: this.sessionId,
      excludeTurns: true,
      cwd: this.#cwd,
      ...(this.#effort === undefined ? {} : { config: { model_reasoning_effort: this.#effort } }),
      ...(this.#model === CODEX_DEFAULT_MODEL || this.#model === '' ? {} : { model: this.#model }),
      ...(this.#mode === undefined ? { approvalsReviewer: 'user' } : threadModeParams(this.#mode)),
    });
    if (this.#closed || this.#procGen !== proc) throw new AppServerError('会话进程已变化');
    this.#loaded = true;
    if (!goal && generation !== this.#generation) return;
    // A settings notification may already have followed this response in
    // the same batch, before this continuation got a chance to run.
    const resumed = isRecord(response) ? response : undefined;
    if (this.#strictSettings && (!isRecord(resumed?.['thread']) || resumed['thread']['id'] !== this.sessionId))
      throw new AppServerError('主控会话身份未确认');
    if (this.#strictSettings) this.#pinSettings(resumed);
    if (notices === this.#settingsNotices) this.#settings = resumed;
    if ((goal || this.#strictSettings) && (!this.#matchesSettings(resumed) || !this.#matchesSettings(this.#settings))) {
      if (goal === 'active') {
        this.#goalFenced = true;
        try {
          const saved = await this.#goal.readStable();
          if (!saved || !expected || !sameGoalBinding(saved, expected)) throw new GoalConflictError();
          if (saved.status === 'active') await this.#goal.set({ status: 'paused' }, 'automatic');
        } finally { await this.#stopTurns(); }
      }
      throw new AppServerError('Codex 实际权限、目录、模型或推理强度与任务授权不符，已阻止执行');
    }
    // resume 已加载，但迟到的结果不能覆盖用户刚选的新设置。
    if (revision !== this.#settingsRevision) return;
    // 没指定模式时如实回报这个 thread 自己的设置，但不拿它去覆盖：它可能比标准档更严
    // （如禁写 /tmp），按档位重发会放宽。对不上任何一档就不带 engineMode
    if (this.#mode === undefined) {
      this.#reportedMode = modeFromThreadResponse(response);
      if (this.#reportedMode !== undefined) this.#legacyMode = legacyFromMode(this.#reportedMode);
    }
    this.#reportedEffort = isRecord(response) ? str(response['reasoningEffort']) : undefined;
    if (isRecord(response) && typeof response['model'] === 'string' && response['model'] !== '') {
      if (this.#effort === 'persistent') this.#client.assertPersistent(response['model']);
      this.#model = response['model'];
    }
    this.#onMeta?.(this.meta());
  }

  onNotification(method: string, params: Rec): void {
    if (this.#closed) return;
    if (method === 'thread/status/changed' || method === 'turn/started' || method === 'turn/completed') this.#turnRevision++;
    const turnId = str(params['turnId']);
    if (turnId && this.#endedTurns.has(this.#turnKey(this.sessionId, turnId))) {
      if (method === 'thread/goal/updated') this.#goal.recheck();
      return;
    }
    // A stale item can look like a tool request. Never interpret it as a managed reply.
    if (this.#strictSettings && method.startsWith('item/') &&
        (!this.#running || this.#preparing !== undefined || !turnId || this.#turnId !== turnId)) return;
    if (turnId && this.#activeGoal && !this.#running && method.startsWith('item/')) this.#turnStarted(turnId);
    switch (method) {
      case 'item/autoApprovalReview/started':
      case 'item/autoApprovalReview/completed':
        this.#autoReview(method, params);
        return;
      case 'autoApprovalReview/strictReviewRequired':
        this.#emit({ type: 'error.transient', attempt: 1, reason: 'Codex 正在进行严格审核' });
        return;
      case 'thread/goal/updated': {
        if (this.#stagingGoal) return;
        try {
          const goal = goalFrom(params, this.sessionId);
          const last = this.#goal.current;
          if (!goal || (last && (goal.updatedAt < last.updatedAt || goal.tokensUsed < last.tokensUsed)) ||
              (goal.status === 'active' && (this.#goalFenced || (last && last.status !== 'active' && !this.#controlling)))) {
            this.#goal.recheck();
          } else this.#goal.update(goal);
        } catch { this.#goal.recheck(); }
        return;
      }
      case 'thread/goal/cleared':
        if (this.#activeGoal) this.#goal.recheck();
        else this.#goal.update(null);
        return;
      case 'thread/settings/updated': {
        const settings = params['threadSettings'];
        this.#settingsNotices++;
        this.#settings = isRecord(settings) ? settings : undefined;
        if (this.#strictSettings && !this.#matchesSettings(this.#settings)) {
          this.#strictConflict = true;
          if (this.#running && this.#preparing === undefined) {
            void this.#stopTurns().catch(() => {});
            this.#emit({ type: 'error.fatal', kind: 'config', message: '主控执行设置已变化，本轮已中止' });
          }
          return;
        }
        if (this.#activeGoal && !this.#matchesSettings(this.#settings)) {
          // The last goal notification is not authorization to pause it.
          // Stop local work now. The task owner checks the binding before writing.
          void this.fenceGoal().catch(() => {});
          this.#blocked('Codex 执行设置已变化，请核对任务授权');
        }
        return;
      }
      case 'thread/status/changed': {
        const status = params['status'];
        if (!isRecord(status)) return;
        if (status['type'] === 'active' && (!this.#running || this.#preparing !== undefined)) {
          this.#unconfirmedActive = true;
          if (this.#pending.size === 0) this.#setState('running');
          this.#scheduleReconcile();
        } else if (status['type'] === 'idle' || status['type'] === 'systemError') this.#scheduleReconcile();
        return;
      }
      case 'turn/started': {
        const turn = params['turn'];
        const id = isRecord(turn) ? str(turn['id']) : undefined;
        if (id !== undefined) this.#turnStarted(id);
        return;
      }
      case 'item/agentMessage/delta': {
        const itemId = str(params['itemId']);
        const delta = str(params['delta']);
        if (itemId === undefined || delta === undefined) return;
        this.#heartbeat.noteActivity();
        this.#touch();
        this.#emit({ type: 'assistant.delta', messageId: itemId, text: delta });
        return;
      }
      case 'item/started':
        this.#itemStarted(params['item']);
        return;
      case 'item/completed':
        this.#itemCompleted(params['item']);
        return;
      case 'thread/tokenUsage/updated':
        if (this.#running && this.#preparing === undefined && this.#turnId && params['turnId'] === this.#turnId)
          this.#onTokenUsage?.(params['tokenUsage']);
        this.#tokenUsage(params['tokenUsage']);
        return;
      case 'error': {
        // willRetry 是可恢复的；不可恢复的错误随后由 turn/completed 带来，不在这里重复报
        if (params['willRetry'] !== true) return;
        const error = params['error'];
        const message = isRecord(error) ? str(error['message']) : undefined;
        this.#emit({ type: 'error.transient', attempt: 1, reason: toSingleLine(message ?? 'Codex 正在重试', 200) });
        return;
      }
      case 'serverRequest/resolved':
        this.#requestResolved(this.sessionId, params['requestId']);
        return;
      case 'turn/completed': {
        const turn = params['turn'];
        if (isRecord(turn) && str(turn['id']) && terminalTurn(turn['status'])) this.#turnCompleted(turn);
        else this.#scheduleReconcile();
        return;
      }
      default:
        return;
    }
  }

  #blocked(reason: string): void {
    this.#emit({ type: 'error.transient', attempt: 1, reason });
    this.#goal.emit({ type: 'blocked', reason });
  }

  /** 自动审核是 Codex 独立做的决定，只展示过程与结果，不向它发送模拟的用户应答。 */
  #autoReview(method: string, params: Rec, child?: string): void {
    const reviewId = str(params['reviewId']);
    if (!reviewId) return;
    const id = `codex-review-${child ?? this.sessionId}-${reviewId}`;
    if (this.#handled.has(id)) return;
    const parentToolUseId = child && this.#cardOf(child);
    const parent = parentToolUseId ? { parentToolUseId } : {};
    this.#touch();
    if (!this.#inFlightTools.has(id)) {
      this.#inFlightTools.set(id, this.#now());
      const action = params['action'];
      const kind = (isRecord(action) && str(action['type'])) || '操作';
      this.#emit({ type: 'tool.start', toolUseId: id, toolName: 'AutoReview', argSummary: `自动审核 · ${kind}`, ...parent });
      this.#heartbeat.noteToolStart(id, 'AutoReview');
    }
    if (method.endsWith('/started')) return;
    const started = this.#inFlightTools.get(id) ?? this.#now();
    this.#inFlightTools.delete(id);
    this.#remember(id, null);
    this.#heartbeat.noteToolEnd(id);
    const review = params['review'];
    const status = isRecord(review) ? review['status'] : undefined;
    const rationale = isRecord(review) ? str(review['rationale']) : undefined;
    const result = status === 'approved' ? '自动审核通过' : status === 'denied' ? '自动审核拒绝' : status === 'timedOut' ? '自动审核超时' : '自动审核未完成';
    this.#emit({
      type: 'tool.end', toolUseId: id, ...parent, durationMs: Math.max(0, Math.round(this.#now() - started)),
      status: status === 'approved' ? 'ok' : 'warn', resultSummary: result,
      ...(rationale ? { outputPreview: rationale.slice(0, 2000) } : {}),
    });
    if (status !== 'approved' && !this.#goalFenced) this.#goal.emit({ type: 'blocked', reason: result });
  }

  /** Codex 不再等某个请求了（别处回了 / 撤了）：按 (thread, 请求 id) 找，不跨 thread 误伤 */
  #requestResolved(threadId: string, requestId: unknown): void {
    const key = this.#requestKey(threadId, requestId);
    let found = false;
    for (const pending of [...this.#pending.values()]) {
      if (pending.key === key) {
        found = true;
        this.#invalidate(pending, 'Codex 已不再等待这个决定');
      }
    }
    // 请求还没发布（归属 / diff 还在查）就先被撤了：记下，发布前会看到（评审 高2）
    if (!found) this.#remember(key, null);
  }

  /** 已了结记录的键：进程代际 + thread + 原始请求 id（请求 id 在一个连接内唯一） */
  #requestKey(threadId: string, rpcId: unknown): string {
    return `${this.#procGen}|${threadId}|${JSON.stringify(rpcId) ?? ''}`;
  }

  #remember(key: string, result: unknown): void {
    if (this.#handled.has(key)) return;
    this.#handled.set(key, result);
    while (this.#handled.size > MAX_HANDLED) {
      const oldest = this.#handled.keys().next();
      if (oldest.done === true) break;
      this.#handled.delete(oldest.value);
    }
  }

  #turnKey(threadId: string, turnId: string): string {
    return `${this.#procGen}|${threadId}|${turnId}`;
  }

  ownsTurn(turnId: string): boolean {
    return this.#running && this.#turnId !== undefined && this.#turnId === turnId;
  }

  #endChildTurn(childThreadId: string, turnId: string, state: SubagentState): void {
    if (this.#endedTurns.has(this.#turnKey(childThreadId, turnId))) return;
    const direct = this.#childAgents.has(childThreadId) ? childThreadId : this.#descendants.get(childThreadId);
    this.#rememberEnd(childThreadId, turnId);
    if (this.#childTurns.has(childThreadId) && this.#childTurns.get(childThreadId) !== turnId) return;
    this.#childTurns.delete(childThreadId);
    // 这一轮挂着的审批 Codex 不会再要了
    for (const pending of [...this.#pending.values()]) {
      if (pending.threadId === childThreadId && (pending.turnId === undefined || pending.turnId === turnId)) {
        this.#invalidate(pending, '子 agent 的这一轮已结束');
      }
    }
    for (const [id, item] of this.#childFileChanges) if (item['__thread'] === childThreadId) this.#childFileChanges.delete(id);
    this.#noteChildState(childThreadId, direct, state);
    this.#touch();
    this.#onMeta?.(this.meta());
  }

  /**
   * 子 agent thread 的通知（spike S2：同一连接、带子 threadId）。只做三件事：派生卡上的子 agent
   * 状态、子 thread 审批的撤销 / 作废、子 thread 改文件的 diff。**不结束本会话的轮**——子 thread
   * 的 turn/completed 以前若漏进 #turnCompleted 会把父轮提前收掉。
   */
  onChildNotification(childThreadId: string, method: string, params: Rec): void {
    const direct = this.#childAgents.has(childThreadId) ? childThreadId : this.#descendants.get(childThreadId);
    switch (method) {
      case 'item/autoApprovalReview/started':
      case 'item/autoApprovalReview/completed':
        this.#autoReview(method, params, childThreadId);
        return;
      case 'turn/started': {
        const turn = params['turn'];
        const turnId = isRecord(turn) ? str(turn['id']) : undefined;
        if (turnId !== undefined) {
          if (this.#endedTurns.has(this.#turnKey(childThreadId, turnId)) || this.#childTurns.get(childThreadId) === turnId) return;
          this.#childTurns.set(childThreadId, turnId);
          this.#touch();
          this.#onMeta?.(this.meta());
          if (this.#goalFenced) void this.#client.call('turn/interrupt', { threadId: childThreadId, turnId }).catch(() => {});
        }
        this.#noteChildState(childThreadId, direct, 'running');
        return;
      }
      case 'turn/completed': {
        const turn = params['turn'];
        const turnId = isRecord(turn) ? str(turn['id']) : undefined;
        const status = isRecord(turn) ? turn['status'] : undefined;
        if (!turnId || !terminalTurn(status)) return;
        this.#endChildTurn(childThreadId, turnId, status === 'failed' ? 'failed' : status === 'interrupted' ? 'interrupted' : 'completed');
        return;
      }
      case 'thread/status/changed': {
        const status = params['status'];
        const type = isRecord(status) ? status['type'] : undefined;
        if (type === 'active') this.#noteChildState(childThreadId, direct, 'running');
        else if (type === 'systemError') this.#noteChildState(childThreadId, direct, 'failed');
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = params['item'];
        if (!isRecord(item)) return;
        const id = str(item['id']);
        if (method === 'item/started' && item['type'] === 'fileChange' && id !== undefined) {
          this.#childFileChanges.set(id, { ...item, __thread: childThreadId });
          while (this.#childFileChanges.size > MAX_CHILD_AGENTS) {
            const oldest = this.#childFileChanges.keys().next();
            if (oldest.done === true) break;
            this.#childFileChanges.delete(oldest.value);
          }
        }
        if (method === 'item/completed' && id !== undefined) this.#childFileChanges.delete(id);
        // 孙辈：审批卡的来源标到它所属的直接子 agent 上
        const owner = direct ?? childThreadId;
        for (const spawn of spawnOf(item)) {
          if (!this.#childAgents.has(spawn.childThreadId)) this.#descendants.set(spawn.childThreadId, owner);
        }
        while (this.#descendants.size > MAX_CHILD_AGENTS) {
          const oldest = this.#descendants.keys().next();
          if (oldest.done === true) break;
          this.#descendants.delete(oldest.value);
        }
        return;
      }
      case 'serverRequest/resolved':
        this.#requestResolved(childThreadId, params['requestId']);
        return;
      default:
        return;
    }
  }

  #itemStarted(item: unknown): void {
    if (!isRecord(item)) return;
    const id = str(item['id']);
    if (id === undefined) return;
    if (item['type'] === 'fileChange') this.#fileChanges.set(id, item);
    // 已知子 agent 的后续动态：并进它的派生卡，不另出卡
    if (this.#mergeChildActivity(item, false)) return;
    const converted = codexItemToHistory(item, this.#now());
    if (converted?.kind !== 'tool') return;
    const subagent = this.#rememberSpawns(item, converted.argSummary, converted.subagent) ?? this.#withKnownNames(converted.subagent);
    this.#touch();
    this.#inFlightTools.set(id, this.#now());
    this.#heartbeat.noteToolStart(id, converted.toolName);
    this.#emit({
      type: 'tool.start',
      toolUseId: id,
      toolName: converted.toolName,
      argSummary: converted.argSummary,
      ...(converted.filePath === undefined ? {} : { filePath: converted.filePath }),
      ...(converted.argDetail === undefined ? {} : { argDetail: converted.argDetail }),
      ...(subagent === undefined ? {} : { subagent }),
    });
  }

  /**
   * 派生 item（subAgentActivity started / spawnAgent）：记下子 thread → 派生卡，返回卡上该带的
   * 子 agent 信息；第一次见到某个子 agent 时去查昵称 / 角色。不是派生返回 undefined。
   */
  #rememberSpawns(item: Rec, argSummary: string, info: SubagentInfo | undefined): SubagentInfo | undefined {
    const spawns = spawnOf(item);
    if (spawns.length === 0) return undefined;
    let current: SubagentInfo | undefined;
    for (const { childThreadId, cardId } of spawns) {
      const known = this.#childAgents.get(childThreadId);
      if (known !== undefined && known.cardId === cardId) {
        // 已记过（item/started 之后的 item/completed）：保留之后更新过的状态（同一个对象，
        // 在途的昵称查询还认得它）
        known.info = { ...info, ...known.info };
        if (spawns.length === 1) current = known.info;
        continue;
      }
      // 派生卡注册前就到了的子 thread 状态（如子轮已 completed）以它为准
      const early = this.#earlyStates.get(childThreadId);
      this.#earlyStates.delete(childThreadId);
      const merged: SubagentInfo = { agentId: childThreadId.slice(-64), ...info, ...(early === undefined ? {} : { state: early }) };
      const agent: ChildAgent = { cardId, argSummary, info: merged, described: false };
      this.#childAgents.delete(childThreadId);
      this.#childAgents.set(childThreadId, agent);
      while (this.#childAgents.size > MAX_CHILD_AGENTS) {
        const oldest = this.#childAgents.keys().next();
        if (oldest.done === true) break;
        this.#childAgents.delete(oldest.value);
      }
      if (spawns.length === 1) current = merged;
      if (!agent.described) this.#describeChild(childThreadId, agent);
    }
    return current;
  }

  /** 查子 agent 的昵称 / 角色 / 模型，查到就更新派生卡（模型以 subAgentActivity 给的为准） */
  #describeChild(childThreadId: string, agent: ChildAgent): void {
    agent.described = true;
    const describe = this.#client.describeThread;
    if (describe === undefined) return;
    void describe
      .call(this.#client, childThreadId)
      .then((found) => {
        if (found === undefined || this.#closed || this.#childAgents.get(childThreadId) !== agent) return;
        const labels = subagentLabels(found);
        const next: SubagentInfo = { ...agent.info, ...labels, ...(agent.info.model === undefined ? {} : { model: agent.info.model }) };
        if (JSON.stringify(next) === JSON.stringify(agent.info)) return;
        agent.info = next;
        this.#emitChildCard(agent);
      })
      .catch(() => {});
  }

  /**
   * 指向已知子 agent 的卡（wait / sendInput 等 collab 调用）：带上它的昵称 / 角色 / 模型，
   * 卡上才不只是 thread 短 id（手测反馈）
   */
  #withKnownNames(info: SubagentInfo | undefined): SubagentInfo | undefined {
    const known = info?.agentId === undefined ? undefined : this.#childAgents.get(info.agentId);
    if (info === undefined || known === undefined) return info;
    const { nickname, agentType, model } = known.info;
    return {
      ...(nickname === undefined ? {} : { nickname }),
      ...(agentType === undefined ? {} : { agentType }),
      ...(model === undefined ? {} : { model }),
      ...info,
    };
  }

  /** 重发派生卡的 tool.start，只为更新子 agent 信息（client 原地合并，调用结果不动） */
  #emitChildCard(agent: ChildAgent): void {
    this.#emit({ type: 'tool.start', toolUseId: agent.cardId, toolName: 'SubAgent', argSummary: agent.argSummary, subagent: agent.info });
  }

  /**
   * 子 thread 的状态变化：派生卡已在就更新它；派生卡还没注册（暂存通知先于父 thread 的派生
   * item 回放，评审复审 部分2）就先记下，注册时再用；孙辈的不动直接子 agent 的卡
   */
  #noteChildState(childThreadId: string, direct: string | undefined, state: SubagentState): void {
    if (direct === childThreadId) {
      this.#setChildState(childThreadId, state);
      return;
    }
    if (direct !== undefined) return;
    this.#earlyStates.delete(childThreadId);
    this.#earlyStates.set(childThreadId, state);
    while (this.#earlyStates.size > MAX_CHILD_AGENTS) {
      const oldest = this.#earlyStates.keys().next();
      if (oldest.done === true) break;
      this.#earlyStates.delete(oldest.value);
    }
  }

  #setChildState(childThreadId: string, state: SubagentState): void {
    const agent = this.#childAgents.get(childThreadId);
    if (agent === undefined || agent.info.state === state) return;
    agent.info = { ...agent.info, state };
    this.#emitChildCard(agent);
  }

  /**
   * 子 agent 状态类的 item（非派生的 subAgentActivity、带 agentsStates 的 collab 调用）：
   * 更新已知子 agent 的派生卡。返回 true = 这条 item 已并进派生卡，不必另出卡（只有
   * subAgentActivity 会这样；collab 调用本身照常成卡）。
   */
  #mergeChildActivity(item: Rec, completed: boolean): boolean {
    const activity = item['type'] === 'subAgentActivity' && item['kind'] !== 'started';
    // collab 调用的 agentsStates 只看完成时的（进行中的那份多半是空的）
    if (!activity && !completed) return false;
    let merged = false;
    for (const [child, state] of childStatesOf(item)) {
      if (!this.#childAgents.has(child)) continue;
      this.#setChildState(child, state);
      merged = true;
    }
    return activity && merged;
  }

  #itemCompleted(item: unknown): void {
    if (!isRecord(item)) return;
    const id = str(item['id']);
    if (id === undefined) return;
    if (item['type'] === 'agentMessage') {
      if (this.#strictSettings && item['phase'] === 'commentary') return;
      this.#touch();
      this.#heartbeat.noteActivity();
      this.#emit({ type: 'assistant.done', messageId: id, text: str(item['text']) ?? '' });
      return;
    }
    if (this.#mergeChildActivity(item, true)) {
      // 它的 item/started 也被并掉了，没有在途卡要收
      this.#inFlightTools.delete(id);
      return;
    }
    const converted = codexItemToHistory(item, this.#now());
    if (converted?.kind !== 'tool') return;
    const subagent = this.#rememberSpawns(item, converted.argSummary, converted.subagent) ?? this.#withKnownNames(converted.subagent);
    const startedAt = this.#inFlightTools.get(id);
    this.#inFlightTools.delete(id);
    this.#fileChanges.delete(id);
    this.#toolCount += 1;
    this.#heartbeat.noteToolEnd(id);
    this.#touch();
    this.#emit({
      type: 'tool.end',
      toolUseId: id,
      status: converted.status ?? 'ok',
      durationMs: converted.durationMs ?? (startedAt === undefined ? 0 : Math.max(0, Math.round(this.#now() - startedAt))),
      resultSummary: converted.resultSummary ?? '',
      ...(converted.outputPreview === undefined ? {} : { outputPreview: converted.outputPreview }),
      ...(subagent === undefined ? {} : { subagent }),
    });
  }

  #tokenUsage(usage: unknown): void {
    if (!isRecord(usage) || !isRecord(usage['last'])) return;
    const used = usage['last']['totalTokens'];
    const max = usage['modelContextWindow'];
    if (typeof used !== 'number' || used < 0 || typeof max !== 'number' || max <= 0) return;
    this.#context = {
      usedTokens: Math.round(used),
      maxTokens: Math.round(max),
      percent: (used / max) * 100,
      at: this.#now(),
    };
  }

  #turnCompleted(turn: unknown): void {
    if (!isRecord(turn)) return;
    const id = str(turn['id']);
    if (this.#preparing !== undefined && id !== undefined) {
      this.#rememberEnd(this.sessionId, id);
      return;
    }
    if (id !== undefined && this.#endedTurns.has(this.#turnKey(this.sessionId, id))) return;
    if (id !== undefined && this.#turnId !== undefined && id !== this.#turnId) return;
    if (!this.#running && id !== undefined && this.#activeGoal) this.#turnStarted(id, true);
    if (!this.#running) return;
    if (id !== undefined) this.#turnId ??= id;
    const ended = this.#turnId;
    const status = turn['status'];
    if (this.#strictSettings && !this.#matchesSettings(this.#settings)) {
      this.#failTurn('config', '主控执行设置未确认');
      return;
    }
    if (this.#strictPending && status === 'completed') {
      this.#strictPending.completed = turn;
      return;
    }
    if (status === 'failed') {
      const error = turn['error'];
      this.#failTurn(
        errorKind(isRecord(error) ? error['codexErrorInfo'] : undefined),
        (isRecord(error) ? str(error['message']) : undefined) ?? 'Codex 这一轮失败了',
      );
      return;
    }
    this.#endTurn();
    if (this.#stopping || this.#goalFenced || status === 'interrupted') {
      this.#stopping = this.#stopping && this.#unconfirmedActive;
      this.#setState(this.#activeGoal ? 'running' : 'stopped');
      this.#goal.emit({ type: 'ended', status: 'interrupted', ...(ended && { turnId: ended }) });
      this.#continueOrIdle();
      return;
    }
    this.#emit({
      type: 'run.done',
      durationMs: Math.max(0, Math.round(this.#now() - this.#turnStartedAt)),
      costUsd: 0,
      costUnknown: true,
      toolCount: this.#toolCount,
      permissionCount: this.#permissionCount,
    });
    this.#setState(this.#pending.size ? 'waiting_permission' : this.#activeGoal ? 'running' : 'idle');
    this.#goal.emit({ type: 'ended', status: 'completed', ...(ended && { turnId: ended }) });
    this.#continueOrIdle();
  }

  #failTurn(kind: 'quota' | 'auth' | 'config' | 'other', message: string): void {
    this.#log(`[codex] 会话 ${this.sessionId} 这一轮失败（${kind}）`);
    const ended = this.#turnId;
    this.#endTurn();
    this.#stopping = this.#stopping && this.#unconfirmedActive;
    this.#emit({ type: 'error.fatal', kind, message: toSingleLine(message, 500) });
    this.#setState(this.#activeGoal ? 'running' : 'error');
    this.#goal.emit({ type: 'ended', status: 'failed', ...(ended && { turnId: ended }), kind, message: toSingleLine(message, 500) });
    this.#continueOrIdle();
  }

  /** 这一轮结束的共同收尾：没跑完的工具卡收口，挂起的审批作废 */
  #endTurn(): void {
    this.#clearReconcile();
    this.#cancelPreparing();
    if (this.#turnId) this.#rememberEnd(this.sessionId, this.#turnId);
    this.#interrupting = undefined;
    this.#heartbeat.stop();
    for (const id of this.#inFlightTools.keys()) {
      this.#emit({ type: 'tool.end', toolUseId: id, status: 'warn', durationMs: 0, resultSummary: '已中断' });
    }
    this.#inFlightTools.clear();
    this.#fileChanges.clear();
    // 只作废本会话 thread 的：子 agent 的请求属于它自己的轮，由它的 turn/completed 处理
    for (const pending of [...this.#pending.values()]) {
      if (pending.threadId === this.sessionId) this.#invalidate(pending, '这一轮已结束');
    }
    this.#running = false;
    this.#generation += 1;
    this.#queue.setRunning(false);
    this.#turnId = undefined;
    this.#touch();
  }

  #continueOrIdle(): void {
    if (this.#closed || this.#activeGoal || this.#controlling || this.#running || this.#resuming || this.#unconfirmedActive) return;
    this.#cancelGoalInputs();
    if (this.#queue.length > 0) void this.#runNext();
    else this.#onIdle?.();
  }

  onServerRequest(
    id: unknown,
    method: string,
    params: Rec,
    reply: (result: unknown) => void,
    childThreadId?: string,
    seq?: number,
  ): boolean {
    if (this.#closed) return false;
    const threadId = childThreadId ?? this.sessionId;
    const key = this.#requestKey(threadId, id);
    // 重连 / 重放的同一个请求：已有卡片，不再出第二张（回复仍走原来那张卡的 reply）
    for (const pending of this.#pending.values()) {
      if (pending.key === key) return true;
    }
    if (this.#handled.has(key)) {
      // 已经了结过：答过的照原样再回一次，被撤销 / 作废的不再理会（评审 中3）
      const previous = this.#handled.get(key);
      if (previous !== null && previous !== undefined) reply(previous);
      return true;
    }
    const turnId = str(params['turnId']);
    if (turnId && !childThreadId && this.#activeGoal && !this.#running) this.#turnStarted(turnId);
    // 子 thread 的这一轮已经结束：Codex 不会再等这个请求（评审 高2：归属查询期间轮结束了）
    if (turnId !== undefined && this.#endedTurns.has(this.#turnKey(threadId, turnId))) return true;
    const card = childThreadId === undefined ? undefined : this.#cardOf(childThreadId);
    const origin: RequestOrigin = {
      threadId,
      turnId,
      parentToolUseId: card,
      // 对不上派生卡（rootTurnId / thread/read 认的亲）：仍要标明来自子 agent（评审 中8）
      subagentId: childThreadId !== undefined && card === undefined ? childThreadId.slice(-128) : undefined,
      key,
      // 停止之前就到了、归属查询完才转来的请求：按停止处理，直接拒绝（评审复审 部分4）
      cancelled: this.#goalFenced || (seq !== undefined && seq <= this.#stopBarrier),
    };
    if (this.#mode === 'workspace-unattended' &&
        (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval')) {
      const result = method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' };
      this.#remember(key, result);
      reply(result);
      if (!origin.cancelled) this.#blocked('无人值守模式无法授予额外权限，本次请求已拒绝');
      return true;
    }
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const command = unwrapShellCommand(str(params['command']) ?? '');
        this.#request(origin, id, 'Shell', {
          command,
          ...(str(params['cwd']) === undefined ? {} : { cwd: str(params['cwd']) }),
          ...(str(params['reason']) === undefined ? {} : { reason: str(params['reason']) }),
        }, optionsFrom(params['availableDecisions']), reply, (verdict, optionId) => ({
          decision: verdict === 'deny' ? 'decline' : optionId === ALLOW_SESSION.id ? 'acceptForSession' : 'accept',
        }));
        return true;
      }
      case 'item/fileChange/requestApproval': {
        // diff 只在 item/started 里：子 thread 的另记一份（不随本会话的轮清掉）
        const itemId = str(params['itemId']) ?? '';
        const item = childThreadId === undefined ? this.#fileChanges.get(itemId) : this.#childFileChanges.get(itemId);
        if (item !== undefined) {
          this.#fileChangeRequest(origin, id, params, item, reply);
          return true;
        }
        // 没收到 item/started（归属确定前的通知丢了 / 乱序）：补读一次，补不到也不给可批准的空白卡（评审 高2）
        const gen = this.#procGen;
        const stopGen = this.#stopGen;
        const turnGen = this.#generation;
        // 补读中的请求纳入取消管理：停止时按它的 thread / turn 一并中断
        this.#lookups.set(key, { threadId, turnId });
        void this.#lookupFileChange(threadId, itemId).then((found) => {
          this.#lookups.delete(key);
          if (gen !== this.#procGen || this.#closed) return;
          // 补读期间 Codex 可能已撤销、轮已结束或已有卡片：发布前再查一遍
          if (this.#handled.has(key) || [...this.#pending.values()].some((p) => p.key === key)) return;
          if (turnId !== undefined && this.#endedTurns.has(this.#turnKey(threadId, turnId))) return;
          // 本会话自己的请求：所属的轮已经结束，Codex 不再等它（评审复审 新中1）
          if (childThreadId === undefined && turnGen !== this.#generation) {
            this.#remember(key, null);
            return;
          }
          // 补读期间用户点了停止：不发布可批准的卡，直接拒绝
          this.#fileChangeRequest({ ...origin, cancelled: origin.cancelled || stopGen !== this.#stopGen }, id, params, found, reply);
        });
        return true;
      }
      case 'item/permissions/requestApproval': {
        const requested = isRecord(params['permissions']) ? params['permissions'] : {};
        const granted: Rec = {};
        for (const [key, value] of Object.entries(requested)) if (value !== null) granted[key] = value;
        this.#request(origin, id, 'Permissions', {
          ...(str(params['reason']) === undefined ? {} : { reason: str(params['reason']) }),
          permissions: requested,
        }, [ALLOW_ONCE, ALLOW_SESSION, DENY], reply, (verdict, optionId) =>
          verdict === 'deny'
            ? { permissions: {}, scope: 'turn' }
            : { permissions: granted, scope: optionId === ALLOW_SESSION.id ? 'session' : 'turn' },
        );
        return true;
      }
      case 'mcpServer/elicitation/request':
      case 'item/tool/requestUserInput': {
        const mcp = method === 'mcpServer/elicitation/request';
        if (!mcp && this.#strictSettings && this.#running && !childThreadId &&
            turnId && turnId === this.#turnId && params['threadId'] === this.sessionId &&
            (params['isBlocking'] === true ||
              (params['isBlocking'] === false && params['autoResolutionMs'] === null))) {
          // No approval options. Only the private controller can return an answer.
          this.#request(origin, id, 'CodexUserInput', { questions: params['questions'] },
            [], reply, () => ({ answers: {} }));
          return true;
        }
        const result = mcp ? { action: 'decline', content: null, _meta: null } : { answers: {} };
        this.#remember(key, result);
        reply(result);
        if (!origin.cancelled) this.#blocked(mcp
          ? toSingleLine(`MCP 服务 ${str(params['serverName']) ?? ''} 请求输入，暂不支持，已拒绝`, 200)
          : 'Codex 请求用户输入，请在会话中补充说明');
        return true;
      }
      default:
        return false;
    }
  }

  /** 改文件审批卡；没有 diff（item 为 undefined）时说明无法预览，只给拒绝 */
  #fileChangeRequest(origin: RequestOrigin, rpcId: unknown, params: Rec, item: Rec | undefined, reply: (result: unknown) => void): void {
    const changes = Array.isArray(item?.['changes']) ? (item['changes'] as unknown[]).filter(isRecord) : [];
    const paths = changes.map((c) => str(c['path'])).filter((p) => p !== undefined);
    const preview = paths.length > 0;
    this.#request(origin, rpcId, 'Edit', {
      file_path: !preview ? NO_PREVIEW : paths.length === 1 ? paths[0]! : `${paths[0]} 等 ${paths.length} 个文件`,
      new_string: changes.map((c) => str(c['diff']) ?? '').join('\n'),
      ...(str(params['reason']) === undefined ? {} : { reason: str(params['reason']) }),
      ...(str(params['grantRoot']) === undefined ? {} : { grantRoot: str(params['grantRoot']) }),
    }, preview ? [ALLOW_ONCE, ALLOW_SESSION, DENY] : [DENY], reply, (verdict, optionId) => ({
      decision: verdict === 'deny' ? 'decline' : optionId === ALLOW_SESSION.id ? 'acceptForSession' : 'accept',
    }));
  }

  /** 从 thread 的 item 里补读改文件的 item（限时）；读不到 undefined */
  async #lookupFileChange(threadId: string, itemId: string): Promise<Rec | undefined> {
    if (itemId === '') return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DIFF_LOOKUP_TIMEOUT_MS);
    });
    try {
      const items = await Promise.race([this.#client.readItems(threadId), timeout]);
      const found = items?.find((it) => isRecord(it) && it['id'] === itemId && it['type'] === 'fileChange');
      return isRecord(found) ? found : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 子 agent thread（含孙辈）在本会话时间线上的派生卡；不知道 undefined */
  #cardOf(threadId: string): string | undefined {
    const direct = this.#childAgents.has(threadId) ? threadId : this.#descendants.get(threadId);
    return direct === undefined ? undefined : this.#childAgents.get(direct)?.cardId;
  }

  #request(
    origin: RequestOrigin,
    rpcId: unknown,
    toolName: string,
    input: Record<string, unknown>,
    options: PermissionOption[],
    reply: (result: unknown) => void,
    decide: PendingApproval['decide'],
  ): void {
    if (origin.cancelled) {
      // 停止前就到了的请求：用户已经停止，不再问，按拒绝回（Codex 那边还在等）
      const result = decide('deny', undefined);
      this.#remember(origin.key, result);
      reply(result);
      return;
    }
    // 不用计数器：会话重建后会重复，迟到的旧应答可能批准到新请求上
    const requestId = `codex-${randomUUID()}`;
    const requestedAt = this.#now();
    const { cancelled: _cancelled, ...stored } = origin;
    this.#pending.set(requestId, { requestId, rpcId, ...stored, toolName, input, requestedAt, options, decide, reply });
    this.#permissionCount += 1;
    if (this.#running) this.#heartbeat.setPhase('wait');
    this.#emit({
      type: 'permission.request',
      requestId,
      toolName,
      input,
      requestedAt,
      options,
      // 来自子 agent：client 在卡上标「来自子 agent：<派生卡描述>」
      ...(origin.parentToolUseId === undefined ? {} : { parentToolUseId: origin.parentToolUseId }),
      ...(origin.subagentId === undefined ? {} : { subagentId: origin.subagentId }),
    });
    this.#setState('waiting_permission');
    // 同状态下新增挂起项也要广播 meta（waitingFor）
    this.#onMeta?.(this.meta());
  }

  /** This channel cannot grant permissions, even for a matching request ID. */
  respondUserInput(requestId: string, answers: Record<string, { answers: string[] }>): boolean {
    const pending = this.#pending.get(requestId);
    if (!this.#strictSettings || !this.#running || this.#closed || this.#goalFenced ||
        pending?.toolName !== 'CodexUserInput' || pending.turnId !== this.#turnId) return false;
    this.#pending.delete(requestId);
    const result = { answers };
    this.#remember(pending.key, result);
    pending.reply(result);
    this.#afterPendingChanged();
    return true;
  }

  respondPermission(verdict: PermissionVerdict): boolean {
    this.#touch();
    const pending = this.#pending.get(verdict.requestId);
    if (pending === undefined) return false;
    this.#pending.delete(verdict.requestId);
    // Codex 不能改参数后执行。旧版网页可能发来「改了参数的批准」：放行就等于执行用户已经改掉的
    // 原命令，所以按拒绝处理，并说清楚
    const edited = verdict.verdict === 'allow' && verdict.updatedInput !== undefined;
    // 卡上只给了拒绝（如改文件看不到 diff）：旧标签页 / 手工帧发来的批准也按拒绝
    const allowOffered = pending.options.some((o) => o.kind !== 'reject');
    const effective = this.#goalFenced || edited || !allowOffered ? 'deny' : verdict.verdict;
    if (edited) {
      this.#emit({ type: 'error.transient', attempt: 1, reason: 'Codex 不支持改参数后批准，已拒绝这次请求' });
    }
    // optionId 只能细化「批准」：不认识的选项按单次批准，绝不放宽
    const optionId = pending.options.some((o) => o.id === verdict.optionId) ? verdict.optionId : undefined;
    const result = pending.decide(effective, optionId);
    this.#remember(pending.key, result);
    pending.reply(result);
    this.#emit({
      type: 'permission.resolved',
      requestId: verdict.requestId,
      verdict: effective,
      ...(verdict.resolvedBy === undefined ? {} : { resolvedBy: verdict.resolvedBy }),
    });
    this.#afterPendingChanged();
    return true;
  }

  #invalidate(pending: PendingApproval, reason: string): void {
    if (!this.#pending.delete(pending.requestId)) return;
    this.#remember(pending.key, null);
    this.#emit({ type: 'permission.invalidated', requestId: pending.requestId, reason });
    this.#afterPendingChanged();
  }

  #afterPendingChanged(): void {
    if (this.#pending.size > 0 || this.#state !== 'waiting_permission') return;
    // 子 agent 的审批可能在本会话没有轮在跑时到来（它比派生它的轮活得久）：了结后回到空闲
    if (!this.#running) {
      this.#setState(this.#activeGoal ? 'running' : 'idle');
      return;
    }
    this.#heartbeat.setPhase('run');
    this.#setState('running');
  }

  async stop(): Promise<void> {
    if (this.#activeGoal || this.#controlling) await this.pauseGoal('user');
    else await this.#stopTurns();
  }

  async #stopTurns(): Promise<void> {
    this.#touch();
    for (const dropped of this.#queue.clear()) {
      this.#attachments.delete(dropped.clientMsgId);
      this.#emit({ type: 'input.cancelled', clientMsgId: dropped.clientMsgId, reason: 'stopped' });
    }
    // 停止之前已到、还在归属查询 / 补读 diff 的请求：之后转来时按停止处理（评审复审 部分4 / 新中1）
    this.#goalInputs.clear();
    this.#stopGen += 1;
    this.#stopBarrier = this.#client.requestSeq?.() ?? this.#stopBarrier;
    // 中断目标：子 thread 正在进行的轮，加上挂着的审批 / 补读中的请求所属的子 thread 轮
    //（没收到 turn/started 也要能停）
    for (const target of [...this.#pending.values(), ...this.#lookups.values()]) {
      if (target.threadId !== this.sessionId && target.turnId !== undefined && !this.#childTurns.has(target.threadId)) {
        this.#childTurns.set(target.threadId, target.turnId);
      }
    }
    // 先了结全部审批（含子 agent 的）：父轮已结束时子审批可能还挂着（评审 中4）
    for (const pending of [...this.#pending.values()]) {
      const result = pending.decide('deny', undefined);
      this.#remember(pending.key, result);
      pending.reply(result);
      this.#invalidate(pending, '用户停止了当前任务');
    }
    // 还在跑的子 agent 轮也一并中断（中断父轮不保证带停子 thread）
    const childTurns = [...this.#childTurns];
    if (!this.#goalFenced) this.#childTurns.clear();
    const interrupts = childTurns.map(([threadId, turnId]) =>
      this.#client.call('turn/interrupt', { threadId, turnId }).catch(() => {
        // 子 thread 可能已经结束 / 卸载：不打扰用户
      }),
    );
    if (!this.#running) {
      if (this.#unconfirmedActive) this.#stopping = true;
      this.#setState('stopped');
      await Promise.all(interrupts);
      return;
    }
    this.#stopping = true;
    // 目录、skill 查询还没有副作用，立即结算；resume 已在途时须等它收尾，防止重复加载。
    if (this.#preparing !== undefined && !this.#resuming) this.#turnCompleted({ status: 'interrupted' });
    await Promise.all([this.#interrupt(), ...interrupts]);
  }

  async #interrupt(): Promise<void> {
    const turnId = this.#turnId;
    if (!turnId || this.#interrupting === turnId) return;
    this.#interrupting = turnId;
    await this.#client.call('turn/interrupt', { threadId: this.sessionId, turnId }).catch((err: unknown) => {
      if (this.#interrupting !== turnId) return;
      this.#interrupting = undefined;
      this.#scheduleReconcile();
      this.#emit({
        type: 'error.transient',
        attempt: 1,
        reason: toSingleLine(`中断请求失败：${err instanceof Error ? err.message : String(err)}`),
      });
    });
  }

  async setPermissionMode(mode: PermissionMode, engineMode?: string): Promise<void> {
    this.#touch();
    // 下一轮 turn/start 带上。不认识的值按旧枚举映射，不会变成更宽的权限
    const selected = isCodexMode(engineMode) ? engineMode : modeFromLegacy(mode);
    if (this.#mode !== selected) this.#settingsChanged();
    this.#mode = selected;
    this.#legacyMode = legacyFromMode(this.#mode);
    this.#onMeta?.(this.meta());
  }

  setCwd(cwd: string): void {
    this.#touch();
    if (this.#cwd !== cwd) this.#settingsChanged();
    this.#cwd = cwd;
    this.#onMeta?.(this.meta());
  }

  async setModel(model: string): Promise<void> {
    this.#touch();
    if (this.#model !== model) {
      this.#settingsChanged();
      this.#reportedEffort = undefined;
      this.#settings = undefined;
    }
    this.#model = model;
    if (this.#effort === 'persistent' && !this.#client.effortsOf(model)) {
      const revision = this.#settingsRevision;
      await this.#client.ensureModelCatalog();
      if (this.#closed || revision !== this.#settingsRevision) return;
    }
    // 新模型不支持当前强度：回到它的默认值，否则之后每一轮都会被拒绝
    if (this.#effort !== undefined && this.#supportedEffort(this.#effort) === undefined) {
      if (this.#effort === 'persistent')
        this.#emit({ type: 'error.transient', attempt: 1, reason: '新模型没有 Persistent，已恢复模型默认推理强度' });
      this.#effort = this.#client.effortsOf(model)?.defaultEffort;
    }
    this.#onMeta?.(this.meta());
  }

  async setEffort(effort: string | undefined): Promise<void> {
    this.#touch();
    if (effort === undefined && (this.#effort ?? this.#reportedEffort) === 'persistent' &&
        !this.#client.effortsOf(this.#model)?.defaultEffort) {
      // 省略 effort 会沿用旧档位。用户明确退出 Persistent 时必须先拿到真实的默认值。
      this.#settingsChanged();
      const revision = this.#settingsRevision;
      await this.#client.ensureModelCatalog();
      if (this.#closed || revision !== this.#settingsRevision) return;
      if (!this.#client.effortsOf(this.#model)?.defaultEffort) {
        this.#emit({ type: 'error.transient', attempt: 1, reason: '无法确认模型默认强度，仍保留 Persistent，请选择具体强度或刷新后重试' });
        return;
      }
    }
    if (effort === 'persistent') {
      const revision = this.#settingsRevision;
      try { await this.#client.requirePersistent(this.#model); }
      catch (error) {
        if (this.#closed || revision !== this.#settingsRevision) return;
        this.#emit({ type: 'error.transient', attempt: 1, reason: error instanceof AppServerError ? error.message : '无法确认 Persistent 支持' });
        return;
      }
      if (this.#closed || revision !== this.#settingsRevision) return;
    }
    // turn/start 的 effort 对后续轮次都生效，不传不能撤销之前的选择，所以「默认」要写成具体值
    const selected = effort === undefined ? this.#client.effortsOf(this.#model)?.defaultEffort : (this.#supportedEffort(effort) ?? this.#effort);
    if (this.#effort !== selected) this.#settingsChanged();
    this.#effort = selected;
    if (effort === undefined && this.#effort === undefined) this.#reportedEffort = undefined;
    this.#onMeta?.(this.meta());
  }

  #rewindBusy(): string | undefined {
    if (this.#running || this.#resuming || this.#unconfirmedActive || this.#activeGoal || this.#controlling ||
        this.#pending.size > 0 || this.#childTurns.size) return '这一轮还在进行，等它结束或先停止';
    if (this.#queue.length > 0) return '还有排队的消息，先撤回或等它们发完';
    return undefined;
  }

  /** 在 thread 的 item 里找到目标消息所在的轮；被撤掉的是整轮，所以它必须是这一轮的第一条用户消息 */
  async #locateTurn(targetMessageId: string): Promise<{ ok: true; turnId: string; text: string; ids: string[] } | RewindFailure> {
    let items: unknown[];
    try {
      items = await this.#client.readItems(this.sessionId);
    } catch (err) {
      if (err instanceof AppServerError && err.code === METHOD_NOT_FOUND) {
        return rewindFail('unavailable', '这个会话是旧格式（legacy thread），Codex 不支持回退它');
      }
      return rewindFail('io', `读取会话失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const users = items.filter((item): item is Rec => isRecord(item) && item['type'] === 'userMessage');
    const target = users.find((item) => item['id'] === targetMessageId || item['clientId'] === targetMessageId);
    if (target === undefined) return rewindFail('not_found', '对话里找不到这条消息（可能已经被回退）');
    const turnId = str(target['turnId']);
    if (turnId === undefined) return rewindFail('unavailable', 'Codex 没有给出这条消息所在的轮次');
    if (users.find((item) => item['turnId'] === turnId) !== target) {
      return rewindFail('invalid', '这条消息是在一轮进行中追加的，只能回退到这一轮的开头');
    }
    const converted = codexItemToHistory(target, 0);
    const ids = [targetMessageId, str(target['id']), str(target['clientId'])].filter((id) => id !== undefined);
    return { ok: true, turnId, text: converted?.kind === 'user' ? converted.text : '', ids: [...new Set(ids)] };
  }

  async previewThreadRewind(targetMessageId: string): Promise<RewindPreview | RewindFailure> {
    const busy = this.#rewindBusy();
    if (busy !== undefined) return rewindFail('busy', busy);
    const located = await this.#locateTurn(targetMessageId);
    if (!located.ok) return located;
    return {
      ok: true,
      text: located.text,
      conversation: { available: true },
      files: { available: false, reason: 'Codex 没有文件快照，文件保持现状' },
    };
  }

  async rewindThread(targetMessageId: string, mode: RewindMode): Promise<RewindDone | RewindFailure> {
    // 能力在 agent 端强制：旧标签页可能还发 code / both
    if (mode !== 'conversation') return rewindFail('unavailable', 'Codex 只能回退对话，不能还原文件');
    const busy = this.#rewindBusy();
    if (busy !== undefined) return rewindFail('busy', busy);
    const located = await this.#locateTurn(targetMessageId);
    if (!located.ok) return located;
    try {
      // 等待期间实例可能被回收：thread 已归别的实例或已卸载，不能再动它
      if (this.#closed) return rewindFail('busy', '会话刚被回收，请重试');
      await this.#ensureLoaded();
      if (this.#closed) return rewindFail('busy', '会话刚被回收，请重试');
      await this.#client.call('thread/revert', { threadId: this.sessionId, beforeTurnId: located.turnId });
    } catch (err) {
      return rewindFail('io', `Codex 回退失败：${err instanceof Error ? err.message : String(err)}`);
    }
    this.#touch();
    this.#log(`[codex] 会话 ${this.sessionId} 回退到轮次 ${located.turnId} 之前`);
    return { ok: true, text: located.text, rewound: { targetMessageIds: located.ids, mode } };
  }

  /**
   * app-server 退出（崩溃或 agent 关停）：thread 要重新加载，下一条消息会 resume。
   *
   * 旧进程的一切都作废（评审 高1 / 中7）：挂着的审批（含子 agent 的——它们的 reply 已经回不到
   * 新进程，新进程又会复用同样的请求 id）、子 thread 的轮与 diff；进程代际加一，已了结记录随之
   * 隔离。还在跑的子 agent 随进程一起没了，派生卡收口成「状态未知」，不永远转圈。
   */
  onExit(): void {
    this.#clearReconcile();
    this.#heartbeat.stop();
    this.#unconfirmedActive = false;
    this.#settings = undefined;
    this.#loaded = false;
    this.#cancelGoalInputs();
    this.#cancelQueued('Codex 进程已退出');
    this.#goal.emit({ type: 'exit' });
    for (const pending of [...this.#pending.values()]) this.#invalidate(pending, 'Codex 进程已退出，这个请求已失效');
    this.#procGen += 1;
    this.#handled.clear();
    this.#endedTurns.clear();
    this.#childTurns.clear();
    this.#childFileChanges.clear();
    this.#descendants.clear();
    this.#earlyStates.clear();
    for (const [child, agent] of this.#childAgents) {
      const state = agent.info.state;
      if (state === undefined || state === 'running' || state === 'pending') this.#setChildState(child, 'unknown');
    }
    this.#childAgents.clear();
    if (this.#running) this.#failTurn('other', 'Codex 进程意外退出，发消息可继续');
    else if (this.#state === 'running') {
      this.#setState('error');
      this.#continueOrIdle();
    }
    else this.#onMeta?.(this.meta());
  }

  /** 子 agent 当前状态（子 thread id → 状态）：读历史时让仍在跑的派生卡不被判成「状态未知」 */
  childStates(): ReadonlyMap<string, SubagentState> {
    const out = new Map<string, SubagentState>();
    for (const [child, agent] of this.#childAgents) if (agent.info.state !== undefined) out.set(child, agent.info.state);
    return out;
  }

  async close(_reason?: string, _drainTimeoutMs?: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelPreparing('closed');
    this.#clearReconcile();
    this.#heartbeat.stop();
    for (const dropped of this.#queue.clear()) {
      this.#emit({ type: 'input.cancelled', clientMsgId: dropped.clientMsgId, reason: 'closed' });
    }
    for (const pending of [...this.#pending.values()]) {
      pending.reply(pending.decide('deny', undefined));
      this.#invalidate(pending, '会话已关闭');
    }
    if (this.#running) await this.#interrupt();
    const wasLoaded = this.#loaded;
    this.#loaded = false;
    this.#generation += 1;
    this.#running = false;
    // 已被新实例接管就不能卸载：thread 正归新实例用
    const detached = this.#client.detach(this.sessionId, this);
    if (wasLoaded && detached) {
      // 卸载失败不要紧：进程退出时一起没了
      await this.#client.call('thread/unsubscribe', { threadId: this.sessionId }).catch(() => {});
    }
  }

  #touch(): void {
    this.#lastActivityAt = this.#now();
  }

  #setState(state: SessionState): void {
    if (state === 'idle' || state === 'error' || state === 'stopped') {
      if (this.#resuming) {
        this.#resuming.settled = state;
        return;
      }
      if (this.#unconfirmedActive) {
        this.#scheduleReconcile();
        state = this.#pending.size ? 'waiting_permission' : 'running';
      }
    }
    if (this.#state === state) return;
    this.#state = state;
    this.#emit({ type: 'run.state', state });
    this.#onMeta?.(this.meta());
  }
}
