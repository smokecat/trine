/** App Server v2 的目标归属 thread。Goal 完成只表示模型认为已完成，验收归 Trine。 */
import { AppServerError } from './app-server.ts';

const STATUSES = ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] as const;
export interface CodexGoal {
  threadId: string;
  objective: string;
  status: (typeof STATUSES)[number];
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export type GoalOrigin = 'user' | 'automatic';
export type GoalPatch = Partial<Pick<CodexGoal, 'objective' | 'status' | 'tokenBudget'>>;

/** null means the caller approved an empty thread. Absence is never a wildcard for tasks. */
export interface GoalActivation {
  expected: CodexGoal | null;
  check?(): void;
}

export class GoalConflictError extends AppServerError {
  constructor() { super('原生目标已变化，未取得执行权，请核对当前目标'); }
}

export function sameGoalBinding(a: CodexGoal, b: CodexGoal) {
  return a.threadId === b.threadId && a.createdAt === b.createdAt &&
    a.objective === b.objective && a.tokenBudget === b.tokenBudget;
}

function sameSnapshot(a: CodexGoal | null | undefined, b: CodexGoal | null) {
  if (!a || !b) return a === b;
  return sameGoalBinding(a, b) && a.status === b.status && a.updatedAt === b.updatedAt &&
    a.tokensUsed === b.tokensUsed && a.timeUsedSeconds === b.timeUsedSeconds;
}

export type CodexGoalEvent =
  | { type: 'goal'; goal: CodexGoal | null }
  | { type: 'started'; turnId: string }
  | {
      type: 'ended';
      turnId?: string;
      status: 'completed' | 'interrupted' | 'failed';
      kind?: 'quota' | 'auth' | 'config' | 'other';
      message?: string;
    }
  | { type: 'blocked'; reason: string }
  | { type: 'exit' };

export interface CodexGoalSession {
  /** 读取、暂停和清除不恢复 thread。恢复一个 active 目标会触发 Codex 自行开轮。 */
  getGoal(): Promise<CodexGoal | null>;
  /** 无法核实目标时只停已持有的本地轮次，不触碰原生目标。 */
  fenceGoal(): Promise<void>;
  /** 目标已在别处清除，只核实为空并释放本地限制。绝不代替有目标时的 clear。 */
  releaseEmptyGoal(): Promise<void>;
  pauseGoal(origin: GoalOrigin, expected?: CodexGoal): Promise<void>;
  clearGoal(origin: GoalOrigin, expected?: CodexGoal): Promise<boolean>;
  /** 必须先核实目标、预算、授权和唯一写入者。 */
  setGoal(patch: GoalPatch, origin: GoalOrigin, guard?: GoalActivation): Promise<CodexGoal>;
  recoverGoal(guard?: GoalActivation): Promise<CodexGoal | null>;
  /** 对账通知丢失，不主动恢复 thread。 */
  reconcileGoal(): Promise<CodexGoal | null>;
  observeGoal(handler: (event: CodexGoalEvent) => void): () => void;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** get、set 和 updated 都包含 goal 字段。缺字段不能解释为「没有目标」。 */
export function goalFrom(response: unknown, threadId: string): CodexGoal | null {
  const goal = (response as { goal?: Partial<CodexGoal> | null } | null)?.goal;
  if (goal === null) return null;
  if (
    goal === undefined || goal.threadId !== threadId ||
    typeof goal.objective !== 'string' || !goal.objective.trim() ||
    !STATUSES.some((s) => s === goal.status) ||
    !(goal.tokenBudget === null || count(goal.tokenBudget)) ||
    !count(goal.tokensUsed) || !count(goal.timeUsedSeconds) ||
    !count(goal.createdAt) || !count(goal.updatedAt)
  ) throw new AppServerError('Codex 返回的目标无效，请检查版本');
  return {
    threadId, objective: goal.objective, status: goal.status!, tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds, createdAt: goal.createdAt, updatedAt: goal.updatedAt,
  };
}

type Client = { call(method: string, params: unknown): Promise<unknown> };

/**
 * App Server 常在对 set 回包之前先推 updated。只把变化交给任务层，迟到的读取
 * 不能覆盖期间推送的新状态。加载 thread 与否由会话控制，读 Goal 本身不加载。
 */
export class GoalChannel {
  readonly #threadId: string;
  readonly #client: Client;
  readonly #changed: (goal: CodexGoal | null) => void;
  readonly #listeners = new Set<(event: CodexGoalEvent) => void>();
  #value: CodexGoal | null | undefined;
  #revision = 0;

  constructor(threadId: string, client: Client, changed: (goal: CodexGoal | null) => void) {
    this.#threadId = threadId;
    this.#client = client;
    this.#changed = changed;
  }

  get current(): CodexGoal | null | undefined {
    return this.#value;
  }

  get observed(): boolean {
    return this.#listeners.size > 0;
  }

  observe(listener: (event: CodexGoalEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: CodexGoalEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  update(goal: CodexGoal | null): void {
    this.#revision++;
    if (JSON.stringify(this.#value) === JSON.stringify(goal)) return;
    this.#value = goal;
    this.#changed(goal);
    this.emit({ type: 'goal', goal });
  }

  /** 未载入 thread 的只读预检不能触发本地状态变更。 */
  async read(): Promise<CodexGoal | null> {
    return goalFrom(await this.#client.call('thread/goal/get', { threadId: this.#threadId }), this.#threadId);
  }

  /** A notification may have invalidated the RPC while its own recheck is
   * still pending. Never use the old cached value to authorize a write. */
  async readStable(expected?: CodexGoal | null): Promise<CodexGoal | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = this.#revision;
      const goal = await this.read();
      if (before !== this.#revision) continue;
      if (expected !== undefined && !sameSnapshot(goal, expected)) throw new GoalConflictError();
      return goal;
    }
    throw new AppServerError('暂时无法核实原生目标，请稍后重试');
  }

  /** 新通知需补读时也先作废先前的读请求，迟到的空结果不能解除一条刚出现的目标。 */
  recheck(): void {
    this.#revision++;
    void this.sync().catch(() => {});
  }

  async confirmEmpty(): Promise<void> {
    const before = this.#revision;
    if (await this.read() !== null || this.#revision !== before)
      throw new AppServerError('原生目标已变化，请重新核对');
    this.update(null);
  }

  async sync(): Promise<CodexGoal | null> {
    const before = this.#revision;
    const goal = await this.read();
    if (this.#revision === before) this.update(goal);
    return this.#value ?? null;
  }

  async set(patch: GoalPatch, origin: GoalOrigin, publish = true): Promise<CodexGoal> {
    if (patch.objective !== undefined && (!patch.objective.trim() || [...patch.objective].length > 4000))
      throw new AppServerError('Codex 目标必须包含 1 到 4000 个字符');
    const before = this.#revision;
    const result = await this.#client.call('thread/goal/set', {
      threadId: this.#threadId, origin,
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.objective === undefined ? {} : { objective: patch.objective }),
      ...(patch.tokenBudget === undefined ? {} : { tokenBudget: patch.tokenBudget }),
    });
    const goal = goalFrom(result, this.#threadId);
    if (!goal) throw new AppServerError('Codex 未保存目标');
    if (!publish) return goal;
    if (before === this.#revision) this.update(goal);
    else if (!sameSnapshot(this.#value, goal)) this.update(await this.readStable());
    if (!this.#value || !sameGoalBinding(this.#value, goal)) throw new GoalConflictError();
    return this.#value;
  }

  async clear(origin: GoalOrigin): Promise<boolean> {
    const before = this.#revision;
    const result = await this.#client.call('thread/goal/clear', { threadId: this.#threadId, origin });
    const cleared = (result as { cleared?: unknown } | null)?.cleared;
    if (typeof cleared !== 'boolean') throw new AppServerError('Codex 未确认清除目标');
    if (before === this.#revision) this.update(null);
    else if (this.#value !== null) await this.sync();
    return cleared;
  }
}
