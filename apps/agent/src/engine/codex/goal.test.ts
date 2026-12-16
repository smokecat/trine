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

function makeSession(mode: CodexModeId = 'workspace', resume = false, effort?: string) {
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
    sessionId: threadId, cwd, model, permissionMode: 'default', engineMode: mode, resume, ...(effort && { effort }),
    emit: (body) => events.push(body), onIdle: () => { idles++; },
  });
  const notify = (method: string, params: Record<string, unknown>) => session.onNotification(method, { threadId, ...params });
  return {
    engine, session, server, events, signals, notify,
    hold(method: string) {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const route = server.routes[method];
      server.routes[method] = async args => {
        reached.resolve();
        await gate.promise;
        return route?.(args);
      };
      return { reached: reached.promise, release: gate.resolve };
    },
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

describe('Persistent 冷启动', () => {
  test('并发首选、续跑和新建都共用目录，不等可选额度查询', async () => {
    const h = makeSession('read-only', true, 'persistent');
    const limits = h.hold('account/rateLimits/read');
    try {
      const refresh = h.engine.refresh();
      const choice = h.session.setEffort('persistent');
      const created = h.engine.startThread({ model, cwd, engineMode: 'read-only', effort: 'persistent' });
      h.session.send('m1', 'continue');
      h.session.send('m1', 'continue');
      await limits.reached;
      await Bun.sleep(1);
      expect(h.calls('model/list')).toHaveLength(1);
      expect(h.calls('thread/start')).toHaveLength(1);
      expect(h.calls('thread/resume')).toHaveLength(1);
      expect(h.calls('turn/start')).toHaveLength(1);
      limits.release();
      await Promise.all([refresh, choice, created]);
    } finally { limits.release(); h.engine.dispose(); }
  });

  test('目录查不到与模型不支持分别提示，不静默改强度或载入线程', async () => {
    for (const empty of [true, false]) {
      const h = makeSession('read-only', true, 'persistent');
      try {
        h.server.routes['model/list'] = () => empty ? { data: [] } : { data: [{ id: model }] };
        h.session.send('x', 'continue');
        await h.engine.refresh();
        await Bun.sleep(1);
        const why = empty ? '无法读取' : '不支持';
        expect(h.events.some(e => e.type === 'error.fatal' && e.message.includes(why))).toBe(true);
        expect(h.session.effort).toBe('persistent');
        expect(h.calls('thread/resume')).toHaveLength(0);
        expect(h.calls('turn/start')).toHaveLength(0);
      } finally { h.engine.dispose(); }
    }
  });

  test('停止立即生效，目录迟到或失败都不吞下一条普通消息', async () => {
    for (const empty of [true, false]) {
      const h = makeSession('read-only', true, 'persistent');
      if (empty) h.server.routes['model/list'] = () => ({ data: [] });
      const gate = h.hold('model/list');
      try {
        h.session.send('cancel', 'do not run');
        await gate.reached;
        await h.session.stop();
        expect(h.session.state).toBe('stopped');
        await h.session.setEffort('medium');
        h.session.send('next', 'next ordinary input');
        gate.release();
        await Bun.sleep(1);
        expect(h.events.some(e => e.type === 'error.fatal')).toBe(false);
        expect(h.calls('thread/resume')).toHaveLength(1);
        expect(h.calls('turn/start')).toEqual([expect.objectContaining({ clientUserMessageId: 'next' })]);
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('等待期间换模型、权限或目录不得把新设置套在已提交的消息上', async () => {
    for (const change of ['model', 'permission', 'cwd', 'effort']) {
      const h = makeSession('read-only', true, 'persistent');
      const gate = h.hold('model/list');
      try {
        const cliId = crypto.randomUUID();
        h.session.send(cliId, 'test', { content: 'test', cliId, attachments: [] });
        await gate.reached;
        const switched = change === 'model' ? h.session.setModel('small') : undefined;
        if (change === 'permission') await h.session.setPermissionMode('bypassPermissions', 'full');
        if (change === 'cwd') h.session.setCwd('/other');
        if (change === 'effort') await h.session.setEffort('medium');
        gate.release();
        await switched;
        if (switched) expect(h.session.meta()).toMatchObject({ model: 'small', effort: 'low' });
        await Bun.sleep(1);
        expect(h.calls('thread/resume')).toHaveLength(0);
        expect(h.calls('turn/start')).toHaveLength(0);
        expect(h.events.some(e => e.type === 'error.fatal' && e.message.includes('重新发送'))).toBe(true);
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('排队的只读脚本消息不继承后来切换的完全访问，下一条新消息正常运行', async () => {
    const h = makeSession('read-only');
    try {
      h.session.send('before', 'start');
      await Bun.sleep(1);
      const cliId = crypto.randomUUID();
      h.session.send(cliId, 'test', { content: 'test', cliId, attachments: [] });
      await h.session.setPermissionMode('bypassPermissions', 'full');
      h.session.send('after', 'new input');
      h.end('manual');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toEqual([
        expect.objectContaining({ clientUserMessageId: 'before', sandboxPolicy: { type: 'readOnly', networkAccess: false } }),
        expect.objectContaining({ clientUserMessageId: 'after', sandboxPolicy: { type: 'dangerFullAccess' } }),
      ]);
      expect(h.events.some(e => e.type === 'input.cancelled' && e.clientMsgId === cliId)).toBe(true);
      expect(h.events.some(e => e.type === 'user.message' && e.clientMsgId === cliId)).toBe(false);
    } finally { h.engine.dispose(); }
  });

  test('resume 期间切模型不能被旧响应覆盖，也不能对回读出不支持的模型发 Persistent', async () => {
    for (const switched of [true, false]) {
      const h = makeSession('read-only', true, 'persistent');
      if (!switched) h.server.routes['thread/resume'] = () => ({ model: 'small' });
      const gate = h.hold('thread/resume');
      try {
        h.session.send('m', 'continue');
        await gate.reached;
        if (switched) await h.session.setModel('small');
        gate.release();
        await Bun.sleep(1);
        if (switched) expect(h.session.meta()).toMatchObject({ model: 'small', effort: 'low' });
        expect(h.calls('turn/start')).toHaveLength(0);
        expect(h.events.some(e => e.type === 'error.fatal')).toBe(true);
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('准备中迟到的完成不代表本条消息成功，遇到活动轮不再重复发起', async () => {
    for (const active of [true, false]) {
      const h = makeSession('read-only', false, 'persistent');
      const gate = h.hold('model/list');
      try {
        h.session.send('m', 'continue');
        await gate.reached;
        h.end('old');
        h.start('old');
        expect(h.events.some(e => e.type === 'run.done')).toBe(false);
        if (active) h.start('other');
        gate.release();
        await Bun.sleep(1);
        expect(h.calls('turn/start')).toHaveLength(active ? 0 : 1);
        expect(h.session.ownsTurn(active ? 'other' : 'manual')).toBe(true);
        if (active) {
          expect(h.events.some(e => e.type === 'input.cancelled' && e.clientMsgId === 'm')).toBe(true);
          expect(h.events.some(e => e.type === 'user.message' && e.clientMsgId === 'm')).toBe(false);
        }
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('进程退出或重启后重新探测，不沿用上一进程的模型和目标支持', async () => {
    for (const crash of [true, false]) {
      const h = makeSession('read-only', true, 'persistent');
      try {
        await h.engine.refresh();
        expect(h.engine.supportsGoals).toBe(true);
        h.server.routes['model/list'] = () => ({ data: [{ id: model }] });
        delete h.server.routes['thread/goal/get'];
        if (crash) h.server.handlers!.onExit();
        const ready = crash ? undefined : h.engine.restartProcess();
        expect(h.engine.supportsGoals).toBe(false);
        h.session.send('m', 'continue');
        await ready;
        await Bun.sleep(1);
        expect(h.calls('model/list')).toHaveLength(2);
        expect(h.calls('thread/resume')).toHaveLength(0);
        expect(h.calls('turn/start')).toHaveLength(0);
        expect(h.session.state).toBe('error');
      } finally { h.engine.dispose(); }
    }
  });

  test('上一进程未完成的刷新不能覆盖新目录，也不提前清空新进程的刷新锁', async () => {
    const h = makeSession('read-only', true, 'persistent');
    const first = h.hold('model/list');
    try {
      const stale = h.engine.refresh();
      await first.reached;
      h.server.routes['model/list'] = () => ({ data: [{ id: model }] });
      const next = h.hold('model/list');
      const fresh = h.engine.restartProcess();
      await next.reached;
      first.release();
      await stale;
      h.session.send('m', 'continue');
      next.release();
      await fresh;
      await Bun.sleep(1);
      expect(h.engine.effortsOf(model)?.efforts).toEqual([]);
      expect(h.calls('model/list')).toHaveLength(2);
      expect(h.calls('thread/resume')).toHaveLength(0);
      expect(h.calls('turn/start')).toHaveLength(0);
    } finally { first.release(); h.engine.dispose(); }
  });

  test('目录未返回时暂停，不能迟到激活或恢复原生目标', async () => {
    for (const recover of [true, false]) {
      const h = makeSession('read-only', true, 'persistent');
      const gate = h.hold('model/list');
      try {
        if (recover) h.saved(initial('active'));
        const pending = recover ? h.session.recoverGoal() : h.session.setGoal({ objective: 'go', status: 'active' }, 'user');
        await gate.reached;
        const stop = h.session.pauseGoal('user');
        gate.release();
        await expect(pending).rejects.toThrow('停止');
        await stop;
        expect(h.calls('thread/resume')).toHaveLength(0);
        expect(h.calls('turn/start')).toHaveLength(0);
        expect(h.calls('thread/goal/set').some(p => (p as { status: string }).status === 'active')).toBe(false);
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('读原生目标和查 skill 期间收紧权限也不会跑旧消息', async () => {
    for (const method of ['thread/goal/get', 'skills/list']) {
      const h = makeSession('full', true);
      const gate = h.hold(method);
      try {
        h.session.send('m', '/synthetic hello');
        await gate.reached;
        await h.session.setPermissionMode('plan', 'read-only');
        gate.release();
        await Bun.sleep(1);
        expect(h.calls('thread/resume')).toHaveLength(method === 'thread/goal/get' ? 0 : 1);
        expect(h.calls('turn/start')).toHaveLength(0);
        expect(h.session.meta().engineMode).toBe('read-only');
      } finally { gate.release(); h.engine.dispose(); }
    }
  });

  test('resume 未返回时另一轮已经结束，首个加载收尾后才发下一条', async () => {
    const h = makeSession('read-only', true);
    h.server.routes['thread/resume'] = () => ({ model: 'late-model' });
    const gate = h.hold('thread/resume');
    try {
      h.session.send('a', 'first');
      await gate.reached;
      h.session.send('b', 'second');
      h.start('other');
      h.end('other');
      await Bun.sleep(1);
      expect(h.session.state).toBe('running');
      expect(h.calls('thread/resume')).toHaveLength(1);
      expect(h.calls('turn/start')).toHaveLength(0);
      expect(h.idles()).toBe(0);
      gate.release();
      await Bun.sleep(1);
      expect(h.calls('thread/resume')).toHaveLength(1);
      expect(h.calls('turn/start')).toEqual([expect.objectContaining({ clientUserMessageId: 'b', model })]);
      expect(h.session.meta().model).toBe(model);
    } finally { gate.release(); h.engine.dispose(); }
  });

  test('准备期间只收到 active，先对账实际执行中的轮次，不发重复请求', async () => {
    const h = makeSession('read-only', false, 'persistent');
    const gate = h.hold('model/list');
    try {
      h.session.send('a', 'first');
      await gate.reached;
      h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'other', status: 'inProgress' }] });
      h.notify('thread/status/changed', { status: { type: 'active' } });
      gate.release();
      await Bun.sleep(1);
      expect(h.calls('thread/turns/list')).toHaveLength(1);
      expect(h.calls('turn/start')).toHaveLength(0);
      expect(h.session.ownsTurn('other')).toBe(true);
      expect(h.events.some(e => e.type === 'input.cancelled' && e.clientMsgId === 'a')).toBe(true);
    } finally { gate.release(); h.engine.dispose(); }
  });

  test('限额读取未返回时，已失败的目录查询可以重新探测', async () => {
    const h = makeSession();
    const gate = h.hold('account/rateLimits/read');
    try {
      const list = h.server.routes['model/list']!;
      h.server.routes['model/list'] = () => { throw rpcError(-32603, 'temporary'); };
      const first = h.engine.refresh();
      await gate.reached;
      expect(h.engine.supportsGoals).toBe(true);
      h.server.routes['model/list'] = list;
      await h.engine.ensureGoalCatalog();
      expect(h.engine.effortsOf(model)?.efforts).toContain('persistent');
      expect(h.calls('model/list')).toHaveLength(2);
      gate.release();
      await first;
    } finally { gate.release(); h.engine.dispose(); }
  });

  test('冷启动切回默认强度时明确写入默认值，不继承旧 thread 的 Persistent', async () => {
    const h = makeSession('read-only', true, 'persistent');
    try {
      await h.session.setEffort(undefined);
      expect(h.session.effort).toBe('medium');
      h.session.send('m', 'ordinary');
      await Bun.sleep(1);
      expect(h.calls('thread/resume')[0]).toMatchObject({ config: { model_reasoning_effort: 'medium' } });
      expect(h.calls('turn/start')[0]).toMatchObject({ effort: 'medium' });
    } finally { h.engine.dispose(); }
  });

  test('授权等待额度时复用启动中的查询', async () => {
    const h = makeSession();
    h.server.routes['account/rateLimits/read'] = () => ({
      rateLimits: { primary: { usedPercent: 100, windowDurationMins: 60, resetsAt: 100 } },
    });
    const gate = h.hold('account/rateLimits/read');
    try {
      const startup = h.engine.refresh();
      await gate.reached;
      const lookup = h.engine.refreshLimits();
      gate.release();
      await Promise.all([startup, lookup]);
      expect(h.calls('account/rateLimits/read')).toHaveLength(1);
      expect(h.engine.summary().rateLimits?.windows[0]).toMatchObject({ percent: 100, resetsAt: 100000 });
    } finally { gate.release(); h.engine.dispose(); }
  });

  test('active 与历史短暂不一致。停止时先保留忙碌，再中断核实到的轮次', async () => {
    const h = makeSession('workspace', false, 'persistent');
    const gate = h.hold('model/list');
    try {
      h.session.send('a', 'first');
      await gate.reached;
      h.server.routes['thread/read'] = () => ({ thread: { id: threadId, status: { type: 'active' } } });
      h.notify('thread/status/changed', { status: { type: 'active' } });
      gate.release();
      await Bun.sleep(1);
      await h.session.stop();
      expect(h.session.state).toBe('running');
      expect(h.idles()).toBe(0);
      expect(h.calls('turn/start')).toHaveLength(0);
      h.server.routes['thread/turns/list'] = () => ({ data: [{ id: 'real-turn', status: 'inProgress' }] });
      await h.session.reconcileGoal();
      expect(h.calls('turn/interrupt')).toEqual([{ threadId, turnId: 'real-turn' }]);
      h.end('real-turn', 'interrupted');
      expect(h.session.state).toBe('stopped');
    } finally { gate.release(); await h.session.close(); h.engine.dispose(); }
  });

  test('对账同时发现上一轮结束和下一轮在跑，不能在其中启动排队的输入', async () => {
    const h = makeSession();
    try {
      h.start('a');
      h.session.send('wait', 'queued');
      h.server.routes['thread/turns/list'] = () => ({
        data: [{ id: 'b', status: 'inProgress' }, { id: 'a', status: 'completed' }],
      });
      await h.session.reconcileGoal();
      expect(h.session.ownsTurn('b')).toBe(true);
      expect(h.calls('turn/start')).toHaveLength(0);
      expect(h.session.queueLength).toBe(1);
      h.end('b');
      await Bun.sleep(1);
      expect(h.calls('turn/start')).toHaveLength(1);
    } finally { h.engine.dispose(); }
  });

  test('进程退出时取消已排队的消息，确认活动轮之前和之后均不留到下个进程', async () => {
    for (const known of [false, true]) {
      const h = makeSession();
      try {
        await h.engine.refresh();
        h.notify('thread/status/changed', { status: { type: 'active' } });
        if (known) h.start('known');
        h.session.send('old', 'queued');
        h.server.handlers!.onExit();
        expect(h.session.queueLength).toBe(0);
        expect(h.session.state).toBe('error');
        expect(h.events.some(e => e.type === 'input.cancelled' && e.clientMsgId === 'old')).toBe(true);
        h.session.send('new', 'new message');
        await Bun.sleep(1);
        expect(h.calls('turn/start')).toEqual([expect.objectContaining({ clientUserMessageId: 'new' })]);
      } finally { h.engine.dispose(); }
    }
  });
});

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
      expect(h.session.needsGoalRelease).toBe(false);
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

describe('目标检查和写入之间的竞争', () => {
  test('准备期间替换活动目标不能在另一个目标上恢复，原状态只读', async () => {
    const h = makeSession('workspace', true);
    try {
      h.saved(initial('active'));
      const expected = await h.session.getGoal();
      h.saved({ ...initial('active'), createdAt: 200, objective: 'different work' });
      await expect(h.session.recoverGoal({ expected })).rejects.toThrow('目标已变化');
      expect(h.calls('thread/resume')).toHaveLength(0);
      expect(h.calls('thread/goal/set')).toHaveLength(0);
      expect(h.calls('thread/goal/clear')).toHaveLength(0);
    } finally { h.engine.dispose(); }
  });

  test('设置已匹配也要在写入前检查，空目标、授权或预算变化均不覆盖', async () => {
    for (const change of [null, { tokenBudget: 900 }, { objective: 'new owner' }, { status: 'blocked' as const }, { updatedAt: 222 }]) {
      const h = makeSession();
      try {
        const expected = change === null ? null : initial('paused');
        h.saved(expected);
        h.saved({ ...initial('paused'), ...change });
        await expect(h.session.setGoal({ objective: 'new goal', status: 'active' }, 'user', { expected }))
          .rejects.toThrow('目标已变化');
        expect(h.calls('thread/goal/set')).toHaveLength(0);
        expect(h.calls('thread/resume')).toHaveLength(0);
      } finally { h.engine.dispose(); }
    }
  });

  test('暂存后解除订阅期间被替换，不能再加载并覆盖新目标', async () => {
    const h = makeSession();
    try {
      const gate = h.hold('thread/unsubscribe');
      const pending = h.session.setGoal({ objective: 'planned', status: 'active', tokenBudget: 120 }, 'user', { expected: null });
      await gate.reached;
      h.saved({ ...initial('active'), createdAt: 456 });
      gate.release();
      await expect(pending).rejects.toThrow('目标已变化');
      expect(h.calls('thread/resume')).toHaveLength(0);
      expect(h.calls('thread/goal/set')).toEqual([expect.objectContaining({ status: 'paused' })]);
    } finally { h.engine.dispose(); }
  });

  test('载入后才替换时拒绝最后的写入，不补发启动或清除', async () => {
    const h = makeSession('workspace', true);
    try {
      const gate = h.hold('thread/resume');
      h.saved(initial('paused'));
      const pending = h.session.setGoal({ objective: 'planned', status: 'active' }, 'automatic', { expected: initial('paused') });
      await gate.reached;
      h.saved({ ...initial('paused'), objective: 'replacement' });
      gate.release();
      await expect(pending).rejects.toThrow('目标已变化');
      expect(h.calls('thread/goal/set')).toHaveLength(0);
      expect(h.calls('thread/goal/clear')).toHaveLength(0);
    } finally { h.engine.dispose(); }
  });

  test('恢复时实际设置不符不能盲目暂停刚被替换的目标', async () => {
    const h = makeSession('workspace', true);
    try {
      h.saved(initial('active'));
      h.server.routes['thread/resume'] = () => {
        h.saved({ ...initial('active'), objective: 'replacement' });
        return { cwd, model, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' };
      };
      await expect(h.session.recoverGoal({ expected: initial('active') })).rejects.toThrow();
      expect(h.calls('thread/goal/set')).toHaveLength(0);
      expect(h.calls('thread/goal/clear')).toHaveLength(0);
      h.start('late');
      await Bun.sleep(1);
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'late' });
    } finally { h.engine.dispose(); }
  });

  test('已恢复的 thread 在最终写入前重查权限和期限', async () => {
    const h = makeSession('workspace', true);
    try {
      let authorized = true;
      const gate = h.hold('thread/resume');
      h.saved(initial('paused'));
      const pending = h.session.setGoal({ objective: 'planned', status: 'active' }, 'automatic', {
        expected: initial('paused'), check: () => { if (!authorized) throw new Error('authorization expired'); },
      });
      await gate.reached;
      authorized = false;
      gate.release();
      await expect(pending).rejects.toThrow('authorization expired');
      expect(h.calls('thread/goal/set')).toHaveLength(0);
    } finally { h.engine.dispose(); }
  });
});

describe('写入时迟到的设置和目标通知', () => {
  for (const when of ['before', 'during']) {
    test(`权限在激活${when === 'before' ? '前' : '途中'}变化时不应返回成功`, async () => {
      const h = makeSession('workspace', true);
      try {
        h.saved(initial('paused'));
        const change = () => h.notify('thread/settings/updated', { threadSettings: {
          cwd, model, sandbox: { type: 'dangerFullAccess' }, approvalsReviewer: 'user', approvalPolicy: 'never',
        } });
        const get = h.server.routes['thread/goal/get']!;
        const set = h.server.routes['thread/goal/set']!;
        h.server.routes['thread/goal/get'] = params => {
          if (when === 'before' && h.calls('thread/resume').length) change();
          return get(params);
        };
        h.server.routes['thread/goal/set'] = params => { if (when === 'during') change(); return set(params); };
        await expect(h.session.setGoal({ objective: 'new', status: 'active' }, 'user',
          { expected: initial('paused') })).rejects.toThrow('授权');
        expect(h.calls('thread/goal/set')).toHaveLength(when === 'before' ? 0 : 1);
      } finally { h.engine.dispose(); }
    });
  }

  test('写入回执和通知指向同文同预算但不同创建时间的目标，不能接管', async () => {
    const h = makeSession('workspace', true);
    try {
      h.server.routes['thread/goal/set'] = () => {
        h.update({ ...initial('active'), createdAt: 333 });
        return { goal: initial('active') };
      };
      await expect(h.session.setGoal({ objective: 'make a fixture', status: 'active', tokenBudget: 120 }, 'user',
        { expected: null })).rejects.toThrow('目标已变化');
      expect(h.calls('thread/goal/set')).toHaveLength(1);
      expect(h.calls('thread/goal/clear')).toHaveLength(0);
    } finally { h.engine.dispose(); }
  });

  for (const action of ['pause', 'clear', 'resume']) {
    test(`${action} 读期间出现外部更新且旧读迟到，不能写入新目标`, async () => {
      const h = makeSession();
      try {
        const expected = initial(action === 'resume' ? 'paused' : 'active');
        h.saved(expected);
        await h.session.getGoal();
        if (action === 'resume') await h.session.fenceGoal();
        const other = { ...initial('active'), objective: 'replacement', createdAt: 124 };
        let first = true;
        h.server.routes['thread/goal/get'] = async () => {
          if (first) {
            first = false;
            h.update(other);
            return { goal: expected };
          }
          await Bun.sleep(12);
          return { goal: other };
        };
        const call = action === 'pause' ? h.session.pauseGoal('user', expected)
          : action === 'clear' ? h.session.clearGoal('user', expected)
          : h.session.setGoal({ status: 'active', objective: 'mine' }, 'user', { expected });
        await expect(call).rejects.toThrow('目标已变化');
        expect(h.calls('thread/goal/set')).toHaveLength(0);
        expect(h.calls('thread/goal/clear')).toHaveLength(0);
      } finally { h.engine.dispose(); }
    });
  }
});

describe('恢复回包和设置通知的先后顺序', () => {
  const changed = JSON.stringify({ method: 'thread/settings/updated', params: {
    threadId, threadSettings: { cwd, model, sandbox: { type: 'dangerFullAccess' }, approvalsReviewer: 'user', approvalPolicy: 'never' },
  } });

  for (const status of ['active', 'paused'] as const) {
    test(`恢复 ${status} 时同一批消息中的权限变更不得被旧响应覆盖`, async () => {
      const h = makeSession('workspace', true);
      try {
        const expected = initial(status);
        h.saved(expected);
        const resume = h.server.routes['thread/resume']!;
        h.server.routes['thread/resume'] = p => {
          // Already buffered together. The notification runs before the await continuation.
          const handlers = h.server.handlers!;
          const line = handlers.onLine;
          handlers.onLine = reply => {
            handlers.onLine = line;
            line(reply);
            line(changed);
          };
          return resume(p);
        };
        const call = status === 'active' ? h.session.recoverGoal({ expected }) :
          h.session.setGoal({ objective: 'planned', status: 'active' }, 'user', { expected });
        await expect(call).rejects.toThrow('授权');
        expect(h.calls('thread/goal/set')).toEqual(status === 'active'
          ? [expect.objectContaining({ status: 'paused', origin: 'automatic' })] : []);
      } finally { h.engine.dispose(); }
    });
  }

  test('权限变更只中断本地轮次，外部目标通知不能授权暂停新目标', async () => {
    const h = makeSession('workspace', true);
    try {
      h.observe();
      h.saved(initial('active'));
      await h.session.recoverGoal({ expected: initial('active') });
      h.start('mine');
      const replacement = { ...initial('active'), objective: 'external', createdAt: 124, tokenBudget: 1000 };
      h.saved(replacement);
      const handlers = h.server.handlers!;
      handlers.onLine(JSON.stringify({ method: 'thread/goal/updated', params: { threadId, goal: replacement } }));
      handlers.onLine(changed);
      await Bun.sleep(5);
      expect(h.signals.some(s => s.type === 'blocked')).toBe(true);
      expect(h.calls('thread/goal/set')).toHaveLength(0);
      expect(h.calls('turn/interrupt')).toContainEqual({ threadId, turnId: 'mine' });
    } finally { h.engine.dispose(); }
  });
});
