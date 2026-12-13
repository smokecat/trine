import type { Database } from 'bun:sqlite';
import { fromBase64, isValidSignPublicKey, toBase64, verifyDetached } from '@trine/core/crypto';
import { compile, type Method, type Program, type Results, type Role } from './check-program.ts';
import type { Delivery } from './delivery.ts';

type Methods = Readonly<Record<Role, Method>>;
export type CheckContext = Readonly<{ attempt: string; candidate: string; binding: string }>;
export type Verdict = { passed: boolean; signature: string };

export function checkMessage(context: CheckContext, role: Role, method: Method, passed: boolean, results: Results) {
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
        !verifyDetached(checkMessage(context, role, method, passed, results), signature, method.signer))
      throw Error('Invalid verdict');
    if (this.db.run('INSERT INTO verdicts VALUES(?,?,?,?,?,?,?)',
      [context.attempt, role, context.binding, context.candidate, JSON.stringify({ method, results }),
        Number(passed), signature]).changes !== 1) throw Error('Unrecorded verdict');
    return passed;
  }

  intact(context: CheckContext, delivery: Delivery) {
    try {
      return (['review', 'tests'] as const).every(role => {
        const method = this.methods[role];
        const results = this.evaluate(role, delivery);
        if (results.some(([, ok]) => !ok)) return false;
        const row = this.db.query<{signature: string}, [string, string, string, string, string]>(`SELECT signature
          FROM verdicts WHERE attempt=? AND role=? AND binding=? AND candidate=? AND method=? AND passed=1`)
          .get(context.attempt, role, context.binding, context.candidate, JSON.stringify({ method, results }));
        return row && verifyDetached(checkMessage(context, role, method, true, results), row.signature, method.signer);
      });
    } catch { return false; }
  }
}
