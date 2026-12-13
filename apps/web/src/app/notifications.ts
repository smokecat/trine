import type { TrineClient } from '../lib/client.ts';
import type { PushState } from '../lib/push.ts';
import type { DocStore } from '../lib/adapters.ts';

export function pushSupported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator &&
    typeof PushManager !== 'undefined' && typeof Notification !== 'undefined';
}

function keyString(buffer: ArrayBuffer | null) {
  if (!buffer) throw new Error('浏览器没有返回订阅密钥');
  return btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function register(client: TrineClient, state: PushState, sub: PushSubscription) {
  if (sub.options.applicationServerKey && keyString(sub.options.applicationServerKey) !== state.publicKey)
    throw new Error('服务端公钥已改变，请关闭后重新开启通知');
  return client.push.request({ op: 'subscribe', publicKey: state.publicKey, subscription: {
    endpoint: sub.endpoint, keys: { auth: keyString(sub.getKey('auth')), p256dh: keyString(sub.getKey('p256dh')) },
  } }, state.version);
}

const enabled = 'web-push-device';
export function bindNotifications(client: TrineClient, docs: DocStore) {
  if (!pushSupported()) return;
  let generation = 0;
  const resync = async (epoch: number) => {
    if (await docs.get(enabled) !== client.deviceId) return;
    const sub = await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription();
    if (epoch !== generation) return;
    if (!sub || Notification.permission !== 'granted') {
      await docs.del(enabled);
      const current = await client.push.request({ op: 'config' });
      if (epoch === generation && current.version) await client.push.request({ op: 'unsubscribe' }, current.version);
      return;
    }
    const state = await client.push.request({ op: 'config' });
    if (epoch === generation) await register(client, state, sub);
  };
  client.push.onOpen = () => { void resync(++generation).catch(() => {}); };
  client.push.onReset = async () => {
    generation++;
    if (await docs.get(enabled) !== client.deviceId) return;
    await docs.del(enabled);
    try {
      const state = await client.push.request({ op: 'config' });
      await client.push.request({ op: 'unsubscribe' }, state.version);
    } catch { /* Local unsubscribe also works when relay is unreachable. */ }
    await unsubscribeBrowser().catch(() => {});
  };
  controls.set(client, {
    async change(state, enable) {
      const epoch = ++generation;
      if (!enable) {
        await docs.del(enabled);
        try { return await client.push.request({ op: 'unsubscribe' }, state.version); }
        finally { await unsubscribeBrowser(); }
      }
      if (await Notification.requestPermission() !== 'granted') throw new Error('请在系统设置中允许通知');
      await navigator.serviceWorker.register('/sw.js');
      const registration = await navigator.serviceWorker.ready;
      const manager = registration.pushManager;
      let existing = await manager.getSubscription();
      if (existing?.options.applicationServerKey && keyString(existing.options.applicationServerKey) !== state.publicKey) {
        await existing.unsubscribe();
        existing = null;
      }
      const sub = existing ?? await manager.subscribe({
        userVisibleOnly: true, applicationServerKey: state.publicKey,
      });
      if (epoch !== generation) throw new Error('连接已变化，请重试');
      const result = await register(client, state, sub);
      if (epoch !== generation) throw new Error('连接已变化，请重试');
      await docs.set(enabled, client.deviceId);
      return result;
    },
  });
}

async function unsubscribeBrowser() {
  const registration = await navigator.serviceWorker.getRegistration('/');
  const sub = await registration?.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
}

export const controls = new WeakMap<TrineClient, {
  change(state: PushState, enable: boolean): Promise<PushState>;
}>();
