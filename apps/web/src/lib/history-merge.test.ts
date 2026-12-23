/**
 * 历史回看合并（mergeHistory）与判据（agentSupportsHistory / shouldAutoLoadHistory）、
 * 落盘裁剪时的游标回退（trimTimelineForSave）。
 */
import { describe, expect, test } from 'bun:test';
import { paginateHistory } from '@trine/agent/src/bridge/history.ts';
import { replayToHistory } from '@trine/agent/src/engine/gemini/history.ts';
import type { AgentToClientEvent, HistoryItem } from '@trine/core';
import { MemoryDocStore } from './adapters.ts';
import {
  addLocalUserEntry,
  agentSupportsHistory,
  agentSupportsHistoryDetails,
  applyEvent,
  emptyMachine,
  emptyTimeline,
  mergeHistory,
  mergeToolDetail,
  mergeToolSummaries,
  shouldAutoLoadHistory,
  type Timeline,
} from './reducer.ts';
import { loadTimeline, saveTimeline, TIMELINE_MAX_ENTRIES, trimTimelineForSave } from './storage.ts';

const ev = (body: Record<string, unknown>, seq: number, ts: number) =>
  ({ ...body, sessionId: 's1', ts, seq, dir: 'a2c' }) as unknown as AgentToClientEvent;

const u = (id: string, ts: number, text = id): HistoryItem => ({ kind: 'user', id, text, ts });
const a = (id: string, ts: number, text = id): HistoryItem => ({ kind: 'assistant', id, text, ts });
const t = (id: string, ts: number): HistoryItem => ({
  kind: 'tool',
  id,
  toolName: 'Bash',
  argSummary: 'ls',
  status: 'ok',
  durationMs: 3,
  resultSummary: '✓ 完成',
  ts,
});

const keys = (tl: Timeline) => tl.entries.map((e) => `${e.kind}:${e.id}@${e.seq}`);

describe('转录顺序与缓存恢复', () => {
  const replay = replayToHistory('synthetic', Array.from({ length: 620 }, (_, i) => ({
    sessionUpdate: i % 2 ? 'agent_message_chunk' : 'user_message_chunk',
    content: { type: 'text', text: String(i) },
  })), 1000);
  function collect(items: HistoryItem[], tl = emptyTimeline()) {
    for (let n = 0; n < 15 && tl.history?.hasMore !== false; n++) {
      const page = paginateHistory(items, { before: tl.history?.cursor, limit: tl.history ? 100 : 60, omitToolDetails: true });
      tl = mergeHistory(tl, page);
      expect(mergeHistory(tl, page)).toBe(tl);
    }
    expect(tl.history?.hasMore).toBeFalse();
    return tl;
  }

  test('620 条 Gemini 等时回放裁剪到 500 后，翻完恢复全部 ID 和顺序', async () => {
    const docs = new MemoryDocStore();
    const all = collect(replay);
    await saveTimeline(docs, 'm/s', all);
    const cached = (await loadTimeline(docs, 'm/s'))!;
    expect(cached.entries).toHaveLength(500);
    expect(cached.history?.hasMore).toBeTrue();
    const restored = collect(replay, cached);
    expect(restored.entries.length).toBe(replay.length);
    const ids = replay.map(e => e.id);
    expect(restored.entries.map(e => e.id)).toEqual(ids);
    expect(cached.entries.map(e => e.id)).toEqual(ids.slice(-500));
    expect(all.entries.map(e => e.id)).toEqual(ids);
  });

  test('旧版缓存已错序且误报完成时保留可见内容，从最新页重新核对', async () => {
    const docs = new MemoryDocStore();
    const old = [...replay.slice(460, 560), ...replay.slice(60, 460)];
    const entries = old.map(item => mergeHistory(emptyTimeline(), { items: [item], hasMore: false }).entries[0]!);
    await docs.set('timeline:m/s', { v: 1, entries, lastAppliedSeq: 0, history: { hasMore: false } });
    const cached = (await loadTimeline(docs, 'm/s'))!;
    expect(cached.entries).toHaveLength(500);
    expect(cached.history?.hasMore).not.toBeFalse();
    expect(collect(replay, cached).entries.map(e => e.id)).toEqual(replay.map(e => e.id));
    const partial = mergeHistory(cached, paginateHistory(replay, { limit: 60 }));
    await saveTimeline(docs, 'm/s', partial);
    const resumed = (await loadTimeline(docs, 'm/s'))!;
    expect(resumed.history).toEqual({ hasMore: true, cursor: replay[560]!.id });
    expect(collect(replay, resumed).entries.map(e => e.id)).toEqual(replay.map(e => e.id));
  });

  test('已知游标之前的转录页不受翻页期间新增实时事件的时钟影响', () => {
    const latest = mergeHistory(emptyTimeline(), paginateHistory(replay, { limit: 60 }));
    const live = applyEvent(latest, ev({ type: 'assistant.done', messageId: 'live', text: 'tail' }, 7, 999));
    const restored = collect(replay, live);
    expect(restored.entries.length).toBe(621);
    expect(restored.entries.map(e => e.id)).toEqual([...replay.map(i => i.id), 'live']);
  });

  test('跨页时钟倒退、重复项和实时尾部不改变转录顺序', () => {
    const items = replay.map((item, i) => ({ ...item, ts: 200 - i % 17 }));
    const live = applyEvent(emptyTimeline(), ev({ type:'assistant.done', messageId:'live', text:'answer' }, 7, 500));
    const tl = collect(items, live);
    expect(tl.entries.map(e => e.id)).toEqual([...items.map(i => i.id),'live']);
    expect(tl.lastAppliedSeq).toBe(7);
  });

  test('字节截页与中途重载后仍逐项匹配，只有最后一页才完成', async () => {
    const docs = new MemoryDocStore();
    const items = replay.map((item, i) => ({ ...item, ts: 200 - i % 17 }));
    let tl = emptyTimeline();
    let count = 0;
    while (count < items.length) {
      const page = paginateHistory(items, { before: tl.history?.cursor, maxBytes: 2300, limit: 100 });
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThan(100);
      count += page.items.length;
      tl = mergeHistory(tl, page);
      expect(tl.history?.hasMore).toBe(count < items.length);
      expect(tl.entries.map(e => e.id)).toEqual(items.slice(-count).map(e => e.id));
      if (count === page.items.length) {
        await saveTimeline(docs, 'm/s', tl);
        tl = (await loadTimeline(docs, 'm/s'))!;
      }
    }
  });
});

describe('实时工具结果优先于详情缓存', () => {
  const compact = {kind:'tool',id:'job',toolName:'Agent',argSummary:'go',status:'ok',ts:1,
    detailsOmitted:true,subagent:{background:true,state:'unknown'}} as const;
  const stale = {argDetail:'old args',outputPreview:'launch'};
  for (const order of ['before','after','without-preview'] as const) {
    test('失败收尾与旧详情交错 '+order, async () => {
      let tl = mergeHistory(emptyTimeline(), {items:[compact],hasMore:false});
      if (order === 'before') tl = mergeToolDetail(tl, 'job', stale);
      tl = applyEvent(tl, ev({type:'tool.start',toolUseId:'job',toolName:'Agent',argSummary:'new',argDetail:'live args'},1,2));
      tl = applyEvent(tl, ev({type:'tool.end',toolUseId:'job',status:'error',resultSummary:'failed',durationMs:9,
        subagent:{state:'failed'},...(order !== 'without-preview' && {outputPreview:'failure'})},2,3));
      const docs = new MemoryDocStore();
      await saveTimeline(docs,'m/s',tl);
      tl = mergeToolDetail((await loadTimeline(docs,'m/s'))!, 'job', stale);
      expect(tl.entries[0]).toMatchObject({status:'error',resultSummary:'failed',durationMs:9,subagent:{state:'failed'}});
      const entry = tl.entries[0]!;
      if (entry.kind !== 'tool') throw Error('missing tool');
      expect(entry.outputPreview).toBe(order === 'without-preview' ? undefined : 'failure');
      expect(entry.argDetail).toBe('live args');
      expect(entry.detailsOmitted).toBeUndefined();
    });
  }
  test('实时失败未带子状态时，迟到的整页也不能恢复旧成功输出', () => {
    let tl = mergeHistory(emptyTimeline(), { items: [compact], hasMore: false });
    tl = applyEvent(tl, ev({
      type: 'tool.end', toolUseId: 'job', status: 'error', resultSummary: 'failed',
      outputPreview: 'failure', durationMs: 9,
    }, 1, 2));
    const full = { ...compact, ...stale, detailsOmitted: undefined, subagent: { state: 'completed' as const } };
    tl = mergeHistory(tl, { items: [full], hasMore: false });
    expect(tl.entries[0]).toMatchObject({
      status: 'error', resultSummary: 'failed', outputPreview: 'failure', argDetail: 'old args',
    });
  });
  test('旧 Agent 完整历史能补齐已有紧凑卡片', () => {
    const tl = mergeHistory(emptyTimeline(), {items:[compact],hasMore:false});
    const full = {...compact,...stale,detailsOmitted:undefined};
    expect(mergeHistory(tl,{items:[full],hasMore:false}).entries[0]).toMatchObject(stale);
  });
});

test('卡头落盘、展开和整页刷新不冲掉已到的实时结果和详情，迟到响应不能复活被移除的工具', async () => {
  const item = {
    kind: 'tool', id: 'one', toolName: 'Read', argSummary: 'sample.ts', filePath: 'src/sample.ts',
    status: 'ok', durationMs: 10, resultSummary: '已读取', outputPreview: 'text', ts: 5,
  } as const;
  const items = [u('earlier', 1), item, { ...item, id: 'two' }];
  const page = paginateHistory(items, { limit: 2, omitToolDetails: true, omitToolSummaries: true });
  const docs = new MemoryDocStore();
  await saveTimeline(docs, 'm/s', mergeHistory(emptyTimeline(), page));
  const cached = (await loadTimeline(docs, 'm/s'))!;
  expect(cached.entries[0]).toMatchObject({ summaryOmitted: true, detailsOmitted: true });
  const detailed = mergeToolDetail(cached, 'one', { outputPreview: 'full' });
  const live = applyEvent(detailed, ev({ type: 'tool.end', toolUseId: 'one', status: 'error',
    resultSummary: 'failed', durationMs: 15, outputPreview: 'failure' }, 8, 6));
  const rows = paginateHistory(items.slice(1), { omitToolDetails: true }).items;
  const merged = mergeToolSummaries(live, rows);
  expect(merged.entries[0]).toMatchObject({ argSummary: 'sample.ts', filePath: 'src/sample.ts',
    resultSummary: 'failed', status: 'error', durationMs: 15, outputPreview: 'failure' });
  expect(merged.entries[0]).not.toHaveProperty('summaryOmitted');
  expect(merged.history).toBe(cached.history);
  expect(merged.historyWindow).toBe(cached.historyWindow);
  expect(merged.lastAppliedSeq).toBe(8);
  expect(mergeToolSummaries(merged, rows)).toBe(merged);
  expect(mergeToolSummaries(emptyTimeline(), rows).entries).toEqual([]);
  const restored = mergeHistory(detailed, { ...page, items: rows }, {});
  expect(restored.entries[0]).toMatchObject({ argSummary: 'sample.ts', resultSummary: '已读取', outputPreview: 'full' });
  expect(mergeHistory(restored, page, {}).entries).toEqual(restored.entries);
});

describe('mergeHistory', () => {
  test('空时间线：全收，seq 0 按 ts 顺序；user 非本地、assistant done', () => {
    const tl = mergeHistory(emptyTimeline(), { items: [u('u1', 10), a('msg_1', 11), t('toolu_1', 12)], hasMore: false });
    expect(keys(tl)).toEqual(['user:u1@0', 'assistant:msg_1@0', 'tool:toolu_1@0']);
    expect(tl.entries[0]).toMatchObject({ local: false, messageId: 'u1' });
    expect(tl.entries[1]).toMatchObject({ done: true, thinking: false });
    expect(tl.entries[2]).toMatchObject({ status: 'ok', durationMs: 3, resultSummary: '✓ 完成' });
    expect(tl.history).toEqual({ hasMore: false });
    expect(tl.lastAppliedSeq).toBe(0);
  });

  test('跨过实时帧时间的历史页仍按 ID 保留，未确认条目留在尾部', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c-local', text: 'x', ts: 5 });
    tl = applyEvent(tl, ev({ type: 'assistant.done', messageId: 'msg_live', text: 'live' }, 7, 100));
    const merged = mergeHistory(tl, { items: [u('u0', 1), a('msg_0', 50), u('u9', 100), a('msg_9', 150)], hasMore: false });
    expect(keys(merged)).toEqual(['user:u0@0', 'assistant:msg_0@0', 'user:u9@0', 'assistant:msg_9@0',
      'user:c-local@0', 'assistant:msg_live@7']);
  });

  test('去重：assistant 与实时 messageId 同源、tool 按 toolUseId、user 按 messageId', () => {
    let tl = emptyTimeline();
    tl = mergeHistory(tl, { items: [u('u1', 1), a('msg_1', 2), t('toolu_1', 3)], hasMore: true, nextBefore: 'u1' });
    // 另一页里重复出现同 id 的项（游标错位 / 重放）
    const again = mergeHistory(tl, { items: [u('u0', 0), u('u1', 1), a('msg_1', 2), t('toolu_1', 3)], hasMore: false });
    expect(keys(again)).toEqual(['user:u0@0', 'user:u1@0', 'assistant:msg_1@0', 'tool:toolu_1@0']);
  });

  test('幂等：同一页应用两次结果相同，第二次原样返回同一引用', () => {
    const page = { items: [u('u1', 1), a('msg_1', 2)], hasMore: true, nextBefore: 'u1' };
    const once = mergeHistory(emptyTimeline(), page);
    const twice = mergeHistory(once, page);
    expect(twice).toBe(once);
    expect(once.history).toEqual({ hasMore: true, cursor: 'u1' });
  });

  test('前插顺序：更早一页插到已有历史块之前，实时条目保持在后且顺序不变', () => {
    let tl = emptyTimeline();
    tl = applyEvent(tl, ev({ type: 'user.message', messageId: 'live-u', text: 'hi' }, 1, 1_000));
    tl = applyEvent(tl, ev({ type: 'assistant.done', messageId: 'live-a', text: 'yo' }, 2, 1_001));
    tl = mergeHistory(tl, { items: [u('u5', 500), a('msg_5', 501)], hasMore: true, nextBefore: 'u5' });
    tl = mergeHistory(tl, { items: [u('u3', 300), a('msg_3', 301)], hasMore: false });
    expect(keys(tl)).toEqual([
      'user:u3@0',
      'assistant:msg_3@0',
      'user:u5@0',
      'assistant:msg_5@0',
      'user:live-u@1',
      'assistant:live-a@2',
    ]);
    expect(tl.history).toEqual({ hasMore: false });
    expect(tl.lastAppliedSeq).toBe(2);
  });

  test('没有新条目但翻页状态变了：整页与实时消息同 ID 时游标仍前进', () => {
    let tl = applyEvent(emptyTimeline(), ev({ type: 'assistant.done', messageId: 'm', text: 'x' }, 1, 10));
    tl = mergeHistory(tl, { items: [a('m', 20)], hasMore: true, nextBefore: 'm' });
    expect(tl.entries).toHaveLength(1);
    expect(tl.history).toEqual({ hasMore: true, cursor: 'm' });
  });

  test('hasMore=false 时不记游标', () => {
    expect(mergeHistory(emptyTimeline(), { items: [], hasMore: false, nextBefore: 'x' }).history).toEqual({ hasMore: false });
  });

  test('之后的实时事件照常追加、不受历史条目影响', () => {
    let tl = mergeHistory(emptyTimeline(), { items: [a('msg_1', 1)], hasMore: false });
    // 实时 assistant.done 用同一个 messageId（极端：历史最后一条正是正在跑的）→ 原地更新，不重复
    tl = applyEvent(tl, ev({ type: 'assistant.done', messageId: 'msg_1', text: 'final' }, 3, 5));
    expect(tl.entries).toHaveLength(1);
    expect(tl.entries[0]).toMatchObject({ text: 'final' });
  });

  test('session.history.response 经 applyEvent 只推进游标、不进时间线', () => {
    const tl = applyEvent(
      emptyTimeline(),
      ev({ type: 'session.history.response', reqId: 'r', items: [u('u1', 1)], hasMore: false }, 4, 9),
    );
    expect(tl.entries).toEqual([]);
    expect(tl.lastAppliedSeq).toBe(4);
    expect(tl.history).toBeUndefined();
  });

  test('紧凑历史 detailsOmitted 与 mergeToolDetail：按需补全、幂等、可落盘恢复', async () => {
    expect(agentSupportsHistoryDetails(undefined)).toBe(false);
    expect(agentSupportsHistoryDetails({})).toBe(false);
    expect(agentSupportsHistoryDetails({ historyDetails: true })).toBe(true);

    const compactItem: HistoryItem = {
      kind: 'tool',
      id: 'toolu_c',
      toolName: 'Bash',
      argSummary: 'bun test',
      status: 'ok',
      durationMs: 12,
      resultSummary: '✓ 完成',
      detailsOmitted: true,
      ts: 5,
    };
    const tl1 = mergeHistory(emptyTimeline(), { items: [compactItem], hasMore: false });
    expect(tl1.entries[0]).toMatchObject({ kind: 'tool', id: 'toolu_c', detailsOmitted: true });

    // 落盘后读回仍保留 detailsOmitted
    const docs = new MemoryDocStore();
    await saveTimeline(docs, 'mbp/s-compact', tl1);
    expect((await loadTimeline(docs, 'mbp/s-compact'))?.entries[0]).toMatchObject({ detailsOmitted: true });

    // 补全工具详情后清除 detailsOmitted；重复合并返回原引用
    const tl2 = mergeToolDetail(tl1, 'toolu_c', { argDetail: 'bun test\n--bail', outputPreview: 'ok' });
    expect(tl2.entries[0]).toMatchObject({ argDetail: 'bun test\n--bail', outputPreview: 'ok' });
    expect((tl2.entries[0] as Extract<Timeline['entries'][number], { kind: 'tool' }>).detailsOmitted).toBeUndefined();
    expect(mergeToolDetail(tl2, 'toolu_c', { argDetail: 'bun test\n--bail', outputPreview: 'ok' })).toBe(tl2);

    // session.history.detail.response 经 applyEvent 只推进游标
    const tl3 = applyEvent(
      tl2,
      ev({ type: 'session.history.detail.response', reqId: 'd1', toolUseId: 'toolu_c', found: true }, 9, 10),
    );
    expect(tl3.lastAppliedSeq).toBe(9);
  });
});

describe('agentSupportsHistory / shouldAutoLoadHistory', () => {
  test('版本判据：≥ 0.3.0（0.2.0 是 session-list-v2 的阈值，不含历史）；未知/解析不了 → 不支持', () => {
    expect(agentSupportsHistory('0.3.0')).toBe(true);
    expect(agentSupportsHistory('0.2.0')).toBe(false);
    expect(agentSupportsHistory('0.10.1')).toBe(true);
    expect(agentSupportsHistory('1.0.0')).toBe(true);
    expect(agentSupportsHistory('v0.3.1-beta')).toBe(true);
    expect(agentSupportsHistory('0.1.9')).toBe(false);
    expect(agentSupportsHistory('unknown')).toBe(false);
    expect(agentSupportsHistory(undefined)).toBe(false);
  });

  test('在线 + 支持 + 尚未拉过 即可拉最新页', () => {
    const info = { name: 'm', platform: 'darwin', osVersion: '1', agentVersion: '0.3.0', claudeVersion: 'x', activeSessionCount: 0 };
    const machine = { ...emptyMachine('mbp'), online: true, info };
    const timeline = emptyTimeline();
    expect(shouldAutoLoadHistory({ timeline, machine })).toBe(true);
    expect(shouldAutoLoadHistory({ timeline, machine: { ...machine, online: false } })).toBe(false);
    expect(shouldAutoLoadHistory({ timeline, machine: { ...machine, info: null } })).toBe(false);
    expect(shouldAutoLoadHistory({ timeline, machine: { ...machine, info: { ...info, agentVersion: '0.1.0' } } })).toBe(false);
    expect(shouldAutoLoadHistory({ timeline: { ...timeline, history: { hasMore: false } }, machine })).toBe(false);
    expect(shouldAutoLoadHistory({ timeline, machine: undefined })).toBe(false);
  });
});

describe('落盘：history 字段与裁剪回退游标', () => {
  test('history 随时间线落盘、加载回来；旧文档没有该字段 → undefined', async () => {
    const docs = new MemoryDocStore();
    const tl = mergeHistory(emptyTimeline(), { items: [u('u1', 1)], hasMore: true, nextBefore: 'u1' });
    await saveTimeline(docs, 'mbp/s1', tl);
    expect((await loadTimeline(docs, 'mbp/s1'))?.history).toEqual({ hasMore: true, cursor: 'u1' });
    await docs.set('timeline:mbp/old', { v: 1, lastAppliedSeq: 0, entries: [] });
    const old = await loadTimeline(docs, 'mbp/old');
    expect(old).not.toBeNull();
    expect(old?.history).toBeUndefined();
  });

  test('裁掉了历史条目：游标回退到剩下最旧的历史条目，hasMore 置真', () => {
    const items = Array.from({ length: TIMELINE_MAX_ENTRIES + 3 }, (_, i) => u(`u${i}`, i));
    const tl = mergeHistory(emptyTimeline(), { items, hasMore: false });
    const trimmed = trimTimelineForSave(tl);
    expect(trimmed.entries).toHaveLength(TIMELINE_MAX_ENTRIES);
    expect(trimmed.entries[0]!.id).toBe('u3');
    expect(trimmed.history).toEqual({ hasMore: true, cursor: 'u3' });
  });

  test('历史条目被裁光：清游标（从最新一页重拉，去重兜底）', () => {
    let tl = mergeHistory(emptyTimeline(), { items: [u('h1', 0)], hasMore: false });
    for (let i = 1; i <= TIMELINE_MAX_ENTRIES; i++) {
      tl = applyEvent(tl, ev({ type: 'assistant.done', messageId: `m${i}`, text: 'x' }, i, 100 + i));
    }
    expect(trimTimelineForSave(tl).history).toEqual({ hasMore: true });
  });

  test('没裁到历史条目 / 没拉过历史：history 原样', () => {
    const small = mergeHistory(emptyTimeline(), { items: [u('h1', 0)], hasMore: true, nextBefore: 'h1' });
    expect(trimTimelineForSave(small).history).toEqual({ hasMore: true, cursor: 'h1' });
    let big = emptyTimeline();
    for (let i = 1; i <= TIMELINE_MAX_ENTRIES + 2; i++) {
      big = applyEvent(big, ev({ type: 'assistant.done', messageId: `m${i}`, text: 'x' }, i, i));
    }
    expect(trimTimelineForSave(big).history).toBeUndefined();
  });
});
