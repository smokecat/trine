import { join } from 'node:path';
import { walkTree, type Delivery } from './delivery.ts';

export interface ExportQuota {
  maxAttempts: number;
  maxFiles: number;
  maxBytes: number;
}

export const attemptPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const entryLimit = 8192;

export function pinQuota(input: ExportQuota) {
  const { maxAttempts, maxFiles, maxBytes } = input;
  if (![maxAttempts, maxFiles, maxBytes].every(n => Number.isSafeInteger(n) && n >= 0))
    throw Error('Invalid export quota');
  return Object.freeze({ maxAttempts, maxFiles, maxBytes });
}

// The caller holds the store's write lock. A candidate match is only a
// reference, never proof of origin, completeness or permission to delete.
export function inventory(home: string, referenced: (attempt: string) => boolean) {
  const result = { attempts: 0, matched: 0, unmatched: 0, entries: 0, files: 0, bytes: 0 };
  let skipped = 0;
  walkTree(join(home, 'super-agent'), 14, entryLimit + 1, part => {
    if (part.startsWith('export-')) return false;
    // Bound unrelated names too, including SQLite and its sidecars.
    if (++skipped > 128) throw Error('Too many state entries');
    return true;
  }, (name, depth, stat) => {
    if (depth <= 1 && (!stat.isDirectory() || (stat.mode & 0o077n) || Number(stat.uid) !== process.getuid?.()))
      throw Error('Invalid private directory');
    if (!depth) return;
    result.entries++;
    if (depth === 1) {
      const attempt = name.slice('export-'.length);
      if (!attemptPattern.test(attempt)) throw Error('Invalid attempt');
      result.attempts++;
      if (referenced(attempt)) result.matched++;
      else result.unmatched++;
    } else if (stat.isFile()) {
      result.files++;
      result.bytes += Number(stat.size);
      if (!Number.isSafeInteger(result.bytes)) throw Error('Invalid export size');
    }
  });
  return result;
}

export type ExportInventory = ReturnType<typeof inventory>;

export function admitExport(quota: ExportQuota, used: ExportInventory,
  trees: Pick<Delivery, 'before' | 'after'>, blobs: ReadonlyMap<string, Buffer>) {
  let bytes = used.bytes;
  let files = used.files;
  let entries = used.entries + 3; // Attempt directory and both tree roots.
  for (const tree of [trees.before, trees.after]) {
    const directories = new Set<string>();
    for (const file of tree) {
      files++;
      bytes += blobs.get(file.sha256)!.length;
      for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i + 1))
        directories.add(file.path.slice(0, i));
    }
    entries += directories.size + tree.length;
  }
  if (entries > entryLimit || used.attempts >= quota.maxAttempts || files > quota.maxFiles || bytes > quota.maxBytes)
    throw Error('Export quota exceeded');
}
