import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectTools, remoteGrant, snapshotScript } from './project-tools.ts';
import { resources } from './resources.ts';

test('only the pinned machine and space can supply approved files, with fresh authorization', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-')));
  const db = new Database(':memory:');
  try {
    const grant = remoteGrant.parse({ host: 'lab', root, space: 'demo', files: ['TODO.md'], shareWithPlanner: true });
    for (const invalid of [{ host: '-flag' }, { files: ['../TODO.md'] }, { shareWithPlanner: false }])
      expect(remoteGrant.safeParse({ ...grant, ...invalid }).success).toBe(false);
    let allowed = true;
    let calls = 0;
    const tools = projectTools(db, resources(db, []), [grant], () => {
      if (!allowed) throw Error('revoked');
    }, async target => {
      calls++;
      const result = Bun.spawnSync(['python3', '-I', '-S', '-'], { stdin: Buffer.from(snapshotScript(target)) });
      if (result.exitCode) throw Error('read failed');
      return result.stdout.toString();
    });
    const signal = new AbortController().signal;
    expect(await tools.inspect('other', 'lab', signal)).toBeUndefined();
    expect(await tools.inspect('demo', 'other', signal)).toBeUndefined();
    expect(calls).toBe(0);
    writeFileSync(join(root, 'TODO.md'), 'a'.repeat(4097));
    expect(await tools.inspect('demo', 'lab', signal)).toEqual({ 'TODO.md': { excerpt: 'a'.repeat(4096), truncated: true } });
    const pending = tools.inspect('demo', 'lab', signal);
    allowed = false;
    await expect(pending).rejects.toThrow('revoked');
    expect(() => tools.ensure('demo')).toThrow('revoked');
    allowed = true;
    rmSync(join(root, 'TODO.md'));
    symlinkSync('other', join(root, 'TODO.md'));
    writeFileSync(join(root, 'other'), 'excluded');
    await expect(tools.inspect('demo', 'lab', signal)).rejects.toThrow('read failed');
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});
