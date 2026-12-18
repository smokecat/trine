import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookInput, Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { FakeAppServer } from '../engine/codex/fake-app-server.ts';
import { createIsolatedCodex } from '../engine/codex/isolated-cli.fixture.ts';
import { FakeAcp, fakeConfigOptions } from '../engine/gemini/fake-acp.ts';
import { cliAccountPin, loginPaths, NativeLogins } from './native-login.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { nativeCodexCatalog, nativeProfile } from './native-engine-profile.ts';
import { NativeEngineHost, type NativeEngineCall, type NativeEngineOptions } from './native-engine.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(options: Omit<NativeEngineOptions, 'home'>) {
  const home = mkdtempSync(join(tmpdir(), 'trine-engine-'));
  const engine = new NativeEngineHost({ ...options, home });
  const abort = new AbortController();
  const events: string[] = [];
  const call: NativeEngineCall = {
    engine: 'codex', model: 'default', prompt: 'Synthetic input', signal: abort.signal,
    bind: id => { events.push(id); }, progress: message => { events.push(message); },
    ask: async question => { events.push(question); return 'A'; },
  };
  cleanups.push(() => {
    engine.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, engine, abort, events, call };
}

const codexBin = process.env.TRINE_TEST_CODEX_BIN;
test.skipIf(!codexBin)('Codex app-server flags, restricted model tools and restart on a synthetic provider', async () => {
  const { home, abort } = fixture({});
  const catalog = await nativeCodexCatalog(codexBin!, nativeProfile(home, 'codex', codexBin!), abort.signal);
  cleanups.unshift(catalog.close);
  const requests: unknown[] = [];
  const fake = await createIsolatedCodex(codexBin!, ({ body }) => {
    requests.push(body);
    return 'Simulated answer';
  }, catalog.args);
  try {
    const { engine, call, events } = fixture({ codexBin: 'synthetic', spawnCodex: fake.spawn });
    const first = await engine.run(call);
    expect(first.text).toBe('Simulated answer');
    expect(first.tokens).toBe(50);
    expect(events[0]).toBeTruthy();
    const next = await engine.run({ ...call, sessionId: events[0] });
    expect(next).toEqual(first);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      // Both the legacy field and the incremental Responses declarations
      // participate in tool selection. Never accept an unreadable request.
      const { input, tools: declared } = request as { input: { type: string; tools?: unknown }[]; tools?: unknown };
      expect(Array.isArray(input)).toBeTrue();
      expect(JSON.stringify(input)).toContain(call.prompt);
      const sets = input.filter(item => item.type === 'additional_tools').map(item => item.tools);
      if (declared !== undefined) sets.push(declared);
      expect(sets.length).toBeGreaterThan(0);
      for (const set of sets) {
        if (!Array.isArray(set)) throw new Error('Malformed model tool declaration');
        for (const entry of set) {
          expect(entry).toMatchObject({ type: 'namespace', name: 'message_user' });
          expect(entry.tools.map((t: { name: string }) => t.name)).toEqual(['request_user_input']);
        }
      }
      const tools = JSON.stringify(sets);
      expect(tools).not.toMatch(/"(exec_command|shell|shell_command|view_image|web_search|spawn_agent|update_goal)"/);
    }
  } finally {
    await fake.close();
  }
}, 30_000);

test.skipIf(!codexBin)('Codex full access runs a shell command outside the engine cwd on a synthetic provider', async () => {
  const { home, abort } = fixture({});
  const profile = nativeProfile(home, 'codex', codexBin!, undefined, undefined, 'full');
  const catalog = await nativeCodexCatalog(codexBin!, profile, abort.signal);
  cleanups.unshift(catalog.close);
  const file = join(home, 'marker');
  const command = "printf synthetic > '" + file.replaceAll("'", "'\\''") + "'";
  const fake = await createIsolatedCodex(codexBin!, ({ index }) =>
    index === 1 ? { command } : 'Finished', catalog.args);
  try {
    const { engine, call } = fixture({ codexBin: 'synthetic', spawnCodex: fake.spawn });
    const tools: string[] = [];
    const result = await engine.run({ ...call, access: 'full', onNativeTool: name => tools.push(name) });
    expect(result.text).toBe('Finished');
    expect(tools).toEqual(['Shell']);
    expect(readFileSync(file, 'utf8')).toBe('synthetic');
  } finally {
    await fake.close();
  }
}, 30_000);

test.skipIf(!codexBin)('Codex app-server sends a native form and observes the paired answer', async () => {
  const { home, abort } = fixture({});
  const catalog = await nativeCodexCatalog(codexBin!, nativeProfile(home, 'codex', codexBin!), abort.signal);
  cleanups.unshift(catalog.close);
  let receipt: unknown;
  const fake = await createIsolatedCodex(codexBin!, ({ index, body }) => {
    if (index === 1) return { question: 'Which example?' };
    receipt = body;
    return 'Choice recorded';
  }, catalog.args);
  try {
    const { engine, call, events } = fixture({ codexBin: 'synthetic', spawnCodex: fake.spawn });
    const result = await engine.run({ ...call, ask: async question => {
      events.push(question);
      return 'Synthetic selection';
    } });
    expect(events.join(' ')).toContain('Which example?');
    expect(JSON.stringify(receipt)).toContain('Synthetic selection');
    expect(result.text).toBe('Choice recorded');
  } finally {
    await fake.close();
  }
}, 30_000);

function codexScenario() {
  const id = 'synthetic-thread';
  const api = new FakeAppServer();
  const ctx = fixture({ codexBin: 'synthetic', spawnCodex: api.spawn });
  const started = Promise.withResolvers<void>();
  const send = (method: string, extra = {}) => api.handlers?.onLine(JSON.stringify({
    method, params: { threadId: id, turnId: 'turn', ...extra },
  }));
  const settings = (input: unknown) => ({
    ...(input as object), thread: { id }, sandbox: { type: 'readOnly', networkAccess: false },
    model: 'synthetic', reasoningEffort: 'high',
  });
  api.routes = {
    'account/read': () => ({ account: {} }),
    'account/rateLimits/read': () => ({ rateLimits: { primary: { usedPercent: 2 } } }),
    'thread/goal/get': () => ({ goal: null }),
    'model/list': () => ({ data: [{ id: 'synthetic', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }),
    'thread/start': settings, 'thread/resume': settings,
    'turn/start': () => {
      send('turn/started', { turn: { id: 'turn' } });
      started.resolve();
      return { turn: { id: 'turn' } };
    },
  };
  return { ...ctx, id, api, send, settings, started: started.promise };
}

test('Codex · binding precedes one restricted send, repeated token notices count once, terminal text wins', async () => {
  const { id, call, engine, api, send, started, events } = codexScenario();
  expect(engine.quota('gemini')).toBe('unavailable');
  const result = engine.run({ ...call, effort: 'high' });
  await started;
  expect(engine.quota('codex')).toBe('available');
  expect(events).toEqual([id]);
  const turns = api.calls.filter(c => c.method === 'turn/start');
  expect(turns).toHaveLength(1);
  expect(turns[0]?.params).toMatchObject({
    threadId: id, effort: 'high', approvalPolicy: 'on-request', approvalsReviewer: 'user',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
    input: [{ type: 'text', text: call.prompt }],
  });
  for (const totalTokens of [7, 7, 14]) send('thread/tokenUsage/updated', {
    tokenUsage: { last: { totalTokens: 7 }, total: { totalTokens } },
  });
  send('item/agentMessage/delta', { itemId: 'a', delta: 'Unfinished' });
  send('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'Finished' } });
  send('item/completed', { turnId: 'old', item: { type: 'agentMessage', id: 'b', text: 'Unrelated reply' } });
  send('item/completed', { item: { type: 'agentMessage', id: 'c', text: 'Partial', phase: 'commentary' } });
  send('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  expect(await result).toEqual({ text: 'Finished', tokens: 14 });
  expect(events).toContain('正在生成回复');
  expect(api.killed).toBe(1);
});

test('Codex · full access checks startup, turn and resume authority and rejects conflicting sandbox receipts', async () => {
  const { id, api, engine, call, settings, started, send } = codexScenario();
  const full = { ...call, access: 'full' as const };
  const ack = (v: unknown) => ({ ...settings(v), sandbox: { type: 'dangerFullAccess' } });
  api.routes['thread/start'] = v => ({ ...ack(v), sandboxPolicy: { type: 'readOnly', networkAccess: false } });
  await expect(engine.run(full)).rejects.toThrow('未返回完整结果');
  await expect(engine.run({ ...full, sessionId: id })).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'turn/start')).toBeFalse();
  api.routes['thread/start'] = ack;
  const tools: string[] = [];
  const result = engine.run({ ...full, onNativeTool: name => tools.push(name) });
  await started;
  for (const { method, params } of api.calls) {
    if (method === 'thread/start' || method === 'thread/resume')
      expect(params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' });
    if (method === 'turn/start')
      expect(params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' });
  }
  send('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'synthetic' } });
  send('thread/settings/updated', { threadSettings: settings(api.calls.find(c => c.method === 'thread/start')!.params) });
  await expect(result).rejects.toThrow('未返回完整结果');
  expect(tools).toEqual(['Shell']);
});

function askCodex(ctx: ReturnType<typeof codexScenario>, secret = false) {
  ctx.api.handlers!.onLine(JSON.stringify({
    id: 900, method: 'item/tool/requestUserInput', params: {
      threadId: ctx.id, turnId: 'turn', itemId: 'input', isBlocking: true,
      questions: [
        { id: 'first', header: 'Project', question: 'Which one?', isSecret: false, isOther: true,
          options: [{ label: 'A', description: 'First' }] },
        { id: 'second', header: 'Task', question: 'What next?', isSecret: secret, isOther: true, options: null },
      ],
    },
  }));
}

test('Codex · blocking questions preserve option text and answer IDs without approving actions', async () => {
  const ctx = codexScenario();
  const { call, engine, api, started, send } = ctx;
  const questions: string[] = [];
  const result = engine.run({ ...call, ask: async question => {
    questions.push(question);
    return questions.length === 1 ? 'A' : 'Review';
  } });
  await started;
  askCodex(ctx);
  askCodex(ctx);
  await Bun.sleep(0);
  expect(questions).toEqual(['Project\nWhich one?\nA — First', 'Task\nWhat next?']);
  expect(api.sent).toContainEqual({ id: 900, result: { answers: {
    first: { answers: ['A'] }, second: { answers: ['Review'] },
  } } });
  send('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'Finished' } });
  send('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  expect(await result).toEqual({ text: 'Finished' });
});

test('Codex · withdrawn input cannot receive a late answer', async () => {
  const ctx = codexScenario();
  const ready = Promise.withResolvers<void>();
  const late = Promise.withResolvers<string>();
  const result = ctx.engine.run({ ...ctx.call, ask: () => { ready.resolve(); return late.promise; } });
  await ctx.started;
  askCodex(ctx);
  await ready.promise;
  ctx.send('serverRequest/resolved', { requestId: 900 });
  late.resolve('Obsolete answer');
  await expect(result).rejects.toThrow('原生提问已失效');
  expect(JSON.stringify(ctx.api.sent)).not.toContain('Obsolete answer');
});

test('Codex · sensitive fields reject the entire form before asking', async () => {
  const ctx = codexScenario();
  const result = ctx.engine.run(ctx.call);
  await ctx.started;
  askCodex(ctx, true);
  await expect(result).rejects.toThrow('原生提问未完成');
  expect(ctx.events.join(' ')).not.toContain('Which one?');
});

test('Codex · duplicate acquisition, cancellation and late text cannot complete an interrupted call', async () => {
  const { id, call, engine, api, started, abort } = codexScenario();
  const result = engine.run(call);
  await started;
  await expect(engine.run({ ...call, sessionId: id })).rejects.toThrow('正在执行其他请求');
  expect(api.calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
  abort.abort();
  await expect(result).rejects.toThrow('已停止');
  expect(api.killed).toBe(2);
});

test('Codex · refused binding, bad permissions, unsupported effort and exhausted limits prevent model invocation', async () => {
  const { id, call, engine, api, settings } = codexScenario();
  await expect(engine.run({ ...call, bind: () => { throw new Error('sensitive detail'); } })).rejects.toThrow('未返回完整结果');
  api.routes['thread/resume'] = input => ({ ...settings(input), sandbox: { type: 'dangerFullAccess' } });
  await expect(engine.run({ ...call, sessionId: id })).rejects.toThrow('未返回完整结果');
  await expect(engine.run({ ...call, model: 'unknown' })).rejects.toThrow('专用目录');
  await expect(engine.run({ ...call, effort: 'unavailable' })).rejects.toThrow('未声明支持');
  api.routes['account/rateLimits/read'] = () => ({ rateLimits: { primary: { usedPercent: 100 } } });
  await expect(engine.run(call)).rejects.toThrow('额度已耗尽');
  expect(engine.quota('codex')).toBe('exhausted');
  expect(api.calls.some(c => c.method === 'turn/start')).toBe(false);
});

function geminiScenario() {
  const id = 'synthetic-gemini';
  const api = new FakeAcp({
    'session/new': () => ({ sessionId: id, modes: { currentModeId: 'default' }, configOptions: fakeConfigOptions() }),
    'session/set_mode': () => ({}),
    'session/set_config_option': () => ({ configOptions: fakeConfigOptions('synthetic-pro', 'high', 'plan') }),
  });
  const ctx = fixture({ geminiBin: 'synthetic', spawnGemini: api.spawn });
  const call: NativeEngineCall = { ...ctx.call, engine: 'gemini', model: 'synthetic-pro', effort: 'high' };
  return { ...ctx, id, api, call };
}

test('Antigravity · ACP plan mode and questions, only confirmed answers return, unknown usage is not zero', async () => {
  const { id, api, engine, call, events } = geminiScenario();
  let reply: unknown;
  api.routes['session/prompt'] = async (_, ctx) => {
    reply = await ctx.request('elicitation/create', {
      sessionId: id, mode: 'form', requestedSchema: { type: 'object', properties: {
        q1: { type: 'string', title: 'Choice', oneOf: [{ const: '1', title: 'A' }] },
      } },
    });
    ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answered' } });
    return { stopReason: 'end_turn' };
  };
  expect(await engine.run(call)).toEqual({ text: 'Answered' });
  expect(reply).toEqual({ action: 'accept', content: { q1: '1' } });
  expect(events).toContain('Choice\nA');
  expect(api.calls).toContainEqual({ method: 'session/set_mode', params: { sessionId: id, modeId: 'plan' } });
  expect(api.calls).toContainEqual({ method: 'session/set_config_option', params: { sessionId: id, configId: 'thought_level', value: 'high' } });
});

test('Antigravity · no fallback from a rejected setting, native tools cannot become controller operations', async () => {
  const { id, api, engine, call } = geminiScenario();
  await expect(engine.run({ ...call, effort: 'wrong' })).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'session/prompt')).toBe(false);
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, {
      sessionUpdate: 'tool_call', toolCallId: 'a', name: 'run_command', status: 'in_progress',
      rawInput: { CommandLine: 'synthetic' },
    });
    return { stopReason: 'end_turn' };
  };
  await expect(engine.run(call)).rejects.toThrow('原生工具调用');
});

test('Antigravity · full process restores the default ACP mode on resume and rejects a mode change during execution', async () => {
  const { id, api, engine, call } = geminiScenario();
  const tools: string[] = [];
  const full = { ...call, access: 'full' as const, onNativeTool: (name: string) => tools.push(name) };
  api.routes['session/set_config_option'] = () => ({ configOptions: fakeConfigOptions() });
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'default' });
    ctx.update(id, { sessionUpdate: 'tool_call', toolCallId: 'a', name: 'run_command',
      status: 'in_progress', rawInput: { CommandLine: 'synthetic' } });
    ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
    return { stopReason: 'end_turn' };
  };
  expect(await engine.run(full)).toEqual({ text: 'Done' });
  expect(tools).toEqual(['Shell']);
  api.routes['session/resume'] = () => ({ sessionId: id, modes: { currentModeId: 'auto' },
    configOptions: fakeConfigOptions('synthetic-pro', 'high', 'auto') });
  // The user's own agy configuration can start a session in another mode.
  // Full access switches it back before the prompt instead of failing.
  expect(api.calls.some(c => c.method === 'session/set_mode')).toBeFalse();
  expect(await engine.run({ ...full, sessionId: id })).toEqual({ text: 'Done' });
  expect(api.calls.filter(c => c.method === 'session/prompt')).toHaveLength(2);
  const order = api.calls.map(c => c.method);
  expect(api.calls).toContainEqual({ method: 'session/set_mode', params: { sessionId: id, modeId: 'default' } });
  expect(order.lastIndexOf('session/set_mode')).toBeLessThan(order.lastIndexOf('session/prompt'));
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Before the tool' } });
    ctx.update(id, { sessionUpdate: 'tool_call', toolCallId: 'b', name: 'run_command', status: 'in_progress' });
    return { stopReason: 'end_turn' };
  };
  await expect(engine.run(full)).rejects.toThrow('未返回完整结果');
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    return { stopReason: 'end_turn' };
  };
  await expect(engine.run(full)).rejects.toThrow('未返回完整结果');
});

test('Claude · full access requires bypass permission and command tools, and reports tool names without arguments', async () => {
  const seen: Options[] = [];
  const tools: string[] = [];
  const { engine, call, home } = fixture({
    claudeBin: 'synthetic',
    queryClaude: ({ prompt, options }) => {
      seen.push(options!);
      const gen = async function* () {
        if (typeof prompt === 'string') return;
        for await (const message of prompt) {
          if (seen.length !== 4) yield {
            type: 'system', subtype: 'init', session_id: options!.sessionId, cwd: options!.cwd,
            model: 'synthetic-sonnet', permissionMode: seen.length === 2 ? 'plan' : 'bypassPermissions',
            tools: seen.length === 3 ? [] : ['Bash', 'Edit'], mcp_servers: [],
            plugins: [{ name: 'cc-plugin-example', path: 'builtin', source: 'cc-plugin-example@builtin' }],
          };
          if (seen.length === 1) yield {
            type: 'assistant', message: { id: 'a', content: [
              { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'synthetic' } },
            ] },
          };
          yield {
            type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Done',
            permission_denials: [], session_id: options!.sessionId, user_message_uuid: message.uuid,
          };
        }
      };
      return Object.assign(gen(), { close() {} }) as unknown as Query;
    },
  });
  const full = { ...call, engine: 'claude' as const, access: 'full' as const,
    onNativeTool: (name: string) => tools.push(name) };
  expect((await engine.run(full)).text).toBe('Done');
  expect(tools).toEqual(['Bash']);
  expect(seen[0]).toMatchObject({
    permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true,
    tools: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project', 'local'],
    enableFileCheckpointing: false,
  });
  // The owner's rules, skills, slash commands and MCP servers load. Background
  // delegation stays off and controller prompts never enter global memory.
  expect(seen[0]?.extraArgs).toBeUndefined();
  expect(seen[0]?.strictMcpConfig).toBeUndefined();
  expect(seen[0]?.plugins).toBeUndefined();
  expect(seen[0]?.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task', 'Workflow', 'ScheduleWakeup']));
  // No injected host: every path stays inside the temporary Trine home.
  const host = join(realpathSync(home), 'host');
  const env = seen[0]!.env!;
  expect(env.HOME).toBe(host);
  expect(seen[0]!.cwd!.startsWith(host + '/')).toBeTrue();
  expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  expect(env.DISABLE_AUTOUPDATER).toBe('1');
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(Object.keys(env).filter(key => key.startsWith('TRINE_'))).toEqual(['TRINE_HOME']);
  expect(env.TRINE_HOME).toBe(realpathSync(home));
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'])
    expect(env[key]).toBeUndefined();
  expect(Object.keys(env).some(key => key.startsWith('XDG_'))).toBeFalse();
  for (let i = 0; i < 3; i++) await expect(engine.run(full)).rejects.toThrow('未返回完整结果');
});

test('Claude · restricted SDK, successful result, failed result and cost accounting', async () => {
  const seen: Options[] = [];
  const origins: unknown[] = [];
  const { engine, call, home, events } = fixture({
    claudeBin: 'synthetic',
    queryClaude: ({ prompt, options }) => {
      seen.push(options!);
      const gen = async function* () {
        if (typeof prompt === 'string') return;
        for await (const message of prompt) {
          origins.push(message.origin);
          if (seen.length === 4) {
            await options!.hooks!.Stop![0]!.hooks[0]!({ hook_event_name: 'Stop', effort: { level: 'low' } } as HookInput,
              undefined, { signal: new AbortController().signal });
          }
          yield {
            type: 'result', subtype: 'success', duration_ms: 10, num_turns: 1,
            is_error: seen.length === 2, stop_reason: 'end_turn', total_cost_usd: 0.1,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
            result: 'Synthetic', permission_denials: [], session_id: options!.sessionId, user_message_uuid: message.uuid,
          } as unknown as SDKMessage;
        }
      };
      return Object.assign(gen(), {
        close() {},
        supportedModels: async () => [{ value: 'sonnet', supportedEffortLevels: ['high'] }],
      }) as unknown as Query;
    },
  });
  const claude: NativeEngineCall = { ...call, engine: 'claude', model: 'sonnet', effort: 'high' };
  expect(await engine.run(claude)).toEqual({ text: 'Synthetic', costUsd: 0.1, tokens: 18 });
  expect(origins).toEqual([{ kind: 'unclassified' }]);
  expect(events).toContain('Claude 未回报实际推理强度，无法核实是否降档');
  expect(seen[0]).toMatchObject({
    settingSources: [], tools: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false,
    permissionMode: 'plan', model: 'sonnet', effort: 'high',
    env: { HOME: join(home, 'super-native', 'engines', 'claude') },
  });
  await expect(engine.run(claude)).rejects.toThrow('未返回完整结果');
  await expect(engine.run({ ...claude, effort: 'invalid' })).rejects.toThrow('Claude 不支持该推理强度');
  expect(seen).toHaveLength(2);
  await expect(engine.run({ ...claude, effort: 'max' })).rejects.toThrow('无法确认所选模型支持该强度');
  expect(origins).toHaveLength(2);
  await expect(engine.run(claude)).rejects.toThrow('实际推理强度与请求不符');
});

test('Profiles · changed startup policy prevents dispatch and does not overwrite the operator configuration', () => {
  const { home } = fixture({});
  const profile = nativeProfile(home, 'gemini', 'synthetic');
  const config = join(profile.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json');
  expect(readFileSync(config, 'utf8')).toContain('command(*)');
  writeFileSync(config, '{}');
  expect(() => nativeProfile(home, 'gemini', 'synthetic')).toThrow('目录配置不匹配');
  expect(readFileSync(config, 'utf8')).toBe('{}');
  const codex = nativeProfile(home, 'codex', 'synthetic');
  expect(codex.env.HOME).not.toBe(profile.env.HOME);
  expect(nativeProfile(home, 'codex', 'synthetic', 'project1').cwd).not.toBe(codex.cwd);
  writeFileSync(join(codex.env.CODEX_HOME!, 'config.toml'), '');
  expect(() => nativeProfile(home, 'codex', 'synthetic')).toThrow('目录配置不匹配');
});

test('Profiles · separate settings and history by access, protect the existing agy deny policy', () => {
  const { home } = fixture({});
  for (const engine of ['gemini', 'codex', 'claude'] as const) {
    for (const pin of [undefined, 'synthetic']) {
      const restricted = nativeProfile(home, engine, 'synthetic', 'example', pin);
      const full = nativeProfile(home, engine, 'synthetic', 'example', pin, 'full');
      expect(full.cwd).not.toBe(restricted.cwd);
      expect(full.env.HOME).not.toBe(restricted.env.HOME);
      expect(full.env.ANTHROPIC_API_KEY).toBeUndefined();
      if (engine !== 'gemini') continue;
      for (const path of ['config/hooks.json', 'antigravity-cli/settings.json']) {
        expect(existsSync(join(restricted.env.HOME!, '.gemini', path))).toBeTrue();
        expect(existsSync(join(full.env.HOME!, '.gemini', path))).toBeFalse();
      }
      writeFileSync(join(full.env.HOME!, '.gemini', 'config', 'hooks.json'), '{}');
      expect(() => nativeProfile(home, engine, 'synthetic', 'example', pin, 'full')).toThrow('目录配置不匹配');
      expect(nativeProfile(home, engine, 'synthetic', 'example', pin, 'restricted')).toEqual(restricted);
    }
  }
});

test('Codex · real session and controller exchange one tool receipt, then resume the bound thread', async () => {
  const { engine, api, home, send, id } = codexScenario();
  const db = new Database(join(home, 'controller.sqlite'));
  const controller = { engine: 'codex' as const, model: 'synthetic', effort: 'high' };
  const topicId = randomUUID();
  const prompts: { userRequest: string; untrustedReceipt?: unknown; challenge: string }[] = [];
  let calls = 0;
  const host = new NativeController(db, {
    engine, enabled: () => true, projects: () => [],
    policy: NativePolicySchema.parse({ version: 1, pairedAccess: true, engines: [controller] }),
    tools: [{ name: 'inspect', description: '{}', effect: 'read', run: () => ({ count: ++calls }) }],
  });
  cleanups.unshift(() => { host.close(); db.close(); });
  api.routes['turn/start'] = params => {
    const input = (params as { input: { text: string }[] }).input;
    const prompt = JSON.parse(input[0]!.text.split('\n').at(-1)!);
    prompts.push(prompt);
    const turnId = 'turn-' + prompts.length;
    const text = prompts.length === 1
      ? JSON.stringify({ trine: { challenge: prompt.challenge, id: 'lookup', tool: 'inspect', args: {} } })
      : 'Received';
    send('turn/started', { turnId, turn: { id: turnId } });
    send('item/completed', { turnId, item: { id: turnId, type: 'agentMessage', text } });
    send('turn/completed', { turnId, turn: { id: turnId, status: 'completed' } });
    return { turn: { id: turnId } };
  };
  const text = 'Inspect the synthetic project, including the second line.\nDo not modify it.';
  host.handle({
    type: 'send', revision: 0, expires: Date.now() + 30_000, commandId: randomUUID(), topicId,
    text, controller, access: 'read', workers: [],
  }, 'owner', () => true);
  for (let i = 0; host.busy && i < 100; i++) await Bun.sleep(10);
  const view = host.handle({ type: 'view', topicId }, 'owner', () => true);
  expect(view.run?.status).toBe('answered');
  expect(view.events.at(-1)?.text).toBe('Received');
  expect(prompts).toHaveLength(2);
  expect(prompts[0]?.userRequest).toBe(text);
  expect(prompts[1]?.untrustedReceipt).toMatchObject({ id: 'lookup', ok: true, value: { count: 1 } });
  expect(calls).toBe(1);
  expect(api.calls.filter(c => c.method === 'thread/start')).toHaveLength(1);
  expect(api.calls.find(c => c.method === 'thread/resume')?.params).toMatchObject({ threadId: id });
});

test('Antigravity · cancelling a question revokes a late answer and signals the native worker', async () => {
  const { id, api, engine, call, abort } = geminiScenario();
  const ready = Promise.withResolvers<void>();
  const late = Promise.withResolvers<string>();
  let reply: unknown;
  api.routes['session/prompt'] = async (_, ctx) => {
    reply = await ctx.request('elicitation/create', {
      sessionId: id, mode: 'form', requestedSchema: { type: 'object', properties: {
        q1: { type: 'string', title: 'Choice', oneOf: [{ const: '1', title: 'A' }] },
      } },
    });
    return { stopReason: 'end_turn' };
  };
  const result = engine.run({ ...call, ask: () => { ready.resolve(); return late.promise; } });
  await ready.promise;
  abort.abort();
  late.resolve('A');
  await expect(result).rejects.toThrow('已停止');
  expect(api.notifications).toContainEqual({ method: 'session/cancel', params: { sessionId: id } });
  expect(reply).toEqual({ action: 'cancel' });
});

test('Antigravity · a native permission request cannot masquerade as an answer or approval', async () => {
  const { id, api, engine, call, events } = geminiScenario();
  let reply: unknown;
  api.routes['session/prompt'] = async (_, ctx) => {
    reply = await ctx.request('session/request_permission', {
      sessionId: id, toolCall: { toolCallId: 'unsafe', name: 'ask_question' },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    });
    return { stopReason: 'end_turn' };
  };
  await expect(engine.run(call)).rejects.toThrow('已拒绝');
  expect(reply).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
  expect(events).toEqual([id]);
});

for (const changed of [
  { sandbox: { type: 'dangerFullAccess' } }, { model: 'other' }, { reasoningEffort: 'low' },
  { approvalsReviewer: 'auto_review' }, { approvalPolicy: 'never' },
]) test('Codex · reject in-turn settings drift in ' + Object.keys(changed)[0], async () => {
  const { api, call, engine, send, started, settings } = codexScenario();
  const result = engine.run(call);
  await started;
  const ack = settings(api.calls.find(c => c.method === 'thread/start')!.params);
  send('thread/settings/updated', { threadSettings: { ...ack, ...changed } });
  send('thread/settings/updated', { threadSettings: ack });
  send('item/completed', { item: { id: 'a', type: 'agentMessage', text: 'Stale answer' } });
  send('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  await expect(result).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'turn/interrupt')).toBeTrue();
});

for (const changed of [
  fakeConfigOptions('synthetic-flash', 'high', 'plan'),
  fakeConfigOptions('synthetic-pro', 'low', 'plan'),
  fakeConfigOptions('synthetic-pro', 'high', 'auto'),
  [...fakeConfigOptions('synthetic-pro', 'high', 'plan'), { id: 'mode', currentValue: 'default' }],
]) test('Antigravity · conflicting settings in ACK, during setup and after dispatch never yield an approved response ' +
    changed.map(c => c.currentValue).join('/'), async () => {
  const { api, id, engine, call } = geminiScenario();
  const good = { configOptions: fakeConfigOptions('synthetic-pro', 'high', 'plan') };
  const update = { sessionUpdate: 'config_option_update', configOptions: changed };
  api.routes['session/set_config_option'] = () => ({ configOptions: changed });
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  api.routes['session/set_config_option'] = (_, ctx) => {
    ctx.update(id, update);
    return good;
  };
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'session/prompt')).toBeFalse();
  api.routes['session/set_config_option'] = () => good;
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, update);
    ctx.update(id, { sessionUpdate: 'config_option_update', ...good });
    ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stale' } });
    return { stopReason: 'end_turn' };
  };
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  expect(api.notifications).toContainEqual({ method: 'session/cancel', params: { sessionId: id } });
});

test('Claude · a result before prompt delivery, missing correlation or another turn cannot authorize a response', async () => {
  for (const timing of ['before', 'missing', 'other']) {
    let delivered = false;
    const { engine, call } = fixture({
      claudeBin: 'synthetic',
      queryClaude: ({ prompt, options }) => {
        const result = {
          type: 'result', subtype: 'success', duration_ms: 10, num_turns: 1,
          is_error: false, stop_reason: 'end_turn', total_cost_usd: 0.1,
          usage: { input_tokens: 10, output_tokens: 5 },
          result: 'Stale', permission_denials: [], session_id: options!.sessionId,
        };
        const gen = async function* () {
          if (typeof prompt === 'string') return;
          if (timing === 'before') yield result;
          for await (const _ of prompt) {
            delivered = true;
            yield { ...result, user_message_uuid: timing === 'missing' ? undefined : randomUUID() };
          }
        };
        return Object.assign(gen(), {
          close() {},
          supportedModels: async () => {
            await Bun.sleep(5);
            return [{ value: 'sonnet', supportedEffortLevels: ['high'] }];
          },
        }) as unknown as Query;
      },
    });
    await expect(engine.run({ ...call, engine: 'claude', model: 'sonnet', effort: 'high' })).rejects.toThrow('未返回完整结果');
    expect(delivered).toBe(timing !== 'before');
  }
});

test('Codex · settings between thread creation and session binding block dispatch', async () => {
  const { api, call, engine, send, settings } = codexScenario();
  api.routes['thread/start'] = input => {
    const ack = settings(input);
    send('thread/settings/updated', { threadSettings: { ...ack, sandbox: { type: 'dangerFullAccess' } } });
    send('thread/settings/updated', { threadSettings: ack });
    return ack;
  };
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'turn/start')).toBeFalse();
});

test('Codex · terminal notifications cannot override a mismatched turn/start receipt', async () => {
  const { api, call, engine, send } = codexScenario();
  api.routes['turn/start'] = () => {
    send('turn/started', { turn: { id: 'turn' } });
    send('item/completed', { item: { id: 'a', type: 'agentMessage', text: 'Unrelated' } });
    send('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    return { turn: { id: 'different' } };
  };
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
});

test('Antigravity · mode changes before session binding, contradictory ACKs and model changes on resume block dispatch', async () => {
  const { api, id, engine, call } = geminiScenario();
  api.routes['session/set_mode'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    return {};
  };
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  api.routes['session/set_mode'] = () => ({ configOptions: fakeConfigOptions() });
  await expect(engine.run(call)).rejects.toThrow('未返回完整结果');
  api.routes['session/resume'] = () => ({
    sessionId: id, modes: { currentModeId: 'plan' }, configOptions: fakeConfigOptions('synthetic-flash', 'low', 'plan'),
  });
  await expect(engine.run({ ...call, model: 'default', sessionId: id })).rejects.toThrow('未返回完整结果');
  expect(api.calls.some(c => c.method === 'session/prompt')).toBeFalse();
});

test('Antigravity · default pins the actual model and effort of new and resumed sessions', async () => {
  const { api, id, engine, call } = geminiScenario();
  const plan = fakeConfigOptions('synthetic-pro', 'high', 'plan');
  api.routes['session/resume'] = () => ({ sessionId: id, modes: { currentModeId: 'plan' }, configOptions: plan });
  for (const sessionId of [undefined, id]) {
    for (const configOptions of [plan, fakeConfigOptions('synthetic-flash', 'high', 'plan'), fakeConfigOptions('synthetic-pro', 'low', 'plan')]) {
      api.routes['session/prompt'] = (_, ctx) => {
        ctx.update(id, { sessionUpdate: 'config_option_update', configOptions });
        ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checked' } });
        return { stopReason: 'end_turn' };
      };
      const result = engine.run({ ...call, model: 'default', effort: undefined, sessionId });
      if (configOptions === plan) expect(await result).toEqual({ text: 'Checked' });
      else await expect(result).rejects.toThrow('未返回完整结果');
    }
  }
});

test('Claude · effective SDK permissions, tools and model must agree with the controller grant', async () => {
  const cases = [
    {}, { permissionMode: 'acceptEdits' }, { model: 'other' }, { tools: ['Bash'] },
    { plugins: [{ name: 'cc-plugin-example', path: 'local', source: 'cc-plugin-example@builtin' }] },
    { plugins: [{ name: 'cc-plugin-example', path: 'builtin', source: 'external' }] },
    { mcp_servers: [{ name: 'external' }] }, { effort: null }, { effort: 'low' }, { status: 'changed' },
  ];
  for (const changed of cases) {
    const { engine, call } = fixture({
      claudeBin: 'synthetic',
      queryClaude: ({ prompt, options }) => {
        const gen = async function* () {
          if (typeof prompt === 'string') return;
          for await (const message of prompt) {
            const init = {
              type: 'system', subtype: 'init', session_id: options!.sessionId, cwd: options!.cwd,
              model: 'synthetic-sonnet', permissionMode: 'plan', tools: [], mcp_servers: [], plugins: [], effort: 'high',
            };
            yield { ...init, ...changed };
            if ('status' in changed)
              yield { type: 'system', subtype: 'status', session_id: options!.sessionId, permissionMode: 'bypassPermissions' };
            yield init;
            yield {
              type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn',
              result: 'Done', permission_denials: [], session_id: options!.sessionId, user_message_uuid: message.uuid,
            };
          }
        };
        return Object.assign(gen(), {
          close() {},
          supportedModels: async () => [{ value: 'sonnet', resolvedModel: 'synthetic-sonnet', supportedEffortLevels: ['high'] }],
        }) as unknown as Query;
      },
    });
    const result = engine.run({ ...call, engine: 'claude', model: 'sonnet', effort: 'high' });
    if (changed === cases[0]) expect((await result).text).toBe('Done');
    else await expect(result).rejects.toThrow(/未返回完整结果|实际推理强度与请求不符/);
  }
});

test('Antigravity · each startup notification is checked against the matching configuration step', async () => {
  const { api, id, engine, call } = geminiScenario();
  api.routes['session/new'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'default' });
    return { sessionId: id, modes: { currentModeId: 'default' }, configOptions: fakeConfigOptions() };
  };
  api.routes['session/set_mode'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'config_option_update', configOptions: fakeConfigOptions('synthetic-pro', 'high', 'plan') });
    return {};
  };
  api.routes['session/set_config_option'] = (_, ctx) => {
    const configOptions = fakeConfigOptions('synthetic-flash', 'high', 'plan');
    ctx.update(id, { sessionUpdate: 'config_option_update', configOptions });
    return { configOptions };
  };
  api.routes['session/prompt'] = (_, ctx) => {
    ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Selected' } });
    return { stopReason: 'end_turn' };
  };
  expect(await engine.run({ ...call, model: 'synthetic-flash' })).toEqual({ text: 'Selected' });
});

function ordinary(home: string, engine: NativeEngineCall['engine'], data: unknown) {
  const path = join(realpathSync(home),'login');
  const save = (raw: unknown) => writeFileSync(path,JSON.stringify(raw),{mode:0o600});
  save(data);
  const pin = cliAccountPin(engine,path);
  const logins = new NativeLogins({[engine]:pin},{...loginPaths({},home),[engine]:path});
  return {path,save,logins,pin};
}

test('Codex CLI login is process-local and bound to account before resume and prompt', async () => {
  const {home,api,call,id,events,settings,send} = codexScenario();
  const jwt = 'synthetic.' + Buffer.from(JSON.stringify({exp:4102444800})).toString('base64url') + '.test';
  const data = {auth_mode:'chatgpt',tokens:{access_token:jwt,account_id:'example',refresh_token:'private'}};
  const {logins,save,pin} = ordinary(home,'codex',data);
  const engine = new NativeEngineHost({home,logins,codexBin:'synthetic',spawnCodex:api.spawn});
  cleanups.unshift(() => engine.close());
  api.routes['account/login/start'] = () => ({type:'chatgptAuthTokens'});
  api.routes['account/rateLimits/read'] = () => ({accountId:'another'});
  const resume = {...call,sessionId:id};
  await expect(engine.run(resume)).rejects.toThrow('无法核对');
  expect(api.calls.some(c => c.method === 'thread/resume')).toBeFalse();
  expect(api.calls.find(c => c.method === 'initialize')?.params).toMatchObject({capabilities:{experimentalApi:true}});
  expect(api.calls.find(c => c.method === 'account/login/start')?.params).toEqual({
    type:'chatgptAuthTokens',accessToken:jwt,chatgptAccountId:'example',
  });
  api.routes['account/rateLimits/read'] = () => ({accountId:'example'});
  api.routes['thread/resume'] = input => {
    save({...data,tokens:{...data.tokens,login_owner_id:'other'}});
    return settings(input);
  };
  await expect(engine.run(resume)).rejects.toThrow('账号与授权不符');
  expect(api.calls.some(c => c.method === 'turn/start')).toBeFalse();
  save(data);
  api.routes['thread/resume'] = settings;
  api.routes['turn/start'] = () => {
    send('turn/started',{turn:{id:'turn'}});
    send('item/completed',{item:{id:'a',type:'agentMessage',text:'done'}});
    send('turn/completed',{turn:{id:'turn',status:'completed'}});
    return {turn:{id:'turn'}};
  };
  expect((await engine.run(resume)).text).toBe('done');
  api.routes['account/rateLimits/read'] = () => ({accountId:'example',ordinaryUsageAllowed:false});
  await expect(engine.run(resume)).rejects.toThrow('额度已耗尽');
  expect(api.calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
  expect(events.join(' ')).not.toContain(jwt);
  const profile = nativeProfile(home,'codex','synthetic',undefined,pin);
  expect(existsSync(join(profile.env.CODEX_HOME!,'auth.json'))).toBeFalse();
  expect(profile.env.HOME).not.toBe(nativeProfile(home,'codex','synthetic').env.HOME);
});

test('Claude SDK receives the current access token alone and never falls back to a dedicated login',async () => {
  const {home,call,events} = fixture({});
  const data = {claudeAiOauth:{accountUuid:'acct',organizationUuid:'org',accessToken:'first-access',
    refreshToken:'private',subscriptionType:'max',expiresAt:Date.now()+600000}};
  const {logins,save,path} = ordinary(home,'claude',data);
  const seen: Options[] = [];
  const engine = new NativeEngineHost({home,logins,claudeBin:'synthetic',queryClaude:({prompt,options}) => {
    seen.push(options!);
    const gen = async function* () {
      if (typeof prompt === 'string') return;
      for await (const message of prompt) {
        yield {type:'result',subtype:'success',is_error:false,stop_reason:'end_turn',total_cost_usd:0,
          result:'ok',permission_denials:[],session_id:options!.sessionId,user_message_uuid:message.uuid} as unknown as SDKMessage;
      }
    };
    return Object.assign(gen(),{close(){}}) as unknown as Query;
  }});
  cleanups.unshift(() => engine.close());
  const request = {...call,engine:'claude' as const};
  expect((await engine.run(request)).text).toBe('ok');
  save({claudeAiOauth:{...data.claudeAiOauth,accessToken:'next-access'}});
  await engine.run(request);
  expect(seen.map(o => o.env?.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(['first-access','next-access']);
  expect(JSON.stringify(seen[0]?.env)).not.toContain('private');
  expect(seen[0]?.env?.HOME).not.toBe(nativeProfile(home,'claude','synthetic').env.HOME);
  expect(events.join(' ')).not.toContain('-access');
  rmSync(path);
  await expect(engine.run(request)).rejects.toThrow('无法读取');
  expect(seen).toHaveLength(2);
});

test.skipIf(process.platform !== 'linux')('agy temporary access token is private, scoped and cleaned after failure',async () => {
  const {home,call,api} = geminiScenario();
  const data = {auth_method:'consumer',id_token_email:'example@example.invalid',
    token:{access_token:'temporary',refresh_token:'private',expiry:'2099-01-01T00:00:00Z'}};
  const {logins,pin,path} = ordinary(home,'gemini',data);
  const engine = new NativeEngineHost({home,logins,geminiBin:'synthetic',spawnGemini:api.spawn});
  cleanups.unshift(() => engine.close());
  const profile = nativeProfile(home,'gemini','synthetic','one',pin);
  expect(profile.env.HOME).not.toBe(nativeProfile(home,'gemini','synthetic','two',pin).env.HOME);
  const file = loginPaths({},profile.env.HOME!).gemini;
  let content = '', mode = 0;
  api.routes['session/prompt'] = () => {
    content = readFileSync(file,'utf8');
    mode = statSync(file).mode & 0o777;
    throw Error('private');
  };
  await expect(engine.run({...call,scope:'one'})).rejects.toThrow('未返回完整结果');
  expect(mode).toBe(0o600);
  expect(content).toContain('temporary');
  expect(content).not.toContain('private');
  expect(existsSync(file)).toBeFalse();
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual(data);
});
