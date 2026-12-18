import { describe, expect, test } from 'bun:test';
import type { EventBody } from '../../bridge/types.ts';
import { agyEnv } from './acp.ts';
import { GeminiEngine, modelsFrom, sessionToMeta } from './engine.ts';
import { acpError, FakeAcp, fakeConfigOptions, fakeSessionResponse, type FakeAcpRoute } from './fake-acp.ts';
import { replayToHistory } from './history.ts';
import { optionsFrom } from './session.ts';
import { commandResult, toolFromAcp, toolFromCall } from './tools.ts';

const SID = '11111111-2222-3333-4444-555555555555';

describe('映射', () => {
  test('agy 的工具名 + 参数出卡；没有工具名按 kind', () => {
    expect(toolFromCall('read_file', { Path: '/p/a.ts' })).toMatchObject({ toolName: 'Read', filePath: '/p/a.ts', argSummary: '/p/a.ts' });
    expect(toolFromCall('edit_file', { Path: '/p/a.ts', Target: 'x', Replacement: 'y' })).toMatchObject({ toolName: 'Edit', filePath: '/p/a.ts' });
    expect(toolFromCall('run_command', { CommandLine: 'bun test', toolSummary: 'Run tests' })).toMatchObject({ toolName: 'Shell', argSummary: 'bun test' });
    expect(toolFromAcp({ name: 'run_command', rawInput: { CommandLine: 'ls -a' }, kind: 'execute', title: 'ls -a' }).toolName).toBe('Shell');
    expect(toolFromAcp({ kind: 'edit', title: 'Edit a.ts', locations: [{ path: '/p/a.ts' }] })).toMatchObject({ toolName: 'Edit', filePath: '/p/a.ts' });
    expect(toolFromCall('srv__do_it', { a: 1 }).toolName).toBe('mcp__srv__do_it');
    expect(
      toolFromCall(
        'ask_question',
        {
          questions: [
            { question: 'Pick a color', is_multi_select: false, options: ['(Recommended) Red', 'Blue'] },
            { question: 'Pick fruits', is_multi_select: true, options: ['Apple', 'Banana'] },
          ],
        },
        'Run ask_question',
      ),
    ).toEqual({
      toolName: 'AskUserQuestion',
      argSummary: 'Pick a color 等 2 个问题',
      argDetail: '1. Pick a color\n  - (Recommended) Red\n  - Blue\n2. Pick fruits（多选）\n  - Apple\n  - Banana',
    });
  });

  test('run_command 的输出：去掉起止时间，按退出码判成败', () => {
    const text = 'Created At: 2026-11-26T15:56:45+08:00\nCompleted At: 2026-11-26T15:56:45+08:00\nCommand exited with code 2.\n\nCommand output:\nboom\r\n';
    expect(commandResult(text)).toEqual({ summary: '退出码 2', output: 'boom', failed: true });
    expect(commandResult('plain text')).toBeUndefined();
  });

  test('审批选项：allow / deny；只留一个拒绝，没有拒绝就补一个', () => {
    expect(
      optionsFrom([
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always-npm', name: 'Always allow npm test', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        { optionId: 'x', name: 'X', kind: 'weird' },
      ]),
    ).toEqual({
      options: [
        { id: 'allow', label: '批准', kind: 'allow_once' },
        { id: 'always-npm', label: 'Always allow npm test', kind: 'allow_session' },
        { id: 'deny', label: '拒绝', kind: 'reject' },
      ],
      reject: 'deny',
    });
    expect(optionsFrom([]).options).toEqual([{ id: 'cancel', label: '拒绝', kind: 'reject' }]);
  });

  test('模型目录：型号来自 model 配置项，强度来自「型号-强度」组合', () => {
    const models = modelsFrom(fakeSessionResponse());
    expect(models.map((m) => m.id)).toEqual(['synthetic-pro', 'synthetic-flash', 'synthetic-fixed']);
    expect(models[0]).toMatchObject({ efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true });
    expect(models[1]).toMatchObject({ efforts: ['low', 'medium'], defaultEffort: 'medium' });
    expect(models[2]!.efforts).toBeUndefined();
  });

  test('session/list 的元素 → meta', () => {
    expect(sessionToMeta({ sessionId: SID, cwd: '/p', title: 'Fix bug', updatedAt: '2026-11-26T07:56:45Z' })).toMatchObject({
      sessionId: SID,
      cwd: '/p',
      title: 'Fix bug',
      engine: 'gemini',
      lastActivityAt: Date.parse('2026-11-26T07:56:45Z'),
    });
  });

  test('历史：重放的块合并成消息，工具调用一张卡，结果取最后状态', () => {
    const items = replayToHistory(
      SID,
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'run ' } },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'it' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          name: 'run_command',
          rawInput: { CommandLine: 'ls' },
          status: 'completed',
          kind: 'execute',
          content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\na.txt\n' } }],
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
      ],
      1000,
    );
    expect(items).toEqual([
      { kind: 'user', id: '11111111-u-0', text: 'run it', ts: 1000 },
      { kind: 'tool', id: 'c1', toolName: 'Shell', argSummary: 'ls', status: 'ok', resultSummary: '退出码 0', outputPreview: 'a.txt', ts: 1000 },
      { kind: 'assistant', id: '11111111-a-2', text: 'Done.', ts: 1000 },
    ]);
  });
});

interface Harness {
  main: FakeAcp;
  full: FakeAcp;
  reader: FakeAcp;
  engine: GeminiEngine;
  events: EventBody[];
}

function harness(routes: Record<string, FakeAcpRoute> = {}, readerRoutes: Record<string, FakeAcpRoute> = {}): Harness {
  const base: Record<string, FakeAcpRoute> = {
    'session/new': () => ({ sessionId: SID, ...fakeSessionResponse() }),
    'session/resume': () => fakeSessionResponse(),
    'session/set_mode': () => ({}),
    'session/set_config_option': (p) => {
      const { configId, value } = p as { configId: string; value: string };
      return { configOptions: fakeConfigOptions(configId === 'model' ? value : 'synthetic-pro', configId === 'thought_level' ? value : 'high') };
    },
    'session/close': () => ({}),
    ...routes,
  };
  const main = new FakeAcp({ ...base });
  const full = new FakeAcp({ ...base });
  const reader = new FakeAcp({ ...base, ...readerRoutes });
  const engine = new GeminiEngine({ spawn: { main: main.spawn, full: full.spawn, reader: reader.spawn }, clientVersion: 'test', catalogCwd: '/synthetic/home' });
  return { main, full, reader, engine, events: [] };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2_000) throw new Error(`等待「${label}」超时`);
    await Bun.sleep(5);
  }
}

function newSession(h: Harness, over: { resume?: boolean; engineMode?: string; model?: string; effort?: string } = {}) {
  return h.engine.createSession({
    sessionId: SID,
    cwd: '/synthetic/project',
    model: over.model ?? 'default',
    permissionMode: 'default',
    engine: 'gemini',
    ...(over.engineMode === undefined ? {} : { engineMode: over.engineMode }),
    ...(over.effort === undefined ? {} : { effort: over.effort }),
    resume: over.resume === true,
    emit: (body) => h.events.push(body),
  });
}

const methods = (fake: FakeAcp) => fake.calls.map((c) => c.method);

describe('GeminiEngine / GeminiSession（agy acp）', () => {
  test('新建：默认完全访问，建在带跳过审批开关的进程里；其他档建在主进程并切模式', async () => {
    const h = harness();
    const full = await h.engine.startThread({ cwd: '/synthetic/project', model: 'synthetic-flash' });
    expect(full).toEqual({ threadId: SID, model: 'synthetic-flash', engineMode: 'full', permissionMode: 'bypassPermissions' });
    // 完全访问进程里 ACP 模式就是 default，不用再设
    expect(methods(h.full)).toEqual(['initialize', 'session/new', 'session/set_config_option']);
    expect(h.main.calls).toEqual([]);

    const plan = await h.engine.startThread({ cwd: '/synthetic/project', model: 'default', engineMode: 'plan' });
    expect(plan.engineMode).toBe('plan');
    expect(methods(h.main)).toEqual(['initialize', 'session/new', 'session/set_mode']);
    expect(h.main.calls[2]!.params).toEqual({ sessionId: SID, modeId: 'plan' });
    expect(h.engine.summary().models?.length).toBe(3);
  });

  test('登录失败：新建报错，引擎标成不可用', async () => {
    const h = harness({ 'session/new': () => Promise.reject(acpError(-32000, 'Authentication required')) });
    await expect(h.engine.startThread({ cwd: '/p', model: 'default' })).rejects.toThrow('Authentication');
    expect(h.engine.summary()).toMatchObject({ available: false });
    expect(h.engine.summary().unavailableReason).toContain('未登录');
  });

  test('一轮：思考 → 文本 → 工具审批 → 工具结束 → 文本 → run.done；上下文用量', async () => {
    let approval: unknown;
    const h = harness({
      'session/prompt': async (params, ctx) => {
        const sid = (params as { sessionId: string }).sessionId;
        ctx.update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } });
        ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } });
        ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'run it.' } });
        ctx.update(sid, { sessionUpdate: 'usage_update', used: 1000, size: 4000 });
        const call = { toolCallId: 'tc1', name: 'run_command', rawInput: { CommandLine: 'bun test', toolSummary: 'Run tests' }, kind: 'execute', title: 'bun test' };
        ctx.update(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
        ctx.update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'pending' });
        approval = await ctx.request('session/request_permission', {
          sessionId: sid,
          toolCall: { sessionUpdate: 'tool_call', ...call, status: 'pending' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        ctx.update(sid, {
          sessionUpdate: 'tool_call_update',
          ...call,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\n3 pass\n' } }],
        });
        ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All good.' } });
        return { stopReason: 'end_turn' };
      },
    });
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'run the tests');
    await waitFor(() => h.events.some((e) => e.type === 'permission.request'), '审批');
    const request = h.events.find((e) => e.type === 'permission.request')!;
    expect(request).toMatchObject({ toolName: 'Shell', input: { command: 'bun test', description: 'Run tests' } });
    session.respondPermission({ requestId: (request as { requestId: string }).requestId, verdict: 'allow' });
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(approval).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(h.events.map((e) => e.type)).toEqual([
      'user.message',
      'run.state',
      'thinking.start',
      'assistant.delta',
      'assistant.delta',
      'assistant.done',
      'tool.start',
      'permission.request',
      'run.state',
      'permission.resolved',
      'run.state',
      'tool.end',
      'assistant.delta',
      'assistant.done',
      'run.done',
      'run.state',
    ]);
    expect(h.events.find((e) => e.type === 'tool.end')).toMatchObject({ status: 'ok', resultSummary: '退出码 0', outputPreview: '3 pass' });
    const dones = h.events.filter((e) => e.type === 'assistant.done') as { messageId: string; text: string }[];
    expect(dones.map((d) => d.text)).toEqual(['Let me run it.', 'All good.']);
    expect(session.meta().context).toMatchObject({ usedTokens: 1000, maxTokens: 4000, percent: 25 });
  });

  test('停止：挂着的审批回 cancelled，发 session/cancel，轮以 stopped 结束；排队的消息撤掉', async () => {
    let release: ((v: unknown) => void) | undefined;
    let approval: unknown;
    const h = harness({
      'session/prompt': async (params, ctx) => {
        const sid = (params as { sessionId: string }).sessionId;
        approval = ctx.request('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'tc1', name: 'run_command', rawInput: { CommandLine: 'rm -rf build' }, kind: 'execute' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      'session/cancel': () => release?.({ stopReason: 'cancelled' }),
    });
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'clean');
    await waitFor(() => h.events.some((e) => e.type === 'permission.request'), '审批');
    session.send('c2', 'queued');
    await session.stop();
    await waitFor(() => session.state === 'stopped', 'stopped');
    expect(await approval).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(h.main.notifications.map((n) => n.method)).toEqual(['session/cancel']);
    expect(h.events.some((e) => e.type === 'input.cancelled' && e.clientMsgId === 'c2')).toBe(true);
    expect(h.events.some((e) => e.type === 'run.done')).toBe(false);
  });

  test('续接：session/resume（不重放）后补设模式、模型、强度', async () => {
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    const session = newSession(h, { resume: true, engineMode: 'auto', model: 'synthetic-flash', effort: 'low' });
    session.send('c1', 'continue');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(methods(h.main)).toEqual(['initialize', 'session/resume', 'session/set_mode', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
    expect(h.main.calls[1]!.params).toEqual({ sessionId: SID, cwd: '/synthetic/project', mcpServers: [] });
    expect(h.main.calls.slice(2, 5).map((c) => c.params)).toEqual([
      { sessionId: SID, modeId: 'auto' },
      { sessionId: SID, configId: 'model', value: 'synthetic-flash' },
      { sessionId: SID, configId: 'thought_level', value: 'low' },
    ]);
    expect(session.meta()).toMatchObject({ engineMode: 'auto', model: 'synthetic-flash', effort: 'low' });
  });

  test('进出完全访问：下一轮前在旧进程 close，到新进程 resume', async () => {
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    const session = newSession(h, { engineMode: 'default' });
    await session.setPermissionMode('bypassPermissions', 'full');
    expect(methods(h.main)).toEqual(['initialize', 'session/close']);
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(methods(h.full)).toEqual(['initialize', 'session/resume', 'session/prompt']);
    expect(session.meta()).toMatchObject({ engineMode: 'full', permissionMode: 'bypassPermissions' });
    // 不认识的模式：拒绝，不按旧枚举猜
    await expect(session.setPermissionMode('bypassPermissions', 'yolo')).rejects.toThrow('不认识');
  });

  test('切模式失败：回到 agy 实际在用的模式；续接时切不上就不发这一轮', async () => {
    const h = harness({ 'session/set_mode': () => Promise.reject(acpError(-32603, 'invalid mode')) });
    const session = newSession(h, { engineMode: 'auto' });
    await session.setPermissionMode('plan', 'plan');
    expect(session.meta()).toMatchObject({ engineMode: 'auto' });
    expect(h.events.some((e) => e.type === 'error.transient')).toBe(true);

    const h2 = harness({ 'session/set_mode': () => Promise.reject(acpError(-32603, 'invalid mode')) });
    const resumed = newSession(h2, { resume: true, engineMode: 'plan' });
    resumed.send('c1', 'go');
    await waitFor(() => resumed.state === 'error', 'error');
    expect(methods(h2.main)).not.toContain('session/prompt');
    expect(resumed.meta()).toMatchObject({ engineMode: 'default' });
  });

  test('进程退出：这一轮失败，下一条消息重新 resume', async () => {
    let release: ((v: unknown) => void) | undefined;
    const h = harness({
      'session/prompt': () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'long');
    await waitFor(() => methods(h.main).includes('session/prompt'), 'prompt');
    h.main.handlers!.onExit();
    await waitFor(() => session.state === 'error', 'error');
    release?.({ stopReason: 'end_turn' });
    h.main.routes['session/prompt'] = () => ({ stopReason: 'end_turn' });
    session.send('c2', 'again');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(methods(h.main).filter((m) => m === 'session/resume').length).toBe(1);
  });

  const GONE = 'Failed to start a Antigravity process for the session: starting worker: fork/exec /synthetic/bin/agy.1.old: no such file or directory';

  test('agy 自更新后旧进程起不了 worker：换新进程并自动重发这一轮', async () => {
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    h.main.routes['session/resume'] = () => {
      if (h.main.spawnCount === 1) throw acpError(-32603, GONE);
      return fakeSessionResponse();
    };
    const session = newSession(h, { resume: true, engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(h.main.spawnCount).toBe(2);
    expect(h.main.killed).toBe(1);
    expect(h.events.some((e) => e.type === 'error.fatal')).toBe(false);
    expect(h.events.filter((e) => e.type === 'user.message').length).toBe(1);
    expect(methods(h.main)).toEqual(['initialize', 'session/resume', 'initialize', 'session/resume', 'session/prompt']);
  });

  test('已加载的会话 prompt 起不了 worker 也换进程重来；其他会话在跑时不换，等它们结束再换', async () => {
    let release: ((v: unknown) => void) | undefined;
    const OTHER = '99999999-2222-3333-4444-555555555555';
    const h = harness({
      'session/prompt': (p) => {
        const { sessionId } = p as { sessionId: string };
        if (sessionId === OTHER) return new Promise((resolve) => (release = resolve));
        if (h.main.spawnCount === 1) throw acpError(-32603, GONE);
        return { stopReason: 'end_turn' };
      },
    });
    const other = h.engine.createSession({
      sessionId: OTHER,
      cwd: '/synthetic/project',
      model: 'default',
      permissionMode: 'default',
      engine: 'gemini',
      engineMode: 'default',
      resume: true,
      emit: () => {},
    });
    other.send('o1', 'long');
    await waitFor(() => h.main.calls.some((c) => c.method === 'session/prompt'), 'other prompt');
    const session = newSession(h, { resume: true, engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => session.state === 'error', 'error');
    const fatal = h.events.find((e) => e.type === 'error.fatal') as { message: string } | undefined;
    expect(fatal?.message).toContain('agy 已在后台更新');
    expect(h.main.killed).toBe(0);
    // 另一个会话这一轮结束：没有请求在途，换掉旧进程
    release?.({ stopReason: 'end_turn' });
    await waitFor(() => h.main.killed === 1, 'retired');
    session.send('c2', 'again');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(h.main.spawnCount).toBe(2);
  });

  test('agy update 后有加载着的空闲会话也换进程，下一条消息在新进程续接', async () => {
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    const session = newSession(h, { resume: true, engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    await Bun.sleep(5);
    h.engine.noteUpdated('9.9.10');
    expect(h.main.killed).toBe(1);
    session.send('c2', 'again');
    await waitFor(() => h.events.filter((e) => e.type === 'run.done').length === 2, 'run.done 2');
    expect(h.main.spawnCount).toBe(2);
    expect(h.events.some((e) => e.type === 'error.fatal')).toBe(false);
  });

  test('可执行文件被替换：起 worker 前先换新进程，不等报错；续接中的会话持有补登', async () => {
    let stamp = 'v1';
    const main = new FakeAcp({
      'session/resume': () => fakeSessionResponse(),
      'session/prompt': () => ({ stopReason: 'end_turn' }),
      'session/close': () => ({}),
    });
    const events: EventBody[] = [];
    const engine = new GeminiEngine({
      spawn: { main: main.spawn, full: new FakeAcp().spawn, reader: new FakeAcp().spawn },
      clientVersion: 'test',
      binaryStamp: () => stamp,
    });
    const make = (sessionId: string) =>
      engine.createSession({
        sessionId,
        cwd: '/synthetic/project',
        model: 'default',
        permissionMode: 'default',
        engine: 'gemini',
        engineMode: 'default',
        resume: true,
        emit: (body) => events.push(body),
      });
    const first = make(SID);
    first.send('c1', 'one');
    await waitFor(() => events.filter((e) => e.type === 'run.done').length === 1, 'run.done 1');
    stamp = 'v2';
    const second = make('99999999-2222-3333-4444-555555555555');
    second.send('c2', 'two');
    await waitFor(() => events.filter((e) => e.type === 'run.done').length === 2, 'run.done 2');
    expect(main.spawnCount).toBe(2);
    expect(main.killed).toBe(1);
    expect(events.some((e) => e.type === 'error.fatal')).toBe(false);
    // 第一个会话随旧进程卸载，下一条消息在新进程续接
    first.send('c3', 'three');
    await waitFor(() => events.filter((e) => e.type === 'run.done').length === 3, 'run.done 3');
    expect(main.spawnCount).toBe(2);
    expect(methods(main).filter((m) => m === 'session/resume').length).toBe(3);
    engine.dispose();
    // trine 拉起的 agy 一律关掉自更新
    expect(agyEnv({ X: '1' })).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', X: '1' });
  });

  test('列表、历史走 reader 进程：load 收集重放再 close，不碰主进程', async () => {
    const h = harness(
      {},
      {
        'session/list': () => ({ sessions: [{ sessionId: SID, cwd: '/synthetic/project', title: 'Fix bug', updatedAt: '2026-11-26T07:56:45Z' }] }),
        'session/load': (params, ctx) => {
          const sid = (params as { sessionId: string }).sessionId;
          ctx.update(sid, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } });
          ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi there' } });
          return fakeSessionResponse();
        },
      },
    );
    expect((await h.engine.listSessions()).map((m) => m.title)).toEqual(['Fix bug']);
    expect(await h.engine.owns(SID)).toBe(true);
    const items = await h.engine.history(SID);
    expect(items.map((i) => (i.kind === 'tool' ? i.toolName : i.text))).toEqual(['hello', 'hi there']);
    expect(h.reader.calls.find((c) => c.method === 'session/load')!.params).toEqual({ sessionId: SID, cwd: '/synthetic/project', mcpServers: [] });
    expect(methods(h.reader)).toContain('session/close');
    expect(h.main.calls).toEqual([]);
    await expect(h.engine.rename(SID, 'x')).rejects.toThrow('不支持');
  });

  test('续接期间收紧了权限：续接完再核对，换回主进程跑这一轮（评审 高1）', async () => {
    let releaseResume: (() => void) | undefined;
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    h.full.routes['session/resume'] = () =>
      new Promise((resolve) => {
        releaseResume = () => resolve(fakeSessionResponse());
      });
    const session = newSession(h, { resume: true, engineMode: 'full' });
    session.send('c1', 'go');
    await waitFor(() => releaseResume !== undefined, 'full resume 发出');
    await session.setPermissionMode('default', 'default');
    releaseResume!();
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(methods(h.full)).not.toContain('session/prompt');
    expect(methods(h.full)).toContain('session/close');
    expect(methods(h.main)).toContain('session/prompt');
  });

  test('续接期间关闭：那边刚开的 worker 也关掉，不留持有（评审 中3）', async () => {
    let releaseResume: (() => void) | undefined;
    const h = harness();
    h.main.routes['session/resume'] = () =>
      new Promise((resolve) => {
        releaseResume = () => resolve(fakeSessionResponse());
      });
    const session = newSession(h, { resume: true, engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => releaseResume !== undefined, 'resume 发出');
    await session.close();
    releaseResume!();
    await waitFor(() => methods(h.main).includes('session/close'), 'close');
    expect(session.hasProcess).toBe(false);
    expect(methods(h.main)).not.toContain('session/prompt');
  });

  test('Shell 审批卡给完整命令，不是截断的摘要（评审 高2）', async () => {
    const long = `echo ${'x'.repeat(150)} && rm -rf /tmp/synthetic-target`;
    const h = harness({
      'session/prompt': async (params, ctx) => {
        await ctx.request('session/request_permission', {
          sessionId: (params as { sessionId: string }).sessionId,
          toolCall: { toolCallId: 't', name: 'run_command', rawInput: { CommandLine: long }, kind: 'execute', title: long.slice(0, 40) },
          options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        });
        return { stopReason: 'end_turn' };
      },
    });
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'permission.request'), '审批');
    expect((h.events.find((e) => e.type === 'permission.request') as { input: { command: string } }).input.command).toBe(long);
  });

  test('跨进程续接后，新 worker 报的模型 / 强度与所选不同就补设（评审 中5）', async () => {
    const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    const session = newSession(h, { engineMode: 'default', model: 'synthetic-flash', effort: 'low' });
    await session.setPermissionMode('bypassPermissions', 'full');
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    const sets = h.full.calls.filter((c) => c.method === 'session/set_config_option').map((c) => c.params);
    expect(sets).toEqual([
      { sessionId: SID, configId: 'model', value: 'synthetic-flash' },
      { sessionId: SID, configId: 'thought_level', value: 'low' },
    ]);
  });

  test('活跃会话还不在列表里：主动列一次，用会话的目录读历史（评审 中6）', async () => {
    const h = harness({}, { 'session/list': () => ({ sessions: [] }), 'session/load': () => fakeSessionResponse() });
    newSession(h, { engineMode: 'default' });
    expect(await h.engine.history(SID)).toEqual([]);
    expect(methods(h.reader)).toContain('session/list');
    expect(h.reader.calls.find((c) => c.method === 'session/load')!.params).toEqual({ sessionId: SID, cwd: '/synthetic/project', mcpServers: [] });
  });

  test('标题：session_info_update 推给 manager', async () => {
    const titles: string[] = [];
    const h = harness({
      'session/prompt': (params, ctx) => {
        ctx.update((params as { sessionId: string }).sessionId, { sessionUpdate: 'session_info_update', title: 'Run Tests' });
        return { stopReason: 'end_turn' };
      },
    });
    h.engine.onTitle((_sid, title) => titles.push(title));
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'go');
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(titles).toEqual(['Run Tests']);
  });

  test('原生主控的内部会话：列表源头跳过、不占分页名额，取模型目录时不续接它', async () => {
    // 前 25 页全是内部会话（超过原来的 20 页上限），其中还有最久没动过的；普通会话在最后一页
    const pages = 25;
    let lists = 0;
    const reader = new FakeAcp({
      'session/list': (p) => {
        lists += 1;
        const cursor = (p as { cursor?: string }).cursor;
        const page = cursor === undefined ? 0 : Number(cursor);
        if (page < pages) {
          return {
            sessions: [{ sessionId: `internal-${page}`, cwd: '/p', updatedAt: '2020-01-01T00:00:00Z' }],
            nextCursor: String(page + 1),
          };
        }
        return {
          sessions: [
            { sessionId: 'internal-tail', cwd: '/p', updatedAt: '2019-01-01T00:00:00Z' },
            { sessionId: 'ordinary', cwd: '/p', title: 'Fix bug', updatedAt: '2026-11-26T07:56:45Z' },
          ],
        };
      },
      'session/resume': () => fakeSessionResponse(),
      'session/close': () => ({}),
    });
    const engine = new GeminiEngine({
      spawn: { main: new FakeAcp().spawn, full: new FakeAcp().spawn, reader: reader.spawn },
      isInternalSession: (id) => id.startsWith('internal-'),
    });
    expect((await engine.listSessions()).map((m) => m.sessionId)).toEqual(['ordinary']);
    expect(lists).toBe(pages + 1);
    expect(engine.metaOf('internal-tail')).toBeUndefined();
    expect(await engine.owns('internal-tail')).toBe(false);
    await engine.refresh();
    const resumed = reader.calls.filter((c) => c.method === 'session/resume').map((c) => (c.params as { sessionId: string }).sessionId);
    expect(resumed).toEqual(['ordinary']);
    engine.dispose();
  });

  test('配额刷新：进 summary.rateLimits，非 force 按间隔节流，force 立刻重探；更新后记新版本并回收空闲进程', async () => {
    let clock = 1_000_000;
    let probes = 0;
    let changes = 0;
    const reader = new FakeAcp({
      'session/list': () => ({ sessions: [{ sessionId: 'old', cwd: '/p', updatedAt: '2026-01-01T00:00:00Z' }] }),
      'session/resume': () => fakeSessionResponse(),
      'session/close': () => ({}),
    });
    const main = new FakeAcp({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
    const full = new FakeAcp();
    const engine = new GeminiEngine({
      spawn: { main: main.spawn, full: full.spawn, reader: reader.spawn },
      now: () => clock,
      onChange: () => (changes += 1),
      quotaMinIntervalMs: 60_000,
      probeQuota: async () => {
        probes += 1;
        return [{ id: 'gemini-5h', durationMins: 300, percent: probes * 10 }];
      },
    });
    await engine.refreshQuota();
    expect(probes).toBe(1);
    expect(engine.summary().rateLimits).toEqual({ windows: [{ id: 'gemini-5h', durationMins: 300, percent: 10 }], updatedAt: 1_000_000 });
    // 间隔内非 force 跳过
    clock += 10_000;
    await engine.refreshQuota();
    expect(probes).toBe(1);
    // force 绕过节流
    await engine.refreshQuota({ force: true });
    expect(probes).toBe(2);
    expect(engine.summary().rateLimits?.windows[0]?.percent).toBe(20);
    // 更新后记新版本
    engine.noteUpdated('1.6.0');
    expect(engine.summary().version).toBe('1.6.0');
    expect(changes).toBeGreaterThanOrEqual(3);
    engine.dispose();
  });

  test('initialize：main 与 full 声明 form elicitation，reader 不声明', async () => {
    const h = harness(
      { 'session/prompt': () => ({ stopReason: 'end_turn' }) },
      { 'session/list': () => ({ sessions: [] }) },
    );
    await h.engine.startThread({ cwd: '/p', model: 'default' });
    await h.engine.startThread({ cwd: '/p', model: 'default', engineMode: 'default' });
    await h.engine.listSessions();

    const caps = (fake: FakeAcp) =>
      (fake.calls.find((c) => c.method === 'initialize')!.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities;
    expect(caps(h.main)).toMatchObject({ elicitation: { form: {} } });
    expect(caps(h.full)).toMatchObject({ elicitation: { form: {} } });
    expect(caps(h.reader)).not.toHaveProperty('elicitation');
  });

  test('ask_question 经 elicitation/create 走 AskUserQuestion 提问卡：waitingFor=question，提交答案编码回 ACP 并带 updatedInput', async () => {
    let elicitationResult: unknown;
    const elicitationParams = {
      sessionId: SID,
      toolCallId: 'tc-ask',
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Pick a color',
            oneOf: [
              { const: '1', title: '(Recommended) Red' },
              { const: '2', title: 'Blue' },
            ],
          },
          q1_other: { type: 'string', title: 'Other' },
          q2: {
            type: 'array',
            title: 'Pick fruits',
            items: {
              anyOf: [
                { const: '1', title: 'Apple' },
                { const: '2', title: 'Banana' },
              ],
            },
          },
          q2_other: { type: 'string', title: 'Other' },
        },
      },
    };
    const h = harness({
      'session/prompt': async (params, ctx) => {
        const sid = (params as { sessionId: string }).sessionId;
        const call = {
          toolCallId: 'tc-ask',
          name: 'ask_question',
          rawInput: {
            questions: [
              { question: 'Pick a color', is_multi_select: false, options: ['(Recommended) Red', 'Blue'] },
              { question: 'Pick fruits', is_multi_select: true, options: ['Apple', 'Banana'] },
            ],
          },
          kind: 'other',
          title: 'Run ask_question',
        };
        ctx.update(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
        ctx.update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'pending' });
        elicitationResult = await ctx.request('elicitation/create', elicitationParams);
        ctx.update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'completed' });
        ctx.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Noted.' } });
        return { stopReason: 'end_turn' };
      },
    });
    // 完全访问模式下也同样触发交互提问
    const session = newSession(h, { engineMode: 'full' });
    session.send('c1', 'ask me');
    await waitFor(() => h.events.some((e) => e.type === 'permission.request'), '提问');

    const req = h.events.find((e) => e.type === 'permission.request') as {
      requestId: string;
      toolName: string;
      input: { questions: unknown[] };
      options?: unknown;
    };
    expect(req.toolName).toBe('AskUserQuestion');
    expect(req.options).toBeUndefined();
    expect(session.meta().waitingFor).toBe('question');
    expect(session.permissions.snapshot()).toEqual([
      expect.objectContaining({ requestId: req.requestId, toolName: 'AskUserQuestion' }),
    ]);
    expect(session.permissions.snapshot()[0]).not.toHaveProperty('options');

    const updatedInput = {
      ...req.input,
      answers: {
        'Pick a color': 'Custom purple',
        'Pick fruits': 'Apple, Mango',
      },
    };
    expect(session.respondPermission({ requestId: req.requestId, verdict: 'allow', updatedInput, resolvedBy: 'web-1' })).toBe(true);
    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');

    expect(elicitationResult).toEqual({
      action: 'accept',
      content: { q1_other: 'Custom purple', q2: ['1'], q2_other: 'Mango' },
    });
    expect(h.events.find((e) => e.type === 'permission.resolved')).toMatchObject({
      requestId: req.requestId,
      verdict: 'allow',
      updatedInput,
      resolvedBy: 'web-1',
    });
    expect(h.events.find((e) => e.type === 'tool.start')).toMatchObject({
      toolName: 'AskUserQuestion',
      argSummary: 'Pick a color 等 2 个问题',
    });
  });

  test('ask_question：跳过回 decline，非法回答降级跳过，停止发 session/cancel 并回 cancel，非提问 elicitation 回 -32601', async () => {
    let declined: unknown;
    let badAnswer: unknown;
    let unsupported: unknown;
    const oneQ = {
      sessionId: SID,
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Choice', oneOf: [{ const: '1', title: 'A' }] },
          q1_other: { type: 'string', title: 'Other' },
        },
      },
    };
    const h = harness({
      'session/prompt': async (_params, ctx) => {
        declined = await ctx.request('elicitation/create', oneQ);
        badAnswer = await ctx.request('elicitation/create', oneQ);
        unsupported = await ctx.request('elicitation/create', { sessionId: SID, mode: 'url', url: 'https://example.com' });
        return { stopReason: 'end_turn' };
      },
    });
    const session = newSession(h, { engineMode: 'default' });
    session.send('c1', 'go');

    // 第 1 个：用户点跳过
    await waitFor(() => h.events.filter((e) => e.type === 'permission.request').length === 1, '提问 1');
    const req1 = h.events.filter((e) => e.type === 'permission.request')[0] as { requestId: string };
    session.respondPermission({ requestId: req1.requestId, verdict: 'deny' });

    // 第 2 个：旧客户端发来不带 answers 的 allow → 降级 decline + error.transient
    await waitFor(() => h.events.filter((e) => e.type === 'permission.request').length === 2, '提问 2');
    const req2 = h.events.filter((e) => e.type === 'permission.request')[1] as { requestId: string };
    session.respondPermission({ requestId: req2.requestId, verdict: 'allow' });

    await waitFor(() => h.events.some((e) => e.type === 'run.done'), 'run.done');
    expect(declined).toEqual({ action: 'decline' });
    expect(badAnswer).toEqual({ action: 'decline' });
    expect(unsupported).toEqual({ error: { code: -32601, message: 'not supported by this client' } });
    expect(h.events.some((e) => e.type === 'error.transient')).toBe(true);

    // 停止：挂起的提问回 action: cancel，并发 session/cancel
    let release: ((v: unknown) => void) | undefined;
    let cancelled: Promise<unknown> | undefined;
    const h2 = harness({
      'session/prompt': (_params, ctx) => {
        cancelled = ctx.request('elicitation/create', oneQ);
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      'session/cancel': () => release?.({ stopReason: 'cancelled' }),
    });
    const session2 = newSession(h2, { engineMode: 'default' });
    session2.send('c2', 'stop me');
    await waitFor(() => h2.events.some((e) => e.type === 'permission.request'), '挂起提问');
    await session2.stop();
    await waitFor(() => session2.state === 'stopped', 'stopped');
    expect(await cancelled).toEqual({ action: 'cancel' });
    expect(h2.main.notifications.map((n) => n.method)).toEqual(['session/cancel']);
  });
});

test('Gemini labels CLI echo only when dequeued and forwards the prepared text to ACP', async () => {
  const h = harness({ 'session/prompt': () => ({ stopReason: 'end_turn' }) });
  const session = newSession(h, { resume: true, engineMode: 'default' });
  session.send('first', 'normal');
  const cliId = crypto.randomUUID();
  const text = '/compact\n  保留缩进';
  session.send(cliId, text, { content: text, cliId, attachments: [] });
  expect(h.events.filter(e => e.type === 'user.message')).toHaveLength(1);
  await waitFor(() => h.events.filter(e => e.type === 'run.done').length === 2, 'two turns');
  expect(h.events.filter(e => e.type === 'user.message').at(-1)).toMatchObject({ origin: 'cli', text });
  expect(h.main.calls.filter(c => c.method === 'session/prompt').at(-1)?.params).toMatchObject({ prompt: [{ type: 'text', text }] });
});
