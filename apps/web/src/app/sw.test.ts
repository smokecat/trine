import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

test('service worker uses the matching local title, keeps distinct tags and focuses a same-origin window', async () => {
  const handlers: Record<string, (event: unknown) => void> = {};
  const notifications: { title: string; tag: string; data: { path: string } }[] = [];
  const messages: unknown[] = [];
  const opened: string[] = [];
  let windows = [{ url: 'https://app.test/', focus: async () => {}, postMessage: (msg: unknown) => messages.push(msg) }];
  const request = (result: unknown) => {
    const req = { result, onsuccess() {} };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const docs = new Map<string, unknown>([
    ['web-push-device', 'phone'],
    ['machine:m', { sessions: { s: { sessionId: 's', title: 'local title' } } }],
  ]);
  const db = { close() {}, transaction: () => ({ objectStore: () => ({ get: (key: string) => request(docs.get(key)) }) }) };
  runInNewContext(await Bun.file(new URL('../../public/sw.js', import.meta.url)).text(), {
    URL, indexedDB: { open: () => request(db) },
    self: {
      location: { origin: 'https://app.test' },
      addEventListener: (name: string, fn: (event: unknown) => void) => { handlers[name] = fn; },
      registration: { showNotification: (title: string, options: typeof notifications[number]) => notifications.push({ ...options, title }) },
      clients: { matchAll: () => windows, openWindow: (url: string) => opened.push(url) },
    },
  });
  function emit(name: string, fields: object) {
    let done: Promise<void> | undefined;
    handlers[name]!({ ...fields, waitUntil: (job: Promise<void>) => { done = job; } });
    return done;
  }
  for (const [device, sessionId] of [['other','s'], ['phone','s'], ['phone','s2']]) {
    await emit('push', { data: { json: () => ({ device, machineId: 'm', sessionId, title: 'machine', tag: sessionId }) } });
  }
  expect(notifications.map(n => [n.title, n.tag])).toEqual([['local title', 's'], ['machine', 's2']]);
  await emit('notificationclick', { notification: { ...notifications[0], close() {} } });
  expect(messages).toEqual([{ type: 'push.navigate', targetURL: 'https://app.test/s/m/s' }]);
  windows = [];
  await emit('notificationclick', { notification: { ...notifications[1], close() {} } });
  expect(opened).toEqual(['https://app.test/s/m/s2']);
  expect(handlers['fetch']).toBeUndefined();
});
