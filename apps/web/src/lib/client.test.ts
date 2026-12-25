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
  const grouped = async (count: number) => {
    const ids = Array.from({ length: count }, (_, i) => 'tool-' + i);
    const rows = ids.map(id => ({ ...tool, toolName: 'Read', id, argSummary: 'src/' + id, detailsOmitted: true }));
    const h = await connected({}, async docs => {
      await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
        items: [...rows.map(row => ({ ...row, argSummary: '', summaryOmitted: true as const })),
          { kind: 'assistant', id: 'next', text: 'ok', ts: 6 }], hasMore: true, nextBefore: ids[0]!,
      }));
    });
    const info = { name: 'test', platform: 'darwin', osVersion: '1', agentVersion: '0.38.0',
      claudeVersion: '1', activeSessionCount: 0, historyDetails: true } as const;
    h.sockets.last.emitMessage(h.a2c({ type: 'machine.info', info: { ...info, historyToolSummaries: true } }, 1));
    return { ...h, ids, rows, info };
  };

  test('展开大组按协议上限拆批，字节截断后只补缺口，重复点击、单卡详情与翻页互不干扰', async () => {
    const { client, ids, rows } = await grouped(105);
    try {
      const batches: string[][] = [];
      client.request = async (_, body) => {
        expect(body).toMatchObject({ type: 'session.history.request', omitToolDetails: true });
        expect(body).not.toHaveProperty('omitToolSummaries');
        if (!('toolSummaryIds' in body) || !Array.isArray(body.toolSummaryIds)) throw new Error('缺少批量请求');
        const batch = body.toolSummaryIds;
        batches.push(batch);
        const items = rows.filter(row => batch.includes(row.id)).slice(-80);
        return { ...response, items, hasMore: items.length < batch.length, nextBefore: items[0]!.id };
      };
      const first = client.loadToolSummaries('mbp', 's', ids);
      expect(client.loadToolSummaries('mbp', 's', ids)).toBe(first);
      await first;
      await client.loadToolSummaries('mbp', 's', ids);
      expect(batches).toEqual([ids.slice(0, 100), [...ids.slice(0, 20), ...ids.slice(100)]]);
      const tl = client.timeline('mbp', 's');
      expect(tl.history).toEqual({ hasMore: true, cursor: ids[0]! });
      expect(tl.entries.slice(0, -1).every(e => e.kind === 'tool' && e.detailsOmitted && !e.summaryOmitted)).toBeTrue();
    } finally { client.stop(); }
  });

  test('摘要读取断链、缺失、应答不匹配可重试，降级后按普通历史补齐已有缓存', async () => {
    const { client, ids, rows, sockets, clock, info, a2c } = await grouped(2);
    const read = () => client.loadToolSummaries('mbp', 's', ids);
    try {
      const first = read();
      sockets.last.emitClose(1011);
      await expect(first).rejects.toThrow('断开');
      await clock.advance(1000);
      sockets.last.emitOpen();
      sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 1 });
      sockets.last.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 0 });
      for (const bad of [{ items: [] }, { items: rows, sessionId: 'other' }, { items: [tool] }]) {
        client.request = async () => ({ ...response, ...bad });
        await expect(read()).rejects.toThrow();
        expect(client.timeline('mbp', 's').entries[0]).toHaveProperty('summaryOmitted', true);
      }
      sockets.last.emitMessage(a2c({ type: 'machine.info', info }, 2));
      client.request = async (_, body) => {
        expect(body).toMatchObject({ type: 'session.history.request', before: 'next', limit: 2, omitToolDetails: true });
        expect(body).not.toHaveProperty('toolSummaryIds');
        return { ...response, items: rows };
      };
      await read();
      expect(client.timeline('mbp', 's').entries[0]).toMatchObject(rows[0]!);
      expect(client.timeline('mbp', 's').history).toEqual({ hasMore: true, cursor: ids[0]! });
    } finally { client.stop(); }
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
  test('正文断链重试保留偏移，迟到应答不改变分页或覆盖新段', async () => {
    const historyText = { total: 6, version: 'a'.repeat(64) };
    const item = { kind: 'assistant', id: 'reply', text: 'abcd', historyText, ts: 5 } as const;
    const h = await connected({}, async docs => {
      await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
        items: [item], hasMore: true, nextBefore: item.id,
      }));
    });
    const read = () => {
      const entry = h.client.timeline('mbp','s').entries[0]!;
      if (entry.kind !== 'assistant') throw new Error('missing reply');
      return h.client.loadHistoryText('mbp', 's', entry);
    };
    const range = { ...historyText, kind: item.kind, id: item.id, offset: 4 };
    const lastRequest = () => {
      const frame = h.sockets.last.sentFrames.at(-1)!;
      if (frame.type !== 'relay') throw new Error('missing request');
      const req = openJson({ nonce: frame.nonce, ciphertext: frame.ciphertext }, h.client.publicKeys.box, agent.secretKey) as { reqId: string };
      expect(req).toMatchObject({ type: 'session.history.request', textRange: range });
      return req.reqId;
    };
    try {
      const first = read();
      expect(read()).toBe(first);
      const result = first.then(() => 'resolved', () => 'rejected');
      const old = lastRequest();
      h.sockets.last.emitClose(1011);
      await h.clock.advance(1000);
      const socket = h.sockets.last;
      socket.emitOpen();
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 0 });
      socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's', upTo: 0 });
      expect(await result).toBe('rejected');
      const retry = read();
      const next = lastRequest();
      const respond = (reqId: string, text: string, seq: number) => socket.emitMessage(h.a2c({
        type: 'session.history.response', sessionId: 's', reqId, items: [], hasMore: false, textChunk: { ...range, text },
      }, seq));
      respond(old, 'xx', 1);
      respond(next, 'ef', 2);
      await retry;
      const tl = h.client.timeline('mbp', 's');
      expect(tl.entries[0]).toHaveProperty('text', 'abcdef');
      expect(tl.history).toEqual({ hasMore: true, cursor: 'reply' });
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
  async function coldSessions(missing = false) {
    const ids = Array.from({ length: 100 }, (_, i) => 's' + i);
    const reads: string[] = [];
    const gate = Promise.withResolvers<void>();
    const h = await connected({
      sessions: Object.fromEntries(ids.map((id, i) => [id, { lastActivityAt: i + 1 }])),
      inCursors: { s0: 9 },
    }, async docs => {
      for (const id of ids) {
        await saveTimeline(docs, 'mbp/' + id, { ...emptyTimeline(), lastAppliedSeq: 5,
          history: { hasMore: false }, historyWindow: ['reply'],
          entries: [{ kind: 'assistant', id: 'reply', text: 'a', done: false, thinking: false, seq: 5, ts: 1 }] });
      }
      const get = docs.get.bind(docs);
      docs.get = async key => {
        if (key.startsWith('timeline:')) reads.push(key);
        const result = await get(key);
        if (key === 'timeline:mbp/s0') {
          await gate.promise;
          if (missing) return undefined;
        }
        return result;
      };
    });
    const socket = h.sockets.last;
    const syncs = () => socket.sentFrames.filter(f => f.type === 'sync.request' && f.sessionId);
    return { ...h, reads, socket, syncs, release: async () => { gate.resolve(); await flushMicrotasks(12); } };
  }

  test('启动只读最近三份缓存，打开旧会话与新帧共用一次读取，发送不等读盘', async () => {
    const { client, socket, a2c, reads, syncs, release, clock, docs } = await coldSessions();
    expect(reads).toEqual(['timeline:mbp/s99', 'timeline:mbp/s98', 'timeline:mbp/s97']);
    expect(syncs()).toHaveLength(3);
    client.openSession('mbp', 's0');
    const id = client.sendInput('mbp', 's0', '继续');
    expect(socket.sentFrames.at(-1)).toMatchObject({ type: 'relay', sessionId: 's0' });
    socket.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's0', messageId: 'reply', text: 'c' }, 7));
    await clock.advance(100);
    expect(reads).toHaveLength(4);
    expect(client.timeline('mbp', 's0').entries[0]).toMatchObject({ id, status: 'sending' });
    await release();
    expect(syncs().at(-1)).toMatchObject({ sessionId: 's0', sinceSeq: 5 });
    socket.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's0', messageId: 'reply', text: 'b' }, 6));
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's0', upTo: 6 });
    await clock.advance(100);
    expect((await loadTimeline(docs, 'mbp/s0'))?.entries).toMatchObject([{ text: 'abc' }, { id }]);
    client.stop();
  });

  test('延后读取时缓存已被清理，期间发送的消息不会阻止回填', async () => {
    const { client, socket, a2c, release, syncs } = await coldSessions(true);
    client.openSession('mbp', 's0');
    const id = client.sendInput('mbp', 's0', '继续');
    await release();
    expect(syncs().at(-1)).toMatchObject({ sessionId: 's0', sinceSeq: 0 });
    socket.emitMessage(a2c({ type: 'assistant.done', sessionId: 's0', messageId: 'old', text: '前文' }, 5));
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's0', upTo: 5 });
    expect(client.timeline('mbp', 's0').entries.map(e => e.id).sort()).toEqual(['old', id]);
    client.stop();
  });

  test('旧主标签退出后迟到的读取不覆盖新主写入，命中的短会话不重读转录', async () => {
    const { client, kv, release, socket } = await coldSessions();
    client.openSession('mbp', 's1');
    await client.loadHistory('mbp', 's1');
    client.openSession('mbp', 's0');
    client.stop();
    const newer = JSON.stringify(peerWith({}));
    kv.set(KV_PEER, newer);
    await release();
    expect(kv.get(KV_PEER)).toBe(newer);
    expect(socket.sentFrames.filter(f => f.type === 'relay')).toHaveLength(0);
  });

  test('首个新帧触发延迟缓存的增量同步，删除中的读取不会重建时间线', async () => {
    const { client, socket, a2c, reads, syncs, release } = await coldSessions();
    const live = (sessionId: string) => a2c({ type: 'run.state', sessionId, state: 'running' }, 7);
    socket.emitMessage(live('s0'));
    socket.emitMessage(live('s1'));
    socket.emitMessage(a2c({ type: 'session.removed', targetSessionId: 's0' }, 1));
    await release();
    expect(reads).toHaveLength(5);
    expect(syncs()).toHaveLength(4);
    expect(syncs().at(-1)).toMatchObject({ sessionId: 's1', sinceSeq: 5 });
    expect(client.timeline('mbp', 's0').entries).toEqual([]);
    socket.emitMessage({ type: 'sync.done', machineId: 'mbp', sessionId: 's1', upTo: 5 });
    expect(client.timeline('mbp', 's1').entries.map(e => e.seq)).toEqual([5, 7]);
    client.stop();
  });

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

  test('补发旧的运行状态时，会话列表和最新页不覆盖机器已推送的新状态', async () => {
    const { client, sockets, a2c } = await connected();
    const socket = sockets.last;
    client.openSession('mbp', 's');
    const read = client.loadHistory('mbp', 's');
    const session = { ...meta('s'), state: 'running' as const };
    socket.emitMessage(a2c({ type: 'session.updated', session }, 1));
    socket.emitMessage(a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, 1, session.lastActivityAt - 100));
    const boundary = { type: 'sync.done', machineId: 'mbp', sessionId: 's' } as const;
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    socket.emitMessage(a2c({ type: 'session.history.response', sessionId: 's', reqId: 'u1',
      items: [{ kind: 'user', id: 'sent', text: '继续', ts: session.lastActivityAt }], hasMore: false }, 8));
    await read;
    expect(client.sessions('mbp').s?.state).toBe('running');
    expect(client.visibleTimeline('mbp', 's').state).toBe('running');
    socket.emitMessage(a2c({ type: 'run.state', sessionId: 's', state: 'running' }, 7));
    socket.emitMessage({ ...boundary, upTo: 8 });
    socket.emitMessage(a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, 9));
    expect(client.sessions('mbp').s?.state).toBe('idle');
    expect(client.visibleTimeline('mbp', 's').state).toBe('idle');
    client.stop();
  });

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
  type TaskRequest = Extract<import('./outbox.ts').OutboundBody, { type: 'longTask.request' }>;
  const command = { action: 'get', id: crypto.randomUUID() } as const;
  const ask = (machine: string) => client.request<TaskRequest>(machine, { type: 'longTask.request', command, reqId });
  const result = ask('first');
  await expect(ask('second')).rejects.toThrow('正在使用');
  const reply = (machineId: string, pair: BoxKeyPair, error: string) =>
    sockets.last.emitMessage(sealA2c({ type: 'longTask.response', reqId, result: { ok: false, error } }, 1,
      { agentSecretKey: pair.secretKey, clientPublicKey: client.publicKeys.box }, machineId, client.deviceId));
  reply('second', other, 'second');
  reply('first', agent, 'first');
  expect(await result).toMatchObject({ result: { error: 'first' } });
  client.stop();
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
  test(`connection-bound task requests never reach the retry buffer (${boundary})`, async () => {
    const h = await connected();
    const socket = h.sockets.last;
    const generation = h.client.liveGeneration;
    const reqId = 'bound';
    type TaskRequest = Extract<import('./outbox.ts').OutboundBody, { type: 'longTask.request' }>;
    const send = () => h.client.request<TaskRequest>('mbp', {
      type: 'longTask.request', command: { action: 'get', id: '00000000-0000-4000-8000-000000000000' }, reqId,
    });
    const response = send().catch((e: unknown) => e);
    const frame = socket.sentFrames.find(f => f.type === 'relay')!;
    if (boundary === 'timeout') {
      await h.clock.advance(10000);
      expect(await response).toBeInstanceOf(RequestTimeoutError);
    } else if (boundary === 'receipt') {
      socket.emitMessage(h.a2c({ type: 'longTask.response', reqId, result: { ok: false, error: 'synthetic' } }, 1));
      expect(await response).toMatchObject({ type: 'longTask.response' });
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

describe('最新转录与按序补发并行', () => {
  const page = {
    type: 'session.history.response', sessionId: 's', reqId: 'u1',
    items: [{ kind: 'assistant', id: 'tail', text: '最新', ts: 123 }], hasMore: true, nextBefore: 'tail',
  } satisfies A2cBody;
  const boundary = { type: 'sync.done', machineId: 'mbp', sessionId: 's' } as const;
  const old = { type: 'assistant.done', sessionId: 's', messageId: 'old', text: '旧消息' } as const;
  const start = async () => {
    const h = await connected();
    const socket = h.sockets.last;
    h.client.openSession('mbp', 's');
    const read = h.client.loadHistory('mbp', 's');
    return { ...h, socket, read, visible: () => h.client.visibleTimeline('mbp', 's').entries.map(e => e.id) };
  };

  for (const first of ['动作结果', '最新页']) {
    test('扩展代发，执行回显先到，随后收到' + first + '时没有多余的排队条目', async () => {
      const { client, socket, a2c, read } = await start();
      socket.emitMessage(a2c({ type: 'user.message', sessionId: 's', clientMsgId: 'ext',
        messageId: 'ext', uuid: 'row', text: '继续' }, 3));
      const adopt = () => client.adoptAgentSentInput('mbp', 's', 'ext', '继续');
      const check = () => {
        const rows = client.visibleTimeline('mbp', 's').entries.filter(e => e.kind === 'user');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: 'ext', status: 'confirmed', uuid: 'row' });
      };
      if (first === '动作结果') {
        adopt();
        check();
      }
      socket.emitMessage(a2c({ ...page, nextBefore: 'row', items: [
        { kind: 'user', id: 'row', ts: 2, text: '继续' }, ...page.items,
      ] }, 4));
      await read;
      if (first === '最新页') adopt();
      check();
      socket.emitMessage({ ...boundary, upTo: 4 });
      check();
      client.stop();
    });
  }

  test('等最新页时排队输入已经出队，回显先显示，跨页提交和滞后的转录都不能把它藏回去', async () => {
    const { client, socket, a2c, read, visible, events } = await start();
    const id = client.sendInput('mbp', 's', '继续');
    const row = () => client.visibleTimeline('mbp', 's').entries.find(e => e.id === id);
    socket.emitMessage(a2c({ type: 'input.queued', clientMsgId: id, sessionId: 's' }, 1));
    expect(row()).toMatchObject({ status: 'queued' });
    socket.emitMessage(a2c({ ...old, messageId: 'tail' }, 3));
    socket.emitMessage(a2c({ type: 'user.message', clientMsgId: id, messageId: id, text: '继续', sessionId: 's' }, 7));
    expect(row()).toMatchObject({ status: 'confirmed' });
    client.recallQueued('mbp', 's', id, { edit: true });
    expect(socket.sentFrames.filter(f => f.type === 'relay')).toHaveLength(2);
    expect(client.timeline('mbp', 's').lastAppliedSeq).toBe(0);
    expect(events).toEqual([]);
    socket.emitMessage({ ...boundary, upTo: 7, more: true });
    expect(row()).toMatchObject({ status: 'confirmed' });
    socket.emitMessage(a2c(page, 8));
    await read;
    expect(visible()).toEqual(['tail', id]);
    socket.emitMessage(a2c({ ...old, messageId: 'reply' }, 9));
    expect(visible()).toEqual(['tail', id, 'reply']);
    socket.emitMessage({ ...boundary, upTo: 9 });
    expect(visible()).toEqual(['tail', id, 'reply']);
    expect(events.filter(e => e === 'user.message')).toHaveLength(1);
    client.stop();
  });

  test('无需读转录时也即时显示已出队的输入，断线不倒退，补发仍按序定位', async () => {
    const { client, sockets, clock, a2c, events } = await connected();
    const socket = sockets.last;
    const id = client.sendInput('mbp', 's', '继续');
    const other = client.sendInput('mbp', 's', '继续');
    const queued = a2c({ type: 'input.queued', sessionId: 's', clientMsgId: id }, 1);
    const echo = a2c({ type: 'user.message', sessionId: 's', clientMsgId: id, messageId: id, text: '继续' }, 4);
    const check = () => {
      const rows = client.visibleTimeline('mbp', 's').entries;
      expect(rows.find(e => e.id === id)).toMatchObject({ status: 'confirmed' });
      expect(rows.find(e => e.id === other)).toMatchObject({ status: 'queued' });
    };
    socket.emitMessage(queued);
    socket.emitMessage(a2c({ type: 'input.queued', sessionId: 's', clientMsgId: other }, 2));
    socket.emitMessage(echo);
    check();
    socket.emitClose();
    check();
    expect(events).toEqual([]);
    expect(client.timeline('mbp', 's').lastAppliedSeq).toBe(0);
    await clock.advance(1000);
    const next = sockets.last;
    next.emitOpen();
    next.emitMessage(queued);
    next.emitMessage(a2c(old, 3));
    next.emitMessage({ ...boundary, upTo: 3, more: true });
    check();
    next.emitMessage(echo);
    next.emitMessage({ ...boundary, upTo: 4 });
    check();
    expect(client.timeline('mbp', 's').entries.map(e => e.id)).toEqual([other, 'old', id]);
    expect(events.filter(e => e === 'user.message')).toHaveLength(1);
    client.stop();
  });

  test('已收到执行回显的失败条目不能重发，断线丢失回显帧不会将其序号写入缓存', async () => {
    const { client, sockets, a2c, clock, docs, events } = await connected();
    const id = client.sendInput('mbp', 's', '继续');
    const socket = sockets.last;
    socket.emitMessage(a2c({ type: 'input.rejected', clientMsgId: id, sessionId: 's', reason: '未确认' }, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    socket.emitMessage(a2c({ type: 'user.message', sessionId: 's', clientMsgId: id, messageId: id, text: '继续' }, 7));
    expect(client.visibleTimeline('mbp', 's').entries[0]).toMatchObject({ status: 'confirmed' });
    expect(client.retryInput('mbp', 's', id)).toBeFalse();
    expect(client.discardPending('mbp', 's', id)).toBeFalse();
    socket.emitClose();
    await clock.advance(1000);
    sockets.last.emitOpen();
    sockets.last.emitMessage({ ...boundary, upTo: 1 });
    await clock.advance(20);
    const saved = await loadTimeline(docs, 'mbp/s');
    expect(saved?.lastAppliedSeq).toBe(1);
    expect(saved?.entries[0]).toMatchObject({ id, status: 'confirmed', seq: 0 });
    expect(events).toEqual(['input.rejected']);
    client.stop();
  });

  test('转录已确认本地排队消息，断线只丢预览的其他内容，旧排队帧不复活', async () => {
    const { client, socket, a2c, read, visible, sockets, clock, docs } = await start();
    const id = client.sendInput('mbp', 's', '继续');
    const queued = a2c({ type: 'input.queued', sessionId: 's', clientMsgId: id }, 1);
    socket.emitMessage(queued);
    const history = a2c({ ...page, nextBefore: id, items: [
      { kind: 'user', id, ts: 100, text: '继续' }, ...page.items,
    ] }, 8);
    socket.emitMessage(history);
    await read;
    expect(visible()).toEqual([id, 'tail']);
    const check = () => expect(client.visibleTimeline('mbp', 's').entries[0]).toMatchObject({ id, status: 'confirmed' });
    check();
    socket.emitClose();
    expect(visible()).toEqual([id]);
    check();
    await clock.advance(1000);
    const saved = await loadTimeline(docs, 'mbp/s');
    expect(saved?.lastAppliedSeq).toBe(0);
    expect(saved?.entries.map(e => e.id)).toEqual([id]);
    expect(saved?.history).toBeUndefined();
    const next = sockets.last;
    next.emitOpen();
    next.emitMessage(queued);
    next.emitMessage({ ...boundary, upTo: 1, more: true });
    check();
    next.emitMessage(history);
    next.emitMessage({ ...boundary, upTo: 8 });
    check();
    expect(visible()).toEqual([id]);
    client.stop();
  });

  test('发送后断线，重连时最新转录已含同 ID 提问和回复，补发追上前也只显示一份', async () => {
    const { client, sockets, socket, a2c, clock, docs, read, visible, events } = await start();
    socket.emitMessage(a2c(page, 8));
    await read;
    const id = client.sendInput('mbp', 's', '继续');
    const echo = a2c({ type: 'user.message', sessionId: 's', messageId: id, clientMsgId: id, text: '继续' }, 10);
    socket.emitMessage(echo);
    socket.emitMessage(a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    socket.emitClose();
    await clock.advance(1000);
    const next = sockets.last;
    next.emitOpen();
    const refresh = client.loadHistory('mbp', 's');
    next.emitMessage(a2c({ ...page, reqId: 'u3', items: [
      ...page.items, { kind: 'user', id, text: '继续', ts: 124 },
      { kind: 'assistant', id: 'reply', text: '回答', ts: 125 },
    ] }, 20));
    await refresh;
    const check = () => {
      expect(visible()).toEqual(['tail', id, 'reply']);
      expect(client.visibleTimeline('mbp', 's').entries[1]).toMatchObject({ local: true, status: 'confirmed' });
    };
    check();
    expect(client.peer!.machines.mbp!.inCursors.s).toBe(1);
    expect(events).toEqual(['assistant.done']);
    expect((await loadTimeline(docs, 'mbp/s'))?.entries.some(e => e.id === 'reply')).toBeFalse();
    next.emitMessage(echo);
    next.emitMessage({ ...boundary, upTo: 10, more: true });
    check();
    next.emitMessage(a2c({ ...old, messageId: 'reply', text: '回答' }, 18));
    next.emitMessage({ ...boundary, upTo: 20 });
    expect(visible()).toEqual(['old', 'tail', id, 'reply']);
    expect(client.timeline('mbp', 's').entries[2]).toMatchObject({ status: 'confirmed', seq: 10 });
    expect(events.filter(e => e === 'user.message')).toHaveLength(1);
    client.stop();
  });

  for (const first of ['echo', 'page']) {
    test('回显用 UUID 关联转录，旧帧未补完也能确认，先到的是 ' + first, async () => {
      const { client, socket, a2c, read, visible } = await start();
      const id = client.sendInput('mbp', 's', '同文');
      const other = client.sendInput('mbp', 's', '同文');
      const echo = a2c({ type: 'user.message', sessionId: 's', messageId: id, clientMsgId: id,
        uuid: 'transcript', text: '同文' }, 7);
      if (first === 'echo') socket.emitMessage(echo);
      socket.emitMessage(a2c({ ...page, nextBefore: 'transcript', items: [
        { kind: 'user', id: 'transcript', text: '同文', ts: 123 }, ...page.items,
      ] }, 8));
      await read;
      if (first === 'page') socket.emitMessage(echo);
      expect(visible()).toEqual([id, 'tail', other]);
      expect(client.visibleTimeline('mbp', 's').entries[0]).toMatchObject({ status: 'confirmed', uuid: 'transcript' });
      expect(client.visibleTimeline('mbp', 's').entries[2]).toMatchObject({ status: 'sending' });
      expect(client.timeline('mbp', 's').lastAppliedSeq).toBe(0);
      socket.emitMessage({ ...boundary, upTo: 8 });
      expect(visible()).toEqual([id, 'tail', other]);
      client.stop();
    });
  }

  test('历史快照还不含刚发送的消息，迟到的回显仍能在回复前确认它，不追加已翻过的旧轮次', async () => {
    const { client, socket, a2c, read, visible } = await start();
    const id = client.sendInput('mbp', 's', '继续');
    socket.emitMessage(a2c(page, 8));
    await read;
    socket.emitMessage(a2c({ ...old, messageId: 'reply', text: '答复' }, 9));
    socket.emitMessage(a2c({ type: 'user.message', sessionId: 's', clientMsgId: 'earlier',
      messageId: 'earlier', text: '继续' }, 1));
    socket.emitMessage(a2c({ type: 'user.message', sessionId: 's', clientMsgId: id,
      messageId: id, text: '继续' }, 7));
    expect(visible()).toEqual(['tail', id, 'reply']);
    expect(client.visibleTimeline('mbp', 's').entries[1]).toMatchObject({ status: 'confirmed', seq: 7 });
    expect(client.timeline('mbp', 's').lastAppliedSeq).toBe(0);
    socket.emitMessage({ ...boundary, upTo: 9 });
    expect(client.timeline('mbp', 's').entries.filter(e => e.id === id)).toHaveLength(1);
    client.stop();
  });

  test('补发先越过历史页、还没追上已展示的实时回复时，消息和运行状态不倒退', async () => {
    const { client, socket, a2c, read, visible } = await start();
    socket.emitMessage(a2c(page, 8));
    await read;
    const id = client.sendInput('mbp', 's', '继续');
    socket.emitMessage(a2c({ type: 'user.message', sessionId: 's', clientMsgId: id, messageId: id, text: '继续' }, 10));
    socket.emitMessage(a2c({ type: 'run.state', sessionId: 's', state: 'running' }, 11));
    socket.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's', messageId: 'reply', text: 'A' }, 12));
    const check = (text: string) => {
      expect(visible()).toEqual(['tail', id, 'run.state:11', 'reply']);
      const tl = client.visibleTimeline('mbp', 's');
      expect(tl.entries[1]).toMatchObject({ status: 'confirmed' });
      expect(tl.state).toBe('running');
      expect(tl.entries.at(-1)).toMatchObject({ text });
    };
    check('A');
    socket.emitMessage({ ...boundary, upTo: 8, more: true });
    expect(client.timeline('mbp', 's').lastAppliedSeq).toBe(8);
    check('A');
    socket.emitMessage(a2c({ type: 'assistant.delta', sessionId: 's', messageId: 'reply', text: 'B' }, 13));
    socket.emitMessage({ ...boundary, upTo: 11, more: true });
    check('AB');
    socket.emitMessage({ ...boundary, upTo: 13 });
    check('AB');
    client.stop();
  });

  test('最新页及新发送的回显先展示，旧页不闪回，最终只提交一次，delta 不重复', async () => {
    const { client, socket, a2c, clock, docs, read, visible, events } = await start();
    socket.emitMessage(a2c({ ...page, reqId: 'stale' }, 2));
    socket.emitMessage(a2c({ ...page, nextBefore: 'invalid' }, 3));
    socket.emitMessage({ ...a2c(page, 8), seq: 7 });
    expect(visible()).toEqual([]);
    socket.emitMessage(a2c(page, 8));
    await read;
    expect(visible()).toEqual(['tail']);
    expect(events).toEqual([]);
    expect(client.peer!.machines.mbp!.inCursors.s).toBeUndefined();
    const id = client.sendInput('mbp', 's', '继续');
    expect(visible()).toEqual(['tail', id]);
    const echo = a2c({ type: 'user.message', sessionId: 's', messageId: 'new', clientMsgId: id, text: '继续' }, 9);
    const delta = a2c({ type: 'assistant.delta', sessionId: 's', messageId: 'reply', text: 'OK' }, 10);
    socket.emitMessage(echo);
    socket.emitMessage(delta);
    socket.emitMessage(delta);
    socket.emitMessage(a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    expect(visible()).toEqual(['tail', id, 'reply']);
    expect(client.visibleTimeline('mbp', 's').entries.at(-1)).toMatchObject({ text: 'OK' });
    expect(client.visibleTimeline('mbp', 's').entries[1]).toMatchObject({ status: 'confirmed' });
    expect(client.peer!.machines.mbp!.inCursors.s).toBe(1);
    await clock.advance(20);
    const saved = await loadTimeline(docs, 'mbp/s');
    expect(saved?.lastAppliedSeq).toBe(1);
    expect(saved?.history).toBeUndefined();
    expect(saved?.entries.map(e => e.id)).not.toContain('tail');
    socket.emitMessage(a2c({ ...old, messageId: 'tail', text: '最新全文' }, 6));
    socket.emitMessage(echo);
    socket.emitMessage({ ...boundary, upTo: 10 });
    expect(visible()).toEqual(['old', 'tail', id, 'reply']);
    expect(client.timeline('mbp', 's').entries.at(-1)).toMatchObject({ text: 'OK' });
    expect(client.timeline('mbp', 's').entries[1]).toMatchObject({ text: '最新全文' });
    expect(client.timeline('mbp', 's').history?.cursor).toBe('tail');
    expect(events.filter(e => e === 'assistant.delta')).toHaveLength(1);
    client.stop();
  });

  test('补发中展开最新页工具组和单卡详情，只提前渲染匹配的记录，按序到达才提交', async () => {
    const { client, socket, a2c, read } = await start();
    const info = { name: 'test', platform: 'darwin', osVersion: '1', agentVersion: '0.38.0',
      claudeVersion: '1', activeSessionCount: 0, historyDetails: true, historyToolSummaries: true } as const;
    const rows = ['a', 'b'].map(id => ({
      kind: 'tool', id, toolName: 'Read', argSummary: id + '.ts', status: 'ok', detailsOmitted: true, ts: 1,
    } as const));
    const first = () => client.visibleTimeline('mbp', 's').entries[0];
    socket.emitMessage(a2c({ type: 'machine.info', info }, 1));
    socket.emitMessage(a2c({ ...page, nextBefore: 'a',
      items: rows.map(row => ({ ...row, argSummary: '', summaryOmitted: true as const })),
    }, 8));
    await read;
    expect(first()).toHaveProperty('summaryOmitted', true);
    const summaries = client.loadToolSummaries('mbp', 's', ['a', 'b']);
    socket.emitMessage(a2c({ ...page, reqId: 'old', items: rows, hasMore: false }, 9));
    expect(first()).toHaveProperty('summaryOmitted', true);
    socket.emitMessage(a2c({ ...page, reqId: 'u2', items: rows, hasMore: false }, 10));
    expect(first()).toMatchObject({ argSummary: 'a.ts', detailsOmitted: true });
    const detail = client.loadToolDetail('mbp', 's', 'a');
    socket.emitMessage(a2c({ type: 'session.history.detail.response', sessionId: 's', reqId: 'u3',
      toolUseId: 'a', found: true, outputPreview: 'example' }, 11));
    expect(first()).toHaveProperty('outputPreview', 'example');
    expect(client.timeline('mbp', 's').entries).toEqual([]);
    expect(client.peer!.machines.mbp!.inCursors.s).toBeUndefined();
    socket.emitMessage({ ...boundary, upTo: 11 });
    await Promise.all([summaries, detail]);
    expect(client.timeline('mbp', 's').entries[0]).toMatchObject({ argSummary: 'a.ts', outputPreview: 'example' });
    expect(client.timeline('mbp', 's').history).toEqual({ hasMore: true, cursor: 'a' });
    expect(client.peer!.machines.mbp!.inCursors.s).toBe(11);
    client.stop();
  });

  test('最新页慢于补发时保留当前视图，追上后不再等转录，同名请求不会串会话', async () => {
    const { client, socket, a2c, visible, read } = await start();
    socket.emitMessage(a2c({ ...page, sessionId: 'other' }, 1));
    socket.emitMessage(a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    expect(visible()).toEqual([]);
    const id = client.sendInput('mbp', 's', '继续');
    expect(visible()).toEqual([id]);
    socket.emitMessage({ ...boundary, upTo: 1 });
    expect(visible()).toEqual(['old', id]);
    socket.emitMessage(a2c(page, 8));
    await read;
    expect(visible()).toContain('tail');
    client.stop();
  });

  test('等最新页时机器离线，马上回退到已提交的旧页，relay 仍继续补发', async () => {
    const { client, socket, a2c, visible, read } = await start();
    socket.emitMessage(a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    expect(visible()).toEqual([]);
    socket.emitMessage({ type: 'machine.status', machineId: 'mbp', online: false, lastSeenAt: 5 });
    await expect(read).rejects.toThrow('连接已断开');
    expect(visible()).toEqual(['old']);
    socket.emitMessage(a2c({ ...old, messageId: 'next' }, 2));
    socket.emitMessage({ ...boundary, upTo: 2 });
    expect(visible()).toEqual(['old', 'next']);
    client.stop();
  });

  test('补发结清预览中保留的审批卡，不用等所有旧页回放完', async () => {
    const { client, socket, a2c, read } = await start();
    socket.emitMessage(a2c({ type: 'permission.request', sessionId: 's', requestId: 'p', toolName: 'Write',
      requestedAt: 1, input: {} }, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    socket.emitMessage(a2c(page, 8));
    await read;
    const card = () => client.visibleTimeline('mbp', 's').entries.find(e => e.kind === 'permission');
    expect(card()?.state).toBe('pending');
    socket.emitMessage(a2c({ type: 'permission.resolved', sessionId: 's', requestId: 'p', verdict: 'allow' }, 2));
    socket.emitMessage({ ...boundary, upTo: 2, more: true });
    expect(card()?.state).toBe('resolved');
    socket.emitMessage({ ...boundary, upTo: 8 });
    expect(card()?.state).toBe('resolved');
    client.stop();
  });

  for (const reconnect of ['Web', 'Agent']) {
    test(reconnect + ' 重连且没有积压页，已缓存的会话仍为未结清的排队输入核对一次转录', async () => {
      const { client, sockets, clock, a2c } = await connected({}, async docs => {
        await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
          items: [{ kind: 'assistant', id: 'tail', text: '前文', ts: 1 }], hasMore: false,
        }));
      });
      let socket = sockets.last;
      const online = { type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 5 } as const;
      socket.emitMessage(online);
      socket.emitMessage(a2c({ type: 'machine.info', info: {
        name: 'agent', platform: 'linux', osVersion: '1', agentVersion: '0.38.0', claudeVersion: '1',
        activeSessionCount: 0, historyDetails: true,
      } }, 1));
      client.openSession('mbp', 's');
      socket.emitMessage({ ...boundary, upTo: 0 });
      const id = client.sendInput('mbp', 's', '继续');
      socket.emitMessage(a2c({ type: 'input.queued', sessionId: 's', clientMsgId: id }, 1));
      const other = client.sendInput('mbp', 's', '继续');
      socket.emitMessage(a2c({ type: 'input.queued', sessionId: 's', clientMsgId: other }, 2));
      const sent = () => sockets.sockets.flatMap(s => s.sentFrames.filter(f => f.type === 'relay'))
        .map(f => openJson(f, client.publicKeys.box, agent.secretKey) as ClientToAgentEvent);
      expect(sent().map(e => e.type)).toEqual(['input.send', 'input.send']);
      if (reconnect === 'Web') {
        socket.emitClose();
        await clock.advance(1000);
        socket = sockets.last;
        socket.emitOpen();
        socket.emitMessage(online);
        socket.emitMessage({ type: 'sync.done', machineId: 'mbp', upTo: 1 });
        expect(sent()).toHaveLength(2);
        socket.emitMessage({ ...boundary, upTo: 2 });
      } else {
        socket.emitMessage({ ...online, online: false });
        socket.emitMessage(online);
      }
      expect(sent().at(-1)).toMatchObject({ type: 'session.history.request', sessionId: 's', limit: 60 });
      socket.emitMessage(a2c({ ...page, reqId: 'u3', items: [
        ...page.items, { kind: 'user', id, ts: 124, text: '继续' }, { kind: 'assistant', id: 'reply', ts: 125, text: '答复' },
      ] }, 8));
      await flushMicrotasks();
      const rows = client.visibleTimeline('mbp', 's').entries;
      expect(rows.map(e => e.id)).toEqual(['tail', id, 'reply', other]);
      expect(rows[1]).toMatchObject({ local: true, status: 'confirmed' });
      expect(rows[3]).toMatchObject({ local: true, status: 'queued' });
      socket.emitMessage(online);
      socket.emitMessage(a2c({ type: 'run.state', sessionId: 's', state: 'idle' }, 9));
      expect(sent().map(e => e.type)).toEqual(['input.send', 'input.send', 'session.history.request']);
      client.stop();
    });
  }

  test('已缓存的长会话发现多页积压后只刷新一次最新页，打开短会话不额外读取', async () => {
    const h = await connected({}, async docs => {
      await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
        items: [{ kind: 'user', id: 'cached', text: '已缓存', ts: 1 }], hasMore: false,
      }));
    });
    const socket = h.sockets.last;
    socket.emitMessage({ type: 'machine.status', machineId: 'mbp', online: true, lastSeenAt: 5 });
    socket.emitMessage(h.a2c({ type: 'machine.info', info: {
      name: 'agent', platform: 'linux', osVersion: '1', agentVersion: '0.38.0', claudeVersion: '1',
      activeSessionCount: 0, historyDetails: true,
    } }, 1));
    h.client.openSession('mbp', 's');
    const reads = () => socket.sentFrames.filter(f => f.type === 'relay');
    expect(reads()).toHaveLength(0);
    socket.emitMessage(h.a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    const req = reads()[0]!;
    expect(openJson(req, h.client.publicKeys.box, agent.secretKey)).toMatchObject({
      type: 'session.history.request', limit: 60, omitToolDetails: true, sessionId: 's',
    });
    socket.emitMessage(h.a2c(page, 8));
    socket.emitMessage(h.a2c({ ...old, messageId: 'more' }, 2));
    socket.emitMessage({ ...boundary, upTo: 2, more: true });
    expect(h.client.visibleTimeline('mbp', 's').entries.at(-1)?.id).toBe('tail');
    expect(reads()).toHaveLength(1);
    socket.emitMessage(h.a2c({ ...old, messageId: 'tail' }, 6));
    socket.emitMessage({ ...boundary, upTo: 8 });
    expect(h.client.timeline('mbp', 's').entries.map(e => e.id)).toEqual(['cached', 'old', 'more', 'tail']);
    h.client.stop();
  });

  test('预览中的排队消息仍可撤回编辑，按序回放只恢复一次草稿', async () => {
    const { client, socket, a2c, read } = await start();
    const restored: string[] = [];
    client.on('restoreDraft', (_m, _s, text) => restored.push(text));
    socket.emitMessage(a2c(page, 8));
    await read;
    const id = client.sendInput('mbp', 's', '我要修改');
    socket.emitMessage(a2c({ type: 'input.queued', sessionId: 's', clientMsgId: id }, 9));
    client.recallQueued('mbp', 's', id, { edit: true });
    expect(client.visibleTimeline('mbp', 's').entries.at(-1)).toMatchObject({ recallForEdit: true });
    socket.emitMessage(a2c({ type: 'input.cancelled', sessionId: 's', reason: 'recalled', clientMsgId: id }, 10));
    socket.emitMessage({ ...boundary, upTo: 10 });
    expect(restored).toEqual(['我要修改']);
    expect(client.timeline('mbp', 's').entries.map(e => e.id)).toEqual(['tail']);
    client.stop();
  });

  test('旧页提交的拒收回执及时更新预览，只在正式提交后允许重试', async () => {
    const { client, socket, a2c, read } = await start();
    const id = client.sendInput('mbp', 's', '继续');
    socket.emitMessage(a2c(page, 8));
    await read;
    socket.emitMessage(a2c({ type: 'input.rejected', sessionId: 's', clientMsgId: id, reason: '未接收' }, 5));
    expect(client.retryInput('mbp', 's', id)).toBeFalse();
    socket.emitMessage({ ...boundary, upTo: 5, more: true });
    expect(client.visibleTimeline('mbp', 's').entries.at(-1)).toMatchObject({ status: 'failed', failReason: '未接收' });
    expect(client.retryInput('mbp', 's', id)).toBeTrue();
    expect(client.visibleTimeline('mbp', 's').entries.at(-1)).toMatchObject({ status: 'sending' });
    client.stop();
  });

  test('刷新与原窗口连续则保留更早的分页进度，存在缺口才从新页继续', async () => {
    for (const hasMore of [true, false]) {
      const h = await connected({}, async docs => {
        await saveTimeline(docs, 'mbp/s', mergeHistory(emptyTimeline(), {
          items: ['a', 'b', 'c'].map(id => ({ kind: 'user', id, text: id, ts: 1 })),
          hasMore, ...(hasMore && { nextBefore: 'a' }),
        }));
      });
      const refresh = (ids: string[]) => {
        h.client.request = async () => ({ ...page, dir: 'a2c', seq: 1, ts: 1,
          items: ids.map(id => ({ kind: 'user' as const, id, text: id, ts: 1 })), nextBefore: ids[0] });
        return h.client.loadHistory('mbp', 's');
      };
      await refresh(['b', 'c', 'd']);
      const tl = h.client.timeline('mbp', 's');
      expect(tl.history).toEqual(hasMore ? { hasMore, cursor: 'a' } : { hasMore });
      expect(tl.historyWindow).toEqual(['a', 'b', 'c', 'd']);
      await refresh(['f', 'g']);
      expect(h.client.timeline('mbp', 's').history).toEqual({ hasMore: true, cursor: 'f' });
      h.client.stop();
    }
  });

  test('断链只丢未提交的预览，重连以已提交的页为准', async () => {
    const { client, sockets, socket, a2c, clock, read, visible } = await start();
    socket.emitMessage(a2c(old, 1));
    socket.emitMessage({ ...boundary, upTo: 1, more: true });
    socket.emitMessage(a2c(page, 8));
    await read;
    expect(visible()).toEqual(['tail']);
    socket.emitClose();
    expect(visible()).toEqual(['old']);
    await clock.advance(1000);
    sockets.last.emitOpen();
    expect(sockets.last.sentFrames.at(-1)).toMatchObject({ sessionId: 's', sinceSeq: 1 });
    client.stop();
  });

  test('同批响应后的回退不会被异步回调覆盖', async () => {
    const { client, socket, a2c, read, visible } = await start();
    socket.emitMessage(a2c(page, 8));
    socket.emitMessage(a2c({ type: 'session.rewound', mode: 'conversation', sessionId: 's', targetMessageIds: ['missing'] }, 9));
    socket.emitMessage({ ...boundary, upTo: 9 });
    await read;
    expect(visible()).toEqual([]);
    expect(client.timeline('mbp', 's').history).toBeUndefined();
    client.stop();
  });
});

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
