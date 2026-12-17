/**
 * TrineClient 的单元测试：假 socket + 拨表时钟，只验门面自己的逻辑
 * （同步范围、request 关联/离线拒绝、parked 映射、刷新后游标取 max）。
 * 真链路（真服务端 + echo agent）见 e2e.test.ts。
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPair, openJson, sodiumReady, type BoxKeyPair } from '@trine/core/crypto';
import type { ClientToAgentEvent, LongTaskSummary, TransportFrame } from '@trine/core';
import { MemoryDocStore, MemoryKv } from './adapters.ts';
import {
  CLAUDE_UPDATE_TIMEOUT_MS,
  MUTATE_TIMEOUT_HINT,
  REMOVED_SESSION_TTL_MS,
  RequestTimeoutError,
  SessionMutateError,
  TrineClient,
} from './client.ts';
import { ensureIdentity } from './identity.ts';
import { emptyTimeline, mergeHistory, type UserEntry } from './reducer.ts';
import { KV_PEER, loadTimeline, saveTimeline, type PeerState } from './storage.ts';
import { FakeClock, FakeSocketFactory, flushMicrotasks, sealA2c, type A2cBody } from './test-utils.ts';

let agent: BoxKeyPair;

beforeAll(async () => {
  await sodiumReady();
  agent = generateKeyPair();
});

const stubFetch = (async (input: unknown) => {
  const path = new URL(String(input)).pathname;
  if (path === '/auth/challenge') return Response.json({ challenge: 'c', expiresAt: 1 });
  if (path === '/auth/verify') return Response.json({ token: 'tok', expiresAt: 9e15 });
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

function peerWith(machines: PeerState['machines']): PeerState {
  return { v: 1, serverUrl: 'http://localhost:5173', machines };
}

async function makeClient(kv: MemoryKv, docs: MemoryDocStore, clock: FakeClock, sockets: FakeSocketFactory) {
  // 身份先建好，uuid 桩从 u1 起全留给 reqId / clientMsgId
  ensureIdentity(kv, () => 'dev');
  let n = 0;
  const client = await TrineClient.create({
    kv,
    docs,
    createSocket: sockets.create,
    clock,
    uuid: () => `u${++n}`,
    random: () => 0,
    fetchImpl: stubFetch,
    persistDebounceMs: 10,
  });
  return client;
}

/** 起一个已配对（mbp）的 client 并让连接 open */
async function connected(over: Partial<PeerState['machines'][string]> = {}, prepDocs?: (docs: MemoryDocStore) => Promise<void>) {
  const kv = new MemoryKv();
  const docs = new MemoryDocStore();
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  kv.set(KV_PEER, JSON.stringify(peerWith({ mbp: { agentBoxPubKey: agent.publicKey, pairedAt: 1, outSeq: {}, inCursors: {}, sessions: {}, ...over } })));
  if (prepDocs) await prepDocs(docs);
  const client = await makeClient(kv, docs, clock, sockets);
  const events: string[] = [];
  client.on('event', (_m, e) => void events.push(e.type));
  client.start();
  await flushMicrotasks(10);
  sockets.last.emitOpen();
  // 真服务端会紧跟着回机器级流的 sync.done（onOpen 对它发了 sinceSeq 0）
  sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
  const a2c = (body: A2cBody, seq: number, ts?: number) =>
    sealA2c(body, seq, { agentSecretKey: agent.secretKey, clientPublicKey: client.publicKeys.box }, 'mbp', client.deviceId, ts);
  return { kv, docs, clock, sockets, client, events, a2c };
}

describe('client · 历史页完整性', () => {
  const tool = {kind:'tool',id:'job',toolName:'Agent',argSummary:'work',status:'ok',ts:5} as const;
  const response = {type:'session.history.response',sessionId:'s',reqId:'history',seq:1,ts:5,dir:'a2c',hasMore:false} as const;
  const setup = () => connected({}, async docs => {
    await saveTimeline(docs,'mbp/s',mergeHistory(emptyTimeline(),{
      items:[{...tool,detailsOmitted:true},{kind:'assistant',id:'end',text:'ok',ts:5}],hasMore:true,nextBefore:'job',
    }));
  });
  test('空游标响应、缺游标、游标不前进和失败均不宣告完成，可重试', async () => {
    const {client} = await setup();
    try {
      for (const page of [
        {items:[]}, {items:[tool],hasMore:true}, {items:[tool],hasMore:true,nextBefore:'job'},
        {items:[],error:{message:'offline'}},
      ]) {
        client.request = async () => ({...response,...page});
        await expect(client.loadHistory('mbp','s',{older:true})).rejects.toThrow();
        expect(client.timeline('mbp','s').history).toEqual({hasMore:true,cursor:'job'});
      }
      client.request = async () => ({...response,items:[{...tool,id:'earlier'}]});
      await client.loadHistory('mbp','s',{older:true});
      expect(client.timeline('mbp','s').entries.map(e => e.id)).toEqual(['earlier','job','end']);
      expect(client.timeline('mbp','s').history).toEqual({hasMore:false});
    } finally { client.stop(); }
  });
  test('本地游标失去锚点时直接重新请求最新页，不向旧 Agent 发送失效 before', async () => {
    const h = await connected({}, async docs => {
      const tl = mergeHistory(emptyTimeline(), { items: [tool], hasMore: true, nextBefore: 'job' });
      await saveTimeline(docs, 'mbp/s', { ...tl, entries: [] });
    });
    try {
      h.client.request = async (_, body) => {
        expect(body).not.toHaveProperty('before');
        return { ...response, items: [tool] };
      };
      await h.client.loadHistory('mbp', 's', { older: true });
      expect(h.client.timeline('mbp', 's').entries.map(e => e.id)).toEqual(['job']);
    } finally { h.client.stop(); }
  });
  test('普通历史断链释放，保留游标，重连时拒绝旧响应且重试仍去重', async () => {
    const h = await setup();
    const read = () => h.client.loadHistory('mbp', 's', { older: true });
    const lastRequest = () => {
      const frame = h.sockets.last.sentFrames.at(-1)!;
      if (frame.type !== 'relay') throw new Error('missing request');
      return openJson({ nonce: frame.nonce, ciphertext: frame.ciphertext }, h.client.publicKeys.box, agent.secretKey) as
        { type: string; reqId: string; before?: string };
    };
    try {
      const first = read();
      const result = first.then(() => 'resolved', () => 'rejected');
      const old = lastRequest();
      expect(old.before).toBe('job');
      h.sockets.last.emitClose(1011);
      expect(h.client.isLoadingHistory('mbp', 's')).toBeFalse();
      await h.clock.advance(1000);
      const socket = h.sockets.last;
      socket.emitOpen();
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 0 });
      expect(await Promise.race([result, Promise.resolve('pending')])).toBe('rejected');
      const retry = read();
      const next = lastRequest();
      expect(next.before).toBe('job');
      expect(next.reqId).not.toBe(old.reqId);
      const respond = (reqId: string, id: string, seq: number) => socket.emitMessage(h.a2c({
        type: 'session.history.response', sessionId: 's', reqId, items: [{ ...tool, id }], hasMore: false,
      }, seq));
      respond(old.reqId, 'stale', 1);
      expect(read()).toBe(retry);
      respond(next.reqId, 'earlier', 2);
      await retry;
      expect(h.client.timeline('mbp', 's').entries.map(e => e.id)).toEqual(['earlier', 'job', 'end']);
      expect(h.client.timeline('mbp', 's').history).toEqual({ hasMore: false });
    } finally { h.client.stop(); }
  });
  test('详情断链后立即允许旧 Agent 回退，迟到响应不覆盖重试', async () => {
    const h = await setup();
    const info = { name: 'test', platform: 'darwin', osVersion: '1', agentVersion: '0.35.0',
      claudeVersion: '1', activeSessionCount: 0 } as const;
    const lastRequest = () => {
      const frame = h.sockets.last.sentFrames.at(-1)!;
      if (frame.type !== 'relay') throw new Error('missing request');
      return openJson({ nonce: frame.nonce, ciphertext: frame.ciphertext }, h.client.publicKeys.box, agent.secretKey) as
        { type: string; reqId: string };
    };
    try {
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { ...info, historyDetails: true } }, 1));
      const first = h.client.loadToolDetail('mbp', 's', 'job');
      const result = first.then(() => 'resolved', () => 'rejected');
      const old = lastRequest();
      expect(old.type).toBe('session.history.detail.request');
      h.sockets.last.emitClose(1011);
      await h.clock.advance(1000);
      const socket = h.sockets.last;
      socket.emitOpen();
      socket.emitMessage(h.a2c({ type: 'machine.info', info }, 2));
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 2 });
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 0 });
      expect(await Promise.race([result, Promise.resolve('pending')])).toBe('rejected');
      const retry = h.client.loadToolDetail('mbp', 's', 'job');
      expect(retry).not.toBe(first);
      expect(h.client.loadToolDetail('mbp', 's', 'job')).toBe(retry);
      const next = lastRequest();
      expect(next.type).toBe('session.history.request');
      socket.emitMessage(h.a2c({ type: 'session.history.detail.response', sessionId: 's', reqId: old.reqId,
        found: true, toolUseId: 'job', outputPreview: 'stale' }, 1));
      socket.emitMessage(h.a2c({ type: 'session.history.response', sessionId: 's', reqId: next.reqId,
        items: [{ ...tool, outputPreview: 'report' }], hasMore: false }, 2));
      expect(await retry).toEqual({ found: true });
      expect(h.client.timeline('mbp', 's').entries[0]).toHaveProperty('outputPreview', 'report');
      expect(h.client.timeline('mbp', 's').history).toEqual({ hasMore: true, cursor: 'job' });
    } finally { h.client.stop(); }
  });
  test('同一连接降级后立即重试，旧 promise 收尾不删除新回退请求', async () => {
    const h = await setup();
    try {
      const info = { name: 'test', platform: 'darwin', osVersion: '1', agentVersion: '0.35.0',
        claudeVersion: '1', activeSessionCount: 0 } as const;
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { ...info, historyDetails: true } }, 1));
      const old = h.client.loadToolDetail('mbp', 's', 'job');
      const rejected = old.catch(() => 'disconnected');
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info }, 2));
      const retry = h.client.loadToolDetail('mbp', 's', 'job');
      const cancelled = retry.catch(() => 'disconnected');
      expect(retry).not.toBe(old);
      expect(await rejected).toBe('disconnected');
      expect(h.client.loadToolDetail('mbp', 's', 'job')).toBe(retry);
      h.sockets.last.emitClose(1011);
      expect(await cancelled).toBe('disconnected');
    } finally { h.client.stop(); }
  });
  test('旧 Agent 回退时尾部工具已翻到更早的一页', async () => {
    const h = await connected({}, async docs => {
      await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
        items: [{ ...tool, detailsOmitted: true }], hasMore: false,
      }));
    });
    try {
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { name: 'test', platform: 'darwin',
        osVersion: '1', agentVersion: '0.35.0', claudeVersion: '1', activeSessionCount: 0 } }, 1));
      h.client.request = async (_, body) => 'before' in body && body.before === 'new'
        ? { ...response, items: [{ ...tool, outputPreview: 'report' }] }
        : { ...response, items: [{ ...tool, id: 'new' }], hasMore: true, nextBefore: 'new' };
      await h.client.loadToolDetail('mbp', 's', 'job');
      const tl = h.client.timeline('mbp', 's');
      expect(tl.entries.map(e => e.id)).toEqual(['job']);
      expect(tl.entries[0]).toMatchObject({ outputPreview: 'report' });
      expect(tl.history).toEqual({ hasMore: false });
    } finally { h.client.stop(); }
  });
  test('旧 Agent 重连后用普通历史恢复缓存详情，失败可重试，不改分页进度', async () => {
    const h = await setup();
    try {
      const info = { name: 'test', platform: 'darwin', osVersion: '1', agentVersion: '0.35.0',
        claudeVersion: '1', activeSessionCount: 0 } as const;
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { ...info, historyDetails: true } }, 1));
      h.client.request = async (_, body) => {
        expect(body.type).toBe('session.history.detail.request');
        return { ...response, type: 'session.history.detail.response', toolUseId: 'job',
          found: false, error: { message: 'interrupted' } };
      };
      await expect(h.client.loadToolDetail('mbp', 's', 'job')).rejects.toThrow('interrupted');
      expect(h.client.timeline('mbp', 's').entries[0]).toMatchObject({ detailsOmitted: true });
      h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info }, 2));
      const requests:unknown[] = [];
      h.client.request = async (_,body) => {
        requests.push(body);
        if (requests.length === 1) return {...response,items:[],error:{message:'offline'}};
        return {...response,items:[{...tool,argDetail:'args',outputPreview:'report'}]};
      };
      await expect(h.client.loadToolDetail('mbp','s','job')).rejects.toThrow('offline');
      expect(h.client.timeline('mbp','s').entries[0]).toMatchObject({detailsOmitted:true});
      expect(await h.client.loadToolDetail('mbp','s','job')).toEqual({found:true});
      for (const req of requests) {
        expect(req).toMatchObject({type:'session.history.request',sessionId:'s',before:'end'});
        expect(req).not.toHaveProperty('omitToolDetails');
      }
      expect(h.client.timeline('mbp','s').entries[0]).toMatchObject({argDetail:'args',outputPreview:'report'});
      expect(h.client.timeline('mbp','s').history).toEqual({hasMore:true,cursor:'job'});
    } finally { h.client.stop(); }
  });
});

describe('client · 前台长时任务通知', () => {
  const event = { type: 'longTask.notice', sessionId: 's1', taskId: crypto.randomUUID(), outcome: 'blocked' } as const;
  const waiting: LongTaskSummary = {
    id: event.taskId, sessionId: event.sessionId, title: 'test', status: 'waiting', revision: 2, createdAt: 1,
    updatedAt: 2, deadline: 100_000, lastProgressAt: 2, tokensUsed: 0, tokenBudget: 300_000,
    timeUsedSeconds: 0, turns: 1, retries: 0, failures: 0, reason: '等待人工决定', progress: '',
  };
  const update = (changes: Partial<LongTaskSummary> = {}) =>
    ({ type: 'longTask.updated', task: { ...waiting, ...changes } } as const);

  test('前台正在看其他会话时只在进入等待时提醒，重复、乱序或同一等待的进度更新不再提醒', async () => {
    const h = await connected();
    const seen: unknown[] = [];
    h.client.on('notice', n => { if (n.kind === 'long_task') seen.push(n); });
    const socket = h.sockets.last;
    h.client.openSession('mbp', 'other');
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 'other', upTo: 0 });
    socket.emitMessage(h.a2c(update({ status: 'running', revision: 1 }), 1));
    socket.emitMessage(h.a2c(update(), 2));
    socket.emitMessage(h.a2c(update({ updatedAt: 3, progress: 'new' }), 3));
    socket.emitMessage(h.a2c(update({ revision: 3, updatedAt: 4 }), 4));
    socket.emitMessage(h.a2c(update({ status: 'running', revision: 1 }), 5));
    socket.emitMessage(h.a2c(update({ revision: 4 }), 6));
    socket.emitMessage(h.a2c({ ...event, revision: 2 }, 1));
    expect(seen).toEqual([{
      kind: 'long_task', machineId: 'mbp', sessionId: 's1', taskId: event.taskId,
      outcome: 'blocked', revision: 2, reason: waiting.reason,
    }]);
    socket.emitMessage(h.a2c(update({ status: 'running', revision: 5 }), 7));
    socket.emitMessage(h.a2c(update({ revision: 6 }), 8));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ revision: 6 });
    h.client.stop();
  });

  test('已打开的审批卡、后台、已删除的会话都不重复提醒，回到前台只报新的等待', async () => {
    const h = await connected();
    const seen: string[] = [];
    h.client.on('notice', n => { if (n.kind === 'long_task') seen.push(n.sessionId); });
    const socket = h.sockets.last;
    h.client.openSession('mbp', 's1');
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    socket.emitMessage(h.a2c(update(), 1));
    h.client.closeSession('mbp', 's1');
    socket.emitMessage(h.a2c(update({ progress: 'another' }), 2));
    socket.emitMessage(h.a2c({ ...event, revision: 2 }, 1));
    h.client.setHidden(true);
    socket.emitMessage(h.a2c(update({ revision: 3, status: 'running' }), 3));
    socket.emitMessage(h.a2c(update({ revision: 4 }), 4));
    h.client.setHidden(false);
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 4 });
    socket.emitMessage(h.a2c(update({ revision: 4, progress: 'still waiting' }), 5));
    socket.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 's1' }, 6));
    socket.emitMessage(h.a2c(update({ id: crypto.randomUUID() }), 7));
    expect(seen).toEqual([]);
    socket.emitMessage(h.a2c(update({ id: crypto.randomUUID(), sessionId: 's2' }), 8));
    expect(seen).toEqual(['s2']);
    h.client.stop();
  });

  test('长任务列表和重连补发的等待只作基线，补发结束前夹带的实时更新仍触发提醒', async () => {
    const h = await connected();
    const seen: string[] = [];
    h.client.on('notice', n => { if (n.kind === 'long_task') seen.push(n.sessionId); });
    h.sockets.last.emitClose(1011);
    await h.clock.advance(1_000);
    const socket = h.sockets.last;
    socket.emitOpen();
    const now = h.clock.now();
    const live = { id: crypto.randomUUID(), sessionId: 'live' };
    const listed = { ...waiting, id: crypto.randomUUID(), sessionId: 'listed' };
    socket.emitMessage(h.a2c(update(live), 2, now));
    socket.emitMessage(h.a2c(update(), 1, now));
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 1 });
    socket.emitMessage(h.a2c(update({ progress: 'same' }), 3, now));
    socket.emitMessage(h.a2c({ type: 'longTask.response', reqId: 'list', result: { ok: true, tasks: [listed] } }, 4, now));
    socket.emitMessage(h.a2c(update(listed), 5, now));
    expect(seen).toEqual(['live']);
    h.client.stop();
  });

  test('只呈现近期前台事件，重发、倒序、后台及已删除会话不再提醒', async () => {
    const h = await connected();
    const seen: unknown[] = [];
    h.client.on('notice', n => { if (n.kind === 'long_task') seen.push(n); });
    const now = h.clock.now();
    const socket = h.sockets.last;
    socket.emitMessage(h.a2c({ ...event, revision: 1 }, 1, now - 120_001));
    socket.emitMessage(h.a2c({ ...event, revision: 2, reason: '达到预算' }, 2));
    socket.emitMessage(h.a2c({ ...event, revision: 2 }, 2));
    socket.emitMessage(h.a2c({ ...event, revision: 2 }, 3));
    socket.emitMessage(h.a2c({ ...event, revision: 1 }, 4));
    expect(seen).toEqual([{
      kind: 'long_task', machineId: 'mbp', sessionId: 's1', taskId: event.taskId,
      outcome: 'blocked', revision: 2, reason: '达到预算',
    }]);
    h.client.setHidden(true);
    socket.emitMessage(h.a2c({ ...event, revision: 3 }, 5));
    h.client.setHidden(false);
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
    socket.emitMessage(h.a2c({ ...event, revision: 3 }, 6));
    socket.emitMessage(h.a2c({ ...event, revision: 4, outcome: 'passed' as const }, 7));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ outcome: 'passed', revision: 4 });
    expect(h.client.timeline('mbp', 's1')).toMatchObject({ entries: [], lastAppliedSeq: 7 });
    socket.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 's1' }, 1));
    socket.emitMessage(h.a2c({ ...event, revision: 5 }, 8));
    expect(seen).toHaveLength(2);
    h.client.stop();
  });

  test('冷启动回填和重连积压不刷屏，同批到达的新任务能正常提醒，旧版无 revision 也能去重', async () => {
    const now = new FakeClock().now();
    const h = await connected({ inCursors: { s1: 3 }, sessions: { s1: { lastActivityAt: now } } });
    const seen: string[] = [];
    h.client.on('notice', n => { if (n.kind === 'long_task') seen.push(n.outcome); });
    h.client.openSession('mbp', 's1');
    const socket = h.sockets.last;
    socket.emitMessage(h.a2c({ ...event, taskId: crypto.randomUUID() }, 2));
    socket.emitMessage(h.a2c({ ...event, taskId: crypto.randomUUID() }, 4, now - 20_000));
    socket.emitMessage(h.a2c({ ...event, outcome: 'review' as const }, 5));
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 5 });
    socket.emitMessage(h.a2c({ ...event, outcome: 'review' as const }, 6));
    socket.emitMessage(h.a2c({ ...event, outcome: 'passed' as const }, 7));
    expect(seen).toEqual(['review', 'passed']);
    expect(h.client.timeline('mbp', 's1').lastAppliedSeq).toBe(7);

    socket.emitClose(1011);
    await h.clock.advance(1_000);
    const next = h.sockets.last;
    next.emitOpen();
    next.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
    next.emitMessage(h.a2c({ ...event, taskId: crypto.randomUUID() }, 8, now + 500));
    next.emitMessage(h.a2c({ ...event, taskId: crypto.randomUUID() }, 9, h.clock.now()));
    next.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 9 });
    expect(seen).toEqual(['review', 'passed', 'blocked']);
    expect(h.client.timeline('mbp', 's1').lastAppliedSeq).toBe(9);
    h.client.stop();
  });
});

describe('client · 同步范围', () => {
  test('500 个只有游标的活跃会话只同步机器，新帧触发单会话回填并排序去重', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => 's' + i);
    const now = new FakeClock().now();
    const h = await connected({
      inCursors: Object.fromEntries(ids.map(id => [id, 5])),
      sessions: Object.fromEntries(ids.map(id => [id, { lastActivityAt: now }])),
    });
    const socket = h.sockets.last;
    const syncs = () => socket.sentFrames.filter(f => f.type === 'sync.request');
    expect(syncs()).toHaveLength(1);
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
    const frame = (seq: number) => h.a2c({ type: 'run.state', sessionId: 's37', state: 'idle' }, seq);
    socket.emitMessage(frame(4));
    socket.emitMessage({ ...frame(7), seq: 9 });
    expect(syncs()).toHaveLength(1);
    socket.emitMessage(frame(7));
    expect(syncs().at(-1)).toMatchObject({ sessionId: 's37', sinceSeq: 0 });
    socket.emitMessage(frame(4));
    socket.emitMessage(frame(7));
    socket.emitMessage(frame(6));
    expect(h.client.timeline('mbp', 's37').entries).toHaveLength(0);
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's37', upTo: 7 });
    expect(h.client.timeline('mbp', 's37').entries.map(e => e.seq)).toEqual([4, 6, 7]);
    expect(syncs()).toHaveLength(2);
  });
  test('onOpen 同步栈内发 sync.request：机器级一律发；会话按游标/时间线/活跃判定；空时间线延迟到打开时回填', async () => {
    const now = new FakeClock().now();
    const h = await connected(
      {
        inCursors: { '': 3, withTl: 5, emptyTl: 7, never: 0, stale: 2 },
        sessions: {
          withTl: { lastActivityAt: now },
          emptyTl: { lastActivityAt: now },
          never: { lastActivityAt: now },
          stale: { lastActivityAt: now - 40 * 24 * 3600_000 },
        },
      },
      async (docs) => {
        await saveTimeline(docs, 'mbp/withTl', { ...emptyTimeline(), lastAppliedSeq: 5, entries: [{ kind: 'run_state', id: 'run.state:5', state: 'idle', seq: 5, ts: 1 }] });
      },
    );
    const frames = h.sockets.last.sentFrames;
    expect(frames[0]?.type).toBe('hello');
    const syncs = frames.filter((f): f is Extract<TransportFrame, { type: 'sync.request' }> => f.type === 'sync.request');
    expect(syncs.map((s) => [s.sessionId, s.sinceSeq])).toEqual([
      [undefined, 3],
      ['withTl', 5],
      // never：游标 0 无时间线 → 不发；stale：无时间线且 40 天没活跃 → 不发
    ]);
    h.client.openSession('mbp', 'emptyTl');
    expect(h.sockets.last.sentFrames.at(-1)).toMatchObject({ sessionId: 'emptyTl', sinceSeq: 0 });
    // 回填模式：seq ≤ 游标的帧在 sync.done 前放行
    h.sockets.last.emitMessage(h.a2c({ type: 'run.state', sessionId: 'emptyTl', state: 'idle' }, 2));
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 'emptyTl', upTo: 2 });
    expect(h.client.timeline('mbp', 'emptyTl').entries).toHaveLength(1);
    // 用户打开一个游标 0 无时间线的会话 → 立刻 sinceSeq 0 同步
    h.client.openSession('mbp', 'never');
    expect(h.sockets.last.sentFrames.at(-1)).toEqual({ type: 'sync.request', paged: true, machineId: 'mbp', sessionId: 'never', sinceSeq: 0 });
  });
});

describe('client · request 关联', () => {
  test('按 reqId 关联（session.create.response 是机器级）；机器离线时本地立即失败不发帧', async () => {
    const h = await connected();
    // 还没收到 machine.status（online=null）→ 允许发
    const p = h.client.createSession('mbp', { cwd: '/tmp', model: 'm', permissionMode: 'default' });
    const relay = h.sockets.last.sentFrames.at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    expect(relay.type).toBe('relay');
    expect(relay.sessionId).toBeUndefined();
    const meta = { sessionId: 'new', title: '', state: 'idle' as const, lastActivityAt: 1, cwd: '/tmp', model: 'm', permissionMode: 'default' as const, costUsd: 0 };
    // reqId 是 uuid 桩生成的 u1
    h.sockets.last.emitMessage(h.a2c({ type: 'session.create.response', reqId: 'u1', session: meta }, 1));
    expect((await p).sessionId).toBe('new');
    expect(Object.keys(h.client.sessions('mbp'))).toEqual(['new']);
    // 新会话已登记到 peer 且被打开
    expect(h.client.peer?.machines['mbp']?.sessions['new']).toBeDefined();

    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: false, lastSeenAt: 1 });
    const before = h.sockets.last.sent.length;
    await expect(h.client.listSessions('mbp')).rejects.toThrow(/离线/);
    expect(h.sockets.last.sent.length).toBe(before);
    // 未配对机器
    await expect(h.client.listSessions('ghost')).rejects.toThrow(/未配对/);
  });

  test('超时 → reject；迟到的应答被静默忽略', async () => {
    const h = await connected();
    const p = h.client.request('mbp', { type: 'session.status.request', sessionId: 's1' }, { timeoutMs: 1_000 });
    await h.clock.advance(1_000);
    await expect(p).rejects.toThrow(/超时/);
    h.sockets.last.emitMessage(
      h.a2c({ type: 'session.status.response', sessionId: 's1', reqId: 'u1', model: 'm', cwd: '/', permissionMode: 'default', costUsd: 0, contextUsedTokens: 0, contextLimitTokens: 1, agentVersion: 'a', claudeVersion: 'c' }, 1),
    );
    expect(h.events).toContain('session.status.response');
  });
});

describe('client · 本地消息与 parked', () => {
  const localEntry = (h: Awaited<ReturnType<typeof connected>>, sid: string, id: string) =>
    h.client.timeline('mbp', sid).entries.find((e): e is UserEntry => e.kind === 'user' && e.id === id)!;

  test('长时任务追加指令在附件拒收、刷新、序号修复和过期重发后仍绑定原目标和授权版本', async () => {
    const h = await connected();
    const socket = h.sockets.last;
    function read() {
      const relay = socket.sentFrames.at(-1) as Extract<TransportFrame, { type: 'relay' }>;
      return openJson({ nonce: relay.nonce, ciphertext: relay.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
    }
    const task = { id: crypto.randomUUID(), revision: 7 };
    const attachments = [{ name: 'x.png', mime: 'image/png', size: 5, kind: 'image' as const,
      blobId: 'a'.repeat(22), key: 'b'.repeat(43) }];
    const id = h.client.sendInput('mbp', 's1', '补充', attachments, task);
    expect(read()).toMatchObject({ type: 'longTask.input', clientMsgId: id, task, attachments });
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    socket.emitMessage(h.a2c({ type: 'input.rejected', sessionId: 's1', clientMsgId: id, reason: '任务版本已变化' }, 1));
    expect(localEntry(h, 's1', id)).toMatchObject({ task, status: 'failed', failReason: '任务版本已变化' });
    await saveTimeline(h.docs, 'mbp/s1', h.client.timeline('mbp', 's1'));
    expect((await loadTimeline(h.docs, 'mbp/s1'))?.entries[0]).toMatchObject({ task, status: 'failed', attachments });
    expect(h.client.retryInput('mbp', 's1', id)).toBeTrue();
    const retry = read();
    expect(retry).toMatchObject({ type: 'longTask.input', clientMsgId: id, task, attachments });
    socket.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1', reason: 'seq_not_monotonic',
      seq: retry.seq, expectedAfter: retry.seq + 1 });
    const repaired = read();
    expect(repaired).toMatchObject({ seq: retry.seq + 2, clientMsgId: id, task, attachments });
    socket.emitMessage({ type: 'input.parked', machineId: 'mbp', sessionId: 's1', seq: repaired.seq, expiresAt: h.clock.now() + 1000 });
    socket.emitMessage({ type: 'park.expired', machineId: 'mbp', sessionId: 's1', seq: repaired.seq });
    expect(h.client.resendPending('mbp', 's1', id)).toBeTrue();
    expect(read()).toMatchObject({ type: 'longTask.input', task, attachments });
    expect(read()).not.toMatchObject({ clientMsgId: id });
    h.client.sendInput('mbp', 's2', '普通消息');
    expect(read()).not.toHaveProperty('task');
  });

  test('sendInput 立即 sending；input.parked 按 seq 关联 → parked；到 expiresAt 本地转 expired', async () => {
    const h = await connected();
    const id = h.client.sendInput('mbp', 's1', 'hello');
    expect(localEntry(h, 's1', id)).toMatchObject({ status: 'sending', text: 'hello' });
    const relay = h.sockets.last.sentFrames.at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    expect(relay.sessionId).toBe('s1');
    const expiresAt = h.clock.now() + 60_000;
    h.sockets.last.emitMessage({ type: 'input.parked', machineId: 'mbp', sessionId: 's1', seq: relay.seq, expiresAt });
    expect(localEntry(h, 's1', id)).toMatchObject({ status: 'parked', parkedSeq: relay.seq, expiresAt });
    await h.clock.advance(59_999);
    expect(localEntry(h, 's1', id).status).toBe('parked');
    await h.clock.advance(1);
    expect(localEntry(h, 's1', id).status).toBe('expired');
  });

  test('撤回 parked → park.recall 帧 + 本地条目删除；park.expired → expired，重发换新 clientMsgId', async () => {
    const h = await connected();
    const restored: string[] = [];
    h.client.on('restoreDraft', (_m, _s, text) => restored.push(text));
    const id = h.client.sendInput('mbp', 's1', 'a');
    const seq = (h.sockets.last.sentFrames.at(-1) as { seq: number }).seq;
    h.sockets.last.emitMessage({ type: 'input.parked', machineId: 'mbp', sessionId: 's1', seq, expiresAt: h.clock.now() + 9e9 });
    expect(h.client.recallParked('mbp', 's1', id)).toBe(true);
    expect(h.sockets.last.sentFrames.at(-1)).toEqual({ type: 'park.recall', machineId: 'mbp', sessionId: 's1', seq });
    expect(localEntry(h, 's1', id)).toBeUndefined();
    expect(restored).toEqual([]);

    const id2 = h.client.sendInput('mbp', 's1', 'b');
    const seq2 = (h.sockets.last.sentFrames.at(-1) as { seq: number }).seq;
    h.sockets.last.emitMessage({ type: 'input.parked', machineId: 'mbp', sessionId: 's1', seq: seq2, expiresAt: h.clock.now() + 9e9 });
    h.sockets.last.emitMessage({ type: 'park.expired', machineId: 'mbp', sessionId: 's1', seq: seq2 });
    expect(localEntry(h, 's1', id2).status).toBe('expired');
    expect(h.client.resendPending('mbp', 's1', id2)).toBe(true);
    expect(localEntry(h, 's1', id2)).toBeUndefined();
    const resent = h.client.timeline('mbp', 's1').entries.filter((e): e is UserEntry => e.kind === 'user');
    expect(resent.map((e) => [e.text, e.status])).toEqual([['b', 'sending']]);
    expect(resent[0]!.id).not.toBe(id2);
  });

  test('撤回 agent 队列：input.cancelled(recalled) → 条目删除；为编辑撤回的放回输入框', async () => {
    const h = await connected();
    const restored: string[] = [];
    h.client.on('restoreDraft', (_m, _s, text) => restored.push(text));
    const a = h.client.sendInput('mbp', 's1', '撤掉');
    const b = h.client.sendInput('mbp', 's1', '改一下');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: a }, 1));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: b }, 2));

    h.client.recallQueued('mbp', 's1', a);
    h.client.recallQueued('mbp', 's1', b, { edit: true });
    expect(localEntry(h, 's1', a).recallingAt).toBe(h.clock.now());
    expect(localEntry(h, 's1', b).recallForEdit).toBe(true);

    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: a, reason: 'recalled' }, 3));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: b, reason: 'recalled' }, 4));
    expect(localEntry(h, 's1', a)).toBeUndefined();
    expect(localEntry(h, 's1', b)).toBeUndefined();
    expect(restored).toEqual(['改一下']);
  });

  test('撤回 5s 内没有任何答复：恢复按钮，不猜成撤回成功；回执迟到仍放回输入框', async () => {
    const h = await connected();
    const id = h.client.sendInput('mbp', 's1', 'hi');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: id }, 1));
    h.client.recallQueued('mbp', 's1', id, { edit: true });

    // 空闲会话里 ChatView 的 1s tick 没挂，靠 client 自己的定时器结算
    await h.clock.advance(4_999);
    expect(localEntry(h, 's1', id).recallingAt).toBeDefined();
    await h.clock.advance(1);
    const settled = localEntry(h, 's1', id);
    expect(settled.status).toBe('queued');
    expect(settled.recallingAt).toBeUndefined();

    const restored: string[] = [];
    h.client.on('restoreDraft', (_m, _s, text) => restored.push(text));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: id, reason: 'recalled' }, 2));
    expect(localEntry(h, 's1', id)).toBeUndefined();
    expect(restored).toEqual(['hi']);
  });

  test('停止任务丢弃的排队消息 → cancelled；可放回输入框或以新 clientMsgId 重发', async () => {
    const h = await connected();
    const restored: string[] = [];
    h.client.on('restoreDraft', (_m, _s, text) => restored.push(text));
    const a = h.client.sendInput('mbp', 's1', '一');
    const b = h.client.sendInput('mbp', 's1', '二');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: a }, 1));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: b }, 2));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: a, reason: 'stopped' }, 3));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: b, reason: 'closed' }, 4));
    expect(localEntry(h, 's1', a)).toMatchObject({ status: 'cancelled', failReason: '已停止，未发送' });
    expect(localEntry(h, 's1', b)).toMatchObject({ status: 'cancelled', failReason: '会话关闭，未发送' });

    expect(h.client.discardPending('mbp', 's1', a, { edit: true })).toBe(true);
    expect(localEntry(h, 's1', a)).toBeUndefined();
    expect(restored).toEqual(['一']);

    expect(h.client.resendPending('mbp', 's1', b)).toBe(true);
    const sent = h.sockets.last.sentFrames.at(-1) as { seq: number };
    expect(localEntry(h, 's1', b)).toBeUndefined();
    const users = h.client.timeline('mbp', 's1').entries.filter((e): e is UserEntry => e.kind === 'user');
    expect(users.map((e) => [e.text, e.status])).toEqual([['二', 'sending']]);
    expect(users[0]!.id).not.toBe(b);
    expect(sent.seq).toBeGreaterThan(0);
  });

  test('撤回没赶上（回显先到）：条目升 confirmed，结算定时器不把它改回去', async () => {
    const h = await connected();
    const id = h.client.sendInput('mbp', 's1', 'hi');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'input.queued', sessionId: 's1', clientMsgId: id }, 1));
    h.client.recallQueued('mbp', 's1', id);
    // 撤回没赶上：消息已经执行，回显到达
    h.sockets.last.emitMessage(
      h.a2c({ type: 'user.message', sessionId: 's1', messageId: 'm', clientMsgId: id, text: 'hi' }, 2),
    );
    expect(localEntry(h, 's1', id).status).toBe('confirmed');
    await h.clock.advance(10_000);
    expect(localEntry(h, 's1', id).status).toBe('confirmed');
  });

  test('user.message 回显命中本地条目 → confirmed；stop 时待发队列里的消息 failed', async () => {
    const h = await connected();
    const id = h.client.sendInput('mbp', 's1', 'hi');
    // 首次打开 s1 触发了 sinceSeq 0 同步：回显先进暂存，sync.done 后放行
    h.sockets.last.emitMessage(h.a2c({ type: 'user.message', sessionId: 's1', messageId: 'm', clientMsgId: id, text: 'hi' }, 1));
    expect(localEntry(h, 's1', id).status).toBe('sending');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    expect(localEntry(h, 's1', id)).toMatchObject({ status: 'confirmed', seq: 1 });

    h.sockets.last.emitClose(1006);
    const id2 = h.client.sendInput('mbp', 's1', 'offline');
    expect(h.client.queuedCount).toBe(1);
    h.client.stop();
    expect(localEntry(h, 's1', id2).status).toBe('failed');
    expect(h.client.queuedCount).toBe(0);
  });

  test('pair.confirm / pair.abort 到 client 连接上静默忽略；未配对机器的 machine.status 忽略', async () => {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'pair.confirm', pairingToken: 't', clientDeviceId: 'd', clientSignPubKey: 'k' });
    h.sockets.last.emitMessage({ type: 'pair.abort', pairingToken: 't' });
    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'ghost', online: true, lastSeenAt: 1 });
    expect(h.client.machines().map((m) => m.machineId)).toEqual(['mbp']);
  });
});

describe('client · 刷新后', () => {
  test('新实例复用同一存储：历史仍在，游标 := timeline.lastAppliedSeq（doc 领先 peer 时同样采纳），残留 sending 转 failed', async () => {
    const kv = new MemoryKv();
    const docs = new MemoryDocStore();
    kv.set(KV_PEER, JSON.stringify(peerWith({ mbp: { agentBoxPubKey: agent.publicKey, pairedAt: 1, outSeq: { s1: 4 }, inCursors: { s1: 5 }, sessions: { s1: { lastActivityAt: 1 } } } })));
    await saveTimeline(docs, 'mbp/s1', {
      ...emptyTimeline(),
      lastAppliedSeq: 9,
      entries: [
        { kind: 'run_state', id: 'run.state:9', state: 'idle', seq: 9, ts: 1 },
        { kind: 'user', id: 'c1', text: 'x', local: true, status: 'sending', seq: 0, ts: 2 },
      ],
    });
    const clock = new FakeClock();
    const sockets = new FakeSocketFactory();
    const client = await makeClient(kv, docs, clock, sockets);
    const tl = client.timeline('mbp', 's1');
    expect(tl.entries).toHaveLength(2);
    expect((tl.entries[1] as UserEntry).status).toBe('failed');
    expect(client.peer?.machines['mbp']?.inCursors['s1']).toBe(9);
    expect(client.peer?.machines['mbp']?.outSeq['s1']).toBe(4);
    // 落盘也已更新
    expect(JSON.parse(kv.get(KV_PEER)!).machines.mbp.inCursors.s1).toBe(9);
    client.start();
    await flushMicrotasks(10);
    sockets.last.emitOpen();
    const sync = sockets.last.sentFrames.find((f) => f.type === 'sync.request' && f.sessionId === 's1');
    expect(sync).toMatchObject({ sinceSeq: 9 });
  });

  test('未配对：start 不建连接；completePairing 后写 peer 并接入', async () => {
    const kv = new MemoryKv();
    const docs = new MemoryDocStore();
    const clock = new FakeClock();
    const sockets = new FakeSocketFactory();
    const client = await makeClient(kv, docs, clock, sockets);
    expect(client.isPaired).toBe(false);
    client.start();
    await flushMicrotasks(10);
    expect(sockets.sockets).toHaveLength(0);
    const machineId = await client.completePairing({
      serverUrl: 'http://localhost:5173',
      agentBoxPubKey: agent.publicKey,
      machineId: 'mbp',
      token: { token: 't', expiresAt: 9e15 },
    });
    expect(machineId).toBe('mbp');
    await flushMicrotasks(10);
    expect(sockets.sockets).toHaveLength(1);
    sockets.last.emitOpen();
    expect(sockets.last.sentFrames.map((f) => f.type)).toEqual(['hello', 'sync.request']);
    expect(JSON.parse(kv.get(KV_PEER)!).machines.mbp.agentBoxPubKey).toBe(agent.publicKey);
    // 第二个服务端拒绝
    await expect(
      client.completePairing({ serverUrl: 'https://other', agentBoxPubKey: 'k', machineId: 'x', token: { token: 't', expiresAt: 1 } }),
    ).rejects.toThrow(/单服务端/);
    // 重置本地状态：peer 清空、identity 保留
    const deviceId = client.deviceId;
    await client.resetLocalState();
    expect(kv.get(KV_PEER)).toBeNull();
    expect(client.isPaired).toBe(false);
    const again = await makeClient(kv, docs, clock, sockets);
    expect(again.deviceId).toBe(deviceId);
  });
});

describe('client · A1 时间线落后于持久化游标（评审阶段 1）', () => {
  test('有 doc 时游标 := doc.lastAppliedSeq（不取 max）；sinceSeq 用它；重放 6..9 后时间线完整无重复', async () => {
    const kv = new MemoryKv();
    const docs = new MemoryDocStore();
    // 流式期间刷新：peer 游标已落到 9，时间线 doc 最后一次落盘停在 5
    kv.set(KV_PEER, JSON.stringify(peerWith({ mbp: { agentBoxPubKey: agent.publicKey, pairedAt: 1, outSeq: {}, inCursors: { s1: 9 }, sessions: { s1: { lastActivityAt: 1 } } } })));
    await saveTimeline(docs, 'mbp/s1', {
      ...emptyTimeline(),
      lastAppliedSeq: 5,
      entries: [{ kind: 'run_state', id: 'run.state:5', state: 'running', seq: 5, ts: 1 }],
    });
    const clock = new FakeClock();
    const sockets = new FakeSocketFactory();
    const client = await makeClient(kv, docs, clock, sockets);
    expect(client.peer?.machines['mbp']?.inCursors['s1']).toBe(5);
    // 落盘也回拨了（force 写，不被取 max 合回）
    expect(JSON.parse(kv.get(KV_PEER)!).machines.mbp.inCursors.s1).toBe(5);
    client.start();
    await flushMicrotasks(10);
    sockets.last.emitOpen();
    sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
    const sync = sockets.last.sentFrames.find((f) => f.type === 'sync.request' && f.sessionId === 's1');
    expect(sync).toMatchObject({ sinceSeq: 5 });
    const a2c = (body: A2cBody, seq: number) =>
      sealA2c(body, seq, { agentSecretKey: agent.secretKey, clientPublicKey: client.publicKeys.box }, 'mbp', client.deviceId);
    // 服务端按 sinceSeq 5 补发 6..9（含一条 delta 与 done）
    sockets.last.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's1', messageId: 'm', text: 'hel' }, 6));
    sockets.last.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's1', messageId: 'm', text: 'lo' }, 7));
    sockets.last.emitMessage(a2c({ type: 'assistant.done', sessionId: 's1', messageId: 'm', text: 'hello' }, 8));
    sockets.last.emitMessage(a2c({ type: 'run.state', sessionId: 's1', state: 'idle' }, 9));
    sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 9 });
    const tl = client.timeline('mbp', 's1');
    expect(tl.entries.map((e) => [e.kind, e.seq])).toEqual([['run_state', 5], ['assistant', 6], ['run_state', 9]]);
    expect(tl.entries[1]).toMatchObject({ text: 'hello', done: true });
    expect(tl.lastAppliedSeq).toBe(9);
    expect(client.peer?.machines['mbp']?.inCursors['s1']).toBe(9);
    // 没有倒退探测误报
    expect(sockets.last.sentFrames.filter((f) => f.type === 'sync.request' && f.sessionId === 's1')).toHaveLength(1);
  });

  test('流式 delta 密集时时间线仍按 maxWait 周期落盘', async () => {
    const h = await connected({ inCursors: {}, sessions: { s1: { lastActivityAt: 1 } } });
    h.client.openSession('mbp', 's1');
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    // 每 5ms 一条 delta（< debounce 10ms），持续 2s
    let seq = 0;
    for (let t = 0; t < 2_000; t += 5) {
      h.sockets.last.emitMessage(h.a2c({ type: 'assistant.delta', sessionId: 's1', messageId: 'm', text: 'x' }, ++seq));
      await h.clock.advance(5);
    }
    const doc = (await h.docs.get('timeline:mbp/s1')) as { lastAppliedSeq: number } | undefined;
    expect(doc).toBeDefined();
    // 至少落过盘，且落盘的进度不落后当前超过一个 maxWait（默认 1s = 200 帧）
    expect(doc!.lastAppliedSeq).toBeGreaterThan(seq - 210);
  });
});

describe('client · B1 重置后重新配对', () => {
  test('resetLocalState → completePairing：无需 start()/刷新即自动建连并在线', async () => {
    const h = await connected();
    expect(h.client.connection.status).toBe('open');
    await h.client.resetLocalState();
    expect(h.client.isPaired).toBe(false);
    expect(h.client.connection.status).toBe('stopped');
    const before = h.sockets.sockets.length;
    await h.client.completePairing({
      serverUrl: 'http://localhost:5173',
      agentBoxPubKey: agent.publicKey,
      machineId: 'mbp',
      token: { token: 't2', expiresAt: 9e15 },
    });
    await flushMicrotasks(10);
    expect(h.sockets.sockets.length).toBe(before + 1);
    h.sockets.last.emitOpen();
    expect(h.client.connection.status).toBe('open');
    expect(h.sockets.last.sentFrames.map((f) => f.type)).toEqual(['hello', 'sync.request']);
    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 1 });
    expect(h.client.machine('mbp')?.online).toBe(true);
    h.client.stop();
  });
});

describe('client · B2 旧 QR 无 machineId 的回落', () => {
  test('completePairing 不带 machineId：接入后首条在线 machine.status 定 machineId，随后该机器被同步', async () => {
    const kv = new MemoryKv();
    const docs = new MemoryDocStore();
    const clock = new FakeClock();
    const sockets = new FakeSocketFactory();
    const client = await makeClient(kv, docs, clock, sockets);
    const pending = client.completePairing(
      { serverUrl: 'http://localhost:5173', agentBoxPubKey: agent.publicKey, token: { token: 't', expiresAt: 9e15 } },
      { machineWaitMs: 1_000 },
    );
    await flushMicrotasks(10);
    sockets.last.emitOpen();
    // 服务端 onClientOnline 推全部 agent 的状态：先来一台离线的，再来在线的
    sockets.last.emitMessage({ type: 'machine.status', machineId: 'other', online: false, lastSeenAt: 1 });
    sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 2 });
    expect(await pending).toBe('mbp');
    expect(client.peer?.machines['mbp']?.agentBoxPubKey).toBe(agent.publicKey);
    expect(client.machines().map((m) => m.machineId)).toEqual(['mbp']);
    // 补上机器级同步请求
    expect(sockets.last.sentFrames.filter((f) => f.type === 'sync.request')).toEqual([{ type: 'sync.request', paged: true, machineId: 'mbp', sinceSeq: 0 }]);
    // 超时路径
    const c2 = await makeClient(new MemoryKv(), new MemoryDocStore(), clock, sockets);
    const p2 = c2.completePairing({ serverUrl: 'http://localhost:5173', agentBoxPubKey: agent.publicKey, token: { token: 't', expiresAt: 9e15 } }, { machineWaitMs: 500 });
    await flushMicrotasks(10);
    sockets.last.emitOpen();
    await clock.advance(500);
    await expect(p2).rejects.toThrow(/没有看到在线的 agent/);
    client.stop();
    c2.stop();
  });
});

describe('client · B3 放弃自愈 / scope fatal 时本地条目不卡在 sending', () => {
  const status = (h: Awaited<ReturnType<typeof connected>>, id: string) =>
    (h.client.timeline('mbp', 's1').entries.find((e) => e.kind === 'user' && e.id === id) as UserEntry).status;

  test('同批两条耗尽重试，第三条继续发送且仍能收到独立拒收', async () => {
    const h = await connected();
    const send = () => h.client.sendInput('mbp', 's1', 'text');
    const latest = () => (h.sockets.last.sentFrames.at(-1) as { seq: number }).seq;
    const first = send();
    const second = send();
    for (let i = 0; i < 3; i++) {
      const seq = latest() - 1;
      h.sockets.last.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1',
        reason: 'seq_not_monotonic', seq, expectedAfter: seq + 1 });
    }
    const third = send();
    const last = latest();
    h.sockets.last.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1',
      reason: 'seq_not_monotonic', seq: last - 2, expectedAfter: last });
    expect([first, second, third].map(id => status(h, id))).toEqual(['failed', 'failed', 'sending']);
    expect(latest()).toBe(last + 1);
    h.sockets.last.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1',
      reason: 'parked_quota_exceeded', seq: last + 1 });
    expect(status(h, third)).toBe('failed');
  });

  test('缺 expectedAfter 的 reject → 条目 failed（可用同 clientMsgId 重发）+ notice', async () => {
    const h = await connected();
    const notices: string[] = [];
    h.client.on('notice', (n) => void notices.push(n.kind));
    const id = h.client.sendInput('mbp', 's1', 'hi');
    const seq = (h.sockets.last.sentFrames.at(-1) as { seq: number }).seq;
    const next = h.client.sendInput('mbp', 's1', 'still pending');
    h.sockets.last.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1', seq, reason: 'seq_not_monotonic' });
    expect(status(h, id)).toBe('failed');
    expect(status(h, next)).toBe('sending');
    expect(notices).toContain('outbox_gave_up');
    expect(h.client.retryInput('mbp', 's1', id)).toBe(true);
    expect(status(h, id)).toBe('sending');
    const relay = h.sockets.last.sentFrames.at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    expect(relay.type).toBe('relay');
  });

  test('seq_too_far_ahead → 条目 failed；fatal scope 上新消息不发帧直接 failed；resetOutSeq 后可发', async () => {
    const h = await connected({ outSeq: { s1: 2_000_000 } });
    const id = h.client.sendInput('mbp', 's1', 'a');
    const seq = (h.sockets.last.sentFrames.at(-1) as { seq: number }).seq;
    h.sockets.last.emitMessage({ type: 'relay.reject', machineId: 'mbp', sessionId: 's1', seq, reason: 'seq_too_far_ahead', expectedAfter: 3 });
    expect(status(h, id)).toBe('failed');
    expect(h.client.isScopeFatal('mbp', 's1')).toBe(true);
    const before = h.sockets.last.sent.length;
    const id2 = h.client.sendInput('mbp', 's1', 'b');
    expect(status(h, id2)).toBe('failed');
    expect(h.sockets.last.sent.length).toBe(before);
    expect(h.client.send('mbp', { type: 'run.stop', sessionId: 's1' })).toBe(false);
    h.client.resetOutSeq('mbp', 's1');
    expect(h.client.retryInput('mbp', 's1', id2)).toBe(true);
    expect(status(h, id2)).toBe('sending');
    expect((h.sockets.last.sentFrames.at(-1) as { seq: number }).seq).toBe(1);
  });
});

describe('client · 会话元数据命令与永久删除清理（session-list-v2 §4.1 / 评审 B4）', () => {
  const meta = (sessionId: string) => ({
    sessionId,
    title: sessionId,
    state: 'idle' as const,
    lastActivityAt: 1_700_000_000_000,
    cwd: '/tmp',
    model: 'm',
    permissionMode: 'default' as const,
    costUsd: 0,
  });

  /** 解开最后一条发出的 relay（拿 reqId） */
  const lastC2a = (h: Awaited<ReturnType<typeof connected>>): ClientToAgentEvent => {
    const relay = h.sockets.last.sentFrames.filter((f) => f.type === 'relay').at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    return openJson({ nonce: relay.nonce, ciphertext: relay.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
  };
  const reqIdOf = (e: ClientToAgentEvent): string => (e as { reqId: string }).reqId;

  test('session.removed：sessions / 时间线（内存+文档）/ peer.sessions / inCursors（含落盘）/ capabilities 全清，只报一次', async () => {
    const h = await connected(
      { inCursors: { '': 0, gone: 3, keep: 1 }, sessions: { gone: { lastActivityAt: 1_700_000_000_000 }, keep: { lastActivityAt: 1_700_000_000_000 } } },
      async (docs) => {
        await saveTimeline(docs, 'mbp/gone', { ...emptyTimeline(), lastAppliedSeq: 3, entries: [{ kind: 'run_state', id: 'run.state:3', state: 'idle', seq: 3, ts: 1 }] });
        await saveTimeline(docs, 'mbp/keep', { ...emptyTimeline(), lastAppliedSeq: 1, entries: [{ kind: 'run_state', id: 'run.state:1', state: 'idle', seq: 1, ts: 1 }] });
      },
    );
    for (const sid of ['gone', 'keep']) h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: sid, upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'x', sessions: [meta('gone'), meta('keep')] }, 1));
    h.sockets.last.emitMessage(h.a2c({ type: 'session.capabilities', sessionId: 'gone', slashCommands: [], models: [], mcpServers: [] }, 4));
    h.client.openSession('mbp', 'gone');
    expect(h.client.capabilities('mbp', 'gone')).toBeDefined();
    const removed: string[] = [];
    h.client.on('sessionRemoved', (_m, sid) => void removed.push(sid));

    h.sockets.last.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 'gone' }, 2));
    await flushMicrotasks(10);

    expect(Object.keys(h.client.sessions('mbp'))).toEqual(['keep']);
    expect(h.client.timeline('mbp', 'gone').entries).toHaveLength(0);
    expect(await h.docs.get('timeline:mbp/gone')).toBeUndefined();
    expect(await h.docs.get('timeline:mbp/keep')).toBeDefined();
    expect(h.client.capabilities('mbp', 'gone')).toBeUndefined();
    const mp = h.client.peer!.machines['mbp']!;
    expect(mp.sessions['gone']).toBeUndefined();
    expect(mp.inCursors['gone']).toBeUndefined();
    expect(mp.inCursors['keep']).toBe(1);
    // 落盘的 peer 也没有（取 max 合并不会把旧游标合回来）
    const stored = JSON.parse(h.kv.get(KV_PEER)!) as PeerState;
    expect(stored.machines['mbp']!.inCursors['gone']).toBeUndefined();
    expect(stored.machines['mbp']!.sessions['gone']).toBeUndefined();
    expect(removed).toEqual(['gone']);

    // 重复广播（墓碑命中时 agent 还会再报）：幂等，不再发事件
    h.sockets.last.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 'gone' }, 3));
    expect(removed).toEqual(['gone']);
    // 之后的全量刷新不含它，时间线也不会因为 openSessions 残留被重新同步
    expect(h.client.timeline('mbp', 'keep').entries).toHaveLength(1);
  });

  test('rename / archive / delete 走 request：ok resolve；业务拒绝以 agent 原话 reject；delete 成功本地即清', async () => {
    const h = await connected();
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'x', sessions: [meta('a'), meta('b')] }, 1));

    const pRename = h.client.renameSession('mbp', 'a', '新名字');
    const rename = lastC2a(h);
    expect(rename).toMatchObject({ type: 'session.rename', sessionId: 'a', title: '新名字' });
    h.sockets.last.emitMessage(h.a2c({ type: 'session.mutate.response', reqId: reqIdOf(rename), targetSessionId: 'a', ok: true }, 2));
    await pRename;

    const pArchive = h.client.archiveSession('mbp', 'a', true);
    const archive = lastC2a(h);
    expect(archive).toMatchObject({ type: 'session.archive', sessionId: 'a', archived: true });
    h.sockets.last.emitMessage(
      h.a2c({ type: 'session.mutate.response', reqId: reqIdOf(archive), targetSessionId: 'a', ok: false, error: { code: 'busy', message: '会话运行中' } }, 3),
    );
    const err = await pArchive.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionMutateError);
    expect((err as SessionMutateError).code).toBe('busy');
    expect((err as SessionMutateError).message).toBe('会话运行中');
    expect(Object.keys(h.client.sessions('mbp'))).toEqual(['a', 'b']);

    const removed: string[] = [];
    h.client.on('sessionRemoved', (_m, sid) => void removed.push(sid));
    const pDelete = h.client.deleteSession('mbp', 'b');
    const del = lastC2a(h);
    expect(del).toMatchObject({ type: 'session.delete', sessionId: 'b' });
    // 广播没到（只来了应答）也要清
    h.sockets.last.emitMessage(h.a2c({ type: 'session.mutate.response', reqId: reqIdOf(del), targetSessionId: 'b', ok: true }, 4));
    await pDelete;
    expect(Object.keys(h.client.sessions('mbp'))).toEqual(['a']);
    expect(removed).toEqual(['b']);
  });

  test('墓碑命中：任意带 reqId 的请求收到 deleted → reject 且视同 removed', async () => {
    const h = await connected();
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'x', sessions: [meta('a')] }, 1));
    h.client.openSession('mbp', 'a');
    const p = h.client.request('mbp', { type: 'session.status.request', sessionId: 'a' });
    const req = lastC2a(h);
    h.sockets.last.emitMessage(
      h.a2c({ type: 'session.mutate.response', reqId: reqIdOf(req), targetSessionId: 'a', ok: false, error: { code: 'deleted', message: '该会话已被永久删除' } }, 2),
    );
    const err = await p.catch((e: unknown) => e);
    expect((err as SessionMutateError).code).toBe('deleted');
    expect(h.client.sessions('mbp')).toEqual({});
  });

  test('超时：旧 agent 静默丢弃新帧 → RequestTimeoutError，文案提示 agent 版本过旧或离线', async () => {
    const h = await connected();
    const p = h.client.renameSession('mbp', 'a', 'x').catch((e: unknown) => e);
    await h.clock.advance(10_000);
    const err = await p;
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect((err as Error).message).toBe(MUTATE_TIMEOUT_HINT);
    expect(MUTATE_TIMEOUT_HINT).toContain('agent 版本过旧或离线');
  });

  test('删除时丢掉该会话 outbox 里的待发帧（断线积压），排队计数随之更新', async () => {
    const h = await connected();
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'x', sessions: [meta('a')] }, 1));
    // 只有上行写失败，仍可接收删除通知。已关闭的 socket 不再接收任何消息。
    const socket = h.sockets.last;
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      if (JSON.parse(data).type === 'relay') throw new Error('send failed');
      send(data);
    };
    const queue: number[] = [];
    h.client.on('queue', (n) => void queue.push(n));
    h.client.sendInput('mbp', 'a', 'hi');
    h.client.send('mbp', { type: 'cwd.list.request', reqId: 'c' });
    expect(h.client.queuedCount).toBe(2);
    h.sockets.last.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 'a' }, 2));
    expect(h.client.queuedCount).toBe(1);
    expect(queue.at(-1)).toBe(1);
  });

  // ---- 评审 CM1：删掉的会话不许被回放 / 迟到帧 / 深链复活 ----

  test('removed 之后同会话的回放帧（sync 回放、迟到帧）丢弃：不重建时间线 / peer.sessions，游标照推', async () => {
    const h = await connected({ inCursors: { gone: 3 }, sessions: { gone: { lastActivityAt: 1_700_000_000_000 } } });
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 'gone', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'x', sessions: [meta('gone')] }, 1));
    h.sockets.last.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 'gone' }, 2));
    await flushMicrotasks(10);
    const timelines: string[] = [];
    h.client.on('timeline', (_m, sid) => void timelines.push(sid));

    // 同一栈里紧跟着到达的会话 scope 回放（服务端先回放机器流、再回放会话流）
    h.sockets.last.emitMessage(h.a2c({ type: 'run.state', sessionId: 'gone', state: 'running' }, 4));
    h.sockets.last.emitMessage(h.a2c({ type: 'assistant.done', sessionId: 'gone', messageId: 'm', text: '正文' }, 5));
    await flushMicrotasks(10);

    expect(timelines).toEqual([]);
    expect(h.client.timeline('mbp', 'gone').entries).toHaveLength(0);
    expect(await h.docs.get('timeline:mbp/gone')).toBeUndefined();
    const mp = h.client.peer!.machines['mbp']!;
    expect(mp.sessions['gone']).toBeUndefined();
    expect(mp.inCursors['gone']).toBe(5);
    expect(mp.removedSessions?.['gone']).toBe(h.clock.now());
    // 迟到的机器级 updated / 列表里带着它，也不许回来
    h.sockets.last.emitMessage(h.a2c({ type: 'session.updated', session: meta('gone') }, 3));
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'y', sessions: [meta('gone'), meta('keep')] }, 4));
    expect(Object.keys(h.client.sessions('mbp'))).toEqual(['keep']);
    expect(mp.sessions['gone']).toBeUndefined();
    // 已删记忆落了盘
    const stored = JSON.parse(h.kv.get(KV_PEER)!) as PeerState;
    expect(stored.machines['mbp']!.removedSessions?.['gone']).toBeDefined();
  });

  test('深链 / 后退回到已删会话：openSession 返回 false，不加回 peer.sessions、不发 sync；sendInput 不入队', async () => {
    const h = await connected();
    h.sockets.last.emitMessage(h.a2c({ type: 'session.removed', targetSessionId: 'gone' }, 1));
    const sentBefore = h.sockets.last.sentFrames.length;
    expect(h.client.openSession('mbp', 'gone')).toBe(false);
    expect(h.client.peer!.machines['mbp']!.sessions['gone']).toBeUndefined();
    h.client.sendInput('mbp', 'gone', 'zombie');
    expect(h.client.timeline('mbp', 'gone').entries).toHaveLength(0);
    expect(h.client.queuedCount).toBe(0);
    expect(h.sockets.last.sentFrames.length).toBe(sentBefore);
    // 别的会话照常
    expect(h.client.openSession('mbp', 'alive')).toBe(true);
  });

  test('重连时 #syncMachine 跳过已删会话（即使 peer.sessions 残留）', async () => {
    const now = new FakeClock().now();
    const h = await connected({
      inCursors: { gone: 4, keep: 2 },
      sessions: { gone: { lastActivityAt: now }, keep: { lastActivityAt: now } },
      removedSessions: { gone: now - 1_000 },
    }, async docs => {
      for (const id of ['gone', 'keep']) {
        await saveTimeline(docs, 'mbp/' + id, { ...emptyTimeline(), lastAppliedSeq: 2,
          entries: [{ kind: 'run_state', id: 'run.state:2', state: 'idle', seq: 2, ts: 1 }] });
      }
    });
    const syncs = h.sockets.last.sentFrames.filter((f): f is Extract<TransportFrame, { type: 'sync.request' }> => f.type === 'sync.request');
    expect(syncs.map((f) => f.sessionId)).toEqual([undefined, 'keep']);
  });

  test('已删记忆 TTL 8 天：加载时清过期的（连同残留游标），未过期的保留', async () => {
    const now = new FakeClock().now();
    const h = await connected({
      inCursors: { old: 9, fresh: 3 },
      removedSessions: { old: now - REMOVED_SESSION_TTL_MS - 1, fresh: now - REMOVED_SESSION_TTL_MS + 60_000 },
    });
    const mp = h.client.peer!.machines['mbp']!;
    expect(mp.removedSessions).toEqual({ fresh: now - REMOVED_SESSION_TTL_MS + 60_000 });
    expect(mp.inCursors['old']).toBeUndefined();
    expect(mp.inCursors['fresh']).toBe(3);
    // 落盘是 force 写：取 max 合并不会把 old 的游标合回来
    const stored = JSON.parse(h.kv.get(KV_PEER)!) as PeerState;
    expect(stored.machines['mbp']!.inCursors['old']).toBeUndefined();
    // 已删判断经 openSession 观察（它是唯一的对外入口）：未过期的打不开
    expect(h.client.openSession('mbp', 'fresh')).toBe(false);
    // 运行中跨过 TTL 也自然失效；过期的本来就能打开
    await h.clock.advance(60_000);
    expect(h.client.openSession('mbp', 'fresh')).toBe(true);
    expect(h.client.openSession('mbp', 'old')).toBe(true);
  });
});

describe('client · 远程更新 claude（claude-update）', () => {
  const lastC2a = (h: Awaited<ReturnType<typeof connected>>): ClientToAgentEvent => {
    const relay = h.sockets.last.sentFrames.filter((f) => f.type === 'relay').at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    expect(relay.sessionId).toBeUndefined();
    return openJson({ nonce: relay.nonce, ciphertext: relay.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
  };
  const base = { fromVersion: '2.1.251 (Claude Code)', toVersion: '2.1.282 (Claude Code)', output: 'done' };

  test('发机器级请求；ok 与业务失败都 resolve 原样应答（不抛）', async () => {
    const h = await connected();
    const p1 = h.client.updateClaude('mbp');
    const req = lastC2a(h);
    expect(req.type).toBe('machine.claude.update.request');
    h.sockets.last.emitMessage(
      h.a2c({ type: 'machine.claude.update.response', reqId: (req as { reqId: string }).reqId, ok: true, ...base }, 1),
    );
    expect(await p1).toMatchObject({ ok: true, toVersion: '2.1.282 (Claude Code)' });

    const p2 = h.client.updateClaude('mbp');
    const req2 = lastC2a(h);
    h.sockets.last.emitMessage(
      h.a2c(
        {
          type: 'machine.claude.update.response',
          reqId: (req2 as { reqId: string }).reqId,
          ok: false,
          ...base,
          error: { code: 'busy', message: '已有一次 claude 更新在进行中' },
        },
        2,
      ),
    );
    expect(await p2).toMatchObject({ ok: false, error: { code: 'busy' } });
  });

  test('超时给宽（6 分钟），到点才报「agent 版本过旧或离线」', async () => {
    const h = await connected();
    const p = h.client.updateClaude('mbp').catch((e: unknown) => e);
    await h.clock.advance(5 * 60_000);
    let settled = false;
    void p.then(() => (settled = true));
    await flushMicrotasks(5);
    expect(settled).toBe(false);
    await h.clock.advance(CLAUDE_UPDATE_TIMEOUT_MS - 5 * 60_000);
    const err = await p;
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect((err as Error).message).toBe(MUTATE_TIMEOUT_HINT);
  });
});

describe('client · 子 agent 过程回看（subagent.history.request）', () => {
  for (const mode of ['close', 'offline']) {
    test('子历史释放并隔离旧响应，详情能力降级不影响子历史 ' + mode, async () => {
      const h = await connected();
      const status = (online: boolean) => h.sockets.last.emitMessage({
        type: 'machine.status', machineId: 'mbp', online, lastSeenAt: 1,
      });
      const read = () => h.client.loadSubagentHistory('mbp', 's', 'P');
      const requestId = () => {
        const frame = h.sockets.last.sentFrames.at(-1)!;
        if (frame.type !== 'relay') throw new Error('missing request');
        return (openJson({ nonce: frame.nonce, ciphertext: frame.ciphertext }, h.client.publicKeys.box, agent.secretKey) as
          { reqId: string }).reqId;
      };
      try {
        status(true);
        h.sockets.last.emitMessage(h.a2c({ type: 'tool.start', sessionId: 's', toolUseId: 'P', toolName: 'Agent', argSummary: 'work' }, 1));
        const old = read();
        const result = old.then(() => 'resolved', () => 'rejected');
        const oldId = requestId();
        h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { name: 'test', platform: 'darwin',
          osVersion: '1', agentVersion: '0.35.0', claudeVersion: '1', activeSessionCount: 0 } }, 1));
        expect(read()).toBe(old);
        if (mode === 'close') {
          h.sockets.last.emitClose(1011);
          await h.clock.advance(1000);
          h.sockets.last.emitOpen();
          h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 1 });
          h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 1 });
        } else status(false);
        status(true);
        const retry = read();
        void retry.catch(() => {});
        expect(retry).not.toBe(old);
        const newId = requestId();
        expect(await Promise.race([result, h.clock.advance(1).then(() => 'pending')])).toBe('rejected');
        expect(read()).toBe(retry);
        const respond = (reqId: string, id: string, seq: number) => h.sockets.last.emitMessage(h.a2c({
          type: 'subagent.history.response', sessionId: 's', reqId, toolUseId: 'P',
          items: [{ kind: 'tool', id, ts: 1, toolName: 'Read', argSummary: 'file', status: 'ok' }],
        }, seq));
        respond(oldId, 'stale', 2);
        respond(newId, 'current', 3);
        await retry;
        const parent = h.client.timeline('mbp', 's').entries[0];
        expect(parent?.kind === 'tool' && parent.children?.map(c => c.id)).toEqual(['current']);
      } finally { h.client.stop(); }
    });
  }

  test('发会话级请求（带 toolUseId），应答挂到父工具条目下；同一调用并发复用 promise', async () => {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 1 });
    h.sockets.last.emitMessage(h.a2c({ type: 'tool.start', sessionId: 's1', toolUseId: 'P', toolName: 'Agent', argSummary: 'd' }, 1));
    h.sockets.last.emitMessage(
      h.a2c({ type: 'tool.end', sessionId: 's1', toolUseId: 'P', status: 'ok', durationMs: 5, resultSummary: '✓ 1 次工具调用 · 5ms' }, 2),
    );
    const relays = () => h.sockets.last.sentFrames.filter((f) => f.type === 'relay') as Extract<TransportFrame, { type: 'relay' }>[];
    const p = h.client.loadSubagentHistory('mbp', 's1', 'P');
    const before = relays().length;
    expect(h.client.loadSubagentHistory('mbp', 's1', 'P')).toBe(p);
    expect(relays().length).toBe(before);
    const relay = relays().at(-1)!;
    const req = openJson({ nonce: relay.nonce, ciphertext: relay.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
    expect(req).toMatchObject({ type: 'subagent.history.request', sessionId: 's1', toolUseId: 'P' });
    h.sockets.last.emitMessage(
      h.a2c(
        {
          type: 'subagent.history.response',
          sessionId: 's1',
          reqId: (req as { reqId: string }).reqId,
          toolUseId: 'P',
          truncated: true,
          items: [{ kind: 'tool', id: 'c1', toolName: 'Bash', argSummary: 'echo SUB1', status: 'ok', ts: 1 }],
        },
        3,
      ),
    );
    await p;
    const parent = h.client.timeline('mbp', 's1').entries[0];
    expect(parent).toMatchObject({ kind: 'tool', id: 'P', childrenLoaded: true, children: [{ id: 'c1', toolName: 'Bash' }] });
    expect(parent).toHaveProperty('childrenTruncated', true);
  });
});

describe('client · 斜杠命令补拉（session.commands.request）', () => {
  const lastSessionC2a = (h: Awaited<ReturnType<typeof connected>>): ClientToAgentEvent => {
    const relay = h.sockets.last.sentFrames.filter((f) => f.type === 'relay').at(-1) as Extract<TransportFrame, { type: 'relay' }>;
    return openJson({ nonce: relay.nonce, ciphertext: relay.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
  };
  const relayCount = (h: Awaited<ReturnType<typeof connected>>) => h.sockets.last.sentFrames.filter((f) => f.type === 'relay').length;
  const info = (agentVersion: string) => ({
    name: 'mbp',
    platform: 'darwin',
    osVersion: '25',
    agentVersion,
    claudeVersion: '2.1',
    activeSessionCount: 0,
  });
  async function online(agentVersion: string) {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 1 });
    h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: info(agentVersion) }, 1));
    return h;
  }
  const commandsResponse = (reqId: string, slashCommands: { name: string; description?: string; source: 'project' }[]) => ({
    type: 'session.commands.response' as const,
    sessionId: 's1',
    reqId,
    slashCommands,
  });

  test('agent ≥ 0.5.0：发会话级请求，应答写入 capabilities 并 emit；models / mcpServers 缺省空数组', async () => {
    const h = await online('0.5.0');
    const emitted: unknown[] = [];
    h.client.on('capabilities', (_m, sid, caps) => void emitted.push([sid, caps]));
    const p = h.client.loadCommands('mbp', 's1');
    const req = lastSessionC2a(h);
    expect(req).toMatchObject({ type: 'session.commands.request', sessionId: 's1' });
    // 同会话并发：复用同一个 promise，不再发帧
    const before = relayCount(h);
    expect(h.client.loadCommands('mbp', 's1')).toBe(p);
    expect(relayCount(h)).toBe(before);
    const cmds = [{ name: 'babysit-pr', description: 'Monitor a PR', source: 'project' as const }];
    h.sockets.last.emitMessage(h.a2c(commandsResponse((req as { reqId: string }).reqId, cmds), 1));
    await p;
    expect(h.client.capabilities('mbp', 's1')).toEqual({ slashCommands: cmds, models: [], mcpServers: [] });
    expect(emitted).toHaveLength(1);
    // 已有命令：不再请求
    const n = relayCount(h);
    await h.client.loadCommands('mbp', 's1');
    expect(relayCount(h)).toBe(n);
  });

  test('agent 版本过旧 / 未知 / 离线：不发请求', async () => {
    const h = await online('0.4.0');
    const n = relayCount(h);
    await h.client.loadCommands('mbp', 's1');
    expect(relayCount(h)).toBe(n);
    h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: info('garbage') }, 2));
    await h.client.loadCommands('mbp', 's1');
    expect(relayCount(h)).toBe(n);
    h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: info('0.5.1') }, 3));
    h.sockets.last.emitMessage({ type: 'machine.status', machineId: 'mbp', online: false, lastSeenAt: 1 });
    await h.client.loadCommands('mbp', 's1');
    expect(relayCount(h)).toBe(n);
  });

  test('init 只有空命令清单时仍补拉；保留已有 models / mcpServers', async () => {
    const h = await online('0.5.0');
    h.sockets.last.emitMessage(
      h.a2c({ type: 'session.capabilities', sessionId: 's1', slashCommands: [], models: ['opus'], mcpServers: [{ name: 'fs', state: 'connected', toolCount: 2 }] }, 1),
    );
    const p = h.client.loadCommands('mbp', 's1');
    const req = lastSessionC2a(h);
    h.sockets.last.emitMessage(h.a2c(commandsResponse((req as { reqId: string }).reqId, [{ name: 'x', description: 'X', source: 'project' }]), 2));
    await p;
    expect(h.client.capabilities('mbp', 's1')).toEqual({
      slashCommands: [{ name: 'x', description: 'X', source: 'project' }],
      models: ['opus'],
      mcpServers: [{ name: 'fs', state: 'connected', toolCount: 2 }],
    });
  });

  test('之后 SDK init 覆盖：以 init 的命令名为准，按 name 并回已知描述', async () => {
    const h = await online('0.5.0');
    const p = h.client.loadCommands('mbp', 's1');
    const req = lastSessionC2a(h);
    h.sockets.last.emitMessage(
      h.a2c(
        commandsResponse(
          (req as { reqId: string }).reqId,
          [
            { name: 'babysit-pr', description: 'Monitor a PR', source: 'project' },
            { name: 'gone', description: 'removed later', source: 'project' },
          ],
        ),
        1,
      ),
    );
    await p;
    h.sockets.last.emitMessage(
      h.a2c(
        {
          type: 'session.capabilities',
          sessionId: 's1',
          slashCommands: [
            { name: 'babysit-pr', source: 'project' },
            { name: 'new-one', source: 'project' },
          ],
          models: ['opus'],
          mcpServers: [],
        },
        2,
      ),
    );
    expect(h.client.capabilities('mbp', 's1')?.slashCommands).toEqual([
      { name: 'babysit-pr', description: 'Monitor a PR', source: 'project' },
      { name: 'new-one', source: 'project' },
    ]);
    expect(h.client.capabilities('mbp', 's1')?.models).toEqual(['opus']);
  });

  test('请求期间 init 先到：命令名以 init 为准，只并描述', async () => {
    const h = await online('0.5.0');
    const p = h.client.loadCommands('mbp', 's1');
    const req = lastSessionC2a(h);
    h.sockets.last.emitMessage(
      h.a2c({ type: 'session.capabilities', sessionId: 's1', slashCommands: [{ name: 'a', source: 'project' }], models: ['m'], mcpServers: [] }, 1),
    );
    h.sockets.last.emitMessage(
      h.a2c(
        commandsResponse(
          (req as { reqId: string }).reqId,
          [
            { name: 'a', description: 'A', source: 'project' },
            { name: 'b', description: 'B', source: 'project' },
          ],
        ),
        2,
      ),
    );
    await p;
    expect(h.client.capabilities('mbp', 's1')).toEqual({
      slashCommands: [{ name: 'a', description: 'A', source: 'project' }],
      models: ['m'],
      mcpServers: [],
    });
  });

  test('超时 reject；inflight 清掉，之后可重试', async () => {
    const h = await online('0.5.0');
    const p = h.client.loadCommands('mbp', 's1');
    await h.clock.advance(30_000);
    await expect(p).rejects.toThrow(/超时/);
    const n = relayCount(h);
    void h.client.loadCommands('mbp', 's1').catch(() => {});
    expect(relayCount(h)).toBe(n + 1);
  });
});

describe('client · 扩展代发的消息（adoptAgentSentInput）', () => {
  const localEntry = (h: Awaited<ReturnType<typeof connected>>, sid: string, id: string) =>
    h.client.timeline('mbp', sid).entries.find((e): e is UserEntry => e.kind === 'user' && e.local && e.id === id);
  test('会话忙：补一条排队条目，排队回执后可撤回', async () => {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.client.adoptAgentSentInput('mbp', 's1', 'x1', '继续');
    expect(localEntry(h, 's1', 'x1')).toMatchObject({ status: 'queued', text: '继续' });
  });

  test('回显先到：不重复补', async () => {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'user.message', sessionId: 's1', messageId: 'x1', clientMsgId: 'x1', text: '继续' }, 1));
    h.client.adoptAgentSentInput('mbp', 's1', 'x1', '继续');
    expect(h.client.timeline('mbp', 's1').entries.filter((e) => e.kind === 'user')).toHaveLength(1);
  });

  test('取消回执先到：补成「已停止，未发送」而不是永远排队；撤回的不补', async () => {
    const h = await connected();
    h.sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: 'x1', reason: 'stopped' }, 1));
    h.sockets.last.emitMessage(h.a2c({ type: 'input.cancelled', sessionId: 's1', clientMsgId: 'x2', reason: 'recalled' }, 2));
    h.client.adoptAgentSentInput('mbp', 's1', 'x1', '一');
    h.client.adoptAgentSentInput('mbp', 's1', 'x2', '二');
    expect(localEntry(h, 's1', 'x1')).toMatchObject({ status: 'cancelled', failReason: '已停止，未发送' });
    expect(localEntry(h, 's1', 'x2')).toBeUndefined();
  });
});

test('Super Agent retries a lost receipt with a new request ID and identical command', async () => {
  const { SuperWorkspace } = await import('./super-agent.ts');
  const h = await connected();
  const socket = h.sockets.last;
  socket.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 1 });
  socket.emitMessage(h.a2c({ type: 'machine.info', info: {
    name: 'Synthetic', platform: 'test', osVersion: '1', agentVersion: '1', claudeVersion: '1',
    activeSessionCount: 0, superAgent: { version: 1, enabled: true },
  } }, 1));
  const workspace = new SuperWorkspace(h.client, 'mbp');
  const ready = workspace.refresh();
  socket.emitMessage(h.a2c({ type: 'super.open.response', version: 1, reqId: 'u1', token: crypto.randomUUID(),
    epoch: crypto.randomUUID(), enabled: true, revision: 1, cursor: 0 }, 2));
  await ready;
  const result = workspace.command({ type: 'conversation.create', title: 'Synthetic' });
  function sent() {
    const frame = socket.sentFrames.filter(f => f.type === 'relay').at(-1)!;
    const event = openJson({ nonce: frame.nonce, ciphertext: frame.ciphertext }, h.client.publicKeys.box, agent.secretKey) as ClientToAgentEvent;
    if (event.type !== 'super.command.request') throw Error('missing command');
    return event;
  }
  const first = sent();
  await h.clock.advance(10000);
  await flushMicrotasks(10);
  const retry = sent();
  expect(retry.reqId).not.toBe(first.reqId);
  expect(retry.command).toEqual(first.command);
  const id = crypto.randomUUID();
  socket.emitMessage(h.a2c({ type: 'super.command.response', reqId: first.reqId, result: { ok: false, reason: 'conflict' } }, 3));
  socket.emitMessage(h.a2c({ type: 'super.command.response', reqId: retry.reqId, result: { ok: true, id, cursor: 1 } }, 4));
  // The timeout also started a machine-stream probe. Until its boundary,
  // responses stay buffered with replay frames, even for the retry.
  expect(socket.sentFrames.filter(f => f.type === 'sync.request').at(-1)).toMatchObject({ sinceSeq: 2 });
  expect(h.events).not.toContain('super.command.response');
  socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 2 });
  expect(await result).toBe(id);
  workspace.close();
  h.client.stop();
});

test('only the requested machine can settle a pending request', async () => {
  const kv = new MemoryKv();
  const sockets = new FakeSocketFactory();
  const other = generateKeyPair();
  const paired = (agentBoxPubKey: string) => ({ agentBoxPubKey, pairedAt: 1, outSeq: {}, inCursors: {}, sessions: {} });
  kv.set(KV_PEER, JSON.stringify(peerWith({ first: paired(agent.publicKey), second: paired(other.publicKey) })));
  const client = await makeClient(kv, new MemoryDocStore(), new FakeClock(), sockets);
  client.start();
  await flushMicrotasks(10);
  sockets.last.emitOpen();
  for (const machineId of ['first', 'second']) {
    sockets.last.emitMessage({ type: 'sync.done', machineId, upTo: 0 });
  }
  const reqId = 'shared';
  type OpenRequest = Extract<import('./outbox.ts').OutboundBody, { type: 'super.open.request' }>;
  const open = (machine: string) => client.request<OpenRequest>(machine, { type: 'super.open.request', version: 1, reqId });
  const result = open('first');
  await expect(open('second')).rejects.toThrow('正在使用');
  const reply = (machineId: string, pair: BoxKeyPair, reason: 'reopen' | 'disabled') =>
    sockets.last.emitMessage(sealA2c({ type: 'super.error', reqId, reason }, 1,
      { agentSecretKey: pair.secretKey, clientPublicKey: client.publicKeys.box }, machineId, client.deviceId));
  reply('second', other, 'disabled');
  reply('first', agent, 'reopen');
  expect(await result).toMatchObject({ reason: 'reopen' });
  client.stop();
});

test('reconnect invalidates live approvals before negotiation and discards older open responses', async () => {
  const { SuperWorkspace } = await import('./super-agent.ts');
  const ticket = 'action:' + crypto.randomUUID();
  const sessions: string[] = [];
  let actions = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const client = {
    liveGeneration: 1,
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, liveActions: true } } }),
    connection: { status: 'open' },
    request: async (_machine: string, body: { type: string; liveSession: string }) => {
      if (body.type !== 'super.open.request') {
        actions++;
        return { type: 'super.action.response', challenge: crypto.randomUUID(), accepted: true };
      }
      sessions.push(body.liveSession);
      const first = sessions.length === 1;
      if (sessions.length === 2) await blocked;
      return { type: 'super.open.response', cursor: 0, epoch: crypto.randomUUID(), token: crypto.randomUUID(),
        revision: 1, enabled: true, liveActions: first ? [{ ticket }] : [] };
    },
  };
  const workspace = new SuperWorkspace(client as unknown as TrineClient, 'synthetic');
  await workspace.refresh();
  client.liveGeneration++;
  const pending = workspace.refresh();
  await expect(workspace.decide(ticket, true)).rejects.toThrow('失效');
  client.liveGeneration++;
  await workspace.refresh();
  const current = workspace.generation;
  release();
  await expect(pending).rejects.toThrow('连接');
  expect(workspace.generation).toBe(current);
  expect(new Set(sessions).size).toBe(3);
  expect(actions).toBe(0);
  workspace.close();
});

test('Super Agent detail watermark never advances the change index', async () => {
  const { SuperWorkspace } = await import('./super-agent.ts');
  const epoch = crypto.randomUUID();
  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  let head = 1;
  const cursors: number[] = [];
  const client = {
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true } } }),
    connection: { status: 'open' },
    request: async (_machine: string, body: { type: string; after: number; query: { type: string } }) => {
      if (body.type === 'super.open.request') {
        return { type: 'super.open.response', cursor: head, epoch, token, revision: 1, enabled: true };
      }
      if (body.type === 'super.sync.request') {
        cursors.push(body.after);
        return { type: 'super.sync.response', epoch, cursor: head, changes: [
          { cursor: head, kind: head === 1 ? 'conversation.create' : 'message.append', objectId: id },
        ] };
      }
      head = 2;
      const view = body.query.type === 'conversation' ? { type: 'conversation', id, taskIds: [] }
        : { type: 'messages', id, messages: [{ cursor: 2, text: 'Later' }] };
      return { type: 'super.read.response', epoch, cursor: head, view };
    },
  } as unknown as TrineClient;
  const workspace = new SuperWorkspace(client, 'synthetic');
  await workspace.refresh();
  expect((await workspace.refresh()).messages.map(m => m.text)).toEqual(['Later']);
  expect(cursors).toEqual([0, 1]);
});

test('file reports follow the first page only and cannot survive a changed revision or pairing', async () => {
  const { SuperWorkspace } = await import('./super-agent.ts');
  const epoch = crypto.randomUUID();
  const topic = crypto.randomUUID();
  const target = { id: crypto.randomUUID(), taskRevision: 7 };
  const links = Array.from({ length: 101 }, () => crypto.randomUUID()).sort();
  const requests: (number | undefined)[] = [];
  let token = crypto.randomUUID();
  let changed = false;
  const client = {
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, fileReport: true } } }),
    connection: { status: 'open' },
    request: async (_machine: string, { type, query }: {
      type: string; query: { type: string; afterId?: string; fileReport?: number };
    }) => {
      if (type === 'super.open.request') return { type: 'super.open.response', cursor: 1, epoch, token, revision: 1, enabled: true };
      if (type === 'super.sync.request') return { type: 'super.sync.response', epoch, cursor: 1, changes: [
        { cursor: 1, kind: 'conversation.create', objectId: topic },
      ] };
      const reply = { type: 'super.read.response', epoch };
      if (query.type === 'conversation') return { ...reply, view: { type: 'conversation', id: topic, taskIds: [target.id] } };
      requests.push(query.fileReport);
      const passed = { verdict: 'passed', items: ['passed'] };
      return { ...reply, view: { type: 'task', ...target,
        ...(query.afterId && changed && { taskRevision: 8 }),
        ...(query.fileReport && { fileReport: { scope: 'file-check-v1', review: passed, tests: passed } }),
        conversationIds: query.afterId ? links.slice(100) : links.slice(0, 100) } };
    },
  } as unknown as TrineClient;
  const workspace = new SuperWorkspace(client, 'synthetic');
  await workspace.refresh();
  const read = () => workspace.refresh(topic, target);
  const task = (await read()).tasks[0]!;
  expect(task.conversationIds).toEqual(links);
  expect(task.fileReport?.review.verdict).toBe('passed');
  expect(requests).toEqual([undefined, undefined, 7, undefined]);
  changed = true;
  await expect(read()).rejects.toThrow('任务已更新');
  changed = false;
  token = crypto.randomUUID();
  expect((await read()).tasks[0]).not.toHaveProperty('fileReport');
  expect(requests.slice(-2)).toEqual([undefined, undefined]);
});

describe('client · 半开恢复', () => {
  const done = { type: 'sync.done', machineId: 'mbp', upTo: 0 } as const;

  test('创建超时后探测上行，其他入站不续期，恢复后只发新请求', async () => {
    const h = await connected();
    const old = h.sockets.last;
    const create = () => h.client.createSession('mbp', { cwd: '/', model: 'm', permissionMode: 'default' });
    const result = create().catch((e: unknown) => e);
    await h.clock.advance(10_000);
    expect(await result).toBeInstanceOf(RequestTimeoutError);
    expect(old.sentFrames.at(-1)?.type).toBe('sync.request');
    await h.clock.advance(20_000);
    old.emitMessage(h.a2c({ type: 'run.state', sessionId: 'other', state: 'idle' }, 1));
    await h.clock.advance(6_000);
    expect(old.closed).not.toBeNull();
    const next = h.sockets.last;
    next.emitOpen();
    next.emitMessage(done);
    expect(next.sentFrames.some((f) => f.type === 'relay')).toBe(false);
    const p = create();
    const session = { sessionId: 'new', title: '', state: 'idle' as const, lastActivityAt: 1, cwd: '/', model: 'm', permissionMode: 'default' as const, costUsd: 0 };
    next.emitMessage(h.a2c({ type: 'session.create.response', reqId: 'u2', session }, 1));
    expect(await p).toMatchObject({ sessionId: 'new' });
  });

  test('缺 done 时不放行抢先的 live，重复帧不续期，新连接从 40 重补', async () => {
    const h = await connected({ inCursors: { '': 40 } });
    const old = h.sockets.last;
    h.client.wake();
    const frame = (seq: number) => h.a2c({ type: 'session.list.response', reqId: 'list', sessions: [] }, seq);
    old.emitMessage(frame(47));
    await h.clock.advance(20_000);
    old.emitMessage(frame(42));
    await h.clock.advance(20_000);
    expect(old.closed).toBeNull();
    old.emitMessage(frame(42));
    await h.clock.advance(6_000);
    expect(h.events).toEqual([]);
    expect(old.closed).not.toBeNull();
    const next = h.sockets.last;
    next.emitOpen();
    expect(next.sentFrames[1]).toMatchObject({ sinceSeq: 40 });
    next.emitMessage(frame(47));
    old.emitMessage({ ...done, upTo: 47 });
    old.emitClose(4006);
    expect(h.events).toEqual([]);
    next.emitMessage(frame(42));
    next.emitMessage(frame(45));
    next.emitMessage({ ...done, upTo: 47 });
    expect(h.events).toEqual(Array(3).fill('session.list.response'));
  });

  test('空闲探测与唤醒合并，agent 离线仍可验证 relay，后台暂停，停止后不再探测', async () => {
    const h = await connected();
    const socket = h.sockets.last;
    socket.emitMessage({ type: 'machine.status', machineId: 'mbp', online: false, lastSeenAt: 1 });
    await h.clock.advance(60_000);
    h.client.wake();
    h.client.wake();
    expect(socket.sentFrames).toHaveLength(3);
    socket.emitMessage(done);
    await h.clock.advance(60_000);
    expect(socket.sentFrames).toHaveLength(4);
    h.client.setHidden(true);
    await h.clock.advance(600_000);
    expect(socket.closed).toBeNull();
    h.client.setHidden(false);
    await h.clock.advance(24_999);
    socket.emitMessage(done);
    expect(h.client.connection.status).toBe('open');
    h.client.stop();
    await h.clock.advance(120_000);
    expect(socket.sentFrames).toHaveLength(4);
    expect(h.clock.pending).toBe(0);
  });

  test('下行无应答按 1s、2s 退避，连续三轮失败等待手动重连，不重发输入与审批', async () => {
    const h = await connected();
    h.client.sendInput('mbp', 's', 'hi');
    h.client.respondPermission('mbp', 's', 'r', 'deny');
    for (const delay of [1000, 2000]) {
      await h.clock.advance(25_000);
      expect(h.client.connection.nextRetryAt).toBe(h.clock.now() + delay);
      await h.clock.advance(delay);
      h.sockets.last.emitOpen();
      h.sockets.last.emitMessage(done);
      expect(h.sockets.last.sentFrames.some((f) => f.type === 'relay')).toBe(false);
    }
    await h.clock.advance(120_000);
    expect(h.client.connection).toMatchObject({ status: 'backoff', nextRetryAt: null });
    h.client.setHidden(true);
    h.client.setHidden(false);
    expect(h.sockets.sockets).toHaveLength(3);
    h.client.wake();
    h.sockets.last.emitOpen();
    h.sockets.last.emitMessage(done);
    h.sockets.last.emitMessage({ ...done, sessionId: 's' });
    expect(h.client.connection.status).toBe('open');
    expect(h.client.syncing).toEqual({});
  });

  test('尚未发出的创建请求超时后不再冲出队列', async () => {
    const h = await connected();
    h.sockets.last.emitClose();
    const result = h.client.createSession('mbp', { cwd: '/', model: 'm', permissionMode: 'default' }).catch((e: unknown) => e);
    expect(h.client.queuedCount).toBe(1);
    await h.clock.advance(10_000);
    expect(await result).toBeInstanceOf(RequestTimeoutError);
    expect(h.client.queuedCount).toBe(0);
    h.sockets.last.emitOpen();
    expect(h.sockets.last.sentFrames.some((f) => f.type === 'relay')).toBe(false);
  });

  test('回填中新增本地消息，重连仍从零回填', async () => {
    const h = await connected({ inCursors: { s: 12 }, sessions: { s: { lastActivityAt: new FakeClock().now() } } });
    h.client.sendInput('mbp', 's', 'hi');
    await h.clock.advance(26_000);
    h.sockets.last.emitOpen();
    expect(h.sockets.last.sentFrames.at(-1)).toMatchObject({ sessionId: 's', sinceSeq: 0 });
    expect(h.client.syncing['mbp/s']).toBe('backfill');
  });

  test('探测中重置游标，等旧 done 后再从零同步，不应用旧暂存', async () => {
    const h = await connected({ inCursors: { '': 40 } });
    h.client.wake();
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'old', sessions: [] }, 47));
    h.client.resetScopeCursor('mbp', '');
    expect(h.sockets.last.sentFrames).toHaveLength(3);
    h.sockets.last.emitMessage({ ...done, upTo: 47 });
    expect(h.events).toEqual([]);
    expect(h.sockets.last.sentFrames.at(-1)).toMatchObject({ sinceSeq: 0 });
    h.sockets.last.emitMessage(h.a2c({ type: 'session.list.response', reqId: 'new', sessions: [] }, 1));
    h.sockets.last.emitMessage({ ...done, upTo: 1 });
    expect(h.events).toEqual(['session.list.response']);
  });

  test('同流持续有新帧但一直缺 done，等待有上限', async () => {
    const h = await connected();
    h.client.openSession('mbp', 's');
    for (let seq = 1; seq <= 15; seq++) {
      h.sockets.last.emitMessage(h.a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, seq));
      await h.clock.advance(20_000);
    }
    expect(h.client.connection.status).toBe('backoff');
    expect(h.events).toEqual([]);
  });

  test('relay 在 done 前反复关闭，不能通过 open 绕过失败上限', async () => {
    const h = await connected();
    h.client.wake();
    for (const delay of [1000, 2000]) {
      h.sockets.last.emitClose(1011);
      await h.clock.advance(delay);
      h.sockets.last.emitOpen();
    }
    h.sockets.last.emitClose(1011);
    expect(h.client.connection).toMatchObject({ status: 'backoff', nextRetryAt: null });
    await h.clock.advance(60_000);
    expect(h.sockets.sockets).toHaveLength(3);
  });
});

for (const boundary of ['timeout', 'disconnect', 'receipt'] as const) {
  test(`Super Agent removes stale machine requests from retry buffers on ${boundary}`, async () => {
    const h = await connected();
    const socket = h.sockets.last;
    const generation = h.client.liveGeneration;
    const reqId = 'bound';
    type Open = Extract<import('./outbox.ts').OutboundBody, { type: 'super.open.request' }>;
    const send = () => h.client.request<Open>('mbp', { type: 'super.open.request', version: 1, reqId });
    const response = send().catch((e: unknown) => e);
    const frame = socket.sentFrames.find(f => f.type === 'relay')!;
    if (boundary === 'timeout') {
      await h.clock.advance(10000);
      expect(await response).toBeInstanceOf(RequestTimeoutError);
    } else if (boundary === 'receipt') {
      socket.emitMessage(h.a2c({ type: 'super.error', reqId, reason: 'disabled' }, 1));
      expect(await response).toMatchObject({ type: 'super.error' });
    } else {
      socket.emitClose(1011);
      expect(await response).toBeInstanceOf(Error);
      await expect(send()).rejects.toThrow('断开');
      await h.clock.advance(1000);
      h.sockets.last.emitOpen();
    }
    expect(h.client.liveGeneration).toBe(generation + Number(boundary === 'disconnect'));
    const live = h.sockets.last;
    const count = () => live.sentFrames.filter(f => f.type === 'relay').length;
    const before = count();
    live.emitMessage({ type: 'relay.reject', machineId: 'mbp', seq: frame.seq,
      reason: 'seq_not_monotonic', expectedAfter: frame.seq + 1 });
    expect(count()).toBe(before);
    h.client.stop();
  });
}

test('paged replay holds newer live events across page boundaries', async () => {
  const h = await connected();
  const socket = h.sockets.last;
  h.client.openSession('mbp', 's');
  const frame = (seq: number) => h.a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, seq);
  socket.emitMessage(frame(9));
  socket.emitMessage(frame(3));
  socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 3, more: true });
  expect(h.client.timeline('mbp', 's').entries.map(e => e.seq)).toEqual([3]);
  expect(socket.sentFrames.at(-1)).toMatchObject({ sinceSeq: 3, paged: true });
  socket.emitMessage(frame(7));
  socket.emitMessage(frame(9));
  socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 9 });
  expect(h.client.timeline('mbp', 's').entries.map(e => e.seq)).toEqual([3, 7, 9]);
});

test('closing a cold session cancels at a page boundary without leaving partial history', async () => {
  const h = await connected({ inCursors: { s: 10 }, sessions: { s: { lastActivityAt: 1 } } });
  const socket = h.sockets.last;
  h.client.openSession('mbp', 's');
  socket.emitMessage(h.a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, 2));
  h.client.closeSession('mbp', 's');
  const before = socket.sentFrames.length;
  socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 2, more: true });
  expect(socket.sentFrames.length).toBe(before);
  expect(h.client.timeline('mbp', 's').entries).toHaveLength(0);
  h.client.openSession('mbp', 's');
  expect(socket.sentFrames.at(-1)).toMatchObject({ sinceSeq: 0, sessionId: 's' });
});

test('cold pages commit below the saved cursor and resume without replaying deltas', async () => {
  const h = await connected({ inCursors: { s: 100 }, sessions: { s: { lastActivityAt: 1 } } });
  const socket = h.sockets.last;
  const frame = (seq: number) => h.a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, seq);
  const done = (upTo: number) => socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo, more: true });
  h.client.openSession('mbp', 's');
  socket.emitMessage(frame(5));
  done(5);
  expect(h.client.timeline('mbp', 's').lastAppliedSeq).toBe(5);
  h.client.closeSession('mbp', 's');
  socket.emitMessage(frame(10));
  done(10);
  h.client.openSession('mbp', 's');
  expect(socket.sentFrames.at(-1)).toMatchObject({ sinceSeq: 5 });
  socket.emitMessage(frame(5));
  socket.emitMessage(frame(10));
  socket.emitMessage(frame(101));
  h.client.closeSession('mbp', 's');
  done(10);
  expect(socket.sentFrames.at(-1)).toMatchObject({ sinceSeq: 10 });
  socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 101 });
  expect(h.client.timeline('mbp', 's').entries.map(e => e.seq)).toEqual([5, 10, 101]);
});

test('CLI origin survives a Trine timeline save and client reload', async () => {
  const h = await connected();
  h.sockets.last.emitMessage(h.a2c({
    type: 'user.message', sessionId: 'gem', messageId: 'cli-1', clientMsgId: 'cli-1', text: 'same', origin: 'cli',
  }, 1));
  await h.clock.advance(3000);
  await flushMicrotasks(10);
  h.client.stop();
  const next = await makeClient(h.kv, h.docs, new FakeClock(), new FakeSocketFactory());
  expect(next.timeline('mbp', 'gem').entries[0]).toMatchObject({ kind: 'user', text: 'same', origin: 'cli' });
  next.stop();
});

test('reconnect requests every machine and the open timeline before cached background sessions', async () => {
  const kv = new MemoryKv();
  const docs = new MemoryDocStore();
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const machine = (ids: string[]) => ({
    agentBoxPubKey: agent.publicKey, pairedAt: 1, outSeq: {}, inCursors: {},
    sessions: Object.fromEntries(ids.map(id => [id, { lastActivityAt: 1 }])),
  });
  kv.set(KV_PEER, JSON.stringify(peerWith({ first: machine(['a']), mbp: machine(['b', 'active']) })));
  for (const key of ['first/a', 'mbp/b', 'mbp/active']) {
    await saveTimeline(docs, key, {
      ...emptyTimeline(), lastAppliedSeq: 5,
      entries: [{ kind: 'run_state', id: 'run.state:5', state: 'idle', seq: 5, ts: 1 }],
    });
  }
  const client = await makeClient(kv, docs, clock, sockets);
  client.openSession('mbp', 'active');
  client.start();
  await flushMicrotasks(10);
  sockets.last.emitOpen();
  const requests = sockets.last.sentFrames.filter(f => f.type === 'sync.request');
  expect(requests.map(f => [f.machineId, f.sessionId, f.sinceSeq])).toEqual([
    ['first', undefined, 0], ['mbp', undefined, 0],
    ['mbp', 'active', 5], ['first', 'a', 5], ['mbp', 'b', 5],
  ]);
  for (const request of requests.slice(0, 3)) {
    sockets.last.emitMessage({ ...request, type: 'sync.done', upTo: request.sinceSeq });
  }
  expect(Object.keys(client.syncing)).toEqual(['first/a', 'mbp/b']);
  client.stop();
});

test('长时任务只向支持该能力的在线 Agent 发出，断线后不复活旧请求', async () => {
  const h = await connected();
  const socket = h.sockets.last;
  const action = () => h.client.longTask('mbp', { action: 'list' });
  await expect(action()).rejects.toThrow('尚不支持');
  socket.emitMessage(h.a2c({ type: 'machine.info', info: {
    name: 'agent', platform: 'linux', osVersion: '1', agentVersion: '1', claudeVersion: '1',
    activeSessionCount: 0, longTasks: true,
  } }, 1));
  await expect(action()).rejects.toThrow('断开');
  socket.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 5 });
  const result = action();
  socket.emitMessage(h.a2c({ type: 'longTask.response', reqId: 'u1', result: { ok: true, tasks: [] } }, 2));
  expect(await result).toEqual({ ok: true, tasks: [] });
  const inspect = () => h.client.longTask('mbp', { action: 'inspect', sessionId: 'existing' });
  const empty = inspect();
  socket.emitMessage(h.a2c({ type: 'longTask.response', reqId: 'u2', result: { ok: true, native: null } }, 3));
  expect(await empty).toEqual({ ok: true, native: null });
  const existing = inspect();
  const native = { stamp: 'a'.repeat(64), status: 'active' as const, objective: 'test', tokensUsed: 1, tokenBudget: null, timeUsedSeconds: 2 };
  socket.emitMessage(h.a2c({ type: 'longTask.response', reqId: 'u3', result: { ok: true, native } }, 4));
  expect(await existing).toEqual({ ok: true, native });
  const partial = inspect();
  socket.emitMessage(h.a2c({ type: 'longTask.response', reqId: 'u4', result: { ok: true } }, 5));
  await expect(partial).rejects.toThrow('未返回原生目标');
  const lost = action();
  socket.emitClose(1011);
  await expect(lost).rejects.toThrow('核对');
  await h.clock.advance(1000);
  h.sockets.last.emitOpen();
  expect(h.sockets.last.sentFrames.filter(f => f.type === 'relay')).toHaveLength(0);
  h.client.stop();
});
