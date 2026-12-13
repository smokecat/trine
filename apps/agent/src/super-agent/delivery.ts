import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Supplied by trusted machine setup for one attempt. Both trees are private
// exports, without Git metadata. A worker cannot nominate a path or method.
export interface DeliverySource {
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
function capture(root: string) {
  requireValid(process.platform === 'linux' && resolve(root) === root && root !== '/' &&
    realpathSync.native(root) === root);
  const files: FileImage[] = [];
  let entries = 0;
  let remaining = 1024 * 1024;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  function visit(path: string, name: string, depth: number) {
    requireValid(depth <= 12 && ++entries <= 256);
    const prior = lstatSync(path, { bigint: true });
    const directory = prior.isDirectory();
    requireValid(depth === 0 ? directory : directory || (prior.isFile() && prior.nlink === 1n));
    const fd = openSync(path, flags | (directory ? constants.O_DIRECTORY : 0));
    try {
      const stat = fstatSync(fd, { bigint: true });
      requireValid(stat.dev === prior.dev && stat.ino === prior.ino && stat.ctimeNs === prior.ctimeNs);
      if (directory) {
        const pinned = '/proc/self/fd/' + fd;
        const dir = opendirSync(pinned);
        try {
          for (let entry; (entry = dir.readSync());) {
            const part = entry.name;
            requireValid(!/[\x00-\x1f\x7f\\\ufffd]/.test(part) && part.toLowerCase() !== '.git');
            visit(join(pinned, part), name ? name + '/' + part : part, depth + 1);
          }
        } finally { dir.closeSync(); }
      } else {
        const size = Number(stat.size);
        requireValid(stat.isFile() && stat.nlink === 1n && size <= remaining);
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
      }
      const end = fstatSync(fd, { bigint: true });
      requireValid(end.ctimeNs === stat.ctimeNs && end.mtimeNs === stat.mtimeNs);
    } finally { closeSync(fd); }
  }
  visit(root, '', 0);
  return Object.freeze(files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function snapshot(source: DeliverySource): Delivery {
  const { base, candidate, baseCommit, candidateCommit, reviewVersion, testsVersion } = source;
  requireValid([baseCommit, candidateCommit].every(s => typeof s === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s)) &&
    [reviewVersion, testsVersion].every(s => typeof s === 'string' && !!s.trim() && s.length <= 128));
  requireValid(base !== candidate && !base.startsWith(candidate + '/') && !candidate.startsWith(base + '/'));
  const before = capture(base);
  const after = capture(candidate);
  requireValid(before.length + after.length > 0);
  return Object.freeze({ baseCommit, candidateCommit, reviewVersion, testsVersion, before, after });
}
