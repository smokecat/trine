import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from '../bridge/emitter.ts';
import { SeqCursors } from '../net/envelope.ts';
import { AgentState, RESTART_GAP, reviewPreferences } from './state.ts';

let dir: string;
let path: string;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trine-state-'));
  path = join(dir, 'state.json');
  logs = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const initialize = () =>
  AgentState.initialize({ path, machineId: 'mbp', log: (l) => logs.push(l), debounceMs: 20 });

const load = (machineId = 'mbp', debounceMs = 20) =>
  AgentState.load({ path, machineId, log: (l) => logs.push(l), debounceMs });

async function readJson(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

describe('AgentState · 落盘', () => {
  test('debounce 合并：窗口内多次改动只落一次，内容是最后的值', async () => {
    const state = await initialize();
    state.noteOutSeq('s1', 1);
    state.noteOutSeq('s1', 2);
    state.noteOutSeq(null, 7);
    expect(state.dirty).toBe(true);
    // 窗口未到，仍为初始快照
    expect((await readJson()).outSeq).toEqual({});
    await Bun.sleep(60);
    expect(state.dirty).toBe(false);
    expect((await readJson())['outSeq']).toEqual({ s1: 2, '': 7 });
  });

  test('flush 立即写；无改动时不写', async () => {
    const state = await initialize();
    const before = await stat(path);
    await state.flush();
    expect((await stat(path)).ino).toBe(before.ino);
    state.rememberSession('s1', { cwd: '/p', model: 'm', permissionMode: 'default' });
    await state.flush();
    expect(state.dirty).toBe(false);
    expect((await readJson())['sessions']).toEqual({
      s1: { cwd: '/p', model: 'm', permissionMode: 'default' },
    });
  });

  test('文件权限 0600', async () => {
    const state = await initialize();
    state.noteOutSeq('s1', 1);
    await state.flush();
    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('outSeq 只进不退', async () => {
    const state = await initialize();
    state.noteOutSeq('s1', 5);
    state.noteOutSeq('s1', 3);
    await state.flush();
    expect((await readJson())['outSeq']).toEqual({ s1: 5 });
  });
});

describe('AgentState · 恢复', () => {
  test('往返：outSeq 恢复到 last+1+GAP 并能喂给 emitter；inCursors 原样', async () => {
    const first = await initialize();
    first.noteOutSeq('s1', 40);
    first.noteOutSeq(null, 3);
    const cursors = new SeqCursors();
    cursors.accept('phone', 's1', 9);
    first.setInCursors(cursors.snapshot());
    await first.flush();

    const second = await load();
    expect(second.outSeqForRestore()).toEqual({
      s1: 40 + 1 + RESTART_GAP,
      '': 3 + 1 + RESTART_GAP,
    });
    const emitter = new EventEmitter({ sink: () => {} });
    emitter.restore(second.outSeqForRestore());
    expect(emitter.emit({ type: 'run.state', state: 'idle' }, 's1').event.seq).toBe(141);

    const restored = new SeqCursors();
    restored.restore(second.inCursorsForRestore());
    expect(restored.lastSeen('phone', 's1')).toBe(9);
  });

  const valid = { v: 1, machineId: 'mbp', outSeq: {}, inCursors: {}, sessions: {} };
  for (const [index, [raw, reason]] of ([
    ['{"v":1,', '损坏'],
    [JSON.stringify({ ...valid, outSeq: { s1: -1 } }), '损坏'],
    [JSON.stringify({ ...valid, inCursors: { broken: 1 } }), '游标损坏'],
    [JSON.stringify({ ...valid, machineId: 'other' }), '身份不符'],
    [JSON.stringify({ v: 2 }), '版本不支持'],
  ] as const).entries()) {
    test(`用例 ${index} 拒绝${reason}，再次启动仍保留原件和旧副本`, async () => {
      await writeFile(path, raw);
      const backup = JSON.stringify(valid);
      await writeFile(path + '.bak', backup);
      for (let i = 0; i < 2; i++) {
        await expect(load()).rejects.toThrow(reason);
        expect(await readFile(path, 'utf8')).toBe(raw);
        expect(await readFile(path + '.bak', 'utf8')).toBe(backup);
      }
      await expect(initialize()).rejects.toThrow('初始化');
      expect(await readFile(path, 'utf8')).toBe(raw);
      const files = (await readdir(dir)).sort();
      if (reason.includes('损坏')) {
        const copy = files.pop()!;
        expect(copy).toMatch(/^state[.]json[.]corrupt-[a-f0-9]{64}$/);
        expect(await readFile(join(dir, copy), 'utf8')).toBe(raw);
        expect((await stat(join(dir, copy))).mode & 0o777).toBe(0o600);
      }
      expect(files).toEqual(['state.json', 'state.json.bak']);
    });
  }

  test('已有身份缺失和读取失败分别诊断，均不初始化', async () => {
    await expect(load()).rejects.toThrow('缺失');
    await mkdir(path);
    await expect(load()).rejects.toThrow('读取失败');
    expect((await stat(path)).isDirectory()).toBe(true);
  });

  test('替换失败不留临时文件，随后 flush 写最新值', async () => {
    const state = await initialize();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await rename(path, path + '.original');
    await mkdir(path);
    state.noteOutSeq('s1', 1);
    await state.flush();
    expect(state.dirty).toBe(true);
    expect(logs.some(l => l.includes('落盘失败'))).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(['state.json', 'state.json.original', 'state.json.preferences']);
    await rm(path, { recursive: true });
    await rename(path + '.original', path);
    expect((await readJson()).outSeq).toEqual({});
    state.noteOutSeq('s1', 2);
    await state.flush();
    expect(state.dirty).toBe(false);
    expect((await load()).outSeqForRestore()).toEqual({ s1: 3 + RESTART_GAP });
  });

  test('合法 v1 的权限、偏好、回退点与双发送方游标在纯序号写后保持', async () => {
    const file = {
      ...valid,
      sessions: { s1: { cwd: '/project', model: 'test', engine: 'codex', engineMode: 'read-only',
        effort: 'high', started: false, permissionMode: 'plan' as const } },
      rewinds: { s1: { resumeAt: 'a', dropFrom: 'b' } },
      inCursors: { 'phone\0s1': 4, 'tablet\0s1': 2 },
    };
    await writeFile(path, JSON.stringify(file));
    const state = await load();
    state.noteOutSeq('s1', 10);
    await state.flush();
    expect(await readJson()).toEqual({ ...file, recovery: expect.any(Object), outSeq: { s1: 10 } });
    expect((await load()).sessionParams('s1')).toEqual(file.sessions.s1);
  });

  test('sessions：remember 去重、updateSession 只改给定字段', async () => {
    const state = await initialize();
    state.rememberSession('s1', { cwd: '/a', model: 'm1', permissionMode: 'default' });
    await state.flush();
    state.rememberSession('s1', { cwd: '/a', model: 'm1', permissionMode: 'default' });
    expect(state.dirty).toBe(false);
    state.updateSession('s1', { model: 'm2' });
    expect(state.sessionParams('s1')).toEqual({ cwd: '/a', model: 'm2', permissionMode: 'default' });
    // 不存在的会话 update 是空操作
    state.updateSession('nope', { model: 'x' });
    expect(state.sessionParams('nope')).toBeUndefined();
  });
});

describe('AgentState · forgetSession', () => {
  test('删除会话参数并落盘；outSeq 保留；不存在的 sid 不置脏', async () => {
    const state = await initialize();
    state.rememberSession('s1', { cwd: '/r', model: 'm', permissionMode: 'default', started: false });
    state.noteOutSeq('s1', 9);
    await state.flush();
    state.forgetSession('nope');
    expect(state.dirty).toBe(false);
    state.forgetSession('s1');
    expect(state.sessionParams('s1')).toBeUndefined();
    await state.flush();
    const file = await readJson();
    expect(file.sessions).toEqual({});
    expect((file.outSeq as Record<string, number>).s1).toBe(9);
  });
});

describe('AgentState · 待生效的对话截断点', () => {
  test('记下 / 覆盖 / 清掉都落盘；重启后读得回；forgetSession 一并清掉', async () => {
    const state = await initialize();
    expect(state.pendingRewind('s1')).toBeUndefined();
    state.setPendingRewind('s1', { resumeAt: 'a0', dropFrom: 'u1' });
    state.setPendingRewind('s2', { resumeAt: 'a5', dropFrom: 'u6' });
    await state.flush();
    expect((await readJson())['rewinds']).toEqual({ s1: { resumeAt: 'a0', dropFrom: 'u1' }, s2: { resumeAt: 'a5', dropFrom: 'u6' } });

    const reloaded = await load();
    expect(reloaded.pendingRewind('s1')).toEqual({ resumeAt: 'a0', dropFrom: 'u1' });
    // 相同值不置脏
    reloaded.setPendingRewind('s1', { resumeAt: 'a0', dropFrom: 'u1' });
    expect(reloaded.dirty).toBe(false);

    reloaded.setPendingRewind('s1', undefined);
    reloaded.forgetSession('s2');
    await reloaded.flush();
    expect(reloaded.pendingRewind('s1')).toBeUndefined();
    expect(reloaded.pendingRewind('s2')).toBeUndefined();
    expect('rewinds' in (await readJson())).toBe(false);
  });

  test('旧版状态文件没有 rewinds 字段：照常读入', async () => {
    await writeFile(path, JSON.stringify({ v: 1, machineId: 'mbp', outSeq: {}, inCursors: {}, sessions: {} }));
    const state = await load();
    expect(state.pendingRewind('s1')).toBeUndefined();
    expect(logs).toEqual([]);
  });
});

describe('AgentState · 引擎字段', () => {
  test('只有 engineMode 变了也要写：先写 permissionMode、后写 engineMode 时不能被当成没变化', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trine-state-engine-'));
    try {
      const path = join(dir, 'state.json');
      const state = await AgentState.initialize({ path, machineId: 'm' });
      state.rememberSession('t', { cwd: '/p', model: 'x', permissionMode: 'default', engine: 'codex', engineMode: 'workspace' });
      state.updateSession('t', { permissionMode: 'plan' });
      state.updateSession('t', { permissionMode: 'plan', engineMode: 'read-only' });
      expect(state.sessionParams('t')?.engineMode).toBe('read-only');
      await state.flush();
      const reloaded = await AgentState.load({ path, machineId: 'm' });
      expect(reloaded.sessionParams('t')).toMatchObject({ engine: 'codex', engineMode: 'read-only', permissionMode: 'plan' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('配置快照', () => {
  const prefs = () => path + '.preferences';
  const params = { cwd: '/project', engine: 'codex', engineMode: 'full', started: true,
    permissionMode: 'bypassPermissions' as const, model: 'sample', effort: 'high' };
  const review = () => reviewPreferences(path, 'mbp');
  const row = { sessionId: 's', engine: 'codex', model: 'sample', effort: 'high' };

  test('旧 v1 首次建快照，仅保留核对字段，游标写和重启不重写备份', async () => {
    await writeFile(path, JSON.stringify({ v: 1, machineId: 'mbp', outSeq: {}, inCursors: {},
      sessions: { s: params }, extra: true }));
    const state = await load();
    expect((await readJson()).extra).toBe(true);
    expect(await review()).toEqual([row]);
    const before = await stat(prefs());
    expect(before.mode & 0o777).toBe(0o600);
    expect(await readFile(prefs(), 'utf8')).not.toMatch(/cwd|permission|engineMode|started|Cursors|outSeq/);
    state.noteOutSeq(null, 1);
    state.setInCursors({ 'phone\0s': 3 });
    await state.flush();
    expect((await load()).sessionParams('s')).toEqual(params);
    expect((await stat(prefs())).ino).toBe(before.ino);
  });

  test('旧版写回和备份损坏均以合法主文件为准，重建后可核对', async () => {
    const state = await initialize();
    state.rememberSession('s', params);
    await state.flush();
    const { recovery, ...legacy } = await readJson();
    // 人工删除参数但保留了旧代次，即使游标也已损坏，仍以可读配置为准。
    await writeFile(path, JSON.stringify({ ...legacy, recovery, sessions: {}, inCursors: null }));
    await expect(review()).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...legacy, sessions: { s: { ...params, model: 'changed' } } }));
    await expect(review()).rejects.toThrow();
    expect((await load()).sessionParams('s')?.model).toBe('changed');
    expect((await readJson()).recovery).not.toEqual(recovery);
    await writeFile(prefs(), '{');
    await expect(review()).rejects.toThrow();
    const before = await stat(path);
    await load();
    expect((await stat(path)).ino).toBe(before.ino);
    expect(await review()).toEqual([{ ...row, model: 'changed' }]);
  });

  test('主写失败不提前发布，串行重试取最新不可变快照', async () => {
    const state = await initialize();
    const old = await readFile(prefs(), 'utf8');
    await rename(path, path + '.old');
    await mkdir(path);
    state.rememberSession('s', params);
    await state.flush();
    expect(state.dirty).toBe(true);
    expect(await readFile(prefs(), 'utf8')).toBe(old);
    await rm(path, { recursive: true });
    const first = state.flush();
    state.updateSession('s', { model: 'latest' });
    await Promise.all([first, state.flush()]);
    expect(await review()).toEqual([{ ...row, model: 'latest' }]);
    expect((await load()).sessionParams('s')?.model).toBe('latest');
  });

  test('权限交接必须确认主写，游标变化不阻塞，不得交接已被替换的设置', async () => {
    const state = await initialize();
    state.rememberSession('s', params);
    await state.flushSession('s');
    await rename(path, path + '.old');
    await mkdir(path);
    state.updateSession('s', { permissionMode: 'plan', engineMode: 'read-only' });
    await expect(state.flushSession('s')).rejects.toThrow('会话设置');
    await rm(path, { recursive: true });
    const saving = state.flushSession('s');
    state.noteOutSeq('other', 17);
    await saving;
    expect((await load()).sessionParams('s')?.engineMode).toBe('read-only');
    const replaced = state.flushSession('s');
    state.updateSession('s', { model: 'updated' });
    await expect(replaced).rejects.toThrow('会话设置');
    await state.flushSession('s');
    expect((await load()).sessionParams('s')?.model).toBe('updated');
    await expect(state.flushSession('missing')).rejects.toThrow('会话设置');
  });

  test('删除已提交但备份失败，拒绝旧代，单独重试不改主文件', async () => {
    const state = await initialize();
    state.rememberSession('s', params);
    await state.flush();
    await rename(prefs(), prefs() + '.old');
    await mkdir(prefs());
    state.forgetSession('s');
    await state.flush();
    expect((await readJson()).sessions).toEqual({});
    expect(state.dirty).toBe(true);
    expect(logs.join()).toContain('备份失败');
    const ino = (await stat(path)).ino;
    await rm(prefs(), { recursive: true });
    await rename(prefs() + '.old', prefs());
    await expect(review()).rejects.toThrow();
    await state.flush();
    expect((await stat(path)).ino).toBe(ino);
    expect(await review()).toEqual([]);
    expect(state.dirty).toBe(false);
  });

  test('回退和清除均换代，已损坏主文件只读核对，身份、代次或摘要不明则拒绝', async () => {
    const state = await initialize();
    state.rememberSession('s', params);
    await state.flush();
    const first = await readFile(prefs(), 'utf8');
    state.setPendingRewind('s', { resumeAt: 'a', dropFrom: 'b' });
    await state.flush();
    expect(await review()).toEqual([]);
    state.setPendingRewind('s', undefined);
    await state.flush();
    const latest = await readFile(prefs(), 'utf8');
    expect(latest).not.toBe(first);
    const broken = { ...await readJson(), inCursors: null };
    await writeFile(path, JSON.stringify(broken));
    await expect(load()).rejects.toThrow('损坏');
    expect(await review()).toEqual([row]);
    await expect(reviewPreferences(path, 'other')).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...broken, sessions: null }));
    expect(await review()).toEqual([row]);
    for (const data of [first, latest.replace('sample', 'other'), latest.replace('mbp', 'other')]) {
      await writeFile(prefs(), data);
      await expect(review()).rejects.toThrow();
    }
    await writeFile(prefs(), latest);
    for (const patch of [{ recovery: undefined }, { v: 2 }, { machineId: 'other' }]) {
      await writeFile(path, JSON.stringify({ ...broken, ...patch }));
      await expect(review()).rejects.toThrow();
    }
  });
});

test('Claude 成本单独变化会落盘，换目录不丢失，永久删除时清除', async () => {
  const state = await initialize();
  const params = { cwd: '/repo', model: 'test', permissionMode: 'default' as const };
  state.rememberSession('s', params);
  await state.flush();
  const backup = await readFile(path + '.preferences', 'utf8');
  state.updateSession('s', { claudeCostUsd: 20.75 });
  await state.flush();
  expect(await readFile(path + '.preferences', 'utf8')).toBe(backup);
  const resumed = await load();
  expect(resumed.sessionParams('s')?.claudeCostUsd).toBe(20.75);
  resumed.rememberSession('s', { ...params, cwd: '/other' });
  expect(resumed.sessionParams('s')?.claudeCostUsd).toBe(20.75);
  resumed.forgetSession('s');
  await resumed.flush();
  expect((await load()).sessionParams('s')).toBeUndefined();
});
