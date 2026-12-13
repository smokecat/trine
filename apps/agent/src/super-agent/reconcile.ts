import { verifyDetached } from '@trine/core/crypto';
import { z } from 'zod';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { cutLimit, rowLimit, CutSchema, cutManifest, cutPage, RecoveryDecisions, RecoveryReceipt } from '@trine/core/protocol';
import { checkpoint } from './receiver.ts';

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function check(value: unknown): asserts value {
  if (!value) throw Error('Invalid recovery evidence');
}

type Batch = { id: string; identity: string; seal: string; verdict: string | null; receipt: string | null };
type RelayBatch = Batch & { pages: string };
type Observation = { result: 'unknown' | 'observed' | 'conflict'; evidence: string };

// The owner supplies public pairing pins independently of the signed KV
// exports. Never import signing secrets or modify the sender's retained prefix.
const journal = z.strictObject({
  device:z.string().min(1), agentKey:z.string().min(1), boxKey:z.string().min(1),
  signer:z.string().min(1), value:z.string().max(cutLimit * 2 + 1024),
});
function senderEvidence(raw: unknown, machine: string, pairing: string, signing: string) {
  const devices = new Set<string>();
  const frames = [];
  for (const entry of z.array(journal).parse(raw)) {
    const {device,agentKey,boxKey,signer,value} = entry;
    check(!devices.has(device));
    devices.add(device);
    const [body,signature] = z.tuple([z.string(),z.string()]).parse(JSON.parse(value));
    check(Buffer.byteLength(body) <= cutLimit && verifyDetached(body,signature,signer));
    const [binding,state] = z.tuple([z.string(),z.object({pending:z.array(z.tuple([
      z.literal('frame'),z.string().max(256),z.literal(device),z.int().positive(),z.string().min(1),z.string().min(1),
    ])).max(rowLimit)})]).parse(JSON.parse(body));
    const key = JSON.stringify(['c2a-journal',machine,device]);
    check(binding === JSON.stringify([key,pairing,agentKey,signing,boxKey,signer]));
    frames.push(...state.pending);
  }
  return frames;
}

// Only closed, independent snapshots. Never call Store, receive, take a lease,
// open an executor, or initialize a missing witness while inspecting evidence.
export function reconcile(relay: Database, local: Database, slots: Database, slot: string,
  anchor?: string, observations: ReadonlyMap<string, Observation> = new Map(), journals: unknown = []) {
  const identities = local.query<{machine:string; pairing:string},[]>('SELECT * FROM receiver').all();
  check(identities.length === 1);
  const { machine, pairing } = identities[0]!;
  const head = checkpoint(local);
  const witness = slots.query<{head:string},[string]>('SELECT head FROM witnesses WHERE id=?').get(slot)?.head;
  const domain = relay.query<{pairing:string; signing:string; generation:number},[string]>(
    'SELECT pairing,signing,generation FROM recovery_machines WHERE machine=?').get(machine);
  check(domain && domain.pairing === pairing && domain.signing);
  const pending = senderEvidence(journals,machine,pairing,domain.signing);
  const remote = relay.query<RelayBatch,[string]>(
    'SELECT id,identity,seal,verdict,receipt,pages FROM recovery_batches WHERE machine=? ORDER BY rowid LIMIT 1025'
  ).all(machine);
  const saved = local.query<Batch,[]>('SELECT * FROM batches ORDER BY rowid LIMIT 1025').all();
  check(remote.length <= 1024 && saved.length <= 1024);
  const done = relay.query('SELECT batch,session,sender,seq FROM recovery_done WHERE machine=? ORDER BY rowid').values(machine);
  // Include live evidence outside the frozen cut. In particular a recall or
  // a later frame must reopen a review even before the next lease is taken.
  const retained = relay.query(`SELECT session_id,recipient_id,seq,nonce,ciphertext
    FROM relay_frames WHERE machine_id=? AND dir='c2a' ORDER BY session_id,recipient_id,seq`).values(machine);
  const queue = relay.query(`SELECT session_id,sender_id,seq,state,expires_at,settled_at
    FROM parked_frames WHERE machine_id=? ORDER BY session_id,sender_id,seq`).values(machine);
  const highs = relay.query(`SELECT session_id,recipient_id,max_seq
    FROM stream_hwm WHERE machine_id=? AND dir='c2a' ORDER BY session_id,recipient_id`).values(machine);
  const fingerprint = digest(['recovery-snapshot-v1',machine,pairing,domain,head,slot,witness,
    digest(journals),remote.map(row => digest(row)),done,retained.map(row => digest(row)),queue,highs]);
  const continuity = !witness || witness !== head ? 'witness-gap'
    : !anchor ? 'unverified' : anchor === fingerprint ? 'matches-anchor' : 'changed';
  const byId = new Map(remote.map(row => [row.id,row]));
  const batches = new Map(saved.map(row => [row.id,row]));
  const registered = new Set(done.map(row => JSON.stringify(row)));
  const inbox = new Set(local.query('SELECT batch,session,sender,seq,decision FROM inbox').values()
    .map(row => JSON.stringify(row)));
  const coordinates = new Set<string>();
  const signature = domain.signing;
  const identify = (frame: unknown) => digest(['recovery-attempt-v1',machine,pairing,signature,frame]);
  const senderPending = pending.map(identify);
  const seen = new Set<string>();
  const reports = [];
  for (const id of new Set([...batches.keys(),...byId.keys()])) {
    const a = batches.get(id), b = byId.get(id);
    const gaps = new Set<string>();
    if (!a) gaps.add('receiver-missing');
    if (!b) gaps.add('relay-missing');
    function inspect(row: Batch, pages: string[]) {
      const cut = CutSchema.parse(JSON.parse(row.identity));
      check(cut[1] === machine && cut[2] === pairing && cut[4] === id);
      check(createHash('sha256').update(cutManifest(cut,pages)).digest('hex') === row.seal);
      const frames = pages.flatMap(cutPage).filter(r => r[0] === 'frame');
      const verdict = row.verdict === null ? null : RecoveryDecisions.parse(JSON.parse(row.verdict));
      check(!verdict || verdict.length === frames.length);
      if (row.receipt !== null) RecoveryReceipt.parse({receipt:row.receipt});
      return { frames, verdict };
    }
    const staged = local.query<{page:number;body:string},[string]>(
      'SELECT page,body FROM staged_pages WHERE id=? ORDER BY page').all(id);
    if (a) {
      check(staged.every((p,i) => p.page === i));
      check(local.query('SELECT 1 FROM staged_cuts WHERE id=? AND identity=? AND seal=?').get(id,a.identity,a.seal));
    }
    const left = a && inspect(a,staged.map(p => p.body));
    const right = b && inspect(b,JSON.parse(b.pages));
    if (a && b && (a.identity !== b.identity || a.seal !== b.seal)) gaps.add('cut-conflict');
    for (const field of ['verdict','receipt'] as const) {
      if (a?.[field] == null || b?.[field] == null) gaps.add(field + '-missing');
      if (a?.[field] != null && b?.[field] != null && a[field] !== b[field]) gaps.add(field + '-conflict');
    }
    const attempts = new Map<string,{attempt:string; receiver:string|null; relay:string|null;
      effect:string; evidence?:string}>();
    for (const [side,data] of [['receiver',left],['relay',right]] as const) {
      data?.frames.forEach((frame,i) => {
        const [,session,sender,seq] = frame;
        const key = [id,session,sender,seq];
        const decision = data.verdict?.[i] ?? null;
        if (!sender) gaps.add('unattributed');
        if (side === 'receiver' && decision && !inbox.delete(JSON.stringify([...key,decision])))
          gaps.add('inbox-missing');
        if (side === 'relay' && b?.receipt && !registered.delete(JSON.stringify(key))) gaps.add('registration-missing');
        const attempt = identify(frame);
        const observation = observations.get(attempt);
        const item = attempts.get(attempt) ?? {attempt,receiver:null,relay:null,
          effect:observation?.result ?? 'unknown',evidence:observation?.evidence};
        item[side] = decision;
        attempts.set(attempt,item);
      });
    }
    for (const item of attempts.values()) {
      if (seen.has(item.attempt)) gaps.add('repeated-attempt');
      seen.add(item.attempt);
    }
    for (const frame of (left ?? right)!.frames) {
      const key = JSON.stringify(frame.slice(1,4));
      if (coordinates.has(key)) gaps.add('repeated-coordinate');
      coordinates.add(key);
    }
    reports.push({batch:digest(id),gaps:[...gaps],attempts:[...attempts.values()]});
  }
  const unbatched = retained.filter(row => !seen.has(identify(['frame',...row])));
  if (unbatched.length) {
    reports.push({batch:null,gaps:['outside-cut'],attempts:unbatched.map(row => {
      const attempt = identify(['frame',...row]);
      const observation = observations.get(attempt);
      return {attempt,receiver:null,relay:null,effect:observation?.result ?? 'unknown',evidence:observation?.evidence};
    })});
  }
  for (const row of unbatched) seen.add(identify(['frame',...row]));
  const missing = senderPending.filter(id=>!seen.has(id));
  if (missing.length) {
    reports.push({batch:null,gaps:['sender-only'],attempts:missing.map(attempt => {
      const observation = observations.get(attempt);
      return {attempt,receiver:null,relay:null,effect:observation?.result ?? 'unknown',evidence:observation?.evidence};
    })});
  }
  for (const row of retained) coordinates.add(JSON.stringify(row.slice(0,3)));
  const unmatched = registered.size + inbox.size +
    queue.filter(row=>!coordinates.has(JSON.stringify(row.slice(0,3)))).length;
  const revision = digest([fingerprint,continuity,unmatched,reports]);
  return { held:true, fingerprint, continuity, unmatched, revision, senderPending, reports };
}
