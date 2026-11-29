/**
 * 会话管理：sessionId 单活跃进程互斥、并发上限、空闲回收、会话列表。
 *
 * ## 为什么必须互斥（调研报告 §6 的硬约束）
 *
 * 同一 sessionId 不能被两个进程同时 resume——会话转录是**追加写**的 jsonl，
 * 两个进程同时写会互相覆盖链尾，历史直接损坏。SDK 不替我们保证这件事，
 * 必须由代理端做「会话 → 活跃进程」的互斥。
 *
 * 这里的互斥不只是「拒绝第二个」：并发请求同一 sessionId 时，第二个请求应当
 * **拿到同一个 ClaudeSession 实例**（这才是用户期望——两台设备操作同一会话），
 * 只有真正的「另一个进程」才需要拒绝。所以用一张 Map 做单例表即可。
 *
 * ## 并发上限与空闲回收
 *
 * 每个子进程是完整 Node 程序，100-200MB 量级。个人机器 10 个上下并发无压力，
 * 但必须有上限，否则手机上手滑连开十几个会话能把机器打死。
 * 空闲回收关掉的是**子进程**，会话本身（jsonl）还在，随时可 resume——
 * 所以回收不该销毁 seq 序列（见 emitter.dropScope 的注释）。
 *
 * 名额满时再要新开（新建，或给不在跑的历史会话发消息），先挤掉最久没活动、
 * 且不忙的那个（`makeRoom`）：与空闲回收同一语义，只是不等超时。客户端没有
 * 「结束会话」的入口，单靠拒绝只会让用户干等 15 分钟回收。全都在忙才拒绝。
 */
import type { PermissionMode, SessionLink, SessionMeta, SessionState } from '@trine/core';
import {
  deleteSession,
  getSessionInfo,
  listSessions,
  renameSession,
  type SDKSessionInfo,
} from '@anthropic-ai/claude-agent-sdk';
import { EventEmitter, scopedEmitter } from './emitter.ts';
import type { EngineSession } from '../engine/types.ts';
import { ClaudeSession, type RewindPoint, type SessionRuntimeMeta } from './session.ts';
import { generateSessionTitle } from './auto-title.ts';
import type { PriceTable } from './pricing.ts';
import type { HeadlessProbe } from './session-origin.ts';
import type { EventBody } from './types.ts';
import type { RateLimitPatch } from './usage.ts';

/**
 * 会话标记（归档 / 墓碑 / 未落盘标题）的只读视图 + 自动取消归档入口。
 * app 层的 SessionFlagsStore 实现它；bridge 层只认这个接口。
 */
export interface SessionFlags {
  archivedAt(sessionId: string): number | undefined;
  pinnedAt(sessionId: string): number | undefined;
  pendingTitle(sessionId: string): string | undefined;
  /** trine 自己生成的会话主题标题（见 auto-title.ts） */
  autoTitle(sessionId: string): string | undefined;
  /** 记下 trine 生成的标题（写盘失败会 reject） */
  setAutoTitle(sessionId: string, title: string): Promise<void>;
  isDeleted(sessionId: string): boolean;
  /** 同步清掉归档标记（落盘在后台）——`#onMeta` 是同步回调，等不了写盘 */
  unarchiveNow(sessionId: string): void;
}

/** resume 历史会话时种进 meta 的非运行时字段（来自 SDK 的会话信息） */
export interface SessionSeed {
  title?: string;
  firstPrompt?: string;
  gitBranch?: string;
  createdAt?: number;
}

/**
 * SDK 会话信息 → 显示标题。
 *
 * 优先级：`customTitle` > **首条输入** > SDK 的 `summary`。
 *
 * SDK 的 `customTitle` 已把转录里的 CC 自动标题（ai-title）并进来
 * （/rename 的标题 ‖ aiTitle），所以这里不再单独读 ai-title。
 *
 * 关键：没有标题时 SDK 的 `summary` 是**最后一条用户消息**，跟着它走会让列表
 * 标题每问一句就变一次。首条输入稳定，也最接近「这个会话在聊什么」。
 * CC 自动标题只在交互式会话里生成；SDK 会话没有，这时由 trine 自己的
 * auto-title（`flags.autoTitles`）在首轮跑完后补一个主题标题。
 */
export function titleFromInfo(info: SDKSessionInfo): string {
  // 用 || 而不是 ??：空串（SDK 给 '' 表示没有）也应当继续往下一档回退。
  // 首条是斜杠命令（如 /bujia）时它不是有意义的标题，退回 summary。
  const firstPrompt = info.firstPrompt?.trim();
  const usableFirst = firstPrompt !== undefined && firstPrompt.length >= 4 && !firstPrompt.startsWith('/');
  return info.customTitle || (usableFirst ? firstPrompt : '') || info.summary || '';
}

/** SDK 会话信息 → resume 种子 */
export function seedFromInfo(info: SDKSessionInfo): SessionSeed {
  return {
    title: titleFromInfo(info),
    ...(info.firstPrompt === undefined ? {} : { firstPrompt: info.firstPrompt }),
    ...(info.gitBranch === undefined ? {} : { gitBranch: info.gitBranch }),
    ...(info.createdAt === undefined ? {} : { createdAt: info.createdAt }),
  };
}

/** 运行中 / 等批准（「一轮还没跑完」） */
function inRun(state: SessionState): boolean {
  return state === 'running' || state === 'waiting_permission';
}

/**
 * 不能回收的会话：一轮没跑完、有排队输入，或有后台任务在跑（Bash
 * run_in_background / 后台子 agent）——回收会杀掉子进程，后台任务跟着死，
 * 且它完成后 CLI 还要自发开一轮回报结果。
 */
function isBusy(session: EngineSession): boolean {
  return inRun(session.state) || session.queueLength > 0 || session.bgRunningCount > 0;
}

/** 其他引擎的会话目录（multi-engine）：不经 manager 运行，只并进列表、参与标记合并 */
export interface ExternalSessions {
  /** 全部会话。自己处理失败（如退回上次结果），这里抛错只记日志 */
  list(): Promise<SessionMeta[]>;
  metaOf(sessionId: string): SessionMeta | undefined;
  rename(sessionId: string, title: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
  /** 这个引擎的活跃会话；不是它的返回 undefined */
  createSession(args: CreateSessionArgs): EngineSession | undefined;
  /**
   * 订阅引擎推来的标题变化（Codex `thread/name/updated`：自动起名、别处改名）。
   * manager 构造时订阅一次；不给 = 引擎不推，标题只在列会话时跟上。
   */
  onTitle?(listener: (sessionId: string, title: string) => void): void;
}

export interface SessionManagerOptions {
  emitter: EventEmitter;
  externalSessions?: ExternalSessions;
  /** 并发活跃会话上限（超出即拒绝新建，不静默排队） */
  maxConcurrent?: number;
  /** 空闲多久回收子进程（毫秒） */
  idleTimeoutMs?: number;
  now?: () => number;
  /** 注入 SDK listSessions，测试用 */
  listSessionsFn?: typeof listSessions;
  /** 注入自动起名（auto-title.ts），测试用——不给就真的打模型 */
  generateTitleFn?: (firstPrompt: string) => Promise<string | undefined>;
  /** 注入 SDK getSessionInfo / renameSession / deleteSession，测试用（绝不能碰真 ~/.claude） */
  getSessionInfoFn?: typeof getSessionInfo;
  renameSessionFn?: typeof renameSession;
  deleteSessionFn?: typeof deleteSession;
  /** 注入 ClaudeSession 工厂，测试用假会话替换 */
  createSession?: (options: CreateSessionArgs) => EngineSession;
  /** 会话拉起的 claude 可执行文件（app 启动时解析）；不给 = SDK 内置 */
  claudeExecutable?: string;
  /** 会话的附件上传目录（会建好），加进 SDK additionalDirectories；不给 = 不加 */
  uploadsDir?: (sessionId: string) => string;
  /** 给会话子进程额外设的环境变量（叠在 agent 自己的 env 上）；不给 = 原样继承 */
  sessionEnv?: (sessionId: string) => Record<string, string>;
  /** 第三方模型价目表（见 pricing.ts），透传给每个 Claude 会话；不给 = 用 SDK 成本 */
  priceTable?: PriceTable;
  /** 会话标记；不给则不合并 archived / pendingTitle、不过滤墓碑 */
  flags?: SessionFlags;
  /** 会话关联（扩展，ext/links-store.ts）：decorate 时并进 meta.links */
  sessionLinks?: (sessionId: string) => SessionLink[] | undefined;
  /**
   * 本地记住的会话参数（app 接 state.json）。listSessions 不带模型 / 权限模式，
   * 内存缓存又随重启清空——不查这里，重启后列表里的会话全显示成「默认模型 /
   * default」，与下次 resume 实际用的参数对不上。
   */
  rememberedParams?: (sessionId: string) => { model: string; permissionMode: PermissionMode; effort?: string } | undefined;
  /**
   * 一轮跑完（running / waiting_permission → 其他状态）时回调。router 在这里
   * 补写 pendingTitle：首条消息的 jsonl 要等子进程处理后才落盘，input.send
   * 那一刻往往还没有文件。
   */
  onRunEnd?: (sessionId: string) => void;
  /**
   * 活跃会话的权限模式变了（来自 #onMeta 与缓存的比对）时回调，app 接到 router
   * 持久化进 state.json。覆盖两种来源：client 的 session.setPermissionMode，以及
   * CLI 自行切换（ExitPlanMode 批准后回报的 system/status，见 session.ts）——
   * 后者没有 client 命令经过 router，只能从 meta 变化这里接出去。
   */
  onPermissionModeChange?: (sessionId: string, mode: PermissionMode) => void;
  /**
   * 会话的对话截断点已生效（回退后的第一条回复到了）时回调，app 接到 state.json
   * 清掉持久化的截断点（见 session.ts「回退」）。
   */
  onRewindApplied?: (sessionId: string) => void;
  /** 日志出口，透传给会话（单条 SDK 消息处理失败等非致命异常） */
  log?: (line: string) => void;
  /**
   * 非交互会话探测（读转录开头的 entrypoint，见 session-origin.ts）。不给则
   * 不标 `headless`——测试默认不给，免得去读真 ~/.claude。
   */
  headlessProbe?: HeadlessProbe;
  /** 会话报来的订阅限额用量（账号级），app 汇总进 machine.info */
  onRateLimits?: (patch: RateLimitPatch) => void;
  /**
   * 一轮跑完后，转录里还没有正式标题时隔多久再查一次（毫秒，见 #refreshTitle）。
   * 测试注入小值；默认 5 秒。
   */
  titleRetryMs?: number;
}

/** 建会话所需参数 */
export interface CreateSessionArgs {
  sessionId: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  /** 引擎；省略 = Claude Code */
  engine?: string;
  engineMode?: string;
  effort?: string;
  emit: (body: EventBody) => void;
  resume?: boolean;
  /** 透传给 SDK 的 pathToClaudeCodeExecutable；不给 = SDK 内置 */
  pathToClaudeCodeExecutable?: string;
  onIdle?: () => void;
  onMeta?: (meta: SessionRuntimeMeta) => void;
  log?: (line: string) => void;
  /** 待生效的对话截断点（见 session.ts「回退」） */
  rewindPoint?: RewindPoint;
  onRewindApplied?: () => void;
  /** 额外可读目录（附件上传目录） */
  additionalDirectories?: string[];
  /** 额外环境变量（叠在 process.env 上） */
  env?: Record<string, string>;
  onRateLimits?: (patch: RateLimitPatch) => void;
}

const DEFAULT_MAX_CONCURRENT = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_TITLE_RETRY_MS = 5_000;
/** 自动标题失败后的重试冷却：一轮跑完才试一次，冷却期内不再打模型 */
const AUTO_TITLE_RETRY_MS = 60_000;
/** 同一会话在一个 agent 进程里最多试几次自动起名（失败不再无限烧 token） */
const AUTO_TITLE_MAX_ATTEMPTS = 3;
/** 每次列会话时最多给几个历史会话补起名（填历史欠账，不一次打爆模型） */
const AUTO_TITLE_BACKFILL_PER_LIST = 2;

/**
 * `acquire()` 的结果。
 *
 * `reused` 让调用方知道拿到的是已存在的会话实例（因而本次传入的
 * cwd/model/permissionMode 没有被应用），而不是静默吞掉这个事实。
 */
export interface AcquireResult {
  session: EngineSession;
  reused: boolean;
}

/** 并发已满时抛出，调用方转成 error.fatal(config) 告知用户 */
export class ConcurrencyLimitError extends Error {
  constructor(readonly limit: number) {
    super(`活跃会话已达上限 ${limit} 且都在运行，请等其中一个跑完再试`);
    this.name = 'ConcurrencyLimitError';
  }
}

/**
 * 代理端的会话总管。单实例。
 */
export class SessionManager {
  readonly #emitter: EventEmitter;
  readonly #maxConcurrent: number;
  readonly #idleTimeoutMs: number;
  readonly #now: () => number;
  readonly #listSessions: typeof listSessions;
  readonly #getSessionInfo: typeof getSessionInfo;
  readonly #renameSession: typeof renameSession;
  readonly #deleteSession: typeof deleteSession;
  readonly #createSession: (options: CreateSessionArgs) => EngineSession;
  readonly #claudeExecutable: string | undefined;
  readonly #uploadsDir: ((sessionId: string) => string) | undefined;
  readonly #sessionEnv: ((sessionId: string) => Record<string, string>) | undefined;
  readonly #priceTable: PriceTable | undefined;
  readonly #flags: SessionFlags | undefined;
  readonly #sessionLinks: ((sessionId: string) => SessionLink[] | undefined) | undefined;
  readonly #rememberedParams: SessionManagerOptions['rememberedParams'];
  readonly #onRunEnd: ((sessionId: string) => void) | undefined;
  readonly #onPermissionModeChange: ((sessionId: string, mode: PermissionMode) => void) | undefined;
  readonly #onRewindApplied: ((sessionId: string) => void) | undefined;
  readonly #log: ((line: string) => void) | undefined;
  readonly #headlessProbe: HeadlessProbe | undefined;
  readonly #onRateLimits: ((patch: RateLimitPatch) => void) | undefined;
  /** 已探明是非交互出身的 sessionId（出身不变，只增不减） */
  readonly #headless = new Set<string>();
  readonly #titleRetryMs: number;
  /**
   * 转录里已有正式标题（SDK 的 customTitle：/rename 或 Claude Code 自动生成的 aiTitle）
   * 的 Claude 会话：轮末不再去查（见 #refreshTitle）
   */
  readonly #titled = new Set<string>();
  /** 轮末标题复查的定时器（每个会话至多一个） */
  readonly #titleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * 自动起名的尝试记录：失败后隔一段时间、下一轮结束时还能再试。
   * 早先是「试过就不再试」的 Set——首次调用碰上网关刚重启 / 超时，会话就永远
   * 停在首条消息当标题（见 AUTO_TITLE_RETRY_MS 注释）。
   */
  readonly #autoTitleAttempts = new Map<string, { at: number; n: number }>();
  /** 正在起名的会话（避免列表补名与轮末触发同时打两次） */
  readonly #autoTitleInFlight = new Set<string>();
  /** 自动起名实现（测试注入，默认走 auto-title.ts） */
  readonly #generateTitle: (firstPrompt: string) => Promise<string | undefined>;

  /** sessionId → 活跃会话。**这张表就是互斥锁** */
  readonly #sessions = new Map<string, EngineSession>();
  /** 会话元数据（含已关闭但仍在列表里的） */
  readonly #meta = new Map<string, SessionMeta>();
  readonly #external: ExternalSessions | undefined;
  /** 空闲回收定时器（按需起，unref） */
  #reapTimer: unknown = undefined;

  constructor(options: SessionManagerOptions) {
    this.#emitter = options.emitter;
    this.#external = options.externalSessions;
    this.#maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#listSessions = options.listSessionsFn ?? listSessions;
    this.#getSessionInfo = options.getSessionInfoFn ?? getSessionInfo;
    this.#renameSession = options.renameSessionFn ?? renameSession;
    this.#deleteSession = options.deleteSessionFn ?? deleteSession;
    this.#flags = options.flags;
    this.#sessionLinks = options.sessionLinks;
    this.#rememberedParams = options.rememberedParams;
    this.#claudeExecutable = options.claudeExecutable;
    this.#uploadsDir = options.uploadsDir;
    this.#sessionEnv = options.sessionEnv;
    this.#priceTable = options.priceTable;
    this.#onRunEnd = options.onRunEnd;
    this.#onPermissionModeChange = options.onPermissionModeChange;
    this.#onRewindApplied = options.onRewindApplied;
    this.#log = options.log;
    this.#headlessProbe = options.headlessProbe;
    this.#onRateLimits = options.onRateLimits;
    this.#titleRetryMs = options.titleRetryMs ?? DEFAULT_TITLE_RETRY_MS;
    this.#generateTitle = options.generateTitleFn ?? generateSessionTitle;
    this.#external?.onTitle?.((sessionId, title) => this.#applyEngineTitle(sessionId, title));
    this.#createSession =
      (() => {
        const claude = options.createSession ?? ((args: CreateSessionArgs) => new ClaudeSession(args));
        return (args: CreateSessionArgs) => this.#external?.createSession(args) ?? claude(args);
      })();
  }

  /** 当前活跃（持有实例的）会话数 */
  get activeCount(): number {
    return this.#sessions.size;
  }

  /** 在忙的会话数：跑着轮次、有排队消息或有后台任务（agent 重启要等它们归零） */
  get busyCount(): number {
    let busy = 0;
    for (const session of this.#sessions.values()) if (isBusy(session)) busy++;
    return busy;
  }

  /** 某个引擎在忙的会话数（重启引擎进程前查：不打断进行中的轮次） */
  busyCountOf(engine: string): number {
    let busy = 0;
    for (const [id, session] of this.#sessions) {
      if ((this.#meta.get(id) ?? this.#external?.metaOf(id))?.engine === engine && isBusy(session)) busy++;
    }
    return busy;
  }

  /** 活跃会话上限 */
  get maxConcurrent(): number {
    return this.#maxConcurrent;
  }

  /** 活跃会话 id 列表 */
  get activeSessionIds(): readonly string[] {
    return [...this.#sessions.keys()];
  }

  /**
   * 取或建一个会话——**互斥入口**。
   *
   * 已存在（无论是否在跑）直接返回同一实例；不存在才新建并计入并发。
   *
   * @throws {ConcurrencyLimitError} 需要新建但并发已满
   */
  acquire(args: {
    sessionId: string;
    cwd: string;
    model: string;
    permissionMode: PermissionMode;
    resume?: boolean;
    /**
     * resume 历史会话时的非运行时字段（title / firstPrompt / gitBranch / createdAt），
     * 由调用方从 listSessions 缓存或 getSessionInfo 取。不给则保留已有 meta 里的值
     * ——早先这里一律 `title: ''`，resume 一次标题就被广播成空（评审 B3）。
     */
    seed?: SessionSeed;
    /** 待生效的对话截断点（调用方从 state.json 取；见 session.ts「回退」） */
    rewindPoint?: RewindPoint;
    /** 引擎；省略 = Claude Code */
    engine?: string | undefined;
    engineMode?: string | undefined;
    effort?: string | undefined;
  }): AcquireResult {
    const existing = this.#sessions.get(args.sessionId);
    if (existing !== undefined) {
      // 复用已有实例（互斥语义）。注意本次传入的 cwd/model/permissionMode
      // **不会**被应用——会话参数在运行中改要走 setModel/setPermissionMode，
      // 这里静默套用会让「另一台设备打开同一会话」意外改掉别人的会话设置。
      // 返回 reused 让调用方知情，可据此提示用户或主动下发变更。
      return { session: existing, reused: true };
    }

    if (this.#sessions.size >= this.#maxConcurrent) {
      throw new ConcurrencyLimitError(this.#maxConcurrent);
    }

    const scoped = scopedEmitter(this.#emitter, args.sessionId);
    const session = this.#createSession({
      sessionId: args.sessionId,
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permissionMode,
      ...(args.engine === undefined ? {} : { engine: args.engine }),
      ...(args.engineMode === undefined ? {} : { engineMode: args.engineMode }),
      ...(args.effort === undefined ? {} : { effort: args.effort }),
      emit: (body) => {
        scoped.emit(body);
      },
      ...(args.resume === undefined ? {} : { resume: args.resume }),
      ...(this.#claudeExecutable === undefined
        ? {}
        : { pathToClaudeCodeExecutable: this.#claudeExecutable }),
      // 接上 onIdle：会话跑完一轮即触发一次回收检查。早先这个回调只声明未接线，
      // 加上 reapIdle 也没有任何东西驱动，整条空闲回收链路是死的——
      // 并发上限占满后永不释放，「子进程 100-200MB 要回收」的动机完全落空。
      onIdle: () => {
        this.#scheduleReap();
      },
      onMeta: (meta) => this.#onMeta(meta),
      ...(this.#log === undefined ? {} : { log: this.#log }),
      ...(args.rewindPoint === undefined ? {} : { rewindPoint: args.rewindPoint }),
      onRewindApplied: () => this.#onRewindApplied?.(args.sessionId),
      ...(this.#onRateLimits === undefined ? {} : { onRateLimits: this.#onRateLimits }),
      ...(this.#uploadsDir === undefined ? {} : { additionalDirectories: [this.#uploadsDir(args.sessionId)] }),
      ...(this.#sessionEnv === undefined ? {} : { env: this.#sessionEnv(args.sessionId) }),
      ...(this.#priceTable === undefined ? {} : { priceTable: this.#priceTable }),
    });

    this.#sessions.set(args.sessionId, session);
    const previous = this.#meta.get(args.sessionId);
    const seed = args.seed;
    const title = nonEmpty(seed?.title) ?? previous?.title ?? '';
    const firstPrompt = seed?.firstPrompt ?? previous?.firstPrompt;
    const gitBranch = seed?.gitBranch ?? previous?.gitBranch;
    const createdAt = seed?.createdAt ?? previous?.createdAt;
    const meta: SessionMeta = {
      sessionId: args.sessionId,
      title,
      state: 'idle',
      lastActivityAt: this.#now(),
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permissionMode,
      costUsd: 0,
      ...(args.engine === undefined ? {} : { engine: args.engine }),
      ...(args.engineMode === undefined ? {} : { engineMode: args.engineMode }),
      ...(args.effort === undefined ? {} : { effort: args.effort }),
      // 与 #fromInfo 同口径：没有更新的摘要时用首条输入，下面广播的 updated 不会把摘要清空
      ...((previous?.lastEvent ?? seed?.firstPrompt) === undefined
        ? {}
        : { lastEvent: previous?.lastEvent ?? seed?.firstPrompt }),
      ...(firstPrompt === undefined ? {} : { firstPrompt }),
      ...(gitBranch === undefined ? {} : { gitBranch }),
      ...(createdAt === undefined ? {} : { createdAt }),
      // 新实例还没取过 context：沿用上次的值（子进程回收后 resume）
      ...(previous?.context === undefined ? {} : { context: previous.context }),
    };
    this.#meta.set(args.sessionId, meta);

    // 新会话广播（协议 §2 session.created）：其余客户端设备据此刷新列表。
    // 机器级帧——会话列表是机器维度的视图，且发起端还没「进入」该会话。
    // resume 已有会话不算新建，不广播。
    if (args.resume !== true) {
      this.#emitter.emit({ type: 'session.created', session: this.decorate(meta) }, null);
    } else {
      // resume 不算新建，但子进程起来了：广播 live，列表据此标出占名额的会话
      this.#emitter.emit({ type: 'session.updated', session: this.decorate(meta) }, null);
    }
    return { session, reused: false };
  }

  /** 取一个已存在的活跃会话；不存在返回 undefined（不隐式新建） */
  get(sessionId: string): EngineSession | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * 借一个有子进程的会话查订阅限额用量（账号级，哪个会话都一样）。没有活跃子进程
   * 返回 undefined，调用方决定要不要临时起进程。
   */
  planUsage(): Promise<unknown> | undefined {
    for (const session of this.#sessions.values()) {
      if (!session.hasProcess) continue;
      const pending = session.planUsage?.();
      if (pending !== undefined) return pending;
    }
    return undefined;
  }

  /** 会话是否已有活跃实例（互斥判断） */
  has(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  /**
   * 关闭并移出一个会话（释放并发名额）。
   * 注意：**不** dropScope——会话可 resume，seq 必须继续单调。
   */
  async release(
    sessionId: string,
    reason = '会话已关闭',
    drainTimeoutMs?: number,
  ): Promise<void> {
    await this.#release(sessionId, reason, drainTimeoutMs, true);
  }

  /** `broadcast`：收尾后广播一次 session.updated（live 去掉）；进程退出时不广播 */
  async #release(
    sessionId: string,
    reason: string,
    drainTimeoutMs: number | undefined,
    broadcast: boolean,
  ): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    this.#sessions.delete(sessionId);
    await session.close(reason, drainTimeoutMs);
    if (!broadcast || this.#sessions.has(sessionId) || this.#flags?.isDeleted(sessionId) === true) return;
    const meta = this.metaOf(sessionId);
    if (meta !== undefined) this.#emitter.emit({ type: 'session.updated', session: meta }, null);
  }

  /**
   * 全部关闭（进程退出）。
   *
   * `drainTimeoutMs` 透传给每个会话的 close：退出流程有总时限，各会话并行
   * 收尾，这里的值就是整批的等待上限。
   */
  async closeAll(reason = 'agent 正在退出', drainTimeoutMs?: number): Promise<void> {
    this.stopReaper();
    const ids = [...this.#sessions.keys()];
    await Promise.all(ids.map((id) => this.#release(id, reason, drainTimeoutMs, false)));
  }

  /**
   * 空闲回收：把超过阈值没活动、且没在跑的会话关掉。
   * 由调用方周期驱动（或测试里手工调）。
   *
   * @returns 被回收的 sessionId 列表
   */
  async reapIdle(): Promise<string[]> {
    const now = this.#now();
    const reaped: string[] = [];
    for (const [id, session] of this.#sessions) {
      const idleFor = now - session.lastActivityAt;
      if (!isBusy(session) && idleFor >= this.#idleTimeoutMs) {
        reaped.push(id);
      }
    }
    for (const id of reaped) {
      await this.release(id, '会话空闲超时，子进程已回收（可随时恢复）');
    }
    return reaped;
  }

  /**
   * 名额已满时腾出一个：回收最久没活动、且不忙的会话（见文件头注释）。
   * 调用方在 `acquire` 新会话前 await 它——close 收尾完才算腾出，免得新旧子进程
   * 叠在一起。没满或全都在忙时什么都不做，交给 `acquire` 抛 ConcurrencyLimitError。
   *
   * @returns 被回收的 sessionId；没有回收返回 undefined
   */
  async makeRoom(): Promise<string | undefined> {
    if (this.#sessions.size < this.#maxConcurrent) return undefined;
    let victim: [string, EngineSession] | undefined;
    for (const entry of this.#sessions) {
      if (isBusy(entry[1])) continue;
      if (victim === undefined || entry[1].lastActivityAt < victim[1].lastActivityAt) victim = entry;
    }
    if (victim === undefined) return undefined;
    this.#log?.(`[manager] 活跃会话已满（${this.#maxConcurrent}），回收最久未活动的 ${victim[0]}`);
    await this.release(victim[0], '活跃会话已满，最久未活动的会话子进程已回收（可随时恢复）');
    return victim[0];
  }

  /**
   * 会话列表：SDK 的历史会话 + 本进程活跃会话的运行时状态合并。
   *
   * 用 SDK 的 `listSessions` 而不是自己解析 jsonl——官方 API 屏蔽格式演进
   * （调研报告 §4 的建议）。
   */
  async list(options?: { cwd?: string; limit?: number }): Promise<SessionMeta[]> {
    const externalList =
      this.#external === undefined || options?.cwd !== undefined
        ? Promise.resolve<SessionMeta[]>([])
        : this.#external.list().catch((err: unknown) => {
            this.#log?.(`列出其他引擎的会话失败：${err instanceof Error ? err.message : String(err)}`);
            return [];
          });
    const [infos, external] = await Promise.all([
      this.#listSessions({
        ...(options?.cwd === undefined ? {} : { dir: options.cwd }),
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        includeWorktrees: true,
      }),
      externalList,
    ]);
    await this.#probeHeadless(infos);

    const out: SessionMeta[] = [];
    const seen = new Set<string>();

    for (const info of infos) {
      seen.add(info.sessionId);
      // 墓碑兜底：删除后子进程 re-stamp 等意外可能留下残缺 jsonl，别让它复活
      if (this.#flags?.isDeleted(info.sessionId) === true) continue;
      // 派生字段回填缓存（验收 V1）：之后 snapshot / #onMeta 的广播与本次列表同口径
      this.#backfill(info);
      out.push(
        this.decorate(this.#fromInfo(info), {
          hasCustomTitle: info.customTitle !== undefined,
        }),
      );
    }

    // 同时在运行的其他引擎会话：标题、分支等以目录为准（如 CLI 里改了名），运行时字段以缓存为准
    for (const meta of external) {
      const cached = this.#meta.get(meta.sessionId);
      if (cached === undefined) continue;
      this.#meta.set(meta.sessionId, {
        ...cached,
        title: meta.title === '' ? cached.title : meta.title,
        ...(meta.firstPrompt === undefined ? {} : { firstPrompt: meta.firstPrompt }),
        ...(meta.lastEvent === undefined ? {} : { lastEvent: meta.lastEvent }),
        ...(meta.gitBranch === undefined ? {} : { gitBranch: meta.gitBranch }),
        ...(meta.createdAt === undefined ? {} : { createdAt: meta.createdAt }),
        ...(meta.headless === true ? { headless: true } : {}),
      });
      if (meta.headless === true) this.#headless.add(meta.sessionId);
    }

    // 本进程新建但尚未落盘的会话（还没发过消息就不会有 jsonl）
    for (const [id, meta] of this.#meta) {
      if (seen.has(id)) continue;
      if (this.#flags?.isDeleted(id) === true) continue;
      const live = this.#sessions.get(id);
      out.push(
        this.decorate({
          ...meta,
          state: live?.state ?? meta.state,
          costUsd: live?.costUsd ?? meta.costUsd,
          lastActivityAt: live?.lastActivityAt ?? meta.lastActivityAt,
          ...bgRunningOf(live?.bgRunningCount ?? meta.bgRunning),
        }),
      );
    }

    for (const meta of external) {
      if (seen.has(meta.sessionId) || this.#meta.has(meta.sessionId)) continue;
      if (this.#flags?.isDeleted(meta.sessionId) === true) continue;
      out.push(this.#decorateExternal(meta));
    }

    out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    // 停在同一句话上的历史会话：后台慢慢补主题标题（每次列会话限 2 个）
    this.#backfillTitles(out);
    return out;
  }

  #isExternal(sessionId: string): boolean {
    return (this.#meta.get(sessionId) ?? this.#external?.metaOf(sessionId))?.engine !== undefined;
  }

  /** 其他引擎的 meta：headless 来自它自己（decorate 的唯一来源是 #headless，先登记） */
  #decorateExternal(meta: SessionMeta): SessionMeta {
    if (meta.headless === true) this.#headless.add(meta.sessionId);
    return this.decorate(meta);
  }

  /** 会话元数据快照（session.updated 广播用；已合并标记） */
  metaOf(sessionId: string): SessionMeta | undefined {
    const meta = this.#meta.get(sessionId);
    if (meta !== undefined) return this.decorate(meta);
    const external = this.#external?.metaOf(sessionId);
    return external === undefined ? undefined : this.#decorateExternal(external);
  }

  /**
   * 所有产出 SessionMeta 的出口统一经过这里（评审 B3）：合并 flags store 的
   * archived / archivedAt / pinnedAt 与 pendingTitle。入参里若带着这几个字段一律丢弃
   * ——标记的唯一来源是 flags store。`headless` 同理，唯一来源是 #headless；
   * `live` 的唯一来源是 #sessions。
   *
   * pendingTitle 覆盖 title（不只在 title 为空时）：它是用户显式设过、还没来得及
   * 写进转录的标题，比 SDK 的自动摘要新。首条消息落盘到补写完成之间，
   * listSessions 会先给出 firstPrompt 摘要，不覆盖的话列表会闪一下。
   *
   * 例外：调用方明确知道转录里**已有** customTitle（`hasCustomTitle`，来自 SDK
   * 会话信息）时不覆盖——那是别处（本机 CLI `/rename`）写进去的正式标题，
   * 一条补写卡住的 pending 不该盖住它（评审 minor 1）。
   */
  decorate(meta: SessionMeta, options: { hasCustomTitle?: boolean } = {}): SessionMeta {
    const {
      archived: _archived,
      archivedAt: _archivedAt,
      pinnedAt: _pinnedAt,
      headless: _headless,
      live: _live,
      links: _links,
      ...stripped
    } = meta;
    const links = this.#sessionLinks?.(meta.sessionId);
    const rest: SessionMeta = {
      ...stripped,
      ...(links === undefined ? {} : { links }),
      ...(this.#headless.has(meta.sessionId) ? { headless: true } : {}),
      ...(this.#sessions.has(meta.sessionId) ? { live: true } : {}),
    };
    const flags = this.#flags;
    if (flags === undefined) return rest;
    const pending = options.hasCustomTitle === true ? undefined : flags.pendingTitle(meta.sessionId);
    // trine 生成的主题标题：用户改过名（customTitle）时让位
    const auto = options.hasCustomTitle === true ? undefined : flags.autoTitle(meta.sessionId);
    const at = flags.archivedAt(meta.sessionId);
    const pinnedAt = flags.pinnedAt(meta.sessionId);
    return {
      ...rest,
      ...(pending === undefined ? {} : { title: pending }),
      ...(pending === undefined && auto !== undefined ? { title: auto } : {}),
      ...(at === undefined ? {} : { archived: true, archivedAt: at }),
      ...(pinnedAt === undefined ? {} : { pinnedAt }),
    };
  }

  /**
   * 局部更新缓存的 meta（rename 后改 title 等）。只改已有条目——历史会话不在
   * 缓存里就不插入：插进去的条目若之后转录没了，list() 第二个循环会把它当成
   * 「本进程新建未落盘」塞回列表。
   * @returns 更新后的（已合并标记的）meta；不在缓存里返回 undefined
   */
  updateMeta(
    sessionId: string,
    patch: Partial<Omit<SessionMeta, 'sessionId' | 'archived' | 'archivedAt' | 'pinnedAt'>>,
  ): SessionMeta | undefined {
    const current = this.#meta.get(sessionId);
    if (current === undefined) return undefined;
    const next = { ...current, ...patch, sessionId };
    this.#meta.set(sessionId, next);
    return this.decorate(next);
  }

  /**
   * 忘掉一个会话的缓存 meta（永久删除级联清理）。有活跃实例时拒绝——调用方
   * 应先 release。
   */
  forget(sessionId: string): void {
    if (this.#sessions.has(sessionId)) {
      throw new Error(`会话 ${sessionId} 仍有活跃实例，不能 forget`);
    }
    this.#meta.delete(sessionId);
    this.#titled.delete(sessionId);
    this.#clearTitleTimer(sessionId);
  }

  /** SDK getSessionInfo（不传 dir：全项目目录查找） */
  sessionInfo(sessionId: string): Promise<SDKSessionInfo | undefined> {
    return this.#getSessionInfo(sessionId);
  }

  /**
   * 一个会话当前的完整 meta（已合并标记）：缓存里有用缓存，否则查 SDK。
   * 查不到返回 undefined。rename / archive 成功后广播 session.updated 用。
   *
   * 缓存条目缺派生字段（title 为空 / 没有 lastEvent——从没被 list() 回填过的
   * 会话，典型是本进程新建、发过消息、没手动改过名的）时先惰性查一次
   * getSessionInfo 回填再出（验收 V1）：web 对 session.updated 整份覆盖，
   * 贫瘠的 meta 会把列表标题退成短码、摘要清空。查询失败按缓存原样出。
   */
  async snapshot(sessionId: string): Promise<SessionMeta | undefined> {
    const current = this.#meta.get(sessionId);
    if (current !== undefined) {
      if (current.title === '' || current.lastEvent === undefined) {
        const info = await this.#getSessionInfo(sessionId).catch(() => undefined);
        if (info !== undefined) this.#backfill(info);
      }
      return this.metaOf(sessionId);
    }
    const external = this.#external?.metaOf(sessionId);
    if (external !== undefined) return this.#decorateExternal(external);
    const info = await this.#getSessionInfo(sessionId);
    if (info === undefined) return undefined;
    await this.#probeHeadless([info]);
    return this.decorate(this.#fromInfo(info), {
      hasCustomTitle: info.customTitle !== undefined,
    });
  }

  /** 写转录的 custom-title（与 CLI `/rename` 同格式）。文件不存在 / 0 字节时 SDK 抛错 */
  renameTranscript(sessionId: string, title: string): Promise<void> {
    if (this.#isExternal(sessionId)) return this.#external!.rename(sessionId, title);
    return this.#renameSession(sessionId, title);
  }

  /** 删转录 jsonl 与子代理目录。找不到时 SDK 抛错 */
  deleteTranscript(sessionId: string): Promise<void> {
    if (this.#isExternal(sessionId)) return this.#external!.delete(sessionId);
    return this.#deleteSession(sessionId);
  }

  /**
   * 把 SDK 会话信息派生出的**非运行时**字段（title / lastEvent / firstPrompt /
   * gitBranch / createdAt）回填进已有的缓存条目——只填缺的，不覆盖已有值
   * （缓存里的 title 可能是刚改的名，比这份列表快照新）。不在缓存里的会话不插入
   * （理由同 updateMeta）。
   *
   * 例外是 title（评审 N3）：SDK 给出 customTitle 时以它为准**覆盖**缓存——那是
   * 转录里的正式标题（trine 的 rename 与本机 CLI `/rename` 写的是同一条记录），
   * 不跟进的话用户在本机改名后，每次状态迁移 / rename / archive 广播都会把 web
   * 的标题退回旧值。没有 customTitle 时 title 只是派生值（摘要 / 首条输入），
   * 仍只在缺失时回填。pendingTitle 的优先级不在这里管，见 decorate。
   *
   * 为什么需要（验收 V1）：`#fromInfo` 的派生值早先只在 list() 里现算、从不
   * 写回，而 snapshot()、`#onMeta` 都从缓存出 meta——没手动改过名的会话缓存
   * title 永远是 ''，rename / archive / 状态迁移广播出去的就是贫瘠版。
   */
  #backfill(info: SDKSessionInfo): void {
    const cached = this.#meta.get(info.sessionId);
    if (cached === undefined) return;
    const title = titleFromInfo(info);
    const patch: Partial<SessionMeta> = {};
    if (info.customTitle !== undefined) {
      this.#titled.add(info.sessionId);
      if (cached.title !== info.customTitle) patch.title = info.customTitle;
    } else if (cached.title === '' && title !== '') {
      patch.title = title;
    }
    if (cached.lastEvent === undefined && info.firstPrompt !== undefined) patch.lastEvent = info.firstPrompt;
    if (cached.firstPrompt === undefined && info.firstPrompt !== undefined) patch.firstPrompt = info.firstPrompt;
    if (cached.gitBranch === undefined && info.gitBranch !== undefined) patch.gitBranch = info.gitBranch;
    if (cached.createdAt === undefined && info.createdAt !== undefined) patch.createdAt = info.createdAt;
    if (Object.keys(patch).length === 0) return;
    this.#meta.set(info.sessionId, { ...cached, ...patch });
  }

  /** 探测一批会话的出身，非交互的记进 #headless。探测失败当作不知道 */
  async #probeHeadless(infos: readonly SDKSessionInfo[]): Promise<void> {
    const probe = this.#headlessProbe;
    if (probe === undefined || infos.length === 0) return;
    try {
      const result = await probe(infos.map((info) => ({ sessionId: info.sessionId, cwd: info.cwd })));
      for (const [id, headless] of result) if (headless) this.#headless.add(id);
    } catch (err) {
      this.#log?.(`探测会话来源失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** SDK 会话信息 + 本进程运行时状态 → SessionMeta（未合并标记） */
  #fromInfo(info: SDKSessionInfo): SessionMeta {
    const live = this.#sessions.get(info.sessionId);
    const cached = this.#meta.get(info.sessionId);
    const remembered = cached === undefined ? this.#rememberedParams?.(info.sessionId) : undefined;
    const state = live?.state ?? cached?.state ?? 'idle';
    return {
      sessionId: info.sessionId,
      title: titleFromInfo(info),
      state,
      lastActivityAt: live?.lastActivityAt ?? info.lastModified,
      cwd: info.cwd ?? cached?.cwd ?? '',
      model: cached?.model ?? remembered?.model ?? '',
      permissionMode: cached?.permissionMode ?? remembered?.permissionMode ?? 'default',
      ...((cached?.effort ?? remembered?.effort) === undefined ? {} : { effort: (cached?.effort ?? remembered?.effort)! }),
      costUsd: live?.costUsd ?? cached?.costUsd ?? 0,
      // 缓存里的 waitingFor 由 #onMeta 随每次状态迁移 / 挂起项变化刷新，与 live 同步
      ...waitingForOf({ state, waitingFor: cached?.waitingFor }),
      ...bgRunningOf(live?.bgRunningCount ?? cached?.bgRunning),
      ...(cached?.context === undefined ? {} : { context: cached.context }),
      ...(info.firstPrompt === undefined ? {} : { lastEvent: info.firstPrompt }),
      ...(info.firstPrompt === undefined ? {} : { firstPrompt: info.firstPrompt }),
      ...(info.gitBranch === undefined ? {} : { gitBranch: info.gitBranch }),
      ...(info.createdAt === undefined ? {} : { createdAt: info.createdAt }),
    };
  }

  /**
   * 起一个定时器，在空闲阈值之后跑一次回收。
   *
   * 用「会话空闲时按需起一次」而不是常驻轮询：agent 大多数时间没有活跃会话，
   * 常驻定时器纯属白烧。定时器 unref，不拖住进程退出。
   */
  #scheduleReap(): void {
    if (this.#reapTimer !== undefined) return;
    const handle = setTimeout(() => {
      this.#reapTimer = undefined;
      void this.reapIdle().then(() => {
        // 还有会话没被回收（在跑，或还没到阈值）就继续排下一次检查
        if (this.#sessions.size > 0) this.#scheduleReap();
      });
    }, this.#idleTimeoutMs);
    (handle as { unref?: () => void }).unref?.();
    this.#reapTimer = handle;
  }

  /** 停掉回收定时器（进程退出前调，避免测试里留悬挂定时器） */
  stopReaper(): void {
    for (const id of [...this.#titleTimers.keys()]) this.#clearTitleTimer(id);
    if (this.#reapTimer === undefined) return;
    clearTimeout(this.#reapTimer as ReturnType<typeof setTimeout>);
    this.#reapTimer = undefined;
  }

  /**
   * 运行时字段变化 → 增量合并进缓存 meta 并广播。
   *
   * 只覆盖运行时字段（state / lastActivityAt / cwd / model / permissionMode /
   * costUsd），其余（title / firstPrompt / gitBranch / createdAt / lastEvent）
   * 原样保留。早先这里显式重建、只带 title 与 lastEvent，新字段一活跃就丢
   * （评审 B3）；web 对 session.updated 是整份覆盖，丢了就真丢了。
   *
   * 自动取消归档的**唯一**收敛点（评审 M1）：进入 running 时清掉归档标记，随
   * 同一次 updated 广播出去。input.send、resumeAt 续跑、setCwd 重开、多设备
   * 发消息都会走到这里，不必在 router 各处重复判断。
   */
  #onMeta(runtime: SessionRuntimeMeta): void {
    const sid = runtime.sessionId;
    // 已永久删除：close 收尾等迟到的回调不能把它写回缓存（list 会复活它）
    if (this.#flags?.isDeleted(sid) === true) return;
    const previous = this.#meta.get(sid);
    // waitingFor / bgRunning 是运行时字段：以本次 runtime 为准，离开等待态 / 后台任务
    // 归零时要从缓存里去掉（否则列表会一直挂着「后台 1」）
    const { waitingFor: _stale, bgRunning: _staleBg, engineMode: _staleMode, effort: _staleEffort, ...kept } = previous ?? { title: '' };
    const needsTitle = kept.title === '' && runtime.firstPrompt !== undefined;
    const merged: SessionMeta = {
      ...kept,
      sessionId: sid,
      state: runtime.state,
      lastActivityAt: runtime.lastActivityAt,
      cwd: runtime.cwd,
      model: runtime.model,
      permissionMode: runtime.permissionMode,
      costUsd: runtime.costUsd,
      ...(runtime.waitingFor === undefined ? {} : { waitingFor: runtime.waitingFor }),
      ...bgRunningOf(runtime.bgRunning),
      // context 只在取到时覆盖；没带就保留缓存里的上一次值
      ...(runtime.context === undefined ? {} : { context: runtime.context }),
      ...(runtime.engineMode === undefined ? {} : { engineMode: runtime.engineMode }),
      ...(runtime.effort === undefined ? {} : { effort: runtime.effort }),
      ...(needsTitle ? { title: runtime.firstPrompt!, firstPrompt: runtime.firstPrompt!, lastEvent: runtime.firstPrompt! } : {}),
    };
    this.#meta.set(sid, merged);
    if (runtime.state === 'running' && this.#flags?.archivedAt(sid) !== undefined) {
      this.#flags.unarchiveNow(sid);
    }
    // 列表增量广播是机器级帧（客户端的会话列表页要看到所有会话的变化）
    this.#emitter.emit({ type: 'session.updated', session: this.decorate(merged) }, null);
    if (previous !== undefined && inRun(previous.state) && !inRun(runtime.state)) {
      this.#onRunEnd?.(sid);
      // 先跟上引擎自己起的标题（Claude Code 的 aiTitle）；再给没有正式
      // 标题的会话补一个主题标题（不改转录，存 flags）
      this.#refreshTitle(sid, true);
      this.#maybeAutoTitle(sid);
    }
    if (previous !== undefined && previous.permissionMode !== runtime.permissionMode) {
      this.#onPermissionModeChange?.(sid, runtime.permissionMode);
    }
  }

  /**
   * 没有正式标题的会话，首轮跑完后生成一个主题标题（见 auto-title.ts）。
   *
   * 只在「标题还等于首条消息」时触发：用户 `/rename` 过（customTitle）或
   * CC 给了自动标题（customTitle/aiTitle）的会话不受影响。生成结果存进
   * flags（不改转录），失败静默——列表退回显示首条消息，之后按冷却重试
   * （历史会话由列表补名兜底，见 #backfillTitles）。
   */
  #maybeAutoTitle(sessionId: string): void {
    // 默认关闭（opt-in）：自动起名会真的调用模型接口，只有显式 TRINE_AUTO_TITLE=on 才开
    if (process.env.TRINE_AUTO_TITLE !== 'on') return;
    if (this.#flags?.autoTitle(sessionId) !== undefined) return;
    const meta = this.#meta.get(sessionId);
    if (meta === undefined) return;
    const firstPrompt = meta.firstPrompt?.trim();
    // 斜杠命令 / 过短的输入起不出有意义的标题，交给列表回退 summary
    if (firstPrompt === undefined || firstPrompt.length < 4 || firstPrompt.startsWith('/')) return;
    if (meta.title !== '' && meta.title !== firstPrompt) return;
    void this.#requestAutoTitle(sessionId, firstPrompt);
  }

  /**
   * 真正去打模型起名。轮末（#maybeAutoTitle）、列表补名（#backfillTitles）与启动
   * 全量补齐（backfillAllTitles）共用，靠 #autoTitleInFlight / 冷却 / 次数上限
   * 保证同一个会话不会并发或无限重试。
   * @returns 本次是否真的发起了请求（没发起 = 已有标题 / 正在跑 / 冷却中 / 次数用完）
   */
  async #requestAutoTitle(sessionId: string, firstPrompt: string): Promise<boolean> {
    const flags = this.#flags;
    if (flags === undefined) return false;
    if (this.#autoTitleInFlight.has(sessionId) || flags.autoTitle(sessionId) !== undefined) return false;
    const previous = this.#autoTitleAttempts.get(sessionId);
    if (previous !== undefined) {
      if (previous.n >= AUTO_TITLE_MAX_ATTEMPTS) return false;
      if (this.#now() - previous.at < AUTO_TITLE_RETRY_MS) return false;
    }
    this.#autoTitleAttempts.set(sessionId, { at: this.#now(), n: (previous?.n ?? 0) + 1 });
    this.#autoTitleInFlight.add(sessionId);
    try {
      const title = await this.#generateTitle(firstPrompt);
      if (title === undefined || flags.isDeleted(sessionId)) return true;
      await flags.setAutoTitle(sessionId, title);
      const current = this.#meta.get(sessionId);
      if (current === undefined) return true;
      const merged = { ...current, title };
      this.#meta.set(sessionId, merged);
      this.#emitter.emit({ type: 'session.updated', session: this.decorate(merged) }, null);
      return true;
    } catch {
      // 起名失败不影响会话；下一轮结束 / 下次列会话按冷却再试
      return true;
    } finally {
      this.#autoTitleInFlight.delete(sessionId);
    }
  }

  /**
   * 历史欠账补名：列表里还停在「首条消息当标题」的 Claude 会话，后台起个主题标题。
   *
   * 自动起名原本只在轮末触发——功能上线前建的会话、首轮被重启打断的会话、
   * 以及首次调用失败后不再重试的会话，就一直顶着第一句话。每次列会话补
   * AUTO_TITLE_BACKFILL_PER_LIST 个，冷却与次数上限同 #requestAutoTitle，
   * 所以反复刷新也不会把模型打爆。
   */
  #backfillTitles(list: SessionMeta[]): void {
    if (process.env.TRINE_AUTO_TITLE !== 'on') return;
    let started = 0;
    for (const meta of list) {
      if (started >= AUTO_TITLE_BACKFILL_PER_LIST) return;
      const firstPrompt = this.#autoTitleCandidate(meta);
      if (firstPrompt === undefined) continue;
      const before = this.#autoTitleInFlight.size;
      void this.#requestAutoTitle(meta.sessionId, firstPrompt);
      if (this.#autoTitleInFlight.size > before) started++;
    }
  }

  /**
   * 启动后一次性补齐存量会话的主题标题（历史欠账）。
   *
   * 与列表补名同一套判断，但不限「每次 2 个」：并发 3 个跑完为止。重启一次就
   * 清干净，之后每轮结束补名 / 列表补名兜底。慢一点无所谓，别在启动瞬间把网关打满。
   * @returns 本次实际发起起名的会话数
   */
  async backfillAllTitles(): Promise<number> {
    if (process.env.TRINE_AUTO_TITLE !== 'on') return 0;
    let list: SessionMeta[];
    try {
      list = await this.list();
    } catch {
      return 0;
    }
    const queue: { sessionId: string; firstPrompt: string }[] = [];
    for (const meta of list) {
      const firstPrompt = this.#autoTitleCandidate(meta);
      if (firstPrompt !== undefined) queue.push({ sessionId: meta.sessionId, firstPrompt });
    }
    let started = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const next = queue.shift();
        if (next === undefined) return;
        if (await this.#requestAutoTitle(next.sessionId, next.firstPrompt)) started++;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return started;
  }

  /**
   * 需要补主题标题的会话 → 可用的首条消息；不满足条件返回 undefined。
   *
   * 排除：Codex（标题由引擎推）、用户改过名（customTitle）、CC 给了 aiTitle
   * （title 已不是首条消息）、正在跑的（有 in-flight，由 #requestAutoTitle 再挡一层）。
   */
  #autoTitleCandidate(meta: SessionMeta): string | undefined {
    if (meta.engine === 'codex' || this.#isExternal(meta.sessionId)) return undefined;
    if (this.#flags?.isDeleted(meta.sessionId) === true) return undefined;
    if (this.#flags?.autoTitle(meta.sessionId) !== undefined) return undefined;
    const firstPrompt = meta.firstPrompt?.trim();
    if (firstPrompt === undefined || firstPrompt.length < 4 || firstPrompt.startsWith('/')) return undefined;
    // 只补「标题就是首条消息」的：用户改过名、CC 给了 aiTitle 的都不碰
    if (meta.title !== firstPrompt) return undefined;
    return firstPrompt;
  }

  /**
   * 轮末跟上引擎自动起的标题（Claude Code）。
   *
   * 首条消息时 #onMeta 先拿首条输入当占位标题；Claude Code 随后自动生成标题
   * （aiTitle）写进转录，但流里没有对应事件，不查转录就只能等下次列会话才跟上。
   * SDK 的 customTitle 是「/rename 的标题 ‖ aiTitle」，有它就是正式标题：经
   * #backfill 写进缓存，变了就广播 session.updated（与其他字段同一条增量通道）。
   *
   * 只查到拿到正式标题为止（#titled），之后的轮次不再读转录。标题可能比这一轮
   * 晚生成，没拿到时隔 titleRetryMs 再查一次。用户设过还没落盘的标题
   * （pendingTitle）优先，这时不查。Codex 会话的标题由引擎推送（#applyEngineTitle）。
   */
  #refreshTitle(sessionId: string, retry: boolean): void {
    if (!this.#wantsTitle(sessionId)) return;
    this.#clearTitleTimer(sessionId);
    void this.#getSessionInfo(sessionId).then(
      (info) => {
        if (!this.#wantsTitle(sessionId)) return;
        if (info?.customTitle !== undefined) {
          const before = this.#meta.get(sessionId)?.title;
          this.#backfill(info);
          const after = this.#meta.get(sessionId);
          if (after !== undefined && after.title !== before) {
            this.#emitter.emit({ type: 'session.updated', session: this.decorate(after, { hasCustomTitle: true }) }, null);
          }
          return;
        }
        if (!retry) return;
        const handle = setTimeout(() => {
          this.#titleTimers.delete(sessionId);
          this.#refreshTitle(sessionId, false);
        }, this.#titleRetryMs);
        (handle as { unref?: () => void }).unref?.();
        this.#titleTimers.set(sessionId, handle);
      },
      (err: unknown) => {
        this.#log?.(`查会话标题失败（${sessionId}）：${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }

  /** 还需要从转录里取正式标题：Claude 会话、在缓存里、没删、没有待落盘的用户标题 */
  #wantsTitle(sessionId: string): boolean {
    if (this.#titled.has(sessionId) || !this.#meta.has(sessionId) || this.#isExternal(sessionId)) return false;
    if (this.#flags?.isDeleted(sessionId) === true) return false;
    return this.#flags?.pendingTitle(sessionId) === undefined;
  }

  #clearTitleTimer(sessionId: string): void {
    const handle = this.#titleTimers.get(sessionId);
    if (handle === undefined) return;
    clearTimeout(handle);
    this.#titleTimers.delete(sessionId);
  }

  /**
   * 引擎推来的标题（Codex `thread/name/updated`）：thread 名字就是 Codex 会话的
   * 正式标题（与 list() 合并目录时同口径），变了就写进缓存并广播。不在缓存里的
   * 会话（本进程没开过）不插入，等列会话时随目录带出。
   */
  #applyEngineTitle(sessionId: string, title: string): void {
    if (this.#flags?.isDeleted(sessionId) === true) return;
    const cached = this.#meta.get(sessionId);
    if (cached === undefined || cached.title === title) return;
    const next = { ...cached, title };
    this.#meta.set(sessionId, next);
    this.#emitter.emit({ type: 'session.updated', session: this.decorate(next) }, null);
  }

  /** 记录一个会话的状态（测试/恢复用） */
  setMeta(meta: SessionMeta): void {
    this.#meta.set(meta.sessionId, meta);
  }
}

/** 等待态才带 waitingFor（非等待态的陈旧值不外泄） */
function waitingForOf(meta: Pick<SessionMeta, 'state' | 'waitingFor'> | undefined): Pick<SessionMeta, 'waitingFor'> {
  if (meta?.state !== 'waiting_permission' || meta.waitingFor === undefined) return {};
  return { waitingFor: meta.waitingFor };
}

/** 有后台任务在跑才带 bgRunning（0 / 未知不外泄，旧 client 也少一个字段） */
function bgRunningOf(count: number | undefined): Pick<SessionMeta, 'bgRunning'> {
  return count === undefined || count <= 0 ? {} : { bgRunning: count };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/** 便捷类型再导出 */
export type { SessionState };
