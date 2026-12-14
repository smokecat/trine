import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isValidSignPublicKey, verifyDetached } from '@trine/core/crypto';
import { z } from 'zod';
import { ActionLedger, type ActionStorage } from './action-ledger.ts';
import { scheduleAlarm, type Schedule } from './runtime.ts';

// Machine-only simulation. No native tools, shell arguments or device protocol.
const hash = z.hash('sha256');
const scopeSchema = z.strictObject({
  taskId: z.uuid(), attemptId: z.uuid(), workerId: z.uuid(),
  role: z.enum(['implementation', 'samples', 'integration']),
  projectId: z.uuid(), environmentRevision: z.int().nonnegative(),
  environment: hash, plan: hash, account: hash, action: z.enum(['synthetic.commit', 'staging.read']),
  change: hash, target: hash, resourceVersion: hash, permissions: hash,
});
export type ActionScope = Readonly<z.infer<typeof scopeSchema>>;
type Probe = () => ActionScope | undefined;
type Controller = (device: string) => string | undefined;
type Review = 'reviewed' | 'stop-followup';

export function actionReviewMessage(ticket: string, revision: string, action: Review) {
  return JSON.stringify(['trine-action-review-v1', ticket, revision, action]);
}

export type ActionChallenge = Readonly<{ ticket: string; binding: string; action?: ActionScope['action'] }>;
const receiptSchema = z.strictObject({ result: hash, signature: z.string().length(86) });
export type ActionReceipt = z.infer<typeof receiptSchema>;

export function actionReceiptMessage({ ticket, binding, action }: ActionChallenge, result: string) {
  return JSON.stringify(['trine-action-receipt-v1', ticket, binding, action ?? 'synthetic.commit', 'completed', result]);
}

type Status = 'pending' | 'approved' | 'denied' | 'revoked' | 'unknown' | 'completed';
type Row = { task: string; operation: string; status: Status; issued: number; expires: number; digest: string; authority: string | null };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// A read is scoped to one candidate-producing worker. A new attempt needs
// a fresh approval even when the candidate bytes happen to be identical.
export type ReadBinding = Pick<ActionScope, 'action' | 'taskId' | 'workerId' | 'change' | 'account' | 'permissions' | 'target' | 'resourceVersion'>;
const operationId = (scope: ReadBinding) => scope.action === 'staging.read'
  ? digest([scope.action, scope.workerId, scope.change, scope.target, scope.account, scope.resourceVersion, scope.permissions])
  : digest([scope.taskId, scope.action, scope.target, scope.change]);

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
  readonly #reviewer?: string;
  readonly #receiptKey?: string;
  readonly #running = new Set<string>();
  #closed = false;
  readonly #ledger: ActionLedger;

  constructor(private readonly db: Database, storage: ActionStorage, private readonly controller: Controller,
    private readonly invoke: (scope: ActionScope, challenge?: ActionChallenge) => Promise<boolean | ActionReceipt>, private readonly now = Date.now,
    private readonly schedule: Schedule = scheduleAlarm) {
    this.#reviewer = storage.reviewer;
    this.#receiptKey = storage.receiptKey;
    if (this.#receiptKey !== undefined && (!isValidSignPublicKey(this.#receiptKey) ||
        this.#receiptKey === this.#reviewer)) throw Error('Independent action receipt key required');
    this.#ledger = new ActionLedger(db, storage, () => {
      this.#closed = true;
      for (const ticket of this.#live.keys()) this.#release(ticket);
    });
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
    return this.#ledger.transaction(() => this.db.query<{ task: string; ticket: string }, []>(
      "SELECT task,ticket FROM synthetic_actions WHERE status='unknown' ORDER BY rowid").all());
  }

  // The durable unknown marker also covers the interval before a live
  // callback returns. Only offer follow-up once that interval has ended.
  #inspection(ticket: string) {
    if (this.#closed || this.#running.has(ticket)) return;
    const row = this.#row(ticket);
    if (row?.status !== 'unknown') return;
    const epoch = this.db.query('SELECT id,writer FROM action_epoch').get();
    const entry = this.db.query<{ action: Review; recorded: number }, [string]>(
      'SELECT action,recorded FROM action_reviews WHERE ticket=?').get(ticket);
    return { ticket, task: row.task, status: row.status,
      revision: digest(['trine-action-inspection-v2', epoch, row, entry, this.#receipt(ticket)]),
      review: entry?.action ?? 'open' as const, recorded: entry?.recorded };
  }

  inspect(ticket: string) {
    return this.#ledger.transaction(() => this.#inspection(ticket));
  }

  review(ticket: string, revision: string, action: Review, signature: string) {
    const reviewer = this.#reviewer;
    if (!reviewer || (action !== 'reviewed' && action !== 'stop-followup') || typeof signature !== 'string') return false;
    return this.#ledger.transaction(() => {
      const current = this.#inspection(ticket);
      if (current?.review !== 'open' || current.revision !== revision ||
          !verifyDetached(actionReviewMessage(ticket, revision, action), signature, reviewer)) return false;
      const recorded = this.now();
      if (this.#closed || !Number.isSafeInteger(recorded) || recorded < 0) return false;
      requireChange(this.db.run('INSERT INTO action_reviews VALUES(?,?,?,?,?,?)',
        [ticket, revision, action, recorded, reviewer, signature]).changes);
      return true;
    });
  }

  #receipt(ticket: string) {
    const row = this.db.query<{ result: string; historical: number }, [string]>(
      'SELECT result,historical FROM action_receipts WHERE ticket=? AND signature IS NOT NULL').get(ticket);
    if (row) return { result: row.result, historical: row.historical === 1 };
  }

  readEvidence(scope: ReadBinding) {
    if (!this.#receiptKey || scope.action !== 'staging.read') return;
    return this.#ledger.transaction(() => {
      const row = this.db.query<{ ticket: string; binding: string; result: string; signature: string }, [string, string]>(
        `SELECT ticket,binding,result,signature FROM action_receipts JOIN synthetic_actions USING(ticket)
         WHERE task=? AND operation=? AND status='completed' AND historical=0`).get(scope.taskId, operationId(scope));
      if (row && row.binding.startsWith('read:') &&
          verifyDetached(actionReceiptMessage({ ...row, action: scope.action }, row.result), row.signature, this.#receiptKey!))
        return digest(row);
    });
  }

  receipt(ticket: string) {
    return this.#ledger.transaction(() => this.#receipt(ticket));
  }

  // Only the live redemption can complete. A later signature is evidence
  // about that specific invocation, never a continuation of its worker.
  recordReceipt(ticket: string, proof: ActionReceipt) {
    if (this.#closed || this.#running.has(ticket)) return false;
    return this.#ledger.transaction(() => this.#record(ticket, proof) === 'historical');
  }

  #record(ticket: string, proof: unknown, current?: () => boolean) {
    if (!this.#receiptKey || this.#row(ticket)?.status !== 'unknown') return false;
    const parsed = receiptSchema.safeParse(proof);
    const claim = this.db.query<{ binding: string }, [string]>(
      'SELECT binding FROM action_receipts WHERE ticket=? AND signature IS NULL').get(ticket);
    if (!claim || !parsed.success) return false;
    const { result, signature } = parsed.data;
    if (!verifyDetached(actionReceiptMessage({ ticket, binding: claim.binding, action: claim.binding.startsWith('read:') ? 'staging.read' : 'synthetic.commit' }, result), signature, this.#receiptKey)) return false;
    const live = current?.() === true;
    requireChange(this.db.run(`UPDATE action_receipts SET result=?, signature=?, historical=?
      WHERE ticket=? AND signature IS NULL`, [result, signature, live ? 0 : 1, ticket]).changes);
    if (live) this.#complete(ticket);
    return live ? 'completed' : 'historical';
  }

  #complete(ticket: string) {
    requireChange(this.db.run(
      "UPDATE synthetic_actions SET status='completed' WHERE ticket=? AND status='unknown'", [ticket]).changes);
  }

  status(ticket: string) {
    return this.#ledger.transaction(() => {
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
    if (!scope || (scope.action === 'staging.read' && !this.#receiptKey) || signal.aborted || !Number.isSafeInteger(issued) || !Number.isSafeInteger(expires)) return;
    const ticket = 'action:' + randomUUID();
    // An interrupted task cannot sidestep an uncertain result by retrying
    // with fresh step IDs or an updated resource version.
    const operation = operationId(scope);
    const binding = digest([ticket, scope, issued, expires]);
    const created = this.#ledger.transaction(() => {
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
    return this.#ledger.transaction(() => this.#invalidate(ticket));
  }

  decide(ticket: string, device: string, allow: boolean) {
    const accepted = this.#ledger.transaction(() => {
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
    if (this.#running.has(ticket)) return false;
    this.#running.add(ticket);
    try { return await this.#redeem(ticket); }
    finally { this.#running.delete(ticket); }
  }

  async #redeem(ticket: string) {
    const claim = this.#ledger.transaction(() => {
      const row = this.#row(ticket);
      if (row?.status !== 'approved') return;
      const current = this.#current(ticket, row);
      if (!current ||
          this.db.query("SELECT 1 FROM synthetic_actions WHERE task=? AND status='unknown'").get(current.taskId)) {
        this.#invalidate(ticket);
        return;
      }
      requireChange(this.db.run("UPDATE synthetic_actions SET status='unknown' WHERE ticket=? AND status='approved'", [ticket]).changes);
      // Commit a fresh challenge with the spend. No challenge can be
      // retrofitted to an unknown action from a pre-receipt ledger.
      const challenge = this.#receiptKey ? Object.freeze({ ticket, action: current.action,
        binding: (current.action === 'staging.read' ? 'read:' : '') + digest(['trine-action-claim-v1', ticket, row.digest, row.authority, row.operation, this.#receiptKey, randomUUID()]),
      }) : undefined;
      if (challenge) requireChange(this.db.run('INSERT INTO action_receipts(ticket,binding) VALUES(?,?)',
        [ticket, challenge.binding]).changes);
      return { scope: current, challenge, spent: { ...row, status: 'unknown' as const } };
    });
    if (!claim) return false;
    // Storage can stall past expiry. A failed final check leaves the
    // committed uncertainty intact, even if invocation never started.
    const live = this.#live.get(ticket);
    const signal = live?.signal;
    const valid = this.#current(ticket, claim.spent);
    this.#release(ticket);
    if (!valid || this.#closed) return false;
    // Recheck the independent head after running all local probes.
    if (!this.#ledger.transaction(() => this.#row(ticket)?.status === 'unknown')) return false;
    // A full ledger scan or a busy witness can outlast the remaining lease.
    const now = this.now();
    if (!signal || signal.aborted || this.#closed || !Number.isSafeInteger(now) ||
        now < claim.spent.issued || now >= claim.spent.expires) return false;
    try {
      const reply = await this.invoke(claim.scope, claim.challenge);
      if (claim.challenge) {
        return this.#ledger.transaction(() => this.#record(ticket, reply, () => {
          const scope = observe(live.probe);
          const authority = live.device && this.#authority(live.device);
          const finished = this.now();
          return !!scope && digest([ticket, scope, claim.spent.issued, claim.spent.expires]) === claim.spent.digest &&
            authority === claim.spent.authority && !signal.aborted && !this.#closed &&
            Number.isSafeInteger(finished) && finished >= now && finished < claim.spent.expires;
        }) === 'completed');
      }
      if (reply !== true) return false;
      this.#ledger.transaction(() => this.#complete(ticket));
      return true;
    } catch {
      // Lost replies and uncertain commits never authorize a second call.
      return false;
    }
  }
}
