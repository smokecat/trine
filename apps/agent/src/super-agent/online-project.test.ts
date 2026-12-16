import { initializeNativeSubscriptions, openPilotFile, pilotApi, reviewTurns } from './pilot.ts';
import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProjectLedger, projectResult, runProject } from './online-project.ts';
import { pinProject } from './project-worktrees.ts';
import type { SubscriptionHost } from './subscriptions.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
const signal = new AbortController().signal;
function fixture(overlap = false) {
  const dir = mkdtempSync(join(tmpdir(), 'trine-project-'));
  const root = join(dir, 'repo');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8',
    env: { HOME: dir, PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '--template=');
  writeFileSync(join(root, 'calc.py'), 'def add(a,b): return a-b\n');
  writeFileSync(join(root, 'test.py'), '# samples\n');
  writeFileSync(join(root, 'excluded.txt'), 'private marker');
  git('add', '.');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  const spec = { root, label: 'Synthetic', base: git('rev-parse', 'HEAD'), implementation: ['calc.py'],
    tests: [overlap ? 'calc.py' : 'test.py'], verify: 'print("PASS")' };
  const project = pinProject(spec);
  const path = join(dir, 'operator');
  const db = new Database(path, { create: true });
  createProjectLedger(db);
  cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls: string[] = [];
  const host: SubscriptionHost = {
    async refresh() {},
    inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', tools: false, apiFallback: false,
      quota: 'unknown', retries: true, overage: 'unknown' }),
    async invoke(p, _, body) {
      calls.push(p);
      expect(body).not.toContain('private marker');
      const request = JSON.parse(body);
      if (p === 'claude') return JSON.stringify({ approved: true, summary: 'Reviewed' });
      const text = p === 'codex' ? 'def add(a,b): return a+b\n' : 'from calc import add\nassert add(1,2)==3\n';
      return JSON.stringify({ edits: [{ path: request.allowed[0], text }] });
    },
  };
  const check = async (_: string, input: string) => {
    expect(JSON.parse(input).files['calc.py']).toContain('a+b');
    return 'PASS';
  };
  const args = { path, db, id: randomUUID(), project, accounts, signal, host, check,
    active: () => true, handoff: async () => true, goal: 'Correct addition' };
  const row = () => db.query<{ phase: string; candidate: string }, []>('SELECT * FROM project_runs').get()!;
  return { args, git, root, calls, row };
}

test('three detached worktrees, immutable patch and acceptance after restart', async () => {
  const { args, git, calls, row } = fixture();
  const steps: string[] = [];
  const report = await runProject({ ...args, trace: (role, engine, status) => steps.push([role,engine,status].join('/')) });
  expect(steps).toEqual([
    'implementation/codex/running', 'tests/gemini/running',
    'implementation/codex/returned', 'tests/gemini/returned',
    'review/claude/running', 'review/claude/returned',
    'verification/local/running', 'verification/local/passed',
  ]);
  expect(report).toContain('独立测试和 Claude 评审通过');
  expect(calls).toEqual(['codex', 'gemini', 'claude']);
  expect(git('status', '--porcelain')).toBe('');
  const { candidate } = row();
  const work = args.path + '.work-' + args.id;
  for (const role of ['tests', 'implementation', 'candidate'])
    expect(readFileSync(join(work, role, '.git'), 'utf8')).toContain('gitdir:');
  const patch = join(work, 'candidate.patch');
  git('apply', '--check', patch);
  args.db.close();
  const reopened = new Database(args.path);
  try {
    expect(await projectResult(reopened, args.path, args.project, candidate, true, signal)).toContain('已验收');
    writeFileSync(patch, 'changed');
    await expect(projectResult(reopened, args.path, args.project, candidate, true, signal)).rejects.toThrow();
  } finally { reopened.close(); }
});

test('interruption after review retries only the pinned local suite', async () => {
  const { args, row, calls } = fixture();
  expect(await runProject({ ...args, check: async () => { throw Error('interrupted'); } })).toContain('可恢复候选');
  expect(row().phase).toBe('reviewed');
  expect(await projectResult(args.db, args.path, args.project, row().candidate, false, signal, args.check)).toContain('评审通过');
  expect(calls).toHaveLength(3);
});

test('conflicts retain separate edits without a review or delivery', async () => {
  const { args, calls, row } = fixture(true);
  expect(await runProject(args)).toContain('冲突');
  expect(row().phase).toBe('conflict');
  expect(calls).toHaveLength(2);
});

test('unregistered paths and dirty source are stopped', async () => {
  const { args, root, calls } = fixture();
  writeFileSync(join(root, 'calc.py'), 'local edits');
  await expect(runProject(args)).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(() => pinProject({ ...args.project, implementation: ['../outside.py'] })).toThrow();
});

for (const outcome of ['test', 'review', 'ambiguous', 'outside'] as const) {
  test('no delivery on ' + outcome, async () => {
    const { args, row } = fixture();
    const invoke = args.host.invoke;
    args.host.invoke = async (provider, ...rest) => {
      if (outcome === 'review' && provider === 'claude') return '{"approved":false,"summary":"incorrect"}';
      if (outcome === 'ambiguous' && provider === 'codex') throw Error('timeout');
      if (outcome === 'outside' && provider === 'codex') return '{"edits":[{"path":"../secret.py","text":"bad"}]}';
      return invoke(provider, ...rest);
    };
    const result = runProject({ ...args, check: async () => 'FAIL' });
    if (outcome === 'ambiguous') await expect(result).rejects.toThrow();
    else expect(await result).toContain('未交付');
    expect(row().phase).toBe({ test: 'failed', review: 'rejected', ambiguous: 'unknown', outside: 'invalid' }[outcome]);
  });
}

test('source sharing requires a pinned action, recovery distinguishes review from an uncertain request', async () => {
  const { args, calls, root } = fixture();
  const { environment, ...spec } = args.project;
  const home = join(root, 'agent-home');
  mkdirSync(home, { mode: 0o700 });
  const path = args.path + '.project';
  const sender = { deviceId: 'phone', boxPubKey: 'box', signPubKey: 'sign', pairedAt: 1 };
  const peer = { ...sender, deviceId: 'desktop', boxPubKey: 'other', signPubKey: 'other' };
  writeFileSync(join(home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [sender, peer] }));
  writeFileSync(path + '.json', JSON.stringify(spec), { mode: 0o600 });
  await initializeNativeSubscriptions(path, home, sender.deviceId, undefined, path + '.json', args.host);
  const { db } = openPilotFile(path);
  for (const phase of ['reviewed', 'reviewing']) {
    const id = randomUUID();
    db.run("INSERT INTO turns VALUES(?,?,NULL,0,'sending',NULL,NULL)", [id, 'test']);
    db.run('INSERT INTO project_runs(id,phase,candidate) VALUES(?,?,?)', [id, phase, (phase === 'reviewed' ? 'a' : 'b').repeat(64)]);
  }
  db.close();
  const api = pilotApi(home, path, () => 1, true, args.host);
  try {
    expect(reviewTurns(path)).toMatchObject([{ state: 'unknown' }, { state: 'cancelled' }]);
    const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
    const open = (recipient = sender) => {
      const r = api.handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true, automaticText: true }, recipient);
      if (r?.type !== 'super.open.response') throw Error('Open failed');
      return r;
    };
    const first = open();
    api.handle({ ...base, type: 'super.command.request', token: first.token,
      command: { commandId: randomUUID(), expiresAt: Date.now() + 5000, action: { type: 'configure', enabled: true, expectedRevision: 0 } } }, sender);
    const opened = open();
    expect(opened.sourceProject?.files).toEqual(['calc.py', 'test.py']);
    expect(opened.sourceProject?.candidates).toEqual([{ phase: 'reviewed', candidate: 'a'.repeat(64) }]);
    const chat = open(peer);
    expect(chat.sourceProject).toEqual(opened.sourceProject);
    const created = api.handle({ ...base, type: 'super.command.request', token: chat.token,
      command: { commandId: randomUUID(), expiresAt: Date.now() + 5000,
        action: { type: 'conversation.create', title: 'Shared' } } }, peer);
    if (created?.type !== 'super.command.response' || !created.result.ok) throw Error('create');
    expect(api.handle({ ...base, type: 'super.command.request', token: chat.token,
      command: { commandId: randomUUID(), expiresAt: Date.now() + 5000, action: {
        type: 'task.create', conversationId: created.result.id, projectId: opened.projects![0]!.projectId,
        environmentRevision: 1, expectedRevision: 1, goal: 'Test',
        source: { operation: 'develop', pin: '0'.repeat(64) },
      } } }, peer)).toMatchObject({ type: 'super.error', reason: 'unavailable' });
    for (const source of [undefined, { operation: 'develop' as const, pin: '0'.repeat(64) }]) {
      const response = api.handle({ ...base, type: 'super.command.request', token: opened.token,
        command: { commandId: randomUUID(), expiresAt: Date.now() + 5000, action: {
          type: 'task.create', conversationId: randomUUID(), projectId: opened.projects![0]!.projectId,
          environmentRevision: 1, expectedRevision: 1, goal: '[trine:develop] forged', source,
        } } }, sender);
      expect(response?.type).toBe('super.error');
    }
    expect(calls).toEqual([]);
    expect(api.handle({ ...base, type: 'super.command.request', token: chat.token,
      command: { commandId: randomUUID(), expiresAt: Date.now() + 5000, action: {
        type: 'task.create', conversationId: created.result.id, projectId: chat.projects![0]!.projectId,
        environmentRevision: 1, expectedRevision: chat.revision, goal: 'Test',
        source: { operation: 'develop', pin: chat.sourceProject!.pin },
      } } }, peer)).toMatchObject({ type: 'super.command.response', result: { ok: true } });
  } finally { api.close(); }
});

test('native briefing defaults to GitHub and pins Google only on explicit registration', async () => {
  const { args, root } = fixture();
  const home = join(root, 'phone-home');
  mkdirSync(home, { mode: 0o700 });
  const sender = { deviceId: 'phone', boxPubKey: 'box', signPubKey: 'sign', pairedAt: 1 };
  writeFileSync(join(home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [sender] }));
  for (const source of [undefined, 'snapshot', 'google'] as const) {
    const path = args.path + '.' + source;
    const register = () => initializeNativeSubscriptions(path, home, sender.deviceId, 'example/app', undefined, args.host, source);
    if (source === 'google') await expect(register()).rejects.toThrow();
    writeFileSync(path + '.google.json', JSON.stringify({
      client_id: 'fixture', client_secret: 'synthetic', refresh_token: 'fixture',
    }), { mode: 0o600 });
    await register();
    const { db, config } = openPilotFile(path);
    db.close();
    expect(config.githubOnly).toBe(source === undefined ? true : undefined);
    expect(!!config.googlePin).toBe(source === 'google');
  }
});

for (const interrupt of ['user edit','stop','plan change'] as const) {
  test('isolated preparation fences late writes on ' + interrupt, async () => {
    const { args, root, calls } = fixture();
    const controller = new AbortController();
    const pending = Promise.withResolvers<void>();
    const invoke = args.host.invoke;
    let active = true;
    args.host.invoke = async (...input) => {
      const output = await invoke(...input);
      await pending.promise;
      return output;
    };
    const work = runProject({...args, signal:controller.signal, active:() => active});
    expect(calls).toHaveLength(2);
    if (interrupt === 'stop') controller.abort();
    if (interrupt === 'plan change') active = false;
    const original = join(root,'calc.py');
    if (interrupt === 'user edit') writeFileSync(original,'concurrent edit');
    pending.resolve();
    await expect(work).rejects.toThrow();
    expect(readFileSync(original,'utf8')).toBe(interrupt === 'user edit' ? 'concurrent edit' : 'def add(a,b): return a-b\n');
    expect(calls).toHaveLength(2);
    expect(() => readFileSync(join(args.path + '.work-' + args.id,'candidate.patch'))).toThrow();
  });
}
