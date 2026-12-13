import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { isWithin } from '../files/access.ts';
import type { Step } from './development.ts';

// Trusted machine observations only. Use stable non-secret account identifiers
// and canonical configuration/policy material. Never read a worker's claims.
export interface Observation {
  projectId: string;
  role: Step;
  allowedRoot: string;
  directory: string;
  account: string;
  engine: string;
  version: string;
  configuration: string;
  policy: string;
  repository?: RepositoryObservation;
}

export interface RepositoryObservation {
  main: string;
  worktree: string;
  remote: string;
  author: string;
  signingKey: string;
  revision: string;
}

function directoryIdentity(path: string) {
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw Error('Invalid directory');
  // Directory contents may change while workers run. Avoid mtime and ctime.
  return [path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
}

// Only read a single, bounded line from a regular metadata file. Do not
// invoke Git (hooks, helpers, configuration) from an admission transaction.
function metadata(path: string) {
  if (!lstatSync(path).isFile()) throw Error('Invalid repository metadata');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096) throw Error('Invalid repository metadata');
    const buf = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buf, 0, buf.length, 0) !== stat.size) throw Error('Incomplete repository metadata');
    const line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(buf.subarray(0, stat.size)).replace(/\r?\n$/, '');
    if (!line || line.trim() !== line || /[\0\r\n]/.test(line)) throw Error('Invalid repository metadata');
    return line;
  } finally {
    closeSync(fd);
  }
}

function pointsTo(base: string, value: string, target: string) {
  const path = isAbsolute(value) ? value : base + '/' + value;
  return resolve(path) === target && realpathSync.native(path) === target;
}

function repositoryIdentity(repo: RepositoryObservation, root: string, target: string) {
  const { main, worktree, remote, author, signingKey, revision } = repo;
  const identity = [remote, author, signingKey, revision];
  if (identity.some(v => typeof v !== 'string' || !v.trim() || /[\0\r\n]/.test(v))) return;
  const common = join(main, '.git');
  const paths = [main, common, worktree];
  if (!paths.every(p => isWithin(p, root) && realpathSync.native(p) === p) ||
      !isWithin(target, worktree) || isWithin(target, common)) return;
  // A nested checkout takes precedence over the expected repository.
  for (let dir = target, depth = 0; dir !== worktree; dir = dirname(dir)) {
    if (++depth > 64 || lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return;
  }
  let admin = common;
  if (main !== worktree) {
    const dot = join(worktree, '.git');
    const pointer = metadata(dot);
    if (!pointer.startsWith('gitdir: ')) return;
    admin = resolve(worktree, pointer.slice(8));
    if (dirname(admin) !== join(common, 'worktrees') || realpathSync.native(admin) !== admin ||
        !pointsTo(worktree, pointer.slice(8), admin) ||
        !pointsTo(admin, metadata(join(admin, 'commondir')), common) ||
        !pointsTo(admin, metadata(join(admin, 'gitdir')), dot)) return;
    paths.push(admin);
  } else if (lstatSync(join(common, 'commondir'), { throwIfNoEntry: false })) return;
  return [identity, paths.map(directoryIdentity), metadata(join(admin, 'HEAD'))];
}

// Revision is fenced independently by the catalog and each grant. Never
// refresh the pinned catalog from a live observation when checking a grant.
export function fingerprint(observation: Observation): string | undefined {
  try {
    const { projectId, role, allowedRoot, directory, account, engine, version, configuration, policy } = observation;
    const fields = [projectId, role, allowedRoot, directory, account, engine, version, configuration, policy];
    if (fields.some(value => typeof value !== 'string' || !value.trim() || value.includes('\0')) ||
        !['integration', 'implementation', 'samples'].includes(role)) return;
    // Require a canonical approved anchor. Reject ambiguous paths before
    // resolving links, then check containment again on the actual target.
    if (!isAbsolute(allowedRoot) || allowedRoot === parse(allowedRoot).root ||
        resolve(directory) !== directory || !isWithin(directory, allowedRoot) ||
        realpathSync.native(allowedRoot) !== allowedRoot) return;
    const target = realpathSync.native(directory);
    if (!isWithin(target, allowedRoot)) return;
    const snapshot = ['trine.environment.v1', fields, directoryIdentity(allowedRoot), directoryIdentity(target)];
    if (observation.repository !== undefined) {
      const repository = repositoryIdentity(observation.repository, allowedRoot, target);
      if (!repository) return;
      return createHash('sha256').update(JSON.stringify(['trine.repository.v1', snapshot, repository])).digest('hex');
    }
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  } catch {
    // Do not expose filesystem errors to the caller.
    return;
  }
}
