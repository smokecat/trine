import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot } from './delivery.ts';

for (const format of ['sha1', 'sha256']) {
  test.skipIf(process.platform !== 'linux' || !Bun.which('git'))('export matches Git trees and direct parent ' + format, () => {
    const root = mkdtempSync(join(tmpdir(), 'proof-'));
    try {
      const base = join(root, 'before'), candidate = join(root, 'after');
      mkdirSync(base);
      mkdirSync(candidate);
      const git = (...args: string[]) => {
        const result = Bun.spawnSync([Bun.which('git')!, ...args], {
          cwd: root, env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
        });
        if (result.exitCode) throw Error('Git fixture failed');
        return result.stdout;
      };
      git('init', '--quiet', '--template=', '--object-format=' + format);
      const file = (path: string, mode: number) => {
        writeFileSync(path, Buffer.from([0, 255, 10]));
        chmodSync(path, mode);
      };
      file(join(base, 'a.c'), 0o644);
      file(join(candidate, 'a.c'), 0o644);
      mkdirSync(join(candidate, 'a'));
      const script = join(candidate, 'a', '脚本');
      file(script, 0o755);
      git('add', 'before', 'after');
      const commit = (name: string, ...args: string[]) => {
        const tree = git('write-tree', '--prefix=' + name + '/').toString().trim();
        return git('commit-tree', tree, ...args, '-m', name).toString().trim();
      };
      const baseCommit = commit('before');
      const candidateCommit = commit('after', '-p', baseCommit);
      const raw = (id: string) => git('cat-file', 'commit', id);
      const commits = { base: raw(baseCommit), candidate: raw(candidateCommit) };
      const source = { base, candidate, commits, baseCommit, candidateCommit, reviewVersion: '1', testsVersion: '1' };
      const proof = snapshot(source);
      expect(proof.identities).not.toEqual(snapshot({ ...source, commits: undefined }).identities);
      expect(JSON.stringify(proof.delivery)).not.toContain('author ');
      const unrelated = commit('after');
      expect(() => snapshot({ ...source, candidateCommit: unrelated,
        commits: { ...commits, candidate: raw(unrelated) } })).toThrow();
      expect(() => snapshot({ ...source, baseCommit: 'a'.repeat(baseCommit.length) })).toThrow();
      chmodSync(script, 0o644);
      expect(() => snapshot(source)).toThrow();
      chmodSync(script, 0o755);
      writeFileSync(script, 'changed');
      expect(() => snapshot(source)).toThrow();
      file(script, 0o755);
      file(join(base, 'extra'), 0o644);
      expect(() => snapshot(source)).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
