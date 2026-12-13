import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { assemble, capacity, ContextJournal, contextSchema } from './context.ts';
import { decide, type Policy, type Tier } from './controller.ts';

const limits = { total: 32000, output: 8000, overhead: 4000 };
const scope = { topic: 'a', project: 'dev', fingerprint: 'one', revision: 1 };
const goal = 'Synthetic goal';
const request = { goal, steps: ['implementation'], constraints: [] };

test('independent input, shared output, compaction and overhead are each charged once', () => {
  expect(capacity(limits)).toBe(20000);
  expect(capacity({ ...limits, total: undefined, input: 32000 })).toBe(28000);
  expect(capacity({ ...limits, input: 18000, compact: 15000 })).toBe(11000);
  expect(capacity({ output: 0, overhead: 0 })).toBe(0);
  expect(capacity({ ...limits, overhead: -1 })).toBe(0);
});

test('10k turns retain corrected constraints and exclude deleted, foreign and disabled memory', () => {
  const db = new Database(':memory:');
  db.exec(contextSchema);
  const journal = new ContextJournal(db);
  for (const other of [{ project: 'other' }, { topic: 'b' }, { fingerprint: 'two' }, { revision: 2 }]) {
    journal.put({ ...scope, ...other }, 'rule', 'constraint', 'foreign');
  }
  journal.put(scope, 'rule', 'constraint', 'early');
  journal.put(scope, 'memo', 'memory', 'private');
  journal.put(scope, 'source', 'turn', 'deleted');
  expect(journal.read(scope, true).recent.map(r => r.text)).toContain('private');
  journal.remove(scope, 'source');
  for (let i = 0; i < 10000; i++) {
    if (i === 5000) journal.put(scope, 'rule', 'constraint', 'corrected');
    journal.put(scope, String(i), 'turn', '测试'.repeat(20));
    const data = journal.read(scope, false);
    const input = assemble({ ...request, constraints: data.constraints }, data.recent, 'fast', 'balanced', 500)!;
    expect(input.used).toBeLessThanOrEqual(input.budget);
    expect(input.used).toBe(Buffer.byteLength(input.body));
    expect(input.body).not.toMatch(/deleted|foreign|private/);
    expect(JSON.parse(input.body).constraints).toEqual([{ id: 'rule', text: i < 5000 ? 'early' : 'corrected' }]);
  }
  const first = { id: '0', sourceRevision: 1 };
  const last = { id: '9999', sourceRevision: 1 };
  const data = journal.read(scope, false, [first, last, first]);
  expect(data.required.map(r => r.id)).toEqual(['0', '9999']);
  expect(data.recent.map(r => r.id)).not.toContain('9999');
  expect(assemble({ ...request, references: data.required }, data.recent, 'fast', 'balanced', 200)).toBeUndefined();
  for (const other of [{ project: 'other' }, { topic: 'b' }, { fingerprint: 'two' }, { revision: 2 }]) {
    expect(journal.read({ ...scope, ...other }, false, [first]).missing).toBe(true);
  }
  expect(journal.read(scope, true, [{ ...first, id: 'memo' }]).missing).toBe(true);
  const summary = [{ ...first, kind: 'fact' as const, text: '测试' }];
  expect(journal.segment(scope, first)?.save(summary)).toEqual(summary);
  expect(journal.segment(scope, last)).toBeUndefined();
  journal.put(scope, '0', 'turn', 'corrected');
  expect(journal.read(scope, false, [first]).missing).toBe(true);
  const current = { ...first, sourceRevision: 2 };
  expect(journal.segment(scope, current)?.cached).toBeUndefined();
  expect(journal.read(scope, false, [current]).required).toEqual([{ ...current, text: 'corrected' }]);
  journal.remove(scope, '0');
  expect(journal.read(scope, false, [current]).missing).toBe(true);
  db.close();
}, 15000);

test('expand for mandatory material only and never truncate it', () => {
  const large = { ...request, goal: 'x'.repeat(180000) };
  expect(assemble(large, [], 'deep', 'balanced', 800000)?.budget).toBe(256000);
  expect(assemble(large, [], 'deep', 'conservative', 800000)).toBeUndefined();
  expect(assemble(large, [], 'deep', 'aggressive', 110000)).toBeUndefined();
  expect(assemble(request, [{ id: 'a', text: large.goal }], 'fast', 'balanced', 800000)?.budget).toBe(8000);
});

test('one escalation before execution, fixed selection and hard limits cannot silently fall back', async () => {
  const calls: Tier[] = [];
  const policy: Policy = {
    maxCalls: 2, maxTotalCalls: 6, maxInput: 32000,
    models: (['fast', 'standard', 'deep'] as const).map(tier => ({
      id: tier, version: 'v1', tier, limits, run: async ({ body }) => {
        calls.push(tier);
        return { type: 'propose', goal: JSON.parse(body).goal, steps: request.steps, checks: ['review', 'tests'] };
      },
    })),
  };
  const run = (text: string, pin?: string, maxCalls = 2) => decide({
    remainingMicros: () => undefined, policy: () => ({ ...policy, maxCalls }), pin, request: { ...request, goal: text }, recent: [],
    signal: new AbortController().signal, reserve: (_, max) => calls.length < max, valid: () => true,
  });
  expect(await run('解释此字段')).toBeNull();
  expect(calls.splice(0)).toEqual(['fast', 'deep']);
  expect(await run('深度分析架构')).toBeNull();
  expect(calls.splice(0)).toEqual(['deep']);
  expect(await run(goal)).toBeNull();
  expect(calls.splice(0)).toEqual(['standard']);
  expect(await run(goal, 'removed')).toBe('model_unavailable');
  expect(await run('架构取舍', 'fast')).toBe('needs_clarification');
  expect(await run('解释此字段', undefined, 1)).toBe('budget_exhausted');
  expect(calls).toEqual(['fast']);
});

test('segment coverage recovers from interrupted writes and rebuilds from current source versions', () => {
  const db = new Database(':memory:');
  db.exec(contextSchema);
  const journal = new ContextJournal(db);
  for (let i = 0; i < 24; i++) journal.put(scope, String(i), 'turn', 'example');
  const ranges = () => db.query('SELECT firstSeq,lastSeq FROM context_segments ORDER BY lastSeq').all();
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON context_segments WHEN NEW.lastSeq=24 BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => journal.read(scope, false)).toThrow('interrupted');
  expect(ranges()).toEqual([{ firstSeq: 1, lastSeq: 12 }]);
  db.exec('DROP TRIGGER stop');
  new ContextJournal(db).read(scope, false);
  expect(ranges()).toHaveLength(2);
  journal.put(scope, '13', 'turn', 'replacement');
  expect(ranges()).toHaveLength(1);
  journal.read(scope, false);
  expect(ranges()).toHaveLength(2);
  journal.remove(scope, '0');
  expect(ranges()).toEqual([]);
  journal.read(scope, false);
  expect(ranges()).toEqual([{ firstSeq: 2, lastSeq: 13 }]);
  db.close();
});

test('extracts are bound to original versions and cannot invalidate segment checkpoints', () => {
  const db = new Database(':memory:');
  db.exec(contextSchema);
  const journal = new ContextJournal(db);
  const source = { id: '0', sourceRevision: 1, excerpt: true };
  for (let i = 0; i < 12; i++) journal.put(scope, String(i), 'turn', '早期决定。补充说明。');
  const late = journal.prepareExcerpt(scope, source)!;
  journal.put(scope, '0', 'turn', 'New decision. Details.');
  expect(late()).toBe(false);
  const current = { ...source, sourceRevision: 2 };
  expect(journal.read(scope, false, [current]).required).toEqual([{ ...current, text: 'New decision.' }]);
  expect(journal.prepareExcerpt(scope, current)).toBeUndefined();
  expect(db.query('SELECT lastSeq FROM context_segments').all()).toHaveLength(1);
  const full = { id: '0', sourceRevision: 2 };
  expect(journal.read(scope, false, [current, full, current]).required).toEqual([{ ...full, text: 'New decision. Details.' }]);
  journal.remove(scope, '0');
  journal.put(scope, '0', 'turn', '替换。新内容。');
  expect(journal.read(scope, false, [source]).missing).toBe(true);
  expect(journal.read(scope, false, [current]).missing).toBe(true);
  expect(journal.read(scope, false, [{ ...current, sourceRevision: 3 }]).required[0]?.text).toBe('替换。');
  db.close();
});

test('segment summaries bind quotes to current originals and expire on reordering', () => {
  const db = new Database(':memory:');
  db.exec(contextSchema);
  const journal = new ContextJournal(db);
  for (let i = 0; i < 25; i++) journal.put(scope, String(i), 'turn', 'Record ' + i);
  journal.read(scope, false);
  const anchor = { id: '12', sourceRevision: 1 };
  const prepare = () => journal.segment(scope, anchor)!;
  expect(journal.segment({ ...scope, revision: 2 }, anchor)).toBeUndefined();
  expect(journal.segment(scope, { ...anchor, sourceRevision: 2 })).toBeUndefined();
  const segment = prepare();
  expect(segment.originals.map(r => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 12)));
  const items = (['fact', 'decision', 'open'] as const).map((kind, i) =>
    ({ kind, id: String(i + 12), sourceRevision: 1, text: 'Record ' + (i + 12) }));
  expect(segment.save([{ ...items[0]!, text: 'invented' }])).toBeUndefined();
  expect(segment.save([{ ...items[0]!, sourceRevision: 2 }])).toBeUndefined();
  expect(segment.save(items)).toEqual(items);
  expect(new ContextJournal(db).segment(scope, anchor)?.cached).toEqual(items);
  journal.remove(scope, '0');
  journal.read(scope, false);
  expect(segment.save(items)).toBeUndefined();
  expect(prepare().cached).toBeUndefined();
  const pending = prepare();
  journal.put(scope, '11', 'turn', 'replacement');
  journal.read(scope, false);
  expect(pending.save(items)).toBeUndefined();
  db.close();
});

test('10k turns rank scoped older matches once and follow corrections and withdrawals', () => {
  const db = new Database(':memory:');
  db.exec(contextSchema);
  const journal = new ContextJournal(db);
  const query = '修复导出 CACHE cache';
  for (const other of [{ project: 'other' }, { topic: 'b' }, { fingerprint: 'two' }, { revision: 2 }]) {
    journal.put({ ...scope, ...other }, 'foreign', 'turn', query);
  }
  journal.put(scope, 'memo', 'memory', query);
  journal.put(scope, 'rule', 'constraint', query);
  journal.put(scope, 'first', 'turn', '导出 Cache');
  journal.put(scope, 'second', 'turn', '缓存导出');
  journal.put(scope, 'third', 'turn', 'cache cache cache');
  journal.put(scope, 'explicit', 'turn', query);
  for (let i = 0; i < 10000; i++) journal.put(scope, String(i), 'turn', 'background');
  journal.put(scope, 'latest', 'turn', query);
  expect(journal.read(scope, false, [], 'background').related.map(r => r.id))
    .toEqual(['9988', '9987', '9986', '9985']);
  const read = (goal?: string) => journal.read(scope, false, [{ id: 'explicit', sourceRevision: 1 }], goal);
  expect(read().related).toEqual([]);
  expect(read('uncached').related).toEqual([]);
  const matches = () => read(query).related;
  expect(matches().map(r => r.id)).toEqual(['first', 'third', 'second']);
  expect(new ContextJournal(db).read(scope, false, [{ id: 'explicit', sourceRevision: 1 }], query).related)
    .toEqual(matches());
  journal.put(scope, 'first', 'turn', 'unrelated');
  journal.put(scope, 'second', 'turn', '修复导出');
  journal.remove(scope, 'third');
  expect(matches()).toEqual([{ id: 'second', sourceRevision: 2, text: '修复导出' }]);
  db.close();
}, 15000);

test('optional matches skip oversized or already quoted records without expanding the budget', () => {
  const source = { id: 'quoted', sourceRevision: 1, text: 'quote' };
  const small = { ...source, id: 'small', text: '导出' };
  const mandatory = { ...request, constraints: [{ id: 'rule', text: 'keep' }],
    references: [{ ...source, id: 'explicit' }], summary: [{ ...source, kind: 'fact' as const }] };
  const packet = assemble(mandatory, [], 'fast', 'balanced', 32000,
    [source, { ...source, id: 'large', text: 'x'.repeat(8000) }, small])!;
  expect(packet.budget).toBe(8000);
  expect(packet.used).toBe(Buffer.byteLength(packet.body));
  expect(JSON.parse(packet.body)).toEqual({ ...mandatory, history: [], related: [small] });
});

test('planner token and cost ceilings apply to the exact payload before dispatch', async () => {
  const bodies: string[] = [];
  const meter = { countInput: (body: string): number => JSON.parse(body).history.length ? 11 : 10,
    maxInputTokens: 10, maxOutputTokens: 4, inputMicros: 2, outputMicros: 3 };
  const model = { id: 'alpha', version: 'v1', tier: 'standard' as const, limits,
    run: async ({ body }: { body: string }) => { bodies.push(body); return { type: 'answer', text: 'ok' }; } };
  const run = (pricing?: typeof meter, maxPlannerMicros = 32) => {
    const policy: Policy = { models: [{ ...model, meter: pricing }], maxPlannerMicros,
      maxCalls: 1, maxTotalCalls: 1, maxInput: 8000 };
    return decide({ remainingMicros: () => maxPlannerMicros, policy: () => policy, request, recent: [{ id: 'optional', text: '历史' }],
      signal: new AbortController().signal, valid: () => true, reserve: () => true });
  };
  expect(await run()).toBe('budget_exhausted');
  for (const bad of [{ maxInputTokens: 9 }, { countInput: () => NaN }, { inputMicros: NaN },
    { outputMicros: -1 }, { inputMicros: Number.MAX_SAFE_INTEGER }, { countInput: () => { throw Error(); } }]) {
    expect(await run({ ...meter, ...bad })).toBe('budget_exhausted');
  }
  expect(await run(meter, 31)).toBe('budget_exhausted');
  expect(bodies).toEqual([]);
  expect(await run(meter)).toEqual({ type: 'answer', text: 'ok' });
  expect(await run({ ...meter, maxInputTokens: 20 })).toEqual({ type: 'answer', text: 'ok' });
  expect(bodies.map(body => JSON.parse(body).history)).toEqual([[], []]);
});
