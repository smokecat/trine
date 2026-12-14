import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { fromBase64, isValidSignPublicKey, toBase64, verifyDetached } from '@trine/core/crypto';
import { compile, type Method, type Program, type Results, type Role } from './check-program.ts';
import type { Delivery } from './delivery.ts';

type Methods = Readonly<Record<Role, Method>>;
export type CheckContext = Readonly<{ attempt: string; candidate: string; binding: string }>;
export type Verdict = { passed: boolean; signature: string };

type Outcome = 'passed' | 'failed' | 'unverified';
export interface RoleReport {
  status: Outcome;
  reason?: 'item_failed' | 'checker_rejected' | 'evidence_unavailable';
  items: { id: string; status: Outcome }[];
}

export function checkMessage(context: CheckContext, role: Role, method: Method, passed: boolean, results: Results, delivery?: Delivery) {
  if (method.version.startsWith('detached-python-v1-')) {
    if (!delivery) throw Error('Missing signed delivery');
    const snapshot = createHash('sha256').update(JSON.stringify(delivery)).digest('hex');
    return JSON.stringify(['trine-check-v3', context.attempt, context.candidate, context.binding,
      role, method, passed, results, snapshot]);
  }
  return JSON.stringify(['trine-check-v2', context.attempt, context.candidate, context.binding,
    role, method, passed, results]);
}

function pin({ version, implementation, signer, required, load }: Program) {
  if (typeof version !== 'string' || !version.trim() || version.length > 128 ||
      typeof implementation !== 'string' || !/^[0-9a-f]{64}$/.test(implementation) ||
      !isValidSignPublicKey(signer) || toBase64(fromBase64(signer)) !== signer ||
      !Array.isArray(required) || !required.length || required.length > 128 ||
      new Set(required).size !== required.length ||
      !required.every(id => typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(id)))
    throw Error('Invalid checker');
  const method: Method = Object.freeze({ format: 'file-check-v1', version, implementation, signer,
    required: Object.freeze([...required]) });
  compile(method, load);
  return { method, load };
}

// Separate append-only evidence. A missing archive can never be reconstructed
// from a task's boolean report. The signers belong to independent checkers.
export class CheckArchive {
  readonly methods: Methods;
  readonly #load: Record<Role, Program['load']>;
  constructor(private readonly db: Database, programs: Readonly<Record<Role, Program>>, create = false) {
    const review = pin(programs.review);
    const tests = pin(programs.tests);
    if (review.method.signer === tests.method.signer) throw Error('Independent checkers required');
    this.methods = Object.freeze({ review: review.method, tests: tests.method });
    this.#load = { review: review.load, tests: tests.load };
    if (create) db.exec(`CREATE TABLE verdicts(
      attempt TEXT, role TEXT, binding TEXT, candidate TEXT, method TEXT,
      passed INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(attempt,role))`);
    db.query('SELECT 1 FROM verdicts LIMIT 1').get();
    Object.freeze(this);
  }

  validate() {
    for (const role of ['review', 'tests'] as const) compile(this.methods[role], this.#load[role]);
  }

  evaluate(role: Role, delivery: Delivery) {
    return compile(this.methods[role], this.#load[role])(delivery);
  }

  record(context: CheckContext, role: Role, delivery: Delivery, verdict: Verdict) {
    const method = this.methods[role];
    const { passed, signature } = verdict;
    const results = this.evaluate(role, delivery);
    if (typeof passed !== 'boolean' || (passed && results.some(([, ok]) => !ok)) ||
        !verifyDetached(checkMessage(context, role, method, passed, results, delivery), signature, method.signer))
      throw Error('Invalid verdict');
    if (this.db.run('INSERT INTO verdicts VALUES(?,?,?,?,?,?,?)',
      [context.attempt, role, context.binding, context.candidate, JSON.stringify({ method, results }),
        Number(passed), signature]).changes !== 1) throw Error('Unrecorded verdict');
    return passed;
  }

  // Recompute from the pinned program. Never parse item names or results
  // out of an untrusted archive row, including for negative verdicts.
  #verified(context: CheckContext, role: Role, delivery: Delivery) {
    try {
      const method = this.methods[role];
      const results = this.evaluate(role, delivery);
      const row = this.db.query<{ passed: number; signature: string }, [string, string, string, string, string]>(
        `SELECT passed, signature FROM verdicts
         WHERE attempt=? AND role=? AND binding=? AND candidate=? AND method=? AND passed IN (0,1)`)
        .get(context.attempt, role, context.binding, context.candidate, JSON.stringify({ method, results }));
      if (!row || (row.passed !== 0 && row.passed !== 1)) return;
      const passed = row.passed === 1;
      if (passed && results.some(([, ok]) => !ok)) return;
      if (verifyDetached(checkMessage(context, role, method, passed, results, delivery), row.signature, method.signer))
        return { passed, results };
    } catch { return; }
  }

  intact(context: CheckContext, delivery: Delivery) {
    return (['review', 'tests'] as const).every(role => this.#verified(context, role, delivery)?.passed);
  }

  report(context: CheckContext, role: Role, delivery: Delivery, recorded: number): RoleReport {
    const verdict = this.#verified(context, role, delivery);
    if (!verdict || Number(verdict.passed) !== recorded) return {
      status: 'unverified', reason: 'evidence_unavailable',
      items: this.methods[role].required.map(id => ({ id, status: 'unverified' })),
    };
    const items: RoleReport['items'] = verdict.results.map(([id, ok]) => ({ id, status: ok ? 'passed' : 'failed' }));
    if (verdict.passed) return { status: 'passed', items };
    return { status: 'failed', items,
      reason: verdict.results.some(([, ok]) => !ok) ? 'item_failed' : 'checker_rejected' };
  }
}
