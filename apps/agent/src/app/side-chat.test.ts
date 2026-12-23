import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import type { query } from '@anthropic-ai/claude-agent-sdk';
import type { SideQuestion, SideReply } from '@trine/core';
import { createIsolatedCodex } from '../engine/codex/isolated-cli.fixture.ts';
import { SideChats } from './side-chat.ts';
import { claudeSideAnswer, codexSideAnswer, supportsIsolatedCodex } from './side-engines.ts';

const question: SideQuestion = {
  sessionId: 'parent', engine: 'claude', text: 'which one?',
  context: [{ role: 'user', text: 'main text' }],
  conversation: [{ role: 'assistant', text: 'side text' }],
};

test('one paid call per challenge, bound to the requesting peer and connection', async () => {
  const replies: SideReply[] = [];
  const calls: AbortController[] = [];
  let now = 0;
  const service = new SideChats((_, reply) => { replies.push(reply); return true; },
    async (_, abort) => {
      calls.push(abort);
      return new Promise(resolve => abort.signal.addEventListener('abort', () => resolve('late answer')));
    }, () => now);
  const id = crypto.randomUUID();
  const hello = () => {
    service.receive('a', { type: 'side.hello', id });
    const ready = replies.at(-1);
    if (ready?.type !== 'side.ready') throw new Error();
    return { type: 'side.ask', id, token: ready.token, question } as const;
  };
  const expired = hello();
  now += 16_000;
  service.receive('a', expired);
  const ask = hello();
  service.receive('b', ask);
  service.receive('a', { ...ask, id: crypto.randomUUID() });
  expect(calls).toHaveLength(0);
  service.receive('a', ask);
  service.receive('a', ask);
  expect(calls).toHaveLength(1);
  const cancel = { type: 'side.cancel', id, token: ask.token } as const;
  service.receive('b', cancel);
  expect(service.busy).toBe(1);
  service.receive('a', cancel);
  expect(calls[0]?.signal.aborted).toBe(true);
  service.receive('a', ask);
  const next = hello();
  service.receive('a', ask);
  expect(calls).toHaveLength(1);
  service.receive('a', next);
  service.clear();
  service.receive('a', next);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.signal.aborted).toBe(true);
  await Promise.resolve();
  expect(replies.every(r => r.type === 'side.ready')).toBe(true);
  expect(service.busy).toBe(0);
});

test('Claude receives quoted text only, with no session, tools, hooks or saved transcript', async () => {
  let closed = false;
  const fake: typeof query = ({ prompt, options }) => {
    expect(JSON.parse(String(prompt))).toEqual({ main: question.context, side: question.conversation, question: question.text });
    expect(options).toMatchObject({
      persistSession: false, tools: [], maxTurns: 1, settingSources: [], strictMcpConfig: true,
      settings: { disableAllHooks: true, autoMemoryEnabled: false }, permissionMode: 'dontAsk', model: 'sonnet',
    });
    expect(options?.resume).toBeUndefined();
    expect(options?.sessionId).toBeUndefined();
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'part' } } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'answer' };
      },
      close: () => { closed = true; },
    } as unknown as ReturnType<typeof query>;
  };
  const progress: string[] = [];
  const answer = await claudeSideAnswer(question, 'sonnet', new AbortController(), t => progress.push(t), undefined, fake);
  expect(progress).toEqual(['part']);
  expect(answer).toBe('answer');
  expect(closed).toBe(true);
});

test('Codex rejects missing isolation before sending input', async () => {
  expect(supportsIsolatedCodex('0.178.0')).toBe(false);
  expect(supportsIsolatedCodex('unknown')).toBe(false);
  const methods: string[] = [];
  let options: unknown;
  let killed = false;
  await expect(codexSideAnswer({ ...question, engine: 'codex' }, 'default', new AbortController(), () => {},
    handlers => ({
      kill: () => { killed = true; },
      send(line) {
        const { id, method, params } = JSON.parse(line);
        methods.push(method);
        if (id === undefined) return;
        if (method === 'thread/start') options = params;
        const thread = { id: 'new', ephemeral: false, environments: [], path: null, cliVersion: '0.180.0' };
        handlers.onLine(JSON.stringify({ id, result: { thread } }));
      },
    }))).rejects.toThrow();
  expect(methods).toEqual(['initialize', 'initialized', 'thread/start']);
  expect(options).toMatchObject({ isolatedDynamicTools: true, dynamicTools: [], environments: [], ephemeral: true });
  expect(killed).toBe(true);
});

test.skipIf(!process.env['TRINE_TEST_CODEX_BIN'])('isolated Codex CLI sends no tools and leaves no session', async () => {
  const requests: unknown[] = [];
  const fixture = await createIsolatedCodex(process.env['TRINE_TEST_CODEX_BIN']!, ({ body }) => {
    requests.push(body);
    return 'synthetic answer';
  });
  try {
    const answer = await codexSideAnswer({ ...question, engine: 'codex' }, 'gpt-6.3-astra',
      new AbortController(), () => {}, fixture.spawn);
    expect(answer).toBe('synthetic answer');
    expect(requests).toHaveLength(1);
    const body = requests[0] as { tools?: unknown[]; input: unknown; store: boolean };
    expect(body.tools ?? []).toHaveLength(0);
    expect(body.store).toBe(false);
    expect(JSON.stringify(body.input)).toContain(question.text);
    expect(existsSync(join(fixture.cwd, '..', 'cli', 'sessions'))).toBe(false);
  } finally {
    await fixture.close();
  }
}, 30_000);
