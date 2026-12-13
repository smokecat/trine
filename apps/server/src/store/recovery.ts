import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { CutSchema, cutManifest, cutPage, type Cut } from '@trine/core/protocol';
import { freeze } from './freeze.ts';

// Only provision offline, with all old sockets and writers drained. Version
// seven prevents earlier binaries from serving v1 after a process restart.
const schema = `
CREATE TABLE recovery_machines (
  machine TEXT PRIMARY KEY REFERENCES devices(device_id), pairing TEXT NOT NULL,
  signing TEXT NOT NULL, ticket TEXT, generation INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE recovery_batches (
  id TEXT PRIMARY KEY, machine TEXT NOT NULL REFERENCES recovery_machines,
  identity TEXT NOT NULL, seal TEXT NOT NULL, pages TEXT NOT NULL,
  verdict TEXT, receipt TEXT
);
CREATE UNIQUE INDEX recovery_active ON recovery_batches(machine) WHERE receipt IS NULL;
CREATE TABLE recovery_done (
  machine TEXT, session TEXT, sender TEXT, seq INTEGER, batch TEXT NOT NULL REFERENCES recovery_batches,
  PRIMARY KEY(machine,session,sender,seq)
);
CREATE TRIGGER recovery_pin_frame BEFORE DELETE ON relay_frames
WHEN OLD.dir='c2a' AND EXISTS(SELECT 1 FROM recovery_machines WHERE machine=OLD.machine_id)
 AND NOT EXISTS(SELECT 1 FROM recovery_done WHERE machine=OLD.machine_id AND session=OLD.session_id
 AND sender=OLD.recipient_id AND seq=OLD.seq)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER recovery_pin_queue BEFORE DELETE ON parked_frames
WHEN EXISTS(SELECT 1 FROM recovery_machines WHERE machine=OLD.machine_id)
 AND NOT EXISTS(SELECT 1 FROM recovery_done WHERE machine=OLD.machine_id AND session=OLD.session_id
 AND sender=OLD.sender_id AND seq=OLD.seq)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER recovery_pin_high BEFORE DELETE ON stream_hwm
WHEN OLD.dir='c2a' AND EXISTS(SELECT 1 FROM recovery_machines WHERE machine=OLD.machine_id)
BEGIN SELECT RAISE(IGNORE); END;
PRAGMA user_version=7;`;

const ticketHash = (ticket: string) => createHash('sha256').update(ticket).digest('hex');

function requireState(value: unknown): asserts value {
  if (!value) throw Error('Recovery held');
}

export function recoveryEnabled(db: Database) {
  const version = db.query('PRAGMA user_version').values()[0]![0];
  const count = db.query(`SELECT count(*) FROM sqlite_schema WHERE name IN
    ('recovery_machines','recovery_batches','recovery_done','recovery_active',
    'recovery_pin_frame','recovery_pin_queue','recovery_pin_high')`).values()[0]![0];
  requireState(version === 7 ? count === 7 : count === 0);
  return version === 7;
}

export function provision(db: Database, machine: string, pairing: string) {
  CutSchema.parse(['c2a-cut-v1', machine, pairing, 1, randomUUID()]);
  db.transaction(() => {
    if (!recoveryEnabled(db)) {
      requireState(db.query('PRAGMA user_version').values()[0]![0] === 6);
      db.exec(schema);
    }
    requireState(db.run(`INSERT INTO recovery_machines(machine,pairing,signing)
      SELECT device_id,?,sign_pub_key FROM devices WHERE device_id=? AND role='agent' AND revoked_at IS NULL`,
    [pairing, machine]).changes === 1);
  }).immediate();
}

type Batch = { identity: string; seal: string; pages: string; verdict: string | null; receipt: string | null };
type Lease = { machine: string; pairing: string; generation: number; ticket: string };
function unpack(row: Batch) {
  const cut = CutSchema.parse(JSON.parse(row.identity));
  const pages: string[] = JSON.parse(row.pages);
  requireState(Array.isArray(pages) && pages.every(p => typeof p === 'string'));
  requireState(createHash('sha256').update(cutManifest(cut, pages)).digest('hex') === row.seal);
  return { cut, pages, seal: row.seal };
}

export class Recovery {
  constructor(private db: Database, private now = Date.now) {}

  // Machine comes from the authenticated transport. The caller never picks
  // the next generation or the batch ID.
  take(machine: string, pairing: string): Lease {
    return this.db.transaction(() => {
      const ticket = randomUUID();
      const row = this.db.query<{ generation: number }, [string,string,string]>(`UPDATE recovery_machines
        SET ticket=?,generation=generation+1 WHERE machine=? AND pairing=? AND EXISTS (
          SELECT 1 FROM devices WHERE device_id=machine AND role='agent' AND sign_pub_key=signing AND revoked_at IS NULL
        ) RETURNING generation`).get(ticketHash(ticket), machine, pairing);
      requireState(row && Number.isSafeInteger(row.generation));
      return Object.freeze({ machine, pairing, ticket, generation: row.generation });
    }).immediate();
  }

  private check({ machine, pairing, generation, ticket }: Lease) {
    requireState(this.db.query(`SELECT 1 FROM recovery_machines JOIN devices ON device_id=machine
      WHERE machine=? AND pairing=? AND generation=? AND ticket=? AND signing=sign_pub_key AND revoked_at IS NULL AND role='agent'`)
      .get(machine, pairing, generation, ticketHash(ticket)));
  }

  next(lease: Lease) {
    return this.db.transaction(() => {
      this.check(lease);
      const { machine, pairing, generation } = lease;
      const saved = this.db.query<Batch, [string]>(
        'SELECT * FROM recovery_batches WHERE machine=? AND receipt IS NULL').get(machine);
      if (saved) {
        const result = unpack(saved);
        requireState(result.cut[1] === machine && result.cut[2] === pairing && result.cut[3] <= generation);
        return result;
      }
      const cut: Cut = ['c2a-cut-v1', machine, pairing, generation, randomUUID()];
      const usage = this.db.query<{ count: number; bytes: number }, [string]>(
        'SELECT count(*) AS count, COALESCE(sum(length(CAST(pages AS BLOB))),0) AS bytes FROM recovery_batches WHERE machine=?'
      ).get(machine);
      requireState(usage && usage.count < 1024 && usage.bytes < 64 * 1024 * 1024);
      const { pages, seal } = freeze(this.db, cut, true);
      requireState(usage.bytes + Buffer.byteLength(JSON.stringify(pages)) <= 64 * 1024 * 1024);
      this.db.run('INSERT INTO recovery_batches(id,machine,identity,seal,pages) VALUES(?,?,?,?,?)',
        [cut[4], machine, JSON.stringify(cut), seal, JSON.stringify(pages)]);
      return { cut, pages, seal };
    }).immediate();
  }

  private load(lease: Lease, cut: Cut, seal: string) {
    this.check(lease);
    const row = this.db.query<Batch, [string,string]>(
      'SELECT * FROM recovery_batches WHERE id=? AND machine=?').get(cut[4], lease.machine);
    requireState(row && row.identity === JSON.stringify(cut) && row.seal === seal &&
      cut[1] === lease.machine && cut[2] === lease.pairing && cut[3] <= lease.generation);
    return row;
  }

  page(lease: Lease, cut: Cut, seal: string, index: number) {
    return this.db.transaction(() => {
      const row = this.load(lease, cut, seal);
      const body = unpack(row).pages[index];
      requireState(body);
      return { index, body };
    }).immediate();
  }

  decide(lease: Lease, cut: Cut, seal: string): string {
    return this.db.transaction(() => {
      const row = this.load(lease, cut, seal);
      if (row.verdict !== null) return row.verdict;
      const rows = unpack(row).pages.flatMap(cutPage);
      const queue = new Map(rows.filter(r => r[0] === 'queue').map(r => [JSON.stringify(r.slice(1,4)), r]));
      const now = this.now();
      requireState(Number.isSafeInteger(now) && now >= 0);
      const decisions = [];
      for (const r of rows) {
        if (r[0] !== 'frame') continue;
        const [, session, sender, seq, nonce, ciphertext] = r;
        const coords = [lease.machine, session, sender, seq] as const;
        requireState(this.db.query(`SELECT 1 FROM relay_frames WHERE machine_id=? AND session_id=? AND
          recipient_id=? AND seq=? AND dir='c2a' AND nonce=? AND ciphertext=?`).get(...coords, nonce, ciphertext));
        const key = JSON.stringify([session,sender,seq]);
        const original = queue.get(key);
        queue.delete(key);
        const live = this.db.query<{state:string;expires_at:number},[string,string,string,number]>(
          'SELECT state,expires_at FROM parked_frames WHERE machine_id=? AND session_id=? AND sender_id=? AND seq=?').get(...coords);
        requireState(original ? live && live.expires_at === original[5] &&
          (original[4] === 'pending' || live.state === original[4]) : !live);
        let decision = live?.state ?? 'accepted';
        if (decision === 'pending') {
          decision = now >= live!.expires_at ? 'expired' : 'accepted';
          requireState(this.db.run(`UPDATE parked_frames SET state=?,settled_at=? WHERE machine_id=? AND
            session_id=? AND sender_id=? AND seq=? AND state='pending'`,
          [decision === 'accepted' ? 'delivered' : decision, now, ...coords]).changes === 1);
        }
        // A v1 online write or previous delivery cannot establish an outcome.
        requireState(['accepted','expired','recalled'].includes(decision));
        decisions.push(decision);
      }
      requireState(!queue.size);
      const verdict = JSON.stringify(decisions);
      this.db.run('UPDATE recovery_batches SET verdict=? WHERE id=?', [verdict, cut[4]]);
      return verdict;
    }).immediate();
  }

  confirm(lease: Lease, cut: Cut, seal: string, digest: string) {
    return this.db.transaction(() => {
      const row = this.load(lease, cut, seal);
      requireState(row.verdict !== null && createHash('sha256').update(row.verdict).digest('hex') === digest);
      if (row.receipt) return row.receipt;
      for (const r of unpack(row).pages.flatMap(cutPage)) {
        if (r[0] === 'frame') this.db.run('INSERT INTO recovery_done VALUES(?,?,?,?,?)',
          [lease.machine, r[1], r[2], r[3], cut[4]]);
      }
      const receipt = randomUUID();
      this.db.run('UPDATE recovery_batches SET receipt=? WHERE id=?', [receipt, cut[4]]);
      return receipt;
    }).immediate();
  }
}
