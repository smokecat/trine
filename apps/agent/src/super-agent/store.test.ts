import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SuperCommandSchema, type SuperCommand } from '@trine/core/protocol';
import { SuperStore, type IsolatedExecutor } from './store.ts';

let home: string;
let store: SuperStore;
let now: number;
const env = { projectId: randomUUID(), revision: 1, fingerprint: 'synthetic-a' };
const device = 'synthetic-device';
const command = (action: SuperCommand['action']) => ({ commandId: randomUUID(), expiresAt: now + 100, action });
const enable = () => command({ type: 'configure', enabled: true, expectedRevision: 0 });
const topic = () => command({ type: 'conversation.create', title: 'Synthetic' });
function accepted(input: SuperCommand) {
  const result = store.apply(device, input, () => env);
  if (!result.ok) throw Error(result.reason);
  return result.id;
}
function setup() {
  accepted(enable());
  const conversationId = accepted(topic());
  const create = command({
    type: 'task.create', conversationId, projectId: env.projectId, environmentRevision: 1, goal: 'Synthetic check',
  });
  return { conversationId, create, id: accepted(create) };
}
function fake(run: IsolatedExecutor['run']): IsolatedExecutor {
  return {
    verifiedFingerprint: env.fingerprint,
    verified: { identity: true, privateHistory: true, privateProcess: true, toolsDisabled: true, descendantsDisabled: true },
    inspect: () => env,
    run,
  };
}
beforeEach(() => {
  now = 100;
  home = mkdtempSync(join(tmpdir(), 'synthetic-'));
  store = new SuperStore(home, () => now);
});
afterEach(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

test('off by default, closed command shapes, stale settings and expired commands rejected', () => {
  expect(store.settings()).toEqual({ enabled: false, revision: 0 });
  expect(store.apply(device, topic())).toEqual({ ok: false, reason: 'disabled' });
  const c = topic();
  expect(SuperCommandSchema.safeParse({ ...c, action: { ...c.action, cwd: 'foreign' } }).success).toBe(false);
  accepted(enable());
  expect(store.apply('other', enable())).toEqual({ ok: false, reason: 'conflict' });
  now = c.expiresAt;
  expect(store.apply(device, c)).toEqual({ ok: false, reason: 'expired' });
});

test('two conversations share one task, retries survive restart and cannot change payload', () => {
  const { conversationId, id, create } = setup();
  const other = accepted(topic());
  accepted(command({ type: 'task.link', conversationId: other, taskId: id }));
  const receipt = store.apply(device, create);
  store.close();
  store = new SuperStore(home, () => now);
  now = create.expiresAt;
  expect(store.apply(device, create)).toEqual(receipt);
  expect(store.apply(device, { ...create, action: topic().action })).toEqual({ ok: false, reason: 'conflict' });
  expect(store.apply('other', create)).toEqual({ ok: false, reason: 'expired' });
  for (const c of [conversationId, other]) expect(store.linked(c)).toEqual([{ taskId: id }]);
});

test('unverified engines and drift before launch never start work', async () => {
  const { id } = setup();
  let calls = 0;
  const executor = fake(async () => { calls++; return 'unexpected'; });
  expect(await store.execute(id)).toBe(false);
  for (const check of Object.keys(executor.verified)) {
    expect(await store.execute(id, { ...executor, verified: { ...executor.verified, [check]: false } })).toBe(false);
  }
  expect(await store.execute(id, { ...executor, verifiedFingerprint: 'unknown' })).toBe(false);
  expect(await store.execute(id, { ...executor, inspect: () => ({ ...env, fingerprint: 'synthetic-b' }) })).toBe(false);
  expect(store.task(id)?.reason).toBe('environment_changed');
  expect(calls).toBe(0);
});

test('only one attempt, even a normal end with error text requires verification', async () => {
  const { id } = setup();
  const executor = fake(async () => '404');
  const pending = store.execute(id, executor);
  expect(store.task(id)?.status).toBe('running');
  expect(await store.execute(id, executor)).toBe(false);
  expect(await pending).toBe(true);
  expect(store.task(id)).toMatchObject({ status: 'verifying', output: '404' });
});

test('identity drift invalidates returned content', async () => {
  const { id } = setup();
  let current = env;
  const executor = fake(async () => {
    current = { ...env, fingerprint: 'synthetic-b' };
    return 'discard';
  });
  await store.execute(id, { ...executor, inspect: () => current });
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'environment_changed', output: null });
});

test('native errors stay out of task output', async () => {
  const { id } = setup();
  await store.execute(id, fake(async () => { throw Error('synthetic detail'); }));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'execution_failed', output: null });
});

for (const reason of ['disabled', 'interrupted']) {
  test(reason + ' during launch cancels the attempt and fences late output across reopen', async () => {
    const { id } = setup();
    let signal: AbortSignal | undefined;
    const pending = store.execute(id, fake(async request => {
      signal = request.signal;
      return 'late';
    }));
    const attemptId = store.task(id)?.attemptId;
    expect(attemptId).toBeTruthy();
    if (reason === 'disabled') {
      accepted(command({ type: 'configure', expectedRevision: 1, enabled: false }));
      accepted(command({ type: 'configure', expectedRevision: 2, enabled: true }));
    }
    store.close();
    store = new SuperStore(home, () => now);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toBe(false);
    expect(store.task(id)).toMatchObject({ status: 'waiting', reason, attemptId, output: null });
    expect(await store.execute(id, fake(async () => 'duplicate'))).toBe(false);
  });
}

test('failed identity lookup blocks launch and command retries do not re-read the environment', async () => {
  const { id, create } = setup();
  const unavailable = () => { throw Error('synthetic failure'); };
  expect(store.apply(device, create, unavailable)).toMatchObject({ ok: true, id });
  const executor = fake(async () => 'unexpected');
  expect(await store.execute(id, { ...executor, inspect: unavailable })).toBe(false);
  expect(store.task(id)).toMatchObject({ attemptId: null, status: 'waiting', reason: 'environment_changed' });
});
