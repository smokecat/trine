import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { SuperCommandSchema, type SuperCommand, type SuperChange, type SuperQuery, type SuperView, type SuperResult as Result } from '@trine/core/protocol';

export interface Environment {
  projectId: string;
  revision: number;
  // 本机计算，覆盖真实根目录、账号、配置、引擎及版本。禁止用客户端提供的值。
  fingerprint: string;
}

// 仅供机器本地注入。按已核验的环境指纹注册，版本或权限变化后须重新准入。
// 首个切片仅允许无工具、无原生后代、独立进程与历史的执行器。生产注册表为空。
export interface IsolatedExecutor {
  verifiedFingerprint: string;
  verified: {
    identity: boolean;
    privateHistory: boolean;
    privateProcess: boolean;
    toolsDisabled: boolean;
    descendantsDisabled: boolean;
  };
  inspect(): Environment | undefined;
  run(request: { attemptId: string; goal: string; signal: AbortSignal }): Promise<string>;
}

type ResolveProject = (projectId: string) => Environment | undefined;

interface Task {
  id: string;
  goal: string;
  projectId: string;
  environmentRevision: number;
  fingerprint: string;
  status: 'queued' | 'running' | 'waiting' | 'verifying';
  attemptId: string | null;
  reason: Extract<SuperView, { type: 'task' }>['reason'];
  output: string | null;
}

const schema = `
  CREATE TABLE settings (epoch TEXT NOT NULL, id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, revision INTEGER NOT NULL);

  CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, goal TEXT NOT NULL, projectId TEXT NOT NULL,
    environmentRevision INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL, attemptId TEXT UNIQUE, reason TEXT, output TEXT
  );
  CREATE TABLE links (
    conversationId TEXT REFERENCES conversations, taskId TEXT REFERENCES tasks,
    PRIMARY KEY(conversationId, taskId)
  );
  CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, objectId TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE commands (
    device TEXT NOT NULL, commandId TEXT NOT NULL, digest TEXT NOT NULL,
    cursor INTEGER NOT NULL REFERENCES events, PRIMARY KEY(device,commandId)
  );
  PRAGMA user_version=1;
`;

/** 单机单写者。仅在获得 agent 实例锁后打开，禁止与普通会话共用库。 */
export class SuperStore {
  readonly #db: Database;

  constructor(home: string, private readonly now = Date.now) {
    const dir = join(home, 'super-agent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = this.#db = new Database(join(dir, 'state.sqlite'), { create: true, strict: true });
    try {
      db.exec('PRAGMA foreign_keys=ON');
      db.transaction(() => {
        const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
        if (version === 0) {
          db.exec(schema);
          db.run('INSERT INTO settings VALUES (?,1,0,0)', [randomUUID()]);
        }
        if (version > 2 || version < 0) throw Error('Unsupported Super Agent database');
        if (version < 2) db.exec(`
          CREATE TABLE messages (
            cursor INTEGER PRIMARY KEY REFERENCES events,
            conversationId TEXT NOT NULL REFERENCES conversations, text TEXT NOT NULL
          );
          CREATE INDEX topic_messages ON messages(conversationId, cursor);
          CREATE INDEX task_links ON links(taskId, conversationId);
          PRAGMA user_version=2;
        `);
        // 原生 ID 登记前也可能已经启动。保留尝试，人工核对前不自动重派。
        this.#suspend('interrupted');
      }).immediate();
    } catch (err) {
      db.close();
      throw err;
    }
  }

  readonly #running = new Map<string, AbortController>();
  #closed = false;

  #stop() {
    const active = [...this.#running.values()];
    this.#running.clear();
    for (const controller of active) controller.abort();
  }

  close() {
    this.#closed = true;
    this.#db.close();
    this.#stop();
  }

  settings() {
    const row = this.#db.query<{ enabled: number; revision: number }, []>(
      'SELECT enabled, revision FROM settings',
    ).get()!;
    return { enabled: row.enabled === 1, revision: row.revision };
  }

  watermark() {
    return this.#db.query<{ epoch: string; cursor: number }, []>(
      'SELECT epoch, (SELECT COALESCE(MAX(cursor),0) FROM events) AS cursor FROM settings',
    ).get()!;
  }

  changes(epoch: string, after: number, limit: number) {
    const head = this.watermark();
    if (epoch !== head.epoch || after > head.cursor) {
      return { epoch: head.epoch, reset: true, cursor: 0, changes: [] };
    }
    const changes = this.#db.query<Omit<SuperChange, 'title'> & { title: string | null }, [number, number]>(
      `SELECT cursor, kind, objectId, at, title FROM events
       LEFT JOIN conversations ON kind='conversation.create' AND conversations.id=objectId
       WHERE cursor>? ORDER BY cursor LIMIT ?`,
    ).all(after, limit).map(({ title, ...change }) => title === null ? change : { ...change, title });
    return { epoch, reset: false, cursor: changes.at(-1)?.cursor ?? after, changes };
  }

  #record(kind: SuperChange['kind'], id: string) {
    return Number(this.#db.run('INSERT INTO events(kind,objectId,at) VALUES (?,?,?)', [kind, id, this.now()]).lastInsertRowid);
  }

  #suspend(reason: string) {
    const rows = this.#db.query<{ id: string }, [string]>(
      "UPDATE tasks SET status='waiting', reason=? WHERE status IN ('queued','running') RETURNING id",
    ).all(reason);
    for (const row of rows) this.#record('task.waiting', row.id);
  }

  // device 来自已验证的发送者。环境快照由本机读取，事务内不启动进程。
  apply(
    device: string, input: SuperCommand, resolve?: ResolveProject,
    executors?: ReadonlyMap<string, IsolatedExecutor>,
  ): Result {
    let created = false;
    const command = SuperCommandSchema.parse(input);
    const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const { commandId, expiresAt, action } = command;
    const db = this.#db;
    const result = db.transaction((): Result => {
      const prior = db.query<{ digest: string; id: string; cursor: number }, [string, string]>(
        'SELECT digest, objectId AS id, cursor FROM commands JOIN events USING(cursor) WHERE device=? AND commandId=?',
      ).get(device, commandId);
      if (prior) return prior.digest === digest
        ? { ok: true, id: prior.id, cursor: prior.cursor }
        : { ok: false, reason: 'conflict' };
      if (expiresAt <= this.now()) return { ok: false, reason: 'expired' };
      const settings = this.settings();
      if (!settings.enabled && action.type !== 'configure') return { ok: false, reason: 'disabled' };
      let id: string = randomUUID();
      switch (action.type) {
        case 'configure':
          if (action.expectedRevision !== settings.revision) return { ok: false, reason: 'conflict' };
          db.run('UPDATE settings SET enabled=?, revision=revision+1', [Number(action.enabled)]);
          if (!action.enabled) this.#suspend('disabled');
          id = 'settings';
          break;
        case 'conversation.create':
          db.run('INSERT INTO conversations VALUES (?,?)', [id, action.title]);
          break;
        case 'message.append':
        case 'task.create':
        case 'task.link':
          if (!db.query('SELECT 1 FROM conversations WHERE id=?').get(action.conversationId)) {
            return { ok: false, reason: 'unavailable' };
          }
          if (action.type === 'message.append') {
            id = action.conversationId;
            break;
          }
          if (action.type === 'task.create') {
            // 旧原型命令只能取已有回执，不能在停用再启用后触发新工作。
            if (action.expectedRevision !== settings.revision) return { ok: false, reason: 'conflict' };
            const env = resolve?.(action.projectId);
            if (!env?.fingerprint || env.projectId !== action.projectId || env.revision !== action.environmentRevision) {
              return { ok: false, reason: 'unavailable' };
            }
            created = true;
            db.run(`INSERT INTO tasks(id,goal,projectId,environmentRevision,fingerprint,status)
                    VALUES (?,?,?,?,?,'queued')`, [id, action.goal, env.projectId, env.revision, env.fingerprint]);
          } else {
            id = action.taskId;
            if (!this.task(id)) return { ok: false, reason: 'unavailable' };
          }
          db.run('INSERT OR IGNORE INTO links VALUES (?,?)', [action.conversationId, id]);
          break;
      }
      const cursor = this.#record(action.type, id);
      if (action.type === 'message.append') {
        db.run('INSERT INTO messages VALUES (?,?,?)', [cursor, id, action.text]);
      }
      db.run('INSERT INTO commands VALUES (?,?,?,?)', [device, commandId, digest, cursor]);
      return { ok: true, id, cursor };
    }).immediate();
    if (result.ok && action.type === 'configure' && !action.enabled && !this.settings().enabled) this.#stop();
    // 仅首写成功后派发。回执重放、关联和重启均不启动执行器。
    if (result.ok && created && executors && resolve) {
      void this.execute(result.id, executors, resolve).catch(() => {
        // 库故障不能中断普通会话。下次打开时核对未结尝试。
      });
    }
    return result;
  }

  task(id: string) {
    return this.#db.query<Task, [string]>('SELECT * FROM tasks WHERE id=?').get(id);
  }

  linked(conversationId: string) {
    return this.#db.query<{ taskId: string }, [string]>('SELECT taskId FROM links WHERE conversationId=?').all(conversationId);
  }

  // 关联按 UUID 翻页。收到创建或关联事件后从第一页刷新，避免漏掉排序靠前的新关联。
  read(query: SuperQuery): SuperView | undefined {
    const { id, limit } = query;
    const db = this.#db;
    if (query.type === 'task') {
      const task = this.task(id);
      if (!task) return;
      const { goal, projectId, environmentRevision, status, reason } = task;
      const rows = db.query<{ conversationId: string }, [string, string, number]>(
        'SELECT conversationId FROM links WHERE taskId=? AND conversationId>? ORDER BY conversationId LIMIT ?',
      ).all(id, query.afterId ?? '', limit);
      return {
        type: 'task', id, goal, projectId, environmentRevision, status, reason,
        evidence: { candidate: task.output !== null, independent: false },
        conversationIds: rows.map(row => row.conversationId),
      };
    }
    const topic = db.query<{ title: string }, [string]>('SELECT title FROM conversations WHERE id=?').get(id);
    if (!topic) return;
    if (query.type === 'conversation') {
      const rows = db.query<{ taskId: string }, [string, string, number]>(
        'SELECT taskId FROM links WHERE conversationId=? AND taskId>? ORDER BY taskId LIMIT ?',
      ).all(id, query.afterId ?? '', limit);
      return { type: 'conversation', id, title: topic.title, taskIds: rows.map(row => row.taskId) };
    }
    const messages = db.query<{ cursor: number; at: number; text: string }, [string, number, number]>(
      `SELECT cursor, at, text FROM messages JOIN events USING(cursor)
       WHERE conversationId=? AND cursor>? ORDER BY cursor LIMIT ?`,
    ).all(id, query.after, limit);
    return { type: 'messages', id, messages };
  }

  async execute(id: string, executors: ReadonlyMap<string, IsolatedExecutor>, resolve: ResolveProject): Promise<boolean> {
    if (this.#closed || !this.settings().enabled) return false;
    const task = this.task(id);
    if (task?.status !== 'queued') return false;
    const executor = executors.get(task.fingerprint);
    const reason = checkEnvironment(task, executor, resolve);
    const claim = this.#claim(id, reason);
    if (!claim || !executor) return false;
    const controller = new AbortController();
    this.#running.set(id, controller);
    let output: string | undefined;
    try {
      try {
        output = await executor.run({ ...claim, signal: controller.signal });
      } catch {
        // 原生错误可能包含敏感信息，只保留失败类别。
      }
      if (controller.signal.aborted) return false;
      const failure = executors.get(task.fingerprint) === executor
        ? checkEnvironment(task, executor, resolve) : 'executor_unavailable';
      return this.#finish(id, claim.attemptId, failure, output);
    } finally {
      this.#running.delete(id);
    }
  }

  #claim(id: string, reason: Task['reason']) {
    return this.#db.transaction(() => {
      const task = this.task(id);
      if (!this.settings().enabled || task?.status !== 'queued') return;
      if (reason) {
        this.#db.run("UPDATE tasks SET status='waiting', reason=? WHERE id=?", [reason, id]);
        this.#record('task.waiting', id);
        return;
      }
      const attemptId = randomUUID();
      this.#db.run("UPDATE tasks SET status='running', attemptId=? WHERE id=?", [attemptId, id]);
      this.#record('task.running', id);
      return { attemptId, goal: task.goal };
    }).immediate();
  }

  #finish(id: string, attemptId: string, failure: Task['reason'], output?: string) {
    return this.#db.transaction(() => {
      const task = this.task(id);
      if (task?.status !== 'running' || task.attemptId !== attemptId || !this.settings().enabled) return false;
      const reason = failure ?? (typeof output !== 'string' || !output.trim() || output.length > 8192 ? 'execution_failed' : null);
      // 引擎结束不代表验收通过。无独立证据时永远不能标为 delivered。
      const status = reason ? 'waiting' : 'verifying';
      this.#db.run('UPDATE tasks SET status=?, reason=?, output=? WHERE id=?', [status, reason, reason ? null : output!, id]);
      this.#record(reason ? 'task.waiting' : 'task.verifying', id);
      return true;
    }).immediate();
  }
}

function matches(task: Task, env: Environment) {
  return env.projectId === task.projectId && env.revision === task.environmentRevision && env.fingerprint === task.fingerprint;
}

// 无法识别环境时阻止派发或丢弃返回值，不把原生异常传给设备。
function checkEnvironment(task: Task, executor: IsolatedExecutor | undefined, resolve: ResolveProject): Task['reason'] {
  try {
    if (!executor || executor.verifiedFingerprint !== task.fingerprint) return 'executor_unavailable';
    const checks = executor.verified;
    if (!checks.identity || !checks.privateHistory || !checks.privateProcess ||
        !checks.toolsDisabled || !checks.descendantsDisabled) return 'executor_unavailable';
    const project = resolve(task.projectId);
    if (!project || !matches(task, project)) return 'environment_changed';
    const env = executor.inspect();
    return env && matches(task, env) ? null : 'environment_changed';
  } catch {
    return 'environment_changed';
  }
}
