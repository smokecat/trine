import { expect, test } from 'bun:test';
import { orchestrate, type ParallelRun } from './orchestrator.ts';
import { QuotaRefused, type Provider, type SubscriptionHost } from './subscriptions.ts';

const accounts = { codex: 'a', gemini: 'b', claude: 'c' };
const first = { engine: 'gemini', task: 'explore' };
const second = { engine: 'codex', task: 'verify' };
const parallel = { mode: 'parallel', first, second, merge: 'claude' };
function fixture(plan: unknown, worker: (p: Provider) => Promise<string> = async p => p) {
  const calls: string[] = [];
  const releases: Provider[][] = [];
  const host: SubscriptionHost = {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(p, _, body, signal, selected, purpose) {
      calls.push(p);
      if (purpose === 'planner') return typeof plan === 'string' ? plan : JSON.stringify(plan);
      expect(JSON.parse(body).history).toBeUndefined();
      if (p === 'claude') expect(JSON.parse(body).previous).toEqual(['gemini', 'codex']);
      return worker(p);
    },
  };
  const run = (allow = true, revision?: ParallelRun) => orchestrate(host, accounts, 'example',
    [{ goal: 'earlier', answer: 'answer', status: '已回复' }], new AbortController().signal, () => true,
    async (_, targets) => { releases.push([...targets]); return allow; }, undefined, undefined, revision);
  return { run, calls, releases };
}

test('specialist selection and progress require no fixed team', async () => {
  const single = fixture({ mode: 'delegate', first });
  expect(await single.run()).toBe('gemini');
  expect(single.calls).toEqual(['codex','gemini']);
  expect(single.releases).toEqual([['gemini']]);
  const progress = fixture({ mode: 'progress' });
  expect(await progress.run()).toContain('「earlier」 · 已回复');
  expect(progress.calls).toEqual(['codex']);
  expect(await fixture({ mode: 'stop' }).run()).toContain('尚未取消');
});

test('a parallel plan waits for both jobs and releases only selected providers', async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(parallel, async p => { if (p === 'gemini') await gate.promise; return p; });
  const work = f.run();
  await Bun.sleep(10);
  expect(f.calls).toEqual(['codex', 'gemini', 'codex']);
  gate.resolve();
  expect(await work).toBe('claude');
  expect(f.releases).toEqual([['gemini', 'codex'], ['claude']]);
});

test('invalid plans, denied handoff and mixed failures cannot expand disclosure', async () => {
  for (const plan of ['broken', { ...parallel, second: first }, { ...parallel, shell: 'none' },
    { mode: 'delegate', first: { ...first, engine: 'external' } }]) {
    const bad = fixture(plan);
    expect(await bad.run()).toContain('没有派发');
    expect(bad.calls).toEqual(['codex']);
  }
  const blocked = fixture(parallel);
  await expect(blocked.run(false)).rejects.toThrow();
  expect(blocked.calls).toEqual(['codex']);
  const failure = fixture(parallel, async p => { throw p === 'gemini' ? new QuotaRefused() : Error('unknown'); });
  await expect(failure.run()).rejects.toThrow('unknown');
  expect(failure.calls).not.toContain('claude');
});

test('a reused B is never delivered alone on A refusal or unknown outcome', async () => {
  const revision: ParallelRun = {
    reuse: { branch: 'branchB', output: 'codex', decision: { mode: 'parallel', merge: 'claude',
      first: { engine: 'gemini', task: 'explore' }, second: { engine: 'codex', task: 'verify' } } },
    save() {}, returned() {},
  };
  for (const error of [new QuotaRefused(), Error('unknown')]) {
    const f = fixture(parallel, async () => { throw error; });
    await expect(f.run(true, revision)).rejects.toThrow(error.message);
    expect(f.calls).toEqual(['gemini']);
    expect(f.releases).toEqual([['gemini']]);
  }
});

test('project analysis returns a host receipt and sends excerpts only to the actual planner provider', async () => {
  const files = { 'TODO.md': { excerpt: 'check formatting', truncated: false } };
  const seen: string[] = [];
  const host: SubscriptionHost = {
    async refresh() {},
    inspect: p => ({ fingerprint: accounts[p], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(p, _, body, __, ___, purpose) {
      seen.push(p);
      if (p === 'codex') throw new QuotaRefused();
      if (purpose === 'planner') return JSON.stringify({ mode: 'project', create: true,
        host: 'lab', space: 'demo', followUp: 'review tasks' });
      expect(JSON.parse(body)).toMatchObject({ files, receipts: ['created demo', expect.any(String)] });
      return 'reviewed';
    },
  };
  const result = await orchestrate(host, accounts, 'create demo and review tasks from lab', [],
    new AbortController().signal, () => true, async () => true, undefined, ['codex', 'gemini'],
    undefined, undefined, {
      ensure: space => 'created ' + space,
      async inspect(space, machine) {
        expect([space, machine]).toEqual(['demo', 'lab']);
        return files;
      },
    });
  expect(result).toContain('created demo');
  expect(result).toContain('reviewed');
  expect(seen).toEqual(['codex', 'gemini', 'gemini']);
});
