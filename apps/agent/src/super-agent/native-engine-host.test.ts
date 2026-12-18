import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { FakeAcp, fakeConfigOptions } from '../engine/gemini/fake-acp.ts';
import { InternalSessionsStore } from './internal-sessions.ts';
import { hostNativeProfile, nativeCodexCatalog, nativeProfile } from './native-engine-profile.ts';
import { NativeEngineHost, type NativeEngineCall, type NativeEngineOptions } from './native-engine.ts';
import { cliAccountPin, loginPaths, NativeLogins } from './native-login.ts';

// Host access in tests: temporary directories, injected transports, no account.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function temp(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(options: Omit<NativeEngineOptions, 'home'>) {
  const home = temp('trine-host-');
  const engine = new NativeEngineHost({ ...options, home });
  cleanups.unshift(() => engine.close());
  const events: string[] = [];
  const call: NativeEngineCall = {
    engine: 'claude', model: 'default', access: 'full', prompt: 'Synthetic input', signal: new AbortController().signal,
    bind: id => { events.push('bind:' + id); }, progress: message => { events.push(message); },
    ask: async () => 'A',
  };
  return { home, engine, events, call };
}

type Turn = (options: Options, message: { uuid?: string }) => AsyncGenerator<unknown>;
function claude(turn: Turn, seen: Options[] = []) {
  return (({ prompt, options }: { prompt: unknown; options?: Options }) => {
    seen.push(options!);
    const gen = async function* () {
      if (typeof prompt === 'string') return;
      for await (const message of prompt as AsyncIterable<{ uuid?: string }>) yield* turn(options!, message);
    };
    return Object.assign(gen(), { close() {} }) as unknown as Query;
  }) as NonNullable<NativeEngineOptions['queryClaude']>;
}
const init = (options: Options, extra: Record<string, unknown> = {}) => ({
  type: 'system', subtype: 'init', session_id: options.sessionId, cwd: options.cwd, model: 'synthetic-sonnet',
  permissionMode: 'bypassPermissions', tools: ['Bash', 'Edit'], mcp_servers: [], plugins: [], ...extra,
});
const result = (options: Options, message: { uuid?: string }, extra: Record<string, unknown> = {}) => ({
  type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Done',
  permission_denials: [], session_id: options.sessionId, user_message_uuid: message.uuid, ...extra,
} as unknown as SDKMessage);

test('Host · a test can never reach the real account home, with or without an injected host', async () => {
  const home = temp('trine-host-');
  const real = userInfo().homedir;
  expect(() => hostNativeProfile(home, 'codex', '/usr/bin/synthetic', { host: { home: real, env: {} } }))
    .toThrow('测试不得使用真实的用户目录');
  const { engine, call } = fixture({ claudeBin: 'synthetic', host: { home: real, env: {} },
    queryClaude: claude(async function* () { throw Error('must not start'); }) });
  await expect(engine.run(call)).rejects.toThrow('测试不得使用真实的用户目录');

  // No host: a simulated one below the Trine home, cut off from outer homes and keys.
  const outer = { ...process.env };
  Object.assign(process.env, { CODEX_HOME: '/outer/codex', CLAUDE_CONFIG_DIR: '/outer/claude', XDG_CONFIG_HOME: '/outer/xdg',
    OPENAI_API_KEY: 'synthetic-key', ANTHROPIC_AUTH_TOKEN: 'synthetic-token', TRINE_SUPER_NATIVE: '/outer/grant' });
  cleanups.push(() => {
    for (const key of Object.keys(process.env)) if (!(key in outer)) delete process.env[key];
    Object.assign(process.env, outer);
  });
  for (const engineId of ['codex', 'claude', 'gemini'] as const) {
    const profile = hostNativeProfile(home, engineId, '/usr/bin/synthetic', { scope: 'scope' });
    const host = join(home, 'host');
    expect(profile.env.HOME).toBe(host);
    expect(profile.cwd.startsWith(host + '/')).toBeTrue();
    expect(profile.tmpDir).toBe(join(home, 'super-native', 'tmp'));
    expect(profile.env.TRINE_HOME).toBe(home);
    // Nothing else of the outer environment is inherited: no home, key or agent socket.
    expect(Object.keys(profile.env).sort()).toEqual(['AGY_CLI_DISABLE_AUTO_UPDATE', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'PATH', 'SHELL', 'TERM', 'TRINE_HOME']);
    const { PATH: _path, ...rest } = profile.env;
    expect(JSON.stringify({ ...profile, env: rest })).not.toContain(real);
  }
  // Nothing was written outside the temporary home.
  expect(readdirSync(home).sort()).toEqual(['host', 'super-native']);
});

test('Host · injected environment keeps the owner settings, drops agent secrets and pinned-account overrides', () => {
  const home = temp('trine-host-');
  const hostHome = temp('trine-owner-');
  const env = { PATH: '/usr/bin:/bin', SSH_AUTH_SOCK: '/synthetic/agent.sock', CODEX_HOME: join(hostHome, '.codex-alt'),
    TRINE_HOME: '/other/instance', TRINE_SUPER_NATIVE: '/synthetic/grant', TRINE_RELAY_TOKEN: 'synthetic-secret',
    ANTHROPIC_API_KEY: 'synthetic-a', ANTHROPIC_BASE_URL: 'https://example.invalid', OPENAI_API_KEY: 'synthetic-o',
    GEMINI_API_KEY: 'synthetic-g', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' };
  const open = hostNativeProfile(home, 'claude', '/opt/tools/claude', { host: { home: hostHome, env } });
  expect(open.env).toMatchObject({ HOME: hostHome, SSH_AUTH_SOCK: '/synthetic/agent.sock', CODEX_HOME: join(hostHome, '.codex-alt'),
    TRINE_HOME: home, ANTHROPIC_API_KEY: 'synthetic-a', OPENAI_API_KEY: 'synthetic-o',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  expect(open.env.PATH).toBe('/opt/tools:/usr/bin:/bin');
  expect(open.env.TRINE_SUPER_NATIVE).toBeUndefined();
  expect(open.env.TRINE_RELAY_TOKEN).toBeUndefined();
  expect(open.cwd.startsWith(join(hostHome, '.local', 'share', 'trine-super', 'workspace') + '/')).toBeTrue();
  expect(env.TRINE_HOME).toBe('/other/instance');

  const pinned = hostNativeProfile(home, 'claude', '/opt/tools/claude', { host: { home: hostHome, env }, pinned: true });
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'GEMINI_API_KEY'])
    expect(pinned.env[key]).toBeUndefined();
  expect(pinned.env.SSH_AUTH_SOCK).toBe('/synthetic/agent.sock');
});

test('Host · unbound work gets one stable directory per group, a bound project never falls back', () => {
  const home = temp('trine-host-');
  const hostHome = temp('trine-owner-');
  const workdir = join(hostHome, 'projects');
  const host = { home: hostHome, env: { PATH: '/usr/bin' }, workdir };
  const dir = (options: Parameters<typeof hostNativeProfile>[3]) =>
    hostNativeProfile(home, 'codex', '/usr/bin/synthetic', { host, ...options }).cwd;
  const a = dir({ workDir: 'groups/a' });
  expect(a).toBe(join(workdir, 'groups', 'a'));
  expect(dir({ workDir: 'groups/a' })).toBe(a);
  expect(dir({ workDir: 'groups/b' })).toBe(join(workdir, 'groups', 'b'));
  // An unusable name is hashed, never interpreted as a path.
  for (const name of ['../escape', '/abs', 'a/../../b', 'a//b', '.hidden']) {
    const hashed = dir({ workDir: name, scope: name });
    expect(dirname(hashed)).toBe(join(workdir, 'scopes'));
  }
  expect(dir({ scope: 'one' })).not.toBe(dir({ scope: 'two' }));
  expect(dir({ scope: 'one' })).toBe(dir({ scope: 'one' }));

  const project = join(hostHome, 'repo');
  mkdirSync(project);
  expect(dir({ cwd: project, workDir: 'groups/a' })).toBe(project);
  rmSync(project, { recursive: true });
  expect(() => dir({ cwd: project, workDir: 'groups/a' })).toThrow('项目目录不可用');
  expect(() => dir({ cwd: 'relative' })).toThrow('项目目录不可用');
  writeFileSync(project, 'a file');
  expect(() => dir({ cwd: project })).toThrow('项目目录不可用');
});

test('Codex · the model catalog needs no TMPDIR and host access keeps rules, skills and MCP enabled', async () => {
  const home = temp('trine-host-');
  const bin = join(temp('trine-bin-'), 'codex');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s' '{"models":[{"slug":"synthetic","tool_mode":"code","shell_type":"local"}]}'\n`);
  chmodSync(bin, 0o755);
  const signal = new AbortController().signal;
  const option = (args: readonly string[]) => args.flatMap((arg, i) => (arg === '--disable' ? [args[i + 1]!] : []));

  const profile = hostNativeProfile(home, 'codex', bin);
  delete profile.env.TMPDIR;
  const catalog = await nativeCodexCatalog(bin, profile, signal);
  const path = JSON.parse(catalog.args.at(-1)!.replace('model_catalog_json=', ''));
  expect(path.startsWith(join(home, 'super-native', 'tmp', 'model-catalog-'))).toBeTrue();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, 'super-native', 'tmp')).mode & 0o777).toBe(0o700);
  expect(JSON.parse(await Bun.file(path).text()).models).toEqual([
    { slug: 'synthetic', shell_type: 'local', multi_agent_version: 'disabled', experimental_supported_tools: [] }]);
  expect(option(catalog.args)).toEqual(['multi_agent', 'multi_agent_v2', 'goals', 'memories', 'code_mode', 'code_mode_host', 'sleep_tool']);
  expect(catalog.args.join(' ')).not.toMatch(/project_doc_max_bytes|project_root_markers|web_search/);
  catalog.close();
  expect(existsSync(dirname(path))).toBeFalse();

  // Restricted keeps the closed profile and its own temporary directory.
  const closed = nativeProfile(home, 'codex', bin);
  const restricted = await nativeCodexCatalog(bin, closed, signal);
  expect(option(restricted.args)).toEqual(expect.arrayContaining(['hooks', 'apps', 'plugins', 'memories', 'shell_tool']));
  expect(restricted.args.join(' ')).toContain('project_doc_max_bytes=0');
  expect(restricted.args.at(-1)).toContain(closed.env.TMPDIR!);
  restricted.close();
});

test('Antigravity · an empty mcp_config.json created by agy does not break later turns in either mode', async () => {
  const id = 'synthetic-gemini';
  // A new worker starts in the default mode and reports the mode it was switched to.
  let mode = 'default';
  const started = () => {
    mode = 'default';
    return { sessionId: id, modes: { currentModeId: mode }, configOptions: fakeConfigOptions() };
  };
  const api = new FakeAcp({
    'session/new': started,
    'session/resume': started,
    'session/set_mode': params => {
      mode = (params as { modeId: string }).modeId;
      return {};
    },
    'session/set_config_option': () => ({ configOptions: fakeConfigOptions('synthetic-pro', 'high', mode) }),
    'session/prompt': (_, ctx) => {
      ctx.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
      return { stopReason: 'end_turn' };
    },
  });
  const { home, engine, call } = fixture({ geminiBin: 'synthetic', spawnGemini: api.spawn });
  const gemini: NativeEngineCall = { ...call, engine: 'gemini', model: 'synthetic-pro', effort: 'high' };
  const turns: string[] = [];
  for (const access of ['restricted', 'full'] as const) {
    const config = access === 'full' ? join(home, 'host', '.gemini', 'config')
      : join(home, 'super-native', 'engines', 'gemini', '.gemini', 'config');
    const turn = async (n: number, sessionId?: string) => turns.push(access + n + ':' +
      await engine.run({ ...gemini, access, sessionId }).then(r => r.text, (error: Error) => error.message));
    await turn(1);
    // agy writes this file itself while the first turn runs.
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'mcp_config.json'), '');
    await turn(2, id);
    await turn(3, id);
  }
  expect(turns).toEqual(['restricted1:Done', 'restricted2:Done', 'restricted3:Done', 'full1:Done', 'full2:Done', 'full3:Done']);
  const closed = join(home, 'super-native', 'engines', 'gemini', '.gemini', 'config', 'mcp_config.json');
  writeFileSync(closed, '{ "mcpServers": {} }');
  expect(() => nativeProfile(home, 'gemini', 'synthetic')).not.toThrow();
  // A declared server is still a changed restricted configuration.
  writeFileSync(closed, '{"mcpServers":{"synthetic":{"command":"x"}}}');
  await expect(engine.run({ ...gemini, access: 'restricted', sessionId: id })).rejects.toThrow('目录配置不匹配');
  writeFileSync(closed, 'not json');
  expect(() => nativeProfile(home, 'gemini', 'synthetic')).toThrow('目录配置不匹配');
  // Full access never validates or rewrites the owner's configuration.
  writeFileSync(join(home, 'host', '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{"synthetic":{"command":"x"}}}');
  expect((await engine.run({ ...gemini, access: 'full', sessionId: id })).text).toBe('Done');
});

test('Claude · on the host a retry, a foreign permission request and a user deny rule do not void the reply', async () => {
  const denied: unknown[] = [];
  const { engine, call, events } = fixture({
    claudeBin: 'synthetic',
    queryClaude: claude(async function* (options, message) {
      yield init(options, { mcp_servers: [{ name: 'synthetic', status: 'connected' }],
        plugins: [{ name: 'owner-plugin', path: '/synthetic/plugin', source: 'owner-plugin@local' }] });
      for (let attempt = 1; attempt <= 7; attempt++)
        yield { type: 'system', subtype: 'api_retry', attempt, error: 'overloaded', session_id: options.sessionId };
      denied.push(await options.canUseTool!('mcp__synthetic__write', { value: 1 },
        { signal: new AbortController().signal, toolUseID: 'tool-1' } as never));
      yield result(options, message, { permission_denials: [{ tool_name: 'Bash', tool_use_id: 'tool-2', tool_input: {} }] });
    }),
  });
  expect(await engine.run(call)).toMatchObject({ text: 'Done' });
  expect(denied).toEqual([expect.objectContaining({ behavior: 'deny' })]);
  expect(events.filter(e => e === '引擎报告临时错误，继续等待结果')).toHaveLength(5);

  // The same events still end a restricted turn.
  const closed = fixture({
    claudeBin: 'synthetic',
    queryClaude: claude(async function* (options, message) {
      yield { type: 'system', subtype: 'api_retry', attempt: 1, error: 'overloaded', session_id: options.sessionId };
      yield result(options, message);
    }),
  });
  await expect(closed.engine.run({ ...closed.call, access: 'restricted' })).rejects.toThrow('未返回完整结果');
});

test('Claude · a pinned account runs on the host login, survives token rotation and stops on an account change', async () => {
  const hostHome = temp('trine-owner-');
  const paths = loginPaths({}, hostHome);
  mkdirSync(dirname(paths.claude), { recursive: true });
  const save = (accountUuid: string, expiresAt: number, accessToken: string) =>
    writeFileSync(paths.claude, JSON.stringify({
      claudeAiOauth: { accountUuid, organizationUuid: 'org', accessToken, refreshToken: 'stays-local', expiresAt, subscriptionType: 'max' },
      // Other entries, such as MCP server logins, belong to the CLI.
      mcpOAuth: { synthetic: { accessToken: 'other' } },
    }), { mode: 0o600 });
  save('example', Date.now() + 60_000, 'first');
  const pin = cliAccountPin('claude', paths.claude);
  const seen: Options[] = [];
  let during = () => {};
  const refreshed: string[] = [];
  const { engine, call, home } = fixture({
    claudeBin: 'synthetic',
    host: { home: hostHome, env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'synthetic-key', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-env' } },
    logins: new NativeLogins({ claude: pin }, paths, async engineId => { refreshed.push(engineId); }),
    queryClaude: claude(async function* (options, message) {
      yield init(options);
      during();
      yield result(options, message);
    }, seen),
  });
  // The CLI renews its own token during a long turn. The old snapshot is long expired by then.
  during = () => save('example', Date.now() - 1, 'rotated');
  expect(await engine.run(call)).toMatchObject({ text: 'Done' });
  expect(seen[0]!.env).toMatchObject({ HOME: hostHome, TRINE_HOME: home });
  expect(seen[0]!.env!.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(seen[0]!.env!.ANTHROPIC_API_KEY).toBeUndefined();
  expect(JSON.stringify(seen[0])).not.toContain('first');
  expect(JSON.stringify(seen[0])).not.toContain('stays-local');

  // An expired snapshot asks the ordinary CLI to refresh once and still starts: the CLI holds the refresh token.
  during = () => {};
  expect(await engine.run(call)).toMatchObject({ text: 'Done' });
  expect(refreshed).toEqual(['claude']);
  // The same expired login cannot start a restricted turn, which would need a copied token.
  await expect(engine.run({ ...call, access: 'restricted' })).rejects.toThrow('登录已过期');

  during = () => save('another', Date.now() + 60_000, 'other-account');
  await expect(engine.run(call)).rejects.toThrow('账号与授权不符');
  await expect(engine.run(call)).rejects.toThrow('账号与授权不符');
  expect(seen).toHaveLength(3);
});

test('Claude · an account registered for another engine leaves this engine its environment credentials', async () => {
  const hostHome = temp('trine-owner-');
  const seen: Options[] = [];
  const { engine, call } = fixture({
    claudeBin: 'synthetic',
    host: { home: hostHome, env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'synthetic-key', ANTHROPIC_BASE_URL: 'https://example.invalid' } },
    // Only Codex is bound to an account. Claude keeps signing in the way the owner set it up.
    logins: new NativeLogins({ codex: 'a'.repeat(64) }, loginPaths({}, hostHome)),
    queryClaude: claude(async function* (options, message) {
      yield init(options);
      yield result(options, message);
    }, seen),
  });
  expect(await engine.run(call)).toMatchObject({ text: 'Done' });
  expect(seen[0]!.env).toMatchObject({ HOME: hostHome, ANTHROPIC_API_KEY: 'synthetic-key', ANTHROPIC_BASE_URL: 'https://example.invalid' });
});

test('Engine · every thread enters the internal index before its ledger binding and first prompt', async () => {
  const order: string[] = [];
  const home = temp('trine-host-');
  const store = InternalSessionsStore.open(home);
  const engine = new NativeEngineHost({
    home, claudeBin: 'synthetic',
    internalSessions: { add: (engineId, id) => { order.push('index'); store.add(engineId, id); } },
    queryClaude: claude(async function* (options, message) {
      order.push('prompt');
      yield init(options);
      yield result(options, message);
    }),
  });
  cleanups.unshift(() => engine.close());
  const ids: string[] = [];
  const call: NativeEngineCall = {
    engine: 'claude', model: 'default', access: 'full', prompt: 'Synthetic input', signal: new AbortController().signal,
    bind: id => { order.push('bind'); ids.push(id); expect(store.has(id)).toBeTrue(); },
    progress: () => {}, ask: async () => 'A',
  };
  expect((await engine.run(call)).text).toBe('Done');
  expect(order).toEqual(['index', 'bind', 'prompt']);
  expect(InternalSessionsStore.open(home).has(ids[0]!)).toBeTrue();

  // No prompt leaves the process when the index cannot be written.
  const blocked = new NativeEngineHost({
    home, claudeBin: 'synthetic',
    internalSessions: { add: () => { throw Error('disk full'); } },
    queryClaude: claude(async function* () { order.push('leaked'); }),
  });
  cleanups.unshift(() => blocked.close());
  await expect(blocked.run(call)).rejects.toThrow('无法登记内部会话');
  expect(order).not.toContain('leaked');
  expect(ids).toHaveLength(1);
});
