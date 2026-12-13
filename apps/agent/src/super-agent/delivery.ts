import { verifyGit, type GitSource } from './git-delivery.ts';
import { verifyCommits, type CommitPair } from './git-proof.ts';
import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Supplied by trusted machine setup for one attempt. Both trees are private
// exports, without Git metadata. A worker cannot nominate a path or method.
export interface DeliverySource {
  git?: GitSource;
  commits?: CommitPair;
  base: string;
  candidate: string;
  baseCommit: string;
  candidateCommit: string;
  reviewVersion: string;
  testsVersion: string;
}

interface FileImage {
  readonly path: string;
  readonly mode: number;
  readonly sha256: string;
  readonly base64: string;
}

export interface Delivery {
  readonly baseCommit: string;
  readonly candidateCommit: string;
  readonly reviewVersion: string;
  readonly testsVersion: string;
  readonly before: readonly FileImage[];
  readonly after: readonly FileImage[];
}

function requireValid(ok: boolean) {
  if (!ok) throw Error('Invalid delivery');
}

// Bound synchronous work in the store. Walk relative to pinned directory
// descriptors and never open a symlink, device, FIFO or multiply linked file.
export function walkTree(root: string, depthLimit: number, entryLimit: number,
  skipRoot: (part: string) => boolean,
  inspect: (name: string, depth: number, stat: BigIntStats, fd: number) => void) {
  requireValid(process.platform === 'linux' && resolve(root) === root && root !== '/' &&
    realpathSync.native(root) === root);
  let entries = 0;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  function visit(path: string, name: string, depth: number) {
    requireValid(depth <= depthLimit && ++entries <= entryLimit);
    const prior = lstatSync(path, { bigint: true });
    const directory = prior.isDirectory();
    requireValid(depth === 0 ? directory : directory || (prior.isFile() && prior.nlink === 1n));
    const fd = openSync(path, flags | (directory ? constants.O_DIRECTORY : 0));
    try {
      const stat = fstatSync(fd, { bigint: true });
      requireValid(stat.dev === prior.dev && stat.ino === prior.ino && stat.ctimeNs === prior.ctimeNs);
      requireValid(stat.ino !== 0n && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n));
      inspect(name, depth, stat, fd);
      if (directory) {
        const pinned = '/proc/self/fd/' + fd;
        const dir = opendirSync(pinned);
        try {
          for (let entry; (entry = dir.readSync());) {
            const part = entry.name;
            if (depth === 0 && skipRoot(part)) continue;
            requireValid(!/[\x00-\x1f\x7f\\\ufffd]/.test(part) && part.toLowerCase() !== '.git');
            visit(join(pinned, part), name ? name + '/' + part : part, depth + 1);
          }
        } finally { dir.closeSync(); }
      }
      const end = fstatSync(fd, { bigint: true });
      const current = lstatSync(path, { bigint: true });
      requireValid(end.ctimeNs === stat.ctimeNs && end.mtimeNs === stat.mtimeNs &&
        current.dev === stat.dev && current.ino === stat.ino && current.ctimeNs === stat.ctimeNs);
    } finally { closeSync(fd); }
  }
  visit(root, '', 0);
}

function capture(root: string, checkout = false) {
  const files: FileImage[] = [];
  // Keep local filesystem identities out of both callbacks. Include directories
  // so replacing an empty subtree cannot preserve an outstanding approval.
  const identities: string[] = [];
  let remaining = 1024 * 1024;
  walkTree(root, 12, 256, part => checkout && part === '.git', (name, _, stat, fd) => {
    identities.push(JSON.stringify([name, stat.dev.toString(), stat.ino.toString(),
      stat.birthtimeNs.toString(), stat.ctimeNs.toString(), stat.mtimeNs.toString()]));
    if (stat.isDirectory()) return;
    const size = Number(stat.size);
    requireValid(size <= remaining);
    remaining -= size;
    const bytes = Buffer.alloc(size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    requireValid(used === size);
    const data = bytes.subarray(0, used);
    files.push(Object.freeze({ path: name, mode: Number(stat.mode & 0o7777n),
      sha256: createHash('sha256').update(data).digest('hex'), base64: data.toString('base64') }));
  });
  const identity = createHash('sha256').update(JSON.stringify([root, identities.sort()])).digest('hex');
  return { identity, files: Object.freeze(files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

export function checkoutFiles(path: string) {
  return capture(path, true).files;
}

export function snapshot(source: DeliverySource, expected?: string) {
  const { base, candidate, baseCommit, candidateCommit, reviewVersion, testsVersion } = source;
  requireValid([baseCommit, candidateCommit].every(s => typeof s === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s)) &&
    [reviewVersion, testsVersion].every(s => typeof s === 'string' && !!s.trim() && s.length <= 128));
  requireValid(base !== candidate && !base.startsWith(candidate + '/') && !candidate.startsWith(base + '/'));
  const before = capture(base);
  const after = capture(candidate);
  requireValid(before.files.length + after.files.length > 0);
  const delivery: Delivery = Object.freeze({
    baseCommit, candidateCommit, reviewVersion, testsVersion, before: before.files, after: after.files,
  });
  const identities = [before.identity, after.identity];
  if (source.git !== undefined) {
    if (!expected || source.commits !== undefined) throw Error('Invalid Git source');
    const { binding } = verifyGit(source.git, expected, delivery, [base, candidate], checkoutFiles);
    identities.push('git-v1', binding);
  } else if (source.commits !== undefined) {
    verifyCommits(delivery, source.commits);
    identities.push('git-commit-pair-v1');
  }
  return { delivery, identities };
}
