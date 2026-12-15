import { expect, test } from 'bun:test';
import { nativeAccounts, nativeHost, nativeModel } from './native-subscriptions.ts';
import { checkAccounts, QuotaRefused } from './subscriptions.ts';

const pins = { claude: '1'.repeat(64), codex: '2'.repeat(64), gemini: '3'.repeat(64) };
const signal = new AbortController().signal;

function setup() {
  const calls: string[] = [];
  const state = { pin: pins.codex, quota: 0.1, refused: false, overage: false };
  const host = nativeHost(() => ({ rateLimits: { updatedAt: Date.now(), fiveHour: { percent: 92 } } }),
    async (provider, data, stop) => {
      stop.throwIfAborted();
      const request = JSON.parse(data);
      if (request.op === 'inspect') return JSON.stringify({
        pin: provider === 'codex' ? state.pin : pins[provider],
        ...(provider === 'codex' && { limits: { primary: { usedPercent: 42, windowDurationMins: 300 } } }),
        ...(provider === 'gemini' && { buckets: { 'gemini-5h': { remaining_fraction: state.quota } } }),
      });
      expect(request.pin).toBe(pins[provider]);
      calls.push(request.model);
      return JSON.stringify(state.refused ? { refused: true } : { answer: 'synthetic' });
    }, async () => ({ left: undefined, overage: state.overage }));
  return { host, state, calls };
}

test('native registration binds three identities and consults fresh plan usage for effort', async () => {
  const { host, calls } = setup();
  expect(await nativeAccounts(host, signal)).toEqual(pins);
  checkAccounts(host, pins, 'automatic');
  for (const p of ['codex', 'gemini', 'claude'] as const)
    expect(await host.invoke(p, pins[p], 'review', signal)).toBe('synthetic');
  expect(calls).toEqual(['medium', 'gemini-4-neon-low', 'haiku']);
  expect(nativeModel('claude', 'review', 80)).toBe('sonnet');
});

test('native account switch, enabled billing and cancellation stop invocation', async () => {
  const { host, state, calls } = setup();
  state.pin = '0'.repeat(64);
  await host.refresh(signal);
  expect(() => checkAccounts(host, pins, 'automatic')).toThrow();
  await expect(host.invoke('codex', pins.codex, 'goal', signal)).rejects.toThrow();
  state.pin = pins.codex;
  state.overage = true;
  await host.refresh(signal);
  expect(() => checkAccounts(host, pins, 'automatic')).toThrow();
  await expect(host.invoke('claude', pins.claude, 'goal', signal)).rejects.toThrow();
  await expect(host.invoke('gemini', pins.gemini, 'goal', AbortSignal.abort())).rejects.toThrow();
  await expect(host.refresh(AbortSignal.abort())).rejects.toThrow();
  expect(() => host.inspect('codex')).toThrow();
  expect(calls).toEqual([]);
});

test('only a definitive zero or structured quota refusal counts as exhaustion', async () => {
  const { host, state } = setup();
  state.quota = 0.000001;
  await host.refresh(signal);
  expect(host.inspect('gemini').quota).toBe('unknown');
  state.refused = true;
  await expect(host.invoke('gemini', pins.gemini, 'goal', signal)).rejects.toThrow(QuotaRefused);
  state.quota = 0;
  await host.refresh(signal);
  expect(() => checkAccounts(host, pins, 'automatic')).toThrow(QuotaRefused);
});

test('expired login refreshes once via the existing usage tracker without inference', async () => {
  let refreshed = 0;
  let stale = false;
  const host = nativeHost(() => ({ refreshClaude: async () => { refreshed++; } }),
    async (p, request) => {
      expect(JSON.parse(request).op).toBe('inspect');
      return p === 'claude' && (!refreshed || stale) ? '{"expired":true}' : JSON.stringify({ pin: pins[p] });
    }, async () => undefined);
  expect(await nativeAccounts(host, signal)).toEqual(pins);
  expect(refreshed).toBe(1);
  stale = true;
  await expect(host.refresh(signal)).rejects.toThrow();
  expect(refreshed).toBe(2);
  expect(() => host.inspect('claude')).toThrow();
});

test('direct chat probes only Codex and still checks its pinned identity', async () => {
  const probes: string[] = [];
  const host = nativeHost(undefined, async (provider, data) => {
    probes.push(provider + ' ' + JSON.parse(data).op);
    return JSON.stringify({ pin: pins[provider] });
  });
  await host.refresh(signal, 'codex');
  expect(probes).toEqual(['codex inspect']);
  checkAccounts(host, pins, 'automatic', 'codex');
  expect(() => checkAccounts(host, { ...pins, codex: pins.gemini }, 'automatic', 'codex')).toThrow();
  expect(() => host.inspect('gemini')).toThrow();
});

test('the orchestrator uses low effort even with complex history', async () => {
  const { host, calls } = setup();
  await host.refresh(signal, 'codex');
  await host.invoke('codex', pins.codex, 'review'.repeat(200), signal, undefined, 'planner');
  expect(calls).toEqual(['low']);
});

test('planner model choices stay lightweight for all approved providers', async () => {
  const { host, calls } = setup();
  for (const provider of ['gemini','claude','codex'] as const) {
    await host.refresh(signal, provider);
    await host.invoke(provider, pins[provider], 'review'.repeat(200), signal, undefined, 'planner');
  }
  expect(calls).toEqual(['gemini-4-neon-low','haiku','low']);
});

test('automatic files are bound to a single turn, including its fallback and workers', async () => {
  const requests: { body: string; images?: string[] }[] = [];
  const host = nativeHost(undefined, async (provider, json) => {
    const request = JSON.parse(json);
    if (request.op === 'inspect') return JSON.stringify({ pin: pins[provider] });
    requests.push(request);
    return JSON.stringify({ answer: 'synthetic' });
  }, async () => undefined);
  const document = { kind: 'text', name: 'input.csv', data: 'field,value' } as const;
  const attached = host.withInputs!([document, { kind: 'image', name: 'sample.jpg', data: '/9j/2Q==' }]);
  for (const provider of ['gemini','claude','codex'] as const) {
    await attached.refresh(signal, provider);
    await attached.invoke(provider, pins[provider], '{"prompt":"test"}', signal);
  }
  for (const request of requests) {
    expect(JSON.parse(request.body).attachments).toEqual([document, { kind: 'image', name: 'sample.jpg' }]);
    expect(request.images).toEqual(['/9j/2Q==']);
    expect(request.body).not.toContain('/9j/');
  }
  await host.refresh(signal, 'codex');
  await host.invoke('codex', pins.codex, '{"prompt":"next"}', signal);
  expect(requests.at(-1)?.images).toBeUndefined();
  expect(requests.at(-1)?.body).toBe('{"prompt":"next"}');
});

test('concurrent native turns keep independent account evidence', async () => {
  const { host, state } = setup();
  const other = host.fork!();
  await host.refresh(signal, 'codex');
  state.pin = '0'.repeat(64);
  await other.refresh(signal, 'codex');
  expect(() => checkAccounts(other, pins, 'automatic', 'codex')).toThrow();
  expect(host.inspect('codex').fingerprint).toBe(pins.codex);
  await other.refresh(signal, 'gemini');
  expect(() => other.inspect('codex')).toThrow();
  expect(() => host.inspect('gemini')).toThrow();
});
