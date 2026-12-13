import { expect, test } from 'bun:test';
import { PushChannel } from './push.ts';
import { FakeClock } from './test-utils.ts';
import { decodeTransportFrame, encodeTransportFrame, type TransportFrame } from '@trine/core/protocol';

test('subscription acknowledgements are scoped to a request and a connection', async () => {
  const clock = new FakeClock();
  const frames: TransportFrame[] = [];
  const push = new PushChannel(clock, () => crypto.randomUUID(), frame => {
    frames.push(decodeTransportFrame(encodeTransportFrame(frame)));
    return true;
  });
  const first = push.request({ op: 'config' });
  const second = push.request({ op: 'config' });
  const request = frames[1];
  if (request?.type !== 'push.request') throw new Error('expected request');
  push.receive({ type: 'push.state', requestId: request.requestId, muted: [], publicKey: 'key', version: null });
  expect((await second).publicKey).toBe('key');
  push.close();
  await expect(first).rejects.toThrow('不可用');
  expect(clock.pending).toBe(0);
  const timeout = push.request({ op: 'unsubscribe' }).catch((error: Error) => error.message);
  await clock.advance(5000);
  expect(await timeout).toContain('不可用');
  expect(clock.pending).toBe(0);
});
