import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { cutManifest, pageCount, type Cut } from '@trine/core/protocol';

// Separate, disposable staging database. The caller supplies the expected
// cut and seal from the current connection. No cursor, decision or dispatch.
export function stage(db: Database, cut: Cut, expected: string, input: readonly string[]) {
  if (input.length > pageCount) throw Error('Too many pages');
  const pages = [...input];
  const digest = (data: string[]) => createHash('sha256').update(cutManifest(cut, data)).digest('hex');
  if (digest(pages) !== expected) throw Error('Incomplete cut');
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS staged_cuts (
      id TEXT PRIMARY KEY, identity TEXT NOT NULL, seal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS staged_pages (
      id TEXT, page INTEGER, body TEXT NOT NULL, PRIMARY KEY(id,page));`);
    const id = cut[4], identity = JSON.stringify(cut);
    const old = db.query<{ identity: string; seal: string }, [string]>(
      'SELECT identity, seal FROM staged_cuts WHERE id=?').get(id);
    if (old) {
      if (old.identity !== identity || old.seal !== expected) throw Error('Conflicting cut');
    } else {
      db.run('INSERT INTO staged_cuts VALUES (?,?,?)', [id, identity, expected]);
      pages.forEach((body, i) => db.run('INSERT INTO staged_pages VALUES (?,?,?)', [id, i, body]));
    }
    const saved = db.query<{ page: number; body: string }, [string]>(
      'SELECT page, body FROM staged_pages WHERE id=? ORDER BY page LIMIT 65').all(id);
    if (saved.some((row, i) => row.page !== i) || digest(saved.map(r => r.body)) !== expected)
      throw Error('Damaged cut');
  }).immediate();
}
