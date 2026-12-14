import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { Witness } from './continuity.ts';

export type ActionStorage = { mode: 'create' | 'reopen'; witness: Witness; reviewer?: string };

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
      const legacy = !db.query("SELECT 1 FROM sqlite_schema WHERE name='action_reviews'").get();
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
        this.#head = this.#digest(legacy);
        this.#verify(legacy);
        check(db.run('UPDATE action_epoch SET writer=?', [randomUUID()]).changes === 1);
        db.run("UPDATE synthetic_actions SET status='revoked' WHERE status IN ('pending','approved')");
        check(!db.query("SELECT 1 FROM synthetic_actions WHERE status IN ('pending','approved')").get());
      }
      if (legacy) {
        db.exec(`CREATE TABLE action_reviews (
          ticket TEXT PRIMARY KEY REFERENCES synthetic_actions(ticket), revision TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('reviewed','stop-followup')),
          recorded INTEGER NOT NULL, reviewer TEXT NOT NULL, signature TEXT NOT NULL
        )`);
      }
      this.#advance();
    }).immediate();
  }

  #digest(legacy = false) {
    const hash = createHash('sha256').update(legacy ? 'trine-synthetic-actions-v1' : 'trine-synthetic-actions-v2');
    const queries = [
      'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name',
      'SELECT id,writer FROM action_epoch ORDER BY id',
      'SELECT ticket,task,operation,digest,issued,expires,status,authority FROM synthetic_actions ORDER BY ticket',
    ];
    if (!legacy) queries.push('SELECT ticket,revision,action,recorded,reviewer,signature FROM action_reviews ORDER BY ticket');
    for (const sql of queries) {
      hash.update(sql);
      const query = this.db.query(sql);
      try { for (const row of query.iterate()) hash.update(JSON.stringify(row)); }
      finally { query.finalize(); }
    }
    return hash.digest('hex');
  }

  #verify(legacy = false) {
    check(this.db.query('PRAGMA synchronous').values()[0]?.[0] === 2);
    check(this.#head === this.#digest(legacy) && this.#witness.current() === this.#head);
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
