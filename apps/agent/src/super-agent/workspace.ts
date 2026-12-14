import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, parse } from 'node:path';
import { isWithin } from '../files/access.ts';
import { fingerprint, type Observation } from './environment.ts';
import type { Fixture } from './linux-turn.ts';
import { line, head } from './repository.ts';
import type { Route } from './engine-team.ts';

type Workspace = Pick<Observation, 'allowedRoot' | 'directory' | 'projectId' | 'role' | 'engine' | 'version' | 'policy'> & {
  revision: number; mainRoot: string; profile: string; local: Fixture;
};

function check(value: unknown): asserts value {
  if (!value) throw Error('Unverified workspace');
}

export function identifyWorkspace<T extends Workspace>(entries: readonly T[], cwd: string) {
  const matches = entries.filter(entry => isWithin(cwd, entry.directory));
  if (matches.length !== 1) return;
  try {
    const match = matches[0]!;
    if (realpathSync.native(cwd) === cwd && fingerprint(inspectWorkspace(match))) return match;
  } catch { /* No fallback on drift. */ }
}

function file(path: string) {
  check(realpathSync.native(path) === path);
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size <= 16 * 1024 * 1024);
  return readFileSync(path);
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Only repository-local, self-contained configuration. Never ask Git to
// discover repositories, run helpers or follow includes from a checkout.
export function inspectWorkspace(spec: Workspace): Observation {
  const { allowedRoot, directory, mainRoot, profile, local, projectId, role, engine, version, policy } = spec;
  check(allowedRoot !== parse(allowedRoot).root && realpathSync.native(allowedRoot) === allowedRoot);
  for (const path of [directory, mainRoot]) check(isWithin(path, allowedRoot) && realpathSync.native(path) === path);
  const common = join(mainRoot, '.git');
  check(realpathSync.native(common) === common);
  let admin = common;
  let worktreeId;
  if (directory !== mainRoot) {
    const prefix = 'gitdir: ' + join(common, 'worktrees') + '/';
    const pointer = line(join(directory, '.git'));
    worktreeId = pointer.slice(prefix.length);
    check(pointer.startsWith(prefix) && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(worktreeId));
    admin = join(common, 'worktrees', worktreeId);
    check(realpathSync.native(admin) === admin);
  }
  const value = line(join(admin, 'HEAD'));
  let commit = value;
  if (value.startsWith('ref: ')) {
    head(admin, '');
    const ref = join(common, value.slice(5));
    check(realpathSync.native(ref) === ref);
    commit = line(ref);
  }
  check(!lstatSync(join(admin, 'config.worktree'), { throwIfNoEntry: false }));
  const bytes = file(join(common, 'config'));
  check(bytes.length <= 65536);
  const result = Bun.spawnSync(['/usr/bin/git', 'config', '--no-includes', '--file', '-', '--null', '--list'],
    { cwd: '/', stdin: bytes, env: { GIT_CONFIG_NOSYSTEM: '1', HOME: '/dev/null' }, timeout: 1000 });
  check(result.exitCode === 0);
  const entries = result.stdout.toString().split('\0');
  check(!entries.some(row => /^(include(if)?\.|url\.|extensions\.worktreeconfig|remote\.origin\.pushurl)/i.test(row)));
  function one(key: string) {
    const rows = entries.filter(row => row.startsWith(key + '\n'));
    check(rows.length === 1);
    return rows[0]!.slice(key.length + 1);
  }
  check(local.mounts.some(([, target]) => target === local.command[0]));
  const configuration = JSON.stringify([spec.revision, digest(bytes), local.command,
    local.mounts.map(([src, dst]) => [src, dst, digest(file(src))])]);
  const observation = { projectId, role, allowedRoot, directory, engine, version, policy,
    account: digest(file(profile)), configuration, repository: { mainRoot, worktreeId, commit,
      remote: one('remote.origin.url'), author: JSON.stringify([one('user.name'), one('user.email')]),
      signer: one('user.signingkey') } };
  check(fingerprint(observation));
  return observation;
}

// Pin issued independently after the host qualifies the exact local adapter.
// Never enroll an unknown digest during startup or on a failed observation.
export function trustedRoute(input: Workspace, { digest, expiresAt, isolation }: {
  digest: string; expiresAt: number; isolation: 'private-tool-free-no-descendants';
}): Route {
  const spec = structuredClone(input);
  check(isolation === 'private-tool-free-no-descendants');
  return { execution: { local: spec.local }, observe() {
    const observation = inspectWorkspace(spec);
    check(fingerprint(observation) === digest);
    return { ...observation, revision: spec.revision, expiresAt, identity: true, privateProcess: true,
      privateHistory: true, toolsDisabled: true, descendantsDisabled: true };
  } };
}
