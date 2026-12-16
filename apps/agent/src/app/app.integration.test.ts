import { createInvitation } from '../../../server/src/auth/invitations.ts';
/**
 * 集成测试（方案 §7）：进程内真服务端 + 真 AgentNode + 真 SessionManager（假
 * ClaudeSession）+ 模拟 client，走完整条链：
 *
 *   a. input.send → 假会话吐 assistant.done → client 解密收到
 *   b. 重启 agent（同 home）→ 再发帧不被拒，且对 **sid=X** 的 sync.request 带 sinceSeq>0
 *   c. 仅出站计数落后再重启 → 首帧被拒 → 自愈重发 → client 收到且 seq 单调
 *   d. 断线重连 → client 收到 run.state 重放 + pending permission.request 重发
 *   e. 服务端 sweep 清空留存后继续发 → 不出现 seq_too_far_ahead
 *   f. 归档 → 永久删除 → list 不再出现、input.send 不复活（含重启后）（session-list-v2 ③）
 *   g. 已归档会话被 run.resumeAt 唤醒 → 自动取消归档（session-list-v2 ④）
 *   h. 远程 claude update → machine.info 刷新版本先于应答到达（claude-update）
 *
 * 假会话只模拟「收到消息就回一句」与「权限请求挂起直到应答」两种行为——
 * SDK 相关逻辑在 bridge 层自己的测试里。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sodiumReady } from '@trine/core/crypto';
import type { getSessionMessages, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentToClientEvent, ClientToAgentEvent } from '@trine/core';
import { startServer, type TrineServer } from '../../../server/src/server.ts';
import { startEchoAgent } from '../testing/echo-session.ts';
import { FakeTranscripts } from '../testing/fake-transcripts.ts';
import { MockClient } from '../testing/mock-client.ts';
import { AgentApp, type AgentAppDeps } from './app.ts';
import type { SpawnedProcess, SpawnFn } from './claude-cli.ts';
import { runSubcommand } from '../control/commands.ts';
import { agentPaths, loadAgentConfig, parseSubcommand } from './config.ts';
import { writeRestartMarker } from './restart.ts';
import { AGENT_VERSION } from './machine-info.ts';
import { FakeAppServer, fakeThread, rpcError } from '../engine/codex/fake-app-server.ts';
import { FakeAcp, fakeSessionResponse } from '../engine/gemini/fake-acp.ts';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

let server: TrineServer;
let home: string;
let logs: string[];
let app: AgentApp;
/** 模拟 client 的 c2a seq（每 scope 一条；服务端 c2a 流跨 agent 重启持久） */
let c2aSeq: Map<string, number>;
/** 内存版转录目录：跨 agent 重启保留（相当于磁盘上的 ~/.claude/projects） */
let transcripts: FakeTranscripts;
/** 假本机转录：任何 sessionId 都返回它（session.history.request 用例设置） */
let transcript: SessionMessage[];

beforeAll(async () => {
  await sodiumReady();
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'trine-app-'));
  logs = [];
  c2aSeq = new Map();
  transcripts = new FakeTranscripts();
  transcript = [];
  server = await startServer({
    port: 0,
    hostname: '127.0.0.1',
    dbPath: ':memory:',
    allowOpenRegistration: false,
    heartbeatIntervalMs: 60_000,
    sweepIntervalMs: 60_000,
  });
  app = await createApp();
});

afterEach(async () => {
  await app.stop();
  await server.stop();
  await rm(home, { recursive: true, force: true });
});

/** 起一个假会话 agent（不自动接入——多数用例要自己控制 start 的时机） */
async function createApp(
  extra: {
    whichFn?: (cmd: string) => string | null;
    spawnFn?: SpawnFn;
    restart?: AgentAppDeps['restart'];
    claudeLatest?: AgentAppDeps['claudeLatest'];
    spawnCodexAppServer?: AgentAppDeps['spawnCodexAppServer'];
    taskControl?: boolean;
    codexBin?: string;
    spawnGeminiAcp?: AgentAppDeps['spawnGeminiAcp'];
    probeGeminiQuota?: AgentAppDeps['probeGeminiQuota'];
    createSuperAgent?: AgentAppDeps['createSuperAgent'];
  } = {},
): Promise<AgentApp> {
  const { app: created } = await startEchoAgent({
    ...extra,
    serverUrl: `http://127.0.0.1:${server.port}`,
    getInvitation: async () => createInvitation(server.store).token,
    home,
    machineId: 'mbp',
    log: (l) => logs.push(l),
    autoStart: false,
    transcripts,
    getSessionMessagesFn: (async () => transcript) as typeof getSessionMessages,
  });
  return created;
}

/** 重启 agent：优雅停掉当前实例，同 home 起一个新的并接入 */
async function restartAgent(): Promise<void> {
  await app.stop();
  app = await createApp();
  await app.start();
  await waitFor(() => app.node.online, '重启后接入');
  await settle(80);
}

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待「${label}」超时`);
    await Bun.sleep(10);
  }
}

/** 模拟 client 侧：解出全部 a2c 事件（按接收顺序） */
function eventsOf(client: MockClient): AgentToClientEvent[] {
  return client.ofType('relay').map((f) => client.openRelay(f));
}

function nextSeq(scope: string | undefined): number {
  const key = scope ?? '';
  const seq = (c2aSeq.get(key) ?? 0) + 1;
  c2aSeq.set(key, seq);
  return seq;
}

/** 分配式 Omit：直接对联合用 Omit 会把判别式合并成一个大交集，丢掉各成员的字段 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** client → agent：自动补 seq / ts / dir */
function send(
  client: MockClient,
  body: DistributiveOmit<ClientToAgentEvent, 'ts' | 'seq' | 'dir'>,
): void {
  const event = {
    ...body,
    ts: Date.now(),
    seq: nextSeq(body.sessionId),
    dir: 'c2a',
  } as ClientToAgentEvent;
  client.sendEvent(event, 'mbp');
}

/** 配对一台设备并以 client 角色接入 */
async function pairAndConnect(deviceId = 'phone'): Promise<MockClient> {
  // 第二台设备配对时 agent 已接入，不能再 start 一次（connect 不幂等）
  if (!app.node.online) await app.start();
  await waitFor(() => app.node.online, 'agent 接入');
  const session = app.node.startPairing();
  const pairing = new MockClient(deviceId, server.port);
  await pairing.connectForPairing();
  await settle();
  const scanned = pairing.scan(session.payload);
  pairing.sendPairBegin(scanned.pairingToken);
  await waitFor(() => app.node.pairing.get(scanned.pairingToken)?.pending !== null, 'pair.begin 到达');
  await app.confirmPairing(scanned.pairingToken);
  await pairing.wait('pair.confirm');
  pairing.close();
  await settle();

  const client = new MockClient(deviceId, server.port);
  Object.assign(client, {
    signKeys: pairing.signKeys,
    boxKeys: pairing.boxKeys,
    agentBoxPubKey: pairing.agentBoxPubKey,
  });
  await client.connectAsClient();
  // 真实 client 接入后会对每条流发 sync.request（见 client-demo / 方案 §4.2）。
  // 这里补上机器级那条：配对确认时补发的 machine.info 是在本连接建立**之前**
  // 发出的，只能靠补发拿到——MockClient 不会自己发，测试替它发。
  client.send({ type: 'sync.request', machineId: 'mbp', sinceSeq: 0 });
  await settle();
  return client;
}

/** 让 client 新建一个会话，返回 sessionId */
async function createSession(client: MockClient): Promise<string> {
  send(client, { type: 'session.create', reqId: 'q-create', cwd: '/tmp', model: 'test-model', permissionMode: 'default' });
  await waitFor(
    () => eventsOf(client).some((e) => e.type === 'session.create.response' && e.reqId === 'q-create'),
    'session.create.response',
  );
  const resp = eventsOf(client).find((e) => e.type === 'session.create.response');
  if (resp?.type !== 'session.create.response') throw new Error('unreachable');
  return resp.session.sessionId;
}

/** 发一句话，等 echo 回来 */
async function chat(client: MockClient, sessionId: string, text: string): Promise<AgentToClientEvent> {
  const clientMsgId = `c-${text}-${Date.now()}`;
  send(client, { type: 'input.send', sessionId, clientMsgId, text });
  const match = (e: AgentToClientEvent) =>
    e.type === 'assistant.done' && e.sessionId === sessionId && e.text === `echo: ${text}`;
  await waitFor(() => eventsOf(client).some(match), `echo: ${text}`);
  return eventsOf(client).find(match)!;
}

/** 该 sid 子流上 client 收到的全部 seq（含重启前后） */
function seqsOf(client: MockClient, sessionId: string | undefined): number[] {
  return client
    .ofType('relay')
    .filter((f) => f.sessionId === sessionId)
    .map((f) => f.seq);
}

function isStrictlyIncreasing(seqs: number[]): boolean {
  return seqs.every((s, i) => i === 0 || s > seqs[i - 1]!);
}

// ---------------------------------------------------------------------------

describe('agent 接线 · 端到端', () => {
  test('a. 配对 → 新建会话 → input.send → client 解密收到 assistant.done（含 machine.info 广播）', async () => {
    const client = await pairAndConnect();
    // 配对确认时 app 已经补发过 machine.info（见下面那个专门的用例），
    // 所以这里**不需要**重连就能拿到
    await waitFor(() => eventsOf(client).some((e) => e.type === 'machine.info'), 'machine.info');
    const info = eventsOf(client).find((e) => e.type === 'machine.info');
    expect(info).toMatchObject({ info: { name: 'Test MBP', claudeVersion: 'test', activeSessionCount: 0 } });

    const sid = await createSession(client);
    // 发起端两帧都会收到：response（reqId）与 created 广播，按 sessionId 幂等
    expect(eventsOf(client).filter((e) => e.type === 'session.created')).toHaveLength(1);

    const done = await chat(client, sid, 'hello');
    expect(done.sessionId).toBe(sid);
    const types = eventsOf(client)
      .filter((e) => e.sessionId === sid)
      .map((e) => e.type);
    expect(types).toEqual(['user.message', 'run.state', 'assistant.done', 'run.done', 'run.state']);
    // 推送提示：run.done 走了 run_done（服务端可见、脱敏）
    const runDoneFrame = client.ofType('relay').find((f) => f.pushHint === 'run_done');
    expect(runDoneFrame).toBeDefined();
    expect(isStrictlyIncreasing(seqsOf(client, sid))).toBe(true);
    client.close();
  });

  test('a2. 配对确认即补发 machine.info：新设备不必等 agent 重连就有机器卡', async () => {
    // 回归点：machine.info 只在 #onOpen 广播一次，而 publish 按**当时**的
    // 名册 seal。新设备是配对成功才进名册的，那一发早过去了——修复前它的
    // 机器卡要一直空到 agent 下次重连（可能几天后）。断线补发也救不了：
    // 服务端留存里根本没有发给这个新 deviceId 的帧。
    const client = await pairAndConnect('fresh-phone');
    try {
      // 全程没有 disconnect/connect，agent 连接自始至终没动过
      expect(app.node.online).toBe(true);

      await waitFor(
        () => eventsOf(client).some((e) => e.type === 'machine.info'),
        'machine.info（无需重连）',
      );
      const info = eventsOf(client).find((e) => e.type === 'machine.info');
      expect(info).toMatchObject({
        info: { name: 'Test MBP', claudeVersion: 'test' },
      });
      // 机器级帧：信封不带 sessionId
      expect(info?.sessionId).toBeUndefined();
    } finally {
      client.close();
    }
  });

  test('b. 重启 agent（保留 state.json）→ 续发不被拒；对 sid 的 sync.request 带 sinceSeq>0', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'first');
    const before = Math.max(...seqsOf(client, sid));
    // state.json 已落盘（stop 里 flush）
    await restartAgent();
    await stat(agentPaths(home).state);

    // 断言落到具体 sid：服务端处理 sync.request 时把 sinceSeq 记进 stream_cursors
    expect(server.store.getCursor('mbp', 'mbp', sid)).toBe(c2aSeq.get(sid)!);
    expect(server.store.getCursor('mbp', 'mbp', undefined)).toBe(c2aSeq.get('')!);
    // 只对确有往来的流发，别的 sid 不发
    expect(server.store.getCursor('mbp', 'mbp', 'never-seen')).toBeNull();

    const done = await chat(client, sid, 'second');
    // 续发的 seq 接在重启前之后（+RESTART_GAP 余量），没有一次 reject
    expect(done.seq).toBeGreaterThan(before);
    expect(isStrictlyIncreasing(seqsOf(client, sid))).toBe(true);
    expect(logs.some((l) => l.includes('[outbox]'))).toBe(false);
    // 重启后首次接入对 state 里记着的会话发了 run.state idle（崩溃重启对齐）
    const idleReplay = eventsOf(client).filter(
      (e) => e.type === 'run.state' && e.sessionId === sid && e.state === 'idle',
    );
    expect(idleReplay.length).toBeGreaterThanOrEqual(2);
    client.close();
  });

  test('仅游标损坏时可离线核对偏好，过滤墓碑，保留原件和待发输入', async () => {
    const client = await pairAndConnect();
    const sessionId = await createSession(client);
    await app.stop();
    await waitFor(() => !server.registry.isAgentOnline('mbp'), 'agent 离线');
    send(client, { type: 'input.send', sessionId, clientMsgId: 'pending', text: 'queued' });
    await waitFor(() => server.hub.parked.pendingCount('mbp') === 1, '输入排队');
    const paths = agentPaths(home);
    const broken = JSON.stringify({ ...await Bun.file(paths.state).json(), inCursors: null });
    await writeFile(paths.state, broken);
    const sub = parseSubcommand(['review-preferences', '--home', home], {})!;
    const lines: string[] = [];
    const review = () => runSubcommand(sub.command, sub.home, {
      print: l => lines.push(l), ask: async () => null, interactive: false,
    });
    expect(await review()).toBe(0);
    expect(JSON.parse(lines.at(-1)!)).toEqual([{ sessionId, engine: 'claude', model: 'test-model' }]);
    await writeFile(paths.sessions, JSON.stringify({
      v: 1, archived: {}, deleted: { [sessionId]: 1 }, pendingTitle: {},
    }));
    expect(await review()).toBe(0);
    expect(JSON.parse(lines.at(-1)!)).toEqual([]);
    await writeFile(paths.sessions, '{');
    expect(await review()).toBe(1);
    expect(await readFile(paths.sessions, 'utf8')).toBe('{');
    await expect(createApp()).rejects.toThrow('损坏');
    expect(await readFile(paths.state, 'utf8')).toBe(broken);
    expect(server.hub.parked.pendingCount('mbp')).toBe(1);
    client.close();
  });

  for (const reason of ['缺失', '损坏']) {
    test(`已有身份 state.json ${reason}，两次重启均不接走待发输入`, async () => {
      const client = await pairAndConnect();
      const sessionId = await createSession(client);
      await app.stop();
      await waitFor(() => !server.registry.isAgentOnline('mbp'), 'agent 离线');
      send(client, { type: 'input.send', sessionId, clientMsgId: 'pending', text: 'queued' });
      await waitFor(() => server.hub.parked.pendingCount('mbp') === 1, '输入排队');
      const path = agentPaths(home).state;
      if (reason === '缺失') await rm(path);
      else await writeFile(path, '{"v":');
      for (let i = 0; i < 2; i++) {
        await expect(createApp()).rejects.toThrow(reason);
        expect(server.registry.isAgentOnline('mbp')).toBe(false);
        expect(server.hub.parked.pendingCount('mbp')).toBe(1);
        if (reason === '缺失') expect(existsSync(path)).toBe(false);
        else expect(await readFile(path, 'utf8')).toBe('{"v":');
      }
      client.close();
    });
  }

  test('停机时仍有审批请求不生成修复副本', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'waiting', text: 'perm:example' });
    await waitFor(() => app.manager.busyCount > 0, '等待审批');
    await app.stop();
    expect(existsSync(agentPaths(home).state + '.repair')).toBe(false);
    client.close();
  });

  test('空闲停机后原位损坏：离线修复保留游标，重连不重复执行，旧副本不能重用', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'before');
    await app.router.idle();
    app.state.updateSession(sid, { permissionMode: 'bypassPermissions', effort: 'high' });
    await app.stop();
    const path = agentPaths(home).state;
    const original = await Bun.file(path).json();
    const copy = await readFile(path + '.repair');
    const proof = await readFile(path + '.repair.seal');
    expect((await stat(path + '.repair')).mode & 0o777).toBe(0o600);
    expect(copy.toString()).not.toContain('bypassPermissions');
    const sub = parseSubcommand(['repair-state', '--home', home], {})!;
    const run = (answer = 'REPAIR', interactive = true) => runSubcommand(sub.command, sub.home, {
      print: () => {}, ask: async () => answer, interactive,
    });
    expect(await run()).toBe(1);
    await writeFile(path, '{');
    await expect(createApp()).rejects.toThrow('损坏');
    expect(await run('REPAIR', false)).toBe(2);
    expect(await run('no')).toBe(1);
    expect(await readFile(path, 'utf8')).toBe('{');
    expect(await run()).toBe(0);
    expect(server.registry.isAgentOnline('mbp')).toBe(false);
    const repaired = await Bun.file(path).json();
    expect(repaired.inCursors).toEqual(original.inCursors);
    expect(repaired.outSeq).toEqual(original.outSeq);
    expect(repaired.sessions[sid]).toEqual({ ...original.sessions[sid], permissionMode: 'default' });
    await restartAgent();
    await chat(client, sid, 'after');
    expect(eventsOf(client).filter(e => e.type === 'assistant.done' && e.text === 'echo: before')).toHaveLength(1);
    await app.stop();
    await writeFile(path + '.repair', copy);
    await writeFile(path + '.repair.seal', proof);
    await writeFile(path, '{');
    expect(await run()).toBe(1);
    expect(await readFile(path, 'utf8')).toBe('{');
    client.close();
  });

  test('c. 仅出站计数落后再重启 → 首帧被拒 → 自愈重发 → client 收到且 seq 单调', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'first');
    const before = Math.max(...seqsOf(client, sid));
    const machineBefore = Math.max(...seqsOf(client, undefined));

    await app.stop();
    const path = agentPaths(home).state;
    const snapshot = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...snapshot, outSeq: {} }));
    app = await createApp();
    await app.start();
    await waitFor(() => app.node.online, '重启后接入');

    // 机器级流：onOpen 的 machine.info 从 seq 1 发出 → 被拒 → 自愈重发
    await waitFor(() => Math.max(...seqsOf(client, undefined)) > machineBefore, 'machine.info 自愈送达');

    // 重启时会话先补一条 idle，之后是聊天五帧，序号从 1 重来，全部撞上留存里的老 seq（字节不同）→ reject → 自愈。
    // 这是比「留存被清空后撞单调校验」更常见的重启场景：留存 7 天，几乎总在
    const done = await chat(client, sid, 'healed');
    expect(done.seq).toBeGreaterThan(before);
    expect(isStrictlyIncreasing(seqsOf(client, sid))).toBe(true);
    expect(isStrictlyIncreasing(seqsOf(client, undefined))).toBe(true);
    // 确实走了自愈路径
    expect(logs.some((l) => l.includes('[outbox] seq 失配自愈'))).toBe(true);
    // 自愈没有放弃
    expect(logs.some((l) => l.includes('放弃自愈'))).toBe(false);
    // 重发帧绕过 sink，但出站 seq 仍要记进 state（否则下次重启起点落后）
    await app.state.flush();
    const stateFile = await Bun.file(agentPaths(home).state).json();
    expect(stateFile.outSeq[sid]).toBe(Math.max(...seqsOf(client, sid)));
    // 会话级五帧都到齐（user.message / running / done / run.done / idle）
    const afterHeal = eventsOf(client).filter((e) => e.sessionId === sid && e.seq > before);
    expect(afterHeal.map((e) => e.type)).toEqual([
      'run.state',
      'user.message',
      'run.state',
      'assistant.done',
      'run.done',
      'run.state',
    ]);
    client.close();
  });

  test('d. 断线重连 → client 收到 run.state 重放 + pending permission.request 重发', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'c-perm', text: 'perm:touch /tmp/x' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.request'), 'permission.request');
    const first = eventsOf(client).find((e) => e.type === 'permission.request')!;
    if (first.type !== 'permission.request') throw new Error('unreachable');

    const countBefore = client.ofType('relay').length;
    app.node.disconnect();
    await settle();
    await app.node.connect();
    await waitFor(() => client.ofType('relay').length >= countBefore + 3, '重连重放');
    const replayed = eventsOf(client).slice(countBefore);
    expect(replayed.map((e) => e.type)).toEqual(['machine.info', 'run.state', 'permission.request']);
    expect(replayed[1]).toMatchObject({ sessionId: sid, state: 'waiting_permission' });
    // 同 requestId、同 input——client 按 requestId 幂等
    expect(replayed[2]).toMatchObject({
      requestId: first.requestId,
      toolName: 'Bash',
      input: { command: 'touch /tmp/x' },
    });
    // 重放帧的 pushHint 仍是 permission_pending
    expect(client.ofType('relay').at(-1)!.pushHint).toBe('permission_pending');

    // 应答 → resolved 带 resolvedBy=phone → 完成
    send(client, { type: 'permission.respond', sessionId: sid, requestId: first.requestId, verdict: 'allow' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'run.done'), 'run.done');
    expect(eventsOf(client).find((e) => e.type === 'permission.resolved')).toMatchObject({
      requestId: first.requestId,
      verdict: 'allow',
      resolvedBy: 'phone',
    });
    expect(isStrictlyIncreasing(seqsOf(client, sid))).toBe(true);
    client.close();
  });

  test('d2. plan 模式 ExitPlanMode：推送提示 plan_pending、waitingFor=plan；批准并切 acceptEdits 后广播并落盘新模式', async () => {
    const client = await pairAndConnect();
    send(client, { type: 'session.create', reqId: 'q-plan', cwd: '/tmp', model: 'test-model', permissionMode: 'plan' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.create.response' && e.reqId === 'q-plan'),
      'session.create.response',
    );
    const created = eventsOf(client).find((e) => e.type === 'session.create.response' && e.reqId === 'q-plan');
    if (created?.type !== 'session.create.response') throw new Error('unreachable');
    const sid = created.session.sessionId;

    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'c-plan', text: 'plan:# 计划\n1. 写 hi.txt' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.request'), 'permission.request');
    const req = eventsOf(client).find((e) => e.type === 'permission.request')!;
    if (req.type !== 'permission.request') throw new Error('unreachable');
    expect(req.toolName).toBe('ExitPlanMode');
    const reqFrame = client.ofType('relay').find((f) => f.pushHint !== undefined && f.sessionId === sid);
    expect(reqFrame?.pushHint).toBe('plan_pending');
    expect(
      eventsOf(client).some(
        (e) => e.type === 'session.updated' && e.session.sessionId === sid && e.session.waitingFor === 'plan',
      ),
    ).toBe(true);

    send(client, {
      type: 'permission.respond',
      sessionId: sid,
      requestId: req.requestId,
      verdict: 'allow',
      updatedInput: req.input,
      setMode: 'acceptEdits',
    });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.resolved'), 'permission.resolved');
    expect(eventsOf(client).find((e) => e.type === 'permission.resolved')).toMatchObject({
      requestId: req.requestId,
      verdict: 'allow',
      setMode: 'acceptEdits',
    });
    await waitFor(
      () =>
        eventsOf(client).some(
          (e) => e.type === 'session.updated' && e.session.sessionId === sid && e.session.permissionMode === 'acceptEdits',
        ),
      'session.updated(acceptEdits)',
    );
    // 离开等待态后的广播不再带 waitingFor
    const lastUpdated = eventsOf(client).filter((e) => e.type === 'session.updated' && e.session.sessionId === sid).at(-1);
    expect(lastUpdated?.type === 'session.updated' && lastUpdated.session.waitingFor).toBeFalsy();
    // 持久化：下次 resume 按新模式起，而不是又回到 plan
    expect(app.state.sessionParams(sid)?.permissionMode).toBe('acceptEdits');
    client.close();
  });

  test('d3. 「继续规划」：deny 的附言原样回报，模式仍是 plan', async () => {
    const client = await pairAndConnect();
    send(client, { type: 'session.create', reqId: 'q-plan2', cwd: '/tmp', model: 'test-model', permissionMode: 'plan' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.create.response' && e.reqId === 'q-plan2'),
      'session.create.response',
    );
    const created = eventsOf(client).find((e) => e.type === 'session.create.response' && e.reqId === 'q-plan2');
    if (created?.type !== 'session.create.response') throw new Error('unreachable');
    const sid = created.session.sessionId;
    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'c-plan2', text: 'plan:# 计划' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.request'), 'permission.request');
    const req = eventsOf(client).find((e) => e.type === 'permission.request')!;
    if (req.type !== 'permission.request') throw new Error('unreachable');
    send(client, {
      type: 'permission.respond',
      sessionId: sid,
      requestId: req.requestId,
      verdict: 'deny',
      message: '文件名改成 hi.txt',
    });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.resolved'), 'permission.resolved');
    expect(eventsOf(client).find((e) => e.type === 'permission.resolved')).toMatchObject({
      verdict: 'deny',
      message: '文件名改成 hi.txt',
    });
    expect(app.state.sessionParams(sid)?.permissionMode).toBe('plan');
    client.close();
  });

  test('e. 服务端 sweep 清空留存后继续发 → 不出现 seq_too_far_ahead', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'before-sweep');
    // 把全部 relay 留存清掉（相当于 7 天后）：基线在 stream_hwm 里，不受影响
    const purged = server.hub.sweep(Date.now() + server.config.relayRetentionMs + 1).relayPurged;
    expect(purged).toBeGreaterThan(0);
    expect(server.store.framesSince('mbp', sid, 'a2c', 0, 1000, 'phone')).toHaveLength(0);

    await chat(client, sid, 'after-sweep');
    expect(isStrictlyIncreasing(seqsOf(client, sid))).toBe(true);
    expect(logs.some((l) => l.includes('[outbox]'))).toBe(false);

    // 再叠一次「重启 + 丢 state」：seq 从 1 起、留存为空——旧实现里 MAX 归零后
    // 首帧 1 会被接受成新基线，续帧反而正常；真正致命的是 seq 已过万的老流。
    // 这里用服务端基线断言直接钉住性质：hwm 没有随 sweep 归零
    expect(server.store.maxSeq('mbp', sid, 'a2c', 'phone')).toBe(Math.max(...seqsOf(client, sid)));
    client.close();
  });

  test('f. session.history.request：只回请求方设备；另一台的子流跳号后照常收帧、不被拒', async () => {
    const phone = await pairAndConnect('phone');
    const tablet = await pairAndConnect('tablet');
    const sid = await createSession(phone);
    transcript = [
      {
        type: 'user',
        uuid: 'u-old',
        session_id: sid,
        message: { role: 'user', content: '终端里问过的' },
        parent_tool_use_id: null,
        parent_agent_id: null,
        timestamp: '2026-09-01T00:00:00.000Z',
      } as unknown as SessionMessage,
    ];
    send(phone, { type: 'session.history.request', sessionId: sid, reqId: 'h1' });
    await waitFor(() => eventsOf(phone).some((e) => e.type === 'session.history.response'), 'history 响应');
    const res = eventsOf(phone).find((e) => e.type === 'session.history.response');
    expect(res).toMatchObject({ reqId: 'h1', sessionId: sid, hasMore: false, items: [{ kind: 'user', id: 'u-old', text: '终端里问过的' }] });
    // 没有拉起会话进程之外的副作用：活跃会话数不变（create 那一个）
    expect(app.manager.activeCount).toBe(1);

    // 之后的会话帧两台都收到；tablet 那条子流缺了 history 那一号，服务端不拒
    await chat(phone, sid, 'after');
    await waitFor(
      () => eventsOf(tablet).some((e) => e.type === 'assistant.done' && e.sessionId === sid),
      'tablet 收到 assistant.done',
    );
    await settle(80);
    expect(eventsOf(tablet).some((e) => e.type === 'session.history.response')).toBe(false);
    expect(isStrictlyIncreasing(seqsOf(tablet, sid))).toBe(true);
    const historySeq = phone.ofType('relay').find((f) => f.sessionId === sid && phone.openRelay(f).type === 'session.history.response')!.seq;
    expect(seqsOf(tablet, sid)).not.toContain(historySeq);
    expect(logs.some((l) => l.includes('seq 失配自愈') || l.includes('放弃自愈'))).toBe(false);
    phone.close();
    tablet.close();
  });

  test('优雅退出：关会话时 pending 权限作废帧在断连前发出，state.json 落盘', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'c-perm', text: 'perm:rm x' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.request'), 'permission.request');
    // EchoSession.close 不发 invalidated（真 ClaudeSession 会）；这里验证的是
    // stop() 的顺序保证：会话已关、状态已写、连接才断
    await app.stop();
    // 服务端侧的 close 事件是异步到达的
    await waitFor(() => !server.registry.isAgentOnline('mbp'), 'agent 离线');
    const stateFile = await Bun.file(agentPaths(home).state).json();
    expect(stateFile.sessions[sid]).toEqual({
      cwd: '/tmp',
      model: 'test-model',
      permissionMode: 'default',
      started: true,
    });
    expect(stateFile.outSeq[sid]).toBe(Math.max(...seqsOf(client, sid)));
    // 重复 stop 幂等
    await app.stop();
    client.close();
  });

  test('f. 归档 → 永久删除：list 不再出现，对它的 input.send 不复活（重启后同样）', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'hello');
    expect(transcripts.has(sid)).toBe(true);

    send(client, { type: 'session.archive', sessionId: sid, reqId: 'q-arch', archived: true });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.mutate.response' && e.reqId === 'q-arch'),
      '归档应答',
    );
    const archivedResp = eventsOf(client).find((e) => e.type === 'session.mutate.response' && e.reqId === 'q-arch');
    expect(archivedResp).toMatchObject({ ok: true, targetSessionId: sid });
    expect(archivedResp?.sessionId).toBeUndefined();
    expect(
      eventsOf(client).some(
        (e) => e.type === 'session.updated' && e.session.sessionId === sid && e.session.archived === true,
      ),
    ).toBe(true);

    // 刚跑过的会话转录 mtime 是「刚刚」：删除要求 60s 内没写过
    send(client, { type: 'session.delete', sessionId: sid, reqId: 'q-del-early' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.mutate.response' && e.reqId === 'q-del-early'),
      '过早删除的应答',
    );
    expect(
      eventsOf(client).find((e) => e.type === 'session.mutate.response' && e.reqId === 'q-del-early'),
    ).toMatchObject({ ok: false, error: { code: 'busy' } });

    transcripts.backdate(sid, 120_000);
    send(client, { type: 'session.delete', sessionId: sid, reqId: 'q-del' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.mutate.response' && e.reqId === 'q-del'),
      '删除应答',
    );
    expect(eventsOf(client).find((e) => e.type === 'session.mutate.response' && e.reqId === 'q-del')).toMatchObject({
      ok: true,
    });
    expect(transcripts.has(sid)).toBe(false);
    const removed = eventsOf(client).filter((e) => e.type === 'session.removed');
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ targetSessionId: sid });
    expect(removed[0]!.sessionId).toBeUndefined();

    const listed = async (reqId: string) => {
      send(client, { type: 'session.list.request', reqId });
      await waitFor(
        () => eventsOf(client).some((e) => e.type === 'session.list.response' && e.reqId === reqId),
        reqId,
      );
      const resp = eventsOf(client).find((e) => e.type === 'session.list.response' && e.reqId === reqId);
      if (resp?.type !== 'session.list.response') throw new Error('unreachable');
      return resp.sessions.map((x) => x.sessionId);
    };
    expect(await listed('q-list-1')).not.toContain(sid);

    // 另一台设备（或 park 队列里的旧帧）照旧发 input.send：不复活、不回 echo
    const zombie = () => {
      send(client, { type: 'input.send', sessionId: sid, clientMsgId: `z-${Date.now()}`, text: 'zombie' });
    };
    zombie();
    await settle(120);
    expect(eventsOf(client).some((e) => e.type === 'assistant.done' && e.text === 'echo: zombie')).toBe(false);
    expect(app.manager.has(sid)).toBe(false);
    expect(eventsOf(client).filter((e) => e.type === 'session.removed')).toHaveLength(2);

    // 重启后：墓碑与 state 清理都落了盘
    await restartAgent();
    expect(app.state.sessionParams(sid)).toBeUndefined();
    zombie();
    await settle(120);
    expect(app.manager.has(sid)).toBe(false);
    expect(eventsOf(client).some((e) => e.type === 'assistant.done' && e.text === 'echo: zombie')).toBe(false);
    expect(await listed('q-list-2')).not.toContain(sid);
    const flagsFile = await Bun.file(agentPaths(home).sessions).json();
    expect(Object.keys(flagsFile.deleted)).toEqual([sid]);
    expect(flagsFile.archived).toEqual({});
    client.close();
  });

  test('f2. 启动 / 每日 sweep 复查墓碑：窗口内的残影删掉；删除后本机续聊过的保留并撤墓碑（N1）', async () => {
    const deletedAt = Date.now() - 3_600_000;
    const shapes = () => {
      // 真实残影：只有 custom-title 行（无 cwd / firstPrompt），mtime ≈ 删除后几秒
      transcripts.write('ghost', { customTitle: '残影', lastModified: deletedAt + 3_000 });
      // 删除后半小时用户在本机终端又用了这个 sid：带真实对话
      transcripts.write('resumed', { cwd: '/tmp', firstPrompt: '接着聊', lastModified: deletedAt + 1_800_000 });
    };
    await app.flags.markDeleted('ghost', deletedAt);
    await app.flags.markDeleted('resumed', deletedAt);
    await app.flags.flush();
    shapes();

    // 启动路径：start() 里不 await 地跑一次 sweepFlags
    await restartAgent();
    await waitFor(() => !transcripts.has('ghost') && !app.flags.isDeleted('resumed'), '启动复查');
    expect(transcripts.has('resumed')).toBe(true);
    expect(app.flags.isDeleted('ghost')).toBe(true);
    expect((await app.manager.list()).map((s) => s.sessionId)).toEqual(['resumed']);
    expect(logs.some((l) => l.includes('resumed') && l.includes('撤掉墓碑'))).toBe(true);
    await app.flags.flush();
    const flagsFile = await Bun.file(agentPaths(home).sessions).json();
    expect(Object.keys(flagsFile.deleted)).toEqual(['ghost']);

    // 每日 sweep 路径：同样的两种形状
    await app.flags.markDeleted('resumed', deletedAt);
    transcripts.write('ghost', { customTitle: '残影', lastModified: deletedAt + 3_000 });
    await app.sweepFlags();
    expect(transcripts.has('ghost')).toBe(false);
    expect(transcripts.has('resumed')).toBe(true);
    expect(app.flags.isDeleted('resumed')).toBe(false);
  });

  test('g. 已归档会话被 run.resumeAt 唤醒 → 自动取消归档并广播', async () => {
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'before-quota');
    send(client, { type: 'session.archive', sessionId: sid, reqId: 'q-arch', archived: true });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'session.mutate.response' && e.reqId === 'q-arch'),
      '归档应答',
    );
    expect(app.flags.archivedAt(sid)).toBeDefined();
    const updatesBefore = eventsOf(client).filter((e) => e.type === 'session.updated').length;

    send(client, { type: 'run.resumeAt', sessionId: sid, at: Date.now() });
    await waitFor(
      () =>
        eventsOf(client).some(
          (e) => e.type === 'assistant.done' && e.sessionId === sid && e.text.includes('自动续跑'),
        ),
      '自动续跑',
    );
    expect(app.flags.archivedAt(sid)).toBeUndefined();
    const updates = eventsOf(client)
      .filter((e) => e.type === 'session.updated')
      .slice(updatesBefore)
      .map((e) => (e.type === 'session.updated' ? e.session : null));
    const running = updates.find((u) => u?.state === 'running');
    expect(running).toBeDefined();
    // 进入 running 的那一帧里就已经不是归档态（同一次广播）
    expect(running!.archived).toBeUndefined();
    // 归档时子进程已回收，唤醒先 resume（广播 live，此时仍是归档态），进入 running 起不再归档
    expect(updates.slice(updates.indexOf(running!)).every((u) => u?.archived === undefined)).toBe(true);
    await app.flags.flush();
    const flagsFile = await Bun.file(agentPaths(home).sessions).json();
    expect(flagsFile.archived).toEqual({});
    client.close();
  });

  test('h2. 检查 claude 最新版本：先广播带 claudeLatest 的 machine.info 再回应答', async () => {
    const urls: string[] = [];
    await app.stop();
    app = await createApp({
      claudeLatest: {
        fetchImpl: (async (input: string | URL | Request) => {
          urls.push(String(input));
          return new Response('2.1.308\n');
        }) as typeof fetch,
        configDir: home,
      },
    });
    const client = await pairAndConnect();
    // 不支持之前也有 claudeLatest（只有渠道）：client 据它有无做能力探测
    expect(app.machineInfo().claudeLatest).toEqual({ channel: 'latest' });
    send(client, { type: 'machine.claude.check.request', reqId: 'q-chk' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'machine.claude.check.response'),
      'claude 检查应答',
    );
    const events = eventsOf(client);
    const respIdx = events.findIndex((e) => e.type === 'machine.claude.check.response');
    expect(events[respIdx]).toMatchObject({
      reqId: 'q-chk',
      ok: true,
      currentVersion: 'test',
      latest: { version: '2.1.308', channel: 'latest' },
    });
    const infoIdx = events.findIndex((e) => e.type === 'machine.info' && e.info.claudeLatest?.version === '2.1.308');
    expect(infoIdx).toBeGreaterThanOrEqual(0);
    expect(infoIdx).toBeLessThan(respIdx);
    expect(urls).toEqual(['https://downloads.claude.ai/claude-code-releases/latest']);
    client.close();
  });

  test('h. 远程 claude update：用解析出的路径跑 update，先广播新版本 machine.info 再回应答', async () => {
    const commands: string[][] = [];
    const versions = ['2.1.251 (Claude Code)', '2.1.282 (Claude Code)'];
    const procOf = (stdout: string, code: number): SpawnedProcess => ({
      stdout: new Response(stdout).body!,
      stderr: new Response('').body!,
      exited: Promise.resolve(code),
      kill: () => {},
    });
    await app.stop();
    app = await createApp({
      whichFn: (cmd) => (cmd === 'claude' ? '/home/u/.local/bin/claude' : null),
      spawnFn: (cmd) => {
        commands.push(cmd);
        return cmd[1] === 'update'
          ? procOf('Successfully updated from 2.1.251 to version 2.1.282\n', 0)
          : procOf(`${versions.shift() ?? ''}\n`, 0);
      },
    });
    const client = await pairAndConnect();
    send(client, { type: 'machine.claude.update.request', reqId: 'q-upd' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'machine.claude.update.response'),
      'claude update 应答',
    );
    const events = eventsOf(client);
    const respIdx = events.findIndex((e) => e.type === 'machine.claude.update.response');
    const resp = events[respIdx];
    expect(resp).toMatchObject({
      reqId: 'q-upd',
      ok: true,
      fromVersion: '2.1.251 (Claude Code)',
      toVersion: '2.1.282 (Claude Code)',
      output: 'Successfully updated from 2.1.251 to version 2.1.282',
    });
    expect(resp?.sessionId).toBeUndefined();
    const infoIdx = events.findIndex(
      (e) => e.type === 'machine.info' && e.info.claudeVersion === '2.1.282 (Claude Code)',
    );
    expect(infoIdx).toBeGreaterThanOrEqual(0);
    expect(infoIdx).toBeLessThan(respIdx);
    expect(commands).toEqual([
      ['/home/u/.local/bin/claude', '--version'],
      ['/home/u/.local/bin/claude', 'update'],
      ['/home/u/.local/bin/claude', '--version'],
    ]);
    expect(app.machineInfo()).toMatchObject({ agentVersion: AGENT_VERSION, claudeVersion: '2.1.282 (Claude Code)' });
    client.close();
  });

  test('i. 网页重启 agent：预检通过、会话都空闲 → 先回应答再退出，machine.info 带重启信息', async () => {
    await app.stop();
    app = await createApp({
      restart: { env: { TRINE_SUPERVISED: '1' }, repoRoot: null, precheck: async () => ({ ok: true, version: '0.99.0' }) },
    });
    let restarted = 0;
    app.onRestart = () => {
      restarted++;
    };
    const client = await pairAndConnect();
    expect(app.machineInfo().restart).toEqual({ available: true });

    send(client, { type: 'machine.agent.restart.request', reqId: 'q-rs', action: 'schedule' });
    await waitFor(() => restarted === 1, '退出');
    const events = eventsOf(client);
    expect(events.find((e) => e.type === 'machine.agent.restart.response')).toMatchObject({
      reqId: 'q-rs',
      ok: true,
      phase: 'draining',
      toVersion: '0.99.0',
    });
    // 预检中 / 排空中各广播过一次 machine.info
    const phases = events.flatMap((e) => (e.type === 'machine.info' && e.info.restart?.pending ? [e.info.restart.pending.phase] : []));
    expect(phases).toEqual(['checking', 'draining']);
    const marker = JSON.parse(await readFile(agentPaths(home).restartMarker, 'utf8'));
    expect(marker).toMatchObject({ v: 1, fromVersion: AGENT_VERSION, notices: [] });
    client.close();
  });

  test('i2. 没有 supervisor：拒绝重启', async () => {
    const client = await pairAndConnect();
    expect(app.machineInfo().restart?.available).toBe(false);
    send(client, { type: 'machine.agent.restart.request', reqId: 'q-rs2', action: 'now' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'machine.agent.restart.response'), '应答');
    expect(eventsOf(client).find((e) => e.type === 'machine.agent.restart.response')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    client.close();
  });

  test('i3. 会话里发起重启：本轮结束后才退出；新进程给该会话留记录并发续跑消息', async () => {
    await app.stop();
    app = await createApp({
      restart: { env: { INVOCATION_ID: 'x' }, repoRoot: null, precheck: async () => ({ ok: true, version: '0.99.0' }) },
    });
    let restarted = 0;
    app.onRestart = () => {
      restarted++;
    };
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'hi');

    const outcome = await app.restartAgent({
      mode: 'when_idle',
      notice: { sessionId: sid, note: '升级', continuePrompt: '请核实 agent 状态' },
    });
    expect(outcome).toMatchObject({ ok: true, phase: 'draining' });
    await waitFor(() => restarted === 1, '退出');

    await restartAgent();
    const continued = (e: AgentToClientEvent) =>
      e.type === 'assistant.done' && e.sessionId === sid && e.text.startsWith('echo: [trine] agent 已重启');
    await waitFor(() => eventsOf(client).some(continued), '续跑消息');
    expect((eventsOf(client).find(continued) as { text: string }).text).toContain('请核实 agent 状态');
    const record = eventsOf(client).find((e) => e.type === 'ext.record');
    expect(record).toMatchObject({
      targetSessionId: sid,
      record: { ext: 'trine', kind: 'agent.restart', label: 'agent 已重启', message: `${AGENT_VERSION} → ${AGENT_VERSION}（升级）` },
    });
    // 标记读完即删：再重启一次不会重复续跑
    expect(existsSync(agentPaths(home).restartMarker)).toBe(false);
    client.close();
  });

  test('i4. 已开始退出时到达的消息不处理、不记游标：重启后 relay 补发，由新进程处理', async () => {
    await app.stop();
    app = await createApp({
      restart: { env: { TRINE_SUPERVISED: '1' }, repoRoot: null, precheck: async () => ({ ok: true, version: '0.99.0' }) },
    });
    let restarted = 0;
    // 不真退出：模拟「标记已写、正在优雅退出」的窗口
    app.onRestart = () => {
      restarted++;
    };
    const client = await pairAndConnect();
    const sid = await createSession(client);
    await chat(client, sid, 'before');
    await app.restartAgent({ mode: 'when_idle' });
    await waitFor(() => restarted === 1, '开始退出');

    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'c-late', text: 'late' });
    await settle(150);
    const late = (e: AgentToClientEvent) => e.type === 'assistant.done' && e.sessionId === sid && e.text === 'echo: late';
    expect(eventsOf(client).some(late)).toBe(false);

    await restartAgent();
    await waitFor(() => eventsOf(client).some(late), '重启后补发并处理');
    client.close();
  });
});


describe('AgentApp · Codex 引擎（假 app-server）', () => {
  test('冷启动续跑等到 Persistent 目录就绪，只 resume 和开轮一次', async () => {
    const sessionId = 'synthetic-cold-session';
    const model = 'test-persistent';
    const gate = Promise.withResolvers<void>();
    const fake = new FakeAppServer({
      'account/read': () => ({ account: { type: 'chatgpt' } }),
      'model/list': () => gate.promise.then(() => ({
        data: [{ id: model, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }],
      })),
      'thread/goal/get': () => ({ goal: null }),
      'thread/resume': () => ({ approvalPolicy: 'on-request', sandbox: { type: 'readOnly' } }),
      'turn/start': () => ({ turn: { id: 'first-turn' } }),
      'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    });
    const client = await pairAndConnect();
    app.state.rememberSession(sessionId, {
      cwd: home, model, effort: 'persistent', engine: 'codex', engineMode: 'read-only',
      permissionMode: 'default', started: true,
    });
    await app.stop();
    await writeRestartMarker(agentPaths(home).restartMarker, {
      v: 1, fromVersion: AGENT_VERSION, requestedAt: Date.now(),
      notices: [{ sessionId, continuePrompt: 'resume synthetic task' }],
    });
    try {
      app = await createApp({ spawnCodexAppServer: fake.spawn });
      await app.start();
      await waitFor(() => eventsOf(client).some(e => e.type === 'run.state' && e.state === 'running' && e.sessionId === sessionId), '自动接续');
      expect(app.manager.busyCount).toBe(1);
      expect(eventsOf(client).some(e => e.type === 'user.message' && e.sessionId === sessionId)).toBe(false);
      expect(fake.calls.some(c => c.method === 'thread/resume' || c.method === 'turn/start')).toBe(false);
      gate.resolve();
      await waitFor(() => fake.calls.some(c => c.method === 'turn/start'), '首轮');
      expect(fake.calls.filter(c => c.method === 'model/list')).toHaveLength(1);
      expect(fake.calls.filter(c => c.method === 'thread/resume').map(c => c.params)).toEqual([
        expect.objectContaining({
          threadId: sessionId, config: { model_reasoning_effort: 'persistent' }, sandbox: 'read-only',
          approvalPolicy: 'on-request', approvalsReviewer: 'user',
        }),
      ]);
      expect(fake.calls.filter(c => c.method === 'turn/start').map(c => c.params)).toEqual([
        expect.objectContaining({
          threadId: sessionId, model, effort: 'persistent', approvalPolicy: 'on-request', approvalsReviewer: 'user',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
        }),
      ]);
      fake.handlers!.onLine(JSON.stringify({ method: 'turn/completed', params: {
        threadId: sessionId, turn: { id: 'first-turn', status: 'completed' },
      } }));
      await waitFor(() => eventsOf(client).some(e => e.type === 'run.done' && e.sessionId === sessionId), '首轮完成');
      expect(eventsOf(client).filter(e => e.type === 'user.message' && e.sessionId === sessionId)).toHaveLength(1);
      expect(eventsOf(client).some(e => e.type === 'error.fatal')).toBe(false);
    } finally {
      gate.resolve();
      client.close();
    }
  });

  test('machine.info 带两个引擎；列表带 Codex 会话；历史可读；发消息走 resume 和 turn/start，一轮跑完', async () => {
    const fake = new FakeAppServer({
      'thread/list': () => ({ data: [fakeThread('codex-thread-1')], nextCursor: null }),
      'thread/read': (p) => {
        const id = (p as { threadId: string }).threadId;
        if (id === 'codex-thread-1') return { thread: fakeThread(id) };
        throw rpcError(-32600, `thread not loaded: ${id}`);
      },
      'thread/items/list': () => ({
        data: [{ turnId: 't', startedAtMs: 100, item: { type: 'agentMessage', id: 'a1', text: 'from codex' } }],
        nextCursor: null,
      }),
      'account/read': () => ({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }),
      'account/rateLimits/read': () => ({
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 2000 } } },
      }),
      'thread/resume': () => ({ approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } }),
      'turn/start': () => ({ turn: { id: 'turn-1' } }),
      'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    });
    await app.stop();
    app = await createApp({ spawnCodexAppServer: fake.spawn });
    const client = await pairAndConnect();

    await waitFor(
      () =>
        eventsOf(client).some(
          (e) => e.type === 'machine.info' && e.info.engines?.find((x) => x.id === 'codex')?.rateLimits !== undefined,
        ),
      'machine.info 带 Codex 限额',
    );

    send(client, { type: 'session.list.request', reqId: 'l1' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'session.list.response'), '列表应答');
    const list = eventsOf(client).find((e) => e.type === 'session.list.response');
    expect(list?.type === 'session.list.response' && list.sessions.find((m) => m.sessionId === 'codex-thread-1')?.engine).toBe('codex');

    send(client, { type: 'session.history.request', sessionId: 'codex-thread-1', reqId: 'h1' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'session.history.response'), '历史应答');
    const history = eventsOf(client).find((e) => e.type === 'session.history.response');
    expect(history?.type === 'session.history.response' && history.items[0]).toMatchObject({ text: 'from codex' });

    send(client, { type: 'input.send', sessionId: 'codex-thread-1', clientMsgId: 'c1', text: 'hi' });
    await waitFor(() => fake.calls.some((c) => c.method === 'turn/start'), 'turn/start');
    expect(fake.calls.map((c) => c.method).filter((m) => m === 'thread/resume' || m === 'turn/start')).toEqual(['thread/resume', 'turn/start']);
    const notify = (method: string, params: Record<string, unknown>) =>
      fake.handlers!.onLine(JSON.stringify({ method, params: { threadId: 'codex-thread-1', ...params } }));
    notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'hello from codex' } });
    notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'run.done'), 'run.done');
    const done = eventsOf(client).find((e) => e.type === 'assistant.done');
    expect(done?.type === 'assistant.done' && done.text).toBe('hello from codex');
    expect(eventsOf(client).some((e) => e.type === 'user.message')).toBe(true);
    client.close();
  });

  test('重启 Codex 进程：有轮次在跑时拒绝；空闲后换掉 app-server、重新读登录，下一条消息 resume', async () => {
    const fake = new FakeAppServer({
      'thread/list': () => ({ data: [fakeThread('codex-thread-1')], nextCursor: null }),
      'thread/read': (p) => ({ thread: fakeThread((p as { threadId: string }).threadId) }),
      'account/read': () => ({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }),
      'thread/resume': () => ({ approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } }),
      'turn/start': () => ({ turn: { id: 'turn-1' } }),
      'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    });
    await app.stop();
    app = await createApp({ spawnCodexAppServer: fake.spawn });
    const client = await pairAndConnect();
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'machine.info' && e.info.engines?.find((x) => x.id === 'codex')?.capabilities.restart === true),
      'machine.info 带 Codex restart 能力',
    );

    send(client, { type: 'session.list.request', reqId: 'l1' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'session.list.response'), '列表应答');
    send(client, { type: 'input.send', sessionId: 'codex-thread-1', clientMsgId: 'c1', text: 'hi' });
    await waitFor(() => fake.calls.some((c) => c.method === 'turn/start'), 'turn/start');

    const responses = () => eventsOf(client).filter((e) => e.type === 'machine.engine.restart.response');
    send(client, { type: 'machine.engine.restart.request', reqId: 'r1', engine: 'codex' });
    await waitFor(() => responses().length === 1, '忙时的应答');
    expect(responses()[0]).toMatchObject({ reqId: 'r1', ok: false, error: { code: 'busy' } });
    expect(fake.killed).toBe(0);

    fake.handlers!.onLine(
      JSON.stringify({ method: 'turn/completed', params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', status: 'completed' } } }),
    );
    await waitFor(() => eventsOf(client).some((e) => e.type === 'run.done'), 'run.done');
    const spawnsBefore = fake.spawnCount;
    const accountReadsBefore = fake.calls.filter((c) => c.method === 'account/read').length;
    send(client, { type: 'machine.engine.restart.request', reqId: 'r2', engine: 'codex' });
    await waitFor(() => responses().length === 2, '空闲时的应答');
    const ok = responses()[1]!;
    expect(ok).toMatchObject({ reqId: 'r2', ok: true, engine: 'codex' });
    // 注入的 app-server 没有可执行文件：不碰机器上的 daemon
    expect(ok.type === 'machine.engine.restart.response' && ok.daemon).toBeUndefined();
    expect(fake.killed).toBe(1);
    expect(fake.spawnCount).toBe(spawnsBefore + 1);
    expect(fake.calls.filter((c) => c.method === 'account/read').length).toBe(accountReadsBefore + 1);

    // 已加载的 thread 随旧进程失效：下一条消息重新 resume
    const resumes = fake.calls.filter((c) => c.method === 'thread/resume').length;
    send(client, { type: 'input.send', sessionId: 'codex-thread-1', clientMsgId: 'c2', text: 'again' });
    await waitFor(() => fake.calls.filter((c) => c.method === 'thread/resume').length === resumes + 1, '再次 resume');
    client.close();
  });
});

describe('AgentApp · Gemini 引擎（假 agy acp）', () => {
  test.skipIf(process.platform === 'win32')('冷启动时 Gemini 版本先于应用初始化完成', async () => {
    const bin = join(home, 'fake-agy');
    await writeFile(bin, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho 9.8.7\n: > "$0.probed"\n', { mode: 0o700 });
    const config = loadAgentConfig([], {
      TRINE_HOME: join(home, 'cold'), TRINE_SERVER: `http://127.0.0.1:${server.port}`,
      TRINE_ENGINES: 'gemini', TRINE_GEMINI_BIN: bin,
    });
    const early = await AgentApp.create(config, {
      machineId: 'cold', whichFn: () => null, claudeVersion: 'test',
      probeGeminiQuota: async () => undefined,
      getInvitation: async () => {
        await waitFor(() => existsSync(bin + '.probed'), '版本探测');
        await settle();
        return createInvitation(server.store).token;
      },
    });
    try {
      expect(early.machineInfo().engines?.find(x => x.id === 'gemini')?.version).toBe('9.8.7');
      await early.start();
      await waitFor(() => early.node.online, '初始化后接入');
    } finally {
      await early.stop();
    }
  });

  test('新建 Gemini 会话、发消息、审批；列表与历史走 reader；机器信息带模型目录', async () => {
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const common = {
      'session/new': () => ({ sessionId: sid, ...fakeSessionResponse() }),
      'session/set_mode': () => ({}),
      'session/close': () => ({}),
    };
    const main = new FakeAcp({
      ...common,
      'session/prompt': async (params, ctx) => {
        const call = { toolCallId: 't1', name: 'run_command', rawInput: { CommandLine: 'echo hi' }, kind: 'execute', title: 'echo hi' };
        ctx.update(sid, { sessionUpdate: 'tool_call', ...call, status: 'pending' });
        await ctx.request('session/request_permission', {
          sessionId: (params as { sessionId: string }).sessionId,
          toolCall: call,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        ctx.update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'completed' });
        ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from agy' } });
        return { stopReason: 'end_turn' };
      },
    });
    const full = new FakeAcp({ ...common });
    const reader = new FakeAcp({
      ...common,
      'session/resume': () => fakeSessionResponse(),
      'session/list': () => ({ sessions: [{ sessionId: sid, cwd: '/tmp', title: 'Say Hi', updatedAt: '2026-11-26T07:56:45Z' }] }),
      'session/load': (params, ctx) => {
        ctx.update((params as { sessionId: string }).sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'say hi' } });
        return fakeSessionResponse();
      },
    });
    await app.stop();
    let quotaCalls = 0;
    app = await createApp({
      spawnGeminiAcp: { main: main.spawn, full: full.spawn, reader: reader.spawn },
      probeGeminiQuota: async () => {
        quotaCalls += 1;
        return [{ id: 'gemini-5h', durationMins: 300, percent: quotaCalls * 5 }];
      },
    });
    const client = await pairAndConnect();
    await waitFor(
      () =>
        eventsOf(client).some(
          (e) =>
            e.type === 'machine.info' &&
            (e.info.engines?.find((x) => x.id === 'gemini')?.models?.length ?? 0) > 0 &&
            (e.info.engines?.find((x) => x.id === 'gemini')?.rateLimits?.windows.length ?? 0) > 0,
        ),
      'machine.info 带 Gemini 模型目录与配额',
    );

    send(client, { type: 'session.create', reqId: 'g-create', cwd: '/tmp', model: 'default', permissionMode: 'default', engine: 'gemini', engineMode: 'default' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'session.create.response'), '新建应答');
    const created = eventsOf(client).find((e) => e.type === 'session.create.response');
    expect(created?.type === 'session.create.response' && created.session).toMatchObject({ sessionId: sid, engine: 'gemini', engineMode: 'default' });
    expect(full.calls).toEqual([]);

    send(client, { type: 'input.send', sessionId: sid, clientMsgId: 'g1', text: 'say hi' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'permission.request'), '审批请求');
    const request = eventsOf(client).find((e) => e.type === 'permission.request');
    expect(request?.type === 'permission.request' && request.toolName).toBe('Shell');
    send(client, {
      type: 'permission.respond',
      sessionId: sid,
      requestId: request?.type === 'permission.request' ? request.requestId : '',
      verdict: 'allow',
    });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'run.done'), 'run.done');
    const done = eventsOf(client).find((e) => e.type === 'assistant.done');
    expect(done?.type === 'assistant.done' && done.text).toBe('hello from agy');

    send(client, { type: 'session.list.request', reqId: 'g-list' });
    await waitFor(() => eventsOf(client).some((e) => e.type === 'session.list.response'), '列表应答');
    const list = eventsOf(client).find((e) => e.type === 'session.list.response');
    expect(list?.type === 'session.list.response' && list.sessions.find((m) => m.sessionId === sid)?.engine).toBe('gemini');

    // 不认识的模式拒绝，不悄悄放宽
    send(client, { type: 'session.create', reqId: 'g-bad', cwd: '/tmp', model: 'default', permissionMode: 'default', engine: 'gemini', engineMode: 'yolo' });
    await waitFor(
      () => eventsOf(client).some((e) => e.type === 'error.fatal' && e.message.includes('Gemini 不认识权限模式')),
      '拒绝未知模式',
    );
    client.close();
  });
});

test('Super Agent encrypted relay round trip, reconnect, revocation and shutdown', async () => {
  const { SuperStore } = await import('../super-agent/store.ts');
  const { SuperApi } = await import('../super-agent/api.ts');
  await app.stop();
  const store = new SuperStore(home);
  let generation!: Parameters<NonNullable<AgentAppDeps['createSuperAgent']>>[0];
  app = await createApp({ createSuperAgent: connection => {
    generation = connection;
    return new SuperApi(store, connection);
  } });
  const client = await pairAndConnect();
  try {
    send(client, { type: 'super.open.request', version: 1, reqId: 'open' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'super.open.response'), 'open');
    const opened = eventsOf(client).find(e => e.type === 'super.open.response')!;
    expect(opened.enabled).toBe(false);
    expect(app.machineInfo().superAgent).toEqual({ version: 1, plannerUsage: true, totalUsage: true, fileReport: true, historyPage: true, taskPage: true, enabled: false });
    const { token, epoch } = opened;
    function write(action: import('@trine/core').SuperCommand['action']) {
      send(client, { type: 'super.command.request', token, reqId: action.type,
        command: { action, commandId: crypto.randomUUID(), expiresAt: Date.now() + 60000 } });
    }
    write({ type: 'configure', expectedRevision: 0, enabled: true });
    write({ type: 'conversation.create', title: 'Synthetic' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'super.command.response' && e.reqId === 'conversation.create'), 'create');
    expect(eventsOf(client).some(e => e.type === 'machine.info' && e.info.superAgent?.enabled)).toBe(true);
    const receipt = eventsOf(client).find(e => e.type === 'super.command.response' && e.reqId === 'conversation.create');
    if (receipt?.type !== 'super.command.response' || !receipt.result.ok) throw Error('missing receipt');
    const query = { type: 'conversation', id: receipt.result.id, limit: 1 } as const;
    send(client, { type: 'super.read.request', token, epoch, query, reqId: 'read' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'super.read.response'), 'read');
    expect(eventsOf(client).find(e => e.type === 'super.read.response')).toMatchObject({ view: { title: 'Synthetic' } });
    app.node.disconnect();
    await settle();
    await app.node.connect();
    await waitFor(() => app.node.online, 'online');
    send(client, { type: 'super.read.request', token, epoch, query, reqId: 'old' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'super.error' && e.reason === 'reopen'), 'reopen');
    const sender = app.node.recipients.get('phone')!;
    expect(generation(sender)).toBeDefined();
    expect(generation({ ...sender, pairedAt: sender.pairedAt + 1 })).toBeUndefined();
    expect(await app.revokeDevice('phone')).toBe(true);
    expect(generation(sender)).toBeUndefined();
    await app.stop();
    expect(() => store.settings()).toThrow();
  } finally {
    client.close();
  }
});

test('Super Agent startup failure leaves ordinary echo usable', async () => {
  await app.stop();
  app = await createApp({ createSuperAgent: () => { throw Error('synthetic detail'); } });
  const client = await pairAndConnect();
  try {
    send(client, { type: 'super.open.request', version: 1, reqId: 'open' });
    const id = await createSession(client);
    expect((await chat(client, id, 'hello')).sessionId).toBe(id);
    expect(eventsOf(client).some(e => e.type.startsWith('super.'))).toBe(false);
    expect(app.machineInfo().superAgent).toBeUndefined();
    expect(logs.join(' ')).not.toContain('synthetic detail');
  } finally {
    client.close();
  }
});

test('长任务 · 配对设备跨轮、验收失败后修复、重启及一次性完成提示', async () => {
  const { LONG_TASK_DEFAULTS } = await import('@trine/core');
  const id = crypto.randomUUID();
  const cwd = await mkdtemp(join(tmpdir(), 'trine-project-'));
  const threadId = 'codex-long-test';
  const model = 'synthetic-model';
  let goal: import('../engine/codex/goal.ts').CodexGoal | null = null;
  const config = (p: unknown) => ({
    thread: fakeThread(threadId, { cwd }), cwd, model, reasoningEffort: 'persistent', ...p as object,
    sandbox: { type: 'workspaceWrite', networkAccess: false },
  });
  const fake = new FakeAppServer({
    'account/read': () => ({ account: { type: 'chatgpt' } }),
    'model/list': () => ({ data: [{ id: model, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }] }),
    'thread/start': config, 'thread/resume': config,
    'thread/read': () => ({ thread: fakeThread(threadId, { cwd }) }),
    'thread/turns/list': () => ({ data: [] }),
    'thread/list': () => ({ data: [fakeThread(threadId, { cwd })] }),
    'thread/goal/get': p => ({ goal: (p as { threadId: string }).threadId === threadId ? goal : null }),
    'thread/goal/set': p => {
      goal = { threadId, tokenBudget: 0, objective: '', status: 'active', tokensUsed: 0,
        timeUsedSeconds: 0, createdAt: 1, updatedAt: 1, ...goal, ...p as object };
      return { goal };
    },
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
  });
  const notify = (method: string, params: object) =>
    fake.handlers!.onLine(JSON.stringify({ method, params: { threadId, ...params } }));
  const start = (n: number) => notify('turn/started', { turn: { id: 't' + n, status: 'inProgress' } });
  const end = (n: number, done: boolean) => {
    notify('item/completed', { item: { type: 'agentMessage', id: 'm' + n, text: 'report ' + n }, turnId: 't' + n });
    goal!.tokensUsed = n * 10;
    if (done) goal!.status = 'complete';
    notify('thread/goal/updated', { goal });
    notify('turn/completed', { turn: { id: 't' + n, status: 'completed' } });
  };
  await app.stop();
  app = await createApp({ spawnCodexAppServer: fake.spawn });
  const phone = await pairAndConnect();
  const pc = await pairAndConnect('desktop');
  try {
    await waitFor(() => !!app.machineInfo().longTaskStart, '原生 Goal 探测');
    const spec = { ...LONG_TASK_DEFAULTS, model, objective: 'Create marker', effort: 'persistent', autoResume: true,
      checks: [{ type: 'file' as const, path: 'marker' }] };
    send(phone, { type: 'session.create', reqId: 'new', engine: 'codex', cwd, model, effort: spec.effort,
      engineMode: spec.engineMode, permissionMode: 'default' });
    await waitFor(() => app.manager.has(threadId), '建会话');
    send(phone, { type: 'longTask.request', reqId: 'wrong-cwd', command: { action: 'start', id, spec,
      expectedCwd: join(cwd, 'other'), sessionId: threadId } });
    await waitFor(() => eventsOf(phone).some(e => e.type === 'longTask.response' && e.reqId === 'wrong-cwd' &&
      !e.result.ok && e.result.error.includes('目录')), '确认目录已变化');
    expect(app.router.tasks?.read(id)).toBeUndefined();
    send(phone, { type: 'longTask.request', reqId: 'start', command: { action: 'start', id, spec, expectedCwd: cwd, sessionId: threadId } });
    const status = () => app.router.tasks?.read(id)?.status;
    await waitFor(() => status() === 'running', '任务运行', 8000);
    phone.close();
    start(1); end(1, false); start(2);
    const task = { id, revision: app.router.tasks!.read(id)!.revision };
    send(pc, { type: 'input.send', sessionId: threadId, text: 'ordinary', clientMsgId: 'unbound' });
    await waitFor(() => eventsOf(pc).some(e => e.type === 'input.rejected' && e.clientMsgId === 'unbound'), '普通输入不进入目标');
    await app.router.idle();
    expect(app.manager.busyCountOf('codex')).toBe(1);
    expect(await app.manager.reapIdle()).toEqual([]);
    await waitFor(() => eventsOf(pc).some(e => e.type === 'longTask.updated' && e.task.turns === 2), '第二台设备收到自主轮次');
    end(2, true);
    await waitFor(() => status() === 'running' && app.router.tasks?.read(id)?.retries === 1, '失败反馈', 8000);
    expect(app.router.tasks?.read(id)?.verifications[0]?.status).toBe('failed');
    await app.stop();
    app = await createApp({ spawnCodexAppServer: fake.spawn });
    await app.start();
    await waitFor(() => fake.calls.some(c => c.method === 'thread/resume') && status() === 'running', '重启接续', 8000);
    expect(app.router.tasks?.read(id)?.retries).toBe(2);
    start(3);
    // Fail once before delivery, then once between the two device writes.
    const publish = app.node.publishTo.bind(app.node);
    const delivered: string[] = [];
    let attempt = 0;
    app.node.publishTo = (to, event, hint) => {
      if (event.type === 'longTask.notice' && event.outcome === 'passed') {
        attempt++;
        if (attempt === 1 || attempt === 3) return false;
        delivered.push(to);
      }
      return publish(to, event, hint);
    };
    await writeFile(join(cwd, 'marker'), 'done');
    end(3, true);
    await waitFor(() => status() === 'passed', '复验通过', 8000);
    expect(delivered).toHaveLength(0);
    app.router.tasks!.flushNotices();
    expect(delivered).toHaveLength(1);
    app.router.tasks!.flushNotices();
    app.router.tasks!.flushNotices();
    expect(delivered.sort()).toEqual(['desktop', 'phone']);
    app.node.publishTo = publish;
    send(pc, { type: 'longTask.input', sessionId: threadId, task, text: 'late', clientMsgId: 'delayed' });
    await waitFor(() => eventsOf(pc).some(e => e.type === 'input.rejected' && e.clientMsgId === 'delayed'), '过期追加不触发新轮');
    end(3, true);
    await settle(100);
    expect(fake.calls.filter(c => c.method === 'turn/start')).toHaveLength(0);
    expect(fake.calls.filter(c => c.method === 'thread/resume')).toHaveLength(1);
    expect(pc.ofType('relay').filter(f => f.pushHint === 'run_done')).toHaveLength(1);
    send(pc, { type: 'longTask.request', reqId: 'view', command: { action: 'get', id } });
    await waitFor(() => eventsOf(pc).some(e => e.type === 'longTask.response' && e.result.ok &&
      e.result.task?.report === 'report 3' && e.result.task.verifications.length === 2), '完整证据');
    // The old task is unlinked first. Only the other client can clear its
    // replacement, and its cleared notification might never arrive.
    goal = { ...goal!, createdAt: 2, objective: 'external', status: 'paused' };
    fake.routes['turn/start'] = () => ({ turn: { id: 'ordinary' } });
    const writes = () => fake.calls.filter(c => c.method === 'thread/goal/set' || c.method === 'thread/goal/clear');
    const prior = writes().length;
    send(pc, { type: 'longTask.request', reqId: 'unlink', command: {
      action: 'clear', id, revision: app.router.tasks!.read(id)!.revision,
    } });
    await waitFor(() => !!app.router.tasks?.read(id)?.clearedAt, '解除原任务关联');
    send(pc, { type: 'input.send', sessionId: threadId, text: 'before', clientMsgId: 'before' });
    await waitFor(() => eventsOf(pc).some(e => e.type === 'input.rejected' && e.clientMsgId === 'before'), '其他目标仍在');
    expect(fake.calls.filter(c => c.method === 'turn/start')).toHaveLength(0);
    goal = null;
    send(pc, { type: 'longTask.input', sessionId: threadId, task, text: 'late', clientMsgId: 'detached' });
    await waitFor(() => eventsOf(pc).some(e => e.type === 'input.rejected' && e.clientMsgId === 'detached'), '脱离后仍拒绝旧消息');
    const before = fake.calls.filter(c => c.method === 'thread/goal/get').length;
    send(pc, { type: 'input.send', sessionId: threadId, text: 'again', clientMsgId: 'after' });
    await waitFor(() => fake.calls.some(c => c.method === 'turn/start') ||
      eventsOf(pc).some(e => e.type === 'input.rejected' && e.clientMsgId === 'after'), '恢复普通会话');
    expect(fake.calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
    expect(fake.calls.filter(c => c.method === 'thread/goal/get').length).toBeGreaterThan(before);
    expect(writes()).toHaveLength(prior);
    notify('turn/completed', { turn: { id: 'ordinary', status: 'completed' } });
  } finally {
    pc.close(); phone.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 35000);

test.skipIf(!process.env['TRINE_TEST_CODEX_BIN'])('真实 CLI · 加密任务在客户端离开后验收失败、跨进程修复、控制通道复核', async () => {
  const { createIsolatedCodex } = await import('../engine/codex/isolated-cli.fixture.ts');
  const { attachControlServer } = await import('../control/host.ts');
  const { controlSocketPath } = await import('../control/commands.ts');
  const { LONG_TASK_DEFAULTS } = await import('@trine/core');
  const id = crypto.randomUUID();
  const bin = process.env['TRINE_TEST_CODEX_BIN']!;
  const first = Promise.withResolvers<string>();
  const interrupted = Promise.withResolvers<string>();
  let requests = 0, feedback = false, persistent = true;
  const fixture = await createIsolatedCodex(bin, async ({ index, body }) => {
    requests = index;
    const text = JSON.stringify(body);
    feedback ||= text.includes('独立验收未通过') && text.includes('退出码 3') && text.includes('MARKER_MISSING');
    persistent &&= text.includes('<persistent_mode>');
    switch (index) {
      case 1: return first.promise;
      case 2: case 6: case 8: return { goal: 'complete' };
      case 3: return 'First report';
      case 4: return interrupted.promise;
      case 5: return { command: 'printf ready > marker' };
      default: return 'Verified report';
    }
  });
  const deps = { spawnCodexAppServer: fixture.spawn, taskControl: true, codexBin: bin };
  await app.stop();
  app = await createApp(deps);
  const client = await pairAndConnect();
  const desktop = await pairAndConnect('desktop');
  const task = () => app.router.tasks?.read(id);
  try {
    await waitFor(() => !!app.machineInfo().longTaskStart, 'Goals', 10000);
    const model = app.machineInfo().engines?.find(e => e.id === 'codex')?.models?.find(m => m.efforts?.includes('persistent'))?.id;
    if (!model) throw new Error('Missing Persistent');
    send(client, { type: 'session.create', reqId: 'new', engine: 'codex', cwd: fixture.cwd,
      model, effort: 'persistent', engineMode: 'workspace-unattended', permissionMode: 'default' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'session.create.response'), 'session', 10000);
    const sessionId = app.manager.activeSessionIds[0]!;
    send(client, { type: 'longTask.request', reqId: 'job', command: { action: 'start', id, sessionId, expectedCwd: fixture.cwd, spec: {
      ...LONG_TASK_DEFAULTS, objective: '\u0085  Make the marker', model, effort: 'persistent',
      tokenBudget: 5000, autoResume: true, checks: [
        { type: 'command', command: 'test -s marker || { echo MARKER_MISSING; exit 3; }' },
        { type: 'file', path: 'marker' },
      ],
    } } });
    await waitFor(() => requests === 1, 'first turn', 10000);
    client.close();
    first.resolve('Progress report');
    await waitFor(() => requests >= 4 || task()?.status === 'blocked', 'repair', 15000);
    expect(task()?.verifications[0]?.results[0]?.exitCode).toBe(3);
    expect(feedback).toBe(true);
    expect(app.manager.busyCountOf('codex')).toBe(1);
    await app.stop();
    interrupted.resolve('interrupted');
    app = await createApp(deps);
    await app.start();
    await waitFor(() => ['passed','paused','blocked'].includes(task()?.status ?? ''), 'restore', 15000);
    expect(task()?.status).toBe('passed');
    expect(task()?.verifications.map(v => v.status)).toEqual(['failed','passed']);
    expect(task()?.turns).toBeGreaterThanOrEqual(3);
    expect(persistent).toBe(true);
    await waitFor(() => desktop.ofType('relay').some(f => f.pushHint === 'run_done'), 'push');
    expect(desktop.ofType('relay').filter(f => f.pushHint === 'run_done')).toHaveLength(1);
    let socket = await attachControlServer(app, controlSocketPath(home));
    try {
      const result: string[] = [];
      const { command } = parseSubcommand(['task','wait','--id',id,'--timeout','3'], {})!;
      expect(await runSubcommand(command, home, {
        interactive: false, ask: async () => null, print: s => result.push(s),
      })).toBe(0);
      expect(JSON.parse(result[0]!).task.report).toBe('Verified report');
      const scriptId = crypto.randomUUID();
      const path = join(home, 'synthetic-task.json');
      await writeFile(path, JSON.stringify({ objective: 'Inspect the marker', model, effort: 'persistent',
        checks: [{ type: 'file', path: 'marker' }] }));
      const call = async (...args: string[]) => {
        const output: string[] = [];
        const invocation = parseSubcommand(['task', ...args, '--id', scriptId], {})!;
        const code = await runSubcommand(invocation.command, home, {
          interactive: false, ask: async () => null, print: line => output.push(line),
        });
        return { code, last: JSON.parse(output.at(-1) ?? '{}') };
      };
      const submit = () => call('start', '--spec', path, '--cwd', fixture.cwd);
      const started = await submit();
      expect(started.last.ok).toBe(true);
      expect(started.last.task.id).toBe(scriptId);
      expect((await submit()).last.task.sessionId).toBe(started.last.task.sessionId);
      await socket.close();
      const wait = call('events', '--timeout', '12');
      await settle(300);
      socket = await attachControlServer(app, controlSocketPath(home));
      const end = await wait;
      expect(end.code).toBe(0);
      expect(end.last.task.status).toBe('passed');
      expect(end.last.task.verifications[0].results[0].output).toContain('SHA-256');
      expect(requests).toBe(9);
    } finally { await socket.close(); }
  } finally {
    client.close(); desktop.close(); first.resolve(''); interrupted.resolve('');
    await app.stop(); await fixture.close();
  }
}, 65000);

test.skipIf(!process.env['TRINE_TEST_CODEX_BIN'])('真实 CLI · 既有会话启动后进程丢失，从同一目标继续且不重放输入', async () => {
  const { createIsolatedCodex } = await import('../engine/codex/isolated-cli.fixture.ts');
  const { LONG_TASK_DEFAULTS } = await import('@trine/core');
  const bin = process.env['TRINE_TEST_CODEX_BIN']!;
  const id = crypto.randomUUID();
  const interrupted = Promise.withResolvers<string>();
  let calls = 0, spawned = 0;
  const fixture = await createIsolatedCodex(bin, async ({ index }) => {
    calls = index;
    switch (index) {
      case 1: return 'ordinary reply';
      case 2: return interrupted.promise;
      case 3: return { goal: 'complete' };
      default: return 'resumed reply';
    }
  });
  let kill = () => {};
  await app.stop();
  app = await createApp({ codexBin: bin, spawnCodexAppServer: handlers => {
    const transport = fixture.spawn(handlers);
    spawned++;
    kill = transport.kill;
    return transport;
  } });
  const client = await pairAndConnect();
  const task = () => app.router.tasks?.read(id);
  try {
    await waitFor(() => !!app.machineInfo().longTaskStart, 'Goals', 10000);
    send(client, { type: 'session.create', reqId: 'new', engine: 'codex', cwd: fixture.cwd,
      model: 'default', engineMode: 'read-only', permissionMode: 'plan' });
    await waitFor(() => app.manager.activeSessionIds.length > 0, '普通会话', 10000);
    const sessionId = app.manager.activeSessionIds[0]!;
    send(client, { type: 'input.send', sessionId, clientMsgId: 'ordinary', text: 'Read the sample' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'run.done' && !e.autonomous), '普通回复', 10000);
    send(client, { type: 'longTask.request', reqId: 'convert', command: {
      action: 'start', id, sessionId, expectedCwd: fixture.cwd, spec: {
        ...LONG_TASK_DEFAULTS, objective: 'Check the sample', autoResume: true,
      },
    } });
    await waitFor(() => calls === 2, '开始运行', 10000);
    kill();
    await waitFor(() => task()?.status === 'retrying', '等待退避', 5000);
    interrupted.resolve('interrupted');
    await waitFor(() => ['review', 'blocked'].includes(task()?.status ?? ''), '原进程重启后接续', 20000);
    expect(task()?.status).toBe('review');
    expect(task()?.report).toBe('resumed reply');
    expect(task()?.sessionId).toBe(sessionId);
    expect(task()?.retries).toBe(1);
    expect(calls).toBe(4);
    expect(spawned).toBe(2);
    expect(client.ofType('relay').filter(frame => frame.pushHint === 'run_error')).toHaveLength(0);
    send(client, { type: 'longTask.request', reqId: 'accept', command: {
      action: 'accept', id, revision: task()!.revision,
    } });
    await waitFor(() => task()?.status === 'accepted', '人工验收', 3000);
    expect(app.state.sessionParams(sessionId)?.engineMode).toBe('read-only');
    expect(app.manager.get(sessionId)?.meta().engineMode).toBe('read-only');
  } finally {
    client.close(); interrupted.resolve(''); await app.stop(); await fixture.close();
  }
}, 65000);

test.skipIf(!process.env['TRINE_TEST_CODEX_BIN'])('真实 CLI · 关联原目标后从 Persistent 切回模型默认，保持验收修复能力', async () => {
  const { createIsolatedCodex } = await import('../engine/codex/isolated-cli.fixture.ts');
  const { LONG_TASK_DEFAULTS } = await import('@trine/core');
  const bin = process.env['TRINE_TEST_CODEX_BIN']!;
  const id = crypto.randomUUID();
  const observed: { marker: boolean; effort?: string }[] = [];
  const fixture = await createIsolatedCodex(bin, async ({ index, body }) => {
    observed.push({ marker: JSON.stringify(body).includes('<persistent_mode>'),
      effort: (body as { reasoning?: { effort?: string } }).reasoning?.effort });
    if (index === 1) return 'ordinary reply';
    if (index === 2 || index === 5) return { goal: 'complete' };
    if (index === 3) return 'please verify';
    if (index === 4) return { command: 'printf ready > result' };
    return 'repaired';
  });
  await app.stop();
  app = await createApp({ codexBin: bin, spawnCodexAppServer: fixture.spawn });
  const client = await pairAndConnect();
  const task = () => app.router.tasks?.read(id);
  try {
    await waitFor(() => !!app.machineInfo().longTaskStart, 'Goal 探测', 10000);
    const entry = app.machineInfo().engines?.find(e => e.id === 'codex')?.models?.find(m =>
      m.efforts?.includes('persistent') && m.defaultEffort && m.defaultEffort !== 'persistent');
    if (!entry) throw new Error('Missing model');
    const model = entry.id;
    send(client, { type: 'session.create', reqId: 'new', engine: 'codex', cwd: fixture.cwd,
      model, engineMode: 'workspace', permissionMode: 'default', effort: 'persistent' });
    await waitFor(() => app.manager.activeSessionIds.length > 0, '会话', 10000);
    const sessionId = app.manager.activeSessionIds[0]!;
    send(client, { type: 'input.send', sessionId, clientMsgId: 'ordinary', text: 'Read the sample' });
    await waitFor(() => eventsOf(client).some(e => e.type === 'run.done'), '普通回复', 10000);
    const session = app.manager.get(sessionId) as import('../long-task/service.ts').TaskSession;
    await session.setGoal({ status: 'paused', objective: 'Existing sample', tokenBudget: 1500 }, 'user');
    send(client, { type: 'longTask.request', reqId: 'inspect', command: { action: 'inspect', sessionId } });
    const inspection = () => eventsOf(client).find(e => e.type === 'longTask.response' && e.reqId === 'inspect');
    await waitFor(() => !!inspection(), '读取原目标', 10000);
    const reply = inspection();
    if (reply?.type !== 'longTask.response' || !reply.result.ok || !reply.result.native) throw new Error('missing goal');
    expect(reply.result.native.objective).toBe('Existing sample');
    send(client, { type: 'longTask.request', reqId: 'adopt', command: {
      action: 'start', id, sessionId, expectedCwd: fixture.cwd, adopt: reply.result.native.stamp,
      spec: { ...LONG_TASK_DEFAULTS, objective: '  Produce result', model,
        checks: [{ type: 'command', command: 'test -s result\n' }, { type: 'file', path: 'result' }] },
    } });
    await waitFor(() => task()?.status === 'paused', '关联暂停', 10000);
    expect(observed).toMatchObject([{ marker: true }]);
    send(client, { type: 'longTask.request', reqId: 'resume', command: {
      action: 'resume', id, revision: task()!.revision,
    } });
    await waitFor(() => ['passed','blocked'].includes(task()?.status ?? ''), '修复结果', 20000);
    expect(task()?.reason).toBe('独立验收通过');
    expect(task()?.verifications.map(v => v.status)).toEqual(['failed','passed']);
    expect(task()?.verifications[0]?.results[0]).toMatchObject({ exitCode: 1, output: '' });
    expect(observed.slice(1)).toHaveLength(5);
    // Historical developer items can still contain the Persistent marker.
    expect(observed.slice(1).map(o => o.effort)).toEqual(Array(5).fill(entry.defaultEffort));
  } finally {
    client.close(); await app.stop(); await fixture.close();
  }
}, 65000);
