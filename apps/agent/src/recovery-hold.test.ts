import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('隔离在拿锁、初始化身份、消费续跑标记之前生效', () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-hold-'));
  try {
    const marker = join(home, 'restart.json');
    writeFileSync(marker, 'fixture');
    const run = (...args: string[]) => Bun.spawnSync(
      [process.execPath, join(import.meta.dir, 'cli.ts'), ...args, '--home', home],
      { env: { ...process.env, TRINE_RECOVERY_HOLD: '1' }, stdout: 'pipe', stderr: 'pipe' },
    );
    for (const result of [run('--server', 'http://127.0.0.1:1'), run('restart')]) {
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain('TRINE_RECOVERY_HOLD');
    }
    expect(readdirSync(home)).toEqual(['restart.json']);
    expect(readFileSync(marker, 'utf8')).toBe('fixture');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
