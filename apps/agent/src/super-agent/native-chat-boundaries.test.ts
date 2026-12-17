import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngine } from './native-engine.ts';
import { NativeProjects, type NativeFeed } from './native-project.ts';
import type { NativeScope } from './native-tool.ts';

const oldSource = {name:'report',identity:'first'};
const newSource = {...oldSource,identity:'next',description:'new scope'};

function project(run: NativeEngine['run'], confirm:string[] = [], kind:'ssh'|'local' = 'local') {
  const db = new Database(':memory:');
  const root = realpathSync(mkdtempSync(join(tmpdir(),'chat-scope-')));
  const roots = {demo:root};
  const ssh = {lab:'/example/synthetic'};
  const feeds: NativeFeed[] = [];
  let reads = 0;
  const projects = new NativeProjects(db,roots,ssh,{feeds,async read() {
    reads++;
    return JSON.stringify({kind:'file',text:'first-source-value'});
  }});
  const tools = projects.tools();
  const scope: NativeScope = {
    topicId:randomUUID(),owner:'paired',runId:randomUUID(),callId:'create',
    signal:new AbortController().signal,readOnly:false,guard() {},bind(id) { scope.projectId=id; },
  };
  tools.find(t => t.name === 'project_create')!.run({
    title:'Example',sources:[{...oldSource,description:'sample'}],
  },scope);
  const projectId = scope.projectId!;
  feeds.push({projectId,...oldSource,location:{kind,alias:kind === 'ssh' ? 'lab' : 'demo',path:'data'}});
  const policy = NativePolicySchema.parse({version:2,pairedAccess:true,engines:[codex],feeds,roots,ssh,confirm});
  const service = new NativeController(db,{
    policy,projects:() => projects.list(),context:(id,query) => projects.context(id,query),tools,
    engine:{quota:() => 'available',run},enabled:() => true,
  });
  const topicId = randomUUID();
  const view = () => service.handle({type:'view',chat:true,topicId},'paired',() => true);
  return {
    view,projects,projectId,reads:() => reads,idle:() => until(() => !service.busy),
    send(text:string) {
      service.handle({type:'send',chat:true,topicId,projectId,text,controller:codex,
        workers:[],access:'auto',engineAccess:'restricted',revision:view().revision,
        commandId:randomUUID(),expires:Date.now()+30000},'paired',() => true);
    },
    changeSource() {
      tools.find(t => t.name === 'project_edit')!.run({revision:1,sources:[newSource]},
        {...scope,runId:randomUUID(),callId:'edit'});
    },
    [Symbol.dispose]() { service.close(); db.close(); rmSync(root,{recursive:true}); },
  };
}

for (const [kind,rule] of [['local','workspace_read'],['ssh','ssh_read']] as const) {
  test('a project source honors the underlying ' + rule + ' confirmation', async () => {
    using f = project(async call => prompt(call).untrustedReceipt ? {text:'done'} :
      tool(call,'read','source_read',oldSource),[rule],kind);
    f.send('read my report');
    await until(() => f.reads() > 0 || !!f.view().run?.pending || f.view().run?.status === 'blocked');
    expect(f.reads()).toBe(0);
    expect(f.view().run?.pending?.kind).toBe('approval');
  });
}

test('replacing a source does not disclose earlier tool material to the new identity', async () => {
  const calls:string[] = [];
  using f = project(async call => {
    calls.push(call.prompt);
    call.bind(call.sessionId ?? randomUUID());
    if (calls.length === 1) return tool(call,'read','source_read',oldSource);
    if (calls.length === 2) return tool(call,'edit','project_edit',{revision:1,sources:[newSource]});
    return {text:'done'};
  });
  f.send('switch the feed');
  await f.idle();
  expect(f.reads()).toBe(1);
  expect(f.projects.project(f.projectId).revision).toBe(2);
  f.send('check the new project');
  await f.idle();
  expect(calls.slice(2).join('')).not.toContain('first-source-value');
});

test('a revision change in a parallel topic fences a pending model before its next write', async () => {
  const gate = Promise.withResolvers<void>();
  using f = project(async call => {
    await gate.promise;
    if (prompt(call).untrustedReceipt) return {text:'done'};
    return tool(call,'old','memory_save',{kind:'note',title:'result',source:'first',text:'stale value'});
  });
  f.send('save prior results');
  f.changeSource();
  gate.resolve();
  await f.idle();
  expect(f.projects.context(f.projectId,'result').memory).toEqual([]);
});
