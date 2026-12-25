/**
 * reducer 单测：对照方案 §4.3 的每条要点。事件用 a2c 形状直接构造
 * （ts/seq/dir 齐全），不经加密——reducer 不关心信封。
 */
import { describe, expect, test } from 'bun:test';
import type { AgentToClientEvent, BgTask } from '@trine/core';
import { MemoryDocStore } from './adapters.ts';
import { loadTimeline, saveTimeline } from './storage.ts';
import {
  addLocalUserEntry,
  agentSupportsBgTaskStop,
  applyEvent,
  bgRunningCount,
  bgTasksStale,
  applyMachineEvent,
  applySessionsEvent,
  emptyMachine,
  STATS_HISTORY_MAX,
  emptyTimeline,
  expireParked,
  expireParkedBySeq,
  isPendingEntry,
  markRecalling,
  markSendingAsFailed,
  mergeHistory,
  nextParkedExpiry,
  reconcileSubagent,
  setLocalStatus,
  setUserAttachment,
  transitionLocalStatus,
  type Timeline,
  type UserEntry,
} from './reducer.ts';

type Body = { [K in AgentToClientEvent['type']]: Omit<Extract<AgentToClientEvent, { type: K }>, 'ts' | 'seq' | 'dir'> }[AgentToClientEvent['type']];

let seqCounter = 0;
function ev(body: Body, seq?: number): AgentToClientEvent {
  const s = seq ?? ++seqCounter;
  return { ...body, ts: 1_000 + s, seq: s, dir: 'a2c' } as AgentToClientEvent;
}
const S = { sessionId: 's1' } as const;

function apply(tl: Timeline, ...events: AgentToClientEvent[]): Timeline {
  return events.reduce((acc, e) => applyEvent(acc, e), tl);
}

describe('reducer · assistant 流', () => {
  test('delta 按 messageId 原地追加；thinking.start 在首个 delta 后隐藏；done 终态覆盖；done 后的 delta 忽略', () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'thinking.start', ...S, messageId: 'm1' }),
    );
    expect(tl.entries).toEqual([expect.objectContaining({ kind: 'assistant', id: 'm1', thinking: true, text: '' })]);
    tl = apply(tl, ev({ type: 'assistant.delta', ...S, messageId: 'm1', text: 'Hel' }), ev({ type: 'assistant.delta', ...S, messageId: 'm1', text: 'lo' }));
    expect(tl.entries).toHaveLength(1);
    expect(tl.entries[0]).toMatchObject({ text: 'Hello', thinking: false, done: false });
    tl = apply(tl, ev({ type: 'assistant.done', ...S, messageId: 'm1', text: 'Hello!' }));
    expect(tl.entries[0]).toMatchObject({ text: 'Hello!', done: true });
    tl = apply(tl, ev({ type: 'assistant.delta', ...S, messageId: 'm1', text: 'late' }));
    expect(tl.entries[0]).toMatchObject({ text: 'Hello!' });
    // 另一个 messageId 是另一条
    tl = apply(tl, ev({ type: 'assistant.delta', ...S, messageId: 'm2', text: 'x' }));
    expect(tl.entries).toHaveLength(2);
    expect(tl.lastAppliedSeq).toBe(seqCounter);
  });
});

describe('reducer · user.message 判别', () => {
  test('带 clientMsgId 且命中本地条目 → 升级 confirmed（沿用本地 id，记 messageId 与 seq）', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u1', clientMsgId: 'c1', text: 'hi' }, 7));
    expect(tl.entries).toHaveLength(1);
    expect(tl.entries[0]).toMatchObject({ kind: 'user', id: 'c1', local: true, status: 'confirmed', messageId: 'u1', seq: 7 });
  });

  test('确认时 ts 换成 agent 帧的时间（统一时钟，时间线时刻不错位）', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = apply(tl, { ...ev({ type: 'user.message', ...S, messageId: 'u1', clientMsgId: 'c1', text: 'hi' }, 7), ts: 5000 });
    expect(tl.entries[0]?.ts).toBe(5000);
  });

  test('刷新时没有回执，补发给出确切确认后移出失败托盘并恢复对话顺序', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: '继续', ts: 1 });
    tl = markSendingAsFailed(tl);
    tl = apply(tl, ev({ type: 'assistant.done', ...S, messageId: 'prior', text: '上轮' }, 3));
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: '继续' }, 4));
    expect(tl.entries.map(e => e.id)).toEqual(['prior', 'c1']);
    expect(tl.entries[1]).toMatchObject({ status: 'confirmed', seq: 4 });
    expect(tl.entries[1]).not.toHaveProperty('failReason');
  });

  test('带 clientMsgId 但不命中（别的设备发的）→ 追加为非本地条目', () => {
    const tl = apply(emptyTimeline(), ev({ type: 'user.message', ...S, messageId: 'u2', clientMsgId: 'other-device-msg', text: 'yo' }));
    expect(tl.entries).toEqual([expect.objectContaining({ kind: 'user', id: 'u2', local: false, text: 'yo' })]);
  });

  test('不带 clientMsgId → 追加；同 messageId 重复应用不重复', () => {
    let tl = apply(emptyTimeline(), ev({ type: 'user.message', ...S, messageId: 'u3', text: 'a' }, 3));
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u3', text: 'a' }, 3));
    expect(tl.entries).toHaveLength(1);
  });
});

describe('reducer · tool / permission 原地更新', () => {
  test('tool.start/end 按 toolUseId 合并；end 先于 start 也能落', () => {
    let tl = apply(emptyTimeline(), ev({ type: 'tool.start', ...S, toolUseId: 't1', toolName: 'Bash', argSummary: 'ls' }));
    tl = apply(tl, ev({ type: 'tool.end', ...S, toolUseId: 't1', status: 'ok', durationMs: 5, resultSummary: '✓', outputPreview: 'a\nb' }));
    expect(tl.entries).toEqual([expect.objectContaining({ kind: 'tool', toolName: 'Bash', status: 'ok', outputPreview: 'a\nb' })]);
    tl = apply(tl, ev({ type: 'tool.end', ...S, toolUseId: 't2', status: 'error', durationMs: 1, resultSummary: '✗' }));
    expect(tl.entries[1]).toMatchObject({ kind: 'tool', id: 't2', toolName: '?', status: 'error' });
  });

  test('subagent 信息：start / end / 重发 start 按字段合并，结果与子树保留；历史条目带上；落盘往返不丢', async () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'tool.start', ...S, toolUseId: 'a1', toolName: 'Agent', argSummary: 'd', subagent: { agentType: 'Explore' } }),
      ev({ type: 'tool.end', ...S, toolUseId: 'a1', status: 'ok', durationMs: 1, resultSummary: '✓ 后台子 agent 已启动', subagent: { background: true } }),
    );
    expect(tl.entries[0]).toMatchObject({ status: 'ok', subagent: { agentType: 'Explore', background: true } });
    tl = apply(tl, ev({ type: 'tool.end', ...S, toolUseId: 'a1', status: 'ok', durationMs: 9, resultSummary: '✓ 2 次', subagent: { background: true, state: 'completed' } }));
    expect(tl.entries[0]).toMatchObject({ resultSummary: '✓ 2 次', subagent: { agentType: 'Explore', background: true, state: 'completed' } });
    // Codex：重发 tool.start 只为更新子 agent 状态，调用结果不动
    tl = apply(
      tl,
      ev({ type: 'tool.start', ...S, toolUseId: 'x1', toolName: 'SubAgent', argSummary: 'task' }),
      ev({ type: 'tool.end', ...S, toolUseId: 'x1', status: 'ok', durationMs: 1, resultSummary: '已派生' }),
      ev({ type: 'tool.start', ...S, toolUseId: 'x1', toolName: 'SubAgent', argSummary: 'task', subagent: { state: 'running', nickname: 'n' } }),
      ev({ type: 'tool.start', ...S, toolUseId: 'x1', toolName: 'SubAgent', argSummary: 'task', subagent: { state: 'completed' } }),
    );
    expect(tl.entries[1]).toMatchObject({ status: 'ok', resultSummary: '已派生', subagent: { state: 'completed', nickname: 'n' } });
    tl = mergeHistory(tl, {
      items: [{ kind: 'tool', id: 'h1', toolName: 'Agent', argSummary: 'old', status: 'ok', subagent: { background: true, state: 'unknown' }, ts: 1 }],
      hasMore: false,
    });
    expect(tl.entries[0]).toMatchObject({ id: 'h1', subagent: { state: 'unknown' } });
    const store = new MemoryDocStore();
    await saveTimeline(store, 'm/s1', tl);
    const loaded = await loadTimeline(store, 'm/s1');
    expect(loaded?.entries.find((e) => e.id === 'x1')).toMatchObject({ subagent: { state: 'completed', nickname: 'n' } });
  });

  test('评审 中7：历史对账已有卡片的子 agent 状态（缓存里的运行中被修正）；最终状态不被改回；无变化原样返回', () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'tool.start', ...S, toolUseId: 'x1', toolName: 'SubAgent', argSummary: 't', subagent: { state: 'running', agentId: 'c1' } }),
      ev({ type: 'tool.start', ...S, toolUseId: 'x2', toolName: 'SubAgent', argSummary: 't', subagent: { state: 'completed' } }),
    );
    const page = {
      items: [
        { kind: 'tool' as const, id: 'x1', toolName: 'SubAgent', argSummary: 't', subagent: { state: 'unknown' as const, nickname: 'n' }, ts: 1 },
        { kind: 'tool' as const, id: 'x2', toolName: 'SubAgent', argSummary: 't', subagent: { state: 'unknown' as const }, ts: 1 },
      ],
      hasMore: false,
    };
    tl = mergeHistory(tl, page);
    expect(tl.entries[0]).toMatchObject({ subagent: { state: 'unknown', nickname: 'n', agentId: 'c1' } });
    expect(tl.entries[1]).toMatchObject({ subagent: { state: 'completed' } });
    expect(mergeHistory(tl, page)).toBe(tl);
    expect(reconcileSubagent({ state: 'running' }, { state: 'completed' })).toEqual({ subagent: { state: 'completed' }, adoptResult: true });
    expect(reconcileSubagent({ state: 'ended' }, { state: 'failed' })).toEqual({ subagent: { state: 'failed' }, adoptResult: true });
  });

  test('复审 新中2：明确结果不被降级成 ended / unknown；ended 不被 unknown 覆盖', () => {
    expect(reconcileSubagent({ state: 'failed' }, { state: 'ended' })).toBeUndefined();
    expect(reconcileSubagent({ state: 'completed' }, { state: 'unknown' })).toBeUndefined();
    expect(reconcileSubagent({ state: 'completed' }, { state: 'failed' })).toBeUndefined();
    expect(reconcileSubagent({ state: 'ended' }, { state: 'unknown' })).toBeUndefined();
    expect(reconcileSubagent({ state: 'unknown' }, { state: 'ended' })).toEqual({ subagent: { state: 'ended' }, adoptResult: false });
  });

  test('复审 新中3：历史把已有卡升级成明确结果时，摘要 / 报告 / 耗时一起更新；不升级时不动', () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'tool.start', ...S, toolUseId: 'a1', toolName: 'Agent', argSummary: 'd' }),
      ev({ type: 'tool.end', ...S, toolUseId: 'a1', status: 'ok', durationMs: 5, resultSummary: '✓ 后台子 agent 已启动', subagent: { background: true } }),
      ev({ type: 'tool.start', ...S, toolUseId: 'a2', toolName: 'Agent', argSummary: 'd' }),
      ev({ type: 'tool.end', ...S, toolUseId: 'a2', status: 'error', durationMs: 7, resultSummary: '✗ 子 agent 失败', subagent: { background: true, state: 'failed' } }),
    );
    tl = mergeHistory(tl, {
      items: [
        { kind: 'tool', id: 'a1', toolName: 'Agent', argSummary: 'd', status: 'ok', durationMs: 9000, resultSummary: '✓ 2 次工具调用 · 9.0s', outputPreview: '报告', subagent: { background: true, state: 'completed' }, ts: 1 },
        { kind: 'tool', id: 'a2', toolName: 'Agent', argSummary: 'd', status: 'ok', resultSummary: '✓ 后台子 agent 已启动', subagent: { background: true, state: 'ended' }, ts: 1 },
      ],
      hasMore: false,
    });
    expect(tl.entries[0]).toMatchObject({ status: 'ok', resultSummary: '✓ 2 次工具调用 · 9.0s', outputPreview: '报告', durationMs: 9000, subagent: { state: 'completed' } });
    expect(tl.entries[1]).toMatchObject({ status: 'error', resultSummary: '✗ 子 agent 失败', durationMs: 7, subagent: { state: 'failed' } });
  });

  test('评审 中8：子 thread 来源（subagentId）进条目', () => {
    const tl = apply(emptyTimeline(), ev({ type: 'permission.request', ...S, requestId: 'r', toolName: 'Shell', input: {}, requestedAt: 1, subagentId: 'thread-abc12345' }));
    expect(tl.entries[0]).toMatchObject({ kind: 'permission', subagentId: 'thread-abc12345' });
  });

  test('permission.request 同 requestId 幂等；resolved 后重发不回退 pending；invalidated 不覆盖 resolved', () => {
    const req = ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'Bash', input: { command: 'rm x' }, requestedAt: 1 });
    let tl = apply(emptyTimeline(), req, req);
    expect(tl.entries).toHaveLength(1);
    tl = apply(tl, ev({ type: 'permission.resolved', ...S, requestId: 'r1', verdict: 'allow', resolvedBy: 'phone' }));
    expect(tl.entries[0]).toMatchObject({ state: 'resolved', verdict: 'allow', resolvedBy: 'phone' });
    // 重连重发同 requestId
    tl = apply(tl, ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'Bash', input: {}, requestedAt: 1 }));
    expect(tl.entries[0]).toMatchObject({ state: 'resolved' });
    tl = apply(tl, ev({ type: 'permission.invalidated', ...S, requestId: 'r1', reason: 'restart' }));
    expect(tl.entries[0]).toMatchObject({ state: 'resolved' });
    // 未决的可以失效
    tl = apply(tl, ev({ type: 'permission.request', ...S, requestId: 'r2', toolName: 'Edit', input: {}, requestedAt: 2 }));
    tl = apply(tl, ev({ type: 'permission.invalidated', ...S, requestId: 'r2', reason: 'stopped' }));
    expect(tl.entries[1]).toMatchObject({ id: 'r2', state: 'invalidated', reason: 'stopped' });
  });

  test('permission.resolved 的 updatedInput 落进 approvedInput，原始 input 保留（验收 5）', () => {
    const original = { command: 'rm -rf /tmp/x' };
    const approved = { command: 'ls -la /tmp/x' };
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'Bash', input: original, requestedAt: 1 }),
    );
    tl = apply(
      tl,
      ev({ type: 'permission.resolved', ...S, requestId: 'r1', verdict: 'allow', updatedInput: approved }),
    );
    // 两者都要留着：卡片要能说清「请求的是这个、实际批的是那个」
    expect(tl.entries[0]).toMatchObject({ state: 'resolved', input: original, approvedInput: approved });
  });

  test('没有 updatedInput（没改参数 / 旧 agent）时不写 approvedInput', () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'Bash', input: { command: 'ls' }, requestedAt: 1 }),
    );
    tl = apply(tl, ev({ type: 'permission.resolved', ...S, requestId: 'r1', verdict: 'allow' }));
    expect(tl.entries[0]).not.toHaveProperty('approvedInput');
  });

  test('approvedInput 真的落盘并能读回来（刷新后仍在）', async () => {
    const approved = { command: 'ls -la', nested: { a: [1, 2] } };
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'Bash', input: { command: 'rm' }, requestedAt: 1 }),
    );
    tl = apply(tl, ev({ type: 'permission.resolved', ...S, requestId: 'r1', verdict: 'allow', updatedInput: approved }));
    // 走真正的落盘路径（zod 校验 + 结构化克隆），不是手搓 JSON round-trip
    const docs = new MemoryDocStore();
    await saveTimeline(docs, 'mbp/s1', tl);
    const loaded = await loadTimeline(docs, 'mbp/s1');
    expect(loaded?.entries[0]).toMatchObject({ approvedInput: approved });
  });

  test('permission.resolved 的 message / setMode 落进 denyMessage / approvedMode，并能落盘读回', async () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'permission.request', ...S, requestId: 'r1', toolName: 'ExitPlanMode', input: { plan: 'p' }, requestedAt: 1 }),
    );
    tl = apply(
      tl,
      ev({ type: 'permission.request', ...S, requestId: 'r2', toolName: 'ExitPlanMode', input: { plan: 'q' }, requestedAt: 2 }),
    );
    tl = apply(tl, ev({ type: 'permission.resolved', ...S, requestId: 'r1', verdict: 'deny', message: '先补测试' }));
    tl = apply(tl, ev({ type: 'permission.resolved', ...S, requestId: 'r2', verdict: 'allow', setMode: 'acceptEdits' }));
    expect(tl.entries[0]).toMatchObject({ verdict: 'deny', denyMessage: '先补测试' });
    expect(tl.entries[0]).not.toHaveProperty('approvedMode');
    expect(tl.entries[1]).toMatchObject({ verdict: 'allow', approvedMode: 'acceptEdits' });
    expect(tl.entries[1]).not.toHaveProperty('denyMessage');
    const docs = new MemoryDocStore();
    await saveTimeline(docs, 'mbp/s1', tl);
    const loaded = await loadTimeline(docs, 'mbp/s1');
    expect(loaded?.entries[0]).toMatchObject({ denyMessage: '先补测试' });
    expect(loaded?.entries[1]).toMatchObject({ approvedMode: 'acceptEdits' });
  });
});

describe('reducer · 运行状态与错误', () => {
  test('heartbeat 只更新快照；run.state 进时间线并更新 state；run.done / error.transient 追加；同事件两次只落一条', () => {
    const hb = ev({ type: 'run.heartbeat', ...S, runElapsedMs: 100, silentMs: 5, phase: 'run' });
    let tl = apply(emptyTimeline(), hb);
    expect(tl.entries).toHaveLength(0);
    expect(tl.heartbeat).toMatchObject({ runElapsedMs: 100, phase: 'run' });
    const running = ev({ type: 'run.state', ...S, state: 'running' });
    tl = apply(tl, running, running);
    expect(tl.entries).toHaveLength(1);
    expect(tl.state).toBe('running');
    tl = apply(tl, ev({ type: 'error.transient', ...S, attempt: 2, reason: 'rate limit' }));
    tl = apply(tl, ev({ type: 'run.done', ...S, durationMs: 9, costUsd: 0.01, toolCount: 1, permissionCount: 0 }));
    tl = apply(tl, ev({ type: 'run.state', ...S, state: 'idle' }));
    expect(tl.entries.map((e) => e.kind)).toEqual(['run_state', 'error', 'run_done', 'run_state']);
    expect(tl.state).toBe('idle');
    // 运行结束后心跳快照清掉
    expect(tl.heartbeat).toBeNull();
  });

  test('error.fatal 有 sessionId → 会话时间线卡片（含 retryAt）；无 sessionId → 不进时间线，进机器级错误', () => {
    const tl = apply(emptyTimeline(), ev({ type: 'error.fatal', ...S, kind: 'quota', message: 'quota', retryAt: 99 }));
    expect(tl.entries).toEqual([expect.objectContaining({ kind: 'error', level: 'fatal', errorKind: 'quota', retryAt: 99 })]);

    const machineFatal = ev({ type: 'error.fatal', kind: 'other', message: '出站序号自愈失败' });
    expect(applyEvent(emptyTimeline(), machineFatal).entries).toHaveLength(0);
    const m = applyMachineEvent(emptyMachine('mbp'), machineFatal);
    expect(m.lastError).toMatchObject({ kind: 'other', message: '出站序号自愈失败' });
    // 会话级 fatal 不进机器级
    expect(applyMachineEvent(emptyMachine('mbp'), ev({ type: 'error.fatal', ...S, kind: 'auth', message: 'x' })).lastError).toBeNull();
  });
});

describe('reducer · 排队消息（agent ≥ 0.15.0 出队才回显）', () => {
  const users = (tl: Timeline) => tl.entries.filter((e): e is UserEntry => e.kind === 'user');
  const kinds = (tl: Timeline) => tl.entries.map((e) => (e.kind === 'user' ? `user:${e.id}` : e.kind));

  test('排队中的条目在出队回显时移到时间线末尾（它前面那轮的回复之后）', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: '一', ts: 1 });
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: '一' }));
    tl = addLocalUserEntry(tl, { clientMsgId: 'c2', text: '二', ts: 2 });
    tl = apply(tl, ev({ type: 'input.queued', ...S, clientMsgId: 'c2' }));
    // 第一轮的回复在 c2 入队之后才到，追加在它后面
    tl = apply(tl, ev({ type: 'assistant.done', ...S, messageId: 'a1', text: '回复一' }));
    expect(kinds(tl)).toEqual(['user:c1', 'user:c2', 'assistant']);
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c2', clientMsgId: 'c2', text: '二' }));
    expect(kinds(tl)).toEqual(['user:c1', 'assistant', 'user:c2']);
    expect(users(tl)[1]).toMatchObject({ status: 'confirmed', ts: tl.entries[2]!.ts });
  });

  test('sending 的确认也挪到末尾：上一轮快结束时发出、到 agent 时已空闲直接执行的', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: '问题 B', ts: 1 });
    // 上一轮最后的回复在 B 发出之后才到，追加在 B 后面；agent 收到 B 时已空闲，没有 input.queued
    tl = apply(tl, ev({ type: 'assistant.done', ...S, messageId: 'a0', text: '回复 A' }));
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: '问题 B' }));
    expect(kinds(tl)).toEqual(['assistant', 'user:c1']);
  });

  test('input.cancelled：recalled 删条目；stopped / closed 进 cancelled 终态', () => {
    let tl = emptyTimeline();
    for (const id of ['c1', 'c2', 'c3']) {
      tl = addLocalUserEntry(tl, { clientMsgId: id, text: id, ts: 1 });
      tl = apply(tl, ev({ type: 'input.queued', ...S, clientMsgId: id }));
    }
    tl = markRecalling(tl, 'c1', 5, true);
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'c1', reason: 'recalled' }));
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'c2', reason: 'stopped' }));
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'c3', reason: 'closed' }));
    expect(users(tl).map((e) => [e.id, e.status, e.failReason])).toEqual([
      ['c2', 'cancelled', '已停止，未发送'],
      ['c3', 'cancelled', '会话关闭，未发送'],
    ]);
    // 终态：后到的 queued / 重复的 cancelled 都不动它
    const before = tl;
    tl = apply(tl, ev({ type: 'input.queued', ...S, clientMsgId: 'c2' }));
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'c2', reason: 'recalled' }));
    expect(users(tl)).toEqual(users(before));
  });

  test('input.cancelled 不碰已确认的、别的设备的条目（没有本地条目就只推进 seq）', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: 'hi' }));
    const confirmed = tl.entries;
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'c1', reason: 'recalled' }, 77));
    expect(tl.entries).toEqual(confirmed);
    tl = apply(tl, ev({ type: 'input.cancelled', ...S, clientMsgId: 'other', reason: 'stopped' }, 78));
    expect(tl.entries).toEqual(confirmed);
    expect(tl.lastAppliedSeq).toBe(78);
  });

  test('isPendingEntry：没进入对话的本设备消息；sending 只在运行中算', () => {
    const u = (status: UserEntry['status'], local = true): UserEntry => ({ kind: 'user', id: 'x', text: 't', local, status, seq: 0, ts: 0 });
    for (const status of ['queued', 'parked', 'cancelled', 'expired', 'failed'] as const) {
      expect(isPendingEntry(u(status), false)).toBe(true);
    }
    expect(isPendingEntry(u('sending'), true)).toBe(true);
    expect(isPendingEntry(u('sending'), false)).toBe(false);
    expect(isPendingEntry(u('confirmed'), true)).toBe(false);
    expect(isPendingEntry(u('recalled'), true)).toBe(false);
    expect(isPendingEntry(u(undefined, false), true)).toBe(false);
  });
});

describe('reducer · 本地条目状态机不可倒退', () => {
  const status = (tl: Timeline, id = 'c1') => (tl.entries.find((e) => e.kind === 'user' && e.id === id) as UserEntry).status;

  test('sending → queued → confirmed；confirmed 后再来的 input.queued 不回退', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    expect(status(tl)).toBe('sending');
    tl = apply(tl, ev({ type: 'input.queued', ...S, clientMsgId: 'c1' }));
    expect(status(tl)).toBe('queued');
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u1', clientMsgId: 'c1', text: 'hi' }));
    expect(status(tl)).toBe('confirmed');
    tl = apply(tl, ev({ type: 'input.queued', ...S, clientMsgId: 'c1' }));
    expect(status(tl)).toBe('confirmed');
  });

  test('sending → parked → expired；expired 后的回显不覆盖终态', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = setLocalStatus(tl, 'c1', 'parked', { parkedSeq: 12, expiresAt: 500 });
    expect(tl.entries[0]).toMatchObject({ status: 'parked', parkedSeq: 12, expiresAt: 500 });
    expect(nextParkedExpiry(tl)).toBe(500);
    tl = expireParked(tl, 499);
    expect(status(tl)).toBe('parked');
    tl = expireParked(tl, 500);
    expect(status(tl)).toBe('expired');
    expect(nextParkedExpiry(tl)).toBeNull();
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u1', clientMsgId: 'c1', text: 'hi' }));
    expect(status(tl)).toBe('expired');
  });

  test('park.expired 按 parkedSeq 找条目；parked → confirmed（agent 上线投递后回显）', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'a', ts: 1 });
    tl = addLocalUserEntry(tl, { clientMsgId: 'c2', text: 'b', ts: 2 });
    tl = setLocalStatus(tl, 'c1', 'parked', { parkedSeq: 3, expiresAt: 9e12 });
    tl = setLocalStatus(tl, 'c2', 'parked', { parkedSeq: 4, expiresAt: 9e12 });
    tl = expireParkedBySeq(tl, 3);
    expect(status(tl, 'c1')).toBe('expired');
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u2', clientMsgId: 'c2', text: 'b' }));
    expect(status(tl, 'c2')).toBe('confirmed');
  });

  test('failed 是终态；重发（addLocalUserEntry 同 clientMsgId）把 failed 复位为 sending，confirmed 的不动', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = setLocalStatus(tl, 'c1', 'failed', { failReason: 'quota' });
    tl = setLocalStatus(tl, 'c1', 'queued');
    expect(status(tl)).toBe('failed');
    tl = addLocalUserEntry(tl, { clientMsgId: 'c1', text: 'hi', ts: 2 });
    expect(status(tl)).toBe('sending');
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'u1', clientMsgId: 'c1', text: 'hi' }));
    tl = addLocalUserEntry(tl, { clientMsgId: 'c1', text: 'hi', ts: 3 });
    expect(status(tl)).toBe('confirmed');
    expect(tl.entries).toHaveLength(1);
  });

  test('加载时残留 sending 一律 failed；transitionLocalStatus 终态判定', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1 });
    tl = addLocalUserEntry(tl, { clientMsgId: 'c2', text: 'yo', ts: 1 });
    tl = setLocalStatus(tl, 'c2', 'queued');
    tl = markSendingAsFailed(tl);
    expect(status(tl, 'c1')).toBe('failed');
    expect(status(tl, 'c2')).toBe('queued');
    for (const terminal of ['confirmed', 'expired', 'failed'] as const) {
      expect(transitionLocalStatus(terminal, 'sending')).toBe(terminal);
      expect(transitionLocalStatus(terminal, 'queued')).toBe(terminal);
    }
    expect(transitionLocalStatus('sending', 'parked')).toBe('parked');
    expect(transitionLocalStatus('parked', 'confirmed')).toBe('confirmed');
  });
});

describe('reducer · sessions / machine / prefs', () => {
  const meta = (sessionId: string, state: 'idle' | 'running' = 'idle') => ({
    sessionId,
    title: sessionId,
    state,
    lastActivityAt: 10,
    cwd: '/tmp',
    model: 'm',
    permissionMode: 'default' as const,
    costUsd: 0,
  });

  test('list.response 全量覆盖；created/updated/create.response 幂等合并；run.state 更新状态', () => {
    let s = applySessionsEvent({}, ev({ type: 'session.list.response', reqId: 'q', sessions: [meta('a'), meta('b')] }));
    expect(Object.keys(s)).toEqual(['a', 'b']);
    s = applySessionsEvent(s, ev({ type: 'session.created', session: meta('c') }));
    s = applySessionsEvent(s, ev({ type: 'session.create.response', reqId: 'q2', session: meta('c') }));
    expect(Object.keys(s)).toEqual(['a', 'b', 'c']);
    s = applySessionsEvent(s, ev({ type: 'run.state', sessionId: 'a', state: 'running' }));
    expect(s['a']).toMatchObject({ state: 'running' });
    s = applySessionsEvent(s, ev({ type: 'session.list.response', reqId: 'q3', sessions: [meta('a')] }));
    expect(Object.keys(s)).toEqual(['a']);
  });

  test('session.removed 删条目；mutate.response 的 deleted 视同删除，其他应答不动列表', () => {
    let s = applySessionsEvent({}, ev({ type: 'session.list.response', reqId: 'q', sessions: [meta('a'), meta('b'), meta('c')] }));
    s = applySessionsEvent(s, ev({ type: 'session.removed', targetSessionId: 'a' }));
    expect(Object.keys(s)).toEqual(['b', 'c']);
    // 不认识的 id：原样返回（引用不变，client 据此不触发落盘/emit）
    expect(applySessionsEvent(s, ev({ type: 'session.removed', targetSessionId: 'zzz' }))).toBe(s);
    const busy = ev({ type: 'session.mutate.response', reqId: 'r1', targetSessionId: 'b', ok: false, error: { code: 'busy', message: '忙' } });
    expect(applySessionsEvent(s, busy)).toBe(s);
    expect(applySessionsEvent(s, ev({ type: 'session.mutate.response', reqId: 'r2', targetSessionId: 'b', ok: true }))).toBe(s);
    s = applySessionsEvent(s, ev({ type: 'session.mutate.response', reqId: 'r3', targetSessionId: 'b', ok: false, error: { code: 'deleted', message: '已删' } }));
    expect(Object.keys(s)).toEqual(['c']);
  });

  test('run.state → running 本地取消归档（agent 的 session.updated 到之前不再藏在归档视图）', () => {
    let s = applySessionsEvent({}, ev({ type: 'session.updated', session: { ...meta('a'), archived: true, archivedAt: 5 } }));
    s = applySessionsEvent(s, ev({ type: 'run.state', sessionId: 'a', state: 'waiting_permission' }));
    expect(s['a']?.archived).toBe(true);
    s = applySessionsEvent(s, ev({ type: 'run.state', sessionId: 'a', state: 'running' }));
    expect(s['a']).toMatchObject({ state: 'running' });
    expect(s['a']?.archived).toBeUndefined();
    expect(s['a']?.archivedAt).toBeUndefined();
  });

  test('machine.info / cwd.* 存机器；knownModels 并集保序', () => {
    let m = applyMachineEvent(emptyMachine('mbp'), ev({ type: 'machine.info', info: { name: 'MBP', platform: 'darwin', osVersion: '25', agentVersion: '0.1', claudeVersion: '2', activeSessionCount: 1 } }));
    expect(m.name).toBe('MBP');
    m = applyMachineEvent(m, ev({ type: 'cwd.updated', favorites: ['/a'], defaultCwd: '/a' }));
    expect(m.cwd).toEqual({ favorites: ['/a'], defaultCwd: '/a' });
    m = applyMachineEvent(m, ev({ type: 'cwd.updated', favorites: ['/a'], defaultCwd: '/a', pinned: { '/a': 5 } }));
    expect(m.cwd).toEqual({ favorites: ['/a'], defaultCwd: '/a', pinned: { '/a': 5 } });
    m = applyMachineEvent(m, ev({ type: 'cwd.list.response', reqId: 'q', favorites: [], defaultCwd: '/', pinned: { '/a': 5, '/b': 6 }, pinOrder: ['/a', '/b'] }));
    expect(m.cwd).toEqual({ favorites: [], defaultCwd: '/', pinned: { '/a': 5, '/b': 6 }, pinOrder: ['/a', '/b'] });
    // 旧 agent 的快照不带 pinOrder：整份替换，顺序跟着消失（退回时间序）
    m = applyMachineEvent(m, ev({ type: 'cwd.updated', favorites: [], defaultCwd: '/', pinned: { '/a': 5 } }));
    expect(m.cwd?.pinOrder).toBeUndefined();
  });

  test('machine.stats：存最新与历史（限条数），晚到的旧快照忽略', () => {
    let m = emptyMachine('mbp');
    for (let at = 1; at <= STATS_HISTORY_MAX + 5; at++) m = applyMachineEvent(m, ev({ type: 'machine.stats', stats: { at } }));
    expect(m.stats).toEqual({ at: STATS_HISTORY_MAX + 5 });
    expect(m.statsHistory).toHaveLength(STATS_HISTORY_MAX);
    expect(m.statsHistory[0]).toEqual({ at: 6 });
    const same = applyMachineEvent(m, ev({ type: 'machine.stats', reqId: 'q', stats: { at: 3 } }));
    expect(same).toBe(m);
  });
});

describe('reducer · 后台任务（background-tasks）', () => {
  const task = (over: Partial<BgTask> = {}): BgTask => ({
    taskId: 't1',
    kind: 'bash',
    description: 'sleep 25',
    status: 'running',
    startedAt: 1_000,
    ...over,
  });

  test('bgtask.snapshot 整份替换 timeline.bgTasks 并推进游标；不进 entries', () => {
    let tl = apply(emptyTimeline(), ev({ type: 'bgtask.snapshot', ...S, tasks: [task()] }, 1));
    expect(tl.bgTasks).toEqual([task()]);
    expect(tl.entries).toHaveLength(0);
    expect(tl.lastAppliedSeq).toBe(1);
    // 下一帧是全量：旧条目不保留
    tl = apply(tl, ev({ type: 'bgtask.snapshot', ...S, tasks: [task({ taskId: 't2', status: 'completed', endedAt: 2_000, summary: 'ok' })] }, 2));
    expect(tl.bgTasks!.map((t) => t.taskId)).toEqual(['t2']);
    expect(bgRunningCount(tl.bgTasks)).toBe(0);
    tl = apply(tl, ev({ type: 'bgtask.snapshot', ...S, tasks: [] }, 3));
    expect(tl.bgTasks).toEqual([]);
    expect(bgRunningCount(undefined)).toBe(0);
    expect(bgRunningCount([task(), task({ taskId: 'x', status: 'failed' })])).toBe(1);
  });

  test('run.state running 带 detail（自发轮标记）照常进时间线，state 仍是 running', () => {
    const tl = apply(
      emptyTimeline(),
      ev({ type: 'run.state', ...S, state: 'running' }),
      ev({ type: 'run.state', ...S, state: 'running', detail: '后台任务“x”已完成' }),
    );
    expect(tl.entries).toHaveLength(2);
    expect(tl.entries[1]).toMatchObject({ kind: 'run_state', state: 'running', detail: '后台任务“x”已完成' });
    expect(tl.state).toBe('running');
  });

  test('agentSupportsBgTaskStop：≥ 0.7.0 才支持', () => {
    expect(agentSupportsBgTaskStop('0.7.0')).toBe(true);
    expect(agentSupportsBgTaskStop('1.0.0')).toBe(true);
    expect(agentSupportsBgTaskStop('0.6.0')).toBe(false);
    expect(agentSupportsBgTaskStop('0.6.9')).toBe(false);
    expect(agentSupportsBgTaskStop(undefined)).toBe(false);
    expect(agentSupportsBgTaskStop('garbage')).toBe(false);
  });

  test('bgTasks 随时间线落盘并读回', async () => {
    const docs = new MemoryDocStore();
    const tl = apply(emptyTimeline(), ev({ type: 'bgtask.snapshot', ...S, tasks: [task({ status: 'completed', endedAt: 5, summary: 'done' })] }));
    await saveTimeline(docs, 'm/s', tl);
    const loaded = await loadTimeline(docs, 'm/s');
    expect(loaded?.bgTasks).toEqual(tl.bgTasks);
    // 没收到过快照的时间线读回来也没有这个字段
    await saveTimeline(docs, 'm/t', emptyTimeline());
    expect((await loadTimeline(docs, 'm/t'))?.bgTasks).toBeUndefined();
  });

  test('bgTasksStale（评审 M2）：agent ≥ 0.7.0 且 meta 说没有在跑、快照却有 running → 陈旧；其余情形不下结论', () => {
    const running = [task()];
    expect(bgTasksStale({ bgTasks: running, meta: { bgRunning: undefined }, agentVersion: '0.7.0' })).toBe(true);
    expect(bgTasksStale({ bgTasks: running, meta: {}, agentVersion: '1.2.0' })).toBe(true);
    expect(bgTasksStale({ bgTasks: running, meta: { bgRunning: 0 }, agentVersion: '0.7.0' })).toBe(true);
    // agent 说有在跑 → 不陈旧
    expect(bgTasksStale({ bgTasks: running, meta: { bgRunning: 1 }, agentVersion: '0.7.0' })).toBe(false);
    // meta 还没拿到 / 旧 agent（不发 bgRunning，缺省不能当 0）/ 快照里本来就没有 running → 不陈旧
    expect(bgTasksStale({ bgTasks: running, meta: undefined, agentVersion: '0.7.0' })).toBe(false);
    expect(bgTasksStale({ bgTasks: running, meta: {}, agentVersion: '0.6.0' })).toBe(false);
    expect(bgTasksStale({ bgTasks: [task({ status: 'completed' })], meta: {}, agentVersion: '0.7.0' })).toBe(false);
    expect(bgTasksStale({ bgTasks: undefined, meta: {}, agentVersion: '0.7.0' })).toBe(false);
  });
});

describe('reducer · 附件', () => {
  const ref = { name: 'a.png', mime: 'image/png', size: 3, kind: 'image' as const, blobId: 'b'.repeat(22), key: 'k'.repeat(43) };
  const fresh = { ...ref, blobId: 'n'.repeat(22) };

  test('转录先确认本地输入，保留正文和附件，落盘后迟到的无 UUID 回显只更新原位置', async () => {
    const page = { items: [
      { kind: 'user' as const, id: 'c1', text: '摘要', ts: 3 },
      { kind: 'assistant' as const, id: 'reply', text: '答复', ts: 4 },
    ], hasMore: false };
    const local = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: '完整提问', ts: 1, attachments: [ref] });
    for (const pending of [local, markSendingAsFailed(local), markRecalling(setLocalStatus(local, 'c1', 'queued'), 'c1', 2, true)]) {
      const merged = mergeHistory(pending, page);
      expect(merged.entries.map(e => e.id)).toEqual(['c1', 'reply']);
      expect(merged.entries[0]).toMatchObject({ local: true, status: 'confirmed', attachments: [ref], text: '完整提问', seq: 0, ts: 3 });
      expect(merged.entries[0]).not.toHaveProperty('recallingAt');
      expect(merged.entries[0]).not.toHaveProperty('failReason');
      expect(merged.lastAppliedSeq).toBe(0);
      expect(mergeHistory(merged, page)).toBe(merged);
      const docs = new MemoryDocStore();
      await saveTimeline(docs, 'm/s', merged);
      const restored = (await loadTimeline(docs, 'm/s'))!;
      const final = apply(restored, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: '完整提问' }, 8));
      expect(final.entries.map(e => e.id)).toEqual(['c1', 'reply']);
      expect(final.entries[0]).toMatchObject({ local: true, status: 'confirmed', attachments: [ref], seq: 8 });
    }
  });

  test('本地条目带附件；回显确认后保留，别的设备的回显也带上', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: '', ts: 1, attachments: [ref] });
    expect((tl.entries[0] as UserEntry).attachments).toEqual([ref]);
    tl = apply(tl, ev({ type: 'user.message', ...S, messageId: 'c1', clientMsgId: 'c1', text: '', attachments: [ref], uuid: 'u1' }));
    expect(tl.entries[0]).toMatchObject({ status: 'confirmed', attachments: [ref], uuid: 'u1' });

    const other = apply(emptyTimeline(), ev({ type: 'user.message', ...S, messageId: 'm9', text: 'x', attachments: [ref] }));
    expect((other.entries[0] as UserEntry).attachments).toEqual([ref]);
    // 没附件就不加字段
    expect(addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c2', text: 'x', ts: 1, attachments: [] }).entries[0]).not.toHaveProperty(
      'attachments',
    );
  });

  test('input.rejected：本地条目转 failed 并记原因；没有本地条目只推进游标', () => {
    let tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'hi', ts: 1, attachments: [ref] });
    tl = apply(tl, ev({ type: 'input.rejected', ...S, clientMsgId: 'c1', reason: '附件下载失败' }, 5));
    expect(tl.entries[0]).toMatchObject({ status: 'failed', failReason: '附件下载失败' });
    expect(tl.lastAppliedSeq).toBe(5);
    const untouched = apply(emptyTimeline(), ev({ type: 'input.rejected', ...S, clientMsgId: 'zz', reason: 'x' }, 6));
    expect(untouched.entries).toEqual([]);
  });

  test('历史条目带附件；setUserAttachment 换新引用', () => {
    let tl = mergeHistory(emptyTimeline(), {
      items: [{ kind: 'user', id: 'h1', text: '', attachments: [{ name: 'image-1.png', mime: 'image/png', size: 3, kind: 'image' }], ts: 1 }],
      hasMore: false,
    });
    expect((tl.entries[0] as UserEntry).attachments).toEqual([{ name: 'image-1.png', mime: 'image/png', size: 3, kind: 'image' }]);
    tl = setUserAttachment(tl, 'h1', 0, fresh);
    expect((tl.entries[0] as UserEntry).attachments).toEqual([fresh]);
    // 越界 / 找不到：原样返回
    expect(setUserAttachment(tl, 'h1', 3, ref)).toBe(tl);
    expect(setUserAttachment(tl, 'nope', 0, ref)).toBe(tl);
  });

  test('带附件的条目落盘再读回不丢', async () => {
    const docs = new MemoryDocStore();
    const tl = addLocalUserEntry(emptyTimeline(), { clientMsgId: 'c1', text: 'x', ts: 1, attachments: [ref] });
    await saveTimeline(docs, 'm/s', tl);
    expect(((await loadTimeline(docs, 'm/s'))?.entries[0] as UserEntry).attachments).toEqual([ref]);
  });
});

describe('reducer · 本地斜杠命令', () => {
  const done = { type: 'run.done', ...S, durationMs: 9, costUsd: 0, toolCount: 0, permissionCount: 0, turns: 0 } as const;

  test('assistant.done 的 command 记进条目；紧跟的 0 轮完成卡省略（seq 照推进）', () => {
    let tl = apply(
      emptyTimeline(),
      ev({ type: 'run.state', ...S, state: 'running' }),
      ev({ type: 'assistant.done', ...S, messageId: 'c1', text: 'Current session: 1% used', command: 'usage' }),
      ev({ type: 'run.state', ...S, state: 'idle' }),
    );
    tl = apply(tl, ev(done, 100_000));
    expect(tl.entries.find((e) => e.kind === 'assistant')).toMatchObject({ command: 'usage', done: true });
    expect(tl.entries.some((e) => e.kind === 'run_done')).toBe(false);
    expect(tl.lastAppliedSeq).toBe(100_000);
  });

  test('普通回复后的完成卡照常；命令后有工具 / 轮数的完成卡也照常', () => {
    const normal = apply(emptyTimeline(), ev({ type: 'assistant.done', ...S, messageId: 'a1', text: 'hi' }), ev(done));
    expect(normal.entries.at(-1)?.kind).toBe('run_done');
    expect(normal.entries[0]).not.toHaveProperty('command');

    const withTurns = apply(
      emptyTimeline(),
      ev({ type: 'assistant.done', ...S, messageId: 'c1', text: 'x', command: 'cost' }),
      ev({ ...done, turns: 1 }),
    );
    expect(withTurns.entries.at(-1)?.kind).toBe('run_done');
  });
});

test('CLI 标签在实时和历史消息上一致', () => {
  const live = apply(emptyTimeline(), ev({ type: 'user.message', ...S, messageId: 'id', text: 'x', origin: 'cli' }));
  const replay = mergeHistory(emptyTimeline(), { items: [{ kind: 'user', id: 'id', text: 'x', origin: 'cli', ts: 1 }], hasMore: false });
  for (const timeline of [live, replay]) expect(timeline.entries[0]).toMatchObject({ origin: 'cli' });
});

test('自主轮次只推进游标，普通完成卡不变', () => {
  const done = { type: 'run.done', ...S, durationMs: 5000, costUsd: 0, toolCount: 2, permissionCount: 0, turns: 1 } as const;
  const tl = apply(emptyTimeline(), ev({ ...done, autonomous: true }, 1), ev({ ...done, autonomous: true }, 2));
  expect(tl.entries).toHaveLength(0);
  expect(tl.lastAppliedSeq).toBe(2);
  expect(apply(tl, ev(done, 3)).entries.at(-1)?.kind).toBe('run_done');
});
