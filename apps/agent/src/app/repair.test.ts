import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sodiumReady } from '@trine/core/crypto';
import { loadOrCreateIdentity } from '../net/identity.ts';
import { agentPaths } from './config.ts';
import { AgentState, reviewPreferences } from './state.ts';
import { checkpoint, discardRepair, repairState } from './repair.ts';

let home: string;
let path: string;
const machineId = 'test-agent';
const yes = async () => true;
beforeAll(async () => { await sodiumReady(); });
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'trine-repair-'));
  const paths = agentPaths(home);
  path = paths.state;
  await loadOrCreateIdentity({ path: paths.identity, machineId, name: 'synthetic' });
  const state = await AgentState.initialize({ path, machineId });
  const base = { cwd: home, model: 'test', permissionMode: 'acceptEdits' as const };
  state.rememberSession('a', base);
  state.rememberSession('b', { ...base, engine: 'gemini', engineMode: 'full' });
  state.rememberSession('c', { ...base, engine: 'codex', engineMode: 'full' });
  state.rememberSession('d', { ...base, permissionMode: 'plan' });
  state.setPendingRewind('d', { resumeAt: 'anchor', dropFrom: 'discarded' });
  state.setInCursors({ 'one\0a': 11, 'two\0a': 7 });
  await state.flush();
  await checkpoint(home, state);
  await writeFile(path, '{');
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

test('repair preserves exact streams and rewind points and downgrades all elevated modes', async () => {
  expect(await repairState(home, yes)).toBe(true);
  const state = await AgentState.load({ path, machineId });
  expect(state.sessionParams('a')?.permissionMode).toBe('default');
  expect(state.sessionParams('b')).toMatchObject({ engineMode: 'default', permissionMode: 'default' });
  expect(state.sessionParams('c')).toMatchObject({ engineMode: 'read-only', permissionMode: 'plan' });
  expect(state.sessionParams('d')?.permissionMode).toBe('plan');
  expect(state.pendingRewind('d')).toEqual({ resumeAt: 'anchor', dropFrom: 'discarded' });
  expect(state.inCursorsForRestore()).toEqual({ 'one\0a': 11, 'two\0a': 7 });
  expect((await reviewPreferences(path, machineId)).map(row => row.sessionId)).toEqual(['a', 'b', 'c']);
});

for (const [name, change] of Object.entries({
  missing: () => rm(path),
  replaced: async () => { await rename(path, path + '.old'); await writeFile(path, '{', { mode: 0o600 }); },
  differentIdentity: () => writeFile(agentPaths(home).identity, '{}'),
  revoked: () => writeFile(agentPaths(home).recipients, '{}'),
  deleted: () => writeFile(agentPaths(home).sessions, '{}'),
  restart: () => writeFile(agentPaths(home).restartMarker, '{}'),
  oldProof: () => writeFile(path + '.repair.seal', 'bad'),
  damagedCopy: () => writeFile(path + '.repair', '{'),
  publicCopy: () => chmod(path + '.repair', 0o644),
  newerVersion: () => writeFile(path, '{"v":2}'),
  foreign: () => writeFile(path, '{"machineId":"other"}'),
  replacedGeneration: () => writeFile(path, '{"v":1,"recovery":{}}'),
  conflictingCursors: () => writeFile(path, '{"inCursors":{"one\\u0000a":20}}'),
  consumed: () => discardRepair(path),
})) {
  test('repair refuses ' + name, async () => {
    await change();
    const bytes = await readFile(path).catch(() => null);
    await expect(repairState(home, yes)).rejects.toThrow();
    expect(await readFile(path).catch(() => null)).toEqual(bytes);
  });
}

test('recheck damage after confirmation', async () => {
  await expect(repairState(home, async () => {
    await writeFile(path, 'changed');
    return true;
  })).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe('changed');
});
