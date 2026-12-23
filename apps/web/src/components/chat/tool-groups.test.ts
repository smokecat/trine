/**
 * 连续工具调用分组与摘要的纯函数单测。
 */
import { describe, expect, test } from 'bun:test';
import type { BgTask, ExtRecord } from '@trine/core';
import type { TimelineEntry, ToolEntry } from '@/lib/reducer.ts';
import { timeMarkers } from '@/lib/time-markers.ts';
import {
  groupTimelineEntries,
  isCollapsibleTool,
  MIN_TOOL_GROUP_SIZE,
  summarizeToolGroup,
} from './tool-groups.ts';

const T0 = new Date(2026, 9, 20, 14, 5, 0).getTime();

const tool = (id: string, over: Partial<ToolEntry> = {}): ToolEntry => ({
  kind: 'tool',
  id,
  toolName: 'Read',
  argSummary: `src/${id}.ts`,
  status: 'ok',
  durationMs: 100,
  seq: 1,
  ts: T0,
  ...over,
});

describe('isCollapsibleTool', () => {
  test('失败子工具和仍在运行的深层后代阻断折叠', () => {
    for (const child of [
      tool('error',{status:'error'}),
      tool('nested',{children:[tool('active',{status:undefined})]}),
      tool('nested',{children:[tool('agent',{subagent:{state:'failed'}})]}),
    ]) {
      const parent = tool('parent',{toolName:'Agent',children:[child,tool('done')]});
      expect(groupTimelineEntries([tool('before'),parent,tool('after')]).map(b => b.kind)).toEqual(['entry','entry','entry']);
    }
    expect(isCollapsibleTool(tool('p',{children:[tool('ok')]}),undefined,false)).toBeTrue();
  });
  test('已完成且无错误的工具可折叠；运行中、失败、运行中/失败子 agent、有运行中子工具均不折叠', () => {
    expect(isCollapsibleTool(tool('t1'), undefined, false)).toBe(true);
    expect(isCollapsibleTool(tool('t2', { status: 'warn' }), undefined, false)).toBe(true);
    expect(isCollapsibleTool(tool('t3', { status: undefined }), undefined, false)).toBe(false);
    expect(isCollapsibleTool(tool('t4', { status: 'error' }), undefined, false)).toBe(false);
    expect(
      isCollapsibleTool(
        tool('t5', { toolName: 'SubAgent', status: 'ok', subagent: { state: 'running' } }),
        undefined,
        false,
      ),
    ).toBe(false);
    expect(
      isCollapsibleTool(
        tool('t6', { toolName: 'SubAgent', status: 'ok', subagent: { state: 'failed' } }),
        undefined,
        false,
      ),
    ).toBe(false);
    // 后台运行中的 Claude 子 agent：启动工具虽为 ok，但后台任务仍在跑
    const bgRunning: BgTask = {
      taskId: 'bg-1',
      kind: 'agent',
      description: 'explore',
      status: 'running',
      startedAt: T0,
      toolUseId: 't7',
    };
    expect(
      isCollapsibleTool(
        tool('t7', { toolName: 'Agent', status: 'ok', subagent: { background: true } }),
        bgRunning,
        false,
      ),
    ).toBe(false);
    // 快照陈旧时不再按运行中处理
    expect(
      isCollapsibleTool(
        tool('t7', { toolName: 'Agent', status: 'ok', subagent: { background: true } }),
        bgRunning,
        true,
      ),
    ).toBe(true);
    // 子工具仍在运行
    expect(
      isCollapsibleTool(
        tool('t8', {
          toolName: 'Agent',
          status: 'ok',
          children: [tool('c1', { status: undefined })],
        }),
        undefined,
        false,
      ),
    ).toBe(false);
  });
});

describe('groupTimelineEntries', () => {
  test('只收空思考占位，不跨失败、运行、权限、正文或时间边界', () => {
    const thinking = { kind: 'assistant', id: 'a', text: '', thinking: true, done: false, ts: T0, seq: 1 } as const;
    const pair = [thinking, tool('read')];
    expect(groupTimelineEntries(pair).map(b => b.kind)).toEqual(['tool_group']);
    expect(groupTimelineEntries([...pair, { ...thinking, id: 'active' }]).map(b => b.kind)).toEqual(['tool_group', 'entry']);
    expect(groupTimelineEntries(pair, { markers: [undefined, { kind: 'gap', at: T0 }] })
      .map(b => b.kind)).toEqual(['entry', 'entry']);
    const boundaries: TimelineEntry[] = [
      tool('fail', { status: 'error' }), tool('run', { status: undefined }),
      { ...thinking, id: 'text', text: '正在处理' }, { ...thinking, id: 'command', command: 'usage' },
      { kind: 'permission', id: 'ask', state: 'pending', toolName: 'Bash', input: {}, requestedAt: T0, ts: T0, seq: 1 },
    ];
    for (const boundary of boundaries) {
      const blocks = groupTimelineEntries([...pair, boundary, { ...thinking, id: 'b' }, tool('write')]);
      expect(blocks.map(b => b.kind)).toEqual(['tool_group', 'entry', 'tool_group']);
    }
  });

  test('单条工具不分组；连续 >= MIN_TOOL_GROUP_SIZE 条已完成工具合并为一组，保持严格顺序', () => {
    expect(MIN_TOOL_GROUP_SIZE).toBe(2);
    const entries: TimelineEntry[] = [
      { kind: 'user', id: 'u1', text: 'hi', local: false, seq: 1, ts: T0 },
      tool('single', { ts: T0 + 1_000 }),
      { kind: 'assistant', id: 'a1', text: 'step1', done: true, thinking: false, seq: 2, ts: T0 + 2_000 },
      tool('g1', { ts: T0 + 3_000 }),
      tool('g2', { toolName: 'Grep', ts: T0 + 4_000 }),
      tool('g3', { toolName: 'Bash', status: 'warn', ts: T0 + 5_000 }),
      tool('err', { toolName: 'Bash', status: 'error', ts: T0 + 6_000 }),
      tool('g4', { toolName: 'Edit', ts: T0 + 7_000 }),
      tool('g5', { toolName: 'Bash', ts: T0 + 8_000 }),
      tool('run', { toolName: 'Bash', status: undefined, ts: T0 + 9_000 }),
    ];
    const blocks = groupTimelineEntries(entries, { markers: timeMarkers(entries) });
    expect(
      blocks.map((b) =>
        b.kind === 'tool_group' ? ['group', ...b.entries.map((e) => e.id)] : [b.entry.kind, b.entry.id],
      ),
    ).toEqual([
      ['user', 'u1'],
      ['tool', 'single'],
      ['assistant', 'a1'],
      ['group', 'g1', 'g2', 'g3'],
      ['tool', 'err'],
      ['group', 'g4', 'g5'],
      ['tool', 'run'],
    ]);
  });

  test('组中间遇到时间分隔线或扩展记录时切分，保证时间分隔与记录归属不错位', () => {
    const entries: TimelineEntry[] = [
      tool('t1', { ts: T0 }),
      tool('t2', { ts: T0 + 2_000 }),
      // 间隔 15 分钟 → timeMarkers 产生 gap 分隔
      tool('t3', { ts: T0 + 15 * 60_000 }),
      tool('t4', { ts: T0 + 15 * 60_000 + 2_000 }),
      // 下一条前有扩展记录
      tool('t5', { ts: T0 + 15 * 60_000 + 5_000 }),
      tool('t6', { ts: T0 + 15 * 60_000 + 7_000 }),
    ];
    const rec: ExtRecord = { id: 'r1', at: T0 + 15 * 60_000 + 4_000, ext: 'tasks', extName: 'Tasks', kind: 'linked', label: 'X' };
    const beforeRecords = new Map<number, ExtRecord[]>([[4, [rec]]]);
    const blocks = groupTimelineEntries(entries, {
      markers: timeMarkers(entries),
      beforeRecords,
    });
    expect(
      blocks.map((b) =>
        b.kind === 'tool_group' ? [b.startIndex, b.entries.map((e) => e.id)] : [b.index, b.entry.id],
      ),
    ).toEqual([
      [0, ['t1', 't2']],
      [2, ['t3', 't4']],
      [4, ['t5', 't6']],
    ]);
  });
});

describe('summarizeToolGroup', () => {
  test('统计次数、按频次列出前 3 类工具名、警告数、总耗时与时间范围', () => {
    const entries: ToolEntry[] = [
      tool('t1', { toolName: 'Read', durationMs: 200, ts: T0 }),
      tool('t2', { toolName: 'Grep', durationMs: 300, ts: T0 + 1_000 }),
      tool('t3', { toolName: 'Read', durationMs: 500, ts: T0 + 2_000 }),
      tool('t4', { toolName: 'Edit', status: 'warn', durationMs: 400, ts: T0 + 3_000 }),
      tool('t5', { toolName: 'Bash', durationMs: 600, ts: T0 + 5_000, detailsOmitted: true }),
      tool('t6', { toolName: 'Read', durationMs: 100, ts: T0 + 6_000 }),
    ];
    const s = summarizeToolGroup(entries);
    expect(s.count).toBe(6);
    expect(s.warnCount).toBe(1);
    expect(s.breakdown).toBe('Read ×3 · Grep · Edit · 等 4 类');
    expect(s.totalDurationMs).toBe(2100);
    expect(s.timeRangeTitle).toBe('14:05:00 – 14:05:06 · 累计耗时 2s');
    expect(s.hasOmittedDetails).toBe(true);
  });
});
