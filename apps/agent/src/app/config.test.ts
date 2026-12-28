import { describe, expect, test } from 'bun:test';
import { ConfigError, DEFAULT_MODEL, agentPaths, loadAgentConfig, parseSubcommand, removedSuperAgentSettings } from './config.ts';

const env = { TRINE_SERVER: 'https://relay.example' };

describe('loadAgentConfig', () => {
  test('最小配置：env 给 server，其余默认', () => {
    const config = loadAgentConfig([], env);
    expect(config.serverUrl).toBe('https://relay.example');
    expect(config.pair).toBe(false);
    expect(config.home.endsWith('/.trine')).toBe(true);
    expect(config.defaultModel).toBe(DEFAULT_MODEL);
    expect(config.maxSessions).toBeUndefined();
    expect(config.idleTimeoutMs).toBeUndefined();
    expect(config.name).toBeUndefined();
    expect(config.claudeBin).toBeUndefined();
  });

  test('--claude-bin 覆盖 TRINE_CLAUDE_BIN；空白当未设', () => {
    expect(loadAgentConfig(['--claude-bin', '/opt/claude'], { ...env, TRINE_CLAUDE_BIN: '/ignored' }).claudeBin).toBe(
      '/opt/claude',
    );
    expect(loadAgentConfig([], { ...env, TRINE_CLAUDE_BIN: ' /usr/local/bin/claude ' }).claudeBin).toBe(
      '/usr/local/bin/claude',
    );
    expect(loadAgentConfig([], { ...env, TRINE_CLAUDE_BIN: '  ' }).claudeBin).toBeUndefined();
    expect(() => loadAgentConfig(['--claude-bin'], env)).toThrow(ConfigError);
  });

  test('argv 覆盖 env；三种写法都收', () => {
    const config = loadAgentConfig(
      ['--pair', '--server', 'wss://a.example', '--home=/tmp/h', '--name', 'MBP'],
      { ...env, TRINE_HOME: '/ignored', TRINE_NAME: 'ignored' },
    );
    expect(config).toMatchObject({
      pair: true,
      serverUrl: 'wss://a.example',
      home: '/tmp/h',
      name: 'MBP',
    });
  });

  test('env 里的数值项与模型', () => {
    const config = loadAgentConfig([], {
      ...env,
      TRINE_DEFAULT_MODEL: ' claude-opus-4 ',
      TRINE_MAX_SESSIONS: '3',
      TRINE_IDLE_TIMEOUT_MS: '60000',
    });
    expect(config.defaultModel).toBe('claude-opus-4');
    expect(config.maxSessions).toBe(3);
    expect(config.idleTimeoutMs).toBe(60_000);
  });

  test('缺 server / 非法 URL / 坏数值 / 未知开关都报 ConfigError', () => {
    expect(() => loadAgentConfig([], {})).toThrow(ConfigError);
    expect(() => loadAgentConfig(['--server', 'not a url'], {})).toThrow(ConfigError);
    expect(() => loadAgentConfig([], { ...env, TRINE_MAX_SESSIONS: '0' })).toThrow(ConfigError);
    expect(() => loadAgentConfig([], { ...env, TRINE_MAX_SESSIONS: 'x' })).toThrow(ConfigError);
    // 拼错的开关不能被静默吞掉
    expect(() => loadAgentConfig(['--sever', 'x'], env)).toThrow(ConfigError);
    expect(() => loadAgentConfig(['positional'], env)).toThrow(ConfigError);
    expect(() => loadAgentConfig(['--server'], env)).toThrow(ConfigError);
    expect(() => loadAgentConfig(['--pair=yes'], env)).toThrow(ConfigError);
  });

  test('agentPaths 固定文件名', () => {
    expect(agentPaths('/h')).toEqual({
      identity: '/h/identity.json',
      recipients: '/h/recipients.json',
      state: '/h/state.json',
      cwd: '/h/cwd.json',
      filesTrust: '/h/files.json',
      fileBookmarks: '/h/bookmarks.json',
      engineAutoUpdate: '/h/engine-auto-update.json',
      sessions: '/h/sessions.json',
      uploads: '/h/uploads',
      extensions: '/h/extensions.json',
      sessionLinks: '/h/session-links.json',
      sessionRecords: '/h/session-ext-records.json',
      restartMarker: '/h/restart.json',
    });
  });
});

describe('enrollment CLI configuration', () => {
  test('--enroll accepts no secret argument and unsafe URLs are rejected without echoing them', () => {
    expect(loadAgentConfig(['--enroll'], env).enroll).toBe(true);
    expect(() => loadAgentConfig(['--enroll=secret'], env)).toThrow('--enroll 不接受值');
    for (const url of ['http://relay.example', 'https://user:secret@relay.example', 'https://relay.example?secret=private']) {
      try {
        loadAgentConfig(['--server', url], {});
        throw new Error('unsafe URL was accepted');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect(String(error)).not.toContain('private');
        expect(String(error)).not.toContain('user:secret');
      }
    }
  });
});

describe('removed Super Agent settings', () => {
  test('are listed for a warning and never fail startup or reach the config', () => {
    const legacy = { ...env, TRINE_SUPER_NATIVE: '/synthetic/grant.json', TRINE_SUPER_TEAM: 'x', TRINE_SUPERVISED: '1' };
    expect(removedSuperAgentSettings(legacy)).toEqual(['TRINE_SUPER_NATIVE', 'TRINE_SUPER_TEAM']);
    expect(removedSuperAgentSettings(env)).toEqual([]);
    const config = loadAgentConfig([], legacy) as unknown as Record<string, unknown>;
    expect(config.nativeController).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain('grant.json');
  });
});

describe('parseSubcommand', () => {
  test('-- 开头或空参数 → 不是子命令（常驻进程）', () => {
    expect(parseSubcommand([], {})).toBeNull();
    expect(parseSubcommand(['--pair', '--server', 'https://x'], {})).toBeNull();
  });

  test('识别 pair / status / devices [list] / devices revoke', () => {
    const env = { TRINE_HOME: '/tmp/env-home' };
    expect(parseSubcommand(['pair'], env)).toEqual({ command: { name: 'pair' }, home: '/tmp/env-home' });
    expect(parseSubcommand(['status'], env)?.command).toEqual({ name: 'status' });
    expect(parseSubcommand(['devices'], env)?.command).toEqual({ name: 'devices.list' });
    expect(parseSubcommand(['devices', 'list'], env)?.command).toEqual({ name: 'devices.list' });
    expect(parseSubcommand(['devices', 'revoke', 'web-1'], env)?.command).toEqual({
      name: 'devices.revoke',
      device: 'web-1',
    });
  });

  test('restart：开关、会话默认取 TRINE_SESSION_ID；cancel；selfcheck', () => {
    const env = { TRINE_HOME: '/h', TRINE_SESSION_ID: 'sess-1' };
    expect(parseSubcommand(['restart'], {})?.command).toEqual({ name: 'restart', now: false });
    expect(parseSubcommand(['restart'], env)?.command).toEqual({ name: 'restart', now: false, sessionId: 'sess-1' });
    expect(
      parseSubcommand(['restart', '--now', '--note', '升级到 abc', '--continue', '查一下状态', '--session', 's2'], env)?.command,
    ).toEqual({ name: 'restart', now: true, sessionId: 's2', note: '升级到 abc', continuePrompt: '查一下状态' });
    expect(parseSubcommand(['restart', 'cancel'], env)?.command).toEqual({ name: 'restart.cancel' });
    expect(parseSubcommand(['selfcheck'], {})?.command).toEqual({ name: 'selfcheck' });
    // 续跑提示没有会话可发 / cancel 带开关 / 其他子命令不认 --now
    expect(() => parseSubcommand(['restart', '--continue', 'x'], {})).toThrow(/--session/);
    expect(() => parseSubcommand(['restart', 'cancel', '--now'], {})).toThrow(ConfigError);
    expect(() => parseSubcommand(['restart', '--note'], {})).toThrow(/需要一个值/);
    expect(() => parseSubcommand(['status', '--now'], {})).toThrow(/不认识的开关/);
  });

  test('--home 覆盖 TRINE_HOME，两种写法都收；默认 ~/.trine', () => {
    expect(parseSubcommand(['pair', '--home', '/tmp/a'], { TRINE_HOME: '/x' })?.home).toBe('/tmp/a');
    expect(parseSubcommand(['pair', '--home=/tmp/b'], {})?.home).toBe('/tmp/b');
    expect(parseSubcommand(['pair'], {})?.home.endsWith('/.trine')).toBe(true);
  });

  test('拼错的子命令、多余参数、不支持的开关都报错', () => {
    expect(() => parseSubcommand(['pari'], {})).toThrow(ConfigError);
    expect(() => parseSubcommand(['pair', 'extra'], {})).toThrow(ConfigError);
    expect(() => parseSubcommand(['devices', 'revoke'], {})).toThrow(ConfigError);
    expect(() => parseSubcommand(['pair', '--server', 'https://x'], {})).toThrow(/不认识的开关/);
    expect(() => parseSubcommand(['pair', '--home'], {})).toThrow(/需要一个值/);
  });

  test('语音听写 env：同时配绝对路径才生效，缺一或相对路径报错', () => {
    const base = { TRINE_SERVER: 'https://relay.example.com' };
    expect(loadAgentConfig([], base).speech).toBeUndefined();
    expect(
      loadAgentConfig([], {
        ...base,
        TRINE_SPEECH_PYTHON: '/opt/asr/bin/python',
        TRINE_SPEECH_MODEL: '/opt/asr/sensevoice',
      }).speech,
    ).toEqual({ python: '/opt/asr/bin/python', model: '/opt/asr/sensevoice' });
    expect(() =>
      loadAgentConfig([], { ...base, TRINE_SPEECH_PYTHON: '/opt/asr/bin/python' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadAgentConfig([], {
        ...base,
        TRINE_SPEECH_PYTHON: 'python3',
        TRINE_SPEECH_MODEL: '/opt/asr/sensevoice',
      }),
    ).toThrow(ConfigError);
  });
});
