import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { LongTaskSpecSchema, type LongTaskCheck, type LongTaskSpec, type LongTaskVerification } from '@trine/core';
import { FileAccess, FileAccessError, isWithin } from '../files/access.ts';
import { discoverGitWorktrees } from '../files/worktree.ts';

interface VerificationOptions {
  cwd: string;
  mode: LongTaskSpec['engineMode'];
  checks: readonly LongTaskCheck[];
  timeoutMs: number;
  signal?: AbortSignal;
  codexBin?: string;
  trineHome?: string;
  baseCommit?: string;
}

type Result = LongTaskVerification['results'][number];
type Observation = Pick<Result, 'status' | 'output' | 'exitCode'>;
const unavailable: Observation = { status: 'blocked', output: '无法启动独立验收，请检查工作目录、Codex 版本和沙箱支持。' };
const denied: Observation = { status: 'blocked', output: '验收路径不安全或工作目录已被替换。' };

type Location = Pick<VerificationOptions, 'cwd' | 'codexBin' | 'trineHome' | 'signal'>;

async function workspace(options: Location) {
  const home = resolve(options.trineHome ?? join(homedir(), '.trine'));
  const access = new FileAccess({ trineHome: home, osHome: homedir(), allow: [] });
  if (!isAbsolute(options.cwd) || process.platform === 'win32') return;
  const cwd = await realpath(options.cwd);
  const protectedHome = await realpath(home).catch(() => home);
  if (await access.isSensitivePath(cwd) || isWithin(home, cwd) || isWithin(protectedHome, cwd) ||
      isWithin(homedir(), cwd)) return;
  const info = await stat(cwd, { bigint: true });
  if (!info.isDirectory()) return;
  return {
    cwd, access, protectedHome,
    async current() {
      const now = await stat(options.cwd, { bigint: true });
      return info.dev === now.dev && info.ino === now.ino && await realpath(options.cwd) === cwd;
    },
  };
}
type Workspace = NonNullable<Awaited<ReturnType<typeof workspace>>>;

/** Refuse a workspace that could write the task ledger before creating a Goal. */
export async function taskWorkspaceAllowed(options: Location): Promise<boolean> {
  return !!await workspace(options).catch(() => undefined);
}

/** Never follow a symlink or a file-viewer fallback into a sibling worktree. */
async function artifact(
  { cwd, access }: Workspace, check: Extract<LongTaskCheck, { type: 'file' }>, signal: AbortSignal,
): Promise<Observation> {
  const path = join(cwd, check.path);
  try {
    const target = await access.resolve(path, [{ path: cwd, real: cwd }]);
    if (target.real !== path) return denied;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n) return denied;
      if (process.platform === 'linux' && await realpath('/proc/self/fd/' + file.fd) !== path) return denied;
      const digest = createHash('sha256');
      const chunk = Buffer.allocUnsafe(128 * 1024);
      let size = 0n;
      while (size < before.size) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        digest.update(chunk.subarray(0, bytesRead));
        size += BigInt(bytesRead);
      }
      const after = await lstat(path, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
          after.size !== size || before.size !== size || await realpath(path) !== path) return denied;
      const hash = digest.digest('hex');
      const matches = check.sha256 === undefined || hash === check.sha256.toLowerCase();
      return {
        status: matches ? 'passed' : 'failed',
        output: (matches ? '' : '摘要不匹配，实际为 ') + size + ' B · SHA-256 ' + hash,
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((error instanceof FileAccessError && error.code === 'not_found') || code === 'ENOENT' || code === 'ENOTDIR')
      return { status: 'failed', output: '未找到要求的文件。' };
    return denied;
  }
}

// Use the same workspace protections even for full access sessions. The check
// has no reason to access host credentials, global /tmp, or the network.
type Policy = 'workspace' | 'read-only' | { git: string[]; scratch: boolean };

async function sandbox(home: string, policy: Policy, bin: string) {
  const writable = policy === 'workspace';
  const metadata = typeof policy === 'object' ? policy.git : [];
  const path = Bun.which(bin);
  if (!path) throw new Error('Codex unavailable');
  const exe = await realpath(path);
  const node = Bun.which('node');
  const tools = [await realpath(process.execPath), ...(node ? [await realpath(node)] : [])];
  const config = join(home, '.codex');
  const cache = join(home, 'tmp');
  await mkdir(config);
  await mkdir(cache);
  const profile = 'trine-' + randomUUID();
  const toml = [
    'default_permissions = "' + profile + '"',
    '[permissions.' + profile + ']',
    ...(writable ? ['extends = ":workspace"'] : []),
    '[permissions.' + profile + '.filesystem]',
    ...(writable ? ['":root" = "deny"', '":slash_tmp" = "deny"'] : []),
    '":minimal" = "read"',
    ...(typeof policy === 'object' && policy.scratch ? ['":tmpdir" = "write"'] : []),
    ...[...new Set([exe, ...tools, ...metadata])].map(path => JSON.stringify(path) + ' = "read"'),
    '[permissions.' + profile + '.filesystem.":workspace_roots"]',
    ...(writable ? [] : ['"." = "read"']),
    '".env*" = "deny"',
    '[permissions.' + profile + '.network]',
    'enabled = false',
  ];
  await writeFile(join(config, 'config.toml'), toml.join('\n'), { mode: 0o600 });
  return {
    args: [exe, 'sandbox', '--include-managed-config', '-P', profile, '--'],
    env: {
      PATH: [...tools.map(path => dirname(path)), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':'),
      HOME: home, CODEX_HOME: config, TMPDIR: cache, LANG: 'C.UTF-8', CI: '1', NO_COLOR: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    },
  };
}

// Strip terminal controls and common secret-bearing lines before persisting
// output or sending a failure back to the model. Checks must still be trusted.
function excerpt(tail: Buffer, truncated: boolean, limit: number): string {
  const plain = stripVTControlCharacters(tail.toString('utf8'))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
  if (/-----[A-Z ]*PRIVATE KEY-----/.test(plain)) return '[已隐藏敏感输出]';
  const sensitive = /authorization:|bearer\s|github_pat_|aws_access_key|password|api[_-]?key|secret|token\s*[:=]|private key|:\/\/[^/\s]*@|\b(?:sk-|gh[pousr]_)[a-z\d_-]+/i;
  const complete = plain.split('\n');
  if (truncated) complete.shift(); // its prefix (e.g. a secret label) might be missing
  const lines = complete.map(line => sensitive.test(line) ? '[已隐藏敏感输出]' : line);
  const bytes = Buffer.from(lines.join('\n').trim());
  return truncated || bytes.length > limit ? '…\n' + bytes.subarray(-(limit - 8)).toString('utf8') : bytes.toString();
}

// A successful launcher exit alone is not evidence. Verify that the sandbox
// ran Bash in the intended directory and applied the restricted profile. The
// command travels over stdin, never in process arguments or diagnostic logs.
// Node writes can be silently dropped when Bun's socket-backed stdio meets
// network seccomp rules. Use a real pipe for both streams, retaining pipefail.
const gate = `
  [[ "$PWD" = "$1" && . -ef "$1" && "$CODEX_SANDBOX_NETWORK_DISABLED" = 1 && ! -r "$CODEX_HOME/config.toml" ]] || exit 125
  printf '%s\\n' "$2"
  set -o pipefail
  /bin/bash --noprofile --norc -eo pipefail -s 2>&1 | /bin/cat
`;

async function shell(
  cwd: string, bin: string, policy: Policy, script: string, signal: AbortSignal, limit = 2048,
): Promise<Observation> {
  const parent = await realpath(tmpdir());
  if (isWithin(parent, cwd)) return denied;
  const home = await mkdtemp(join(parent, 'trine-verify-'));
  try {
    const { args, env } = await sandbox(home, policy, bin);
    const tag = randomUUID();
    signal.throwIfAborted();
    const proc = Bun.spawn([...args, '/bin/bash', '--noprofile', '--norc', '-c', gate, 'check', cwd, tag], {
      cwd, env, detached: true, stdout: 'pipe', stderr: 'ignore',
      stdin: new Blob(['(\n', script, '\n) </dev/null\n']),
    });
    const reader = proc.stdout.getReader();
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { process.kill(-proc.pid, 'SIGKILL'); } catch {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }
    };
    const cancel = () => {
      stop();
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    const exited = proc.exited.finally(stop);
    try {
      const marker = Buffer.from(tag + '\n');
      let ready = 0;
      let tail = Buffer.alloc(0);
      let truncated = false;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const remaining = Math.min(part.value.length, marker.length - ready);
        if (!marker.subarray(ready, ready + remaining).equals(part.value.subarray(0, remaining))) return unavailable;
        ready += remaining;
        const bytes = part.value.subarray(remaining);
        if (bytes.length + tail.length > limit * 2) truncated = true;
        tail = Buffer.concat([tail, bytes.subarray(-limit * 2)]).subarray(-limit * 2);
      }
      const exitCode = await exited;
      if (ready !== marker.length) return unavailable;
      const output = excerpt(tail, truncated, limit);
      return { status: exitCode === 0 ? 'passed' : 'failed', exitCode, output };
    } finally {
      signal.removeEventListener('abort', cancel);
      stop();
      await exited;
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// Do not run ordinary "git status" on a candidate: local clean filters can
// execute arbitrary programs even with hooks disabled. Read the commit ID
// in isolation, then use a scratch Git directory with no project config,
// hooks, filters or remotes. Only objects and the index come from the repo.
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const git = `
  export GIT_ALLOW_PROTOCOL='' GIT_NO_LAZY_FETCH=1 GIT_ATTR_NOSYSTEM=1
  git() {
    /usr/bin/git --no-optional-locks --no-pager -c core.fsmonitor=false \\
      -c core.hooksPath=/dev/null -c core.quotePath=false "$@"
  }
`;
const readHead = 'git rev-parse --verify -q HEAD^{commit}';
const boundedProbe = (signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000);

// Only the fixed Git probe may read a linked checkout's common metadata.
// Never expose a directory based solely on a candidate-controlled .git file.
async function gitRoots(root: Workspace) {
  const marker = await lstat(join(root.cwd, '.git')).catch(() => undefined);
  if (marker?.isDirectory()) return [];
  if (!marker?.isFile()) return;
  const main = (await discoverGitWorktrees(root.cwd))?.mainRoot;
  if (!main || await root.access.isSensitivePath(main.real)) return;
  const back = await discoverGitWorktrees(main.real);
  const common = join(main.real, '.git');
  if (!back || back.isWorktree || !back.worktrees.some(w => w.real === root.cwd) ||
      isWithin(root.protectedHome, common) || await realpath(common) !== common) return;
  return [common];
}

export async function captureRevision(options: Location): Promise<string | undefined> {
  try {
    const root = await workspace(options);
    const metadata = root && await gitRoots(root);
    if (!root || !metadata) return;
    const result = await shell(root.cwd, options.codexBin ?? 'codex', { git: metadata, scratch: false },
      git + readHead, boundedProbe(options.signal));
    if (result.status === 'passed' && commitId.test(result.output) && await root.current()) return result.output;
  } catch { /* not every workspace is a readable repository */ }
}

async function changes(root: Workspace, bin: string, signal: AbortSignal, base?: string) {
  const metadata = await gitRoots(root);
  if (!metadata || !await root.current()) return;
  const initial = base && commitId.test(base) ? base : '';
  const summary = `
    head=$(${readHead} 2>/dev/null) || head=''
    index=$(git rev-parse --git-path index)
    objects=$(git rev-parse --git-path objects)
    format=$(git rev-parse --show-object-format)
    export GIT_DIR="$TMPDIR/summary"
    mkdir -p "$GIT_DIR/objects" "$GIT_DIR/refs"
    if [[ "$format" = sha256 ]]; then
      printf '[core]\\nrepositoryformatversion = 1\\n[extensions]\\nobjectformat = sha256\\n' > "$GIT_DIR/config"
    fi
    if [[ -n "$head" ]]; then
      printf '%s\\n' "$head" > "$GIT_DIR/HEAD"
      printf 'HEAD %s\\n' "$head"
    else
      printf 'ref: refs/heads/unborn\\n' > "$GIT_DIR/HEAD"
    fi
    export GIT_WORK_TREE="$PWD" GIT_INDEX_FILE="$index" GIT_OBJECT_DIRECTORY="$objects"
    base='${initial}'
    if [[ -n "$base" && -n "$head" && "$head" != "$base" ]]; then
      printf '%s..%s\\n' "$base" "$head"
      git diff --no-ext-diff --no-textconv --ignore-submodules=all --no-renames --name-status "$base" HEAD -- .
    fi
    printf '工作区状态\\n'
    git status --porcelain=v1 --no-renames --ignore-submodules=all -- .
  `;
  const result = await shell(root.cwd, bin, { git: metadata, scratch: true }, git + summary, boundedProbe(signal), 4096);
  if (result.status === 'passed') return result.output;
}

/** The supplied signal cancels the whole verification, including descendants.
 * Only user-specified checks participate in acceptance. Stop at the first
 * failure and recheck earlier files after any later command could change them. */
export async function runVerification(options: VerificationOptions): Promise<LongTaskVerification> {
  const startedAt = Date.now();
  const results: Result[] = [];
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timer.signal, options.signal]) : timer.signal;
  const interrupted = (): Observation | undefined => {
    if (options.signal?.aborted) return { status: 'cancelled', output: '验收已取消。' };
    if (timer.signal.aborted || Date.now() - startedAt >= options.timeoutMs) return { status: 'timeout', output: '验收超时。' };
  };
  let status: LongTaskVerification['status'] = 'blocked';
  let summary: string | undefined;
  const bin = options.codexBin ?? 'codex';
  try {
    const checks = LongTaskSpecSchema.shape.checks.parse(options.checks);
    const mode = LongTaskSpecSchema.shape.engineMode.parse(options.mode);
    const root = await workspace(options);
    if (!root || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error();
    const order = checks.map((_, i) => i);
    const lastCommand = checks.map(check => check.type).lastIndexOf('command');
    for (let i = 0; i < lastCommand; i++) {
      if (checks[i]!.type === 'file') order.push(i);
    }
    for (const index of order) {
      const check = checks[index]!;
      const start = Date.now();
      let observation: Observation;
      try {
        signal.throwIfAborted();
        observation = !await root.current() ? denied :
          check.type === 'file' ? await artifact(root, check, signal) :
          await shell(root.cwd, bin, mode === 'read-only' ? 'read-only' : 'workspace', check.command, signal);
        if (!await root.current()) observation = denied;
      } catch {
        observation = unavailable;
      }
      observation = interrupted() ?? observation;
      const durationMs = Math.max(Date.now() - start, 0) + (results[index]?.durationMs ?? 0);
      results[index] = { index, ...observation, durationMs };
      status = observation.status;
      if (status !== 'passed') break;
    }
    // The optional change summary must not turn completed checks into a false
    // timeout. The script still shares their deadline and responds to cancellation.
    if (!interrupted()) summary = await changes(root, bin, signal, options.baseCommit).catch(() => undefined);
  } catch {
    status = 'blocked';
  } finally {
    clearTimeout(timeout);
  }
  return {
    status: options.signal?.aborted ? 'cancelled' : status, startedAt, finishedAt: Date.now(), results,
    ...(summary ? { changes: summary } : {}),
  };
}
