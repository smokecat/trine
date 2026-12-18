/**
 * 一个活跃的 Gemini 会话（agy acp）：trine 的会话语义 ↔ ACP 的 session/prompt 与 session/update。
 *
 * 帧序列对齐 ClaudeSession / CodexSession（client 不区分引擎）：user.message 在消息出队时发，
 * running → 思考 / 文本 / 工具 → run.done → idle。排队用 trine 自己的 InputQueue。
 *
 * ACP 的一轮就是一次 session/prompt 请求：它挂到整轮结束（含后台任务）才应答。中间的进展全部经
 * session/update 推来；文本块没有消息 id，这里自己分段：工具调用前后各算一条回复。
 *
 * 续接用 session/resume（不重放历史）。会话跑在哪个 agy 进程由权限模式决定：完全访问在带
 * `--dangerously-skip-permissions` 的进程里，其余在主进程里（见 modes.ts）；换档跨进程时，在下一轮
 * 之前先在旧进程 close、再到新进程 resume。
 */
import { randomUUID } from 'node:crypto';
import type { BgTask, ContextUsage, PermissionMode, PermissionOption, SessionState } from '@trine/core';
import { waitingForTool } from '@trine/core/permission';
import type { PreparedInput } from '../../bridge/attachments.ts';
import { Heartbeat } from '../../bridge/heartbeat.ts';
import type { PendingPermissionSnapshot, PermissionVerdict } from '../../bridge/permission.ts';
import { InputQueue } from '../../bridge/queue.ts';
import type { SessionRuntimeMeta, StopBgTaskResult } from '../../bridge/session.ts';
import { toSingleLine } from '../../bridge/summarize.ts';
import type { EventBody } from '../../bridge/types.ts';
import type { EngineSession } from '../types.ts';
import { AcpError, isBinaryGone, type AcpCallOptions } from './acp.ts';
import { encodeQuestionAnswers, parseQuestionElicitation, type ParsedQuestionElicitation } from './elicitation.ts';
import { toolResult } from './history.ts';
import { GEMINI_DEFAULT_MODEL } from './ids.ts';
import { acpModeOf, isGeminiMode, legacyFromMode, modeFromLegacy, processOf, type GeminiModeId, type GeminiProcess } from './modes.ts';
import { acpContentText, acpDiffs, toolFromAcp } from './tools.ts';

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface GeminiSessionClient {
  call(where: GeminiProcess, method: string, params: unknown, options?: AcpCallOptions): Promise<unknown>;
  notify(where: GeminiProcess, method: string, params: unknown): void;
  /** 注册这个会话的更新与审批（两个进程的都转给它） */
  attach(sessionId: string, session: GeminiSessionEvents): void;
  /** 只解绑自己（回收等待期间可能已经建了新实例）。返回是否真的解绑了 */
  detach(sessionId: string, session: GeminiSessionEvents): boolean;
  /** 会话现在加载在哪个进程（undefined = 没加载）：引擎据此持有 / 放开进程，进程空闲才退出 */
  setLoaded(sessionId: string, where: GeminiProcess | undefined): void;
  /** 进程跑的是已被替换的旧版 agy：没有请求在途就换新进程（同步触发 onExit），返回是否换了 */
  retireStale?(where: GeminiProcess): boolean;
  /** session/new、session/resume 的应答：引擎记下模型目录 */
  noteSessionResponse?(response: unknown): void;
  /** 认证类失败：引擎把自己标成不可用 */
  noteFailure?(message: string, kind: ErrorKind): void;
  /** 这个模型能选的思考强度；目录还没拿到或没有这个模型时 undefined */
  effortsOf(model: string): { efforts: readonly string[]; defaultEffort?: string | undefined } | undefined;
}

export interface GeminiSessionEvents {
  onUpdate(update: Rec): void;
  /** 返回 false 表示不处理，由调用方回错误 */
  onServerRequest(id: unknown, method: string, params: Rec, reply: (result: unknown) => void): boolean;
  /** 这个进程退出了：加载在里面的会话没了 */
  onExit(where: GeminiProcess): void;
  currentCwd?(): string;
}

export interface GeminiSessionOptions {
  strictSettings?: boolean;
  beforePrompt?: () => void;
  initialEffort?: string;
  sessionId: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  engineMode?: string | undefined;
  effort?: string | undefined;
  /** true = 已有的会话，发消息前要 session/resume；false = 刚 session/new 的，已加载在模式对应的进程里 */
  resume: boolean;
  client: GeminiSessionClient;
  emit: (body: EventBody) => void;
  onMeta?: ((meta: SessionRuntimeMeta) => void) | undefined;
  onIdle?: (() => void) | undefined;
  /** 正常一轮结束后调（刷新账号配额） */
  onTurnEnd?: (() => void) | undefined;
  log?: ((line: string) => void) | undefined;
  now?: () => number;
}

export type ErrorKind = 'quota' | 'auth' | 'config' | 'other';

/** session/resume 要连 MCP、读配置，给宽一点 */
const RESUME_TIMEOUT_MS = 120_000;
/** 审批卡上 diff 文本的上限（整文件内容可能很大） */
const DIFF_TEXT_MAX = 60_000;
/** agy 的会话不存在（1.5.15 起是 -32002） */
export const SESSION_NOT_FOUND = -32002;

/** agy 的决定选项 id → 中文标签；不认识的用 agy 给的名字（如「总是允许 npm test」） */
const OPTION_LABELS: Record<string, string> = {
  allow: '批准',
  deny: '拒绝',
};

interface PendingBase {
  requestId: string;
  rpcId: unknown;
  toolName: string;
  input: Record<string, unknown>;
  requestedAt: number;
  reply: (result: unknown) => void;
}

interface PendingPermissionApproval extends PendingBase {
  kind: 'permission';
  options: PermissionOption[];
  /** 拒绝时回的 agy optionId；没有就回 cancelled */
  reject: string | undefined;
}

interface PendingElicitationApproval extends PendingBase {
  kind: 'elicitation';
  elicitation: ParsedQuestionElicitation;
}

type PendingApproval = PendingPermissionApproval | PendingElicitationApproval;

export function errorKindOf(err: unknown): ErrorKind {
  const code = err instanceof AcpError ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 429 || /quota|rate limit|resource.?exhausted|prepaid balance/i.test(message)) return 'quota';
  if (code === -32000 || /unauthenticated|authenticat|api key|credential|not logged|login required|sign in/i.test(message)) return 'auth';
  if (code === 400 || code === 404 || /model.*not found|invalid model/i.test(message)) return 'config';
  return 'other';
}

/** 带附件的内容（Claude 的内容块）→ ACP 的 ContentBlock */
export function toPrompt(text: string, prepared: PreparedInput['content'] | undefined): unknown[] {
  if (prepared === undefined || typeof prepared === 'string') return [{ type: 'text', text: prepared ?? text }];
  const out: unknown[] = [];
  for (const block of prepared as unknown[]) {
    if (!isRecord(block)) continue;
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      out.push({ type: 'text', text: block['text'] });
    } else if (block['type'] === 'image' && isRecord(block['source'])) {
      const { media_type: media, data } = block['source'];
      if (typeof media === 'string' && typeof data === 'string') out.push({ type: 'image', mimeType: media, data });
    }
  }
  return out.length === 0 ? [{ type: 'text', text }] : out;
}

function cap(text: string): string {
  return text.length <= DIFF_TEXT_MAX ? text : `${text.slice(0, DIFF_TEXT_MAX)}\n…（已截断，原文共 ${text.length} 字符）`;
}

/** agy 的决定选项 → trine 的选项；不认识 kind 的不显示 */
export function optionsFrom(raw: unknown): { options: PermissionOption[]; reject: string | undefined } {
  const options: PermissionOption[] = [];
  let reject: string | undefined;
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry)) continue;
    const id = str(entry['optionId']);
    if (id === undefined || id.length > 64) continue;
    const kind =
      entry['kind'] === 'allow_once'
        ? 'allow_once'
        : entry['kind'] === 'allow_always'
          ? 'allow_session'
          : entry['kind'] === 'reject_once' || entry['kind'] === 'reject_always'
            ? 'reject'
            : undefined;
    if (kind === undefined) continue;
    if (kind === 'reject') {
      // 只给一个拒绝按钮
      if (reject !== undefined) continue;
      reject = id;
    }
    const label = (OPTION_LABELS[id] ?? str(entry['name']) ?? id).slice(0, 64);
    options.push({ id, label, kind });
  }
  if (reject === undefined) options.push({ id: 'cancel', label: '拒绝', kind: 'reject' });
  return { options, reject };
}

/** config_option_update / set_config_option 应答里某个配置项的当前值 */
export function configValue(source: unknown, id: string): string | undefined {
  const list = isRecord(source) && Array.isArray(source['configOptions']) ? source['configOptions'] : [];
  for (const option of list) {
    if (isRecord(option) && option['id'] === id) return str(option['currentValue']);
  }
  return undefined;
}

/** The ACP config list is a snapshot. Reject duplicate option ids and
 * validate every selected dimension, including those a model switch resets. */
export function confirmsConfig(source: unknown, model: string, mode: string, effort?: string): boolean {
  if (!isRecord(source) || !Array.isArray(source['configOptions'])) return false;
  const values = new Map<string, string>();
  for (const item of source['configOptions']) {
    if (!isRecord(item)) return false;
    const id = str(item['id']);
    if (id !== 'mode' && id !== 'model' && id !== 'thought_level') continue;
    const value = str(item['currentValue']);
    if (!value || values.has(id)) return false;
    values.set(id, value);
  }
  return values.get('mode') === mode && !!values.get('model') && values.get('model') !== GEMINI_DEFAULT_MODEL &&
    (model === GEMINI_DEFAULT_MODEL || values.get('model') === model) &&
    (effort === undefined || values.get('thought_level') === effort);
}

export class GeminiSession implements EngineSession, GeminiSessionEvents {
  readonly sessionId: string;
  readonly #client: GeminiSessionClient;
  readonly #emit: (body: EventBody) => void;
  readonly #onMeta: ((meta: SessionRuntimeMeta) => void) | undefined;
  readonly #onIdle: (() => void) | undefined;
  readonly #onTurnEnd: (() => void) | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #queue: InputQueue;
  readonly #heartbeat: Heartbeat;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #inFlightTools = new Map<string, number>();
  readonly #attachments = new Map<string, { attachments: NonNullable<PreparedInput['attachments']>; cli: boolean }>();

  readonly permissions = {
    snapshot: (): readonly PendingPermissionSnapshot[] =>
      [...this.#pending.values()].map((p) => ({
        requestId: p.requestId,
        toolName: p.toolName,
        input: p.input,
        requestedAt: p.requestedAt,
        ...(p.kind === 'permission' ? { options: p.options } : {}),
      })),
  };

  #state: SessionState = 'idle';
  #cwd: string;
  /** 用户选的模型（agy 的 model 配置项的值）；GEMINI_DEFAULT_MODEL = 不指定 */
  #model: string;
  /** agy 报的当前模型，只用来显示 */
  #reportedModel: string | undefined;
  /** 用户明确选的模式；没选过就不改会话自己的（续接终端里开的会话不悄悄放宽） */
  #mode: GeminiModeId | undefined;
  /** agy 确认在用的模式（新建时设好的、续接应答、切换成功、它自己推来的变化）；切换失败时回到它 */
  #reportedMode: GeminiModeId | undefined;
  #legacyMode: PermissionMode;
  /** 用户选的思考强度；agy 报的只显示 */
  #effort: string | undefined;
  #reportedEffort: string | undefined;
  /** 模式 / 模型 / 强度改了、还没告诉 agy（没加载时先记着，加载后补发） */
  #modeDirty: boolean;
  #modelDirty: boolean;
  #effortDirty: boolean;
  /** 会话加载在哪个进程（undefined = 没加载） */
  #loadedIn: GeminiProcess | undefined;
  #context: ContextUsage | undefined;
  #lastActivityAt: number;
  #running = false;
  #stopping = false;
  /** 正在为本会话换掉旧版进程：随之而来的 onExit 不算这一轮失败 */
  #recovering = false;
  #closed = false;
  /** 这一轮的 session/prompt 已发出：之前到的更新不属于这一轮 */
  #promptSent = false;
  #turnStartedAt = 0;
  #toolCount = 0;
  #permissionCount = 0;
  #firstPrompt: string | undefined;
  /** 每轮结束加一：await 回来发现代际变了，说明那一轮已结束（退出、关闭），不能再动状态 */
  #generation = 0;
  /** 当前这条回复（思考 + 文本）的 id 与已流出的全文 */
  #messageId: string | undefined;
  #messageText = '';

  readonly #strictSettings: boolean;
  readonly #beforePrompt?: () => void;
  #strictConflict = false;
  #strictModel?: string;
  #strictEffort?: string;

  constructor(options: GeminiSessionOptions) {
    this.#strictSettings = options.strictSettings === true;
    this.#beforePrompt = options.beforePrompt;
    this.#reportedEffort = options.initialEffort;
    if (!options.effort) this.#strictEffort = options.initialEffort;
    this.sessionId = options.sessionId;
    this.#client = options.client;
    this.#emit = options.emit;
    this.#onMeta = options.onMeta;
    this.#onIdle = options.onIdle;
    this.#onTurnEnd = options.onTurnEnd;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#queue = new InputQueue({ now: this.#now });
    this.#heartbeat = new Heartbeat({ emit: this.#emit, now: this.#now });
    this.#cwd = options.cwd;
    this.#model = options.model === '' ? GEMINI_DEFAULT_MODEL : options.model;
    this.#mode = isGeminiMode(options.engineMode) ? options.engineMode : undefined;
    this.#legacyMode = this.#mode === undefined ? options.permissionMode : legacyFromMode(this.#mode);
    this.#effort = options.effort;
    this.#lastActivityAt = this.#now();
    this.#client.attach(this.sessionId, this);
    if (options.resume) {
      this.#loadedIn = undefined;
      this.#modeDirty = this.#mode !== undefined;
      this.#modelDirty = this.#model !== GEMINI_DEFAULT_MODEL;
      this.#effortDirty = this.#effort !== undefined;
    } else {
      // 新建的会话：引擎在 session/new 时已在对应进程里建好、设好模式和模型
      this.#loadedIn = processOf(this.#mode);
      this.#reportedMode = this.#mode;
      this.#modeDirty = false;
      this.#modelDirty = false;
      this.#effortDirty = this.#effort !== undefined;
      this.#client.setLoaded(this.sessionId, this.#loadedIn);
    }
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
    return this.#loadedIn !== undefined;
  }
  get bgRunningCount(): number {
    return 0;
  }
  get permissionMode(): PermissionMode {
    return this.#legacyMode;
  }
  /** 当前工作目录（引擎读历史时，会话还不在列表里就用它） */
  currentCwd(): string {
    return this.#cwd;
  }
  /** 用户选的强度（要持久化的是它）；agy 报的只显示 */
  get effort(): string | undefined {
    return this.#effort;
  }

  meta(): SessionRuntimeMeta {
    const mode = this.#mode ?? this.#reportedMode;
    const model = this.#model === GEMINI_DEFAULT_MODEL ? (this.#reportedModel ?? this.#model) : this.#model;
    const effort = this.#effort ?? this.#reportedEffort;
    const firstPending = this.#pending.values().next().value;
    return {
      sessionId: this.sessionId,
      state: this.#state,
      costUsd: 0,
      lastActivityAt: this.#lastActivityAt,
      cwd: this.#cwd,
      model,
      permissionMode: this.#legacyMode,
      ...(mode === undefined ? {} : { engineMode: mode }),
      ...(effort === undefined ? {} : { effort }),
      ...(this.#state === 'waiting_permission' && firstPending !== undefined ? { waitingFor: waitingForTool(firstPending.toolName) } : {}),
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

  send(clientMsgId: string, text: string, prepared?: PreparedInput): { duplicate: boolean; uuid?: string } {
    this.#touch();
    if (!this.#running) this.#stopping = false;
    const result = this.#queue.enqueue(clientMsgId, text, prepared?.content);
    if (result.duplicate) {
      this.#emit({ type: 'input.queued', clientMsgId });
      return { duplicate: true };
    }
    this.#attachments.set(clientMsgId, { attachments: prepared?.attachments ?? [], cli: !!prepared?.cliId });
    if (this.#running) this.#emit({ type: 'input.queued', clientMsgId });
    else void this.#runNext();
    return { duplicate: false };
  }

  recall(clientMsgId: string): boolean {
    this.#touch();
    if (!this.#queue.recall(clientMsgId)) return false;
    this.#attachments.delete(clientMsgId);
    this.#emit({ type: 'input.cancelled', clientMsgId, reason: 'recalled' });
    return true;
  }

  async #runNext(): Promise<void> {
    if (this.#running || this.#closed) return;
    const next = this.#queue.takeNext();
    if (next === undefined) return;
    this.#running = true;
    this.#queue.setRunning(true);
    this.#turnStartedAt = this.#now();
    this.#toolCount = 0;
    this.#permissionCount = 0;
    this.#messageId = undefined;
    this.#messageText = '';
    this.#promptSent = false;
    const prepared = this.#attachments.get(next.clientMsgId);
    const attachments = prepared?.attachments ?? [];
    this.#attachments.delete(next.clientMsgId);
    if (!next.text.trim().startsWith('/')) this.#firstPrompt ??= toSingleLine(next.text);
    this.#emit({
      type: 'user.message',
      ...(prepared?.cli ? { origin: 'cli' as const } : {}),
      messageId: next.clientMsgId,
      clientMsgId: next.clientMsgId,
      text: next.text,
      ...(attachments.length === 0 ? {} : { attachments }),
    });
    this.#setState('running');
    this.#heartbeat.start();
    const generation = this.#generation;
    const stale = (): boolean => generation !== this.#generation || this.#closed;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.#ensureLoaded();
        if (stale()) return;
        const refused = await this.#applySettings();
        if (stale()) return;
        if (this.#strictConflict) {
          this.#failTurn('config', '主控执行设置未确认');
          return;
        }
        if (refused !== undefined) {
          // 没切成的模式可能更严：不能按用户以为的权限跑这一轮
          this.#failTurn('config', refused);
          return;
        }
        if (this.#stopping) {
          this.#finish('cancelled');
          return;
        }
        const where = this.#loadedIn!;
        if (this.#strictSettings) {
          this.#strictModel = this.#model === GEMINI_DEFAULT_MODEL ? this.#reportedModel : this.#model;
          this.#strictEffort = this.#effort ?? this.#reportedEffort;
        }
        this.#beforePrompt?.();
        this.#promptSent = true;
        const result = await this.#client.call(
          where,
          'session/prompt',
          { sessionId: this.sessionId, prompt: toPrompt(next.text, next.content) },
          { timeoutMs: null },
        );
        if (stale()) return;
        if (this.#strictSettings && (this.#strictConflict || !isRecord(result) || result['stopReason'] !== 'end_turn')) {
          this.#failTurn('other', 'agy 没有确认本轮完成');
          return;
        }
        this.#finish(isRecord(result) ? str(result['stopReason']) : undefined);
        return;
      } catch (err) {
        if (stale()) return;
        // agy 已自更新、主进程起不了 worker：这一轮还没开始跑，换新进程后自动重来一次
        if (!this.#strictSettings && attempt === 0 && isBinaryGone(err) && !this.#stopping && this.#retireStale()) {
          this.#log(`[gemini] 会话 ${this.sessionId}：agy 已更新，换新进程后重发这一轮`);
          this.#promptSent = false;
          continue;
        }
        const kind = errorKindOf(err);
        const raw = err instanceof Error ? err.message : String(err);
        const message = isBinaryGone(err)
          ? `agy 已在后台更新，旧进程起不了新会话；其他会话这一轮结束后会自动换新进程，届时重发即可（${raw}）`
          : raw;
        if (kind === 'auth') this.#client.noteFailure?.(message, kind);
        this.#failTurn(kind, message);
        return;
      }
    }
  }

  /** 换掉旧版 agy 进程：本会话随之卸载（不算这一轮失败），下次 ensureLoaded 在新进程续接 */
  #retireStale(): boolean {
    const where = this.#loadedIn ?? processOf(this.#mode ?? this.#reportedMode);
    this.#recovering = true;
    try {
      return this.#client.retireStale?.(where) ?? false;
    } finally {
      this.#recovering = false;
    }
  }

  /**
   * 会话要加载在模式对应的进程里；在另一个进程（换过档）就先在那边关掉。续接期间用户可能又换了档
   * （评审 高1）：续接完再核对一次，不对就再换，绝不在跳过审批的进程里跑用户已经收紧的一轮
   */
  async #ensureLoaded(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const target = processOf(this.#mode ?? this.#reportedMode);
      if (this.#loadedIn === target && this.#unloading === undefined) return;
      await this.#unload();
      await this.#resumeIn(target);
      if (processOf(this.#mode ?? this.#reportedMode) === target) return;
    }
    throw new Error('权限模式在续接期间反复切换，这一轮没有发出，请重发');
  }

  async #resumeIn(target: GeminiProcess): Promise<void> {
    // 先登记再续接：应答之后紧跟着的更新（用量、配置）要能路由到这里
    this.#client.setLoaded(this.sessionId, target);
    let response: unknown;
    try {
      response = await this.#client.call(
        target,
        'session/resume',
        { sessionId: this.sessionId, cwd: this.#cwd, mcpServers: [] },
        { timeoutMs: RESUME_TIMEOUT_MS },
      );
    } catch (err) {
      this.#client.setLoaded(this.sessionId, undefined);
      if (err instanceof AcpError && err.code === SESSION_NOT_FOUND) {
        throw new Error('agy 里找不到这个会话（可能已在别处删除）');
      }
      throw err;
    }
    if (this.#closed) {
      // 续接期间会话被关了（评审 中3）：那边刚开的 worker 也要关掉，不留持有
      this.#client.setLoaded(this.sessionId, undefined);
      await this.#client.call(target, 'session/close', { sessionId: this.sessionId }).catch(() => {});
      throw new Error('会话已关闭');
    }
    this.#loadedIn = target;
    // 续接前换过进程（agy 已更新）会把先登记的持有清掉：补登（同一进程时无操作）
    this.#client.setLoaded(this.sessionId, target);
    this.#client.noteSessionResponse?.(response);
    const modes = isRecord(response) ? response['modes'] : undefined;
    const current = isRecord(modes) ? str(modes['currentModeId']) : undefined;
    // 完全访问进程的默认模式来自用户配置，不是 default 时由下面的 #modeDirty 在发消息前切回去
    if (this.#strictSettings && (!current ||
        !confirmsConfig(response, GEMINI_DEFAULT_MODEL, current) ||
        (isRecord(response) && response['sessionId'] !== undefined && response['sessionId'] !== this.sessionId)))
      throw new Error('agy 未确认续接配置');
    // 完全访问进程里的会话 ACP 模式是 default，实际在用的是 full
    const actual: GeminiModeId | undefined = target === 'full' ? 'full' : isGeminiMode(current) && current !== 'full' ? current : undefined;
    if (actual !== undefined) {
      this.#reportedMode = actual;
      if (this.#mode === undefined) this.#legacyMode = legacyFromMode(actual);
    }
    // 新 worker 的设置以它报的为准：和用户选的不一样就补设（评审 中5）
    this.#modeDirty = this.#mode !== undefined && acpModeOf(this.#mode) !== current;
    this.#noteConfig(response);
    if (this.#strictSettings) {
      if (this.#model === GEMINI_DEFAULT_MODEL) this.#strictModel = this.#reportedModel;
      if (!this.#effort && (this.#model === GEMINI_DEFAULT_MODEL || this.#model === this.#reportedModel))
        this.#strictEffort = this.#reportedEffort;
    }
    this.#modelDirty = this.#model !== GEMINI_DEFAULT_MODEL && this.#reportedModel !== this.#model;
    this.#effortDirty = this.#effort !== undefined && this.#reportedEffort !== this.#effort;
    this.#onMeta?.(this.meta());
  }

  /** 正在关的旧 worker（换目录时异步关）：续接前要等它关完（评审 中4） */
  #unloading: Promise<void> | undefined;

  /** 在当前进程里关掉会话（换进程、换目录前）；关不掉不要紧，进程退出时一起没了 */
  async #unload(): Promise<void> {
    const where = this.#loadedIn;
    if (where !== undefined) {
      this.#loadedIn = undefined;
      this.#client.setLoaded(this.sessionId, undefined);
      const closing = this.#client.call(where, 'session/close', { sessionId: this.sessionId }).then(
        () => {},
        () => {},
      );
      const previous = this.#unloading;
      const all = Promise.all([previous, closing]).then(() => {});
      this.#unloading = all;
      void all.finally(() => {
        if (this.#unloading === all) this.#unloading = undefined;
      });
    }
    await this.#unloading;
  }

  #noteConfig(source: unknown): void {
    const model = configValue(source, 'model');
    const effort = configValue(source, 'thought_level');
    if (model !== undefined) this.#reportedModel = model;
    if (effort !== undefined) this.#reportedEffort = effort;
  }

  /**
   * 把记着的模式 / 模型 / 强度告诉 agy。模式没切成时回到 agy 确认在用的模式并返回原因（调用方据此
   * 不发这一轮）；模型、强度没切成只提示
   */
  async #applySettings(): Promise<string | undefined> {
    const where = this.#loadedIn;
    if (where === undefined) return undefined;
    let refused: string | undefined;
    if (this.#modeDirty && this.#mode !== undefined) {
      this.#modeDirty = false;
      const mode = this.#mode;
      try {
        const applied = await this.#client.call(where, 'session/set_mode', { sessionId: this.sessionId, modeId: acpModeOf(mode) });
        if (this.#strictSettings && isRecord(applied) && 'configOptions' in applied &&
            !confirmsConfig(applied, this.#reportedModel!, acpModeOf(mode), this.#reportedEffort))
          throw new Error('agy 未确认权限模式');
        this.#reportedMode = mode;
      } catch (err) {
        refused = toSingleLine(`agy 没能切到权限模式 ${mode}：${err instanceof Error ? err.message : String(err)}`, 300);
        if (this.#mode === mode) {
          this.#mode = this.#reportedMode;
          this.#legacyMode = legacyFromMode(this.#reportedMode);
          this.#onMeta?.(this.meta());
        }
      }
    }
    if (this.#modelDirty) {
      this.#modelDirty = false;
      if (this.#model !== GEMINI_DEFAULT_MODEL) await this.#setConfig(where, 'model', this.#model, '模型');
    }
    if (this.#effortDirty) {
      this.#effortDirty = false;
      if (this.#effort !== undefined) await this.#setConfig(where, 'thought_level', this.#effort, '思考强度');
    }
    return refused;
  }

  async #setConfig(where: GeminiProcess, configId: string, value: string, label: string): Promise<void> {
    try {
      const response = await this.#client.call(where, 'session/set_config_option', { sessionId: this.sessionId, configId, value });
      this.#noteConfig(response);
      if (this.#strictSettings && (!confirmsConfig(response, this.#strictModel ?? this.#model, acpModeOf(this.#mode!),
          this.#strictEffort ?? (this.#effortDirty ? undefined : this.#effort)) || configValue(response, configId) !== value))
        throw new Error('agy 未确认所选模型或强度');
    } catch (err) {
      if (this.#strictSettings) throw err;
      this.#emit({
        type: 'error.transient',
        attempt: 1,
        reason: toSingleLine(`切换${label}失败（${value}）：${err instanceof Error ? err.message : String(err)}`, 200),
      });
    }
  }

  onUpdate(update: Rec): void {
    switch (update['sessionUpdate']) {
      // 会话级的状态，不管什么时候到都要记
      case 'current_mode_update':
        this.#modeUpdated(str(update['currentModeId']));
        return;
      case 'config_option_update':
        if (this.#strictSettings && !confirmsConfig(update, this.#strictModel ?? this.#model,
            acpModeOf(this.#mode!), this.#strictEffort ?? (this.#effortDirty ? undefined : this.#effort))) {
          this.#rejectSettings();
          return;
        }
        this.#noteConfig(update);
        return;
      case 'usage_update':
        this.#usage(update);
        return;
      default:
        break;
    }
    // 轮外迟到的更新（含附着时可能的重放）不是这一轮的
    if (!this.#promptSent || !this.#running || this.#closed) return;
    switch (update['sessionUpdate']) {
      case 'agent_message_chunk': {
        const text = this.#chunkText(update['content']);
        if (text === undefined) return;
        this.#heartbeat.noteActivity();
        this.#touch();
        const id = this.#currentMessage();
        this.#messageText += text;
        this.#emit({ type: 'assistant.delta', messageId: id, text });
        return;
      }
      case 'agent_thought_chunk': {
        // 思考正文不进时间线（与 Claude 一致），只给「思考中」
        this.#heartbeat.noteActivity();
        if (this.#messageId !== undefined) return;
        this.#emit({ type: 'thinking.start', messageId: this.#currentMessage() });
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.#tool(update);
        return;
      default:
        return;
    }
  }

  #usage(update: Rec): void {
    const used = update['used'];
    const size = update['size'];
    if (typeof used !== 'number' || used < 0 || typeof size !== 'number' || size <= 0) return;
    this.#context = { usedTokens: Math.round(used), maxTokens: Math.round(size), percent: (used / size) * 100, at: this.#now() };
  }

  #chunkText(content: unknown): string | undefined {
    if (!isRecord(content) || content['type'] !== 'text') return undefined;
    return typeof content['text'] === 'string' && content['text'] !== '' ? content['text'] : undefined;
  }

  #currentMessage(): string {
    this.#messageId ??= randomUUID();
    return this.#messageId;
  }

  /** 这条回复结束（工具调用前、轮结束时）：发全文，之后的文本算下一条 */
  #closeMessage(): void {
    if (this.#messageId !== undefined && this.#messageText !== '') {
      this.#emit({ type: 'assistant.done', messageId: this.#messageId, text: this.#messageText });
    }
    this.#messageId = undefined;
    this.#messageText = '';
  }

  #rejectSettings(): void {
    this.#strictConflict = true;
    if (this.#promptSent && this.#running) {
      void this.stop().catch(() => {});
      this.#failTurn('config', '主控会话设置发生变化');
    }
  }

  #modeUpdated(mode: string | undefined): void {
    if (this.#strictSettings && (!this.#mode || mode !== acpModeOf(this.#mode))) {
      this.#rejectSettings();
      return;
    }
    if (!isGeminiMode(mode) || mode === 'full') return;
    // 完全访问进程里 ACP 模式恒为 default，那不是用户的档位
    if (this.#loadedIn === 'full' && mode === 'default') return;
    this.#reportedMode = mode;
    // agy 自己切的（如计划批准后离开 plan）：以它为准
    if (this.#mode !== undefined && this.#mode !== 'full' && this.#mode !== mode) this.#mode = mode;
    this.#legacyMode = legacyFromMode(this.#mode ?? mode);
    this.#onMeta?.(this.meta());
  }

  #tool(update: Rec): void {
    const id = str(update['toolCallId']);
    if (id === undefined) return;
    const status = update['status'];
    if (!this.#inFlightTools.has(id)) {
      // 已经结束的工具第一次出现（不该发生）：不出卡
      if (update['sessionUpdate'] === 'tool_call_update' && status !== 'pending' && status !== 'in_progress') return;
      this.#closeMessage();
      const view = toolFromAcp(update);
      this.#inFlightTools.set(id, this.#now());
      this.#heartbeat.noteToolStart(id, view.toolName);
      this.#touch();
      this.#emit({
        type: 'tool.start',
        toolUseId: id,
        toolName: view.toolName,
        argSummary: view.argSummary,
        ...(view.filePath === undefined ? {} : { filePath: view.filePath }),
        ...(view.argDetail === undefined ? {} : { argDetail: view.argDetail }),
      });
    }
    if (status === 'completed' || status === 'failed') this.#toolEnded(id, status, update);
  }

  #toolEnded(id: string, status: 'completed' | 'failed', update: Rec): void {
    const startedAt = this.#inFlightTools.get(id);
    if (startedAt === undefined) return;
    this.#inFlightTools.delete(id);
    this.#toolCount += 1;
    this.#heartbeat.noteToolEnd(id);
    this.#touch();
    const result = toolResult(update);
    const failed = status === 'failed' || result.failed;
    this.#emit({
      type: 'tool.end',
      toolUseId: id,
      status: failed ? 'error' : 'ok',
      durationMs: Math.max(0, Math.round(this.#now() - startedAt)),
      resultSummary: result.summary === '' ? (failed ? '失败' : '完成') : result.summary,
      ...(result.preview === undefined ? {} : { outputPreview: result.preview }),
    });
  }

  #finish(stopReason: string | undefined): void {
    this.#closeMessage();
    const stopped = this.#stopping || stopReason === 'cancelled';
    this.#endTurn();
    if (stopped) {
      this.#stopping = false;
      this.#setState('stopped');
      this.#continueOrIdle();
      return;
    }
    if (stopReason === 'max_turn_requests' || stopReason === 'max_tokens' || stopReason === 'refusal') {
      const reason =
        stopReason === 'max_tokens' ? '上下文快满了，agy 停止了这一轮' : stopReason === 'refusal' ? 'agy 拒绝继续' : '达到单轮步数上限，agy 停止了这一轮';
      this.#emit({ type: 'error.transient', attempt: 1, reason });
    }
    this.#emit({
      type: 'run.done',
      durationMs: Math.max(0, Math.round(this.#now() - this.#turnStartedAt)),
      costUsd: 0,
      costUnknown: true,
      toolCount: this.#toolCount,
      permissionCount: this.#permissionCount,
    });
    this.#setState('idle');
    this.#onTurnEnd?.();
    this.#continueOrIdle();
  }

  #failTurn(kind: ErrorKind, message: string): void {
    this.#log(`[gemini] 会话 ${this.sessionId} 这一轮失败：${message}`);
    this.#closeMessage();
    this.#endTurn();
    this.#emit({ type: 'error.fatal', kind, message: toSingleLine(message, 500) });
    this.#setState('error');
    this.#continueOrIdle();
  }

  /** 这一轮结束的共同收尾：没跑完的工具卡收口，挂起的审批/提问作废 */
  #endTurn(): void {
    this.#heartbeat.stop();
    for (const id of this.#inFlightTools.keys()) {
      this.#emit({ type: 'tool.end', toolUseId: id, status: 'warn', durationMs: 0, resultSummary: '已中断' });
    }
    this.#inFlightTools.clear();
    for (const pending of [...this.#pending.values()]) {
      this.#replyCancelled(pending);
      this.#invalidate(pending, '这一轮已结束');
    }
    this.#running = false;
    this.#promptSent = false;
    this.#generation += 1;
    this.#queue.setRunning(false);
    this.#touch();
  }

  #replyCancelled(pending: PendingApproval): void {
    pending.reply(pending.kind === 'elicitation' ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } });
  }

  #continueOrIdle(): void {
    if (this.#closed) return;
    if (this.#queue.length > 0) void this.#runNext();
    else this.#onIdle?.();
  }

  onServerRequest(id: unknown, method: string, params: Rec, reply: (result: unknown) => void): boolean {
    if (this.#closed) return false;
    if (method !== 'session/request_permission' && method !== 'elicitation/create') return false;
    for (const pending of this.#pending.values()) {
      if (JSON.stringify(pending.rpcId) === JSON.stringify(id)) return true;
    }
    if (method === 'elicitation/create') return this.#onElicitationRequest(id, params, reply);
    const toolCall = isRecord(params['toolCall']) ? params['toolCall'] : {};
    const { options, reject } = optionsFrom(params['options']);
    if (!this.#running || this.#stopping) {
      // 停止之后才到的请求：不再问
      reply({ outcome: { outcome: 'cancelled' } });
      return true;
    }
    const { toolName, input } = this.#approvalCard(toolCall);
    const requestId = `gemini-${randomUUID()}`;
    const requestedAt = this.#now();
    this.#pending.set(requestId, { kind: 'permission', requestId, rpcId: id, toolName, input, requestedAt, options, reject, reply });
    this.#permissionCount += 1;
    this.#heartbeat.setPhase('wait');
    this.#emit({ type: 'permission.request', requestId, toolName, input, requestedAt, options });
    this.#setState('waiting_permission');
    this.#onMeta?.(this.meta());
    return true;
  }

  /** agy `ask_question` 经 ACP `elicitation/create` 发来的交互提问，转成 trine 的 AskUserQuestion 提问卡 */
  #onElicitationRequest(id: unknown, params: Rec, reply: (result: unknown) => void): boolean {
    if (!this.#running || this.#stopping) {
      reply({ action: 'cancel' });
      return true;
    }
    const parsed = parseQuestionElicitation(params);
    if (parsed === null) return false;
    const requestId = `gemini-${randomUUID()}`;
    const requestedAt = this.#now();
    const toolName = 'AskUserQuestion';
    this.#pending.set(requestId, {
      kind: 'elicitation',
      requestId,
      rpcId: id,
      toolName,
      input: parsed.input,
      requestedAt,
      elicitation: parsed,
      reply,
    });
    this.#permissionCount += 1;
    this.#heartbeat.setPhase('wait');
    this.#emit({ type: 'permission.request', requestId, toolName, input: parsed.input, requestedAt });
    this.#setState('waiting_permission');
    this.#onMeta?.(this.meta());
    return true;
  }

  /** 审批卡的内容：沿用 web 已有的卡（Shell 的 command、Edit 的 file_path / old / new） */
  #approvalCard(toolCall: Rec): { toolName: string; input: Record<string, unknown> } {
    const view = toolFromAcp(toolCall);
    const title = str(toolCall['title']) ?? '';
    const raw = isRecord(toolCall['rawInput']) ? toolCall['rawInput'] : isRecord(toolCall['args']) ? toolCall['args'] : {};
    const explanation = acpContentText(toolCall['content']);
    const diffs = acpDiffs(toolCall['content']);
    if (diffs.length > 0) {
      const first = diffs[0]!;
      return {
        toolName: first.oldText === '' ? 'Write' : 'Edit',
        input: {
          file_path: diffs.length === 1 ? first.path : `${first.path} 等 ${diffs.length} 个文件`,
          ...(first.oldText === '' ? { content: cap(first.newText) } : { old_string: cap(first.oldText), new_string: cap(first.newText) }),
        },
      };
    }
    if (view.toolName === 'Shell') {
      const description = str(raw['toolSummary']) ?? (explanation === '' ? undefined : explanation);
      // 卡上要是完整命令：批准的就是它，不能只给截断压平的摘要（评审 高2）
      const command = str(raw['CommandLine']) ?? str(raw['Command']) ?? str(raw['command']) ?? title;
      return { toolName: 'Shell', input: { command: cap(command), ...(description === undefined ? {} : { description }) } };
    }
    if (view.toolName === 'Edit' || view.toolName === 'Write') {
      // 没带 diff：用参数里能认出的内容（edit_file 的 Target / Replacement）
      const oldText = str(raw['Target']) ?? str(raw['TargetContent']);
      const newText = str(raw['Replacement']) ?? str(raw['ReplacementContent']) ?? str(raw['CodeContent']) ?? str(raw['Content']);
      return {
        toolName: view.toolName,
        input: {
          file_path: view.filePath ?? title,
          ...(oldText === undefined ? {} : { old_string: cap(oldText) }),
          ...(newText === undefined ? {} : { [view.toolName === 'Write' ? 'content' : 'new_string']: cap(newText) }),
        },
      };
    }
    return {
      toolName: view.toolName === 'Tool' ? 'Gemini' : view.toolName,
      input: {
        description: title,
        ...(view.filePath === undefined ? {} : { file_path: view.filePath }),
        ...(explanation === '' ? {} : { reason: explanation }),
      },
    };
  }

  respondPermission(verdict: PermissionVerdict): boolean {
    this.#touch();
    const pending = this.#pending.get(verdict.requestId);
    if (pending === undefined) return false;
    this.#pending.delete(verdict.requestId);
    if (pending.kind === 'elicitation') {
      if (verdict.verdict === 'allow') {
        const content = encodeQuestionAnswers(pending.elicitation, verdict.updatedInput);
        if (content !== null) {
          pending.reply({ action: 'accept', content });
          this.#emit({
            type: 'permission.resolved',
            requestId: verdict.requestId,
            verdict: 'allow',
            updatedInput: verdict.updatedInput,
            ...(verdict.resolvedBy === undefined ? {} : { resolvedBy: verdict.resolvedBy }),
          });
          this.#afterPendingChanged();
          return true;
        }
        this.#emit({ type: 'error.transient', attempt: 1, reason: '提问回答格式不完整，已按跳过处理' });
      }
      pending.reply({ action: 'decline' });
      this.#emit({
        type: 'permission.resolved',
        requestId: verdict.requestId,
        verdict: 'deny',
        ...(verdict.resolvedBy === undefined ? {} : { resolvedBy: verdict.resolvedBy }),
      });
      this.#afterPendingChanged();
      return true;
    }
    // agy 不能改参数后执行：旧版网页发来「改了参数的批准」按拒绝处理
    const edited = verdict.verdict === 'allow' && verdict.updatedInput !== undefined;
    if (edited) this.#emit({ type: 'error.transient', attempt: 1, reason: 'agy 不支持改参数后批准，已拒绝这次请求' });
    const allows = pending.options.filter((o) => o.kind !== 'reject');
    const effective = edited || allows.length === 0 ? 'deny' : verdict.verdict;
    let result: unknown;
    if (effective === 'deny') {
      result = pending.reject === undefined ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: pending.reject } };
    } else {
      // optionId 只能细化「批准」：不认识的选项按单次批准，绝不放宽
      const chosen = allows.find((o) => o.id === verdict.optionId) ?? allows.find((o) => o.kind === 'allow_once') ?? allows[0]!;
      result = { outcome: { outcome: 'selected', optionId: chosen.id } };
    }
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
    this.#emit({ type: 'permission.invalidated', requestId: pending.requestId, reason });
    this.#afterPendingChanged();
  }

  #afterPendingChanged(): void {
    if (this.#pending.size > 0) {
      if (this.#state === 'waiting_permission') this.#onMeta?.(this.meta());
      return;
    }
    if (this.#state !== 'waiting_permission') return;
    if (!this.#running) {
      this.#setState('idle');
      return;
    }
    this.#heartbeat.setPhase('run');
    this.#setState('running');
  }

  async stop(): Promise<void> {
    this.#touch();
    for (const dropped of this.#queue.clear()) {
      this.#attachments.delete(dropped.clientMsgId);
      this.#emit({ type: 'input.cancelled', clientMsgId: dropped.clientMsgId, reason: 'stopped' });
    }
    const cancelled = [...this.#pending.values()];
    for (const pending of cancelled) {
      this.#invalidate(pending, '用户停止了当前任务');
    }
    if (!this.#running) {
      for (const pending of cancelled) this.#replyCancelled(pending);
      this.#setState('stopped');
      return;
    }
    this.#stopping = true;
    // 先发 session/cancel 再解除挂起的审批/提问，避免 agy 在收到取消前按「跳过提问」继续跑模型
    if (this.#promptSent && this.#loadedIn !== undefined) this.#client.notify(this.#loadedIn, 'session/cancel', { sessionId: this.sessionId });
    for (const pending of cancelled) this.#replyCancelled(pending);
  }

  async setPermissionMode(mode: PermissionMode, engineMode?: string): Promise<void> {
    this.#touch();
    // 明确给了却不认识：拒绝，不按旧枚举猜（可能猜成更宽的权限）。只有旧 client 不带 engineMode
    if (engineMode !== undefined && !isGeminiMode(engineMode)) throw new Error(`Gemini 不认识权限模式 ${engineMode}`);
    const next = engineMode ?? modeFromLegacy(mode);
    this.#mode = next;
    this.#legacyMode = legacyFromMode(next);
    this.#modeDirty = true;
    this.#onMeta?.(this.meta());
    if (this.#loadedIn === undefined) return;
    if (processOf(next) !== this.#loadedIn) {
      // 跨进程（进出完全访问）：空闲时现在就关掉，下一轮在新进程里续接；轮次进行中等这一轮结束，
      // 下一轮开始时 #ensureLoaded 会处理
      if (!this.#running) await this.#unload();
      return;
    }
    // 同一进程：立即生效（这一轮里接下来的工具调用就按新模式）
    const refused = await this.#applySettings();
    if (refused !== undefined) this.#emit({ type: 'error.transient', attempt: 1, reason: refused });
  }

  /** 换目录：下一轮在新目录续接（resume 带新 cwd）；空闲时先关掉当前的 */
  setCwd(cwd: string): void {
    this.#touch();
    if (cwd === this.#cwd) return;
    this.#cwd = cwd;
    if (!this.#running && this.#loadedIn !== undefined) {
      void this.#unload();
      if (this.#mode !== undefined) this.#modeDirty = true;
      if (this.#model !== GEMINI_DEFAULT_MODEL) this.#modelDirty = true;
      if (this.#effort !== undefined) this.#effortDirty = true;
    }
    this.#onMeta?.(this.meta());
  }

  async setModel(model: string): Promise<void> {
    this.#touch();
    this.#model = model === '' ? GEMINI_DEFAULT_MODEL : model;
    this.#modelDirty = true;
    // 新模型不支持当前强度：回到它的默认值，否则每一轮都会提示切换失败
    const catalog = this.#client.effortsOf(this.#model);
    if (this.#effort !== undefined && catalog !== undefined && !catalog.efforts.includes(this.#effort)) {
      this.#effort = catalog.defaultEffort;
    }
    if (this.#effort !== undefined) this.#effortDirty = true;
    this.#onMeta?.(this.meta());
    if (this.#loadedIn !== undefined && !this.#running) await this.#applySettings();
  }

  async setEffort(effort: string | undefined): Promise<void> {
    this.#touch();
    const catalog = this.#client.effortsOf(this.#model === GEMINI_DEFAULT_MODEL ? (this.#reportedModel ?? this.#model) : this.#model);
    // 「默认」写成模型的默认强度：配置项一旦设过，不传撤销不了
    const next = effort ?? catalog?.defaultEffort;
    if (next !== undefined && catalog !== undefined && !catalog.efforts.includes(next)) return;
    this.#effort = next;
    this.#effortDirty = next !== undefined;
    this.#onMeta?.(this.meta());
    if (this.#loadedIn !== undefined && !this.#running) await this.#applySettings();
  }

  /** agy 进程退出：加载在里面的会话要重新续接，下一条消息会 session/resume */
  onExit(where: GeminiProcess): void {
    if (this.#loadedIn !== where) return;
    this.#loadedIn = undefined;
    this.#client.setLoaded(this.sessionId, undefined);
    if (this.#mode !== undefined) this.#modeDirty = true;
    if (this.#model !== GEMINI_DEFAULT_MODEL) this.#modelDirty = true;
    if (this.#effort !== undefined) this.#effortDirty = true;
    for (const pending of [...this.#pending.values()]) this.#invalidate(pending, 'agy 进程已退出，这个请求已失效');
    if (this.#running && !this.#recovering) this.#failTurn('other', 'agy 进程意外退出，发消息可继续');
    else this.#onMeta?.(this.meta());
  }

  async close(_reason?: string, _drainTimeoutMs?: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#heartbeat.stop();
    for (const dropped of this.#queue.clear()) {
      this.#emit({ type: 'input.cancelled', clientMsgId: dropped.clientMsgId, reason: 'closed' });
    }
    const cancelled = [...this.#pending.values()];
    for (const pending of cancelled) {
      this.#invalidate(pending, '会话已关闭');
    }
    const where = this.#loadedIn;
    if (this.#running && this.#promptSent && where !== undefined) this.#client.notify(where, 'session/cancel', { sessionId: this.sessionId });
    for (const pending of cancelled) this.#replyCancelled(pending);
    this.#generation += 1;
    this.#running = false;
    // 已被新实例接管就不能关：会话正归新实例用
    if (this.#client.detach(this.sessionId, this)) await this.#unload();
    else this.#loadedIn = undefined;
  }

  #touch(): void {
    this.#lastActivityAt = this.#now();
  }

  #setState(state: SessionState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#emit({ type: 'run.state', state });
    this.#onMeta?.(this.meta());
  }
}
