import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Admissions } from './admission.ts';
import { fingerprint } from './environment.ts';
import { inspectWorkspace, trustedRoute, identifyWorkspace } from './workspace.ts';

test('registered main and linked checkout, ambiguous roots and permanent revocation', () => {
  const allowedRoot = mkdtempSync(join(tmpdir(), 'scope-'));
  try {
    const mainRoot = join(allowedRoot, 'main');
    const directory = join(allowedRoot, 'linked');
    mkdirSync(mainRoot);
    function git(...args: string[]) {
      const run = Bun.spawnSync(['git', ...args], { cwd: mainRoot, env: { PATH: '/usr/bin', HOME: allowedRoot, GIT_CONFIG_NOSYSTEM: '1' } });
      expect(run.exitCode).toBe(0);
    }
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.signingkey', 'test-key');
    git('remote', 'add', 'origin', 'git@example.invalid:test/example.git');
    git('commit', '--allow-empty', '-m', 'base');
    git('worktree', 'add', '-b', 'other', directory);
    const profile = join(allowedRoot, 'profile');
    writeFileSync(profile, 'fixture');
    const spec = { allowedRoot, mainRoot, directory, projectId: crypto.randomUUID(), revision: 1,
      role: 'integration' as const, engine: 'fixture', version: '1', policy: 'readonly', profile,
      local: { command: ['/tools/test'], mounts: [[profile, '/tools/test']] as const } };
    const main = { ...spec, directory: mainRoot };
    expect(identifyWorkspace([main, spec], directory)).toBe(spec);
    expect(identifyWorkspace([spec, spec], directory)).toBeUndefined();
    expect(inspectWorkspace(main).repository?.worktreeId).toBeUndefined();
    const pin = inspectWorkspace(spec);
    expect(pin.repository?.worktreeId).toBe('linked');
    const route = trustedRoute(spec, { digest: fingerprint(pin)!, expiresAt: 100, isolation: 'private-tool-free-no-descendants' });
    const worker = { inspect: () => undefined, async run() { return ''; } };
    const grants = new Admissions(() => 1);
    expect(grants.admit(worker, route.observe)).toBe(true);
    const valid = () => grants.bind(worker)?.valid(spec.projectId, 1, spec.role, fingerprint(pin)!);
    expect(valid()).toBe(true);
    writeFileSync(profile, 'changed');
    expect(valid()).toBe(false);
    writeFileSync(profile, 'fixture');
    expect(valid()).toBeUndefined();
    git('config', 'user.email', 'other@example.invalid');
    expect(() => route.observe()).toThrow();
    git('config', 'user.email', 'test@example.invalid');
    expect(route.observe().identity).toBe(true);
    git('-C', directory, 'commit', '--allow-empty', '-m', 'changed');
    expect(() => route.observe()).toThrow();
  } finally { rmSync(allowedRoot, { recursive: true }); }
});
