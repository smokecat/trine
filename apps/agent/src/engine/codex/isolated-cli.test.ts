import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventBody } from '../../bridge/types.ts';
import type { CodexGoalEvent } from './goal.ts';
import { CodexEngine } from './engine.ts';
import { createIsolatedCodex } from './isolated-cli.fixture.ts';

const bin = process.env['TRINE_TEST_CODEX_BIN'];

async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${label}`);
    await Bun.sleep(10);
  }
}

// Explicit opt-in with the path to a real binary. Account, project and model calls are isolated.
test.skipIf(!bin)('Codex CLI · Persistent, native continuation, pause, restart and completion', async () => {
  const observed: boolean[] = [];
  const events: EventBody[] = [];
  const signals: CodexGoalEvent[] = [];
  const gates = [Promise.withResolvers<string>(), Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const fixture = await createIsolatedCodex(bin!, async ({ index, body }) => {
    observed.push(JSON.stringify(body).includes('<persistent_mode>'));
    if (index <= gates.length) return gates[index - 1]!.promise;
    if (index === 4) return { command: 'printf synthetic > outcome.txt' };
    if (index === 7) return 'repair in progress';
    if (index === 5 || index === 8) return { goal: 'complete' };
    return 'final report';
  });
  const engine = new CodexEngine({ spawn: fixture.spawn });
  try {
    await engine.refresh();
    expect(engine.supportsGoals).toBe(true);
    const model = engine.summary().models?.find((m) => m.efforts?.includes('persistent'))?.id;
    if (!model) throw new Error('No model advertises Persistent in this CLI');
    const opts = { model, cwd: fixture.cwd, effort: 'persistent', engineMode: 'workspace-unattended' };
    const { threadId } = await engine.startThread(opts);
    const session = engine.createSession({
      ...opts, sessionId: threadId, permissionMode: 'default', emit: (event) => events.push(event),
    });
    session.observeGoal((event) => signals.push(event));
    expect(await session.getGoal()).toBeNull();
    await session.setGoal({ objective: 'Finish the fixture', status: 'active', tokenBudget: 1000 }, 'user');
    await until(() => observed.length === 1, 'first autonomous turn');
    expect(session.state).toBe('running');
    gates[0]!.resolve('first report');
    await until(() => observed.length === 2, 'second autonomous turn');
    expect(session.state).toBe('running');
    expect(events.filter((e) => e.type === 'run.state' && e.state === 'idle')).toHaveLength(0);
    await session.pauseGoal('user');
    await until(() => session.state === 'stopped', 'interrupt');
    expect((await session.getGoal())?.status).toBe('paused');
    gates[1]!.resolve('interrupted');
    await session.setGoal({ status: 'active' }, 'user');
    await until(() => observed.length === 3, 'resumed work');
    await engine.restartProcess();
    expect(session.hasProcess).toBe(false);
    expect((await session.getGoal())?.status).toBe('active');
    gates[2]!.resolve('interrupted');
    await session.recoverGoal();
    await until(() => session.state === 'idle', 'completion');
    expect(readFileSync(join(fixture.cwd, 'outcome.txt'), 'utf8')).toBe('synthetic');
    expect(observed).toEqual([true, true, true, true, true, true]);
    expect(signals.filter((s) => s.type === 'exit')).toHaveLength(1);
    const goal = await session.getGoal();
    expect(goal?.status).toBe('complete');
    expect(goal?.tokensUsed).toBeGreaterThanOrEqual(100);
    const reopened = await session.setGoal({ status: 'active', objective: 'Repair after verification', tokenBudget: 1000 }, 'automatic');
    expect(reopened.tokensUsed).toBe(goal!.tokensUsed);
    expect(reopened.timeUsedSeconds).toBe(goal!.timeUsedSeconds);
    expect(reopened.createdAt).toBe(goal!.createdAt);
    await until(() => session.state === 'idle', 'repair report');
    const repaired = await session.getGoal();
    expect(repaired?.status).toBe('complete');
    expect(observed).toHaveLength(9);
    // 收尾调用可能不计入 Goal；独立的进展轮应计入，不能按 Responses 请求数推算原生用量。
    expect(repaired?.tokensUsed).toBeGreaterThan(goal!.tokensUsed);
    expect(await session.clearGoal('user')).toBe(true);
    expect(await session.getGoal()).toBeNull();
    await session.close();
  } finally {
    for (const g of gates) g.resolve('');
    engine.dispose();
    await fixture.close();
  }
}, 60_000);

test.skipIf(!bin)('Codex CLI · budget may be exceeded at the end of the last turn, changing mode and effort works', async () => {
  const events: EventBody[] = [];
  const seen: unknown[] = [];
  const fixture = await createIsolatedCodex(bin!, ({ body }) => {
    seen.push(body);
    return 'partial';
  });
  const engine = new CodexEngine({ spawn: fixture.spawn });
  try {
    await engine.refresh();
    const model = engine.summary().models?.find((m) => m.efforts?.includes('persistent'))?.id;
    if (!model) throw new Error('No model advertises Persistent in this CLI');
    const opts = { model, cwd: fixture.cwd, engineMode: 'workspace' };
    const { threadId } = await engine.startThread(opts);
    const session = engine.createSession({
      ...opts, sessionId: threadId, permissionMode: 'default', emit: (event) => events.push(event),
    });
    await session.setPermissionMode('default', 'workspace-unattended');
    await session.setEffort('persistent');
    await session.setGoal({ objective: 'Test a synthetic budget', status: 'active', tokenBudget: 75 }, 'user');
    await until(() => session.state === 'idle', 'budget stop');
    expect(await session.getGoal()).toMatchObject({ status: 'budgetLimited', tokenBudget: 75, tokensUsed: 100 });
    expect(seen.length).toBe(2);
    expect(seen.every((s) => JSON.stringify(s).includes('<persistent_mode>'))).toBe(true);
    expect(events.filter((e) => e.type === 'run.done')).toHaveLength(2);
    expect(await session.clearGoal('user')).toBe(true);
    await session.setEffort(undefined);
    session.send('message', 'ordinary input');
    await until(() => session.state === 'idle', 'ordinary turn');
    expect(events.filter((e) => e.type === 'run.done')).toHaveLength(3);
    expect(seen.length).toBe(3);
    await session.close();
  } finally {
    engine.dispose();
    await fixture.close();
  }
}, 45_000);

test.skipIf(!bin)('Codex CLI · manual refusal, isolated auto-review and unattended sandbox refusal', async () => {
  for (const mode of ['workspace', 'workspace-auto-review', 'workspace-unattended']) {
    const events: EventBody[] = [];
    let toolResult = '';
    const fixture = await createIsolatedCodex(bin!, ({ index, body }) => {
      if (index === 1) return { command: 'printf synthetic', escalate: true };
      if (index === 2 && mode === 'workspace-auto-review') {
        return JSON.stringify({ outcome: 'allow', risk_level: 'low', user_authorization: 'high', rationale: 'synthetic' });
      }
      const input = (body as { input?: { type: string; call_id?: string; output?: string }[] }).input;
      toolResult ||= input?.find((i) => i.type === 'function_call_output' && i.call_id === 'call_1')?.output ?? '';
      return 'final';
    });
    const engine = new CodexEngine({ spawn: fixture.spawn });
    try {
      await engine.refresh();
      const opts = { model: 'default', cwd: fixture.cwd, engineMode: mode };
      const { threadId } = await engine.startThread(opts);
      const session = engine.createSession({
        ...opts, sessionId: threadId, permissionMode: 'default', emit: (event) => events.push(event),
      });
      session.send('synthetic', 'Run a harmless synthetic check');
      if (mode === 'workspace') {
        await until(() => session.state === 'waiting_permission', 'manual review');
        const requestId = session.permissions.snapshot()[0]!.requestId;
        expect(session.respondPermission({ requestId, verdict: 'deny' })).toBe(true);
      }
      await until(() => session.state === 'idle', 'manual/auto review completion');
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(mode === 'workspace' ? 1 : 0);
      if (mode === 'workspace-auto-review') {
        expect(events.some((e) => e.type === 'tool.end' && e.resultSummary === '自动审核通过')).toBe(true);
        expect(toolResult).toContain('synthetic');
      } else if (mode === 'workspace-unattended') {
        expect(toolResult).toContain('approval policy is Never');
      } else {
        expect(events.some((e) => e.type === 'tool.end' && e.status === 'error')).toBe(true);
      }
      await session.close();
    } finally {
      engine.dispose();
      await fixture.close();
    }
  }
}, 60_000);

test.skipIf(!bin)('Codex CLI · explicit Persistent turn and ordinary Goal are independent, steer reaches the same thread', async () => {
  const calls: string[] = [];
  const events: EventBody[] = [];
  const gate = Promise.withResolvers<string>();
  const fixture = await createIsolatedCodex(bin!, ({ index, body }) => {
    calls.push(JSON.stringify(body));
    if (index === 1) return 'single reply';
    if (index === 2) return gate.promise;
    if (index === 3) return 'partial';
    if (index === 4) return { goal: 'complete' };
    return 'report';
  });
  const engine = new CodexEngine({ spawn: fixture.spawn });
  try {
    await engine.refresh();
    const model = engine.summary().models?.find((m) => m.efforts?.includes('persistent'))?.id;
    if (!model) throw new Error('No model advertises Persistent in this CLI');
    const opts = { model, cwd: fixture.cwd, engineMode: 'workspace' };
    const { threadId } = await engine.startThread(opts);
    const session = engine.createSession({
      ...opts, sessionId: threadId, permissionMode: 'default', emit: (event) => events.push(event),
    });
    await session.setEffort('persistent');
    session.send('single', 'One reply only');
    await until(() => session.state === 'idle', 'single persistent reply');
    expect(await session.getGoal()).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('<persistent_mode>');
    await session.setEffort('medium');
    await session.setGoal({ status: 'active', objective: 'Continue until done', tokenBudget: 500 }, 'user');
    await until(() => calls.length === 2, 'first ordinary goal turn');
    session.send('additional', 'Also include the synthetic result');
    await until(() => events.some((e) => (e.type === 'input.rejected' || e.type === 'user.message') && e.clientMsgId === 'additional'), 'steer confirmation');
    expect(events.some((e) => e.type === 'user.message' && e.clientMsgId === 'additional')).toBe(true);
    gate.resolve('progress');
    await until(() => session.state === 'idle', 'completion');
    expect((await session.getGoal())?.status).toBe('complete');
    // 旧开发者消息会保留 Persistent 标记，实际新轮次的 reasoning 字段才反映现在的模型设置。
    expect(calls.slice(1).every((c) => JSON.parse(c).reasoning?.effort === 'medium')).toBe(true);
    expect(calls.slice(2).some((c) => c.includes('Also include the synthetic result'))).toBe(true);
    expect(events.filter((e) => e.type === 'run.done').length).toBeGreaterThanOrEqual(3);
    await session.close();
  } finally {
    gate.resolve('');
    engine.dispose();
    await fixture.close();
  }
}, 45_000);

test.skipIf(!bin || !['linux', 'darwin'].includes(process.platform))('Codex CLI · offline pause/clear and resume respect the same cross-process writer lock', async () => {
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const fixture = await createIsolatedCodex(bin!, ({ index }) => {
    calls++;
    return index === 1 ? gate.promise : 'ordinary report';
  });
  const a = new CodexEngine({ spawn: fixture.spawn });
  const b = new CodexEngine({ spawn: fixture.spawn });
  try {
    await a.refresh();
    await b.refresh();
    const opts = { model: 'default', cwd: fixture.cwd, engineMode: 'workspace-unattended' };
    const { threadId } = await a.startThread(opts);
    const common = { ...opts, sessionId: threadId, permissionMode: 'default' as const, emit: () => {} };
    const writer = a.createSession(common);
    const offline = b.createSession({ ...common, resume: true });
    const goal = await writer.setGoal({ objective: 'Hold synthetic writer', status: 'active', tokenBudget: 500 }, 'user');
    await until(() => calls === 1, 'active writer');
    expect((await offline.getGoal())?.status).toBe('active');
    await expect(offline.pauseGoal('automatic', goal)).rejects.toThrow('active writer');
    await expect(offline.pauseGoal('user', goal)).rejects.toThrow('active writer');
    await expect(offline.clearGoal('automatic', goal)).rejects.toThrow('active writer');
    await expect(offline.clearGoal('user', goal)).rejects.toThrow('active writer');
    expect((await writer.getGoal())?.status).toBe('active');
    expect(offline.hasProcess).toBe(false);

    await a.restartProcess();
    gate.resolve('interrupted');
    const release = await b.lockOfflineGoal(threadId);
    try {
      await expect(writer.recoverGoal()).rejects.toThrow('active writer');
    } finally { release(); }
    await writer.fenceGoal();
    await expect(writer.releaseEmptyGoal()).rejects.toThrow('目标已变化');
    await offline.pauseGoal('automatic', goal);
    expect((await writer.getGoal())?.status).toBe('paused');
    expect(await offline.clearGoal('user', goal)).toBe(true);
    expect(await writer.getGoal()).toBeNull();
    await writer.releaseEmptyGoal();
    expect(writer.hasProcess).toBe(false);
    expect(calls).toBe(1);
    expect(offline.hasProcess).toBe(false);
    writer.send('ordinary', 'resume after the offline lock is released');
    await until(() => writer.state === 'idle', 'ordinary turn');
    expect(calls).toBe(2);
    await offline.close();
    await writer.close();
  } finally {
    gate.resolve('');
    a.dispose();
    b.dispose();
    await fixture.close();
  }
}, 45_000);
