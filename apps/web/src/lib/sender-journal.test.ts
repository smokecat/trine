import { test, expect } from 'bun:test';
import { generateSignKeyPair, generateKeyPair, signDetached, sodiumReady } from '@trine/core/crypto';
import { coverageMessage, type Cut } from '@trine/core/protocol';
import { MemoryKv } from './adapters.ts';
import { SenderJournal } from './sender-journal.ts';

test('sender history survives reload and only signed registration releases its exact prefix', async () => {
  await sodiumReady();
  const machine = generateSignKeyPair();
  const id = { machine: 'm', device: 'phone', pairing: 'pair', agentSigner: machine.publicKey,
    agentKey: generateKeyPair().publicKey, boxKey: generateKeyPair().publicKey, signer: generateSignKeyPair() };
  const kv = new MemoryKv();
  const cut: Cut = ['c2a-cut-v1','m','pair',1,crypto.randomUUID()];
  const next: Cut = ['c2a-cut-v1','m','pair',2,crypto.randomUUID()];
  const frame = { type: 'relay' as const, machineId: 'm', nonce: 'n', ciphertext: 'c', seq: 1 };
  expect(() => new SenderJournal(kv,id)).toThrow();
  const writer = new SenderJournal(kv,id,true);
  writer.retain(frame);
  const proof = writer.sign(cut);
  writer.retain({...frame,seq:2});
  const recovered = new SenderJournal(kv,id);
  expect(recovered.sign(cut)).toBe(proof);
  expect(() => recovered.sign(next)).toThrow();
  expect(() => recovered.confirm(cut,proof)).toThrow();
  const receipt = signDetached(JSON.stringify(['trine-registration-v1',cut,proof]),machine.secretKey);
  recovered.confirm(cut,receipt);
  recovered.confirm(cut,receipt);
  expect(recovered.sign(next)).toBe(signDetached(coverageMessage(next,id.agentKey,id.device,id.boxKey,
    [['frame','','phone',2,'n','c']]),id.signer.secretKey));
  expect(() => new SenderJournal(kv,{...id,pairing:'changed'})).toThrow();
  expect(() => new SenderJournal(kv,id,true)).toThrow();
});

test('journal storage failure prevents transmission and a lost send cannot be renumbered implicitly', async () => {
  await sodiumReady();
  const id = { machine: 'm', device: 'phone', pairing: 'pair', agentSigner: generateSignKeyPair().publicKey,
    agentKey: generateKeyPair().publicKey, boxKey: generateKeyPair().publicKey, signer: generateSignKeyPair() };
  const kv = new MemoryKv();
  const sender = new SenderJournal(kv,id,true);
  const frame = { type: 'relay' as const, machineId: 'm', nonce: 'n', ciphertext: 'c', seq: 1 };
  let sends = 0;
  expect(() => sender.send(frame,()=>{ sends++; throw Error('lost'); })).toThrow();
  expect(() => new SenderJournal(kv,id).send(frame,()=>{ sends++; })).toThrow();
  kv.set = () => { throw Error('quota'); };
  expect(() => sender.send({...frame,seq:2},()=>{ sends++; })).toThrow();
  expect(sends).toBe(1);
});
