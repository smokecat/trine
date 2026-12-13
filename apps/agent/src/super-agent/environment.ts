import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, parse, resolve } from 'node:path';
import { isWithin } from '../files/access.ts';
import { repositorySnapshot, type Repository } from './repository.ts';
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
  repository?: Repository;
}

function directoryIdentity(path: string) {
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw Error('Invalid directory');
  // Directory contents may change while workers run. Avoid mtime and ctime.
  return [path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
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
    const snapshot: unknown[] = ['trine.environment.v1', fields, directoryIdentity(allowedRoot), directoryIdentity(target)];
    if (observation.repository !== undefined) {
      const repo = repositorySnapshot(observation.repository, allowedRoot, target, directoryIdentity);
      if (!repo) return;
      snapshot.push(repo);
    }
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  } catch {
    // Do not expose filesystem errors to the caller.
    return;
  }
}
