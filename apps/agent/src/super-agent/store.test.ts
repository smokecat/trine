import { Database } from 'bun:sqlite';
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

test('two devices reconnect and recover one shared task without copying topic messages', async () => {
  const { SuperApi } = await import('./api.ts');
  let generation = 1;
  const api = new SuperApi(store, () => generation, () => [{ ...env, label: 'Synthetic' }]);
  function connect(deviceId: string) {
    const sender = { deviceId, boxPubKey: deviceId, signPubKey: deviceId, pairedAt: now };
    const base = { dir: 'c2a', ts: now, seq: 1, reqId: randomUUID() } as const;
    const open = api.handle({ ...base, type: 'super.open.request', version: 1 }, sender);
    if (open?.type !== 'super.open.response') throw Error('open');
    const { token, epoch } = open;
    return {
      write(input: SuperCommand) {
        const reply = api.handle({ ...base, token, type: 'super.command.request', command: input }, sender);
        if (reply?.type !== 'super.command.response' || !reply.result.ok) throw Error('write');
        return reply.result.id;
      },
      read(query: import('@trine/core').SuperQuery) {
        return api.handle({ ...base, token, epoch, type: 'super.read.request', query }, sender);
      },
    };
  }
  const a = connect(device);
  a.write(enable());
  const first = a.write(topic());
  const secondTab = connect(device);
  const note = command({ type: 'message.append', conversationId: first, text: 'first only' });
  a.write(note);
  secondTab.write(note);
  const create = command({ type: 'task.create', conversationId: first, projectId: env.projectId,
    environmentRevision: 1, goal: 'shared' });
  const id = a.write(create);
  const b = connect('tablet');
  const second = b.write(topic());
  b.write(command({ type: 'message.append', conversationId: second, text: 'second only' }));
  const link = command({ type: 'task.link', conversationId: second, taskId: id });
  b.write(link);
  generation++;
  const query = { type: 'task', id, limit: 10 } as const;
  expect(b.read(query)).toMatchObject({ reason: 'reopen' });
  const reconnected = connect('tablet');
  expect(reconnected.write(link)).toBe(id);
  expect(connect(device).write(create)).toBe(id);
  await store.execute(id, fake(async () => 'internal candidate'));
  const result = reconnected.read(query);
  expect(result).toMatchObject({ view: { id, status: 'verifying', evidence: { candidate: true, independent: false },
    conversationIds: [first, second].sort() } });
  for (const value of ['only', 'internal candidate', env.fingerprint, store.task(id)!.attemptId!]) {
    expect(JSON.stringify(result)).not.toContain(value);
  }
  for (const [conversation, text] of [[first, 'first only'], [second, 'second only']] as const) {
    expect(reconnected.read({ type: 'conversation', id: conversation, limit: 10 }))
      .toMatchObject({ view: { taskIds: [id] } });
    expect(reconnected.read({ type: 'messages', id: conversation, after: 0, limit: 10 }))
      .toMatchObject({ view: { messages: [{ text }] } });
  }
  reconnected.write(command({ type: 'configure', enabled: false, expectedRevision: 1 }));
  expect(reconnected.read(query)).toMatchObject({ reason: 'disabled' });
});

test('v1 migration preserves epoch, links and receipts, pages messages across restarts', () => {
  const { conversationId, create, id } = setup();
  const other = accepted(topic());
  accepted(command({ type: 'task.link', conversationId: other, taskId: id }));
  const head = store.watermark();
  store.close();
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  db.exec('DROP TABLE messages; DROP INDEX task_links; PRAGMA user_version=1');
  db.close();
  store = new SuperStore(home, () => now);
  expect(store.watermark()).toEqual(head);
  expect(accepted(create)).toBe(id);
  const [first, second] = [other, conversationId].sort();
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({ conversationIds: [first] });
  expect(store.read({ type: 'task', id, limit: 1, afterId: first! })).toMatchObject({ conversationIds: [second] });
  const append = command({ type: 'message.append', conversationId, text: 'one' });
  accepted(append);
  const cursor = store.watermark().cursor;
  accepted(command({ type: 'message.append', conversationId, text: 'two' }));
  store.close();
  store = new SuperStore(home, () => now);
  accepted(append);
  const query = { type: 'messages', id: conversationId, after: 0, limit: 1 } as const;
  expect(store.read(query)).toEqual({ type: 'messages', id: conversationId, messages: [{ cursor, at: now, text: 'one' }] });
  expect(store.read({ ...query, after: cursor, limit: 10 })).toEqual({
    type: 'messages', id: conversationId, messages: [{ cursor: cursor + 1, at: now, text: 'two' }],
  });
});
