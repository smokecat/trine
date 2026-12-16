import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Briefing } from './briefing.ts';

function setup() {
  const db = new Database(':memory:');
  let now = Date.parse('2026-12-14T00:00Z');
  let missing = false, calls = 0;
  const adapters = {
    async calendar() { if (missing) throw Error(); return { version: 'a', text: 'send files' }; },
    async todos() { return { version: 'b', text: 'check tests' }; },
    async summarize() { calls++; return 'summary'; },
  };
  const open = () => new Briefing(db, () => now, adapters, () => true);
  const rule = open();
  rule.configure(0, true);
  return { rule, open, db, calls: () => calls, advance(hours: number) { now += hours * 3600000; },
    missing(value: boolean) { missing = value; } };
}

test('missed weekdays coalesce, concurrent claims deduplicate, unchanged inputs stay silent and pause persists', async () => {
  const f = setup();
  f.advance(26);
  await Promise.all([f.rule.tick(), f.rule.tick()]);
  const history = f.rule.view().history;
  expect(history).toHaveLength(1);
  expect(history[0]?.at).toBe(Date.parse('2026-12-15T01:00Z'));
  expect(f.calls()).toBe(1);
  f.advance(24);
  await f.open().tick();
  expect(f.rule.view().history[0]?.status).toBe('silent');
  expect(f.calls()).toBe(1);
  expect(f.rule.configure(1, false)).toBe(true);
  f.advance(24);
  await f.open().tick();
  expect(f.rule.view().history).toHaveLength(2);
  f.db.close();
});

test('missing data remains visible until retry, trusted events cannot provide instructions', async () => {
  const f = setup();
  f.missing(true);
  f.advance(2);
  await f.rule.tick();
  expect(f.rule.view().history[0]).toMatchObject({ status: 'partial', todos: 'check tests', calendar: null });
  f.advance(1);
  f.missing(false);
  await f.open().tick();
  expect(f.rule.view().history[0]?.status).toBe('ready');
  expect(f.rule.signal('calendar', 'event1', Date.parse('2026-12-14T03:00Z'))).toBeTruthy();
  await f.rule.tick();
  expect(f.rule.signal('calendar', 'event1', Date.parse('2026-12-14T03:00Z'))).toBe(f.rule.view().history[0]?.id);
  expect(f.calls()).toBe(1);
  f.db.close();
});

test('burst events coalesce and an expired claim cannot overwrite its successor', async () => {
  const f = setup();
  const first = f.rule.signal('todos', 'a', Date.parse('2026-12-14T00:00Z'));
  expect(f.rule.signal('todos', 'b', Date.parse('2026-12-14T00:00Z'))).toBe(first);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const stale = new Briefing(f.db, () => Date.parse('2026-12-14T00:00Z'), {
    async todos() { await blocked; return { version: 'old', text: 'old' }; },
    async calendar() { return { version: 'old', text: 'old' }; },
    async summarize() { throw Error(); },
  }, () => true);
  const pending = stale.tick();
  f.advance(0.1);
  await f.open().tick();
  release();
  await pending;
  expect(f.rule.view().history).toHaveLength(1);
  expect(f.rule.view().history[0]).toMatchObject({ id: first, status: 'ready', summary: 'summary' });
  f.db.close();
});

test('pausing revokes pending retries even across restart and resubscription', async () => {
  const f = setup();
  f.missing(true);
  f.advance(2);
  await f.rule.tick();
  expect(f.rule.view().history[0]?.retry).toBeTruthy();
  expect(f.rule.configure(1, false)).toBe(true);
  f.missing(false);
  f.advance(1);
  await f.open().tick();
  expect(f.calls()).toBe(0);
  expect(f.rule.configure(2, true)).toBe(true);
  await f.open().tick();
  expect(f.calls()).toBe(0);
  expect(f.rule.view().history[0]).toMatchObject({ status: 'cancelled', retry: null });
  f.db.close();
});

test('pausing during a read fences its completion and prevents synthesis', async () => {
  const f = setup();
  f.advance(2);
  const pending = f.rule.tick();
  expect(f.rule.view().history[0]?.status).toBe('reading');
  expect(f.open().configure(1, false)).toBe(true);
  await pending;
  expect(f.calls()).toBe(0);
  expect(f.rule.view().history[0]?.status).toBe('cancelled');
  f.db.close();
});

test('announce changes and exhausted retries only after commit, with no repeated silent notices', async () => {
  const f = setup();
  const reports: string[] = [];
  f.rule.onReport = status => {
    expect(f.db.inTransaction).toBe(false);
    expect(f.rule.view().history[0]?.status).toBe(status);
    reports.push(status);
  };
  f.advance(2);
  await f.rule.tick();
  f.advance(24);
  await f.rule.tick();
  expect(reports).toEqual(['ready']);
  f.missing(true);
  f.advance(24);
  await f.rule.tick();
  f.advance(1);
  await f.rule.tick();
  expect(reports).toEqual(['ready']);
  f.advance(1);
  await f.rule.tick();
  expect(reports).toEqual(['ready', 'partial']);
  expect(f.rule.view().history[0]?.retry).toBeNull();
  f.missing(false);
  const restarted = f.open();
  restarted.onReport = status => reports.push(status);
  f.advance(24);
  await restarted.tick();
  f.advance(24);
  await restarted.tick();
  expect(reports).toEqual(['ready', 'partial', 'ready']);
  expect(f.calls()).toBe(2);
  f.db.close();
});

test('short retries reuse only successful reads of this period, even across restart', async () => {
  const db = new Database(':memory:');
  let now = Date.parse('2026-12-14T00:00Z'), reads = 0, attempts = 0;
  const open = () => new Briefing(db, () => now, {
    async calendar() { reads++; return {version:'a',text:'calendar'}; },
    async todos() { if (!attempts++) throw Error(); return {version:'b',text:'todos'}; },
    async summarize() { return 'complete'; },
  }, () => true);
  open().configure(0,true);
  now += 3600000;
  await open().tick();
  now += 60000;
  await open().tick();
  expect(open().view().history[0]?.status).toBe('ready');
  expect(reads).toBe(1);
  now += 86400000;
  await open().tick();
  expect(open().view().history[0]?.status).toBe('silent');
  expect(reads).toBe(2);
  db.close();
});
