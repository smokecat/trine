import { generateSignKeyPair, signDetached, sodiumReady } from '@trine/core/crypto';
import { freshActionStorage } from './action-storage.fixture.ts';
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { provisionWitness, openWitness } from './witness-store.ts';
import { getEventListeners } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionReceiptMessage, type ActionReceipt, type ActionChallenge, actionReviewMessage, SyntheticActions, type ActionScope } from './synthetic-actions.ts';

function scope(): ActionScope {
  return {
    taskId: randomUUID(), workerId: randomUUID(), attemptId: randomUUID(), projectId: randomUUID(),
    role: 'implementation', plan: 'a'.repeat(64), environmentRevision: 1, environment: 'b'.repeat(64),
    account: 'c'.repeat(64), action: 'synthetic.commit', change: 'd'.repeat(64), target: 'e'.repeat(64),
    resourceVersion: 'f'.repeat(64), permissions: '0'.repeat(64),
  };
}

function fixture(db: Database) {
  let now = 100;
  let current = scope();
  const abort = new AbortController();
  const paired = new Map([['first', 'generation-1'], ['second', 'generation-2']]);
  const calls: ActionScope[] = [];
  const { witness } = freshActionStorage();
  const open = (mode: 'create' | 'reopen' = 'reopen') => new SyntheticActions(db, { mode, witness }, device => paired.get(device), async input => {
    calls.push(input);
    return true;
  }, () => now);
  const actions = open('create');
  const request = () => actions.request(() => current, abort.signal);
  const initial = request()!;
  return { actions, open, initial, request, calls, paired, abort,
    change: (patch: Partial<ActionScope>) => { current = { ...current, ...patch }; },
    tick: (delta: number) => { now += delta; } };
}

test('first authenticated decision wins and only one concurrent redemption invokes the callback', async () => {
  using db = new Database(':memory:');
  const { initial, actions, request, calls, open } = fixture(db);
  const { ticket } = initial;
  expect(Object.isFrozen(initial.scope)).toBe(true);
  expect(request()).toBeUndefined();
  expect(actions.decide(randomUUID(), 'first', true)).toBe(false);
  expect(actions.decide(ticket, 'unpaired', true)).toBe(false);
  expect(await actions.run(ticket)).toBe(false);
  expect(await Promise.all(['first','second'].map(async device =>
    actions.decide(ticket, device, device === 'first')))).toEqual([true, false]);
  expect(await Promise.all([actions.run(ticket), actions.run(ticket)])).toEqual([true, false]);
  expect(calls).toEqual([initial.scope]);
  expect(request()).toBeUndefined();
  expect(open().status(ticket)).toBe('completed');
  await expect(actions.run(ticket)).rejects.toThrow();
});

for (const field of Object.keys(scope()) as (keyof ActionScope)[]) {
  test('approval is bound to ' + field, async () => {
    using db = new Database(':memory:');
    const w = fixture(db);
    const { ticket } = w.initial;
    expect(w.actions.decide(ticket, 'first', true)).toBe(true);
    w.change({ [field]: field.endsWith('Id') ? randomUUID() : field === 'role' ? 'samples' :
      field === 'environmentRevision' ? 2 : '9'.repeat(64) });
    expect(await w.actions.run(ticket)).toBe(false);
    expect(w.actions.status(ticket)).toBe('revoked');
    expect(w.calls).toHaveLength(0);
  });
}

for (const mode of ['deny','cancel','abort','expired','rollback','disconnect','repaired','restart','before decision','probe error']) {
  test('no action after ' + mode, async () => {
    using db = new Database(':memory:');
    const w = fixture(db);
    const { actions, initial: { ticket } } = w;
    if (mode === 'before decision') w.tick(60000);
    expect(actions.decide(ticket, 'first', mode !== 'deny')).toBe(mode !== 'before decision');
    if (mode === 'cancel') expect(actions.revoke(ticket)).toBe(true);
    if (mode === 'abort') w.abort.abort();
    if (mode === 'expired') w.tick(60000);
    if (mode === 'rollback') w.tick(-1);
    if (mode === 'disconnect') w.paired.delete('first');
    if (mode === 'repaired') w.paired.set('first', 'generation-3');
    if (mode === 'restart') {
      const next = w.open();
      expect(await next.run(ticket)).toBe(false);
      expect(next.status(ticket)).toBe('revoked');
      await expect(actions.run(ticket)).rejects.toThrow();
      expect(w.calls).toHaveLength(0);
      return;
    }
    if (mode === 'probe error') w.paired.get = () => { throw Error('private'); };
    expect(await actions.run(ticket)).toBe(false);
    w.paired.set('first', 'generation-1');
    expect(actions.decide(ticket, 'second', true)).toBe(false);
    expect(await actions.run(ticket)).toBe(false);
    expect(actions.status(ticket)).toBe(mode === 'deny' ? 'denied' : 'revoked');
    expect(w.calls).toHaveLength(0);
  });
}

test('skipped consumption cannot invoke even with a valid decision', async () => {
  using db = new Database(':memory:');
  const { actions, initial: { ticket }, calls } = fixture(db);
  expect(actions.decide(ticket, 'first', true)).toBe(true);
  db.exec("CREATE TEMP TRIGGER skip BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(IGNORE); END");
  await expect(actions.run(ticket)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test('process exit during invocation leaves durable uncertainty across attempts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-'));
  try {
    const input = scope();
    const path = join(home, 'actions.sqlite');
    const slotPath = join(home, 'slot.sqlite');
    using slots = new Database(slotPath);
    const id = provisionWitness(slots);
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { Database } from 'bun:sqlite';
      import { SyntheticActions } from './synthetic-actions.ts';
      import { openWitness } from './witness-store.ts';
      const { input, path, slotPath, id } = await Bun.stdin.json();
      const witness = openWitness(new Database(slotPath), id);
      const actions = new SyntheticActions(new Database(path), { mode: 'create', witness }, () => 'paired', async () => process.exit(73));
      const { ticket } = actions.request(() => input, new AbortController().signal);
      actions.decide(ticket, 'first', true);
      await actions.run(ticket);
    `], { cwd: import.meta.dir, stdin: Buffer.from(JSON.stringify({ input, path, slotPath, id })),
      env: { PATH: process.env.PATH, HOME: home }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(73);
    using db = new Database(path);
    const { ticket } = db.query<{ ticket: string }, []>('SELECT ticket FROM synthetic_actions').get()!;
    let calls = 0;
    const actions = new SyntheticActions(db, { mode: 'reopen', witness: openWitness(slots, id) }, () => 'paired', async () => { calls++; return true; });
    expect(actions.status(ticket)).toBe('unknown');
    expect(await actions.run(ticket)).toBe(false);
    expect(actions.request(() => ({ ...input, attemptId: randomUUID(), workerId: randomUUID() }),
      new AbortController().signal)).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a superseded pending step does not obstruct a new request for the same operation', async () => {
  using db = new Database(':memory:');
  const w = fixture(db);
  w.change({ workerId: randomUUID(), attemptId: randomUUID() });
  const next = w.request()!;
  expect(next.ticket).not.toBe(w.initial.ticket);
  expect(w.actions.status(w.initial.ticket)).toBe('revoked');
  expect(await w.actions.run(next.ticket)).toBe(false);
  expect(w.actions.decide(next.ticket, 'first', true)).toBe(true);
  expect(await w.actions.run(next.ticket)).toBe(true);
});

test('losing authority during commit prevents invocation and preserves uncertainty', async () => {
  using db = new Database(':memory:');
  const w = fixture(db);
  const { ticket } = w.initial;
  w.actions.decide(ticket, 'first', true);
  w.paired.get = () => db.inTransaction ? 'generation-1' : undefined;
  expect(await w.actions.run(ticket)).toBe(false);
  expect(w.calls).toHaveLength(0);
  expect(w.open().uncertain()).toEqual([{ ticket, task: w.initial.scope.taskId }]);
});

test('a surrounding rollback cannot restore a spent approval', async () => {
  using db = new Database(':memory:');
  const w = fixture(db);
  const { ticket } = w.initial;
  w.actions.decide(ticket, 'first', true);
  db.exec('BEGIN');
  await expect(w.actions.run(ticket)).rejects.toThrow();
  db.exec('ROLLBACK');
  expect(w.calls).toHaveLength(0);
  expect(await w.actions.run(ticket)).toBe(true);
});

for (const failure of ['lost reply', 'negative reply', 'lost completion']) {
  test('uncertain action prevents fresh work on the same task: ' + failure, async () => {
    using db = new Database(':memory:');
    const input = scope();
    const signal = new AbortController().signal;
    let calls = 0;
    const actions = new SyntheticActions(db, freshActionStorage(), () => 'paired', async () => {
      calls++;
      if (failure === 'lost reply') throw Error('private');
      return failure !== 'negative reply';
    });
    const { ticket } = actions.request(() => input, signal)!;
    expect(actions.decide(ticket, 'first', true)).toBe(true);
    if (failure === 'lost completion') {
      db.exec(`CREATE TEMP TRIGGER skip BEFORE UPDATE ON synthetic_actions
        WHEN NEW.status='completed' BEGIN SELECT RAISE(IGNORE); END`);
    }
    expect(await actions.run(ticket)).toBe(false);
    expect(actions.status(ticket)).toBe('unknown');
    expect(actions.revoke(ticket)).toBe(false);
    expect(actions.request(() => ({ ...input, change: '1'.repeat(64) }), signal)).toBeUndefined();
    expect(actions.request(() => ({ ...input, taskId: randomUUID() }), signal)).toBeDefined();
    expect(await actions.run(ticket)).toBe(false);
    expect(calls).toBe(1);
  });
}

function timed(db: Database) {
  const alarms: { delay: number; fire: () => void; cancelled: boolean }[] = [];
  const worker = new AbortController();
  const connection = new AbortController();
  const input = scope();
  let now = 100;
  let calls = 0;
  const actions = new SyntheticActions(db, freshActionStorage(), () => 'paired', async () => {
    calls++;
    return true;
  }, () => now, (delay, fire) => {
    const alarm = { delay, fire, cancelled: false };
    alarms.push(alarm);
    return () => { alarm.cancelled = true; };
  });
  const request = () => actions.request(() => input, worker.signal, connection.signal);
  const initial = request()!;
  return { actions, initial, alarms, request, connection, worker, calls: () => calls,
    advance: (delay: number) => { now += delay; } };
}

for (const mode of ['expire', 'rollback', 'disconnect', 'abort', 'revoke', 'deny', 'close', 'storage error']) {
  test('waiting step wakes without polling on ' + mode, async () => {
    using db = new Database(':memory:');
    const w = timed(db);
    const { ticket, decision } = w.initial;
    const alarm = w.alarms[0]!;
    expect(alarm.delay).toBe(60000);
    if (mode === 'expire' || mode === 'rollback') {
      w.advance(mode === 'expire' ? 60000 : -1);
      alarm.fire();
    }
    if (mode === 'disconnect') w.connection.abort();
    if (mode === 'abort') w.worker.abort();
    if (mode === 'close') w.actions.close();
    if (mode === 'deny') expect(w.actions.decide(ticket, 'first', false)).toBe(true);
    if (mode === 'revoke') expect(w.actions.revoke(ticket)).toBe(true);
    if (mode === 'storage error') {
      db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(ABORT,'busy'); END");
      w.worker.abort();
      db.exec('DROP TRIGGER fail');
    }
    expect(await decision).toBe(false);
    expect(alarm.cancelled).toBe(true);
    alarm.fire();
    expect(w.actions.decide(ticket, 'first', true)).toBe(false);
    expect(await w.actions.run(ticket)).toBe(false);
    expect(w.actions.status(ticket)).toBe(mode === 'deny' ? 'denied' : 'revoked');
    expect(w.calls()).toBe(0);
    if (mode === 'close' || mode === 'disconnect' || mode === 'abort') expect(w.request()).toBeUndefined();
  });
}

test('early alarm rechecks time and a cancelled callback cannot revoke the next approval', async () => {
  using db = new Database(':memory:');
  const w = timed(db);
  const first = w.alarms[0]!;
  w.advance(59999);
  first.fire();
  const second = w.alarms[1]!;
  expect(second.delay).toBe(1);
  expect(w.actions.status(w.initial.ticket)).toBe('pending');
  w.advance(1);
  second.fire();
  expect(await w.initial.decision).toBe(false);
  const next = w.request()!;
  first.fire();
  second.fire();
  expect(w.alarms).toHaveLength(3);
  expect(w.actions.decide(next.ticket, 'first', true)).toBe(true);
  expect(await next.decision).toBe(true);
  expect(w.alarms[2]!.cancelled).toBe(false);
  expect(await w.actions.run(next.ticket)).toBe(true);
  expect(w.alarms[2]!.cancelled).toBe(true);
  w.worker.abort();
  w.connection.abort();
  expect(w.actions.status(next.ticket)).toBe('completed');
  expect(w.calls()).toBe(1);
});

for (const mode of ['disconnect', 'timeout', 'close']) {
  test('approval can expire between wake and consumption: ' + mode, async () => {
    using db = new Database(':memory:');
    const w = timed(db);
    const { ticket, decision } = w.initial;
    expect(w.actions.decide(ticket, 'first', true)).toBe(true);
    if (mode === 'disconnect') w.connection.abort();
    if (mode === 'timeout') {
      w.advance(60000);
      w.alarms[0]!.fire();
    }
    if (mode === 'close') w.actions.close();
    expect(await decision).toBe(true);
    expect(w.alarms[0]!.cancelled).toBe(true);
    expect(await w.actions.run(ticket)).toBe(false);
    expect(w.actions.status(ticket)).toBe('revoked');
    expect(w.calls()).toBe(0);
  });
}

for (const mode of ['alarm failure', 'cleanup failure', 'consumed', 'revoked']) {
  test('approval removes the worker abort listener: ' + mode, async () => {
    using db = new Database(':memory:');
    const worker = new AbortController();
    const input = scope();
    const actions = new SyntheticActions(db, freshActionStorage(), () => 'paired', async () => true, () => 10, () => {
      if (mode === 'alarm failure') throw Error('unavailable');
      return () => { if (mode === 'cleanup failure') throw Error('unavailable'); };
    });
    const request = actions.request(() => input, worker.signal)!;
    if (mode !== 'alarm failure') expect(getEventListeners(worker.signal, 'abort')).toHaveLength(1);
    if (mode === 'consumed') {
      expect(actions.decide(request.ticket, 'first', true)).toBe(true);
      expect(await actions.run(request.ticket)).toBe(true);
    } else if (mode !== 'alarm failure') expect(actions.revoke(request.ticket)).toBe(true);
    expect(await request.decision).toBe(mode === 'consumed');
    expect(getEventListeners(worker.signal, 'abort')).toHaveLength(0);
    actions.close();
  });
}

test('a failed expiry write cannot block a new request after storage recovers', async () => {
  using db = new Database(':memory:');
  const w = timed(db);
  const { ticket } = w.initial;
  expect(w.actions.decide(ticket, 'first', true)).toBe(true);
  db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(ABORT,'busy'); END");
  w.advance(60000);
  w.alarms[0]!.fire();
  db.exec('DROP TRIGGER fail');
  const next = w.request()!;
  expect(next.ticket).not.toBe(ticket);
  expect(w.actions.status(ticket)).toBe('revoked');
  expect(await w.actions.run(ticket)).toBe(false);
  expect(w.actions.status(next.ticket)).toBe('pending');
  w.actions.close();
  expect(await next.decision).toBe(false);
});

test('creation needs an empty database and an independent unused slot', () => {
  using db = new Database(':memory:');
  using slots = new Database(':memory:');
  const witness = openWitness(slots, provisionWitness(slots));
  const other = openWitness(slots, provisionWitness(slots));
  const open = (file: Database, mode: 'create' | 'reopen', slot = witness) =>
    new SyntheticActions(file, { mode, witness: slot }, () => 'paired', async () => true);
  expect(() => open(db, 'reopen')).toThrow();
  expect(witness.current()).toBeNull();
  open(db, 'create');
  const head = witness.current();
  expect(head).toMatch(/^[a-f0-9]{64}$/);
  expect(() => open(db, 'reopen', other)).toThrow();
  expect(() => open(db, 'create', other)).toThrow();
  expect(other.current()).toBeNull();
  using empty = new Database(':memory:');
  expect(() => open(empty, 'create')).toThrow();
  expect(() => open(empty, 'reopen')).toThrow();
  empty.exec('CREATE TABLE synthetic_actions(ticket TEXT PRIMARY KEY)');
  expect(() => open(empty, 'create', other)).toThrow();
  expect(() => open(empty, 'reopen', other)).toThrow();
  expect(witness.current()).toBe(head);
  expect(other.current()).toBeNull();
  open(db, 'reopen');
  expect(witness.current()).not.toBe(head);
});

for (const mutation of [
  "UPDATE synthetic_actions SET digest=lower(hex(randomblob(32))) WHERE status='approved'",
  "UPDATE synthetic_actions SET authority='other' WHERE status='approved'",
  "UPDATE synthetic_actions SET status='revoked' WHERE status='approved'",
  "UPDATE synthetic_actions SET expires=expires+1 WHERE status='approved'",
  "UPDATE synthetic_actions SET ticket='other' WHERE status='approved'",
  "DELETE FROM synthetic_actions WHERE status='approved'",
  "UPDATE action_epoch SET id='replacement'",
  "CREATE TRIGGER extra AFTER UPDATE ON synthetic_actions BEGIN DELETE FROM synthetic_actions; END",
]) {
  test('verify every record before recovery or invocation: ' + mutation, async () => {
    using db = new Database(':memory:');
    const storage = freshActionStorage();
    let calls = 0;
    const open = (mode: 'create' | 'reopen') =>
      new SyntheticActions(db, { ...storage, mode }, () => 'paired', async () => { calls++; return true; });
    const actions = open('create');
    const signal = new AbortController().signal;
    const a = scope(), b = scope();
    const { ticket } = actions.request(() => a, signal)!;
    const waiting = actions.request(() => b, signal)!;
    expect(actions.decide(ticket, 'first', true)).toBe(true);
    const head = storage.witness.current();
    db.exec(mutation);
    expect(() => open('reopen')).toThrow();
    expect(db.query("SELECT status FROM synthetic_actions WHERE ticket=?").get(waiting.ticket)).toEqual({ status: 'pending' });
    await expect(actions.run(ticket)).rejects.toThrow();
    expect(await waiting.decision).toBe(false);
    expect(() => actions.uncertain()).toThrow();
    expect(storage.witness.current()).toBe(head);
    expect(calls).toBe(0);
  });
}

test('restoring a pre-invocation backup or deleting the action file cannot reset the slot', async () => {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-'));
  try {
    const file = join(home, 'actions.sqlite');
    using slots = new Database(join(home, 'slot.sqlite'));
    const witness = openWitness(slots, provisionWitness(slots));
    let calls = 0;
    const open = (db: Database, mode: 'create' | 'reopen') =>
      new SyntheticActions(db, { mode, witness }, () => 'paired', async () => { calls++; return true; });
    const input = scope();
    {
      using db = new Database(file);
      const actions = open(db, 'create');
      const { ticket } = actions.request(() => input, new AbortController().signal)!;
      expect(actions.decide(ticket, 'first', true)).toBe(true);
      db.run('VACUUM INTO ?', [join(home, 'backup.sqlite')]);
      expect(await actions.run(ticket)).toBe(true);
    }
    const head = witness.current();
    using backup = new Database(join(home, 'backup.sqlite'));
    expect(() => open(backup, 'reopen')).toThrow();
    rmSync(file);
    using replacement = new Database(file);
    expect(() => open(replacement, 'reopen')).toThrow();
    expect(() => open(replacement, 'create')).toThrow();
    expect(witness.current()).toBe(head);
    expect(calls).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a failed local commit after witness advancement fences redemption and wakes waiters', async () => {
  using db = new Database(':memory:');
  using slots = new Database(':memory:');
  const slot = openWitness(slots, provisionWitness(slots));
  let failCommit = false, calls = 0;
  const witness = {
    current: slot.current,
    compareAndSwap(previous: string | null, next: string) {
      const saved = slot.compareAndSwap(previous, next);
      if (failCommit) db.run('INSERT INTO child VALUES(1)');
      return saved;
    },
  };
  const open = (mode: 'create' | 'reopen') =>
    new SyntheticActions(db, { mode, witness }, () => 'paired', async () => { calls++; return true; });
  const actions = open('create');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);`);
  const signal = new AbortController().signal;
  const a = scope(), b = scope();
  const { ticket } = actions.request(() => a, signal)!;
  const waiting = actions.request(() => b, signal)!;
  expect(actions.decide(ticket, 'first', true)).toBe(true);
  const head = slot.current();
  failCommit = true;
  await expect(actions.run(ticket)).rejects.toThrow();
  expect(await waiting.decision).toBe(false);
  expect(db.inTransaction).toBe(false);
  expect(db.query('SELECT status FROM synthetic_actions WHERE ticket=?').get(ticket)).toEqual({ status: 'approved' });
  expect(slot.current()).not.toBe(head);
  failCommit = false;
  await expect(actions.run(ticket)).rejects.toThrow();
  expect(() => open('reopen')).toThrow();
  expect(calls).toBe(0);
});

for (const phase of ['decision', 'consumption', 'final probe', 'completion']) {
  test('action witness loss during ' + phase, async () => {
    using db = new Database(':memory:');
    using slots = new Database(':memory:');
    const id = provisionWitness(slots);
    const witness = openWitness(slots, id);
    const lose = () => slots.run('DELETE FROM witnesses WHERE id=?', [id]);
    let calls = 0;
    const actions = new SyntheticActions(db, { mode: 'create', witness }, () => {
      if (phase === 'final probe' && !db.inTransaction) lose();
      return 'paired';
    }, async () => {
      calls++;
      if (phase === 'completion') lose();
      return true;
    });
    const signal = new AbortController().signal;
    const a = scope(), b = scope();
    const request = actions.request(() => a, signal)!;
    const waiting = actions.request(() => b, signal)!;
    if (phase === 'decision') {
      lose();
      expect(() => actions.decide(request.ticket, 'first', true)).toThrow();
      expect(await request.decision).toBe(false);
    } else {
      expect(actions.decide(request.ticket, 'first', true)).toBe(true);
      if (phase === 'consumption') lose();
      if (phase === 'completion') expect(await actions.run(request.ticket)).toBe(false);
      else await expect(actions.run(request.ticket)).rejects.toThrow();
    }
    expect(await waiting.decision).toBe(false);
    expect(() => actions.uncertain()).toThrow();
    expect(calls).toBe(phase === 'completion' ? 1 : 0);
    if (phase === 'completion' || phase === 'final probe') {
      expect(db.query('SELECT status FROM synthetic_actions WHERE ticket=?').get(request.ticket)).toEqual({ status: 'unknown' });
    }
  });
}

for (const mode of ['timeout', 'abort']) {
  test('final witness read cannot extend action authority: ' + mode, async () => {
    using db = new Database(':memory:');
    const storage = freshActionStorage();
    const current = storage.witness.current;
    const worker = new AbortController();
    let final = false, now = 0, calls = 0;
    storage.witness.current = () => {
      if (final && mode === 'timeout') now = 60000;
      if (final && mode === 'abort') worker.abort();
      return current();
    };
    const actions = new SyntheticActions(db, storage, () => {
      if (!db.inTransaction) final = true;
      return 'paired';
    }, async () => { calls++; return true; }, () => now);
    const input = scope();
    const { ticket } = actions.request(() => input, worker.signal)!;
    expect(actions.decide(ticket, 'first', true)).toBe(true);
    expect(await actions.run(ticket)).toBe(false);
    expect(actions.uncertain()).toEqual([{ ticket, task: input.taskId }]);
    expect(calls).toBe(0);
  });
}

for (const first of ['reviewed', 'stop-followup'] as const) {
  test('only the first signed follow-up survives reopening and keeps the task blocked: ' + first, async () => {
    await sodiumReady();
    using db = new Database(':memory:');
    using slots = new Database(':memory:');
    const witness = openWitness(slots, provisionWitness(slots));
    const owner = generateSignKeyPair();
    const input = scope(), signal = new AbortController().signal;
    let calls = 0;
    const open = (mode: 'create' | 'reopen', reviewer?: string) =>
      new SyntheticActions(db, { mode, witness, reviewer }, () => 'paired', async () => {
        calls++;
        return false;
      }, () => 100);
    const original = open('create');
    const { ticket } = original.request(() => input, signal)!;
    expect(original.inspect(ticket)).toBeUndefined();
    original.decide(ticket, 'device', true);
    const running = original.run(ticket);
    expect(original.inspect(ticket)).toBeUndefined();
    expect(await running).toBe(false);
    const prior = original.inspect(ticket)!.revision;
    const sign = (version: string, choice: typeof first) =>
      signDetached(actionReviewMessage(ticket, version, choice), owner.secretKey);
    expect(original.review(ticket, prior, first, sign(prior, first))).toBe(false);
    const actions = open('reopen', owner.publicKey);
    const { revision } = actions.inspect(ticket)!;
    expect(revision).not.toBe(prior);
    expect(actions.review(ticket, prior, first, sign(prior, first))).toBe(false);
    const second = first === 'reviewed' ? 'stop-followup' : 'reviewed';
    const signature = sign(revision, first);
    expect(actions.review(ticket, revision, second, signature)).toBe(false);
    expect(actions.review('report:' + randomUUID(), revision, first, signature)).toBe(false);
    expect(actions.review(ticket, revision, first, signDetached(
      JSON.stringify(['trine-effect-review-v1', ticket, revision, first]), owner.secretKey))).toBe(false);
    expect(actions.review(ticket, revision, first, signDetached(
      actionReviewMessage(ticket, revision, first), generateSignKeyPair().secretKey))).toBe(false);
    expect(actions.review(ticket, revision, 'completed' as never, signature)).toBe(false);
    expect(actions.inspect(ticket)?.review).toBe('open');
    expect(await Promise.all(([first, second, first] as const).map(async choice =>
      actions.review(ticket, revision, choice, sign(revision, choice))))).toEqual([true, false, false]);
    const reopened = open('reopen', owner.publicKey);
    const view = reopened.inspect(ticket)!;
    expect(view).toEqual({ ticket, task: input.taskId, revision: view.revision,
      status: 'unknown', review: first, recorded: 100 });
    expect(reopened.review(ticket, view.revision, second, sign(view.revision, second))).toBe(false);
    expect(reopened.uncertain()).toEqual([{ ticket, task: input.taskId }]);
    expect(reopened.request(() => ({ ...input, attemptId: randomUUID(), change: '8'.repeat(64) }), signal)).toBeUndefined();
    expect(await reopened.run(ticket)).toBe(false);
    expect(calls).toBe(1);
    expect(() => actions.inspect(ticket)).toThrow();
    db.exec(first === 'reviewed' ? "UPDATE action_reviews SET action='stop-followup'" : 'DELETE FROM action_reviews');
    expect(() => reopened.inspect(ticket)).toThrow();
    expect(() => open('reopen')).toThrow();
  });
}

for (const version of [1, 2]) test('upgrade only a verified action ledger and reject downgrade from v3: v' + version, async () => {
  await sodiumReady();
  const signer = generateSignKeyPair();
  using db = new Database(':memory:');
  // Reproduce the exact original schema text and a frozen witness.
  const { witness } = freshActionStorage();
  const open = () => new SyntheticActions(db, { mode: 'reopen', witness, receiptKey: signer.publicKey }, () => undefined, async () => false);
  db.exec(`CREATE TABLE action_epoch (id TEXT PRIMARY KEY, writer TEXT NOT NULL);
          CREATE TABLE synthetic_actions (
            ticket TEXT PRIMARY KEY, task TEXT NOT NULL, operation TEXT NOT NULL,
            digest TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
            status TEXT NOT NULL, authority TEXT
          );
          CREATE UNIQUE INDEX consumed_action ON synthetic_actions(operation)
            WHERE status IN ('unknown','completed');
          INSERT INTO action_epoch VALUES('fixture','first');
          INSERT INTO synthetic_actions VALUES('action:fixture','task','op','binding',1,60001,'unknown','controller');`);
  if (version === 2) db.exec(`CREATE TABLE action_reviews (
          ticket TEXT PRIMARY KEY REFERENCES synthetic_actions(ticket), revision TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('reviewed','stop-followup')),
          recorded INTEGER NOT NULL, reviewer TEXT NOT NULL, signature TEXT NOT NULL
        );
        INSERT INTO action_reviews VALUES('action:fixture','rev','reviewed',3,'key','sig');`);
  const head = version === 2 ? '0dda600f2d7d617e56648d37ba6e6021a56d7b84d58cd7bbc11768dcc1aa5512'
    : '4417cf6e29266765ee6c385c8f215b74d3a15b3936fa833306cc3af5a6452279';
  witness.compareAndSwap(null, head);
  db.exec("UPDATE synthetic_actions SET status='completed'");
  expect(open).toThrow();
  expect(witness.current()).toBe(head);
  db.exec("UPDATE synthetic_actions SET status='unknown'");
  const upgraded = open();
  expect(upgraded.inspect('action:fixture')?.review).toBe(version === 2 ? 'reviewed' : 'open');
  expect(upgraded.recordReceipt('action:fixture', receipt(
    { ticket: 'action:fixture', binding: '1'.repeat(64) }, signer.secretKey))).toBe(false);
  expect(witness.current()).not.toBe(head);
  expect(open().status('action:fixture')).toBe('unknown');
  db.exec("DROP TABLE action_receipts; ALTER TABLE action_epoch DROP COLUMN receipt_key; UPDATE action_epoch SET writer='first'");
  if (version === 1) db.exec('DROP TABLE action_reviews');
  expect(open).toThrow();
});

test('a review cannot cross tickets or succeed without independent witness advancement', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  const { witness } = freshActionStorage();
  const { publicKey: reviewer, secretKey } = generateSignKeyPair();
  const open = (mode: 'create' | 'reopen') => new SyntheticActions(db, { mode, witness, reviewer },
    () => 'paired', async () => false);
  const actions = open('create');
  const signal = new AbortController().signal;
  const unresolved = async () => {
    const input = scope();
    const { ticket } = actions.request(() => input, signal)!;
    actions.decide(ticket, 'device', true);
    expect(await actions.run(ticket)).toBe(false);
    return actions.inspect(ticket)!;
  };
  const a = await unresolved(), b = await unresolved();
  const signature = signDetached(actionReviewMessage(a.ticket, a.revision, 'reviewed'), secretKey);
  expect(actions.review(b.ticket, b.revision, 'reviewed', signature)).toBe(false);
  const advance = witness.compareAndSwap;
  witness.compareAndSwap = () => false;
  expect(() => actions.review(a.ticket, a.revision, 'reviewed', signature)).toThrow();
  witness.compareAndSwap = advance;
  const recovered = open('reopen');
  expect(recovered.inspect(a.ticket)?.review).toBe('open');
  expect(recovered.inspect(b.ticket)?.review).toBe('open');
  expect(recovered.uncertain()).toHaveLength(2);
});

const resultDigest = '7'.repeat(64);
function receipt(challenge: ActionChallenge, key: string): ActionReceipt {
  return { result: resultDigest, signature: signDetached(actionReceiptMessage(challenge, resultDigest), key) };
}

for (const mode of ['valid', 'boolean', 'wrong ticket', 'wrong claim', 'review key', 'review message',
  'different result', 'expired', 'cancelled', 'unpaired', 'obsolete attempt', 'lost reply']) {
  test('signed synthetic completion: ' + mode, async () => {
    await sodiumReady();
    using db = new Database(':memory:');
    const signer = generateSignKeyPair(), reviewer = generateSignKeyPair();
    const storage = { ...freshActionStorage(), receiptKey: signer.publicKey, reviewer: reviewer.publicKey };
    let input = scope(), now = 100, calls = 0, device = 'paired';
    const worker = new AbortController();
    let proof!: ActionReceipt;
    const actions = new SyntheticActions(db, storage, () => device, async (_, challenge) => {
      calls++;
      proof = receipt(challenge!, signer.secretKey);
      switch (mode) {
        case 'boolean': return true;
        case 'wrong ticket': return receipt({ ...challenge!, ticket: 'action:' + randomUUID() }, signer.secretKey);
        case 'wrong claim': return receipt({ ...challenge!, binding: '1'.repeat(64) }, signer.secretKey);
        case 'review key': return receipt(challenge!, reviewer.secretKey);
        case 'review message': return { result: resultDigest, signature: signDetached(
          actionReviewMessage(challenge!.ticket, challenge!.binding, 'reviewed'), signer.secretKey) };
        case 'different result': return { ...proof, result: '5'.repeat(64) };
        case 'expired': now += 60000; break;
        case 'cancelled': worker.abort(); break;
        case 'unpaired': device = 'replaced'; break;
        case 'obsolete attempt': input = { ...input, attemptId: randomUUID() }; break;
        case 'lost reply': throw Error('missing');
      }
      return proof;
    }, () => now);
    const { ticket } = actions.request(() => input, worker.signal)!;
    expect(actions.decide(ticket, 'first', true)).toBe(true);
    expect(await actions.run(ticket)).toBe(mode === 'valid');
    const historical = ['expired', 'cancelled', 'unpaired', 'obsolete attempt'].includes(mode);
    expect(actions.receipt(ticket)).toEqual(mode === 'valid' || historical
      ? { result: resultDigest, historical } : undefined);
    expect(actions.status(ticket)).toBe(mode === 'valid' ? 'completed' : 'unknown');
    expect(await actions.run(ticket)).toBe(false);
    expect(calls).toBe(1);
    expect(actions.request(() => input, new AbortController().signal)).toBeUndefined();
    if (mode === 'valid' || historical) expect(actions.recordReceipt(ticket, proof)).toBe(false);
  });
}

test('late receipts preserve review, uncertainty and pinned signer across writer changes', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  const owner = generateSignKeyPair(), signer = generateSignKeyPair();
  const { witness } = freshActionStorage();
  const proofs = new Map<string, ActionReceipt>();
  const open = (mode: 'create' | 'reopen', receiptKey?: string, reviewer = owner.publicKey) =>
    new SyntheticActions(db, { mode, witness, reviewer, receiptKey }, () => 'paired', async (_, challenge) => {
      proofs.set(challenge!.ticket, receipt(challenge!, signer.secretKey));
      return false;
    });
  expect(() => open('create', owner.publicKey)).toThrow();
  expect(() => open('create', 'malformed')).toThrow();
  expect(witness.current()).toBeNull();
  const actions = open('create', signer.publicKey);
  const unresolved = async (input: ActionScope) => {
    const { ticket } = actions.request(() => input, new AbortController().signal)!;
    actions.decide(ticket, 'first', true);
    expect(await actions.run(ticket)).toBe(false);
    return ticket;
  };
  const input = scope(), a = await unresolved(input), b = await unresolved(scope());
  const { revision } = actions.inspect(a)!;
  expect(actions.review(a, revision, 'reviewed', signDetached(
    actionReviewMessage(a, revision, 'reviewed'), owner.secretKey))).toBe(true);
  expect(() => open('reopen')).toThrow();
  expect(() => open('reopen', generateSignKeyPair().publicKey)).toThrow();
  expect(() => open('reopen', signer.publicKey, signer.publicKey)).toThrow();
  const next = open('reopen', signer.publicKey);
  const proof = proofs.get(a)!;
  expect(next.recordReceipt(b, proof)).toBe(false);
  expect(next.recordReceipt(a, { ...proof, extra: true } as ActionReceipt)).toBe(false);
  expect(next.recordReceipt(a, proof)).toBe(true);
  expect(next.recordReceipt(a, proof)).toBe(false);
  const reopened = open('reopen', signer.publicKey);
  expect(reopened.receipt(a)).toEqual({ result: resultDigest, historical: true });
  expect(reopened.inspect(a)?.review).toBe('reviewed');
  expect(reopened.uncertain()).toHaveLength(2);
  expect(reopened.request(() => ({ ...input, change: '3'.repeat(64) }), new AbortController().signal)).toBeUndefined();
  db.exec("UPDATE action_receipts SET result='changed' WHERE result IS NOT NULL");
  expect(() => reopened.receipt(a)).toThrow();
  expect(() => open('reopen', signer.publicKey)).toThrow();
});

test('receipt and live completion commit together, late evidence invalidates an open review', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  const owner = generateSignKeyPair(), signer = generateSignKeyPair();
  const storage = { ...freshActionStorage(), receiptKey: signer.publicKey, reviewer: owner.publicKey };
  const input = scope();
  let proof!: ActionReceipt;
  const actions = new SyntheticActions(db, storage, () => 'paired', async (_, challenge) => {
    proof = receipt(challenge!, signer.secretKey);
    return proof;
  });
  const { ticket } = actions.request(() => input, new AbortController().signal)!;
  expect(actions.decide(ticket, 'device', true)).toBe(true);
  db.exec(`CREATE TEMP TRIGGER skip_completion BEFORE UPDATE ON synthetic_actions
    WHEN NEW.status='completed' BEGIN SELECT RAISE(IGNORE); END`);
  expect(await actions.run(ticket)).toBe(false);
  expect(actions.receipt(ticket)).toBeUndefined();
  const { revision } = actions.inspect(ticket)!;
  const signature = signDetached(actionReviewMessage(ticket, revision, 'reviewed'), owner.secretKey);
  expect(actions.recordReceipt(ticket, proof)).toBe(true);
  expect(actions.review(ticket, revision, 'reviewed', signature)).toBe(false);
  expect(actions.inspect(ticket)?.revision).not.toBe(revision);
  expect(actions.status(ticket)).toBe('unknown');
  expect(actions.receipt(ticket)).toEqual({ result: resultDigest, historical: true });
});
