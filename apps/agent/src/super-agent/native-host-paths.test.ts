import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeViewSchema, type LongTaskCommand } from '@trine/core';
import { loadAgentConfig } from '../app/config.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import { NativeDelegation } from './native-delegation.ts';
import type { NativeEngineCall } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';
import type { NativeScope } from './native-tool.ts';
import { NativeWorkspace, type NativeSetup } from './native-workspace.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

type Access = NonNullable<NativeScope['engineAccess']>;

// A synthetic account: its home, the agent's state beside it, one project
// directory and a grant file. Nothing outside the temporary root is touched.
function setup({machine = 'full' as Access} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'native-host-paths-')));
  const trine = join(root,'trine'), home = join(root,'account'), app = join(home,'work','app');
  const grants = join(home,'grants');
  for (const dir of [trine,app,grants]) mkdirSync(dir,{recursive:true});
  writeFileSync(join(grants,'native.json'),'{}');
  const db = new Database(':memory:');
  const reads: string[] = [];
  const projects = new NativeProjects(db,{},{},{
    home:trine,read:async (_alias,program) => { reads.push(program); return '{}'; },
    host:machine === 'full' ? {home,protect:[join(grants,'native.json')]} : undefined,
  });
  cleanup.push(() => { db.close(); rmSync(root,{recursive:true}); });
  const topicId = randomUUID();
  const scope = (engineAccess: Access, projectId?: string): NativeScope => {
    const s: NativeScope = {topicId,owner:'paired',runId:randomUUID(),callId:randomUUID(),projectId,engineAccess,
      readOnly:false,signal:new AbortController().signal,guard() {},bind(id) { s.projectId = id; }};
    return s;
  };
  const tool = (name: string) => projects.tools().find(t => t.name === name)!;
  const ref = (dir: string) => ({kind:'local' as const,alias:'host.local',path:dir.slice(1)});
  function create(dir: string, engineAccess: Access = 'full', title = 'Sample') {
    const s = scope(engineAccess);
    tool('project_create').run({title,workspace:ref(dir)},s);
    return s.projectId!;
  }
  return {root,trine,home,app,grants,db,projects,reads,topicId,scope,tool,ref,create};
}

test('a full-access request binds an existing directory of this machine without any grant entry', () => {
  const f = setup();
  const id = f.create(f.app);
  expect(f.projects.cwd(id)).toBe(f.app);
  expect(f.projects.directory(id)).toBe(f.app);
  expect(f.projects.project(id).workspace).toEqual({kind:'local',alias:'host.local',path:f.app.slice(1)});

  // The binding travels in the shape an older client already parses.
  const controller = new NativeController(f.db,{
    policy:NativePolicySchema.parse({version:2,pairedAccess:true,engines:[codex]}),
    engine:{quota:() => 'available',run:async () => ({text:'unused'})},
    tools:f.projects.tools(),projects:() => f.projects.list(),enabled:() => true,
    library:(project,query) => f.projects.library(project,query),
  });
  try {
    const view = NativeViewSchema.parse(controller.handle(
      {type:'view',topicId:f.topicId,projectId:id,library:{tasksAt:0,notesAt:0}},'paired',() => true));
    expect(view.library?.workspace).toEqual(f.ref(f.app));
  } finally { controller.close(); }

  // A managed worktree is a project directory, its container is not.
  const worktree = join(f.app,'.claude','worktrees','feature');
  mkdirSync(worktree,{recursive:true});
  f.tool('project_edit').run({revision:1,workspace:f.ref(worktree)},f.scope('full',id));
  expect(f.projects.cwd(id)).toBe(worktree);
  expect(() => f.tool('project_edit').run({revision:2,workspace:f.ref(join(f.app,'.claude'))},f.scope('full',id))).toThrow();
  expect(f.projects.cwd(id)).toBe(worktree);

  // A project without a directory has no place of its own.
  const plain = f.scope('full');
  f.tool('project_create').run({title:'Notes only'},plain);
  expect(f.projects.cwd(plain.projectId!)).toBeUndefined();
});

test('protected and unreal machine paths are refused', () => {
  const f = setup();
  const inside = join(f.trine,'state');
  const file = join(f.home,'work','notes.txt');
  const link = join(f.home,'work','link');
  mkdirSync(inside);
  writeFileSync(file,'synthetic');
  symlinkSync(f.app,link);
  const hidden = ['.ssh','.claude','.codex','.gemini','.margin','.git','.aws','.env'].map(name => {
    const dir = join(f.home,name);
    mkdirSync(dir);
    return dir;
  });
  const refused = [
    f.home,                      // the account's home itself
    f.root,                      // anything above it
    f.trine, inside,             // the agent's own state
    f.grants,                    // holds the machine grant
    ...hidden,                   // credential and agent configuration directories
    join(hidden[0]!,'keys'),
    link,                        // not the real path
    file,                        // not a directory
    join(f.home,'work','missing'),
    '/proc/1', '/sys', '/dev',
    f.app + '/../app', f.app + '/', f.app + '//src', '/',
  ];
  for (const dir of refused) {
    expect(() => f.create(dir),dir.replace(f.root,'')).toThrow();
  }
  expect(f.projects.list()).toEqual([]);
  // A path that leaves a harmless prefix is judged where it ends.
  expect(() => f.tool('project_create').run({title:'Sample',workspace:{kind:'local',alias:'host.local',path:''}},f.scope('full'))).toThrow();
});

test('a request narrowed to restricted access cannot create or move a machine path binding', () => {
  const f = setup();
  for (const access of ['restricted',undefined] as const) {
    const s = f.scope('full');
    s.engineAccess = access;
    expect(() => f.tool('project_create').run({title:'Sample',workspace:f.ref(f.app)},s)).toThrow('完全访问');
    expect(() => f.tool('project_create').preview!({title:'Sample',workspace:f.ref(f.app)},s)).toThrow('完全访问');
  }
  // Nor attach one to a project that was created without a directory.
  const plain = f.scope('restricted');
  f.tool('project_create').run({title:'Plain'},plain);
  expect(() => f.tool('project_edit').run({revision:1,workspace:f.ref(f.app)},f.scope('restricted',plain.projectId)))
    .toThrow('完全访问');
  expect(f.projects.project(plain.projectId!).workspace).toBeNull();

  const id = f.create(f.app);
  const other = join(f.home,'work','other');
  mkdirSync(other);
  expect(() => f.tool('project_edit').run({revision:1,workspace:f.ref(other)},f.scope('restricted',id))).toThrow('完全访问');
  expect(() => f.tool('project_edit').preview!({revision:1,workspace:f.ref(other)},f.scope('restricted',id))).toThrow('完全访问');
  // Other fields of an already bound project stay editable.
  f.tool('project_edit').run({revision:1,title:'Renamed'},f.scope('restricted',id));
  expect(f.projects.project(id)).toMatchObject({title:'Renamed',revision:2,workspace:f.ref(f.app)});
  expect(f.projects.cwd(id)).toBe(f.app);
});

test('machine paths need a full-access grant and never pass through the workspace reader', async () => {
  const narrow = setup({machine:'restricted'});
  expect(() => narrow.create(narrow.app)).toThrow('机器授权为完全访问');
  expect(narrow.tool('project_create').description).not.toContain('host.local');

  const f = setup();
  expect(f.tool('project_create').description).toContain('host.local');
  const id = f.create(f.app);
  await expect(async () => f.tool('workspace_read').run({alias:'host.local',path:f.app.slice(1)},f.scope('full',id)))
    .toThrow('原生工具');
  expect(f.reads).toEqual([]);
  expect(f.projects.tools().find(t => t.name === 'workspace_list')!.run({},f.scope('full',id)))
    .toEqual({local:[],ssh:[]});
});

test('a bound directory that was replaced or removed is an error, not a reason to run elsewhere', () => {
  const f = setup();
  const id = f.create(f.app);
  renameSync(f.app,f.app + '-moved');
  expect(() => f.projects.cwd(id)).toThrow();
  mkdirSync(f.app);
  expect(() => f.projects.cwd(id)).toThrow('项目目录已变更');
  rmSync(f.app,{recursive:true});
  renameSync(f.app + '-moved',f.app);
  expect(f.projects.cwd(id)).toBe(f.app);
});

test('the assembled controller binds a machine path under a full grant only and then works inside it', async () => {
  for (const engineAccess of ['full','restricted'] as const) {
    const f = setup();
    const path = join(f.grants,'native.json');
    writeFileSync(path,JSON.stringify({version:2,pairedAccess:true,engines:[codex],engineAccess,
      workdir:join(f.home,'work')}));
    chmodSync(path,0o600);
    const config = loadAgentConfig(['--server','http://localhost','--home',f.trine],
      {TRINE_SUPER_NATIVE:path,TRINE_ENGINES:'codex'});
    const calls: NativeEngineCall[] = [];
    const receipts: {tool:string;ok:boolean;value?:unknown}[] = [];
    const target = {dir:f.app};
    const workspace = new NativeWorkspace({
      machine:'synthetic',config,available:() => true,host:{home:f.home,env:{}},
      router:{nativeTask:async () => ({ok:false,error:'unused'})} as unknown as NativeSetup['router'],
      engine:{quota:() => 'available',async run(call) {
        calls.push(call);
        call.bind(call.sessionId ?? randomUUID());
        const input = prompt(call);
        if (input.untrustedReceipt) { receipts.push(input.untrustedReceipt); return {text:'done'}; }
        return input.userRequest === 'bind' ? tool(call,'bind','project_create',
          {title:'Sample '+target.dir.split('/').at(-1),workspace:f.ref(target.dir)})
          : {text:'done'};
      }},
    },randomUUID(),() => true);
    cleanup.push(() => workspace.close());
    const {controller} = workspace;
    const send = async (text: string, topicId: string, projectId?: string) => {
      const {revision} = controller.handle({type:'view',topicId,chat:true},'paired',() => true);
      controller.handle({type:'send',chat:true,topicId,projectId,controller:codex,revision,text,workers:[],
        access:'auto',engineAccess,commandId:randomUUID(),expires:Date.now()+20000},'paired',() => true);
      await until(() => !controller.busy);
      return controller.handle({type:'view',topicId,chat:true},'paired',() => true);
    };
    const bound = await send('bind',f.topicId);
    if (engineAccess === 'restricted') {
      expect(receipts[0]).toMatchObject({tool:'project_create',ok:false});
      expect(String(receipts[0]!.value)).toContain('完全访问');
      expect(bound.projectId).toBeUndefined();
      continue;
    }
    expect(receipts[0]).toMatchObject({tool:'project_create',ok:true});
    expect(bound.projectId).toBeString();
    // Before the binding the turn ran in its own directory, afterwards in the project.
    expect(calls[0]!.cwd).toBeUndefined();
    expect(calls[0]!.workDir).toStartWith('groups/');
    expect(calls[1]).toMatchObject({cwd:f.app});
    calls.length = 0;
    await send('work',f.topicId,bound.projectId);
    expect(calls[0]).toMatchObject({cwd:f.app,access:'full'});

    // The directory that holds this very grant cannot become a project.
    target.dir = f.grants;
    receipts.length = 0;
    await send('bind',randomUUID());
    expect(receipts[0]).toMatchObject({tool:'project_create',ok:false,value:'本机路径受保护，请绑定具体的项目目录'});
  }
});

test('a long task on a machine path starts only from a full-access request', async () => {
  const f = setup();
  const id = f.create(f.app);
  const commands: {cmd:LongTaskCommand;cwd?:string}[] = [];
  const delegation = new NativeDelegation(f.db,f.projects,{
    enabled:() => true,maxMinutes:15,tokenBudget:4000,read:() => undefined,
    async command(cmd,_owner,cwd,guard) {
      commands.push({cmd,cwd});
      guard(randomUUID());
      throw Error('reply dropped');
    },
  });
  const {task} = f.tool('task_create').run({title:'Deliverable',objective:'Write the agreed sample.'},
    f.scope('full',id)) as {task:{id:string;revision:number}};
  const start = delegation.tools().find(t => t.name === 'long_start')!;
  const input = {taskId:task.id,taskRevision:task.revision};
  for (const access of ['restricted',undefined] as const) {
    const s = f.scope('full',id);
    s.engineAccess = access;
    expect(() => start.preview!(input,s)).toThrow('完全访问');
    await expect(async () => start.run(input,s)).toThrow('完全访问');
  }
  expect(commands).toEqual([]);
  expect(delegation.list(f.topicId,id)).toEqual([]);

  expect(start.preview!(input,f.scope('full',id))).toMatchObject({engine:'codex',project:{workspace:f.ref(f.app)}});
  const started = await start.run(input,f.scope('full',id)) as {status:string;sessionId?:string};
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({cwd:f.app,cmd:{action:'start',expectedCwd:f.app}});
  expect(started.sessionId).toBeString();
});
