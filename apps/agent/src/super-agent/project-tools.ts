import { execFile } from 'node:child_process';
import type { Database } from 'bun:sqlite';
import { ResourceNameSchema } from '@trine/core/protocol';
import { z } from 'zod';
import type { resources } from './resources.ts';

export const remoteGrant = z.strictObject({
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/),
  space: ResourceNameSchema,
  root: z.string().regex(/^\/[^\0\r\n]+$/).max(1024),
  files: z.array(z.string().max(256).refine(path =>
    path.split('/').every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part))
  )).min(1).max(8),
  shareWithPlanner: z.literal(true),
});
type Grant = z.infer<typeof remoteGrant>;

// Only operator-pinned paths cross this boundary. Open each component relative
// to the previous directory descriptor without following symlinks.
export function snapshotScript(grant: Grant) {
  return `import os, stat, json
root, files = json.loads(${JSON.stringify(JSON.stringify([grant.root, grant.files]))})
if os.path.realpath(root) != root: raise ValueError()
directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
base = os.open(root, directory)
result = {}
for path in files:
    parts = path.split('/')
    parent = os.dup(base)
    for part in parts[:-1]:
        child = os.open(part, directory, dir_fd=parent)
        os.close(parent)
        parent = child
    fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1: raise ValueError()
    with os.fdopen(fd, 'rb') as f:
        data = f.read(4097)
        result[path] = dict(excerpt=data[:4096].decode('utf8','replace'), truncated=len(data)>4096)
    os.close(parent)
print(json.dumps(result,ensure_ascii=False))
`;
}

function snapshot(grant: Grant, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
      '-oClearAllForwardings=yes', '-oForwardAgent=no', '-oConnectTimeout=8',
      grant.host, 'python3 -I -S -'], { timeout: 20000, maxBuffer: 65536, signal },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', reject).end(snapshotScript(grant));
  });
}

export function projectTools(db: Database, library: ReturnType<typeof resources>, grants: Grant[],
  guard: () => void, read = snapshot) {
  return {
    ensure(space: string) {
      ResourceNameSchema.parse(space);
      guard();
      return db.transaction(() => {
        if (db.query('SELECT 1 FROM space_notes WHERE space=? LIMIT 1').get(space))
          return '项目空间已存在，保留原文档 · ' + space;
        const saved = library({ kind: 'save', space, name: 'README', version: 0, text: '# ' + space });
        if (saved.version !== 1) throw Error('Missing project receipt');
        return '已创建项目空间 · ' + space + '（README v1）';
      }).immediate();
    },
    async inspect(space: string, host: string, signal: AbortSignal) {
      const grant = grants.find(g => g.space === space && g.host === host);
      if (!grant) return;
      guard();
      const raw = await read(grant, signal);
      guard();
      const files = z.record(z.string(), z.strictObject({
        excerpt: z.string().max(4096), truncated: z.boolean(),
      })).parse(JSON.parse(raw));
      if (Object.keys(files).length !== grant.files.length ||
        !grant.files.every(name => Object.hasOwn(files, name))) throw Error('Invalid snapshot');
      return files;
    },
  };
}
export type ProjectTools = ReturnType<typeof projectTools>;
