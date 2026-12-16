/** 真实 React、Radix、路由和 store；网络只接合成回执，不会访问账号或模型。 */
import { afterEach, expect, test } from 'bun:test';
import type { ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import type { WebPushAction } from '@trine/core/protocol';
import {
  LongTaskSummarySchema, type EngineSummary, type LongTask, type LongTaskCommand,
  type LongTaskSummary, type NativeGoalSnapshot, type SessionMeta,
} from '@trine/core';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter } = await import('react-router');
const { runtimeState, store } = await import('@/app/runtime.ts');
const { controls } = await import('@/app/notifications.ts');
const { NewSessionSheet } = await import('@/components/sheets/NewSessionSheet.tsx');
const { Workspace } = await import('@/components/machines/Workspace.tsx');
const { TaskSheet } = await import('./TaskSheet.tsx');
const { TaskForm } = await import('./TaskForm.tsx');
const { newTaskSpec, specError, reviewDraft } = await import('./task-spec.ts');

const engine: EngineSummary = {
  id: 'codex', displayName: 'Codex', available: true, capabilities: { interactive: true, effort: true },
  modes: [
    { id: 'read-only', label: '只读' }, { id: 'workspace', label: '工作区' },
    { id: 'workspace-auto-review', label: '工作区 · 自动审核' },
    { id: 'workspace-unattended', label: '工作区 · 无人值守' },
    { id: 'full', label: '完全访问', dangerous: true, default: true },
  ],
  models: [
    { id: 'basic', label: 'Basic', efforts: ['low'] },
    { id: 'pro', label: 'Pro', isDefault: true, efforts: ['low', 'persistent'] },
  ],
};
const machineId = 'machine';
const sessionId = 'session';
const cwd = '/project';
const topicId = crypto.randomUUID();
const session = { engine: 'codex', engineMode: 'read-only', sessionId, model: 'pro', cwd } as SessionMeta;
const initial = newTaskSpec(engine, { model: 'pro', effort: 'persistent' }, '交付测试产物');

function example(update: Partial<LongTask> = {}): LongTask {
  return {
    id: crypto.randomUUID(), sessionId, title: initial.objective, status: 'running', revision: 1,
    createdAt: 1, updatedAt: 2, deadline: 600_000, lastProgressAt: 2, tokensUsed: 10, tokenBudget: initial.tokenBudget,
    timeUsedSeconds: 30, turns: 2, retries: 0, failures: 0, reason: '', progress: '第一轮完成',
    cwd, spec: initial, report: '', history: [], verifications: [], ...update,
  };
}

let root: Root | null;
let host: HTMLDivElement | null;
const clean = store.getState();
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  act(() => {
    runtimeState.setState({ client: null });
    store.setState(clean);
  });
});

type Reply = { task?: LongTask; tasks?: LongTaskSummary[]; next?: number; native?: NativeGoalSnapshot | null };
type Handler = (command: LongTaskCommand) => Reply | Promise<Reply>;
function setup(handle: Handler, options: { legacy?: boolean; chatOnly?: boolean; canStart?: boolean; home?: string; resolved?: string } = {}) {
  const actions: LongTaskCommand[] = [];
  const events = new Set<(machineId: string, event: unknown) => void>();
  const calls: string[] = [];
  const createdModes: string[] = [];
  const reviews: unknown[] = [];
  const machine = {
    machineId, name: 'Synthetic', online: true, parkedCount: 0, lastSeenAt: 1, cwd: { favorites: [cwd], defaultCwd: cwd },
    info: {
      name: 'Synthetic', files: { home: options.home }, engines: [engine], longTasks: !options.legacy, longTaskStart: options.canStart, cwd: { create: true },
      superAgent: { version: 1, enabled: true, automaticText: true, subscriptionText: true, pairedChat: !!options.chatOnly },
    },
  };
  const client = {
    liveGeneration: 1,
    machine: () => machine,
    connection: { status: 'open' },
    on: (type: string, handler: (machineId: string, event: unknown) => void) => {
      if (type === 'event') events.add(handler);
      return () => { events.delete(handler); };
    },
    async request(_machineId: string, body: { type: string; query?: { type: string }; command?: { action: unknown } }) {
      if (body.type === 'cwd.list.request') return { type: 'cwd.list.response' };
      if (body.type === 'super.command.request') {
        reviews.push(body.command?.action);
        return { type: 'super.command.response', result: { ok: true, id: 'review' } };
      }
      if (body.type === 'super.open.request') return {
        type: 'super.open.response', enabled: true, epoch: 'a', token: 'unused', revision: 1, cursor: 2,
        projects: [{ projectId: 'synthetic', label: 'Project', revision: 1 }],
      };
      if (body.type === 'super.sync.request') return {
        type: 'super.sync.response', epoch: 'a', cursor: 2,
        changes: [{ kind: 'conversation.create', objectId: topicId, title: 'Demo', cursor: 1 },
          { kind: 'message.append', objectId: topicId, cursor: 2 }],
      };
      if (body.type === 'super.read.request') return {
        type: 'super.read.response', epoch: 'a', view: { type: body.query?.type, id: topicId, taskIds: [],
          messages: [{ cursor: 2, text: '先写测试', reply: { taskId: 'plan', type: 'answer' } }] },
      };
      calls.push(body.type);
      throw Error('Unexpected request');
    },
    send: () => true,
    prepareCwd: async (_m: string, path: string, create: boolean) => {
      if (create) calls.push('mkdir');
      return { path: options.resolved ?? path, missing: create ? [] : [cwd] };
    },
    createSession: async (_m: string, params: { engineMode: string }) => {
      calls.push('create'); createdModes.push(params.engineMode); return session;
    },
    closeSession: () => calls.push('close'),
    longTask: async (_m: string, command: LongTaskCommand) => {
      actions.push(command);
      return { ok: true, ...await handle(command) };
    },
  };
  act(() => {
    runtimeState.setState({ client: client as never });
    store.setState({
      machines: { [machineId]: machine } as never, sessions: {}, longTasks: {},
      connection: { ...clean.connection, status: 'open' },
    });
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  return {
    client, actions, calls, reviews, createdModes,
    async render(view: ReactNode) {
      await act(async () => root!.render(<MemoryRouter>{view}</MemoryRouter>));
    },
    async notify(task: LongTask) {
      await act(async () => {
        for (const handler of events) handler(machineId, { type: 'longTask.updated', task: LongTaskSummarySchema.parse(task) });
      });
    },
  };
}

const byId = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const byText = (text: string) => Array.from(document.querySelectorAll('button')).find(node => node.textContent === text);
async function click(node: HTMLElement | null | undefined) {
  expect(node).toBeTruthy();
  await act(async () => node!.click());
}
async function fill(node: Element | null, value: string) {
  expect(node).toBeTruthy();
  await act(async () => {
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value);
    node!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('权限和推理能力按当前机器核对，超限时不截断目标或静默扩大访问', () => {
  expect(specError({ ...initial, objective: '\u0085 \n' }, engine)).toContain('请填写最终目标');
  expect(newTaskSpec(engine, { mode: 'full' }).engineMode).toBe('workspace-unattended');
  expect(newTaskSpec(engine, { mode: 'read-only' }).engineMode).toBe('read-only');
  expect(newTaskSpec(engine, { model: 'basic', effort: 'persistent' }).effort).toBeUndefined();
  expect(specError({ ...initial, model: 'basic' }, engine)).toContain('推理模式');
  expect(specError({ ...initial, model: 'retired' }, engine)).toContain('模型');
  expect(specError(initial, { ...engine, modes: [] })).toContain('权限');
  expect(specError({ ...initial, objective: 'a'.repeat(1000), constraints: 'b'.repeat(2000) }, engine)).toBe('');
  expect(specError({ ...initial, objective: 'a'.repeat(1001), constraints: 'b'.repeat(2000) }, engine)).toContain('3000');
  expect(specError({ ...initial, constraints: 'b'.repeat(2001) }, engine)).toContain('2000');
  expect(specError({ ...initial, checks: [{ type: 'file', path: '../forbidden' }] }, engine)).toContain('相对');
  expect(specError({ ...initial, checks: [{ type: 'command', command: ' ' }] }, engine)).toContain('命令');
  expect(specError({ ...initial, maxRetries: 0, autoResume: false }, engine)).toBe('');
  expect(specError({ ...initial, tokenBudget: 0 }, engine)).toContain('Token');
});

test('普通会话保持默认，旧 Agent 不提供长时开关', async () => {
  const ui = setup(() => ({}), { legacy: true });
  await ui.render(<NewSessionSheet open onOpenChange={() => {}} />);
  expect(byId('ns-long-task')).toBeNull();
  expect(byId('new-session-sheet')!.textContent).toContain('尚不支持长时任务');
  expect(byId('task-form')).toBeNull();
  expect(byId('ns-model')).toBeTruthy();
  expect(ui.actions).toHaveLength(0);
});

test('新建时逐项确认目录、权限和验收；同一击重复提交只建一个独立会话', async () => {
  const ui = setup(cmd => cmd.action === 'start' ? { task: example({ id: cmd.id }) } : {});
  await ui.render(<NewSessionSheet open onOpenChange={() => {}} />);
  expect(byId('task-form')).toBeNull();
  await click(byId('ns-long-task'));
  expect(byId('task-form')).toBeTruthy();
  await fill(byId('task-objective'), '交付代码');
  await fill(byId('task-constraints'), '仅修改测试目录');
  await click(byText('Basic'));
  expect(byId('persistent-hint')!.textContent).toContain('未提供');
  await click(byText('Pro'));
  await click(byText('persistent'));
  await click(byText('完全访问'));
  expect(byId('task-submit')!.disabled).toBeTrue();
  await click(byText('工作区 · 自动审核'));
  await click(byText('添加命令'));
  await fill(document.querySelector('[aria-label="第 1 项验收命令"]'), 'bun test');
  await click(byText('添加文件检查'));
  await fill(document.querySelector('[placeholder="dist/index.html"]'), 'out/result.txt');
  await click(byId('task-submit'));
  const preview = byId('task-confirm')!.textContent!;
  expect(preview).toContain('结束后不会自动放宽权限');
  expect(preview).toContain('bun test');
  expect(preview).toContain('out/result.txt');
  expect(preview).toContain('截断');
  expect(preview).toContain('原生目标统计');
  expect(preview).toContain('完全访问也不例外');
  expect(preview).toContain('将新建');
  const body = byId('task-confirm')!.querySelector('[data-slot="dialog-description"]')!;
  expect(body.classList.contains('overflow-y-auto')).toBeTrue();
  expect(body.contains(byId('task-confirm-confirm'))).toBeFalse();
  expect(preview).toContain('自动审核');
  expect(ui.calls).toHaveLength(0);
  const confirm = byId('task-confirm-confirm')!;
  await act(async () => { confirm.click(); confirm.click(); });
  expect(ui.calls).toEqual(['mkdir', 'create', 'close']);
  expect(ui.createdModes).toEqual(['workspace']);
  expect(ui.actions).toHaveLength(1);
  expect(ui.actions[0]).toMatchObject({
    action: 'start', id: expect.any(String), sessionId, expectedCwd: cwd,
    spec: { objective: '交付代码', constraints: '仅修改测试目录', effort: 'persistent', model: 'pro',
      engineMode: 'workspace-auto-review', autoResume: false, resumeQuota: false, checks: [
        { type: 'command', command: 'bun test' }, { type: 'file', path: 'out/result.txt' },
      ] },
  });
});

test('本设备可在任务表单主动开启推送或解除静音，任何授权都不会自动触发', async () => {
  for (const muted of [false, true]) {
    const ui = setup(cmd => cmd.action === 'inspect' ? { native: null } : {});
    const state = { type: 'push.state' as const, requestId: 'config', publicKey: 'synthetic',
      version: muted ? crypto.randomUUID() : null, muted: muted ? [[machineId, sessionId] as [string, string]] : [] };
    const version = crypto.randomUUID();
    const changes: string[] = [];
    Object.assign(ui.client, { push: { async request(action: WebPushAction) {
      if (action.op === 'config') return state;
      expect(action).toEqual({ op: 'mute', muted: false, scope: [machineId, sessionId] });
      changes.push('unmute');
      return { ...state, version, muted: [] };
    } } });
    controls.set(ui.client as never, { async change(_state, enable) {
      expect(enable).toBe(true); changes.push('enable');
      return { ...state, version, muted: [] };
    } });
    try {
      await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
      await fill(byId('task-objective'), '草稿仍在');
      expect(changes).toEqual([]);
      await click(byText(muted ? '取消本设备静音' : '开启系统通知'));
      expect(changes).toEqual([muted ? 'unmute' : 'enable']);
      expect(byId('task-notifications')?.textContent).toContain('本设备已开启系统通知');
      expect((byId('task-objective') as unknown as HTMLTextAreaElement).value).toBe('草稿仍在');
      expect(ui.actions.every(a => a.action === 'inspect')).toBe(true);
    } finally {
      controls.delete(ui.client as never);
      act(() => root?.unmount());
      root = null;
      host?.remove();
    }
  }
});

test('已存在会话复用原目录和只读权限，不创建新会话或发送额外消息', async () => {
  const task = example();
  const ui = setup(cmd => cmd.action === 'inspect' ? { native: null } : { task });
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  await fill(byId('task-objective'), '检查产物');
  await click(byId('task-submit'));
  await click(byId('task-confirm-confirm'));
  expect(ui.calls).toHaveLength(0);
  expect(ui.actions[0]).toEqual({ action: 'inspect', sessionId });
  expect(ui.actions[1]).not.toHaveProperty('adopt');
  expect(ui.actions[1]).toMatchObject({
    action: 'start', sessionId, expectedCwd: cwd,
    spec: { objective: '检查产物', engineMode: 'read-only' },
  });
});

test('回执丢失时核对原 ID 后才重试；重连作废旧确认', async () => {
  let saved: LongTask | undefined;
  let received: LongTask | undefined;
  const ui = setup(cmd => {
    if (cmd.action === 'start') {
      saved = example({ id: cmd.id, spec: cmd.spec });
      throw Error('应答超时');
    }
    return { task: saved };
  });
  await ui.render(<TaskForm machineId={machineId} cwd={cwd} engine={engine} initial={initial}
    onSuccess={task => { received = task; }} onCancel={() => {}} />);
  await click(byId('task-submit'));
  ui.client.liveGeneration++;
  await act(async () => store.setState({ connection: { ...clean.connection, status: 'idle' } }));
  expect(byId('task-confirm-confirm')!.disabled).toBeTrue();
  await act(async () => store.setState({ connection: { ...clean.connection, status: 'open' } }));
  expect(byId('task-confirm-confirm')!.disabled).toBeTrue();
  await click(Array.from(byId('task-confirm')!.querySelectorAll('button')).find(b => b.textContent === '取消'));
  expect(ui.calls).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    await click(byId('task-submit'));
    await click(byId('task-confirm-confirm'));
  }
  expect(ui.calls).toEqual(['mkdir', 'create', 'close']);
  expect(ui.actions.map(c => c.action)).toEqual(['start', 'get']);
  expect(received).toEqual(saved!);
});

test('跨设备变更使旧恢复确认失效，重复旧事件不能复活任务', async () => {
  const original = example({ status: 'paused' });
  let current = original;
  const ui = setup(() => ({ task: current }));
  await ui.render(<TaskSheet machineId={machineId} initialPage={{ id: current.id }} close={() => {}} />);
  await click(byId('task-resume'));
  const stale = byId('task-control-confirm-confirm')!;
  expect(stale.disabled).toBeFalse();
  current = { ...original, revision: 2, updatedAt: 3, status: 'stopped', pendingStop: 'clear' };
  await ui.notify(current);
  expect(stale.disabled).toBeTrue();
  expect(byId('task-details')!.textContent).toContain('停止未确认');
  await click(stale);
  expect(ui.actions.every(command => command.action === 'get')).toBeTrue();
  current = { ...current, pendingStop: undefined, updatedAt: 4, clearedAt: 4 };
  await ui.notify(current);
  await ui.notify(original);
  expect(byId('task-details')!.textContent).toContain('目标已清除');
  expect(byId('task-resume')).toBeNull();
  expect(byText('修改任务')).toBeUndefined();
});

test('执行、暂停、改目标、显式恢复按版本串联，验收中不允许修改或人工通过', async () => {
  let task = example();
  const ui = setup(cmd => {
    if (cmd.action === 'pause') task = { ...task, status: 'paused', revision: 2 };
    if (cmd.action === 'edit') task = { ...task, spec: cmd.spec, title: cmd.spec.objective, revision: 3 };
    if (cmd.action === 'resume') task = { ...task, status: 'verifying', revision: 4 };
    return { task };
  });
  await ui.render(<TaskSheet machineId={machineId} session={session} initialPage={{ id: task.id }} close={() => {}} />);
  expect(byText('修改任务')).toBeUndefined();
  await click(byId('task-pause'));
  await click(byText('修改任务'));
  await fill(byId('task-objective'), '新目标');
  await click(byId('task-submit'));
  await click(byId('task-confirm-confirm'));
  expect(task.status).toBe('paused');
  expect(task.spec.objective).toBe('新目标');
  await click(byId('task-resume'));
  expect(byId('task-control-confirm')!.textContent).toContain('新目标');
  await click(byId('task-control-confirm-confirm'));
  expect(byId('task-details')!.textContent).toContain('验收中');
  expect(byText('修改任务')).toBeUndefined();
  expect(byText('人工验收通过')).toBeUndefined();
  expect(ui.calls).toHaveLength(0);
  expect(ui.actions.filter(c => c.action !== 'get')).toEqual([
    { action: 'pause', id: task.id, revision: 1 },
    { action: 'edit', id: task.id, revision: 2, spec: task.spec },
    { action: 'resume', id: task.id, revision: 3 },
  ]);
});

test('人工验收需显式确认，不能绕过用户的命令验收条件', async () => {
  let task = example({ status: 'review', goalStatus: 'complete' });
  const ui = setup(cmd => {
    if (cmd.action === 'accept') task = { ...task, revision: 2, status: 'accepted' };
    return { task };
  });
  await ui.render(<TaskSheet machineId={machineId} initialPage={{ id: task.id }} close={() => {}} />);
  await click(byText('人工验收通过'));
  expect(task.status).toBe('review');
  await click(byId('task-control-confirm-confirm'));
  expect(task.status).toBe('accepted');
  expect(byText('归档任务')).toBeTruthy();
  expect(byText('清除目标')).toBeTruthy();
  task = example({ status: 'review', spec: { ...initial, checks: [{ type: 'command', command: 'bun test' }] } });
  await ui.render(<TaskSheet key="automated" machineId={machineId} initialPage={{ id: task.id }} close={() => {}} />);
  expect(byText('人工验收通过')).toBeUndefined();
});

test('历史按话题分页去重，重连后从最近页核对；归档记录保留当时的检查快照', async () => {
  const past = example({
    topicId, title: '已归档任务', archivedAt: 5, status: 'passed', report: '已完成',
    spec: { ...initial, checks: [{ type: 'command', command: 'bun run build' }] },
    verifications: [{
      checks: [{ type: 'command', command: 'bun test' }], startedAt: 1, finishedAt: 2, status: 'failed',
      results: [{ index: 0, durationMs: 1, status: 'failed', exitCode: 1, output: '修复前<test>' }],
    }],
  });
  const recent = example({ topicId, title: '刚完成的任务', createdAt: 6 });
  const ui = setup(cmd => {
    if (cmd.action !== 'list') return { task: past };
    return cmd.before ? { tasks: [past, recent] } : { tasks: [recent], next: 3 };
  });
  await ui.render(<TaskSheet machineId={machineId} topicId={topicId} initialPage="history" close={() => {}} />);
  await click(byText('查看更早任务'));
  expect(ui.actions.at(-1)).toMatchObject({ action: 'list', topicId, before: 3 });
  await ui.notify(example({ topicId: 'another-topic', title: '其他话题' }));
  expect(byId('task-sheet')!.textContent).not.toContain('其他话题');
  const rows = () => Array.from(document.querySelectorAll('[aria-label="任务历史"] button')).filter(b => b.querySelector('svg'));
  expect(rows()).toHaveLength(2);
  await act(async () => store.setState({ connection: { ...clean.connection, status: 'idle' } }));
  await act(async () => store.setState({ connection: { ...clean.connection, status: 'open' } }));
  expect(ui.actions.at(-1)).toMatchObject({ action: 'list', topicId });
  expect(ui.actions.at(-1)).not.toHaveProperty('before');
  await click(rows()[1] as HTMLElement);
  const evidence = document.querySelector('[aria-label="验收记录"]')!;
  expect(evidence.textContent).toContain('bun test');
  expect(evidence.textContent).not.toContain('bun run build');
  expect(evidence.textContent).toContain('退出码 1');
  expect(evidence.textContent).toContain('修复前<test>');
  expect(evidence.querySelector('test')).toBeNull();
});

test('Super Agent 从一条规划显式委派独立会话，结果回到原话题的可编辑草稿，不自动发送', async () => {
  let task = example({
    topicId, status: 'passed', report: '产物已生成',
    verifications: [{
      checks: [{ type: 'command', command: 'bun run private' }], startedAt: 1, finishedAt: 2, status: 'passed',
      results: [{ index: 0, durationMs: 1, status: 'passed', exitCode: 0, output: 'local-check-output' }],
    }],
  });
  const ui = setup(cmd => {
    if (cmd.action === 'list') return { tasks: [] };
    if (cmd.action === 'start') task = { ...task, id: cmd.id, spec: cmd.spec };
    return { task };
  });
  await ui.render(<Workspace machineId={machineId} client={ui.client as never} online enabled />);
  const composer = document.querySelector<HTMLTextAreaElement>('[aria-label="话题消息"]')!;
  await fill(composer, '原有草稿');
  await click(byText('按此回复委派长时任务'));
  expect((byId('task-objective') as unknown as HTMLTextAreaElement).value).toBe('先写测试');
  expect(ui.calls).toHaveLength(0);
  await click(byId('task-submit'));
  await click(byId('task-confirm-confirm'));
  expect(ui.actions.find(c => c.action === 'start')).toMatchObject({
    action: 'start', topicId, sessionId, spec: { objective: '先写测试' },
  });
  await click(byText('生成复核草稿'));
  expect(composer.value).toContain('原有草稿');
  expect(composer.value).toContain('产物已生成');
  expect(composer.value).toContain('第 1 项通过');
  expect(composer.value).not.toContain('local-check-output');
  expect(composer.value).not.toContain('bun run private');
  expect(ui.calls).toEqual(['mkdir', 'create', 'close']);
  expect(reviewDraft({ ...task, report: 'r'.repeat(12_000) }).length).toBeLessThan(8192);
  expect(ui.reviews).toHaveLength(0);
  const draft = composer.value;
  await click(host!.querySelector<HTMLButtonElement>('[aria-label="发送"]'));
  expect(ui.reviews).toHaveLength(1);
  expect(ui.reviews[0]).toMatchObject({ type: 'task.create', conversationId: topicId, goal: draft });
  expect(ui.reviews[0]).not.toHaveProperty('source');
  expect(ui.reviews[0]).not.toHaveProperty('inputs');
});

test('仅聊天权限不展示独立执行或查看长时任务入口', async () => {
  const ui = setup(() => ({}), { chatOnly: true });
  await ui.render(<Workspace machineId={machineId} client={ui.client as never} online enabled />);
  expect(document.querySelector('[aria-label="话题消息"]')).toBeTruthy();
  expect(document.querySelector('[aria-label="委派长时任务"]')).toBeNull();
  expect(byText('按此回复委派长时任务')).toBeUndefined();
  expect(byText('长时任务')).toBeUndefined();
  expect(ui.actions).toHaveLength(0);
});

test('Codex 暂时不能启动目标时仍可查历史和停止，普通会话保持可用', async () => {
  const task = example();
  const ui = setup(cmd => cmd.action === 'list' ? { tasks: [task] } : { task }, { canStart: false });
  await ui.render(<NewSessionSheet open onOpenChange={() => {}} />);
  expect(byId('ns-long-task')?.disabled).toBeTrue();
  expect(byId('ns-model')).toBeTruthy();
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  expect(byId('task-sheet')!.textContent).toContain('历史');
  expect(byId('task-form')).toBeNull();
  await click(document.querySelector('[aria-label="任务历史"] button svg')?.closest('button'));
  await click(byText('终止任务'));
  expect(ui.actions.every(c => c.action !== 'stop')).toBeTrue();
  await click(byId('task-control-confirm-confirm'));
  expect(ui.actions.at(-1)).toEqual({ action: 'stop', id: task.id, revision: task.revision });
});

test('任务上传附件在异步配置返回前即绑定授权，切换任务不能复用旧附件', async () => {
  const { useAttachmentDrafts } = await import('@/components/composer/use-attachment-drafts.ts');
  const { sameTaskBinding } = await import('@/lib/long-tasks.ts');
  const pending = Promise.withResolvers<{ maxBytes: number }>();
  const ui = setup(() => ({}));
  Object.assign(ui.client, {
    blobConfig: () => pending.promise,
    uploadAttachment: async () => ({ name: 'example.txt', mime: 'text/plain', size: 1, kind: 'file',
      blobId: 'b'.repeat(22), key: 'k'.repeat(43) }),
  });
  const id = crypto.randomUUID();
  let text = '';
  let take: ReturnType<typeof useAttachmentDrafts>['take'] | undefined;
  function Draft({ revision }: { revision: number }) {
    const current = { id, revision };
    const attach = useAttachmentDrafts('machine/session', current);
    take = attach.take;
    const first = attach.drafts[0];
    text = first ? JSON.stringify({ task: first.task, matches: sameTaskBinding(current, first.task) }) : '';
    return <button onClick={() => attach.add([new File(['x'], 'example.txt')])}>添加</button>;
  }
  await ui.render(<Draft revision={1} />);
  await click(byText('添加'));
  await ui.render(<Draft revision={2} />);
  await act(async () => pending.resolve({ maxBytes: 4096 }));
  expect(JSON.parse(text)).toEqual({ task: { id, revision: 1 }, matches: false });
  act(() => { expect(take!()).toBeUndefined(); });
  expect(store.getState().attachmentDrafts['machine/session']).toHaveLength(1);
});

test('首页近期 40 项之外按游标继续核对关联目标，切回前台补拉且防止分页空转', async () => {
  const { useLongTaskSync } = await import('./use-long-tasks.ts');
  const active = example({ createdAt: 1 });
  const recent = Array.from({ length: 40 }, (_, i) => example({ status: 'stopped', clearedAt: 200, createdAt: 100 - i }));
  const held = Array.from({ length: 40 }, (_, i) => example({ status: 'passed', createdAt: 60 - i }));
  const ui = setup(command => {
    if (command.action !== 'list') throw new Error('unexpected command');
    if (command.before === undefined) return { tasks: recent, next: 61 };
    if (command.before === 61) return { tasks: held, next: 21 };
    return { tasks: [active], next: 21 }; // 模拟错误游标
  });
  function Probe() { useLongTaskSync(); return null; }
  await ui.render(<Probe />);
  const commands: LongTaskCommand[] = [
    { action: 'list' },
    { action: 'list', before: 61, heldOnly: true },
    { action: 'list', before: 21, heldOnly: true },
  ];
  expect(ui.actions).toEqual(commands);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(ui.actions).toEqual([...commands, ...commands]);
});

test('同一连接从后台返回时补读详情，最终广播遗漏也能从执行中恢复到已验收', async () => {
  let task = example();
  const ui = setup(() => ({ task }));
  await ui.render(<TaskSheet machineId={machineId} initialPage={{ id: task.id }} close={() => {}} />);
  expect(byId('task-pause')).toBeTruthy();
  task = { ...task, status: 'passed', report: '产物已就绪', revision: 2 };
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(byId('task-pause')).toBeNull();
  expect(byId('task-details')!.textContent).toContain('产物已就绪');
  expect(ui.actions.map(c => c.action)).toEqual(['get', 'get']);
});

const native: NativeGoalSnapshot = {
  stamp: 'a'.repeat(64), objective: '已有原生目标', status: 'usageLimited',
  tokensUsed: 2300, tokenBudget: 123_000, timeUsedSeconds: 95,
};

test('原生目标仅在已有会话的表单探测，由用户明确关联并暂停，另行确认后才能恢复', async () => {
  let task = example({ status: 'paused', tokensUsed: native.tokensUsed, timeUsedSeconds: native.timeUsedSeconds });
  const ui = setup(cmd => {
    if (cmd.action === 'inspect') return { native };
    if (cmd.action === 'start') task = { ...task, id: cmd.id, spec: cmd.spec };
    return { task };
  });
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  expect(ui.actions).toEqual([{ action: 'inspect', sessionId }]);
  const summary = byId('native-goal')!.textContent!;
  expect(summary).toContain('额度不足');
  expect(summary).toContain('1:35');
  expect(summary).toContain(native.tokensUsed.toLocaleString());
  expect(summary).toContain(native.tokenBudget!.toLocaleString());
  expect((byId('task-objective') as unknown as HTMLTextAreaElement).value).toBe(native.objective);
  await fill(byId('task-objective'), '恢复后按此目标执行');
  await click(byId('task-submit'));
  expect(ui.actions).toHaveLength(1);
  expect(byId('task-confirm-confirm')!.textContent).toBe('关联原生目标并暂停');
  expect(byId('task-confirm')!.textContent).toContain('恢复后按此目标执行');
  await click(byId('task-confirm-confirm'));
  expect(ui.actions[1]).toMatchObject({
    action: 'start', sessionId, adopt: native.stamp, expectedCwd: cwd,
    spec: { objective: '恢复后按此目标执行', tokenBudget: native.tokenBudget, engineMode: 'read-only' },
  });
  expect(ui.calls).toHaveLength(0);
  expect(ui.actions.some(c => c.action === 'resume')).toBeFalse();
  expect(byId('task-resume')).toBeTruthy();
  expect(byId('task-details')!.textContent).toContain('已暂停');
});

test('长目标保留全文，前台核对发现外部变更时作废确认并保留用户编辑', async () => {
  let current = { ...native, objective: 'x'.repeat(4000), tokenBudget: null };
  const ui = setup(() => ({ native: current }));
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  expect((byId('task-objective') as unknown as HTMLTextAreaElement).value).toHaveLength(4000);
  expect(byId('task-form')!.textContent).toContain('已保留完整原文');
  expect(byId('native-goal')!.textContent).toContain('未设置');
  await click(byId('task-submit'));
  expect(byId('task-confirm')).toBeNull();
  await fill(byId('task-objective'), '保持我的文本');
  await click(byId('task-submit'));
  current = { ...current, objective: '另一个设备修改了原目标', stamp: 'b'.repeat(64) };
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(byId('task-confirm-confirm')!.disabled).toBeTrue();
  expect(byId('task-confirm')!.textContent).toContain('已变化');
  expect((byId('task-objective') as unknown as HTMLTextAreaElement).value).toBe('保持我的文本');
  expect(ui.actions.map(c => c.action)).toEqual(['inspect', 'inspect']);
});

test('连接代次变化后旧目标回执无效，持有旧确认也不能接管', async () => {
  const gate = Promise.withResolvers<Reply>();
  let reads = 0;
  const ui = setup(() => ++reads === 1 ? gate.promise : { native });
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  expect(byId('task-submit')!.disabled).toBeTrue();
  const reconnect = async () => {
    ui.client.liveGeneration++;
    await act(async () => store.setState({ connection: { ...clean.connection, status: 'idle' } }));
    await act(async () => store.setState({ connection: { ...clean.connection, status: 'open' } }));
  };
  await reconnect();
  await act(async () => gate.resolve({ native: null }));
  expect(byId('native-goal')).toBeTruthy();
  await click(byId('task-submit'));
  await reconnect();
  expect(byId('task-confirm-confirm')!.disabled).toBeTrue();
  expect(ui.actions.map(c => c.action)).toEqual(['inspect', 'inspect', 'inspect']);
});

test('旧 Agent 未返回目标或核对失败不能当作空目标，用户可重试', async () => {
  let attempts = 0;
  const ui = setup(() => {
    if (++attempts === 1) return {};
    if (attempts === 2) throw Error('暂时无法连接 Codex');
    return { native: null };
  });
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  expect(byId('task-form')!.textContent).toContain('未返回原生目标');
  expect(byId('task-submit')!.disabled).toBeTrue();
  await click(byId('task-inspect'));
  expect(byId('task-form')!.textContent).toContain('暂时无法连接 Codex');
  expect(byId('task-submit')!.disabled).toBeTrue();
  await click(byId('task-inspect'));
  expect(byId('task-submit')!.disabled).toBeFalse();
  expect(ui.actions.every(c => c.action === 'inspect')).toBeTrue();
});

test('原目标被另一进程修改导致接管失败，重新读取状态但不会重发写操作', async () => {
  let current = native;
  const ui = setup(cmd => {
    if (cmd.action === 'start') {
      current = { ...native, stamp: 'c'.repeat(64), objective: '外部目标' };
      throw Error('原生目标已变化，请刷新后重新确认');
    }
    return { native: current };
  });
  await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
  await click(byId('task-submit'));
  await click(byId('task-confirm-confirm'));
  expect(byId('task-form')!.textContent).toContain('原生目标已变化');
  expect(byId('native-goal')!.textContent).toContain('外部目标');
  expect(ui.actions.map(c => c.action)).toEqual(['inspect', 'start', 'inspect']);
});

test('选择用户主目录、上级、根目录或最终解析到主目录时不会先创建普通会话', async () => {
  const home = '/synthetic/user';
  const ui = setup(() => ({}), { home, resolved: home });
  for (const path of ['~', '/', '/synthetic', home, home + '/.']) {
    await ui.render(<TaskForm machineId={machineId} cwd={path} engine={engine} initial={initial}
      onSuccess={() => {}} onCancel={() => {}} />);
    expect(byId('task-submit')!.disabled).toBeTrue();
    expect(byId('task-form')!.textContent).toContain('具体项目目录');
  }
  await ui.render(<TaskForm machineId={machineId} cwd={cwd} engine={engine} initial={initial}
    onSuccess={() => {}} onCancel={() => {}} />);
  await click(byId('task-submit'));
  expect(byId('task-confirm')).toBeNull();
  expect(ui.calls).toHaveLength(0);
  expect(ui.actions).toHaveLength(0);
});

test('前台提醒区分受阻、待验收和通过，点击直达对应任务详情，未发送的草稿不丢失', async () => {
  const { NoticeToasts } = await import('@/components/banners/NoticeBanners.tsx');
  const { toast } = await import('sonner');
  const task = example({ status: 'passed', report: '目标任务的结果' });
  const h = setup(() => ({ task }));
  const id = 'long_task:machine:' + task.id;
  const notification = () => toast.getToasts().find(t => t.id === id && 'action' in t);
  await h.render(<><textarea defaultValue="已有内容" data-testid="draft" /><NoticeToasts /></>);
  for (const [outcome, type, label] of [
    ['blocked', 'warning', '需要处理'],
    ['review', 'info', '待人工验收'],
    ['passed', 'success', '验收通过'],
  ] as const) {
    await act(async () => {
      store.setState({ notices: [{ id, at: Date.now(), notice: {
        kind: 'long_task', machineId, sessionId, taskId: task.id, outcome, reason: '状态提示 '.repeat(50),
      } }] });
    });
    expect(notification()).toMatchObject({ type, title: 'Synthetic · 长时任务' + label });
    const entry = notification()!;
    expect('description' in entry && String(entry.description).length).toBeLessThan(80);
    expect(store.getState().notices).toHaveLength(0);
  }
  const entry = notification()!;
  if (!('action' in entry) || !entry.action || typeof entry.action !== 'object' || !('onClick' in entry.action)) throw Error('没有查看操作');
  const action = entry.action;
  expect(action.label).toBe('查看任务');
  await act(async () => action.onClick({} as never));
  expect(h.actions).toEqual([{ action: 'get', id: task.id }]);
  expect(byId('task-details')?.textContent).toContain('目标任务的结果');
  expect(byId('draft')?.value).toBe('已有内容');
  expect(document.querySelector('[data-testid="task-details"] a')?.getAttribute('href')).toBe('/s/machine/session');
  toast.dismiss(id);
});

for (const origin of ['new', 'existing'] as const) {
  test(`${origin} 长时表单在键盘缩小可视区域后只滚动当前输入的容器`, async () => {
    const ui = setup(() => ({ native: null }));
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const media = window.matchMedia;
    const viewport = Object.assign(document.createDocumentFragment(), { height: 740, offsetTop: 0, scale: 1 });
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    window.matchMedia = query => {
      const result = media.call(window, query);
      if (query === '(pointer: coarse)' || query === '(orientation: landscape)')
        Object.defineProperty(result, 'matches', { value: true });
      return result;
    };
    try {
      if (origin === 'new') {
        await ui.render(<NewSessionSheet open onOpenChange={() => {}} />);
        await click(byId('ns-long-task'));
      } else {
        await ui.render(<TaskSheet machineId={machineId} session={session} close={() => {}} />);
      }
      const input = byId('task-objective')!;
      const outer = byId(origin === 'new' ? 'new-session-sheet' : 'task-sheet')!;
      const scroll = origin === 'new' ? outer : outer.querySelector<HTMLElement>('.overflow-y-auto')!;
      const top = origin === 'new' ? 171 : 240;
      let bottom = 728;
      let height = 96;
      const box = (top: number, end: number) => ({ top, bottom: end, height: end - top }) as DOMRect;
      scroll.getBoundingClientRect = () => box(top, bottom);
      input.getBoundingClientRect = () => {
        const y = 437 - scroll.scrollTop;
        return box(y, y + Math.min(height, parseFloat(input.style.maxHeight) || height));
      };
      await act(async () => input.focus());
      await frame();
      expect(scroll.scrollTop).toBe(0);
      // Safari can pan as it resizes. The sheet can extend behind the keyboard toolbar.
      Object.assign(viewport, { height: 377, offsetTop: 211 });
      bottom = 503;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      expect(input.getBoundingClientRect().bottom).toBeLessThanOrEqual(377);
      expect(input.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
      if (origin === 'existing') expect(outer.scrollTop).toBe(0);
      const position = scroll.scrollTop;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      expect(scroll.scrollTop).toBe(position);
      // A long, auto-growing textarea must allow internal caret scrolling.
      height = 256;
      await fill(input, 'long objective '.repeat(90));
      await frame();
      expect(input.getBoundingClientRect().bottom).toBeLessThanOrEqual(377);
      expect(input.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
      expect(input.style.maxHeight).not.toBe('');
      scroll.scrollTop = 0;
      viewport.scale = 1.5;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      expect(scroll.scrollTop).toBe(0);
      expect(input.style.maxHeight).toBe('');
      viewport.scale = 1;
      // During a rotation Safari can temporarily report a negative height.
      const { toast } = await import('sonner');
      const hint = () => toast.getToasts().find(t => t.id === 'task-keyboard-space');
      viewport.height = -12;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      viewport.height = 377;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      await Bun.sleep(560);
      expect(document.activeElement === input).toBe(true);
      expect(hint()).toBeUndefined();
      // Reduce margins when the visible scroll area still fits one full line.
      viewport.height = top + 48;
      viewport.dispatchEvent(new Event('resize'));
      await frame();
      expect(input.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(input.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewport.height);
      // With the tab bar and software keyboard there may be no room for a line.
      viewport.height = origin === 'new' ? -12 : top + 40;
      viewport.dispatchEvent(new Event('resize'));
      await act(async () => {
        await frame();
        await Bun.sleep(220);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await Bun.sleep(380);
      });
      expect(document.activeElement === input).toBe(false);
      const message = hint();
      expect(message && 'title' in message && message.title).toContain('竖屏');
      toast.dismiss('task-keyboard-space');
      expect(input.value).toBe('long objective '.repeat(90));
      expect(input.style.maxHeight).toBe('');
      expect(ui.actions).toEqual(origin === 'existing' ? [{ action: 'inspect', sessionId }] : []);
    } finally {
      window.matchMedia = media;
      if (original) Object.defineProperty(window, 'visualViewport', original);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  });
}
