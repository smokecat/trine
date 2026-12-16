import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SuperCommandSchema, type WatchPlan } from '@trine/core';
import { Watches } from './watches.ts';

const day = 86400000;
const start = Date.parse('2026-12-14T00:00Z');
const goal = { mode: 'goal', minute: 540, rounds: 10, until: start + 10 * day } as const;
const daily = { mode: 'daily', minute: 540, always: false } as const;
const checklist = { kind: 'checklist', space: 'sample', name: 'list' } as const;
function setup() {
  const db = new Database(':memory:');
  let now = start,
    grant = 'first',
    reads = 0;
  const data = { version: 1, text: '- [ ] first\n- [ ] second' };
  const open = () =>
    new Watches(
      db,
      () => now,
      () => {
        reads++;
        return data;
      },
      () => grant,
    );
  const runner = open();
  const conversationId = randomUUID();
  const view = () => runner.view()[0]!;
  const target = () => ({ conversationId, revision: view()?.revision ?? 0, expectedRevision: 1 });
  function prepare(trigger: WatchPlan['trigger'], source: WatchPlan['source'] = checklist) {
    expect(
      runner.change('device', { ...target(), type: 'watch.prepare', plan: { trigger, source, goal: 'check' } }),
    ).toBe(true);
    return { ...target(), type: 'watch.approve' as const, pin: view().draft!.pin };
  }
  return {
    runner,
    view,
    data,
    prepare,
    target,
    db,
    open,
    reads: () => reads,
    advance(ms: number) {
      now += ms;
    },
    revoke() {
      grant = 'replacement';
    },
    start(trigger: WatchPlan['trigger'], source?: WatchPlan['source']) {
      expect(runner.change('device', prepare(trigger, source))).toBe(true);
    },
  };
}

test('daily catch-up coalesces, preserves version and distinguishes required delivery from silence', () => {
  const f = setup();
  f.start(daily);
  f.runner.tick();
  expect(f.view().rounds).toBe(0);
  f.advance(3 * day + 3600000);
  f.open().tick();
  f.runner.tick();
  expect(f.view().rounds).toBe(1);
  f.advance(day);
  f.runner.tick();
  expect(f.view().history[0]).toMatchObject({ silent: true, version: 1 });
  f.advance(day * 1.6);
  f.runner.tick();
  expect(f.view().rounds).toBe(2);
  f.start({ ...daily, always: true });
  f.advance(day * 0.4);
  f.runner.tick();
  f.advance(day);
  f.runner.tick();
  expect(f.view().history[0]).toMatchObject({ silent: false, version: 2 });
  expect(f.view().previous?.trigger).toEqual(daily);
  f.db.close();
});

test('checklist events merge across restart, filter results, and require a fresh trial after scope changes', () => {
  const f = setup();
  f.start({ mode: 'change', condition: 'complete' });
  f.runner.tick();
  expect(f.view().history[0]?.silent).toBe(true);
  f.data.version++;
  f.open().tick();
  expect(f.view().rounds).toBe(1);
  f.data.text = '- [x] first\n- [X] second';
  f.runner.tick();
  expect(f.view().history[0]).toMatchObject({ silent: false, cause: 'event' });
  const approval = f.prepare(goal);
  expect(f.runner.change('device', { ...approval, pin: '0'.repeat(64) })).toBe(false);
  f.data.text = '- [x] first';
  expect(f.runner.change('device', approval)).toBe(false);
  f.runner.tick();
  expect(f.view().status).toBe('paused');
  expect(f.view().version).toBe(1);
  f.db.close();
});

test('continuous goal sleeps, merges a daily and event wake, accepts evidence once, never reopens', () => {
  const f = setup();
  f.start(goal);
  f.runner.tick();
  f.runner.tick();
  expect(f.view().rounds).toBe(1);
  f.advance(3600000);
  f.data.text = '- [x] first\n- [ ] second';
  f.open().tick();
  expect(f.view().rounds).toBe(2);
  f.data.text = '- [x] first\n- [x] second';
  f.runner.tick();
  expect(f.view()).toMatchObject({ status: 'completed', rounds: 3 });
  const reads = f.reads();
  f.advance(day);
  f.open().tick();
  expect(f.reads()).toBe(reads);
  f.db.close();
});

test('budget, deadline, stalls, explicit stop and revocation fence further work', () => {
  for (const reason of ['轮次用尽', '跟进期限已到', '连续三轮无进展', '手动操作', '授权已变化，请重新确认']) {
    const f = setup();
    f.start({ ...goal, rounds: reason === '轮次用尽' ? 1 : 10 });
    f.runner.tick();
    if (reason === '跟进期限已到') f.advance(10 * day);
    if (reason === '手动操作')
      expect(f.runner.change('device', { ...f.target(), type: 'watch.control', operation: 'stop' })).toBe(true);
    if (reason.startsWith('授权')) f.revoke();
    const reads = f.reads();
    for (let i = 0; i < 4; i++) {
      f.advance(day);
      f.open().tick();
    }
    expect(f.view().reason).toBe(reason);
    if (reason !== '连续三轮无进展') expect(f.reads()).toBe(reads);
    f.db.close();
  }
});

test('failed reads back off and cannot masquerade as unchanged evidence', () => {
  const f = setup();
  f.start(goal);
  f.runner.tick();
  f.data.version = 0;
  f.runner.tick();
  const reads = f.reads();
  f.runner.tick();
  expect(f.reads()).toBe(reads);
  f.advance(60000);
  f.data.version = 2;
  f.open().tick();
  expect(f.view().history[0]).toMatchObject({ cause: 'retry', silent: false });
  f.data.version = 0;
  for (let i = 0; i < 3; i++) {
    f.advance(120000);
    f.runner.tick();
  }
  expect(f.view().status).toBe('paused');
  f.db.close();
});

test('task group binds links, stops for unknown effects and forbids extra program operations', () => {
  const f = setup();
  const id = randomUUID();
  f.db.exec('CREATE TABLE tasks(id,status,reason,attemptId); CREATE TABLE links(conversationId,taskId)');
  f.db.run("INSERT INTO tasks VALUES(?,'running',NULL,NULL)", [id]);
  const source = { kind: 'tasks' as const, ids: [id] };
  expect(() => f.prepare(goal, source)).toThrow();
  f.db.run('INSERT INTO links VALUES(?,?)', [f.target().conversationId, id]);
  f.start(goal, source);
  f.runner.tick();
  f.db.run("UPDATE tasks SET status='waiting',reason='read_unknown'");
  f.runner.tick();
  expect(f.view().reason).toBe('任务需人工核对');
  expect(
    SuperCommandSchema.safeParse({
      commandId: randomUUID(),
      expiresAt: start,
      action: {
        ...f.target(),
        type: 'watch.prepare',
        plan: { goal: 'check', trigger: goal, source: { ...source, write: true } },
      },
    }).success,
  ).toBe(false);
  f.db.close();
});

test('completed workflow steps count as progress, a partial answer needs human review', () => {
  const f = setup();
  const id = randomUUID();
  const steps: { role: string; status: string }[] = [];
  const runner = new Watches(
    f.db,
    () => start,
    () => ({}),
    () => 'first',
    () => steps,
  );
  f.db.exec('CREATE TABLE tasks(id,status,reason,attemptId); CREATE TABLE links(conversationId,taskId)');
  f.db.run("INSERT INTO tasks VALUES(?,'running',NULL,'attempt')", [id]);
  f.db.run('INSERT INTO links VALUES(?,?)', [f.target().conversationId, id]);
  f.start(goal, { kind: 'tasks', ids: [id] });
  runner.tick();
  for (const role of ['planner', 'branchA', 'branchB']) {
    steps.push({ role, status: 'returned' });
    runner.tick();
  }
  expect(f.view()).toMatchObject({ rounds: 4, status: 'sleeping' });
  f.db.run("UPDATE tasks SET status='waiting',reason='answered'");
  runner.tick();
  expect(f.view().status).toBe('paused');
  f.db.close();
});

test('recreating the same rule invalidates approval requests from its former lifetime', () => {
  const f = setup();
  const stale = f.prepare(goal);
  expect(f.runner.change('device', { ...f.target(), type: 'watch.control', operation: 'remove' })).toBe(true);
  const fresh = f.prepare(goal);
  expect(f.runner.change('device', stale)).toBe(false);
  expect(f.runner.change('device', fresh)).toBe(true);
  f.db.close();
});
