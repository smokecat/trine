import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkoutFiles, snapshot, type Delivery, type DeliverySource } from './delivery.ts';
import { admitExport, attemptPattern, type ExportQuota, type ExportInventory } from './export-inventory.ts';
import { verifyGit, type GitSource } from './git-delivery.ts';

export interface GitExport extends Pick<DeliverySource, 'baseCommit' | 'candidateCommit' | 'reviewVersion' | 'testsVersion'> {
  generate: true;
  git: GitSource;
}

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() ||
      realpathSync.native(path) !== path) throw Error('Invalid private export directory');
}

function writeTree(root: string, files: Delivery['before'], blobs: Map<string, Buffer>) {
  mkdirSync(root, { mode: 0o700 });
  for (const file of files) {
    // Names come only from the bounded checkout walk, then the entire tree
    // is matched to the pinned commit. Write the verified loose blob bytes.
    const path = join(root, file.path);
    const bytes = blobs.get(file.sha256);
    if (!bytes || !path.startsWith(root + '/')) throw Error('Invalid export entry');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    chmodSync(path, file.mode);
  }
}

// Only the initial candidate transaction supplies a rollback registrar.
// Readers never recreate missing evidence or adopt an existing attempt.
export function exportSnapshot(source: GitExport, expected: string, home: string, attempt: string,
  onCreate?: (cleanup: () => void) => void, capacity?: { quota: ExportQuota; scan: () => ExportInventory }) {
  if (process.platform !== 'linux' || source.generate !== true || !source.git ||
      'base' in source || 'candidate' in source || 'commits' in source ||
      !attemptPattern.test(attempt)) throw Error('Invalid export request');
  const parent = join(home, 'super-agent');
  privateDirectory(parent);
  const root = join(parent, 'export-' + attempt);
  const base = join(root, 'base');
  const candidate = join(root, 'candidate');
  const { git, baseCommit, candidateCommit, reviewVersion, testsVersion } = source;
  const metadata = { baseCommit, candidateCommit, reviewVersion, testsVersion };
  if (onCreate) {
    const blobs = new Map<string, Buffer>();
    const trees = verifyGit(git, expected, metadata, [root], checkoutFiles, blobs);
    if (capacity) admitExport(capacity.quota, capacity.scan(), trees, blobs);
    mkdirSync(root, { mode: 0o700 });
    onCreate(() => rmSync(root, { recursive: true, force: true }));
    writeTree(base, trees.before, blobs);
    writeTree(candidate, trees.after, blobs);
  }
  privateDirectory(root);
  const result = snapshot({ ...metadata, git, base, candidate }, expected);
  result.identities.push('generated-v1');
  return result;
}
