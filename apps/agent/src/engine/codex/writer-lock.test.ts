import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockOfflineGoal } from './writer-lock.ts';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const thread = '01234567-89ab-7cde-8fed-ba9876543210';
const other = '01234567-89ab-7cde-8fed-ba9876543211';

function temporary() {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-writer-'));
  const dir = join(home, 'thread-writer-locks');
  mkdirSync(dir, { mode: 0o700 });
  const lock = (id: string) => join(dir, id + '.lock');
  writeFileSync(lock('.coordination'), '', { mode: 0o600 });
  return {
    lock, identity: { codexHome: home, userAgent: 'trine/0.178.0 (synthetic)', platformOs: process.platform === 'darwin' ? 'macos' : 'linux' },
    close: () => rmSync(home, { recursive: true, force: true }),
  };
}

test.skipIf(!supported)('未加载目标独占当前 thread，其他 thread 仍可写；释放后可再次取得，保留原有锁文件', async () => {
  const { identity, lock, close } = temporary();
  try {
    const release = await lockOfflineGoal(identity, thread);
    try {
      await expect(lockOfflineGoal(identity, thread)).rejects.toThrow('active writer');
      const done = await lockOfflineGoal(identity, other);
      done();
      expect(existsSync(lock(other))).toBe(false);
    } finally { release(); }
    release();
    expect(existsSync(lock(thread))).toBe(false);
    writeFileSync(lock(thread), '', { mode: 0o600 });
    (await lockOfflineGoal(identity, thread))();
    expect(existsSync(lock(thread))).toBe(true);
  } finally { close(); }
});

test.skipIf(!supported)('未验证版本必须先证明同一进程使用相同的写锁；路径或锁布局异常一律拒绝', async () => {
  const { identity, lock, close } = temporary();
  const future = { ...identity, userAgent: 'trine/0.200.1 (synthetic)' };
  try {
    await expect(lockOfflineGoal(future, thread)).rejects.toThrow();
    await expect(lockOfflineGoal(future, thread, [other])).rejects.toThrow();
    const release = await lockOfflineGoal(identity, other);
    try {
      (await lockOfflineGoal(future, thread, [other]))();
    } finally { release(); }
    await expect(lockOfflineGoal(identity, '../../not-a-thread')).rejects.toThrow();
    await expect(lockOfflineGoal({ ...identity, platformOs: 'windows' }, thread)).rejects.toThrow();
    symlinkSync(lock('.coordination'), lock(thread));
    await expect(lockOfflineGoal(identity, thread)).rejects.toThrow();
    rmSync(lock('.coordination'));
    await expect(lockOfflineGoal(identity, other)).rejects.toThrow();
    expect(existsSync(lock(other))).toBe(false);
  } finally { close(); }
});
