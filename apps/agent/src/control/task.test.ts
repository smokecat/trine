import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { parseTask, runTask } from './task.ts';
import type { LongTask } from '@trine/core';

test('task start reads bounded JSON, requires explicit full access and honors supplied IDs', () => {
  const id = randomUUID(), cwd = mkdtempSync(join(tmpdir(), 'task-input-'));
  try {
    const file = join(cwd, 'task.json');
    writeFileSync(file, JSON.stringify({ objective: 'write a test', engineMode: 'full' }));
    const args = ['start', '--cwd', cwd, '--id', id, '--spec', file];
    expect(() => parseTask(args)).toThrow('完全访问');
    const { command } = parseTask([...args, '--allow-bypass-permissions']);
    expect(command.request.command).toMatchObject({ id, spec: { engineMode: 'full', autoResume: false } });
    expect(() => parseTask(['resume', '--id', id])).toThrow();
    expect(parseTask(['pause', '--id', id, '--revision', '3']).command.request.command)
      .toEqual({ action: 'pause', id, revision: 3 });
  } finally { rmSync(cwd, { recursive: true }); }
});
test('wait and events return explicit outcomes, never infer acceptance from model text', async () => {
  const id = randomUUID();
  for (const [status, code] of Object.entries({ passed: 0, accepted: 0, review: 3, paused: 3, blocked: 3,
    cancelled: 4, stopped: 4, limited: 5 })) {
    const { command } = parseTask(['events', '--id', id]);
    const lines: string[] = [];
    expect(await runTask(command, {
      request: async () => ({ ev: 'task.result', result: { ok: true, task: { status, report: 'passed' } as LongTask } }),
    }, line => lines.push(line))).toBe(code);
    expect(JSON.parse(lines[0]!).task.status).toBe(status);
  }
});
