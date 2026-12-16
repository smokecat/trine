import { installHistory, readHistory } from './history.ts';
import { ModelPolicy, type Experiment } from './model-policy.ts';
import { Watches } from './watches.ts';
import { Briefing, type BriefSources } from './briefing.ts';
import { ReadBlocked } from './live-actions.ts';
import type { RoleReport } from './check-archive.ts';
import { inventory, pinQuota, type ExportQuota } from './export-inventory.ts';
import { exportSnapshot } from './git-export.ts';
import { Continuity, type Witness } from './continuity.ts';
import { snapshot, type Delivery } from './delivery.ts';
import { Admissions } from './admission.ts';
import { amount, CallCharge, type CallBudget } from './metering.ts';
import { Slots, scheduleAlarm, type Schedule } from './runtime.ts';
import { ContextJournal, initialContextSchema, recallSchema, segmentSchema, summaryMigration } from './context.ts';
import { decide, type Policy, type Reply, type Reservation } from './controller.ts';
import { develop, validOutput, type Artifacts, type Step, type Team } from './development.ts';
import { verify, type Checks } from './checks.ts';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { openStorage } from './storage.ts';
import { matterLabel, SuperCommandSchema, type SuperCommand, type SuperChange, type SuperQuery, type SuperView, type SuperResult as Result } from '@trine/core/protocol';

function pairedRole(role: RoleReport) {
  const verdict = role.reason === 'item_failed' || role.reason === 'checker_rejected'
    ? role.reason : role.status === 'passed' ? 'passed' : 'unverified';
  return { verdict, items: role.items.map(item => item.status) } as const;
}

export interface Environment {
  projectId: string;
  revision: number;
  // 本机计算，覆盖真实根目录、账号、配置、引擎及版本。禁止用客户端提供的值。
  fingerprint: string;
  // Optional, machine-only worker fingerprints. The project executor integrates.
  preparation?: { implementation: string; samples: string };
}

// 仅供机器本地注入。按已核验的环境指纹注册，版本或权限变化后须重新准入。
// 首个切片仅允许无工具、无原生后代、独立进程与历史的执行器。生产注册表为空。
export interface IsolatedExecutor {
  inspect(): Environment | undefined;
  maxMicros?: number;
  run(request: { budget?: CallBudget; attemptId: string; goal: string; signal: AbortSignal; step?: Step; artifacts?: Artifacts }): Promise<string>;
}

// Only the final SHA-256 goes to checkers. The two ordered input hashes
// live in the same SQLite value so they cannot be committed separately.
type Preparation = Readonly<{ implementation: string; samples: string }>;
type TeamProof = { hashes: Preparation; workers: ReadonlyMap<Step, string> };
const teamDigest = /^team-v2:([a-f0-9]{64}):([a-f0-9]{64}):([a-f0-9]{64})$/;

type CheckCharges = Record<'review' | 'tests', CallCharge>;
type ResolveProject = (projectId: string) => Environment | undefined;

interface Task {
  id: string;
  goal: string;
  projectId: string;
  environmentRevision: number;
  fingerprint: string;
  status: Extract<SuperView, { type: 'task' }>['status'];
  taskRevision: number;
  implementation: string | null;
  samples: string | null;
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
  #continuity?: Continuity;
  readonly #exportQuota?: ExportQuota;

  readonly #checks: ReadonlyMap<string, Checks & { instance: string }>;

  readonly context: ContextJournal;
  readonly admissions: Admissions;
  readonly #tickets = new Map<string, { generation: string; expiresAt: number }>();

  constructor(private readonly home: string, private readonly now = Date.now, checks: ReadonlyMap<string, Checks> = new Map(),
    private readonly policies: ReadonlyMap<string, Policy> = new Map(),
    private readonly schedule: Schedule = scheduleAlarm, witness?: Witness, exportQuota?: ExportQuota,
    mode?: 'notes' | 'automatic') {
    if (exportQuota !== undefined) this.#exportQuota = pinQuota(exportQuota);
    this.admissions = new Admissions(now);
    // A ticket cannot authorize a replacement pair of callbacks. Restarting
    // to install new checks invalidates all outstanding tickets.
    this.#checks = new Map(Array.from(checks, ([key, pair]) =>
      [key, Object.freeze({ instance: randomUUID(), archive: pair.archive, readEvidence: pair.readEvidence, delivery: pair.delivery, review: pair.review, tests: pair.tests, maxMicros: Object.freeze({ ...pair.maxMicros }) })]));
    const storage = openStorage(home, mode === 'notes' ? 'super-notes' : 'super-agent');
    const db = this.#db = storage.db;
    this.context = new ContextJournal(db);
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
      db.transaction(() => {
        const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
        if ((version === 0) !== storage.fresh) throw Error('Invalid Super Agent initialization');
        if (version === 0) {
          db.exec(schema);
          db.run('INSERT INTO settings VALUES (?,1,?,0)', [randomUUID(), Number(!!mode)]);
        }
        db.exec('CREATE INDEX IF NOT EXISTS command_ids ON commands(commandId)');
        const witnessed = !!db.query("SELECT 1 FROM sqlite_schema WHERE name='continuity'").get();
        if (version > 16 || version < 0 || (version === 16) !== witnessed ||
            (version !== 0 && witnessed !== !!witness)) throw Error('Unsupported Super Agent database');
        if (version < 2) db.exec(`
          CREATE TABLE messages (
            cursor INTEGER PRIMARY KEY REFERENCES events,
            conversationId TEXT NOT NULL REFERENCES conversations, text TEXT NOT NULL
          );
          CREATE INDEX topic_messages ON messages(conversationId, cursor);
          CREATE INDEX task_links ON links(taskId, conversationId);
          PRAGMA user_version=2;
        `);
        if (version < 3) db.exec(`
          CREATE INDEX task_events ON events(objectId, cursor);
          CREATE TABLE reports (
            taskId TEXT PRIMARY KEY REFERENCES tasks, attemptId TEXT NOT NULL,
            ticket TEXT UNIQUE, expiresAt INTEGER, review INTEGER, tests INTEGER
          );
          CREATE TABLE task_history (
            taskId TEXT REFERENCES tasks, revision INTEGER, goal TEXT NOT NULL,
            attemptId TEXT, status TEXT NOT NULL, review INTEGER, tests INTEGER,
            PRIMARY KEY(taskId, revision)
          );
          PRAGMA user_version=3;
        `);
        if (version < 4) db.exec(`
          CREATE TABLE teams (
            taskId TEXT PRIMARY KEY REFERENCES tasks, implementation TEXT NOT NULL, samples TEXT NOT NULL
          );
          CREATE TABLE steps (
            attemptId TEXT NOT NULL, step TEXT NOT NULL, workerId TEXT UNIQUE NOT NULL,
            status TEXT NOT NULL, PRIMARY KEY(attemptId, step)
          );
          PRAGMA user_version=4;
        `);
        if (version < 5) db.exec(`
          ${initialContextSchema}
          CREATE TABLE message_context (
            cursor INTEGER PRIMARY KEY REFERENCES messages, projectId TEXT NOT NULL, environmentRevision INTEGER NOT NULL
          );
          CREATE TABLE controllers (
            taskId TEXT PRIMARY KEY REFERENCES tasks, topic TEXT NOT NULL REFERENCES conversations, pin TEXT
          );
          CREATE TABLE controller_calls (
            taskId TEXT NOT NULL REFERENCES controllers, attemptId TEXT NOT NULL,
            model TEXT NOT NULL, tier TEXT NOT NULL, used INTEGER NOT NULL, budget INTEGER NOT NULL, reason TEXT NOT NULL
          );
          CREATE INDEX calls_by_task ON controller_calls(taskId);
          PRAGMA user_version=5;
        `);
        if (version < 6) db.exec(`
          ${version === 5 ? segmentSchema : ''}
          ALTER TABLE message_context ADD COLUMN sourceRevision INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE message_context ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE message_context ADD COLUMN fingerprint TEXT;
          CREATE INDEX context_source ON context_entries(id,scope);
          UPDATE message_context SET fingerprint=(
            SELECT json_extract(scope,'$[2]') FROM context_entries JOIN messages m ON m.cursor=message_context.cursor
            WHERE id='message-' || m.cursor AND json_extract(scope,'$[0]')=m.conversationId
              AND json_extract(scope,'$[1]')=projectId AND json_extract(scope,'$[3]')=environmentRevision
          );
          CREATE TABLE plan_sources (
            source INTEGER NOT NULL, sourceRevision INTEGER NOT NULL, attemptId TEXT NOT NULL,
            PRIMARY KEY(source,sourceRevision,attemptId)
          );
          -- v5 did not track which references fit. Protect all possible inputs.
          INSERT INTO plan_sources
            SELECT m.cursor,1,t.attemptId FROM tasks t JOIN controllers c ON c.taskId=t.id
            JOIN messages m ON m.conversationId=c.topic JOIN message_context r USING(cursor)
            WHERE t.attemptId IS NOT NULL AND r.projectId=t.projectId AND r.environmentRevision=t.environmentRevision
              AND r.fingerprint=t.fingerprint;
          PRAGMA user_version=6;
        `);
        if (version < 7) db.exec(`
          CREATE TABLE model_aliases (
            fingerprint TEXT NOT NULL, id TEXT NOT NULL, tier TEXT NOT NULL, version TEXT NOT NULL,
            PRIMARY KEY(fingerprint,id)
          );
          ALTER TABLE controllers ADD COLUMN catalog TEXT;
          ALTER TABLE controllers ADD COLUMN callLimit INTEGER;
          ALTER TABLE controllers ADD COLUMN extraCalls INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE controller_calls ADD COLUMN version TEXT;
          PRAGMA user_version=7;
        `);
        if (version < 8) db.exec(`
          ALTER TABLE controllers ADD COLUMN deadline INTEGER;
          ALTER TABLE controllers ADD COLUMN maxConcurrent INTEGER;
          CREATE INDEX controller_deadlines ON controllers(deadline) WHERE deadline IS NOT NULL;
          PRAGMA user_version=8;
        `);
        if (version < 9) db.exec(`
          CREATE TABLE planner_replies (
            cursor INTEGER PRIMARY KEY REFERENCES messages, taskId TEXT NOT NULL REFERENCES controllers,
            attemptId TEXT UNIQUE NOT NULL, replyType TEXT NOT NULL, invalid INTEGER NOT NULL DEFAULT 0
          );
          PRAGMA user_version=9;
        `);
        if (version < 10) db.exec(`
          ${recallSchema}
          PRAGMA user_version=10;
        `);
        if (version < 11) db.exec(`${summaryMigration} PRAGMA user_version=11;`);
        if (version < 12) db.exec(`
          ALTER TABLE controllers ADD COLUMN plannerLimit INTEGER;
          ALTER TABLE controller_calls ADD COLUMN inputTokens INTEGER;
          ALTER TABLE controller_calls ADD COLUMN outputTokens INTEGER;
          ALTER TABLE controller_calls ADD COLUMN reservedMicros INTEGER;
          ALTER TABLE controller_calls ADD COLUMN settledMicros INTEGER;
          PRAGMA user_version=12;
        `);
        if (version < 13) db.exec(`
          ALTER TABLE controllers ADD COLUMN totalLimit INTEGER;
          CREATE TABLE worker_calls (
            taskId TEXT REFERENCES controllers(taskId), attemptId TEXT NOT NULL, role TEXT NOT NULL,
            reservedMicros INTEGER, settledMicros INTEGER, PRIMARY KEY(taskId,attemptId,role)
          );
          PRAGMA user_version=13;
        `);
        storage.validate(version);
        if (version < 15) db.exec(`
          CREATE INDEX attempt_sources ON plan_sources(attemptId,source,sourceRevision);
          CREATE TABLE candidates (
            attemptId TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks, digest TEXT NOT NULL, binding TEXT
          );
          ALTER TABLE reports ADD COLUMN binding TEXT;
          ALTER TABLE task_history ADD COLUMN binding TEXT;
          PRAGMA user_version=15;
        `);
        db.exec('CREATE TABLE IF NOT EXISTS takeovers(task TEXT PRIMARY KEY REFERENCES tasks, device TEXT NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS replacements(previous TEXT PRIMARY KEY, attempt TEXT NOT NULL, successor TEXT NOT NULL UNIQUE)');
        db.exec('CREATE TABLE IF NOT EXISTS task_matters(taskId TEXT PRIMARY KEY REFERENCES tasks, digest TEXT NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS branch_revisions(successor TEXT PRIMARY KEY REFERENCES replacements(successor), branch TEXT NOT NULL)');
        installHistory(db);
        if (witness) this.#continuity = new Continuity(db, witness, storage.fresh, this.watermark().epoch, () => this.#stop());
        // 原生 ID 登记前也可能已经启动。保留尝试，人工核对前不自动重派。
        this.#expireDue();
        this.#suspend('interrupted');
        // Never manufacture a seal for legacy output or silently reuse old verdicts.
        const active = db.query<{ id: string }, []>(
          "SELECT id FROM tasks WHERE status IN ('verifying','delivered')").all();
        for (const { id } of active) {
          const task = this.task(id)!;
          if (task.status === 'verifying' && this.#candidate(task)?.binding === null && !this.#report(id)) continue;
          if (task.status === 'delivered' && this.#deliveryIntact(task)) continue;
          this.#archive(task);
          this.#rejectEvidence(id);
        }
      }).immediate();
      this.#arm();
    } catch (err) {
      db.close();
      throw err;
    }
  }

  // Machine-only probe for metered dispatch and staging reads. It exposes
  // no invocation capability to the worker or the paired client.
  readonly #teamProbes = new Map<string, (role: Step, workerId: string) => {
    taskId: string; attemptId: string; workerId: string; role: Step; projectId: string;
    environmentRevision: number; environment: string; plan: string;
  } | undefined>();

  workerStep(role: Step, workerId: string) {
    if (this.#closed) return;
    const task = this.#db.query<{ id: string }, [Step, string]>(`SELECT id FROM tasks JOIN steps USING(attemptId)
      WHERE tasks.status='running' AND steps.status='running' AND step=? AND workerId=?`).get(role, workerId);
    if (task) return this.activeStep(task.id, role, workerId);
  }

  activeStep(id: string, role: Step, workerId: string) {
    if (this.#closed) return;
    return this.#teamProbes.get(id)?.(role, workerId);
  }

  readonly #running = new Map<string, AbortController>();
  #closed = false;
  readonly #summarizing = new Set<string>();
  readonly #slots = new Slots();
  // Volatile and bounded. Each hit still requires a new attempt, admission,
  // transfer policy decision, integration and independent verification.
  readonly #prepared = new Map<string, { input: string; generation: string; output: string }>();
  #forgetPrepared(id: string) {
    this.#prepared.delete(id + '/implementation');
    this.#prepared.delete(id + '/samples');
  }
  #cancelAlarm?: () => void;

  #expire(id: string) {
    this.#archive(this.task(id)!);
    this.#db.run("UPDATE tasks SET status='waiting',reason='deadline_exceeded',output=NULL WHERE id=?", [id]);
    this.#record('task.waiting', id);
  }

  #expireDue() {
    const rows = this.#db.query<{ id: string }, [number]>(
      `SELECT id FROM controllers JOIN tasks ON id=taskId WHERE deadline<=?
       AND status IN ('queued','running','verifying','checking')`).all(this.now());
    for (const { id } of rows) this.#expire(id);
    return rows;
  }

  #arm() {
    this.#cancelAlarm?.();
    const next = this.#db.query<{ deadline: number }, []>(
      `SELECT deadline FROM controllers JOIN tasks ON id=taskId WHERE deadline IS NOT NULL
       AND status IN ('queued','running','verifying','checking') ORDER BY deadline LIMIT 1`).get();
    if (!next) return;
    this.#cancelAlarm = this.schedule(Math.max(0, next.deadline - this.now()), () => {
      if (this.#closed) return;
      try {
        const expired = this.#db.transaction(() => this.#expireDue()).immediate();
        for (const { id } of expired) this.#running.get(id)?.abort();
        if (!this.#closed) this.#arm();
      } catch {
        // Storage failure must not crash the ordinary agent or allow late work.
        this.#stop();
      }
    });
  }

  modelPolicy?: ModelPolicy;
  installPolicy(fingerprint: string, config: Experiment) {
    const policy = this.policies.get(fingerprint);
    if (this.modelPolicy || !policy || this.policies.size !== 1) throw Error('Invalid planner registration');
    this.modelPolicy = new ModelPolicy(this.#db, this.now, fingerprint, policy, config, (task,model) => {
      this.#continuity?.check();
      const row = this.task(task);
      return !!row && row.fingerprint === fingerprint && config.lowRisk(row.goal) === true &&
        !!this.#db.query(`SELECT 1 FROM controller_calls WHERE taskId=? AND model=? AND attemptId=?
          AND reason!='summary'`).get(task,model,row.attemptId);
    });
  }

  watches?: Watches;
  #watchTimer?: ReturnType<typeof setInterval>;
  installWatches(note: ConstructorParameters<typeof Watches>[2], grant: ConstructorParameters<typeof Watches>[3],
    steps: ConstructorParameters<typeof Watches>[4]) {
    if (this.watches) throw Error('Already configured');
    const watches = this.watches = new Watches(this.#db, this.now, note, grant, steps);
    const wake = () => {
      try {
        if (this.#closed || !this.settings().enabled) return;
        this.#continuity?.check();
        watches.tick();
      } catch { /* A failed local check must leave ordinary messaging available. */ }
    };
    this.#watchTimer = setInterval(wake, 30000);
    this.#watchTimer.unref();
    wake();
  }

  briefing?: Briefing;
  #timer?: ReturnType<typeof setInterval>;
  installBriefing(sources: BriefSources, authorized = () => true) {
    if (this.briefing) throw Error('Already configured');
    const runner = this.briefing = new Briefing(this.#db, this.now, sources, () => {
      if (this.#closed || !this.settings().enabled || !authorized()) return false;
      this.#continuity?.check();
      return true;
    });
    const wake = () => void runner.tick().catch(() => {});
    this.#timer = setInterval(wake, 30000);
    this.#timer.unref();
    wake();
    return runner;
  }

  #stop() {
    this.briefing?.stop();
    this.#prepared.clear();
    const active = [...this.#running.values()];

    for (const controller of active) controller.abort();
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    clearInterval(this.#watchTimer);
    this.#cancelAlarm?.();
    this.#db.close();
    this.#stop();
  }

  #inventory() {
    const version = this.#db.query('PRAGMA user_version').values()[0]?.[0];
    if (version !== (this.#continuity ? 16 : 15)) throw Error('Unsupported Super Agent database');
    const candidate = this.#db.query('SELECT 1 FROM candidates WHERE attemptId=?');
    return inventory(this.home, attempt => !!candidate.get(attempt));
  }

  exportInventory() {
    return this.#db.transaction(() => {
      this.checkContinuity();
      try { return this.#inventory(); }
      catch { throw Error('Export inventory unavailable'); }
    }).immediate();
  }

  checkContinuity() { this.#continuity?.check(); }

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
    this.#db.run("UPDATE steps SET status='interrupted' WHERE status='running'");
    const tickets = this.#db.query<{taskId: string}, []>(
      'DELETE FROM reports WHERE ticket IS NOT NULL RETURNING taskId',
    ).all();
    for (const { taskId } of tickets) this.#record('task.verifying', taskId);
    const rows = this.#db.query<{ id: string }, [string]>(
      "UPDATE tasks SET status='waiting', reason=? WHERE status IN ('queued','running','checking') RETURNING id",
    ).all(reason);
    for (const row of rows) this.#record('task.waiting', row.id);
  }

  #invalidate(source: number, revision: number) {
    const db = this.#db;
    const affected = db.query<{ id: string }, [number, number]>(
      `SELECT id FROM tasks JOIN plan_sources USING(attemptId)
       WHERE source=? AND sourceRevision=? AND status!='cancelled'`).all(source, revision);
    for (const { id } of affected) {
      const task = this.task(id)!;
      this.#archive(task);
      db.run("UPDATE tasks SET status='waiting', reason='reference_changed', output=NULL, attemptId=NULL WHERE id=?", [id]);
      this.#record('task.waiting', id);
    }
    return affected;
  }

  #archive(task: Task) {
    const db = this.#db;
    const reply = db.query<{ taskId: string }, [string | null]>(
      'UPDATE planner_replies SET invalid=1 WHERE attemptId=? AND invalid=0 RETURNING taskId').get(task.attemptId);
    if (reply) this.#record('message.invalidate', this.#binding(reply.taskId)!.topic);
    db.run("UPDATE steps SET status='interrupted' WHERE attemptId=? AND status='running'", [task.attemptId]);
    db.run(`INSERT INTO task_history
      SELECT ?,?,?,?,?,r.review,r.tests,r.binding FROM tasks t
      LEFT JOIN reports r ON r.taskId=t.id AND r.attemptId IS ? WHERE t.id=?`,
      [task.id, task.taskRevision, task.goal, task.attemptId, task.status, task.attemptId, task.id]);
    db.run('DELETE FROM reports WHERE taskId=?', [task.id]);
  }

  // device 来自已验证的发送者。环境快照由本机读取，事务内不启动进程。
  apply(
    device: string, input: SuperCommand, resolve?: ResolveProject,
    executors?: ReadonlyMap<string, IsolatedExecutor>,
  ): Result {
    let dispatch = false;
    let stop = false;
    let affected: { id: string }[] = [];
    let check: { task: Task; delivery?: Delivery; digest: string; seal: string; pair: Checks; charges: CheckCharges; validate: () => Task['reason'] } | undefined;
    const command = SuperCommandSchema.parse(input);
    const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const { commandId, expiresAt, action } = command;
    const db = this.#db;
    const result = db.transaction((): Result => {
      this.#continuity?.check();
      const prior = db.query<{ digest: string; id: string; cursor: number }, [string, string]>(
        'SELECT digest, objectId AS id, cursor FROM commands JOIN events USING(cursor) WHERE device=? AND commandId=?',
      ).get(device, commandId);
      if (prior) return prior.digest === digest
        ? { ok: true, id: prior.id, cursor: prior.cursor }
        : { ok: false, reason: 'conflict' };
      if (expiresAt <= this.now()) return { ok: false, reason: 'expired' };
      // Existing receipts remain device-scoped. Another sender cannot reuse
      // the same logical submission to dispatch it a second time.
      if (db.query('SELECT 1 FROM commands WHERE commandId=?').get(commandId))
        return { ok: false, reason: 'conflict' };
      const settings = this.settings();
      if (!settings.enabled && action.type !== 'configure') return { ok: false, reason: 'disabled' };
      let id: string = randomUUID();
      let context: Environment | undefined;
      switch (action.type) {
        case 'policy.change':
          if (action.expectedRevision !== settings.revision || !this.modelPolicy?.change(action.revision,action.option))
            return { ok: false, reason: 'conflict' };
          id = 'settings';
          break;
        case 'watch.prepare':
        case 'watch.approve':
        case 'watch.control':
          if (action.expectedRevision !== settings.revision || !this.watches ||
              !db.query('SELECT 1 FROM conversations WHERE id=?').get(action.conversationId) ||
              !this.watches.change(device, action)) return { ok: false, reason: 'conflict' };
          id = 'settings';
          break;
        case 'brief.configure':
        case 'brief.cancel':
          if (action.expectedRevision !== settings.revision || !this.briefing ||
              !(action.type === 'brief.cancel' ? this.briefing.cancel(action.id) :
                this.briefing.configure(action.revision, action.enabled))) return { ok: false, reason: 'conflict' };
          id = 'settings';
          break;
        case 'configure':
          if (action.expectedRevision !== settings.revision) return { ok: false, reason: 'conflict' };
          db.run('UPDATE settings SET enabled=?, revision=revision+1', [Number(action.enabled)]);
          if (!action.enabled) this.#suspend('disabled');
          id = 'settings';
          break;
        case 'task.takeover':
        case 'task.pause':
        case 'task.cancel':
        case 'task.retry':
        case 'task.revise':
        case 'task.request':
        case 'task.decide': {
          id = action.taskId;
          const task = this.task(id);
          const conflict = { ok: false, reason: 'conflict' } as const;
          if (!task || action.expectedRevision !== settings.revision || action.taskRevision !== task.taskRevision ||
              task.status === 'cancelled') return conflict;
          const owner = this.#owner(id);
          if (action.type === 'task.takeover') {
            if (this.#running.has(id) || task.status !== 'waiting') return conflict;
            if (action.release) {
              if (owner !== device) return conflict;
              db.run('DELETE FROM takeovers WHERE task=?', [id]);
            } else {
              if (owner || task.reason === 'read_unknown') return conflict;
              db.run('INSERT INTO takeovers VALUES (?,?)', [id,device]);
            }
            break;
          }
          if (owner) return conflict;
          if (action.type === 'task.request' || action.type === 'task.decide') {
            if (task.status !== 'verifying' || !task.output || !task.attemptId) return conflict;
            const candidate = this.#candidate(task);
            if (!candidate || candidate.binding !== null) {
              // Once drift is observed, restoring the old export cannot revive the ticket.
              this.#rejectEvidence(id);
              return conflict;
            }
            if (this.#guard(task) === 'deadline_exceeded') {
              this.#expire(id);
              break;
            }
            const report = this.#report(id);
            if (action.type === 'task.decide') {
              if (report?.ticket !== action.ticket || report.attemptId !== task.attemptId) return conflict;
              if (!report.expiresAt || report.expiresAt <= this.now()) return { ok: false, reason: 'expired' };
              if (!action.allow) {
                db.run('DELETE FROM reports WHERE taskId=?', [id]);
                db.run("UPDATE tasks SET reason='denied' WHERE id=?", [id]);
                break;
              }
            } else if (report?.ticket && report.expiresAt! > this.now()) return conflict;
            const checks = this.#checks.get(task.fingerprint);
            const unavailable = { ok: false, reason: 'unavailable' } as const;
            if (!checks || checks.review === checks.tests || !resolve || !executors) return unavailable;
            const { validate, generation, validUntil } = bindWorkers(task, executors, resolve, this.admissions);
            if (validate()) return unavailable;
            if (action.type === 'task.request') {
              const ticket = randomUUID();
              const now = this.now();
              const expiresAt = Math.min(now + 300000, validUntil, this.#binding(id)?.deadline ?? Infinity);
              db.run('INSERT OR REPLACE INTO reports(taskId,attemptId,ticket,expiresAt,binding) VALUES (?,?,?,?,?)',
                [id, task.attemptId, ticket, expiresAt, checkBinding(candidate.digest, checks.instance, ticket)]);
              for (const [key, entry] of this.#tickets) if (entry.expiresAt <= now) this.#tickets.delete(key);
              this.#tickets.set(ticket, { generation, expiresAt });
              db.run('UPDATE tasks SET reason=NULL WHERE id=?', [id]);
            } else {
              const seal = checkBinding(candidate.digest, checks.instance, action.ticket);
              if (report?.binding !== seal || report.review !== null || report.tests !== null) return conflict;
              if (this.#tickets.get(action.ticket)?.generation !== generation) return unavailable;
              if (this.#running.has(id)) return conflict;
              const charges = {
                review: new CallCharge('review', checks.maxMicros?.review),
                tests: new CallCharge('tests', checks.maxMicros?.tests),
              };
              const failure = this.#guard(task, { group: Object.values(charges) });
              if (failure === 'concurrency_limit') {
                db.run('DELETE FROM reports WHERE taskId=?', [id]);
                db.run('UPDATE tasks SET reason=? WHERE id=?', [failure, id]);
                break;
              }
              if (failure) {
                db.run('DELETE FROM reports WHERE taskId=?', [id]);
                db.run("UPDATE tasks SET status='waiting',reason=?,output=NULL WHERE id=?", [failure, id]);
                break;
              }
              // Keep the approved digest independent of the input record. In
              // particular a new delivery cannot be downgraded to a v1 digest.
              const binding = task.implementation ? `${candidate.digest}:${seal}` : seal;
              db.run('UPDATE candidates SET binding=? WHERE attemptId=?', [binding, task.attemptId]);
              check = { task, delivery: candidate.delivery, digest: candidate.digest, seal, pair: checks, charges, validate };
              db.run('UPDATE reports SET ticket=NULL, expiresAt=NULL WHERE taskId=?', [id]);
              db.run("UPDATE tasks SET status='checking' WHERE id=?", [id]);
            }
            break;
          }
          if (task.status === 'delivered' && action.type !== 'task.revise') return conflict;
          if (action.type === 'task.retry') {
            if (task.status !== 'waiting' || this.#running.has(id)) return conflict;
            dispatch = true;
            db.run("UPDATE tasks SET status='queued', reason=NULL, attemptId=NULL, output=NULL WHERE id=?", [id]);
          } else {
            stop = true;
            if (action.type === 'task.cancel') {
              db.run("UPDATE tasks SET status='cancelled', reason=NULL, output=NULL WHERE id=?", [id]);
            } else if (action.type === 'task.revise') {
              db.run("UPDATE tasks SET goal=?, status='waiting', reason='revised', attemptId=NULL, output=NULL WHERE id=?", [action.goal, id]);
            } else {
              if (task.status === 'waiting') return conflict;
              db.run("UPDATE tasks SET status='waiting', reason='paused', output=NULL WHERE id=?", [id]);
            }
          }
          this.#archive(task);
          break;
        }
        case 'message.correct':
        case 'message.withdraw': {
          const { conversationId, source, sourceRevision, expectedRevision } = action;
          const row = db.query<{ projectId: string; environmentRevision: number; fingerprint: string }, [number, string, number]>(
            `SELECT projectId,environmentRevision,fingerprint FROM message_context JOIN messages USING(cursor)
             WHERE cursor=? AND conversationId=? AND sourceRevision=? AND withdrawn=0`
          ).get(source, conversationId, sourceRevision);
          if (!row?.fingerprint || expectedRevision !== settings.revision) return { ok: false, reason: 'conflict' };
          id = conversationId;
          const scope = { topic: id, project: row.projectId, revision: row.environmentRevision, fingerprint: row.fingerprint };
          const withdrawn = action.type === 'message.withdraw';
          if (withdrawn) this.context.remove(scope, 'message-' + source);
          else this.context.put(scope, 'message-' + source, 'turn', action.text);
          db.run('UPDATE messages SET text=? WHERE cursor=?', [withdrawn ? '已撤回' : action.text, source]);
          db.run('UPDATE message_context SET sourceRevision=sourceRevision+1,withdrawn=? WHERE cursor=?',
            [Number(withdrawn), source]);
          affected = this.#invalidate(source, sourceRevision);
          break;
        }
        case 'conversation.archive':
          id = action.conversationId;
          if (action.expectedRevision !== settings.revision ||
              !db.query('SELECT 1 FROM conversations WHERE id=?').get(id) ||
              db.query("SELECT 1 FROM events WHERE kind='conversation.archive' AND objectId=?").get(id) ||
              db.query(`SELECT 1 FROM links current JOIN tasks ON tasks.id=current.taskId
                WHERE current.conversationId=? AND tasks.status NOT IN ('delivered','cancelled')
                AND NOT EXISTS(SELECT 1 FROM links other WHERE other.taskId=current.taskId
                  AND other.conversationId!=current.conversationId AND NOT EXISTS(
                    SELECT 1 FROM events WHERE kind='conversation.archive' AND objectId=other.conversationId))`).get(id))
            return { ok: false, reason: 'conflict' };
          break;
        case 'conversation.create':
          if (action.brief) {
            const period = this.briefing?.view().history.find(row => row.id === action.brief && row.status === 'ready');
            if (!period) return { ok: false, reason: 'conflict' };
            db.run('INSERT INTO conversations VALUES (?,?)', [id, action.title]);
            const cursor = this.#record('message.append', id);
            db.run('INSERT INTO messages VALUES (?,?,?)', [cursor,id,
              ['晨报 · ' + period.id + ' · ' + new Date(period.at).toISOString(),period.summary,
                '日历（外部资料）',period.calendar,'待办（外部资料）',period.todos].join('\n')]);
          } else db.run('INSERT INTO conversations VALUES (?,?)', [id, action.title]);
          break;
        case 'message.append':
        case 'task.create':
        case 'task.link':
          if (!db.query('SELECT 1 FROM conversations WHERE id=?').get(action.conversationId) ||
              db.query("SELECT 1 FROM events WHERE kind='conversation.archive' AND objectId=?").get(action.conversationId)) {
            return { ok: false, reason: 'unavailable' };
          }
          if (action.type === 'message.append') {
            if (action.context) {
              const { projectId, environmentRevision, expectedRevision } = action.context;
              if (expectedRevision !== settings.revision) return { ok: false, reason: 'conflict' };
              context = resolve?.(projectId);
              if (!context?.fingerprint || context.projectId !== projectId || context.revision !== environmentRevision ||
                  !this.policies.has(context.fingerprint)) return { ok: false, reason: 'unavailable' };
            }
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
            const models = this.models(env.fingerprint);
            if (action.requireController && !models) return { ok: false, reason: 'unavailable' };
            if (action.model && !models?.some(m => m.id === action.model)) return { ok: false, reason: 'unavailable' };
            const plan = env.preparation;
            if (plan && (!plan.implementation || !plan.samples ||
                new Set([plan.implementation, plan.samples, env.fingerprint]).size !== 3)) {
              return { ok: false, reason: 'unavailable' };
            }
            // A replacement is a new, explicitly submitted text turn. Fence the
            // old attempt in the same transaction as creation and the receipt.
            // Let already dispatched calls settle to retain their outcome.
            if (action.replaces) {
              const { taskId, attempt, branch } = action.replaces;
              const prior = this.task(taskId);
              if (!action.orchestrate || action.source || !models || prior?.status !== 'running' ||
                  prior.attemptId !== attempt || this.#owner(taskId) || prior.projectId !== env.projectId ||
                  prior.environmentRevision !== env.revision || prior.fingerprint !== env.fingerprint ||
                  this.#binding(taskId)?.topic !== action.conversationId ||
                  matterLabel(prior.goal) !== matterLabel(action.goal) || (branch && action.inputs) ||
                  !this.policies.get(env.fingerprint)?.replaceable?.(taskId, attempt, branch))
                return { ok: false, reason: 'conflict' };
              db.run("UPDATE tasks SET status='waiting',reason='revised' WHERE id=?", [taskId]);
              this.#archive(prior);
              this.#record('task.waiting', taskId);
              db.run('INSERT INTO replacements VALUES(?,?,?)', [taskId, attempt, id]);
              if (branch) db.run('INSERT INTO branch_revisions VALUES(?,?)', [id, branch]);
            }
            dispatch = true;
            db.run(`INSERT INTO tasks(id,goal,projectId,environmentRevision,fingerprint,status)
                    VALUES (?,?,?,?,?,'queued')`, [id, action.goal, env.projectId, env.revision, env.fingerprint]);
            if (models) {
              const policy = this.policies.get(env.fingerprint)!;
              const label = action.orchestrate && matterLabel(action.goal);
              if (label) db.run('INSERT INTO task_matters VALUES(?,?)',
                [id, createHash('sha256').update(label).digest('hex')]);
              this.modelPolicy?.bind(id,action.goal,action.model);
              db.run('INSERT INTO controllers(taskId,topic,pin,catalog,callLimit,deadline,maxConcurrent,plannerLimit,totalLimit) VALUES (?,?,?,?,?,?,?,?,?)',
                [id, action.conversationId, action.model ?? null, catalog(policy), policy.maxTotalCalls,
                  policy.timeoutMs === undefined ? null : this.now() + policy.timeoutMs, policy.maxConcurrent ?? null,
                  policy.maxPlannerMicros ?? null, policy.maxTotalMicros ?? null]);
            }
            if (plan) db.run('INSERT INTO teams VALUES (?,?,?)', [id, plan.implementation, plan.samples]);
          } else {
            id = action.taskId;
            if (!this.task(id)) return { ok: false, reason: 'unavailable' };
          }
          db.run('INSERT OR IGNORE INTO links VALUES (?,?)', [action.conversationId, id]);
          break;
      }
      const cursor = this.#record(action.type === 'task.takeover' ? 'task.pause' :
        action.type === 'watch.prepare' || action.type === 'watch.approve' || action.type === 'watch.control' ||
        action.type === 'policy.change' || action.type === 'brief.configure' || action.type === 'brief.cancel' ? 'configure' : action.type, id);
      if (action.type === 'message.append') {
        db.run('INSERT INTO messages VALUES (?,?,?)', [cursor, id, action.text]);
        if (context) {
          const { projectId, revision, fingerprint } = context;
          db.run('INSERT INTO message_context(cursor,projectId,environmentRevision,fingerprint) VALUES (?,?,?,?)', [cursor, projectId, revision, fingerprint]);
          this.context.put({ topic: id, project: projectId, fingerprint, revision }, 'message-' + cursor, 'turn', action.text);
        }
      }
      db.run('INSERT INTO commands VALUES (?,?,?,?)', [device, commandId, digest, cursor]);
      this.#continuity?.advance(['command', device, commandId, digest, cursor, id]);
      return { ok: true, id, cursor };
    }).immediate();
    if (result.ok && action.type === 'brief.cancel') this.briefing?.stop(action.id);
    if (result.ok && action.type === 'brief.configure' && !action.enabled && !this.briefing?.view().enabled)
      this.briefing?.stop();
    if (result.ok && action.type === 'configure' && !action.enabled && !this.settings().enabled) this.#stop();
    // 仅首写成功后派发。回执重放、关联和重启均不启动执行器。
    for (const { id } of affected) {
      this.#forgetPrepared(id);
      this.#running.get(id)?.abort();
    }
    if (result.ok && action.type === 'task.cancel') this.#forgetPrepared(result.id);
    if (result.ok && stop) this.#running.get(result.id)?.abort();
    if (result.ok && check) {
      void this.#verify(check.task, check.digest, check.seal, check.pair, check.charges, check.validate, check.delivery).catch(() => {
        // As with execution, recover an interrupted check on next open.
      });
    }
    if (result.ok && dispatch) this.#arm();
    if (result.ok && dispatch && executors && resolve) {
      const queued = this.task(result.id);
      const enqueue = queued && this.policies.get(queued.fingerprint)?.enqueue;
      const dispatchTask = async (valid: boolean) => {
        if (this.#closed) return;
        if (!valid) {
          this.#claim(result.id, 'interrupted');
          return;
        }
        await this.execute(result.id, executors, resolve, action.type === 'task.create' ? action.orchestrate : undefined,
          action.type === 'task.create' ? action.inputs : undefined);
      };
      if (enqueue) enqueue(dispatchTask);
      else void dispatchTask(true).catch(() => {});
    }
    return result;
  }

  task(id: string) {
    return this.#db.query<Task, [string]>(`SELECT tasks.*, implementation, samples, (SELECT MAX(cursor) FROM events WHERE objectId=tasks.id) AS taskRevision
      FROM tasks LEFT JOIN teams ON teams.taskId=tasks.id WHERE tasks.id=?`).get(id);
  }

  branchRevision(id: string) {
    return this.#db.query<{ taskId: string; attempt: string; branch: 'branchA' | 'branchB' }, [string]>(
      'SELECT previous AS taskId, attempt, branch FROM replacements JOIN branch_revisions USING(successor) WHERE successor=?'
    ).get(id);
  }

  // Use the original controller topic, never secondary task links or ordinary messages.
  matterTopic(id: string) {
    return this.#db.query<{ topic: string }, [string]>(
      'SELECT topic FROM controllers JOIN task_matters USING(taskId) WHERE taskId=?'
    ).get(id)?.topic;
  }

  // Only the original controller scope counts, even for linked tasks.
  previousPlanner(query: Extract<SuperQuery,{type:'matterPlanner'}>,
    lookup: (task: string, attempt: string) => Extract<SuperView,{type:'matterPlanner'}>['engine']) {
    const rows = this.#db.prepare<{id:string; attempt:string},[string,string,string,number]>(`
      SELECT t.id, t.attemptId attempt FROM task_matters m JOIN controllers c USING(taskId)
      JOIN tasks t ON t.id=m.taskId WHERE m.digest=? AND c.topic=? AND t.projectId=?
        AND t.environmentRevision=? AND t.status!='cancelled' AND coalesce(t.reason,'')!='revised'
        AND t.attemptId IS NOT NULL ORDER BY c.rowid DESC`);
    try {
      for (const row of rows.iterate(createHash('sha256').update(query.label).digest('hex'),
        query.id, query.projectId, query.environmentRevision)) {
        const engine = lookup(row.id, row.attempt);
        if (engine) return engine;
      }
    } finally {
      rows.finalize();
    }
  }

  previousTurns(id: string) {
    return this.#db.query<{ id: string; goal: string; status: string; reason: string | null; answer: string | null }, [string]>(`
      SELECT t.id,substr(t.goal,1,600) goal,t.status,t.reason,substr(m.text,1,1200) answer
      FROM controllers current JOIN tasks self ON self.id=current.taskId
      JOIN controllers previous ON previous.topic=current.topic AND previous.rowid<current.rowid
      JOIN tasks t ON t.id=previous.taskId AND t.fingerprint=self.fingerprint AND t.projectId=self.projectId
      LEFT JOIN task_matters a ON a.taskId=self.id
      LEFT JOIN task_matters b ON b.taskId=t.id
      LEFT JOIN planner_replies r ON r.taskId=t.id AND r.attemptId=t.attemptId AND r.invalid=0
      LEFT JOIN messages m ON m.cursor=r.cursor AND m.conversationId=current.topic
      WHERE current.taskId=? AND t.status!='cancelled'
        AND NOT EXISTS (SELECT 1 FROM replacements WHERE previous=t.id)
        AND t.environmentRevision=self.environmentRevision
        AND a.digest IS b.digest
      ORDER BY previous.rowid DESC LIMIT 12`).all(id);
  }

  // The automatic subscription workspace has one pinned environment. Only
  // explicit project notes may appear across topics, never regular messages.
  projectNotes(env: Environment) {
    return this.#db.query<{
      conversationId: string; cursor: number; sourceRevision: number; text: string;
    }, [string, number, string]>(`
      SELECT m.conversationId,m.cursor,c.sourceRevision,m.text
      FROM message_context c JOIN messages m USING(cursor)
      WHERE c.projectId=? AND c.environmentRevision=? AND c.fingerprint=? AND c.withdrawn=0
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.kind='conversation.archive' AND e.objectId=m.conversationId)
      ORDER BY c.cursor DESC LIMIT 5`).all(env.projectId, env.revision, env.fingerprint);
  }

  models(fingerprint: string) {
    const policy = this.policies.get(fingerprint);
    if (!policy) return;
    if (policy.maxTotalMicros !== undefined && !amount(policy.maxTotalMicros)) throw Error('Invalid task budget');
    if (policy.maxPlannerMicros !== undefined && !amount(policy.maxPlannerMicros)) throw Error('Invalid planner budget');
    if (policy.timeoutMs !== undefined && (!Number.isSafeInteger(policy.timeoutMs) || policy.timeoutMs < 0 ||
        this.now() + policy.timeoutMs > 8640000000000000)) throw Error('Invalid timeout');
    if (policy.maxConcurrent !== undefined && (!Number.isSafeInteger(policy.maxConcurrent) || policy.maxConcurrent < 0))
      throw Error('Invalid concurrency');
    if (!Number.isSafeInteger(policy.maxTotalCalls) || policy.maxTotalCalls < 0 ||
        policy.models.some(m => typeof m.version !== 'string' || !/^[a-zA-Z0-9._-]{1,48}$/.test(m.version))) throw Error('Invalid model policy');
    const models = policy.models.map(({ id, tier }) => ({ id, tier }));
    if (new Set(models.map(m => m.id)).size !== models.length) throw Error('Ambiguous controller');
    // Persist the advertised identity before a paired device can pin it.
    return this.#db.transaction(() => {
      for (const { id, tier, version } of policy.models) {
        const prior = this.#db.query<{ tier: string; version: string }, [string, string]>(
          'SELECT tier,version FROM model_aliases WHERE fingerprint=? AND id=?').get(fingerprint, id);
        if (prior && (tier !== prior.tier || version !== prior.version)) throw Error('Model alias changed');
        if (!prior) this.#db.run('INSERT INTO model_aliases VALUES (?,?,?,?)', [fingerprint, id, tier, version]);
      }
      return models;
    }).immediate();
  }

  #binding(id: string) {
    return this.#db.query<{ topic: string; totalLimit: number | null; plannerLimit: number | null; pin: string | null; catalog: string | null; callLimit: number | null; extraCalls: number; deadline: number | null; maxConcurrent: number | null }, [string]>(
      'SELECT topic,totalLimit,plannerLimit,pin,catalog,callLimit,extraCalls,deadline,maxConcurrent FROM controllers WHERE taskId=?').get(id);
  }

  // Unknown historical costs cannot be treated as free when a cap is introduced.
  #remaining(id: string, initial: number | null, live?: number, extraCalls?: number) {
    if (initial === null && live === undefined) return;
    if (live !== undefined && !amount(live)) return -1;
    let left = Math.min(initial ?? Infinity, live ?? Infinity);
    const charges = this.#db.query<{ cost: number | null }, [string]>(
      'SELECT COALESCE(settledMicros,reservedMicros) AS cost FROM controller_calls WHERE taskId=?').all(id);
    if (extraCalls !== undefined) {
      const workers = this.#db.query<{ cost: number | null }, [string]>(
        'SELECT COALESCE(settledMicros,reservedMicros) AS cost FROM worker_calls WHERE taskId=?').all(id);
      // Pre-v13 calls have only a counter, with no trustworthy historical price.
      if (workers.length !== extraCalls) return -1;
      for (const worker of workers) charges.push(worker);
    }
    for (const { cost } of charges) {
      if (cost === null || !amount(cost) || cost > left) return -1;
      left -= cost;
    }
    return left;
  }

  #calls(id: string) {
    return this.#db.query<{ n: number }, [string]>(
      'SELECT count(*) AS n FROM controller_calls WHERE taskId=?').get(id)!.n;
  }

  // Reserve a complete group in the caller’s transaction, before any callback.
  #guard(task: Task, { group = [], planning = false, slots = group.length || Number(planning) }: {
    group?: CallCharge[]; planning?: boolean; slots?: number;
  } = {}): Task['reason'] {
    this.#continuity?.check();
    const binding = this.#binding(task.id);
    if (!binding) return null;
    if (binding.deadline !== null && this.now() >= binding.deadline) return 'deadline_exceeded';
    const policy = this.policies.get(task.fingerprint);
    if (!this.modelPolicy && this.#db.query("SELECT 1 FROM sqlite_schema WHERE name='model_choices'").get() &&
        this.#db.query("SELECT 1 FROM model_choices WHERE task=?").get(task.id)) return 'model_unavailable';
    if (!policy || binding.catalog !== catalog(policy) || binding.callLimit === null) return 'model_unavailable';
    if (this.#remaining(task.id, binding.plannerLimit, policy.maxPlannerMicros) === -1) return 'budget_exhausted';
    let remaining = this.#remaining(task.id, binding.totalLimit, policy.maxTotalMicros, binding.extraCalls);
    if (remaining === -1) return 'budget_exhausted';
    for (const { maximum } of group) {
      if (maximum !== undefined && !amount(maximum)) return 'budget_exhausted';
      if (remaining !== undefined) {
        if (maximum === undefined || maximum > remaining) return 'budget_exhausted';
        remaining -= maximum;
      }
    }
    const limit = Math.min(binding.maxConcurrent ?? Number.MAX_SAFE_INTEGER, policy.maxConcurrent ?? Number.MAX_SAFE_INTEGER);
    if (slots && !this.#slots.available(task.id, task.fingerprint, slots, limit)) return 'concurrency_limit';
    const calls = this.#calls(task.id);
    if (![policy.maxCalls, policy.maxTotalCalls].every(n => Number.isSafeInteger(n) && n >= 0) ||
        calls + Number(planning) > policy.maxCalls ||
        calls + binding.extraCalls + group.length + Number(planning) > Math.min(binding.callLimit, policy.maxTotalCalls)) return 'budget_exhausted';
    if (group.length) {
      this.#db.run('UPDATE controllers SET extraCalls=extraCalls+? WHERE taskId=?', [group.length, task.id]);
      for (const call of group) this.#db.run('INSERT INTO worker_calls VALUES (?,?,?,?,NULL)',
        [task.id, task.attemptId, call.role, call.maximum ?? null]);
    }
    return null;
  }

  #settle(task: Task, call: CallCharge, current?: number) {
    const cost = call.result(current);
    if (cost === false) return false;
    if (cost === undefined) return true;
    return this.#db.run(`UPDATE worker_calls SET settledMicros=?
      WHERE taskId=? AND attemptId=? AND role=? AND settledMicros IS NULL AND reservedMicros>=?`,
      [cost, task.id, task.attemptId, call.role, cost]).changes === 1;
  }

  #usage(id: string, binding: { plannerLimit: number | null; totalLimit: number | null; extraCalls: number }, planner: boolean, total: boolean) {
    type Cost = { reservedMicros: number | null; settledMicros: number | null };
    const rows = this.#db.query<Cost & {
      inputTokens: number | null; outputTokens: number | null;
    }, [string]>(`SELECT inputTokens,outputTokens,reservedMicros,settledMicros
      FROM controller_calls WHERE taskId=? ORDER BY rowid`).all(id);
    let settled = 0, pending = 0, pendingCalls = 0, unmeteredCalls = 0;
    const add = (row: Cost) => {
      if (row.reservedMicros === null) unmeteredCalls++;
      else if (row.settledMicros === null) {
        pending += row.reservedMicros;
        pendingCalls++;
      } else settled += row.settledMicros;
    };
    const totals = (initialLimitMicros: number | null) => ({
      synthetic: true as const, initialLimitMicros, pendingCalls, unmeteredCalls,
      settledMicros: amount(settled) ? settled : null,
      pendingMicros: amount(pending) ? pending : null,
    });
    rows.forEach(add);
    const last = rows.at(-1);
    const usage = planner ? {
      ...totals(binding.plannerLimit),
      last: last && last.inputTokens !== null && last.reservedMicros !== null ? {
        inputTokens: last.inputTokens, reservedMicros: last.reservedMicros,
        settlement: last.outputTokens !== null && last.settledMicros !== null
          ? { outputTokens: last.outputTokens, micros: last.settledMicros } : null,
      } : null,
    } : undefined;
    if (total) {
      const workers = this.#db.query<Cost, [string]>(
        'SELECT reservedMicros,settledMicros FROM worker_calls WHERE taskId=?').all(id);
      workers.forEach(add);
      // v12 counted workers without recording their costs.
      unmeteredCalls += Math.max(0, binding.extraCalls - workers.length);
    }
    return {
      ...(usage && { usage }),
      ...(total && { totalUsage: totals(binding.totalLimit) }),
    };
  }

  #summary(id: string, planner = false, total = false) {
    const binding = this.#binding(id);
    if (!binding) return {};
    const last = this.#db.query<Reservation, [string]>(
      'SELECT model,tier,used,budget,reason,version FROM controller_calls WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(id);
    const calls = this.#calls(id);
    total = total && binding.catalog !== null;
    return { controller: { ...(binding.pin ? { pin: binding.pin } : {}), calls,
      ...(planner || total ? this.#usage(id, binding, planner, total) : {}),
      ...(binding.deadline !== null ? { deadline: binding.deadline } : {}),
      ...(binding.maxConcurrent !== null ? { maxConcurrent: binding.maxConcurrent } : {}),
      ...(binding.catalog ? { totalCalls: calls + binding.extraCalls } : {}),
      ...(last ? { last: { ...last, version: last.version ?? undefined } } : {}) } };
  }

  #evidence(task: Task, output: string, hashes?: Preparation, creating?: {
    workers?: ReadonlyMap<Step, string>; cleanup(discard: () => void): void;
  }) {
    const onCreate = creating?.cleanup;
    const team = task.implementation !== null || task.samples !== null;
    const inputs: [Step, string, string | null][] = [];
    if (hashes) {
      if (!task.implementation || !task.samples) return;
      const rows = this.#db.query<{ step: Step; workerId: string; status: string }, [string]>(
        'SELECT step, workerId, status FROM steps WHERE attemptId=? LIMIT 4').all(task.attemptId!);
      if (rows.length !== 3) return;
      for (const role of ['implementation', 'samples', 'integration'] as const) {
        const row = rows.find(item => item.step === role);
        if (row?.status !== 'succeeded' || !row.workerId ||
            (creating && creating.workers?.get(role) !== row.workerId)) return;
        inputs.push([role, row.workerId, role === 'integration' ? null : hashes[role]]);
      }
    } else if (team && task.status !== 'delivered') {
      // Legacy team deliveries retain their original verification scope.
      // A pending candidate without its input hashes must be run again.
      return;
    }
    const checks = this.#checks.get(task.fingerprint);
    const observe = checks?.delivery;
    const methods = checks?.archive?.methods;
    let captured: ReturnType<typeof snapshot> | undefined;
    let receipt: string | undefined;
    try {
      if (checks?.readEvidence) {
        const worker = inputs.find(([role]) => role === 'integration')?.[1];
        receipt = worker && checks.readEvidence(task.id, worker, output);
        if (!receipt || !/^[a-f0-9]{64}$/.test(receipt)) return;
      }
      checks?.archive?.validate();
      if (observe) {
        const source = observe(task.attemptId!);
        captured = 'generate' in source
          ? exportSnapshot(source, task.fingerprint, this.home, task.attemptId!, onCreate,
            onCreate && this.#exportQuota ? { quota: this.#exportQuota, scan: () => this.#inventory() } : undefined)
          : snapshot(source, task.fingerprint);
      }
    } catch {
      // An inaccessible export is never a text-only candidate.
      return;
    }
    if (methods && (!captured || methods.review.version !== captured.delivery.reviewVersion ||
        methods.tests.version !== captured.delivery.testsVersion)) return;
    const sources = this.#db.query<{ source: number; sourceRevision: number }, [string | null]>(
      'SELECT source, sourceRevision FROM plan_sources WHERE attemptId=? ORDER BY source, sourceRevision',
    ).values(task.attemptId);
    const digest = createHash('sha256').update(JSON.stringify([
      hashes ? 'candidate-v2' : 'candidate-v1', task.id, task.attemptId, task.goal, task.projectId, task.environmentRevision,
      task.fingerprint, task.implementation, task.samples, sources, output,
      ...(hashes ? [inputs] : []),
      ...(captured ? [captured.delivery, captured.identities] : []),
      ...(methods ? [methods] : []),
      ...(receipt ? ['staging.read', receipt] : []),
    ])).digest('hex');
    const stored = hashes ? `team-v2:${hashes.implementation}:${hashes.samples}:${digest}` : digest;
    return { digest, stored, delivery: captured?.delivery };
  }

  #candidate(task: Task) {
    if (!task.attemptId || !validOutput(task.output)) return;
    const row = this.#db.query<{ digest: string; binding: string | null }, [string, string]>(
      'SELECT digest, binding FROM candidates WHERE taskId=? AND attemptId=?').get(task.id, task.attemptId);
    if (!row || typeof row.digest !== 'string') return;
    const parts = teamDigest.exec(row.digest);
    const hashes = parts ? { implementation: parts[1]!, samples: parts[2]! } : undefined;
    const evidence = this.#evidence(task, task.output, hashes);
    if (!evidence || row.digest !== evidence.stored) return;
    let binding = row.binding;
    if (binding !== null) {
      if (typeof binding !== 'string') return;
      if (hashes) {
        const prefix = evidence.digest + ':';
        if (!binding.startsWith(prefix)) return;
        binding = binding.slice(prefix.length);
      }
      if (!/^[a-f0-9]{64}$/.test(binding)) return;
    }
    return { digest: evidence.digest, binding, delivery: evidence.delivery };
  }

  #deliveryIntact(task: Task, report = this.#report(task.id)) {
    const candidate = this.#candidate(task);
    const archive = this.#checks.get(task.fingerprint)?.archive;
    return !!candidate?.binding && (!archive || !!candidate.delivery && archive.intact({
      attempt: task.attemptId!, candidate: candidate.digest, binding: candidate.binding,
    }, candidate.delivery)) && report?.binding === candidate.binding &&
      report.attemptId === task.attemptId && report.review === 1 && report.tests === 1 &&
      report.ticket === null && report.expiresAt === null;
  }

  // Local diagnostics for the current completed check only. Never recover
  // authority from history, a pending ticket or the boolean report alone.
  deliveryReport(id: string) {
    return this.#db.transaction(() => {
      this.checkContinuity();
      const task = this.task(id);
      return task && this.#fileReport(task);
    }).immediate();
  }

  #fileReport(task: Task, report = this.#report(task.id)) {
    if (!task?.attemptId || (task.status !== 'delivered' &&
        !(task.status === 'waiting' && task.reason === 'verification_failed'))) return;
    const archive = this.#checks.get(task.fingerprint)?.archive;
    if (!archive || !report || report.attemptId !== task.attemptId || report.ticket !== null ||
        report.expiresAt !== null || report.review === null || report.tests === null) return;
    const candidate = this.#candidate(task);
    if (!candidate?.delivery || !candidate.binding || candidate.binding !== report.binding) return;
    const context = { attempt: task.attemptId, candidate: candidate.digest, binding: candidate.binding };
    const review = archive.report(context, 'review', candidate.delivery, report.review);
    const tests = archive.report(context, 'tests', candidate.delivery, report.tests);
    const status = task.status === 'delivered' && review.status === 'passed' && tests.status === 'passed'
      ? 'passed' : review.status === 'failed' || tests.status === 'failed' ? 'failed' : 'unverified';
    return { scope: 'file-check-v1', taskRevision: task.taskRevision, attemptId: task.attemptId,
      status, review, tests } as const;
  }

  #rejectEvidence(id: string) {
    this.#db.run('DELETE FROM reports WHERE taskId=?', [id]);
    this.#db.run("UPDATE tasks SET status='waiting', reason='verification_failed', output=NULL WHERE id=?", [id]);
    this.#record('task.waiting', id);
  }

  #report(id: string) {
    return this.#db.query<{
      attemptId: string; binding: string | null; ticket: string | null; expiresAt: number | null; review: number | null; tests: number | null;
    }, [string]>('SELECT * FROM reports WHERE taskId=?').get(id);
  }

  linked(conversationId: string) {
    return this.#db.query<{ taskId: string }, [string]>('SELECT taskId FROM links WHERE conversationId=?').all(conversationId);
  }

  // 关联按 UUID 翻页。收到创建或关联事件后从第一页刷新，避免漏掉排序靠前的新关联。
  #owner(id: string) {
    return this.#db.query<{device:string}, [string]>('SELECT device FROM takeovers WHERE task=?').get(id)?.device;
  }

  read(query: SuperQuery, device?: string, live: string[] = []): SuperView | undefined {
    const { id, limit } = query;
    const db = this.#db;
    if (query.type === 'history') {
      return db.transaction(() => {
        if (this.settings().revision !== query.expectedRevision) return;
        return readHistory(db, query, this.watermark(), q => this.read(q, device));
      })();
    }
    if (query.type === 'matterPlanner') return { type: 'matterPlanner', id };
    if (query.type === 'activity') {
      const changes = db.query<SuperChange,[string,number,number]>(
        "SELECT cursor,kind,objectId,at FROM events WHERE objectId=? AND cursor>? AND kind LIKE 'task.%' ORDER BY cursor LIMIT ?"
      ).all(id,query.after,limit);
      // The task center can point into a topic outside the current sidebar page.
      const topic = query.after === 0 && db.query<{id:string; title:string; cursor:number},[string]>(`
        SELECT c.id,c.title,e.cursor FROM links l JOIN conversations c ON c.id=l.conversationId
        JOIN events e ON e.objectId=c.id AND e.kind='conversation.create'
        WHERE l.taskId=? AND NOT EXISTS (SELECT 1 FROM events a WHERE a.objectId=c.id AND a.kind='conversation.archive')
        ORDER BY e.cursor DESC LIMIT 1`).get(id);
      return { type:'activity', id, changes, ...(topic && {topic}) };
    }
    if (query.type === 'taskPage') {
      if (id !== this.watermark().epoch) return;
      // Filter before paging. Links and retries never create a second entry.
      // Return IDs only, so every detail still goes through delivery validation.
      if (query.filter === 'all') {
        const total = db.query<{n:number},[]>("SELECT COUNT(*) n FROM tasks").get()!.n;
        const rows = db.query<{id:string},[number,number]>(
          "SELECT objectId id FROM events WHERE kind='task.create' ORDER BY cursor DESC LIMIT ? OFFSET ?"
        ).all(limit,query.offset);
        return {type:'taskPage',id,total,taskIds:rows.map(row=>row.id)};
      }
      const pending = query.filter === 'pending';
      const match = pending ? `(t.status='waiting' AND coalesce(t.reason,'') NOT IN ('answered','revised'))
        OR t.status='verifying' OR t.id IN (SELECT value FROM json_each(?))
        OR EXISTS (SELECT 1 FROM reports WHERE taskId=t.id AND ticket IS NOT NULL AND expiresAt IS NOT NULL)`
        : 't.status=?';
      const value = pending ? JSON.stringify(live) : query.filter;
      const from = `FROM tasks t WHERE ${match}`;
      const total = db.query<{ n: number }, [string]>(`SELECT count(*) n ${from}`).get(value)!.n;
      const rows = db.query<{ id: string }, [string, number, number]>(
        `SELECT t.id ${from} ORDER BY (SELECT cursor FROM events WHERE objectId=t.id AND kind='task.create') DESC
         LIMIT ? OFFSET ?`
      ).all(value, limit, query.offset);
      return { type: 'taskPage', id, total, taskIds: rows.map(row => row.id) };
    }
    if (query.type === 'task') {
      const task = this.task(id);
      if (!task) return;
      const report = this.#report(id);
      // A live reader must not certify a damaged result until the next restart.
      const requested = query.fileReport === task.taskRevision;
      const signed = requested && this.#checks.get(task.fingerprint)?.archive;
      const files = signed ? this.#fileReport(task, report) : undefined;
      if (task.status === 'delivered' && (signed ? files?.status !== 'passed' : !this.#deliveryIntact(task, report))) return;
      const previous = db.query<{ revision: number; review: number | null; tests: number | null }, [string]>(
        'SELECT revision, review, tests FROM task_history WHERE taskId=? AND review IS NOT NULL ORDER BY revision DESC LIMIT 1',
      ).get(id);
      const { goal, projectId, environmentRevision, status, reason } = task;
      const rows = db.query<{ conversationId: string }, [string, string, number]>(
        'SELECT conversationId FROM links WHERE taskId=? AND conversationId>? ORDER BY conversationId LIMIT ?',
      ).all(id, query.afterId ?? '', limit);
      return {
        type: 'task', id, goal, projectId, environmentRevision, status, reason,
        taskRevision: task.taskRevision,
        ...(requested && { fileReport: files ? {
          scope: files.scope, review: pairedRole(files.review), tests: pairedRole(files.tests),
        } : null }),
        ...this.#summary(id, query.plannerUsage, query.totalUsage),
        ...(query.ownership && { ownership: this.#running.has(task.id) ? 'draining' as const :
          !this.#owner(task.id) ? 'free' as const : this.#owner(task.id) === device ? 'mine' as const : 'other' as const }),
        checksAvailable: this.#checks.has(task.fingerprint),
        ...(task.implementation ? { steps: db.query<{
          step: Step; status: 'running' | 'succeeded' | 'failed' | 'interrupted';
        }, [string | null]>('SELECT step, status FROM steps WHERE attemptId=? ORDER BY rowid').all(task.attemptId) } : {}),
        ...(previous ? { previous: {
          revision: previous.revision, review: !!previous.review, tests: !!previous.tests,
        } } : {}),
        ...(report?.ticket && report.expiresAt ? { approval: { ticket: report.ticket, expiresAt: report.expiresAt } } : {}),
        evidence: {
          candidate: task.output !== null, independent: status === 'delivered',
          ...(report && report.review !== null ? { review: !!report.review, tests: !!report.tests } : {}),
        },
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
    const messages = db.query<{
      cursor: number; at: number; text: string; projectId: string | null; environmentRevision: number | null;
      sourceRevision: number | null; withdrawn: number | null;
      taskId: string | null; replyType: Reply['type'] | null; invalid: number | null;
    }, [string, number, ...Array<string | number>]>(
      `SELECT cursor, at, text, projectId, environmentRevision, sourceRevision, withdrawn, taskId, replyType, invalid
       FROM messages JOIN events USING(cursor) LEFT JOIN message_context USING(cursor)
       LEFT JOIN planner_replies USING(cursor) WHERE conversationId=? AND cursor>?
       ${query.replyTo ? 'AND taskId=?' : ''} ORDER BY cursor LIMIT ?`,
    ).all(id, query.after, ...(query.replyTo ? [query.replyTo] : []), limit);
    return { type: 'messages', id, messages: messages.map(
      ({ projectId, environmentRevision, sourceRevision, withdrawn, taskId, replyType, invalid, ...row }) => {
        if (taskId && replyType) return { ...row, text: invalid ? '回复已失效' : row.text,
          reply: { taskId, type: replyType, invalid: !!invalid } };
        return projectId ? { ...row, context: { projectId, environmentRevision: environmentRevision!,
          sourceRevision: sourceRevision!, withdrawn: !!withdrawn } } : row;
      }) };
  }

  async #verify(task: Task, digest: string, seal: string, checks: Checks, charges: CheckCharges,
    validate: () => Task['reason'], delivery?: Delivery) {
    const { id } = task;
    const controller = new AbortController();
    this.#running.set(id, controller);
    const binding = this.#binding(id);
    if (binding) this.#slots.hold(id, task.fingerprint, 2);
    let blocked: Task['reason'] = null;
    try {
      const { review, tests } = await verify(checks, {
        ...(checks.archive ? { context: Object.freeze({ attempt: task.attemptId!, candidate: digest, binding: seal }) } : {}),
        delivery, goal: task.goal, output: task.output!, attemptId: task.attemptId!, signal: controller.signal,
      }, { review: binding ? charges.review.budget : undefined, tests: binding ? charges.tests.budget : undefined },
      () => !validate(), role => {
        if (!binding) return true;
        return this.#db.transaction(() => {
          const current = this.task(id);
          if (current?.status !== 'checking' || current.attemptId !== task.attemptId || !this.settings().enabled) return false;
          const failure = this.#guard(task);
          if (failure || !this.#settle(task, charges[role], checks.maxMicros?.[role])) {
            blocked = failure ?? 'budget_exhausted';
            return false;
          }
          if (charges[role].maximum !== undefined) this.#record('task.step', id);
          return true;
        }).immediate();
      });
      if (controller.signal.aborted) return;
      const failure = validate() ?? this.#guard(task) ?? blocked;
      this.#db.transaction(() => {
        const current = this.task(id);
        if (current?.status !== 'checking' || current.attemptId !== task.attemptId || !this.settings().enabled) return;
        if (failure === 'deadline_exceeded') {
          this.#expire(id);
          return;
        }
        const intact = !checks.archive || !!delivery && checks.archive.intact({
          attempt: task.attemptId!, candidate: digest, binding: seal,
        }, delivery);
        const reason = failure ?? (review && tests && intact ? null : 'verification_failed');
        const candidate = this.#candidate(current);
        if (candidate?.digest !== digest || candidate.binding !== seal || (!failure && this.#db.run(
          `UPDATE reports SET review=?, tests=? WHERE taskId=? AND attemptId=? AND binding=?
           AND ticket IS NULL AND expiresAt IS NULL AND review IS NULL AND tests IS NULL`,
          [Number(review), Number(tests), id, task.attemptId, seal]).changes !== 1)) {
          this.#rejectEvidence(id);
          return;
        }
        this.#db.run('UPDATE tasks SET status=?, reason=? WHERE id=?', [reason ? 'waiting' : 'delivered', reason, id]);
        this.#record(reason ? 'task.waiting' : 'task.delivered', id);
      }).immediate();
    } finally {
      this.#slots.release(id);
      this.#running.delete(id);
    }
  }

  async execute(id: string, executors: ReadonlyMap<string, IsolatedExecutor>, resolve: ResolveProject, orchestrate?: true | import('@trine/core').PlannerOrder, inputs?: import('@trine/core').SuperInputs): Promise<boolean> {
    if (this.#closed || !this.settings().enabled) return false;
    const task = this.task(id);
    if (task?.status !== 'queued') return false;
    const binding = this.#binding(id);
    const replyOnly = !!binding && this.policies.get(task.fingerprint)?.replyOnly === true;
    const { executor, team, validate, handoff, allowGoals } = replyOnly
      ? { executor: undefined, team: undefined, handoff: undefined, allowGoals: undefined, validate: () => checkEnvironment(task, resolve) }
      : bindWorkers(task, executors, resolve, this.admissions);
    const reason = validate() ?? this.#guard(task, { slots: 1 });
    const claim = this.#claim(id, reason);
    if (!claim || (!replyOnly && !executor)) return false;
    const controller = new AbortController();
    this.#running.set(id, controller);
    let output: string | undefined;
    let proof: TeamProof | undefined;
    let pendingSegment: string | undefined;
    let blockedWorker: Task['reason'] = null;
    const active = { ...task, attemptId: claim.attemptId };
    const guardWorker = (group: CallCharge[], slots = group.length) => {
      const current = this.task(id);
      if (current?.status !== 'running' || current.attemptId !== claim.attemptId || controller.signal.aborted)
        throw Error('Stale attempt');
      blockedWorker ??= validate() ?? this.#guard(active, { group, slots });
      if (blockedWorker) throw Error('Dispatch blocked');
      if (binding && slots) this.#slots.hold(id, task.fingerprint, slots);
    };
    const settle = (call: CallCharge, worker: IsolatedExecutor) => {
      guardWorker([]);
      if (binding && !this.#settle(active, call, worker.maxMicros)) {
        blockedWorker = 'budget_exhausted';
        throw Error('Invalid worker settlement');
      }
    };
    try {
      try {
        if (binding) {
          this.#slots.hold(id, task.fingerprint, 1);
          const policy = () => {
            const current = this.policies.get(task.fingerprint);
            return current && this.modelPolicy ? this.modelPolicy.resolve(id,current,claim.goal,!!binding.pin) : current;
          };
          const scope = { topic: binding.topic, project: task.projectId, revision: task.environmentRevision,
            fingerprint: task.fingerprint };
          const memory = policy()?.memory === true;
          const retrieval = policy()?.retrieval === true;
          const recall = policy()?.recall;
          const summarize = policy()?.summarize;
          const anchor = summarize?.({ ...scope }, claim.goal);
          const sources = recall?.({ ...scope }, claim.goal) ?? [];
          const { constraints, recent, related, required, missing, version } =
            this.context.read(scope, memory, sources, retrieval ? claim.goal : undefined);
          const segment = anchor && this.context.segment(scope, anchor);
          if (missing || (anchor && !segment)) return this.#finish(id, claim.attemptId, 'reference_changed');
          if (segment && !segment.cached) {
            if (this.#summarizing.has(segment.key)) return this.#finish(id, claim.attemptId, 'concurrency_limit');
            this.#summarizing.add(segment.key);
            pendingSegment = segment.key;
          }
          const valid = () => !controller.signal.aborted && !validate() && !this.#guard(task) &&
            policy()?.summarize === summarize && this.context.version(scope) === version &&
            (!retrieval || policy()?.retrieval === true) &&
            (!memory || policy()?.memory === true) && policy()?.recall === recall;
          const remainingMicros = () => {
            const planner = this.#remaining(id, binding.plannerLimit, policy()?.maxPlannerMicros);
            const total = this.#remaining(id, binding.totalLimit, policy()?.maxTotalMicros, binding.extraCalls);
            return total === undefined ? planner : Math.min(total, planner ?? Infinity);
          };
          const decision = await decide({
            execution: { taskId: id, attemptId: claim.attemptId, ...(orchestrate && { orchestrate }), ...(inputs && { inputs }) },
            remainingMicros,
            policy, pin: binding.pin ?? undefined, signal: controller.signal, valid, recent: policy()?.omitHistory ? [] : recent, related, segment,
            request: { goal: claim.goal, constraints, references: required.length ? required : undefined,
              steps: team ? ['implementation', 'samples', 'integration'] : ['implementation'] },
            reserve: (row, max, consumed, charge) => this.#db.transaction(() => {
              if (this.#guard(task, { planning: true }) || this.#calls(id) >= max || this.task(id)?.attemptId !== claim.attemptId || !valid()) return false;
              const left = remainingMicros();
              if (left !== undefined && (!charge || charge.reservedMicros > left)) return false;
              for (const entry of consumed) {
                if (!/^message-[1-9]\d*$/.test(entry.id)) continue;
                const recorded = this.#db.run(`INSERT OR REPLACE INTO plan_sources
                  SELECT cursor,sourceRevision,? FROM message_context JOIN messages USING(cursor)
                  WHERE cursor=? AND conversationId=? AND projectId=? AND environmentRevision=? AND fingerprint=?
                    AND withdrawn=0 AND sourceRevision=COALESCE(?,sourceRevision)`,
                  [claim.attemptId, Number(entry.id.slice(8)), scope.topic, scope.project, scope.revision,
                    scope.fingerprint, entry.sourceRevision ?? null]);
                if (!recorded.changes) throw Error('Reference no longer matches its source');
              }
              const call = this.#db.run(`INSERT INTO controller_calls
                (taskId,attemptId,model,tier,used,budget,reason,version,inputTokens,reservedMicros)
                VALUES (?,?,?,?,?,?,?,?,?,?)`,
                [id, claim.attemptId, row.model, row.tier, row.used, row.budget, row.reason, row.version,
                  charge?.inputTokens ?? null, charge?.reservedMicros ?? null]);
              this.#record('task.step', id);
              this.modelPolicy?.record(row.tier,row.reason,row.used,row.budget);
              if (!charge) return true;
              return (output: number, cost: number) => this.#db.transaction(() => {
                const settled = this.#db.run(`UPDATE controller_calls SET outputTokens=?,settledMicros=?
                  WHERE rowid=? AND taskId=? AND attemptId=? AND settledMicros IS NULL AND reservedMicros>=?`,
                  [output, cost, call.lastInsertRowid, id, claim.attemptId, cost]);
                if (!settled.changes) throw Error('Invalid planner settlement');
                this.#record('task.step', id);
              }).immediate();
            }).immediate(),
          });
          if (controller.signal.aborted) return false;
          const failure = this.#guard(task);
          if (failure || !valid()) return this.#finish(id, claim.attemptId, validate() ?? failure ?? 'model_unavailable');
          if (typeof decision === 'string') return this.#finish(id, claim.attemptId, decision);
          if (decision) return this.#db.transaction(() => {
            const reason = decision.type === 'answer' ? 'answered' : 'needs_clarification';
            if (!this.#finish(id, claim.attemptId, reason)) return false;
            const cursor = this.#record('message.append', binding.topic);
            this.#db.run('INSERT INTO messages VALUES (?,?,?)', [cursor, binding.topic, decision.text]);
            this.#db.run('INSERT INTO planner_replies(cursor,taskId,attemptId,replyType) VALUES (?,?,?,?)',
              [cursor, id, claim.attemptId, decision.type]);
            return true;
          }).immediate();
        }
        // A reply-only controller can never hand off a proposal to a worker.
        if (replyOnly || !executor) return this.#finish(id, claim.attemptId, 'needs_clarification');
        if (team) {
          // Reserve both preparation calls before either worker can run.
          const charges = {
            implementation: new CallCharge('implementation', team.implementation.maxMicros),
            samples: new CallCharge('samples', team.samples.maxMicros),
            integration: new CallCharge('integration', team.integration.maxMicros),
          };
          const workers = new Map<Step, string>();
          const completed = this.#db.query<{ workerId: string }, [string, Step]>(
            "SELECT workerId FROM steps WHERE attemptId=? AND step=? AND status='succeeded'");
          const checkScope = () => {
            const current = this.task(id);
            if (current?.attemptId !== claim.attemptId || task.goal !== claim.goal || current.goal !== claim.goal || current.projectId !== task.projectId ||
                current.environmentRevision !== task.environmentRevision || current.fingerprint !== task.fingerprint ||
                current.implementation !== task.implementation || current.samples !== task.samples)
              throw Error('Changed handoff scope');
          };
          for (const role of ['implementation', 'samples'] as const) workers.set(role, randomUUID());
          checkScope();
          guardWorker([]);
          const inputs = new Map<Step, string>();
          const cached = new Map<Step, string>();
          const generation = (['implementation', 'samples', 'integration'] as const)
            .map(role => this.admissions.bind(team[role])!.id).join('/');
          for (const role of ['implementation', 'samples'] as const) {
            const project = this.admissions.bind(team[role])!.pureInput;
            if (!project) continue;
            const input = project(claim.goal);
            if (!validOutput(input) || /[\ud800-\udfff]/u.test(input)) throw Error('Invalid preparation input');
            inputs.set(role, input);
            const prior = this.#prepared.get(id + '/' + role);
            if (prior?.generation === generation && prior.input === input) cached.set(role, prior.output);
          }
          if (!allowGoals?.(claim.attemptId, workers, inputs)) {
            blockedWorker = 'executor_unavailable';
            throw Error('Goal dispatch denied');
          }
          this.#db.transaction(() => {
            checkScope();
            guardWorker((['implementation', 'samples'] as const).filter(role => !cached.has(role)).map(role => charges[role]));
          }).immediate();
          const checkPreparation = () => {
            checkScope();
            for (const role of ['implementation', 'samples'] as const) {
              const worker = workers.get(role);
              if (!worker || completed.get(claim.attemptId, role)?.workerId !== worker)
                throw Error('Missing preparation result');
            }
          };
          const begin = (step: Step, artifacts?: Artifacts) => this.#db.transaction(() => {
            const call = charges[step];
            if (step === 'integration') {
              guardWorker([]);
              checkPreparation();
              const hashes = artifacts && handoff?.(claim.attemptId, workers, artifacts);
              if (!hashes) {
                blockedWorker = 'executor_unavailable';
                throw Error('Handoff denied');
              }
              proof = { hashes, workers };
              // Recheck all grants after the local decision, before reserving integration.
              guardWorker([call]);
            } else {
              checkScope();
              guardWorker([], 2 - cached.size);
            }
            if (binding && call.maximum !== team[step].maxMicros) {
              blockedWorker = 'budget_exhausted';
              throw Error('Worker ceiling changed');
            }
            const workerId = workers.get(step) ?? randomUUID();
            if (this.#db.run("INSERT INTO steps VALUES (?,?,?,'running')", [claim.attemptId, step, workerId]).changes !== 1)
              throw Error('Step not recorded');
            workers.set(step, workerId);
            this.#record('task.step', id);
            return { attemptId: workerId, input: inputs.get(step), cached: cached.get(step), ...(binding && call.budget ? { budget: call.budget } : {}) };
          }).immediate();
          const finish = (step: Step, success: boolean, result?: string) => {
            this.#db.transaction(() => {
              if (success && step === 'integration') checkPreparation();
              if (success && !cached.has(step)) settle(charges[step], team[step]);
              else if (success) guardWorker([]);
              const changed = this.#db.run("UPDATE steps SET status=? WHERE attemptId=? AND step=? AND workerId=? AND status='running'",
                [success ? 'succeeded' : 'failed', claim.attemptId, step, workers.get(step)!]);
              if (success && changed.changes !== 1) throw Error('Step not completed');
              if (changed.changes) this.#record('task.step', id);
            }).immediate();
            const input = inputs.get(step);
            if (success && input && result && !cached.has(step)) {
              this.#prepared.set(id + '/' + step, { generation, input, output: result });
              if (this.#prepared.size > 128) this.#prepared.delete(this.#prepared.keys().next().value!);
            }
          };
          // One fixed development plan per parent attempt. A retry or revision
          // creates a new attempt even when the goal text remains unchanged.
          const plan = createHash('sha256').update(JSON.stringify(['development-v1', claim.attemptId,
            claim.goal, task.implementation, task.samples, task.fingerprint])).digest('hex');
          this.#teamProbes.set(id, (role, workerId) => {
            if (controller.signal.aborted || workers.get(role) !== workerId) return;
            if (role === 'integration') checkPreparation();
            else checkScope();
            guardWorker([]);
            if (!this.#db.query(`SELECT 1 FROM steps WHERE attemptId=? AND step=? AND workerId=?
              AND status='running'`).get(claim.attemptId, role, workerId)) return;
            return { taskId: id, attemptId: claim.attemptId, workerId, role, projectId: task.projectId,
              environmentRevision: task.environmentRevision, environment: role === 'integration' ? task.fingerprint : task[role]!, plan };
          });
          output = await develop(team, claim.goal, controller.signal, begin, finish);
        } else {
          const call = new CallCharge('execution', executor.maxMicros);
          this.#db.transaction(() => {
            guardWorker([call]);
            if (binding) this.#record('task.step', id);
          }).immediate();
          const result = await executor.run({ ...claim, signal: controller.signal,
            ...(binding && call.budget ? { budget: call.budget } : {}) });
          if (!controller.signal.aborted && validOutput(result)) {
            this.#db.transaction(() => settle(call, executor)).immediate();
            output = result;
          }
        }
      } catch (error) {
        if (error instanceof ReadBlocked) blockedWorker = error.reason;
        // 原生错误可能包含敏感信息，只保留失败类别。
      }
      if (controller.signal.aborted) return false;
      const failure = validate() ?? blockedWorker ?? this.#guard(task);
      return this.#finish(id, claim.attemptId, failure, output, proof);
    } finally {
      this.#teamProbes.delete(id);
      if (pendingSegment) this.#summarizing.delete(pendingSegment);
      this.#slots.release(id);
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
      const cursor = this.#record('task.running', id);
      this.#continuity?.advance(['claim', id, attemptId, cursor]);
      return { attemptId, goal: task.goal };
    }).immediate();
  }

  #finish(id: string, attemptId: string, failure: Task['reason'], output?: string, proof?: TeamProof) {
    let discard: (() => void) | undefined;
    try {
      const saved = this.#db.transaction(() => {
        const task = this.task(id);
        if (task?.status !== 'running' || task.attemptId !== attemptId || !this.settings().enabled) return false;
        this.checkContinuity();
        const evidence = !failure && validOutput(output) ? this.#evidence(task, output, proof?.hashes, {
          workers: proof?.workers, cleanup: fn => { discard = fn; },
        }) : undefined;
        const reason = failure ?? (!evidence ? 'execution_failed' : null);
        // 引擎结束不代表验收通过。无独立证据时永远不能标为 delivered。
        const status = reason ? 'waiting' : 'verifying';
        if (reason) this.#db.run("UPDATE steps SET status='interrupted' WHERE attemptId=? AND status='running'", [attemptId]);
        if (evidence && this.#db.run('INSERT INTO candidates(attemptId,taskId,digest) VALUES (?,?,?)',
          [attemptId, id, evidence.stored]).changes !== 1) throw Error('Candidate not saved');
        if (this.#db.run('UPDATE tasks SET status=?, reason=?, output=? WHERE id=?',
          [status, reason, reason ? null : output!, id]).changes !== 1) throw Error('Task not saved');
        this.#record(reason ? 'task.waiting' : 'task.verifying', id);
        return { retained: !!evidence };
      }).immediate();
      if (saved && saved.retained) discard = undefined;
      return !!saved;
    } finally {
      discard?.();
    }
  }
}

function checkBinding(candidate: string, instance: string, ticket: string) {
  return createHash('sha256').update(JSON.stringify([candidate, instance, ticket])).digest('hex');
}

function catalog(policy: Policy) {
  return (policy.replyOnly ? 'reply:' : '') + JSON.stringify(policy.models.map(({ id, tier, version }) => [id, tier, version]));
}

// Snapshot all role bindings before any asynchronous work. Never fall back
// to the single executor if a required worker is absent.
function bindWorkers(task: Task, registry: ReadonlyMap<string, IsolatedExecutor>, resolve: ResolveProject, admissions: Admissions) {
  const executor = registry.get(task.fingerprint);
  const implementation = task.implementation && registry.get(task.implementation);
  const samples = task.samples && registry.get(task.samples);
  const team: Team | undefined = implementation && samples && executor
    ? { implementation, samples, integration: executor } : undefined;
  const bind = <S extends Step>(role: S, fingerprint: string, worker?: IsolatedExecutor) =>
    ({ role, fingerprint, worker, grant: admissions.bind(worker) });
  const integration = bind('integration', task.fingerprint, executor);
  const preparation = team ? [bind('implementation', task.implementation!, team.implementation),
    bind('samples', task.samples!, team.samples)] : [];
  const roles = [integration, ...preparation];
  const generation = roles.map(role => role.grant?.id).join('/');
  const validUntil = Math.min(...roles.map(role => role.grant?.expiresAt ?? 0));

  function inspect(): Task['reason'] {
    const failure = checkEnvironment(task, resolve);
    if (failure) return failure;
    if ((task.implementation || task.samples) && !team) return 'executor_unavailable';
    let problem: Task['reason'] = null;
    for (const { fingerprint, worker, grant } of roles) {
      if (!worker || !grant || registry.get(fingerprint) !== worker) {
        problem ??= 'executor_unavailable';
        continue;
      }
      const failed = inspectWorker(task, fingerprint, worker);
      if (failed) {
        // An inspection may itself renew the grant. Only invalidate the captured one.
        if (admissions.bind(worker) === grant) admissions.revoke(worker);
        problem ??= failed;
      }
    }
    // A shared root may have changed for multiple roles. Probe every grant
    // so that restoring the root cannot revive any observed stale admission.
    let available = true;
    for (const { role, fingerprint, worker, grant } of roles) {
      if (!grant?.valid(task.projectId, task.environmentRevision, role, fingerprint) ||
          registry.get(fingerprint) !== worker) available = false;
    }
    for (const { grant } of preparation) {
      if (grant?.boundary !== integration.grant?.boundary && (!grant?.allowHandoff || !grant.allowGoal)) available = false;
    }
    return problem ?? (available ? null : 'executor_unavailable');
  }
  // Once a boundary fails, restoring the catalog cannot revive this attempt.
  let failure: Task['reason'] = null;
  const validate = () => failure ??= inspect();
  function allowGoals(attemptId: string, workers: ReadonlyMap<Step, string>, inputs: ReadonlyMap<Step, string>): boolean {
    if (!integration.grant || /[\ud800-\udfff]/u.test(task.goal)) return false;
    for (const { role, fingerprint, grant } of preparation) {
      if (!grant) return false;
      if (!grant.allowGoal) {
        if (grant.boundary !== integration.grant.boundary) return false;
        continue;
      }
      try {
        const input = inputs.get(role) ?? task.goal;
        const goalSha256 = createHash('sha256').update(input).digest('hex');
        if (grant.allowGoal(Object.freeze({
          taskId: task.id, attemptId, workerId: workers.get(role)!, role,
          projectId: task.projectId, environmentRevision: task.environmentRevision,
          source: task.fingerprint, destination: fingerprint, goalSha256, bytes: Buffer.byteLength(input),
        })) !== true) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  function handoff(attemptId: string, workers: ReadonlyMap<Step, string>, artifacts: Artifacts): Preparation | undefined {
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    // Hash exactly the UTF-8 bytes approved for transfer, never replacement characters.
    if (/[\ud800-\udfff]/u.test(artifacts.implementation) || /[\ud800-\udfff]/u.test(artifacts.samples)) return;
    const hashes = { implementation: digest(artifacts.implementation), samples: digest(artifacts.samples) };
    for (const { role, fingerprint, grant } of preparation) {
      if (!grant || !integration.grant) return;
      const value = artifacts[role];
      if (!grant.allowHandoff) {
        if (grant.boundary !== integration.grant.boundary) return;
        continue;
      }
      if (/[\ud800-\udfff]/u.test(task.goal)) return;
      try {
        if (grant.allowHandoff(Object.freeze({
          taskId: task.id, attemptId, workerId: workers.get(role)!, role,
          projectId: task.projectId, environmentRevision: task.environmentRevision,
          source: fingerprint, destination: task.fingerprint, goalSha256: digest(task.goal),
          sha256: hashes[role], bytes: Buffer.byteLength(value),
        })) !== true) return;
      } catch {
        return;
      }
    }
    return hashes;
  }
  return { executor, team, validate, generation, validUntil, handoff, allowGoals };
}

function matches(task: Task, env: Environment) {
  return env.projectId === task.projectId && env.revision === task.environmentRevision && env.fingerprint === task.fingerprint;
}

// 无法识别环境时阻止派发或丢弃返回值，不把原生异常传给设备。
function checkEnvironment(task: Task, resolve: ResolveProject): Task['reason'] {
  try {
    const project = resolve(task.projectId);
    if (!project || !matches(task, project) || (project.preparation?.implementation ?? null) !== task.implementation ||
        (project.preparation?.samples ?? null) !== task.samples) return 'environment_changed';
    return null;
  } catch {
    return 'environment_changed';
  }
}

function inspectWorker(task: Task, fingerprint: string, executor: IsolatedExecutor): Task['reason'] {
  try {
    const env = executor.inspect();
    return env && env.projectId === task.projectId && env.revision === task.environmentRevision &&
      env.fingerprint === fingerprint ? null : 'environment_changed';
  } catch {
    return 'environment_changed';
  }
}
