/**
 * 0.177.4 / 0.178.0 的 thread/goal/set、clear 在 automatic 来源下不检查 writer。
 * thread/resume 会争用原生锁，但它还会激活目标，因此不能用它探测。未加载时
 * 沿用原生的协调锁 + 每 thread 独占锁。缺少可靠证据则拒绝离线写入。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync, type Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export interface WriterIdentity {
  codexHome: string;
  platformOs: string;
  userAgent: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KNOWN = /^trine\/0\.(?:177\.4|178\.0)(?:\s|$)/;
const LOCK_EX_NB = 2 | 4;
const LOCK_UN = 8;
/** 协调锁最多等 200ms */
const COORDINATION_RETRIES = 20;
const COORDINATION_RETRY_MS = 10;
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const unsupported = '不能确认 Codex 的会话写锁，已阻止离线修改目标';

function safe(stat: Stats): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o002) === 0;
}

function same(fd: number, path: string): boolean {
  const a = fstatSync(fd);
  const b = lstatSync(path);
  return a.isFile() && a.nlink === 1 && safe(a) && a.dev === b.dev && a.ino === b.ino;
}

/** 不依赖 PATH / shell / 外部工具。只在实际需要离线写目标时载入平台库。 */
async function nativeLock() {
  const { dlopen } = await import('bun:ffi');
  return dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    flock: { args: ['i32', 'i32'], returns: 'i32' },
  });
}

export async function lockOfflineGoal(identity: WriterIdentity, threadId: string, witnesses: readonly string[] = []): Promise<() => void> {
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : undefined;
  if (!platform || platform !== identity.platformOs || !UUID.test(threadId) || !isAbsolute(identity.codexHome))
    throw new Error(unsupported);

  const dir = join(identity.codexHome, 'thread-writer-locks');
  const coordinator = join(dir, '.coordination.lock');
  const path = join(dir, threadId + '.lock');
  const native = await nativeLock().catch(() => { throw new Error(unsupported); });
  const flock = native.symbols.flock;
  let global: number | undefined;
  let own: number | undefined;
  let created = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      // 清理只针对自己创建的文件。不等协调锁，不删已有文件，争用时留下空文件供 Codex 重用。
      if (created && global !== undefined && own !== undefined && flock(global, LOCK_EX_NB) === 0 &&
          same(global, coordinator) && same(own, path)) unlinkSync(path);
    } catch { /* 释放文件描述符就会释放写锁 */ }
    finally {
      try { if (own !== undefined) closeSync(own); }
      finally {
        try { if (global !== undefined) closeSync(global); }
        finally { native.close(); }
      }
    }
  };

  const busy = new Error('其他进程正在使用此会话 (active writer)');
  try {
    const directory = lstatSync(dir);
    if (!directory.isDirectory() || !safe(directory)) throw new Error();
    global = openSync(coordinator, READ);
    if (!same(global, coordinator)) throw new Error();
    // 协调锁只在别的 app-server 打开 thread 的瞬间被占（原生主控与普通会话共用同一个 CODEX_HOME
    // 时更常见）：短暂退避重试。单条 thread 的写锁争用不重试，下面照旧立即报忙
    for (let attempt = 0; flock(global, LOCK_EX_NB) !== 0; attempt++) {
      if (attempt >= COORDINATION_RETRIES) throw new Error();
      await Bun.sleep(COORDINATION_RETRY_MS);
    }

    // 未验证的 CLI 版本必须有当前 app-server 已加载的另一条 thread 实际持有同样的锁。
    if (!KNOWN.test(identity.userAgent) && !witnesses.some((id) => {
      if (!UUID.test(id) || id === threadId) return false;
      const other = join(dir, id + '.lock');
      let fd: number | undefined;
      try {
        fd = openSync(other, READ);
        return same(fd, other) && flock(fd, LOCK_EX_NB) !== 0;
      } catch { return false; }
      finally { if (fd !== undefined) closeSync(fd); }
    })) throw new Error();

    try {
      own = openSync(path, READ | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      own = openSync(path, READ);
    }
    if (!same(own, path)) throw new Error();
    if (flock(own, LOCK_EX_NB) !== 0) throw busy;
    // 全局锁仅覆盖同步的文件操作。所有 RPC 期间只持有该 thread 写锁。
    if (flock(global, LOCK_UN) !== 0) throw new Error();
    return release;
  } catch (err) {
    release();
    throw err === busy ? busy : new Error(unsupported);
  }
}
