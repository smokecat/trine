import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LongTaskVerificationSchema, type LongTaskCheck } from '@trine/core';
import { captureRevision, runVerification } from './verifier.ts';

let root: string;
let cwd: string;
let codexBin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'trine-checks-'));
  cwd = join(root, 'project');
  codexBin = join(root, 'sandbox');
  await mkdir(cwd);
  // The unit tests exercise the launcher on synthetic programs. No model, user
  // configuration or real sandbox is required. OS enforcement is checked separately.
  await writeFile(codexBin, `#!/bin/sh
set -eu
test "$1" = sandbox && test "$2" = --include-managed-config && test "$3" = -P && test "$5" = -- || exit 65
shift 5
mv "$CODEX_HOME/config.toml" ../profile
export CODEX_SANDBOX_NETWORK_DISABLED=1
exec "$@"
`, { mode: 0o700 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const cmd = (command: string): LongTaskCheck => ({ type: 'command', command });
const file = (path: string, sha256?: string): LongTaskCheck => ({ type: 'file', path, sha256 });

async function verify(checks: LongTaskCheck[], options: Partial<Parameters<typeof runVerification>[0]> = {}) {
  const answer = await runVerification({ cwd, mode: 'workspace', checks, timeoutMs: 5000, codexBin, ...options });
  return LongTaskVerificationSchema.parse(answer);
}

describe('long-task acceptance', () => {
  test('runs only the approved checks, and requires the file digest to match', async () => {
    const digest = createHash('sha256').update('fixed').digest('hex');
    const wrong = await verify([cmd('printf buggy > artifact'), file('artifact', digest), cmd('touch skipped')]);
    expect(wrong.status).toBe('failed');
    expect(wrong.results.map(r => r.index)).toEqual([0, 1]);
    expect(await Bun.file(join(cwd, 'skipped')).exists()).toBe(false);
    const fixed = await verify([cmd('printf fixed > artifact'), file('artifact', digest.toUpperCase())]);
    expect(fixed.status).toBe('passed');
    expect(fixed.results[1]!.output).toContain(digest);
    expect(fixed.results[0]!.exitCode).toBe(0);
    const changed = await verify([file('artifact', digest), cmd('echo changed > artifact')]);
    expect(changed.status).toBe('failed');
    expect(changed.results.map(r => r.status)).toEqual(['failed', 'passed']);
    expect((await verify([file('missing')])).status).toBe('failed');
  });

  test('never accepts a model claim, a failed pipeline or an empty check list', async () => {
    expect((await verify([])).status).toBe('blocked');
    for (const command of ['printf "passed"; exit 37', 'false | true', 'false; true']) {
      const result = await verify([cmd(command)]);
      expect(result.status).toBe('failed');
      expect(result.results[0]!.exitCode).toBe(command.includes('37') ? 37 : 1);
    }
    // A launcher returning zero without executing the verifier must fail closed.
    for (const codexBin of ['/bin/true', join(root, 'unavailable')]) {
      expect((await verify([cmd('touch unexpected')], { codexBin })).status).toBe('blocked');
    }
    expect(await Bun.file(join(cwd, 'unexpected')).exists()).toBe(false);
  });

  test('uses a separate private HOME, bounded sanitized output and ordered failure evidence', async () => {
    const result = await verify([cmd(`
      test -z "$TRINE_HOME$SSH_AUTH_SOCK$OPENAI_API_KEY"
      test ! -e "$HOME/.codex/auth.json"
      printf '%120000s' .
      printf '\\n\\033[31mtest failed\\033[0m\\n' >&2
      echo "password=synthetic-text"
      exit 2
    `)]);
    const output = result.results[0]!.output;
    expect(result.status).toBe('failed');
    expect(output).toContain('test failed');
    expect(output).not.toContain('\x1b');
    expect(output).not.toContain('synthetic-text');
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2048);
  });

  test('refuses symlinks, hard links, traversal, sensitive files, and the agent home', async () => {
    await writeFile(join(root, 'outside'), 'abc');
    await writeFile(join(cwd, '.env'), 'abc');
    await symlink(join(root, 'outside'), join(cwd, 'symlink'));
    await link(join(root, 'outside'), join(cwd, 'hardlink'));
    for (const path of ['symlink', 'hardlink', '../outside', join(root, 'outside'), '.env']) {
      expect((await verify([file(path)])).status).toBe('blocked');
    }
    expect((await verify([cmd('true')], { trineHome: cwd })).status).toBe('blocked');
    expect((await verify([cmd('true')], { trineHome: join(cwd, 'state') })).status).toBe('blocked');
  });

  test('stops the suite if the workspace directory is replaced', async () => {
    const result = await verify([cmd('mv ../project ../replaced; mkdir ../project'), cmd('touch unexpected')]);
    expect(result.status).toBe('blocked');
    expect(result.results).toHaveLength(1);
    expect(await Bun.file(join(cwd, 'unexpected')).exists()).toBe(false);
  });

  test('enforces a shared deadline and cancellation, including descendants', async () => {
    const command = cmd('(sleep 0.5; touch orphan) & wait');
    const timeout = await verify([command], { timeoutMs: 100 });
    expect(timeout.status).toBe('timeout');
    const cancel = new AbortController();
    const result = verify([command], { signal: cancel.signal });
    setTimeout(() => cancel.abort(), 100);
    expect((await result).status).toBe('cancelled');
    expect((await verify([cmd('touch orphan')], { signal: cancel.signal })).status).toBe('cancelled');
    await Bun.sleep(550);
    expect(await Bun.file(join(cwd, 'orphan')).exists()).toBe(false);
  });

  test('includes only a bounded, read-only Git working tree summary', async () => {
    const git = Bun.spawn(['git', 'init', '-q'], { cwd, env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1' } });
    expect(await git.exited).toBe(0);
    await writeFile(join(cwd, 'result.txt'), 'synthetic content');
    const result = await verify([file('result.txt')]);
    expect(result.status).toBe('passed');
    expect(result.changes).toContain('result.txt');
    expect(result.changes).not.toContain('synthetic content');
    expect(await readFile(join(root, 'profile'), 'utf8')).not.toContain(':workspace"');
  });
});

// Opt in only on a host with a local Codex CLI. No login or model request.
test.skipIf(process.env.TRINE_TEST_CODEX_SANDBOX !== '1')('native sandbox enforces verification permissions', async () => {
  const bin = Bun.which('codex')!;
  expect(bin).toBeTruthy();
  await mkdir(join(cwd, '.git'));
  await mkdir(join(cwd, '.codex'));
  await writeFile(join(cwd, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n');
  await writeFile(join(root, 'outside'), 'protected');
  const write = cmd('printf ok > output');
  const result = await verify([write], { mode: 'read-only', codexBin: bin });
  expect(result.status).toBe('failed');
  expect(await Bun.file(join(cwd, 'output')).exists()).toBe(false);
  const workspace = await verify([
    cmd('test ! -r ../outside && test ! -w .git && test ! -w .codex'),
    write, file('output'), cmd('printf bad > ../outside'),
  ], { codexBin: bin });
  expect(workspace.results.map(r => r.status)).toEqual(['passed', 'passed', 'passed', 'failed']);
  expect(await readFile(join(root, 'outside'), 'utf8')).toBe('protected');
  if (Bun.which('node')) {
    const failure = await verify([cmd(`node -e 'console.log("test output");console.error("diagnostic");process.exitCode=19'`)], {
      codexBin: bin,
    });
    expect(failure.status).toBe('failed');
    expect(failure.results[0]!.exitCode).toBe(19);
    expect(failure.results[0]!.output).toContain('test output');
    expect(failure.results[0]!.output).toContain('diagnostic');
  }
}, 15000);

test('records the baseline and committed changes without running project Git filters', async () => {
  const options = { cwd, codexBin };
  const git = async (...args: string[]) => {
    const p = Bun.spawn(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd, env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, stdout: 'ignore',
    });
    expect(await p.exited).toBe(0);
  };
  expect(await captureRevision(options)).toBeUndefined();
  await git('init', '-q');
  expect(await captureRevision(options)).toBeUndefined();
  await writeFile(join(cwd, 'tracked'), 'before');
  await git('add', 'tracked');
  await git('commit', '-qm', 'baseline');
  const baseCommit = await captureRevision(options);
  expect(baseCommit).toMatch(/^[\da-f]{40}$/);
  await writeFile(join(cwd, 'tracked'), 'middle');
  await git('commit', '-qam', 'second');
  await git('config', 'core.fsmonitor', 'echo triggered > monitor');
  await git('config', 'filter.sample.clean', 'echo triggered > filter; cat');
  await writeFile(join(cwd, '.gitattributes'), 'tracked filter=sample\n');
  await writeFile(join(cwd, 'tracked'), 'result');
  const answer = await verify([file('tracked')], { baseCommit });
  expect(answer.changes).toContain(baseCommit!);
  expect(answer.changes).toContain('M\ttracked');
  expect(answer.changes).toContain(' M tracked');
  expect(await Bun.file(join(cwd, 'filter')).exists()).toBe(false);
  expect(await Bun.file(join(cwd, 'monitor')).exists()).toBe(false);
});

test('reads Git metadata only for a verified linked checkout', async () => {
  const bin = process.env.TRINE_TEST_CODEX_SANDBOX === '1' ? Bun.which('codex')! : codexBin;
  const checkout = join(root, 'linked');
  for (const args of [['init', '-q'], ['commit', '--allow-empty', '-qm', 'initial'], ['worktree', 'add', '-q', '--detach', checkout]]) {
    const git = Bun.spawn(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd, env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, stdout: 'ignore',
    });
    expect(await git.exited).toBe(0);
  }
  const initial = await captureRevision({ cwd, codexBin: bin });
  expect(initial).toBeTruthy();
  expect(await captureRevision({ cwd: checkout, codexBin: bin })).toBe(initial);
  await writeFile(join(checkout, 'artifact'), 'sample');
  const checks = [file('artifact')];
  if (bin !== codexBin) checks.push(cmd('test ! -r ../project/.git/config'));
  const report = await verify(checks, { cwd: checkout, codexBin: bin });
  expect(report.status).toBe('passed');
  expect(report.changes).toContain('artifact');
  await writeFile(join(cwd, '.git', 'worktrees', 'linked', 'gitdir'), 'unrelated');
  expect(await captureRevision({ cwd: checkout, codexBin: bin })).toBeUndefined();
}, 15000);
