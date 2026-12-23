import { expect, test } from 'bun:test';
import { SideRequestSchema, SideReplySchema } from '../protocol/side-chat.ts';
import { generateKeyPair, sealJson, sodiumReady } from './box.ts';
import { openLive, sealLive } from './live.ts';

test('live envelopes bind machine and recipient and cannot cross channels or directions', async () => {
  await sodiumReady();
  const a = generateKeyPair();
  const b = generateKeyPair();
  const route = { machineId: 'm', deviceId: 'c' };
  const request = { type: 'side.hello', id: crypto.randomUUID() } as const;
  const frame = sealLive(route, request, a.publicKey, b.secretKey);
  const read = (f: typeof frame) => openLive(f, b.publicKey, a.secretKey);
  expect(SideRequestSchema.parse(read(frame))).toEqual(request);
  expect(SideReplySchema.safeParse(read(frame)).success).toBe(false);
  expect(read({ ...frame, machineId: 'other' })).toBeUndefined();
  expect(read({ ...frame, deviceId: 'other' })).toBeUndefined();
  expect(read({ ...frame, ciphertext: 'invalid' })).toBeUndefined();
  expect(read({ ...frame, ...sealJson(request, a.publicKey, b.secretKey) })).toBeUndefined();
});
