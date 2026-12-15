import { randomUUID } from 'node:crypto';
import { readFile, stat, realpath, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validOutput } from './development.ts';

// Trusted machine-owned commands and mounts only. The namespace has no
// external network or user home. Inputs arrive solely on stdin.
export interface Fixture {
  mounts: ReadonlyArray<readonly [source: string, target: string]>;
  command: readonly string[];
}

function fail(): never { throw Error('Isolated turn unavailable'); }

function launch(unit: string, fixture: Fixture, online: boolean) {
  if (process.platform !== 'linux' || !fixture.command[0]?.startsWith('/')) fail();
  const mounts = fixture.mounts.flatMap(([src, dst]) => {
    if (!src.startsWith('/') || !/^\/(tools|fixture)\/[a-zA-Z0-9_./-]+$/.test(dst) ||
        dst.split('/').includes('..')) fail();
    return ['--ro-bind', src, dst];
  });
  return Bun.spawn(['/usr/bin/systemd-run', '--user', '--wait', '--quiet', '--pipe', '--collect',
    '--unit=' + unit, '--property=MemoryMax=1536M', '--property=TasksMax=192',
    '--property=RuntimeMaxSec=' + (online ? 75 : 45), '--property=TimeoutStopSec=2',
    '--property=KillMode=control-group', '--property=ExitType=cgroup',
    '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', '/usr/bin/bwrap',
    '--unshare-all', ...(online ? ['--share-net',
      ...['/etc/ssl/certs', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'].flatMap(path => ['--ro-bind', path, path]),
    ] : []), '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', ...mounts,
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--clearenv', '--setenv', 'PATH', '/tools:/usr/bin', '--setenv', 'HOME', '/tmp/home',
    '--chdir', '/tmp', '/bin/sh', '-c',
    'printf R && IFS= read -r gate && [ "$gate" = go ] && exec "$@"', 'gate', ...fixture.command,
  ], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
}

async function control(...args: string[]) {
  const child = Bun.spawn(['/usr/bin/systemctl', '--user', ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5000,
  });
  const data = await new Response(child.stdout).text();
  if (await child.exited !== 0) fail();
  return data.trim();
}

async function groupPath(unit: string) {
  const path = await control('show', unit, '--property=ControlGroup', '--value');
  if (!path.startsWith('/user.slice/') || path.includes('..') || !path.endsWith('/' + unit)) fail();
  return '/sys/fs/cgroup' + path;
}

async function confirmRemoved(group: string) {
  // Keep the executor slot occupied on uncertainty, including I/O errors.
  for (;;) {
    try { await stat(group); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
    await Bun.sleep(100);
  }
}

export async function isolatedTurn(fixture: Fixture, goal: string, signal: AbortSignal) {
  if (!validOutput(goal)) fail();
  return run(fixture, goal, signal);
}

// A machine-pinned test script consumes a bounded, immutable file snapshot.
// No candidate directory, repository hooks or inherited user config is mounted.
export async function isolatedCheck(program: string, payload: string, signal: AbortSignal) {
  if (!program.trim() || program.includes('\0') || Buffer.byteLength(program) > 65536 ||
      Buffer.byteLength(payload) > 4 * 1024 * 1024) fail();
  return run({ mounts: [], command: ['/usr/bin/python3', '-I', '-c', program] }, payload, signal);
}

// The networked entry point cannot be selected by an offline fixture. Only
// the bundled driver and the chosen local CLI see one read-only login.
export async function subscriptionTurn(provider: 'codex' | 'gemini' | 'claude',
  request: string, signal: AbortSignal) {
  const name = provider === 'gemini' ? 'agy' : provider;
  const override = process.env['TRINE_' + provider.toUpperCase() + '_BIN']?.trim();
  const path = Bun.which(override || name);
  const login = join(homedir(), {
    codex: '.codex/auth.json', claude: '.claude/.credentials.json',
    gemini: '.gemini/antigravity-cli/antigravity-oauth-token',
  }[provider]);
  const info = await lstat(login);
  if (!path || !info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) ||
      info.nlink !== 1 || await realpath(login) !== login || Buffer.byteLength(request) > 131072) fail();
  const mounts: [string, string][] = [[await realpath(path), '/tools/' + name],
    [join(import.meta.dir, 'subscription-turn.py'), '/tools/driver.py'], [login, '/fixture/login']];
  return run({ mounts, command: ['/usr/bin/python3', '-I', '/tools/driver.py', provider] }, request, signal, true);
}

async function run(fixture: Fixture, goal: string, signal: AbortSignal, online = false) {
  if (signal.aborted) fail();
  const unit = 'trine-turn-' + randomUUID() + '.service';
  const proc = launch(unit, fixture, online);
  let group: string | undefined;
  let stopping: Promise<unknown> | undefined;
  const stop = () => {
    // EOF also closes the gate if stop races creation of the transient unit.
    if (stopping) return;
    stopping = control('stop', unit).catch(() => {});
    try { void proc.stdin.end(); } catch { /* already closed */ }
  };
  const timer = setTimeout(stop, online ? 75000 : 45000);
  // Bound even an unresponsive launcher. A released worker still has its
  // independent manager deadline and must pass confirmRemoved below.
  const watchdog = setTimeout(() => proc.kill('SIGKILL'), online ? 85000 : 55000);
  let answer: string;
  signal.addEventListener('abort', stop, { once: true });
  try {
    const reader = proc.stdout.getReader();
    const ready = await reader.read();
    if (ready.done || ready.value.length !== 1 || ready.value[0] !== 82) fail();
    group = await groupPath(unit);
    const value = async (file: string) => (await readFile(group + '/' + file, 'utf8')).trim();
    if (await value('memory.max') !== '1610612736' || await value('pids.max') !== '192' ||
        !(await value('cgroup.events')).split('\n').includes('populated 1') || signal.aborted || stopping) fail();
    proc.stdin.write('go\n' + goal);
    await proc.stdin.end();
    const output = Buffer.alloc(32768);
    let used = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > output.length - used) fail();
      output.set(part.value, used);
      used += part.value.length;
    }
    answer = new TextDecoder('utf-8', { fatal: true }).decode(output.subarray(0, used));
    if (!(online ? answer.trim() : validOutput(answer)) || await proc.exited !== 0 || stopping || signal.aborted) fail();
  } catch {
    stop();
    fail();
  } finally {
    await proc.exited;
    clearTimeout(watchdog);
    await stopping;
    if (group) await confirmRemoved(group);
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted || stopping) fail();
  return answer;
}
