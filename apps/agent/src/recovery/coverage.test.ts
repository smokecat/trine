import { expect, test } from 'bun:test';
import { generateKeyPair, generateSignKeyPair, sealJson, signDetached, sodiumReady } from '@trine/core/crypto';
import { coverageMessage, type Cut, type SenderFrame } from '@trine/core/protocol';
import { verifyCoverage } from './coverage.ts';

test('sender evidence binds the exact cut including silent devices and missing middle frames', async () => {
  await sodiumReady();
  const agent = generateKeyPair();
  const sender = generateKeyPair();
  const sign = generateSignKeyPair();
  const silent = generateSignKeyPair();
  const cut: Cut = ['c2a-cut-v1','machine','pair',1,crypto.randomUUID()];
  const devices = [
    { deviceId: 'phone', boxPubKey: sender.publicKey, signPubKey: sign.publicKey, pairedAt: 1 },
    { deviceId: 'tablet', boxPubKey: generateKeyPair().publicKey, signPubKey: silent.publicKey, pairedAt: 2 },
  ];
  const frames = [1,2,3].map((seq): SenderFrame => {
    const box = sealJson({ type: 'input.send', dir: 'c2a', sessionId: 's', seq, ts: 100,
      clientMsgId: 'id' + seq, text: 'synthetic' }, agent.publicKey, sender.secretKey);
    return ['frame','s','phone',seq,box.nonce,box.ciphertext];
  });
  const signatures = new Map(devices.map((peer,i) => [peer.deviceId, signDetached(
    coverageMessage(cut,agent.publicKey,peer.deviceId,peer.boxPubKey,i ? [] : frames),
    i ? silent.secretKey : sign.secretKey)]));
  const source = { machine: 'machine', pairing: 'pair', agent, devices, signatures: async () => signatures };
  expect(await verifyCoverage(source,cut,frames)).toBe(true);
  expect(await verifyCoverage(source,cut,[frames[0]!,frames[2]!])).toBe(false);
  expect(await verifyCoverage(source,[...cut.slice(0,4),crypto.randomUUID()] as Cut,frames)).toBe(false);
  expect(await verifyCoverage({ ...source, devices: [devices[0]!, devices[0]!] },cut,frames)).toBe(false);
  const wrong: SenderFrame = [...frames[0]!];
  wrong[1] = 'other';
  signatures.set('phone', signDetached(coverageMessage(cut,agent.publicKey,'phone',sender.publicKey,[wrong]),sign.secretKey));
  expect(await verifyCoverage(source,cut,[wrong])).toBe(false);
  signatures.delete('tablet');
  expect(await verifyCoverage(source,cut,frames)).toBe(false);
});
