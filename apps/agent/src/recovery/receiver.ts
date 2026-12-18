import { signDetached } from '@trine/core/crypto';
import { verifyCoverage, type Coverage } from './coverage.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import {
  RecoveryReply, recoveryPath, cutPage, cutLimit, registrationMessage, pageLimit, CutSchema, RecoveryLease, RecoveryHeader,
  RecoveryPage, RecoveryReceipt, RecoveryDecisions, type Cut,
} from '@trine/core/protocol';
import { stage } from './stage.ts';
import type { Witness } from './witness-store.ts';

function hold(ok: unknown): asserts ok {
  if (!ok) throw Error('Reception held');
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Local = { machine: string; pairing: string; epoch: string; generation: number };
type Pending = { identity: string; seal: string; verdict: string | null };
type Transport = (body: unknown) => Promise<unknown>;

// One dedicated database and independently provisioned witness per identity.
// Never infer a fresh enrollment from empty storage during recovery.
export function initializeReceiver(db: Database, witness: Witness, machine: string, pairing: string) {
  CutSchema.parse(['c2a-cut-v1', machine, pairing, 1, randomUUID()]);
  db.transaction(() => {
    hold(witness.current() === null && !db.query('SELECT 1 FROM sqlite_schema').get());
    db.exec(`CREATE TABLE receiver(machine TEXT,pairing TEXT,epoch TEXT,generation INTEGER);
      CREATE TABLE batches(id TEXT PRIMARY KEY,identity TEXT,seal TEXT,verdict TEXT,receipt TEXT);
      CREATE UNIQUE INDEX unresolved ON batches((1)) WHERE receipt IS NULL;
      CREATE TABLE attestations(batch TEXT,sender TEXT,signature TEXT,PRIMARY KEY(batch,sender));
      CREATE TABLE inbox(session TEXT,sender TEXT,seq INTEGER,batch TEXT,decision TEXT,
        PRIMARY KEY(session,sender,seq));
      CREATE TABLE cursors(session TEXT,sender TEXT,seq INTEGER,PRIMARY KEY(session,sender));
      CREATE TABLE staged_cuts(id TEXT PRIMARY KEY,identity TEXT NOT NULL,seal TEXT NOT NULL);
      CREATE TABLE staged_pages(id TEXT,page INTEGER,body TEXT NOT NULL,PRIMARY KEY(id,page));`);
    db.run('INSERT INTO receiver VALUES(?,?,?,0)', [machine,pairing,randomUUID()]);
    hold(witness.compareAndSwap(null, checkpoint(db)) === true);
  }).immediate();
}

export function checkpoint(db: Database) {
  const digest = createHash('sha256').update('receiver-v1');
  for (const table of ['receiver','batches','attestations','inbox','cursors','staged_cuts','staged_pages']) {
    digest.update(table);
    const query = db.query('SELECT * FROM ' + table + ' ORDER BY rowid');
    try {
      for (const row of query.iterate()) digest.update(JSON.stringify(row));
    } finally { query.finalize(); }
  }
  return digest.digest('hex');
}

// Only trusted machine code can verify complete coverage against independent
// sender evidence and authenticate the frames. No default verifier exists.
export async function receive(db: Database, witness: Witness, request: Transport,
  coverage: Coverage) {
  const local = db.query<Local, []>('SELECT * FROM receiver').get();
  hold(local);
  const { machine, pairing } = local;
  hold(coverage.machine === machine && coverage.pairing === pairing);
  let previous = checkpoint(db);
  const write = (change: () => void, verifyOnly = false) => db.transaction(() => {
    hold(checkpoint(db) === previous && witness.current() === previous);
    change();
    const next = checkpoint(db);
    if (verifyOnly) {
      // A resumed stage must match the witnessed pages exactly. The durable
      // witness rejects a compare-and-swap that repeats the same head.
      hold(next === previous && witness.current() === previous);
      return;
    }
    hold(witness.compareAndSwap(previous, next) === true);
    previous = next;
  }).immediate();
  hold(witness.current() === previous);
  const grant = RecoveryLease.parse(await request({ op: 'take', pairing }));
  hold(grant.machine === machine && grant.pairing === pairing && grant.generation > local.generation);
  const lease = { pairing, generation: grant.generation, ticket: grant.ticket };
  write(() => db.run('UPDATE receiver SET generation=?', [grant.generation]));
  const pending = db.query<Pending, []>('SELECT * FROM batches WHERE receipt IS NULL').get();
  async function acknowledge(cut: Cut, seal: string, verdict: string) {
    const { receipt } = RecoveryReceipt.parse(await request({
      op: 'confirm', ...lease, cut, seal, digest: hash(verdict),
    }));
    write(() => hold(db.run('UPDATE batches SET receipt=? WHERE id=? AND receipt IS NULL',
      [receipt, cut[4]]).changes === 1));
    return receipt;
  }
  if (pending?.verdict) return acknowledge(CutSchema.parse(JSON.parse(pending.identity)), pending.seal, pending.verdict);

  const { cut, seal, count } = RecoveryHeader.parse(await request({ op: 'next', ...lease }));
  hold(cut[1] === machine && cut[2] === pairing && cut[3] <= lease.generation);
  const identity = JSON.stringify(cut);
  hold(!pending || (pending.identity === identity && pending.seal === seal));
  const pages: string[] = [];
  let bytes = 0;
  for (let index = 0; index < count; index++) {
    const page = RecoveryPage.parse(await request({ op: 'page', ...lease, cut, seal, index }));
    bytes += Buffer.byteLength(page.body);
    hold(index === page.index && bytes <= cutLimit);
    pages.push(page.body);
  }
  write(() => {
    stage(db, cut, seal, pages);
    if (!pending) db.run('INSERT INTO batches VALUES(?,?,?,NULL,NULL)', [cut[4], identity, seal]);
  }, !!pending);
  const signatures = new Map(await coverage.signatures([...cut]));
  hold(await verifyCoverage({ ...coverage, signatures: async () => signatures }, cut, pages.flatMap(cutPage)));
  const rows = pages.flatMap(cutPage);
  const frames = rows.filter(r => r[0] === 'frame');
  const upper = new Map(rows.filter(r => r[0] === 'high').map(r => [JSON.stringify([r[1],r[2]]), r[3]]));
  const highs = new Map<string, number>();
  for (const [, session, sender, seq] of frames) {
    const key = JSON.stringify([session,sender]);
    const prior = highs.get(key) ?? db.query<{seq:number},[string,string]>(
      'SELECT seq FROM cursors WHERE session=? AND sender=?').get(session,sender)?.seq ?? 0;
    hold(sender && seq > prior);
    highs.set(key, seq);
  }
  for (const [key, last] of highs) hold(upper.get(key) === last);
  for (const [session, sender, last] of db.query('SELECT session,sender,seq FROM cursors').values()) {
    const key = JSON.stringify([session,sender]);
    hold(upper.get(key) === (highs.get(key) ?? last));
  }
  for (const key of upper.keys()) {
    if (highs.has(key)) continue;
    const [session, sender] = JSON.parse(key);
    hold(db.query('SELECT 1 FROM cursors WHERE session=? AND sender=?').get(session,sender));
  }
  hold(checkpoint(db) === previous && witness.current() === previous);
  const decisions = RecoveryDecisions.parse(await request({ op: 'decide', ...lease, cut, seal }));
  hold(decisions.length === frames.length);
  const verdict = JSON.stringify(decisions);
  write(() => {
    for (const [sender,signature] of signatures) {
      db.run('INSERT INTO attestations VALUES(?,?,?)', [cut[4],sender,signature]);
    }
    frames.forEach(([, session, sender, seq], i) => {
      db.run('INSERT INTO inbox VALUES(?,?,?,?,?)', [session,sender,seq,cut[4],decisions[i]!]);
      db.run(`INSERT INTO cursors VALUES(?,?,?) ON CONFLICT(session,sender)
        DO UPDATE SET seq=excluded.seq`, [session,sender,seq]);
    });
    hold(db.run('UPDATE batches SET verdict=? WHERE id=? AND verdict IS NULL', [verdict,cut[4]]).changes === 1);
  });
  return acknowledge(cut, seal, verdict);
}

export function recoveryTransport(origin: string, token: string, signal: AbortSignal): Transport {
  const url = new URL(recoveryPath, origin);
  hold(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  return async body => {
    const requestId = randomUUID();
    const reply = await fetch(url, { method: 'POST', redirect: 'error', signal: deadline,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ requestId, body }) });
    hold(reply.ok && reply.body);
    const reader = reply.body.getReader();
    const data = Buffer.alloc(pageLimit * 2 + 4096);
    let used = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (used + value.length > data.length) { await reader.cancel(); throw Error('Oversized response'); }
      data.set(value, used);
      used += value.length;
    }
    const response = RecoveryReply.parse(JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used))));
    hold(response.requestId === requestId);
    return response.result;
  };
}

// A relay confirmation alone cannot clear a sender's retained history.
// An authenticated sender may requery its own registration after reply loss.
export function registrationProof(db: Database, witness: Witness, cut: Cut, sender: string, signingKey: string) {
  return db.transaction(() => {
    hold(witness.current() === checkpoint(db));
    const proof = db.query<{signature:string},[string,string]>(`SELECT signature FROM attestations
      JOIN batches ON id=batch WHERE identity=? AND sender=? AND verdict IS NOT NULL AND receipt IS NOT NULL`)
      .get(JSON.stringify(cut), sender);
    hold(proof);
    return signDetached(registrationMessage(cut, proof.signature), signingKey);
  }).immediate();
}
