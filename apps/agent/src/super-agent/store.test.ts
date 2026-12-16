import { freshActionStorage } from './action-storage.fixture.ts';
import { SyntheticActions, actionReceiptMessage } from './synthetic-actions.ts';
import { execFileSync } from 'node:child_process';
import type { ExportQuota } from './export-inventory.ts';
import { snapshot } from './delivery.ts';
import type { Repository } from './repository.ts';
import { fingerprint } from './environment.ts';
import type { Step } from './development.ts';
import type { Checks } from './checks.ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SuperQuerySchema, SuperViewSchema, SuperCommandSchema, type SuperCommand } from '@trine/core/protocol';
import type { Policy } from './controller.ts';
import { SuperStore, type IsolatedExecutor } from './store.ts';

let repository: Repository | undefined;
let home: string;
let fixtureRoot: string;
let store: SuperStore;
let now: number;
const env = { projectId: randomUUID(), revision: 1, fingerprint: '' };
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
    type: 'task.create', expectedRevision: 1, conversationId, projectId: env.projectId, environmentRevision: 1, goal: 'Synthetic check',
  });
  return { conversationId, create, id: accepted(create) };
}
function fake(run: IsolatedExecutor['run']): IsolatedExecutor {
  return { inspect: () => env, run };
}
function evidence(role: Step = 'integration') {
  return { repository, projectId: env.projectId, revision: env.revision, role, allowedRoot: join(home, 'work'), directory: join(home, 'work', 'current'),
    account: 'synthetic-user', engine: 'fake', version: 'v1', configuration: 'private-config', policy: 'no-tools',
    identity: true, privateHistory: true, privateProcess: true,
    toolsDisabled: true, descendantsDisabled: true, expiresAt: now + 600000 };
}
function admit(worker: IsolatedExecutor, role: Step = 'integration') {
  const proof = evidence(role);
  if (!store.admissions.admit(worker, () => proof)) throw Error('Synthetic admission failed');
  return proof;
}
function execute(id: string, executor?: IsolatedExecutor) {
  if (executor && !store.admissions.bind(executor)) admit(executor);
  return store.execute(id, new Map(executor ? [[env.fingerprint, executor]] : []), () => env);
}
beforeEach(() => {
  now = 100;
  repository = undefined;
  fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-')));
  home = fixtureRoot;
  mkdirSync(join(home, 'work', 'repo'), { recursive: true });
  symlinkSync('repo', evidence().directory, 'dir');
  env.fingerprint = fingerprint(evidence())!;
  store = new SuperStore(home, () => now);
});
afterEach(() => {
  store.close();
  rmSync(fixtureRoot, { recursive: true, force: true });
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
  const { id, create } = setup();
  let calls = 0;
  const executor = fake(async () => { calls++; return 'unexpected'; });
  const registry = new Map([[env.fingerprint, executor]]);
  for (const key of ['identity', 'privateHistory', 'privateProcess', 'toolsDisabled', 'descendantsDisabled']) {
    const blocked = accepted(command(create.action));
    expect(store.admissions.admit(executor, () => ({ ...evidence(), [key]: false }))).toBe(false);
    expect(await store.execute(blocked, registry, () => env)).toBe(false);
    expect(store.task(blocked)).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', attemptId: null });
  }
  admit(executor, 'samples');
  expect(await store.execute(accepted(command(create.action)), registry, () => env)).toBe(false);
  expect(await execute(id, { ...executor, inspect: () => ({ ...env, fingerprint: 'synthetic-b' }) })).toBe(false);
  expect(store.task(id)?.reason).toBe('environment_changed');
  expect(calls).toBe(0);
});

test('only one attempt, even a normal end with error text requires verification', async () => {
  const { id } = setup();
  const executor = fake(async () => '404');
  const pending = execute(id, executor);
  expect(store.task(id)?.status).toBe('running');
  expect(await execute(id, executor)).toBe(false);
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
  await execute(id, { ...executor, inspect: () => current });
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'environment_changed', output: null });
});

test('native errors stay out of task output', async () => {
  const { id } = setup();
  await execute(id, fake(async () => { throw Error('synthetic detail'); }));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'execution_failed', output: null });
});

for (const reason of ['disabled', 'interrupted']) {
  test(reason + ' during launch cancels the attempt and fences late output across reopen', async () => {
    const { id } = setup();
    let signal: AbortSignal | undefined;
    const pending = execute(id, fake(async request => {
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
    expect(await execute(id, fake(async () => 'duplicate'))).toBe(false);
  });
}

test('failed identity lookup blocks launch and command retries do not re-read the environment', async () => {
  const { id, create } = setup();
  const unavailable = () => { throw Error('synthetic failure'); };
  expect(store.apply(device, create, unavailable)).toMatchObject({ ok: true, id });
  const executor = fake(async () => 'unexpected');
  expect(await execute(id, { ...executor, inspect: unavailable })).toBe(false);
  expect(store.task(id)).toMatchObject({ attemptId: null, status: 'waiting', reason: 'environment_changed' });
});

test('two devices reconnect and recover one shared task without copying topic messages', async () => {
  const { SuperApi } = await import('./api.ts');
  let generation = 1;
  let calls = 0;
  const executor = fake(async () => { calls++; return 'internal candidate'; });
  admit(executor);
  const api = new SuperApi(store, () => generation, () => [{ ...env, label: 'Synthetic' }],
    new Map([[env.fingerprint, executor]]));
  function connect(deviceId: string) {
    const sender = { deviceId, boxPubKey: deviceId, signPubKey: deviceId, pairedAt: now };
    const base = { dir: 'c2a', ts: now, seq: 1, reqId: randomUUID() } as const;
    const open = api.handle({ ...base, type: 'super.open.request', version: 1 }, sender);
    if (open?.type !== 'super.open.response') throw Error('open');
    for (const value of [home, evidence().account, evidence().configuration, env.fingerprint]) {
      expect(JSON.stringify(open)).not.toContain(value);
    }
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
  const create = command({ type: 'task.create', expectedRevision: 1, conversationId: first, projectId: env.projectId,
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
  await Promise.resolve();
  expect(calls).toBe(1);
  const result = reconnected.read(query);
  expect(result).toMatchObject({ view: { id, status: 'verifying', evidence: { candidate: true, independent: false },
    conversationIds: [first, second].sort() } });
  for (const value of ['only', 'internal candidate', home, evidence().account, evidence().configuration, env.fingerprint, store.task(id)!.attemptId!]) {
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
  db.exec('DROP TABLE candidates; DROP TRIGGER remember_removed; DROP TABLE context_removed; DROP TABLE planner_replies; DROP TABLE model_aliases; DROP TABLE plan_sources; DROP TABLE context_segments; DROP TABLE message_context; DROP TABLE worker_calls; DROP TABLE controller_calls; DROP TABLE controllers; DROP TABLE context_entries; DROP TABLE context_versions; DROP TABLE teams; DROP TABLE steps; DROP TABLE task_history; DROP TABLE reports; DROP INDEX task_events; DROP TABLE messages; DROP INDEX task_links; PRAGMA user_version=1');
  db.close();
  store = new SuperStore(home, () => now);
  expect(store.watermark()).toEqual({ ...head, cursor: head.cursor + 1 });
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'interrupted', attemptId: null });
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

test('old settings and missing revisions cannot dispatch after disable and re-enable', () => {
  const { id, create } = setup();
  accepted(command({ type: 'configure', enabled: false, expectedRevision: 1 }));
  accepted(command({ type: 'configure', enabled: true, expectedRevision: 2 }));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'disabled', attemptId: null });
  let calls = 0;
  const registry = new Map([[env.fingerprint, fake(async () => { calls++; return 'unexpected'; })]]);
  const submit = (input: SuperCommand) => store.apply(device, input, () => env, registry);
  expect(submit(create)).toMatchObject({ ok: true, id });
  if (create.action.type !== 'task.create') throw Error('wrong fixture');
  for (const expectedRevision of [1, undefined]) {
    expect(submit(command({ ...create.action, expectedRevision }))).toEqual({ ok: false, reason: 'conflict' });
  }
  expect(calls).toBe(0);
});

for (const change of ['catalog', 'registry', 'verification'] as const) {
  test('dispatch discards output after a change to ' + change, async () => {
    const { create } = setup();
    let project = { ...env };
    let calls = 0;
    const executor = fake(async () => { calls++; return 'discard'; });
    const proof = admit(executor);
    const registry = new Map([[env.fingerprint, executor]]);
    const input = command(create.action);
    const submit = () => store.apply(device, input, () => project, registry);
    const result = submit();
    if (!result.ok) throw Error(result.reason);
    expect(store.task(result.id)?.status).toBe('running');
    if (change === 'catalog') project = { ...env, revision: 2 };
    if (change === 'registry') registry.clear();
    if (change === 'verification') proof.identity = false;
    expect(submit()).toEqual(result);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(store.task(result.id)).toMatchObject({
      status: 'waiting', reason: change === 'catalog' ? 'environment_changed' : 'executor_unavailable', output: null,
    });
  });
}

test('catalog drift between insertion and claim prevents launch', () => {
  const { create } = setup();
  let reads = 0;
  let calls = 0;
  const executor = fake(async () => { calls++; return 'unexpected'; });
  const result = store.apply(device, command(create.action), () => ++reads === 1 ? env : undefined,
    new Map([[env.fingerprint, executor]]));
  if (!result.ok) throw Error(result.reason);
  expect(store.task(result.id)).toMatchObject({ status: 'waiting', reason: 'environment_changed', attemptId: null });
  expect(calls).toBe(0);
});

function workflow(review: Checks['review'] = async (_input: import('./checks.ts').Candidate) => true,
                  tests: Checks['tests'] = async (_input: import('./checks.ts').Candidate) => true, delivery?: Checks['delivery'], archive?: Checks['archive'],
                  quota?: ExportQuota) {
  store.close();
  const checks = new Map([[env.fingerprint, { review, tests, delivery, archive }]]);
  const worker = fake(async () => 'candidate');
  const open = () => new SuperStore(home, () => now, checks, undefined, undefined, undefined, quota);
  const reopen = () => { store.close(); store = open(); admit(worker); };
  store = open();
  const { id } = setup();
  const proof = admit(worker);
  const registry = new Map([[env.fingerprint, worker]]);
  const view = () => {
    const result = store.read({ type: 'task', id, limit: 1 });
    if (result?.type !== 'task') throw Error('missing task');
    return result;
  };
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: view().taskRevision });
  const send = (input: SuperCommand, sender = device) => store.apply(sender, input, () => env, registry);
  const request = () => {
    expect(send(command({ type: 'task.request', ...target() })).ok).toBe(true);
    return { type: 'task.decide', ...target(), ticket: view().approval!.ticket } as const;
  };
  return { id, registry, worker, proof, view, target, send, request, reopen, start: () => store.execute(id, registry, () => env) };
}

test('one approval wins, two concurrent checks bind the same candidate and survive restart', async () => {
  const gate = Promise.withResolvers<boolean>();
  const seen: string[] = [];
  const w = workflow(async c => { seen.push(c.attemptId); return gate.promise; },
    async c => { seen.push(c.attemptId); return c.output === 'candidate'; });
  await w.start();
  const ticket = w.request();
  const allow = command({ ...ticket, allow: true });
  expect(w.send(allow).ok).toBe(true);
  expect(w.send(allow).ok).toBe(true);
  expect(w.send(command({ ...ticket, allow: false }), 'other')).toEqual({ ok: false, reason: 'conflict' });
  expect(seen).toEqual(Array(2).fill(store.task(w.id)!.attemptId));
  expect(w.view().status).toBe('checking');
  gate.resolve(true);
  await Bun.sleep(0);
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'delivered', evidence: { independent: true, tests: true, review: true } });
  expect(w.send(command({ type: 'task.revise', ...w.target(), goal: 'New' })).ok).toBe(true);
  expect(w.view().previous).toMatchObject({ review: true, tests: true });
  expect(w.view().evidence).toEqual({ candidate: false, independent: false });
  expect(w.send(command({ type: 'task.retry', ...w.target() })).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view().status).toBe('verifying');
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
});

test('expired, lost, denied or revised approvals cannot release a check', async () => {
  const w = workflow();
  await w.start();
  const expired = w.request();
  now += 300000;
  expect(w.send(command({ ...expired, allow: true }))).toEqual({ ok: false, reason: 'expired' });
  const lost = w.request();
  w.reopen();
  expect(w.view().approval).toBeUndefined();
  expect(w.send(command({ ...lost, allow: true })).ok).toBe(false);
  const denied = w.request();
  expect(w.send(command({ ...denied, allow: false })).ok).toBe(true);
  expect(w.view().reason).toBe('denied');
  const stale = w.request();
  expect(w.send(command({ type: 'task.revise', ...w.target(), goal: 'Changed' })).ok).toBe(true);
  expect(w.send(command({ ...stale, allow: true })).ok).toBe(false);
  expect(w.view().approval).toBeUndefined();
});

test('failed checks never deliver, even on a normal executor return', async () => {
  const w = workflow(async () => { throw Error('private'); });
  await w.start();
  w.send(command({ ...w.request(), allow: true }));
  await Bun.sleep(0);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed',
    evidence: { independent: false, review: false, tests: true } });
});

test('pause fences late checks and prevents overlap, cancellation is terminal', async () => {
  const gate = Promise.withResolvers<boolean>();
  const w = workflow(async () => gate.promise);
  await w.start();
  w.send(command({ ...w.request(), allow: true }));
  expect(w.send(command({ type: 'task.pause', ...w.target() })).ok).toBe(true);
  const retry = command({ type: 'task.retry', ...w.target() });
  expect(w.send(retry).ok).toBe(false);
  gate.resolve(true);
  await Bun.sleep(0);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'paused' });
  expect(w.send(retry).ok).toBe(true);
  expect(w.send(command({ type: 'task.cancel', ...w.target() })).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view().status).toBe('cancelled');
  expect(w.send(command({ type: 'task.retry', ...w.target() })).ok).toBe(false);
});

for (const boundary of ['disable', 'restart', 'drift']) {
  test(`late checks cannot deliver across ${boundary}`, async () => {
    const gate = Promise.withResolvers<boolean>();
    const w = workflow(async () => gate.promise);
    await w.start();
    w.send(command({ ...w.request(), allow: true }));
    if (boundary === 'restart') w.reopen();
    if (boundary === 'disable') {
      accepted(command({ type: 'configure', expectedRevision: 1, enabled: false }));
      accepted(command({ type: 'configure', expectedRevision: 2, enabled: true }));
    }
    if (boundary === 'drift') w.registry.clear();
    gate.resolve(true);
    await Bun.sleep(0);
    expect(w.view()).toMatchObject({
      status: 'waiting', evidence: { independent: false },
      reason: boundary === 'restart' ? 'interrupted' : boundary === 'disable' ? 'disabled' : 'executor_unavailable',
    });
    expect(w.view().approval).toBeUndefined();
  });
}

function development(overrides: Partial<Record<Step, Partial<ReturnType<typeof evidence>>>> = {},
  integrated = Promise.resolve('integrated')) {
  const proofFor = (role: Step) => ({ ...evidence(role), ...overrides[role] });
  accepted(enable());
  const conversationId = accepted(topic());
  const project = { ...env, preparation: { implementation: fingerprint(proofFor('implementation'))!, samples: fingerprint(proofFor('samples'))! } };
  const created = store.apply(device, command({
    type: 'task.create', expectedRevision: 1, conversationId, projectId: env.projectId, environmentRevision: 1, goal: 'Build',
  }), () => project);
  if (!created.ok) throw Error('missing task');
  const id = created.id;
  const calls: Parameters<IsolatedExecutor['run']>[0][] = [];
  const implementation = Promise.withResolvers<string>();
  const samples = Promise.withResolvers<string>();
  const registry = new Map<string, IsolatedExecutor>();
  const proofs = new Map<Step, ReturnType<typeof evidence>>();
  for (const [role, result] of [
    ['integration', integrated], ['implementation', implementation.promise], ['samples', samples.promise],
  ] as const) {
    const fingerprint = role === 'integration' ? project.fingerprint : project.preparation[role];
    registry.set(fingerprint, {
      ...fake(input => { calls.push(input); return result; }),
      inspect: () => ({ ...env, fingerprint }),
    });
    const proof = proofFor(role);
    if (!store.admissions.admit(registry.get(fingerprint)!, () => proof)) throw Error('Synthetic admission failed');
    proofs.set(role, proof);
  }
  return { id, calls, registry, implementation, samples, project, proofs,
    start: () => store.execute(id, registry, () => project),
    view: () => store.read({ type: 'task', id, limit: 1 }) };
}

test('parallel workers feed one pinned integration, with private artifacts and separate worker IDs', async () => {
  const w = development();
  const done = w.start();
  expect(w.calls.map(c => c.step)).toEqual(['implementation', 'samples']);
  w.samples.resolve('private data');
  await Bun.sleep(0);
  expect(w.calls).toHaveLength(2);
  expect(w.view()).toMatchObject({ status: 'running', steps: [
    { step: 'implementation', status: 'running' }, { step: 'samples', status: 'succeeded' },
  ] });
  w.implementation.resolve('private patch');
  await done;
  expect(w.calls[2]).toMatchObject({ step: 'integration', goal: 'Build',
    artifacts: { implementation: 'private patch', samples: 'private data' } });
  expect(new Set(w.calls.map(c => c.attemptId)).size).toBe(3);
  expect(store.task(w.id)?.output).toBe('integrated');
  expect(w.view()).toMatchObject({ status: 'verifying', evidence: { independent: false } });
  expect(JSON.stringify(w.view())).not.toContain('private');
});

for (const mode of ['missing', 'drift', 'removed', 'failure', 'restart', 'pause']) {
  test(`no fallback or integration after team ${mode}`, async () => {
    const w = development();
    if (mode === 'missing') w.registry.delete(w.project.preparation.samples);
    const done = w.start();
    if (mode === 'missing') expect(w.calls).toHaveLength(0);
    if (mode === 'drift') w.project.preparation.samples = 'replacement';
    if (mode === 'removed') w.registry.delete(w.project.preparation.implementation);
    if (mode === 'restart') {
      store.close();
      store = new SuperStore(home, () => now);
    }
    if (mode === 'pause') {
      accepted(command({ type: 'task.pause', taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision }));
    }
    if (mode === 'failure') {
      w.samples.reject(Error('private failure'));
      await Bun.sleep(0);
      expect(w.calls[0]?.signal.aborted).toBe(true);
    } else w.samples.resolve('sample');
    w.implementation.resolve('patch');
    await done;
    expect(w.calls.some(c => c.step === 'integration')).toBe(false);
    expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
    expect(JSON.stringify(w.view())).not.toContain('running');
  });
}

function planned(run: (input: { body: string; signal: AbortSignal }) => Promise<unknown>, pin?: string,
  limits: { timeoutMs?: number; maxConcurrent?: number } = {}, schedule?: (delay: number, fire: () => void) => () => void) {
  store.close();
  const policies = new Map<string, Policy>([[env.fingerprint, {
    maxCalls: 1, maxTotalCalls: 6, maxInput: 4000, ...limits,
    models: [{ id: 'alpha', version: 'v1', tier: 'standard' as const, limits: { input: 8000, overhead: 100, output: 500 }, run }],
  }]]);
  const open = () => new SuperStore(home, () => now, new Map(), policies, schedule);
  store = open();
  accepted(enable());
  const topicId = accepted(topic());
  const scope = { topic: topicId, project: env.projectId, fingerprint: env.fingerprint, revision: 1 };
  const create = command({ type: 'task.create', conversationId: topicId, projectId: env.projectId,
    environmentRevision: 1, expectedRevision: 1, goal: 'Example', model: pin });
  const id = accepted(create);
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
  return { id, create, policies, open, scope, target };
}

const proposal = { type: 'propose', goal: 'Example', steps: ['implementation'], checks: ['review', 'tests'] };

test('status, message, link and replay never call the planner; only scoped inputs reach it', async () => {
  const calls: string[] = [];
  const { id, create, scope } = planned(async ({ body }) => {
    calls.push(body);
    return proposal;
  }, 'alpha');
  const other = accepted(topic());
  accepted(command({ type: 'message.append', conversationId: scope.topic, text: 'unscoped' }));
  accepted(command({ type: 'task.link', conversationId: other, taskId: id }));
  accepted(create);
  store.context.put({ ...scope, topic: other }, 'source', 'constraint', 'foreign');
  store.context.put(scope, 'source', 'constraint', 'current');
  const note = { type: 'message.append', conversationId: scope.topic, text: 'scoped data',
    context: { projectId: scope.project, environmentRevision: 1, expectedRevision: 1 } } as const;
  expect(store.apply(device, command({ ...note, context: { ...note.context, environmentRevision: 2 } }), () => env).ok).toBe(false);
  accepted(command(note));
  expect(store.read({ type: 'messages', id: scope.topic, after: 0, limit: 10 })).toMatchObject({
    messages: [{ text: 'unscoped' }, { text: 'scoped data', context: { projectId: scope.project } }],
  });
  const query = { type: 'task', id, limit: 10 } as const;
  expect(store.read(query)).toMatchObject({ controller: { pin: 'alpha', calls: 0 } });
  expect(calls).toHaveLength(0);
  await execute(id, fake(async () => 'candidate'));
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain('current');
  expect(calls[0]).toContain('scoped data');
  expect(calls[0]).not.toMatch(/unscoped|foreign/);
  expect(store.read(query)).toMatchObject({ status: 'verifying',
    controller: { pin: 'alpha', calls: 1, last: { model: 'alpha', tier: 'standard', reason: 'pinned' } } });
});

test('interrupted calls consume a durable reservation, even after a restart and explicit retry', async () => {
  let release!: () => void;
  const { id, open, target } = planned(() => new Promise(resolve => { release = () => resolve(proposal); }));
  let workers = 0;
  const worker = fake(async () => { workers++; return 'unexpected'; });
  const pending = execute(id, worker);
  store.close();
  store = open();
  release();
  await pending;
  accepted(command({ type: 'task.retry', ...target() }));
  await execute(id, worker);
  expect(store.task(id)?.reason).toBe('budget_exhausted');
  expect(workers).toBe(0);
});

for (const change of ['pause', 'removed', 'limits', 'deleted', 'malformed', 'clarify'] as const) {
  test('planning stops before dispatch on ' + change, async () => {
    let release!: () => void;
    const { id, policies, scope, target } = planned(() => new Promise(resolve => {
      release = () => resolve(change === 'malformed' ? { ...proposal, tools: true } :
        change === 'clarify' ? { type: 'clarify', text: 'Which?' } : proposal);
    }), 'alpha');
    store.context.put(scope, 'one', 'turn', 'Synthetic');
    let workers = 0;
    const pending = execute(id, fake(async () => { workers++; return 'unexpected'; }));
    if (change === 'pause') accepted(command({ type: 'task.pause', ...target() }));
    if (change === 'removed') policies.clear();
    if (change === 'limits') policies.get(env.fingerprint)!.maxInput = 1;
    if (change === 'deleted') store.context.remove(scope, 'one');
    release();
    await pending;
    expect(store.task(id)).toMatchObject({ status: 'waiting', output: null });
    expect(workers).toBe(0);
  });
}

function reference(conversationId: string, text = 'original') {
  accepted(command({ type: 'message.append', conversationId, text,
    context: { projectId: env.projectId, environmentRevision: 1, expectedRevision: 1 } }));
  return { conversationId, source: store.watermark().cursor, sourceRevision: 1, expectedRevision: 1 };
}

test('source edits compare revisions across devices and invalidate only consumed references', async () => {
  const inputs: string[] = [];
  const { scope, id, open } = planned(async ({ body }) => { inputs.push(body); return proposal; });
  const ref = reference(scope.topic);
  const edit = command({ type: 'message.correct', ...ref, text: 'replacement' });
  accepted(edit);
  expect(store.apply('second', command({ type: 'message.withdraw', ...ref }))).toEqual({ ok: false, reason: 'conflict' });
  await execute(id, fake(async () => 'candidate'));
  expect(inputs[0]).toContain('replacement');
  expect(inputs[0]).not.toContain('original');
  accepted(command({ type: 'message.withdraw', ...reference(scope.topic, 'later') }));
  expect(store.task(id)?.status).toBe('verifying');
  store.close();
  store = open();
  accepted(command({ type: 'message.withdraw', ...ref, sourceRevision: 2 }));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'reference_changed', output: null });
  accepted(edit);
  expect(store.context.read(scope, false).recent).toEqual([]);
  expect(store.read({ type: 'messages', id: scope.topic, after: 0, limit: 1 })).toMatchObject({
    messages: [{ cursor: ref.source, context: { sourceRevision: 3, withdrawn: true } }],
  });
});

test('withdrawal aborts in-flight planning and fences late proposals', async () => {
  let release!: () => void;
  const { scope, id } = planned(({ signal }) => new Promise(resolve => {
    release = () => { expect(signal.aborted).toBe(true); resolve(proposal); };
  }));
  const ref = reference(scope.topic);
  const pending = execute(id, fake(async () => 'unexpected'));
  accepted(command({ type: 'message.withdraw', ...ref }));
  release();
  await pending;
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'reference_changed', output: null });
});

const dropEvidence = `
  DROP INDEX attempt_sources;
  DROP TABLE candidates;
  ALTER TABLE reports DROP COLUMN binding;
  ALTER TABLE task_history DROP COLUMN binding;
`;

const dropMetering = `
  ${dropEvidence}
  DROP TABLE worker_calls;
  ALTER TABLE controllers DROP COLUMN totalLimit;
  ALTER TABLE controllers DROP COLUMN plannerLimit;
  ALTER TABLE controller_calls DROP COLUMN inputTokens;
  ALTER TABLE controller_calls DROP COLUMN outputTokens;
  ALTER TABLE controller_calls DROP COLUMN reservedMicros;
  ALTER TABLE controller_calls DROP COLUMN settledMicros;`;

test('v5 upgrade recovers reference scope and conservatively invalidates old candidates', async () => {
  const { scope, id, open } = planned(async () => proposal);
  const ref = reference(scope.topic);
  await execute(id, fake(async () => 'candidate'));
  store.close();
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  db.exec(`${dropMetering} DROP TRIGGER remember_removed; DROP TABLE context_removed; DROP TABLE planner_replies; DROP TABLE model_aliases; DROP TABLE plan_sources;
    DROP INDEX controller_deadlines;
    ALTER TABLE controllers DROP COLUMN deadline;
    ALTER TABLE controllers DROP COLUMN maxConcurrent;
    ALTER TABLE controllers DROP COLUMN catalog;
    ALTER TABLE controllers DROP COLUMN callLimit;
    ALTER TABLE controllers DROP COLUMN extraCalls;
    ALTER TABLE controller_calls DROP COLUMN version;
    DROP TRIGGER invalidate_segment_update;
    DROP TRIGGER invalidate_segment_delete;
    DROP TABLE context_segments;
    DROP INDEX context_source;
    ALTER TABLE context_entries DROP COLUMN excerptEnd;
    ALTER TABLE context_entries DROP COLUMN sourceRevision;
    ALTER TABLE message_context DROP COLUMN sourceRevision;
    ALTER TABLE message_context DROP COLUMN withdrawn;
    ALTER TABLE message_context DROP COLUMN fingerprint;
    PRAGMA user_version=5`);
  db.close();
  store = open();
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'verification_failed', output: null });
  accepted(command({ type: 'message.withdraw', ...ref }));
  expect(store.task(id)?.reason).toBe('reference_changed');
  expect(store.context.read(scope, false).recent).toEqual([]);
});

for (const stage of ['planning', 'execution', 'restart']) {
  test('same alias and callback cannot hide model version drift during ' + stage, async () => {
    const { id, policies, open } = planned(async () => {
      if (stage === 'planning') drift();
      return proposal;
    }, 'alpha');
    function drift() { policies.get(env.fingerprint)!.models[0]!.version = 'v2'; }
    if (stage === 'restart') {
      store.close();
      drift();
      store = open();
      accepted(command({ type: 'task.retry', taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision }));
    }
    let runs = 0;
    await execute(id, fake(async () => { runs++; drift(); return 'old'; }));
    expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'model_unavailable', output: null });
    expect(runs).toBe(stage === 'execution' ? 1 : 0);
  });
}

test('hard total tightened while planning blocks worker and survives retry accounting', async () => {
  const { id, policies, open, target } = planned(async () => {
    policies.get(env.fingerprint)!.maxTotalCalls = 1;
    return proposal;
  });
  let runs = 0;
  const worker = fake(async () => { runs++; return 'unexpected'; });
  await execute(id, worker);
  expect(store.task(id)?.reason).toBe('budget_exhausted');
  store.close();
  store = open();
  policies.get(env.fingerprint)!.maxCalls = 3;
  accepted(command({ type: 'task.retry', ...target() }));
  await execute(id, worker);
  expect(runs).toBe(0);
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({ controller: {
    totalCalls: 1, last: { version: 'v1' },
  } });
});


test('parallel preparation consumes the shared allowance before integration', async () => {
  store.close();
  store = new SuperStore(home, () => now, new Map(), new Map([[env.fingerprint, {
    maxCalls: 1, maxTotalCalls: 3, maxInput: 4000,
    models: [{ id: 'beta', version: 'v1', tier: 'deep', limits: { input: 4000, output: 100, overhead: 100 },
      run: async () => ({ ...proposal, goal: 'Build', steps: ['implementation', 'samples', 'integration'] }) }],
  }]]));
  const w = development();
  w.implementation.resolve('patch');
  w.samples.resolve('samples');
  await w.start();
  expect(w.calls.map(c => c.step)).toEqual(['implementation', 'samples']);
  expect(w.view()).toMatchObject({ reason: 'budget_exhausted', controller: { calls: 1, totalCalls: 3 } });
});

test('advertised aliases cannot be reassigned across restarts', () => {
  const { policies, open } = planned(async () => proposal);
  store.close();
  policies.get(env.fingerprint)!.models[0]!.version = 'v2';
  store = open();
  expect(() => store.models(env.fingerprint)).toThrow('Model alias changed');
});

test('one remaining call cannot start half of a verification pair', async () => {
  let checks = 0;
  store.close();
  store = new SuperStore(home, () => now, new Map([[env.fingerprint, {
    review: async () => { checks++; return true; },
    tests: async () => { checks++; return true; },
  }]]), new Map([[env.fingerprint, {
    maxCalls: 1, maxTotalCalls: 3, maxInput: 4000,
    models: [{ id: 'alpha', version: 'v1', tier: 'standard', limits: { input: 4000, output: 100, overhead: 100 },
      run: async () => ({ ...proposal, goal: 'Synthetic check' }) }],
  }]]));
  const { id } = setup();
  const worker = fake(async () => 'candidate');
  await execute(id, worker);
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
  const send = (input: SuperCommand) => store.apply(device, input, () => env, new Map([[env.fingerprint, worker]]));
  expect(send(command({ type: 'task.request', ...target() })).ok).toBe(true);
  const view = store.read({ type: 'task', id, limit: 1 });
  if (view?.type !== 'task' || !view.approval) throw Error('Expected ticket');
  expect(send(command({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true })).ok).toBe(true);
  expect(checks).toBe(0);
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({
    status: 'waiting', reason: 'budget_exhausted', controller: { totalCalls: 2 },
  });
});

test('only references in the actual packet can interrupt a running worker', async () => {
  const { scope, id } = planned(async () => proposal);
  const excluded = reference(scope.topic, 'x'.repeat(5000));
  const included = reference(scope.topic, 'current');
  const started = Promise.withResolvers<AbortSignal>();
  const output = Promise.withResolvers<string>();
  const pending = execute(id, fake(({ signal }) => {
    started.resolve(signal);
    return output.promise;
  }));
  const signal = await started.promise;
  accepted(command({ type: 'message.withdraw', ...excluded }));
  expect(signal.aborted).toBe(false);
  accepted(command({ type: 'message.correct', ...included, text: 'new' }));
  expect(signal.aborted).toBe(true);
  output.resolve('late candidate');
  await pending;
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'reference_changed', output: null });
});

test('expired worker stays charged until it actually exits and cannot publish late output', async () => {
  let alarm!: () => void;
  const { id, create, target } = planned(async () => proposal, undefined, { timeoutMs: 50, maxConcurrent: 1 },
    (_, fire) => { alarm = fire; return () => {}; });
  const gate = Promise.withResolvers<string>();
  const started = Promise.withResolvers<AbortSignal>();
  const pending = execute(id, fake(({ signal }) => { started.resolve(signal); return gate.promise; }));
  const signal = await started.promise;
  now += 50;
  alarm();
  expect(signal.aborted).toBe(true);
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'deadline_exceeded' });
  expect(store.apply(device, command({ type: 'task.retry', ...target() })).ok).toBe(false);
  const other = accepted(command(create.action));
  const worker = fake(async () => 'fresh');
  await execute(other, worker);
  expect(store.read({ type: 'task', id: other, limit: 1 })).toMatchObject({
    reason: 'concurrency_limit', controller: { totalCalls: 0 },
  });
  gate.resolve('late');
  await pending;
  expect(store.task(id)?.output).toBeNull();
  accepted(command({ type: 'task.retry', taskId: other, taskRevision: store.task(other)!.taskRevision, expectedRevision: 1 }));
  await execute(other, worker);
  expect(store.task(other)?.output).toBe('fresh');
});

test('deadline includes offline time and cannot be extended by retrying', async () => {
  const { id, open, target } = planned(async () => proposal, undefined, { timeoutMs: 100 });
  await execute(id, fake(async () => 'candidate'));
  store.close();
  now += 101;
  store = open();
  expect(store.task(id)).toMatchObject({ reason: 'deadline_exceeded', output: null });
  accepted(command({ type: 'task.retry', ...target() }));
  await execute(id, fake(async () => 'late'));
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({
    reason: 'deadline_exceeded', controller: { deadline: 200, calls: 1 },
  });
});

test('planner returning at the deadline cannot dispatch even before the timer runs', async () => {
  const { id } = planned(async () => { now += 100; return proposal; }, undefined, { timeoutMs: 100 });
  let calls = 0;
  await execute(id, fake(async () => { calls++; return 'late'; }));
  expect(calls).toBe(0);
  expect(store.task(id)?.reason).toBe('deadline_exceeded');
});

test('a tighter concurrency cap prevents both preparation calls without charging either', async () => {
  store.close();
  const policy = {
    maxConcurrent: 2, maxCalls: 1, maxTotalCalls: 6, maxInput: 4000,
    models: [{ id: 'beta', version: 'v1', tier: 'deep' as const, limits: { input: 4000, output: 100, overhead: 100 },
      run: async () => {
        policy.maxConcurrent = 1;
        return { ...proposal, goal: 'Build', steps: ['implementation', 'samples', 'integration'] };
      } }],
  };
  store = new SuperStore(home, () => now, new Map(), new Map([[env.fingerprint, policy]]));
  const w = development();
  await w.start();
  expect(w.calls).toEqual([]);
  expect(w.view()).toMatchObject({ reason: 'concurrency_limit', controller: { totalCalls: 1, maxConcurrent: 2 } });
});

test('verification requires two slots, respects the original deadline and discards late verdicts', async () => {
  const policy = {
    timeoutMs: 100, maxConcurrent: 2, maxCalls: 1, maxTotalCalls: 6, maxInput: 4000,
    models: [{ id: 'alpha', version: 'v1', tier: 'standard' as const, limits: { input: 4000, output: 100, overhead: 100 },
      run: async () => ({ ...proposal, goal: 'Synthetic check' }) }],
  };
  const done = Promise.withResolvers<boolean>();
  const signals: AbortSignal[] = [];
  let fire!: () => void;
  store.close();
  store = new SuperStore(home, () => now, new Map([[env.fingerprint, {
    review: async ({ signal }) => { signals.push(signal); return done.promise; },
    tests: async ({ signal }) => { signals.push(signal); return done.promise; },
  }]]), new Map([[env.fingerprint, policy]]), (_, cb) => { fire = cb; return () => {}; });
  const { id } = setup();
  const worker = fake(async () => 'candidate');
  await execute(id, worker);
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
  const send = (input: SuperCommand) => store.apply(device, input, () => env, new Map([[env.fingerprint, worker]]));
  const approve = () => {
    expect(send(command({ type: 'task.request', ...target() })).ok).toBe(true);
    const view = store.read({ type: 'task', id, limit: 1 });
    if (view?.type !== 'task' || !view.approval) throw Error('Expected ticket');
    expect(view.approval.expiresAt).toBe(200);
    expect(send(command({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true })).ok).toBe(true);
  };
  policy.maxConcurrent = 1;
  approve();
  expect(signals).toHaveLength(0);
  expect(store.task(id)).toMatchObject({ status: 'verifying', reason: 'concurrency_limit', output: 'candidate' });
  policy.maxConcurrent = 2;
  approve();
  expect(signals).toHaveLength(2);
  now = 200;
  fire();
  expect(signals.every(s => s.aborted)).toBe(true);
  done.resolve(true);
  await Bun.sleep(0);
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({
    status: 'waiting', reason: 'deadline_exceeded', controller: { totalCalls: 4 },
    evidence: { candidate: false, independent: false },
  });
});

for (const type of ['answer', 'clarify'] as const) {
  test(type + ' stays in its original topic, never dispatches and is invalidated with its source', async () => {
    store.close();
    const open = () => new SuperStore(home, () => now, new Map(), new Map([[env.fingerprint, {
      maxCalls: 1, maxTotalCalls: 2, maxInput: 4000,
      models: [{ id: 'quick', version: 'v1', tier: 'fast', limits: { input: 4000, output: 100, overhead: 100 },
        run: async () => ({ type, text: 'Synthetic reply' }) }],
    }]]));
    store = open();
    accepted(enable());
    const conversationId = accepted(topic());
    const ref = reference(conversationId);
    const id = accepted(command({ type: 'task.create', goal: 'Explain example', projectId: env.projectId,
      conversationId, environmentRevision: 1, expectedRevision: 1 }));
    const other = accepted(topic());
    accepted(command({ type: 'task.link', conversationId: other, taskId: id }));
    let workers = 0;
    await execute(id, fake(async () => { workers++; return 'unexpected'; }));
    expect(workers).toBe(0);
    expect(store.task(id)).toMatchObject({ status: 'waiting', reason: type === 'answer' ? 'answered' : 'needs_clarification' });
    const messages = (topic: string) => store.read({ type: 'messages', id: topic, after: ref.source, limit: 10 });
    expect(messages(conversationId)).toMatchObject({ messages: [{
      text: 'Synthetic reply', reply: { type, taskId: id, invalid: false },
    }] });
    expect(messages(other)).toMatchObject({ messages: [] });
    expect(JSON.stringify(store.read({ type: 'task', id, limit: 1 }))).not.toContain('Synthetic reply');
    store.close();
    store = open();
    expect(JSON.stringify(messages(conversationId))).toContain('Synthetic reply');
    accepted(command({ type: 'message.withdraw', ...ref }));
    expect(JSON.stringify(messages(conversationId))).not.toContain('Synthetic reply');
    expect(messages(conversationId)).toMatchObject({ messages: [{ reply: { invalid: true } }] });
    expect(store.context.read({ topic: conversationId, project: env.projectId, fingerprint: env.fingerprint, revision: 1 }, false).recent).toEqual([]);
  });
}

test('old references are mandatory, deduplicated and invalidate dependent candidates after restart', async () => {
  const calls: string[] = [];
  const { scope, id, policies, open } = planned(async ({ body }) => { calls.push(body); return proposal; });
  const ref = reference(scope.topic, 'first');
  accepted(command({ type: 'message.correct', ...ref, text: 'corrected' }));
  const omitted = reference(scope.topic, 'Example unused');
  for (let i = 0; i < 12; i++) reference(scope.topic, 'later');
  const source = { id: 'message-' + ref.source, sourceRevision: 2 };
  policies.get(env.fingerprint)!.recall = (s, goal) => {
    expect(s).toEqual(scope);
    expect(goal).toBe('Example');
    return [source, source];
  };
  await execute(id, fake(async () => 'candidate'));
  expect(JSON.parse(calls[0]!).references).toEqual([{ ...source, text: 'corrected' }]);
  expect(calls[0]).not.toMatch(/first|unused/);
  store.close();
  store = open();
  accepted(command({ type: 'message.withdraw', ...omitted }));
  expect(store.task(id)?.status).toBe('verifying');
  accepted(command({ type: 'message.withdraw', ...ref, sourceRevision: 2 }));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'reference_changed', output: null });
});

for (const mode of ['stale', 'oversize', 'revoked', 'environment']) {
  test('mandatory reference fails closed on ' + mode, async () => {
    let calls = 0;
    const { scope, id, policies } = planned(async () => {
      calls++;
      if (mode === 'revoked') delete policies.get(env.fingerprint)!.recall;
      if (mode === 'environment') worker.inspect = () => ({ ...env, revision: 2 });
      return proposal;
    });
    const ref = reference(scope.topic, mode === 'oversize' ? 'x'.repeat(5000) : 'original');
    policies.get(env.fingerprint)!.recall = () => [{ id: 'message-' + ref.source, sourceRevision: 1 }];
    if (mode === 'stale') accepted(command({ type: 'message.correct', ...ref, text: 'changed' }));
    let workers = 0;
    const worker = fake(async () => { workers++; return 'unexpected'; });
    await execute(id, worker);
    expect(calls).toBe(mode === 'stale' || mode === 'oversize' ? 0 : 1);
    expect(workers).toBe(0);
    expect(store.task(id)?.status).toBe('waiting');
    if (mode === 'oversize') expect(store.task(id)?.reason).toBe('budget_exhausted');
    if (mode === 'stale') expect(store.task(id)?.reason).toBe('reference_changed');
  });
}

test('v9 upgrade preserves sealed references and binds excerpt-only planning to the original', async () => {
  const calls: string[] = [];
  const { scope, id, policies, open, target } = planned(async ({ body }) => { calls.push(body); return proposal; });
  const ref = reference(scope.topic, 'Decision. ' + 'x'.repeat(5000));
  for (let i = 0; i < 12; i++) reference(scope.topic, 'later');
  store.context.read(scope, false);
  store.close();
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  db.exec(`${dropMetering} DROP TRIGGER remember_removed;
    DROP TABLE context_removed;
    ALTER TABLE context_entries DROP COLUMN excerptEnd;
    ALTER TABLE context_segments DROP COLUMN summary;
    DROP TRIGGER invalidate_segment_update;
    CREATE TRIGGER invalidate_segment_update AFTER UPDATE ON context_entries BEGIN
      DELETE FROM context_segments WHERE scope=OLD.scope AND lastSeq>=OLD.sequence;
    END;
    PRAGMA user_version=9`);
  db.close();
  policies.get(env.fingerprint)!.recall = () => [
    { id: 'message-' + ref.source, sourceRevision: 1, excerpt: true },
  ];
  store = open();
  accepted(command({ type: 'task.retry', ...target() }));
  await execute(id, fake(async () => 'candidate'));
  expect(JSON.parse(calls[0]!).references).toEqual([
    { id: 'message-' + ref.source, sourceRevision: 1, excerpt: true, text: 'Decision.' },
  ]);
  expect(store.task(id)?.status).toBe('verifying');
  const check = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
  expect(check.query('PRAGMA user_version').get()).toEqual({ user_version: 15 });
  expect(check.query('SELECT sources FROM context_segments').all()).toHaveLength(1);
  check.close();
  accepted(command({ type: 'message.correct', ...ref, text: 'Revised.' }));
  expect(store.task(id)?.reason).toBe('reference_changed');
});

test('a mismatched index version cannot bind a different message revision during reservation', async () => {
  let calls = 0;
  const { scope, id, policies } = planned(async () => { calls++; return proposal; });
  const ref = reference(scope.topic);
  const source = { id: 'message-' + ref.source, sourceRevision: 2 };
  store.context.put(scope, source.id, 'turn', 'uncommitted change');
  policies.get(env.fingerprint)!.recall = () => [source];
  await execute(id, fake(async () => 'unexpected'));
  expect(calls).toBe(0);
  expect(store.task(id)?.status).toBe('waiting');
  expect(store.read({ type: 'task', id, limit: 10 })).toMatchObject({ controller: { calls: 0 } });
});

function summaryFixture(policy: Policy, topic: string) {
  const refs = Array.from({ length: 12 }, (_, i) => reference(topic, 'Original ' + i));
  const anchor = { id: 'message-' + refs[0]!.source, sourceRevision: 1 };
  policy.summarize = () => anchor;
  policy.maxCalls = 2;
  return { refs, anchor, items: [{ kind: 'decision', ...anchor, text: 'Original 0' }] };
}

test('summary reservations and cached plans depend on the entire original segment across restart', async () => {
  const calls: string[] = [];
  const { scope, id, policies, open, create } = planned(async ({ body }) => {
    calls.push(body);
    return JSON.parse(body).type === 'summarize' ? items : proposal;
  });
  const { refs, items } = summaryFixture(policies.get(env.fingerprint)!, scope.topic);
  for (let i = 0; i < 12; i++) reference(scope.topic, 'later');
  store.context.put(scope, 'rule', 'constraint', 'mandatory');
  await execute(id, fake(async () => 'candidate'));
  expect(JSON.parse(calls[0]!).originals).toHaveLength(12);
  expect(calls[0]).not.toMatch(/later|mandatory/);
  expect(JSON.parse(calls[1]!)).toMatchObject({ summary: items, constraints: [{ id: 'rule', text: 'mandatory' }] });
  expect(calls[1]).not.toContain('Original 11');
  expect(store.read({ type: 'task', id, limit: 10 })).toMatchObject({ controller: { calls: 2, totalCalls: 3 } });
  store.close();
  store = open();
  const second = accepted(command(create.action));
  await execute(second, fake(async () => 'candidate'));
  expect(calls).toHaveLength(3);
  expect(JSON.parse(calls[2]!).summary).toEqual(items);
  expect(store.task(second)?.status).toBe('verifying');
  accepted(command({ type: 'message.withdraw', ...refs[11]! }));
  for (const task of [id, second]) expect(store.task(task)?.reason).toBe('reference_changed');
});

for (const mode of ['oversize', 'calls', 'invalid', 'revoked', 'expired', 'edited']) {
  test('no dispatch after summary failure: ' + mode, async () => {
    let calls = 0;
    const { scope, id, policies } = planned(async () => {
      calls++;
      if (mode === 'revoked') delete policy.summarize;
      if (mode === 'expired') now += 1001;
      if (mode === 'edited') accepted(command({ type: 'message.correct', ...refs[2]!, text: 'replacement' }));
      return mode === 'invalid' ? [{ ...items[0], text: 'fabrication' }] : items;
    }, undefined, { timeoutMs: 1000 });
    const policy = policies.get(env.fingerprint)!;
    const { refs, anchor, items } = summaryFixture(policy, scope.topic);
    if (mode === 'oversize') policy.maxInput = 200;
    if (mode === 'calls') policy.maxCalls = 1;
    let workers = 0;
    await execute(id, fake(async () => { workers++; return 'unexpected'; }));
    expect(calls).toBe(mode === 'oversize' ? 0 : 1);
    expect(workers).toBe(0);
    expect(store.task(id)?.status).toBe('waiting');
    if (mode === 'calls' || mode === 'oversize') expect(store.task(id)?.reason).toBe('budget_exhausted');
    if (mode !== 'calls') expect(store.context.segment(scope, anchor)?.cached).toBeUndefined();
  });
}

test('escalation retains both summary dependencies and history only seen by the first tier', async () => {
  const packets: string[] = [];
  const { scope, policies, create } = planned(async ({ body }) => {
    if (JSON.parse(body).type === 'summarize') return items;
    packets.push(body);
    return { type: 'escalate' };
  });
  const policy = policies.get(env.fingerprint)!;
  const { items } = summaryFixture(policy, scope.topic);
  policy.models = [...policy.models, { id: 'beta', version: 'v1', tier: 'deep',
    limits: { input: 500, overhead: 0, output: 100 }, run: async ({ body }) => {
      packets.push(body);
      return proposal;
    } }];
  policy.maxCalls = 3;
  const id = accepted(command(create.action));
  const recent = reference(scope.topic, 'unique ' + 'x'.repeat(500));
  await execute(id, fake(async () => 'candidate'));
  expect(store.task(id)?.status).toBe('verifying');
  expect(packets).toHaveLength(2);
  for (const body of packets) expect(JSON.parse(body).summary).toEqual(items);
  expect(packets[0]).toContain('unique');
  expect(packets[1]).not.toContain('unique');
  accepted(command({ type: 'message.withdraw', ...recent }));
  expect(store.task(id)?.reason).toBe('reference_changed');
});

test('concurrent tasks cannot charge twice for the same pending segment', async () => {
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  const { scope, id, policies, create } = planned(async ({ body }) => {
    calls++;
    await pending.promise;
    return JSON.parse(body).type === 'summarize' ? items : proposal;
  });
  const { items } = summaryFixture(policies.get(env.fingerprint)!, scope.topic);
  const second = accepted(command(create.action));
  const worker = fake(async () => 'candidate');
  const first = execute(id, worker);
  const other = execute(second, worker);
  expect(calls).toBe(1);
  pending.resolve();
  await Promise.all([first, other]);
  expect(store.task(second)?.reason).toBe('concurrency_limit');
  expect(store.task(id)?.status).toBe('verifying');
  expect(calls).toBe(2);
});

for (const tier of ['standard', 'deep']) {
  test('retrieval tracks only packed references and revokes approval on a change to ' + tier, async () => {
    const packets: string[] = [];
    const { scope, policies, create } = planned(async ({ body }) => {
      packets.push(body);
      return { type: 'escalate' };
    });
    const policy = policies.get(env.fingerprint)!;
    policy.retrieval = true;
    policy.maxCalls = 2;
    policy.models = [...policy.models, { id: 'beta', version: 'v1', tier: 'deep',
      limits: { input: 900, overhead: 0, output: 100 }, run: async ({ body }) => {
        packets.push(body);
        return proposal;
      } }];
    const id = accepted(command(create.action));
    const deep = reference(scope.topic, 'example ' + 'd'.repeat(500));
    const standard = reference(scope.topic, 'Example ' + 's'.repeat(3600));
    const skipped = reference(scope.topic, 'Example ' + 'x'.repeat(5000));
    for (let i = 0; i < 12; i++) reference(scope.topic, 'later');
    store.close();
    store = new SuperStore(home, () => now, new Map([[env.fingerprint, {
      review: async () => true, tests: async () => true,
    }]]), policies);
    accepted(command({ type: 'task.retry', taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision }));
    const worker = fake(async () => 'candidate');
    await execute(id, worker);
    expect(packets.map(body => JSON.parse(body).related.map((item: { id: string }) => item.id)))
      .toEqual([[`message-${standard.source}`], [`message-${deep.source}`]]);
    const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
    const send = (input: SuperCommand) => store.apply(device, input, () => env, new Map([[env.fingerprint, worker]]));
    expect(send(command({ type: 'task.request', ...target() })).ok).toBe(true);
    const view = store.read({ type: 'task', id, limit: 1 });
    if (view?.type !== 'task' || !view.approval) throw Error('Expected ticket');
    accepted(command({ type: 'message.withdraw', ...skipped }));
    expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({ status: 'verifying', approval: view.approval });
    if (tier === 'standard') accepted(command({ type: 'message.withdraw', ...standard }));
    else accepted(command({ type: 'message.correct', ...deep, text: 'corrected' }));
    expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'reference_changed', output: null });
    expect(send(command({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true })).ok).toBe(false);
  });
}

test('disabling retrieval fences a proposal in flight', async () => {
  const { scope, id, policies } = planned(async () => {
    delete policies.get(env.fingerprint)!.retrieval;
    return proposal;
  });
  policies.get(env.fingerprint)!.retrieval = true;
  reference(scope.topic, 'Example');
  for (let i = 0; i < 12; i++) reference(scope.topic, 'later');
  await execute(id, fake(async () => 'unexpected'));
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'model_unavailable', output: null });
});

function usage(id: string) {
  const query = { type: 'task', id, limit: 1 } as const;
  const legacy = store.read(query);
  if (legacy?.type !== 'task') throw Error('Missing task');
  expect(legacy.controller).not.toHaveProperty('usage');
  expect(legacy.controller).not.toHaveProperty('totalUsage');
  const view = SuperViewSchema.parse(store.read({ ...query, plannerUsage: true }));
  if (view.type !== 'task') throw Error('Missing task');
  expect(view.controller).not.toHaveProperty('totalUsage');
  return view.controller!.usage!;
}

function totalUsage(id: string) {
  const view = SuperViewSchema.parse(store.read({ type: 'task', id, limit: 1, totalUsage: true }));
  if (view.type !== 'task') throw Error('Missing task');
  expect(view.controller).not.toHaveProperty('usage');
  return view.controller!.totalUsage!;
}

const tokenMeter = { countInput: () => 10, maxInputTokens: 20, maxOutputTokens: 5, inputMicros: 1, outputMicros: 2 };

test('summary and escalated planning share a durable cap and settle only adapter usage', async () => {
  const { policies, create, scope } = planned(async () => proposal);
  const policy = policies.get(env.fingerprint)!;
  const { items } = summaryFixture(policy, scope.topic);
  policy.maxCalls = 3;
  policy.maxPlannerMicros = 44;
  const base = { ...policy.models[0]!, meter: tokenMeter };
  policy.models = [{ ...base, run: async ({ body, reportOutputTokens }) => {
    reportOutputTokens!(1);
    return JSON.parse(body).type === 'summarize' ? items : { type: 'escalate' };
  } }, { ...base, id: 'deep', tier: 'deep' }];
  const id = accepted(command(create.action));
  await execute(id, fake(async () => 'candidate'));
  expect(store.task(id)?.status).toBe('verifying');
  const db = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
  expect(usage(id)).toEqual({
    synthetic: true, initialLimitMicros: 44, settledMicros: 24, pendingMicros: 20,
    pendingCalls: 1, unmeteredCalls: 0,
    last: { inputTokens: 10, reservedMicros: 20, settlement: null },
  });
  expect(db.query('SELECT reason,inputTokens,reservedMicros,settledMicros FROM controller_calls WHERE taskId=? ORDER BY rowid').all(id))
    .toEqual(['summary', 'initial', 'requested'].map((reason, i) => ({
      reason, inputTokens: 10, reservedMicros: 20, settledMicros: i === 2 ? null : 12,
    })));
  db.close();
});

test('interruption retains the planner reservation and removal of the cap cannot reset it', async () => {
  const gate = Promise.withResolvers<unknown>();
  let calls = 0;
  const { policies, open, create } = planned(async () => { calls++; return gate.promise; });
  const policy = policies.get(env.fingerprint)!;
  policy.maxCalls = 2;
  policy.maxPlannerMicros = 39;
  policy.models = [{ ...policy.models[0]!, meter: tokenMeter }];
  const id = accepted(command(create.action));
  const worker = fake(async () => 'unexpected');
  const pending = execute(id, worker);
  expect(calls).toBe(1);
  store.close();
  delete policy.maxPlannerMicros;
  store = open();
  expect(usage(id)).toMatchObject({ initialLimitMicros: 39, pendingCalls: 1, pendingMicros: 20, last: { settlement: null } });
  gate.resolve(proposal);
  await pending;
  accepted(command({ type: 'task.retry', taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision }));
  await execute(id, worker);
  expect(calls).toBe(1);
  expect(store.task(id)?.reason).toBe('budget_exhausted');
});

test('v11 calls remain unpriced after migration and block retries under a new cap', async () => {
  let calls = 0;
  const { id, policies, target, open } = planned(async () => { calls++; return { type: 'clarify', text: 'Which?' }; });
  const worker = fake(async () => 'unexpected');
  await execute(id, worker);
  store.close();
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  db.exec(`${dropMetering} PRAGMA user_version=11;`);
  db.close();
  store = open();
  const policy = policies.get(env.fingerprint)!;
  policy.maxCalls = 2;
  expect(usage(id)).toMatchObject({ unmeteredCalls: 1, last: null });
  policy.maxPlannerMicros = 100;
  policy.models = [{ ...policy.models[0]!, meter: tokenMeter }];
  accepted(command({ type: 'task.retry', ...target() }));
  await execute(id, worker);
  expect(calls).toBe(1);
  expect(store.task(id)?.reason).toBe('budget_exhausted');
});

for (const mode of ['overrun', 'duplicate', 'repriced', 'tightened']) {
  test('planner keeps its full reservation on ' + mode, async () => {
    const { id, policies } = planned(async () => proposal);
    const policy = policies.get(env.fingerprint)!;
    const meter = { ...tokenMeter };
    policy.maxPlannerMicros = 20;
    policy.models = [{ ...policy.models[0]!, meter, run: async ({ maxOutputTokens, reportOutputTokens }) => {
      expect(maxOutputTokens).toBe(5);
      reportOutputTokens!(mode === 'overrun' ? 6 : 1);
      if (mode === 'duplicate') reportOutputTokens!(0);
      if (mode === 'repriced') meter.inputMicros++;
      if (mode === 'tightened') policy.maxPlannerMicros = 19;
      return proposal;
    } }];
    let workers = 0;
    await execute(id, fake(async () => { workers++; return 'unexpected'; }));
    expect(workers).toBe(0);
    expect(store.task(id)?.reason).toBe(mode === 'repriced' ? 'model_unavailable' : 'budget_exhausted');
    const db = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
    expect(db.query('SELECT reservedMicros,settledMicros FROM controller_calls WHERE taskId=?').get(id))
      .toEqual({ reservedMicros: 20, settledMicros: null });
    db.close();
  });
}

test('zero cost and zero output are known after settlement', async () => {
  const { policies, create } = planned(async () => proposal);
  const policy = policies.get(env.fingerprint)!;
  policy.maxPlannerMicros = 0;
  policy.models = [{ ...policy.models[0]!, meter: { ...tokenMeter, inputMicros: 0, outputMicros: 0 },
    run: async ({ reportOutputTokens }) => { reportOutputTokens!(0); return proposal; } }];
  const id = accepted(command(create.action));
  await execute(id, fake(async () => 'candidate'));
  expect(usage(id)).toMatchObject({ initialLimitMicros: 0, settledMicros: 0, pendingCalls: 0, unmeteredCalls: 0,
    last: { inputTokens: 10, reservedMicros: 0, settlement: { outputTokens: 0, micros: 0 } } });
});

test('uncapped retries preserve unknown calls and never round an unsafe total', async () => {
  const { id, policies, target } = planned(async () => ({ type: 'clarify', text: 'Which?' }));
  const policy = policies.get(env.fingerprint)!;
  policy.maxCalls = 3;
  const worker = fake(async () => 'unexpected');
  await execute(id, worker);
  const price = 2 ** 52;
  policy.models = [{ ...policy.models[0]!, meter: { ...tokenMeter, countInput: () => 1, inputMicros: price, outputMicros: 0 },
    run: async ({ reportOutputTokens }) => {
      reportOutputTokens!(1);
      return { type: 'clarify', text: 'Which?' };
    } }];
  for (const total of [price, null]) {
    accepted(command({ type: 'task.retry', ...target() }));
    await execute(id, worker);
    expect(totalUsage(id)).toMatchObject({ unmeteredCalls: 1, settledMicros: total });
    expect(usage(id)).toMatchObject({ unmeteredCalls: 1, settledMicros: total,
      last: { settlement: { outputTokens: 1, micros: price } } });
  }
});

function priced(total: number | undefined, checks?: Checks, team = false) {
  store.close();
  const policy: Policy = {
    maxPlannerMicros: 40, maxTotalMicros: total, maxCalls: 2, maxTotalCalls: 8, maxInput: 4000,
    models: [{ id: 'alpha', version: 'v1', tier: team ? 'deep' : 'standard', meter: tokenMeter,
      limits: { input: 4000, output: 100, overhead: 100 },
      run: async ({ reportOutputTokens }) => {
        reportOutputTokens!(1); // Reserve 20, settle 12.
        return team ? { ...proposal, goal: 'Build', steps: ['implementation', 'samples', 'integration'] }
          : { ...proposal, goal: 'Synthetic check' };
      } }],
  };
  const open = () => new SuperStore(home, () => now, new Map(checks ? [[env.fingerprint, checks]] : []),
    new Map([[env.fingerprint, policy]]));
  store = open();
  return { policy, open };
}

test('strict planner-only clients can alternate reads with clients requesting task totals', async () => {
  priced(100);
  const { id } = setup();
  await execute(id, { ...fake(async ({ budget }) => { budget!.reportMicros(4); return 'candidate'; }), maxMicros: 5 });
  const query = { type: 'task', id, limit: 1, plannerUsage: true } as const;
  const oldQuery = SuperQuerySchema.options[1].omit({ totalUsage: true });
  const oldController = SuperViewSchema.options[1].shape.controller.unwrap().omit({ totalUsage: true });
  const both = { ...query, totalUsage: true } as const;
  expect(oldQuery.safeParse(both).success).toBe(false);
  expect(SuperQuerySchema.safeParse({ ...query, totalUsage: false }).success).toBe(false);
  const current = SuperViewSchema.parse(store.read(both));
  if (current.type !== 'task') throw Error('Missing task');
  expect(current.controller?.totalUsage?.settledMicros).toBe(16);
  expect(oldController.safeParse(current.controller).success).toBe(false);
  const legacy = store.read(oldQuery.parse(query));
  if (legacy?.type !== 'task') throw Error('Missing task');
  expect(oldController.parse(legacy.controller).usage?.settledMicros).toBe(12);
  expect(totalUsage(id)).toEqual(current.controller!.totalUsage!);
});

function charges(id: string) {
  const db = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
  try {
    return db.query('SELECT role,reservedMicros,settledMicros FROM worker_calls WHERE taskId=? ORDER BY rowid').all(id);
  } finally { db.close(); }
}

for (const total of [31, 32]) {
  test(`preparation reserves both workers before dispatch and integration uses settlements at ${total}`, async () => {
    const { policy } = priced(total, undefined, true);
    const w = development();
    delete policy.maxTotalMicros; // Creation ceiling survives removal.
    for (const worker of w.registry.values()) worker.maxMicros = 10;
    const pending = w.start();
    await Bun.sleep(0);
    expect(charges(w.id)).toHaveLength(total === 31 ? 0 : 2);
    expect(totalUsage(w.id)).toEqual({ synthetic: true, initialLimitMicros: total, settledMicros: 12,
      pendingMicros: total === 31 ? 0 : 20, pendingCalls: total === 31 ? 0 : 2, unmeteredCalls: 0 });
    for (const call of w.calls) call.budget!.reportMicros(5);
    w.implementation.resolve('patch');
    await Bun.sleep(0);
    if (total === 32) {
      expect(totalUsage(w.id)).toMatchObject({ settledMicros: 17, pendingMicros: 10, pendingCalls: 1 });
      expect(usage(w.id)).toMatchObject({ settledMicros: 12, pendingCalls: 0 });
    }
    w.samples.resolve('data');
    await pending;
    if (total === 31) {
      expect(w.calls).toHaveLength(0);
      expect(w.view()).toMatchObject({ reason: 'budget_exhausted', controller: { totalCalls: 1 } });
    } else {
      expect(charges(w.id)).toEqual([
        { role: 'implementation', reservedMicros: 10, settledMicros: 5 },
        { role: 'samples', reservedMicros: 10, settledMicros: 5 },
        { role: 'integration', reservedMicros: 10, settledMicros: null },
      ]);
      expect(w.view()).toMatchObject({ status: 'verifying', controller: { totalCalls: 4 } });
    }
  });
}

function approve(id: string, worker: IsolatedExecutor) {
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
  const send = (input: SuperCommand) => store.apply(device, input, () => env, new Map([[env.fingerprint, worker]]));
  expect(send(command({ type: 'task.request', ...target() })).ok).toBe(true);
  const view = store.read({ type: 'task', id, limit: 1 });
  if (view?.type !== 'task' || !view.approval) throw Error('Expected ticket');
  expect(send(command({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true })).ok).toBe(true);
}

for (const mode of ['short', 'unknown', 'exact', 'duplicate', 'restart']) {
  test(`review and tests reserve atomically and settle independently: ${mode}`, async () => {
    const gate = Promise.withResolvers<boolean>();
    let calls = 0;
    const { policy, open } = priced(100, {
      maxMicros: { review: 6, tests: mode === 'unknown' ? undefined : 4 },
      review: async (_, budget) => {
        calls++;
        budget!.reportMicros(0);
        if (mode === 'duplicate') budget!.reportMicros(0);
        return true;
      },
      tests: async (_, budget) => {
        calls++;
        if (mode === 'restart') await gate.promise;
        budget!.reportMicros(3);
        return true;
      },
    });
    const { id } = setup();
    const worker = { ...fake(async ({ budget }) => { budget!.reportMicros(2); return 'candidate'; }), maxMicros: 10 };
    await execute(id, worker);
    policy.maxTotalMicros = mode === 'short' ? 23 : 24;
    approve(id, worker);
    const approved = store.task(id)!.taskRevision;
    await Bun.sleep(0);
    if (mode === 'short' || mode === 'unknown') {
      expect(calls).toBe(0);
      expect(charges(id)).toHaveLength(1);
      expect(store.task(id)?.reason).toBe('budget_exhausted');
      return;
    }
    if (mode === 'restart') {
      expect(store.task(id)!.taskRevision).toBeGreaterThan(approved);
      expect(totalUsage(id)).toMatchObject({ settledMicros: 14, pendingCalls: 1, pendingMicros: 4 });
      store.close();
      store = open();
      gate.resolve(true);
      await Bun.sleep(0);
    }
    expect(calls).toBe(2);
    expect(totalUsage(id)).toMatchObject({ initialLimitMicros: 100, settledMicros: mode === 'restart' ? 14 : 17,
      pendingMicros: mode === 'restart' ? 4 : mode === 'duplicate' ? 6 : 0 });
    expect(charges(id)).toEqual([
      { role: 'execution', reservedMicros: 10, settledMicros: 2 },
      { role: 'review', reservedMicros: 6, settledMicros: mode === 'duplicate' ? null : 0 },
      { role: 'tests', reservedMicros: 4, settledMicros: mode === 'restart' ? null : 3 },
    ]);
    expect(store.task(id)?.status).toBe(mode === 'exact' ? 'delivered' : 'waiting');
  });
}

for (const mode of ['disable', 'restart', 'overrun', 'repriced', 'missing', 'v12']) {
  test(`retries include earlier worker charges and reject unknown history: ${mode}`, async () => {
    const { policy, open } = priced(mode === 'v12' ? undefined : 41);
    const { id } = setup();
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const worker: IsolatedExecutor = { ...fake(async ({ budget }) => {
      started.resolve();
      const result = await gate.promise;
      budget!.reportMicros(mode === 'overrun' ? 11 : 0);
      return result;
    }), maxMicros: mode === 'missing' ? undefined : 10 };
    const pending = execute(id, worker);
    if (mode !== 'missing') {
      await started.promise;
      expect(totalUsage(id)).toMatchObject({ settledMicros: 12, pendingCalls: 1, pendingMicros: 10 });
    }
    if (mode === 'disable') {
      accepted(command({ type: 'configure', expectedRevision: 1, enabled: false }));
      accepted(command({ type: 'configure', expectedRevision: 2, enabled: true }));
    }
    if (mode === 'restart') {
      store.close();
      store = open();
    }
    if (mode === 'repriced') worker.maxMicros = 1;
    gate.resolve(mode === 'v12' ? '' : 'candidate');
    await pending;
    expect(store.task(id)?.status).toBe('waiting');
    if (mode === 'missing') {
      expect(charges(id)).toHaveLength(0);
      expect(store.task(id)?.reason).toBe('budget_exhausted');
      return;
    }
    expect(charges(id)).toEqual([{ role: 'execution', reservedMicros: 10, settledMicros: null }]);
    if (mode === 'v12') {
      store.close();
      const db = new Database(join(home, 'super-agent', 'state.sqlite'));
      db.exec(`${dropEvidence} DROP TABLE worker_calls; ALTER TABLE controllers DROP COLUMN totalLimit; PRAGMA user_version=12`);
      db.close();
      policy.maxTotalMicros = 100;
      store = open();
      expect(totalUsage(id)).toMatchObject({ settledMicros: 12, pendingCalls: 0, unmeteredCalls: 1 });
    }
    accepted(command({ type: 'task.retry', taskId: id, taskRevision: store.task(id)!.taskRevision,
      expectedRevision: store.settings().revision }));
    await execute(id, worker);
    expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({
      reason: 'budget_exhausted', controller: { calls: 1, totalCalls: 2 },
    });
  });
}

test('a changed integration ceiling blocks dispatch after preparation', async () => {
  priced(100, undefined, true);
  const w = development();
  for (const worker of w.registry.values()) worker.maxMicros = 10;
  const pending = w.start();
  await Bun.sleep(0);
  w.registry.get(env.fingerprint)!.maxMicros = 11;
  w.implementation.resolve('patch');
  w.samples.resolve('samples');
  await pending;
  expect(w.calls.map(call => call.step)).toEqual(['implementation', 'samples']);
  expect(w.view()).toMatchObject({ reason: 'budget_exhausted', controller: { totalCalls: 3 } });
});

test('a task ceiling alone requires priced planning, even with a free worker', async () => {
  const { policy } = priced(100);
  delete policy.maxPlannerMicros;
  delete policy.models[0]!.meter;
  const { id } = setup();
  await execute(id, { ...fake(async () => 'unexpected'), maxMicros: 0 });
  expect(store.read({ type: 'task', id, limit: 1 })).toMatchObject({
    reason: 'budget_exhausted', controller: { calls: 0, totalCalls: 0 },
  });
});

test('self assertions, cloned workers and grants from a previous store cannot authorize dispatch', async () => {
  const { id, create } = setup();
  let calls = 0;
  const worker = { ...fake(async () => { calls++; return 'unexpected'; }),
    verifiedFingerprint: env.fingerprint, verified: evidence() };
  const run = (taskId: string, candidate: IsolatedExecutor) =>
    store.execute(taskId, new Map([[env.fingerprint, candidate]]), () => env);
  expect(await run(id, worker)).toBe(false);
  admit(worker);
  expect(await run(accepted(command(create.action)), { ...worker })).toBe(false);
  store.close();
  store = new SuperStore(home, () => now);
  expect(await run(accepted(command(create.action)), worker)).toBe(false);
  expect(calls).toBe(0);
});

for (const mode of ['expired', 'renewed', 'identity', 'fingerprint', 'probe error', 'run changed', 'revoked']) {
  test('machine evidence fences a late result: ' + mode, async () => {
    const { id, create } = setup();
    const done = Promise.withResolvers<string>();
    const worker = fake(async () => done.promise);
    const registry = new Map([[env.fingerprint, worker]]);
    const proof = evidence();
    let throws = false;
    expect(store.admissions.admit(worker, instance => {
      if (throws || instance !== worker) throw Error('private probe detail');
      return proof;
    })).toBe(true);
    const pending = store.execute(id, registry, () => env);
    expect(store.task(id)?.status).toBe('running');
    if (mode === 'expired') now = proof.expiresAt;
    if (mode === 'renewed') admit(worker);
    if (mode === 'identity') proof.identity = false;
    if (mode === 'fingerprint') proof.account = 'different';
    if (mode === 'probe error') throws = true;
    if (mode === 'run changed') worker.run = async () => 'replacement';
    if (mode === 'revoked') store.admissions.revoke(worker);
    done.resolve('discard');
    await pending;
    expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', output: null });
    if (mode !== 'renewed') {
      throws = false;
      proof.identity = true;
      proof.account = 'synthetic-user';
      expect(await store.execute(accepted(command(create.action)), registry, () => env)).toBe(false);
    }
  });
}

test('lost preparation evidence prevents integration even when both workers return valid artifacts', async () => {
  const w = development();
  const pending = w.start();
  w.implementation.resolve('patch');
  await Bun.sleep(0);
  store.admissions.revoke(w.registry.get(w.project.preparation.implementation)!);
  w.samples.resolve('samples');
  await pending;
  expect(w.calls.map(c => c.step)).toEqual(['implementation', 'samples']);
  expect(store.task(w.id)).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', output: null });
});

test('replacement admission cannot inherit an outstanding verification ticket', async () => {
  let runs = 0;
  const w = workflow(async () => { runs++; return true; });
  await w.start();
  const ticket = w.request();
  const replacement = { ...w.worker };
  admit(replacement);
  w.registry.set(env.fingerprint, replacement);
  expect(w.send(command({ ...ticket, allow: true }))).toEqual({ ok: false, reason: 'unavailable' });
  expect(runs).toBe(0);
});

test('revocation in the first check prevents the second check from reading the candidate', async () => {
  let reads = 0;
  const w = workflow(async () => { store.admissions.revoke(w.worker); return true; },
    async () => { reads++; return true; });
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  expect(reads).toBe(0);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', evidence: { independent: false } });
});

test('expired machine evidence prevents publication of late check results', async () => {
  const gate = Promise.withResolvers<boolean>();
  const w = workflow(async () => gate.promise);
  await w.start();
  w.send(command({ ...w.request(), allow: true }));
  now = w.proof.expiresAt;
  gate.resolve(true);
  await Bun.sleep(0);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', evidence: { independent: false } });
});

test('an executor cannot replace the admitted run function during inspection', async () => {
  const { id } = setup();
  let calls = 0;
  const worker = fake(async () => 'original');
  worker.inspect = () => {
    worker.run = async () => { calls++; return 'replacement'; };
    return env;
  };
  expect(await execute(id, worker)).toBe(false);
  expect(calls).toBe(0);
});

test('verification tickets expire with the earliest machine evidence', async () => {
  const w = workflow();
  await w.start();
  const expiresAt = now + 5;
  const proof = { ...evidence(), expiresAt };
  store.admissions.admit(w.worker, () => proof);
  const ticket = w.request();
  expect(w.view().approval?.expiresAt).toBe(expiresAt);
  now = expiresAt;
  expect(w.send(command({ ...ticket, allow: true }))).toEqual({ ok: false, reason: 'expired' });
});

test('machine snapshots tolerate file edits and reject ambiguous or escaping directories', () => {
  const proof = evidence();
  const { allowedRoot, directory } = proof;
  writeFileSync(join(directory, 'file'), 'synthetic');
  expect(fingerprint({ ...proof })).toBe(env.fingerprint);
  const sibling = join(home, 'work-other');
  mkdirSync(sibling);
  const link = join(allowedRoot, 'outside');
  symlinkSync(sibling, link, 'dir');
  for (const path of [sibling, link, 'repo', directory + '/../repo', join(directory, 'file'), join(directory, 'missing')]) {
    expect(fingerprint({ ...proof, directory: path })).toBeUndefined();
  }
  expect(fingerprint({ ...proof, allowedRoot: directory })).toBeUndefined();
  expect(fingerprint({ ...proof, account: ' ' })).toBeUndefined();
  expect(fingerprint({ ...proof, version: '' })).toBeUndefined();
  expect(fingerprint({ ...proof, projectId: randomUUID() })).not.toBe(env.fingerprint);
  expect(fingerprint({ ...proof, account: 'a:b', version: 'c' }))
    .not.toBe(fingerprint({ ...proof, account: 'a', version: 'b:c' }));
});

for (const field of ['account', 'engine', 'version', 'configuration', 'policy', 'retarget', 'replace', 'escape'] as const) {
  for (const phase of ['launch', 'handoff']) {
    test(`machine snapshot blocks ${phase} on ${field} drift despite unchanged worker claims`, async () => {
      const w = development();
      const proof = w.proofs.get('samples')!;
      const pending = phase === 'handoff' ? w.start() : undefined;
      if (field === 'retarget' || field === 'escape') {
        const target = join(field === 'escape' ? home : proof.allowedRoot, 'other');
        mkdirSync(target);
        unlinkSync(proof.directory);
        symlinkSync(target, proof.directory, 'dir');
      } else if (field === 'replace') {
        const repo = join(proof.allowedRoot, 'repo');
        renameSync(repo, join(proof.allowedRoot, 'old'));
        mkdirSync(repo);
      } else {
        proof[field] += '-changed';
      }
      w.implementation.resolve('patch');
      w.samples.resolve('samples');
      await (pending ?? w.start());
      expect(w.calls.map(c => c.step)).toEqual(pending ? ['implementation', 'samples'] : []);
      expect(store.task(w.id)).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', output: null });
      expect(store.admissions.bind(w.registry.get(w.project.preparation.samples))).toBeUndefined();
    });
  }
}

test('a changed policy invalidates a pending verification before either check starts', async () => {
  let calls = 0;
  const w = workflow(async () => { calls++; return true; }, async () => { calls++; return true; });
  await w.start();
  const ticket = w.request();
  w.proof.policy = 'changed';
  expect(w.send(command({ ...ticket, allow: true }))).toEqual({ ok: false, reason: 'unavailable' });
  expect(calls).toBe(0);
});

// All metadata is synthetic. No Git invocation or user configuration.
function linkedRepository() {
  const root = evidence().allowedRoot;
  const target = join(root, 'repo');
  const mainRoot = join(root, 'main');
  const common = join(mainRoot, '.git');
  const admin = join(common, 'worktrees', 'sample');
  const dotGit = join(target, '.git');
  const back = join(admin, 'gitdir');
  const shared = join(admin, 'commondir');
  const head = join(admin, 'HEAD');
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(dotGit, 'gitdir: ' + admin + '\n');
  writeFileSync(back, dotGit + '\n');
  writeFileSync(shared, '../..\n');
  writeFileSync(head, 'ref: refs/heads/sample\n');
  const repo = { mainRoot, worktreeId: 'sample', remote: 'demo-origin', author: 'demo-author', signer: 'demo-signer', commit: 'a'.repeat(40) };
  repository = repo;
  env.fingerprint = fingerprint(evidence())!;
  expect(env.fingerprint).toHaveLength(64);
  return { repo, mainRoot, common, admin, dotGit, back, shared, head };
}

test('main and linked Git roots bind separately, support relative pointers and keep observations private', async () => {
  const { repo, mainRoot, dotGit, back, head } = linkedRepository();
  const main = { ...evidence(), directory: mainRoot, repository: { ...repo, worktreeId: undefined } };
  expect(fingerprint(main)).toHaveLength(64);
  expect(fingerprint(main)).not.toBe(env.fingerprint);
  expect(fingerprint({ ...main, directory: evidence().directory })).toBeUndefined();
  writeFileSync(dotGit, 'gitdir: ../main/.git/worktrees/sample\n');
  writeFileSync(back, '../../../../repo/.git\n');
  writeFileSync(head, 'b'.repeat(40) + '\n');
  expect(fingerprint(evidence())).toBeUndefined();
  writeFileSync(head, 'a'.repeat(40) + '\n');
  env.fingerprint = fingerprint(evidence())!;
  expect(env.fingerprint).toHaveLength(64);
  const w = development();
  const pending = w.start();
  w.samples.resolve('sample');
  w.implementation.resolve('patch');
  expect(await pending).toBe(true);
  expect(w.calls).toHaveLength(3);
  const serialized = JSON.stringify([w.view(), store.task(w.id)]);
  const db = readFileSync(join(home, 'super-agent', 'state.sqlite'));
  for (const value of [home, repo.remote, repo.author, repo.signer]) {
    expect(serialized).not.toContain(value);
    expect(db.includes(value)).toBe(false);
  }
  expect(JSON.stringify(w.view())).not.toContain(env.fingerprint);
});

test('Git metadata must be bounded, single-line, reciprocal and confined to the approved root', () => {
  const { repo, dotGit, admin, shared, back, common } = linkedRepository();
  for (const value of ['gitdir: ' + admin + '\nextra', 'gitdir: ' + admin + '\0', 'x'.repeat(8193), '', 'gitdir: ' + home]) {
    writeFileSync(dotGit, value);
    expect(fingerprint(evidence())).toBeUndefined();
  }
  writeFileSync(dotGit, 'gitdir: ' + admin);
  for (const worktreeId of ['.', '..', '../sample', '', 'nested/name']) {
    expect(fingerprint({ ...evidence(), repository: { ...repo, worktreeId } })).toBeUndefined();
  }
  expect(fingerprint({ ...evidence(), repository: { ...repo, signer: '' } })).toBeUndefined();
  writeFileSync(shared, home);
  expect(fingerprint(evidence())).toBeUndefined();
  writeFileSync(shared, '../..');
  writeFileSync(back, join(home, '.git'));
  expect(fingerprint(evidence())).toBeUndefined();
  writeFileSync(back, dotGit);
  writeFileSync(join(common, 'commondir'), home);
  expect(fingerprint(evidence())).toBeUndefined();
  unlinkSync(join(common, 'commondir'));
  expect(fingerprint(evidence())).toHaveLength(64);
  renameSync(admin, join(home, 'external'));
  symlinkSync(join(home, 'external'), admin, 'dir');
  expect(fingerprint(evidence())).toBeUndefined();
});

for (const change of ['main', 'admin', 'forward', 'back', 'shared', 'head', 'remote', 'author', 'signer', 'commit', 'removed'] as const) {
  for (const phase of ['launch', 'handoff']) {
    test(`Git ${change} drift blocks ${phase} with a pinned catalog`, async () => {
      const { repo, mainRoot, admin, dotGit, back, shared, head } = linkedRepository();
      const w = development();
      const pending = phase === 'handoff' ? w.start() : undefined;
      switch (change) {
        case 'main':
        case 'admin': {
          const path = change === 'main' ? mainRoot : admin;
          const old = path + '-old';
          renameSync(path, old);
          mkdirSync(path);
          for (const file of change === 'main' ? ['.git'] : ['HEAD', 'commondir', 'gitdir'])
            renameSync(join(old, file), join(path, file));
          break;
        }
        case 'forward': writeFileSync(dotGit, 'gitdir: ' + admin + '-other'); break;
        case 'back':
          renameSync(back, back + '-other');
          symlinkSync(back + '-other', back);
          break;
        case 'shared': writeFileSync(shared, '../../..'); break;
        case 'head': writeFileSync(head, 'ref: refs/heads/other'); break;
        case 'commit': repo.commit = 'b'.repeat(40); break;
        case 'removed': w.proofs.get('implementation')!.repository = undefined; break;
        default: repo[change] += '-changed';
      }
      w.samples.resolve('samples');
      w.implementation.resolve('patch');
      await (pending ?? w.start());
      expect(w.calls.map(c => c.step)).toEqual(pending ? ['implementation', 'samples'] : []);
      expect(store.task(w.id)).toMatchObject({ status: 'waiting', reason: 'executor_unavailable', output: null });
    });
  }
}

test('even reciprocal pointers cannot grant access to an external main repository', () => {
  const { repo, mainRoot, dotGit } = linkedRepository();
  repo.mainRoot = join(home, 'work-other');
  renameSync(mainRoot, repo.mainRoot);
  writeFileSync(dotGit, 'gitdir: ' + join(repo.mainRoot, '.git', 'worktrees', repo.worktreeId));
  expect(fingerprint(evidence())).toBeUndefined();
  expect(fingerprint({ ...evidence(), allowedRoot: home })).toHaveLength(64);
});

test('invalid Git refs and symlinked HEAD cannot establish an initial grant', () => {
  const { head } = linkedRepository();
  for (const ref of ['../branch', '.hidden', 'a//b', 'branch.lock', 'a@{1}', 'a\\b', 'a b']) {
    writeFileSync(head, 'ref: refs/heads/' + ref);
    expect(store.admissions.admit(fake(async () => 'unused'), () => evidence())).toBe(false);
  }
  writeFileSync(head, 'ref: refs/heads/topic/test');
  expect(fingerprint(evidence())).toHaveLength(64);
  renameSync(head, head + '-original');
  symlinkSync(head + '-original', head);
  expect(fingerprint(evidence())).toBeUndefined();
});

test('switching branches after a verification request blocks the ticket even after switching back', async () => {
  const { head } = linkedRepository();
  let calls = 0;
  const w = workflow(async () => { calls++; return true; }, async () => { calls++; return true; });
  await w.start();
  const ticket = w.request();
  for (const name of ['other', 'sample']) {
    writeFileSync(head, 'ref: refs/heads/' + name);
    expect(w.send(command({ ...ticket, allow: true }))).toEqual({ ok: false, reason: 'unavailable' });
  }
  expect(calls).toBe(0);
});

for (const failure of ['directory', 'missing', 'empty', 'zero-version', 'marker', 'swapped', 'link', 'sidecar', 'orphan', 'settings']) {
  test('existing Super Agent state fails closed before recovery: ' + failure, () => {
    const { id } = setup();
    store.close();
    const dir = join(home, 'super-agent');
    const path = join(dir, 'state.sqlite');
    const marker = join(home, 'super-agent.epoch');
    const saved = join(home, 'prior');
    if (failure === 'directory') renameSync(dir, saved);
    if (failure === 'marker') unlinkSync(marker);
    if (failure === 'swapped') writeFileSync(marker, randomUUID());
    if (failure === 'sidecar') symlinkSync(marker, path + '-wal');
    if (['missing', 'empty', 'link'].includes(failure)) {
      renameSync(path, saved);
      if (failure === 'link') symlinkSync(saved, path);
      if (failure === 'empty') writeFileSync(path, '');
    }
    if (['zero-version', 'orphan', 'settings'].includes(failure)) {
      const db = new Database(path);
      db.exec('PRAGMA foreign_keys=OFF');
      if (failure === 'orphan') db.exec("INSERT INTO commands VALUES ('a','b','c',99999)");
      if (failure === 'settings') db.exec('DELETE FROM settings');
      if (failure === 'zero-version') db.exec('PRAGMA user_version=0');
      db.close();
    }
    expect(() => new SuperStore(home, () => now)).toThrow();
    if (failure === 'directory' || failure === 'missing') expect(existsSync(path)).toBe(false);
    if (failure === 'sidecar') unlinkSync(path + '-wal');
    const original = failure === 'directory' ? join(saved, 'state.sqlite')
      : ['missing', 'empty', 'link'].includes(failure) ? saved : path;
    const check = new Database(original, { readonly: true });
    expect(check.query('SELECT status FROM tasks WHERE id=?').get(id)).toEqual({ status: 'queued' });
    check.close();
  });
}

test('v13 upgrades without an existing marker and preserves the original receipt', () => {
  const { id, create } = setup();
  const epoch = store.watermark().epoch;
  store.close();
  unlinkSync(join(home, 'super-agent.epoch'));
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  db.exec(`${dropEvidence} PRAGMA user_version=13`);
  db.close();
  store = new SuperStore(home, () => now);
  expect(store.watermark().epoch).toBe(epoch);
  expect(accepted(create)).toBe(id);
});

function changeEvidence(sql: string) {
  const db = new Database(join(home, 'super-agent', 'state.sqlite'));
  try { db.exec(sql); } finally { db.close(); }
}

for (const [change, sql] of Object.entries({
  output: "UPDATE tasks SET output='replacement'",
  goal: "UPDATE tasks SET goal='replacement'",
  source: 'INSERT INTO plan_sources SELECT 42,1,attemptId FROM tasks',
  missing: 'DELETE FROM reports',
  binding: "UPDATE reports SET binding='old'",
  candidate: 'DELETE FROM candidates',
  stale: "UPDATE reports SET attemptId='other'",
  prefilled: 'UPDATE reports SET review=1, tests=1',
  ignored: 'CREATE TRIGGER skip_verdict BEFORE UPDATE OF review ON reports BEGIN SELECT RAISE(IGNORE); END',
})) {
  test('verification rejects changed evidence during checks: ' + change, async () => {
    const gate = Promise.withResolvers<boolean>();
    linkedRepository();
    const w = change === 'output' ? workflow(async () => true, async () => gate.promise)
      : workflow(async () => gate.promise);
    await w.start();
    expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
    await Bun.sleep(0);
    changeEvidence(sql);
    gate.resolve(true);
    await Bun.sleep(0);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
    expect(w.view().evidence.review).toBeUndefined();
    w.reopen();
    expect(w.view().status).toBe('waiting');
  });
}

for (const phase of ['request', 'approval', 'restart']) {
  test('verification rejects changed evidence before ' + phase, async () => {
    let calls = 0;
    const w = workflow(async () => { calls++; return true; });
    await w.start();
    const ticket = phase === 'approval' ? w.request() : undefined;
    changeEvidence("UPDATE tasks SET output='replacement'");
    if (phase === 'restart') w.reopen();
    const result = ticket ? w.send(command({ ...ticket, allow: true }))
      : w.send(command({ type: 'task.request', ...w.target() }));
    expect(result.ok).toBe(false);
    expect(calls).toBe(0);
  });
}

for (const [change, sql] of Object.entries({
  legacy: `${dropEvidence} PRAGMA user_version=14`,
  binding: "UPDATE reports SET binding='old'",
  missing: 'DELETE FROM reports',
  output: "UPDATE tasks SET output='replacement'",
})) {
  test('restart retires unbound delivery: ' + change, async () => {
    const w = workflow();
    await w.start();
    const approval = command({ ...w.request(), allow: true });
    const receipt = w.send(approval);
    await Bun.sleep(0);
    expect(w.view().status).toBe('delivered');
    store.close();
    changeEvidence(sql);
    w.reopen();
    expect(w.send(approval)).toEqual(receipt);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed',
      evidence: { candidate: false, independent: false } });
    if (change === 'legacy') expect(w.view().previous).toMatchObject({ review: true, tests: true });
    expect(w.send(command({ type: 'task.retry', ...w.target() })).ok).toBe(true);
    await Bun.sleep(0);
    expect(w.view().status).toBe('verifying');
    expect(w.view().evidence.review).toBeUndefined();
  });
}

for (const sql of [
  "UPDATE tasks SET output='replacement'",
  'DELETE FROM reports',
  "UPDATE reports SET binding='wrong'",
  'UPDATE reports SET tests=0',
  'UPDATE reports SET expiresAt=123',
]) {
  test('live reads withhold inconsistent deliveries after ' + sql, async () => {
    const w = workflow();
    await w.start();
    expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
    await Bun.sleep(0);
    expect(w.view().status).toBe('delivered');
    changeEvidence(sql);
    expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
    w.reopen();
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
  });
}

const linuxExportTest = test.skipIf(process.platform !== 'linux');

for (const change of ['missing', 'same-bytes', 'hardlink', 'symlink', 'root', 'empty-directory', 'method', 'base']) {
  linuxExportTest('export approval retires observed drift under the same HEAD: ' + change, async () => {
    linkedRepository();
    const { source, file } = exportFixture();
    let calls = 0;
    const w = workflow(async () => { calls++; return true; }, async () => { calls++; return true; }, () => source);
    await w.start();
    const ticket = w.request();
    switch (change) {
      case 'missing': unlinkSync(file); break;
      case 'same-bytes':
        renameSync(file, join(home, 'saved'));
        writeFileSync(file, 'new');
        break;
      case 'hardlink': linkSync(file, join(home, 'copy')); break;
      case 'symlink':
        renameSync(file, join(home, 'saved'));
        symlinkSync(join(home, 'saved'), file);
        break;
      case 'root':
        renameSync(source.candidate, source.candidate + '-moved');
        source.candidate += '-moved';
        break;
      case 'empty-directory': mkdirSync(join(source.candidate, 'empty')); break;
      case 'method': source.reviewVersion = 'review-2'; break;
      case 'base': writeFileSync(join(source.base, 'removed'), 'other'); break;
    }
    expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
    expect(calls).toBe(0);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
    expect(w.view().approval).toBeUndefined();
    source.reviewVersion = 'review-1';
    expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
  });
}

linuxExportTest('export approval excludes private identities and detects same-byte replacement after delivery', async () => {
  const { source, file } = exportFixture();
  const seen: string[] = [];
  const w = workflow(async c => {
    seen.push(...Object.keys(c.delivery!));
    return true;
  }, undefined, () => source);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view().status).toBe('delivered');
  expect(seen.sort()).toEqual(['after', 'baseCommit', 'before', 'candidateCommit', 'reviewVersion', 'testsVersion']);
  renameSync(file, join(home, 'saved'));
  writeFileSync(file, 'new');
  expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

linuxExportTest('export approval cannot downgrade to text after a restart without the probe', async () => {
  const { source } = exportFixture();
  const w = workflow(undefined, undefined, () => source);
  await w.start();
  w.request();
  store.close();
  store = new SuperStore(home, () => now, new Map([[env.fingerprint, {
    review: async () => true, tests: async () => true,
  }]]));
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
  expect(w.view().approval).toBeUndefined();
});

linuxExportTest('export approval binds an integrated team result to its parent attempt', async () => {
  linkedRepository();
  const { source, file } = exportFixture();
  const observed = new Set<string>();
  const gate = Promise.withResolvers<boolean>();
  store.close();
  store = new SuperStore(home, () => now, new Map<string, Checks>([[env.fingerprint, {
    delivery: id => { observed.add(id); return source; },
    review: async c => c.output === 'integrated' && c.delivery?.after[0]?.base64 === 'bmV3',
    tests: async () => gate.promise,
  }]]));
  const w = development();
  const pending = w.start();
  w.implementation.resolve('implementation');
  w.samples.resolve('samples');
  await pending;
  const target = () => ({ taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision });
  const send = (action: SuperCommand['action']) => store.apply(device, command(action), () => w.project, w.registry);
  expect(send({ type: 'task.request', ...target() }).ok).toBe(true);
  const view = w.view();
  if (view?.type !== 'task' || !view.approval) throw Error('Missing approval');
  expect(send({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true }).ok).toBe(true);
  renameSync(file, join(home, 'saved'));
  writeFileSync(file, 'new');
  gate.resolve(true);
  await Bun.sleep(0);
  expect([...observed]).toEqual([store.task(w.id)!.attemptId!]);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

function exportFixture() {
  const base = join(home, 'before');
  const candidate = join(home, 'after');
  mkdirSync(base);
  mkdirSync(candidate);
  mkdirSync(join(candidate, 'src'));
  writeFileSync(join(base, 'removed'), 'old');
  const file = join(candidate, 'src', 'item');
  writeFileSync(file, 'new');
  const source = { base, candidate, baseCommit: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    reviewVersion: 'review-1', testsVersion: 'test-1' };
  return { file, source };
}

linuxExportTest('both checks see the same immutable export and private evidence survives reopen', async () => {
  const { source, file } = exportFixture();
  const seen: unknown[] = [];
  const record: Checks['review'] = async c => {
    seen.push(c.delivery);
    return !!c.delivery && Object.isFrozen(c.delivery) && Object.isFrozen(c.delivery.after) &&
      Object.isFrozen(c.delivery.after[0]) && c.delivery.before[0]?.path === 'removed' &&
      c.delivery.after[0]?.path === 'src/item' && c.delivery.after[0].base64 === 'bmV3';
  };
  const w = workflow(record, async c => record(c), () => source);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  expect(seen).toHaveLength(2);
  expect(seen[0]).toBe(seen[1]);
  w.reopen();
  expect(w.view().status).toBe('delivered');
  expect(JSON.stringify(w.view())).not.toContain('src/item');
  writeFileSync(file, 'replacement');
  expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
  w.reopen();
  expect(w.view().reason).toBe('verification_failed');
});

for (const drift of ['content', 'delete', 'add', 'symlink', 'parent', 'mode', 'method', 'commit', 'base']) {
  linuxExportTest('export drift blocks delivery during verification: ' + drift, async () => {
    const { file, source } = exportFixture();
    const gate = Promise.withResolvers<boolean>();
    const w = workflow(async () => gate.promise, undefined, () => source);
    await w.start();
    expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
    switch (drift) {
      case 'content': writeFileSync(file, 'bad'); break;
      case 'delete': unlinkSync(file); break;
      case 'add': writeFileSync(join(source.candidate, 'extra'), 'new'); break;
      case 'symlink': unlinkSync(file); symlinkSync(join(source.base, 'removed'), file); break;
      case 'parent': renameSync(source.candidate, source.candidate + '-saved');
        symlinkSync(source.candidate + '-saved', source.candidate); break;
      case 'mode': chmodSync(file, 0o700); break;
      case 'method': source.testsVersion = 'test-2'; break;
      case 'commit': source.candidateCommit = 'c'.repeat(40); break;
      case 'base': writeFileSync(join(source.base, 'removed'), 'changed'); break;
    }
    gate.resolve(true);
    await Bun.sleep(0);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed', evidence: { independent: false } });
  });
}

test('an unavailable or oversized export never falls back to text', async () => {
  const { source, file } = exportFixture();
  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
  const w = workflow(undefined, undefined, () => source);
  await w.start();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'execution_failed' });
});

function gitFixture(format = 'sha1') {
  const { source, file } = exportFixture();
  chmodSync(join(source.base, 'removed'), 0o644);
  const mainRoot = join(home, 'work', 'repo');
  const directory = join(home, 'work', 'result');
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_INDEX_VERSION: '2' } }).trim();
  git(mainRoot, 'init', '-q', '--template=', '--initial-branch=main', '--object-format=' + format);
  writeFileSync(join(mainRoot, 'removed'), 'old');
  git(mainRoot, 'add', '.');
  git(mainRoot, 'commit', '-qm', 'base');
  source.baseCommit = git(mainRoot, 'rev-parse', 'HEAD');
  git(mainRoot, 'worktree', 'add', '-q', '--detach', directory);
  unlinkSync(join(directory, 'removed'));
  mkdirSync(join(directory, 'src'));
  const live = join(directory, 'src', 'item');
  writeFileSync(live, 'new');
  chmodSync(live, 0o755);
  chmodSync(file, 0o755);
  git(directory, 'add', '-A');
  git(directory, 'commit', '-qm', 'candidate');
  source.candidateCommit = git(directory, 'rev-parse', 'HEAD');
  repository = { mainRoot, remote: 'synthetic', author: 'author', signer: 'signer', commit: source.baseCommit };
  const baseline = evidence();
  env.fingerprint = fingerprint(baseline)!;
  return { git, mainRoot, live, file, source: { ...source, git: { baseline, directory, worktreeId: 'result' } } };
}

linuxExportTest('Git-backed delivery survives restart and rejects staged changes hidden by restored bytes', async () => {
  const { git, source, live } = gitFixture();
  const w = workflow(async c => c.delivery?.candidateCommit === source.candidateCommit, undefined, () => source);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  w.reopen();
  expect(w.view().status).toBe('delivered');
  writeFileSync(live, 'staged');
  git(source.git.directory, 'add', '.');
  writeFileSync(live, 'new');
  expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

linuxExportTest('Git-backed approval retires on untracked changes before either check runs', async () => {
  const { source } = gitFixture();
  let calls = 0;
  const check = async () => { calls++; return true; };
  const w = workflow(check, async () => check(), () => source);
  await w.start();
  const ticket = w.request();
  writeFileSync(join(source.git.directory, 'extra'), 'untracked');
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
  expect(calls).toBe(0);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

linuxExportTest('Git-backed snapshots require both clean trees, the admitted repository and a direct child', () => {
  const { source, git, mainRoot, file, live } = gitFixture();
  const { directory } = source.git;
  const capture = () => snapshot(source, env.fingerprint);
  capture();
  expect(() => snapshot(source, 'other')).toThrow();
  for (const path of [file, live, join(source.base, 'removed'), join(mainRoot, 'removed')]) {
    const original = readFileSync(path);
    writeFileSync(path, 'changed');
    expect(capture).toThrow();
    writeFileSync(path, original);
  }
  for (const path of [file, live]) {
    chmodSync(path, 0o644);
    expect(capture).toThrow();
    chmodSync(path, 0o755);
  }
  const other = join(home, 'work', 'other');
  git(mainRoot, 'init', '-q', '--template=', other);
  git(other, 'commit', '--allow-empty', '-qm', 'other');
  const foreign = join(home, 'work', 'foreign');
  git(other, 'worktree', 'add', '-q', '--detach', foreign);
  expect(() => snapshot({ ...source, git: { ...source.git, directory: foreign, worktreeId: 'foreign' } },
    env.fingerprint)).toThrow();
  capture();
  git(directory, 'commit', '--allow-empty', '-qm', 'grandchild');
  source.candidateCommit = git(directory, 'rev-parse', 'HEAD');
  expect(capture).toThrow();
});

linuxExportTest('Git-backed snapshots reject false refs, missing objects, and forged loose commits', () => {
  const { source, mainRoot } = gitFixture();
  const common = join(mainRoot, '.git');
  const ref = join(common, 'refs', 'heads', 'main');
  const capture = () => snapshot(source, env.fingerprint);
  writeFileSync(ref, source.candidateCommit);
  expect(capture).toThrow();
  writeFileSync(ref, source.baseCommit);
  capture();
  const object = (id: string) => join(common, 'objects', id.slice(0, 2), id.slice(2));
  const path = object(source.candidateCommit);
  unlinkSync(path);
  expect(capture).toThrow();
  writeFileSync(path, readFileSync(object(source.baseCommit)));
  expect(capture).toThrow();
});

linuxExportTest('matching staged files and exports cannot substitute for committed blobs or modes', () => {
  const { git, source, file, live } = gitFixture();
  const capture = () => snapshot(source, env.fingerprint);
  capture();
  for (const path of [file, live]) chmodSync(path, 0o644);
  git(source.git.directory, 'add', '.');
  expect(capture).toThrow();
  for (const path of [file, live]) {
    chmodSync(path, 0o755);
    writeFileSync(path, 'substitute');
  }
  git(source.git.directory, 'add', '.');
  expect(capture).toThrow();
});

linuxExportTest('removing Git verification cannot revive a pending approval as a plain export', async () => {
  const { source } = gitFixture();
  const { git, ...plain } = source;
  let verified = true;
  const w = workflow(undefined, undefined, () => verified ? source : plain);
  await w.start();
  const ticket = w.request();
  verified = false;
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
  verified = true;
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
});

linuxExportTest('SHA-256 worktrees require local loose blobs even with matching exports', () => {
  const { git, mainRoot, source } = gitFixture('sha256');
  const capture = () => snapshot(source, env.fingerprint);
  capture();
  const oid = git(source.git.directory, 'rev-parse', 'HEAD:src/item');
  expect(oid.length).toBe(64);
  unlinkSync(join(mainRoot, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  expect(capture).toThrow();
});

function generatedFixture(format = 'sha1') {
  const { source, git, live } = gitFixture(format);
  const { base, candidate, ...metadata } = source;
  // Machine-generated exports must not depend on the supplied fixture trees.
  rmSync(base, { recursive: true });
  rmSync(candidate, { recursive: true });
  const request = { ...metadata, generate: true as const };
  const root = (attempt: string) => join(home, 'super-agent', 'export-' + attempt);
  const amend = () => {
    git(source.git.directory, 'add', '-A');
    git(source.git.directory, 'commit', '--amend', '-qm', 'candidate');
    request.candidateCommit = git(source.git.directory, 'rev-parse', 'HEAD');
  };
  return { request, root, live, amend };
}

linuxExportTest('generated Git exports freeze binary additions, removals and executable modes across restart', async () => {
  const { request, root, live, amend } = generatedFixture('sha256');
  const data = Buffer.from([0, 255, 32, 10]);
  writeFileSync(live, data);
  writeFileSync(join(request.git.directory, '说明'), 'notes');
  amend();
  const seen: unknown[] = [];
  const check: Checks['review'] = async c => {
    seen.push(c.delivery);
    return c.delivery?.before[0]?.path === 'removed' && c.delivery.after.length === 2 &&
      c.delivery.after[0]?.base64 === data.toString('base64') && c.delivery.after[0].mode === 0o755;
  };
  const w = workflow(check, async c => check(c), () => request);
  await w.start();
  const path = root(store.task(w.id)!.attemptId!);
  const file = join(path, 'candidate', 'src', 'item');
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(statSync(file).ino).not.toBe(statSync(live).ino);
  expect(readFileSync(file)).toEqual(data);
  expect(readFileSync(join(path, 'base', 'removed'), 'utf8')).toBe('old');
  expect(existsSync(join(path, 'candidate', 'removed'))).toBe(false);
  expect(statSync(join(path, 'candidate', '说明')).mode & 0o777).toBe(0o644);
  const identity = statSync(file).ino;
  w.reopen();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  w.reopen();
  expect(w.view().status).toBe('delivered');
  expect(seen).toHaveLength(2);
  expect(seen[0]).toBe(seen[1]);
  expect(statSync(file).ino).toBe(identity);
  unlinkSync(file);
  expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
  expect(existsSync(file)).toBe(false);
});

linuxExportTest('generated Git exports never overwrite or remove a pre-existing attempt', async () => {
  const { request, root } = generatedFixture();
  let path = '';
  const w = workflow(undefined, undefined, attempt => {
    path = root(attempt);
    mkdirSync(path);
    writeFileSync(join(path, 'keep'), 'existing');
    return request;
  });
  await w.start();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'execution_failed' });
  expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('existing');
});

for (const problem of ['size', 'name', 'symlink', 'method', 'rollback', 'ignored']) {
  linuxExportTest('generated Git exports leave no new directory on failure: ' + problem, async () => {
    const { request, root, live, amend } = generatedFixture();
    if (problem === 'size') writeFileSync(live, Buffer.alloc(1024 * 1024 + 1));
    if (problem === 'name') renameSync(live, live + '\\invalid');
    if (problem === 'symlink') symlinkSync('item', live + '-link');
    if (problem === 'method') request.testsVersion = '';
    if (['size', 'name', 'symlink'].includes(problem)) amend();
    let path = '';
    const w = workflow(undefined, undefined, id => { path = root(id); return request; });
    if (problem === 'rollback' || problem === 'ignored') {
      const action = problem === 'rollback' ? "ABORT,'fixture'" : 'IGNORE';
      changeEvidence('CREATE TRIGGER abort_candidate BEFORE INSERT ON candidates BEGIN SELECT RAISE(' + action + '); END');
      await expect(w.start()).rejects.toThrow();
    } else {
      await w.start();
      expect(w.view()).toMatchObject({ status: 'waiting', reason: 'execution_failed' });
    }
    expect(path).not.toBe('');
    expect(existsSync(path)).toBe(false);
  });
}

linuxExportTest('generated Git exports remain separate on retry and reject a changed approval', async () => {
  const { request, root } = generatedFixture();
  const w = workflow(undefined, undefined, () => request);
  await w.start();
  const first = root(store.task(w.id)!.attemptId!);
  const ticket = w.request();
  const file = join(first, 'candidate', 'src', 'item');
  writeFileSync(file, 'changed');
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
  expect(w.send(command({ type: 'task.retry', ...w.target() })).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view().status).toBe('verifying');
  const next = root(store.task(w.id)!.attemptId!);
  expect(next).not.toBe(first);
  expect(store.exportInventory()).toMatchObject({ attempts: 2, matched: 2, unmatched: 0 });
  expect(readFileSync(file, 'utf8')).toBe('changed');
  expect(readFileSync(join(next, 'candidate', 'src', 'item'), 'utf8')).toBe('new');
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
});

test.skipIf(process.env.TRINE_TEST_CGROUP !== '1')('closing a store during an isolated turn retains the reservation', async () => {
  const { isolatedTurn } = await import('./linux-turn.ts');
  const { open } = priced(41);
  const { id } = setup();
  const started = Promise.withResolvers<void>();
  const pending = execute(id, { ...fake(async ({ goal, signal }) => {
    const result = isolatedTurn({ mounts: [], command: ['/bin/sleep', '30'] }, goal, signal);
    started.resolve();
    return result;
  }), maxMicros: 10 });
  await started.promise;
  await Bun.sleep(500);
  store.close();
  await pending;
  store = open();
  expect(store.task(id)).toMatchObject({ status: 'waiting', reason: 'interrupted', output: null });
  expect(totalUsage(id)).toMatchObject({ settledMicros: 12, pendingCalls: 1, pendingMicros: 10 });
}, 8000);

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function signedFixture(db: Database) {
  const { CheckArchive, checkMessage } = await import('./check-archive.ts');
  const { sodiumReady, generateSignKeyPair, signDetached } = await import('@trine/core/crypto');
  await sodiumReady();
  const keys = { review: generateSignKeyPair(), tests: generateSignKeyPair() };
  const code = {
    review: JSON.stringify([['removed', 'absent', 'removed']]),
    tests: JSON.stringify([['content', 'sha256', 'src/item', hash('new')], ['clean', 'absent', 'debug']]),
  };
  const programs = {
    review: { version: 'review-1', implementation: hash(code.review), signer: keys.review.publicKey,
      required: ['removed'], load: () => code.review },
    tests: { version: 'test-1', implementation: hash(code.tests), signer: keys.tests.publicKey,
      required: ['content', 'clean'], load: () => code.tests },
  };
  const archive = new CheckArchive(db, programs, true);
  const { source, file } = exportFixture();
  const run = (role: 'review' | 'tests', mode = 'pass'): Checks['review'] => async (c, budget) => {
    budget?.reportMicros(1);
    if (role === 'tests' && mode === 'missing') return true;
    const results = archive.evaluate(role, c.delivery!);
    const passed = mode === 'override' || (mode !== 'fail' && results.every(([, ok]) => ok));
    const context = mode === 'attempt' ? { ...c.context!, attempt: randomUUID() } : c.context!;
    const signed = mode === 'omit' ? results.slice(1) : mode === 'duplicate' ? [...results, ...results] : results;
    const message = checkMessage(context, mode === 'role' ? 'review' : role, archive.methods[role], passed, signed);
    if (mode === 'drift') code.tests += ' ';
    if (mode === 'edit') writeFileSync(file, 'changed');
    return { passed, signature: signDetached(message, keys[mode === 'forged' ? 'review' : role].secretKey) };
  };
  return { source, file, code, archive, run, programs, CheckArchive };
}

linuxExportTest('machine pins require exact program bytes, independent keys and complete instructions', async () => {
  using db = new Database(':memory:');
  const { programs, CheckArchive, code } = await signedFixture(db);
  const check = (changes: Partial<typeof programs.tests>) =>
    new CheckArchive(db, { ...programs, tests: { ...programs.tests, ...changes } });
  expect(() => check({ signer: programs.review.signer })).toThrow();
  expect(() => check({ required: [] })).toThrow();
  expect(() => check({ required: ['content', 'content'] })).toThrow();
  expect(() => check({ required: ['clean', 'content'] })).toThrow();
  expect(() => check({ load: () => code.tests + ' ' })).toThrow();
  for (const bad of ['[]', 'null', '["content"]', '[["content","absent","../file"]]',
    '[["content","unknown","file"]]', '[["content","sha256","file"]]']) {
    expect(() => check({ required: ['content'], load: () => bad, implementation: hash(bad) })).toThrow();
  }
});

for (const mode of ['pass', 'fail', 'forged', 'missing', 'changed', 'dropped', 'attempt', 'role',
  'omit', 'duplicate', 'drift', 'edit', 'override', 'mismatch', 'downgrade', 'replaced', 'version']) {
  linuxExportTest('signed check archive: ' + mode, async () => {
    const path = join(home, 'checks.sqlite');
    using db = new Database(path);
    const { source, file, code, archive, run, programs, CheckArchive } = await signedFixture(db);
    if (mode === 'override' || mode === 'mismatch') writeFileSync(file, 'incorrect');
    const checks: Checks = { review: run('review'), tests: run('tests', mode), delivery: () => source,
      archive, maxMicros: { review: 2, tests: 2 } };
    const { open } = priced(100, checks);
    const { id } = setup();
    const worker = { ...fake(async ({ budget }) => { budget!.reportMicros(2); return 'candidate'; }), maxMicros: 10 };
    await execute(id, worker);
    approve(id, worker);
    await Bun.sleep(0);
    expect(totalUsage(id)).toMatchObject({ settledMicros: 16, pendingCalls: 0 });
    if (!['pass', 'changed', 'dropped', 'downgrade', 'replaced', 'version'].includes(mode)) {
      expect(store.task(id)?.status).toBe('waiting');
      if (mode === 'fail' || mode === 'mismatch')
        expect(db.query("SELECT passed FROM verdicts WHERE role='tests'").values()).toEqual([[0]]);
      return;
    }
    expect(store.task(id)?.status).toBe('delivered');
    store.close();
    db.close();
    using reopened = new Database(path);
    checks.archive = new CheckArchive(reopened, programs);
    store = open();
    expect(store.task(id)?.status).toBe('delivered');
    if (mode === 'pass') return;
    if (mode === 'changed') reopened.exec("UPDATE verdicts SET method='other' WHERE role='review'");
    if (mode === 'dropped') reopened.exec("DELETE FROM verdicts WHERE role='tests'");
    if (mode === 'replaced') code.review += ' ';
    if (mode === 'version') source.testsVersion = 'test-2';
    if (mode === 'downgrade') delete checks.archive;
    else expect(store.read({ type: 'task', id, limit: 1 })).toBeUndefined();
    store.close();
    store = open();
    expect(store.task(id)?.status).toBe('waiting');
  });
}

linuxExportTest('unchanged requires a file on both sides with the same bytes and mode', async () => {
  using db = new Database(':memory:');
  const { programs, CheckArchive, source, file } = await signedFixture(db);
  const code = JSON.stringify([['keep', 'unchanged', 'src/item']]);
  const archive = new CheckArchive(db, { ...programs, review: { ...programs.review,
    required: ['keep'], implementation: hash(code), load: () => code } });
  const check = () => archive.evaluate('review', snapshot(source).delivery);
  expect(check()).toEqual([['keep', false]]);
  mkdirSync(join(source.base, 'src'));
  const base = join(source.base, 'src/item');
  writeFileSync(base, 'new');
  chmodSync(base, 0o644);
  chmodSync(file, 0o644);
  expect(check()).toEqual([['keep', true]]);
  chmodSync(file, 0o755);
  expect(check()).toEqual([['keep', false]]);
  chmodSync(file, 0o644);
  writeFileSync(file, 'old');
  expect(check()).toEqual([['keep', false]]);
});

linuxExportTest('program drift revokes the pending approval even if restored', async () => {
  using db = new Database(':memory:');
  const { archive, source, code, run } = await signedFixture(db);
  const w = workflow(run('review'), run('tests'), () => source, archive);
  await w.start();
  const ticket = w.request();
  const saved = code.review;
  code.review = '[]';
  w.send(command({ ...ticket, allow: true }));
  code.review = saved;
  expect(w.view().status).toBe('waiting');
  expect(w.send(command({ ...ticket, allow: true })).ok).toBe(false);
  expect(db.query('SELECT * FROM verdicts').all()).toEqual([]);
});

const exactQuota = { maxAttempts: 1, maxFiles: 2, maxBytes: 6 };

linuxExportTest('export inventory includes unmatched partial trees without opening unrelated directories', () => {
  const dir = join(home, 'super-agent');
  const partial = join(dir, 'export-' + randomUUID());
  mkdirSync(partial, { mode: 0o700 });
  mkdirSync(join(partial, 'base'));
  writeFileSync(join(partial, 'base', 'pending'), 'test');
  symlinkSync(partial, join(dir, 'external'));
  expect(store.exportInventory()).toEqual({ attempts: 1, matched: 0, unmatched: 1, entries: 3, files: 1, bytes: 4 });
  changeEvidence('PRAGMA user_version=14');
  expect(() => store.exportInventory()).toThrow('inventory unavailable');
});

for (const problem of ['name', 'private', 'symlink', 'hardlink', 'depth', 'budget']) {
  linuxExportTest('unsafe inventory blocks new exports without touching existing data: ' + problem, async () => {
    const { request, root } = generatedFixture();
    const w = workflow(undefined, undefined, () => request, undefined, { maxAttempts: 10, maxFiles: 100, maxBytes: 100 });
    const path = root(problem === 'name' ? 'bad' : randomUUID());
    mkdirSync(path, { mode: 0o700 });
    const keep = join(path, 'keep');
    writeFileSync(keep, 'saved');
    if (problem === 'private') chmodSync(path, 0o755);
    if (problem === 'symlink') symlinkSync(keep, join(path, 'link'));
    if (problem === 'hardlink') linkSync(keep, join(path, 'link'));
    if (problem === 'depth') mkdirSync(join(path, 'dir/'.repeat(14)), { recursive: true });
    if (problem === 'budget') for (let i = 0; i < 129; i++) writeFileSync(join(home, 'super-agent', 'extra' + i), '');
    expect(() => store.exportInventory()).toThrow('inventory unavailable');
    await w.start();
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'execution_failed' });
    expect(existsSync(root(store.task(w.id)!.attemptId!))).toBe(false);
    expect(readFileSync(keep, 'utf8')).toBe('saved');
  });
}

for (const key of ['maxFiles', 'maxBytes', 'maxAttempts'] as const) {
  linuxExportTest('export quota counts each copy, including identical blobs: ' + key, async () => {
    const { request, root, live, amend } = generatedFixture();
    writeFileSync(live, 'old');
    amend();
    const quota = { ...exactQuota, [key]: exactQuota[key] - 1 };
    const w = workflow(undefined, undefined, () => request, undefined, quota);
    quota[key]++;
    await w.start();
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'execution_failed' });
    expect(existsSync(root(store.task(w.id)!.attemptId!))).toBe(false);
    w.reopen();
    expect(w.send(command({ type: 'task.retry', ...w.target() })).ok).toBe(true);
    await Bun.sleep(0);
    expect(w.view().status).toBe('verifying');
    expect(store.exportInventory()).toEqual({ attempts: 1, matched: 1, unmatched: 0, files: 2, bytes: 6, entries: 6 });
  });
}

linuxExportTest('export quota spans tasks and preserves delivered evidence when lowered', async () => {
  const { request, root } = generatedFixture();
  const quota = { ...exactQuota };
  const w = workflow(undefined, undefined, () => request, undefined, quota);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  quota.maxBytes = 0;
  w.reopen();
  expect(w.view().status).toBe('delivered');
  quota.maxBytes = 6;
  w.reopen();
  const next = accepted(command({ type: 'task.create', expectedRevision: 1, conversationId: accepted(topic()),
    projectId: env.projectId, environmentRevision: 1, goal: 'Next' }));
  await execute(next, w.worker);
  expect(store.task(next)?.reason).toBe('execution_failed');
  expect(existsSync(root(store.task(next)!.attemptId!))).toBe(false);
  expect(w.view().status).toBe('delivered');
});

linuxExportTest('unmatched empty directories consume attempts even without a candidate', async () => {
  const { request, root } = generatedFixture();
  const w = workflow(undefined, undefined, () => request, undefined, exactQuota);
  const path = root(randomUUID());
  mkdirSync(path, { mode: 0o700 });
  await w.start();
  expect(w.view().reason).toBe('execution_failed');
  expect(store.exportInventory()).toMatchObject({ attempts: 1, unmatched: 1, files: 0 });
  expect(existsSync(path)).toBe(true);
});

for (const cut of ['root', 'base', 'candidate', 'before-commit', 'after-commit']) {
  linuxExportTest('recover export inventory after process exit at ' + cut, () => {
    const { request } = generatedFixture();
    accepted(enable());
    const conversationId = accepted(topic());
    store.close();
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, 'export-crash.fixture.ts')], {
      stdin: Buffer.from(JSON.stringify({ home, cut, request, env, conversationId })),
      env: { PATH: process.env.PATH, HOME: home }, timeout: 5000,
    });
    expect(child.exitCode, child.stderr.toString()).toBe(73);
    const checks = { delivery: () => request, review: async () => true, tests: async () => true };
    store = new SuperStore(home, () => now, new Map([[env.fingerprint, checks]]));
    const committed = cut === 'after-commit';
    const files = cut === 'root' ? 0 : cut === 'base' ? 1 : 2;
    expect(store.exportInventory()).toEqual({ attempts: 1, matched: +committed, unmatched: +!committed,
      entries: [1, 3, 6][files]!, files, bytes: files * 3 });
    const db = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
    try {
      expect(db.query<{ status: string; reason: string | null }, []>('SELECT status, reason FROM tasks').all()).toEqual([
        committed ? { status: 'verifying', reason: null } : { status: 'waiting', reason: 'interrupted' },
      ]);
    } finally { db.close(); }
  });
}

test('export quota rejects invalid machine limits before opening storage', () => {
  for (const maxBytes of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new SuperStore(home, () => now, undefined, undefined, undefined, undefined,
      { ...exactQuota, maxBytes })).toThrow('Invalid export quota');
  }
});

linuxExportTest('zero export quota leaves supplied Git evidence outside the inventory', async () => {
  const { source } = gitFixture();
  const w = workflow(undefined, undefined, () => source, undefined, { maxFiles: 0, maxAttempts: 0, maxBytes: 0 });
  await w.start();
  expect(w.view().status).toBe('verifying');
  expect(store.exportInventory()).toMatchObject({ attempts: 0, files: 0, bytes: 0 });
});

for (const mode of ['pass', 'fail', 'mismatch', 'missing', 'forged']) {
  linuxExportTest('local delivery report verifies each signed role across reopen: ' + mode, async () => {
    using db = new Database(':memory:');
    const { source, file, archive, run } = await signedFixture(db);
    if (mode === 'mismatch') writeFileSync(file, 'incorrect');
    const w = workflow(run('review'), run('tests', mode), () => source, archive);
    await w.start();
    expect(store.deliveryReport(w.id)).toBeUndefined();
    const ticket = w.request();
    expect(store.deliveryReport(w.id)).toBeUndefined();
    expect(w.send(command({ ...ticket, allow: true })).ok).toBe(true);
    expect(store.deliveryReport(w.id)).toBeUndefined();
    await Bun.sleep(0);
    const missing = mode === 'missing' || mode === 'forged';
    const status = missing ? 'unverified' : mode === 'pass' ? 'passed' : 'failed';
    const reason = missing ? 'evidence_unavailable' : mode === 'fail' ? 'checker_rejected' : 'item_failed';
    const expected = {
      scope: 'file-check-v1', attemptId: store.task(w.id)!.attemptId!, taskRevision: w.view().taskRevision,
      status, review: { status: 'passed', items: [{ id: 'removed', status: 'passed' }] },
      tests: { status, ...(mode === 'pass' ? {} : { reason }), items: [
        { id: 'content', status: missing ? 'unverified' : mode === 'mismatch' ? 'failed' : 'passed' },
        { id: 'clean', status: missing ? 'unverified' : 'passed' },
      ] },
    } satisfies NonNullable<ReturnType<SuperStore['deliveryReport']>>;
    const rows = db.query('SELECT * FROM verdicts ORDER BY role').all();
    const before = store.watermark();
    const paired = store.read({ type: 'task', id: w.id, limit: 1, fileReport: expected.taskRevision });
    expect(paired).toMatchObject({ fileReport: { scope: expected.scope,
      review: { verdict: 'passed', items: ['passed'] },
      tests: { verdict: missing ? 'unverified' : mode === 'pass' ? 'passed' : reason,
        items: expected.tests.items.map(item => item.status) } } });
    expect(store.deliveryReport(w.id)).toEqual(expected);
    expect(store.watermark()).toEqual(before);
    w.reopen();
    expect(store.deliveryReport(w.id)).toEqual(expected);
    expect(db.query('SELECT * FROM verdicts ORDER BY role').all()).toEqual(rows);
    expect(w.view().status).toBe(mode === 'pass' ? 'delivered' : 'waiting');
    expect(w.send(command({ type: 'task.revise', ...w.target(), goal: 'Next' })).ok).toBe(true);
    expect(store.deliveryReport(w.id)).toBeUndefined();
  });
}

for (const damage of ['missing', 'signature', 'substitution', 'negative', 'legacy', 'flags', 'binding', 'program', 'file']) {
  linuxExportTest('local delivery report cannot certify damaged evidence: ' + damage, async () => {
    using db = new Database(':memory:');
    const { source, file, code, archive, run } = await signedFixture(db);
    const w = workflow(run('review'), run('tests', damage === 'negative' ? 'fail' : 'pass'), () => source, archive);
    await w.start();
    expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
    await Bun.sleep(0);
    if (damage === 'missing') db.exec("DELETE FROM verdicts WHERE role='tests'");
    if (damage === 'signature' || damage === 'negative') db.exec("UPDATE verdicts SET signature='invalid' WHERE role='tests'");
    if (damage === 'substitution') db.exec("UPDATE verdicts SET attempt='other' WHERE role='tests'");
    if (damage === 'legacy') db.exec("UPDATE verdicts SET method='legacy' WHERE role='tests'");
    if (damage === 'flags') changeEvidence('UPDATE reports SET tests=0');
    if (damage === 'binding') changeEvidence("UPDATE reports SET binding='other'");
    if (damage === 'program') code.tests += ' ';
    if (damage === 'file') writeFileSync(file, 'replacement');
    const result = store.deliveryReport(w.id);
    if (['binding', 'program', 'file'].includes(damage)) expect(result).toBeUndefined();
    else expect(result).toMatchObject({ status: 'unverified', review: { status: 'passed' },
      tests: { status: 'unverified', reason: 'evidence_unavailable' } });
    if (damage !== 'negative') {
      expect(store.read({ type: 'task', id: w.id, limit: 1 })).toBeUndefined();
      expect(store.read({ type: 'task', id: w.id, limit: 1, fileReport: store.task(w.id)!.taskRevision })).toBeUndefined();
      w.reopen();
      expect(w.view().status).toBe('waiting');
      expect(store.deliveryReport(w.id)).toBeUndefined();
    }
  });
}

linuxExportTest('a signed rejection remains visible when the other role has no evidence', async () => {
  using db = new Database(':memory:');
  const { source, archive, run } = await signedFixture(db);
  const w = workflow(run('review', 'fail'), run('tests', 'missing'), () => source, archive);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  expect(store.deliveryReport(w.id)).toMatchObject({ status: 'failed',
    review: { status: 'failed', reason: 'checker_rejected' }, tests: { status: 'unverified' } });
  expect(w.view().status).toBe('waiting');
});

test('unsigned task results never substitute for signed delivery reports', async () => {
  const w = workflow();
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view().status).toBe('delivered');
  expect(store.deliveryReport(w.id)).toBeUndefined();
});

linuxExportTest('paired file checks require a matching revision and expose only ordered outcomes', async () => {
  using db = new Database(':memory:');
  const { source, archive, run } = await signedFixture(db);
  const w = workflow(run('review', 'fail'), run('tests', 'missing'), () => source, archive);
  await w.start();
  expect(w.send(command({ ...w.request(), allow: true })).ok).toBe(true);
  await Bun.sleep(0);
  const legacy = { type: 'task', id: w.id, limit: 100 } as const;
  const query = { ...legacy, fileReport: w.view().taskRevision };
  const oldQuery = SuperQuerySchema.options[1].omit({ fileReport: true });
  const oldView = SuperViewSchema.options[1].omit({ fileReport: true });
  expect(oldQuery.safeParse(query).success).toBe(false);
  expect(oldView.safeParse(store.read(legacy)).success).toBe(true);
  expect(SuperQuerySchema.safeParse({ ...query, fileReport: true }).success).toBe(false);
  expect(store.read({ ...query, fileReport: query.fileReport - 1 })).not.toHaveProperty('fileReport');
  const { SuperApi } = await import('./api.ts');
  const api = new SuperApi(store, () => 1);
  expect(api.capability()?.fileReport).toBe(true);
  function connect(deviceId: string, pairedAt = now) {
    const sender = { deviceId, boxPubKey: deviceId, signPubKey: deviceId, pairedAt };
    const base = { dir: 'c2a', ts: now, seq: 1, reqId: randomUUID() } as const;
    const open = api.handle({ ...base, type: 'super.open.request', version: 1 }, sender);
    if (open?.type !== 'super.open.response') throw Error('open');
    return () => api.handle({ ...base, token: open.token, epoch: open.epoch,
      type: 'super.read.request', query: SuperQuerySchema.parse(query) }, sender);
  }
  const first = connect(device);
  const second = connect(randomUUID());
  const reply = first();
  if (reply?.type !== 'super.read.response') throw Error('read');
  expect(second()).toMatchObject({ view: reply.view });
  const view = SuperViewSchema.parse(reply.view);
  if (view.type !== 'task') throw Error('task');
  expect(oldView.safeParse(view).success).toBe(false);
  expect(view.fileReport).toEqual({ scope: 'file-check-v1',
    review: { verdict: 'checker_rejected', items: ['passed'] },
    tests: { verdict: 'unverified', items: ['unverified', 'unverified'] } });
  const role = { verdict: 'unverified', items: Array(128).fill('unverified') };
  const full = { ...view, conversationIds: Array(100).fill(w.id), fileReport: { scope: 'file-check-v1', review: role, tests: role } };
  expect(JSON.stringify(SuperViewSchema.parse(full)).length).toBeLessThan(10000);
  for (const review of [{ ...role, id: 'private' }, { ...role, verdict: 'passed' },
      { ...role, items: [...role.items, 'unverified'] }]) {
    expect(SuperViewSchema.safeParse({ ...full, fileReport: { ...full.fileReport, review } }).success).toBe(false);
  }
  connect(device, now + 1);
  expect(first()?.type).toBe('super.error');
  expect(w.send(command({ type: 'task.revise', ...w.target(), goal: 'Next' })).ok).toBe(true);
  expect(second()).not.toHaveProperty('view.fileReport');
});

for (const change of [{ engine: 'other-engine' }, { account: 'other-account' }]) {
  test('cross-boundary preparation requires a machine handoff policy before launch: ' + Object.keys(change)[0], async () => {
    const w = development({ samples: change });
    w.implementation.resolve('patch');
    w.samples.resolve('samples');
    await w.start();
    expect(w.calls).toHaveLength(0);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'executor_unavailable' });
  });
}

for (const mode of ['goal only', 'handoff only', 'deny', 'throw', 'revoke', 'changed', 'truthy', 'local']) {
  test('goal dispatch blocks both workers before reservation: ' + mode, async () => {
    priced(100, undefined, true);
    const w = development(mode === 'local' ? {} : { implementation: { engine: 'other' }, samples: { account: 'other' } });
    for (const worker of w.registry.values()) worker.maxMicros = 10;
    const seen: string[] = [];
    for (const role of ['implementation', 'samples'] as const) {
      const worker = w.registry.get(w.project.preparation[role])!;
      expect(store.admissions.admit(worker, () => w.proofs.get(role),
        mode === 'goal only' ? undefined : () => true,
        mode === 'handoff only' ? undefined : request => {
          seen.push(request.role);
          if (role === 'implementation') return true;
          if (mode === 'throw') throw Error('private policy');
          if (mode === 'revoke') store.admissions.revoke(w.registry.get(w.project.preparation.implementation)!);
          if (mode === 'changed') changeEvidence("UPDATE tasks SET goal='changed'");
          if (mode === 'truthy') return 1 as unknown as boolean;
          return mode === 'revoke' || mode === 'changed';
        })).toBe(true);
    }
    w.implementation.resolve('patch');
    w.samples.resolve('samples');
    await w.start();
    expect(seen).toEqual(mode.endsWith('only') ? [] : ['implementation', 'samples']);
    expect(w.calls).toHaveLength(0);
    expect(charges(w.id)).toEqual([]);
    expect(totalUsage(w.id)).toMatchObject({
      pendingCalls: 0, pendingMicros: 0, settledMicros: mode.endsWith('only') ? 0 : 12,
    });
    expect(w.view()).toMatchObject({ status: 'waiting', steps: [] });
    expect(JSON.stringify(w.view())).not.toContain('private policy');
  });
}

test('goal dispatch binds the exact worker and rechecks a revised goal on every retry', async () => {
  const w = development({ samples: { account: 'other' } });
  const seen: import('./admission.ts').GoalDispatch[] = [];
  const worker = w.registry.get(w.project.preparation.samples)!;
  let allowed = 'Build';
  store.admissions.admit(worker, () => w.proofs.get('samples'), () => true, request => {
    seen.push(request);
    return request.goalSha256 === hash(allowed);
  });
  w.implementation.resolve('patch');
  w.samples.resolve('samples');
  await w.start();
  expect(seen[0]).toEqual({
    taskId: w.id, attemptId: store.task(w.id)!.attemptId!, workerId: w.calls[1]!.attemptId,
    role: 'samples', projectId: env.projectId, environmentRevision: env.revision,
    source: env.fingerprint, destination: w.project.preparation.samples, goalSha256: hash('Build'), bytes: 5,
  });
  const target = () => ({ taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision });
  const retry = () => store.apply(device, command({ type: 'task.retry', ...target() }), () => w.project, w.registry);
  expect(store.apply(device, command({ type: 'task.revise', ...target(), goal: '改动' }), () => w.project, w.registry).ok).toBe(true);
  expect(retry().ok).toBe(true);
  await w.start();
  expect(w.calls).toHaveLength(3);
  expect(seen[1]).toMatchObject({ goalSha256: hash('改动'), bytes: 6 });
  allowed = '改动';
  expect(retry().ok).toBe(true);
  await w.start();
  expect(w.calls[4]).toMatchObject({ attemptId: seen[2]!.workerId, goal: allowed });
  expect(seen.every(Object.isFrozen)).toBe(true);
  expect(new Set(seen.map(r => r.attemptId)).size).toBe(3);
  expect(new Set(seen.map(r => r.workerId)).size).toBe(3);
});

for (const mode of ['allow', 'deny', 'throw', 'revoke', 'wrong digest', 'invalid Unicode']) {
  test('cross-engine handoff binds both outputs before reserving integration: ' + mode, async () => {
    priced(100, undefined, true);
    const w = development({ implementation: { engine: 'other' }, samples: { account: 'other' } });
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const received: import('./admission.ts').Handoff[] = [];
    for (const role of ['implementation', 'samples'] as const) {
      const worker = w.registry.get(w.project.preparation[role])!;
      expect(store.admissions.admit(worker, () => w.proofs.get(role), request => {
        received.push(request);
        if (role === 'samples') {
          if (mode === 'deny') return false;
          if (mode === 'throw') throw Error('private policy');
          if (mode === 'revoke') store.admissions.revoke(w.registry.get(w.project.preparation.implementation)!);
        }
        return request.sha256 === digest(role === 'samples' ? '示例' : 'private patch');
      }, request => request.goalSha256 === digest('Build'))).toBe(true);
    }
    for (const worker of w.registry.values()) worker.maxMicros = 10;
    const pending = w.start();
    await Bun.sleep(0);
    for (const call of w.calls) call.budget!.reportMicros(5);
    w.implementation.resolve('private patch');
    w.samples.resolve(mode === 'wrong digest' ? 'other' : mode === 'invalid Unicode' ? '\ud800' : '示例');
    await pending;
    expect(w.calls.map(c => c.step)).toEqual(mode === 'allow'
      ? ['implementation', 'samples', 'integration'] : ['implementation', 'samples']);
    expect(charges(w.id)).toHaveLength(mode === 'allow' ? 3 : 2);
    if (mode === 'allow') {
      expect(received).toEqual((['implementation', 'samples'] as const).map((role, i) => ({
        taskId: w.id, attemptId: store.task(w.id)!.attemptId!, workerId: w.calls[i]!.attemptId,
        role, projectId: env.projectId, environmentRevision: env.revision,
        source: w.project.preparation[role], destination: env.fingerprint,
        goalSha256: digest('Build'), sha256: digest(i ? '示例' : 'private patch'), bytes: i ? 6 : 13,
      })));
      expect(received.every(Object.isFrozen)).toBe(true);
      expect(w.calls[2]!.artifacts).toEqual({ implementation: 'private patch', samples: '示例' });
      expect(w.view()).toMatchObject({ status: 'verifying' });
    } else expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
    expect(JSON.stringify(w.view())).not.toContain('private');
  });
}

for (const sql of [
  "UPDATE steps SET workerId='other' WHERE step='implementation'",
  "UPDATE steps SET status='failed' WHERE step='implementation'",
  "DELETE FROM steps WHERE step='implementation'",
  "UPDATE tasks SET goal='changed'",
  "UPDATE teams SET samples='changed'",
]) {
  test('handoff rejects stale preparation records: ' + sql, async () => {
    const w = development();
    const pending = w.start();
    w.implementation.resolve('private patch');
    await Bun.sleep(0);
    changeEvidence(sql);
    w.samples.resolve('samples');
    await pending;
    expect(w.calls).toHaveLength(2);
    expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
  });
}

test('a returned integration cannot certify a preparation record replaced after handoff', async () => {
  const integrated = Promise.withResolvers<string>();
  const w = development({}, integrated.promise);
  const pending = w.start();
  w.implementation.resolve('patch');
  w.samples.resolve('samples');
  await Bun.sleep(0);
  expect(w.calls).toHaveLength(3);
  changeEvidence("UPDATE steps SET workerId='other' WHERE step='samples'");
  integrated.resolve('stale');
  await pending;
  expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
  expect(store.task(w.id)?.output).toBeNull();
});

for (const event of ['INSERT', 'UPDATE']) {
  test('skipped step ' + event + ' blocks handoff and leaves no running worker', async () => {
    const w = development();
    changeEvidence(`CREATE TRIGGER ignore_step BEFORE ${event} ON steps
      WHEN NEW.step='implementation' AND NEW.status!='interrupted' BEGIN SELECT RAISE(IGNORE); END`);
    w.implementation.resolve('patch');
    w.samples.resolve('samples');
    await w.start();
    expect(w.calls).toHaveLength(event === 'INSERT' ? 0 : 2);
    expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
    expect(JSON.stringify(w.view())).not.toContain('running');
  });
}

async function teamCandidate(gate = Promise.resolve(true), checks?: Checks, witness?: import('./continuity.ts').Witness) {
  store.close();
  const open = () => new SuperStore(home, () => now, new Map([[env.fingerprint, checks ?? {
    review: async () => true, tests: async () => gate,
  }]]), undefined, undefined, witness);
  store = open();
  const w = development();
  w.implementation.resolve('private patch');
  w.samples.resolve('private samples');
  await w.start();
  const target = () => ({ taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision });
  const send = (action: SuperCommand['action']) => store.apply(device, command(action), () => w.project, w.registry);
  const request = () => send({ type: 'task.request', ...target() });
  const approve = () => {
    const view = w.view();
    if (view?.type !== 'task' || !view.approval) throw Error('Missing approval');
    return send({ type: 'task.decide', ...target(), ticket: view.approval.ticket, allow: true });
  };
  const reopen = () => { store.close(); store = open(); };
  return { ...w, request, approve, reopen, send, target };
}

function savedDigest() {
  using db = new Database(join(home, 'super-agent', 'state.sqlite'), { readonly: true });
  return db.query<{ digest: string }, []>('SELECT digest FROM candidates').get()!.digest;
}

test('team candidate binds ordered preparation hashes and worker IDs without exposing them', async () => {
  const w = await teamCandidate();
  const digest = savedDigest();
  const patch = hash('private patch');
  const samples = hash('private samples');
  expect(digest).toMatch(new RegExp('^team-v2:' + patch + ':' + samples + ':[a-f0-9]{64}$'));
  for (const text of [patch, samples, 'private', ...w.calls.map(c => c.attemptId)])
    expect(JSON.stringify(w.view())).not.toContain(text);
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'verifying' });
  for (const role of ['implementation', 'samples', 'integration'] as const)
    admit(w.registry.get(role === 'integration' ? env.fingerprint : w.project.preparation[role])!, role);
  expect(w.request().ok).toBe(true);
  expect(w.approve().ok).toBe(true);
  await Bun.sleep(0);
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'delivered' });
  expect(savedDigest()).toBe(digest);
  changeEvidence("UPDATE steps SET workerId='replacement' WHERE step='integration'");
  expect(w.view()).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

for (const [phase, sql] of Object.entries({
  request: "UPDATE steps SET workerId='replacement' WHERE step='implementation'",
  decision: "DELETE FROM steps WHERE step='samples'",
  verification: "UPDATE steps SET status='failed' WHERE step='integration'",
  swap: `UPDATE candidates SET digest=replace(digest,'${hash('private patch')}:${hash('private samples')}','${hash('private samples')}:${hash('private patch')}')`,
  changed: `UPDATE candidates SET digest=replace(digest,'${hash('private patch')}','${hash('other patch')}')`,
  extra: "INSERT INTO steps SELECT attemptId,'other','extra','succeeded' FROM tasks",
  truncated: "UPDATE candidates SET digest=substr(digest,-64)",
})) {
  test('unchanged integration text cannot mask replaced team evidence: ' + phase, async () => {
    const gate = Promise.withResolvers<boolean>();
    const w = await teamCandidate(gate.promise);
    if (phase === 'decision' || phase === 'verification') expect(w.request().ok).toBe(true);
    if (phase === 'verification') expect(w.approve().ok).toBe(true);
    changeEvidence(sql);
    if (phase === 'verification') {
      gate.resolve(true);
      await Bun.sleep(0);
    } else expect((phase === 'decision' ? w.approve() : w.request()).ok).toBe(false);
    expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed', evidence: { candidate: false } });
    w.reopen();
    expect(w.view()).toMatchObject({ status: 'waiting' });
  });
}

for (const phase of ['pending', 'delivered', 'downgrade']) {
  test('legacy team digest compatibility: ' + phase, async () => {
    const w = await teamCandidate();
    if (phase !== 'pending') {
      expect(w.request().ok).toBe(true);
      expect(w.approve().ok).toBe(true);
      await Bun.sleep(0);
      expect(w.view()).toMatchObject({ status: 'delivered' });
    }
    const task = store.task(w.id)!;
    const legacy = hash(JSON.stringify(['candidate-v1', task.id, task.attemptId, task.goal,
      task.projectId, task.environmentRevision, task.fingerprint, task.implementation, task.samples, [], task.output]));
    changeEvidence(`UPDATE candidates SET digest='${legacy}'` +
      (phase === 'delivered' ? ', binding=(SELECT binding FROM reports)' : ''));
    w.reopen();
    if (phase === 'delivered') {
      expect(w.view()).toMatchObject({ status: 'delivered', evidence: { independent: true } });
      expect(savedDigest()).toBe(legacy);
    } else {
      expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed', evidence: { candidate: false } });
    }
  });
}

test('revision and retry cannot reuse a prior team record with the same integration result', async () => {
  const w = await teamCandidate();
  const prior = savedDigest();
  expect(w.send({ type: 'task.revise', ...w.target(), goal: 'Revised' }).ok).toBe(true);
  expect(w.send({ type: 'task.retry', ...w.target() }).ok).toBe(true);
  await Bun.sleep(0);
  expect(w.view()).toMatchObject({ status: 'verifying', goal: 'Revised' });
  changeEvidence(`UPDATE candidates SET digest='${prior}' WHERE attemptId=(SELECT attemptId FROM tasks)`);
  expect(w.request().ok).toBe(false);
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

linuxExportTest('witnessed team input binding survives restart and protects paired signed reports', async () => {
  store.close();
  home = join(home, 'witnessed');
  mkdirSync(join(home, 'work', 'repo'), { recursive: true });
  symlinkSync('repo', evidence().directory, 'dir');
  env.fingerprint = fingerprint(evidence())!;
  using db = new Database(':memory:');
  const { source, archive, run } = await signedFixture(db);
  let head: string | null = null;
  const witness = {
    current: () => head,
    compareAndSwap(previous: string | null, next: string) {
      if (previous !== head) return false;
      head = next;
      return true;
    },
  };
  const w = await teamCandidate(undefined, {
    delivery: () => source, archive, review: run('review'), tests: run('tests'),
  }, witness);
  expect(w.request().ok).toBe(true);
  expect(w.approve().ok).toBe(true);
  await Bun.sleep(0);
  const before = head;
  w.reopen();
  expect(head).not.toBe(before);
  const query = { type: 'task', id: w.id, limit: 1, fileReport: store.task(w.id)!.taskRevision } as const;
  expect(store.read(query)).toMatchObject({ status: 'delivered', fileReport: { review: { verdict: 'passed' } } });
  expect(db.query('SELECT DISTINCT candidate FROM verdicts').values()).toEqual([[savedDigest().slice(-64)]]);
  changeEvidence("UPDATE steps SET workerId='other' WHERE step='samples'");
  expect(store.read(query)).toBeUndefined();
  expect(store.deliveryReport(w.id)).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

test('an approved team digest cannot be replaced by a recomputed digest for different inputs', async () => {
  const w = await teamCandidate();
  expect(w.request().ok).toBe(true);
  expect(w.approve().ok).toBe(true);
  await Bun.sleep(0);
  const task = store.task(w.id)!;
  const record = (patch: string) => {
    const implementation = hash(patch);
    const samples = hash('private samples');
    const digest = hash(JSON.stringify(['candidate-v2', task.id, task.attemptId, task.goal,
      task.projectId, task.environmentRevision, task.fingerprint, task.implementation, task.samples, [], task.output, [
        ['implementation', w.calls[0]!.attemptId, implementation],
        ['samples', w.calls[1]!.attemptId, samples],
        ['integration', w.calls[2]!.attemptId, null],
      ]]));
    return `team-v2:${implementation}:${samples}:${digest}`;
  };
  expect(task.status).toBe('delivered');
  expect(savedDigest()).toBe(record('private patch'));
  changeEvidence(`UPDATE candidates SET digest='${record('different patch')}'`);
  expect(w.view()).toBeUndefined();
  w.reopen();
  expect(w.view()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
});

function syntheticCommit(w: ReturnType<typeof development>, workerId: string) {
  return () => {
    const step = store.activeStep(w.id, 'implementation', workerId);
    return step && { ...step, account: hash(w.proofs.get('implementation')!.account),
      action: 'synthetic.commit' as const, target: hash('target'), resourceVersion: hash('base'),
      permissions: hash('fixture'), change: hash('change') };
  };
}

for (const mode of ['live', 'pause', 'disabled', 'finished', 'revoke', 'account', 'step', 'goal', 'project']) {
  test('synthetic approval follows the active team step: ' + mode, async () => {
    using db = new Database(':memory:');
    const w = development();
    const pending = w.start();
    const worker = w.calls[0]!;
    const calls: string[] = [];
    const actions = new SyntheticActions(db, freshActionStorage(), sender => sender === device ? 'paired' : undefined,
      async scope => { calls.push(scope.workerId); return true; }, () => now);
    const request = actions.request(syntheticCommit(w, worker.attemptId), worker.signal)!;
    expect(request.scope).toMatchObject({ taskId: w.id, role: 'implementation', workerId: worker.attemptId,
      environment: w.project.preparation.implementation });
    expect(store.activeStep(w.id, 'samples', worker.attemptId)).toBeUndefined();
    const target = { taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision };
    expect(SuperCommandSchema.safeParse(command({ type: 'task.decide', ...target,
      ticket: request.ticket, allow: true })).success).toBe(false);
    expect(actions.decide(request.ticket, device, true)).toBe(true);
    if (mode === 'pause') accepted(command({ type: 'task.pause', ...target }));
    if (mode === 'disabled') accepted(command({ type: 'configure', expectedRevision: 1, enabled: false }));
    if (mode === 'revoke') store.admissions.revoke(w.registry.get(w.project.preparation.implementation)!);
    if (mode === 'account') w.proofs.get('implementation')!.account = 'different';
    if (mode === 'project') w.project.revision++;
    if (mode === 'step') changeEvidence("UPDATE steps SET workerId='other' WHERE step='implementation'");
    if (mode === 'goal') changeEvidence("UPDATE tasks SET goal='changed'");
    w.implementation.resolve('patch');
    if (mode === 'finished') await Bun.sleep(0);
    expect(await actions.run(request.ticket)).toBe(mode === 'live');
    expect(calls).toEqual(mode === 'live' ? [worker.attemptId] : []);
    w.samples.resolve('samples');
    await pending;
    expect(store.activeStep(w.id, 'implementation', worker.attemptId)).toBeUndefined();
    expect(JSON.stringify(w.view())).not.toContain(request.ticket);
  });
}

test('a candidate acceptance ticket cannot approve a synthetic action', async () => {
  using db = new Database(':memory:');
  const w = workflow();
  await w.start();
  const { ticket } = w.request();
  const actions = new SyntheticActions(db, freshActionStorage(), () => 'paired', async () => true);
  expect(actions.decide(ticket, device, true)).toBe(false);
  expect(await actions.run(ticket)).toBe(false);
});

for (const mode of ['approved', 'denied', 'unknown', 'signed', 'unsigned'] as const) {
  test('synthetic implementation requires a completed action before handing off: ' + mode, async () => {
    using db = new Database(':memory:');
    const w = development();
    const worker = w.registry.get(w.project.preparation.implementation)!;
    let calls = 0;
    const { sodiumReady, generateSignKeyPair, signDetached } = await import('@trine/core/crypto');
    await sodiumReady();
    const signer = generateSignKeyPair();
    const storage = freshActionStorage();
    if (mode === 'signed' || mode === 'unsigned') storage.receiptKey = signer.publicKey;
    const actions = new SyntheticActions(db, storage, () => 'paired', async (_, challenge) => {
      calls++;
      if (mode === 'signed') {
        const result = '3'.repeat(64);
        return { result, signature: signDetached(actionReceiptMessage(challenge!, result), signer.secretKey) };
      }
      return mode !== 'unknown';
    }, () => now);
    let ticket = '';
    worker.run = async input => {
      const request = actions.request(syntheticCommit(w, input.attemptId), input.signal)!;
      ticket = request.ticket;
      if (!await request.decision || !await actions.run(ticket)) throw Error('Action unavailable');
      return 'patch';
    };
    expect(store.admissions.admit(worker, () => w.proofs.get('implementation'))).toBe(true);
    const pending = w.start();
    w.samples.resolve('samples');
    await Bun.sleep(0);
    expect(actions.status(ticket)).toBe('pending');
    expect(calls).toBe(0);
    expect(w.calls.map(c => c.step)).toEqual(['samples']);
    expect(actions.decide(ticket, device, mode !== 'denied')).toBe(true);
    await pending;
    const completed = mode === 'approved' || mode === 'signed';
    expect(actions.status(ticket)).toBe(completed ? 'completed' : mode === 'denied' ? 'denied' : 'unknown');
    expect(calls).toBe(mode === 'denied' ? 0 : 1);
    expect(w.calls.map(c => c.step)).toEqual(completed ? ['samples', 'integration'] : ['samples']);
    expect(w.view()).toMatchObject({ status: completed ? 'verifying' : 'waiting' });
  });
}

for (const mode of ['timeout', 'pause', 'disconnect', 'sibling failure']) {
  test('approval wait releases team capacity after both workers exit: ' + mode, async () => {
    using db = new Database(':memory:');
    const { policy } = priced(undefined, undefined, true);
    policy.maxConcurrent = 2;
    const w = development();
    const connection = new AbortController();
    let fire!: () => void;
    let calls = 0, wakes = 0;
    const actions = new SyntheticActions(db, freshActionStorage(), () => 'paired', async () => { calls++; return true; },
      () => now, (_, alarm) => { fire = alarm; return () => {}; });
    const worker = w.registry.get(w.project.preparation.implementation)!;
    const started = Promise.withResolvers<string>();
    worker.run = async input => {
      const request = actions.request(syntheticCommit(w, input.attemptId), input.signal, connection.signal)!;
      started.resolve(request.ticket);
      const approved = await request.decision;
      wakes++;
      if (!approved || !await actions.run(request.ticket)) throw Error('Action unavailable');
      return 'patch';
    };
    expect(store.admissions.admit(worker, () => w.proofs.get('implementation'))).toBe(true);
    const pending = w.start();
    const ticket = await started.promise;
    const target = (taskId: string) => ({ taskId, expectedRevision: 1, taskRevision: store.task(taskId)!.taskRevision });
    if (mode === 'timeout') {
      now += 60000;
      fire();
    }
    if (mode === 'pause') accepted(command({ type: 'task.pause', ...target(w.id) }));
    if (mode === 'disconnect') connection.abort();
    if (mode === 'sibling failure') w.samples.reject(Error('synthetic'));
    await Bun.sleep(0);
    expect(wakes).toBe(1);
    expect(actions.status(ticket)).toBe('revoked');
    expect(actions.decide(ticket, device, true)).toBe(false);
    const other = store.apply(device, command({
      type: 'task.create', expectedRevision: 1, conversationId: accepted(topic()),
      projectId: env.projectId, environmentRevision: 1, goal: 'Build',
    }), () => w.project);
    if (!other.ok) throw Error('missing task');
    const executeOther = () => store.execute(other.id, w.registry, () => w.project);
    if (mode !== 'sibling failure') {
      // The sample worker is still running even though the approval wait ended.
      await executeOther();
      expect(store.task(other.id)?.reason).toBe('concurrency_limit');
      w.samples.resolve('samples');
    }
    await pending;
    expect(w.view()).toMatchObject({ status: 'waiting', evidence: { candidate: false } });
    for (const role of ['implementation', 'samples'] as const) {
      const next = w.registry.get(w.project.preparation[role])!;
      next.run = async () => role;
      expect(store.admissions.admit(next, () => w.proofs.get(role))).toBe(true);
    }
    if (mode !== 'sibling failure') accepted(command({ type: 'task.retry', ...target(other.id) }));
    await executeOther();
    expect(store.task(other.id)?.status).toBe('verifying');
    fire();
    expect(wakes).toBe(1);
    expect(calls).toBe(0);
  });
}

test('revisions reuse only unchanged pure inputs and reauthorize each handoff', async () => {
  const w = development();
  const samples = w.registry.get(w.project.preparation.samples)!;
  let source = 'v1', transfers = 0;
  const register = () => store.admissions.admit(samples, () => w.proofs.get('samples'),
    () => { transfers++; return true; }, undefined, goal => source + '/' + goal.split(':')[0]);
  expect(register()).toBe(true);
  w.samples.resolve('data');
  w.implementation.resolve('patch');
  await w.start();
  const target = () => ({ taskId: w.id, expectedRevision: 1, taskRevision: store.task(w.id)!.taskRevision });
  const revise = async (goal: string) => {
    accepted(command({ type: 'task.revise', ...target(), goal }));
    accepted(command({ type: 'task.retry', ...target() }));
    expect(await w.start()).toBe(true);
    expect(w.view()).toMatchObject({ status: 'verifying' });
  };
  await revise('Build:new');
  expect(w.calls.map(c => c.step)).toEqual(['implementation','samples','integration','implementation','integration']);
  expect(w.calls.at(-1)?.artifacts?.samples).toBe('data');
  await revise('Other:new');
  source = 'v2';
  await revise('Other:more');
  expect(register()).toBe(true);
  await revise('Other:again');
  expect(w.calls.filter(c => c.step === 'samples').map(c => c.goal)).toEqual(['v1/Build','v1/Other','v2/Other','v2/Other']);
  expect(transfers).toBe(5);
});

for (const mode of ['approve', 'deny', 'pause', 'disconnect', 'unpair', 'new browser', 'resource drift', 'lost signer']) {
  test('live pre-release read checks the visible candidate and current pairing: ' + mode, async () => {
    const { SuperApi } = await import('./api.ts');
    const { sodiumReady, generateSignKeyPair, signDetached } = await import('@trine/core/crypto');
    await sodiumReady();
    using db = new Database(':memory:');
    const signer = generateSignKeyPair();
    const w = development();
    let generation = 1, version = 'v1', reads = 0;
    const phone = { deviceId: 'phone', boxPubKey: 'box', signPubKey: 'sign', pairedAt: 1 };
    const other = { ...phone, deviceId: 'other' };
    const api = new SuperApi(store, () => generation, () => [], w.registry, {
      db, storage: { ...freshActionStorage(), receiptKey: signer.publicKey },
      observe: () => ({ account: 'team', target: 'preview', change: 'New field', impact: 'Read only', version }),
      async read(scope, challenge) {
        reads++;
        const result = '4'.repeat(64);
        const key = mode === 'lost signer' ? generateSignKeyPair() : signer;
        return { result, signature: signDetached(actionReceiptMessage(challenge, result), key.secretKey) };
      },
    });
    const worker = w.registry.get(w.project.fingerprint)!;
    worker.run = async request => {
      if (!await api.actions!.request(request.attemptId, 'candidate', request.signal)) throw Error('blocked');
      return 'candidate';
    };
    admit(worker);
    const pending = w.start();
    w.samples.resolve('data');
    w.implementation.resolve('code');
    await Bun.sleep(0);
    const head = { seq: 1, ts: now, reqId: 'live', dir: 'c2a' } as const;
    const open = (sender = phone, liveSession?: string) => {
      const event = api.handle({ ...head, type: 'super.open.request', version: 1, liveSession }, sender);
      if (event?.type !== 'super.open.response') throw Error('missing open');
      return event;
    };
    const legacy = open();
    expect(legacy.liveActions).toBeUndefined();
    const a = open(phone, randomUUID()), b = open(other, randomUUID());
    const { ticket } = a.liveActions![0]!;
    expect(b.liveActions).toEqual(a.liveActions);
    const send = (token: string, sender = phone, challenge?: string) => api.handle({
      ...head, type: 'super.action.request', token, ticket,
      ...(challenge && { challenge, allow: mode !== 'deny' }),
    }, sender);
    expect(send(legacy.token)?.type).toBe('super.error');
    const ready = send(a.token);
    if (ready?.type !== 'super.action.response' || !ready.challenge) throw Error('missing challenge');
    expect(send(b.token, other, ready.challenge)).toMatchObject({ accepted: false });
    const second = send(b.token, other);
    if (second?.type !== 'super.action.response' || !second.challenge) throw Error('missing challenge');
    if (mode === 'pause') accepted(command({ type: 'task.pause', taskId: w.id, expectedRevision: 1,
      taskRevision: store.task(w.id)!.taskRevision }));
    if (mode === 'disconnect') generation++;
    if (mode === 'unpair') api.forgetDevice(phone.deviceId);
    if (mode === 'new browser') open(phone, randomUUID());
    if (mode === 'resource drift') version = 'v2';
    const reply = send(a.token, phone, ready.challenge);
    if (['approve','deny','lost signer'].includes(mode)) {
      expect(reply).toMatchObject({ accepted: true });
      expect(send(b.token, other, second.challenge)?.type).toBe('super.error');
    } else {
      expect(reply?.type).toBe('super.error');
      api.actions!.ledger.revoke(ticket);
    }
    expect(send(a.token, phone, ready.challenge)?.type).toBe('super.error');
    await pending;
    expect(reads).toBe(['approve','lost signer'].includes(mode) ? 1 : 0);
    expect(w.view()).toMatchObject({ status: mode === 'approve' ? 'verifying' : 'waiting' });
    if (mode === 'deny') expect(w.view()).toMatchObject({ reason: 'read_denied' });
    if (mode === 'resource drift') expect(w.view()).toMatchObject({ reason: 'read_expired' });
    if (mode === 'lost signer') expect(w.view()).toMatchObject({ reason: 'read_unknown' });
    expect(api.actions!.list()).toEqual([]);
  });
}

test('takeover fences retries until the owning device returns control', () => {
  const { id } = setup();
  const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: store.task(id)!.taskRevision });
  accepted(command({ type: 'task.pause', ...target() }));
  accepted(command({ type: 'task.takeover', ...target(), release: false }));
  expect(store.apply(device, command({ type: 'task.retry', ...target() })).ok).toBe(false);
  const release = command({ type: 'task.takeover', ...target(), release: true });
  expect(store.apply('another', release).ok).toBe(false);
  accepted(release);
  accepted(command({ type: 'task.retry', ...target() }));
});

test('brief references are ordinary unindexed messages, never dispatches', async () => {
  accepted(enable());
  const read = async () => ({ version: '1', text: 'external' });
  const runner = store.installBriefing({ calendar: read, todos: read, async summarize() { return 'fake'; } });
  accepted(command({ type: 'brief.configure', revision: 0, expectedRevision: 1, enabled: true }));
  now += 3600000;
  await runner.tick();
  const brief = runner.view().history[0]!.id;
  const id = accepted(command({ type: 'conversation.create', title: 'Brief', brief }));
  expect(store.linked(id)).toEqual([]);
  const view = store.read({ type: 'messages', id, after: 0, limit: 10 });
  if (view?.type !== 'messages') throw Error();
  expect(view.messages[0]?.text).toContain(brief);
  expect(view.messages[0]?.context).toBeUndefined();
});

test('paired policy changes reach the frozen controller and only attributed calls contribute', async () => {
  const { policies, create } = planned(async () => proposal);
  const policy = policies.get(env.fingerprint)!;
  policy.models = [...policy.models, { ...policy.models[0]!, id: 'beta' }];
  store.installPolicy(env.fingerprint, { baseline: 'alpha', candidate: 'beta', scope: 'test', scene: 'planning',
    lowRisk: () => true, observe: m => ({ compatible: true, version: m.version, observedAt: now }) });
  const settings = store.modelPolicy!;
  const change = command({ type: 'policy.change', option: 'enable', revision: 0, expectedRevision: 1 });
  accepted(change);
  accepted(change);
  expect(settings.view().revision).toBe(1);
  const task = accepted(command(create.action));
  const result = { source: 'normal' as const, passed: true, latency: 1, micros: 0 };
  expect(settings.outcome(task,'alpha',result)).toBe(false);
  await execute(task,fake(async () => 'output'));
  expect(settings.view().calls).toBe(1);
  expect(settings.outcome(task,'beta',result)).toBe(false);
  expect(settings.outcome(task,'alpha',result)).toBe(true);
  expect(settings.view().baselineSamples).toBe(1);
});

test('a failed worker inspection cannot hide peer drift or revive old grants after recovery', async () => {
  const w = development();
  const integration = w.registry.get(w.project.fingerprint)!;
  const peer = w.registry.get(w.project.preparation.samples)!;
  const inspect = integration.inspect;
  const proof = w.proofs.get('samples')!;
  const account = proof.account;
  integration.inspect = () => undefined;
  proof.account = 'changed';
  await w.start();
  expect(store.task(w.id)).toMatchObject({ status: 'waiting', reason: 'environment_changed' });
  integration.inspect = inspect;
  proof.account = account;
  w.implementation.resolve('implementation');
  w.samples.resolve('samples');
  async function next() {
    const created = store.apply(device, command({
      type: 'task.create', expectedRevision: 1, conversationId: accepted(topic()),
      projectId: env.projectId, environmentRevision: 1, goal: 'Next',
    }), () => w.project);
    if (!created.ok) throw Error(created.reason);
    await store.execute(created.id, w.registry, () => w.project);
    return store.task(created.id);
  }
  expect(await next()).toMatchObject({ status: 'waiting', reason: 'executor_unavailable' });
  expect(store.admissions.bind(integration)).toBeUndefined();
  admit(integration);
  expect(await next()).toMatchObject({ status: 'waiting', reason: 'executor_unavailable' });
  expect(w.calls).toHaveLength(0);
  admit(peer, 'samples');
  expect((await next())?.output).toBe('integrated');
});

test('task center filters across topics before paging and deduplicates linked and live work', async () => {
  const { id, create } = setup();
  await execute(id);
  const other = accepted(topic());
  accepted(command({ type: 'task.link', taskId: id, conversationId: other }));
  if (create.action.type !== 'task.create') throw Error('fixture');
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(accepted(command({ ...create.action, conversationId: other })));
  const epoch = store.watermark().epoch;
  const query = { type: 'taskPage', id: epoch, filter: 'pending', limit: 10, offset: 0 } as const;
  expect(SuperQuerySchema.safeParse({ ...query, filter: 'invalid' }).success).toBe(false);
  expect(SuperQuerySchema.safeParse({ ...query, limit: 101 }).success).toBe(false);
  expect(store.read({ ...query, id: randomUUID() })).toBeUndefined();
  expect(SuperViewSchema.parse(store.read(SuperQuerySchema.parse(query)))).toEqual({
    type: 'taskPage', id: epoch, total: 1, taskIds: [id],
  });
  expect(store.read(query, device, [id, ids[2]!])).toMatchObject({ total: 2, taskIds: [ids[2], id] });
  expect(store.read({ ...query, filter: 'queued', offset: 10 })).toMatchObject({
    total: 12, taskIds: [ids[1], ids[0]],
  });
});

test('history pages preserve task numbers, active work, secondary links and epoch boundaries', () => {
  const { id, conversationId } = setup();
  const epoch = store.watermark().epoch;
  const cursor = store.task(id)!.taskRevision;
  const other = accepted(topic());
  accepted(command({ type: 'task.link', conversationId: other, taskId: id }));
  for (let i=0; i<7; i++) accepted(command({type:'message.append', conversationId, text:'row '+i}));
  const query = { type:'history', expectedRevision:1, id:epoch, topic:conversationId, limit:3 } as const;
  expect(store.read({...query,id:randomUUID()})).toBeUndefined();
  expect(store.read({...query,expectedRevision:0})).toBeUndefined();
  expect(SuperQuerySchema.safeParse({...query,limit:61}).success).toBeFalse();
  expect(SuperQuerySchema.safeParse({...query,fileReport:cursor}).success).toBeFalse();
  const page = store.read(query);
  if (page?.type !== 'history') throw Error();
  SuperViewSchema.parse(page);
  expect(page.messages.map(m=>m.text)).toEqual(['row 4','row 5','row 6']);
  expect(page.tasks.map(t=>t.id)).toEqual([id]);
  expect(page.activity[0]?.cursor).toBe(cursor);
  expect(page.before).toBe(page.messages[0]!.cursor);
  const next = store.read({...query,before:page.before});
  if (next?.type !== 'history') throw Error();
  expect(next.messages.map(m=>m.text)).toEqual(['row 1','row 2','row 3']);
  expect(store.read({...query,topic:other})).toMatchObject({tasks:[{id}],messages:[]});
  expect(store.read({...query,topic:null})).toMatchObject({tasks:[],messages:[]});
  store.close();
  store = new SuperStore(home,()=>now);
  expect(store.read(query)).toMatchObject({tasks:[]});
  expect(store.read({...query,locate:cursor})).toMatchObject({tasks:[{id}]});
  expect(store.read({...query,topic:accepted(topic()),locate:id})).toMatchObject({tasks:[]});
  expect(store.read({type:'activity',id,after:0,limit:1})).toMatchObject({changes:[{kind:'task.create',cursor}]});
});

test('byte-limited history advances without skipping or repeating large messages', () => {
  accepted(enable());
  const conversationId = accepted(topic());
  const query = {type:'history', expectedRevision:1, id:store.watermark().epoch, topic:conversationId, limit:60} as const;
  for (let i=0;i<25;i++) accepted(command({type:'message.append',conversationId,text:String(i)+'字'.repeat(8100)}));
  const rows: number[] = [];
  let before: number | undefined;
  do {
    const page = store.read({...query,before});
    if (page?.type !== 'history') throw Error();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(512*1024);
    expect(page.messages.length).toBeLessThan(25);
    rows.unshift(...page.messages.map(m=>parseInt(m.text)));
    if (page.before) expect(page.before).toBeLessThan(before ?? Infinity);
    before = page.before;
  } while (before);
  expect(rows).toEqual(Array.from({length:25},(_,i)=>i));
});
