import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { SuperCommand } from '@trine/core/protocol';
import { SuperStore } from './store.ts';
import type { Witness } from './continuity.ts';
import { fingerprint } from './environment.ts';

let root: string, home: string, path: string;
let other: Database;
let store: SuperStore;
let witness: Witness;
function open() {
  return new SuperStore(home, () => 10, undefined, undefined, undefined, witness);
}
function send(input: SuperCommand) {
  return store.apply('synthetic', input);
}
function command(action: SuperCommand['action']) {
  return { commandId: randomUUID(), expiresAt: 100, action };
}
const topic = () => command({ type: 'conversation.create', title: 'Synthetic' });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'continuity-'));
  home = join(root, 'machine');
  mkdirSync(home);
  path = join(home, 'super-agent', 'state.sqlite');
  other = new Database(join(root, 'witness.sqlite'));
  other.exec('CREATE TABLE slot(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO slot VALUES(1,NULL)');
  witness = {
    current: () => other.query<{value: string | null}, []>('SELECT value FROM slot WHERE id=1').get()!.value,
    compareAndSwap: (previous, next) =>
      other.run('UPDATE slot SET value=? WHERE id=1 AND value IS ?', [next, previous]).changes === 1,
  };
  store = open();
  expect(send(command({ type: 'configure', enabled: true, expectedRevision: 0 })).ok).toBe(true);
});
afterEach(() => {
  store.close();
  other.close();
  rmSync(root, { recursive: true, force: true });
});

test('witnessed receipts survive lost replies and cannot be opened in legacy mode', () => {
  const input = topic();
  const saved = send(input);
  expect(saved.ok).toBe(true);
  const before = witness.current();
  expect(send(input)).toEqual(saved);
  expect(witness.current()).toBe(before);
  store.close();
  expect(() => new SuperStore(home)).toThrow('Unsupported');
  store = open();
  expect(send(input)).toEqual(saved);
});

for (const side of ['agent', 'witness', 'missing', 'receipt', 'substitution'] as const) {
  test('reopen holds on inconsistent ' + side, () => {
    const old = witness.current();
    const backup = join(root, 'prior.sqlite');
    store.close();
    copyFileSync(path, backup);
    store = open();
    expect(send(topic()).ok).toBe(true);
    store.close();
    if (side === 'agent') copyFileSync(backup, path);
    if (side === 'witness') other.run('UPDATE slot SET value=?', [old]);
    if (side === 'missing') other.run('DELETE FROM slot');
    if (side === 'receipt' || side === 'substitution') {
      const db = new Database(path);
      db.run(side === 'receipt' ? 'DELETE FROM commands' : "UPDATE commands SET digest='changed'");
      db.close();
    }
    expect(open).toThrow('continuity');
  });
}

test('a writer holding an earlier head cannot accept after takeover', () => {
  const next = open();
  try {
    expect(() => send(topic())).toThrow('continuity');
    expect(next.apply('synthetic', topic()).ok).toBe(true);
  } finally { next.close(); }
});

test('uncertain witness commit rolls back the local command and permanently holds this writer', () => {
  const cas = witness.compareAndSwap;
  const before = store.watermark();
  witness.compareAndSwap = (prior, next) => {
    expect(cas(prior, next)).toBe(true);
    throw Error('lost response');
  };
  expect(() => send(topic())).toThrow('continuity');
  expect(store.watermark()).toEqual(before);
  witness.compareAndSwap = cas;
  expect(() => send(topic())).toThrow('continuity');
  store.close();
  expect(open).toThrow('continuity');
});

test('a downgraded schema marker cannot silently turn off witnessed writes', () => {
  store.close();
  const db = new Database(path);
  db.exec('PRAGMA user_version=15');
  db.close();
  expect(() => new SuperStore(home)).toThrow('Unsupported');
  expect(open).toThrow('Unsupported');
});

function queued() {
  const projectId = randomUUID();
  const directory = join(root, 'work');
  mkdirSync(directory);
  const proof = { projectId, revision: 1, role: 'integration' as const, allowedRoot: root, directory,
    account: 'synthetic', engine: 'fake', configuration: 'fixture', policy: 'none', version: 'v1',
    identity: true, privateProcess: true, privateHistory: true, toolsDisabled: true,
    descendantsDisabled: true, expiresAt: 1000 };
  const env = { projectId, revision: 1, fingerprint: fingerprint(proof)! };
  const conversation = send(topic());
  if (!conversation.ok) throw Error('missing topic');
  const result = store.apply('synthetic', command({ type: 'task.create', expectedRevision: 1,
    conversationId: conversation.id, projectId, environmentRevision: 1, goal: 'Synthetic' }), () => env);
  if (!result.ok) throw Error('missing task');
  return { id: result.id, proof, env };
}

test('witness loss fences the writer and aborts running work', async () => {
  const { id, proof, env } = queued();
  const gate = Promise.withResolvers<string>();
  let signal: AbortSignal | undefined;
  const worker = { inspect: () => env, run: (request: { signal: AbortSignal }) => {
    signal = request.signal;
    return gate.promise;
  } };
  expect(store.admissions.admit(worker, () => proof)).toBe(true);
  const pending = store.execute(id, new Map([[env.fingerprint, worker]]), () => env);
  expect(signal?.aborted).toBe(false);
  other.run('DELETE FROM slot');
  expect(() => send(topic())).toThrow('continuity');
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  gate.resolve('late');
  expect(await pending).toBe(false);
  expect(store.task(id)?.output).toBeNull();
});

test('witness refusal rolls back claim before worker launch', async () => {
  const { id, proof, env } = queued();
  let calls = 0;
  const worker = { inspect: () => env, run: async () => { calls++; return 'late'; } };
  expect(store.admissions.admit(worker, () => proof)).toBe(true);
  witness.compareAndSwap = () => false;
  await expect(store.execute(id, new Map([[env.fingerprint, worker]]), () => env)).rejects.toThrow('continuity');
  expect(calls).toBe(0);
  expect(store.task(id)).toMatchObject({ status: 'queued', attemptId: null });
});

test('witness loss blocks inventory and completion even without a new command', async () => {
  const { id, proof, env } = queued();
  const worker = { inspect: () => env, run: async () => {
    other.run('DELETE FROM slot');
    return 'late';
  } };
  expect(store.admissions.admit(worker, () => proof)).toBe(true);
  await expect(store.execute(id, new Map([[env.fingerprint, worker]]), () => env)).rejects.toThrow('continuity');
  expect(() => store.exportInventory()).toThrow('continuity');
  expect(store.task(id)?.output).toBeNull();
});
