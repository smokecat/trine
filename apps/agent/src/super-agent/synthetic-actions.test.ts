import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { getEventListeners } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyntheticActions, type ActionScope } from './synthetic-actions.ts';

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
  const open = () => new SyntheticActions(db, device => paired.get(device), async input => {
    calls.push(input);
    return true;
  }, () => now);
  const actions = open();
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
  expect(await actions.run(ticket)).toBe(false);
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
    if (mode === 'restart') expect(await w.open().run(ticket)).toBe(false);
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
  db.exec("CREATE TRIGGER skip BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(IGNORE); END");
  await expect(actions.run(ticket)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test('process exit during invocation leaves durable uncertainty across attempts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-'));
  try {
    const input = scope();
    const path = join(home, 'actions.sqlite');
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { Database } from 'bun:sqlite';
      import { SyntheticActions } from './synthetic-actions.ts';
      const { input, path } = await Bun.stdin.json();
      const actions = new SyntheticActions(new Database(path), () => 'paired', async () => process.exit(73));
      const { ticket } = actions.request(() => input, new AbortController().signal);
      actions.decide(ticket, 'first', true);
      await actions.run(ticket);
    `], { cwd: import.meta.dir, stdin: Buffer.from(JSON.stringify({ input, path })),
      env: { PATH: process.env.PATH, HOME: home }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(73);
    using db = new Database(path);
    const { ticket } = db.query<{ ticket: string }, []>('SELECT ticket FROM synthetic_actions').get()!;
    let calls = 0;
    const actions = new SyntheticActions(db, () => 'paired', async () => { calls++; return true; });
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
    const actions = new SyntheticActions(db, () => 'paired', async () => {
      calls++;
      if (failure === 'lost reply') throw Error('private');
      return failure !== 'negative reply';
    });
    const { ticket } = actions.request(() => input, signal)!;
    expect(actions.decide(ticket, 'first', true)).toBe(true);
    if (failure === 'lost completion') {
      db.exec(`CREATE TRIGGER skip BEFORE UPDATE ON synthetic_actions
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
  const actions = new SyntheticActions(db, () => 'paired', async () => {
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
      db.exec("CREATE TRIGGER fail BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(ABORT,'busy'); END");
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
    const actions = new SyntheticActions(db, () => 'paired', async () => true, () => 10, () => {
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
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON synthetic_actions BEGIN SELECT RAISE(ABORT,'busy'); END");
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
