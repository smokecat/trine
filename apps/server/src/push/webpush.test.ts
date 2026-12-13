import { expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import type { WebPushAction } from '@trine/core/protocol';
import { Store } from '../store/index.ts';
import { WebPushService, allowedEndpoint } from './webpush.ts';

const event = { machineId: 'machine', sessionId: 'private-session', hint: 'run_done', at: 1 } as const;
const subscription = {
  endpoint: 'https://fcm.googleapis.com/send/test',
  keys: { auth: randomBytes(16).toString('base64url'), p256dh: generateVAPIDKeys().publicKey },
};

function setup() {
  const store = new Store();
  store.registerDevice('phone', 'client', 'synthetic');
  const posts: string[] = [];
  let status = 201;
  const push = new WebPushService(store, async details => {
    posts.push(details.body!.toString('hex'));
    if (!status) throw new Error('timeout');
    return status;
  }, 'mailto:ops@example.org', '');
  const request = (action: WebPushAction, version: string | null = null) =>
    push.handle('phone', { type: 'push.request', action, version, requestId: randomUUID() });
  const { publicKey } = request({ op: 'config' });
  const subscribe = { op: 'subscribe', subscription, publicKey } as const;
  const state = request(subscribe);
  expect(state.error).toBeUndefined();
  expect(state.version).toBeTruthy();
  const deliver = (probe = (_id: string) => false) => push.deliver('phone', event, probe);
  return { store, push, posts, request, subscribe, state, deliver, setStatus: (n: number) => { status = n; } };
}

test('restricted HTTPS endpoints', () => {
  for (const host of ['localhost', '127.0.0.1', 'fcm.googleapis.com.example.org','user@fcm.googleapis.com','[::1]','fcm.googleapis.com:81'])
    expect(allowedEndpoint('https://' + host)).toBe(false);
  expect(allowedEndpoint('https://web.push.apple.com/x')).toBe(true);
  expect(allowedEndpoint('https://push.example.org/x', 'push.example.org')).toBe(true);
});

test('persistent key, per-device visibility, mute CAS and revocation', async () => {
  const { store, push, request, state, deliver, posts } = setup();
  try {
    const again = new WebPushService(store);
    expect(again.handle('phone', { type: 'push.request', action: { op: 'config' }, requestId: randomUUID(), version: null }).publicKey).toBe(state.publicKey);
    await deliver(id => { push.visible('phone', id); return true; });
    const muted = request({ op: 'mute', scope: ['machine', 'private-session'], muted: true }, state.version);
    expect(request({ op: 'unsubscribe' }, state.version).error).toBeTruthy();
    await deliver();
    expect(posts).toHaveLength(0);
    request({ op: 'mute', scope: ['machine', 'private-session'], muted: false }, muted.version);
    await deliver(() => { store.revokeDevice('phone'); return false; });
    expect(posts).toHaveLength(0);
    expect(store.db.query('SELECT * FROM web_push_devices').all()).toHaveLength(0);
  } finally { store.close(); }
});

test('only success consumes debounce, concurrent duplicates collapse, expired subscription removed', async () => {
  const { store, deliver, posts, request, setStatus } = setup();
  try {
    setStatus(0);
    await expect(deliver()).rejects.toThrow('timeout');
    setStatus(503);
    await Promise.all([deliver(), deliver()]);
    setStatus(201);
    await deliver();
    await deliver();
    expect(posts).toHaveLength(3);
    expect(posts[0]).not.toContain(Buffer.from('private-session').toString('hex'));
    expect(request({ op: 'config' }).version).toBeTruthy();
  } finally { store.close(); }
  const other = setup();
  try {
    other.setStatus(410);
    await other.deliver();
    expect(other.request({ op: 'config' }).version).toBeNull();
  } finally { other.store.close(); }
});
