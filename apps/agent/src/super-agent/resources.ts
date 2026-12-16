import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ResourceOperationSchema, ResourceResultSchema, type ResourceOperation, type ResourceResult } from '@trine/core/protocol';

function check(value: unknown): asserts value {
  if (!value) throw Error('Unavailable workspace resource');
}

// Pin the resolved object, including explicitly configured aliases to global rules.
function identity(path: string) {
  const s = lstatSync(path);
  return [s.dev, s.ino].join('-');
}
function read(path: string) {
  check(realpathSync.native(path) === path && lstatSync(path).isFile());
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const before = fstatSync(fd);
    check(before.isFile() && before.size <= 65536 && before.nlink === 1 &&
      realpathSync.native('/proc/self/fd/' + fd) === path);
    const bytes = Buffer.alloc(before.size + 1);
    const n = readSync(fd, bytes);
    const after = fstatSync(fd);
    check(n === before.size && before.ctimeMs === after.ctimeMs && before.size === after.size);
    const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,n));
    check(!text.includes('\0'));
    return text;
  } finally { closeSync(fd); }
}

function privateDir(root: string) {
  const path = join(root,'.git/config');
  if (!lstatSync(path,{throwIfNoEntry:false})) return '.margin';
  const result = Bun.spawnSync(['/usr/bin/git','config','--no-includes','--file','-','--get-all','marginalia.dir'],
    {cwd:'/', stdin:Buffer.from(read(path)), env:{HOME:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'},timeout:1000});
  if (result.exitCode === 1) return '.margin';
  const name = result.stdout.toString().replace(/\n$/, '');
  check(result.exitCode === 0 && /^[.\w-]+$/.test(name) && !['.','..','.git'].includes(name));
  return name;
}

export function resources(db: Database, allowed: string[]) {
  const roots = new Map<string,string>();
  for (const value of allowed) {
    const root = realpathSync.native(value);
    check(value === root && root !== '/' && (lstatSync(root).isDirectory() || root.endsWith('.md')));
    roots.set(root, identity(root));
  }
  db.exec(`CREATE TABLE IF NOT EXISTS space_notes(space TEXT, name TEXT, version INTEGER, body TEXT NOT NULL,
    PRIMARY KEY(space,name,version))`);
  function verify(path: string) {
    check(roots.has(path) && realpathSync.native(path) === path && roots.get(path) === identity(path));
  }
  function resolve(op: ResourceOperation): ResourceResult {
    if (op.kind === 'catalog') {
      const notes = db.query<{key:string},[]>(`SELECT DISTINCT space||'/'||name AS key FROM space_notes ORDER BY key LIMIT 256`).all();
      return { items:[...roots.keys()], notes:notes.map(row => row.key) };
    }
    if (op.kind === 'stop') throw Error('No live turn');
    if (op.kind === 'note' || op.kind === 'save') {
      const {space,name} = op;
      const current = db.query<{version:number,text:string},[string,string]>(
        'SELECT version,body AS text FROM space_notes WHERE space=? AND name=? ORDER BY version DESC LIMIT 1'
      ).get(space,name) ?? {version:0,text:''};
      if (op.kind === 'note') return current;
      check(op.version === current.version && op.text.trim());
      // The unique key arbitrates simultaneous writers even across connections.
      db.run('INSERT INTO space_notes VALUES(?,?,?,?)',[space,name,current.version+1,op.text]);
      return {version:current.version+1,text:op.text};
    }
    const {root} = op;
    verify(root);
    const id = createHash('sha256').update(roots.get(root)!).digest('hex').slice(0,12);
    if (lstatSync(root).isFile()) {
      check(op.kind === 'index');
      const text = read(root);
      verify(root);
      return {identity:id,text};
    }
    if (op.kind === 'index') {
      const items = ['AGENTS.md','CLAUDE.md','GEMINI.md'].filter(name => lstatSync(join(root,name),{throwIfNoEntry:false})?.isFile());
      for (const base of basename(root) === 'skills' ? [''] : ['.agents/skills','.claude/skills','.codex/skills','.gemini/skills','skills']) {
        const path = join(root,base);
        if (!lstatSync(path,{throwIfNoEntry:false})?.isDirectory() || realpathSync.native(path) !== path) continue;
        for (const entry of readdirSync(path,{withFileTypes:true})) {
          if (entry.isDirectory() && lstatSync(join(path,entry.name,'SKILL.md'),{throwIfNoEntry:false})?.isFile())
            items.push(join(base,entry.name,'SKILL.md'));
        }
      }
      verify(root);
      return {identity:id,items};
    }
    let file: string;
    if (op.kind === 'handoff') {
      let main = root;
      const git = join(root,'.git');
      if (lstatSync(git,{throwIfNoEntry:false})?.isFile()) {
        const match = /^gitdir: (\/[^\r\n]+)\/\.git\/worktrees\/([\w.-]+)\r?\n?$/.exec(read(git));
        check(match && !['.','..'].includes(match[2]!));
        main = match[1]!;
        verify(main);
        const admin = join(main,'.git/worktrees',match[2]!);
        check(read(join(admin,'gitdir')).trimEnd() === git && read(join(admin,'commondir')).trimEnd() === '../..');
      }
      file = join(main,privateDir(main),'tasks',op.name,'README.md');
    } else {
      check(op.name.endsWith('.md') && op.name.split('/').every(p => p && !['.','..','.git'].includes(p)));
      file = join(root,op.name);
    }
    let text = read(file);
    if (op.kind === 'handoff') {
      const parts = text.split(/^##[ \t]+接续指引[ \t]*\r?$/m);
      check(parts.length === 2);
      text = parts[1]!.split(/^#{1,2}\s/m)[0]!.trim();
      check(text);
    }
    verify(root);
    return {identity:id,text};
  }
  return (op: ResourceOperation) => ResourceResultSchema.parse(resolve(ResourceOperationSchema.parse(op)));
}
