import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { Delivery } from './delivery.ts';
import { fingerprint, type Observation } from './environment.ts';
import { verifyCommits } from './git-proof.ts';
import { head } from './repository.ts';

export interface GitSource {
  baseline: Observation;
  directory: string;
  worktreeId: string;
}

type Files = Delivery['before'];
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid Git delivery');
}

// Only canonical loose objects and ordinary v2 indexes. No Git invocation,
// config, alternate object stores, replacement refs or checkout filters.
function read(path: string, limit: number) {
  check(realpathSync.native(path) === path && lstatSync(path).isFile());
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const data = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (!n) break;
      used += n;
    }
    check(used === stat.size);
    return data.subarray(0, used);
  } finally { closeSync(fd); }
}

function object(common: string, id: string, type: string, limit: number) {
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id));
  const compressed = read(join(common, 'objects', id.slice(0, 2), id.slice(2)), limit + 4096);
  const raw = inflateSync(compressed, { maxOutputLength: limit + 64 });
  const body = raw.subarray(raw.indexOf(0) + 1);
  check(body.length <= limit &&
    raw.subarray(0, raw.length - body.length).equals(Buffer.from(type + ' ' + body.length + '\0')));
  return body;
}

function mode(bits: number) {
  return bits & 0o100 ? 0o100755 : 0o100644;
}

function verifyIndex(admin: string, files: Files, width: number) {
  const index = read(join(admin, 'index'), 512 * 1024);
  const hash = () => createHash(width === 20 ? 'sha1' : 'sha256');
  const data = index.subarray(0, -width);
  check(hash().update(data).digest().equals(index.subarray(-width)) && data.toString('latin1', 0, 4) === 'DIRC' &&
    data.readUInt32BE(4) === 2 && data.readUInt32BE(8) === files.length);
  let pos = 12;
  for (const file of [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))) {
    const name = Buffer.from(file.path);
    const bytes = Buffer.from(file.base64, 'base64');
    const oid = hash().update('blob ' + bytes.length + '\0').update(bytes).digest();
    const flags = pos + 40 + width;
    const end = flags + 2 + name.length;
    const next = end + 8 - (end - pos) % 8;
    check(data.readUInt32BE(pos + 24) === mode(file.mode) &&
      data.subarray(pos + 40, flags).equals(oid) &&
      data.readUInt16BE(flags) === Math.min(name.length, 4095) &&
      data.subarray(flags + 2, end).equals(name) && next <= data.length &&
      data.subarray(end, next).every(byte => byte === 0));
    pos = next;
  }
  // Allow only the optional cache-tree extension.
  check(pos === data.length || (data.toString('latin1', pos, pos + 4) === 'TREE' &&
    pos + 8 + data.readUInt32BE(pos + 4) === data.length));
}

type GitCandidate = Pick<Delivery, 'baseCommit' | 'candidateCommit' | 'reviewVersion' | 'testsVersion'>;

export function verifyGit(source: GitSource, expected: string, delivery: Delivery | GitCandidate,
  exports: string[], capture: (path: string) => Files, blobs?: Map<string, Buffer>) {
  const { baseline, directory, worktreeId } = source;
  const repo = baseline.repository;
  check(repo && baseline.role === 'integration' && repo.worktreeId === undefined &&
    repo.commit === delivery.baseCommit && fingerprint(baseline) === expected);
  check(worktreeId && realpathSync.native(directory) === directory);
  const candidate = { ...baseline, directory, repository: { ...repo, worktreeId, commit: delivery.candidateCommit } };
  const binding = fingerprint(candidate);
  check(binding);
  const common = join(repo.mainRoot, '.git');
  const admin = join(common, 'worktrees', worktreeId);
  head(common, repo.commit, true);
  check(head(admin, delivery.candidateCommit) === delivery.candidateCommit);
  function verify(path: string, metadata: string, id: string, files?: Files) {
    for (const other of exports) check(path !== other && !other.startsWith(path + '/') && !path.startsWith(other + '/'));
    const live = capture(path);
    files ??= live.map(file => ({ ...file, mode: file.mode & 0o100 ? 0o755 : 0o644 }));
    check(live.length === files.length && live.every((f, i) => f.path === files[i]!.path &&
      f.sha256 === files[i]!.sha256 && mode(f.mode) === mode(files[i]!.mode)));
    verifyIndex(metadata, files, id.length / 2);
    return { files, commit: object(common, id, 'commit', 65536) };
  }
  const base = verify(repo.mainRoot, common, delivery.baseCommit, 'before' in delivery ? delivery.before : undefined);
  const result = verify(directory, admin, delivery.candidateCommit, 'after' in delivery ? delivery.after : undefined);
  const candidateFiles = { ...delivery, before: base.files, after: result.files };
  verifyCommits(candidateFiles, { base: base.commit, candidate: result.commit }, (type, id, bytes) => {
    const body = object(common, id, type, bytes.length);
    check(body.equals(bytes));
    if (blobs && type === 'blob') blobs.set(createHash('sha256').update(body).digest('hex'), body);
  });
  return { binding, before: base.files, after: result.files };
}
