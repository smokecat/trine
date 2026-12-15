import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { head } from './repository.ts';

const sourcePath = z.string().max(160).regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:py|js|jsx|ts|tsx|go|rs|java|c|h|cpp|rb|swift)$/);
const manifest = z.strictObject({
  label: z.string().trim().min(1).max(64),
  root: z.string().min(1),
  base: z.string().regex(/^[a-f0-9]{40}$/),
  implementation: z.array(sourcePath).min(1).max(8),
  tests: z.array(sourcePath).min(1).max(8),
  // Operator-owned, never supplied by either the client or a model.
  verify: z.string().min(1).max(32768),
});
export const projectSchema = manifest.extend({ environment: z.string().regex(/^[a-f0-9]{64}$/) });
export type Project = z.infer<typeof projectSchema>;
export type Sources = Record<string, string>;
export const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('Project verification failed');
}

function git(cwd: string, args: string[], input?: string, conflict = false) {
  const proc = spawnSync('/usr/bin/git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], {
    cwd, input, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' },
    timeout: 5000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL',
  });
  if (conflict && proc.status !== null && proc.status > 0 && proc.status < 128) throw new MergeConflict();
  requireValid(!proc.error && proc.status === 0);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(proc.stdout);
}

function regular(file: string, max: number) {
  const st = lstatSync(file);
  requireValid(st.isFile() && st.nlink === 1 && st.size <= max && realpathSync.native(file) === file);
  return readFileSync(file);
}

function observe(spec: z.infer<typeof manifest>) {
  const { root, base } = spec;
  const meta = join(root, '.git');
  requireValid(realpathSync.native(root) === root && realpathSync.native(meta) === meta);
  const objects = join(meta, 'objects');
  requireValid(realpathSync.native(objects) === objects && !/[\r\n:]/.test(root));
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates'])
    requireValid(!lstatSync(join(meta, name), { throwIfNoEntry: false }));
  const config = digest(regular(join(meta, 'config'), 65536));
  const branch = head(meta, base, true);
  const files: Sources = {};
  let total = 0;
  for (const name of new Set([...spec.implementation, ...spec.tests])) {
    const data = regular(join(root, name), 16384);
    total += data.length;
    requireValid(total <= 24576 && !data.includes(0));
    // The working copy must match the registered ordinary blob byte for byte.
    const oid = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
    requireValid(git(root, ['ls-tree', '-z', base, '--', name]) === '100644 blob ' + oid + '\t' + name + '\0');
    files[name] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  }
  const st = lstatSync(meta);
  return { files, environment: digest(JSON.stringify([st.dev, st.ino, branch, base, config, files])) };
}

export function pinProject(value: unknown): Project {
  const spec = manifest.parse(value);
  return { ...spec, environment: observe(spec).environment };
}

export function baseline(project: Project) {
  const result = observe(project);
  requireValid(result.environment === project.environment);
  return result.files;
}

export class MergeConflict extends Error {}

function write(tree: string, path: string, text: string) {
  const file = join(tree, path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
}

// The private Git repository borrows objects, never the original config,
// checkout, index, refs or hooks. Only registered blobs are materialized.
export function projectTrees(directory: string, project: Project, original: Sources) {
  mkdirSync(directory, { mode: 0o700 });
  const bare = join(directory, 'objects.git');
  git(directory, ['init', '--bare', '--template=', bare]);
  write(bare, 'objects/info/alternates', join(project.root, '.git/objects') + '\n');
  function create(name: string) {
    const tree = join(directory, name);
    git(bare, ['worktree', 'add', '--detach', '--no-checkout', tree, project.base]);
    git(tree, ['read-tree', project.base]);
    return tree;
  }
  const trees = { implementation: create('implementation'), tests: create('tests'), candidate: create('candidate') };
  function stage(tree: string, files: Sources) {
    for (const [path, text] of Object.entries(files)) {
      requireValid(Object.hasOwn(original, path) && !text.includes('\0') && Buffer.from(text).toString() === text);
      write(tree, path, text);
      if (text === original[path]) continue;
      const oid = git(tree, ['hash-object', '--no-filters', '-w', '--stdin'], text).trim();
      git(tree, ['update-index', '--cacheinfo', '100644', oid, path]);
    }
  }
  return {
    stage(role: 'implementation' | 'tests', changes: Sources) {
      requireValid(Object.keys(changes).every(path => project[role].includes(path)));
      stage(trees[role], { ...original, ...changes });
    },
    merge(a: Sources, b: Sources) {
      const files = { ...original, ...a, ...b };
      for (const path of Object.keys(a)) {
        if (!Object.hasOwn(b, path) || a[path] === b[path]) continue;
        const base = join(directory, 'base', path);
        write(join(directory, 'base'), path, original[path]!);
        files[path] = git(directory, ['merge-file', '-p', join(trees.implementation, path), base, join(trees.tests, path)], undefined, true);
      }
      stage(trees.candidate, files);
      git(trees.candidate, ['diff', '--cached', '--check']);
      const patch = git(trees.candidate, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--full-index']);
      requireValid(patch.trim() && Buffer.byteLength(patch) <= 65536);
      write(directory, 'candidate.patch', patch);
      return { files, patch };
    },
  };
}
