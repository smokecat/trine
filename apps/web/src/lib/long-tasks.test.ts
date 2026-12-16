import { expect, test } from 'bun:test';
import type { LongTaskSummary } from '@trine/core';
import { latestBySession } from './long-tasks.ts';

const original: LongTaskSummary = {
  id: crypto.randomUUID(), sessionId: 's', title: 'build', status: 'running', revision: 1,
  createdAt: 1, updatedAt: 1, deadline: 100_000, lastProgressAt: 1, tokensUsed: 0, tokenBudget: 500,
  timeUsedSeconds: 0, turns: 0, retries: 0, failures: 0, reason: '', progress: '',
};

test('摘要不会被历史翻页、旧版本重放或其他机器的同名会话覆盖', () => {
  const paused = { ...original, status: 'paused', revision: 2, updatedAt: 2 } as const;
  const latest = { ...original, id: crypto.randomUUID(), createdAt: 3, updatedAt: 3 };
  const first = latestBySession({}, 'm', [paused, original]);
  expect(first['m/s']).toBe(paused);
  expect(latestBySession(first, 'm', [original, paused])).toBe(first);
  const current = latestBySession(first, 'm', [latest]);
  expect(latestBySession(current, 'm', [{ ...paused, revision: 4, updatedAt: 4 }])).toBe(current);
  expect(latestBySession(current, 'n', [paused])).toEqual({ 'm/s': latest, 'n/s': paused });
  expect(first['m/s']).toBe(paused);
});
