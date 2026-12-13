// Subprocess only. Interrupt the real writer without running its finally blocks.
import { mock } from 'bun:test';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { IsolationEvidence } from './admission.ts';
import type { GitExport } from './git-export.ts';
import type { Environment, IsolatedExecutor } from './store.ts';
import type { SuperCommand } from '@trine/core/protocol';

const { home, cut, request, env, conversationId }: {
  home: string; cut: string; request: GitExport & { git: { baseline: IsolationEvidence } }; env: Environment; conversationId: string;
} = await Bun.stdin.json();
const { mkdirSync, chmodSync } = fs;
let written = false;
mock.module('node:fs', () => ({
  ...fs,
  mkdirSync(path: string, options: Parameters<typeof mkdirSync>[1]) {
    const result = mkdirSync(path, options);
    if (cut === 'root' && /\/export-[a-f0-9-]+$/.test(path)) process.exit(73);
    return result;
  },
  chmodSync(path: string, mode: number) {
    chmodSync(path, mode);
    if (cut === 'base' && path.endsWith('/base/removed')) process.exit(73);
    if (path.endsWith('/candidate/src/item')) {
      if (cut === 'candidate') process.exit(73);
      written = true;
    }
  },
}));

const { SuperStore } = await import('./store.ts');
const checks = { delivery: () => request, review: async () => true, tests: async () => true };
const store = new SuperStore(home, () => {
  // The task.verifying event samples the clock after both SQLite writes.
  if (written && cut === 'before-commit' && store.task(id)?.status === 'verifying') process.exit(73);
  return 100;
}, new Map([[env.fingerprint, checks]]), undefined, undefined, undefined,
  { maxAttempts: 1, maxFiles: 2, maxBytes: 6 });
const command: SuperCommand = { commandId: randomUUID(), expiresAt: 200, action: {
  type: 'task.create', expectedRevision: 1, conversationId, projectId: env.projectId,
  environmentRevision: 1, goal: 'Synthetic',
} };
const created = store.apply('synthetic-device', command, () => env);
if (!created.ok) throw Error('Missing synthetic task');
const id: string = created.id;
const worker: IsolatedExecutor = { inspect: () => env, run: async () => 'candidate' };
if (!store.admissions.admit(worker, () => request.git.baseline)) throw Error('Missing admission');
await store.execute(id, new Map([[env.fingerprint, worker]]), () => env);
if (cut === 'after-commit' && store.task(id)?.status === 'verifying') process.exit(73);
throw Error('Missed interruption');
