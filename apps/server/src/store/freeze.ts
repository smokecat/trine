import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { CutSchema, cutLimit, cutManifest, pageLimit, rowLimit, type Cut } from '@trine/core/protocol';

// Materialize one bounded SQLite snapshot. Retained high-water marks and
// parked decisions are independent rows, even when ciphertext is gone.
// This has no authority to switch a live connection into replay mode.
export function freeze(db: Database, identity: Cut, pendingOnly = false) {
  const cut = CutSchema.parse(identity);
  return db.transaction(() => {
    const pages: string[] = [];
    let current: string[] = [];
    let size = 2, total = 0, count = 0;
    const remaining = (table: string, sender: string) => !pendingOnly ? '' :
      ` AND NOT EXISTS (SELECT 1 FROM recovery_done d WHERE d.machine=${table}.machine_id
         AND d.session=${table}.session_id AND d.sender=${table}.${sender} AND d.seq=${table}.seq)`;
    for (const sql of [
      "SELECT 'high', session_id, recipient_id, max_seq FROM stream_hwm WHERE machine_id=? AND dir='c2a'",
      "SELECT 'frame', session_id, recipient_id, seq, nonce, ciphertext FROM relay_frames WHERE machine_id=? AND dir='c2a'" +
        remaining('relay_frames', 'recipient_id'),
      "SELECT 'queue', session_id, sender_id, seq, state, expires_at FROM parked_frames WHERE machine_id=?" +
        remaining('parked_frames', 'sender_id'),
    ]) {
      const query = db.query(sql + ' ORDER BY 2,3,4');
      try {
        for (const row of query.iterate(cut[1])) {
          const text = JSON.stringify(Object.values(row as object));
          const length = Buffer.byteLength(text);
          total += length;
          if (++count > rowLimit || total > cutLimit || length + 2 > pageLimit) throw Error('Cut too large');
          if (current.length === 128 || size + length + 1 > pageLimit) {
            pages.push('[' + current.join(',') + ']');
            current = [];
            size = 2;
          }
          size += length + Number(current.length > 0);
          current.push(text);
        }
      } finally { query.finalize(); }
    }
    pages.push('[' + current.join(',') + ']');
    const seal = createHash('sha256').update(cutManifest(cut, pages)).digest('hex');
    return { pages: Object.freeze(pages), seal };
  }).immediate();
}
