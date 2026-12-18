import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { LongTaskSchema, LongTaskSpecSchema, type LongTask, type LongTaskCommand, type LongTaskSummary } from '@trine/core';

const stored = z.strictObject({
  task: LongTaskSchema,
  // A pairing fingerprint, never an account credential. Local commands use a separate principal.
  owner: z.string(),
  directory: z.string(),
  initial: z.string(),
  baseCommit: z.string().optional(),
  objective: z.string(),
  goalCreatedAt: z.number().int().nonnegative().optional(),
  appliedEffort: z.string().min(1).max(64).optional(),
  returnMode: LongTaskSpecSchema.shape.engineMode.optional(),
  pendingObjective: z.string().optional(),
  // Only while editing, linking or applying a repair. Removed before release.
  // The proposed budget must not authorize a change to the previous goal.
  pendingWrite: z.object({ priorBudget: z.number().int().nonnegative().nullable(), submitted: z.boolean() }).optional(),
  pendingStop: z.enum(['pause', 'clear']).optional(),
  waitingSince: z.number().optional(),
  lastTurn: z.string().optional(),
  lastEnded: z.string().optional(),
  recentProgress: z.array(z.string()).max(12).optional(),
  failureKind: z.enum(['quota', 'network', 'process', 'verification']).optional(),
  quota: z.boolean().optional(),
  pausedByRetry: z.number().optional(),
  tokenOffset: z.number().int().nonnegative(),
  secondsOffset: z.number().int().nonnegative(),
  notice: z.enum(['passed', 'review', 'blocked']).optional(),
  // Partial socket write. Pairing fingerprints change on a new pairing.
  notified: z.array(z.string()).optional(),
});
export type TaskRow = z.infer<typeof stored>;

export function summary(task: LongTask): LongTaskSummary {
  const { cwd, spec, report, history, verifications, ...result } = task;
  return result;
}

/** Keep the policy, native write intent, latest checkpoint and notification together.
 * One writer per agent home (the existing instance lock). No network or model calls inside transactions. */
export class TaskStore {
  readonly #db: Database;
  #wal = false;
  constructor(private path: string, machine: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
        throw new Error('长任务存储权限异常');
    } finally { closeSync(fd); }
    const db = this.#db = new Database(path, { strict: true });
    try {
      db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
      const checkIdentity = () => {
        const binding = db.query<{ machine: string; version: number }, []>('SELECT * FROM identity WHERE singleton=1').get();
        if (binding?.machine !== machine || binding.version !== 1) throw new Error('长任务存储版本或机器不匹配');
      };
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='identity'").get()) {
        checkIdentity();
        // An old snapshot can delay the exclusive lock needed to switch
        // journal modes. Load existing owners now and retry before writing.
        if (db.query("SELECT 1 FROM pragma_index_list('tasks') WHERE name='task_writer' AND [unique]=1 AND partial=1").get()) {
          try { this.#enableWal(); }
          catch (error) { if ((error as { code?: string })?.code !== 'SQLITE_BUSY') throw error; }
          return;
        }
      }
      this.#enableWal();
      db.transaction(() => {
        db.run('CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), machine TEXT, version INTEGER)');
        db.run('INSERT OR IGNORE INTO identity VALUES (1, ?, 1)', [machine]);
        checkIdentity();
        db.run(`CREATE TABLE IF NOT EXISTS tasks (
          ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, session TEXT NOT NULL, topic TEXT,
          held INTEGER NOT NULL, pending INTEGER NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL)`);
        db.run('CREATE UNIQUE INDEX IF NOT EXISTS task_writer ON tasks(session) WHERE held=1');
      }).immediate();
    } catch (error) { db.close(); throw error; }
  }

  #enableWal() {
    if (this.#wal) return;
    const mode = this.#db.query<{ journal_mode: string }, []>('PRAGMA journal_mode=WAL').get();
    if (mode?.journal_mode !== 'wal') throw new Error('未能启用长任务存储 WAL 模式');
    this.#wal = true;
  }

  // Only on ledger failure. This empty, private stop marker survives an
  // unavailable database and a simultaneous App Server disconnect. A marker
  // may require extra review, but can never grant permission to resume.
  #marker(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('长任务 ID 无效');
    return this.path + '.hold-' + id;
  }

  needsReview(id: string) {
    return !!lstatSync(this.#marker(id), { throwIfNoEntry: false });
  }

  recordFault(id: string) {
    try {
      const fd = openSync(this.#marker(id), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
      const dir = openSync(dirname(this.path), constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch {
      // A full or read-only volume can also prevent the marker. The caller
      // still fences the native goal and prevents a normal restart drain.
    }
  }

  resolveFault(id: string) {
    try { unlinkSync(this.#marker(id)); }
    catch { /* Leaving a stale marker fails closed at next recovery. */ }
  }

  save(row: TaskRow) {
    stored.parse(row);
    this.#enableWal();
    const t = row.task;
    const saved = this.#db.run(`INSERT INTO tasks (id, session, topic, held, pending, summary, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET held=excluded.held,pending=excluded.pending,summary=excluded.summary,data=excluded.data
      WHERE tasks.session=excluded.session AND json_extract(tasks.data,'$.initial')=json_extract(excluded.data,'$.initial')`,
    // The topic column is kept for existing databases; Super Agent topics were removed.
    [t.id, t.sessionId, null, Number(t.clearedAt === undefined || !!row.pendingStop),
      Number(!!row.notice), JSON.stringify(summary(t)), JSON.stringify(row)]);
    if (saved.changes !== 1) throw new Error('任务 ID 已被占用');
  }

  get(id: string): TaskRow | undefined {
    const row = this.#db.query<{ data: string }, [string]>('SELECT data FROM tasks WHERE id=?').get(id);
    return row ? stored.parse(JSON.parse(row.data)) : undefined;
  }

  holds(session: string): boolean {
    return !!this.#db.query('SELECT 1 FROM tasks WHERE session=? AND held=1').get(session);
  }

  load(noticesOnly = false): TaskRow[] {
    // A completed task can have a substantial verification record. Leave it
    // on disk until explicitly opened, even if the Goal has not been cleared.
    return this.#db.query<{ data: string }, [number]>(`SELECT data FROM tasks WHERE pending=1 OR
      (?=0 AND held=1 AND (json_extract(summary,'$.pendingStop') IS NOT NULL OR
        json_extract(summary,'$.status') NOT IN ('passed','accepted','stopped','cancelled')))`)
      .all(Number(noticesOnly)).map(r => stored.parse(JSON.parse(r.data)));
  }

  list(command: Extract<LongTaskCommand, { action: 'list' }>) {
    const rows = this.#db.query<{ ordinal: number; summary: string }, [number, string | null, number]>(
      `SELECT ordinal, summary FROM tasks WHERE ordinal < ?1 AND (?2 IS NULL OR session=?2)
        AND (?3=0 OR held=1) ORDER BY ordinal DESC LIMIT 41`)
      .all(command.before ?? Number.MAX_SAFE_INTEGER, command.sessionId ?? null,
        Number(command.heldOnly === true));
    return {
      tasks: rows.slice(0, 40).map(row => JSON.parse(row.summary) as LongTaskSummary),
      ...(rows.length > 40 && { next: rows[39]!.ordinal }),
    };
  }

  close() { this.#db.close(); }
}
