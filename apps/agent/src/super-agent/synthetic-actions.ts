import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { scheduleAlarm, type Schedule } from './runtime.ts';

// Machine-only simulation. No native tools, shell arguments or device protocol.
const hash = z.hash('sha256');
const scopeSchema = z.strictObject({
  taskId: z.uuid(), attemptId: z.uuid(), workerId: z.uuid(),
  role: z.enum(['implementation', 'samples', 'integration']),
  projectId: z.uuid(), environmentRevision: z.int().nonnegative(),
  environment: hash, plan: hash, account: hash, action: z.literal('synthetic.commit'),
  change: hash, target: hash, resourceVersion: hash, permissions: hash,
});
export type ActionScope = Readonly<z.infer<typeof scopeSchema>>;
type Probe = () => ActionScope | undefined;
type Controller = (device: string) => string | undefined;
type Status = 'pending' | 'approved' | 'denied' | 'revoked' | 'unknown' | 'completed';
type Row = { task: string; operation: string; status: Status; issued: number; expires: number; digest: string; authority: string | null };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const operationId = (scope: ActionScope) => digest([scope.taskId, scope.action, scope.target, scope.change]);

function observe(probe: Probe) {
  try {
    const result = scopeSchema.safeParse(probe());
    if (result.success) return Object.freeze(result.data);
  } catch { /* Never forward probe details. */ }
}

function requireChange(changes: number) {
  if (changes !== 1) throw Error('Synthetic action unavailable');
}

// Dedicated single-writer fixture database. Reopening loses all live callbacks.
// The controller probe returns a binding to an authenticated device and its
// current pairing/connection generation. Only the machine can supply probes.
export class SyntheticActions {
  readonly #live = new Map<string, {
    probe: Probe; signal: AbortSignal; device?: string;
    wake?: (approved: boolean) => void; cleanup: () => void;
  }>();
  #closed = false;

  constructor(private readonly db: Database, private readonly controller: Controller,
    private readonly invoke: (scope: ActionScope) => Promise<boolean>, private readonly now = Date.now,
    private readonly schedule: Schedule = scheduleAlarm) {
    this.#write(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS synthetic_actions (
        ticket TEXT PRIMARY KEY, task TEXT NOT NULL, operation TEXT NOT NULL,
        digest TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
        status TEXT NOT NULL, authority TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS consumed_action ON synthetic_actions(operation)
        WHERE status IN ('unknown','completed');
      UPDATE synthetic_actions SET status='revoked' WHERE status IN ('pending','approved');`);
    });
  }

  #write<T>(change: () => T) {
    // A savepoint can still be rolled back after the callback starts.
    if (this.db.inTransaction) throw Error('Synthetic action requires an independent commit');
    return this.db.transaction(change).immediate();
  }

  #authority(device: string) {
    try {
      const key = this.controller(device);
      if (device && typeof key === 'string' && key.length) return digest([device, key]);
    } catch { /* Treat unavailable pairing information as revoked. */ }
  }

  #row(ticket: string) {
    return this.db.query<Row, [string]>('SELECT * FROM synthetic_actions WHERE ticket=?').get(ticket);
  }

  uncertain() {
    return this.db.query<{ task: string; ticket: string }, []>(
      "SELECT task,ticket FROM synthetic_actions WHERE status='unknown' ORDER BY rowid").all();
  }

  status(ticket: string) {
    return this.#write(() => {
      const row = this.#row(ticket);
      if (row && (row.status === 'pending' || row.status === 'approved') && !this.#current(ticket, row)) {
        this.#invalidate(ticket);
        return this.#row(ticket)?.status;
      }
      return row?.status;
    });
  }

  #release(ticket: string) {
    const live = this.#live.get(ticket);
    if (!live) return;
    this.#live.delete(ticket);
    live.wake?.(false);
    try { live.cleanup(); } catch { /* A late alarm cannot revive a removed ticket. */ }
  }

  // Alarm and abort callbacks must always release the waiting worker, even
  // when a closed or busy database prevents recording the revocation.
  #stop(ticket: string) {
    if (!this.#live.has(ticket)) return;
    try { this.revoke(ticket); }
    catch { this.#release(ticket); }
  }

  close() {
    this.#closed = true;
    for (const ticket of this.#live.keys()) this.#stop(ticket);
  }

  request(probe: Probe, worker: AbortSignal, connection?: AbortSignal) {
    if (this.#closed) return;
    const signal = connection ? AbortSignal.any([worker, connection]) : worker;
    if (signal.aborted) return;
    const scope = observe(probe);
    const issued = this.now(), expires = issued + 60000;
    if (!scope || signal.aborted || !Number.isSafeInteger(issued) || !Number.isSafeInteger(expires)) return;
    const ticket = 'action:' + randomUUID();
    // An interrupted task cannot sidestep an uncertain result by retrying
    // with fresh step IDs or an updated resource version.
    const operation = operationId(scope);
    const binding = digest([ticket, scope, issued, expires]);
    const created = this.#write(() => {
      // An abort may have released the worker while storage was unavailable.
      // Retire stranded approvals before checking this task for duplicates.
      const pending = this.db.query<Row & { ticket: string }, [string]>(
        "SELECT * FROM synthetic_actions WHERE task=? AND status IN ('pending','approved')").all(scope.taskId);
      for (const row of pending) {
        if (!this.#current(row.ticket, row)) this.#invalidate(row.ticket);
      }
      return this.db.run(`INSERT INTO synthetic_actions
        SELECT ?,?,?,?,?,?,'pending',NULL WHERE NOT EXISTS (
          SELECT 1 FROM synthetic_actions WHERE (task=? AND status='unknown')
            OR (operation=? AND status IN ('pending','approved','completed')))`,
        [ticket, scope.taskId, operation, binding, issued, expires, scope.taskId, operation]).changes;
    });
    if (created !== 1) return;
    const decision = Promise.withResolvers<boolean>();
    const stop = () => this.#stop(ticket);
    let cancel: (() => void) | undefined;
    const arm = () => {
      if (!this.#live.has(ticket)) return;
      try {
        const now = this.now();
        if (!Number.isSafeInteger(now) || now < issued || now >= expires) return stop();
        cancel = this.schedule(expires - now, arm);
      } catch { stop(); }
    };
    this.#live.set(ticket, { probe, signal, wake: decision.resolve, cleanup: () => {
      signal.removeEventListener('abort', stop);
      cancel?.();
    } });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted || this.#closed) stop();
    else arm();
    return Object.freeze({ ticket, scope, expires, decision: decision.promise });
  }

  #current(ticket: string, row: Row) {
    const live = this.#live.get(ticket);
    if (!live || (row.status !== 'pending' && (!live.device || this.#authority(live.device) !== row.authority))) return;
    const scope = observe(live.probe);
    const now = this.now();
    if (scope && row.task === scope.taskId && row.operation === operationId(scope) &&
        !live.signal.aborted && Number.isSafeInteger(now) && now >= row.issued && now < row.expires &&
        digest([ticket, scope, row.issued, row.expires]) === row.digest) return scope;
  }

  #invalidate(ticket: string) {
    const changed = this.db.run("UPDATE synthetic_actions SET status='revoked' WHERE ticket=? AND status IN ('pending','approved')", [ticket]);
    this.#release(ticket);
    return changed.changes === 1;
  }

  revoke(ticket: string) {
    return this.#write(() => this.#invalidate(ticket));
  }

  decide(ticket: string, device: string, allow: boolean) {
    const accepted = this.#write(() => {
      const row = this.#row(ticket);
      if (row?.status !== 'pending' || typeof allow !== 'boolean') return false;
      const authority = this.#authority(device);
      if (!authority) return false;
      if (!this.#current(ticket, row)) {
        this.#invalidate(ticket);
        return false;
      }
      requireChange(this.db.run(`UPDATE synthetic_actions SET status=?, authority=?
        WHERE ticket=? AND status='pending'`, [allow ? 'approved' : 'denied', authority, ticket]).changes);
      return true;
    });
    // Only wake on approval after commit. Keep the alarm and abort listener
    // until redemption, which independently checks the device and live scope.
    if (accepted) {
      const live = this.#live.get(ticket);
      if (allow && live) {
        live.device = device;
        live.wake?.(true);
        live.wake = undefined;
      } else this.#release(ticket);
    }
    return accepted;
  }

  async run(ticket: string) {
    const scope = this.#write(() => {
      const row = this.#row(ticket);
      if (row?.status !== 'approved') return;
      const current = this.#current(ticket, row);
      if (!current ||
          this.db.query("SELECT 1 FROM synthetic_actions WHERE task=? AND status='unknown'").get(current.taskId)) {
        this.#invalidate(ticket);
        return;
      }
      requireChange(this.db.run("UPDATE synthetic_actions SET status='unknown' WHERE ticket=? AND status='approved'", [ticket]).changes);
      return current;
    });
    if (!scope) return false;
    // Storage can stall past expiry. A failed final check leaves the
    // committed uncertainty intact, even if invocation never started.
    const spent = this.#row(ticket);
    const valid = spent?.status === 'unknown' && this.#current(ticket, spent);
    this.#release(ticket);
    if (!valid) return false;
    try {
      if (await this.invoke(scope) !== true) return false;
      this.#write(() => requireChange(this.db.run(
        "UPDATE synthetic_actions SET status='completed' WHERE ticket=? AND status='unknown'", [ticket]).changes));
      return true;
    } catch {
      // Lost replies and uncertain commits never authorize a second call.
      return false;
    }
  }
}
