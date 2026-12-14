import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { verifyDetached } from '@trine/core/crypto';
import { z } from 'zod';
import type { Witness } from './continuity.ts';
import type { CallBudget } from './metering.ts';
import { validOutput } from './development.ts';

function requireValid(value: unknown): asserts value {
  if (!value) throw Error('Effect requires reconciliation');
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const intentSchema = z.strictObject({
  attempt: z.uuid(), environment: z.hash('sha256'), role: z.enum(['implementation','samples','integration']),
  input: z.hash('sha256'), ceiling: z.int().nonnegative(), expires: z.int().positive(), nonce: z.uuid(),
});
type Intent = z.infer<typeof intentSchema>;
type Signed = { signature: string };
const usageSchema = z.strictObject({
  version: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
  inputTokens: z.int().positive(), outputTokens: z.int().nonnegative(),
});
export type Usage = Readonly<z.infer<typeof usageSchema>>;
export type Settlement = Signed & { output: string; micros: number; usage?: Usage };
export type Authorization = Signed & { intent: Intent };

export function approvalMessage(intent: Intent) {
  return JSON.stringify(['trine-turn-approval-v1', intentSchema.parse(intent)]);
}

export function settlementMessage(intent: Intent, output: string, micros: number, usage?: Usage) {
  if (usage !== undefined) return JSON.stringify(['trine-turn-settlement-v2',
    intentSchema.parse(intent), output, micros, usageSchema.parse(usage)]);
  return JSON.stringify(['trine-turn-settlement-v1', intentSchema.parse(intent), output, micros]);
}

interface Row {
  attempt: string;
  intent: string;
  approval: string;
  outcome: string | null;
  charge: number | null;
  proof: string | null;
}

// Local owner and meter keys are provisioned independently of the execution
// process and the paired browser. Each ledger has a dedicated witness slot.
export class Effects {
  private constructor(private db: Database, private witness: Witness,
    private owner: string, private meter: string, private now: () => number) {}

  static open(db: Database, witness: Witness, owner: string, meter: string,
    create = false, now: () => number = Date.now) {
    requireValid(owner && meter && owner !== meter);
    const result = new Effects(db, witness, owner, meter, now);
    db.transaction(() => {
      if (create) {
        requireValid(!db.query('SELECT 1 FROM sqlite_schema').get() && witness.current() === null);
        db.exec(`CREATE TABLE epoch(id TEXT PRIMARY KEY);
          CREATE TABLE effects(attempt TEXT PRIMARY KEY, intent TEXT, approval TEXT UNIQUE,
            outcome TEXT, charge INTEGER, proof TEXT);
          CREATE TABLE reviews(attempt TEXT REFERENCES effects, revision TEXT UNIQUE,
            action TEXT, at INTEGER, signature TEXT);`);
        db.run('INSERT INTO epoch VALUES(?)', [randomUUID()]);
        requireValid(witness.compareAndSwap(null, result.head()) === true);
      }
      result.check();
    }).immediate();
    return result;
  }

  private head() {
    const state = createHash('sha256').update(JSON.stringify(['effects-v1', this.owner, this.meter]));
    for (const table of ['epoch','effects','reviews']) {
      state.update(table);
      const q = this.db.query('SELECT * FROM ' + table + ' ORDER BY rowid');
      try { for (const row of q.iterate()) state.update(JSON.stringify(row)); }
      finally { q.finalize(); }
    }
    return state.digest('hex');
  }

  private check() {
    const head = this.head();
    requireValid(this.witness.current() === head);
    return head;
  }

  private write(change: () => void) {
    this.db.transaction(() => {
      const previous = this.check();
      change();
      requireValid(this.witness.compareAndSwap(previous, this.head()) === true);
    }).immediate();
  }

  private row(attempt: string) {
    const row = this.db.query<Row,[string]>('SELECT * FROM effects WHERE attempt=?').get(attempt);
    requireValid(row);
    return row;
  }

  // Operator-only handle. No raw goals, provider output or credentials.
  inspect(attempt: string) {
    return this.db.transaction(() => {
      this.check();
      const row = this.row(attempt);
      const history = this.db.query<{ revision: string; action: string },[string]>(
        'SELECT revision,action FROM reviews WHERE attempt=? ORDER BY rowid').all(attempt);
      const version = (n: number) => digest([row, history.slice(0,n)]);
      const latest = history.at(-1);
      const usage = row.proof?.startsWith('{') ? usageSchema.parse(JSON.parse(row.proof).usage) : undefined;
      return { attempt, ...(usage && { usage }), revision: version(history.length), charge: row.charge,
        status: row.proof ? 'settled' : 'unknown',
        review: latest?.revision === version(-1) ? latest.action : 'open' };
    })();
  }

  list() {
    this.check();
    return this.db.query<{attempt:string},[]>('SELECT attempt FROM effects ORDER BY rowid').all();
  }

  // A review records follow-up only. It cannot clear a charge, authorize a
  // retry, certify a technical outcome or overwrite the original evidence.
  review(attempt: string, revision: string, action: 'reviewed' | 'stop-followup', signature: string) {
    this.write(() => {
      requireValid(['reviewed','stop-followup'].includes(action) && this.inspect(attempt).revision === revision);
      const message = JSON.stringify(['trine-effect-review-v1', attempt, revision, action]);
      requireValid(verifyDetached(message, signature, this.owner));
      this.db.run('INSERT INTO reviews VALUES(?,?,?,?,?)', [attempt, revision, action, this.now(), signature]);
    });
  }

  settle(attempt: string, evidence: Settlement) {
    this.write(() => {
      const row = this.row(attempt);
      const intent = intentSchema.parse(JSON.parse(row.intent));
      const { micros, output, signature } = evidence;
      const usage = evidence.usage === undefined ? undefined : usageSchema.parse(evidence.usage);
      requireValid(intent.attempt === attempt && row.proof === null && Number.isSafeInteger(micros) &&
        micros >= 0 && micros <= intent.ceiling && /^[a-f0-9]{64}$/.test(output) &&
        verifyDetached(settlementMessage(intent, output, micros, usage), signature, this.meter));
      requireValid(this.db.run('UPDATE effects SET outcome=?, charge=?, proof=? WHERE attempt=? AND proof IS NULL',
        [output, micros, usage ? JSON.stringify({ signature, usage }) : signature, attempt]).changes === 1);
    });
  }

  async run(request: { attemptId: string; signal: AbortSignal; goal: string; budget?: CallBudget },
    environment: string, role: Intent['role'],
    authorize: (intent: Readonly<Intent>) => Promise<string>,
    invoke: (approval: Authorization) => Promise<string>,
    receipt: (attempt: string) => Promise<Settlement | undefined>) {
    const { attemptId, goal, signal, budget } = request;
    requireValid(budget && validOutput(goal) && !signal.aborted);
    const issued = this.now();
    const intent = Object.freeze(intentSchema.parse({ attempt: attemptId, environment, role, input: digest(goal),
      ceiling: budget.maxMicros, expires: issued + 60000, nonce: randomUUID() }));
    this.check();
    requireValid(!this.db.query('SELECT 1 FROM effects WHERE attempt=?').get(attemptId));
    const signature = await authorize(intent);
    const valid = () => {
      const now = this.now();
      requireValid(!signal.aborted && now >= issued && now < intent.expires && budget.maxMicros === intent.ceiling);
    };
    this.write(() => {
      valid();
      requireValid(verifyDetached(approvalMessage(intent), signature, this.owner));
      this.db.run('INSERT INTO effects(attempt,intent,approval) VALUES(?,?,?)',
        [attemptId, JSON.stringify(intent), signature]);
    });
    valid();
    const result = await invoke({ intent, signature });
    const evidence = await receipt(attemptId);
    requireValid(validOutput(result) && evidence && evidence.output === digest(result));
    this.settle(attemptId, evidence);
    requireValid(!signal.aborted);
    budget.reportMicros(evidence.micros);
    return result;
  }
}
