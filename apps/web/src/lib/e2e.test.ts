import { createInvitation } from '../../../server/src/auth/invitations.ts';
/**
 * in-process e2e：真 `startServer` + 真 `startEchoAgent`（假 ClaudeSession）+ 本 lib
 * （内存适配器、真 WebSocket、真时钟）。验的是「服务端 + agent + web 协议层」
 * 这条链的行为，而不是单个模块。
 *
 *   ① 配对 → 换 token → hello → 收 machine.info
 *   ② input.send → user.message 回显命中本地条目 + assistant.done
 *   ③ 权限往返（EchoSession 的 perm: 前缀）
 *   ④ 断线重连补发且 live 帧抢先：不丢不重、顺序正确
 *   ⑤ 刷新（新实例复用存储）后历史仍在，游标 := 时间线 lastAppliedSeq
 *   ⑥ reject 自愈：outSeq 人为归零 → not_monotonic → 跳号重发 → agent 收到
 *   ⑦ 两个实例共用存储只有一个成为主
 *   ⑪–⑬ 会话元数据命令（session-list-v2）：rename / 归档跨设备同步 / 永久删除级联清理
 *
 * @trine/agent / @trine/server 以 devDependency 引入（无 exports 字段，直接引源文件路径）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sodiumReady } from '@trine/core/crypto';
import type { TransportFrame } from '@trine/core';
import { startEchoAgent, type EchoAgent, type StartEchoAgentOptions } from '@trine/agent/src/testing/echo-session.ts';
import { FakeTranscripts } from '@trine/agent/src/testing/fake-transcripts.ts';
import { startServer, type TrineServer } from '@trine/server/src/server.ts';
import {
  MemoryChannelHub,
  MemoryDocStore,
  MemoryKv,
  MemoryLockRegistry,
  systemClock,
  type SocketFactory,
  type SocketLike,
} from './adapters.ts';
import { DEFAULT_LIST_QUERY, filterSessions } from '../components/list/filtering.ts';

// 会话 cwd 在系统临时目录下（测试约定），默认会被当成临时会话隐藏
const LIST_QUERY = { ...DEFAULT_LIST_QUERY, showTemp: true };
import { supportsSessionMutations } from '../components/list/session-actions.ts';
import { CwdPinMoveError, CwdPrepareError, FilesBookmarkError, FilesTrustError, FsRequestError, RequestTimeoutError, SessionMutateError, TrineClient } from './client.ts';
import { LeaderElector } from './leader.ts';
import { shouldAutoLoadHistory, type PermissionEntry, type TimelineEntry, type UserEntry } from './reducer.ts';
import { KV_PEER, loadMachineDoc, type PeerState } from './storage.ts';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

let server: TrineServer;
let home: string;
let agent: EchoAgent;
let agentLogs: string[];
let kv: MemoryKv;
let docs: MemoryDocStore;
let clientLogs: string[];
let client: TrineClient;
let sockets: ControlledSockets;
// web 不直接依赖 SDK：转录行类型从 echo agent 的注入点推出来
type GetSessionMessages = NonNullable<StartEchoAgentOptions['getSessionMessagesFn']>;
type SessionMessage = Awaited<ReturnType<GetSessionMessages>>[number];
/** 假本机转录（agent 的 getSessionMessages 读它）：sessionId → 行 */
let transcripts: Record<string, SessionMessage[]>;
type CommandsQuery = NonNullable<StartEchoAgentOptions['commandsQueryFn']>;
/** 假斜杠命令探测：记下每次探测的 cwd 与是否被关闭 */
let probes: { cwd: string | undefined; closed: boolean }[];
const fakeCommandsQuery = ((params: { options?: { cwd?: string } }) => {
  const probe = { cwd: params.options?.cwd, closed: false };
  probes.push(probe);
  return {
    supportedCommands: async () => [
      { name: 'babysit-pr', description: 'Monitor a GitHub PR', argumentHint: '' },
      { name: 'compact', description: '', argumentHint: '' },
    ],
    close: () => {
      probe.closed = true;
    },
  };
}) as unknown as CommandsQuery;

/**
 * 包一层真 WebSocket：记录每条连接、允许测试主动切断、允许按谓词扣住出站帧
 * （构造「live 帧先于 sync 补发到达」的时序）。
 */
class ControlledSockets {
  readonly connections: WebSocket[] = [];
  /** 返回 true 的帧被扣住，直到 release() */
  hold: ((frame: TransportFrame) => boolean) | null = null;
  #held: { ws: WebSocket; data: string }[] = [];

  readonly create: SocketFactory = (url) => {
    const ws = new WebSocket(url);
    this.connections.push(ws);
    const wrapper: SocketLike = {
      send: (data) => {
        const frame = JSON.parse(data) as TransportFrame;
        if (this.hold?.(frame)) {
          this.#held.push({ ws, data });
          return;
        }
        ws.send(data);
      },
      close: (code, reason) => ws.close(code, reason),
      addEventListener: (type: string, fn: (ev: never) => void) => {
        ws.addEventListener(type, fn as never);
      },
    };
    return wrapper;
  };

  get current(): WebSocket {
    return this.connections[this.connections.length - 1]!;
  }

  release(): void {
    for (const item of this.#held.splice(0)) {
      if (item.ws.readyState === WebSocket.OPEN) item.ws.send(item.data);
    }
    this.hold = null;
  }

  get heldCount(): number {
    return this.#held.length;
  }
}

beforeAll(async () => {
  await sodiumReady();
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'trine-web-e2e-'));
  agentLogs = [];
  clientLogs = [];
  transcripts = {};
  probes = [];
  server = await startServer({
    port: 0,
    hostname: '127.0.0.1',
    dbPath: ':memory:',
    allowOpenRegistration: false,
    heartbeatIntervalMs: 60_000,
    sweepIntervalMs: 60_000,
    blobDir: join(home, 'relay-blobs'),
  });
  agent = await startEchoAgent({
    serverUrl: `http://127.0.0.1:${server.port}`,
    getInvitation: async () => createInvitation(server.store).token,
    home,
    machineId: 'mbp',
    log: (l) => agentLogs.push(l),
    getSessionMessagesFn: (async (sid: string) => {
      if (sid === 'broken') throw new Error('读转录炸了');
      return transcripts[sid] ?? [];
    }) as GetSessionMessages,
    commandsQueryFn: fakeCommandsQuery,
  });
  await waitFor(() => agent.app.node.online, 'agent 接入');
  kv = new MemoryKv();
  docs = new MemoryDocStore();
  sockets = new ControlledSockets();
  client = await newClient();
});

afterEach(async () => {
  client.stop();
  await agent.stop();
  await server.stop();
  await rm(home, { recursive: true, force: true });
});

async function newClient(
  store: { kv: MemoryKv; docs: MemoryDocStore; sockets: ControlledSockets } = { kv, docs, sockets },
): Promise<TrineClient> {
  return TrineClient.create({
    kv: store.kv,
    docs: store.docs,
    createSocket: store.sockets.create,
    clock: systemClock,
    random: () => 0, // 退避固定 1s
    persistDebounceMs: 20,
    log: (l) => clientLogs.push(l),
    // bun 里没有 XMLHttpRequest：附件上传换成 fetch
    uploadBlob: async ({ url, token, body }) => {
      const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  });
}

/** 轮询到谓词为真；谓词可以是异步的（等落盘这类要 await 的判据） */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待「${label}」超时`);
    await Bun.sleep(10);
  }
}

const settle = (ms = 60) => Bun.sleep(ms);

/** 走完整配对：QR → SAS → agent 确认 → authenticate → completePairing → 接入 */
async function pair(c: TrineClient = client, s: ControlledSockets = sockets): Promise<string> {
  const session = agent.app.node.startPairing();
  const flow = c.createPairingFlow({
    createSocket: s.create,
    clock: systemClock,
    retryMs: 100,
  });
  const snap = flow.prepare(session.payload);
  expect(snap.phase).toBe('ready');
  expect(snap.machineId).toBe('mbp');
  flow.start();
  await waitFor(() => agent.app.node.pairing.get(session.pairingToken)?.pending !== null, 'pair.begin 到达 agent');
  // agent 侧比对 SAS：两端必须一致
  const peer = agent.app.node.pairing.get(session.pairingToken)!.pending!;
  expect(peer.sas).toEqual(snap.sas!);
  await agent.app.confirmPairing(session.pairingToken);
  await waitFor(() => flow.phase === 'done', 'pairing done（authenticate 成功）');
  const result = flow.snapshot().result!;
  expect(result.token.token).toBeTruthy();
  const machineId = await c.completePairing(result);
  c.start();
  await waitFor(() => c.connection.status === 'open', 'client open');
  return machineId;
}

async function createSession(): Promise<string> {
  const meta = await client.createSession('mbp', { cwd: '/tmp', model: 'test-model', permissionMode: 'default' });
  return meta.sessionId;
}

function entries(sid: string): TimelineEntry[] {
  return client.timeline('mbp', sid).entries;
}

function userEntry(sid: string, clientMsgId: string): UserEntry | undefined {
  return entries(sid).find((e): e is UserEntry => e.kind === 'user' && e.id === clientMsgId);
}

/** 发一句话并等 echo 回来 */
async function chat(sid: string, text: string): Promise<string> {
  const id = client.sendInput('mbp', sid, text);
  await waitFor(
    () => entries(sid).some((e) => e.kind === 'assistant' && e.done && e.text === `echo: ${text}`),
    `echo: ${text}`,
  );
  return id;
}

function isStrictlyIncreasing(seqs: number[]): boolean {
  return seqs.every((s, i) => i === 0 || s > seqs[i - 1]!);
}

// ---------------------------------------------------------------------------

describe('web lib · in-process e2e', () => {
  test('① 配对 → 换 token → hello → 收 machine.info 与在线状态', async () => {
    const machineId = await pair();
    expect(machineId).toBe('mbp');
    expect(client.isPaired).toBe(true);
    // machine.info 是配对确认时补发的，靠机器级 sinceSeq 0 同步拿到
    await waitFor(() => client.machine('mbp')?.info !== null, 'machine.info');
    expect(client.machine('mbp')).toMatchObject({ online: true, info: { name: 'Test MBP', claudeVersion: 'test' }, name: 'Test MBP' });
    // peer 已落盘（token + 机器 + 机器级游标；落盘有 20ms 去抖）
    await settle(100);
    const stored = JSON.parse(kv.get(KV_PEER)!) as PeerState;
    expect(stored.machines['mbp']?.agentBoxPubKey).toBeTruthy();
    expect(stored.authToken?.token).toBeTruthy();
    expect(stored.machines['mbp']?.inCursors['']).toBeGreaterThan(0);
  }, 15_000);

  test('② input.send → user.message 回显命中本地条目 + assistant.done + run.done', async () => {
    await pair();
    const sid = await createSession();
    expect(Object.keys(client.sessions('mbp'))).toEqual([sid]);
    const id = await chat(sid, 'hello');
    // `chat()` 只等到 assistant.done，而 `run_done` 与收尾的 `run_state` 是
    // **后续独立帧**——它们还没到时直接断言数组就会短一截（既有 flake，
    // 评审 N14）。等齐再断言，不用 sleep 赌时序。
    await waitFor(() => entries(sid).some((e) => e.kind === 'run_done'), 'run_done');
    await waitFor(() => client.timeline('mbp', sid).state === 'idle', '收尾 run_state → idle');
    const kinds = entries(sid).map((e) => e.kind);
    expect(kinds).toEqual(['user', 'run_state', 'assistant', 'run_done', 'run_state']);
    expect(userEntry(sid, id)).toMatchObject({ status: 'confirmed', local: true, text: 'hello' });
    expect(entries(sid).filter((e) => e.kind === 'user')).toHaveLength(1); // 回显没变成第二条
    expect(client.sessions('mbp')[sid]?.state).toBe('idle');
    // 时间线已落盘（落盘有 20ms 去抖；等落到位而不是 sleep 一个余量）
    const lastAppliedSeq = client.timeline('mbp', sid).lastAppliedSeq;
    await waitFor(
      async () => ((await docs.get(`timeline:mbp/${sid}`)) as { lastAppliedSeq?: number } | undefined)?.lastAppliedSeq === lastAppliedSeq,
      '时间线落盘到最新 seq',
    );
  }, 15_000);

  test('③ 权限往返：permission.request 卡 → allow → resolved（resolvedBy=本设备）→ 完成', async () => {
    await pair();
    const sid = await createSession();
    client.sendInput('mbp', sid, 'perm:touch /tmp/x');
    await waitFor(() => entries(sid).some((e) => e.kind === 'permission'), 'permission.request');
    const perm = entries(sid).find((e): e is PermissionEntry => e.kind === 'permission')!;
    expect(perm).toMatchObject({ state: 'pending', toolName: 'Bash', input: { command: 'touch /tmp/x' } });
    expect(client.timeline('mbp', sid).state).toBe('waiting_permission');
    client.respondPermission('mbp', sid, perm.id, 'allow');
    await waitFor(() => entries(sid).some((e) => e.kind === 'assistant' && e.text === 'echo: permission allow'), '权限后的 echo');
    expect(entries(sid).find((e) => e.kind === 'permission')).toMatchObject({
      state: 'resolved',
      verdict: 'allow',
      resolvedBy: client.deviceId,
    });
    expect(entries(sid).filter((e) => e.kind === 'permission')).toHaveLength(1);
  }, 15_000);

  test('③b 改参数后批准：实际批准的参数落进条目，刷新后仍在（验收 5）', async () => {
    await pair();
    const sid = await createSession();
    client.sendInput('mbp', sid, 'perm:rm -rf /tmp/x');
    await waitFor(() => entries(sid).some((e) => e.kind === 'permission'), 'permission.request');
    const perm = entries(sid).find((e): e is PermissionEntry => e.kind === 'permission')!;
    expect(perm.input).toEqual({ command: 'rm -rf /tmp/x' });

    // 用户改参数后批准——真正执行的是改后的值
    const approved = { command: 'ls -la /tmp/x' };
    client.respondPermission('mbp', sid, perm.id, 'allow', { updatedInput: approved });
    await waitFor(
      () => entries(sid).find((e): e is PermissionEntry => e.kind === 'permission')?.state === 'resolved',
      'permission.resolved',
    );

    // 早先 permission.resolved 帧里根本没有 updatedInput，条目上也没处放——
    // 卡片显示的「编辑后的值」只是编辑期间的本地组件 state，刷新即丢，
    // 别的设备更是从来看不到实际批准了什么（验收 5）
    const resolved = entries(sid).find((e): e is PermissionEntry => e.kind === 'permission')!;
    expect(resolved.approvedInput).toEqual(approved);
    expect(resolved.input).toEqual({ command: 'rm -rf /tmp/x' }); // 原始请求原样保留

    // 刷新（新实例复用存储）后仍在
    const lastAppliedSeq = client.timeline('mbp', sid).lastAppliedSeq;
    await waitFor(
      async () => ((await docs.get(`timeline:mbp/${sid}`)) as { lastAppliedSeq?: number } | undefined)?.lastAppliedSeq === lastAppliedSeq,
      '时间线落盘',
    );
    client.stop();
    const fresh = await newClient();
    try {
      const after = fresh
        .timeline('mbp', sid)
        .entries.find((e): e is PermissionEntry => e.kind === 'permission')!;
      expect(after.approvedInput).toEqual(approved);
      expect(after.input).toEqual({ command: 'rm -rf /tmp/x' });
    } finally {
      fresh.stop();
    }
  }, 15_000);

  test('④ 断线重连补发且 live 帧抢先：时间线不丢不重、顺序正确', async () => {
    await pair();
    const sid = await createSession();
    await chat(sid, 'before');
    const before = entries(sid).length;
    const seqBefore = client.timeline('mbp', sid).lastAppliedSeq;

    // 切断 client 连接；期间 agent 产出 3 帧（服务端只留存，投不出去）
    sockets.current.close();
    await waitFor(() => client.connection.status === 'backoff', '进入退避');
    for (let i = 0; i < 3; i++) agent.app.emitter.emit({ type: 'run.state', state: 'idle', detail: `offline-${i}` }, sid);
    await settle();
    expect(entries(sid).length).toBe(before);

    // 重连时扣住对 sid 的 sync.request，让一条 live 帧先到
    sockets.hold = (f) => f.type === 'sync.request' && f.sessionId === sid;
    await waitFor(() => client.connection.status === 'open', '重连 open', 5_000);
    await waitFor(() => sockets.heldCount === 1, 'sync.request 被扣住');
    agent.app.emitter.emit({ type: 'run.state', state: 'idle', detail: 'live-first' }, sid);
    await settle(150);
    // live 帧到了但该 scope 在同步中：暂存，时间线未动、游标未动
    expect(entries(sid).length).toBe(before);
    expect(client.timeline('mbp', sid).lastAppliedSeq).toBe(seqBefore);
    // 放行 sync.request → 服务端补发 3 帧 + sync.done → 合并放行
    sockets.release();
    await waitFor(() => entries(sid).length === before + 4, '补发 + live 合并到齐');
    const details = entries(sid)
      .slice(before)
      .map((e) => (e.kind === 'run_state' ? e.detail : e.kind));
    expect(details).toEqual(['offline-0', 'offline-1', 'offline-2', 'live-first']);
    const seqs = entries(sid).map((e) => e.seq).filter((s) => s > 0);
    expect(isStrictlyIncreasing(seqs)).toBe(true);
    // 同步结束后 live 帧直通
    agent.app.emitter.emit({ type: 'run.state', state: 'idle', detail: 'after' }, sid);
    await waitFor(() => entries(sid).length === before + 5, 'after');
    expect(entries(sid).filter((e) => e.kind === 'run_state' && e.detail === 'live-first')).toHaveLength(1);
  }, 20_000);

  test('⑤ 刷新：新实例复用同一存储后历史仍在；游标 := 时间线 lastAppliedSeq；重同步不重复', async () => {
    await pair();
    const sid = await createSession();
    await chat(sid, 'persist-me');
    const snapshot = entries(sid);
    const lastSeq = client.timeline('mbp', sid).lastAppliedSeq;
    client.stop(); // 落盘

    // 模拟「旧主标签最后一笔落了个偏低游标」：把存储里的会话游标改小
    const stored = JSON.parse(kv.get(KV_PEER)!) as PeerState;
    stored.machines['mbp']!.inCursors[sid] = 1;
    kv.set(KV_PEER, JSON.stringify(stored));

    const fresh = await newClient();
    try {
      expect(fresh.timeline('mbp', sid).entries).toEqual(snapshot);
      expect(fresh.peer?.machines['mbp']?.inCursors[sid]).toBe(lastSeq);
      fresh.start();
      await waitFor(() => fresh.connection.status === 'open', '刷新后 open');
      await settle(200);
      // 按时间线游标同步，服务端无新帧 → 一条都不重复
      expect(fresh.timeline('mbp', sid).entries).toEqual(snapshot);
      // 会话列表已落盘（machine 快照），刷新后先出持久化的，再被 session.list.response 覆盖
      expect(Object.keys(fresh.sessions('mbp'))).toEqual([sid]);
      await fresh.listSessions('mbp');
      expect(Object.keys(fresh.sessions('mbp'))).toEqual([sid]);
      // 刷新后继续聊仍正常（outSeq 也持久化了，不撞 not_monotonic）
      const id = fresh.sendInput('mbp', sid, 'again');
      await waitFor(() => fresh.timeline('mbp', sid).entries.some((e) => e.kind === 'assistant' && e.text === 'echo: again'), 'echo: again');
      expect(fresh.timeline('mbp', sid).entries.find((e) => e.kind === 'user' && e.id === id)).toMatchObject({ status: 'confirmed' });
      expect(clientLogs.some((l) => l.includes('[outbox]'))).toBe(false);
    } finally {
      fresh.stop();
    }
  }, 20_000);

  test('⑥ reject 自愈：outSeq 人为归零 → seq_not_monotonic → 跳号重发成功且 agent 收到', async () => {
    await pair();
    const sid = await createSession();
    await chat(sid, 'one');
    // c2a 按发送方分子流（issue #3）：读本设备那条子流的高水位
    const hwm = server.store.maxSeq('mbp', sid, 'c2a', client.deviceId!)!;
    expect(hwm).toBeGreaterThan(0);

    client.resetOutSeq('mbp', sid);
    expect(client.peer?.machines['mbp']?.outSeq[sid]).toBe(0);
    const id = await chat(sid, 'healed');
    expect(userEntry(sid, id)).toMatchObject({ status: 'confirmed' });
    expect(clientLogs.some((l) => l.includes('[outbox] seq 失配自愈'))).toBe(true);
    expect(clientLogs.some((l) => l.includes('放弃自愈'))).toBe(false);
    // 重发帧的 seq 接在服务端高水位之后，且只有一份 user.message 回显
    expect(server.store.maxSeq('mbp', sid, 'c2a', client.deviceId!)).toBe(hwm + 1);
    expect(entries(sid).filter((e) => e.kind === 'user' && e.text === 'healed')).toHaveLength(1);
    // 之后不再撞
    const before = clientLogs.length;
    await chat(sid, 'two');
    expect(clientLogs.slice(before).some((l) => l.includes('[outbox]'))).toBe(false);
  }, 20_000);

  test('⑦ 两个实例共用存储：只有一个成为主，只有主建连接', async () => {
    await pair();
    const locks = new MemoryLockRegistry();
    const hub = new MemoryChannelHub();
    const states = new Map<string, string>();
    const mk = (id: string) =>
      new LeaderElector({
        locks: locks.adapter(),
        channel: hub.channel(),
        clock: systemClock,
        instanceId: id,
        onChange: (s) => void states.set(s.instanceId, s.state),
      });
    // 第一个标签页（已在跑的 client）
    const a = mk('tab-a');
    a.start();
    await settle();
    expect(a.state).toBe('leader');
    // 第二个标签页：同一份存储、自己的 client 实例——只有当选才 start
    const b = mk('tab-b');
    const second = await newClient();
    const connectionsBefore = sockets.connections.length;
    b.start();
    await settle();
    expect(b.state).toBe('follower');
    expect(second.isPaired).toBe(true); // 状态可读
    if (b.state === 'leader') second.start(); // 不会执行
    expect(sockets.connections.length).toBe(connectionsBefore);
    // 接管：a 让位、b 上位；应用层据此 stop 旧 client、start 新 client
    b.takeOver();
    await waitFor(() => b.state === 'leader' && a.state === 'follower', '接管');
    client.stop();
    second.start();
    await waitFor(() => second.connection.status === 'open', '新主 open');
    expect(sockets.connections.length).toBe(connectionsBefore + 1);
    second.stop();
    a.stop();
    b.stop();
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 机器快照落盘（machine.info + SessionMeta）
//
// 两者是同一个缺陷的两面：机器级快照只活在内存里，而机器级游标已经越过了
// 携带它们的那几帧。刷新页面后 client 以新游标重新同步，服务端「你已是最新」
// 什么也不补，于是 info 永远是 null（机器卡「agent 未知」）、会话列表 0 行——
// 直到 agent 下次重连在 #onOpen 重新广播一遍。真链路上表现为「重启 agent 才正常」。
// ---------------------------------------------------------------------------
describe('web lib · 机器快照落盘', () => {
  test('⑧ 刷新后 machine.info 仍在（游标已越过该帧，服务端不会再补）', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info != null, 'machine.info 到达');
    await waitFor(() => client.machine('mbp')?.online === true, 'online');
    await client.replacePrompts('mbp', client.machine('mbp')!.info!.promptLibrary!.revision, ['cached']);
    const info = client.machine('mbp')!.info;
    expect(info?.promptLibrary?.items).toEqual(['cached']);
    // 机器级游标已越过 machine.info 那一帧：重新同步不会再补
    const cursor = client.peer?.machines['mbp']?.inCursors[''] ?? 0;
    expect(cursor).toBeGreaterThan(0);
    client.stop();
    await settle(100);

    const fresh = await newClient();
    try {
      // 加载即有（不依赖任何网络）
      expect(fresh.machine('mbp')?.info).toEqual(info);
      expect(fresh.machine('mbp')?.name).toBe('Test MBP');
      fresh.start();
      await waitFor(() => fresh.connection.status === 'open', '刷新后 open');
      await settle(200);
      // 重新同步一无所获，但 info 没被冲掉
      expect(fresh.machine('mbp')?.info).toEqual(info);
    } finally {
      fresh.stop();
    }
  }, 20_000);

  test('⑨ 刷新后会话列表仍在且按活跃度降序；机器离线也照常渲染', async () => {
    await pair();
    const a = await createSession();
    await chat(a, 'first');
    const b = await createSession();
    await chat(b, 'second');
    const listed = await client.listSessions('mbp');
    expect(listed.length).toBe(2);
    client.stop();
    await settle(100);

    // agent 离线：刷新后拉不到 session.list，只能靠落盘
    await agent.stop();
    const fresh = await newClient();
    try {
      const sessions = fresh.sessions('mbp');
      expect(Object.keys(sessions).sort()).toEqual([a, b].sort());
      // 元信息完整（不是只剩 lastActivityAt）
      expect(sessions[b]).toMatchObject({ sessionId: b, cwd: '/tmp', model: 'test-model', permissionMode: 'default' });
      // 排序：b 后活跃，应排在 a 前
      const byActivity = Object.values(sessions).sort((x, y) => y.lastActivityAt - x.lastActivityAt);
      expect(byActivity[0]?.sessionId).toBe(b);
      fresh.start();
      await waitFor(() => fresh.machine('mbp')?.online === false && Object.keys(fresh.syncing).length === 0, '离线机器同步结束');
      fresh.wake();
      expect(fresh.syncing['mbp']).toBe('normal');
      await waitFor(() => fresh.syncing['mbp'] === undefined, 'agent 离线时 relay 仍回应前台探测');
      expect(fresh.connection.status).toBe('open');
      // 离线机器仍可进会话看历史
      expect(fresh.timeline('mbp', a).entries.length).toBeGreaterThan(0);
    } finally {
      fresh.stop();
    }
  }, 25_000);
});

describe('web lib · 重置机器游标（M7）', () => {
  test('⑩ 按「持久化会话 ∪ 已加载时间线」迭代，刷新后（store 为空）也全覆盖', async () => {
    await pair();
    const a = await createSession();
    await chat(a, 'one');
    const b = await createSession();
    await chat(b, 'two');
    await client.listSessions('mbp');
    // 两条会话流与机器级流的游标都已推进
    const mp0 = client.peer!.machines['mbp']!;
    expect(mp0.inCursors[a]).toBeGreaterThan(0);
    expect(mp0.inCursors[b]).toBeGreaterThan(0);
    expect(mp0.inCursors['']).toBeGreaterThan(0);
    client.stop();
    await settle(100);

    // 「服务端库被删 → 用户刷新页面」：新实例没有拉过 session.list。
    // 这正是这个按钮的适用场景，早先 UI 按 store.sessions 迭代会漏掉会话流。
    const fresh = await newClient();
    try {
      const mp = fresh.peer!.machines['mbp']!;

      // 造出三个**互不重合**的来源（评审 N6 附带：早先只迭代 mp.sessions
      // 一样能过，因为 #loadTimelines 会把时间线回填进 mp.sessions）：
      //   - a：只在 mp.sessions 里（把它的时间线从内存里摘掉）
      //   - b：只在已加载的时间线里（把它从 mp.sessions 里摘掉）
      //   - c：只在 #openSessions 里（openSession 之后再从 mp.sessions 摘掉，
      //        它既没有时间线 doc 也不在持久化的 sessions 里）
      const c = 'sess-open-only';
      fresh.openSession('mbp', c);
      delete mp.sessions[c];
      delete mp.sessions[b];
      // a 留在 mp.sessions 里（同时也有时间线）；靠「b 只在时间线、
      // c 只在 openSessions」两条就足以钉住并集——漏掉任何一个来源，
      // count 与游标断言都会掉下来。
      expect(mp.sessions[a]).toBeDefined();
      expect(fresh.timeline('mbp', b).entries.length).toBeGreaterThan(0);
      expect(mp.sessions[b]).toBeUndefined();
      expect(mp.sessions[c]).toBeUndefined();

      // 落盘次数：循环内逐 scope 全量序列化 PeerState 是 O(n) 次同步写，
      // 真机 339 会话时主线程冻结数秒（评审 N6）。批量之后应当是常数次。
      const writesBefore = kv.writes;
      const count = fresh.resetMachineCursors('mbp');
      const writes = kv.writes - writesBefore;

      expect(count).toBe(4); // a（peer.sessions）+ b（时间线）+ c（openSessions）+ 机器级
      expect(mp.inCursors[a]).toBe(0);
      expect(mp.inCursors[b]).toBe(0);
      expect(mp.inCursors[c]).toBe(0);
      expect(mp.inCursors['']).toBe(0);
      // 旧纪元条目会与新序号撞车，会话时间线一并清空
      expect(fresh.timeline('mbp', a).entries).toEqual([]);
      expect(fresh.timeline('mbp', b).entries).toEqual([]);
      // #savePeerNow(true) 是 clear + set 两次 kv 操作，批量后只做一轮
      expect(writes).toBeLessThanOrEqual(2);
    } finally {
      fresh.stop();
    }
  }, 25_000);
});

// ---------------------------------------------------------------------------
// 会话元数据命令（session-list-v2 §4.7：① rename、② 归档跨设备、③ 删除级联）
// ---------------------------------------------------------------------------

describe('web lib · 会话重命名 / 归档 / 永久删除（session-list-v2）', () => {
  let transcripts: FakeTranscripts;
  /** 第二台模拟设备（独立存储、独立连接） */
  let other: TrineClient | null;

  beforeEach(async () => {
    // 换一个带内存转录目录的 agent：rename / delete 要作用在「转录」上
    await agent.stop();
    transcripts = new FakeTranscripts();
    agent = await startEchoAgent({
      serverUrl: `http://127.0.0.1:${server.port}`,
      getInvitation: async () => createInvitation(server.store).token,
      home,
      machineId: 'mbp',
      log: (l) => agentLogs.push(l),
      transcripts,
    });
    await waitFor(() => agent.app.node.online, 'agent（带转录）接入');
    other = null;
  });

  afterEach(() => {
    other?.stop();
  });

  async function pairOther(): Promise<TrineClient> {
    const otherSockets = new ControlledSockets();
    other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: otherSockets });
    await pair(other, otherSockets);
    await waitFor(() => other!.machine('mbp')?.info !== null, '第二台设备收到 machine.info');
    return other;
  }

  test('共享片段随配对同步，拒绝过期写入，保留设备本地片段', async () => {
    await pair();
    await waitFor(() => !!client.machine('mbp')?.info?.promptLibrary && client.machine('mbp')?.online === true, '共享库');
    client.updatePrefs({ promptSnippets: ['local'] });
    const library = (c: TrineClient) => c.machine('mbp')!.info!.promptLibrary!;
    const initial = library(client).revision;
    await client.replacePrompts('mbp', initial, ['one', 'two']);
    const second = await pairOther();
    await waitFor(() => second.machine('mbp')?.online === true, '第二台设备上线');
    expect(library(second).items).toEqual(['one', 'two']);
    expect(second.prefs.promptSnippets).toEqual([]);
    await expect(second.replacePrompts('mbp', initial, [])).rejects.toThrow('其他设备');
    await second.replacePrompts('mbp', library(second).revision, ['two', 'edited']);
    await waitFor(() => library(client).items[0] === 'two', '更新顺序');
    expect(library(client).items).toEqual(['two', 'edited']);
    await client.replacePrompts('mbp', library(client).revision, []);
    await waitFor(() => library(second).items.length === 0, '同步清空');
    expect(client.prefs.promptSnippets).toEqual(['local']);
  });

  test('⑪ rename → 本设备列表标题变更；agent ≥ 0.2.0 通过能力探测', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info !== null, 'machine.info');
    expect(supportsSessionMutations(client.machine('mbp')?.info)).toBe(true);
    const sid = await createSession();
    await chat(sid, 'hello');
    await client.listSessions('mbp');

    await client.renameSession('mbp', sid, '  新的标题\u0007  ');
    // 应答之前 agent 已在同一条机器级流上广播 session.updated：resolve 时已落地
    expect(client.sessions('mbp')[sid]?.title).toBe('新的标题');
    expect(transcripts.info(sid)?.customTitle).toBe('新的标题');
    const rows = filterSessions({ mbp: client.sessions('mbp') }, LIST_QUERY).rows;
    expect(rows.map((r) => r.meta.title)).toEqual(['新的标题']);

    // 规范化后为空 → agent 的 invalid 原话
    const err = await client.renameSession('mbp', sid, '   ').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionMutateError);
    expect((err as SessionMutateError).code).toBe('invalid');
  }, 20_000);

  test('⑫ 归档后另一台设备收到 session.updated：默认列表隐藏、归档视图可见；取消归档回来', async () => {
    await pair();
    const b = await pairOther();
    const sid = await createSession();
    await chat(sid, 'hello');
    await client.listSessions('mbp');
    await b.listSessions('mbp');
    expect(filterSessions({ mbp: b.sessions('mbp') }, LIST_QUERY).rows).toHaveLength(1);

    await client.archiveSession('mbp', sid, true);
    await waitFor(() => b.sessions('mbp')[sid]?.archived === true, '另一台设备收到归档');
    const view = (archived: boolean) =>
      filterSessions({ mbp: b.sessions('mbp') }, { ...LIST_QUERY, archived }).rows.map((r) => r.meta.sessionId);
    expect(view(false)).toEqual([]);
    expect(filterSessions({ mbp: b.sessions('mbp') }, LIST_QUERY).empty).toBe('all-archived');
    expect(view(true)).toEqual([sid]);

    await client.archiveSession('mbp', sid, false);
    await waitFor(() => b.sessions('mbp')[sid]?.archived !== true, '另一台设备收到取消归档');
    expect(view(false)).toEqual([sid]);
  }, 25_000);

  test('⑬ 永久删除：两台设备都清掉 sessions / 时间线 / 游标；再对它发请求得到 deleted 而不是复活', async () => {
    await pair();
    const b = await pairOther();
    const sid = await createSession();
    await chat(sid, 'hello');
    await client.listSessions('mbp');
    await b.listSessions('mbp');
    b.openSession('mbp', sid);
    await waitFor(() => b.timeline('mbp', sid).entries.length > 0, '另一台设备同步到时间线');

    // 未归档不许删（协议层兜底）
    const early = await client.deleteSession('mbp', sid).catch((e: unknown) => e);
    expect((early as SessionMutateError).code).toBe('not_archived');

    await client.archiveSession('mbp', sid, true);
    transcripts.backdate(sid, 120_000); // 删除有「60s 内写过则拒绝」的前置检查
    const removedOnB: string[] = [];
    b.on('sessionRemoved', (_m, s) => void removedOnB.push(s));

    await client.deleteSession('mbp', sid);
    expect(transcripts.has(sid)).toBe(false);
    expect(client.sessions('mbp')[sid]).toBeUndefined();
    expect(client.timeline('mbp', sid).entries).toHaveLength(0);
    expect(client.peer?.machines['mbp']?.inCursors[sid]).toBeUndefined();

    await waitFor(() => removedOnB.includes(sid), '另一台设备收到 session.removed');
    expect(b.sessions('mbp')[sid]).toBeUndefined();
    expect(b.timeline('mbp', sid).entries).toHaveLength(0);
    expect(b.peer?.machines['mbp']?.sessions[sid]).toBeUndefined();

    // 列表刷新也不再出现
    expect((await client.listSessions('mbp')).map((s) => s.sessionId)).not.toContain(sid);
    // 墓碑：任何带 reqId 的请求都回 deleted（视同 removed，不复活）
    const status = await client.request('mbp', { type: 'session.status.request', sessionId: sid }).catch((e: unknown) => e);
    expect((status as SessionMutateError).code).toBe('deleted');
    expect(client.sessions('mbp')[sid]).toBeUndefined();
  }, 30_000);

  test('⑭ 离线设备重连：先回放到机器流的 removed，随后的会话 scope 回放帧不重建时间线 / peer.sessions；深链也打不开（CM1）', async () => {
    await pair();
    const bStore = { kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: new ControlledSockets() };
    const b = await newClient(bStore);
    other = b;
    await pair(b, bStore.sockets);
    const sid = await createSession();
    await chat(sid, 'hello');
    await b.listSessions('mbp');
    b.openSession('mbp', sid);
    await waitFor(() => b.timeline('mbp', sid).entries.length > 0, 'B 同步到时间线');
    b.closeSession('mbp', sid);

    // B 离线期间：A 继续聊几轮，然后归档 + 永久删除
    b.stop();
    await chat(sid, 'while b offline');
    await client.archiveSession('mbp', sid, true);
    transcripts.backdate(sid, 120_000);
    await client.deleteSession('mbp', sid);

    const timelineEvents: string[] = [];
    b.on('timeline', (_m, s) => void timelineEvents.push(s));
    const removedOnB: string[] = [];
    b.on('sessionRemoved', (_m, s) => void removedOnB.push(s));
    b.start();
    await waitFor(() => removedOnB.includes(sid), 'B 重连收到 session.removed');
    // 等会话 scope 的回放也处理完（B 重连时还不知道它已删，照样对它发了 sync）
    await waitFor(() => Object.keys(b.syncing).length === 0, 'B 全部 sync 完成');
    await settle(100);

    expect(b.timeline('mbp', sid).entries).toHaveLength(0);
    expect(timelineEvents.filter((s) => s === sid)).toEqual([]);
    expect(await bStore.docs.get(`timeline:mbp/${sid}`)).toBeUndefined();
    expect(b.peer?.machines['mbp']?.sessions[sid]).toBeUndefined();
    expect(b.sessions('mbp')[sid]).toBeUndefined();
    // 书签深链 / 浏览器后退回到它：拒绝打开，不 backfill
    expect(b.openSession('mbp', sid)).toBe(false);
    expect(b.peer?.machines['mbp']?.sessions[sid]).toBeUndefined();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 本机转录历史（session-history）
// ---------------------------------------------------------------------------

/** 造一段「本机终端里聊过」的转录：n 轮 user → assistant(text+tool_use) → tool_result */
function terminalTranscript(sid: string, n: number): SessionMessage[] {
  const out: SessionMessage[] = [];
  const at = (i: number) => new Date(Date.UTC(2026, 8, 1) + i * 1000).toISOString();
  const base = { session_id: sid, parent_tool_use_id: null, parent_agent_id: null };
  for (let i = 0; i < n; i++) {
    out.push({ ...base, type: 'user', uuid: `u${i}`, message: { role: 'user', content: `q${i}` }, timestamp: at(i * 4) } as unknown as SessionMessage);
    out.push({
      ...base,
      type: 'assistant',
      uuid: `a${i}`,
      message: { id: `msg_${i}`, role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
      timestamp: at(i * 4 + 1),
    } as unknown as SessionMessage);
    out.push({
      ...base,
      type: 'assistant',
      uuid: `t${i}`,
      message: { id: `msg_${i}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: `echo ${i}` } }] },
      timestamp: at(i * 4 + 2),
    } as unknown as SessionMessage);
    out.push({
      ...base,
      type: 'user',
      uuid: `r${i}`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: `${i}`, is_error: false }] },
      timestamp: at(i * 4 + 3),
    } as unknown as SessionMessage);
  }
  return out;
}

describe('web lib · 斜杠命令补拉', () => {
  test('打开从未跑过的会话 → 不拉起会话进程即拿到带描述的命令清单；探测进程已关', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info != null && client.machine('mbp')?.online === true, 'machine.info');
    const sid = 'term-cmds';
    client.openSession('mbp', sid);
    await client.loadCommands('mbp', sid);
    expect(client.capabilities('mbp', sid)?.slashCommands).toEqual([
      { name: 'babysit-pr', description: 'Monitor a GitHub PR', source: 'project' },
      { name: 'compact', source: 'project' },
    ]);
    expect(agent.app.manager.has(sid)).toBe(false);
    expect(probes).toHaveLength(1);
    expect(probes[0]!.closed).toBe(true);
    // 已有命令：不再发请求
    await client.loadCommands('mbp', sid);
    expect(probes).toHaveLength(1);
  }, 20_000);
});

describe('web lib · 本机转录历史', () => {
  test('历史读取出错：loadHistory 立即带原因失败（不等超时），不记成已读完', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info !== null, 'machine.info');
    client.openSession('mbp', 'broken');
    await waitFor(() => client.syncing['mbp/broken'] === undefined, 'sync.done');
    await expect(client.loadHistory('mbp', 'broken')).rejects.toThrow('读转录炸了');
    expect(client.timeline('mbp', 'broken').history).toBeUndefined();
  }, 20_000);

  test('⑮ 打开本机终端建的会话（服务端无帧）→ sync 结束 → 拉到历史；翻页到底；刷新后仍在且不重拉', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info !== null, 'machine.info');
    const sid = 'term-1';
    // 3 轮 × 3 条（user / assistant / tool）= 9 条；另造一个 250 轮的翻页用
    transcripts[sid] = terminalTranscript(sid, 3);

    client.openSession('mbp', sid);
    await waitFor(() => client.syncing[`mbp/${sid}`] === undefined, 'sync.done');
    expect(entries(sid)).toEqual([]);
    expect(
      shouldAutoLoadHistory({ timeline: client.timeline('mbp', sid), syncing: client.syncing[`mbp/${sid}`], machine: client.machine('mbp') }),
    ).toBe(true);

    await client.loadHistory('mbp', sid);
    expect(entries(sid).map((e) => `${e.kind}:${e.id}`)).toEqual([
      'user:u0', 'assistant:msg_0', 'tool:toolu_0',
      'user:u1', 'assistant:msg_1', 'tool:toolu_1',
      'user:u2', 'assistant:msg_2', 'tool:toolu_2',
    ]);
    expect(entries(sid).every((e) => e.seq === 0)).toBe(true);
    expect(entries(sid)[2]).toMatchObject({ kind: 'tool', status: 'ok', argSummary: 'echo 0' });
    expect(client.timeline('mbp', sid).history).toEqual({ hasMore: false });
    expect(
      shouldAutoLoadHistory({ timeline: client.timeline('mbp', sid), syncing: undefined, machine: client.machine('mbp') }),
    ).toBe(false);

    // 刷新：历史条目与翻页状态都落了盘
    await waitFor(async () => {
      const doc = (await docs.get(`timeline:mbp/${sid}`)) as { history?: unknown; entries?: unknown[] } | undefined;
      return doc?.history !== undefined && doc.entries?.length === 9;
    }, '时间线落盘');
    client.stop();
    client = await newClient();
    client.start();
    await waitFor(() => client.connection.status === 'open', 'client 重连');
    expect(entries(sid)[0]).toMatchObject({ kind: 'user', id: 'u0' });
    expect(client.timeline('mbp', sid).history).toEqual({ hasMore: false });
  }, 20_000);

  test('⑰ 经 trine 跑过的会话：同 ID 回答去重，缺乏身份依据的同文提问保留', async () => {
    await pair();
    const sid = await createSession();
    await chat(sid, 'hello');
    const firstRelayTs = Math.min(...entries(sid).filter((e) => e.seq > 0).map((e) => e.ts));
    const answer = entries(sid).find(e => e.kind === 'assistant' && e.text === 'echo: hello')!;
    const base = { session_id: sid, parent_tool_use_id: null, parent_agent_id: null };
    transcripts[sid] = [
      // 配对前在终端里聊的
      { ...base, type: 'user', uuid: 'old-u', message: { role: 'user', content: '更早的问题' }, timestamp: new Date(firstRelayTs - 60_000).toISOString() },
      {
        ...base,
        type: 'assistant',
        uuid: 'old-a',
        message: { id: 'msg_old', role: 'assistant', content: [{ type: 'text', text: '更早的回答' }] },
        timestamp: new Date(firstRelayTs - 59_000).toISOString(),
      },
      // 回答 ID 只能证明回答身份，不能证明它前面的两条提问相同。
      { ...base, type: 'user', uuid: 'dup-u', message: { role: 'user', content: 'hello' }, timestamp: new Date(firstRelayTs + 5).toISOString() },
      {
        ...base,
        type: 'assistant',
        uuid: 'dup-a',
        message: { id: answer.id, role: 'assistant', content: [{ type: 'text', text: 'echo: hello' }] },
        timestamp: new Date(firstRelayTs + 10).toISOString(),
      },
    ] as unknown as SessionMessage[];
    const before = entries(sid).map((e) => `${e.kind}:${e.id}`);
    await client.loadHistory('mbp', sid);
    const ids = entries(sid).map((e) => `${e.kind}:${e.id}`);
    expect(ids).toEqual(['user:old-u', 'assistant:msg_old', 'user:dup-u', ...before]);
    expect(entries(sid).filter((e) => e.kind === 'user' && e.text === 'hello')).toHaveLength(2);
    // 再拉一次：幂等
    await client.loadHistory('mbp', sid);
    expect(entries(sid).map(e => `${e.kind}:${e.id}`)).toEqual(ids);
  }, 20_000);

  test('⑯ 翻页：「加载更早」按游标往前取直到 hasMore=false', async () => {
    await pair();
    const sid = 'term-big';
    transcripts[sid] = terminalTranscript(sid, 150); // 450 条 → 200 + 200 + 50
    client.openSession('mbp', sid);
    await waitFor(() => client.syncing[`mbp/${sid}`] === undefined, 'sync.done');

    await client.loadHistory('mbp', sid);
    expect(entries(sid)).toHaveLength(200);
    expect(client.timeline('mbp', sid).history?.hasMore).toBe(true);
    const firstPageHead = entries(sid)[0]!.id;

    await client.loadHistory('mbp', sid, { older: true });
    expect(entries(sid)).toHaveLength(400);
    // 更早的一页前插在开头，原先的头部跟在后面
    expect(entries(sid)[200]!.id).toBe(firstPageHead);
    await client.loadHistory('mbp', sid, { older: true });
    expect(entries(sid)).toHaveLength(450);
    expect(entries(sid)[0]).toMatchObject({ kind: 'user', id: 'u0' });
    expect(client.timeline('mbp', sid).history).toEqual({ hasMore: false });
    // 没有更多时 older 直接返回，不发帧
    await client.loadHistory('mbp', sid, { older: true });
    expect(entries(sid)).toHaveLength(450);
    // ts 严格按时间正序
    const ts = entries(sid).map((e) => e.ts);
    expect(ts.every((t, i) => i === 0 || t >= ts[i - 1]!)).toBe(true);
  }, 20_000);

  test('⑱ 紧凑历史 + 按需工具详情：真实密文流量大幅减少、分页保序、重连后已加载详情保留且未展开工具仍可按需拉取', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.historyDetails === true, 'machine.info.historyDetails');

    // 构造密集工具会话：120 条（10 轮 × [1 user + 10 tool + 1 assistant]），每条工具含长命令与 ~1.5KB 输出，含 2 条失败工具
    const makeDense = (sid: string): SessionMessage[] => {
      const out: SessionMessage[] = [];
      const base = { session_id: sid, parent_tool_use_id: null, parent_agent_id: null };
      let step = 0;
      const at = () => new Date(Date.UTC(2026, 8, 1) + ++step * 1000).toISOString();
      for (let turn = 0; turn < 10; turn++) {
        out.push({ ...base, type: 'user', uuid: `u-${turn}`, message: { role: 'user', content: `排查第 ${turn} 轮` }, timestamp: at() } as unknown as SessionMessage);
        for (let k = 0; k < 10; k++) {
          const tid = `tool-${turn}-${k}`;
          const isErr = k === 7 && (turn === 2 || turn === 9);
          const cmd = `cd /repo && bun test --filter case_${turn}_${k}\n# detailed line ${'x'.repeat(180)}`;
          const resText = `output for ${tid}\n${'y'.repeat(1500)}`;
          out.push({
            ...base,
            type: 'assistant',
            uuid: `ta-${turn}-${k}`,
            message: { id: `msg-${turn}-${k}`, role: 'assistant', content: [{ type: 'tool_use', id: tid, name: 'Bash', input: { command: cmd } }] },
            timestamp: at(),
          } as unknown as SessionMessage);
          out.push({
            ...base,
            type: 'user',
            uuid: `tr-${turn}-${k}`,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: resText, is_error: isErr }] },
            timestamp: at(),
          } as unknown as SessionMessage);
        }
        out.push({
          ...base,
          type: 'assistant',
          uuid: `ans-${turn}`,
          message: { id: `ans-msg-${turn}`, role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 轮结论` }] },
          timestamp: at(),
        } as unknown as SessionMessage);
      }
      return out;
    };

    const sidFull = 'dense-full';
    const sidCompact = 'dense-compact';
    transcripts[sidFull] = makeDense(sidFull);
    transcripts[sidCompact] = makeDense(sidCompact);

    // 统计收到的原始 WS 帧字节（密文信封实测）
    let wireBytes = 0;
    const ws = sockets.connections.at(-1)!;
    const onMsg = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') wireBytes += Buffer.byteLength(ev.data, 'utf8');
    };
    ws.addEventListener('message', onMsg);
    try {
      // 基线：旧默认（不限 200 条 + 全量工具详情）
      client.openSession('mbp', sidFull);
      await waitFor(() => client.syncing[`mbp/${sidFull}`] === undefined, 'sync full');
      wireBytes = 0;
      await client.loadHistory('mbp', sidFull);
      const fullWireBytes = wireBytes;
      expect(entries(sidFull)).toHaveLength(120);

      // 优化后：首屏 60 条 + 紧凑模式（omitToolDetails: true）
      client.openSession('mbp', sidCompact);
      await waitFor(() => client.syncing[`mbp/${sidCompact}`] === undefined, 'sync compact');
      wireBytes = 0;
      await client.loadHistory('mbp', sidCompact, { limit: 60, omitToolDetails: true });
      const compactInitWireBytes = wireBytes;
      expect(entries(sidCompact)).toHaveLength(60);
      expect(client.timeline('mbp', sidCompact).history?.hasMore).toBe(true);
      // 真实网络节省：首屏紧凑分页远小于全量传输
      expect(compactInitWireBytes).toBeLessThan(fullWireBytes * 0.25);

      // 普通成功工具省略了 argDetail/outputPreview；失败工具保留内联详情
      const okEntry = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-9-0') as Extract<TimelineEntry, { kind: 'tool' }>;
      const errEntry = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-9-7') as Extract<TimelineEntry, { kind: 'tool' }>;
      expect(okEntry.detailsOmitted).toBe(true);
      expect(okEntry.argDetail).toBeUndefined();
      expect(okEntry.outputPreview).toBeUndefined();
      expect(errEntry.detailsOmitted).toBeUndefined();
      expect(errEntry.outputPreview).toContain('output for tool-9-7');

      // 按需展开单个工具：只传该条详情，不拉起会话进程
      wireBytes = 0;
      const detailRes = await client.loadToolDetail('mbp', sidCompact, 'tool-9-0');
      const singleDetailWireBytes = wireBytes;
      expect(detailRes).toEqual({ found: true });
      expect(singleDetailWireBytes).toBeLessThan(8 * 1024);
      expect(agent.app.manager.has(sidCompact)).toBe(false);
      const loadedOk = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-9-0') as Extract<TimelineEntry, { kind: 'tool' }>;
      expect(loadedOk.detailsOmitted).toBeUndefined();
      expect(loadedOk.argDetail).toContain('case_9_0');
      expect(loadedOk.outputPreview).toContain('output for tool-9-0');

      // 翻更早一页（60 条）：完整 120 条顺序严格一致
      await client.loadHistory('mbp', sidCompact, { older: true, limit: 100, omitToolDetails: true });
      expect(entries(sidCompact)).toHaveLength(120);
      expect(client.timeline('mbp', sidCompact).history).toEqual({ hasMore: false });
      expect(entries(sidCompact).map((e) => `${e.kind}:${e.id}`)).toEqual(entries(sidFull).map((e) => `${e.kind}:${e.id}`));
    } finally {
      ws.removeEventListener('message', onMsg);
    }

    // 落盘后重连：已拉详情保留、未展开工具仍保留 detailsOmitted 且重连后可按需拉取
    await waitFor(async () => {
      const doc = (await docs.get(`timeline:mbp/${sidCompact}`)) as { entries?: TimelineEntry[] } | undefined;
      return doc?.entries?.length === 120;
    }, '紧凑时间线落盘');
    client.stop();
    client = await newClient();
    client.start();
    await waitFor(() => client.connection.status === 'open', 'client 重连');
    await waitFor(() => client.machine('mbp')?.online === true, 'machine online');

    const persistedOk = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-9-0') as Extract<TimelineEntry, { kind: 'tool' }>;
    const persistedOmitted = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-0-0') as Extract<TimelineEntry, { kind: 'tool' }>;
    expect(persistedOk.detailsOmitted).toBeUndefined();
    expect(persistedOk.outputPreview).toContain('output for tool-9-0');
    expect(persistedOmitted.detailsOmitted).toBe(true);
    expect(persistedOmitted.outputPreview).toBeUndefined();

    // 重连后按需拉取更早分页里的工具详情
    expect(await client.loadToolDetail('mbp', sidCompact, 'tool-0-0')).toEqual({ found: true });
    const afterReconnect = entries(sidCompact).find((e) => e.kind === 'tool' && e.id === 'tool-0-0') as Extract<TimelineEntry, { kind: 'tool' }>;
    expect(afterReconnect.detailsOmitted).toBeUndefined();
    expect(afterReconnect.argDetail).toContain('case_0_0');
    expect(afterReconnect.outputPreview).toContain('output for tool-0-0');
  }, 20_000);
});

describe('web lib · 附件 e2e', () => {
  /** 读 objectURL 的内容（bun 的 fetch 支持 blob: URL） */
  async function bytesOf(url: string): Promise<Uint8Array> {
    return new Uint8Array(await (await fetch(url)).arrayBuffer());
  }

  test('A 上传并发送 → agent 落盘拿到路径 → B 设备点开加载；blob 过期后由 agent 重新上传', async () => {
    await pair();
    const sid = await createSession();
    // 另外两台设备先配对（relay 只给发送时已配对的设备各存一份回显）
    const b = { kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: new ControlledSockets() };
    const c = { kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: new ControlledSockets() };
    const clientB = await newClient(b);
    const clientC = await newClient(c);
    try {
      await pair(clientB, b.sockets);
      await pair(clientC, c.sockets);

      const bytes = new TextEncoder().encode('synthetic notes for e2e');
      const ref = await client.uploadAttachment(new File([bytes], 'notes.txt', { type: 'text/plain' }));
      // 别用 toMatchObject + 非对称匹配器：bun 1.4.3 会把匹配器写回被比较的对象
      expect([ref.name, ref.size, ref.kind]).toEqual(['notes.txt', bytes.length, 'file']);
      expect(ref.mime.startsWith('text/plain')).toBe(true);

      const id = client.sendInput('mbp', sid, '看看这个', [ref]);
      await waitFor(() => userEntry(sid, id)?.status === 'confirmed', '附件消息确认');
      expect(userEntry(sid, id)?.attachments).toEqual([ref]);

      // agent：文件落在 home/uploads 下，内容就是明文；交给会话的文字带路径清单
      const session = agent.app.manager.get(sid) as unknown as { prepared: Map<string, { content: unknown }> };
      const content = session.prepared.get(id)?.content as string;
      const path = /<attached-files>\n(.+)\n<\/attached-files>/.exec(content)?.[1];
      expect(path?.startsWith(join(home, 'uploads'))).toBe(true);
      expect(new Uint8Array(await Bun.file(path!).arrayBuffer())).toEqual(bytes);

      // 本机：刚上传的直接有预览，不用下载
      expect(client.attachmentUrl(ref.blobId)).toBeString();

      // B：收到回显，点开 → 从 relay 下载解密
      const synced = (cl: TrineClient) => {
        cl.openSession('mbp', sid);
        return () => cl.timeline('mbp', sid).entries.some((e) => e.kind === 'user' && e.attachments !== undefined);
      };
      await waitFor(synced(clientB), 'B 收到带附件的消息');
      const entryB = clientB.timeline('mbp', sid).entries.find((e): e is UserEntry => e.kind === 'user')!;
      expect(clientB.attachmentUrl(ref.blobId)).toBeUndefined();
      expect(await bytesOf(await clientB.openAttachment('mbp', sid, entryB.id, 0))).toEqual(bytes);

      // relay 上的 blob 没了（过期清理）：C 点开时 404 → attachment.fetch → agent 从本机副本重新上传
      rmSync(join(home, 'relay-blobs', ref.blobId));
      await waitFor(synced(clientC), 'C 收到带附件的消息');
      const entryC = clientC.timeline('mbp', sid).entries.find((e): e is UserEntry => e.kind === 'user')!;
      expect(await bytesOf(await clientC.openAttachment('mbp', sid, entryC.id, 0))).toEqual(bytes);
      // 新引用写回了条目
      const fresh = clientC.timeline('mbp', sid).entries.find((e): e is UserEntry => e.kind === 'user')!.attachments![0]!;
      expect(fresh.blobId).not.toBe(ref.blobId);
    } finally {
      clientB.stop();
      clientC.stop();
    }
  }, 20_000);

  test('附件下载失败 → input.rejected → 本地条目失败，可原样重试', async () => {
    await pair();
    const sid = await createSession();
    const ref = await client.uploadAttachment(new File([new Uint8Array([1, 2, 3])], 'a.bin'));
    rmSync(join(home, 'relay-blobs', ref.blobId));
    const id = client.sendInput('mbp', sid, '', [ref]);
    await waitFor(() => userEntry(sid, id)?.status === 'failed', '条目失败');
    expect(userEntry(sid, id)?.failReason).toContain('附件');
    expect(userEntry(sid, id)?.attachments).toEqual([ref]);
  });
});

describe('web lib · 文件查看 e2e', () => {
  test('列会话目录 → 打开 markdown（经 relay blob 解密）→ 范围外 / 密钥类被拒；refresh 读到新内容', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.files !== undefined, 'machine.info.files');
    const ws = await mkdtemp(join(tmpdir(), 'trine-web-e2e-ws-'));
    try {
      mkdirSync(join(ws, 'docs'));
      writeFileSync(join(ws, 'docs', 'plan.md'), '# 方案\n\n合成内容');
      writeFileSync(join(ws, '.env'), 'TOKEN=synthetic');
      const meta = await client.createSession('mbp', { cwd: ws, model: 'test-model', permissionMode: 'default' });
      const sid = meta.sessionId;

      const listing = await client.listFiles('mbp', sid);
      expect(listing.root).toBe(ws);
      expect(listing.entries.map((e) => [e.name, e.type, e.denied === true])).toEqual([
        ['docs', 'dir', false],
        ['.env', 'file', true],
      ]);

      const opened = await client.openFile('mbp', sid, 'docs/plan.md');
      expect([opened.file.kind, opened.file.path, opened.file.root]).toEqual(['markdown', join(ws, 'docs', 'plan.md'), ws]);
      expect(await opened.blob.text()).toBe('# 方案\n\n合成内容');
      // 第二次走缓存，不再请求 agent
      expect(await client.openFile('mbp', sid, 'docs/plan.md')).toBe(opened);

      writeFileSync(join(ws, 'docs', 'plan.md'), '# 方案 v2');
      const fresh = await client.openFile('mbp', sid, 'docs/plan.md', { refresh: true });
      expect(await fresh.blob.text()).toBe('# 方案 v2');

      const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof FsRequestError ? e.code : String(e)));
      expect(await codeOf(client.openFile('mbp', sid, '.env'))).toBe('denied');
      expect(await codeOf(client.openFile('mbp', sid, join(home, 'identity.json')))).toBe('denied');
      expect(await codeOf(client.listFiles('mbp', sid, '/'))).toBe('denied');
      expect(await codeOf(client.openFile('mbp', sid, 'docs/missing.md'))).toBe('not_found');
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('web lib · 信任目录 e2e', () => {
  test('往上走被拒（out_of_scope）→ 信任上级 → machine.info 带上 roots、可以浏览同级 → 取消信任后又被拒', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.files?.roots !== undefined, 'machine.info.files.roots');
    const parent = await mkdtemp(join(tmpdir(), 'trine-web-e2e-trust-'));
    try {
      const ws = join(parent, 'repo');
      mkdirSync(ws);
      mkdirSync(join(parent, 'sibling'));
      writeFileSync(join(parent, 'sibling', 'note.md'), '合成');
      const meta = await client.createSession('mbp', { cwd: ws, model: 'test-model', permissionMode: 'default' });
      const sid = meta.sessionId;
      const reasonOf = (p: Promise<unknown>) =>
        p.then(() => 'ok', (e: unknown) => (e instanceof FsRequestError ? `${e.code}:${e.reason ?? '-'}` : String(e)));

      expect(await reasonOf(client.listFiles('mbp', sid, parent))).toBe('denied:out_of_scope');
      expect(await client.setDirTrusted('mbp', parent, true)).toBe(parent);
      await waitFor(() => client.machine('mbp')?.info?.files?.roots?.some((r) => r.path === parent) === true, 'roots 更新');
      const up = await client.listFiles('mbp', sid, parent);
      expect([up.root, up.entries.map((e) => e.name)]).toEqual([parent, ['repo', 'sibling']]);
      expect((await client.listFiles('mbp', sid, join(parent, 'sibling'))).entries.map((e) => e.name)).toEqual(['note.md']);

      const err = await client.setDirTrusted('mbp', '/', true).then(() => undefined, (e: unknown) => e);
      expect(err instanceof FilesTrustError ? err.code : String(err)).toBe('denied');

      await client.setDirTrusted('mbp', parent, false);
      await waitFor(() => client.machine('mbp')?.info?.files?.roots?.length === 0, 'roots 清空');
      expect(await reasonOf(client.listFiles('mbp', sid, parent))).toBe('denied:out_of_scope');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('web lib · 文件书签 e2e', () => {
  test('加入（路径规范化）→ machine.info 带上 bookmarks → 移出；相对路径被拒', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.files?.bookmarks !== undefined, 'machine.info.files.bookmarks');
    expect(client.machine('mbp')?.info?.files?.bookmarks).toEqual([]);

    expect(await client.setFileBookmark('mbp', '/synthetic/w/./docs/', 'dir')).toBe('/synthetic/w/docs');
    await client.setFileBookmark('mbp', '/synthetic/w/a.md', 'file');
    await waitFor(() => client.machine('mbp')?.info?.files?.bookmarks?.length === 2, 'bookmarks 更新');
    expect(client.machine('mbp')?.info?.files?.bookmarks?.map((b) => [b.path, b.kind])).toEqual([
      ['/synthetic/w/a.md', 'file'],
      ['/synthetic/w/docs', 'dir'],
    ]);

    const err = await client.setFileBookmark('mbp', 'w/rel', 'dir').then(() => undefined, (e: unknown) => e);
    expect(err instanceof FilesBookmarkError ? err.code : String(err)).toBe('invalid');

    await client.setFileBookmark('mbp', '/synthetic/w/docs', null);
    await waitFor(() => client.machine('mbp')?.info?.files?.bookmarks?.length === 1, 'bookmarks 移出');
  }, 20_000);
});

describe('web lib · 新建工作目录 e2e（cwd-create）', () => {
  test('能力位 → 检查报 missing、不建 → 创建 → 再查 exists → 在新目录里建会话；文件路径被拒', async () => {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.cwd?.create === true, 'machine.info.cwd.create');
    const parent = await mkdtemp(join(tmpdir(), 'trine-web-e2e-cwd-'));
    try {
      const target = join(parent, 'a', 'b');
      expect(await client.prepareCwd('mbp', target, false)).toEqual({ path: target, status: 'missing', missing: [join(parent, 'a'), target] });
      expect(existsSync(join(parent, 'a'))).toBe(false);
      expect((await client.prepareCwd('mbp', target, true)).status).toBe('created');
      expect(existsSync(target)).toBe(true);
      expect((await client.prepareCwd('mbp', target, false)).status).toBe('exists');
      const meta = await client.createSession('mbp', { cwd: target, model: 'test-model', permissionMode: 'default' });
      expect(meta.cwd).toBe(target);

      writeFileSync(join(parent, 'f'), 'x');
      const err = await client.prepareCwd('mbp', join(parent, 'f', 'sub'), true).then(() => undefined, (e: unknown) => e);
      expect(err instanceof CwdPrepareError ? err.code : String(err)).toBe('not_dir');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('web lib · 置顶工作区排序 e2e（pin-order）', () => {
  const START = ['/w/c', '/w/b', '/w/a'];
  const order = (c: TrineClient = client) => c.machine('mbp')?.cwd?.pinOrder;
  const failure = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e);
  const codeOf = (e: unknown) => (e instanceof CwdPinMoveError ? e.code : e instanceof Error ? e.message : String(e));
  /** 配对、等能力位、置顶 a b c（新置顶插最前 → [c, b, a]） */
  async function setup(): Promise<void> {
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.cwd?.pinOrder === true, 'machine.info.cwd.pinOrder');
    for (const p of ['/w/a', '/w/b', '/w/c']) client.pinWorkspace('mbp', p, true);
    await waitFor(() => order()?.length === 3, 'pinOrder 三项');
    expect(order()).toEqual(START);
  }
  /** agent 写 cwd.json 失败：把文件位置换成目录（rename 会失败） */
  const cwdFile = () => join(home, 'cwd.json');
  function breakCwdWrites(): void {
    rmSync(cwdFile(), { force: true });
    mkdirSync(cwdFile());
  }

  test('成功：乐观更新，另一台设备经 cwd.updated 广播收到同一顺序', async () => {
    await setup();
    const otherSockets = new ControlledSockets();
    const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: otherSockets });
    try {
      await pair(other, otherSockets);
      other.request('mbp', { type: 'cwd.list.request' }).catch(() => undefined);
      await waitFor(() => order(other)?.length === 3, '第二台设备拿到 pinOrder');

      const moving = client.movePinnedWorkspace('mbp', '/w/a', '/w/c');
      expect(order()).toEqual(['/w/a', '/w/c', '/w/b']);
      expect(client.machine('mbp')?.pinMoving).toBe(true);
      await moving;
      expect(client.machine('mbp')?.pinMoving).toBeUndefined();
      // 第二台设备没有乐观状态：它变了只能是广播带来的
      await waitFor(() => order(other)?.[0] === '/w/a', '第二台设备收到 cwd.updated');
      expect(order(other)).toEqual(['/w/a', '/w/c', '/w/b']);
      expect(agent.app.cwdStore.snapshot().pinOrder).toEqual(['/w/a', '/w/c', '/w/b']);
    } finally {
      other.stop();
    }
  }, 20_000);

  test('有效路径被业务拒绝（agent 那边已取消置顶）：先回滚，再按重拉的快照收敛', async () => {
    await setup();
    await agent.app.cwdStore.setPinned('/w/b', false, 0); // 不广播：本地仍以为 b 已置顶
    const moving = client.movePinnedWorkspace('mbp', '/w/b', '/w/c');
    expect(order()).toEqual(['/w/b', '/w/c', '/w/a']);
    expect(codeOf(await failure(moving))).toBe('not_pinned');
    expect(order()).toEqual(START);
    await waitFor(() => order()?.length === 2, '重拉 cwd.list');
    expect(order()).toEqual(['/w/c', '/w/a']);
    expect(client.machine('mbp')?.pinMoving).toBeUndefined();
  }, 20_000);

  test('写盘失败 + 在途时再移动被拒；连续两次失败都回到已确认的顺序（缓存也是）', async () => {
    await setup();
    breakCwdWrites();
    try {
      sockets.hold = (f) => f.type === 'relay';
      const first = client.movePinnedWorkspace('mbp', '/w/a', '/w/c');
      expect(order()).toEqual(['/w/a', '/w/c', '/w/b']);
      // 每台机器只有一个在途移动：第二次直接拒绝，不叠乐观状态
      expect(codeOf(await failure(client.movePinnedWorkspace('mbp', '/w/b', null)))).toBe('上一次调整还没完成');
      expect(order()).toEqual(['/w/a', '/w/c', '/w/b']);
      sockets.release();
      expect(codeOf(await failure(first))).toBe('failed');
      expect(order()).toEqual(START);
      expect(codeOf(await failure(client.movePinnedWorkspace('mbp', '/w/b', null)))).toBe('failed');
      expect(order()).toEqual(START);
      await settle(100);
      expect(order()).toEqual(START);
      expect((await loadMachineDoc(docs, 'mbp'))?.cwd?.pinOrder).toEqual(START);
      expect(agent.app.cwdStore.snapshot().pinOrder).toEqual(START);
    } finally {
      rmSync(cwdFile(), { recursive: true, force: true });
    }
  }, 20_000);

  test('超时：回滚；与中继断开时直接拒绝、不改本地、不排队，重连后也不补发', async () => {
    await setup();
    // 帧被扣住（agent 收不到）→ 超时
    sockets.hold = (f) => f.type === 'relay';
    const timedOut = await failure(client.movePinnedWorkspace('mbp', '/w/a', '/w/c', { timeoutMs: 200 }));
    expect(timedOut instanceof RequestTimeoutError).toBe(true);
    expect(order()).toEqual(START);
    expect(client.machine('mbp')?.pinMoving).toBeUndefined();
    sockets.hold = null; // 扣住的帧丢掉，不放行

    sockets.current.close();
    await waitFor(() => client.connection.status !== 'open', '连接断开');
    expect(client.machine('mbp')?.online).toBe(true); // 机器状态仍是在线：只看 online 拦不住
    expect(codeOf(await failure(client.movePinnedWorkspace('mbp', '/w/a', '/w/c')))).toContain('中继');
    expect(order()).toEqual(START);
    expect(client.queuedCount).toBe(0);

    await waitFor(() => client.connection.status === 'open', '重连', 10_000);
    await settle(200);
    expect(agent.app.cwdStore.snapshot().pinOrder).toEqual(START);
    expect(order()).toEqual(START);
  }, 30_000);
});

describe('web lib · 扩展（ext.*）', () => {
  /** 合成扩展：view 给两条动作（新会话接续 / 接续到本会话），pick 给一个可关联项 */
  async function installExtension(): Promise<void> {
    const dir = join(home, 'ext-tasks');
    await Bun.write(
      join(dir, 'trine-extension.json'),
      JSON.stringify({
        apiVersion: 1,
        id: 'tasks',
        name: 'Tasks',
        version: '1.0.0',
        entry: ['bin/run'],
        contributes: { sessionPanel: { title: '任务' }, linkPicker: { title: '关联任务' } },
        capabilities: ['prompt.send', 'session.create', 'links.write'],
      }),
    );
    const view = {
      view: {
        sections: [
          {
            id: 'active',
            items: [
              {
                id: 'task-a',
                title: 'Task A',
                link: { ref: 'task-a', label: 'Task A' },
                actions: [
                  { id: 'new', label: '新会话接续', effects: [{ type: 'session.create', prompt: 'resume task-a', links: [{ ref: 'task-a', label: 'Task A' }] }] },
                  { id: 'here', label: '接续到本会话', effects: [{ type: 'prompt.send', text: 'continue task-a' }] },
                ],
              },
            ],
          },
        ],
      },
    };
    await Bun.write(
      join(dir, 'bin', 'run'),
      `#!/bin/sh\ncat >/dev/null\ncase "$1" in\n  view) echo '${JSON.stringify(view)}' ;;\n  pick) echo '{"items":[{"id":"task-a","title":"Task A","link":{"ref":"task-a","label":"Task A"}}]}' ;;\n  *) echo '{"error":{"code":"unsupported","message":"no"}}' ;;\nesac\n`,
    );
    const { chmod } = await import('node:fs/promises');
    await chmod(join(dir, 'bin', 'run'), 0o755);
    await agent.app.extensionRegistry.add(dir);
  }

  const read = (sid: string) =>
    client.extRequest('mbp', { type: 'ext.read', ext: 'tasks', op: 'view', point: 'sessionPanel', targetSessionId: sid } as never, ['ext.read.response']);

  test('⑮ 目录 → 读取 → 全托管下「新会话接续」：agent 建会话、发首条消息、自动关联', async () => {
    await installExtension();
    await pair();
    await waitFor(() => (client.machine('mbp')?.info?.extensions?.count ?? 0) === 1, 'machine.info 带扩展摘要');
    const sid = await createSession();

    const catalog = await client.extRequest('mbp', { type: 'ext.catalog.request' } as never, ['ext.catalog.response']);
    expect(catalog.items).toHaveLength(1);
    const cfg = await client.extRequest(
      'mbp',
      { type: 'ext.config.set', ext: 'tasks', policy: { trust: 'full', capabilities: {} } } as never,
      ['ext.config.response'],
    );
    expect(cfg.ok).toBe(true);

    const res = await read(sid);
    expect(res.ok).toBe(true);
    const action = res.view!.sections[0]!.items[0]!.actions!.find((a) => a.id === 'new')!;
    expect(action.token).toBeString();
    // 视图里看不到效果内容
    expect(JSON.stringify(res.view)).not.toContain('resume task-a');

    const result = await client.extRequest(
      'mbp',
      { type: 'ext.action.prepare', token: action.token, invocationId: 'inv-1', newSession: { model: 'test-model', permissionMode: 'default' } } as never,
      ['ext.action.result', 'ext.action.plan'],
    );
    expect(result.type).toBe('ext.action.result');
    const created = (result as { createdSessionId?: string }).createdSessionId!;
    expect(created).toBeString();
    await waitFor(() => client.sessions('mbp')[created]?.links?.[0]?.ref === 'task-a', '新会话带关联');
    await waitFor(
      () => client.timeline('mbp', created).entries.some((e) => e.kind === 'assistant' && e.done && e.text === 'echo: resume task-a'),
      '新会话收到首条消息并回复',
    );
  });

  test('⑯ 自定义权限：发送要确认，commit 后才执行；token 一次性', async () => {
    await installExtension();
    await pair();
    await waitFor(() => (client.machine('mbp')?.info?.extensions?.count ?? 0) === 1, 'machine.info 带扩展摘要');
    const sid = await createSession();
    const res = await read(sid);
    const token = res.view!.sections[0]!.items[0]!.actions!.find((a) => a.id === 'here')!.token!;
    const plan = await client.extRequest('mbp', { type: 'ext.action.prepare', token, invocationId: 'inv-2' } as never, ['ext.action.plan', 'ext.action.result']);
    expect(plan.type).toBe('ext.action.plan');
    if (plan.type !== 'ext.action.plan') return;
    expect(plan.plan.steps[0]).toMatchObject({ type: 'prompt.send', targetSessionId: sid, text: 'continue task-a' });
    await settle();
    expect(entries(sid).some((e) => e.kind === 'assistant' && e.text === 'echo: continue task-a')).toBe(false);
    const done = await client.extRequest('mbp', { type: 'ext.action.commit', planId: plan.planId, invocationId: 'inv-2' } as never, ['ext.action.result']);
    expect(done.ok).toBe(true);
    await waitFor(() => entries(sid).some((e) => e.kind === 'assistant' && e.done && e.text === 'echo: continue task-a'), '确认后执行');
    const again = await client.extRequest('mbp', { type: 'ext.action.prepare', token, invocationId: 'inv-3' } as never, ['ext.action.result', 'ext.action.plan']);
    expect(again).toMatchObject({ type: 'ext.action.result', ok: false, error: { code: 'stale' } });
  });

  test('⑰ 手动关联：session.links.update 跨设备同步到 SessionMeta.links', async () => {
    await installExtension();
    await pair();
    const sid = await createSession();
    const res = await client.extRequest(
      'mbp',
      { type: 'session.links.update', targetSessionId: sid, ext: 'tasks', add: [{ ref: 'task-a', label: 'Task A' }] } as never,
      ['session.links.update.response'],
    );
    expect(res.ok).toBe(true);
    await waitFor(() => client.sessions('mbp')[sid]?.links?.length === 1, '关联写入');
    await client.extRequest('mbp', { type: 'session.links.update', targetSessionId: sid, ext: 'tasks', remove: ['task-a'] } as never, [
      'session.links.update.response',
    ]);
    await waitFor(() => client.sessions('mbp')[sid]?.links === undefined, '关联移除');
  });

  test('⑱ 时间线记录卡：关联增删广播 ext.record，ext.records.request 拉回同样的记录', async () => {
    await installExtension();
    await pair();
    await waitFor(() => client.machine('mbp')?.info?.extensions?.records === true, 'machine.info 声明支持记录卡');
    const sid = await createSession();
    const live: { targetSessionId: string; kind: string; label: string }[] = [];
    client.on('event', (_m, event) => {
      if (event.type === 'ext.record') live.push({ targetSessionId: event.targetSessionId, kind: event.record.kind, label: event.record.label });
    });
    for (const body of [
      { type: 'session.links.update', targetSessionId: sid, ext: 'tasks', add: [{ ref: 'task-a', label: 'Task A' }] },
      { type: 'session.links.update', targetSessionId: sid, ext: 'tasks', remove: ['task-a'] },
    ]) {
      await client.extRequest('mbp', body as never, ['session.links.update.response']);
    }
    await waitFor(() => live.length === 2, '两条记录广播');
    expect(live).toEqual([
      { targetSessionId: sid, kind: 'linked', label: 'Task A' },
      { targetSessionId: sid, kind: 'unlinked', label: 'Task A' },
    ]);
    const res = await client.extRequest('mbp', { type: 'ext.records.request', targetSessionId: sid } as never, ['ext.records.response']);
    expect(res.records.map((r) => [r.kind, r.label, r.extName])).toEqual([
      ['linked', 'Task A', 'Tasks'],
      ['unlinked', 'Task A', 'Tasks'],
    ]);
  });
});

describe('Super Agent · Web', () => {
  test.skipIf(!process.env['TRINE_TEST_CODEX_BIN'] || process.env['TRINE_TEST_CODEX_SANDBOX'] !== '1')(
    'delegates an approved plan over the encrypted channel and sends only the reviewed evidence from a peer',
    async () => {
      const { initializeAutomaticSubscriptions, pilotApi } = await import('@trine/agent/src/super-agent/pilot.ts');
      const { createIsolatedCodex } = await import('@trine/agent/src/engine/codex/isolated-cli.fixture.ts');
      const { LONG_TASK_DEFAULTS } = await import('@trine/core');
      const { SuperWorkspace } = await import('./super-agent.ts');
      const { reviewDraft } = await import('../components/long-task/task-spec.ts');
      const peers = new ControlledSockets();
      const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: peers });
      const phone = new SuperWorkspace(client, 'mbp'), desktop = new SuperWorkspace(other, 'mbp');
      const bin = process.env['TRINE_TEST_CODEX_BIN']!;
      const plan = 'Write ready to result.txt in the selected project.';
      let feedback = false;
      const fixture = await createIsolatedCodex(bin, ({ index, body }) => {
        if (index === 1 || index === 4) return { goal: 'complete' };
        if (index === 2) return 'Check the sample';
        if (index === 3) {
          feedback = JSON.stringify(body).includes('PRIVATE_DIAGNOSTIC');
          return { command: 'printf ready > result.txt' };
        }
        return 'Sample ready';
      });
      const dir = realpathSync(await mkdtemp(join(tmpdir(), 'trine-delegation-')));
      const path = join(dir, 'operator.sqlite');
      try {
        await pair();
        await pair(other, peers);
        const owner = agent.app.node.recipients.list()[0]!;
        await agent.stop();
        const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
        initializeAutomaticSubscriptions(path, realpathSync(home), owner.deviceId, accounts);
        const calls: string[] = [];
        agent = await startEchoAgent({
          home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
          codexBin: bin, spawnCodexAppServer: fixture.spawn,
          createSuperAgent: connection => pilotApi(realpathSync(home), path, connection, true, {
            async refresh(signal) { signal.throwIfAborted(); },
            inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', quota: 'unknown', tools: false,
              apiFallback: false, overage: 'unknown', retries: 'unknown' }),
            async invoke(...args) {
              calls.push(JSON.stringify(args));
              return calls.length === 1 ? plan : 'Reviewed sample';
            },
          }),
        });
        await waitFor(() => [client, other].every(c => {
          const info = c.machine('mbp')?.info;
          return info?.longTaskStart && info.superAgent?.automaticText;
        }), 'task and subscription capabilities', 15000);
        const { chatScope, revision } = await phone.refresh();
        const topicId = await phone.command({ type: 'conversation.create', title: 'Plan' });
        const turn = { type: 'task.create', conversationId: topicId, projectId: chatScope!,
          directOnly: true, environmentRevision: 1, expectedRevision: revision } as const;
        await phone.command({ ...turn, goal: 'Plan the sample' });
        await waitFor(async () => (await phone.refresh(topicId)).messages.some(m => m.text === plan), 'plan');
        expect((await client.longTask('mbp', { action: 'list', topicId })).tasks).toEqual([]);
        const { sessionId } = await client.createSession('mbp', { cwd: fixture.cwd, model: 'default',
          engine: 'codex', engineMode: 'workspace-unattended', permissionMode: 'default' });
        const id = crypto.randomUUID();
        const command = 'test "$(cat result.txt)" = ready || { echo PRIVATE_DIAGNOSTIC; exit 3; }';
        await client.longTask('mbp', { action: 'start', id, sessionId, topicId, expectedCwd: fixture.cwd,
          spec: { ...LONG_TASK_DEFAULTS, objective: plan, checks: [{ type: 'command', command }] } });
        client.stop();
        await waitFor(async () => (await other.longTask('mbp', { action: 'list', topicId })).tasks?.[0]?.status === 'passed',
          'independent check on second device', 25000);
        const task = (await other.longTask('mbp', { action: 'get', id })).task!;
        expect(task.topicId).toBe(topicId);
        expect(task.verifications.map(v => v.status)).toEqual(['failed', 'passed']);
        expect(feedback).toBe(true);
        const draft = reviewDraft(task);
        expect(draft).toContain('退出码 3');
        expect(draft).toContain('退出码 0');
        expect(draft).not.toContain(fixture.cwd);
        expect(draft).not.toContain('PRIVATE_DIAGNOSTIC');
        expect(calls).toHaveLength(1);
        await desktop.refresh(topicId);
        await desktop.command({ ...turn, goal: draft });
        await waitFor(async () => (await desktop.refresh(topicId)).messages.some(m => m.text === 'Reviewed sample'), 'review');
        expect(calls).toHaveLength(2);
        expect(calls[1]).toContain('退出码 3');
        expect(calls[1]).not.toContain('PRIVATE_DIAGNOSTIC');
      } finally {
        phone.close(); desktop.close(); other.stop();
        await agent.stop();
        await fixture.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 60000);

  test('automatic workspace follows the agent across paired devices and deduplicates after reconnect', async () => {
    const { SuperWorkspace, taskNumber } = await import('./super-agent.ts');
    const { initializeAutomaticSubscriptions, pilotApi } = await import('@trine/agent/src/super-agent/pilot.ts');
    const peers = new ControlledSockets();
    const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: peers });
    const a = new SuperWorkspace(client, 'mbp');
    const b = new SuperWorkspace(other, 'mbp');
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'trine-shared-')));
    const path = join(dir, 'operator.sqlite');
    try {
      await pair();
      await pair(other, peers);
      const [owner, peer] = agent.app.node.recipients.list();
      await agent.stop();
      const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
      initializeAutomaticSubscriptions(path, realpathSync(home), owner!.deviceId, accounts);
      let calls = 0;
      let api!: ReturnType<typeof pilotApi>;
      const start = () => startEchoAgent({
        home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
        createSuperAgent: connection => api = pilotApi(realpathSync(home), path, connection, true, {
          async refresh(signal) { signal.throwIfAborted(); },
          inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', quota: 'unknown', tools: false,
            apiFallback: false, overage: 'unknown', retries: 'unknown' }),
          async invoke() { calls++; return 'Synthetic reply'; },
        }),
      });
      agent = await start();
      await waitFor(() => !!client.machine('mbp')?.info?.superAgent?.enabled, 'owner capability');
      await waitFor(() => !!other.machine('mbp')?.info?.superAgent?.enabled, 'peer capability without extra grant');
      expect(other.machine('mbp')?.info?.superAgent?.pairedChat).toBe(false);
      expect(other.machine('mbp')?.info?.superAgent?.resources).toBe(true);
      expect(client.machine('mbp')?.info?.superAgent?.resources).toBe(true);
      const { revision, chatScope } = await a.refresh();
      expect(chatScope).toBeDefined();
      const conversationId = await a.command({ type: 'conversation.create', title: 'Shared' });
      expect(calls).toBe(0);
      expect(api.visibleTo(peer!)).toBe(true);
      expect(api.visibleTo({ ...peer!, pairedAt: peer!.pairedAt + 1 })).toBe(false);
      peers.current.close();
      await waitFor(() => other.connection.status === 'backoff', 'peer offline');
      await waitFor(() => other.connection.status === 'open' && !!other.machine('mbp')?.info?.superAgent?.enabled, 'peer online');
      const before = await b.refresh(conversationId);
      expect(before.topics[0]?.id).toBe(conversationId);
      const request = { type: 'super.open.request', version: 1, automaticText: true, subscriptionText: true } as const;
      const open = await client.request('mbp', request);
      if (open.type !== 'super.open.response') throw Error('open failed');
      const command = { commandId: crypto.randomUUID(), expiresAt: Date.now() + 60000, action: {
        type: 'task.create', conversationId, projectId: chatScope!, goal: 'Hello',
        directOnly: true, environmentRevision: 1, expectedRevision: revision,
      } } as const;
      type Submit = Extract<import('./outbox.ts').OutboundBody, { type: 'super.command.request' }>;
      const send = (token: string, from = client) =>
        from.request<Submit>('mbp', { type: 'super.command.request', token, command });
      const first = await send(open.token);
      if (first.type !== 'super.command.response' || !first.result.ok) throw Error('dispatch failed');
      const taskId = first.result.id;
      await waitFor(async () => (await b.refresh(conversationId)).messages.some(m => m.reply?.taskId === taskId), 'peer reply');
      const shared = await b.refresh(conversationId);
      expect(shared.tasks[0]?.projectId).toBe(chatScope);
      expect(other.machine('mbp')?.info?.superAgent?.taskPage).toBe(true);
      expect((await b.refresh('', undefined, 0, 'pending')).center?.total).toBe(0);
      expect((await b.refresh('', undefined, 0, 'waiting')).center?.tasks.map(t => t.id)).toEqual([taskId]);
      expect(taskNumber(shared, taskId)).toBe('#T2');
      const found = await b.refresh(conversationId, undefined, undefined, '', { before: 2, locate: 2 });
      expect(found.messages).toEqual([]);
      expect(found.tasks.map(t => t.id)).toEqual([taskId]);
      expect(found.artifacts).toEqual(shared.messages);
      expect(found.activity?.get(taskId)?.[0]?.cursor).toBe(2);
      const peerOpen = await other.request('mbp', request);
      if (peerOpen.type !== 'super.open.response') throw Error('peer open failed');
      expect(await send(peerOpen.token, other)).toMatchObject({ result: { ok: false, reason: 'conflict' } });
      expect(shared.topics[0]?.short).toBe('#S1');
      expect(shared.messages.map(m => m.text)).toEqual(['Synthetic reply']);
      expect(shared.topics).toEqual((await a.refresh(conversationId)).topics);
      await agent.stop();
      agent = await start();
      await waitFor(() => agent.app.node.online && !!client.machine('mbp')?.online, 'agent back');
      const reopened = await client.request('mbp', request);
      if (reopened.type !== 'super.open.response') throw Error('reopen failed');
      expect(await send(reopened.token)).toMatchObject({ result: first.result });
      expect((await b.refresh(conversationId)).tasks.map(t => t.id)).toEqual([taskId]);
      expect(calls).toBe(1);
      const reply = await b.command({ ...command.action, goal: 'From desktop' });
      await waitFor(async () => (await a.refresh(conversationId)).messages.some(m => m.reply?.taskId === reply), 'owner sees peer reply');
      expect(calls).toBe(2);
      await b.command({ type: 'configure', enabled: false, expectedRevision: revision });
      await waitFor(() => [client, other].every(c => c.machine('mbp')?.info?.superAgent?.enabled === false), 'both disabled');
      expect((await a.refresh()).enabled).toBe(false);
      await chat(await createSession(), 'ordinary');
      await a.command({ type: 'configure', enabled: true, expectedRevision: revision + 1 });
      await waitFor(() => other.machine('mbp')?.info?.superAgent?.enabled === true, 'peer re-enabled');
      expect((await b.refresh()).watches).toEqual([]);
      await b.resource({kind:'save',space:'demo',name:'README',version:0,text:'Shared'});
      await a.refresh();
      expect(await a.resource({kind:'note',space:'demo',name:'README'})).toMatchObject({text:'Shared',version:1});
      const live = await other.request('mbp', request);
      if (live.type !== 'super.open.response') throw Error('missing peer token');
      await agent.app.revokeDevice(peer!.deviceId);
      expect(api.visibleTo(peer!)).toBe(false);
      const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: crypto.randomUUID() } as const;
      expect(api.handle({ ...base, ...request }, peer!)).toBeUndefined();
      expect(api.handle({ ...base, type: 'super.read.request', token: live.token, epoch: live.epoch,
        query: { type: 'history', expectedRevision:live.revision, id: live.epoch, topic: conversationId, limit: 60 } }, peer!)).toBeUndefined();
      expect(api.handle({ ...base, type: 'super.read.request', token: live.token, epoch: live.epoch,
        query: { type: 'taskPage', id: live.epoch, filter: 'waiting', offset: 0, limit: 10 } }, peer!)).toBeUndefined();
      expect(api.handle({ ...base, type: 'super.read.request', token: live.token, epoch: live.epoch,
        query: { type: 'messages', id: conversationId, after: 0, limit: 10 } }, peer!)).toBeUndefined();
      expect(api.handle({ ...base, type: 'super.command.request', token: live.token, command: {
        commandId: crypto.randomUUID(), expiresAt: Date.now() + 60000,
        action: { type: 'message.append', conversationId, text: 'Denied' },
      } }, peer!)).toBeUndefined();
      await a.refresh(conversationId);
      await a.command({ type: 'message.append', conversationId, text: 'After revoke' });
      expect((await a.refresh(conversationId)).messages.at(-1)?.text).toBe('After revoke');
    } finally {
      a.close();
      b.close();
      other.stop();
      await agent.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  for (const subscription of [false, true]) test((subscription ? 'subscription' : 'paid') +
    ' text uses encrypted task routing and a separate local approval', async () => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    const { initializePilot, initializeSubscriptions, pilotApi, approveTurn, approveSubscriptions } = await import('@trine/agent/src/super-agent/pilot.ts');
    await pair();
    const owner = agent.app.node.recipients.list()[0]!;
    await agent.stop();
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'trine-operator-')));
    const path = join(dir, 'pilot.sqlite');
    try {
      const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
      if (subscription) initializeSubscriptions(path, realpathSync(home), owner.deviceId, accounts);
      else initializePilot(path, realpathSync(home), owner.deviceId, 'claude-fixture');
      agent = await startEchoAgent({
        home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
        createSuperAgent: connection => pilotApi(realpathSync(home), path, connection, subscription),
      });
      await waitFor(() => !!client.machine('mbp')?.info?.superAgent?.[subscription ? 'subscriptionText' : 'paidText'], 'text capability');
      const workspace = new SuperWorkspace(client, 'mbp');
      const initial = await workspace.refresh();
      await workspace.command({ type: 'configure', enabled: true, expectedRevision: initial.revision });
      const enabled = await workspace.refresh();
      const peers = new ControlledSockets();
      const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: peers });
      try {
        await pair(other, peers);
        await waitFor(() => !!other.machine('mbp')?.info, 'ordinary machine info');
        expect(other.machine('mbp')?.info?.superAgent).toBeUndefined();
        expect(client.machine('mbp')?.info?.superAgent?.enabled).toBe(true);
      } finally {
        other.stop();
      }
      const conversationId = await workspace.command({ type: 'conversation.create', title: 'Synthetic' });
      const project = enabled.projects[0]!;
      await workspace.command({ type: 'task.create', conversationId, projectId: project.projectId,
        expectedRevision: enabled.revision, environmentRevision: project.revision, goal: 'Synthetic prompt' });
      let calls = 0;
      if (subscription) {
        const approvals: string[] = [];
        expect(await approveSubscriptions(path, async preview => {
          approvals.push(preview);
          return preview.includes('Synthetic prompt');
        }, {
          async refresh(signal) { signal.throwIfAborted(); },
          inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', quota: 'available', tools: false, apiFallback: false, overage: false, retries: false }),
          async invoke(p, _, body) {
            calls++;
            if (p !== 'claude') return 'Synthetic ' + p;
            expect(JSON.parse(body).artifacts).toEqual({ implementation: 'Synthetic codex', samples: 'Synthetic gemini' });
            return 'Synthetic answer';
          },
        })).toBeTrue();
        expect(approvals).toHaveLength(2);
      } else expect(await approveTurn(path, async preview => preview.includes('Synthetic prompt'), async () => {
        calls++;
        return { answer: 'Synthetic answer', usage: { input_tokens: 8, output_tokens: 2 } };
      })).toBeTrue();
      await Bun.sleep(250);
      const snapshot = await workspace.refresh(conversationId);
      expect(snapshot.messages[0]?.text).toBe('Synthetic answer');
      expect(snapshot.tasks[0]?.reason).toBe('answered');
      expect(calls).toBe(subscription ? 3 : 1);
      workspace.close();
    } finally {
      await agent.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('mobile subscription approval sends two live decisions over the encrypted pairing', async () => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    const { initializeMobileSubscriptions, pilotApi } = await import('@trine/agent/src/super-agent/pilot.ts');
    await pair();
    const owner = agent.app.node.recipients.list()[0]!;
    await agent.stop();
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'trine-mobile-')));
    const path = join(dir, 'operator.sqlite');
    const calls: string[] = [];
    const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
    const workspace = new SuperWorkspace(client, 'mbp');
    try {
      initializeMobileSubscriptions(path, realpathSync(home), owner.deviceId, accounts);
      agent = await startEchoAgent({
        home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
        createSuperAgent: connection => pilotApi(realpathSync(home), path, connection, true, {
          async refresh(signal) { signal.throwIfAborted(); },
          inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', quota: 'available', tools: false, apiFallback: false, overage: false, retries: false }),
          async invoke(provider) { calls.push(provider); return 'Synthetic ' + provider; },
        }),
      });
      await waitFor(() => !!client.machine('mbp')?.info?.superAgent?.mobileApproval, 'mobile capability');
      const initial = await workspace.refresh();
      await workspace.command({ type: 'configure', enabled: true, expectedRevision: initial.revision });
      const enabled = await workspace.refresh();
      const conversationId = await workspace.command({ type: 'conversation.create', title: 'Synthetic' });
      const project = enabled.projects[0]!;
      await workspace.command({ type: 'task.create', conversationId, projectId: project.projectId,
        expectedRevision: enabled.revision, environmentRevision: project.revision, goal: 'Synthetic prompt' });
      for (const stage of ['prepare','share']) {
        await waitFor(async () => (await workspace.refresh(conversationId)).mobileApproval?.stage === stage, stage);
        const view = (await workspace.refresh(conversationId)).mobileApproval!;
        expect(calls.length).toBe(stage === 'prepare' ? 0 : 2);
        expect(view.preview).toContain('Synthetic prompt');
        if (stage === 'share') expect(view.preview).toContain('Synthetic gemini');
        await workspace.decide(view.ticket, true);
      }
      await waitFor(async () => (await workspace.refresh(conversationId)).messages[0]?.text === 'Synthetic claude', 'answer');
      expect(calls).toEqual(['codex','gemini','claude']);
    } finally {
      workspace.close();
      await agent.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('automatic subscription dispatch negotiates the policy and sends only the current goal', async () => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    const { initializeAutomaticSubscriptions, pilotApi } = await import('@trine/agent/src/super-agent/pilot.ts');
    await pair();
    const owner = agent.app.node.recipients.list()[0]!;
    await agent.stop();
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'trine-auto-')));
    const path = join(dir, 'operator.sqlite');
    const calls: string[] = [];
    const inputs: import('@trine/core').SuperInputs = [
      { name: 'example.jpg', kind: 'image', data: Buffer.from([255,216,255,...new Array(165000).fill(1),255,217]).toString('base64') },
      { name: 'example.csv', kind: 'text', data: 'sample,123' },
    ];
    let received = 0;
    const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
    const workspace = new SuperWorkspace(client, 'mbp');
    try {
      initializeAutomaticSubscriptions(path, realpathSync(home), owner.deviceId, accounts);
      agent = await startEchoAgent({
        home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
        createSuperAgent: connection => pilotApi(realpathSync(home), path, connection, true, {
          withInputs(files) {
            expect(files).toEqual(inputs);
            received++;
            return this;
          },
          async refresh(signal) { signal.throwIfAborted(); },
          inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', quota: 'unknown', tools: false,
            apiFallback: false, overage: 'unknown', retries: 'unknown' }),
          async invoke(provider, _, body) {
            if (calls.length === 4) {
              expect(JSON.parse(body)).toMatchObject({ prompt: 'Managed', history: [] });
              calls.push(provider);
              return JSON.stringify({ mode: 'reply', text: 'Managed reply' });
            }
            expect(JSON.parse(body).prompt).toBe(calls.length === 3 ? 'Hello' : 'Cross-check synthetic task');
            expect(body).not.toContain('private note');
            expect(body).not.toContain('updated decision');
            calls.push(provider);
            return 'Synthetic ' + provider;
          },
        }),
      });
      await waitFor(() => !!client.machine('mbp')?.info?.superAgent?.automaticText, 'auto capability');
      const initial = await workspace.refresh();
      await workspace.command({ type: 'configure', enabled: true, expectedRevision: initial.revision });
      const enabled = await workspace.refresh();
      const noteTopic = await workspace.command({ type: 'conversation.create', title: 'Memory' });
      const project = enabled.projects[0]!;
      await workspace.command({ type: 'message.append', conversationId: noteTopic, text: 'project decision',
        context: { projectId: project.projectId, environmentRevision: project.revision, expectedRevision: enabled.revision } });
      const conversationId = await workspace.command({ type: 'conversation.create', title: 'Synthetic' });
      await workspace.command({ type: 'message.append', conversationId, text: 'private note' });
      const notes = (await workspace.refresh(conversationId)).projectNotes!;
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ conversationId: noteTopic, text: 'project decision', sourceRevision: 1 });
      const source = { conversationId: noteTopic, source: notes[0]!.cursor, expectedRevision: enabled.revision };
      await workspace.command({ type: 'message.correct', ...source, sourceRevision: 1, text: 'updated decision' });
      expect((await workspace.refresh(conversationId)).projectNotes?.[0]).toMatchObject({ text: 'updated decision', sourceRevision: 2 });
      await workspace.command({ type: 'task.create', conversationId, projectId: project.projectId,
        expectedRevision: enabled.revision, environmentRevision: project.revision, goal: 'Cross-check synthetic task' });
      await waitFor(async () => (await workspace.refresh(conversationId)).messages.some(m => m.text === 'Synthetic claude'), 'answer');
      expect(calls).toEqual(['codex','gemini','claude']);
      const workflow = (await workspace.refresh(conversationId)).tasks[0]?.workflow;
      expect(workflow?.steps.map(step => [step.engine, step.status])).toEqual([
        ['codex','returned'], ['gemini','returned'], ['claude','returned'],
      ]);
      expect(JSON.stringify(workflow)).not.toContain('Synthetic');
      await workspace.command({ type: "task.create", conversationId, projectId: project.projectId,
        expectedRevision: enabled.revision, environmentRevision: project.revision, directOnly: true, goal: "Hello" });
      await waitFor(async () => (await workspace.refresh(conversationId)).messages.some(m => m.text === "Synthetic codex"), "direct");
      const simple = (await workspace.refresh(conversationId)).tasks.find(t => t.goal === "Hello");
      expect(simple?.workflow?.steps.map(s => s.role)).toEqual(["direct"]);
      await workspace.command({ type: 'task.create', conversationId, projectId: project.projectId,
        expectedRevision: enabled.revision, environmentRevision: project.revision, orchestrate: ['gemini','codex'], goal: 'Managed', inputs });
      await waitFor(async () => (await workspace.refresh(conversationId)).messages.some(m => m.text === 'Managed reply'), 'managed');
      const managed = (await workspace.refresh(conversationId)).tasks.find(t => t.goal === 'Managed');
      expect(managed?.workflow?.steps.map(s => s.role)).toEqual(['planner']);
      expect(received).toBe(1);
      expect(managed?.inputNames).toEqual(['example.jpg','example.csv']);
      expect(JSON.stringify(managed)).not.toContain('sample,123');
      await workspace.command({ type: 'message.withdraw', ...source, sourceRevision: 2 });
      expect((await workspace.refresh(conversationId)).projectNotes).toEqual([]);
      expect(calls).toEqual(['codex','gemini','claude','codex','gemini']);
    } finally {
      workspace.close();
      await agent.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('no capability means no negotiation', async () => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    await pair();
    await waitFor(() => !!client.machine('mbp')?.info, 'machine.info');
    const requests: string[] = [];
    sockets.hold = frame => { requests.push(frame.type); return false; };
    await expect(new SuperWorkspace(client, 'mbp').refresh()).rejects.toThrow('无法使用');
    expect(requests).not.toContain('relay');
  });

  test('paired workspaces retain brief references, policy and exclusive takeover across reconnect', async () => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    const { SuperApi } = await import('@trine/agent/src/super-agent/api.ts');
    const { SuperStore } = await import('@trine/agent/src/super-agent/store.ts');
    await agent.stop();
    const now = Date.now();
    const projectId = crypto.randomUUID();
    const fingerprint = 'a'.repeat(64);
    let calls = 0;
    const store = new SuperStore(home, () => now, new Map(), new Map([[fingerprint, {
      maxCalls: 1, maxTotalCalls: 6, maxInput: 1000,
      models: ['alpha', 'beta'].map(id => ({
        id, version: 'v1', tier: 'deep' as const, limits: { input: 4000, overhead: 100, output: 500 },
        async run() { calls++; return {}; },
      })),
    }]]));
    store.installPolicy(fingerprint, {
      baseline: 'alpha', candidate: 'beta', scope: 'fixture', scene: 'planning', lowRisk: () => false,
      observe: m => ({ compatible: true, version: m.version, observedAt: now }),
    });
    const briefing = store.installBriefing({
      async calendar() { return { version: '1', text: '<b>Meeting</b>' }; },
      async todos() { return { version: '1', text: 'Review notes' }; },
      async summarize() { return 'Morning update'; },
    });
    agent = await startEchoAgent({
      home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
      createSuperAgent: connection => new SuperApi(store, connection, () => [
        { projectId, fingerprint, label: 'Demo', revision: 1 },
      ], new Map(), undefined, 'local'),
    });
    await waitFor(() => agent.app.node.online, 'agent online');
    await pair();
    await waitFor(() => !!client.machine('mbp')?.info?.superAgent?.ownership, 'development capability');
    const a = new SuperWorkspace(client, 'mbp');
    const initial = await a.refresh();
    await a.command({ type: 'configure', enabled: true, expectedRevision: initial.revision });
    const { revision: expectedRevision } = await a.refresh();
    const peers = new ControlledSockets();
    const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: peers });
    const b = new SuperWorkspace(other, 'mbp');
    try {
      await pair(other, peers);
      await waitFor(() => !!other.machine('mbp')?.info?.superAgent?.enabled, 'second device');
      const before = await b.refresh();
      expect(before.modelPolicy).toMatchObject({ analytics: false, preset: 'balanced', revision: 0 });
      expect(before.briefing).toMatchObject({ enabled: false, revision: 0 });
      const subscribe = { type: 'brief.configure', enabled: true, revision: 0, expectedRevision } as const;
      await a.command(subscribe);
      await expect(b.command(subscribe)).rejects.toThrow('其他设备已修改');
      const reports: string[] = [];
      client.on('notice', notice => { if (notice.kind === 'brief_report') reports.push(notice.status); });
      briefing.signal('calendar', 'meeting', now);
      await briefing.tick();
      const ready = await b.refresh();
      await waitFor(() => reports.length > 0, 'encrypted report notice');
      expect(reports).toEqual(['ready']);
      expect(ready.briefing?.history).toMatchObject([{ status: 'ready', summary: 'Morning update' }]);
      const brief = ready.briefing!.history[0]!.id;
      const topic = await b.command({ type: 'conversation.create', title: 'Morning', brief });
      const view = await a.refresh(topic);
      expect(view.messages[0]?.text).toContain(brief);
      expect(view.messages[0]?.text).toContain('<b>Meeting</b>');
      expect(view.messages[0]?.context).toBeUndefined();
      expect(view.tasks).toEqual([]);
      const change = { type: 'policy.change', revision: 0, expectedRevision, option: 'conservative' } as const;
      await a.command(change);
      await expect(b.command({ ...change, option: 'enable' })).rejects.toThrow('其他设备已修改');
      const taskId = await a.command({ type: 'task.create', conversationId: topic, goal: 'Check notes',
        projectId, environmentRevision: 1, expectedRevision });
      const snapshot = await b.refresh(topic);
      expect(snapshot.modelPolicy).toMatchObject({ preset: 'conservative', analytics: false, revision: 1 });
      expect(snapshot.tasks[0]).toMatchObject({ id: taskId, status: 'waiting', ownership: 'free' });
      const take = { type: 'task.takeover', taskId, expectedRevision, release: false,
        taskRevision: snapshot.tasks[0]!.taskRevision } as const;
      await a.command(take);
      const held = (await b.refresh(topic)).tasks[0]!;
      expect(held.ownership).toBe('other');
      const release = { ...take, release: true, taskRevision: held.taskRevision };
      await expect(b.command(release)).rejects.toThrow('其他设备已修改');
      await b.refresh(topic);
      sockets.current.close();
      await waitFor(() => client.connection.status === 'backoff', 'owner offline');
      await b.command({ ...subscribe, enabled: false, revision: 1 });
      await b.command({ ...change, option: 'enable', revision: 1 });
      await waitFor(() => client.connection.status === 'open' && !!client.machine('mbp')?.online, 'owner back');
      const resumed = await a.refresh(topic);
      expect(resumed.tasks[0]?.ownership).toBe('mine');
      expect(resumed.modelPolicy).toMatchObject({ analytics: true, revision: 2 });
      expect(resumed.briefing).toMatchObject({ enabled: false, revision: 2 });
      await a.command(release);
      expect((await b.refresh(topic)).tasks[0]).toMatchObject({ ownership: 'free', status: 'waiting' });
      expect(calls).toBe(0);
    } finally {
      a.close();
      b.close();
      other.stop();
    }
  }, 15000);

  test.each(process.platform === 'linux' ? ['text', 'export'] : ['text'])(
    'paired browsers sync paged topics, task links and messages, then disable across devices · %s', async mode => {
    const { SuperWorkspace } = await import('./super-agent.ts');
    const { SuperApi } = await import('@trine/agent/src/super-agent/api.ts');
    const { SuperStore } = await import('@trine/agent/src/super-agent/store.ts');
    await agent.stop();
    const packets: string[] = [];
    const planning = Promise.withResolvers<void>();
    const { fingerprint } = await import('@trine/agent/src/super-agent/environment.ts');
    const projectId = crypto.randomUUID();
    const root = realpathSync(home);
    const observation = (role: 'integration' | 'implementation' | 'samples') => ({
      projectId, role, allowedRoot: root, directory: root, engine: 'echo', version: 'v1',
      account: mode === 'export' ? 'synthetic-' + role : 'synthetic-user', configuration: 'private-config', policy: 'no-tools',
    });
    const env = { projectId, revision: 1, fingerprint: fingerprint(observation('integration'))!,
      preparation: { implementation: fingerprint(observation('implementation'))!, samples: fingerprint(observation('samples'))! } };
    const base = join(root, 'baseline');
    const output = join(root, 'candidate');
    const files = mode === 'export';
    if (files) {
      mkdirSync(base);
      mkdirSync(output);
      writeFileSync(join(base, 'original'), 'old');
    }
    let head: string | null = null;
    const witness = files ? {
      current: () => head,
      compareAndSwap: (prior: string | null, next: string) => {
        if (prior !== head) return false;
        head = next;
        return true;
      },
    } : undefined;
    const store = new SuperStore(home, Date.now, new Map([[env.fingerprint, {
      delivery: files ? () => ({ base, candidate: output, baseCommit: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
        reviewVersion: 'review-1', testsVersion: 'tests-1' }) : undefined,
      review: async candidate => candidate.goal === 'Shared' && (!files || candidate.delivery?.before[0]?.path === 'original'),
      tests: async candidate => candidate.output === 'private candidate' && (!files ||
        candidate.delivery?.after[0]?.base64 === Buffer.from('private patch').toString('base64')),
    }]]), new Map([[env.fingerprint, {
      maxCalls: 1, maxTotalCalls: 6, maxInput: 1000, timeoutMs: 60000, maxConcurrent: 2,
      models: [{ id: 'alpha', version: 'v1', tier: 'deep', limits: { input: 4000, overhead: 100, output: 500 },
        meter: { countInput: () => 10, maxInputTokens: 100, maxOutputTokens: 5, inputMicros: 1, outputMicros: 2 },
        run: async ({ body, reportOutputTokens }) => {
          await planning.promise;
          reportOutputTokens!(2);
          packets.push(body);
          if (JSON.parse(body).goal === 'Question') return { type: 'clarify', text: 'Which input?' };
          return { type: 'propose', goal: 'Shared', steps: ['implementation', 'samples', 'integration'], checks: ['review', 'tests'] };
        } }],
    }]]), undefined, witness);
    const { Database } = await import('bun:sqlite');
    const { freshActionStorage } = await import('@trine/agent/src/super-agent/action-storage.fixture.ts');
    const { actionReceiptMessage } = await import('@trine/agent/src/super-agent/synthetic-actions.ts');
    const { generateSignKeyPair, signDetached } = await import('@trine/core/crypto');
    using actionDB = new Database(':memory:');
    const signer = generateSignKeyPair();
    let api!: InstanceType<typeof SuperApi>, reads = 0;
    const goals: string[] = [];
    const candidate = Promise.withResolvers<string>();
    const executors = new Map<string, import('@trine/agent/src/super-agent/store.ts').IsolatedExecutor>([
      [env.fingerprint, {
        inspect: () => env,
        maxMicros: 8,
        run: async ({ goal, artifacts, budget, attemptId, signal }) => {
          budget!.reportMicros(5);
          if (artifacts?.implementation !== 'private patch' || artifacts.samples !== 'private samples') throw Error('Missing input');
          if (files) writeFileSync(join(output, 'private-result'), artifacts.implementation);
          goals.push(goal);
          if (files && !await api.actions!.request(attemptId, 'private candidate', signal)) throw Error('Not approved');
          return candidate.promise;
        },
      }],
    ]);
    for (const fingerprint of Object.values(env.preparation)) {
      executors.set(fingerprint, {
        ...executors.get(env.fingerprint)!,
        inspect: () => ({ ...env, fingerprint }),
        run: async ({ step, budget }) => {
          budget!.reportMicros(3);
          return step === 'samples' ? 'private samples' : 'private patch';
        },
      });
    }
    agent = await startEchoAgent({
      home, machineId: 'mbp', serverUrl: `http://127.0.0.1:${server.port}`,
      createSuperAgent: connection => api = new SuperApi(store, connection, () => [{
        label: 'Demo', ...env,
      }], executors, files ? {
        db: actionDB, storage: { ...freshActionStorage(), receiptKey: signer.publicKey },
        observe: () => ({ account: 'reader', target: 'preview', version: 'v1', impact: 'Read one flag', change: 'Export field' }),
        async read(_, challenge) {
          reads++;
          const result = '2'.repeat(64);
          return { result, signature: signDetached(actionReceiptMessage(challenge, result), signer.secretKey) };
        },
      } : undefined),
    });
    await waitFor(() => agent.app.node.online, 'agent online');
    await pair();
    await waitFor(() => !!client.machine('mbp')?.info?.superAgent, 'capability');
    const a = new SuperWorkspace(client, 'mbp');
    const initial = await a.refresh();
    expect(initial.enabled).toBe(false);
    await a.command({ type: 'configure', enabled: true, expectedRevision: initial.revision });
    expect(initial.projects).toEqual([]);
    const enabled = await a.refresh();
    expect(enabled.projects).toEqual([{ label: 'Demo', projectId, revision: 1, models: [{ id: 'alpha', tier: 'deep' }] }]);
    const first = await a.command({ type: 'conversation.create', title: 'Alpha' });
    const second = await a.command({ type: 'conversation.create', title: 'Beta' });
    const create = { type: 'task.create', conversationId: first, goal: 'Shared', projectId, environmentRevision: 1, expectedRevision: enabled.revision } as const;
    env.revision++;
    const expiresAt = Date.now() + 60000;
    const transfers: string[] = [];
    const { createHash: hash } = await import('node:crypto');
    for (const role of ['integration', 'implementation', 'samples'] as const) {
      const worker = executors.get(fingerprint(observation(role))!)!;
      store.admissions.admit(worker, () => ({ ...observation(role), revision: env.revision, expiresAt,
        identity: true, privateHistory: true, privateProcess: true, toolsDisabled: true, descendantsDisabled: true }),
        files && role !== 'integration' ? request => {
          transfers.push(request.role);
          const expected = role === 'samples' ? 'private samples' : 'private patch';
          return request.role === role && request.source === env.preparation[role] &&
            request.destination === env.fingerprint && request.environmentRevision === env.revision &&
            request.sha256 === hash('sha256').update(expected).digest('hex');
        } : undefined,
        files && role !== 'integration' ? request =>
          request.role === role && request.destination === env.preparation[role] &&
          request.source === env.fingerprint && request.environmentRevision === env.revision &&
          request.goalSha256 === hash('sha256').update(create.goal).digest('hex') : undefined);
    }
    await expect(a.command(create)).rejects.toThrow('操作未生效');
    const updated = await a.refresh(first);
    expect(updated.tasks).toEqual([]);
    const context = { projectId, environmentRevision: updated.projects[0]!.revision, expectedRevision: enabled.revision };
    await a.command({ type: 'message.append', conversationId: first, text: 'reference', context });
    expect(packets).toHaveLength(0);
    const taskId = await a.command({ ...create, environmentRevision: context.environmentRevision, model: 'alpha' });
    expect((await a.refresh(first)).tasks[0]?.controller?.usage).toMatchObject({
      pendingCalls: 1, pendingMicros: 20, last: { inputTokens: 10, settlement: null },
    });
    planning.resolve();
    await waitFor(() => goals.length === 1, 'planner settled and integration started');
    for (let i = 0; i < 101; i++) {
      store.apply('synthetic', { commandId: crypto.randomUUID(), expiresAt: Date.now() + 60000,
        action: { type: 'message.append', conversationId: first, text: String(i) } });
    }
    const recent = await a.refresh(first);
    expect(recent.messages).toHaveLength(60);
    expect(recent.tasks[0]?.status).toBe('running');
    const earlier = { before: recent.history!.before };
    const readEarlier = () => a.refresh(first, undefined, undefined, '', earlier);
    const view = await readEarlier();
    expect(packets).toHaveLength(1);
    expect(packets[0]).toContain('reference');
    expect(view.messages[0]?.context).toEqual({ projectId, environmentRevision: 2, sourceRevision: 1, withdrawn: false });
    expect([...view.messages.slice(1), ...recent.messages].map(m => m.text)).toEqual(Array.from({ length: 101 }, (_, i) => String(i)));
    expect(view.tasks[0]?.conversationIds).toEqual([first]);
    expect(view.tasks[0]?.status).toBe('running');
    const usage = { synthetic: true as const, initialLimitMicros: null, pendingCalls: 0, pendingMicros: 0,
      settledMicros: 14, unmeteredCalls: 0, last: { inputTokens: 10, reservedMicros: 20,
        settlement: { outputTokens: 2, micros: 14 } } };
    expect(view.tasks[0]?.controller?.usage).toEqual(usage);
    expect(view.tasks[0]?.controller?.totalUsage).toEqual({
      synthetic: true, initialLimitMicros: null, settledMicros: 20, pendingCalls: 1, pendingMicros: 8, unmeteredCalls: 0,
    });
    expect(view.tasks[0]?.steps).toEqual([
      { step: 'implementation', status: 'succeeded' }, { step: 'samples', status: 'succeeded' },
      { step: 'integration', status: 'running' },
    ]);
    expect(JSON.stringify(view)).not.toContain('private');
    expect(transfers).toEqual(files ? ['implementation', 'samples'] : []);
    expect(goals).toEqual(['Shared']);
    if (files) {
      expect(view.liveActions).toHaveLength(1);
      expect(view.liveActions![0]).toMatchObject({ taskId, action: 'staging.read', account: 'reader' });
      await a.decide(view.liveActions![0]!.ticket, true);
      await waitFor(() => reads === 1, 'approved one read');
    } else expect(view.liveActions).toBeUndefined();
    candidate.resolve('private candidate');
    const verified = await a.refresh(first);
    expect(verified.tasks[0]).toMatchObject({ status: 'verifying', evidence: { candidate: true, independent: false } });
    expect(JSON.stringify(verified)).not.toContain('private candidate');
    const otherSockets = new ControlledSockets();
    const other = await newClient({ kv: new MemoryKv(), docs: new MemoryDocStore(), sockets: otherSockets });
    try {
      await pair(other, otherSockets);
      await waitFor(() => !!other.machine('mbp')?.info?.superAgent?.enabled, 'other capability');
      const b = new SuperWorkspace(other, 'mbp');
      const beta = await b.refresh(second);
      expect(beta.topics.map(t => t.title)).toEqual(['Beta', 'Alpha']);
      expect(beta.messages).toEqual([]);
      await b.command({ type: 'task.link', taskId, conversationId: second });
      expect((await a.refresh(first)).tasks[0]?.conversationIds).toEqual([first, second].sort());
      const shared = await b.refresh(second);
      expect(shared.tasks[0]).toMatchObject({
        controller: { usage, pin: 'alpha', calls: 1, totalCalls: 4, last: { version: 'v1', tier: 'deep', model: 'alpha', budget: 1000 } },
        id: taskId, goal: 'Shared', status: 'verifying', evidence: { candidate: true, independent: false },
      });
      expect(JSON.stringify(shared)).not.toContain('private candidate');
      expect(goals).toEqual(['Shared']);
      const target = { taskId, expectedRevision: shared.revision, taskRevision: shared.tasks[0]!.taskRevision };
      await b.command({ type: 'task.request', ...target });
      const pending = (await a.refresh(first)).tasks[0]!;
      expect(pending.approval).toBeDefined();
      const decide = { type: 'task.decide', ...target, taskRevision: pending.taskRevision,
        ticket: pending.approval!.ticket } as const;
      await a.command({ ...decide, allow: true });
      await expect(b.command({ ...decide, allow: false })).rejects.toThrow('其他设备');
      const delivered = (await b.refresh(second)).tasks[0]!;
      expect(delivered).toMatchObject({ status: 'delivered', controller: { totalCalls: 6 }, evidence: { independent: true, review: true, tests: true } });
      expect(delivered.controller?.totalUsage).toMatchObject({ settledMicros: 25, pendingCalls: 0, unmeteredCalls: 2 });
      expect(JSON.stringify(delivered)).not.toContain('private candidate');
      if (files) {
        expect(head).toBeTruthy();
        expect(delivered).not.toHaveProperty('fileReport');
        const fromFirst = (await a.refresh(first, delivered, undefined, '', earlier)).tasks[0]!;
        const fromSecond = (await b.refresh(second, delivered)).tasks[0]!;
        expect(fromFirst.taskRevision).toBe(delivered.taskRevision);
        expect(fromSecond.taskRevision).toBe(delivered.taskRevision);
        const local = store.deliveryReport(taskId);
        const passed: NonNullable<typeof fromFirst.fileReport>['review'] = { verdict: 'passed', items: ['passed'] };
        expect(fromFirst.fileReport).toEqual(local ? {
          scope: 'file-check-v1', review: passed, tests: passed,
        } : null);
        expect(fromSecond.fileReport).toEqual(fromFirst.fileReport);
        expect(JSON.stringify(delivered)).not.toContain('private-result');
        expect(JSON.stringify(delivered)).not.toContain(Buffer.from('private patch').toString('base64'));
      }
      const source = { conversationId: first, source: view.messages[0]!.cursor, sourceRevision: 1, expectedRevision: shared.revision };
      await b.command({ type: 'message.correct', ...source, text: 'replacement' });
      const corrected = await readEarlier();
      expect(corrected.tasks[0]).not.toHaveProperty('fileReport');
      expect(corrected.messages[0]?.text).toBe('replacement');
      expect(corrected.tasks[0]).toMatchObject({ reason: 'reference_changed', evidence: { independent: false, candidate: false } });
      await expect(a.command({ type: 'message.withdraw', ...source })).rejects.toThrow('其他设备');
      await b.command({ type: 'message.withdraw', ...source, sourceRevision: 2 });
      expect((await readEarlier()).messages[0]?.context?.withdrawn).toBe(true);
      await b.command({ type: 'task.revise', ...target, taskRevision: corrected.tasks[0]!.taskRevision, goal: 'Updated' });
      const revised = (await readEarlier()).tasks[0]!;
      expect(revised).toMatchObject({ goal: 'Updated', status: 'waiting', evidence: { candidate: false, independent: false } });
      await a.command({ type: 'task.cancel', ...target, taskRevision: revised.taskRevision });
      expect((await b.refresh(second)).tasks[0]?.status).toBe('cancelled');
      const question = await b.command({ ...create, goal: 'Question', environmentRevision: env.revision });
      const asked = await a.refresh(first);
      expect(asked.messages.at(-1)).toMatchObject({ text: 'Which input?', reply: { type: 'clarify', taskId: question, invalid: false } });
      const questionTask = asked.tasks.find(t => t.id === question)!;
      expect(questionTask.controller?.maxConcurrent).toBe(2);
      expect(questionTask.controller?.deadline).toBeGreaterThan(Date.now());
      await b.command({ type: 'task.revise', ...target, taskId: question, taskRevision: questionTask.taskRevision, goal: 'New question' });
      const stale = await a.refresh(first);
      expect(stale.messages.at(-1)?.reply?.invalid).toBe(true);
      expect(JSON.stringify(stale)).not.toContain('Which input?');
      executors.clear();
      const blocked = await b.command({ ...create, conversationId: second, environmentRevision: env.revision });
      expect((await a.refresh(second)).tasks.find(t => t.id === blocked)).toMatchObject({
        status: 'waiting', reason: 'executor_unavailable', evidence: { candidate: false },
      });
      expect(goals).toEqual(['Shared']);
      const latest = await a.refresh(first);
      const older = await a.refresh(first, undefined, undefined, '', { before: latest.history!.before });
      expect([...older.messages, ...latest.messages]).toHaveLength(103);
      expect(packets).toHaveLength(2);
      env.revision = -1;
      expect((await b.refresh(second)).projects).toEqual([]);
      await b.command({ type: 'configure', enabled: false, expectedRevision: beta.revision });
      await waitFor(() => client.machine('mbp')?.info?.superAgent?.enabled === false, 'disabled');
      expect(await a.refresh()).toEqual({ enabled: false, revision: 2, projects: [], topics: [], messages: [], tasks: [] });
      expect(client.sessions('mbp')).toEqual({});
      a.close();
      await expect(a.refresh()).rejects.toThrow('无法使用');
    } finally {
      other.stop();
    }
  });
});
