import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isWithin } from '../files/access.ts';

// Explicitly approved by machine setup. Never discover additional roots by
// following .git pointers. Identity values come from a trusted observation.
export interface Repository {
  mainRoot: string;
  worktreeId?: string;
  remote: string;
  author: string;
  signer: string;
  commit: string;
}

const limit = 8192;
export function line(path: string) {
  if (!lstatSync(path).isFile()) throw Error('Invalid Git metadata');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > limit) throw Error('Invalid Git metadata');
    const bytes = Buffer.alloc(st.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== st.size) throw Error('Unstable Git metadata');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(0, used)).replace(/\r?\n$/, '');
    if (!text || /[\0\r\n]/.test(text)) throw Error('Invalid Git metadata');
    return text;
  } finally {
    closeSync(fd);
  }
}

// Compare to the expected path directly. Normalizing arbitrary '..' segments
// would silently ignore intermediate symlinks.
function pointer(file: string, expected: string, prefix = '') {
  const value = line(file);
  if (value !== prefix + expected && value !== prefix + relative(dirname(file), expected))
    throw Error('Unexpected Git pointer');
  return value;
}

export function head(root: string, commit: string, resolveBranch = false) {
  const value = line(join(root, 'HEAD'));
  if (value === commit) return value;
  const prefix = 'ref: refs/heads/';
  const branch = value.slice(prefix.length);
  if (!value.startsWith(prefix) || branch.includes('..') || branch.includes('@{') ||
      /[\x00-\x20\x7f~^:?*\[\\]/.test(branch) || branch.endsWith('.') ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')))
    throw Error('Unsupported Git HEAD');
  if (resolveBranch) {
    const ref = join(root, 'refs', 'heads', branch);
    if (realpathSync.native(ref) !== ref || line(ref) !== commit) throw Error('Unexpected Git branch');
  }
  return value;
}

export function repositorySnapshot(
  repo: Repository, allowedRoot: string, target: string, identity: (path: string) => string[],
) {
  const { mainRoot, worktreeId, remote, author, signer, commit } = repo;
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
  if ([mainRoot, remote, author, signer].some(v => typeof v !== 'string' || !v.trim() || /[\0\r\n]/.test(v)) ||
      resolve(mainRoot) !== mainRoot || !isWithin(mainRoot, allowedRoot) || realpathSync.native(mainRoot) !== mainRoot) return;
  const common = join(mainRoot, '.git');
  if (realpathSync.native(common) !== common ||
      lstatSync(join(common, 'commondir'), { throwIfNoEntry: false })) return;
  const shared = [identity(mainRoot), identity(common), remote, author, signer, commit];
  if (worktreeId === undefined) {
    if (target !== mainRoot) return;
    return ['main', shared, head(common, commit)];
  }
  if (typeof worktreeId !== 'string' || !worktreeId.trim() || worktreeId.includes(sep) || /[\0\r\n]/.test(worktreeId) ||
      worktreeId === '.' || worktreeId === '..' || isWithin(target, common)) return;
  const admin = join(common, 'worktrees', worktreeId);
  if (realpathSync.native(admin) !== admin) return;
  const dotGit = join(target, '.git');
  return ['linked', shared, identity(admin), head(admin, commit),
    pointer(dotGit, admin, 'gitdir: '),
    pointer(join(admin, 'gitdir'), dotGit),
    pointer(join(admin, 'commondir'), common)];
}
