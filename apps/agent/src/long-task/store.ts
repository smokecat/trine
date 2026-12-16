import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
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
  constructor(path: string, machine: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
        throw new Error('长任务存储权限异常');
    } finally { closeSync(fd); }
    const db = this.#db = new Database(path, { strict: true });
    try {
      db.run('PRAGMA synchronous=FULL');
      db.transaction(() => {
        db.run('CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), machine TEXT, version INTEGER)');
        db.run('INSERT OR IGNORE INTO identity VALUES (1, ?, 1)', [machine]);
        const binding = db.query('SELECT * FROM identity').get() as { machine: string; version: number };
        if (binding.machine !== machine || binding.version !== 1) throw new Error('长任务存储版本或机器不匹配');
        db.run(`CREATE TABLE IF NOT EXISTS tasks (
          ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, session TEXT NOT NULL, topic TEXT,
          held INTEGER NOT NULL, pending INTEGER NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL)`);
        db.run('CREATE UNIQUE INDEX IF NOT EXISTS task_writer ON tasks(session) WHERE held=1');
      }).immediate();
    } catch (error) { db.close(); throw error; }
  }

  save(row: TaskRow) {
    stored.parse(row);
    const t = row.task;
    const saved = this.#db.run(`INSERT INTO tasks (id, session, topic, held, pending, summary, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET held=excluded.held,pending=excluded.pending,summary=excluded.summary,data=excluded.data
      WHERE tasks.session=excluded.session AND json_extract(tasks.data,'$.initial')=json_extract(excluded.data,'$.initial')`,
    [t.id, t.sessionId, t.topicId ?? null, Number(t.clearedAt === undefined || !!row.pendingStop),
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
    const rows = this.#db.query<{ ordinal: number; summary: string }, [number, string | null, string | null, number]>(
      `SELECT ordinal, summary FROM tasks WHERE ordinal < ?1 AND (?2 IS NULL OR session=?2)
        AND (?3 IS NULL OR topic=?3) AND (?4=0 OR held=1) ORDER BY ordinal DESC LIMIT 41`)
      .all(command.before ?? Number.MAX_SAFE_INTEGER, command.sessionId ?? null, command.topicId ?? null,
        Number(command.heldOnly === true));
    return {
      tasks: rows.slice(0, 40).map(row => JSON.parse(row.summary) as LongTaskSummary),
      ...(rows.length > 40 && { next: rows[39]!.ordinal }),
    };
  }

  close() { this.#db.close(); }
}
