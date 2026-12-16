import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { consumeTaskAuthorization, parseTask, runTask, withTaskAuthorization } from './task.ts';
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
    expect(() => parseTask(['edit', '--id', id, '--revision', '1', '--spec', file])).toThrow('checks');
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

test('local writes require a one-use authorization bound to the exact action and private home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'task-home-'));
  try {
    const { command: { request } } = parseTask(['resume', '--id', randomUUID(), '--revision', '4']);
    expect(consumeTaskAuthorization(home, request)).toBe(false);
    await withTaskAuthorization(home, request, async signed => {
      expect(consumeTaskAuthorization(join(home, 'other'), signed)).toBe(false);
      expect(consumeTaskAuthorization(home, { ...signed, allowBypass: true })).toBe(false);
      expect(consumeTaskAuthorization(home, signed)).toBe(true);
      expect(consumeTaskAuthorization(home, signed)).toBe(false);
    });
  } finally { rmSync(home, { recursive: true }); }
});

test('an ambiguous start response includes the generated ID for reconciliation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'task-response-'));
  try {
    const path = join(home, 'spec');
    writeFileSync(path, JSON.stringify({ objective: 'check' }));
    const { command } = parseTask(['start', '--cwd', home, '--spec', path]);
    const output: string[] = [];
    expect(await runTask(command, { request: async () => null }, line => output.push(line))).toBe(1);
    const request = command.request.command;
    expect(request.action === 'start' && JSON.parse(output[0]!).id === request.id).toBe(true);
  } finally { rmSync(home, { recursive: true }); }
});

test('bounded wait retries only observations across a disconnected control socket', async () => {
  const id = randomUUID();
  const { command } = parseTask(['wait', '--id', id, '--timeout', '5']);
  let calls = 0;
  const lines: string[] = [];
  expect(await runTask(command, { request: async () => ++calls === 1 ? null : {
    ev: 'task.result', result: { ok: true, task: { status: 'passed' } as LongTask },
  } }, line => lines.push(line))).toBe(0);
  expect(calls).toBe(2);
  expect(lines).toHaveLength(1);
  const pause = parseTask(['pause', '--id', id, '--revision', '1']);
  expect(await runTask(pause.command, { request: async () => { calls++; return null; } }, () => {})).toBe(1);
  expect(calls).toBe(3);
  const short = parseTask(['wait', '--id', id, '--timeout', '1']);
  expect(await runTask(short.command, { request: () => new Promise(() => {}) }, () => {})).toBe(124);
});
