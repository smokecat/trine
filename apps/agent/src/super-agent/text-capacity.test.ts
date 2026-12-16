import { expect, test } from 'bun:test';
import { TextCapacity } from './text-capacity.ts';

test('account limits reserve both workers atomically and leave planner capacity', async () => {
  const pool = new TextCapacity();
  const signal = new AbortController().signal;
  const active = () => true;
  await pool.reserve('first', ['gemini'], false, signal, active);
  await pool.reserve('second', ['gemini'], false, signal, active);
  let admitted = false;
  const pending = pool.reserve('pair', ['claude', 'gemini'], false, signal, active).then(() => admitted = true);
  await pool.reserve('third', ['claude'], false, signal, active);
  await pool.reserve('foreground', ['gemini'], true, signal, active);
  await Bun.sleep(70);
  expect(admitted).toBe(false);
  pool.release('first');
  await pending;
  expect(admitted).toBe(true);
  const stopped = new AbortController();
  const overflow = pool.reserve('fourth', ['codex'], false, stopped.signal, active);
  stopped.abort();
  await expect(overflow).rejects.toThrow();
});

test('a waiting turn cannot create a fifth active group across accounts', async () => {
  const pool = new TextCapacity();
  const signal = new AbortController().signal;
  const active = () => true;
  await pool.reserve('one', ['gemini'], false, signal, active);
  await pool.reserve('two', ['claude'], false, signal, active);
  await pool.reserve('three', ['codex'], false, signal, active);
  await pool.reserve('four', ['codex'], true, signal, active);
  let admitted = false;
  const pending = pool.reserve('five', ['gemini'], true, signal, active).then(() => admitted = true);
  await Bun.sleep(70);
  expect(admitted).toBe(false);
  pool.release('four');
  await pending;
  expect(admitted).toBe(true);
});
