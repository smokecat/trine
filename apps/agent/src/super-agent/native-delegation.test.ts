import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentToClientEvent, LongTask, PermissionMode } from '@trine/core';
import { loadAgentConfig } from '../app/config.ts';
import { Router, type RouterDeps } from '../app/router.ts';
import type { SessionParams } from '../app/state.ts';
import type { CodexGoal, CodexGoalEvent, GoalActivation, GoalPatch } from '../engine/codex/goal.ts';
import { CODEX_MODES, isCodexMode, legacyFromMode } from '../engine/codex/modes.ts';
import { createTasks, pairingOwner } from '../long-task/host.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { NativeDelegation } from './native-delegation.ts';
import { NativeWorkspace } from './native-workspace.ts';
import { NativeProjects } from './native-project.ts';
import type { NativeScope } from './native-tool.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

class GoalSession {
  state = 'idle';
  hasProcess = true;
  queueLength = 0;
  bgRunningCount = 0;
  goal: CodexGoal | null = null;
  readonly writes: GoalPatch[] = [];
  resumes = 0;
  readonly listeners = new Set<(event: CodexGoalEvent) => void>();
  readonly permissions = { snapshot: () => [] };
  permissionMode: PermissionMode = 'default';
  effort?: string;
  constructor(readonly sessionId: string, private cwd: string, private engineMode: string) {}
  meta() { return { cwd: this.cwd, engineMode: this.engineMode }; }
  async getGoal() { return this.goal; }
  async reconcileGoal() { return this.goal; }
  async setModel() {}
  async setEffort(e?: string) { this.effort = e; }
  async setPermissionMode(p: PermissionMode, mode: string) { this.permissionMode = p; this.engineMode = mode; }
  async setGoal(patch: GoalPatch, _: string, activation: GoalActivation) {
    activation.check?.();
    this.writes.push(patch);
    this.goal = { threadId: this.sessionId, objective: '', status: 'active', tokensUsed: 0,
      timeUsedSeconds: 0, createdAt: 100, updatedAt: 100, tokenBudget: null, ...this.goal, ...patch };
    return this.goal;
  }
  async recoverGoal(activation: GoalActivation) { activation.check?.(); this.resumes++; return this.goal; }
  async fenceGoal() { this.state = 'idle'; }
  async pauseGoal() { if (this.goal?.status === 'active') this.goal.status = 'paused'; }
  async clearGoal() { this.goal = null; return true; }
  observeGoal(fn: (event: CodexGoalEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  update(status: CodexGoal['status'], tokensUsed: number) {
    Object.assign(this.goal!, { status, tokensUsed });
    for (const notify of this.listeners) notify({ type: 'goal', goal: this.goal });
  }
}

// Exercise the project tools, real Router chains, pairing checks, LongTasks
// host, persistent stores and verifier. Only the Codex process and transport
// are simulated. No command checks, accounts, network or production home.
async function harness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trine-native-goal-')));
  const cwd = join(root, 'project'), home = join(root, 'home');
  mkdirSync(cwd); mkdirSync(home);
  const phone = { deviceId: 'phone', pairedAt: 123, boxPubKey: 'box-one', signPubKey: 'sign-one' };
  const desktop = { deviceId: 'desktop', pairedAt: 124, boxPubKey: 'box-two', signPubKey: 'sign-two' };
  const peers = [phone, desktop];
  const sessions = new Map<string, GoalSession>();
  const saved = new Map<string, SessionParams>();
  const events: { event: AgentToClientEvent; to?: string }[] = [];
  let now = 1_800_000_000_000;
  const flags = { online: true, enabled: true, available: true, loseReceipt: false, readError: false, busy: false };
  const state = {
    rememberSession(id: string, params: SessionParams) { saved.set(id, params); },
    sessionParams: (id: string) => saved.get(id), pendingRewind: () => undefined,
    updateSession: (id: string, change: Partial<SessionParams>) => Object.assign(saved.get(id)!, change),
    flushSession: async () => {},
  };
  const manager = {
    makeRoom: async () => {}, get: (id: string) => sessions.get(id),
    acquire(p: { sessionId: string; cwd: string; engineMode: string }) {
      sessions.set(p.sessionId, new GoalSession(p.sessionId, p.cwd, p.engineMode));
    },
  };
  const codex = {
    async startThread(p: { model: string; engineMode: string }) {
      if (flags.busy) throw Error('session capacity');
      if (!isCodexMode(p.engineMode)) throw Error('invalid mode');
      return { threadId: randomUUID(), model: p.model, engineMode: p.engineMode,
        permissionMode: legacyFromMode(p.engineMode) };
    },
    summary: () => ({ available: true, modes: CODEX_MODES }),
    ensureGoalCatalog: async () => {}, effortsOf: () => undefined,
  };
  const emitter = {
    emit(event: AgentToClientEvent, _id: unknown, target?: { to?: string }) {
      events.push({ event, to: target?.to });
      return { written: flags.online };
    },
  };
  const router = new Router({
    state, manager, emitter, codexEngine: codex,
    flags: { isDeleted: () => false, archivedAt: () => undefined },
  } as unknown as RouterDeps);
  const create = () => {
    const db = new Database(join(home, 'native.db'), { create: true, strict: true });
    const projects = new NativeProjects(db, { root: cwd }, {}, { home });
    const delegation = new NativeDelegation(db, projects, {
      enabled: () => flags.enabled, available: () => flags.available, tokenBudget: 4000, maxMinutes: 15,
      read: id => {
        if (flags.readError) throw Error('read outage');
        return router.tasks?.read(id);
      },
      command: async (...args) => {
        const response = await router.nativeTask(...args);
        if (flags.loseReceipt) throw Error('reply dropped');
        return response;
      },
    });
    router.nativeAuthorized = owner => delegation.authorized(owner);
    router.tasks = createTasks({
      router, state, manager, codex, emitter, config: { home, codexBin: 'missing-test-codec' }, now: () => now,
      node: {
        machineId: 'machine', get online() { return flags.online; },
        recipients: { list: () => peers, get size() { return peers.length; } },
      },
    } as unknown as Parameters<typeof createTasks>[0]);
    return { db, projects, delegation };
  };
  let storage = create();
  const close = () => { router.tasks!.close(); storage.db.close(); };
  cleanup.push(() => { close(); rmSync(root, { recursive: true }); });
  const scope: NativeScope = {
    topicId: randomUUID(), runId: randomUUID(), callId: randomUUID(), owner: pairingOwner(phone),
    readOnly: false, signal: new AbortController().signal, guard() {}, bind(id) { scope.projectId = id; },
  };
  async function call<T = unknown>(name: string, input: unknown, options: Partial<NativeScope> = {}) {
    const tool = [...storage.projects.tools(), ...storage.delegation.tools()].find(t => t.name === name)!;
    return await tool.run(input, { ...scope, callId: randomUUID(), ...options }) as T;
  }
  await call('project_create', { title: 'Sample', workspace: { kind: 'local', alias: 'root', path: '' } });
  const { task } = await call<{ task: { id: string; revision: number } }>('task_create',
    { title: 'Sample deliverable', objective: 'Write the agreed sample.' });
  const list = () => storage.delegation.list(scope.topicId, scope.projectId);
  type View = ReturnType<typeof list>[number];
  const start = (options: object = {}) =>
    call<View>('long_start', { taskId: task.id, taskRevision: task.revision, autoResume: true, ...options });
  const view = () => list()[0]!;
  const current = () => router.tasks!.read(view().id)!;
  const session = () => sessions.get(current().sessionId)!;
  const control = (action: string, extra = {}, opts: Partial<NativeScope> = {}) =>
    call<View>('long_' + action, { id: view().id, revision: view().revision, ...extra }, opts);
  async function tick(ms = 1000) {
    now += ms;
    router.tasks!.tick();
    await router.idle();
  }
  async function finish(tokensUsed: number, status: LongTask['status']) {
    session().update('complete', tokensUsed);
    await router.idle();
    const until = Date.now() + 2000;
    while (view().status === 'verifying' && Date.now() < until) await Bun.sleep(2);
    await router.idle();
    expect(view().status).toBe(status);
  }
  return { root, cwd, storage, task, flags, call, start, view, current, session, sessions, control,
    list, events, scope, router, desktop, tick, finish, revoke() { peers.shift(); },
    async restart(disabled = false) {
      close();
      storage = create();
      if (disabled) router.nativeAuthorized = undefined;
      router.tasks!.recover();
      await router.idle();
    },
  };
}

test('registration is not a launch, duplicate delivery and missing start receipt produce one durable attempt', async () => {
  const h = await harness();
  expect(h.list()).toEqual([]);
  expect(h.sessions.size).toBe(0);
  h.flags.loseReceipt = true;
  const [started, raced] = await Promise.all([h.start(), h.start()]);
  expect(raced.id).toBe(started.id);
  expect(h.storage.delegation.list(h.scope.topicId, undefined)).toEqual([]);
  expect(h.storage.delegation.list(randomUUID(), h.scope.projectId)).toEqual([]);
  expect(started.status).toBe('running');
  expect(started.taskId).toBe(h.task.id);
  expect(h.current().topicId).toBe(h.scope.topicId);
  expect(h.current().cwd).toBe(h.cwd);
  expect(h.current().spec.engineMode).toBe('workspace-unattended');
  expect(h.session().writes[0]?.objective).toContain('Write the agreed sample.');
  h.flags.readError = true;
  expect(h.view().status).toBe('unconfirmed');
  h.flags.readError = false;
  await h.restart();
  expect((await h.start()).id).toBe(started.id);
  expect(h.session().resumes).toBe(1);
  expect(h.session().writes).toHaveLength(1);
  expect(h.sessions.size).toBe(1);
  await expect(h.start({ constraints: 'Change the plan' })).rejects.toThrow('已委派');
  await expect(h.call('long_status', { id: started.id }, { topicId: randomUUID() })).rejects.toThrow('没有');
  await expect(h.call('long_status', { id: started.id }, { projectId: randomUUID() })).rejects.toThrow('没有');
});

test('failed file verification feeds a repair, both peers get a single final notice after reconnect', async () => {
  const h = await harness();
  const hash = createHash('sha256').update('agreed').digest('hex');
  const { id } = await h.start({ checks: [{ type: 'file', path: 'sample.txt', sha256: hash }] });
  writeFileSync(join(h.cwd, 'sample.txt'), 'wrong');
  await h.finish(40, 'running');
  expect(h.session().writes[1]?.objective).toContain('独立验收未通过');
  expect(h.current().verifications[0]?.status).toBe('failed');
  expect(h.current().retries).toBe(1);
  h.flags.online = false;
  writeFileSync(join(h.cwd, 'sample.txt'), 'agreed');
  await h.finish(80, 'passed');
  expect(h.events.filter(x => x.event.type === 'longTask.notice' && x.event.outcome === 'passed')).toHaveLength(0);
  h.flags.online = true;
  h.router.tasks!.flushNotices();
  h.router.tasks!.flushNotices();
  expect(h.events.filter(x => x.event.type === 'longTask.notice' && x.event.outcome === 'passed')
    .map(x => x.to)).toEqual(['phone', 'desktop']);
  await h.restart();
  const result = await h.call<{ acceptance: string; evidence: { status: string }[] }>('long_status', { id }, { readOnly: true });
  expect(result.acceptance).toBe('verified');
  expect(result.evidence.map(e => e.status)).toEqual(['failed', 'passed']);
  expect(h.view().tokensUsed).toBe(80);
});

test('pause, supplement and resume use current revisions and cannot widen an edited authority', async () => {
  const h = await harness();
  const initial = await h.start({ constraints: 'Offline only.' });
  const changed = { id: h.task.id, revision: 1, title: 'New', objective: 'Replacement' };
  await expect(h.call('task_edit', changed)).rejects.toThrow('委派');
  await expect(h.control('edit', { text: 'Add notes' })).rejects.toThrow('暂停');
  expect((await h.control('pause')).status).toBe('paused');
  await expect(h.control('resume', { revision: initial.revision })).rejects.toThrow('版本');
  await h.control('edit', { text: 'Add notes' });
  const resumed = await h.control('resume', {}, { owner: pairingOwner(h.desktop) });
  expect(resumed.status).toBe('running');
  expect(h.session().writes[1]?.objective).toContain('Offline only.\nAdd notes');
  await h.control('pause');
  const { id, revision, spec } = h.current();
  const edit = await h.router.taskCommand({ action: 'edit', id, revision, spec: { ...spec, engineMode: 'full' } },
    pairingOwner(h.desktop));
  expect(edit.ok).toBe(true);
  await expect(h.control('resume')).rejects.toThrow('人工核对');
  expect((await h.control('cancel')).status).toBe('cancelled');
  expect(h.session().goal).toBeNull();
  await h.call('task_edit', changed);
  await expect(h.start()).rejects.toThrow('任务');
});

test('manual verdict requires explicit approval at the current review revision', async () => {
  const h = await harness();
  const { id } = await h.start({ checks: [] });
  await h.finish(10, 'review');
  await expect(h.control('accept')).rejects.toThrow('明确确认');
  expect(h.view().status).toBe('review');
  expect((await h.control('accept', {}, { approved: true })).status).toBe('accepted');
  expect(await h.call('long_status', { id })).toMatchObject({ acceptance: 'manual' });
});

test('unavailable engine preserves registration, invalid grants and stale requests never create a session', async () => {
  const h = await harness();
  h.flags.available = false;
  await expect(h.start()).rejects.toThrow('暂不可用');
  h.flags.available = true;
  await expect(h.start({ engineMode: 'full' })).rejects.toThrow('权限');
  await expect(h.start({ taskRevision: 2 })).rejects.toThrow('版本');
  await expect(h.start({ tokenBudget: 4001 })).rejects.toThrow('预算');
  await expect(h.start({ maxMinutes: 16 })).rejects.toThrow('时限');
  h.scope.readOnly = true;
  await expect(h.start()).rejects.toThrow('委派权限');
  expect(h.sessions.size).toBe(0);
  h.scope.readOnly = false;
  expect((await h.start()).status).toBe('running');
  const { task } = await h.call<{ task: { id: string } }>('task_create', { title: 'Second', objective: 'Second item' });
  await expect(h.start({ taskId: task.id })).rejects.toThrow('目录已有');
  expect(h.list()).toHaveLength(1);
  expect(h.sessions.size).toBe(1);
  expect(h.session().writes).toHaveLength(1);
});

test('revoke while active pauses without silently transferring authority, disabled module cannot recover', async () => {
  const h = await harness();
  await h.start();
  h.revoke();
  await h.tick();
  expect(h.view().status).toBe('blocked');
  expect(h.session().goal?.status).toBe('paused');
  await expect(h.control('resume')).rejects.toThrow('授权');
  await h.control('resume', {}, { owner: pairingOwner(h.desktop) });
  await h.restart(true);
  expect(h.session().resumes).toBe(0);
  expect(h.view().status).toBe('blocked');
  expect(h.session().goal?.status).toBe('paused');
});

test('goal budget, quota, and deadline limits are reported separately', async () => {
  const h = await harness();
  await h.start({ tokenBudget: 30 });
  h.session().update('budgetLimited', 31);
  await h.router.idle();
  expect(h.view()).toMatchObject({ tokensUsed: 31, status: 'limited' });
  await expect(h.control('resume')).rejects.toThrow('预算');
  const quota = await harness();
  await quota.start();
  quota.session().update('usageLimited', 1);
  await quota.router.idle();
  expect(quota.view().status).toBe('limited');
  expect(quota.view().reason).toContain('额度');
  const expired = await harness();
  await expired.start({ maxMinutes: 1 });
  await expired.tick(61_000);
  expect(expired.view().reason).toContain('时间');
  expect(expired.session().goal?.status).toBe('paused');
});

test('thread allocation failure is retryable and does not leave an unconfirmed project lock', async () => {
  const h = await harness();
  h.flags.busy = true;
  await expect(h.start()).rejects.toThrow('尚未提交');
  expect(h.list()).toEqual([]);
  h.flags.busy = false;
  await h.restart();
  expect((await h.start()).status).toBe('running');
  expect(h.sessions.size).toBe(1);
});

test('controller previews disclose the exact delegation and reject a workspace edit before a second device approves', async () => {
  const h = await harness();
  const { db, projects, delegation } = h.storage;
  const engine = { engine: 'codex' as const, model: 'example' };
  const controller = new NativeController(db, {
    policy: NativePolicySchema.parse({ version: 1, pairedAccess: true, engines: [engine],
      confirm: ['long_start'], longTasks: { tokenBudget: 4000, maxMinutes: 15 } }),
    enabled: () => true,
    projects: () => projects.list(), tools: delegation.tools(),
    tasks: (topic, project) => delegation.list(topic, project),
    engine: {
      quota: () => 'available',
      run: async call => {
        const { challenge, untrustedReceipt } = JSON.parse(call.prompt.split('\n').at(-1)!);
        if (untrustedReceipt) return { text: untrustedReceipt.ok ? 'Read status.' : 'Inspect changed scope.' };
        call.bind(call.sessionId ?? randomUUID());
        return { text: JSON.stringify({ trine: { challenge, id: 'dispatch', tool: 'long_start',
          args: { taskId: h.task.id, taskRevision: 1 } } }) };
      },
    },
  });
  cleanup.push(() => controller.close());
  const { topicId, projectId, owner } = h.scope;
  const enabled = () => true;
  const read = () => controller.handle({ type: 'view', topicId, projectId }, owner, enabled);
  for (const changed of [true, false]) {
    controller.handle({ type: 'send', text: 'Delegate sample.', controller: engine, access: 'auto', workers: [],
      revision: read().revision, topicId, projectId, commandId: randomUUID(), expires: Date.now() + 20000 }, owner, enabled);
    await Bun.sleep(1);
    const snapshot = read();
    const pending = snapshot.run!.pending!;
    expect(pending.kind).toBe('approval');
    const { preview } = JSON.parse(pending.question);
    expect(preview).toMatchObject({
      engine: 'codex', project: { workspace: { alias: 'root', path: changed ? '' : 'another' } },
      spec: { objective: 'Write the agreed sample.', tokenBudget: 4000, maxMinutes: 15 },
    });
    if (changed) {
      mkdirSync(join(h.cwd, 'another'));
      await h.call('project_edit', { revision: 1, title: 'Sample',
        workspace: { kind: 'local', alias: 'root', path: 'another' } });
    }
    controller.handle({
      type: 'answer', topicId, projectId, revision: snapshot.revision, runId: snapshot.run!.id, ticket: pending.ticket,
      commandId: randomUUID(), expires: Date.now() + 20000, answer: true,
    }, pairingOwner(h.desktop), enabled);
    const until = Date.now() + 2000;
    while (controller.busy && Date.now() < until) await Bun.sleep(2);
    expect(read().run!.status).toBe('answered');
    expect(h.sessions.size).toBe(changed ? 0 : 1);
    const receipt = JSON.parse(read().events.filter(e => e.kind === 'receipt').at(-1)!.text);
    expect(receipt.ok).toBe(!changed);
    if (changed) {
      expect(receipt.value).toContain('审批期间');
      expect(read().tasks).toEqual([]);
    } else {
      expect(read().tasks[0]?.status).toBe('running');
      expect(h.current().cwd).toBe(join(h.cwd, 'another'));
    }
  }
});

test('a control reply lost after pause is reconciled by reading, never by resending a mutation', async () => {
  const h = await harness();
  const { id, revision } = await h.start();
  h.flags.loseReceipt = true;
  await expect(h.control('pause')).rejects.toThrow('回执未确认');
  const observation = await h.call('long_status', { id });
  expect(observation).toMatchObject({ status: 'paused', acceptance: 'pending' });
  await expect(h.control('pause', { revision })).rejects.toThrow('版本');
  await h.restart();
  expect(h.session().writes).toHaveLength(1);
  expect(h.session().resumes).toBe(0);
  expect(h.view().status).toBe('paused');
});

test('revocation at dispatch and policy changes during execution cannot grant new work', async () => {
  const h = await harness();
  h.revoke();
  await expect(h.start()).rejects.toThrow('授权');
  expect(h.sessions.size).toBe(0);
  h.scope.owner = pairingOwner(h.desktop);
  await h.start();
  h.flags.enabled = false;
  await h.tick();
  expect(h.view().status).toBe('blocked');
  expect(h.session().goal?.status).toBe('paused');
  await h.restart();
  expect(h.session().resumes).toBe(0);
  expect(h.session().writes).toHaveLength(1);
});

test('native registration delegates from a different controller and grant removal stops the ordinary Codex goal', async () => {
  const h = await harness();
  const machine = 'synthetic', home = join(h.root, 'home'), path = join(home, 'grant.json');
  const config = loadAgentConfig(['--server', 'http://localhost', '--home', home],
    { TRINE_SUPER_NATIVE: path, TRINE_ENGINES: 'claude,codex' });
  const engine = { engine: 'claude' as const, model: 'example' };
  const grant = { version: 1, pairedAccess: true, engines: [engine], roots: { source: h.cwd }, confirm: [],
    longTasks: { tokenBudget: 700, maxMinutes: 10 } };
  writeFileSync(path, JSON.stringify(grant), { mode: 0o600 });
  const workspace = new NativeWorkspace({
    machine, config, router: h.router, available: () => true,
    engine: {
      quota: () => 'unknown',
      run: async call => {
        call.bind(call.sessionId ?? randomUUID());
        const { challenge, untrustedReceipt: last } = JSON.parse(call.prompt.split('\n').at(-1)!);
        const issue = (name: string, args: unknown) => ({ text: JSON.stringify({
          trine: { challenge, id: name, tool: name, args },
        }) });
        if (!last) return issue('project_create', { title: 'Isolated', workspace: {
          kind: 'local', alias: 'source', path: '',
        } });
        if (last.tool === 'project_create') return issue('task_create', {
          title: 'Isolated work', objective: 'Prepare a sample.',
        });
        if (last.tool === 'task_create') return issue('long_start', {
          taskId: last.value.task.id, taskRevision: last.value.task.revision, autoResume: true,
        });
        return { text: 'Inspect ledger.' };
      },
    },
  }, randomUUID(), () => true);
  cleanup.push(() => workspace.close());
  const { topicId, owner } = h.scope;
  const active = () => true;
  workspace.controller.handle({
    type: 'send', topicId, controller: engine, revision: 0, text: 'Register and delegate.',
    workers: [], access: 'auto', commandId: randomUUID(), expires: Date.now() + 20000,
  }, owner, active);
  const until = Date.now() + 2000;
  while (workspace.controller.busy && Date.now() < until) await Bun.sleep(2);
  const view = workspace.controller.handle({ type: 'view', topicId, latest: true }, owner, active);
  expect(view.run?.status).toBe('answered');
  expect(view.tasks).toHaveLength(1);
  const attempt = view.tasks[0]!;
  expect(h.router.tasks!.read(attempt.id)).toMatchObject({
    status: 'running', tokenBudget: 700, spec: { maxMinutes: 10, objective: 'Prepare a sample.' },
  });
  expect(h.sessions.get(attempt.sessionId!)?.goal?.status).toBe('active');
  writeFileSync(path, JSON.stringify({ ...grant, longTasks: undefined }));
  expect(workspace.valid()).toBe(false);
  await h.tick();
  expect(h.router.tasks!.read(attempt.id)?.status).toBe('blocked');
  expect(h.sessions.get(attempt.sessionId!)?.goal?.status).toBe('paused');
});
