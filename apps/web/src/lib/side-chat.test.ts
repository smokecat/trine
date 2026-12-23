import { expect, test } from 'bun:test';
import {
  SIDE_CONTEXT_LIMIT, SIDE_HISTORY_ITEMS, SideQuestionSchema, type SideQuestion, type SideRequest,
} from '@trine/core/protocol';
import type { TimelineEntry } from './reducer.ts';
import { recentText, SideChannel } from './side-chat.ts';
import { FakeClock } from './test-utils.ts';

test('only delivered text is quoted, without tool output, attachments, commands or drafts', () => {
  const user = { kind: 'user', id: 'u', local: true, text: 'sent', ts: 1, seq: 1 } as const;
  const reply = { kind: 'assistant', id: 'a', text: 'reply', thinking: false, done: true, ts: 2, seq: 2 } as const;
  const entries: TimelineEntry[] = [
    { ...user, status: 'confirmed', attachments: [] },
    { kind: 'tool', id: 't', toolName: 'Read', argSummary: 'skip', seq: 2, ts: 2 },
    { ...reply, command: 'usage' }, reply, { ...reply, done: false },
    { ...user, status: 'parked' }, { ...user, status: 'cancelled' }, { ...user, status: 'queued' },
  ];
  const snapshot = recentText(entries);
  entries.push({ ...user, text: 'later' });
  expect(snapshot).toEqual([{ role: 'user', text: 'sent' }, { role: 'assistant', text: 'reply' }]);
});

test('context caps preserve the most recent text and UTF-16 boundaries', () => {
  const line = { role: 'user', text: 'x' } as const;
  expect(recentText(Array(SIDE_HISTORY_ITEMS + 1).fill(line))).toHaveLength(SIDE_HISTORY_ITEMS);
  const text = '🙂' + 'x'.repeat(SIDE_CONTEXT_LIMIT - 2);
  const context = recentText([{ ...line, text }, line]);
  expect(context[0]?.text).toBe(text.slice(2));
  expect(context[1]).toEqual(line);
  expect(SideQuestionSchema.safeParse({ ...question, context: [{ ...line, text }, line] }).success).toBe(false);
});

const question: SideQuestion = { sessionId: 'main', engine: 'claude', context: [], conversation: [], text: 'side' };

function start() {
  const clock = new FakeClock();
  const id = crypto.randomUUID();
  const sent: SideRequest[] = [];
  const channel = new SideChannel(clock, () => id, (_, body) => { sent.push(body); return true; });
  const abort = new AbortController();
  const chunks: string[] = [];
  const result = channel.ask('machine', question, abort.signal, chunk => chunks.push(chunk)).catch((e: Error) => e.message);
  const ready = { type: 'side.ready', id, token: crypto.randomUUID() } as const;
  return { clock, id, sent, channel, abort, chunks, result, ready };
}

test('a single hello sends at most one question, with progress bound to machine, id and order', async () => {
  const { id, clock, channel, ready, sent, chunks, result } = start();
  channel.receive('other', ready);
  channel.receive('machine', { ...ready, id: crypto.randomUUID() });
  expect(sent).toEqual([{ type: 'side.hello', id }]);
  channel.receive('machine', ready);
  channel.receive('machine', ready);
  await clock.advance(10_001);
  expect(sent.map(r => r.type)).toEqual(['side.hello', 'side.ask', 'side.keep']);
  for (const seq of [1, 1, 3, 2]) channel.receive('machine', { type: 'side.delta', id, seq, text: String(seq) });
  channel.receive('machine', { type: 'side.done', id, text: 'final' });
  channel.receive('machine', { type: 'side.delta', id, seq: 3, text: 'late' });
  expect(chunks).toEqual(['1', '2']);
  expect(await result).toBe('final');
  expect(clock.pending).toBe(0);
});

test('cancel during handshake, disconnect and timeout never release a queued question', async () => {
  for (const reason of ['cancel', 'disconnect', 'timeout']) {
    const { clock, abort, channel, ready, sent, result } = start();
    if (reason === 'cancel') abort.abort();
    if (reason === 'disconnect') channel.close();
    if (reason === 'timeout') await clock.advance(13_000);
    channel.receive('machine', ready);
    expect(await result).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(clock.pending).toBe(0);
  }
});
