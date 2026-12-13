import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import ipaddr from 'ipaddr.js';
import { generateRequestDetails, generateVAPIDKeys, type RequestDetails } from 'web-push';
import type { TransportFrame, WebPushSubscription } from '@trine/core/protocol';
import type { Store } from '../store/index.ts';
import { renderPushMessage } from './text.ts';
import type { PushEvent } from './types.ts';

type Request = Extract<TransportFrame, { type: 'push.request' }>;
type State = Extract<TransportFrame, { type: 'push.state' }>;
type Row = { version: string; subscription: string; muted: string };
type Post = (details: RequestDetails, signal: AbortSignal, current: () => boolean) => Promise<number>;

export function allowedEndpoint(endpoint: string, additional = ''): boolean {
  try {
    const u = new URL(endpoint);
    const h = u.hostname;
    if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash || !/^[a-z0-9.-]+$/.test(h)
      || !h.includes('.') || h.endsWith('.') || ipaddr.isValid(h)) return false;
    return h === 'fcm.googleapis.com' || h === 'web.push.apple.com' || h.endsWith('.push.apple.com')
      || h === 'updates.push.services.mozilla.com' || h.endsWith('.notify.windows.com')
      || additional.split(',').some(x => x.trim().toLowerCase() === h);
  } catch { return false; }
}

// Pin the checked address for this one request. Never follow redirects or reuse a pooled socket.
const post: Post = async (details, signal, current) => {
  const url = new URL(details.endpoint);
  const records = await lookup(url.hostname, { all: true });
  const address = records.find(r => r.family === 4) ?? records[0];
  if (!address || records.some(r => ipaddr.process(r.address).range() !== 'unicast')) throw new Error('non-public host');
  signal.throwIfAborted();
  if (!current()) return 0;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address.address, servername: url.hostname, port: 443,
      path: url.pathname + url.search, method: 'POST',
      headers: { ...details.headers, Host: url.host }, signal, agent: false,
    }, response => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    req.once('error', reject);
    req.end(details.body);
  });
};

export class WebPushService {
  private readonly keys: ReturnType<typeof generateVAPIDKeys>;
  private readonly pending = new Set<string>();
  private readonly sent = new Map<string, number>();
  private readonly probes = new Map<string, { device: string; seen: () => void }>();

  constructor(private store: Store, private send: Post = post,
    private subject = process.env.TRINE_VAPID_SUBJECT || 'mailto:admin@example.com',
    private hosts = process.env.TRINE_PUSH_ALLOWED_HOSTS ?? '') {
    // Optional extension tables do not renumber relay or experimental recovery migrations.
    const db = store.db;
    this.keys = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_push_keys (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS web_push_devices (
          device TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
          version TEXT NOT NULL, subscription TEXT NOT NULL, muted TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS web_push_revoke AFTER UPDATE OF revoked_at ON devices
          WHEN NEW.revoked_at IS NOT NULL BEGIN DELETE FROM web_push_devices WHERE device=NEW.device_id; END;
      `);
      const row = db.query('SELECT data FROM web_push_keys WHERE id=1').get() as {data:string} | null;
      if (row) return JSON.parse(row.data) as ReturnType<typeof generateVAPIDKeys>;
      const keys = generateVAPIDKeys();
      db.query('INSERT INTO web_push_keys VALUES (1,?)').run(JSON.stringify(keys));
      return keys;
    })();
  }

  private row(device: string) {
    return this.store.db.query('SELECT * FROM web_push_devices WHERE device=?').get(device) as Row | null;
  }

  handle(device: string, { requestId, action, version }: Request): State {
    const identity = this.store.getDevice(device);
    if (!identity || identity.role !== 'client' || identity.revokedAt !== null) throw new Error('inactive');
    const row = this.row(device);
    const state: State = { type: 'push.state', requestId, publicKey: this.keys.publicKey,
      version: row?.version ?? null, muted: row ? JSON.parse(row.muted) : [] };
    if (action.op === 'config') return state;
    if (state.version !== version) return { ...state, error: '订阅已变化，请刷新设置' };
    if (action.op === 'unsubscribe') {
      this.store.db.query('DELETE FROM web_push_devices WHERE device=?').run(device);
      return { ...state, version: null, muted: [] };
    }
    let subscription = row?.subscription;
    if (action.op === 'subscribe') {
      if (action.publicKey !== state.publicKey) return { ...state, error: '推送公钥已变化，请重新订阅' };
      if (!allowedEndpoint(action.subscription.endpoint, this.hosts)) return { ...state, error: '推送地址不在允许名单中' };
      subscription = JSON.stringify(action.subscription);
      if (subscription === row?.subscription) return state;
      try { this.encrypt(action.subscription, '{}'); }
      catch { return { ...state, error: '订阅密钥或推送配置无效' }; }
    } else {
      const [machine, session] = action.scope;
      state.muted = state.muted.filter(([m,s]) => m !== machine || s !== session);
      if (action.muted) state.muted.push(action.scope);
      if (state.muted.length > 256) {
        state.muted.pop();
        return { ...state, error: '最多静音 256 个会话' };
      }
    }
    if (!subscription) return { ...state, muted: [], error: '请先开启通知' };
    state.version = randomUUID();
    this.store.db.query('INSERT OR REPLACE INTO web_push_devices VALUES (?,?,?,?)')
      .run(device, state.version, subscription, JSON.stringify(state.muted));
    return state;
  }

  private encrypt(sub: WebPushSubscription, payload: string) {
    return generateRequestDetails(sub, payload, { TTL: 300, vapidDetails: { ...this.keys, subject: this.subject } });
  }

  visible(device: string, id: string) {
    const probe = this.probes.get(id);
    if (probe?.device === device) probe.seen();
  }

  private async foreground(device: string, probe: (id: string) => boolean) {
    const id = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<boolean>(resolve => {
        this.probes.set(id, { device, seen: () => resolve(true) });
        if (!probe(id)) return resolve(false);
        timer = setTimeout(() => resolve(false), 800);
      });
    } finally {
      clearTimeout(timer);
      this.probes.delete(id);
    }
  }

  async deliver(device: string, event: PushEvent, probe: (id: string) => boolean) {
    const { machineId, sessionId, hint } = event;
    const key = JSON.stringify([device, machineId, sessionId, hint]);
    if (this.pending.size >= 128 || this.pending.has(key) || (this.sent.get(key) ?? 0) > Date.now()) return;
    const row = this.row(device);
    if (!row || this.store.getDevice(device)?.revokedAt !== null) return;
    const muted: State['muted'] = JSON.parse(row.muted);
    if (muted.some(([m,s]) => m === machineId && s === sessionId)) return;
    this.pending.add(key);
    try {
      if (await this.foreground(device, probe) || this.row(device)?.version !== row.version) return;
      const sub: WebPushSubscription = JSON.parse(row.subscription);
      if (!allowedEndpoint(sub.endpoint, this.hosts)) return;
      const { title, body } = renderPushMessage(event);
      const tag = JSON.stringify([machineId, sessionId, hint.endsWith('_pending') ? 'pending' : 'result']);
      const details = this.encrypt(sub, JSON.stringify({ device, title, body, tag, machineId, sessionId }));
      const signal = AbortSignal.timeout(5000);
      const status = await Promise.race([
        this.send(details, signal, () => this.row(device)?.version === row.version),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        }),
      ]);
      if (status === 404 || status === 410) {
        this.store.db.query('DELETE FROM web_push_devices WHERE device=? AND version=?').run(device, row.version);
      } else if (status >= 200 && status < 300) {
        for (const [k, expiry] of this.sent) if (expiry <= Date.now()) this.sent.delete(k);
        if (this.sent.size < 4096) this.sent.set(key, Date.now() + 30_000);
      }
    } finally { this.pending.delete(key); }
  }
}
