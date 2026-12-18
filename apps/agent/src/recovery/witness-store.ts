import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

// One independently durable slot per machine. Only an explicitly provisioned,
// empty slot permits compareAndSwap(null, ...). Missing slots must fail.
export interface Witness {
  current(): string | null;
  compareAndSwap(previous: string | null, next: string): boolean;
}

// A separately provisioned storage domain. Never attach this database to
// a writer transaction or restore it alongside the machine/relay snapshot.
// SQLite alone cannot detect a coordinated rollback of every domain.
export function provisionWitness(db: Database): string {
  if (db.inTransaction) throw Error('Witness requires an independent connection');
  const id = randomUUID();
  db.exec('PRAGMA synchronous=FULL');
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS witnesses(id TEXT PRIMARY KEY, head TEXT,
      CHECK(head IS NULL OR length(head)=64));`);
    db.run('INSERT INTO witnesses VALUES(?,NULL)', [id]);
  }).immediate();
  return id;
}

export function openWitness(db: Database, id: string): Witness {
  const check = () => {
    if (db.inTransaction || db.query('PRAGMA synchronous').values()[0]![0] !== 2)
      throw Error('Witness unavailable');
  };
  if (db.inTransaction) throw Error('Witness requires an independent connection');
  db.exec('PRAGMA synchronous=FULL');
  const current = () => {
    check();
    const row = db.query<{head:string|null},[string]>('SELECT head FROM witnesses WHERE id=?').get(id);
    if (!row || (row.head !== null && !/^[0-9a-f]{64}$/.test(row.head))) throw Error('Witness unavailable');
    return row.head;
  };
  current();
  return Object.freeze({
    current,
    compareAndSwap(previous: string | null, next: string) {
      check();
      if (!/^[0-9a-f]{64}$/.test(next) || previous === next) return false;
      return db.run('UPDATE witnesses SET head=? WHERE id=? AND head IS ?', [next,id,previous]).changes === 1;
    },
  });
}
