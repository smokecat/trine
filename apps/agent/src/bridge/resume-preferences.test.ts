import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumePreferences } from './resume-preferences.ts';
import { projectDirName } from './subagent-history.ts';

let root: string;
let path: string;
const read = () => resumePreferences('s', root, root);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'trine-hints-'));
  await mkdir(join(root, projectDirName(root)));
  path = join(root, projectDirName(root), 's.jsonl');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const row = (uuid: string, parentUuid: string | null, fields: object) =>
  JSON.stringify({ uuid, parentUuid, cwd: root, sessionId: 's', isSidechain: false, type: 'user', ...fields }) + '\n';

test('follow latest primary branch through metadata, ignoring discarded and sidechain settings', async () => {
  await writeFile(path, row('a', null, { permissionMode: 'plan' }) +
    row('b', 'a', { type: 'assistant', effort: 'low' }) +
    row('c', 'b', { permissionMode: 'default' }) +
    row('d', 'b', { type: 'system' }) +
    row('e', 'd', { type: 'assistant', effort: 'high' }) +
    row('f', 'e', { isSidechain: true, permissionMode: 'default' }));
  expect(await read()).toEqual({ plan: true, effort: 'high' });
});

test('no elevation or fallback to superseded fields', async () => {
  for (const permissionMode of ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'unknown']) {
    await writeFile(path, row('a', null, { permissionMode: 'plan' }) +
      row('b', 'a', { type: 'assistant', effort: 'high' }) +
      row('c', 'b', { permissionMode }) + row('d', 'c', { type: 'assistant', effort: 'unknown' }));
    expect(await read()).toEqual({});
  }
});

test('missing, damaged, oversized, cyclic or unrelated histories are optional', async () => {
  expect(await read()).toEqual({});
  for (const text of ['{', ' '.repeat(4 * 1024 * 1024) + row('a', null, { permissionMode: 'plan' }),
    row('a', 'a', { permissionMode: 'plan' }), row('a', 'missing', { permissionMode: 'plan' }),
    row('a', null, { sessionId: 'other', permissionMode: 'plan' }), row('a', null, { cwd: 'other', permissionMode: 'plan' })]) {
    await writeFile(path, text);
    expect(await read()).toEqual({});
  }
});
