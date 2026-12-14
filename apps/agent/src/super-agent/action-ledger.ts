import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { Witness } from './continuity.ts';

export type ActionStorage = { mode: 'create' | 'reopen'; witness: Witness; reviewer?: string; receiptKey?: string };

function check(ok: boolean): asserts ok {
  if (!ok) throw Error('Synthetic action ledger requires reconciliation');
}

// One separately provisioned witness slot per synthetic action database.
// Verify the old state before retiring tickets. A new writer fences the old
// instance even when there are no pending tickets to revoke.
export class ActionLedger {
  readonly #witness: Witness;
  #head: string | null = null;
  #held = false;

  constructor(private readonly db: Database, storage: ActionStorage, private readonly onHold: () => void) {
    this.#witness = storage.witness;
    check(!db.inTransaction && (storage.mode === 'create' || storage.mode === 'reopen'));
    db.exec('PRAGMA synchronous=FULL');
    db.transaction(() => {
      const hasTable = (name: string) => db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      const version = hasTable('action_receipts') ? 3 : hasTable('action_reviews') ? 2 : 1;
      if (storage.mode === 'create') {
        check(!db.query('SELECT 1 FROM sqlite_schema').get() && this.#witness.current() === null);
        db.exec(`CREATE TABLE action_epoch (id TEXT PRIMARY KEY, writer TEXT NOT NULL);
          CREATE TABLE synthetic_actions (
            ticket TEXT PRIMARY KEY, task TEXT NOT NULL, operation TEXT NOT NULL,
            digest TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
            status TEXT NOT NULL, authority TEXT
          );
          CREATE UNIQUE INDEX consumed_action ON synthetic_actions(operation)
            WHERE status IN ('unknown','completed');`);
        db.run('INSERT INTO action_epoch VALUES(?,?)', [randomUUID(), randomUUID()]);
      } else {
        this.#head = this.#digest(version);
        this.#verify(version);
        check(db.run('UPDATE action_epoch SET writer=?', [randomUUID()]).changes === 1);
        db.run("UPDATE synthetic_actions SET status='revoked' WHERE status IN ('pending','approved')");
        check(!db.query("SELECT 1 FROM synthetic_actions WHERE status IN ('pending','approved')").get());
      }
      if (version === 1) {
        db.exec(`CREATE TABLE action_reviews (
          ticket TEXT PRIMARY KEY REFERENCES synthetic_actions(ticket), revision TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('reviewed','stop-followup')),
          recorded INTEGER NOT NULL, reviewer TEXT NOT NULL, signature TEXT NOT NULL
        )`);
      }
      if (version < 3) {
        db.exec(`ALTER TABLE action_epoch ADD COLUMN receipt_key TEXT;
          CREATE TABLE action_receipts (
            ticket TEXT PRIMARY KEY REFERENCES synthetic_actions(ticket), binding TEXT UNIQUE NOT NULL,
            result TEXT, signature TEXT, historical INTEGER
          )`);
        if (storage.receiptKey) {
          check(!db.query('SELECT 1 FROM action_reviews WHERE reviewer=?').get(storage.receiptKey));
          check(db.run('UPDATE action_epoch SET receipt_key=?', [storage.receiptKey]).changes === 1);
        }
      }
      check(db.query('SELECT receipt_key FROM action_epoch').values()[0]?.[0] === (storage.receiptKey ?? null));
      this.#advance();
    }).immediate();
  }

  #digest(version = 3) {
    const hash = createHash('sha256').update(`trine-synthetic-actions-v${version}`);
    const queries = [
      'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name',
      version < 3 ? 'SELECT id,writer FROM action_epoch ORDER BY id' : 'SELECT id,writer,receipt_key FROM action_epoch ORDER BY id',
      'SELECT ticket,task,operation,digest,issued,expires,status,authority FROM synthetic_actions ORDER BY ticket',
    ];
    if (version >= 2) queries.push('SELECT ticket,revision,action,recorded,reviewer,signature FROM action_reviews ORDER BY ticket');
    if (version >= 3) queries.push('SELECT ticket,binding,result,signature,historical FROM action_receipts ORDER BY ticket');
    for (const sql of queries) {
      hash.update(sql);
      const query = this.db.query(sql);
      try { for (const row of query.iterate()) hash.update(JSON.stringify(row)); }
      finally { query.finalize(); }
    }
    return hash.digest('hex');
  }

  #verify(version = 3) {
    check(this.db.query('PRAGMA synchronous').values()[0]?.[0] === 2);
    check(this.#head === this.#digest(version) && this.#witness.current() === this.#head);
  }

  #advance() {
    const next = this.#digest();
    if (next === this.#head) {
      check(this.#witness.current() === next);
      return;
    }
    check(this.#witness.compareAndSwap(this.#head, next) === true);
    this.#head = next;
    this.#verify();
  }

  transaction<T>(change: () => T) {
    // A caller's savepoint could restore approval after invocation.
    check(!this.db.inTransaction && !this.#held);
    let verifying = true;
    try {
      return this.db.transaction(() => {
        this.#verify();
        verifying = false;
        const result = change();
        // A failed commit after advancing the independent slot must never
        // be repaired from the now older local database.
        verifying = true;
        this.#advance();
        return result;
      }).immediate();
    } catch (error) {
      if (verifying) {
        this.#held = true;
        this.onHold();
      }
      throw error;
    }
  }
}
