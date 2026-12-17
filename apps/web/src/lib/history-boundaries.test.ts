import { expect, test } from 'bun:test';
import { paginateHistory, subagentHistoryPage } from '@trine/agent/src/bridge/history.ts';
import { replayToHistory } from '@trine/agent/src/engine/gemini/history.ts';
import { AgentToClientEventSchema, type AgentToClientEvent, type HistoryItem } from '@trine/core';
import { groupTimelineEntries } from '../components/chat/tool-groups.ts';
import { MemoryDocStore } from './adapters.ts';
import { addLocalUserEntry, applyEvent, emptyTimeline, mergeHistory, mergeSubagentHistory, mergeToolDetail, type Timeline } from './reducer.ts';
import { loadTimeline, saveTimeline } from './storage.ts';
import { findTool } from './tool-tree.ts';

const tool = (id: string, ts = 1) =>
  ({ kind: 'tool', id, ts, toolName: 'Agent', argSummary: 'task', status: 'ok' }) as const;
function event(tl: Timeline, body: Record<string, unknown>) {
  return applyEvent(tl, { ...body, sessionId: 's', ts: 1000, seq: tl.lastAppliedSeq + 1, dir: 'a2c' } as AgentToClientEvent);
}
async function reload(tl: Timeline) {
  const docs = new MemoryDocStore();
  await saveTimeline(docs, 'm/s', tl);
  return (await loadTimeline(docs, 'm/s'))!;
}

for (const clock of ['equal', 'backward', 'mixed', 'ahead']) {
  test('live frame before initial page, reload and resume: ' + clock, async () => {
    const rows = replayToHistory('synthetic', Array.from({ length: 620 }, (_, i) => ({
      sessionUpdate: i % 2 ? 'agent_message_chunk' : 'user_message_chunk',
      content: { type: 'text', text: String(i) },
    })), 1000).map((row, i) => ({
      ...row, ts: clock === 'equal' ? 1000 : clock === 'ahead' ? 1100 + i : 1700 - (clock === 'mixed' ? i % 17 : i),
    }));
    let tl = event(emptyTimeline(), { type: 'run.state', state: 'idle' });
    tl = event(tl, { type: 'assistant.done', messageId: 'tail', text: 'live' });
    const live = tl.entries.map(e => e.id);
    for (let n = 0; n < 12 && tl.history?.hasMore !== false; n++) {
      const before = tl.history?.cursor;
      const page = paginateHistory(rows, { before, limit: n ? 100 : 60 });
      tl = mergeHistory(tl, page, { before });
      if (n === 0 || n === 5) tl = await reload(tl);
    }
    expect(tl.history?.hasMore).toBeFalse();
    expect(tl.entries).toHaveLength(622);
    expect(tl.entries.map(e => e.id)).toEqual([...rows.map(e => e.id), ...live]);
    expect(tl.lastAppliedSeq).toBe(2);
  });
}

test('same clock, user UUID and answer ID match even across a page boundary', () => {
  let tl = event(emptyTimeline(), { type: 'user.message', messageId: 'user', uuid: 'synthetic', text: 'hello' });
  tl = event(tl, { type: 'assistant.done', messageId: 'answer', text: 'world' });
  const rows: HistoryItem[] = [
    { kind: 'user', id: 'earlier', text: 'hello', ts: 1000 },
    { kind: 'assistant', id: 'other', text: 'earlier answer', ts: 1000 },
    { kind: 'user', id: 'synthetic', text: 'hello', ts: 1000 },
    { kind: 'assistant', id: 'answer', text: 'world', ts: 1000 },
  ];
  expect(mergeHistory(tl, { items: rows, hasMore: false }).entries.map(e => e.id))
    .toEqual(['earlier', 'other', 'user', 'answer']);
  let split = mergeHistory(tl, paginateHistory(rows, { limit: 1 }));
  split = mergeHistory(split, paginateHistory(rows, { before: split.history?.cursor, limit: 3 }));
  expect(split.entries.map(e => e.id)).toEqual(['earlier', 'other', 'user', 'answer']);
});

test('an anchored turn cannot hide an independent later turn with identical text', () => {
  let live = emptyTimeline();
  for (const suffix of ['1', '2']) {
    live = event(live, { type: 'user.message', messageId: 'u' + suffix, text: 'again' });
    live = event(live, { type: 'assistant.done', messageId: 'a' + suffix, text: 'ok' });
  }
  const page: HistoryItem[] = [
    { kind: 'user', id: 'other1', ts: 1, text: 'again' },
    { kind: 'assistant', id: 'a1', ts: 2, text: 'ok' },
    { kind: 'user', id: 'other2', ts: 3, text: 'again' },
    { kind: 'assistant', id: 'other3', ts: 4, text: 'ok' },
  ];
  const tl = mergeHistory(live, { items: page, hasMore: false });
  expect(tl.entries.map(e => e.id)).toEqual(['other1', 'u1', 'a1', 'other2', 'other3', 'u2', 'a2']);
});

test('singleton byte pages at the live timestamp survive, repeated text alone is not identity', () => {
  const tl = event(emptyTimeline(), { type: 'assistant.done', messageId: 'tail', text: 'world' });
  const row = { kind: 'user' as const, id: 'old', text: 'hello', ts: 1000 };
  expect(mergeHistory(tl, { items: [row], hasMore: true, nextBefore: row.id }).entries.map(e => e.id))
    .toEqual(['old', 'tail']);
  const live = event(event(emptyTimeline(), { type: 'user.message', messageId: 'new', text: 'hello' }),
    { type: 'assistant.done', messageId: 'tail', text: 'world' });
  const repeated = mergeHistory(live, { items: [row, { kind: 'assistant', id: 'prior', text: 'world', ts: 1000 }], hasMore: false });
  expect(repeated.entries.map(e => e.id)).toEqual(['old', 'prior', 'new', 'tail']);
  const later = mergeHistory(live, { items: [{ ...row, ts: 1005 },
    { kind: 'assistant', id: 'other', text: 'world', ts: 1010 }], hasMore: false });
  expect(later.entries.map(e => e.id)).toEqual(['old', 'other', 'new', 'tail']);
});

for (const status of ['ok', undefined] as const) {
  test('failed history corrects cached ' + status + ' and resists late detail', async () => {
    const x = { ...tool('x'), toolName: 'Bash' };
    let tl = mergeHistory(emptyTimeline(), { items: [{ ...x, status, detailsOmitted: true }, tool('y')], hasMore: false });
    const failure = { ...x, status: 'error' as const, resultSummary: 'failed', durationMs: 9, argDetail: 'args' };
    tl = mergeHistory(await reload(tl), { items: [failure, tool('y')], hasMore: false });
    tl = mergeToolDetail(tl, 'x', { outputPreview: 'launch' });
    expect(tl.entries[0]).toMatchObject(failure);
    expect(tl.entries[0]).not.toHaveProperty('outputPreview');
    expect(groupTimelineEntries(tl.entries).map(b => b.kind)).toEqual(['entry', 'entry']);
  });
}

test('failed background history without output clears launch preview', () => {
  const old = { ...tool('a'), outputPreview: 'launch', subagent: { background: true, state: 'unknown' as const } };
  const tl = mergeHistory(emptyTimeline(), { items: [old], hasMore: false });
  const failed = { ...tool('a'), status: 'error' as const, subagent: { state: 'failed' as const } };
  expect(mergeHistory(tl, { items: [failed], hasMore: false }).entries[0]).not.toHaveProperty('outputPreview');
});

const parents = () => mergeHistory(emptyTimeline(), { items: [tool('p'), tool('sibling')], hasMore: false });
test('explicit history failure supersedes cached completed background cards at either depth', () => {
  const old = { ...tool('a'), outputPreview: 'launch', subagent: { background: true, state: 'completed' as const } };
  const failed = { ...tool('a'), status: 'error' as const, subagent: { state: 'failed' as const } };
  const root = mergeHistory(emptyTimeline(), { items: [old], hasMore: false });
  const nested = mergeSubagentHistory(parents(), 'p', [old]);
  for (const tl of [mergeHistory(root, { items: [failed], hasMore: false }), mergeSubagentHistory(nested, 'p', [failed])]) {
    const card = findTool(tl.entries, 'a')!;
    expect(card).toMatchObject({ status: 'error', subagent: { background: true, state: 'failed' } });
    expect(card).not.toHaveProperty('outputPreview');
  }
});

test('late child transcript cannot refill launch after a grandchild failed without output', async () => {
  let tl = mergeSubagentHistory(parents(), 'p', [tool('c')]);
  tl = event(tl, { type: 'tool.start', toolUseId: 'g', parentToolUseId: 'c', toolName: 'Agent', argSummary: 'go' });
  tl = event(tl, { type: 'tool.end', toolUseId: 'g', parentToolUseId: 'c', status: 'error', durationMs: 9, resultSummary: 'failed' });
  tl = mergeSubagentHistory(await reload(tl), 'c', [{ ...tool('g'), outputPreview: 'launch', argDetail: 'args',
    subagent: { background: true, state: 'completed' } }]);
  expect(findTool(tl.entries, 'g')).toMatchObject({ status: 'error', resultSummary: 'failed', argDetail: 'args' });
  expect(findTool(tl.entries, 'g')).not.toHaveProperty('outputPreview');
  expect(findTool(tl.entries, 'g')?.subagent?.state).not.toBe('completed');
  expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
});

for (const count of [201, 620]) {
  test('oldest failed child remains visible through limits: ' + count, async () => {
    const rows = Array.from({ length: count }, (_, i) => i ? tool('c' + i, i + 1) :
      { ...tool('c0'), status: 'error' as const, outputPreview: 'failure' });
    const page = subagentHistoryPage(rows);
    const tl = await reload(mergeSubagentHistory(parents(), 'p', page.items, page));
    const p = findTool(tl.entries, 'p')!;
    expect(p.children).toHaveLength(200);
    expect(p.children?.[0]).toMatchObject({ id: 'c0', status: 'error', outputPreview: 'failure' });
    expect(p.children?.at(-1)?.id).toBe('c' + (count - 1));
    expect(p.childCount).toBe(count);
    expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
  });
}

test('failure overflow is explicit at both row and byte limits', async () => {
  const failures = Array.from({ length: 620 }, (_, i) => ({ ...tool('f' + i), status: 'error' as const }));
  for (const page of [subagentHistoryPage(failures), subagentHistoryPage(failures, 300)]) {
    expect(page.truncated).toBeTrue();
    expect(page.omittedFailures).toBe(620 - page.items.length);
    const decoded = AgentToClientEventSchema.parse({
      type: 'subagent.history.response', sessionId: 's', reqId: 'r1', toolUseId: 'p',
      dir: 'a2c', seq: 1, ts: 1, ...page,
    });
    expect(decoded).toMatchObject({ totalTools: 620, omittedFailures: page.omittedFailures });
    const tl = await reload(mergeSubagentHistory(parents(), 'p', page.items, page));
    expect(findTool(tl.entries, 'p')).toMatchObject({ childCount: 620, childrenTruncated: true, hiddenFailure: true });
    expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
  }
  const local = mergeSubagentHistory(parents(), 'p', failures.slice(0, 201));
  expect(findTool(local.entries, 'p')?.hiddenFailure).toBeTrue();
  const legacy = await reload(mergeSubagentHistory(parents(), 'p', [tool('ok')], { truncated: true }));
  expect(groupTimelineEntries(legacy.entries)).toHaveLength(2);
  expect(findTool(legacy.entries, 'p')?.hiddenFailure).toBeUndefined();
});

test('known successful truncation still folds and preserves the count', () => {
  const page = subagentHistoryPage(Array.from({ length: 501 }, (_, i) => tool(String(i))));
  const tl = mergeSubagentHistory(parents(), 'p', page.items, page);
  expect(findTool(tl.entries, 'p')?.childCount).toBe(501);
  expect(groupTimelineEntries(tl.entries)).toHaveLength(1);
});

const transcript = (count: number) => Array.from({ length: count }, (_, i) =>
  ({ kind: 'assistant', id: 'h' + i, text: String(i), ts: 2000 + i }) as const);

for (const modern of [false, true]) {
  const label = modern ? 'UUID' : 'legacy';
  function scenario(count: number) {
    let tl = emptyTimeline();
    if (modern) tl = event(tl, { type: 'run.state', state: 'running' });
    tl = event(tl, { type: 'user.message', messageId: modern ? 'relay-u1' : 'live-u',
      ...(modern && { uuid: 'u1' }), text: 'hello' });
    if (!modern) tl = event(tl, { type: 'run.state', state: 'running' });
    tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'live answer' });
    const rows: HistoryItem[] = [
      ...transcript(count).map((row, i) => ({ ...row, ts: modern ? 1000 : 3000 - i })),
      { kind: 'user', id: modern ? 'u1' : 'dup-u', ts: 1000, text: 'hello' },
      { kind: 'assistant', id: 'a1', ts: 1000, text: 'history answer' },
    ];
    const tail = modern ? ['run.state:1', 'relay-u1', 'a1'] : ['dup-u', 'live-u', 'run.state:2', 'a1'];
    return { tl, rows, tail };
  }

  for (const limit of [60, 2, 1]) {
    test('unmatched live head: ' + label + ' first page ' + limit, async () => {
      const { tl, rows, tail } = scenario(100);
      let current = tl;
      for (let end = rows.length; end > 0;) {
        const before = current.history?.cursor;
        const page = paginateHistory(rows, { before, limit: before ? 100 : limit });
        end -= page.items.length;
        current = mergeHistory(current, page, { before });
        const expected = [...rows.slice(end, 100).map(r => r.id), ...(end > 100 && !modern ? tail.slice(1) : tail)];
        expect(current.entries.map(e => e.id)).toEqual(expected);
        expect(current.entries.slice(-3)).toEqual(tl.entries);
        expect(mergeHistory(current, page, { before })).toBe(current);
        current = await reload(current);
        expect(current.entries.map(e => e.id)).toEqual(expected);
        expect(current.history?.hasMore).toBe(end > 0);
      }
    });
  }

  test('unmatched live head: ' + label + ' 505 rows trim only oldest history and restore', async () => {
    const { tl, rows, tail } = scenario(modern ? 502 : 501);
    let current = tl;
    for (let i = 0; i < 8 && current.history?.hasMore !== false; i++)
      current = mergeHistory(current, paginateHistory(rows, { before: current.history?.cursor, limit: i ? 100 : 60 }));
    const expected = [...rows.slice(0, -2).map(r => r.id), ...tail];
    expect(current.entries).toHaveLength(505);
    expect(current.entries.map(e => e.id)).toEqual(expected);
    const cached = await reload(await reload(current));
    expect(cached.entries.slice(-3)).toEqual(tl.entries);
    expect(cached.entries.map(e => e.id)).toEqual(expected.slice(5));
    expect(cached.history).toEqual({ hasMore: true, cursor: 'h5' });
    const restored = mergeHistory(cached, paginateHistory(rows, { before: cached.history?.cursor, limit: 100 }));
    expect(restored.entries.map(e => e.id)).toEqual(expected);
    expect(restored.history).toEqual({ hasMore: false });
    expect(restored.lastAppliedSeq).toBe(3);
  });
}

function liveTail(count: number) {
  let tl = emptyTimeline();
  for (let i = 0; i < count; i++)
    tl = event(tl, { type: 'assistant.done', messageId: 'l' + i, text: String(560 + i) });
  return tl;
}

test('unmatched live head stops at verified live prefix and leaves interleaved frames in place', async () => {
  let tl = event(emptyTimeline(), { type: 'assistant.done', messageId: 'prior', text: 'old' });
  tl = mergeHistory(tl, { items: [{ kind: 'assistant', id: 'prior', text: 'old', ts: 1 }], hasMore: false });
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = addLocalUserEntry(tl, { clientMsgId: 'local', text: 'ask', ts: 1 });
  tl = event(tl, { type: 'user.message', clientMsgId: 'local', messageId: 'relay', uuid: 'u1', text: 'ask' });
  tl = event(tl, { type: 'run.state', state: 'idle' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'answer' });
  tl = addLocalUserEntry(tl, { clientMsgId: 'pending', text: 'ask', ts: 1 });
  const rows: HistoryItem[] = [
    { kind: 'assistant', id: 'older', ts: 10, text: 'history' },
    { kind: 'user', id: 'u1', ts: 9, text: 'ask' },
    tool('between', 5),
    { kind: 'assistant', id: 'a1', ts: 2, text: 'answer' },
    { kind: 'assistant', id: 'after', ts: 1, text: 'after' },
  ];
  const merged = mergeHistory(await reload(tl), { items: rows, hasMore: false }, { before: undefined });
  expect(merged.entries.map(e => e.id)).toEqual([
    'prior', 'older', 'run.state:2', 'local', 'run.state:4', 'between', 'a1', 'after', 'pending',
  ]);
  expect(merged.entries[3]).toMatchObject({ uuid: 'u1', status: 'confirmed' });
  expect(merged.entries.at(-1)).toMatchObject({ local: true, status: 'sending' });
});

for (const clock of ['up', 'equal', 'down']) {
  test('verified window includes records after the live UUID pair: ' + clock, async () => {
    const rows: HistoryItem[] = ['h0', 'h1', 'u1', 'a1', 'after1', 'after2'].map((id, i) => ({
      id, kind: id === 'u1' ? 'user' : 'assistant', text: id, ts: clock === 'up' ? i : clock === 'equal' ? 3 : 10 - i,
    }));
    let tl = event(emptyTimeline(), { type: 'user.message', messageId: 'relay', uuid: 'u1', text: 'u1' });
    tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'live answer' });
    const expected = ['h0', 'h1', 'relay', 'a1', 'after1', 'after2'];
    for (const limit of [4, 2, 1]) {
      let pageTl = tl;
      for (let end = 6; end > 0; end -= limit) {
        const before = pageTl.history?.cursor;
        const page = paginateHistory(rows, { before, limit });
        pageTl = mergeHistory(pageTl, page, { before });
        expect(mergeHistory(pageTl, page, { before })).toBe(pageTl);
        if (end - limit <= 2) expect(pageTl.entries.map(e => e.id)).toEqual(expected.slice(Math.max(0, end - limit)));
        pageTl = await reload(pageTl);
      }
      expect(pageTl.history).toEqual({ hasMore: false });
      expect(pageTl.entries.map(e => e.id)).toEqual(expected);
      expect(pageTl.entries[3]).toMatchObject({ seq: 2, text: 'live answer' });
    }
  });
}

for (const alias of [false, true]) {
  test('verified window trim keeps a live boundary and repairs all 86 missing rows: ' + alias, async () => {
    const prefix = transcript(480);
    const gap = transcript(41).map((row, i) => ({ ...row, id: 'gap' + i }));
    const live: HistoryItem[] = transcript(65).map((row, i) => ({
      ...row, id: 'live' + i, kind: alias && i === 5 ? 'user' : 'assistant',
    }));
    const rows = [...prefix, ...gap, ...live];
    let old = mergeHistory(emptyTimeline(), { items: prefix.slice(0, 435), hasMore: false });
    for (const row of live) old = event(old, row.kind === 'user'
      ? { type: 'user.message', messageId: 'relay', uuid: row.id, text: row.text }
      : { type: 'assistant.done', messageId: row.id, text: row.id });
    const docs = new MemoryDocStore();
    await docs.set('timeline:m/s', { v: 1, entries: old.entries, lastAppliedSeq: 65, history: old.history });
    let tl = mergeHistory((await loadTimeline(docs, 'm/s'))!, paginateHistory(rows, { limit: 60 }));
    tl = event(tl, { type: 'assistant.done', messageId: 'tail', text: 'new' });
    tl = await reload(await reload(tl));
    expect(tl.history).toEqual({ hasMore: true, cursor: 'live5' });
    for (let i = 0; i < 10 && tl.history?.hasMore; i++) {
      tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history.cursor, limit: 100 }));
      if (i === 0) tl = await reload(tl);
    }
    expect(tl.history).toEqual({ hasMore: false });
    expect(tl.entries.map(e => e.id)).toEqual([...rows.map(r => alias && r.id === 'live5' ? 'relay' : r.id), 'tail']);
  });
}

test('history first, live UUID echo later: refresh keeps exactly one live user in verified order', async () => {
  const rows: HistoryItem[] = [{ kind: 'user', id: 'uuid', text: 'ask', ts: 2 },
    { kind: 'assistant', id: 'a', text: 'reply', ts: 1 }];
  let tl = mergeHistory(emptyTimeline(), { items: rows, hasMore: false });
  tl = event(tl, { type: 'user.message', messageId: 'relay', uuid: 'uuid', text: 'ask' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a', text: 'live' });
  expect(tl.entries.map(e => e.id)).toEqual(['relay', 'a']);
  const old = mergeHistory(emptyTimeline(), { items: rows, hasMore: false });
  const duplicate = { ...tl, entries: [old.entries[0]!, tl.entries[1]!, tl.entries[0]!] };
  const merged = mergeHistory(await reload(duplicate), { items: rows, hasMore: false });
  expect(merged.entries.map(e => e.id)).toEqual(['relay', 'a']);
  expect(merged.entries[0]).toMatchObject({ seq: 1, uuid: 'uuid' });
  expect(merged.entries[1]).toMatchObject({ text: 'live' });
});

test('legacy by-ID cache without a verified window cannot certify a broken cursor', async () => {
  const docs = new MemoryDocStore();
  await docs.set('timeline:m/s', { v: 1, entries: liveTail(3).entries, lastAppliedSeq: 3,
    historyById: true, historyOrder: 'transcript', history: { hasMore: false } });
  expect((await loadTimeline(docs, 'm/s'))?.history).toBeUndefined();
});

test('confirmed local echo replaces its UUID row and preserves the local key across reload', async () => {
  const rows: HistoryItem[] = [{ kind: 'user', id: 'uuid', text: 'ask', ts: 2 },
    { kind: 'assistant', id: 'reply', text: 'answer', ts: 1 }];
  let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'local', text: 'ask', ts: 1 });
  tl = mergeHistory(tl, { items: rows, hasMore: false });
  tl = event(tl, { type: 'user.message', clientMsgId: 'local', messageId: 'relay', uuid: 'uuid', text: 'ask' });
  tl = mergeHistory(await reload(tl), { items: rows, hasMore: false });
  expect(tl.entries.map(e => e.id)).toEqual(['local', 'reply']);
  expect(tl.entries[0]).toMatchObject({ local: true, status: 'confirmed', uuid: 'uuid', messageId: 'relay' });
});

test('trimmed cursor restarts at the surviving verified suffix, including live rows', async () => {
  const rows = transcript(560);
  let tl = event(emptyTimeline(), { type: 'assistant.done', messageId: 'h60', text: 'live answer' });
  tl = mergeHistory(tl, paginateHistory(rows, { limit: 500 }));
  tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history?.cursor, limit: 20 }));
  expect(tl.history?.cursor).toBe('h40');
  tl = await reload(await reload(tl));
  expect(tl.history?.cursor).toBe('h60');
  tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history?.cursor, limit: 100 }));
  expect(tl.entries.map(e => e.id)).toEqual(rows.map(e => e.id));
  expect(tl.entries[60]).toMatchObject({ seq: 1, text: 'live answer' });
});

test('missing local anchor restarts without splicing an unrelated page or declaring completion', () => {
  const retained = mergeHistory(emptyTimeline(), { items: transcript(3), hasMore: false });
  const tl = mergeHistory({ ...retained, history: { hasMore: true, cursor: 'missing' } },
    { items: [tool('unplaced')], hasMore: false });
  expect(tl.entries).toBe(retained.entries);
  expect(tl.history).toEqual({ hasMore: true });
  const repaired = mergeHistory(tl, { items: [tool('unplaced'), ...transcript(3)], hasMore: false });
  expect(repaired.entries.map(e => e.id)).toEqual(['unplaced', 'h0', 'h1', 'h2']);
});

test('unknown background overflow signals truncation at either cap without inventing failures', async () => {
  const rows = Array.from({ length: 501 }, (_, i) => ({
    ...tool('bg' + i), subagent: { background: true, state: 'unknown' as const },
  }));
  const page = subagentHistoryPage(rows);
  const decoded = AgentToClientEventSchema.parse({ ...page, type: 'subagent.history.response',
    sessionId: 's', toolUseId: 'p', reqId: 'r1', seq: 1, ts: 1000, dir: 'a2c' });
  expect(decoded).toMatchObject({ omittedUnknown: 1, omittedFailures: 0, omittedRunning: 0 });
  for (const tl of [mergeSubagentHistory(parents(), 'p', rows.slice(0, 201)),
    mergeSubagentHistory(parents(), 'p', page.items.slice(0, 1), page)]) {
    const cached = await reload(tl);
    const parent = findTool(cached.entries, 'p')!;
    expect(parent.childrenTruncated).toBeTrue();
    expect(parent.hiddenFailure).toBeUndefined();
    expect(groupTimelineEntries(cached.entries)).toHaveLength(2);
  }
});

for (const mode of ['normal', 'equal', 'backward', 'single'] as const) {
  test('legacy repair keeps transcript order after every page: ' + mode, async () => {
    const rows = transcript(220).map((row, i) => ({
      ...row, id: i < 155 ? row.id : 'live' + (i - 155),
      ts: mode === 'equal' ? 1000 : mode === 'backward' ? 3000 - i : row.ts,
    }));
    const cached = mode === 'backward' ? 70 : 60;
    let old = mergeHistory(emptyTimeline(), { items: rows.slice(0, cached), hasMore: false });
    for (const row of rows.slice(155))
      old = event(old, { type: 'assistant.done', messageId: row.id, text: 'live ' + row.text });
    const docs = new MemoryDocStore();
    const pending = { kind: 'user', id: 'queued', local: true, status: 'queued', text: 'waiting', seq: 0, ts: 1 };
    const queued = mode === 'equal';
    await docs.set('timeline:m/s', { v: 1, ...old, historyOrder: 'transcript',
      entries: queued ? [pending, ...old.entries] : old.entries });
    let tl = (await loadTimeline(docs, 'm/s'))!;
    expect(tl.history).toBeUndefined();
    const tail = [...(queued ? ['queued'] : []), ...rows.slice(155).map(r => r.id)];
    const cursors = mode === 'single' ? ['live64', 'h119', 'h19', undefined] : ['live5', 'h60', undefined];
    for (const [n, cursor] of cursors.entries()) {
      const before = tl.history?.cursor;
      const page = paginateHistory(rows, { before, limit: n ? 100 : 60,
        maxBytes: !n && mode === 'single' ? 1 : 512000 });
      tl = mergeHistory(tl, page, { before });
      expect(tl.history?.cursor).toBe(cursor);
      expect(tl.history?.hasMore).toBe(cursor !== undefined);
      const start = rows.length - (mode === 'single' ? 1 : 60) - n * 100;
      const expected = [...rows.slice(0, 155).filter((_, i) => i < cached || i >= start).map(r => r.id), ...tail];
      expect(tl.entries.map(e => e.id)).toEqual(expected);
      expect(mergeHistory(tl, page, { before })).toBe(tl);
      expect(tl.entries.at(-1)).toMatchObject({ id: 'live64', seq: 65, text: 'live 219' });
      tl = await reload(tl);
      expect(tl.entries.map(e => e.id)).toEqual(expected);
    }
  });
}

test('a deduplicated user cursor resolves through UUID after reload', async () => {
  const rows: HistoryItem[] = [...transcript(6),
    { kind: 'user', id: 'transcript-user', text: 'again', ts: 1 },
    { kind: 'assistant', id: 'answer', text: 'ok', ts: 1 }];
  let tl = mergeHistory(emptyTimeline(), { items: rows.slice(0, 2), hasMore: false });
  tl = event(tl, { type: 'user.message', messageId: 'relay-user', uuid: 'transcript-user', text: 'again' });
  tl = event(tl, { type: 'assistant.done', messageId: 'answer', text: 'ok' });
  tl = await reload(mergeHistory(tl, paginateHistory(rows, { limit: 2 })));
  expect(tl.history?.cursor).toBe('transcript-user');
  expect(tl.entries.map(e => e.id)).toEqual(['h0', 'h1', 'relay-user', 'answer']);
  tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history?.cursor, limit: 4 }));
  expect(tl.entries.map(e => e.id)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'relay-user', 'answer']);
  expect(tl.history).toEqual({ hasMore: true, cursor: 'h2' });
});

for (const count of [60, 65, 1]) {
  test('no shared IDs: every page survives a longer live tail ' + count, async () => {
    const rows = transcript(620);
    let tl = liveTail(count);
    const tail = tl.entries.map(e => e.id);
    let start = rows.length;
    for (let n = 0; n < 12 && start; n++) {
      const before = tl.history?.cursor;
      const page = paginateHistory(rows, { before, limit: n ? 100 : 60, maxBytes: count === 1 && !n ? 1 : 512000 });
      start -= page.items.length;
      tl = mergeHistory(tl, page, { before });
      expect(tl.entries.map(e => e.id)).toEqual([...rows.slice(start).map(e => e.id), ...tail]);
      expect(mergeHistory(tl, page, { before })).toBe(tl);
      expect(tl.history?.hasMore).toBe(start > 0);
      if (!n) tl = await reload(tl);
    }
    expect(start).toBe(0);
    tl = await reload(tl);
    for (let n = 0; tl.history?.hasMore && n < 10; n++)
      tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history.cursor, limit: 100 }));
    expect(tl.entries.map(e => e.id)).toEqual([...rows.map(e => e.id), ...tail]);
  });
}

test('rescued pending stays after the history prefix across refresh, trim and resume', async () => {
  const rows = transcript(620);
  const pending = { kind: 'user', id: 'queued', local: true, status: 'queued', text: 'pending', seq: 0, ts: 1 } as const;
  const all = mergeHistory(emptyTimeline(), { items: rows, hasMore: false });
  let tl = await reload({ ...all, entries: [pending, ...all.entries] });
  expect(tl.history).toEqual({ hasMore: true, cursor: 'h120' });
  tl = mergeHistory(tl, paginateHistory(rows, { limit: 60 }), { before: undefined });
  for (let n = 0; tl.history?.hasMore && n < 10; n++)
    tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history.cursor, limit: 100 }));
  expect(tl.entries.map(e => e.id)).toEqual([...rows.map(e => e.id), 'queued']);
  expect(tl.history).toEqual({ hasMore: false });
});

test('trimming live transcript rows invalidates a previously complete history', async () => {
  const cached = await reload({ ...liveTail(501), history: { hasMore: false } });
  expect(cached.history).toEqual({ hasMore: true });
});

test('unverified live tail cannot borrow a cursor from a partial verified suffix', async () => {
  const live = liveTail(500);
  const rows = live.entries.map(e => ({ kind: 'assistant' as const, id: e.id, text: e.id, ts: 1 }));
  const verified = mergeHistory(live, { items: rows, hasMore: false });
  const changed = event(verified, { type: 'assistant.done', messageId: 'new', text: 'later' });
  const cached = await reload(changed);
  expect(cached.history).toEqual({ hasMore: true });
  expect(cached.entries.at(-1)?.id).toBe('new');
});

test('501 live rows resume past fully overlapping pages after each reload', async () => {
  const original = liveTail(501);
  const rows = original.entries.map(e => ({ kind: 'assistant' as const, id: e.id, text: e.id, ts: 1 }));
  let tl = await reload({ ...original, history: { hasMore: false } });
  for (let i = 0; i < 6; i++) {
    const before = tl.history?.cursor;
    const page = paginateHistory(rows, { before, limit: 100 });
    tl = mergeHistory(tl, page, { before });
    expect(tl.entries.map(e => e.id)).toEqual(rows.slice(i === 5 ? 0 : 1).map(e => e.id));
    if (i < 5) {
      tl = await reload(tl);
      expect(tl.history).toEqual({ hasMore: true, cursor: 'l' + (401 - i * 100) });
    }
  }
  expect(tl.history).toEqual({ hasMore: false });
  const cached = await reload(await reload(tl));
  expect(cached.history).toEqual({ hasMore: true, cursor: 'l1' });
  const next = paginateHistory(rows, { before: cached.history?.cursor, limit: 100 });
  expect(next.items.map(row => row.id)).toEqual(['l0']);
  expect(mergeHistory(cached, next).entries.map(e => e.id)).toEqual(rows.map(row => row.id));
});

for (const count of [201, 501]) {
  test('unresolved background launch survives before confirmed successes ' + count, () => {
    const rows: HistoryItem[] = Array.from({ length: count }, (_, i) => tool('t' + i, i + 1));
    rows[0] = { ...tool('unresolved'), subagent: { background: true, state: 'unknown' } };
    rows[1] = { ...tool('launch'), subagent: { background: true } };
    const page = subagentHistoryPage(rows);
    const tl = mergeSubagentHistory(parents(), 'p', page.items, page);
    expect(findTool(tl.entries, 'unresolved')?.subagent?.state).toBe('unknown');
    expect(findTool(tl.entries, 'launch')?.subagent?.background).toBeTrue();
    expect(findTool(tl.entries, 'p')?.childCount).toBe(count);
  });
}

test('older cutoff caches can retry even if the first page left no history rows', async () => {
  const docs = new MemoryDocStore();
  await docs.set('timeline:m/s', { v: 1, ...liveTail(60), historyOrder: 'transcript', history: { hasMore: false } });
  const cached = (await loadTimeline(docs, 'm/s'))!;
  expect(cached.history).toBeUndefined();
  expect(cached.entries).toHaveLength(60);
});

test('delayed launch never clears running or implicitly completes a background task', () => {
  const running = { ...tool('g'), subagent: { background: true, state: 'running' as const } };
  const start = mergeSubagentHistory(parents(), 'p', [running]);
  const merged = mergeSubagentHistory(start, 'p', [{ ...tool('g'), subagent: { background: true, state: 'unknown' } }]);
  expect(findTool(merged.entries, 'g')?.subagent?.state).toBe('running');
  expect(groupTimelineEntries(merged.entries)).toHaveLength(2);
});

test('Web overflow marks hidden active descendants even without Agent truncation', () => {
  const active = Array.from({ length: 201 }, (_, i) => ({ ...tool(String(i)), subagent: { state: 'running' as const } }));
  const tl = mergeSubagentHistory(parents(), 'p', active);
  expect(findTool(tl.entries, 'p')?.childrenTruncated).toBeTrue();
});

test('unknown launches never displace failures or active children at either cap', () => {
  const rows: HistoryItem[] = Array.from({ length: 501 }, (_, i) =>
    ({ ...tool('t' + i), subagent: { background: true, state: 'unknown' as const } }));
  rows[0] = { ...tool('failed'), status: 'error' };
  rows[1] = { ...tool('active'), subagent: { state: 'running' } };
  const page = subagentHistoryPage(rows);
  expect(page).toMatchObject({ omittedFailures: 0, omittedRunning: 0 });
  const tl = mergeSubagentHistory(parents(), 'p', page.items, page);
  expect(findTool(tl.entries, 'failed')?.status).toBe('error');
  expect(findTool(tl.entries, 'active')?.subagent?.state).toBe('running');
  expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
});

for (const state of ['failed', 'running', 'completed'] as const) {
  test('nested launch reconciles with later history ' + state, async () => {
    let tl = mergeSubagentHistory(parents(), 'p', [tool('c')]);
    tl = event(tl, { type: 'tool.start', toolUseId: 'g', parentToolUseId: 'c', toolName: 'Agent', argSummary: 'go' });
    tl = event(tl, { type: 'tool.end', toolUseId: 'g', parentToolUseId: 'c', status: 'ok',
      durationMs: 5, resultSummary: 'launch', outputPreview: 'launch', subagent: { background: true, state: 'unknown' } });
    tl = mergeSubagentHistory(await reload(tl), 'c', [{ ...tool('g'), subagent: { state },
      status: state === 'failed' ? 'error' : 'ok', resultSummary: state, durationMs: 40 }]);
    const child = findTool(tl.entries, 'g')!;
    expect(child.subagent).toMatchObject({ background: true, state });
    if (state !== 'running') {
      expect(child.resultSummary).toBe(state);
      expect(child.outputPreview).toBeUndefined();
    }
    expect(groupTimelineEntries(tl.entries)).toHaveLength(state === 'completed' ? 1 : 2);
  });
}

test('history supplies the missing tool.end and enables on-demand detail', () => {
  const tl = event(emptyTimeline(), { type: 'tool.start', toolUseId: 'g', toolName: 'Bash', argSummary: 'go' });
  const done = { ...tool('g'), toolName: 'Bash', detailsOmitted: true, resultSummary: 'done' };
  const merged = mergeHistory(tl, { items: [done], hasMore: false });
  expect(merged.entries[0]).toMatchObject({ status: 'ok', detailsOmitted: true, resultSummary: 'done' });
  expect(mergeToolDetail(merged, 'g', { outputPreview: 'report' }).entries[0]).toHaveProperty('outputPreview', 'report');
});

test('tool.end and later ok history settle a foreground Agent, not a background launch', () => {
  for (const background of [false, true]) {
    let tl = event(emptyTimeline(), { type: 'tool.start', toolUseId: 'g', toolName: 'Agent', argSummary: 'go',
      subagent: { background, state: 'running' } });
    tl = event(tl, { type: 'tool.end', toolUseId: 'g', status: 'ok', durationMs: 4, resultSummary: 'live' });
    tl = mergeHistory(tl, { items: [tool('g'), tool('sibling')], hasMore: false });
    expect(findTool(tl.entries, 'g')?.subagent?.state).toBe(background ? 'running' : 'completed');
    expect(groupTimelineEntries(tl.entries)).toHaveLength(background ? 2 : 1);
  }
});

test('legacy pending prefix cannot split a cached transcript during pagination', async () => {
  const docs = new MemoryDocStore();
  const rows = transcript(20);
  const cached = mergeHistory(emptyTimeline(), paginateHistory(rows, { limit: 10 }));
  const pending = { kind: 'user', id: 'queued', local: true, status: 'queued', text: 'pending', seq: 0, ts: 1 };
  await docs.set('timeline:m/s', { v: 1, ...cached, historyOrder: 'transcript', entries: [pending, ...cached.entries] });
  let tl = (await loadTimeline(docs, 'm/s'))!;
  for (let i = 0; i < 5 && tl.history?.hasMore !== false; i++)
    tl = mergeHistory(tl, paginateHistory(rows, { limit: 6, before: tl.history?.cursor }));
  expect(tl.entries.map(e => e.id)).toEqual([...rows.map(e => e.id), 'queued']);
});

for (const count of [201, 501]) {
  test('active children survive retention ' + count, () => {
    const rows: HistoryItem[] = Array.from({ length: count }, (_, i) => tool('t' + i, i + 1));
    rows[0] = { ...tool('active'), subagent: { background: true, state: 'running' } };
    rows[1] = { ...tool('pending'), subagent: { state: 'pending' } };
    rows[2] = { ...tool('started'), status: undefined };
    const page = subagentHistoryPage(rows);
    const tl = mergeSubagentHistory(parents(), 'p', page.items, page);
    for (const id of ['active', 'pending', 'started']) expect(findTool(tl.entries, id)).toBeDefined();
    expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
  });
}

test('more active children than both caps cannot become a folded success', () => {
  const rows = Array.from({ length: 501 }, (_, i) => ({ ...tool(String(i)), subagent: { state: 'running' as const } }));
  const page = subagentHistoryPage(rows);
  expect(page).toMatchObject({ truncated: true, omittedRunning: 1 });
  const decoded = AgentToClientEventSchema.parse({ ...page, type: 'subagent.history.response',
    sessionId: 's', toolUseId: 'p', reqId: 'r1', seq: 1, ts: 1000, dir: 'a2c' });
  expect(decoded).toHaveProperty('omittedRunning', 1);
  const tl = mergeSubagentHistory(parents(), 'p', page.items, page);
  expect(findTool(tl.entries, 'p')?.childrenTruncated).toBeTrue();
  expect(groupTimelineEntries(tl.entries)).toHaveLength(2);
});

test('multi-turn live split keeps legacy no-UUID turn 1 before later page boundary', () => {
  let tl = emptyTimeline();
  tl = event(tl, { type: 'user.message', messageId: 'u1', text: 'first' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'live-a1' });
  tl = event(tl, { type: 'user.message', messageId: 'u2', text: 'second' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
  const rows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 100 },
    { kind: 'assistant', id: 'h1', text: 'h1', ts: 101 },
    { kind: 'user', id: 'dup_u1', text: 'first', ts: 102 },
    { kind: 'assistant', id: 'a1', text: 'hist-a1', ts: 103 },
    { kind: 'user', id: 'dup_u2', text: 'second', ts: 104 },
    { kind: 'assistant', id: 'a2', text: 'hist-a2', ts: 105 },
  ];

  const page1 = paginateHistory(rows, { limit: 2 });
  expect(page1.items.map(r => r.id)).toEqual(['dup_u2', 'a2']);
  expect(page1).toMatchObject({ hasMore: true, nextBefore: 'dup_u2' });
  tl = mergeHistory(tl, page1, { before: undefined });
  expect(tl.entries.map(e => e.id)).toEqual(['u1', 'a1', 'dup_u2', 'u2', 'a2']);
  expect(tl.history).toEqual({ hasMore: true, cursor: 'dup_u2' });
  expect(mergeHistory(tl, page1, { before: undefined })).toBe(tl);

  const page2 = paginateHistory(rows, { before: tl.history?.cursor, limit: 4 });
  expect(page2.items.map(r => r.id)).toEqual(['h0', 'h1', 'dup_u1', 'a1']);
  expect(page2.hasMore).toBeFalse();
  tl = mergeHistory(tl, page2, { before: 'dup_u2' });
  expect(tl.entries.map(e => e.id)).toEqual(['h0', 'h1', 'dup_u1', 'u1', 'a1', 'dup_u2', 'u2', 'a2']);
  expect(tl.entries.map(e => `${e.kind}:${e.id}@${e.seq}`)).toEqual([
    'assistant:h0@0',
    'assistant:h1@0',
    'user:dup_u1@0',
    'user:u1@1',
    'assistant:a1@2',
    'user:dup_u2@0',
    'user:u2@3',
    'assistant:a2@4',
  ]);
  expect(tl.entries[4]).toMatchObject({ id: 'a1', text: 'live-a1', seq: 2 });
  expect(tl.entries[7]).toMatchObject({ id: 'a2', text: 'live-a2', seq: 4 });
  expect(tl.history).toEqual({ hasMore: false });
  expect(tl.lastAppliedSeq).toBe(4);
});

test('multi-turn live split keeps modern UUID turn 1 run.state before later page boundary', () => {
  let tl = emptyTimeline();
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 'first' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'live-a1' });
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u2', uuid: 'u2', text: 'second' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
  const rows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 100 },
    { kind: 'assistant', id: 'h1', text: 'h1', ts: 101 },
    { kind: 'user', id: 'u1', text: 'first', ts: 102 },
    { kind: 'assistant', id: 'a1', text: 'hist-a1', ts: 103 },
    tool('t_between', 104),
    { kind: 'user', id: 'u2', text: 'second', ts: 105 },
    { kind: 'assistant', id: 'a2', text: 'hist-a2', ts: 106 },
  ];

  const page1 = paginateHistory(rows, { limit: 3 });
  expect(page1.items.map(r => r.id)).toEqual(['t_between', 'u2', 'a2']);
  expect(page1).toMatchObject({ hasMore: true, nextBefore: 't_between' });
  tl = mergeHistory(tl, page1, { before: undefined });
  expect(tl.entries.map(e => e.id)).toEqual([
    'run.state:1', 'relay-u1', 'a1', 't_between', 'run.state:4', 'relay-u2', 'a2',
  ]);
  expect(tl.history).toEqual({ hasMore: true, cursor: 't_between' });
  expect(mergeHistory(tl, page1, { before: undefined })).toBe(tl);

  const page2 = paginateHistory(rows, { before: tl.history?.cursor, limit: 4 });
  expect(page2.items.map(r => r.id)).toEqual(['h0', 'h1', 'u1', 'a1']);
  expect(page2.hasMore).toBeFalse();
  tl = mergeHistory(tl, page2, { before: 't_between' });
  expect(tl.entries.map(e => e.id)).toEqual([
    'h0', 'h1', 'run.state:1', 'relay-u1', 'a1', 't_between', 'run.state:4', 'relay-u2', 'a2',
  ]);
  expect(tl.entries.map(e => `${e.kind}:${e.id}@${e.seq}`)).toEqual([
    'assistant:h0@0',
    'assistant:h1@0',
    'run_state:run.state:1@1',
    'user:relay-u1@2',
    'assistant:a1@3',
    'tool:t_between@0',
    'run_state:run.state:4@4',
    'user:relay-u2@5',
    'assistant:a2@6',
  ]);
  expect(tl.entries[3]).toMatchObject({ id: 'relay-u1', uuid: 'u1', seq: 2 });
  expect(tl.entries[4]).toMatchObject({ id: 'a1', text: 'live-a1', seq: 3 });
  expect(tl.entries[7]).toMatchObject({ id: 'relay-u2', uuid: 'u2', seq: 5 });
  expect(tl.entries[8]).toMatchObject({ id: 'a2', text: 'live-a2', seq: 6 });
  expect(tl.history).toEqual({ hasMore: false });
  expect(tl.lastAppliedSeq).toBe(6);
});

for (const modern of [false, true]) {
  const mode = modern ? 'UUID' : 'legacy';

  test('multi-turn split via 60-row cap and byte budget keeps full order across reload & refresh: ' + mode, async () => {
    const turns = 34;
    let live = emptyTimeline();
    const rows: HistoryItem[] = transcript(20).map((r, i) => ({ ...r, ts: 500 - i }));
    const expectedIds: string[] = rows.map(r => r.id);
    for (let i = 0; i < turns; i++) {
      const uid = `u${i}`;
      const aid = `a${i}`;
      if (modern) {
        live = event(live, { type: 'run.state', state: 'running' });
        expectedIds.push(`run.state:${live.lastAppliedSeq}`);
        live = event(live, { type: 'user.message', messageId: `relay-${uid}`, uuid: uid, text: 'same prompt' });
        expectedIds.push(`relay-${uid}`);
      } else {
        live = event(live, { type: 'user.message', messageId: uid, text: 'same prompt' });
        expectedIds.push(`dup_${uid}`, uid);
      }
      live = event(live, { type: 'assistant.done', messageId: aid, text: `live-ans-${i}` });
      expectedIds.push(aid);
      rows.push({ kind: 'user', id: modern ? uid : `dup_${uid}`, text: 'same prompt', ts: 1000 });
      rows.push({ kind: 'assistant', id: aid, text: `hist-ans-${i}`, ts: 1000 });
    }

    for (const budget of ['count60', 'bytes'] as const) {
      let tl = live;
      let pages = 0;
      const leadingTurns = new Set<number>();
      while (tl.history?.hasMore !== false) {
        const before = tl.history?.cursor;
        const page = paginateHistory(rows, {
          before,
          limit: pages === 0 ? 60 : 100,
          ...(budget === 'bytes' && { maxBytes: 420 }),
        });
        expect(page.items.length).toBeGreaterThan(0);
        if (budget === 'bytes') expect(page.items.length).toBeLessThan(60);
        if (!modern) {
          // A legacy turn puts dup_u{k} before u{k} iff dup_u{k} leads before the first live anchor in its page.
          const firstLiveIdx = page.items.findIndex(item => item.kind === 'assistant' && item.id.startsWith('a'));
          const leadingSlice = firstLiveIdx < 0 ? page.items : page.items.slice(0, firstLiveIdx);
          for (const item of leadingSlice) {
            if (item.id.startsWith('dup_u')) leadingTurns.add(Number(item.id.slice(5)));
          }
        }
        tl = mergeHistory(tl, page, { before });
        expect(mergeHistory(tl, page, { before })).toBe(tl);
        tl = await reload(tl);
        expect(mergeHistory(tl, page, { before })).toBe(tl);
        pages++;
        expect(pages).toBeLessThan(100);
      }
      expect(pages).toBeGreaterThanOrEqual(2);
      expect(tl.history).toEqual({ hasMore: false });
      const expected = modern ? expectedIds : [
        ...rows.slice(0, 20).map(r => r.id),
        ...Array.from({ length: turns }, (_, i) =>
          leadingTurns.has(i) ? [`dup_u${i}`, `u${i}`, `a${i}`] : [`u${i}`, `dup_u${i}`, `a${i}`],
        ).flat(),
      ];
      expect(tl.entries.map(e => e.id)).toEqual(expected);
      // Repeated latest-page refresh after reload preserves full transcript order and live identities.
      const latest = paginateHistory(rows, { limit: 60 });
      const refreshed = mergeHistory(await reload(tl), latest, { before: undefined });
      const expectedAfterRefresh = modern ? expectedIds : [
        ...rows.slice(0, 20).map(r => r.id),
        ...Array.from({ length: turns }, (_, i) => {
          // Refreshing the latest 60 rows covers turns 4..33 (dup_u4 leads; turns 5..33 sit between live anchors).
          const dupBeforeLive = i < 4 ? leadingTurns.has(i) : i === 4;
          return dupBeforeLive ? [`dup_u${i}`, `u${i}`, `a${i}`] : [`u${i}`, `dup_u${i}`, `a${i}`];
        }).flat(),
      ];
      expect(refreshed.entries.map(e => e.id)).toEqual(expectedAfterRefresh);
      expect(refreshed.entries.find(e => e.id === 'a0')).toMatchObject({ text: 'live-ans-0' });
      expect(refreshed.entries.find(e => e.id === `a${turns - 1}`)).toMatchObject({ text: `live-ans-${turns - 1}` });
    }
  });

  test('multi-turn split with 505 rows trims oldest history and restores exact total order: ' + mode, async () => {
    const prefixCount = 499;
    let live = emptyTimeline();
    const tailIds: string[] = [];
    const liveRows: HistoryItem[] = [];
    for (const i of [1, 2]) {
      if (modern) {
        live = event(live, { type: 'run.state', state: 'running' });
        tailIds.push(`run.state:${live.lastAppliedSeq}`);
        live = event(live, { type: 'user.message', messageId: `relay-u${i}`, uuid: `u${i}`, text: `q${i}` });
        tailIds.push(`relay-u${i}`);
      } else {
        live = event(live, { type: 'user.message', messageId: `u${i}`, text: `q${i}` });
        tailIds.push(`dup_u${i}`, `u${i}`);
      }
      live = event(live, { type: 'assistant.done', messageId: `a${i}`, text: `live-a${i}` });
      tailIds.push(`a${i}`);
      liveRows.push({ kind: 'user', id: modern ? `u${i}` : `dup_u${i}`, text: `q${i}`, ts: 1000 });
      liveRows.push({ kind: 'assistant', id: `a${i}`, text: `hist-a${i}`, ts: 1000 });
    }
    const rows: HistoryItem[] = [...transcript(prefixCount), ...liveRows];
    const expected = [...rows.slice(0, prefixCount).map(r => r.id), ...tailIds];
    expect(expected).toHaveLength(505);

    let tl = live;
    for (let n = 0; n < 10 && tl.history?.hasMore !== false; n++) {
      const before = tl.history?.cursor;
      const page = paginateHistory(rows, { before, limit: n === 0 ? 2 : 100 });
      tl = mergeHistory(tl, page, { before });
    }
    expect(tl.entries.map(e => e.id)).toEqual(expected);
    const cached = await reload(await reload(tl));
    expect(cached.entries).toHaveLength(500);
    expect(cached.entries.map(e => e.id)).toEqual(expected.slice(5));
    expect(cached.history).toEqual({ hasMore: true, cursor: 'h5' });
    const restored = mergeHistory(cached, paginateHistory(rows, { before: cached.history?.cursor, limit: 100 }));
    expect(restored.entries.map(e => e.id)).toEqual(expected);
    expect(restored.history).toEqual({ hasMore: false });
  });
}

test('multi-turn split inside turn 2 stops at UUID user anchor and tool anchor, not slash command output', async () => {
  // Split between modern UUID user u2 and assistant a2: t2 must stay after relay-u2.
  let tl = emptyTimeline();
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 't1' });
  tl = event(tl, { type: 'tool.start', toolUseId: 't1', toolName: 'Bash', argSummary: 'ls' });
  tl = event(tl, { type: 'tool.end', toolUseId: 't1', status: 'ok', durationMs: 1, resultSummary: 'ok' });
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = addLocalUserEntry(tl, { clientMsgId: 'local-u2', text: 't2', ts: 1 });
  tl = event(tl, { type: 'user.message', clientMsgId: 'local-u2', messageId: 'relay-u2', uuid: 'u2', text: 't2' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
  const rows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 1 },
    { kind: 'user', id: 'u1', text: 't1', ts: 2 },
    tool('t1', 3),
    { kind: 'user', id: 'u2', text: 't2', ts: 4 },
    tool('t2', 5),
    { kind: 'assistant', id: 'a2', text: 'hist-a2', ts: 6 },
  ];

  const p1 = paginateHistory(rows, { limit: 2 });
  expect(p1.items.map(r => r.id)).toEqual(['t2', 'a2']);
  tl = mergeHistory(tl, p1, { before: undefined });
  expect(tl.entries.map(e => e.id)).toEqual(['run.state:1', 'relay-u1', 't1', 'run.state:5', 'local-u2', 't2', 'a2']);
  tl = await reload(tl);
  const p2 = paginateHistory(rows, { before: tl.history?.cursor, limit: 4 });
  expect(p2.items.map(r => r.id)).toEqual(['h0', 'u1', 't1', 'u2']);
  tl = mergeHistory(tl, p2, { before: 't2' });
  expect(tl.entries.map(e => e.id)).toEqual(['h0', 'run.state:1', 'relay-u1', 't1', 'run.state:5', 'local-u2', 't2', 'a2']);
  expect(tl.entries[5]).toMatchObject({ id: 'local-u2', local: true, status: 'confirmed', uuid: 'u2', messageId: 'relay-u2' });

  // Local slash command output (command !== undefined) is absent from transcript and must not trap older history after it.
  let cmdTl = emptyTimeline();
  cmdTl = event(cmdTl, { type: 'assistant.done', messageId: 'cmd-1', text: 'usage', command: 'usage' });
  cmdTl = event(cmdTl, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 'hi' });
  cmdTl = event(cmdTl, { type: 'assistant.done', messageId: 'a1', text: 'yo' });
  const cmdRows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'old', ts: 1 },
    { kind: 'user', id: 'u1', text: 'hi', ts: 2 },
    { kind: 'assistant', id: 'a1', text: 'yo', ts: 3 },
  ];
  cmdTl = mergeHistory(cmdTl, paginateHistory(cmdRows, { limit: 3 }), { before: undefined });
  expect(cmdTl.entries.map(e => e.id)).toEqual(['h0', 'cmd-1', 'relay-u1', 'a1']);
});

test('live vs history races: newer live turn in flight and newer transcript rows after live', async () => {
  // Race 1: turn 3 arrives live while page 1 (landing in turn 2) is in flight.
  let tl = emptyTimeline();
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 'q1' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a1', text: 'a1' });
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u2', uuid: 'u2', text: 'q2' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a2', text: 'a2' });
  const rows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 1 },
    { kind: 'user', id: 'u1', text: 'q1', ts: 2 },
    { kind: 'assistant', id: 'a1', text: 'a1', ts: 3 },
    tool('t_between', 4),
    { kind: 'user', id: 'u2', text: 'q2', ts: 5 },
    { kind: 'assistant', id: 'a2', text: 'a2', ts: 6 },
  ];
  // Turn 3 arrives live before page 1 resolves.
  tl = event(tl, { type: 'run.state', state: 'running' });
  tl = event(tl, { type: 'user.message', messageId: 'relay-u3', uuid: 'u3', text: 'q3' });
  tl = event(tl, { type: 'assistant.done', messageId: 'a3', text: 'a3' });
  tl = mergeHistory(tl, paginateHistory(rows, { limit: 3 }), { before: undefined });
  expect(tl.entries.map(e => e.id)).toEqual([
    'run.state:1', 'relay-u1', 'a1', 't_between', 'run.state:4', 'relay-u2', 'a2', 'run.state:7', 'relay-u3', 'a3',
  ]);
  tl = mergeHistory(tl, paginateHistory(rows, { before: tl.history?.cursor, limit: 4 }), { before: 't_between' });
  expect(tl.entries.map(e => e.id)).toEqual([
    'h0', 'run.state:1', 'relay-u1', 'a1', 't_between', 'run.state:4', 'relay-u2', 'a2', 'run.state:7', 'relay-u3', 'a3',
  ]);

  // Race 2: transcript already has newer records (after1, after2) beyond live turns, paginated with limit 1 & 2.
  const modernRows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 1 },
    { kind: 'user', id: 'u1', text: 'q1', ts: 2 },
    { kind: 'assistant', id: 'a1', text: 'a1', ts: 3 },
    tool('t_between', 4),
    { kind: 'user', id: 'u2', text: 'q2', ts: 5 },
    { kind: 'assistant', id: 'a2', text: 'a2', ts: 6 },
    { kind: 'assistant', id: 'after1', text: 'after1', ts: 7 },
    { kind: 'assistant', id: 'after2', text: 'after2', ts: 8 },
  ];
  for (const limit of [1, 2]) {
    let m = emptyTimeline();
    m = event(m, { type: 'run.state', state: 'running' });
    m = event(m, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 'q1' });
    m = event(m, { type: 'run.state', state: 'idle' });
    m = event(m, { type: 'assistant.done', messageId: 'a1', text: 'live-a1' });
    m = event(m, { type: 'run.state', state: 'running' });
    m = event(m, { type: 'user.message', messageId: 'relay-u2', uuid: 'u2', text: 'q2' });
    m = event(m, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
    while (m.history?.hasMore !== false) {
      const before = m.history?.cursor;
      m = mergeHistory(m, paginateHistory(modernRows, { before, limit }), { before });
      m = await reload(m);
    }
    expect(m.entries.map(e => e.id)).toEqual(limit === 1
      ? ['h0', 'run.state:1', 'relay-u1', 'run.state:3', 'a1', 't_between', 'run.state:5', 'relay-u2', 'a2', 'after1', 'after2']
      : ['h0', 'run.state:1', 'relay-u1', 'run.state:3', 'a1', 'run.state:5', 't_between', 'relay-u2', 'a2', 'after1', 'after2']);
  }

  // Race 3: legacy no-UUID live turns with newer transcript records (after1) and limit 1 pagination.
  let leg = emptyTimeline();
  leg = event(leg, { type: 'user.message', messageId: 'u1', text: 'same' });
  leg = event(leg, { type: 'assistant.done', messageId: 'a1', text: 'live-a1' });
  leg = event(leg, { type: 'user.message', messageId: 'u2', text: 'same' });
  leg = event(leg, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
  const legRows: HistoryItem[] = [
    { kind: 'assistant', id: 'h0', text: 'h0', ts: 1 },
    { kind: 'user', id: 'dup_u1', text: 'same', ts: 2 },
    { kind: 'assistant', id: 'a1', text: 'hist-a1', ts: 3 },
    { kind: 'user', id: 'dup_u2', text: 'same', ts: 4 },
    { kind: 'assistant', id: 'a2', text: 'hist-a2', ts: 5 },
    { kind: 'assistant', id: 'after1', text: 'after1', ts: 6 },
  ];
  while (leg.history?.hasMore !== false) {
    const before = leg.history?.cursor;
    leg = mergeHistory(leg, paginateHistory(legRows, { before, limit: 1 }), { before });
    leg = await reload(leg);
  }
  expect(leg.entries.map(e => e.id)).toEqual(['h0', 'dup_u1', 'u1', 'a1', 'dup_u2', 'u2', 'a2', 'after1']);

  // Race 4: history page 1 arrives before live UUID echo of turn 2, then page 2 completes turn 1.
  let race = emptyTimeline();
  race = event(race, { type: 'run.state', state: 'running' });
  race = event(race, { type: 'user.message', messageId: 'relay-u1', uuid: 'u1', text: 'q1' });
  race = event(race, { type: 'assistant.done', messageId: 'a1', text: 'live-a1' });
  race = mergeHistory(race, paginateHistory(rows, { limit: 3 }), { before: undefined });
  race = event(race, { type: 'user.message', messageId: 'relay-u2', uuid: 'u2', text: 'q2' });
  race = event(race, { type: 'assistant.done', messageId: 'a2', text: 'live-a2' });
  race = mergeHistory(race, paginateHistory(rows, { before: race.history?.cursor, limit: 4 }), { before: 't_between' });
  expect(race.entries.map(e => e.id)).toEqual(['h0', 'run.state:1', 'relay-u1', 'a1', 't_between', 'relay-u2', 'a2']);
  expect(race.entries[5]).toMatchObject({ id: 'relay-u2', uuid: 'u2', seq: 4 });
});
