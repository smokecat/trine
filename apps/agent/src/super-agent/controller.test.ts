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
    policy: () => ({ ...policy, maxCalls }), pin, request: { ...request, goal: text }, recent: [],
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
