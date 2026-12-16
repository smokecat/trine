import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resources } from './resources.ts';

test('untracked handoffs stay scoped to the approved checkout and skills load on demand', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
  const db = new Database(':memory:');
  try {
    const roots = ['one','two'].map(name => join(dir,name));
    for (const root of roots) {
      mkdirSync(join(root,'.git'), { recursive:true });
      writeFileSync(join(root,'.git/config'), '[marginalia]\n dir = .private\n');
      mkdirSync(join(root,'.private/tasks/demo'), { recursive:true });
      writeFileSync(join(root,'.private/tasks/demo/README.md'), 'hidden\n## 接续指引\n' + root + '\n## End\nhidden');
      mkdirSync(join(root,'.agents/skills/check'), {recursive:true});
      writeFileSync(join(root,'.agents/skills/check/SKILL.md'), 'selected');
    }
    const read = resources(db, roots);
    for (const root of roots) {
      expect(read({kind:'handoff', root, name:'demo'}).text).toBe(root);
      expect(read({kind:'index',root}).items).toContain('.agents/skills/check/SKILL.md');
    }
    const root = roots[0]!;
    symlinkSync(roots[1]!, join(root,'escape'));
    for (const name of ['escape/.private/tasks/demo/README.md','../two/.private/tasks/demo/README.md'])
      expect(() => read({kind:'document',root,name})).toThrow();
    expect(() => read({kind:'handoff',root:dir,name:'demo'})).toThrow();
  } finally { db.close(); rmSync(dir,{recursive:true}); }
});

test('two editors cannot overwrite each other or publish a stale draft', () => {
  const db = new Database(':memory:');
  const edit = resources(db, []);
  const draft = {kind:'save', space:'notes', name:'plan', text:'first', version:0} as const;
  expect(edit(draft).version).toBe(1);
  expect(() => edit({...draft,text:'other'})).toThrow();
  expect(edit({...draft,space:'second'}).version).toBe(1);
  expect(resources(db, [])({kind:'note',space:'notes',name:'plan'}).text).toBe('first');
  db.close();
});

test('linked checkout must point back and both directories need independent approval', () => {
  const dir = mkdtempSync(join(tmpdir(),'linked-'));
  const db = new Database(':memory:');
  try {
    const main = join(dir,'main'), root = join(dir,'linked');
    const admin = join(main,'.git/worktrees/linked');
    mkdirSync(admin,{recursive:true});
    mkdirSync(root);
    mkdirSync(join(main,'.margin/tasks/example'),{recursive:true});
    writeFileSync(join(main,'.margin/tasks/example/README.md'),'## 接续指引\ncontinue');
    writeFileSync(join(root,'.git'),'gitdir: '+admin);
    writeFileSync(join(admin,'commondir'),'../..');
    writeFileSync(join(admin,'gitdir'),join(root,'.git'));
    const op = {kind:'handoff',root,name:'example'} as const;
    expect(() => resources(db,[root])(op)).toThrow();
    const load = resources(db,[root,main]);
    expect(load(op).text).toBe('continue');
    expect(load(op).identity).not.toBe(load({...op,root:main}).identity);
    writeFileSync(join(admin,'gitdir'),join(main,'.git'));
    expect(() => load(op)).toThrow();
  } finally { db.close(); rmSync(dir,{recursive:true}); }
});
