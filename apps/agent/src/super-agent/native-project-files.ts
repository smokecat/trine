import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { isSensitiveName, isWithin } from '../files/access.ts';
import { NativeToolError } from './native-tool.ts';

const alias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const privateNames = new Set([
  '.ssh', '.aws', '.gnupg', '.git', '.docker', '.kube', '.trine', '.margin', '.codex', '.gemini', '.claude',
]);
function visible(name: string) {
  return !!name && name !== '.' && name !== '..' && !/[\x00-\x1f\x7f/\\]/.test(name) &&
    !privateNames.has(name.toLowerCase()) && !isSensitiveName(name);
}
const path = z.string().max(2048).refine(s => !s || s.split('/').every(visible));
function validRoot(root: string) {
  // A grant can point directly into a managed worktree without granting
  // access to the containing agent configuration directory.
  const parts = root.slice(1).split('/');
  return root.startsWith('/') && !/^\/(proc|dev|sys)(\/|$)/.test(root) &&
    parts.every((part, i) => visible(part) ||
      (['.claude', '.codex'].includes(part) && parts[i + 1] === 'worktrees' && i + 2 < parts.length));
}
/** Reserved local alias: `path` is an absolute path of this machine without
 * its leading slash. It reuses the wire shape of a granted directory, so a
 * client that predates it still parses the frame. */
export const HOST_ALIAS = 'host.local';
export type Workspace = { kind: 'local' | 'ssh'; alias: string; path: string };
export function isHostWorkspace(ref: unknown): boolean {
  return !!ref && typeof ref === 'object' && (ref as Workspace).kind === 'local' && (ref as Workspace).alias === HOST_ALIAS;
}
export const workspace = z.strictObject({ kind: z.enum(['local', 'ssh']), alias, path: z.string().max(2048) })
  .refine(w => isHostWorkspace(w) ? !!w.path && validRoot('/' + w.path) : path.safeParse(w.path).success);
/** Enables machine paths. Only a machine grant with full access provides it. */
export type HostPaths = { home?: string; protect?: string[] };
export const readArgs = z.strictObject({
  alias, path, offset: z.number().int().min(0).max(2 ** 40).default(0),
  taskId: z.uuid().optional(), taskRevision: z.number().int().positive().optional(),
}).refine(a => !!a.taskId === !!a.taskRevision);
const snapshot = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('directory'), git: z.boolean(),
    entries: z.array(z.strictObject({ name: z.string().max(255), directory: z.boolean() })).max(40),
    next: z.number().int().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal('file'), text: z.string().max(8192).refine(s => !s.includes('\0')),
    next: z.number().int().positive().optional(),
  }),
]);

// Only the fixed command goes through the remote shell. Input is inert base64
// in the program on stdin, never a shell expression or a Python string escape.
// Start at / and walk every component (including the grant) via openat.
function reader(parts: string[], offset: number, pin?: [number, string], protectedDir?: string) {
  const payload = Buffer.from(JSON.stringify([parts, offset, pin, protectedDir])).toString('base64');
  return `import os, stat, json, base64, codecs
parts, offset, pin, protected_dir = json.loads(base64.b64decode('${payload}'))
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
fd = os.open('/', flags | os.O_DIRECTORY)
for i, name in enumerate(parts):
    if name in ('', '.', '..') or '/' in name: raise ValueError()
    directory = i < len(parts)-1 or (pin is not None and i+1 == pin[0])
    before = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if not stat.S_ISDIR(before.st_mode) and not stat.S_ISREG(before.st_mode): raise ValueError()
    child = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=fd)
    if not os.path.samestat(before, os.fstat(child)): raise ValueError()
    os.close(fd)
    fd = child
    s = os.fstat(fd)
    identity = str(s.st_dev)+':'+str(s.st_ino)
    if identity == protected_dir: raise ValueError()
    if pin is not None and i+1 == pin[0] and identity != pin[1]: raise ValueError()
s = os.fstat(fd)
if stat.S_ISDIR(s.st_mode):
    with os.scandir(fd) as it:
        names = []
        for entry in it:
            if len(names) >= 100000: raise ValueError()
            names.append(entry.name)
    names.sort()
    entries = []
    for name in names[offset:offset+40]:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        directory = stat.S_ISDIR(info.st_mode)
        if directory or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
            entries.append(dict(name=name, directory=directory))
    result = dict(kind='directory', entries=entries, git='.git' in names)
    if len(names) > offset+40: result['next'] = offset+40
elif stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and offset <= s.st_size:
    data = os.pread(fd, 8192, offset)
    decoder = codecs.getincrementaldecoder('utf-8')()
    text = decoder.decode(data, final=offset+len(data) == s.st_size)
    end = offset+len(data)-len(decoder.getstate()[0])
    result = dict(kind='file', text=text)
    if end < s.st_size:
        if end <= offset: raise ValueError()
        result['next'] = end
else: raise ValueError()
after = os.fstat(fd)
if s.st_ctime_ns != after.st_ctime_ns or s.st_size != after.st_size: raise ValueError()
print(json.dumps(result))
`;
}

export type WorkspaceReader = (alias: string | undefined, program: string, signal: AbortSignal) => Promise<string>;
export const readWorkspace: WorkspaceReader = async (host, program, signal) => {
  const command = host ? [
    'ssh',
    '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oUpdateHostKeys=no',
    '-S', 'none', '-oPermitLocalCommand=no', '-oForwardX11=no', '-oForwardAgent=no', '-oClearAllForwardings=yes', '-oConnectTimeout=8',
    host, 'python3 -I -S -B -',
  ] : ['python3', '-I', '-S', '-B', '-'];
  const child = Bun.spawn(command, {
    stdin: Buffer.from(program), stdout: 'pipe', stderr: 'ignore',
    timeout: 20000, maxBuffer: 131072, killSignal: 'SIGKILL', signal,
  });
  const reader = child.stdout.getReader();
  const bytes = Buffer.alloc(131072);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > bytes.length - size) throw new Error('Read limit');
      bytes.set(chunk.value, size);
      size += chunk.value.length;
    }
    if (await child.exited !== 0) throw new Error('Read failed');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    await child.exited;
  }
};

function identity(dir: string) {
  try {
    const s = lstatSync(dir, { bigint: true });
    if (s.isDirectory() && realpathSync.native(dir) === dir) return s.dev + ':' + s.ino;
  } catch { /* Do not return local paths or errno to a model. */ }
  throw new NativeToolError('本地工作区不可用，需检查授权目录或链接');
}

export class Workspaces {
  private readonly pins = new Map<string, string>();
  private readonly home?: string;
  constructor(
    private roots: Record<string, string>,
    private ssh: Record<string, string>,
    private read: WorkspaceReader = readWorkspace,
    home?: string,
    private host?: HostPaths,
  ) {
    if (home) this.home = realpathSync.native(resolve(home));
    if (host) {
      const real = (dir: string) => {
        try { return realpathSync.native(resolve(dir)); } catch { return resolve(dir); }
      };
      this.host = { home: host.home && real(host.home), protect: (host.protect ?? []).map(real) };
    }
    for (const [name, root] of Object.entries(roots)) {
      // An unmounted grant must not hide projects, receipts or independent
      // workspaces. Never silently grant a replacement after startup.
      if (!validRoot(root)) continue;
      try { this.pins.set(name, identity(root)); } catch { /* unavailable */ }
    }
  }

  get hostPaths() { return !!this.host; }

  list() {
    return { local: Object.keys(this.roots), ssh: Object.keys(this.ssh) };
  }

  // A machine path is not a grant: every use repeats the whole check, and
  // the caller pins the directory identity when it binds a project.
  private hostPath(path: string) {
    if (!this.host) throw new NativeToolError('本机路径仅在机器授权为完全访问时可用');
    const absolute = '/' + path;
    // The agent's own state, in either direction.
    if (this.home && (isWithin(absolute, this.home) || isWithin(this.home, absolute)))
      throw new NativeToolError('本机路径受保护');
    // The account's home directory itself, anything above it, and a
    // directory that holds the machine grant.
    if ((this.host.home && isWithin(this.host.home, absolute)) ||
        this.host.protect?.some(file => isWithin(file, absolute)))
      throw new NativeToolError('本机路径受保护，请绑定具体的项目目录');
    return { absolute, root: '/', pin: undefined };
  }

  locate(ref: Workspace) {
    if (!workspace.safeParse(ref).success) throw new NativeToolError('工作区参数不合法');
    if (isHostWorkspace(ref)) return this.hostPath(ref.path);
    const local = ref.kind === 'local';
    const map = local ? this.roots : this.ssh;
    const root = Object.hasOwn(map, ref.alias) && map[ref.alias];
    if (!root || !validRoot(root))
      throw new NativeToolError('工作区未授权或路径受保护');
    const absolute = join(root, ref.path);
    if (local && this.home && isWithin(absolute, this.home)) throw new NativeToolError('工作区受保护');
    const pin = this.pins.get(ref.alias);
    if (local && (!pin || identity(root) !== pin)) throw new NativeToolError('授权目录已变更');
    return { absolute, root, pin: local ? pin : undefined };
  }

  directory(ref: Workspace) {
    if (ref.kind !== 'local') throw new NativeToolError('需要关联已授权的本地工作区');
    const { absolute } = this.locate(ref);
    if (this.home && isWithin(this.home, absolute)) throw new NativeToolError('工作区包含受保护目录');
    return { absolute, identity: identity(absolute) };
  }

  async inspect(ref: Workspace, offset: number, signal: AbortSignal) {
    // The reader walks a pinned grant. A full-access engine reads the machine itself.
    if (isHostWorkspace(ref)) throw new NativeToolError('本机路径不经此工具读取，请在完全访问的请求中直接使用原生工具');
    const { root, absolute, pin } = this.locate(ref);
    const program = reader(absolute.slice(1).split('/'), offset, pin ? [root.split('/').length - 1, pin] : undefined,
      ref.kind === 'local' && this.home ? identity(this.home) : undefined);
    let result;
    try {
      const raw = await this.read(ref.kind === 'ssh' ? ref.alias : undefined, program, signal);
      result = snapshot.parse(JSON.parse(raw));
    } catch {
      signal.throwIfAborted();
      throw new NativeToolError('工作区读取失败，检查连接、授权和文件类型后可从原偏移重试');
    }
    signal.throwIfAborted();
    if (this.locate(ref).absolute !== absolute) throw new NativeToolError('工作区授权已变更');
    if (result.kind === 'directory') result.entries = result.entries.filter(e =>
      visible(e.name) && !(this.home && ref.kind === 'local' && isWithin(join(absolute, e.name), this.home)));
    return result;
  }
}
