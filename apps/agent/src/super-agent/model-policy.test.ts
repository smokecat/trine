import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ModelPolicy, type Experiment } from './model-policy.ts';
import { decide, type Policy, type Tier } from './controller.ts';

function setup() {
  const db = new Database(':memory:');
  let now = 20 * 7 * 86400000;
  const policy: Policy = {
    maxInput: 500000,
    maxCalls: 2,
    maxTotalCalls: 4,
    maxPlannerMicros: 10,
    models: ['base', 'new'].map((id) => ({
      id,
      version: 'v1',
      tier: 'deep',
      limits: { total: 400000, compact: 300000, output: 1000, overhead: 4000 },
      async run() {
        return {};
      },
    })),
  };
  const config: Experiment = {
    scene: 'planning',
    baseline: 'base',
    candidate: 'new',
    scope: 'fake',
    trial: { maxTasks: 100, maxPlannerMicros: 10 },
    allowAutomatic: true,
    observe: (m) => ({ version: m.version, compatible: true, observedAt: now }),
    lowRisk: (goal) => goal === 'safe',
  };
  const open = () =>
    new ModelPolicy(
      db,
      () => now,
      'environment',
      policy,
      config,
      () => true,
    );
  const p = open();
  const change = (option: Parameters<ModelPolicy['change']>[1]) => p.change(p.view().revision, option);
  return {
    db,
    policy,
    p,
    config,
    open,
    change,
    advance() {
      now += 7 * 86400000;
    },
  };
}

test('opt in, capped windows, frozen choices, missing evidence and explicit pin removal', () => {
  const { p, policy, db, config, change, open } = setup();
  expect(p.view()).toMatchObject({ preset: 'balanced', mode: 'recommend', analytics: false });
  p.record('deep', 'initial', 10, 100);
  expect(p.view().calls).toBe(0);
  p.bind('initial', 'safe');
  expect(change('aggressive')).toBe(true);
  expect(p.change(0, 'enable')).toBe(false);
  expect(p.view().models[0]?.ceiling).toBe(296000);
  expect(open().resolve('initial', policy, 'safe', false)?.preset).toBe('balanced');
  change('enable');
  p.record('deep', 'initial', 10, 64000);
  expect(p.view()).toMatchObject({ calls: 1, expanded: 1 });
  expect(p.outcome('initial', 'base', { source: 'normal', passed: true, micros: 1, latency: 1 })).toBe(false);
  p.bind('pinned', 'safe', 'new');
  config.observe = () => undefined;
  expect(p.resolve('pinned', policy, 'safe', true)).toBeUndefined();
  config.observe = () => ({ version: 'changed', compatible: true, observedAt: 0 });
  expect(p.view().models[1]?.available).toBe(false);
  expect(p.resolve('initial', policy, 'safe', false)).toBeUndefined();
  change('clear');
  expect(p.view().calls).toBe(0);
  expect(db.query('SELECT * FROM model_counts').all()).toHaveLength(0);
  db.close();
});

test('only independent comparable results across two periods qualify, trial needs separate authority', () => {
  const { p, policy, db, change, advance, config } = setup();
  config.allowAutomatic = false;
  expect(change('automatic')).toBe(false);
  config.allowAutomatic = true;
  change('enable');
  change('automatic');
  const score = (task: string, model: string) =>
    p.outcome(task, model, { source: 'normal', passed: model === 'new', micros: 2, latency: 8 });
  for (let i = 0; i < 2; i++) {
    for (const model of ['base', 'new'])
      for (let n = 0; n < 16; n++) {
        const task = model + i + '-' + n;
        p.bind(task, 'safe', model);
        expect(score(task, model)).toBe(true);
        expect(score(task, model)).toBe(false);
      }
    if (!i) {
      expect(p.view().recommended).toBe(false);
      advance();
    }
  }
  expect(p.view()).toMatchObject({ recommended: true, adopted: true });
  p.bind('allowed', 'safe');
  p.bind('denied', 'sensitive');
  expect(p.resolve('allowed', policy, 'safe', false)?.defaultModel).toBe('new');
  expect(p.resolve('denied', policy, 'sensitive', false)?.defaultModel).toBe('base');
  expect(p.resolve('allowed', policy, 'sensitive', false)).toBeUndefined();
  expect(change('rollback')).toBe(true);
  p.bind('after', 'safe');
  expect(p.resolve('after', policy, 'safe', false)?.defaultModel).toBe('base');
  expect(p.resolve('allowed', policy, 'safe', false)?.defaultModel).toBe('new');
  p.quarantine();
  expect(p.resolve('allowed', policy, 'safe', false)).toBeUndefined();
  change('clear');
  expect(p.view().candidateSamples).toBe(0);
  db.close();
});

test('trial allocation is stable and respects a lifetime task budget', () => {
  const { p, policy, db, config, change } = setup();
  config.trial!.maxTasks = 2;
  change('enable');
  change('automatic');
  const sampled: string[] = [];
  for (let i = 0; i < 300; i++) {
    p.bind(String(i), 'safe');
    if (p.resolve(String(i), policy, 'safe', false)?.defaultModel === 'new') sampled.push(String(i));
  }
  expect(sampled).toHaveLength(2);
  expect(p.resolve(sampled[0]!, policy, 'safe', false)?.defaultModel).toBe('new');
  change('disable');
  expect(p.resolve(sampled[0]!, policy, 'safe', false)).toBeUndefined();
  db.close();
});

test('paired synthetic workloads compare fixed fast, fixed deep and automatic plans', async () => {
  const rows = [];
  for (const pin of ['fast', 'deep', undefined]) {
    let calls = 0,
      escalations = 0,
      bytes = 0,
      interventions = 0,
      passed = 0,
      falseClaims = 0;
    const first: number[] = [];
    for (const goal of ['explain this', 'implement', 'architecture', 'explain complex']) {
      let elapsed = 0;
      const request = { goal, steps: ['implementation'], constraints: [] };
      const policy: Policy = {
        maxInput: 10000,
        maxCalls: 2,
        maxTotalCalls: 2,
        models: (['fast', 'standard', 'deep'] as Tier[]).map((tier) => ({
          id: tier,
          version: 'v1',
          tier,
          limits: { input: 10000, overhead: 0, output: 100 },
          async run() {
            elapsed += { fast: 10, standard: 20, deep: 40 }[tier];
            if (goal === 'explain complex' && tier === 'fast') return { type: 'escalate' };
            if (goal.startsWith('explain')) return { type: 'answer', text: 'fixture' };
            return { type: 'propose', goal, steps: request.steps, checks: ['review', 'tests'] };
          },
        })),
      };
      const result = await decide({
        policy: () => policy,
        pin,
        request,
        signal: new AbortController().signal,
        recent: [],
        valid: () => true,
        remainingMicros: () => undefined,
        reserve(row) {
          calls++;
          bytes += row.used;
          if (row.reason === 'requested') escalations++;
          return true;
        },
      });
      if (typeof result === 'string') interventions++;
      else if (goal.startsWith('explain') ? result?.type === 'answer' : result === null) passed++;
      else falseClaims++;
      if (elapsed) first.push(elapsed);
    }
    rows.push({ mode: pin ?? 'auto', calls, escalations, bytes, interventions, passed, falseClaims, first });
  }
  expect(rows.map(({ calls, escalations, bytes, interventions, first }) =>
    [calls, escalations, bytes, interventions, first])).toEqual([
    [2, 0, 163, 3, [10, 10]],
    [4, 0, 320, 0, [40, 40, 40, 40]],
    [5, 1, 428, 0, [10, 20, 40, 50]],
  ]);
  expect(rows.map((r) => r.passed)).toEqual([1, 4, 4]);
  expect(rows.map((r) => r.falseClaims)).toEqual([0, 0, 0]);
});

import { ModelCatalog } from './model-catalog.ts';

test('passive discovery, cache expiry, unknown alias, compact boundary, refresh backoff and revocation', () => {
  let now = 0,
    reads = 0;
  const catalog = new ModelCatalog(() => now);
  const { db, policy } = setup();
  const m = {
    ...policy.models[0]!,
    meter: { countInput: () => 1, maxInputTokens: 200, maxOutputTokens: 10, inputMicros: 1, outputMicros: 1 },
  };
  const entry = { id: m.id, compatible: true, version: m.version };
  const tokens = { total: 300, output: 10, overhead: 20 };
  const read = () => {
    reads++;
    return [
      { ...entry, tokens },
      { id: 'unknown', compatible: true },
    ];
  };
  expect(catalog.refresh(read)).toBe(true);
  expect(catalog.refresh(read)).toBe(false);
  expect(reads).toBe(1);
  expect(catalog.observe(m)?.compatible).toBe(true);
  expect(catalog.list()[1]?.version).toBeNull();
  catalog.publish([{ ...entry, tokens: { ...tokens, compact: 210 } }]);
  expect(catalog.observe(m)?.compatible).toBe(false);
  catalog.publish([entry]);
  expect(catalog.observe(m)?.compatible).toBe(false);
  now += 86400000;
  expect(catalog.observe(m)).toBeUndefined();
  expect(
    catalog.refresh(() => {
      throw Error();
    }),
  ).toBe(false);
  expect(catalog.refresh(read)).toBe(false);
  expect(catalog.refresh(read, true)).toBe(true);
  catalog.revoke();
  expect(catalog.observe(m)).toBeUndefined();
  db.close();
});

test('three confirmed regressions freeze new assignments, stale versions cannot revive them', () => {
  const { p, policy, change, db, advance } = setup();
  change('enable');
  change('automatic');
  for (let i = 0; i < 32; i++) {
    if (i === 16) advance();
    for (const model of ['base', 'new']) {
      p.bind(model + i, 'safe', model);
      p.outcome(model + i, model, { source: 'normal', passed: model === 'new', micros: 1, latency: 5 });
    }
  }
  expect(p.view().adopted).toBe(true);
  for (let n = 0; n < 3; n++) {
    p.bind('failure' + n, 'safe');
    p.outcome('failure' + n, 'new', { source: 'normal', passed: false, micros: 1, latency: 5 });
  }
  expect(p.view()).toMatchObject({ adopted: false, frozen: true });
  p.bind('after', 'safe');
  expect(p.resolve('after', policy, 'safe', false)?.defaultModel).toBe('base');
  policy.models[0]!.version = 'v2';
  expect(p.resolve('after', policy, 'safe', false)).toBeUndefined();
  db.close();
});

test('manual adoption starts a fresh regression window across reopen and late feedback', () => {
  const { p, db, change, advance, open } = setup();
  change('enable');
  const score = (task: string, model: string, passed: boolean) =>
    open().outcome(task, model, { source: 'normal', passed, micros: 1, latency: 1 });
  for (let i = 0; i < 32; i++) {
    if (i === 16) advance();
    for (const model of ['base', 'new']) {
      p.bind(model + i, 'safe', model);
      expect(score(model + i, model, model === 'new' && i < 30)).toBe(true);
    }
  }
  p.bind('late', 'safe', 'new');
  expect(change('adopt')).toBe(true);
  expect(score('late', 'new', false)).toBe(true);
  for (let i = 0; i < 3; i++) {
    expect(p.view().adopted).toBe(true);
    p.bind('current' + i, 'safe');
    expect(score('current' + i, 'new', false)).toBe(true);
  }
  expect(p.view()).toMatchObject({ adopted: false, frozen: true });
  db.close();
});

test('optional statistics omit free text, tolerate lost writes and cannot reuse cleared feedback', () => {
  const { p, db, config, change, open } = setup();
  config.lowRisk = () => true;
  const goal = 'synthetic private prompt';
  const tables = ['model_links', 'model_adoption_links', 'model_samples', 'model_counts'];
  const stats = () => tables.flatMap(table => db.query('SELECT * FROM ' + table).all());
  p.bind('disabled', goal);
  p.record('fast', 'initial', 12, 100);
  expect(stats()).toEqual([]);
  change('enable');
  p.bind('enabled', goal);
  p.bind('unfinished', goal);
  const result = { source: 'normal' as const, passed: true, micros: 1, latency: 1 };
  expect(p.outcome('enabled', 'base', result)).toBe(true);
  p.record('fast', 'initial', 12, 100);
  expect(JSON.stringify(stats())).not.toContain(goal);
  db.exec("CREATE TRIGGER lose BEFORE INSERT ON model_counts BEGIN SELECT RAISE(ABORT,'lost'); END");
  p.record('deep', 'requested', 12, 100);
  expect(p.view().lost).toBe(1);
  expect(change('clear')).toBe(true);
  expect(stats()).toEqual([]);
  change('enable');
  expect(open().outcome('unfinished', 'base', result)).toBe(false);
  expect(p.view()).toMatchObject({ baselineSamples: 0, candidateSamples: 0, recommended: false });
  db.close();
});
