import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, generateSignKeyPair, sealJson, signDetached, sodiumReady } from '@trine/core/crypto';
import { coverageMessage, type Cut, type SenderFrame } from '@trine/core/protocol';
import { initializeReceiver, receive } from '../../../agent/src/super-agent/receiver.ts';
import { openWitness, provisionWitness } from '../../../agent/src/super-agent/witness-store.ts';
import { reconcile } from '../../../agent/src/super-agent/reconcile.ts';
import { review } from '../../../agent/src/review-recovery.ts';
import { Store } from './index.ts';
import { ParkedQueue } from './parked.ts';
import { provision, Recovery } from './recovery.ts';

async function fixture() {
  await sodiumReady();
  const relay = new Store(':memory:');
  const local = new Database(':memory:'), slots = new Database(':memory:');
  const slot = provisionWitness(slots), witness = openWitness(slots,slot);
  const signer = generateSignKeyPair();
  relay.registerDevice('m','agent',signer.publicKey);
  provision(relay.db,'m','pair');
  initializeReceiver(local,witness,'m','pair');
  const api = new Recovery(relay.db,()=>10);
  const agent = generateKeyPair();
  const peers = ['a','b'].map(deviceId => ({deviceId,box:generateKeyPair(),sign:generateSignKeyPair()}));
  const pending: SenderFrame[] = [];
  function append(seq:number,index=0,session='s',park=false) {
    const peer = peers[index]!;
    const box = sealJson({type:'input.send',sessionId:session,seq,dir:'c2a',ts:1,clientMsgId:'same',
      text:'synthetic'},agent.publicKey,peer.box.secretKey);
    expect(relay.appendRelayFrame({machineId:'m',senderDeviceId:peer.deviceId,recipientDeviceId:undefined,
      sessionId:session,seq,dir:'c2a',...box,createdAt:1,pushHint:null}).ok).toBe(true);
    if (park) new ParkedQueue(relay,10,256).park('m',session,seq,1,peer.deviceId);
    pending.push(['frame',session,peer.deviceId,seq,box.nonce,box.ciphertext]);
  }
  async function run(hook = (_op:string) => {}) {
    const frames = pending.slice();
    await receive(local,witness,async (body:any) => {
      const {op,cut,seal,pairing,generation,ticket} = body;
      const lease = {machine:'m',pairing,generation,ticket};
      const result = () => {
        switch(op) {
          case 'take': return api.take('m',pairing);
          case 'next': {
            const batch = api.next(lease);
            return {cut:batch.cut,seal:batch.seal,count:batch.pages.length};
          }
          case 'page': return api.page(lease,cut,seal,body.index);
          case 'decide': return JSON.parse(api.decide(lease,cut,seal));
          case 'confirm': return {receipt:api.confirm(lease,cut,seal,body.digest)};
          default: throw Error('unexpected request');
        }
      };
      const reply = result();
      hook(op);
      return reply;
    }, {machine:'m',pairing:'pair',agent,
      devices:peers.map(p => ({deviceId:p.deviceId,boxPubKey:p.box.publicKey,signPubKey:p.sign.publicKey,pairedAt:1})),
      signatures:async (cut:Cut) => new Map(peers.map(p => [p.deviceId,signDetached(
        coverageMessage(cut,agent.publicKey,p.deviceId,p.box.publicKey,frames.filter(f=>f[2]===p.deviceId)),
        p.sign.secretKey)]))});
    pending.splice(0,frames.length);
  }
  const dbs = [relay.db,local,slots] as const;
  const audit = (pin?:string) => {
    const before = dbs.map(db=>db.serialize());
    const report = reconcile(...dbs,slot,pin);
    expect(dbs.map(db=>db.serialize())).toEqual(before);
    return report;
  };
  return {relay,local,slots,slot,dbs,peers,agent,signer,append,run,audit,pending,
    close() { local.close(); slots.close(); relay.close(); }};
}

for (const lost of ['decide','confirm']) test('offline evidence after lost '+lost,async () => {
  const f = await fixture();
  try {
    f.append(1);
    await expect(f.run(op=>{ if (op===lost) throw Error('lost'); })).rejects.toThrow('lost');
    const partial = f.audit();
    expect(partial.reports[0]!.gaps).toContain('receipt-missing');
    expect(partial.reports[0]!.attempts[0]!.receiver).toBe(lost==='confirm'?'accepted':null);
    await f.run();
    const complete = f.audit(partial.fingerprint);
    expect(complete.continuity).toBe('changed');
    expect(complete.reports[0]!.gaps).toEqual([]);
    expect(complete.reports[0]!.attempts[0]!.effect).toBe('unknown');
    expect(f.audit(complete.fingerprint).continuity).toBe('matches-anchor');
    f.relay.db.run('UPDATE recovery_batches SET verdict=?,receipt=?',['["expired"]',crypto.randomUUID()]);
    expect(f.audit().reports[0]!.gaps).toEqual(['verdict-conflict','receipt-conflict']);
    f.relay.db.exec('UPDATE recovery_batches SET verdict=NULL');
    expect(f.audit().reports[0]!.gaps).toContain('verdict-missing');
    f.slots.exec('DELETE FROM witnesses');
    expect(f.audit().continuity).toBe('witness-gap');
  } finally { f.close(); }
});

test('owner follow-up is append only, evidence reopens without dispatch or mutation',async () => {
  const f = await fixture();
  const root = mkdtempSync(join(tmpdir(),'review-'));
  try {
    const history = join(root,'history');
    mkdirSync(history,{mode:0o700});
    f.append(1); f.append(2);
    await f.run();
    const pin = f.audit().fingerprint;
    const args = [root,f.slot,pin,history];
    const save = () => f.dbs.forEach((db,i) => writeFileSync(join(root,['relay','receiver','witness'][i]+'.sqlite'),
      db.serialize(),{mode:0o600}));
    save();
    const first = review(args);
    if (!('followup' in first)) throw Error('missing report');
    expect(first.continuity).toBe('matches-anchor');
    const id = first.followup[0]!.attempt;
    const record = [...args,id,first.revision,'stop-followup'];
    expect(review(record).held).toBe(true);
    expect(()=>review(record)).toThrow();
    expect(review(args)).toMatchObject({followup:[{status:'stop-followup'},{status:'open'}]});
    writeFileSync(join(root,'observations.json'),JSON.stringify([{attempt:id,result:'observed',evidence:'a'.repeat(64)}]),
      {mode:0o600});
    const again = review(args);
    if (!('followup' in again)) throw Error('missing report');
    expect(again.followup[0]!.status).toBe('open');
    expect(again.history.length).toBe(1);
    expect(again.held).toBe(true);
    expect(f.audit().fingerprint).toBe(pin);
  } finally { f.close(); rmSync(root,{recursive:true,force:true}); }
});

test('two senders, skipped numbers, pagination, queue and later writes retain independent attempts',async () => {
  const f = await fixture();
  try {
    f.append(1);
    await f.run();
    f.append(2); f.append(3,0,'s',true); f.append(2,1);
    for (let i=5;i<=135;i++) f.append(i);
    let pages = 0;
    await f.run(op=>{
      if (op==='page') {
        if (++pages===1) f.append(136);
        expect(f.local.query('SELECT seq FROM cursors').values()).toEqual([[1]]);
      }
    });
    expect(pages).toBeGreaterThan(1);
    expect(f.local.query('SELECT sender,seq FROM inbox ORDER BY rowid LIMIT 3').values())
      .toEqual([['a',1],['a',2],['a',3]]);
    expect(f.local.query('SELECT sender,seq FROM cursors ORDER BY sender').values()).toEqual([['a',135],['b',2]]);
    await f.run();
    await f.run();
    const report = f.audit();
    expect(report.reports.map(r=>r.attempts.length)).toEqual([1,134,1,0]);
    expect(report.reports.every(r=>!r.gaps.length)).toBe(true);
    expect(report.held).toBe(true);
  } finally { f.close(); }
});

for (const legacy of [false,true]) test('unproven scope or shared history holds whole cut '+legacy, async () => {
  const f = await fixture();
  try {
    f.append(1); f.append(1,1,'other');
    if (legacy) {
      f.relay.db.exec("UPDATE relay_frames SET recipient_id='' WHERE session_id='other'");
    } else f.pending.pop();
    await expect(f.run()).rejects.toThrow();
    expect(f.local.query('SELECT * FROM cursors').values()).toEqual([]);
    expect(f.relay.db.query('SELECT 1 FROM recovery_batches WHERE verdict IS NULL').values()).toEqual([[1]]);
  } finally { f.close(); }
});

test('a delayed response cannot answer a different protected request',async () => {
  const { recoveryTransport } = await import('../../../agent/src/super-agent/receiver.ts');
  let previous: string | undefined;
  const server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    const {requestId} = await req.json() as {requestId:string};
    const response = Response.json({requestId:previous ?? requestId,result:['accepted']});
    previous = requestId;
    return response;
  }});
  try {
    const request = recoveryTransport(String(server.url),'synthetic',new AbortController().signal);
    expect(await request({op:'decide'})).toEqual(['accepted']);
    await expect(request({op:'decide'})).rejects.toThrow('Reception held');
    const offline = recoveryTransport(String(server.url),'synthetic',AbortSignal.abort());
    await expect(offline({op:'take'})).rejects.toThrow();
  } finally { server.stop(true); }
});

test('signed sender history links pending ciphertext without assuming delivery or execution',async () => {
  const { SenderJournal } = await import('../../../web/src/lib/sender-journal.ts');
  const { MemoryKv } = await import('../../../web/src/lib/adapters.ts');
  const f = await fixture();
  try {
    const peer = f.peers[0]!;
    const pins = {device:'a',boxKey:peer.box.publicKey,agentKey:f.agent.publicKey};
    const kv = new MemoryKv();
    const journal = new SenderJournal(kv,{...pins,signer:peer.sign,agentSigner:f.signer.publicKey,
      machine:'m',pairing:'pair'},true);
    f.append(1);
    const [,sessionId,,seq,nonce,ciphertext] = f.pending[0]!;
    journal.retain({type:'relay',machineId:'m',sessionId,seq,nonce,ciphertext});
    journal.retain({type:'relay',machineId:'m',sessionId,seq:2,nonce:'n',ciphertext:'synthetic'});
    const value = kv.get(JSON.stringify(['c2a-journal','m','a']));
    const entry = {...pins,signer:peer.sign.publicKey,value};
    const audit = () => reconcile(...f.dbs,f.slot,undefined,undefined,[entry]);
    expect(audit().reports.map(r=>r.gaps)).toEqual([['outside-cut'],['sender-only']]);
    await f.run();
    const result = audit();
    expect(result.senderPending).toEqual(result.reports.flatMap(r=>r.attempts.map(a=>a.attempt)));
    expect(JSON.stringify(result)).not.toContain(ciphertext);
    expect(JSON.stringify(result)).not.toContain(peer.sign.publicKey);
    entry.signer = f.peers[1]!.sign.publicKey;
    expect(audit).toThrow();
  } finally { f.close(); }
});
