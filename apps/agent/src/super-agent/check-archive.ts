import type { Database } from 'bun:sqlite';
import { verifyDetached } from '@trine/core/crypto';

type Role = 'review' | 'tests';
type Method = Readonly<{ version: string; implementation: string; signer: string }>;
type Methods = Readonly<Record<Role, Method>>;
export type CheckContext = Readonly<{ attempt: string; candidate: string; binding: string }>;
export type Verdict = { passed: boolean; signature: string };

export function checkMessage(context: CheckContext, role: Role, method: Method, passed: boolean) {
  return JSON.stringify(['trine-check-v1', context.attempt, context.candidate, context.binding,
    role, method.version, method.implementation, method.signer, passed]);
}

// Separate append-only evidence. A missing archive can never be reconstructed
// from a task's boolean report. The signers belong to independent checkers.
export class CheckArchive {
  readonly methods: Methods;
  constructor(private readonly db: Database, methods: Methods, create = false) {
    const pin = ({ version, implementation, signer }: Method) => {
      if (!version.trim() || version.length > 128 || !/^[0-9a-f]{64}$/.test(implementation) || !signer)
        throw Error('Invalid checker');
      return Object.freeze({ version, implementation, signer });
    };
    if (methods.review.signer === methods.tests.signer) throw Error('Independent checkers required');
    this.methods = Object.freeze({ review: pin(methods.review), tests: pin(methods.tests) });
    if (create) db.exec(`CREATE TABLE verdicts(
      attempt TEXT, role TEXT, binding TEXT, candidate TEXT, method TEXT,
      passed INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(attempt,role))`);
    db.query('SELECT 1 FROM verdicts LIMIT 1').get();
    Object.freeze(this);
  }

  record(context: CheckContext, role: Role, verdict: Verdict) {
    const method = this.methods[role];
    const { passed, signature } = verdict;
    if (typeof passed !== 'boolean' || !verifyDetached(checkMessage(context,role,method,passed), signature,method.signer))
      throw Error('Invalid verdict');
    if (this.db.run('INSERT INTO verdicts VALUES(?,?,?,?,?,?,?)',
      [context.attempt,role,context.binding,context.candidate,JSON.stringify(method),Number(passed),signature]).changes !== 1)
      throw Error('Unrecorded verdict');
    return passed;
  }

  intact(context: CheckContext) {
    try {
      return (['review','tests'] as const).every(role => {
        const method = this.methods[role];
        const row = this.db.query<{signature:string},[string,string,string,string,string]>(`SELECT signature
          FROM verdicts WHERE attempt=? AND role=? AND binding=? AND candidate=? AND method=? AND passed=1`)
          .get(context.attempt,role,context.binding,context.candidate,JSON.stringify(method));
        return row && verifyDetached(checkMessage(context,role,method,true),row.signature,method.signer);
      });
    } catch { return false; }
  }
}
