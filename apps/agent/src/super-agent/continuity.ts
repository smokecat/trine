import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

// One independently durable slot per machine. Only an explicitly provisioned,
// empty slot permits compareAndSwap(null, ...). Missing slots must fail.
export interface Witness {
  current(): string | null;
  compareAndSwap(previous: string | null, next: string): boolean;
}

type Receipt = ['command', string, string, string, number, string];
type RecordEntry = Receipt | ['claim', string, string, number] | ['open', string];

function hash(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function hold(): never {
  throw Error('Super Agent continuity unavailable');
}

// Called under an IMMEDIATE transaction. Advance the independent witness
// first. A subsequent local commit failure holds retries and new claims for
// operator review. Never repair the witness from the local database.
export class Continuity {
  #head: string | null = null;
  #receipts: string;
  #held = false;

  constructor(private readonly db: Database, private readonly witness: Witness, fresh: boolean,
    private readonly epoch: string, private readonly onHold: () => void) {
    this.#receipts = hash(['receipts-v1', epoch]);
    if (fresh) {
      db.exec(`CREATE TABLE continuity (
        id INTEGER PRIMARY KEY CHECK(id=1), head TEXT NOT NULL, nonce TEXT NOT NULL
      );
      INSERT INTO continuity VALUES(1,'','');
      PRAGMA user_version=16;`);
    } else {
      // Rebuild from actual receipt contents, including their event targets.
      // Missing, reordered and equal-count substituted rows must all fail.
      const rows = db.query<{ device: string; commandId: string; digest: string; cursor: number; objectId: string }, []>(
        'SELECT device, commandId, digest, cursor, objectId FROM commands JOIN events USING(cursor) ORDER BY cursor');
      for (const row of rows.iterate()) {
        this.#receipts = hash([this.#receipts, ['command', row.device, row.commandId, row.digest, row.cursor, row.objectId]]);
      }
      const state = this.#state();
      if (!state || this.#seal(state.nonce, this.#receipts) !== state.head) hold();
      this.#head = state.head;
      this.check();
    }
    // Fence another writer opened against the same checkpoint.
    this.advance(['open', randomUUID()]);
  }

  #seal(nonce: string, receipts: string) {
    return hash(['trine-continuity-v1', this.epoch, nonce, receipts]);
  }

  #state() {
    return this.db.query<{ head: string; nonce: string }, []>('SELECT * FROM continuity WHERE id=1').get();
  }

  #quarantine(): never {
    // Abort listeners may reenter the store. Run them after SQLite has
    // unwound this transaction, with the writer already fenced.
    if (!this.#held) queueMicrotask(this.onHold);
    this.#held = true;
    hold();
  }

  check() {
    try {
      if (this.#held || this.#head !== this.#state()?.head || this.witness.current() !== this.#head) hold();
    } catch {
      this.#quarantine();
    }
  }

  advance(record: RecordEntry) {
    try {
      const previous = this.#head;
      const nonce = hash([previous, record]);
      const receipts = record[0] === 'command' ? hash([this.#receipts, record]) : this.#receipts;
      const next = this.#seal(nonce, receipts);
      if (this.#held || this.db.run('UPDATE continuity SET head=?, nonce=? WHERE id=1 AND head=?',
        [next, nonce, previous ?? '']).changes !== 1 || this.witness.compareAndSwap(previous, next) !== true) hold();
      this.#head = next;
      this.#receipts = receipts;
    } catch {
      this.#quarantine();
    }
  }
}
