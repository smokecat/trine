import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The caller holds the agent instance lock. An absent independent marker and
// an absent directory together are indistinguishable from a first start.
export function openStorage(home: string, name: 'super-agent' | 'super-notes' = 'super-agent') {
  const dir = join(home, name);
  const marker = join(home, name + '.epoch');
  const path = join(dir, 'state.sqlite');
  const pin = lstatSync(marker, { throwIfNoEntry: false });
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  const fresh = !folder && !pin;
  if (fresh) {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  } else {
    if (!folder?.isDirectory() || (folder.mode & 0o077) !== 0) throw Error('Invalid Super Agent directory');
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size < 100) throw Error('Missing Super Agent state');
  }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const side = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (side && (!side.isFile() || side.nlink !== 1)) throw Error('Invalid Super Agent sidecar');
  }
  if (pin && (!pin.isFile() || pin.nlink !== 1 || pin.size !== 36)) throw Error('Invalid Super Agent marker');
  const expected = pin ? readFileSync(marker, 'utf8') : undefined;
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  return {
    db, fresh,
    validate(version: number) {
      const settings = db.query<{ epoch: string }, []>(
        "SELECT epoch FROM settings WHERE id=1 AND enabled IN (0,1) AND typeof(revision)='integer' AND revision>=0",
      ).get();
      const epoch = settings?.epoch;
      if (!epoch || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(epoch) ||
          (version >= 14 && !expected) || (expected && expected !== epoch)) throw Error('Super Agent epoch mismatch');
      if (db.query('PRAGMA quick_check(1)').values()[0]?.[0] !== 'ok' ||
          db.query('PRAGMA foreign_key_check').get()) throw Error('Inconsistent Super Agent state');
      // Publish before SQLite commit. Interrupted initialization fails closed.
      // v1–13 can retry an interrupted migration with their original epoch.
      if (!pin) writeFileSync(marker, epoch, { flag: 'wx', mode: 0o600, flush: true });
    },
  };
}
