import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { fromBase64, isValidSignPublicKey, toBase64, verifyDetached } from '@trine/core/crypto';
import { z } from 'zod';
import type { Witness } from './continuity.ts';
import { amount, type CallBudget } from './metering.ts';
import { validOutput } from './development.ts';

function requireValid(value: unknown): asserts value {
  if (!value) throw Error('Effect requires reconciliation');
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const version = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);
const priceSchema = z.strictObject({
  version, inputMicrosPerMillion: z.int().nonnegative(), outputMicrosPerMillion: z.int().nonnegative(),
  maxInputTokens: z.int().positive(), maxOutputTokens: z.int().nonnegative(),
}).readonly();
export type Price = z.infer<typeof priceSchema>;
const intentSchema = z.strictObject({
  attempt: z.uuid(), environment: z.hash('sha256'), role: z.enum(['implementation','samples','integration']),
  input: z.hash('sha256'), ceiling: z.int().nonnegative(), expires: z.int().positive(), nonce: z.uuid(),
  rate: priceSchema.optional(),
});
type Intent = z.infer<typeof intentSchema>;
type Signed = { signature: string };
const usageSchema = z.strictObject({
  version,
  inputTokens: z.int().positive(), outputTokens: z.int().nonnegative(),
});
export type Usage = Readonly<z.infer<typeof usageSchema>>;
const settlementSchema = z.strictObject({
  output: z.hash('sha256'), micros: z.int().nonnegative(), signature: z.string(), usage: usageSchema.optional(),
});
export type Settlement = z.infer<typeof settlementSchema>;
export type Authorization = Signed & { intent: Intent };

// Integer microdollars, rounded up once per call. Unsupported billing categories
// must be rejected by the trusted meter instead of being treated as free.
export function charge(rate: Price, usage: Usage) {
  priceSchema.parse(rate);
  const { inputTokens, outputTokens } = usageSchema.parse(usage);
  if (rate.version !== usage.version ||
      inputTokens > rate.maxInputTokens || outputTokens > rate.maxOutputTokens) throw Error('Invalid usage');
  const total = BigInt(inputTokens) * BigInt(rate.inputMicrosPerMillion) +
    BigInt(outputTokens) * BigInt(rate.outputMicrosPerMillion);
  const micros = Number((total + 999999n) / 1000000n);
  if (!amount(micros)) throw Error('Invalid charge');
  return micros;
}

export function approvalMessage(intent: Intent) {
  return JSON.stringify([intent.rate ? 'trine-turn-approval-v2' : 'trine-turn-approval-v1', intentSchema.parse(intent)]);
}

export function settlementMessage(intent: Intent, output: string, micros: number, usage?: Usage) {
  if (usage !== undefined) return JSON.stringify([intent.rate ? 'trine-turn-settlement-v3' : 'trine-turn-settlement-v2',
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
    requireValid(owner !== meter && [owner, meter].every(key =>
      isValidSignPublicKey(key) && toBase64(fromBase64(key)) === key));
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
      const { rate } = intentSchema.parse(JSON.parse(row.intent));
      const usage = row.proof?.startsWith('{') ? usageSchema.parse(JSON.parse(row.proof).usage) : undefined;
      return { attempt, ...(rate && { rate }), ...(usage && { usage }), revision: version(history.length), charge: row.charge,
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
    const { micros, output, signature, usage } = settlementSchema.parse(evidence);
    this.write(() => {
      const row = this.row(attempt);
      const intent = intentSchema.parse(JSON.parse(row.intent));
      if (intent.rate) requireValid(usage && charge(intent.rate, usage) === micros);
      requireValid(intent.attempt === attempt && row.proof === null && micros <= intent.ceiling &&
        (row.outcome === null || row.outcome === output) &&
        verifyDetached(settlementMessage(intent, output, micros, usage), signature, this.meter));
      requireValid(this.db.run('UPDATE effects SET outcome=?, charge=?, proof=? WHERE attempt=? AND proof IS NULL',
        [output, micros, usage ? JSON.stringify({ signature, usage }) : signature, attempt]).changes === 1);
    });
    return micros;
  }

  async run(request: { attemptId: string; signal: AbortSignal; goal: string; budget?: CallBudget; rate?: Price },
    environment: string, role: Intent['role'],
    authorize: (intent: Readonly<Intent>) => Promise<string>,
    invoke: (approval: Authorization) => Promise<string>,
    receipt: (attempt: string) => Promise<Settlement | undefined>) {
    const { attemptId, goal, signal, budget } = request;
    requireValid(budget && validOutput(goal) && !signal.aborted);
    const rate = priceSchema.optional().parse(request.rate);
    if (rate) requireValid(budget.maxMicros === charge(rate, { version: rate.version,
      inputTokens: rate.maxInputTokens, outputTokens: rate.maxOutputTokens }));
    const issued = this.now();
    const intent = Object.freeze(intentSchema.parse({ attempt: attemptId, environment, role, input: digest(goal),
      ...(rate && { rate }), ceiling: budget.maxMicros, expires: issued + 60000, nonce: randomUUID() }));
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
    requireValid(validOutput(result));
    // Preserve the observed output across a lost receipt or a restart.
    const output = digest(result);
    this.write(() => {
      requireValid(this.db.run('UPDATE effects SET outcome=? WHERE attempt=? AND outcome IS NULL AND proof IS NULL',
        [output, attemptId]).changes === 1);
    });
    const evidence = await receipt(attemptId);
    requireValid(evidence);
    const micros = this.settle(attemptId, evidence);
    requireValid(!signal.aborted);
    budget.reportMicros(micros);
    return result;
  }
}
