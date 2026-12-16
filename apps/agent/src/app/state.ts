/**
 * agent 本地状态持久化：`~/.trine/state.json`。
 *
 * 存三样东西（方案 §4b）：
 * - `outSeq`  ——出站 seq 每 scope 的最后已用值（EventEmitter 是内存态，重启即归 1，
 *   服务端会以 seq_not_monotonic 拒收整条流的后续帧）；
 * - `inCursors`——入站游标（AgentNode.cursors 快照；重启后据此逐流 sync.request，
 *   并让重放防护不清零）；
 * - `sessions` ——每个会话的 {cwd, model, permissionMode}（重启后远端再发消息时
 *   能 resume，不必先 listSessions 慢查）。
 *
 * 仅新建身份时排他初始化。已有身份缺少可信状态时在建连前停止，原件留在原位。
 * 出站 seq 可通过 reject 纠正，入站游标丢失则可能重放旧命令。
 * 出站恢复增加 RESTART_GAP，减少崩溃时 debounce 未落盘导致的 reject。
 *
 * ## 写策略
 *
 * debounce ≤300ms 合并写（assistant.delta 期间每帧都动 outSeq，逐帧落盘会把
 * 磁盘打成瓶颈）；`flush()` 立即写（退出路径）。只有权限交接 flushSession 要求同步落盘。tmp+rename、0600——
 * 里面有 cwd 绝对路径，泄露面在 0600 下可接受（方案明写）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { dirname } from 'node:path';
import { currentSnapshot, readJsonFile, readMatchingPreferences, snapshot } from './preferences.ts';
import { z } from 'zod';
import { PermissionModeSchema } from '@trine/core';
import type { SeqScope } from '../bridge/types.ts';

/** 恢复出站 seq 时额外跳过的余量 */
export const RESTART_GAP = 100;
/** 合并写的窗口 */
export const STATE_WRITE_DEBOUNCE_MS = 300;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export const SessionParamsSchema = z.object({
  /** Claude 历次已确认的总费用，独立于可被 /clear 重置的 SDK 计数。 */
  claudeCostUsd: z.number().finite().nonnegative().optional(),
  cwd: z.string().min(1),
  model: z.string().min(1),
  permissionMode: PermissionModeSchema,
  /**
   * 是否已经发过消息（SDK 侧因此有转录可 resume）。省略视为 true——历史会话
   * 都是从 listSessions 查来的、必然有转录；只有本进程 session.create 出来、
   * 还没发过第一条消息的会话是 false。对没有转录的会话 resume 会让 SDK 找不到
   * 会话，所以 resume 与否要看它。
   */
  started: z.boolean().optional(),
  /** 引擎；省略 = Claude Code。旧版 agent 回滚时会 strip 掉，不影响解析 */
  engine: z.string().min(1).optional(),
  /** 非 Claude 引擎的权限模式；permissionMode 是它的近似值 */
  engineMode: z.string().min(1).optional(),
  /** 推理强度；省略 = 跟随引擎自己的配置 */
  effort: z.string().min(1).optional(),
});
export type SessionParams = z.infer<typeof SessionParamsSchema>;
export type RewindPoint = z.infer<typeof RewindPointSchema>;

const SeqMapSchema = z.record(z.string(), z.number().int().nonnegative());

/**
 * 待生效的对话截断点（回退对话后、下一条消息之前；见 bridge/session.ts「回退」）。
 * 必须落盘：CLI 只在新分支写出消息后才记住截断，agent 重启 / 空闲回收后若不带上，
 * 下次 resume 会回到回退前的长链。
 */
export const RewindPointSchema = z.object({
  resumeAt: z.string().min(1),
  dropFrom: z.string().min(1),
});

export const AgentStateFileSchema = z.object({
  v: z.literal(1),
  /** 与 identity.machineId 绑定：换了身份的旧状态文件不能沿用 */
  machineId: z.string().min(1),
  /** scope key（会话 sessionId；机器级空串）→ 最后已用 seq */
  outSeq: SeqMapSchema,
  /** SeqCursors.snapshot() 原样：key 含 NUL 分隔符 */
  inCursors: SeqMapSchema,
  sessions: z.record(z.string(), SessionParamsSchema),
  /** sessionId → 待生效的截断点（加法字段，省略 = 没有） */
  rewinds: z.record(z.string(), RewindPointSchema).optional(),
});
export type AgentStateFile = z.infer<typeof AgentStateFileSchema>;

const ConfigSchema = AgentStateFileSchema.pick({ machineId: true, sessions: true, rewinds: true });

/** 离线核对不能调用 load，它会重建备份。可读的配置优先于残留的旧摘要。 */
export async function reviewPreferences(path: string, machineId: string) {
  const raw = await readJsonFile(path);
  const config = ConfigSchema.safeParse(raw);
  if (config.success && !currentSnapshot(config.data, raw)) {
    throw new Error('配置与备份摘要不匹配');
  }
  return readMatchingPreferences(path, machineId, raw);
}

/** 机器级 scope 在 outSeq 里的键（与 emitter.ts 的 MACHINE_SCOPE_KEY 一致） */
const MACHINE_SCOPE_KEY = '';

export interface AgentStateOptions {
  path: string;
  machineId: string;
  log?: (line: string) => void;
  debounceMs?: number;
}

export class AgentState {
  readonly #path: string;
  readonly #log: (line: string) => void;
  readonly #debounceMs: number;
  #data: AgentStateFile;
  #dirty = false;
  #configDirty = false;
  #queuedWrites = 0;
  #durableWrite = 0;
  #snapshot: ReturnType<typeof snapshot>;
  // 只在主文件发布后排入备份。新的已提交配置替代旧重试。
  #published: ReturnType<typeof snapshot> | undefined;
  #pendingBackup: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined = undefined;
  /** 串行化写盘：上一次还没写完就不开始下一次，避免 tmp 文件互相覆盖 */
  #writing: Promise<void> = Promise.resolve();

  private constructor(options: AgentStateOptions, data: AgentStateFile, backup = snapshot(data)) {
    this.#path = options.path;
    this.#log = options.log ?? (() => {});
    this.#debounceMs = options.debounceMs ?? STATE_WRITE_DEBOUNCE_MS;
    this.#data = data;
    this.#snapshot = backup;
  }

  /** 只供刚生成的新身份调用。先落盘再允许连接，不能覆盖残留状态。 */
  static async initialize(options: AgentStateOptions): Promise<AgentState> {
    const data = emptyState(options.machineId);
    const state = new AgentState(options, data);
    try {
      await writeAtomic(options.path, JSON.stringify({ ...data, recovery: state.#snapshot.stamp }, null, 2), true);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new Error(`[state] 新身份初始化 state.json 失败（${code}），请核对身份和目录，勿覆盖原件`);
    }
    state.#published = state.#snapshot;
    state.#pendingBackup = state.#snapshot.payload;
    await state.#writeBackup();
    return state;
  }

  static async load(options: AgentStateOptions): Promise<AgentState> {
    function blocked(reason: string): never {
      throw new Error(`[state] state.json ${reason}，已停止启动。请核对身份、文件和待发输入，勿删除或回拷旧快照`);
    }

    let raw: Buffer;
    try {
      raw = await readFile(options.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return blocked(code === 'ENOENT' ? '缺失（已有身份）' : `读取失败（${code}）`);
    }
    // Keep the original in place. Repeated starts on identical bytes share one private copy.
    async function corrupt(reason: string): Promise<never> {
      const suffix = createHash('sha256').update(raw).digest('hex');
      try {
        await writeAtomic(options.path + '.corrupt-' + suffix, raw, true);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          options.log?.('[state] 无法保存损坏副本，原件仍在原位');
        }
      }
      return blocked(reason);
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    } catch {
      return corrupt('损坏');
    }
    if (value && typeof value === 'object' && 'v' in value && value.v !== 1) {
      return blocked('版本不支持');
    }
    const parsed = AgentStateFileSchema.safeParse(value);
    if (!parsed.success) return corrupt('损坏');
    if (parsed.data.machineId !== options.machineId) return blocked('身份不符');
    // SeqCursors.restore 会静默跳过缺分隔符的键，留下不完整的重放防护。
    if (Object.keys(parsed.data.inCursors).some(key => key.indexOf('\0') < 1)) {
      return corrupt('入站游标损坏');
    }
    const current = currentSnapshot(parsed.data, value);
    const state = new AgentState(options, parsed.data, current);
    if (current) {
      state.#published = current;
      const saved = await readFile(options.path + '.preferences').catch(() => undefined);
      if (saved?.equals(Buffer.from(current.payload))) return state;
      state.#pendingBackup = current.payload;
      await state.#writeBackup();
    } else {
      // 旧版写回会丢失代次。以合法主文件重新建代，保留未知加法字段。
      state.#enqueueWrite(value as object);
      await state.#writing;
    }
    return state;
  }

  /** Used only to verify the last disk write before a quiet shutdown. */
  matchesDisk(data: AgentStateFile): boolean {
    return !this.dirty && isDeepStrictEqual(data, JSON.parse(JSON.stringify(this.#data)));
  }

  /** 是否有尚未落盘的改动（测试用） */
  get dirty(): boolean {
    return this.#dirty || this.#pendingBackup !== undefined;
  }

  // -------------------------------------------------------------------------
  // 出站 seq
  // -------------------------------------------------------------------------

  /**
   * 给 `EventEmitter.restore()` 用的起点：每 scope = 最后已用 + 1 + RESTART_GAP。
   * emitter 的快照语义是「下一个待分配」，这里算好再交出去，调用方不必自己加减。
   */
  outSeqForRestore(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, last] of Object.entries(this.#data.outSeq)) {
      out[key] = last + 1 + RESTART_GAP;
    }
    return out;
  }

  /** 记一帧已用的出站 seq（只进不退） */
  noteOutSeq(scope: SeqScope, seq: number): void {
    const key = scope ?? MACHINE_SCOPE_KEY;
    const last = this.#data.outSeq[key];
    if (last !== undefined && seq <= last) return;
    this.#data.outSeq[key] = seq;
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 入站游标
  // -------------------------------------------------------------------------

  /** 给 `SeqCursors.restore()` 用（原样） */
  inCursorsForRestore(): Record<string, number> {
    return { ...this.#data.inCursors };
  }

  /** 整份替换入站游标快照（AgentNode.cursors.snapshot() 的产物） */
  setInCursors(snapshot: Record<string, number>): void {
    this.#data.inCursors = { ...snapshot };
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 会话参数
  // -------------------------------------------------------------------------

  get sessions(): Readonly<Record<string, SessionParams>> {
    return this.#data.sessions;
  }

  sessionParams(sessionId: string): SessionParams | undefined {
    return this.#data.sessions[sessionId];
  }

  rememberSession(sessionId: string, params: SessionParams): void {
    const previous = this.#data.sessions[sessionId];
    if (previous?.claudeCostUsd !== undefined && previous.engine === params.engine &&
        (params.claudeCostUsd === undefined || previous.claudeCostUsd > params.claudeCostUsd)) {
      params = { ...params, claudeCostUsd: previous.claudeCostUsd };
    }
    const sameSettings = previous !== undefined &&
      previous.cwd === params.cwd &&
      previous.model === params.model &&
      previous.permissionMode === params.permissionMode &&
      previous.started === params.started &&
      previous.engine === params.engine &&
      previous.engineMode === params.engineMode &&
      previous.effort === params.effort;
    if (sameSettings && previous.claudeCostUsd === params.claudeCostUsd) return;
    this.#data.sessions[sessionId] = { ...params };
    // 费用不参与偏好备份，单独变化时无需换代或重写备份。
    this.#markDirty(!sameSettings);
  }

  /** 部分更新（setModel / setPermissionMode / setCwd 之后） */
  updateSession(sessionId: string, patch: Partial<SessionParams>): void {
    const current = this.#data.sessions[sessionId];
    if (current === undefined) return;
    this.rememberSession(sessionId, { ...current, ...patch });
  }

  /**
   * 永久删除会话时移除它的参数（session.delete 级联清理，评审 B4）。
   * 不动 outSeq / inCursors：seq 计数保守保留（与 emitter 不 dropScope 同取向，
   * D10），墓碑会挡住后续指向它的帧。
   */
  forgetSession(sessionId: string): void {
    this.setPendingRewind(sessionId, undefined);
    if (!Object.hasOwn(this.#data.sessions, sessionId)) return;
    delete this.#data.sessions[sessionId];
    this.#markDirty(true);
  }

  // -------------------------------------------------------------------------
  // 待生效的对话截断点
  // -------------------------------------------------------------------------

  pendingRewind(sessionId: string): RewindPoint | undefined {
    const rewinds = this.#data.rewinds;
    return rewinds !== undefined && Object.hasOwn(rewinds, sessionId) ? rewinds[sessionId] : undefined;
  }

  /** 记下 / 清掉（undefined）截断点 */
  setPendingRewind(sessionId: string, point: RewindPoint | undefined): void {
    const current = this.pendingRewind(sessionId);
    if (point === undefined) {
      if (current === undefined) return;
      const { [sessionId]: _gone, ...rest } = this.#data.rewinds ?? {};
      if (Object.keys(rest).length === 0) delete this.#data.rewinds;
      else this.#data.rewinds = rest;
    } else {
      if (current?.resumeAt === point.resumeAt && current.dropFrom === point.dropFrom) return;
      this.#data.rewinds = { ...this.#data.rewinds, [sessionId]: { ...point } };
    }
    this.#markDirty(true);
  }

  // -------------------------------------------------------------------------
  // 落盘
  // -------------------------------------------------------------------------

  /** 立即落盘（退出路径）；没有改动时不写 */
  async flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#dirty) this.#enqueueWrite();
    else if (this.#pendingBackup !== undefined) {
      this.#writing = this.#writing.then(() => this.#writeBackup());
    }
    await this.#writing;
  }

  /** A task may temporarily raise permissions. Commit the session before
   * activation and again before releasing the task's input fence. A later
   * sequence number can dirty the file without invalidating this handoff. */
  async flushSession(id: string): Promise<void> {
    const expected = this.sessionParams(id);
    if (!expected) throw new Error('会话设置不存在');
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#enqueueWrite(this.#data, true);
    const ticket = this.#queuedWrites;
    await this.#writing;
    if (this.#durableWrite < ticket || this.sessionParams(id) !== expected)
      throw new Error('无法确认会话设置已保存');
  }

  #markDirty(config = false): void {
    this.#configDirty ||= config;
    this.#dirty = true;
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#enqueueWrite();
    }, this.#debounceMs);
    // 不拖住进程退出：退出路径会显式 flush()
    (this.#timer as { unref?: () => void }).unref?.();
  }

  #enqueueWrite(source: object = this.#data, durable = false): void {
    this.#dirty = false;
    if (this.#configDirty) this.#snapshot = snapshot(this.#data);
    this.#configDirty = false;
    const backup = this.#snapshot;
    const payload = JSON.stringify({ ...source, recovery: backup.stamp }, null, 2);
    const ticket = ++this.#queuedWrites;
    this.#writing = this.#writing.then(async () => {
      try {
        await writeAtomic(this.#path, payload, false, durable);
        if (durable) this.#durableWrite = ticket;
      } catch (err) {
        this.#log(`[state] 落盘失败：${(err as Error).message}`);
        if (this.#queuedWrites === ticket) this.#dirty = true;
        return;
      }
      if (this.#published !== backup) {
        this.#published = backup;
        this.#pendingBackup = backup.payload;
      }
      await this.#writeBackup();
    });
  }

  async #writeBackup(): Promise<void> {
    if (this.#pendingBackup === undefined) return;
    try {
      await writeAtomic(this.#path + '.preferences', this.#pendingBackup);
      this.#pendingBackup = undefined;
    } catch (err) {
      this.#log(`[state] 配置备份失败（${(err as NodeJS.ErrnoException).code}），下次写入或 flush 重试`);
    }
  }
}

function emptyState(machineId: string): AgentStateFile {
  return { v: 1, machineId, outSeq: {}, inCursors: {}, sessions: {} };
}

/** tmp + rename + 0600，与 identity.ts 同一套手法 */
export async function writeAtomic(path: string, payload: string | Buffer, exclusive = false, durable = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const file = await open(tmp, 'wx', FILE_MODE);
  try {
    try {
      await file.writeFile(payload);
      await file.chmod(FILE_MODE);
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    // link 与 rename 都发布完整文件，前者在目标已存在时排他失败。
    if (exclusive) await link(tmp, path);
    else await rename(tmp, path);
    if (durable && process.platform !== 'win32') {
      const parent = await open(dirname(path), 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
