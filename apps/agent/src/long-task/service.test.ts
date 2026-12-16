import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LONG_TASK_DEFAULTS, type LongTaskSpec, type LongTaskVerification } from '@trine/core';
import { GoalConflictError, type CodexGoal, type CodexGoalEvent, type GoalActivation, type GoalPatch } from '../engine/codex/goal.ts';
import { TaskStore } from './store.ts';
import { applyTaskEffort, initialMode, returnMode } from './host.ts';
import { LongTasks, type TaskSession } from './service.ts';

const cleanup: (() => void)[] = [];
test('handing back a session never widens an earlier or current permission profile', () => {
  expect(returnMode('read-only', 'full')).toBe('read-only');
  expect(returnMode('full', 'read-only')).toBe('read-only');
  expect(returnMode('workspace', 'full')).toBe('workspace');
  expect(returnMode('workspace', 'workspace-auto-review')).toBe('workspace');
  expect(returnMode('workspace-auto-review', 'workspace-unattended')).toBe('workspace-unattended');
  expect(initialMode({ started: false, engineMode: 'read-only' })).toBe('read-only');
  expect(initialMode({ started: false, engineMode: 'workspace-unattended' })).toBe('workspace-unattended');
  expect(initialMode({ started: false, engineMode: 'full' })).toBe('workspace');
  expect(initialMode({ started: true, engineMode: 'workspace-auto-review' })).toBe('workspace-auto-review');
  expect(initialMode({ started: false, engineMode: 'other' })).toBe('read-only');
});
test('a task requesting default effort cannot silently inherit Persistent when the catalog omits its default', async () => {
  let effort: string | undefined = 'persistent';
  const session = {
    get effort() { return effort; },
    meta: () => ({ effort: 'persistent' } as ReturnType<TaskSession['meta']>),
    setEffort: async () => {},
  };
  await expect(applyTaskEffort(session, undefined, undefined)).rejects.toThrow('Persistent');
  effort = undefined; // The thread itself can also report a previous selection.
  await expect(applyTaskEffort(session, undefined, 'low')).rejects.toThrow('Persistent');
});
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function harness(options: Partial<LongTaskSpec> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'trine-goal-'));
  const db = join(cwd, 'data.sqlite');
  const id = randomUUID(), sessionId = 'codex-test';
  let now = 1_800_000_000_000, active = true, online = true;
  const spec: LongTaskSpec = { ...LONG_TASK_DEFAULTS, objective: 'Produce a sample', autoResume: true,
    checks: [{ type: 'file', path: 'ready' }], ...options };
  const listeners = new Set<(e: CodexGoalEvent) => void>();
  let goal: CodexGoal | null = null;
  const notices: string[] = [], writes: GoalPatch[] = [];
  const restored: string[] = [];
  let resumes = 0, fences = 0, verified = 0;
  let workspaceAllowed = true, settingsMatch = true, writerBusy = false, locked = false, canRestore = true;
  const evidence: LongTaskVerification['results'][] = [];
  const emit = (event: CodexGoalEvent) => { for (const f of listeners) f(event); };
  const session = {
    sessionId, state: 'idle', queueLength: 0, bgRunningCount: 0, hasProcess: true,
    meta: () => ({ cwd }), permissions: { snapshot: () => session.state === 'waiting_permission' ? [{}] : [] },
    observeGoal(f: (e: CodexGoalEvent) => void) { listeners.add(f); return () => listeners.delete(f); },
    async getGoal() { return goal; }, async reconcileGoal() { return goal; },
    async setGoal(patch: GoalPatch, _origin?: string, _guard?: GoalActivation) {
      writes.push(patch);
      goal = { threadId: sessionId, objective: '', status: 'active', tokensUsed: 0, timeUsedSeconds: 0,
        createdAt: 1, updatedAt: 1, tokenBudget: null, ...goal, ...patch };
      return goal;
    },
    async recoverGoal(_guard?: GoalActivation) { resumes++; return goal; },
    async fenceGoal() { fences++; this.state = 'idle'; },
    async releaseEmptyGoal() { if (goal) throw Error('Goal exists'); },
    async pauseGoal() { if (goal && goal.status === 'active') goal.status = 'paused'; this.state = 'idle'; },
    async clearGoal() { goal = null; return true; },
  };
  const checks: LongTaskVerification['status'][] = [];
  let quotaReset: () => Promise<number | undefined> = async () => now + 1000;
  let queue = Promise.resolve();
  let failSave: string | undefined;
  let offline = false;
  let readError = false;
  let failAck = false;
  function create() {
    const store = new TaskStore(db, 'machine');
    const getRow = store.get.bind(store), loadRows = store.load.bind(store);
    store.get = id => {
      if (readError) throw new Error('synthetic read failure');
      return getRow(id);
    };
    store.load = noticesOnly => {
      if (readError) throw new Error('synthetic load failure');
      return loadRows(noticesOnly);
    };
    const save = store.save.bind(store);
    store.save = row => {
      if (offline) throw new Error('synthetic outage');
      if (notices.length && !row.notice && failAck) {
        failAck = false;
        throw new Error('synthetic acknowledgement error');
      }
      if (row.task.status === failSave) {
        failSave = undefined;
        throw new Error('synthetic I/O error');
      }
      save(row);
    };
    return new LongTasks(store, {
      now: () => now, authorized: () => active, session: async () => session as unknown as TaskSession,
      workspaceAllowed: async () => workspaceAllowed,
      inspect: async () => goal && { ...goal },
      settingsMatch: () => settingsMatch,
      initialMode: () => 'workspace', restoreMode: async (_, mode) => {
        if (!canRestore) throw new Error('write failed');
        restored.push(mode);
      },
      lockOffline: async () => {
        if (writerBusy) throw new Error('active writer');
        locked = true;
        return () => { locked = false; };
      },
      configure: async () => {}, quotaReset: () => quotaReset(), changed: () => {},
      notice: (_, status, written) => {
        if (online && !written.includes('peer')) {
          notices.push(status);
          written.push('peer');
        }
        return online;
      },
      verify: async t => {
        if (!session.hasProcess && !locked) throw new Error('verification without writer');
        verified++;
        const status = checks.shift() ?? 'passed';
        return { status, startedAt: now, finishedAt: now,
          results: evidence.shift() ?? t.spec.checks.map((_, index) => ({
            index, durationMs: 1, output: 'test diagnostic', status, exitCode: status === 'passed' ? 0 : 1,
          })) };
      },
      schedule: (_, f) => { queue = queue.then(f); },
    });
  }
  let service = create();
  cleanup.push(() => { service.close(); rmSync(cwd, { recursive: true }); });
  async function drain() {
    for (let i = 0; i < 10; i++) { await queue; await Promise.resolve(); }
  }
  const get = () => service.read(id)!;
  const start = () => service.command({ action: 'start', id, sessionId, spec }, 'device');
  return {
    id, spec, checks, notices, writes, start, get, emit, session, drain, db, restored,
    failWrite(status: string) { failSave = status; },
    outage(value = true) { offline = value; },
    readError(value = true) { readError = value; },
    failAck() { failAck = true; },
    quota(read: typeof quotaReset) { quotaReset = read; },
    fences: () => fences, verified: () => verified, evidence, denyWorkspace() { workspaceAllowed = false; },
    changeSettings() { settingsMatch = false; },
    allowRestore(value: boolean) { canRestore = value; },
    otherWriter() { writerBusy = true; }, locked: () => locked,
    service: () => service, resumes: () => resumes, goal: () => goal!,
    elapse(ms: number) { now += ms; },
    async restart(offline?: () => void) {
      service.close(); offline?.(); service = create(); service.recover(); await drain();
    },
    async tick(ms = 1000) { now += ms; service.tick(); await drain(); },
    async finish(tokensUsed = 10) {
      goal!.tokensUsed = tokensUsed; goal!.status = 'complete'; session.state = 'idle';
      emit({ type: 'goal', goal }); emit({ type: 'ended', status: 'completed', turnId: String(tokensUsed) });
      await drain();
    },
    disconnect() { online = false; }, connect() { online = true; service.flushNotices(); },
    revoke() { active = false; },
    control(action: 'stop'|'pause'|'cancel'|'clear'|'resume'|'accept'|'archive', revision = get().revision) {
      return service.command({ action, id, revision }, 'device');
    },
  };
}

test('goal completion waits for independent checks, feeds failures back, notifies once after reconnect', async () => {
  const h = harness();
  h.checks.push('failed', 'passed');
  await h.start(); await h.start();
  expect(h.writes.length).toBe(1);
  expect(h.writes[0]?.objective).toContain('目标完成后才启动独立验收');
  h.session.state = 'running';
  h.emit({ type: 'started', turnId: 'first' });
  h.emit({ type: 'started', turnId: 'first' });
  await h.drain();
  expect(h.get().turns).toBe(1);
  await h.finish();
  expect(h.writes[1]?.objective).toContain('test diagnostic');
  expect(h.get().retries).toBe(1);
  h.disconnect();
  await h.finish(20);
  expect(h.get().status).toBe('passed');
  expect(h.get().verifications.length).toBe(2);
  await h.restart(); h.connect(); h.connect();
  expect(h.notices.filter(n => n === 'passed')).toHaveLength(1);
  expect(h.resumes()).toBe(0);
});

test('a read-only ledger snapshot cannot prevent independent checks and their evidence from committing', async () => {
  const h = harness();
  await h.start();
  const reader = new Database(h.db, { readonly: true });
  const status = () => reader.query("SELECT json_extract(summary, '$.status') AS status FROM tasks").get();
  try {
    reader.run('BEGIN');
    expect(status()).toEqual({ status: 'running' });
    await h.finish();
    expect(h.get().status).toBe('passed');
    expect(h.verified()).toBe(1);
    expect(status()).toEqual({ status: 'running' });
    reader.run('COMMIT');
    expect(status()).toEqual({ status: 'passed' });
    await h.restart();
    expect(h.get().verifications).toHaveLength(1);
    expect(h.verified()).toBe(1);
  } finally { reader.close(); }
});

test('a failed verification checkpoint never runs an unrecorded check or leaves the session busy forever', async () => {
  const h = harness();
  await h.start();
  h.failWrite('verifying');
  await h.finish();
  await h.tick();
  expect(h.get().status).toBe('blocked');
  expect(h.get().reason).toContain('写入');
  expect(h.service().busy(h.session.sessionId)).toBe(false);
  expect(h.verified()).toBe(0);
  expect(h.notices).toEqual(['blocked']);
  expect((await h.control('stop')).ok).toBe(true);
  expect(h.get().clearedAt).toBeDefined();
});

test('an older rollback-journal ledger upgrades in place and an online snapshot includes WAL evidence', async () => {
  const h = harness();
  await h.start();
  await h.control('pause');
  const paused = h.get();
  await h.restart(() => {
    const old = new Database(h.db);
    try { expect(old.query('PRAGMA journal_mode=DELETE').get()).toEqual({ journal_mode: 'delete' }); }
    finally { old.close(); }
  });
  expect(h.get()).toEqual(paused);
  expect(h.resumes()).toBe(0);
  await h.control('resume');
  await h.finish();
  const current = h.get();
  expect(current.status).toBe('passed');
  expect(current.verifications).toHaveLength(1);
  for (const suffix of ['', '-wal', '-shm']) expect(statSync(h.db + suffix).mode & 0o077).toBe(0);
  const copy = h.db + '.snapshot';
  const backup = new Database(h.db);
  try {
    expect(backup.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    backup.run('VACUUM INTO ?', [copy]);
  } finally { backup.close(); }
  chmodSync(copy, 0o600);
  const restored = new TaskStore(copy, 'machine');
  try { expect(restored.get(h.id)?.task).toEqual(current); }
  finally { restored.close(); }
  const check = new Database(copy, { readonly: true });
  try { expect(check.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' }); }
  finally { check.close(); }
});

test('a lost verdict checkpoint cannot publish success, replay the check or strand the session', async () => {
  const h = harness();
  await h.start();
  h.failWrite('passed');
  await h.finish();
  await h.tick();
  expect(h.get().status).toBe('blocked');
  expect(h.get().reason).toContain('写入');
  expect(h.get().history.some(item => item.status === 'passed')).toBe(false);
  expect(h.notices).toEqual(['blocked']);
  await h.restart();
  expect(h.verified()).toBe(1);
  expect(h.get().status).toBe('blocked');
  expect((await h.control('stop')).ok).toBe(true);
});

test('a reader of the old journal cannot hide task ownership during upgrade', async () => {
  const h = harness();
  await h.start();
  await h.control('pause');
  const reader = new Database(h.db);
  try {
    let previous = false;
    await h.restart(() => {
      reader.exec('PRAGMA journal_mode=DELETE; BEGIN;');
      previous = !!reader.query('SELECT 1 FROM tasks').get();
    });
    expect(previous).toBe(true);
    expect(h.service().owns(h.session.sessionId)).toBe(true);
    expect(h.get().status).toBe('paused');
    reader.exec('COMMIT');
    expect((await h.control('resume')).ok).toBe(true);
    expect(h.get().status).toBe('running');
    const fresh = new Database(h.db, { readonly: true });
    try { expect(fresh.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' }); }
    finally { fresh.close(); }
  } finally { reader.close(); }
});

test('notification read errors cannot escape startup or halt the timer', async () => {
  const h = harness();
  await h.start();
  h.failAck();
  await h.finish();
  h.readError();
  h.connect();
  await h.tick();
  h.readError(false);
  await h.tick(16000);
  await h.restart();
  h.connect();
  expect(h.notices).toEqual(['passed']);
});

test('the held task can still be located and paused when the ledger is unreadable', async () => {
  const h = harness();
  await h.start();
  const revision = h.get().revision;
  h.readError();
  h.outage();
  expect(h.service().read(h.id)?.sessionId).toBe(h.session.sessionId);
  expect(() => h.service().read(randomUUID())).toThrow('synthetic read failure');
  expect((await h.control('pause', revision - 1)).ok).toBe(false);
  expect(h.goal().status).toBe('active');
  expect((await h.control('pause', revision)).ok).toBe(false);
  expect(h.goal().status).toBe('paused');
  h.readError(false);
  h.outage(false);
  await h.tick(16000);
  expect(h.get().status).toBe('blocked');
});

test('a transient failure saving a delivery receipt does not re-send a committed success on reconnect', async () => {
  const h = harness();
  await h.start();
  h.failAck();
  await h.finish();
  expect(h.get().status).toBe('passed');
  h.connect();
  await h.restart();
  h.connect();
  expect(h.notices).toEqual(['passed']);
  expect(h.verified()).toBe(1);
});

test('restoring permissions remains mandatory across a failed final checkpoint and a later explicit resume', async () => {
  for (const manual of [false, true]) {
    const h = harness({ engineMode: 'full', ...(manual && { checks: [] }) });
    await h.start();
    h.failWrite(manual ? 'accepted' : 'passed');
    await h.finish();
    if (manual) await h.control('accept');
    await h.drain();
    expect(h.get().status).toBe('blocked');
    expect(h.restored).toEqual(['workspace']);
    await h.restart();
    expect((await h.control('resume')).ok).toBe(true);
    await h.finish(50);
    if (manual) expect((await h.control('accept')).ok).toBe(true);
    expect(h.get().status).toBe(manual ? 'accepted' : 'passed');
    expect(h.restored).toEqual(['workspace', 'workspace']);
    expect((await h.control('clear')).ok).toBe(true);
    expect(h.restored).toHaveLength(2);
  }
});

test('a held task retries the receipt only and retains its manual review after restart', async () => {
  const h = harness({ checks: [] });
  await h.start();
  h.failAck();
  await h.finish();
  expect(h.get().status).toBe('review');
  await h.tick();
  await h.restart();
  h.connect();
  expect(h.notices).toEqual(['review']);
  expect((await h.control('accept')).ok).toBe(true);
  expect(h.notices).toEqual(['review', 'passed']);
});

test('persistent write failure reports the local block, fences the native writer and retries only the checkpoint', async () => {
  const h = harness();
  await h.start();
  h.outage();
  h.emit({ type: 'started', turnId: 'one' });
  await h.drain();
  expect(h.get().status).toBe('blocked');
  expect(h.get().pendingStop).toBe('pause');
  const list = await h.service().command({ action: 'list' }, 'device');
  expect(list.ok && list.tasks?.[0]?.status).toBe('blocked');
  expect(h.goal().status).toBe('paused');
  expect(h.notices).toEqual([]);
  expect(h.service().canSend(h.session.sessionId)).toBe(false);
  expect(h.service().busy(h.session.sessionId)).toBe(true);
  h.outage(false);
  await h.tick(15000);
  expect(h.get().pendingStop).toBeUndefined();
  expect(h.get().status).toBe('blocked');
  expect(h.notices).toEqual(['blocked']);
  expect(h.writes).toHaveLength(1);
});

test('a failed user stop still fences the native goal before returning and cannot auto-resume after restart', async () => {
  for (const action of ['pause', 'cancel', 'stop'] as const) {
    const h = harness();
    await h.start();
    h.outage();
    expect((await h.control(action)).ok).toBe(false);
    expect(h.goal()?.status).not.toBe('active');
    expect(h.get().status).not.toBe('running');
    expect(h.get().pendingStop).toBe(action === 'pause' ? 'pause' : 'clear');
    h.outage(false);
    await h.restart();
    expect(h.resumes()).toBe(0);
    expect(h.get().status).toBe('blocked');
    expect(h.get().pendingStop).toBeUndefined();
    expect(h.writes).toHaveLength(1);
  }
});

test('loss of storage and native RPC together requires explicit review before recovery', async () => {
  const h = harness();
  await h.start();
  h.outage();
  const pause = h.session.pauseGoal;
  h.session.pauseGoal = async () => { throw new Error('offline'); };
  h.emit({ type: 'started', turnId: 'a' });
  await h.drain();
  expect(h.goal().status).toBe('active');
  h.outage(false);
  h.session.pauseGoal = pause;
  await h.restart();
  expect(h.get().status).toBe('blocked');
  expect(h.goal().status).toBe('paused');
  expect(h.resumes()).toBe(0);
  expect((await h.control('resume')).ok).toBe(true);
  await h.restart();
  expect(h.resumes()).toBe(1);
});

test('stdout progress during an in-flight reconciliation cannot leave a verifying task without a check', async () => {
  const h = harness();
  await h.start();
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  h.session.reconcileGoal = async () => {
    entered.resolve(); await ready.promise;
    h.goal().status = 'complete';
    return h.goal();
  };
  h.failWrite('running');
  const ticking = h.tick();
  await entered.promise;
  h.service().observe({ type: 'assistant.done', text: 'report', dir: 'a2c', seq: 1,
    ts: 1, sessionId: h.session.sessionId, messageId: 'one' });
  ready.resolve();
  await ticking;
  await h.tick(15000);
  expect(h.get().status).toBe('passed');
  expect(h.get().report).toBe('report');
  expect(h.verified()).toBe(1);
  expect(h.service().busy(h.session.sessionId)).toBe(false);
});

test('pause survives restart, revision fences stale clients and cancellation never revives', async () => {
  const h = harness();
  await h.start();
  const old = h.get().revision;
  await h.control('pause'); await h.restart();
  expect(h.resumes()).toBe(0);
  expect((await h.control('resume', old)).ok).toBe(false);
  await h.service().command({ action: 'edit', id: h.id, revision: h.get().revision, spec: { ...h.spec, objective: 'New goal' } }, 'device');
  await h.control('resume');
  expect(h.goal().objective).toContain('New goal');
  await h.control('cancel'); await h.restart();
  expect(h.goal()).toBeNull();
  expect(h.get().status).toBe('cancelled');
  expect((await h.control('resume')).ok).toBe(false);
});

test('an allowed restart resumes existing native goal once without setting a second one', async () => {
  const h = harness();
  await h.start(); await h.restart();
  expect(h.resumes()).toBe(1);
  expect(h.writes.length).toBe(1);
  h.revoke(); await h.tick();
  expect(h.get().status).toBe('blocked');
  expect(h.goal().status).toBe('paused');
});
test('agent restarts respect the shared retry and stall limits without treating recovery as progress', async () => {
  for (const policy of [{ maxRetries: 0 }, { maxFailures: 1 }, { stallMinutes: 1 }]) {
    const h = harness(policy);
    await h.start();
    h.elapse(120000);
    await h.restart();
    expect(h.get().status).toBe('blocked');
    expect(h.goal().status).toBe('paused');
    expect(h.resumes()).toBe(0);
  }
  const once = harness({ maxRetries: 1 });
  await once.start();
  const last = once.get().lastProgressAt;
  once.elapse(10000);
  await once.restart();
  expect(once.get()).toMatchObject({ retries: 1, status: 'running', lastProgressAt: last });
  await once.restart();
  expect(once.get().status).toBe('blocked');
  expect(once.resumes()).toBe(1);
  const pending = harness({ maxRetries: 1 });
  await pending.start(); pending.emit({ type: 'exit' }); await pending.drain();
  await pending.restart(); await pending.tick(5000);
  expect(pending.get()).toMatchObject({ retries: 1, status: 'running' });
  expect(pending.resumes()).toBe(1);
});

test('manual review is distinct from automatic verification', async () => {
  const h = harness({ checks: [] });
  await h.start(); await h.finish();
  expect(h.writes[0]?.objective).toContain('提交完成后由用户人工验收');
  expect(h.get().status).toBe('review');
  await h.control('accept');
  expect(h.get().status).toBe('accepted');
});
test('absolute wall clock and native token overrun fence execution', async () => {
  const h = harness({ maxMinutes: 1 }); await h.start(); await h.tick(60000);
  expect(h.get().status).toBe('limited');
  const t = harness({ tokenBudget: 75 }); await t.start(); await t.finish(100);
  expect(t.get().tokensUsed).toBe(100);
  expect(t.get().status).toBe('limited');
  expect(t.get().verifications).toHaveLength(0);
});

test('native limits, paused and blocked states on disk are never overridden by restart', async () => {
  for (const [native, expected] of [
    ['paused', 'paused'], ['blocked', 'blocked'], ['budgetLimited', 'limited'], ['usageLimited', 'limited'],
  ] as const) {
    const h = harness();
    await h.start(); h.goal().status = native; await h.restart();
    expect(h.get().status).toBe(expected);
    expect(h.writes.length).toBe(1);
    expect(h.resumes()).toBe(0);
  }
});

test('subscription reset and process exit respect policy, backoff, budget and maximum attempts', async () => {
  const h = harness({ resumeQuota: true, maxRetries: 1 });
  await h.start();
  h.goal().status = 'usageLimited';
  h.emit({ type: 'goal', goal: h.goal() }); await h.drain();
  expect(h.get().status).toBe('retrying');
  await h.tick(900); expect(h.writes.length).toBe(1);
  await h.tick(100); expect(h.writes.length).toBe(2);
  h.emit({ type: 'exit' }); await h.drain();
  expect(h.get().status).toBe('blocked');
  const t = harness();
  await t.start(); t.emit({ type: 'exit' }); await t.drain();
  await t.tick(4999); expect(t.resumes()).toBe(0);
  await t.tick(1); expect(t.resumes()).toBe(1);
  const no = harness({ autoResume: false }); await no.start(); await no.restart();
  expect(no.get().status).toBe('blocked'); expect(no.resumes()).toBe(0);
});

test('late quota windows only schedule a retry while still authorized, active and within budget', async () => {
  for (const change of ['none', 'revoke', 'pause', 'deadline', 'unauthorized', 'missing']) {
    const h = harness({ resumeQuota: change !== 'unauthorized', maxMinutes: 1 });
    const gate = Promise.withResolvers<number | undefined>();
    let read = 0;
    h.quota(async () => { read++; return gate.promise; });
    await h.start();
    h.goal().status = 'usageLimited';
    h.emit({ type: 'goal', goal: h.goal() });
    await Bun.sleep(1);
    expect(read).toBe(change === 'unauthorized' ? 0 : 1);
    if (change === 'revoke') h.revoke();
    if (change === 'pause') await h.control('pause');
    if (change === 'deadline') h.elapse(60000);
    gate.resolve(change === 'missing' ? undefined : h.get().deadline - 59000);
    await h.drain();
    expect(h.get().status).toBe(change === 'none' ? 'retrying' : change === 'pause' ? 'paused' : change === 'revoke' ? 'blocked' : 'limited');
    expect(h.writes).toHaveLength(1);
  }
});

test('an uncertain goal write is fenced and reconciled, never submitted again', async () => {
  const h = harness();
  const set = h.session.setGoal;
  h.session.setGoal = async patch => { await set(patch); throw new Error('timeout'); };
  await h.start();
  expect(h.goal().status).toBe('paused');
  expect(h.get().status).toBe('blocked');
  await h.restart(); expect(h.writes.length).toBe(1);
});

test('simultaneous writes with the same UUID activate one goal, stopped history is pageable', async () => {
  const h = harness();
  await Promise.all([h.start(), h.start()]);
  expect(h.writes).toHaveLength(1);
  await h.control('stop'); await h.control('archive');
  const list = await h.service().command({ action: 'list' }, 'device');
  expect(list.ok && list.tasks?.[0]?.archivedAt).toBeTruthy();
  expect((await h.start()).ok).toBe(true);
  expect(h.writes).toHaveLength(1);
});

test('native goal must still be complete when checks return and failed checks cannot be accepted manually', async () => {
  const h = harness({ maxFailures: 2 });
  h.checks.push('timeout', 'failed');
  await h.start(); await h.finish(); await h.finish(20);
  expect(h.get().status).toBe('blocked');
  expect(h.get().failures).toBe(2);
  expect((await h.control('accept')).ok).toBe(false);
  expect(h.get().verifications.map(v => v.status)).toEqual(['timeout','failed']);
});

test('time without progress, missing goal, authentication failure and external writer block safely', async () => {
  const h = harness({ stallMinutes: 1 }); await h.start(); await h.tick(61000);
  expect(h.get().status).toBe('blocked');
  const lost = harness(); await lost.start(); await lost.session.clearGoal(); await lost.restart();
  expect(lost.get().status).toBe('blocked'); expect(lost.writes).toHaveLength(1);
  const a = harness(); await a.start();
  a.emit({ type: 'ended', status: 'failed', kind: 'auth' }); await a.drain();
  expect(a.get().status).toBe('blocked');
  const w = harness(); await w.start();
  w.session.recoverGoal = async () => { throw new Error('already has an active writer'); };
  await w.restart();
  expect(w.get().status).toBe('blocked'); expect(w.goal().status).toBe('active');
});

test('disallowed workspaces and incomplete or contradictory command evidence cannot pass', async () => {
  const unsafe = harness();
  unsafe.denyWorkspace();
  expect((await unsafe.start()).ok).toBe(false);
  expect(unsafe.writes).toHaveLength(0);
  for (const results of [[], [{ index: 0, status: 'passed' as const, output: '', durationMs: 1, exitCode: 1 }]]) {
    const h = harness({ checks: [{ type: 'command', command: 'test -f ready' }] });
    h.evidence.push(results);
    await h.start(); await h.finish();
    expect(h.get().status).toBe('blocked');
    expect(h.notices).not.toContain('passed');
  }
});

test('verification cannot start after external replacement or a changed token cap', async () => {
  for (const change of [{ createdAt: 10 }, { tokenBudget: 1_000_000 }]) {
    const h = harness();
    await h.start(); Object.assign(h.goal(), { status: 'complete' }, change);
    await h.restart();
    expect(h.get().status).toBe('blocked');
    expect(h.verified()).toBe(0);
    expect(h.resumes()).toBe(0);
  }
});

test('a stop fence interrupts known local turns when reading Goal fails and after replacement', async () => {
  const h = harness({ maxMinutes: 1 });
  await h.start();
  h.session.state = 'running';
  const read = h.session.getGoal;
  h.session.getGoal = async () => { throw new Error('offline'); };
  await h.tick(61000);
  expect(h.fences()).toBe(1);
  expect(h.get()).toMatchObject({ status: 'limited', pendingStop: 'pause' });
  h.session.getGoal = read;
  await h.restart();
  expect(h.get().pendingStop).toBeUndefined();
  expect(h.goal().status).toBe('paused');
  const foreign = harness();
  await foreign.start();
  foreign.session.state = 'running';
  foreign.goal().createdAt++;
  await foreign.tick(16000);
  expect(foreign.fences()).toBe(1);
  expect(foreign.get().status).toBe('blocked');
  await foreign.control('clear');
  expect(foreign.get().clearedAt).toBeTruthy();
  expect(foreign.goal().status).toBe('active');
});

test('a failed permission handoff fences a completed or externally replaced goal across restart', async () => {
  for (const foreign of [false, true]) {
    const h = harness({ engineMode: 'full' });
    await h.start();
    const sid = h.get().sessionId;
    h.allowRestore(false);
    if (foreign) h.goal().createdAt++;
    else {
      await h.finish();
      expect(h.get().status).toBe('blocked');
      expect(h.notices).not.toContain('passed');
    }
    await h.control('cancel');
    expect(h.get().pendingStop).toBe('clear');
    expect(h.service().canSend(sid)).toBe(false);
    await h.restart();
    expect(h.service().owns(sid)).toBe(true);
    expect(h.service().canSend(sid)).toBe(false);
    h.allowRestore(true);
    await h.tick(16000);
    expect(h.get().pendingStop).toBeUndefined();
    expect(h.get().clearedAt).toBeTruthy();
    expect(h.service().owns(sid)).toBe(false);
    if (foreign) expect(h.goal().status).toBe('active');
  }
});

test('an outstanding approval cannot be bypassed by process exit or a long wait', async () => {
  for (const exit of [true, false]) {
    const h = harness({ waitMinutes: 1 });
    await h.start();
    h.session.state = 'waiting_permission';
    await h.tick(16000);
    expect(h.get().status).toBe('waiting');
    if (exit) { h.emit({ type: 'exit' }); await h.drain(); }
    await h.tick(61000);
    expect(h.get().status).toBe('blocked');
    expect(h.resumes()).toBe(0);
    expect(h.writes).toHaveLength(1);
  }
});

test('mixed transient errors obey the consecutive failure limit and backoff', async () => {
  const h = harness({ maxFailures: 2 });
  await h.start();
  h.emit({ type: 'exit' }); await h.drain(); await h.tick(5000);
  expect(h.resumes()).toBe(1);
  h.emit({ type: 'ended', status: 'failed', kind: 'other' }); await h.drain();
  expect(h.get()).toMatchObject({ status: 'blocked', failures: 2, retries: 1 });
  expect(h.goal().status).toBe('paused');
});

test('a retry waits for native stop confirmation, including across an Agent restart', async () => {
  const h = harness();
  await h.start();
  const pause = h.session.pauseGoal;
  h.session.state = 'running';
  h.session.pauseGoal = async () => { h.goal().status = 'paused'; };
  h.emit({ type: 'ended', status: 'failed', kind: 'other' }); await h.drain();
  expect(h.get()).toMatchObject({ status: 'retrying', pendingStop: 'pause' });
  h.session.pauseGoal = pause;
  await h.restart();
  expect(h.get().status).toBe('retrying');
  await h.tick(4999);
  expect(h.writes).toHaveLength(1);
  await h.tick(1);
  expect(h.writes).toHaveLength(2);
  expect(h.get().status).toBe('running');
});

test('process loss during network and quota waits requires separate restart authorization', async () => {
  for (const kind of ['other', 'quota'] as const) {
    const h = harness({ autoResume: false, resumeQuota: true });
    await h.start();
    h.emit({ type: 'ended', status: 'failed', kind });
    await h.drain();
    expect(h.get().status).toBe('retrying');
    h.session.hasProcess = false;
    await h.tick(10000);
    expect(h.get().status).toBe('blocked');
    expect(h.writes).toHaveLength(1);
  }
});

test('authorization drift blocks restart, and a repeated output loop cannot renew progress', async () => {
  const h = harness();
  await h.start(); h.changeSettings(); await h.restart();
  expect(h.get().status).toBe('blocked');
  expect(h.resumes()).toBe(0);
  const stalled = harness({ stallMinutes: 1 });
  await stalled.start();
  for (let seq = 1; seq <= 7; seq++) {
    stalled.service().observe({ type: 'assistant.done', text: 'still checking', dir: 'a2c',
      seq, ts: seq, sessionId: stalled.session.sessionId, messageId: String(seq) });
    await stalled.tick(10000);
  }
  expect(stalled.get().status).toBe('blocked');
  expect(stalled.get().reason).toContain('进展');
});

test('successful tasks keep their binding on disk until cleared, history remains searchable', async () => {
  const h = harness();
  await h.start(); await h.finish(); await h.restart();
  expect(h.service().owns(h.session.sessionId)).toBe(false);
  expect(h.service().holds(h.session.sessionId)).toBe(true);
  const held = () => h.service().command({ action: 'list', heldOnly: true }, 'device');
  expect(await held()).toMatchObject({ ok: true, tasks: [{ id: h.id }] });
  expect((await h.control('clear')).ok).toBe(true);
  expect(await held()).toEqual({ ok: true, tasks: [] });
  expect(h.get().status).toBe('passed');
  expect(h.get().verifications).toHaveLength(1);
});

test('native adoption is explicit, preserves prior use, and pauses until a separate confirmed resume', async () => {
  const h = harness();
  const sessionId = h.session.sessionId;
  const snapshot = async () => {
    const result = await h.service().command({ action: 'inspect', sessionId }, 'device');
    if (!result.ok) throw new Error(result.error);
    return result.native;
  };
  const adopt = (stamp: string) => h.service().command({ action: 'start', id: h.id, sessionId, spec: h.spec, adopt: stamp }, 'device');
  expect(await snapshot()).toBeNull();
  await h.session.setGoal({ objective: 'Existing work', status: 'active', tokenBudget: 200 });
  const initial = await snapshot();
  expect((await h.start()).ok).toBe(false);
  h.goal().tokensUsed = 50;
  h.goal().timeUsedSeconds = 600;
  expect((await adopt(initial!.stamp)).ok).toBe(false);
  expect(h.goal().status).toBe('active');
  const checked = await snapshot();
  const original = h.session.pauseGoal;
  h.session.pauseGoal = async () => { throw new Error('active writer'); };
  expect((await adopt(checked!.stamp)).ok).toBe(false);
  expect(h.get()).toBeUndefined();
  h.session.pauseGoal = original;
  expect((await adopt(checked!.stamp)).ok).toBe(true);
  expect(h.get()).toMatchObject({ status: 'paused', tokensUsed: 50, timeUsedSeconds: 600 });
  expect(h.goal()).toMatchObject({ status: 'paused', objective: 'Existing work', tokenBudget: 200 });
  await h.restart();
  expect(h.resumes()).toBe(0);
  expect(h.writes).toHaveLength(1);
  await h.control('resume');
  expect(h.goal().objective).toContain(h.spec.objective);
  expect(h.goal().tokenBudget).toBe(h.spec.tokenBudget);
  expect(h.get().tokensUsed).toBe(50);
});

test('a synthetic multi-day task survives restarts and missed Goal updates without extra writes', async () => {
  const h = harness({ maxMinutes: 3 * 24 * 60, stallMinutes: 100, tokenBudget: 500000, maxRetries: 4, maxFailures: 5 });
  await h.start();
  for (let hour = 1; hour <= 49; hour++) {
    h.session.state = 'running';
    h.emit({ type: 'started', turnId: 'hour-' + hour });
    h.goal().timeUsedSeconds = hour * 3600;
    h.goal().tokensUsed = hour * 1000;
    h.service().observe({ type: 'assistant.done', text: 'Checked checkpoint ' + hour, dir: 'a2c',
      seq: hour, ts: hour, sessionId: h.session.sessionId, messageId: String(hour) });
    await h.tick(3600000);
    h.session.state = 'idle';
    if (hour % 12 === 0) await h.restart();
    expect(h.get().status).toBe('running');
  }
  h.goal().status = 'complete';
  await h.tick(16000);
  expect(h.get()).toMatchObject({ status: 'passed', tokensUsed: 49000, turns: 49, timeUsedSeconds: 176400 });
  expect(h.writes).toHaveLength(1);
  expect(h.resumes()).toBe(4);
  expect(h.get().retries).toBe(4);
  expect(h.notices).toEqual(['passed']);
});

test('recovery from complete requires an exclusive writer through the independent check', async () => {
  for (const otherWriter of [true, false]) {
    const h = harness();
    await h.start();
    h.goal().status = 'complete';
    h.session.hasProcess = false;
    if (otherWriter) h.otherWriter();
    await h.restart();
    expect(h.get().status).toBe(otherWriter ? 'blocked' : 'passed');
    expect(h.verified()).toBe(otherWriter ? 0 : 1);
    expect(h.locked()).toBe(false);
    expect(h.resumes()).toBe(0);
  }
});

test('the final failed rule and diagnostics survive a maximum-size goal and long earlier checks', async () => {
  const path = 'nested/'.repeat(60) + 'expected-output';
  const hash = 'a'.repeat(64);
  const h = harness({ objective: 'x'.repeat(2000), constraints: 'y'.repeat(1000),
    checks: [{ type: 'command', command: 'a'.repeat(2000) }, { type: 'file', path, sha256: hash }] });
  h.checks.push('failed');
  h.evidence.push([
    { index: 0, durationMs: 1, status: 'passed', exitCode: 0, output: 'ok' },
    { index: 1, durationMs: 1, status: 'failed', output: 'x'.repeat(3000) + 'EXPECTED_FILE_MISSING' },
  ]);
  await h.start(); await h.finish();
  const feedback = h.goal().objective;
  expect(feedback.length).toBeLessThanOrEqual(4000);
  for (const value of [h.spec.objective, h.spec.constraints, path, hash, 'EXPECTED_FILE_MISSING']) expect(feedback).toContain(value);
});

test('manual review still requires a confirmed writer and an approved workspace', async () => {
  const h = harness({ checks: [] });
  await h.start(); h.goal().status = 'complete'; h.session.hasProcess = false; h.otherWriter();
  await h.restart();
  expect(h.get().status).toBe('blocked');
  expect((await h.control('accept')).ok).toBe(false);
});

test('quota waiting retains the loaded thread when process recovery was not authorized', async () => {
  const h = harness({ autoResume: false, resumeQuota: true });
  await h.start(); h.goal().status = 'usageLimited';
  h.emit({ type: 'goal', goal: h.goal() }); await h.drain();
  expect(h.get().status).toBe('retrying');
  expect(h.service().busy(h.session.sessionId)).toBe(true);
  await h.tick(1000);
  expect(h.get().status).toBe('running');
});

test('native goal whitespace normalization preserves the approved inputs and silent repair checks', async () => {
  const spec = {
    objective: '\u0085 \n  Produce a sample\n    Keep this indentation',
    checks: [{ type: 'command' as const, command: 'test -s ready \n' }],
  };
  const h = harness(spec);
  h.checks.push('failed', 'passed');
  h.evidence.push([{ index: 0, durationMs: 1, status: 'failed', exitCode: 1, output: '' }]);
  const set = h.session.setGoal.bind(h.session);
  h.session.setGoal = async patch => {
    const goal = await set(patch);
    goal.objective = goal.objective.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
    return goal;
  };
  await h.start();
  expect(h.get().status).toBe('running');
  expect(h.get().spec).toMatchObject(spec);
  expect(h.goal().objective.startsWith('Produce a sample\n    Keep this indentation')).toBe(true);
  expect(h.goal().objective.endsWith('test -s ready')).toBe(true);
  await h.finish();
  expect(h.get().status).toBe('running');
  expect(h.goal().objective).toContain('退出码 1');
  expect(h.goal().objective).toContain('test -s ready');
  await h.finish(20);
  expect(h.get().status).toBe('passed');
  expect(h.get().verifications.map(v => v.checks)).toEqual([spec.checks, spec.checks]);
  await h.start();
  expect(h.writes).toHaveLength(2);
  const other = await h.service().command({ action: 'start', id: h.id, sessionId: h.get().sessionId,
    spec: { ...h.spec, objective: h.spec.objective.slice(1) } }, 'device');
  expect(other.ok).toBe(false);
});

test('upgrade normalizes an unsent edit but never takes over a different native goal', async () => {
  const h = harness({ checks: [] });
  await h.start();
  await h.control('pause');
  await h.service().command({ action: 'edit', id: h.id, revision: h.get().revision,
    spec: { ...h.spec, objective: '  New objective' } }, 'device');
  await h.restart(() => {
    const db = new Database(h.db);
    try {
      db.run(`UPDATE tasks SET data=json_remove(
        json_set(data, '$.pendingObjective', '  ' || json_extract(data, '$.pendingObjective') || char(10)), '$.pendingWrite')`);
    } finally { db.close(); }
  });
  expect(h.get().status).toBe('paused');
  await h.control('resume');
  expect(h.get().status).toBe('running');
  expect(h.goal().objective.startsWith('New objective')).toBe(true);
  expect(h.goal().objective.endsWith('\n')).toBe(false);
  expect(h.get().spec.objective).toBe('  New objective');
  h.goal().objective = ' ' + h.goal().objective;
  await h.tick(16000);
  expect(h.get().status).toBe('blocked');
  await h.control('clear');
  expect(h.goal().status).toBe('active');
  expect(h.writes).toHaveLength(2);
});

test('an older pending edit below the token offset requires review without a storage fault', async () => {
  const h = harness({ tokenBudget: 600 });
  await h.start();
  h.goal().tokensUsed = 300;
  await h.control('pause');
  await h.session.clearGoal();
  await h.control('resume');
  expect(h.goal().tokenBudget).toBe(300);
  await h.control('pause');
  const edit = (tokenBudget: number) => h.service().command({ action: 'edit', id: h.id, revision: h.get().revision,
    spec: { ...h.spec, tokenBudget } }, 'device');
  expect((await edit(100)).ok).toBe(true);
  await h.restart(() => {
    const db = new Database(h.db);
    try { db.run("UPDATE tasks SET data=json_remove(data, '$.pendingWrite')"); }
    finally { db.close(); }
  });
  const result = await edit(700);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain('升级前');
  expect(h.get().status).toBe('paused');
  expect(h.get().pendingStop).toBeUndefined();
  expect(h.get().spec.tokenBudget).toBe(100);
  await h.control('stop');
  expect(h.get().clearedAt).toBeTruthy();
  expect(h.goal()?.status).toBe('paused');
});

test('unicode whitespace alone cannot start or replace a task even if an older client sends it', async () => {
  const objective = '\u0085  \uFEFF\n';
  const blank = harness({ objective });
  expect((await blank.start()).ok).toBe(false);
  expect(blank.writes).toHaveLength(0);
  const h = harness();
  await h.start();
  await h.control('pause');
  const edit = await h.service().command({ action: 'edit', id: h.id, revision: h.get().revision,
    spec: { ...h.spec, objective } }, 'device');
  expect(edit.ok).toBe(false);
  expect(h.get().spec.objective).toBe(h.spec.objective);
});

test('a successful repair clears the failure streak but retains the retry and evidence', async () => {
  const h = harness();
  h.checks.push('failed', 'passed');
  await h.start();
  await h.finish();
  expect(h.get().failures).toBe(1);
  await h.finish(20);
  expect(h.get()).toMatchObject({ status: 'passed', failures: 0, retries: 1 });
  expect(h.get().verifications.map(v => v.status)).toEqual(['failed', 'passed']);
});

test('a new writer with identical text cannot be paused, resumed or cleared after an activation conflict', async () => {
  const h = harness();
  const install = h.session.setGoal.bind(h.session);
  let expected: CodexGoal | null | undefined;
  h.session.setGoal = async (patch, _origin, guard) => {
    expected = guard?.expected;
    // Another writer installed its own goal between the approval and our first write.
    await install({ ...patch, tokenBudget: 1234 });
    throw new GoalConflictError();
  };
  await h.start();
  expect(h.goal().status).toBe('active');
  expect(expected).toBeNull();
  expect(h.get().status).toBe('blocked');
  expect(h.notices).toEqual(['blocked']);
  await h.restart();
  expect((await h.control('resume')).ok).toBe(false);
  expect(h.resumes()).toBe(0);
  await h.control('clear');
  expect(h.get().clearedAt).toBeTruthy();
  expect(h.goal()).toMatchObject({ status: 'active', tokenBudget: 1234 });
});

test('task activation guard covers cold recovery, changed approvals and the deadline during setup', async () => {
  for (const revoke of [true, false]) {
    const h = harness({ maxMinutes: 1 });
    await h.start();
    const goal = { ...h.goal() };
    let expected: CodexGoal | null | undefined;
    const recover = h.session.recoverGoal.bind(h.session);
    h.session.recoverGoal = async guard => {
      expected = guard?.expected;
      if (revoke) h.revoke(); else h.elapse(60001);
      guard?.check?.();
      return recover(guard);
    };
    await h.restart();
    expect(expected).toEqual(goal);
    expect(h.resumes()).toBe(0);
    expect(h.goal().status).toBe('paused');
    expect(h.get().status).toBe(revoke ? 'blocked' : 'limited');
  }
});

test('changed budget or writer stays detached across restart even when the other goal disappears', async () => {
  for (const replacement of [{ createdAt: 44 }, { tokenBudget: 77 }]) {
    const h = harness();
    await h.start();
    Object.assign(h.goal(), replacement);
    await h.tick(16000);
    expect(h.get().status).toBe('blocked');
    expect(h.goal().status).toBe('active');
    await h.restart();
    await h.session.clearGoal();
    expect((await h.control('resume')).ok).toBe(false);
    expect(h.writes).toHaveLength(1);
    expect((await h.control('clear')).ok).toBe(true);
  }
});

test('a different budget in the very first response cannot grant ownership of a replacement', async () => {
  const h = harness();
  const set = h.session.setGoal.bind(h.session);
  h.session.setGoal = patch => set({ ...patch, tokenBudget: 100 });
  await h.start();
  expect(h.goal().status).toBe('active');
  expect(h.get().status).toBe('blocked');
  await h.control('stop');
  expect(h.goal().status).toBe('active');
});

test('an edited budget applies only on resume, without authorizing a different writer in the interim', async () => {
  for (const external of [true, false]) {
    const h = harness({ tokenBudget: 150 });
    await h.start();
    await h.control('pause');
    for (const tokenBudget of [220, 240]) {
      const result = await h.service().command({ action: 'edit', id: h.id, revision: h.get().revision,
        spec: { ...h.spec, tokenBudget } }, 'device');
      expect(result.ok).toBe(true);
    }
    await h.restart();
    expect(h.goal().tokenBudget).toBe(150);
    if (external) h.goal().tokenBudget = 240;
    await h.control('resume');
    expect(h.get().status).toBe(external ? 'blocked' : 'running');
    expect(h.writes).toHaveLength(external ? 1 : 2);
    expect(h.goal().tokenBudget).toBe(240);
    await h.control('clear');
    if (external) expect(h.goal().status).toBe('paused');
  }
});

for (const phase of ['pause', 'verification']) {
  test(`a replacement during ${phase} cannot contribute its counters or become the next authorized target`, async () => {
    const h = harness();
    await h.start();
    h.goal().tokensUsed = 30;
    h.goal().timeUsedSeconds = 5;
    const get = h.session.getGoal;
    h.session.getGoal = async () => {
      if (phase === 'pause' ? h.goal().status === 'paused' : h.verified() > 0)
        Object.assign(h.goal(), { createdAt: 2, status: 'paused', tokensUsed: 1000000, timeUsedSeconds: 1000 });
      return get();
    };
    if (phase === 'pause') await h.control('pause');
    else await h.finish(30);
    expect(h.get().tokensUsed).toBe(30);
    expect(h.get().timeUsedSeconds).toBe(5);
    expect(h.get().status).toBe('blocked');
    expect(h.get().goalStatus).toBeUndefined();
    await h.restart();
    expect((await h.control('resume')).ok).toBe(false);
    expect(h.writes).toHaveLength(1);
    await h.control('clear');
    expect(h.goal()?.createdAt).toBe(2);
  });
}

test('an edit confirmed on readback after a lost response remains editable after restart', async () => {
  const h = harness({ tokenBudget: 150 });
  await h.start();
  await h.control('pause');
  const edit = (objective: string, tokenBudget: number) =>
    h.service().command({ action: 'edit', id: h.id, revision: h.get().revision, spec: { ...h.spec, objective, tokenBudget } }, 'device');
  await edit('Second', 200);
  const set = h.session.setGoal;
  h.session.setGoal = async patch => {
    await set(patch);
    throw Error('lost receipt');
  };
  await h.control('resume');
  expect(h.get().status).toBe('blocked');
  expect(h.goal()).toMatchObject({ status: 'paused', tokenBudget: 200 });
  expect(h.goal().objective.startsWith('Second')).toBe(true);
  await h.restart();
  h.session.setGoal = set;
  expect((await edit('Third', 250)).ok).toBe(true);
  await h.control('resume');
  expect(h.get().status).toBe('running');
  expect(h.goal().objective.startsWith('Third')).toBe(true);
  expect(h.goal().tokenBudget).toBe(250);
  await h.control('pause');
  await edit('Fourth', 300);
  await h.control('stop');
  const db = new Database(h.db, { readonly: true });
  try {
    expect(db.query("SELECT json_type(data, '$.pendingWrite') AS pending FROM tasks").get()).toEqual({ pending: null });
  } finally { db.close(); }
});
