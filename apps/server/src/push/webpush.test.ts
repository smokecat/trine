import { expect, test } from 'bun:test';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { WebPushAction } from '@trine/core/protocol';
import { Store } from '../store/index.ts';
import { WebPushService, allowedEndpoint } from './webpush.ts';

const event = { machineId: 'machine', sessionId: 'private-session', hint: 'run_done', at: 1 } as const;
const receiver = createECDH('prime256v1');
const subscription = {
  endpoint: 'https://fcm.googleapis.com/send/test',
  keys: { auth: randomBytes(16).toString('base64url'), p256dh: receiver.generateKeys().toString('base64url') },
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

// Decode the single aes128gcm record as a browser would (RFC 8291 / 8188).
function receive(hex: string) {
  const data = Buffer.from(hex, 'hex');
  const salt = data.subarray(0, 16);
  const start = 21 + data.readUInt8(20);
  const sender = data.subarray(21, start);
  const auth = Buffer.from(subscription.keys.auth, 'base64url');
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver.getPublicKey(), sender]);
  const ikm = Buffer.from(hkdfSync('sha256', receiver.computeSecret(sender), auth, info, 32));
  const derive = (label: string, size: number) =>
    Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: ' + label + '\0', size));
  const cipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
  cipher.setAuthTag(data.subarray(-16));
  const clear = Buffer.concat([cipher.update(data.subarray(start, -16)), cipher.final()]);
  expect(clear.at(-1)).toBe(2);
  return JSON.parse(clear.subarray(0, -1).toString());
}

test('encrypted deliveries separate sessions and pending/results, foreign visibility cannot suppress', async () => {
  const { store, push, posts, deliver } = setup();
  try {
    await deliver(id => { push.visible('tablet', id); return true; });
    await push.deliver('phone', { ...event, hint: 'permission_pending' }, () => false);
    await push.deliver('phone', { ...event, sessionId: 'another' }, () => false);
    expect(posts.map(receive)).toEqual([
      ['private-session', 'result', '任务完成'],
      ['private-session', 'pending', '等待权限确认'],
      ['another', 'result', '任务完成'],
    ].map(([sessionId, group, body]) => ({
      device: 'phone', title: 'machine', machineId: 'machine', sessionId, body,
      tag: JSON.stringify(['machine', sessionId, group]),
    })));
  } finally { store.close(); }
});

test('mute survives service reconstruction and leaves other devices and sessions deliverable', async () => {
  const { store, request, state } = setup();
  try {
    request({ op: 'mute', scope: ['machine', 'private-session'], muted: true }, state.version);
    store.registerDevice('tablet', 'client', 'synthetic-tablet');
    const posts: string[] = [];
    const restarted = new WebPushService(store, async details => {
      posts.push(details.body!.toString('hex'));
      return 201;
    }, 'mailto:ops@example.org', '');
    const enrolled = restarted.handle('tablet', {
      type: 'push.request', requestId: randomUUID(), version: null,
      action: { op: 'subscribe', publicKey: state.publicKey, subscription: {
        ...subscription, endpoint: 'https://fcm.googleapis.com/send/tablet',
      } },
    });
    expect(enrolled.error).toBeUndefined();
    await restarted.deliver('phone', event, () => false);
    await restarted.deliver('tablet', event, () => false);
    await restarted.deliver('phone', { ...event, sessionId: 'another' }, () => false);
    expect(posts.map(receive).map(item => [item.device, item.sessionId])).toEqual([
      ['tablet', 'private-session'], ['phone', 'another'],
    ]);
  } finally { store.close(); }
});
