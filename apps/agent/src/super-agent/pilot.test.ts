import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SuperCommand } from '@trine/core';
import { approveTurn, claudeText, initializePilot, openPilotFile, pilotApi, reviewTurns } from './pilot.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pilot-'));
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  const path = join(root, 'witness');
  const sender = { deviceId: 'device', boxPubKey: 'box', signPubKey: 'sign', pairedAt: 1 };
  writeFileSync(join(home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [sender] }));
  initializePilot(path, home, sender.deviceId, 'claude-fixture');
  let generation = 1;
  const connect = () => pilotApi(home, path, () => generation);
  let api = connect();
  cleanups.push(() => {
    api.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
  const hello = { ...base, type: 'super.open.request', version: 1, paidText: true } as const;
  expect(api.capability()).toEqual({ enabled: false, version: 1, paidText: true });
  expect(api.handle({ ...hello, paidText: undefined }, sender)?.type).toBe('super.error');
  expect(api.handle(hello, { ...sender, pairedAt: 2 })).toBeUndefined();
  function open() {
    const response = api.handle(hello, sender);
    if (response?.type !== 'super.open.response') throw Error('open');
    return response;
  }
  let opened = open();
  function command(action: SuperCommand['action'], commandId = randomUUID()) {
    const result = api.handle(
      {
        ...base,
        type: 'super.command.request',
        token: opened.token,
        command: { commandId, action, expiresAt: base.ts + 60000 },
      },
      sender,
    );
    if (result?.type !== 'super.command.response' || !result.result.ok) throw Error('write');
    return result.result.id;
  }
  command({ type: 'configure', enabled: true, expectedRevision: 0 });
  opened = open();
  const conversationId = command({ type: 'conversation.create', title: 'test' });
  const create = (commandId = randomUUID()) =>
    command(
      {
        type: 'task.create',
        goal: '解释 synthetic',
        conversationId,
        projectId: opened.projects![0]!.projectId,
        environmentRevision: 1,
        expectedRevision: 1,
      },
      commandId,
    );
  function messages() {
    return api.handle(
      {
        ...base,
        type: 'super.read.request',
        token: opened.token,
        epoch: opened.epoch,
        query: { type: 'messages', id: conversationId, after: 0, limit: 10 },
      },
      sender,
    );
  }
  return {
    path,
    create,
    messages,
    disconnect: () => generation++,
    restart() {
      api.close();
      api = connect();
      opened = open();
    },
  };
}

const yes = async () => true;
const ok = { answer: 'synthetic result', usage: { input_tokens: 12, output_tokens: 5 } };

test('paid text requires a fresh local confirmation, consumes once, and replays only receipts', async () => {
  const f = fixture();
  const command = randomUUID();
  const id = f.create(command);
  expect(f.create(command)).toBe(id);
  let calls = 0;
  const send = claudeText('synthetic', (async (url, options) => {
    calls++;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(String(options!.body));
    expect(Object.keys(body)).toEqual(['model', 'max_tokens', 'messages']);
    expect(body.max_tokens).toBe(1024);
    expect(body.messages[0].content).toContain('解释 synthetic');
    return Response.json({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: ok.answer }],
      usage: ok.usage,
    });
  }) as typeof fetch);
  const replies = await Promise.allSettled([approveTurn(f.path, yes, send), approveTurn(f.path, yes, send)]);
  expect(replies.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(calls).toBe(1);
  await Bun.sleep(250);
  expect(JSON.stringify(f.messages())).toContain(ok.answer);
  f.restart();
  expect(f.create(command)).toBe(id);
  expect(reviewTurns(f.path)).toHaveLength(1);
  expect(JSON.stringify(reviewTurns(f.path))).not.toContain(ok.answer);
});

test('disconnect during approval and local denial both prevent sending', async () => {
  const f = fixture();
  f.create();
  let calls = 0;
  const send = async () => {
    calls++;
    return ok;
  };
  await expect(
    approveTurn(
      f.path,
      async () => {
        f.disconnect();
        return true;
      },
      send,
    ),
  ).rejects.toThrow();
  f.restart();
  f.create();
  expect(await approveTurn(f.path, async () => false, send)).toBeFalse();
  expect(calls).toBe(0);
});

test('ambiguous charge blocks further attempts through restart until reviewed', async () => {
  const f = fixture();
  f.create();
  await expect(
    approveTurn(f.path, yes, async () => {
      throw Error('lost');
    }),
  ).rejects.toThrow();
  f.restart();
  f.create();
  const rows = reviewTurns(f.path) as { id: string; state: string }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.state).toBe('unknown');
  await expect(approveTurn(f.path, yes, async () => ok)).rejects.toThrow();
  reviewTurns(f.path, rows[0]!.id);
  f.restart();
  f.create();
  expect(await approveTurn(f.path, yes, async () => ok)).toBeTrue();
});

test('a stale witness cannot authorize a waiting turn', async () => {
  const f = fixture();
  f.create();
  const { db } = openPilotFile(f.path);
  db.run('UPDATE witnesses SET head=NULL');
  db.close();
  let calls = 0;
  await expect(
    approveTurn(f.path, yes, async () => {
      calls++;
      return ok;
    }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

test('disconnect after dispatch aborts the provider and keeps the uncertainty across restart', async () => {
  const f = fixture();
  f.create();
  let calls = 0;
  await expect(
    approveTurn(f.path, yes, async (_model, _body, signal) => {
      calls++;
      f.disconnect();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return ok;
    }),
  ).rejects.toThrow();
  f.restart();
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'unknown' });
  expect(calls).toBe(1);
  expect(JSON.stringify(f.messages())).not.toContain(ok.answer);
});
