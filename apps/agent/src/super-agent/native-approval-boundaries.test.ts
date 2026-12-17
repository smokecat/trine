import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { NativeOperation } from '@trine/core';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import { NativeProjects } from './native-project.ts';
import type { NativeTool } from './native-tool.ts';

function fixture() {
  const db = new Database(':memory:');
  const projects = new NativeProjects(db,{},{});
  const topicId = randomUUID();
  const state = {valid:true,revision:1,reads:0,writes:0,dispatches:0,mutation:''};
  let target = 'project_create';
  let args:Record<string,unknown> = {};
  let previews = 0;
  const probe:NativeTool = {
    name:'probe',effect:'write',description:'',
    preview(input,scope) {
      if (++previews === 2) {
        if (state.mutation === 'revoke') state.valid = false;
        if (state.mutation === 'revision') state.revision++;
        if (state.mutation === 'scope') scope.projectId = randomUUID();
      }
      if (state.mutation === 'args') (input as {key:string}).key = 'different';
      return {same:true};
    },
    run() { return ++state.writes; },
  };
  const tools = projects.tools();
  const create = tools.find(t => t.name === 'project_create')!;
  const run = create.run;
  create.run = (input,scope) => { state.dispatches++; return run(input,scope); };
  const service = new NativeController(db,{
    policy:NativePolicySchema.parse({version:1,pairedAccess:true,engines:[codex],confirm:['write']}),
    enabled:() => true,projects:() => projects.list(),tools:[...tools,probe],
    revision:id => state.mutation === 'revision' ? state.revision : projects.project(id).revision,
    engine:{quota:() => 'available',async run(call) {
      return prompt(call).untrustedReceipt ? {text:'done'} : tool(call,'one',target,args);
    }},
  });
  const handle = (op:NativeOperation) => service.handle(op,'desktop',() => state.valid);
  return {
    db,projects,state,
    // Replace only the directory identity reader. No filesystem or network access.
    identities(sequence:string) {
      const {spaces} = projects as unknown as {spaces:{directory:()=>unknown}};
      spaces.directory = () => {
        const identity = sequence[state.reads++] ?? 'unexpected';
        if (state.reads === 2 && state.mutation === 'revoke') state.valid = false;
        return {absolute:'synthetic',identity};
      };
    },
    async request(name:string,fields:Record<string,unknown>,projectId?:string,answer = true) {
      target = name;
      args = fields;
      const view = () => handle({type:'view',topicId,projectId});
      const change = () => ({topicId,projectId,revision:view().revision,commandId:randomUUID(),expires:Date.now()+30000});
      const start = handle({...change(),type:'send',text:name,controller:codex,workers:[],access:'confirm'});
      await until(() => !!view().run?.pending || !service.busy);
      const pending = view().run!.pending;
      if (state.mutation === 'args') {
        expect(pending).toBeUndefined();
        expect(view().events.some(e => e.text.includes('预览期间调用参数已变化'))).toBeTrue();
        return {id:start.run!.id,preview:undefined};
      }
      if (!pending) throw Error('missing approval');
      handle({...change(),type:'answer',runId:start.run!.id,ticket:pending.ticket,answer});
      await until(() => !service.busy);
      return {id:start.run!.id,preview:JSON.parse(pending.question).preview};
    },
    [Symbol.dispose]() { service.close(); db.close(); },
  };
}

const workspace = {kind:'local',alias:'demo',path:'sample'};
for (const action of ['project_create','project_edit']) {
  for (const sequence of ['AAA','AB','AAB','deny']) {
    test(action+' pins the approved identity only: '+sequence,async () => {
      using f = fixture();
      if (action === 'project_edit') await f.request('project_create',{title:'seed'});
      const id = f.projects.list()[0]?.id;
      f.identities(sequence === 'deny' ? 'A' : sequence);
      const {preview,id:runId} = await f.request(action,{title:'target',workspace,...(id && {revision:1})},id,sequence !== 'deny');
      const rows = f.db.query('SELECT name,pin FROM native_project_entries').all();
      const changed = sequence === 'AAA';
      expect(rows).toEqual(changed ? [{name:'target',pin:preview.workspaceFingerprint}] : id ? [{name:'seed',pin:null}] : []);
      const calls = f.db.query<{result:string},[string]>('SELECT result FROM native_calls WHERE id=?').all(runId+':one');
      expect(calls).toHaveLength(sequence === 'deny' || sequence === 'AB' ? 0 : 1);
      if (calls.length) expect(JSON.parse(calls[0]!.result).ok).toBe(changed);
      expect(f.db.query('SELECT id FROM native_project_history WHERE run=?').all(runId)).toHaveLength(changed ? 1 : 0);
      expect(f.state.reads).toBe(sequence === 'deny' ? 1 : sequence.length);
      if (id) expect(f.projects.project(id).revision).toBe(changed ? 2 : 1);
    });
  }
}

test('editing a title checks the inherited pin once and unbinding needs no directory',async () => {
  using f = fixture();
  f.identities('AAAAAA');
  const {preview} = await f.request('project_create',{title:'seed',workspace});
  const id = f.projects.list()[0]!.id;
  await f.request('project_edit',{title:'renamed',revision:1},id);
  expect(f.db.query('SELECT name,pin FROM native_project_entries').get())
    .toEqual({name:'renamed',pin:preview.workspaceFingerprint});
  await f.request('project_edit',{workspace:null,revision:2},id);
  expect(f.projects.project(id).workspace).toBeNull();
  expect(f.state.reads).toBe(6);
});

for (const mutation of ['revoke','revision','scope','args','create-revoke']) {
  test('preview change before claim: '+mutation,async () => {
    using f = fixture();
    if (mutation === 'revision') await f.request('project_create',{title:'seed'});
    const id = f.projects.list()[0]?.id;
    const create = mutation === 'create-revoke';
    f.state.mutation = create ? 'revoke' : mutation;
    f.identities('AAA');
    const result = create ? await f.request('project_create',{title:'target',workspace})
      : await f.request('probe',{key:'original'},id);
    const claims = f.db.query('SELECT result FROM native_calls WHERE id=?').all(result.id+':one');
    expect({claims,writes:f.state.writes,dispatched:f.state.dispatches}).toEqual({claims:[],writes:0,dispatched:id ? 1 : 0});
    expect(f.projects.list()).toHaveLength(id ? 1 : 0);
  });
}
