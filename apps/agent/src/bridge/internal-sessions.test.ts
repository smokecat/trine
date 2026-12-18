import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InternalSessionsStore } from './internal-sessions.ts';

/** The table layout written by the removed Super Agent controller ledger. */
function legacyLedger(path: string): Database {
  const db = new Database(path);
  db.exec(`CREATE TABLE native_sessions (
    engine TEXT NOT NULL, id TEXT NOT NULL, topic TEXT NOT NULL, project TEXT NOT NULL,
    PRIMARY KEY(engine,id))`);
  return db;
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'trine-internal-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const index = (dir: string) => join(dir, 'super-native', 'internal-sessions.jsonl');

test('Index · records are durable, private and survive a reopen', () => {
  const dir = home();
  const store = InternalSessionsStore.open(dir);
  expect(store.has('thread-a')).toBeFalse();
  store.add('codex', 'thread-a');
  store.add('claude', 'thread-b');
  store.add('codex', 'thread-a');
  expect(readFileSync(index(dir), 'utf8')).toBe(
    '{"engine":"codex","id":"thread-a"}\n{"engine":"claude","id":"thread-b"}\n');
  expect(statSync(index(dir)).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, 'super-native')).mode & 0o777).toBe(0o700);
  const reopened = InternalSessionsStore.open(dir);
  expect(reopened.has('thread-a') && reopened.has('thread-b')).toBeTrue();
  expect(reopened.has('thread-c')).toBeFalse();
  expect(() => store.add('other', 'thread-d')).toThrow();
});

test('Index · a torn final record is ignored and the next record starts a new line', () => {
  const dir = home();
  InternalSessionsStore.open(dir).add('gemini', 'thread-a');
  appendFileSync(index(dir), '{"engine":"codex","id":"thr');
  const store = InternalSessionsStore.open(dir);
  expect(store.has('thread-a')).toBeTrue();
  expect(store.size).toBe(1);
  store.add('codex', 'thread-b');
  const reopened = InternalSessionsStore.open(dir);
  expect(reopened.has('thread-a') && reopened.has('thread-b')).toBeTrue();
  expect(reopened.size).toBe(2);
});

test('Index · every epoch ledger is merged, including one written before the index existed', () => {
  const dir = home();
  mkdirSync(join(dir, 'super-native'), { mode: 0o700 });
  for (const [name, id] of [['a'.repeat(64), 'thread-old'], ['b'.repeat(64), 'thread-new']] as const) {
    const db = legacyLedger(join(dir, 'super-native', name + '.sqlite'));
    db.run('INSERT INTO native_sessions VALUES(?,?,?,?)', ['codex', id, 'topic', '']);
    db.close();
  }
  // A foreign or damaged file never blocks startup.
  writeFileSync(join(dir, 'super-native', 'c'.repeat(64) + '.sqlite'), 'not a database');
  const lines: string[] = [];
  const store = InternalSessionsStore.open(dir, line => lines.push(line));
  expect(store.has('thread-old') && store.has('thread-new')).toBeTrue();
  expect(lines).toHaveLength(1);
  expect(readFileSync(index(dir), 'utf8')).toContain('"thread-old"');
  // The index alone keeps hiding them once the ledgers are gone.
  rmSync(join(dir, 'super-native', 'a'.repeat(64) + '.sqlite'));
  expect(InternalSessionsStore.open(dir).has('thread-old')).toBeTrue();
});

test('Index · an unusable index still hides ledger threads and refuses new ones', () => {
  const dir = home();
  InternalSessionsStore.open(dir).add('codex', 'thread-a');
  const db = legacyLedger(join(dir, 'super-native', 'd'.repeat(64) + '.sqlite'));
  db.run('INSERT INTO native_sessions VALUES(?,?,?,?)', ['gemini', 'thread-ledger', 'topic', '']);
  db.close();
  chmodSync(index(dir), 0o644);
  const lines: string[] = [];
  const exposed = InternalSessionsStore.open(dir, line => lines.push(line));
  expect(lines).toHaveLength(1);
  expect(exposed.has('thread-ledger')).toBeTrue();
  expect(() => exposed.add('codex', 'thread-b')).toThrow();
  expect(readFileSync(index(dir), 'utf8')).not.toContain('thread-ledger');
  chmodSync(index(dir), 0o600);
  const store = InternalSessionsStore.open(dir);
  expect(store.has('thread-a')).toBeTrue();
  chmodSync(index(dir), 0o400);
  if (process.getuid?.() !== 0) expect(() => store.add('codex', 'thread-c')).toThrow();
  expect(store.has('thread-c')).toBeFalse();
});

test('Index · a read-only index hides every ledger thread, not only the ones before the failed write', () => {
  if (process.getuid?.() === 0) return;
  const dir = home();
  InternalSessionsStore.open(dir).add('codex', 'thread-a');
  const db = legacyLedger(join(dir, 'super-native', 'e'.repeat(64) + '.sqlite'));
  for (const id of ['thread-one', 'thread-two', 'thread-three'])
    db.run('INSERT INTO native_sessions VALUES(?,?,?,?)', ['claude', id, 'topic-' + id, '']);
  db.close();
  chmodSync(index(dir), 0o400);
  const lines: string[] = [];
  const store = InternalSessionsStore.open(dir, line => lines.push(line));
  for (const id of ['thread-a', 'thread-one', 'thread-two', 'thread-three']) expect(store.has(id)).toBeTrue();
  expect(lines).toEqual([expect.stringContaining('仅在内存中')]);
  expect(readFileSync(index(dir), 'utf8')).not.toContain('thread-one');
  // Once the file is writable again the next start saves them.
  chmodSync(index(dir), 0o600);
  InternalSessionsStore.open(dir);
  expect(readFileSync(index(dir), 'utf8')).toContain('"thread-three"');
});
