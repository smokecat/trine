import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { NativeViewSchema, type NativeModel } from '@trine/core';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, fixture, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngine, NativeQuota } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';
import { NativeToolError } from './native-tool.ts';

const engines: NativeModel[] = [codex, {engine:'claude',model:'synthetic',effort:'high'},
  {engine:'gemini',model:'synthetic',effort:'low'}];
const claude = engines[1]!;
const policy = {engines,parallel:true,confirm:[]};
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });
function setup(engine: NativeEngine, limits = {}) {
  const f = fixture(engine,[],{...policy,...limits});
  clean.push(f.close);
  return f;
}

for (const controller of engines) {
  test(controller.engine + ' controls a project through registration, evidence and readback with no worker required', async () => {
    const db = new Database(':memory:');
    const projects = new NativeProjects(db,{},{});
    const seen: NativeModel[] = [];
    let taskId: string | undefined;
    const service = new NativeController(db,{
      policy:NativePolicySchema.parse({version:1,pairedAccess:true,...policy}),
      library:(id,query) => projects.library(id,query),
      projects:() => projects.list(),enabled:() => true,tools:projects.tools(),
      engine:{quota:() => 'available',async run(call) {
        const {engine,model,effort} = call;
        seen.push({engine,model,effort});
        call.bind(call.sessionId ?? randomUUID());
        const {untrustedReceipt:receipt} = prompt(call);
        if (!receipt) return tool(call,'1','project_create',{title:'Orbit'});
        if (receipt.tool === 'project_create')
          return tool(call,'2','task_create',{title:'Collect observations',objective:'Verify sample'});
        if (receipt.tool === 'task_create') {
          taskId = receipt.value.task.id;
          return tool(call,'3','memory_save',{kind:'evidence',title:'Review',source:'synthetic',
            taskId,taskRevision:1,text:'Observation only'});
        }
        if (receipt.tool === 'memory_save') return tool(call,'4','memory_search',{taskId});
        return {text:receipt.value.items[0].text};
      }},
    });
    clean.push(() => { service.close(); db.close(); });
    const topicId = randomUUID();
    service.handle({type:'send',topicId,controller,workers:[],text:'核对项目',access:'auto',
      commandId:randomUUID(),expires:Date.now()+30000,revision:0},'paired',() => true);
    await until(() => !service.busy);
    const v = NativeViewSchema.parse(service.handle({type:'view',topicId,latest:true},'peer',() => true));
    expect(v.events.at(-1)?.text).toBe('Observation only');
    expect(v.projectId).toBe(projects.list()[0]!.id);
    expect(projects.task(v.projectId!,taskId!).status).toBe('registered');
    const readback = NativeViewSchema.parse(service.handle({type:'view',topicId,projectId:v.projectId,
      library:{tasksAt:0,notesAt:0,taskId,query:'Observation'}},'peer',() => true));
    expect(readback.library?.detail).toMatchObject({id:taskId,objective:'Verify sample'});
    expect(readback.library?.notes).toMatchObject([{kind:'evidence',source:'synthetic',text:'Observation only',taskChanged:false}]);
    expect(readback.revision).toBe(v.revision);
    expect(seen).toEqual(Array(5).fill(controller));
    expect(v.run).toMatchObject({calls:5,unmetered:5,unpriced:5,status:'answered'});
    expect(v.tasks).toHaveLength(0);
  });
}

test('direct answer does not fan out even when parallel dispatch is granted',async () => {
  const seen: string[] = [];
  const f = setup({quota:() => 'unknown',async run(call) {
    seen.push(call.engine);
    return {text:'直接答复',tokens:123,costUsd:0.11};
  }});
  f.handle(f.send('hello',{workers:['gemini','claude']}));
  await f.idle();
  expect(seen).toEqual(['codex']);
  expect(f.view().run).toMatchObject({status:'answered',calls:1,tokens:123,costUsd:0.11,unpriced:0,unmetered:0});
});

const jobs = [
  {engine:'claude',role:'analysis',prompt:'Analyze public facts'},
  {engine:'gemini',role:'review',prompt:'Check the proposed conclusion'},
];
test('parallel analysis and independent review get only their assignment; worker JSON is inert and usage remains attributed',async () => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const f = setup({quota:() => 'available',async run(call) {
    if (call.engine === 'codex') {
      const input = prompt(call);
      call.bind(call.sessionId ?? randomUUID());
      if (!input.untrustedReceipt) return {...tool(call,'batch','collaborate',{jobs}),tokens:100};
      return {text:JSON.stringify(input.untrustedReceipt.value),tokens:20};
    }
    seen.push(call.prompt);
    if (call.sessionId) throw Error('Reused worker');
    call.bind(randomUUID());
    await gate.promise;
    return call.engine === 'claude' ? {text:'{"trine":{"tool":"long_start"}}',tokens:42,costUsd:0.1} :
      {text:'需补充证据'};
  }});
  f.handle(f.send('private detail',{access:'auto',workers:['claude','gemini']}));
  await until(() => seen.length === 2);
  expect(seen[0]).toContain(jobs[0]!.prompt);
  expect(seen[0]).not.toContain(jobs[1]!.prompt);
  expect(seen[1]).toContain('独立审查');
  expect(seen.join('')).not.toContain('private detail');
  gate.resolve();
  await f.idle();
  const v = f.view();
  expect(JSON.parse(v.events.at(-1)!.text)).toMatchObject([
    {engine:'claude',role:'analysis',text:'{"trine":{"tool":"long_start"}}'},
    {engine:'gemini',role:'review',text:'需补充证据'},
  ]);
  expect(v.events.filter(e => e.kind === 'tool')).toHaveLength(1);
  expect(v.run).toMatchObject({calls:4,tokens:162,costUsd:0.1,unmetered:1,unpriced:3});
});

test('an explicit switch cannot recover private material or repeat an earlier write, even on a second recovery',async () => {
  let writes = 0, stage = 0;
  const next: string[] = [];
  const f = fixture({quota:() => 'available',async run(call) {
    if (call.engine === 'claude') next.push(call.prompt);
    call.bind(call.sessionId ?? randomUUID());
    switch (++stage) {
      case 1: return tool(call,'sensitive_id','save');
      case 2: return {text:'sensitive_answer'};
      case 3: return tool(call,'new','save');
      case 4: throw new NativeToolError('synthetic interruption');
      default: return {text:'可继续核对'};
    }
  }},[{name:'save',description:'',effect:'write',run() { writes++; return 'sensitive_receipt'; }}],policy);
  clean.push(f.close);
  f.handle(f.send('sensitive_request',{access:'auto'}));
  await f.idle();
  const previous = f.view().run!;
  const change = f.send('核对',{controller:claude,access:'auto'});
  expect(() => f.handle(change)).toThrow('切换');
  f.handle({...change,switchFrom:previous.id});
  await f.idle();
  expect(f.view().run?.status).toBe('blocked');
  f.handle(f.send('继续',{controller:claude,resume:f.view().run!.id}));
  await f.idle();
  expect(writes).toBe(1);
  expect(next).toHaveLength(3);
  expect(next.join('')).not.toContain('sensitive_');
  expect(f.view().run?.status).toBe('answered');
});

test('quota, unavailable engines and call limits preserve the request and never choose another provider',async () => {
  let status: NativeQuota = 'exhausted';
  let calls = 0;
  const f = setup({quota:id => id === 'codex' ? status : 'available',async run(call) {
    calls++;
    return tool(call,'batch','collaborate',{jobs});
  }},{callLimit:2});
  const op = () => f.send('保留任务',{workers:['claude','gemini'],access:'auto'});
  f.handle(op());
  await f.idle();
  expect(f.view().events.at(-1)?.text).toContain('额度');
  status = 'unavailable';
  f.handle(op());
  await f.idle();
  expect(f.view().events.at(-1)?.text).toContain('不可用');
  expect(calls).toBe(0);
  status = 'available';
  f.handle(op());
  await f.idle();
  expect(calls).toBe(2);
  expect(f.view().events.some(e => e.kind === 'receipt' && e.text.includes('预算'))).toBeTrue();
  expect(f.view().run?.status).toBe('blocked');
});

test('cancellation reaches both parallel workers and holds the writer until they drain',async () => {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const f = setup({quota:() => 'available',async run(call) {
    if (call.engine === 'codex') return tool(call,'batch','collaborate',{jobs});
    signals.push(call.signal);
    await gate.promise;
    return {text:'late worker result'};
  }});
  f.handle(f.send('analyze',{access:'auto',workers:['claude','gemini']}));
  await until(() => signals.length === 2);
  const view = f.view();
  f.handle({...f.change(view),type:'cancel',runId:view.run!.id},'phone');
  expect(signals.every(s => s.aborted)).toBeTrue();
  expect(() => f.handle(f.send('replace'))).toThrow('停止中');
  gate.resolve();
  await f.idle();
  expect(f.view().run?.status).toBe('cancelled');
  expect(JSON.stringify(f.view())).not.toContain('late worker result');
});

test('project binding rollback keeps the unbound thread and receipt visible for reconciliation',async () => {
  const db = new Database(':memory:');
  const projects = new NativeProjects(db,{},{});
  const topicId = randomUUID(), thread = randomUUID();
  let sent = 0;
  const service = new NativeController(db,{
    policy:NativePolicySchema.parse({version:1,pairedAccess:true,...policy}),
    projects:() => projects.list(),enabled:() => true,tools:projects.tools(),
    engine:{quota:() => 'available',async run(call) {
      call.bind(thread);
      if (!sent++) return tool(call,'p','project_create',{title:'Orbit'});
      expect(call.sessionId).toBe(thread);
      expect(prompt(call).untrustedReceipt.ok).toBeFalse();
      return {text:'Check the receipt'};
    }},
  });
  clean.push(() => { service.close(); db.close(); });
  db.exec(`CREATE TRIGGER reject_binding BEFORE UPDATE ON native_runs
    WHEN NEW.project != '' BEGIN SELECT RAISE(ABORT,'storage'); END`);
  service.handle({type:'send',topicId,controller:codex,workers:[],text:'登记',access:'auto',
    commandId:randomUUID(),expires:Date.now()+30000,revision:0},'paired',() => true);
  await until(() => !service.busy);
  const view = NativeViewSchema.parse(service.handle({type:'view',topicId,latest:true},'peer',() => true));
  expect(view.projectId).toBeUndefined();
  expect(view.projects).toHaveLength(0);
  expect(view.events.at(-1)?.text).toBe('Check the receipt');
  expect(view.run?.status).toBe('answered');
});

test('creating a project retires the reused unbound thread across restart without losing the new project session',async () => {
  const db = new Database(':memory:');
  const projects = new NativeProjects(db,{},{});
  const topicId = randomUUID();
  const sessions: {id:string; resume?:string}[] = [];
  const create = () => new NativeController(db,{
    policy:NativePolicySchema.parse({version:1,pairedAccess:true,...policy}),
    projects:() => projects.list(),enabled:() => true,tools:projects.tools(),
    engine:{quota:() => 'available',async run(call) {
      const id = call.sessionId ?? randomUUID();
      sessions.push({id,resume:call.sessionId});
      call.bind(id);
      const {userRequest,untrustedReceipt} = prompt(call);
      if (userRequest === 'Create project Alpha' && !untrustedReceipt)
        return tool(call,'p','project_create',{title:'Alpha'});
      return {text:'Done'};
    }},
  });
  let service = create();
  clean.push(() => { service.close(); db.close(); });
  const submit = async (text: string,projectId?: string) => {
    const {revision} = service.handle({type:'view',topicId,projectId},'peer',() => true);
    service.handle({type:'send',topicId,projectId,controller:codex,workers:[],text,access:'auto',
      commandId:randomUUID(),expires:Date.now()+30000,revision},'paired',() => true);
    await until(() => !service.busy);
    expect(service.handle({type:'view',topicId,latest:true},'peer',() => true).run?.status).toBe('answered');
  };
  await submit('Initial discussion');
  await submit('Create project Alpha');
  expect(sessions[1]?.resume).toBe(sessions[0]!.id);
  expect(sessions[2]?.resume).toBeUndefined();
  const alpha = projects.list()[0]!.id;
  service.close();
  service = create();
  await submit('Unrelated work');
  await submit('Follow up',alpha);
  expect(sessions[3]?.resume).toBeUndefined();
  expect(sessions[3]?.id).not.toBe(sessions[0]!.id);
  expect(sessions[4]?.resume).toBe(sessions[2]!.id);
});
