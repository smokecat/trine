import { describe, expect, test } from 'bun:test';
import type { EventBody } from '../../bridge/types.ts';
import { CodexEngine } from './engine.ts';
import { FakeAppServer, rpcError } from './fake-app-server.ts';
import type { CodexGoal, CodexGoalEvent } from './goal.ts';
import { modeFromThreadResponse, threadModeParams, turnModeParams, type CodexModeId } from './modes.ts';

const threadId = 'synthetic-thread';
const cwd = '/synthetic';
const model = 'model-one';

function initial(status: CodexGoal['status']): CodexGoal {
  return { threadId, objective: 'make a fixture', status, tokenBudget: 120, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 123, updatedAt: 123 };
}

function makeSession(mode: CodexModeId = 'workspace', resume = false) {
  let goal: CodexGoal | null = null;
  let now = 1000;
  let idles = 0;
  const config = (params: unknown) => {
    const p = params as Record<string, unknown>;
    return {
      thread: { id: threadId }, model: p['model'] ?? model, cwd,
      reasoningEffort: (p['config'] as { model_reasoning_effort?: string })?.model_reasoning_effort ?? 'medium',
      ...p,
      sandbox: {
        type: p['sandbox'] === 'read-only' ? 'readOnly' : p['sandbox'] === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite',
        networkAccess: false,
      },
    };
  };
  const server = new FakeAppServer({
    'account/read': () => ({ account: { type: 'chatgpt' } }),
    'model/list': () => ({
      data: [
        { id: model, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'persistent' }] },
        { id: 'small', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      ],
    }),
    'thread/start': config,
    'thread/resume': config,
    'thread/goal/get': () => ({ goal }),
    'thread/goal/set': (p) => {
      const { objective, status, tokenBudget } = p as Partial<CodexGoal>;
      goal = { ...(goal ?? initial('active')), ...(objective && { objective }), ...(status && { status }), ...(tokenBudget === undefined ? {} : { tokenBudget }) };
      return { goal };
    },
    'thread/goal/clear': () => { goal = null; return { cleared: true }; },
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    'thread/turns/list': () => ({ data: [] }),
    'turn/start': () => ({ turn: { id: 'manual' } }),
    'turn/steer': (p) => ({ turnId: (p as { expectedTurnId: string }).expectedTurnId }),
    'turn/interrupt': () => ({}),
  });
  const engine = new CodexEngine({ spawn: server.spawn, now: () => now });
  const events: EventBody[] = [];
  const signals: CodexGoalEvent[] = [];
  const session = engine.createSession({
    sessionId: threadId, cwd, model, permissionMode: 'default', engineMode: mode, resume,
    emit: (body) => events.push(body), onIdle: () => { idles++; },
  });
  const notify = (method: string, params: Record<string, unknown>) => session.onNotification(method, { threadId, ...params });
  return {
    engine, session, server, events, signals, notify,
    observe: () => session.observeGoal((event) => signals.push(event)),
    idles: () => idles,
    time: (value: number) => { now = value; },
    saved: (value: CodexGoal | null) => { goal = value; },
    start: (id: string) => notify('turn/started', { turn: { id, status: 'inProgress' } }),
    end: (id: string, status = 'completed') => notify('turn/completed', { turn: { id, status } }),
    update: (value: CodexGoal) => { goal = value; notify('thread/goal/updated', { goal }); },
    calls: (method: string) => server.calls.filter((call) => call.method === method).map((c) => c.params),
  };
}

describe('Codex 主动开轮', () => {
  test('连续两轮不依赖 send；轮间保持 busy；重放和迟到的旧通知不覆盖新轮', async () => {
    const h = makeSession();
    try {
      h.start('a');
      expect(h.session.state).toBe('running');
      h.observe();
      h.update(initial('active'));
      h.end('a');
      expect(h.idles()).toBe(0);
      expect(h.session.state).toBe('running');
      h.start('b');
      h.start('b');
      h.start('a');
      h.end('a');
      expect(h.session.ownsTurn('b')).toBe(true);
      h.time(2000);
      h.notify('item/agentMessage/delta', { turnId: 'b', itemId: 'msg', delta: '進' });
      expect(h.session.lastActivityAt).toBe(2000);
      h.update({ ...initial('complete'), tokensUsed: 99 });
      expect(h.session.state).toBe('running');
      h.end('b');
      h.end('b');
      expect(h.session.state).toBe('idle');
      expect(h.events.filter((e) => e.type === 'run.done')).toHaveLength(2);
      expect(h.signals.filter((e) => e.type === 'started')).toEqual([{ type: 'started', turnId: 'b' }]);
      expect(h.idles()).toBe(1);
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('活动目标只向指定轮追加输入，轮间排队可撤回；暂停会中断并拒绝晚到的自主轮', async () => {
    const h = makeSession();
    try {
      h.update(initial('active'));
      h.start('a');
      h.session.send('m1', 'please use green');
      h.session.send('m1', 'please use green');
      await Bun.sleep(1);
      expect(h.calls('turn/steer')).toEqual([expect.objectContaining({ clientUserMessageId: 'm1', expectedTurnId: 'a' })]);
      h.end('a');
      h.session.send('m2', 'unused');
      expect(h.session.recall('m2')).toBe(true);
      h.session.send('m3', 'one more');
      h.start('b');
      await Bun.sleep(1);
      expect(h.calls('turn/steer').at(-1)).toMatchObject({ clientUserMessageId: 'm3', expectedTurnId: 'b' });
      expect(h.calls('turn/start')).toEqual([]);
      await h.session.pauseGoal('user');
      expect(h.calls('thread/goal/set').at(-1)).toMatchObject({ status: 'paused', origin: 'user' });
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'b' });
      h.end('b', 'interrupted');
      h.start('late');
      await Bun.sleep(1);
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'late' });
      h.end('late', 'interrupted');
      expect(h.session.state).toBe('stopped');
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });
});

describe('目标授权和账户能力', () => {
  test('能力来自实际服务进程和分页模型目录，旧协议未提供 Goal 仍能普通会话', async () => {
    const h = makeSession('workspace', true);
    try {
      h.server.routes['thread/goal/get'] = () => { throw rpcError(-32600, 'thread not found: synthetic'); };
      h.server.routes['model/list'] = (params) => (params as { cursor?: string }).cursor === 'second'
        ? { data: [{ id: 'long', supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }], nextCursor: 'second' }
        : { data: [{ id: 'short' }], nextCursor: 'second' };
      await h.engine.refresh();
      expect(h.engine.supportsGoals).toBe(true);
      expect(h.engine.effortsOf('long')?.efforts).toEqual(['persistent']);
      expect(h.calls('model/list')).toHaveLength(2);
      delete h.server.routes['thread/goal/get'];
      await h.engine.refresh();
      expect(h.engine.supportsGoals).toBe(false);
      h.session.send('x', 'ordinary');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });

  test('读、暂停和清除离线活动目标不加载 thread；普通输入不能隐式激活', async () => {
    const h = makeSession('workspace', true);
    try {
      h.saved(initial('active'));
      expect((await h.session.getGoal())?.status).toBe('active');
      expect(h.session.hasProcess).toBe(false);
      expect(h.session.state).toBe('idle');
      h.session.send('u', 'hello');
      await Bun.sleep(1);
      expect(h.events.some((e) => e.type === 'error.fatal' && e.message.includes('活动目标'))).toBe(true);
      await h.session.pauseGoal('automatic');
      expect(h.calls('thread/goal/set')).toEqual([{ threadId, origin: 'automatic', status: 'paused' }]);
      expect(await h.session.clearGoal('user')).toBe(true);
      expect(h.calls('thread/goal/clear')).toEqual([{ threadId, origin: 'user' }]);
      expect(h.calls('thread/resume')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('恢复活动目标只 resume 一次；竞争写入者拒绝时不写其他目标', async () => {
    const h = makeSession('workspace-auto-review', true);
    try {
      await h.engine.refresh();
      await h.session.setEffort('persistent');
      h.saved(initial('active'));
      const resume = h.server.routes['thread/resume']!;
      h.server.routes['thread/resume'] = () => { throw rpcError(-32600, 'already has an active writer'); };
      await expect(h.session.recoverGoal()).rejects.toThrow('active writer');
      expect(h.session.hasProcess).toBe(false);
      expect(h.calls('thread/goal/set')).toEqual([]);
      h.server.routes['thread/resume'] = resume;
      h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'restored', status: 'inProgress' }] });
      await h.session.recoverGoal();
      expect(h.session.ownsTurn('restored')).toBe(true);
      expect(h.calls('thread/resume').at(-1)).toMatchObject({
        cwd, model, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write',
        config: { model_reasoning_effort: 'persistent' },
      });
      await h.session.recoverGoal();
      expect(h.calls('thread/resume')).toHaveLength(2);
      expect(h.calls('thread/goal/set')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('非活动目标不自动恢复，对账不把已完成或额度受限误当作运行', async () => {
    const h = makeSession('workspace', true);
    try {
      h.observe();
      for (const status of ['paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] as const) {
        const value = { ...initial(status), tokensUsed: 140, timeUsedSeconds: 120 };
        h.saved(value);
        expect(await h.session.recoverGoal()).toEqual(value);
        expect(await h.session.reconcileGoal()).toEqual(value);
        expect(h.session.hasProcess).toBe(false);
        expect(h.session.state).toBe('idle');
      }
      expect(h.signals.filter((e) => e.type === 'goal')).toHaveLength(5);
      expect(h.calls('thread/resume')).toEqual([]);
      expect(h.calls('thread/goal/set')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('普通轮后切模式启用目标会重新载入并校验，有效设置不符不激活', async () => {
    const h = makeSession('full');
    try {
      h.session.send('first', 'ordinary');
      await Bun.sleep(1);
      h.end('manual');
      await h.session.setPermissionMode('default', 'workspace-unattended');
      h.server.routes['thread/resume'] = () => ({ cwd, model, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' });
      await expect(h.session.setGoal({ objective: 'go', status: 'active' }, 'user')).rejects.toThrow('不符');
      expect(h.calls('thread/unsubscribe')).toHaveLength(1);
      expect(h.calls('thread/resume')[0]).toMatchObject({ approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'workspace-write' });
      expect(h.calls('thread/goal/set')).toHaveLength(0);
      expect(h.calls('turn/start')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });

  test('新 thread 选 Persistent 可以只靠 set 开轮；换模型有明确回退，目录不支持则不开启', async () => {
    const h = makeSession();
    try {
      await h.engine.refresh();
      const args = { cwd, model, engineMode: 'workspace-auto-review', effort: 'persistent' };
      await expect(h.engine.startThread({ ...args, model: 'small' })).rejects.toThrow('Persistent');
      const opts = await h.engine.startThread(args);
      expect(h.calls('thread/start')).toEqual([expect.objectContaining({
        approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', config: { model_reasoning_effort: 'persistent' },
      })]);
      const session = h.engine.createSession({ ...args, sessionId: opts.threadId, permissionMode: 'default', emit: () => {} });
      await session.setGoal({ objective: 'go', status: 'active', tokenBudget: 777 }, 'user');
      expect(session.state).toBe('running');
      expect(h.calls('thread/goal/set')).toEqual([{ threadId, origin: 'user', objective: 'go', status: 'active', tokenBudget: 777 }]);
      expect(h.calls('thread/resume')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
      await session.pauseGoal('automatic');
      await session.setModel('small');
      expect(session.effort).toBe('low');
      await session.setEffort('persistent');
      expect(session.effort).toBe('low');
    } finally { h.engine.dispose(); }
  });

  test('暂停屏障阻止已入队未发送的激活', async () => {
    const h = makeSession('workspace', true);
    try {
      h.saved(initial('paused'));
      const activate = h.session.setGoal({ status: 'active' }, 'user');
      const pause = h.session.pauseGoal('user');
      await expect(activate).rejects.toThrow('停止');
      await pause;
      expect(h.calls('thread/goal/set')).toEqual([]);
      expect(h.calls('thread/resume')).toEqual([]);
      expect(h.session.state).toBe('stopped');
    } finally { h.engine.dispose(); }
  });

  test('畸形、错 thread 的目标被拒；迟到响应不能覆盖已收到的更新', async () => {
    const h = makeSession();
    try {
      h.server.routes['thread/goal/get'] = () => ({ goal: { ...initial('active'), threadId: 'elsewhere' } });
      await expect(h.session.getGoal()).rejects.toThrow('无效');
      h.server.routes['thread/goal/get'] = () => ({ goal: { ...initial('complete'), tokensUsed: -9 } });
      await expect(h.session.getGoal()).rejects.toThrow('无效');
      h.server.routes['thread/goal/get'] = () => {
        h.update(initial('budgetLimited'));
        return { goal: initial('active') };
      };
      expect((await h.session.getGoal())?.status).toBe('budgetLimited');
      expect(h.session.state).toBe('idle');
    } finally { h.engine.dispose(); }
  });

  test('漏掉 started/completed 时从分页恢复，历史事件不重播', async () => {
    const h = makeSession();
    try {
      h.observe();
      h.update(initial('active'));
      h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'lost', status: 'inProgress' }] });
      await h.session.reconcileGoal();
      expect(h.session.ownsTurn('lost')).toBe(true);
      h.saved(initial('complete'));
      h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'lost', status: 'completed' }] });
      await h.session.reconcileGoal();
      await h.session.reconcileGoal();
      h.start('lost');
      expect(h.session.state).toBe('idle');
      expect(h.signals.filter((signal) => signal.type === 'ended')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });
});

describe('审核与权限', () => {
  test('五种权限在新建、恢复、普通轮和回读保持一致', async () => {
    for (const mode of ['read-only', 'workspace', 'workspace-auto-review', 'workspace-unattended', 'full'] as const) {
      const h = makeSession(mode, true);
      try {
        const thread = threadModeParams(mode);
        const turn = turnModeParams(mode);
        expect(modeFromThreadResponse(turn)).toBe(mode);
        await h.engine.startThread({ cwd, model, engineMode: mode });
        h.session.send('u1', 'demo');
        await Bun.sleep(1);
        expect(h.calls('thread/start')[0]).toMatchObject(thread);
        expect(h.calls('thread/resume')[0]).toMatchObject(thread);
        expect(h.calls('turn/start')[0]).toMatchObject(turn);
      } finally { h.engine.dispose(); }
    }
    expect(modeFromThreadResponse({ ...turnModeParams('workspace-auto-review'), sandboxPolicy: { type: 'workspaceWrite', networkAccess: true } })).toBeUndefined();
  });

  test('无人值守的意外权限和输入请求均不授予权限、不编造回答；重放不重复告警', async () => {
    const h = makeSession('workspace-unattended');
    try {
      h.observe();
      h.update(initial('active'));
      h.start('turn');
      const replies: unknown[] = [];
      const ask = (id: number, method: string) => h.session.onServerRequest(id, method, { turnId: 'turn' }, (r) => replies.push(r));
      ask(1, 'item/commandExecution/requestApproval');
      ask(1, 'item/commandExecution/requestApproval');
      ask(2, 'item/permissions/requestApproval');
      ask(3, 'mcpServer/elicitation/request');
      ask(4, 'item/tool/requestUserInput');
      expect(replies).toEqual([
        { decision: 'decline' }, { decision: 'decline' }, { permissions: {}, scope: 'turn' },
        { action: 'decline', content: null, _meta: null }, { answers: {} },
      ]);
      expect(h.session.permissions.snapshot()).toEqual([]);
      expect(h.signals.filter((e) => e.type === 'blocked')).toHaveLength(4);
    } finally { h.engine.dispose(); }
  });

  test('自动审核结果只展示一遍，拒绝不升级权限', async () => {
    const h = makeSession('workspace-auto-review');
    try {
      h.observe();
      h.update(initial('active'));
      h.start('turn');
      const params = { reviewId: 'r1', action: { type: 'command' }, review: { status: 'denied', rationale: 'synthetic' } };
      h.notify('item/autoApprovalReview/started', params);
      h.notify('item/autoApprovalReview/completed', params);
      h.notify('item/autoApprovalReview/completed', params);
      expect(h.events.filter((e) => e.type === 'tool.start')).toHaveLength(1);
      expect(h.events.find((e) => e.type === 'tool.end')).toMatchObject({ resultSummary: '自动审核拒绝', status: 'warn' });
      expect(h.signals.filter((s) => s.type === 'blocked')).toHaveLength(1);
      expect(h.session.meta().engineMode).toBe('workspace-auto-review');
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });
});

describe('自动开轮与控制命令的边界', () => {
  test('进程退出时尚未转交的目标指令取消，不触发重启或普通轮', async () => {
    const h = makeSession();
    try {
      h.observe();
      await h.engine.refresh();
      h.update(initial('active'));
      h.session.send('queued', 'sensitive action');
      h.start('work');
      h.server.handlers!.onExit();
      await Bun.sleep(1);
      expect(h.session.queueLength).toBe(0);
      expect(h.calls('turn/steer')).toEqual([]);
      expect(h.calls('thread/resume')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
      expect(h.server.spawnCount).toBe(1);
      expect(h.events.some((e) => e.type === 'input.cancelled' && e.clientMsgId === 'queued')).toBe(true);
    } finally { h.engine.dispose(); }
  });

  test('目标已结束但模型还在报告，排队消息不能越过验收自行开轮', async () => {
    const h = makeSession();
    try {
      h.observe();
      h.update(initial('active'));
      h.start('work');
      h.session.send('in-flight', 'extra instruction');
      h.update(initial('complete'));
      h.session.send('late', 'while reporting');
      h.end('work');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toEqual([]);
      expect(h.session.queueLength).toBe(0);
      expect(h.events.filter((e) => e.type === 'input.cancelled' || e.type === 'input.rejected')).toHaveLength(2);
    } finally { h.engine.dispose(); }
  });

  test('暂停、提交和旧通知同时到达，恢复前不再接受追加指令', async () => {
    const h = makeSession();
    try {
      h.observe();
      h.update(initial('active'));
      h.start('work');
      const pausing = h.session.pauseGoal('user');
      h.session.send('late', 'while pausing');
      await pausing;
      h.session.send('later', 'interrupted');
      h.update(initial('paused'));
      h.end('work', 'interrupted');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toEqual([]);
      expect(h.calls('turn/steer')).toEqual([]);
      expect(h.session.queueLength).toBe(0);
      expect(h.session.state).toBe('stopped');
    } finally { h.engine.dispose(); }
  });
});

describe('丢失或异常的完成通知', () => {
  test('未知状态、缺失 id 的完成通知不结束当前轮；已结束目标不被旧事件复活', async () => {
    const h = makeSession();
    try {
      h.update(initial('active'));
      h.start('a');
      h.end('a', 'inProgress');
      h.notify('turn/completed', { turn: { status: 'completed' } });
      expect(h.session.ownsTurn('a')).toBe(true);
      expect(h.events.filter((e) => e.type === 'run.done')).toHaveLength(0);
      h.update(initial('complete'));
      h.end('a');
      h.notify('thread/goal/updated', { goal: initial('active') });
      await Bun.sleep(1);
      expect(h.session.state).toBe('idle');
      expect(h.events.filter((e) => e.type === 'run.done')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });

  test('子轮中断失败时保留 busy，丢失完成通知后可对账', async () => {
    const h = makeSession();
    try {
      h.update(initial('active'));
      h.session.onChildNotification('child', 'turn/started', { turn: { id: 'sub', status: 'inProgress' } });
      h.server.routes['turn/interrupt'] = () => { throw rpcError(-32600, 'synthetic failure'); };
      let status = 'inProgress';
      h.server.routes['thread/turns/list'] = (p) => ({
        data: (p as { threadId: string }).threadId === 'child' ? [{ id: 'sub', status }] : [],
      });
      await h.session.pauseGoal('user');
      expect(h.session.bgRunningCount).toBe(1);
      status = 'interrupted';
      await h.session.reconcileGoal();
      expect(h.session.bgRunningCount).toBe(0);
      h.session.onChildNotification('child', 'turn/started', { turn: { id: 'sub', status: 'inProgress' } });
      expect(h.session.bgRunningCount).toBe(0);
    } finally { h.engine.dispose(); }
  });
});

describe('本地停止围栏', () => {
  test('目标归属未确认时拒绝审批，停止已知父子轮和晚到轮，不读写原生目标', async () => {
    const h = makeSession();
    try {
      h.update(initial('active'));
      h.start('a');
      h.session.onChildNotification('child', 'turn/started', { turn: { id: 'sub', status: 'inProgress' } });
      const replies: unknown[] = [];
      const ask = (id: number) => h.session.onServerRequest(id, 'item/commandExecution/requestApproval', {
        turnId: 'a', command: 'printf fixture',
      }, (result) => replies.push(result));
      ask(11);
      expect(h.session.state).toBe('waiting_permission');
      await h.session.fenceGoal();
      expect(h.session.permissions.snapshot()).toHaveLength(0);
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'a' });
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId: 'child', turnId: 'sub' });
      ask(12);
      expect(replies).toEqual([{ decision: 'decline' }, { decision: 'decline' }]);
      h.end('a', 'interrupted');
      h.start('late');
      await Bun.sleep(1);
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'late' });
      expect(h.calls('thread/goal/get')).toEqual([]);
      expect(h.calls('thread/goal/set')).toEqual([]);
      expect(h.calls('thread/goal/clear')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('离线围栏不加载会话、不启动进程，阻止已入队的激活及直接输入', async () => {
    const h = makeSession('workspace', true);
    try {
      const activation = h.session.setGoal({ status: 'active' }, 'user');
      await h.session.fenceGoal();
      await expect(activation).rejects.toThrow('停止');
      h.session.send('late', 'do not start');
      await Bun.sleep(1);
      expect(h.session.state).toBe('stopped');
      expect(h.events.some((e) => e.type === 'input.rejected')).toBe(true);
      expect(h.server.calls).toEqual([]);
    } finally { h.engine.dispose(); }
  });
});

test('停止前再次比对原生目标归属，创建时间、内容或预算已变化就不暂停或清除', async () => {
  for (const resume of [false, true]) {
    for (const change of [{ createdAt: 456 }, { objective: 'different' }, { tokenBudget: 321 }]) {
      const h = makeSession('workspace', resume);
      try {
        const saved = initial('active');
        h.saved({ ...saved, ...change });
        await expect(h.session.pauseGoal('user', saved)).rejects.toThrow('目标已变化');
        await expect(h.session.clearGoal('automatic', saved)).rejects.toThrow('目标已变化');
        expect(h.calls('thread/goal/set')).toEqual([]);
        expect(h.calls('thread/goal/clear')).toEqual([]);
        expect(h.calls('thread/resume')).toEqual([]);
      } finally { h.engine.dispose(); }
    }
  }
});

test('离线自动操作只有锁内才可读取、写入；RPC 失败后释放，明确用户操作由原生自行争用', async () => {
  const h = makeSession('workspace', true);
  try {
    const expected = initial('active');
    h.saved(expected);
    const calls: string[] = [];
    h.engine.lockOfflineGoal = async () => { throw new Error('active writer'); };
    await expect(h.session.pauseGoal('automatic', expected)).rejects.toThrow('active writer');
    expect(h.calls('thread/goal/get')).toEqual([]);
    expect(h.calls('thread/goal/set')).toEqual([]);
    h.engine.lockOfflineGoal = async () => {
      calls.push('lock');
      return () => { calls.push('release'); };
    };
    const read = h.server.routes['thread/goal/get']!;
    h.server.routes['thread/goal/get'] = (params) => { calls.push('read'); return read(params); };
    const set = h.server.routes['thread/goal/set']!;
    h.server.routes['thread/goal/set'] = () => { calls.push('set'); throw rpcError(-32603, 'synthetic failure'); };
    await expect(h.session.pauseGoal('automatic', expected)).rejects.toThrow('synthetic failure');
    expect(calls).toEqual(['lock', 'read', 'set', 'release']);
    h.server.routes['thread/goal/set'] = set;
    await h.session.pauseGoal('user', expected);
    expect(calls).toEqual(['lock', 'read', 'set', 'release', 'read']);
    expect(h.calls('thread/goal/set').at(-1)).toMatchObject({ origin: 'user', status: 'paused' });
  } finally { h.engine.dispose(); }
});

test('用户点暂停后已进入停止围栏，另一设备同时回复旧审批不会放行', async () => {
  const h = makeSession();
  try {
    h.update(initial('active'));
    h.start('a');
    const replies: unknown[] = [];
    h.session.onServerRequest(1, 'item/commandExecution/requestApproval', {
      turnId: 'a', command: 'printf synthetic',
    }, (result) => replies.push(result));
    const requestId = h.session.permissions.snapshot()[0]!.requestId;
    const stop = h.session.pauseGoal('user');
    h.session.respondPermission({ requestId, verdict: 'allow' });
    await stop;
    expect(replies).toEqual([{ decision: 'decline' }]);
    expect(h.events.find((event) => event.type === 'permission.resolved')).toMatchObject({ verdict: 'deny' });
  } finally { h.engine.dispose(); }
});

test('CLI 显式关闭 goals 时仍可续接普通会话，其他读取错误不能跳过活动目标检查', async () => {
  for (const disabled of [true, false]) {
    const h = makeSession('workspace', true);
    try {
      h.server.routes['thread/goal/get'] = () => {
        throw rpcError(-32600, disabled ? 'goals feature is disabled' : 'failed to read goals');
      };
      await h.engine.refresh();
      expect(h.engine.supportsGoals).toBe(false);
      h.session.send('ordinary', 'ordinary input');
      await Bun.sleep(1);
      expect(h.calls('thread/resume')).toHaveLength(disabled ? 1 : 0);
      expect(h.calls('turn/start')).toHaveLength(disabled ? 1 : 0);
      if (!disabled) expect(h.events.some((e) => e.type === 'error.fatal')).toBe(true);
    } finally { h.engine.dispose(); }
  }
});

test('机器信息不会在模型目录尚未就绪时抢先公开 Goal 能力，刷新也原子切换', async () => {
  const h = makeSession();
  try {
    const seen: [boolean, boolean][] = [];
    const snapshot = () => seen.push([h.engine.supportsGoals, !!h.engine.effortsOf(model)?.efforts.includes('persistent')]);
    const list = h.server.routes['model/list']!;
    h.server.routes['model/list'] = (params) => {
      snapshot();
      return list(params);
    };
    await h.engine.refresh();
    snapshot();
    delete h.server.routes['thread/goal/get'];
    h.server.routes['model/list'] = () => { snapshot(); return { data: [] }; };
    await h.engine.refresh();
    snapshot();
    expect(seen).toEqual([[false, false], [true, true], [true, true], [false, false]]);
  } finally { h.engine.dispose(); }
});

test('漏掉整页自主轮次，不在未核对时结束父子轮；确认空闲后回收，不生成成功结果', async () => {
  const h = makeSession();
  try {
    h.observe();
    h.update(initial('active'));
    h.start('lost');
    h.session.onChildNotification('child', 'turn/started', { turn: { id: 'lost-child', status: 'inProgress' } });
    h.saved(initial('complete'));
    h.server.routes['thread/turns/list'] = () => ({
      data: Array.from({ length: 4 }, (_, i) => ({ id: 'recent-' + i, status: 'completed' })),
    });
    let status = 'active';
    h.server.routes['thread/read'] = (params) => ({
      thread: { id: (params as { threadId: string }).threadId, status: { type: status } },
    });
    await h.session.reconcileGoal();
    expect(h.session.ownsTurn('lost')).toBe(true);
    expect(h.session.bgRunningCount).toBe(1);
    status = 'idle';
    await h.session.reconcileGoal();
    expect(h.session.state).toBe('idle');
    expect(h.session.bgRunningCount).toBe(0);
    h.start('lost');
    h.session.onChildNotification('child', 'turn/started', { turn: { id: 'lost-child', status: 'inProgress' } });
    expect(h.session.state).toBe('idle');
    expect(h.session.bgRunningCount).toBe(0);
    expect(h.events.filter((e) => e.type === 'run.done')).toHaveLength(0);
    expect(h.signals.filter((e) => e.type === 'ended')).toHaveLength(0);
  } finally { h.engine.dispose(); }
});

test('旧状态读回前出现更新的开始通知，不能按迟到的 idle 结算', async () => {
  const h = makeSession();
  try {
    h.update(initial('active'));
    h.start('lost');
    h.saved(initial('complete'));
    h.server.routes['thread/turns/list'] = () => ({
      data: Array.from({ length: 4 }, (_, i) => ({ id: 'recent-' + i, status: 'completed' })),
    });
    h.server.routes['thread/read'] = () => {
      h.start('new');
      return { thread: { id: threadId, status: { type: 'idle' } } };
    };
    await h.session.reconcileGoal();
    expect(h.session.state).toBe('running');
    h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'new', status: 'inProgress' }] });
    await h.session.reconcileGoal();
    expect(h.session.ownsTurn('new')).toBe(true);
    expect(h.events.filter((e) => e.type === 'run.done')).toHaveLength(0);
  } finally { h.engine.dispose(); }
});

describe('目标已消失时恢复普通会话', () => {
  test('外部清除后需先等父子轮结束，再只读核对空目标并解除本地围栏', async () => {
    const h = makeSession();
    try {
      h.update(initial('active'));
      h.start('root');
      h.session.onChildNotification('child', 'turn/started', { turn: { id: 'sub', status: 'inProgress' } });
      h.saved(null);
      await h.session.fenceGoal();
      await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      h.end('root', 'interrupted');
      await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      h.session.onChildNotification('child', 'turn/completed', { turn: { id: 'sub', status: 'interrupted' } });
      expect(await h.session.getGoal()).toBeNull();
      h.session.send('rejected', 'still fenced');
      expect(h.events.some((e) => e.type === 'input.rejected')).toBe(true);
      await h.session.releaseEmptyGoal();
      expect(h.calls('thread/goal/get')).toHaveLength(2);
      h.session.send('ordinary', 'ordinary');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toHaveLength(1);
      expect(h.calls('thread/goal/set')).toEqual([]);
      expect(h.calls('thread/goal/clear')).toEqual([]);
    } finally { h.engine.dispose(); }
  });

  test('离线清除回包丢失，已有新目标时不得清除或释放，确认空目标后才恢复普通消息', async () => {
    const h = makeSession('workspace', true);
    try {
      h.saved(initial('active'));
      h.server.routes['thread/goal/clear'] = () => { h.saved(null); throw rpcError(-32603, 'synthetic reply lost'); };
      await expect(h.session.clearGoal('user', initial('active'))).rejects.toThrow('reply lost');
      expect(await h.session.getGoal()).toBeNull();
      h.saved({ ...initial('paused'), objective: 'replacement' });
      await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      h.session.send('rejected', 'still fenced');
      expect(h.events.some((e) => e.type === 'input.rejected')).toBe(true);
      h.saved(null);
      await h.session.releaseEmptyGoal();
      expect(h.calls('thread/goal/clear')).toHaveLength(1);
      expect(h.calls('thread/goal/set')).toEqual([]);
      expect(h.calls('thread/resume')).toEqual([]);
      h.session.send('ordinary', 'ordinary');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });

  test('待审批、核对时目标变化或又一次停止，均不能解除本地围栏', async () => {
    const h = makeSession();
    try {
      h.session.onServerRequest(3, 'item/commandExecution/requestApproval', { command: 'printf synthetic' }, () => {});
      expect(h.session.permissions.snapshot()).toHaveLength(1);
      await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      await h.session.fenceGoal();
      const read = h.server.routes['thread/goal/get']!;
      for (const status of ['active', 'paused'] as const) {
        h.server.routes['thread/goal/get'] = () => {
          h.server.routes['thread/goal/get'] = read;
          h.update(initial(status));
          return { goal: null };
        };
        await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      }
      h.server.routes['thread/goal/get'] = () => { void h.session.fenceGoal(); return { goal: null }; };
      await expect(h.session.releaseEmptyGoal()).rejects.toThrow();
      h.session.send('rejected', 'still fenced');
      expect(h.events.some((e) => e.type === 'input.rejected')).toBe(true);
      expect(h.calls('thread/goal/clear')).toEqual([]);
      expect(h.calls('turn/start')).toEqual([]);
    } finally { h.engine.dispose(); }
  });
});
