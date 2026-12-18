import { Database } from 'bun:sqlite';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';

const ENGINES = new Set(['codex', 'claude', 'gemini']);
// Engines mint the id. JSON escapes whatever they return.
const ID = /^[^\u0000-\u001f\u007f]{1,256}$/;
const MAX_BYTES = 64 * 1024 * 1024;

export interface InternalSessions {
  has(id: string): boolean;
  /** Durable before return. Throws when the index cannot be written. */
  add(engine: string, id: string): void;
}

/**
 * Engine threads that Trine itself drives for internal work. They live in the
 * user's ordinary CLI homes, so every ordinary session surface asks this index
 * before listing or opening a session.
 *
 * The removed Super Agent wrote its controller and worker threads here and
 * into per-epoch ledgers in the same directory. Both are still read so those
 * threads stay hidden after the upgrade; the location and file name are kept
 * for that reason. Long-task sessions are ordinary visible sessions and never
 * enter it. See docs/archive/SUPER_AGENT.md.
 */
export class InternalSessionsStore implements InternalSessions {
  readonly #ids = new Set<string>();
  readonly #path: string | undefined;
  /** The file ends inside a record, so the next append starts a new line. */
  #torn = false;

  private constructor(path: string | undefined) {
    this.#path = path;
  }

  /** Never throws. An unusable index still hides what could be read and refuses new writes. */
  static open(home: string, log: (line: string) => void = () => {}): InternalSessionsStore {
    let dir: string;
    try {
      dir = join(realpathSync(home), 'super-native');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error('Private directory required');
    } catch {
      log('[internal-sessions] 内部会话索引目录不可用，无法登记新的内部会话');
      return new InternalSessionsStore(undefined);
    }
    const path = join(dir, 'internal-sessions.jsonl');
    let store = new InternalSessionsStore(path);
    try {
      store.#load();
    } catch {
      log('[internal-sessions] 内部会话索引不可读，无法登记新的内部会话');
      // The ledgers below still hide every thread they recorded.
      store = new InternalSessionsStore(undefined);
    }
    // Every legacy controller ledger, including ones written by a release
    // without the index. Read-only; nothing here deletes or migrates them.
    let names: string[] = [];
    try { names = readdirSync(dir).filter(name => /^[0-9a-f]{64}\.sqlite$/.test(name)); } catch { /* listed below */ }
    let unsaved = false;
    for (const name of names) {
      let rows: { engine: string; id: string }[];
      try { rows = ledgerSessions(join(dir, name)); } catch {
        log('[internal-sessions] 无法从旧主控账本补齐内部会话索引，部分内部会话可能出现在列表中');
        continue;
      }
      for (const row of rows) {
        if (store.#ids.has(row.id)) continue;
        // Hiding a recorded thread never depends on being able to write.
        try {
          if (store.#path) { store.add(row.engine, row.id); continue; }
        } catch { unsaved = true; }
        store.#ids.add(row.id);
      }
    }
    if (unsaved) log('[internal-sessions] 内部会话索引无法写入，本次仅在内存中屏蔽账本里的内部会话');
    return store;
  }

  #load() {
    const path = this.#path!;
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let text: string;
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.mode & 0o077 || file.size > MAX_BYTES)
        throw Error('Private index required');
      text = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
    const lines = text.split('\n');
    // A crash can leave a partial final record. Its thread never received a prompt.
    this.#torn = lines.pop() !== '';
    for (const line of lines) {
      try {
        const { engine, id } = JSON.parse(line);
        if (ENGINES.has(engine) && typeof id === 'string' && ID.test(id)) this.#ids.add(id);
      } catch { /* A damaged line cannot hide or reveal any other session. */ }
    }
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  get size(): number {
    return this.#ids.size;
  }

  add(engine: string, id: string): void {
    if (!ENGINES.has(engine) || !ID.test(id)) throw Error('Invalid internal session');
    if (this.#ids.has(id)) return;
    if (!this.#path) throw Error('Internal session index unavailable');
    const fd = openSync(this.#path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.mode & 0o077)
        throw Error('Private index required');
      const record = Buffer.from((this.#torn ? '\n' : '') + JSON.stringify({ engine, id }) + '\n');
      // A short append leaves a torn tail, repaired by the next record.
      this.#torn = true;
      if (writeSync(fd, record) !== record.length) throw Error('Short index write');
      fsyncSync(fd);
      this.#torn = false;
    } finally { closeSync(fd); }
    this.#ids.add(id);
  }
}

function ledgerSessions(path: string): { engine: string; id: string }[] {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.()) return [];
  const db = new Database(path, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_sessions'").get()) return [];
    return db.query<{ engine: string; id: string }, []>('SELECT engine,id FROM native_sessions').all()
      .filter(row => ENGINES.has(row.engine) && typeof row.id === 'string' && ID.test(row.id));
  } finally { db.close(); }
}
