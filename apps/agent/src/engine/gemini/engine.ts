/**
 * Gemini 引擎（Antigravity CLI，`agy acp`；DECISIONS D21）。
 *
 * 三个 agy 进程，都带 `--process-per-session`（每个会话一个 worker，关掉即丢缓存，见 acp.ts），惰性启动、
 * 空闲退出：
 * - main：活跃会话（完全访问以外的档位）；
 * - full：完全访问档位的会话（`--dangerously-skip-permissions`，ACP 没有这一档）；
 * - reader：列会话（session/list）、读历史（session/load 重放后 session/close）、取模型目录。
 *   读历史不在 main 里做：同一会话在一个进程里 load，重放会和正在跑的那一轮的更新混在一起。
 */
import { homedir } from 'node:os';
import type { EngineModel, EngineRateWindow, EngineSummary, HistoryItem, PermissionMode, SessionMeta, SlashCommand } from '@trine/core';
import type { CreateSessionArgs } from '../../bridge/manager.ts';
import { AcpClient, AcpError, type AcpCallOptions, type AcpClientOptions, type SpawnAcp } from './acp.ts';
import { replayToHistory } from './history.ts';
import { GEMINI_DEFAULT_MODEL, GEMINI_ENGINE_ID } from './ids.ts';
import { acpModeOf, DEFAULT_GEMINI_MODE, GEMINI_MODES, isGeminiMode, legacyFromMode, processOf, type GeminiProcess } from './modes.ts';
import {
  configValue,
  confirmsConfig,
  errorKindOf,
  GeminiSession,
  SESSION_NOT_FOUND,
  type ErrorKind,
  type GeminiSessionClient,
  type GeminiSessionEvents,
} from './session.ts';

export { GEMINI_ENGINE_ID };

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

const NEW_SESSION_TIMEOUT_MS = 120_000;
const HISTORY_TIMEOUT_MS = 120_000;
const LIST_PAGE_MAX = 20;
/** 列表里夹着内部会话时最多多读几倍的页 */
const INTERNAL_PAGE_FACTOR = 10;
/** 列表的等待上限：agy 卡住也不能拖住整个列表 */
const LIST_WAIT_MS = 3_000;
/** owns() 查不到时，这么久内不再为它重新列会话 */
const NOT_OWNED_TTL_MS = 60_000;
/** reader 进程用完很快退出 */
const READER_IDLE_MS = 60_000;
/** 非手动刷新配额的最小间隔：避免连续短轮次频繁起 TUI 探测 */
const DEFAULT_QUOTA_MIN_INTERVAL_MS = 60_000;
/** 思考强度的排序（agy 的模型 id 是「型号-强度」） */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export type GeminiProcessName = GeminiProcess | 'reader';

/**
 * 模型目录：model 配置项的选项是型号（如 gemini-4-neon），availableModels 是「型号-强度」的组合
 * （gemini-4-neon-high），由此得出每个型号能选的强度。当前型号的默认强度取 thought_level 的当前值，
 * 其他型号优先 high
 */
export function modelsFrom(response: unknown): EngineModel[] {
  const configs = isRecord(response) && Array.isArray(response['configOptions']) ? response['configOptions'] : [];
  const modelConfig = configs.find((c) => isRecord(c) && c['id'] === 'model');
  const families = isRecord(modelConfig) && Array.isArray(modelConfig['options']) ? modelConfig['options'] : [];
  const current = configValue(response, 'model');
  const currentEffort = configValue(response, 'thought_level');
  const modelsBlock = isRecord(response) ? response['models'] : undefined;
  const combos = isRecord(modelsBlock) && Array.isArray(modelsBlock['availableModels']) ? modelsBlock['availableModels'] : [];
  const comboIds = combos.map((m) => (isRecord(m) ? str(m['modelId']) : undefined)).filter((m): m is string => m !== undefined);
  const out: EngineModel[] = [];
  for (const raw of families) {
    if (!isRecord(raw)) continue;
    const id = str(raw['value']);
    if (id === undefined || id.length > 128) continue;
    const efforts = comboIds
      .filter((c) => c.startsWith(`${id}-`))
      .map((c) => c.slice(id.length + 1))
      .filter((e) => EFFORT_ORDER.includes(e))
      .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    const unique = [...new Set(efforts)].slice(0, 16);
    const defaultEffort =
      unique.length === 0 ? undefined : id === current && currentEffort !== undefined && unique.includes(currentEffort) ? currentEffort : unique.includes('high') ? 'high' : unique.at(-1);
    out.push({
      id,
      label: (str(raw['name']) ?? id).slice(0, 128),
      ...(unique.length === 0 ? {} : { efforts: unique }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(id === current ? { isDefault: true } : {}),
    });
  }
  return out.slice(0, 64);
}

/** available_commands_update → 斜杠菜单 */
export function commandsFrom(update: Rec): SlashCommand[] {
  const list = Array.isArray(update['availableCommands']) ? update['availableCommands'] : [];
  const out: SlashCommand[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const name = str(raw['name'])?.replace(/^\//, '');
    if (name === undefined || name.length > 64) continue;
    const description = str(raw['description']);
    out.push({ name, ...(description === undefined ? {} : { description: description.slice(0, 300) }), source: 'user' });
  }
  return out.slice(0, 200);
}

/** session/list 的元素 → SessionMeta */
export function sessionToMeta(raw: unknown): SessionMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionId = str(raw['sessionId']);
  if (sessionId === undefined) return undefined;
  const updated = str(raw['updatedAt']);
  const at = updated === undefined ? NaN : Date.parse(updated);
  const title = str(raw['title']);
  return {
    sessionId,
    title: title ?? '',
    state: 'idle',
    lastActivityAt: Number.isFinite(at) ? at : 0,
    cwd: str(raw['cwd']) ?? '',
    model: '',
    permissionMode: 'default',
    costUsd: 0,
    engine: GEMINI_ENGINE_ID,
    ...(title === undefined ? {} : { lastEvent: title }),
  };
}

export type GeminiClient = Pick<AcpClient, 'call' | 'notify' | 'dispose'> &
  Partial<Pick<AcpClient, 'hold' | 'release' | 'recycle' | 'retireStale' | 'restart' | 'agentVersion'>>;

export interface GeminiEngineOptions {
  /** Dedicated controller process only. Settings can arrive before the
   * await continuation that binds the new session to this engine. */
  captureStartupSettings?: boolean;
  /** 原生主控的内部会话：不进列表、不占分页名额、不用来探测模型目录 */
  isInternalSession?: (sessionId: string) => boolean;
  /** 每个进程的 spawn；不给的进程用不了（调用时报错） */
  spawn?: Partial<Record<GeminiProcessName, SpawnAcp>>;
  /** 直接给客户端（测试） */
  clients?: Partial<Record<GeminiProcessName, GeminiClient>>;
  clientVersion?: string;
  clientOptions?: Pick<AcpClientOptions, 'callTimeoutMs' | 'initTimeoutMs' | 'idleMs' | 'startRetryMs'>;
  /** agy 可执行文件的指纹（见 acp.ts 的 fileStamp）：变了就在下次起 worker 前换新进程 */
  binaryStamp?: () => string | undefined;
  /** `agy --version`（app 启动时探测）；没启动过进程前就靠它显示 */
  version?: () => Promise<string | undefined>;
  /** 经 agy statusLine 探测一次账号配额（5h / 1w）；不给 = 不上报配额 */
  probeQuota?: (signal: AbortSignal) => Promise<EngineRateWindow[] | undefined>;
  /** 非手动刷新配额的最小间隔（毫秒）；默认 60 秒 */
  quotaMinIntervalMs?: number;
  /** 一个 agy 会话都没有时，取模型目录用的 session/new 的目录；读历史找不到目录时也用它 */
  catalogCwd?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** summary 变了（登录状态、版本、模型目录、配额）：调用方广播 machine.info */
  onChange?: () => void;
}

export class GeminiEngine implements GeminiSessionClient {
  readonly #clients: Record<GeminiProcessName, GeminiClient>;
  readonly #sessions = new Map<string, GeminiSessionEvents>();
  /** 会话 → 加载在哪个进程（持有那个进程，不让它空闲退出） */
  readonly #loaded = new Map<string, GeminiProcess>();
  /** reader 里正在读历史的会话 → 收集到的重放 */
  readonly #collecting = new Map<string, Rec[]>();
  readonly #reading = new Map<string, Promise<HistoryItem[]>>();
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #onChange: () => void;
  readonly #catalogCwd: string;
  readonly #owned = new Map<string, SessionMeta>();
  readonly #notOwned = new Map<string, number>();
  readonly #probeQuota: ((signal: AbortSignal) => Promise<EngineRateWindow[] | undefined>) | undefined;
  readonly #quotaMinIntervalMs: number;
  #models: EngineModel[] = [];
  #commands: SlashCommand[] = [];
  #unavailableReason: string | undefined;
  #version: string | undefined;
  /** 更新后探测到的版本：跑着的进程可能还是旧版，界面显示磁盘上已装好的 */
  #installedVersion: string | undefined;
  #windows: EngineRateWindow[] = [];
  #rateAt = 0;
  #quotaRefreshing: Promise<void> | undefined;
  #quotaAbort: AbortController | undefined;
  #disposed = false;
  #onTitle: ((sessionId: string, title: string) => void) | undefined;
  #refreshing: Promise<void> | undefined;

  #startupSettings?: Rec[];
  readonly #internal: (sessionId: string) => boolean;

  constructor(options: GeminiEngineOptions) {
    this.#internal = options.isInternalSession ?? (() => false);
    if (options.captureStartupSettings) this.#startupSettings = [];
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    this.#onChange = options.onChange ?? (() => {});
    this.#catalogCwd = options.catalogCwd ?? homedir();
    this.#probeQuota = options.probeQuota;
    this.#quotaMinIntervalMs = options.quotaMinIntervalMs ?? DEFAULT_QUOTA_MIN_INTERVAL_MS;
    const make = (name: GeminiProcessName): GeminiClient =>
      options.clients?.[name] ??
      new AcpClient({
        spawn:
          options.spawn?.[name] ??
          (() => {
            throw new AcpError('没有 agy 可执行文件');
          }),
        clientVersion: options.clientVersion ?? '0',
        elicitation: name !== 'reader',
        ...options.clientOptions,
        ...(options.binaryStamp === undefined ? {} : { binaryStamp: options.binaryStamp }),
        ...(name === 'reader' ? { idleMs: options.clientOptions?.idleMs ?? READER_IDLE_MS } : {}),
        now: this.#now,
        log: this.#log,
        onNotification: (method, params) => this.#onNotification(name, method, params),
        onServerRequest: (id, method, params, reply) => this.#onServerRequest(name, id, method, params, reply),
        onExit: () => this.#onExit(name),
      });
    this.#clients = { main: make('main'), full: make('full'), reader: make('reader') };
    if (options.version !== undefined) {
      void options.version().then(
        (version) => {
          if (version === undefined || this.#version !== undefined) return;
          this.#version = version.slice(0, 64);
          this.#onChange();
        },
        () => {},
      );
    }
  }

  summary(): EngineSummary {
    const runningVersion = this.#clients.main.agentVersion ?? this.#clients.reader.agentVersion ?? this.#version;
    const version = this.#installedVersion ?? runningVersion;
    return {
      id: GEMINI_ENGINE_ID,
      displayName: 'Gemini',
      ...(version === undefined ? {} : { version }),
      available: this.#unavailableReason === undefined,
      ...(this.#unavailableReason === undefined ? {} : { unavailableReason: this.#unavailableReason.slice(0, 300) }),
      capabilities: { interactive: true, attachments: true, effort: true, restart: true },
      ...(this.#models.length === 0 ? {} : { models: this.#models }),
      modes: GEMINI_MODES,
      ...(this.#windows.length === 0 ? {} : { rateLimits: { windows: this.#windows, updatedAt: this.#rateAt } }),
    };
  }

  /** `agy update` 跑完：记下装好的版本；进程换成新版（有请求在途的等它们结束再换） */
  noteUpdated(version: string): void {
    if (/^\d/.test(version)) this.#installedVersion = version.slice(0, 64);
    for (const name of ['main', 'full', 'reader'] as const) this.#clients[name].recycle?.();
    this.#onChange();
  }

  /** 刷新账号级配额（5h / 1w）：单飞；非 force 时按间隔节流。不抛 */
  refreshQuota(options: { force?: boolean } = {}): Promise<void> {
    if (this.#disposed || this.#probeQuota === undefined) return Promise.resolve();
    if (this.#quotaRefreshing !== undefined) return this.#quotaRefreshing;
    if (options.force !== true && this.#rateAt > 0 && this.#now() - this.#rateAt < this.#quotaMinIntervalMs) {
      return Promise.resolve();
    }
    const task = this.#refreshQuota().finally(() => {
      if (this.#quotaRefreshing === task) this.#quotaRefreshing = undefined;
    });
    this.#quotaRefreshing = task;
    return task;
  }

  async #refreshQuota(): Promise<void> {
    const probe = this.#probeQuota;
    if (probe === undefined || this.#disposed) return;
    const abort = new AbortController();
    this.#quotaAbort = abort;
    try {
      const windows = await probe(abort.signal);
      if (this.#disposed || windows === undefined || windows.length === 0) return;
      const before = JSON.stringify(this.summary());
      this.#windows = windows;
      this.#rateAt = this.#now();
      if (JSON.stringify(this.summary()) !== before) this.#onChange();
    } catch (err) {
      if (!this.#disposed) {
        this.#log(`[gemini] 读取账号配额失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (this.#quotaAbort === abort) this.#quotaAbort = undefined;
    }
  }

  // ---- GeminiSessionClient ----

  call(where: GeminiProcessName, method: string, params: unknown, options?: AcpCallOptions): Promise<unknown> {
    return this.#clients[where].call(method, params, options);
  }

  notify(where: GeminiProcessName, method: string, params: unknown): void {
    this.#clients[where].notify(method, params);
  }

  attach(sessionId: string, session: GeminiSessionEvents): void {
    this.#sessions.set(sessionId, session);
  }

  detach(sessionId: string, session: GeminiSessionEvents): boolean {
    if (this.#sessions.get(sessionId) !== session) return false;
    this.#sessions.delete(sessionId);
    return true;
  }

  retireStale(where: GeminiProcess): boolean {
    return this.#clients[where].retireStale?.() ?? false;
  }

  setLoaded(sessionId: string, where: GeminiProcess | undefined): void {
    const previous = this.#loaded.get(sessionId);
    if (previous === where) return;
    if (previous !== undefined) {
      this.#loaded.delete(sessionId);
      this.#clients[previous].release?.();
    }
    if (where !== undefined) {
      this.#loaded.set(sessionId, where);
      this.#clients[where].hold?.();
    }
  }

  effortsOf(model: string): { efforts: readonly string[]; defaultEffort?: string | undefined } | undefined {
    const entry =
      model === GEMINI_DEFAULT_MODEL || model === '' ? this.#models.find((m) => m.isDefault === true) : this.#models.find((m) => m.id === model);
    return entry === undefined ? undefined : { efforts: entry.efforts ?? [], defaultEffort: entry.defaultEffort };
  }

  noteSessionResponse(response: unknown): void {
    const before = JSON.stringify(this.summary());
    const models = modelsFrom(response);
    if (models.length > 0) this.#models = models;
    // 能建 / 续接会话就说明登录没问题
    this.#unavailableReason = undefined;
    if (JSON.stringify(this.summary()) !== before) this.#onChange();
  }

  noteFailure(message: string, kind: ErrorKind): void {
    if (kind !== 'auth') return;
    const reason = `agy 未登录或登录已失效：${message}（在这台机器上运行 agy 登录后，重启 Gemini 进程）`;
    if (this.#unavailableReason === reason) return;
    this.#unavailableReason = reason;
    this.#onChange();
  }

  #onNotification(where: GeminiProcessName, method: string, params: Rec): void {
    if (method !== 'session/update') return;
    const sessionId = str(params['sessionId']);
    const update = params['update'];
    if (sessionId === undefined || !isRecord(update)) return;
    const kind = update['sessionUpdate'];
    if (this.#startupSettings && (kind === 'config_option_update' || kind === 'current_mode_update')) {
      if (this.#startupSettings.length <= 32) this.#startupSettings.push({ sessionId, update });
    }
    if (kind === 'available_commands_update') {
      const commands = commandsFrom(update);
      if (commands.length > 0) this.#commands = commands;
      return;
    }
    if (kind === 'session_info_update') {
      // reader 读的是存下来的标题；活跃进程只认会话当前所在的那个（评审 低8）
      const title = str(update['title']);
      if (title !== undefined && (where === 'reader' || this.#loaded.get(sessionId) === where)) this.#titleChanged(sessionId, title);
      return;
    }
    if (where === 'reader') {
      this.#collecting.get(sessionId)?.push(update);
      return;
    }
    // 只认会话当前所在进程的更新：换过进程的旧 worker 不该再影响它
    if (this.#loaded.get(sessionId) !== where) return;
    this.#sessions.get(sessionId)?.onUpdate(update);
  }

  #titleChanged(sessionId: string, title: string): void {
    const meta = this.#owned.get(sessionId);
    if (meta !== undefined && meta.title === title) return;
    if (meta !== undefined) this.#owned.set(sessionId, { ...meta, title, lastEvent: title });
    this.#onTitle?.(sessionId, title);
  }

  #onServerRequest(where: GeminiProcessName, id: unknown, method: string, params: Rec, reply: (result: unknown) => void): boolean {
    const sessionId = str(params['sessionId']);
    if (sessionId === undefined) return false;
    if (where === 'reader') {
      // 读历史时不该有审批或提问；万一有，直接取消
      if (method === 'session/request_permission') {
        reply({ outcome: { outcome: 'cancelled' } });
        return true;
      }
      if (method === 'elicitation/create') {
        reply({ action: 'cancel' });
        return true;
      }
      return false;
    }
    if (this.#loaded.get(sessionId) !== where) return false;
    return this.#sessions.get(sessionId)?.onServerRequest(id, method, params, reply) ?? false;
  }

  #onExit(where: GeminiProcessName): void {
    if (where === 'reader') return;
    for (const [sessionId, loadedIn] of [...this.#loaded]) {
      if (loadedIn !== where) continue;
      // 进程已经没了：持有计数随之清掉（release 对已停的进程无害）
      this.setLoaded(sessionId, undefined);
      this.#sessions.get(sessionId)?.onExit(where);
    }
  }

  // ---- 建会话 ----

  /**
   * 建一个新会话：会话 id 只能由 agy 生成（session/new）。建在模式对应的进程里，设好模式和模型；
   * 模式设不上就报错，不悄悄换成别的模式。
   */
  async startThread(args: {
    strictSettings?: boolean;
    cwd: string;
    model: string;
    engineMode?: string | undefined;
  }): Promise<{ threadId: string; model: string; engineMode: string; permissionMode: PermissionMode; initialEffort?: string }> {
    const mode = isGeminiMode(args.engineMode) ? args.engineMode : DEFAULT_GEMINI_MODE;
    const where = processOf(mode);
    let result: unknown;
    try {
      result = await this.#clients[where].call('session/new', { cwd: args.cwd, mcpServers: [] }, { timeoutMs: NEW_SESSION_TIMEOUT_MS });
    } catch (err) {
      this.noteFailure(err instanceof Error ? err.message : String(err), errorKindOf(err));
      throw err;
    }
    const sessionId = isRecord(result) ? str(result['sessionId']) : undefined;
    if (sessionId === undefined) throw new AcpError('session/new 没有返回 sessionId');
    this.noteSessionResponse(result);
    const modes = isRecord(result) ? result['modes'] : undefined;
    const close = () => this.#clients[where].call('session/close', { sessionId }).catch(() => {});
    const initialMode = isRecord(modes) ? str(modes['currentModeId']) : undefined;
    // 完全访问进程读用户自己的 agy 配置，默认模式不一定是 default：先按它报的核对，下面再切回 default
    if (args.strictSettings && (!initialMode || !confirmsConfig(result, GEMINI_DEFAULT_MODEL, initialMode))) {
      await close();
      throw new Error('agy 未确认初始配置');
    }
    if (initialMode !== acpModeOf(mode)) {
      try {
        if (args.strictSettings) this.#checkStartupStep(sessionId, result, initialMode!);
        const applied = await this.#clients[where].call('session/set_mode', { sessionId, modeId: acpModeOf(mode) });
        if (args.strictSettings && isRecord(applied) && 'configOptions' in applied &&
            !confirmsConfig(applied, configValue(result, 'model')!, acpModeOf(mode), configValue(result, 'thought_level')))
          throw new Error('agy 未确认权限模式');
      } catch (err) {
        await close();
        throw new Error(`agy 不能切到权限模式 ${mode}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    let model = configValue(result, 'model') ?? GEMINI_DEFAULT_MODEL;
    if (args.model !== '' && args.model !== GEMINI_DEFAULT_MODEL && args.model !== model) {
      try {
        if (args.strictSettings) this.#checkStartupStep(sessionId, result, acpModeOf(mode));
        const applied = await this.#clients[where].call('session/set_config_option', { sessionId, configId: 'model', value: args.model });
        result = applied;
        if (args.strictSettings && !confirmsConfig(applied, args.model, acpModeOf(mode)))
          throw new Error('模型设置未获确认');
      } catch (err) {
        await close();
        throw new Error(`agy 不能切到模型 ${args.model}：${err instanceof Error ? err.message : String(err)}`);
      }
      model = args.model;
    }
    return { threadId: sessionId, model, engineMode: mode, permissionMode: legacyFromMode(mode),
      ...(args.strictSettings && { initialEffort: configValue(result, 'thought_level') }) };
  }

  // A legitimate mode change can report the old model before the subsequent
  // model switch. Check each batch against its own configuration snapshot.
  #checkStartupStep(sessionId: string, response: unknown, mode: string): void {
    const updates = this.#startupSettings;
    if (!updates) return;
    if (updates.length > 32) throw new Error('主控启动时设置事件过多');
    const model = configValue(response, 'model')!;
    const effort = configValue(response, 'thought_level');
    for (const item of updates.splice(0)) {
      const update = item['update'];
      if (item['sessionId'] !== sessionId || !isRecord(update)) continue;
      if (update['sessionUpdate'] === 'current_mode_update'
          ? update['currentModeId'] !== mode
          : !confirmsConfig(update, model, mode, effort)) throw new Error('agy 启动设置不一致');
    }
  }

  createSession(args: CreateSessionArgs & { strictSettings?: boolean; beforePrompt?: () => void; initialEffort?: string }): GeminiSession {
    const startup = this.#startupSettings;
    this.#startupSettings = undefined;
    if (args.strictSettings && startup && startup.length > 32) throw new Error('主控启动时设置事件过多');
    const session = new GeminiSession({
      initialEffort: args.initialEffort,
      strictSettings: args.strictSettings,
      beforePrompt: args.beforePrompt,
      sessionId: args.sessionId,
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permissionMode,
      engineMode: args.engineMode,
      effort: args.effort,
      resume: args.resume === true,
      client: this,
      emit: args.emit,
      onMeta: args.onMeta,
      onIdle: args.onIdle,
      onTurnEnd: () => void this.refreshQuota(),
      log: this.#log,
      now: this.#now,
    });
    if (startup && args.strictSettings) {
      for (const item of startup) {
        const update = item['update'];
        if (item['sessionId'] === args.sessionId && isRecord(update)) session.onUpdate(update);
      }
    }
    return session;
  }

  /** 斜杠菜单：agy 报来的命令和 skill（还没建过会话时先取一次目录） */
  async slashCommands(_cwd: string): Promise<SlashCommand[]> {
    if (this.#commands.length === 0) await this.refresh();
    return [...this.#commands];
  }

  /**
   * 取模型目录、斜杠命令、登录状态，不调模型、不耗额度：在 reader 里续接一个已有会话再关掉。
   * 没发过消息的会话 agy 也会存成文件（只是不列出），所以一个会话都没有时才 session/new
   * 失败写进 summary，不抛
   */
  refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #refresh(): Promise<void> {
    const reader = this.#clients.reader;
    try {
      // 挑最久没动过的：尽量不碰终端里正在用的会话
      const existing = (await this.listSessions()).sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
      let sessionId: string | undefined;
      let result: unknown;
      if (existing !== undefined) {
        sessionId = existing.sessionId;
        result = await reader.call(
          'session/resume',
          { sessionId, cwd: existing.cwd === '' ? this.#catalogCwd : existing.cwd, mcpServers: [] },
          { timeoutMs: NEW_SESSION_TIMEOUT_MS },
        );
      } else {
        result = await reader.call('session/new', { cwd: this.#catalogCwd, mcpServers: [] }, { timeoutMs: NEW_SESSION_TIMEOUT_MS });
        sessionId = isRecord(result) ? str(result['sessionId']) : undefined;
      }
      this.noteSessionResponse(result);
      // 命令清单紧跟着推来，稍等再关
      await Bun.sleep(200);
      if (sessionId !== undefined) await reader.call('session/close', { sessionId }).catch(() => {});
      void this.refreshQuota();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#log(`[gemini] 取模型目录失败：${message}`);
      const kind = errorKindOf(err);
      if (kind === 'auth') this.noteFailure(message, kind);
      else if (this.#models.length === 0) {
        this.#unavailableReason = `agy 不可用：${message}`;
        this.#onChange();
      }
    }
  }

  // ---- 目录 ----

  onTitle(listener: (sessionId: string, title: string) => void): void {
    this.#onTitle = listener;
  }

  async listSessions(): Promise<SessionMeta[]> {
    const metas: SessionMeta[] = [];
    let cursor: string | undefined;
    // 原生主控的内部会话不占名额：跳过多少页的量就多读多少页，另设页数硬顶
    let skipped = 0;
    for (let page = 0; page < LIST_PAGE_MAX * INTERNAL_PAGE_FACTOR && page - Math.floor(skipped) < LIST_PAGE_MAX; page++) {
      const result = await this.#clients.reader.call('session/list', cursor === undefined ? {} : { cursor });
      const sessions = isRecord(result) && Array.isArray(result['sessions']) ? result['sessions'] : [];
      let hidden = 0;
      for (const raw of sessions) {
        const meta = sessionToMeta(raw);
        if (meta === undefined) continue;
        if (this.#internal(meta.sessionId)) hidden += 1;
        else metas.push(meta);
      }
      if (hidden > 0) skipped += hidden / sessions.length;
      cursor = isRecord(result) ? str(result['nextCursor']) : undefined;
      if (cursor === undefined) break;
    }
    for (const meta of metas) {
      const previous = this.#owned.get(meta.sessionId);
      if (previous !== undefined && previous.title !== meta.title && meta.title !== '') this.#onTitle?.(meta.sessionId, meta.title);
    }
    this.#owned.clear();
    for (const meta of metas) this.#owned.set(meta.sessionId, meta);
    return metas;
  }

  listSessionsBounded(waitMs = LIST_WAIT_MS): Promise<SessionMeta[]> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.cachedSessions()), waitMs);
      this.listSessions().then(
        (metas) => {
          clearTimeout(timer);
          resolve(metas);
        },
        (err: unknown) => {
          clearTimeout(timer);
          this.#log(`[gemini] 列会话失败：${err instanceof Error ? err.message : String(err)}`);
          resolve(this.cachedSessions());
        },
      );
    });
  }

  cachedSessions(): SessionMeta[] {
    return [...this.#owned.values()];
  }

  metaOf(sessionId: string): SessionMeta | undefined {
    return this.#owned.get(sessionId);
  }

  /** 这个 id 是不是 agy 的会话（不在上次列表里就重新列一次；agy 不可用时抛错） */
  async owns(sessionId: string): Promise<boolean> {
    if (this.#internal(sessionId)) return false;
    if (this.#owned.has(sessionId) || this.#sessions.has(sessionId)) return true;
    const missAt = this.#notOwned.get(sessionId);
    if (missAt !== undefined && this.#now() - missAt < NOT_OWNED_TTL_MS) return false;
    await this.listSessions();
    if (this.#owned.has(sessionId)) {
      this.#notOwned.delete(sessionId);
      return true;
    }
    this.#notOwned.set(sessionId, this.#now());
    return false;
  }

  /** 完整历史（旧的在前）：reader 里 session/load 收集重放，再 session/close。同一会话并发只读一次 */
  history(sessionId: string): Promise<HistoryItem[]> {
    const running = this.#reading.get(sessionId);
    if (running !== undefined) return running;
    const task = this.#readHistory(sessionId).finally(() => {
      if (this.#reading.get(sessionId) === task) this.#reading.delete(sessionId);
    });
    this.#reading.set(sessionId, task);
    return task;
  }

  async #readHistory(sessionId: string): Promise<HistoryItem[]> {
    // 活跃会话 owns() 直接为真、不刷新列表：不在列表里就主动列一次（评审 中6）
    if (!this.#owned.has(sessionId)) await this.listSessions().catch(() => undefined);
    const meta = this.#owned.get(sessionId);
    const cwd = meta?.cwd !== undefined && meta.cwd !== '' ? meta.cwd : (this.#sessions.get(sessionId)?.currentCwd?.() ?? this.#catalogCwd);
    const updates: Rec[] = [];
    this.#collecting.set(sessionId, updates);
    try {
      await this.#clients.reader.call(
        'session/load',
        { sessionId, cwd, mcpServers: [] },
        { timeoutMs: HISTORY_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof AcpError && err.code === SESSION_NOT_FOUND) {
        if (this.#sessions.has(sessionId)) return [];
        throw new Error(`session not found: ${sessionId}`);
      }
      throw err;
    } finally {
      this.#collecting.delete(sessionId);
    }
    await this.#clients.reader.call('session/close', { sessionId }).catch(() => {});
    return replayToHistory(sessionId, updates, meta?.lastActivityAt ?? this.#now());
  }

  /** agy 没有改名、删除会话的接口（ACP 和命令行都没有） */
  async rename(_sessionId: string, _title: string): Promise<void> {
    throw new Error('agy 不支持改名会话');
  }

  async delete(_sessionId: string): Promise<void> {
    throw new Error('agy 不支持删除会话');
  }

  /** 机器页「重启 Gemini」：换掉全部 agy 进程（重新登录、改配置后）；轮次在跑与否由调用方先查 */
  async restartProcess(): Promise<void> {
    for (const name of ['main', 'full', 'reader'] as const) this.#clients[name].restart?.();
    const before = JSON.stringify(this.summary());
    this.#unavailableReason = undefined;
    this.#installedVersion = undefined;
    this.#log('[gemini] agy 进程已按请求重启');
    if (JSON.stringify(this.summary()) !== before) this.#onChange();
    await this.refresh();
    void this.refreshQuota({ force: true });
  }

  dispose(): void {
    this.#disposed = true;
    this.#quotaAbort?.abort();
    this.#quotaAbort = undefined;
    this.#sessions.clear();
    for (const name of ['main', 'full', 'reader'] as const) this.#clients[name].dispose();
  }
}
