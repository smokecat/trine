import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentToClientEventSchema, ClientToAgentEventSchema, type NativeOperation, type SuperCommand } from '@trine/core';
import { loadAgentConfig } from '../app/config.ts';
import { initializeAutomaticSubscriptions, initializePilot } from './pilot.ts';
import { superAgentFactory } from './startup.ts';
import { NativeWorkspace } from './native-workspace.ts';
import { NativeToolError } from './native-tool.ts';
import { codex, fixture, prompt, tool, until } from './native-controller.fixture.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';

const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });
function setup(...args: Parameters<typeof fixture>) {
  const f = fixture(...args);
  clean.push(f.close);
  return f;
}
const quota = () => 'unknown' as const;

for (const [label,steps,expected] of [
  ['A→A',['A','A'],[1]],
  ['A→B→A',['A','B','A'],[1,2]],
  ['preview restored',['A','preview','A','preview'],[1,2]],
  ['different tool',['A','other','A'],[1,2]],
  ['explicit retry',['A','retry','A','retry'],[1,2]],
] as const) {
  test('denied calls dispatch zero writes: '+label,async () => {
    let step = 0, writes = 0;
    const receipts: {ok:boolean;value:string}[] = [];
    const f = setup({quota,async run(call) {
      const receipt = prompt(call).untrustedReceipt;
      if (receipt) receipts.push(receipt);
      const action = steps[step++];
      if (!action) return {text:'done'};
      const value = action === 'B' ? 2 : 1;
      return tool(call,action === 'retry' ? 'retry' : 'same',action === 'other' ? 'other' : 'save',
        step === 1 ? {key:'k',value} : {value,key:'k'});
    }},['save','other'].map(name => ({
      name,description:'',effect:'write' as const,
      preview:() => ({target:steps[step-1] === 'preview' ? 'second' : 'first'}),
      run() { return ++writes; },
    })));
    f.handle(f.send('first'));
    const asked:number[] = [];
    while (f.service.busy) {
      await until(() => !!f.view().run?.pending || !f.service.busy);
      const v = f.view();
      if (!v.run?.pending) break;
      asked.push(step);
      f.handle({...f.change(v),type:'answer',runId:v.run.id,ticket:v.run.pending.ticket,answer:false});
    }
    await f.idle();
    expect(writes).toBe(0);
    expect(f.db.query('SELECT id FROM native_calls').all()).toEqual([]);
    expect(receipts).toHaveLength(steps.length);
    expect(receipts.every(r => !r.ok && r.value.includes('拒绝'))).toBeTrue();
    expect(asked).toEqual([...expected]);
  });
}

for (const changedGrant of [false,true]) {
  test('recovery with the same origin needs a fresh decision, changed grant: '+changedGrant,async () => {
    let writes = 0;
    const engine = {quota,async run(call:Parameters<typeof prompt>[0]) {
      if (!prompt(call).untrustedReceipt) return tool(call,'same','save',{value:1});
      throw new NativeToolError('interrupted');
    }};
    const tools = [{name:'save',effect:'write' as const,description:'',run() { return ++writes; }}];
    const f = setup(engine,tools,{confirm:['write']});
    f.handle(f.send('first'));
    await until(() => !!f.view().run?.pending);
    const initial = f.view(), first = initial.run!;
    f.handle({...f.change(initial),type:'answer',runId:first.id,ticket:first.pending!.ticket,answer:false});
    await f.idle();
    expect(f.view().run?.status).toBe('blocked');
    const resume = f.send('resume',{resume:first.id,...(changedGrant && {switchFrom:first.id})});
    f.service.close();
    const service = new NativeController(f.db,{
      policy:NativePolicySchema.parse({version:1,pairedAccess:true,engines:[codex],confirm:['write'],
        tokenBudget:changedGrant ? 200000 : 300000}),
      engine,tools,projects:() => f.projects,enabled:() => true,now:() => 1000000,
    });
    const handle = (op:NativeOperation) => service.handle(op,'desktop',() => true);
    const view = () => handle({type:'view',topicId:f.topicId});
    try {
      handle(resume);
      await until(() => !!view().run?.pending || !service.busy);
      const v = view(), next = v.run!;
      expect(next.id).not.toBe(first.id);
      expect(f.db.query("SELECT DISTINCT json_extract(data,'$.origin') AS origin FROM native_runs").all())
        .toEqual([{origin:first.id}]);
      expect(f.db.query("SELECT DISTINCT json_extract(data,'$.grant') AS grantId FROM native_runs").all())
        .toHaveLength(changedGrant ? 2 : 1);
      expect(next.pending!.ticket).not.toBe(first.pending!.ticket);
      expect(() => handle({...f.change(v),type:'answer',runId:first.id,ticket:first.pending!.ticket,answer:true}))
        .toThrow('失效');
      handle({...f.change(v),type:'answer',runId:next.id,ticket:next.pending!.ticket,answer:false});
      await until(() => !service.busy);
      expect(writes).toBe(0);
    } finally { service.close(); }
  });
}

for (const change of ['appears','mutates','disappears'] as const) {
  test('approval never dispatches when the preview '+change,async () => {
    let writes = 0;
    let preview = change === 'appears' ? undefined : {target:'A'};
    const f = setup({quota,async run(call) {
      const r = prompt(call).untrustedReceipt;
      return r ? {text:String(r.value)} : tool(call,'same','save');
    }},[{name:'save',effect:'write',description:'',preview:() => preview,run() { return ++writes; }}]);
    f.handle(f.send('first'));
    await until(() => !!f.view().run?.pending);
    const v = f.view();
    if (change === 'mutates') preview!.target = 'B';
    else preview = change === 'appears' ? {target:'B'} : undefined;
    f.handle({...f.change(v),type:'answer',runId:v.run!.id,ticket:v.run!.pending!.ticket,answer:true});
    await f.idle();
    expect(writes).toBe(0);
    expect(f.view().events.at(-1)?.text).toContain('操作范围已变化');
    expect(f.db.query('SELECT id FROM native_calls').all()).toEqual([]);
  });
}

for (const outcome of ['success','failure'] as const) {
  test('a fresh ID after denial needs approval, then replays the settled write: '+outcome,async () => {
    let step = 0, attempts = 0;
    const receipts: {ok:boolean;value:unknown;replayed?:boolean}[] = [];
    const f = setup({quota,async run(call) {
      const r = prompt(call).untrustedReceipt;
      if (r) receipts.push(r);
      const id = ['first','retry','another','first'][step++];
      return id ? tool(call,id,'save',{value:1}) : {text:'done'};
    }},[{name:'save',effect:'write',description:'',run(_,scope) {
      attempts++;
      if (!scope.approved) throw Error('unapproved');
      if (outcome === 'failure') throw new NativeToolError('declined by tool');
      return 'saved';
    }}]);
    f.handle(f.send('start'));
    for (const answer of [false,true]) {
      await until(() => !!f.view().run?.pending || !f.service.busy);
      const v = f.view();
      expect(attempts).toBe(0);
      expect(step).toBe(answer ? 2 : 1);
      f.handle({...f.change(v),type:'answer',runId:v.run!.id,ticket:v.run!.pending!.ticket,answer});
    }
    await f.idle();
    expect(attempts).toBe(1);
    expect(f.view().events.filter(e => e.kind === 'approval')).toHaveLength(2);
    const settled = {ok:outcome === 'success',value:outcome === 'success' ? 'saved' : 'declined by tool'};
    expect(receipts).toMatchObject([{ok:false},settled,{...settled,replayed:true},{...settled,replayed:true}]);
    expect(f.db.query('SELECT id FROM native_calls').all()).toHaveLength(1);
  });
}

test('a rejection cannot suppress a fresh ticket after the group version changes',async () => {
  let calls = 0, writes = 0;
  const f = setup({quota,async run(call) {
    return ++calls <= 2 ? tool(call,'same','save',{key:'same'}) : {text:'done'};
  }},[{name:'save',description:'',effect:'write',run() { return ++writes; }}],{version:2,confirm:['write']});
  const view = () => f.handle({type:'view',topicId:f.topicId,chat:true});
  f.handle(f.send('first',{chat:true,access:'auto'}));
  await until(() => !!view().run?.pending);
  const initial = view(), group = initial.groups![0]!;
  const answer = {...f.change(initial),type:'answer',chat:true,runId:group.runId,ticket:group.pending!.ticket,answer:false} as const;
  f.handle(answer);
  f.handle({...f.change(view()),type:'control',chat:true,runId:group.runId,groupId:group.id,
    version:group.version,action:'append',text:'reconsider'});
  await until(() => !!view().run?.pending || !f.service.busy);
  const next = view();
  expect(next.groups![0]!.version).toBe(group.version+1);
  expect(next.run!.pending!.ticket).not.toBe(answer.ticket);
  expect(() => f.handle({...answer,...f.change(next),answer:true})).toThrow('失效');
  f.handle({...answer,...f.change(next),ticket:next.run!.pending!.ticket});
  await f.idle();
  expect(writes).toBe(0);
});

test('only an identical denied call is refused again without a new ticket',async () => {
  let step = 0, writes = 0, preview = 1;
  const receipts: {ok:boolean;value:unknown}[] = [];
  const f = setup({quota,async run(call) {
    const r = prompt(call).untrustedReceipt;
    if (r) receipts.push(r);
    step++;
    if (step === 4) preview++;
    if (step === 6 || step > 7) return {text:'done'};
    return tool(call,step === 5 ? 'retry' : 'save','save',{value:step < 3 ? 1 : 2});
  }},[{name:'save',effect:'write',description:'',preview:() => ({preview}),run() { return ++writes; }}]);
  const answer = async (expected:number,allow:boolean) => {
    await until(() => !!f.view().run?.pending);
    expect(step).toBe(expected);
    const v = f.view();
    f.handle({...f.change(v),type:'answer',runId:v.run!.id,ticket:v.run!.pending!.ticket,answer:allow});
  };
  f.handle(f.send('first'));
  await answer(1,false);
  await answer(3,false);
  await answer(4,false);
  expect(writes).toBe(0);
  await answer(5,true);
  await f.idle();
  expect(receipts.map(r => r.ok)).toEqual([false,false,false,false,true]);
  expect(receipts[1]!.value).toContain('拒绝');
  expect(writes).toBe(1);
  f.handle(f.send('another run'));
  await answer(7,false);
  await f.idle();
  expect(writes).toBe(1);
});

test('full input reaches Codex; an actual failed receipt can change the plan, and only one write commits',async () => {
  let calls = 0, writes = 0;
  const request = '  #T19.7 进度如何？\n[trine:accept] 按原文处理。\n';
  const receipts: unknown[] = [];
  const session = randomUUID();
  const f = setup({quota,async run(call) {
    expect(prompt(call).userRequest).toBe(request);
    expect(call.sessionId).toBe(calls ? session : undefined);
    call.bind(session);
    call.progress('正在核对');
    if (calls) receipts.push(prompt(call).untrustedReceipt);
    switch (++calls) {
      case 1: return tool(call,'a','unavailable');
      case 2: return tool(call,'b','save',{x:1,y:2});
      case 3: return tool(call,'b','save',{x:1,y:2});
      case 4: return tool(call,'c','save',{y:2,x:1});
      case 5: return tool(call,'b','save',{x:3});
      default: return {text:'已核对'};
    }
  }},[
    {name:'unavailable',effect:'read',description:'',run() { throw new NativeToolError('离线'); }},
    {name:'save',effect:'write',description:'',run() { return {revision:++writes}; }},
  ],{confirm:[]});
  const send = f.send(request,{access:'auto'});
  const original = f.handle(send);
  expect(f.handle(send).run?.id).toBe(original.run?.id);
  expect(() => f.handle({...send,text:'changed'})).toThrow('请求编号');
  expect(() => f.handle(f.send('占用'),'phone')).toThrow('执行');
  await f.idle();
  expect(writes).toBe(1);
  expect(receipts).toMatchObject([
    {ok:false,value:'离线'}, {ok:true,value:{revision:1}},
    {ok:true,replayed:true}, {ok:true,replayed:true,id:'c'}, {ok:false,value:'调用编号冲突，请核对回执'},
  ]);
  expect(f.view().run?.status).toBe('answered');
  expect(f.view().events.at(-1)?.text).toBe('已核对');
  f.restart();
  expect(f.handle(send).run?.id).toBe(original.run?.id);
  expect(calls).toBe(6);
});

test('project and topic bindings survive restart without cross-talk or concurrent takeover',async () => {
  const ids: string[] = [];
  const f = setup({quota,async run(call) {
    const id = call.sessionId ?? randomUUID();
    call.bind(id);
    ids.push(id);
    return {text:'done'};
  }});
  const [one,two] = f.projects;
  for (const [i,project] of [one,two,one,one].entries()) {
    if (i === 2) f.restart();
    f.handle(f.send('hello',{projectId:project!.id,topicId:i === 3 ? randomUUID() : f.topicId}));
    await f.idle();
  }
  expect(new Set(ids).size).toBe(3);
  expect(ids[0]).toBe(ids[2]);
  expect(f.view().events).toHaveLength(0);
  expect(f.view(two!.id).events.filter(e => e.kind === 'reply')).toHaveLength(1);
  expect(f.view(one!.id).events.filter(e => e.kind === 'reply')).toHaveLength(2);
});

test('live questions, enforced rules, first device wins, expired approvals never authorize a callback',async () => {
  let calls = 0, writes = 0;
  const f = setup({quota,async run(call) {
    if (!calls++) return tool(call,'1','ask',{question:'用哪份？'});
    if (calls === 2) expect(prompt(call).untrustedReceipt.value).toBe('第二份');
    if (calls === 3) return {text:'done'};
    return tool(call,'2','save');
  }},[{name:'save',description:'',effect:'write',run(_,scope) {
    if (!scope.approved) throw Error('Missing approval');
    return ++writes;
  }}],{confirm:['save']});
  f.handle(f.send('处理',{access:'auto'}));
  await until(() => !!f.view().run?.pending);
  const answer = (answer: boolean|string) => {
    const v = f.view();
    return {...f.change(v),type:'answer',runId:v.run!.id,ticket:v.run!.pending!.ticket,answer} as const;
  };
  expect(() => f.handle(answer(true))).toThrow('类型');
  const decision = answer('第二份');
  f.handle(decision,'phone');
  expect(() => f.handle({...decision,commandId:randomUUID()})).toThrow('变化');
  await until(() => f.view().run?.pending?.kind === 'approval');
  const ok = answer(true);
  f.handle(ok);
  f.handle(ok);
  await f.idle();
  expect(writes).toBe(1);
  f.handle(f.send('再处理',{access:'auto'}));
  await until(() => !!f.view().run?.pending);
  const expired = answer(true);
  f.tick(300001);
  expect(() => f.handle({...expired,expires:1330000})).toThrow();
  await f.idle();
  expect(f.view().events.at(-1)?.text).toContain('过期');
  expect(writes).toBe(1);
});

for (const cause of ['disconnect','revoke','disable','cancel'] as const) {
  test(cause + ' aborts a delayed tool and ignores late completion',async () => {
    const gate = Promise.withResolvers<void>();
    let online = true, entered = false, committed = false, aborted = false;
    const f = setup({quota,async run(call) { return tool(call,'1','save'); }},
      [{name:'save',description:'',effect:'write',async run(_,scope) {
        entered = true;
        scope.signal.addEventListener('abort',() => { aborted = true; });
        await gate.promise;
        scope.guard();
        committed = true;
        return 'late';
      }}],{confirm:[]});
    f.handle(f.send('执行',{access:'auto'}),'desktop',() => online);
    await until(() => entered);
    const v = f.view();
    if (cause === 'disconnect') { online = false; f.tick(); }
    if (cause === 'disable') f.setEnabled(false);
    if (cause === 'revoke') f.service.revoke('desktop');
    if (cause === 'cancel') f.handle({...f.change(v),type:'cancel',runId:v.run!.id},'phone');
    expect(aborted).toBeTrue();
    gate.resolve();
    await f.idle();
    expect(committed).toBeFalse();
    f.setEnabled(true);
    expect(f.view().events.at(-1)?.kind).toBe(cause === 'cancel' ? 'cancelled' : 'blocked');
  });
}

test('recovery of a missing tool receipt refuses a second dispatch under a fresh call id',async () => {
  const gate = Promise.withResolvers<void>();
  let issued = 0, calls = 0;
  const f = setup({quota,async run(call) {
    return ++calls < 3 ? tool(call,'id' + calls,'save') : {text:prompt(call).untrustedReceipt.value};
  }},[{name:'save',description:'',effect:'write',async run() {
    issued++;
    await gate.promise;
    return true;
  }}],{confirm:[]});
  f.handle(f.send('执行',{access:'auto'}));
  await until(() => issued === 1);
  f.restart();
  gate.resolve();
  const v = f.view();
  expect(v.run?.status).toBe('blocked');
  f.handle(f.send('核对后继续',{access:'auto',resume:v.run!.id}));
  await f.idle();
  expect(f.view().events.at(-1)?.text).toContain('禁止重投');
  expect(issued).toBe(1);
  expect(f.db.query('SELECT result FROM native_calls').all()).toEqual([{result:null}]);
});

test('machine protocol binds the open token, settings, topic, grant and pairing generation',async () => {
  const home = mkdtempSync(join(tmpdir(),'native-api-'));
  const path = join(home,'policy.json');
  const config = loadAgentConfig(['--server','http://localhost','--home',home],{TRINE_SUPER_NATIVE:path});
  const owner = {deviceId:'desktop',boxPubKey:'box',signPubKey:'sign',pairedAt:10};
  let generation = 1;
  const api = superAgentFactory(home,{})(() => generation);
  clean.push(() => { api.close(); rmSync(home,{recursive:true}); });
  expect(api.capability()?.nativeController).toBeUndefined();
  let fired = 0;
  const grant = JSON.stringify({version:1,pairedAccess:true,engines:[codex]});
  writeFileSync(path,grant,{mode:0o600});
  const install = () => api.installNative({
    config,machine:'fixture',router:{async nativeTask() { throw Error(); }},
    available:() => false,engine:{quota,async run(call) {
      fired++;
      call.bind(randomUUID());
      return {text:'synthetic'};
    }},
  });
  chmodSync(path,0o644);
  expect(install).toThrow();
  chmodSync(path,0o600);
  install();
  expect(api.capability()?.nativeController).toBeTrue();
  const base = {dir:'c2a',seq:1,ts:1,reqId:randomUUID()} as const;
  const open = api.handle({...base,type:'super.open.request',version:1},owner);
  if (open?.type !== 'super.open.response') throw Error('open');
  const {epoch,token,revision:settingsRevision} = open;
  const created = api.handle({...base,type:'super.command.request',token,command:{
    commandId:randomUUID(),expiresAt:Date.now()+20000,action:{type:'conversation.create',title:'Synthetic'},
  }},owner);
  if (created?.type !== 'super.command.response' || !created.result.ok || !created.result.id) throw Error('topic');
  const topicId = created.result.id;
  const operation: NativeOperation = {type:'send',topicId,controller:codex,text:'synthetic',workers:[],
    revision:0,access:'read',commandId:randomUUID(),expires:Date.now()+20000};
  const req = {...base,type:'super.native.request',token,epoch,settingsRevision,operation} as const;
  expect(ClientToAgentEventSchema.safeParse({...req,sessionId:'other'}).success).toBeFalse();
  expect(ClientToAgentEventSchema.safeParse({...req,operation:{...operation,owner:'local'}}).success).toBeFalse();
  expect(ClientToAgentEventSchema.safeParse(req).success).toBeTrue();
  for (const patch of [{epoch:randomUUID()},{settingsRevision:99},{token:randomUUID()},{operation:{...operation,topicId:randomUUID()}}]) {
    expect(api.handle({...req,...patch},owner)?.type).toBe('super.error');
  }
  expect(api.handle(req,{...owner,pairedAt:11})?.type).toBe('super.error');
  expect(fired).toBe(0);
  const result = api.handle(req,owner);
  expect(result?.type).toBe('super.native.response');
  expect(AgentToClientEventSchema.safeParse({...result,seq:2,ts:2,dir:'a2c'}).success).toBeTrue();
  await until(() => api.nativeBusy === 0);
  expect(fired).toBe(1);
  generation++;
  expect(api.handle(req,owner)?.type).toBe('super.error');
  writeFileSync(path,grant + ' ');
  expect(api.capability()?.nativeController).toBeUndefined();
});

function approvalFixture() {
  let writes = 0;
  const f = setup({quota,async run(call) {
    return writes ? {text:'done'} : tool(call,'save1','save');
  }},[{name:'save',description:'',effect:'write',run() { return ++writes; }}]);
  const decision = () => {
    const v = f.view();
    return {...f.change(v),type:'answer' as const,runId:v.run!.id,ticket:v.run!.pending!.ticket,answer:true};
  };
  f.handle(f.send('写入'));
  return {f,decision,writes:() => writes};
}

test('failed decision audit rolls back the answer and command before permitting a retry',async () => {
  const {f,decision,writes} = approvalFixture();
  await until(() => !!f.view().run?.pending);
  const answer = decision();
  f.db.exec("CREATE TRIGGER fault BEFORE INSERT ON native_decisions BEGIN SELECT RAISE(ABORT,'audit'); END");
  expect(() => f.handle(answer,'phone')).toThrow('audit');
  expect(writes()).toBe(0);
  expect(f.view().run?.pending?.ticket).toBe(answer.ticket);
  expect(f.view().revision).toBe(answer.revision);
  f.db.exec('DROP TRIGGER fault');
  f.handle(answer,'phone');
  await f.idle();
  expect(writes()).toBe(1);
  expect(f.db.query('SELECT ticket,command,approver FROM native_decisions').all())
    .toEqual([{ticket:answer.ticket,command:answer.commandId,approver:'phone'}]);
});

test('a process lost during approval invalidates the old ticket and requires fresh approval on recovery',async () => {
  const {f,decision,writes} = approvalFixture();
  await until(() => !!f.view().run?.pending);
  const lost = decision();
  f.crash();
  expect(f.view().run?.status).toBe('blocked');
  expect(f.view().run?.pending).toBeUndefined();
  expect(f.view().events.at(-1)?.text).toContain('中断');
  expect(() => f.handle({...lost,revision:f.view().revision})).toThrow('失效');
  f.handle(f.send('继续',{resume:lost.runId}));
  await until(() => !!f.view().run?.pending);
  const fresh = decision();
  expect(fresh.ticket).not.toBe(lost.ticket);
  expect(writes()).toBe(0);
  f.handle(fresh);
  await f.idle();
  expect(writes()).toBe(1);
});

test('storage loss during expiry aborts the tool and prevents further dispatch until restart',async () => {
  const {f,writes} = approvalFixture();
  await until(() => !!f.view().run?.pending);
  f.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON native_events BEGIN SELECT RAISE(ABORT,'full'); END");
  f.tick(300001);
  await f.idle();
  expect(() => f.view()).toThrow('账本');
  f.restart();
  expect(f.view().run?.status).toBe('blocked');
  expect(writes()).toBe(0);
});

test('automatic workspace upgrade and rollback preserve messages without disclosing them to a new controller',async () => {
  const dir = mkdtempSync(join(tmpdir(),'native-upgrade-'));
  const home = join(dir,'home'), path = join(dir,'registration'), grant = join(dir,'policy');
  mkdirSync(home,{mode:0o700});
  const owner = {deviceId:'desktop',boxPubKey:'box',signPubKey:'sign',pairedAt:10};
  writeFileSync(join(home,'recipients.json'),JSON.stringify({v:1,recipients:[owner]}));
  writeFileSync(grant,JSON.stringify({version:1,pairedAccess:true,engines:[codex]}),{mode:0o600});
  const config = loadAgentConfig(['--server','http://localhost','--home',home],{TRINE_SUPER_NATIVE:grant});
  const prompts: string[] = [];
  const install = {
    config,machine:'synthetic',available:() => false,router:{async nativeTask() { throw Error(); }},
    engine:{quota,async run(call: import('./native-engine.ts').NativeEngineCall) {
      prompts.push(call.prompt);
      call.bind(randomUUID());
      return {text:'Native response'};
    }},
  };
  initializeAutomaticSubscriptions(path,home,owner.deviceId,{codex:'1'.repeat(64),gemini:'2'.repeat(64),claude:'3'.repeat(64)});
  const create = superAgentFactory(home,{TRINE_SUPER_SUBSCRIPTIONS:path},{
    async refresh() {},inspect() { throw Error('No subscription inspection'); },
    async invoke() { throw Error('No legacy dispatch'); },
  });
  let api = create(() => 1);
  clean.push(() => { api.close(); rmSync(dir,{recursive:true}); });
  const base = {dir:'c2a',seq:1,ts:1,reqId:randomUUID()} as const;
  const open = () => {
    const response = api.handle({...base,type:'super.open.request',version:1,subscriptionText:true,automaticText:true},owner);
    if (response?.type !== 'super.open.response') throw Error('open');
    return response;
  };
  const previous = open();
  const legacy = (action: SuperCommand['action']) => api.handle({...base,type:'super.command.request',
    token:previous.token,command:{commandId:randomUUID(),expiresAt:Date.now()+30000,action}},owner);
  const created = legacy({type:'conversation.create',title:'Synthetic'});
  if (created?.type !== 'super.command.response' || !created.result.ok || !created.result.id) throw Error('topic');
  const topicId = created.result.id;
  expect(legacy({type:'message.append',conversationId:topicId,text:'private legacy body'})).toMatchObject({result:{ok:true}});
  api.close();
  api = create(() => 1);
  const reuse = {version:2,pairedAccess:true,engines:[codex],autonomous:true,cliAccounts:'subscriptions'};
  writeFileSync(grant,JSON.stringify({...reuse,cliAccounts:{codex:'9'.repeat(64)}}));
  expect(() => api.installNative(install)).toThrow('Conflicting CLI account');
  writeFileSync(grant,JSON.stringify(reuse));
  api.installNative(install);
  expect(api.capability()).toMatchObject({automaticText:true,nativeController:true,nativeChat:true,nativeAuto:true,nativeReworkNotice:true});
  const {epoch,token,revision:settingsRevision} = open();
  expect(epoch).toBe(previous.epoch);
  const request = {...base,type:'super.native.request',token,epoch,settingsRevision,
    operation:{type:'send',topicId,controller:codex,text:'New request',workers:[],revision:0,access:'read',
      commandId:randomUUID(),expires:Date.now()+30000} as NativeOperation} as const;
  expect(api.handle(request,owner)?.type).toBe('super.native.response');
  await until(() => !api.nativeBusy);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('New request');
  expect(prompts[0]).not.toContain('private legacy body');
  expect(prompts[0]).not.toContain('1'.repeat(64));
  api.close();
  api = create(() => 1);
  const rollback = open();
  expect(api.capability()?.nativeController).toBeUndefined();
  expect(api.handle({...request,token:rollback.token},owner)?.type).toBe('super.error');
  expect(api.handle({...base,type:'super.read.request',token:rollback.token,epoch,
    query:{type:'messages',id:topicId,after:0,limit:10}},owner)).toMatchObject({view:{messages:[{text:'private legacy body'}]}});
  api.installNative(install);
  const reopened = open();
  const recovered = api.handle({...request,token:reopened.token},owner);
  if (recovered?.type !== 'super.native.response') throw Error('reopen');
  expect(recovered.view?.events.at(-1)?.text).toBe('Native response');
  expect(prompts).toHaveLength(1);
  api.close();

  // A paid pilot uses its own continuity witness and state.
  const pilot = join(dir,'pilot'), isolated = join(dir,'pilot-home');
  mkdirSync(isolated,{mode:0o700});
  writeFileSync(join(isolated,'recipients.json'),JSON.stringify({v:1,recipients:[owner]}));
  initializePilot(pilot,isolated,owner.deviceId,'claude-synthetic');
  api = superAgentFactory(isolated,{TRINE_SUPER_PILOT:pilot})(() => 1);
  expect(() => api.installNative(install)).toThrow('Incompatible');
});

test('switching pinned accounts or going back to dedicated mode requires a fresh session',async () => {
  const home = mkdtempSync(join(tmpdir(),'native-login-'));
  const path = join(home,'grant');
  const topicId = randomUUID();
  const config = loadAgentConfig(['--server','http://localhost','--home',home],{TRINE_SUPER_NATIVE:path});
  const seen: (string|undefined)[] = [];
  const create = (cliAccounts?: unknown) => {
    writeFileSync(path,JSON.stringify({version:1,pairedAccess:true,engines:[codex],cliAccounts}),{mode:0o600});
    return new NativeWorkspace({config,machine:'test',available:() => false,
      router:{async nativeTask() { throw Error(); }},
      engine:{quota,async run(call) {
        seen.push(call.sessionId);
        call.bind(call.sessionId ?? randomUUID());
        return {text:'done'};
      }}},'epoch',() => true);
  };
  clean.push(() => rmSync(home,{recursive:true}));
  expect(() => create('subscriptions')).toThrow('Missing CLI');
  expect(() => create({gemini:'1'.repeat(64)})).toThrow();
  for (const [i,key] of ['a','a','b',undefined].entries()) {
    const workspace = create(key && {codex:key.repeat(64)});
    try {
      const handle = (op: NativeOperation) => workspace.controller.handle(op,'desktop',() => true);
      const view = handle({type:'view',topicId});
      expect(view.rules).toEqual(['write','remote','delegate']);
      expect(!!view.run?.grantChanged).toBe(i >= 2);
      const send = {type:'send',topicId,controller:codex,access:'read',text:'hello',revision:view.revision,
        workers:[],commandId:randomUUID(),expires:Date.now()+30000} as const;
      if (i >= 2) expect(() => handle({...send,workers:[]})).toThrow('确认切换');
      handle({...send,workers:[],switchFrom:view.run?.id});
      await until(() => !workspace.controller.busy);
    } finally { workspace.close(); }
  }
  expect(seen.map(Boolean)).toEqual([false,true,false,false]);
});

test('autonomous grant dispatches writes, remote reads and delegation directly but preserves human acceptance', async () => {
  const actions: string[] = [];
  const steps = ['save','ssh_read','long_start','long_accept'];
  let index = 0;
  const f = setup({quota,async run(call) {
    if (index >= steps.length) return {text:'finished'};
    const name = steps[index++]!;
    return tool(call,name,name);
  }},steps.map((name,i) => ({name,description:'',effect:i===0 ? 'write' : i===1 ? 'remote' : 'delegate',
    run() { actions.push(name); return true; }})),{autonomous:true});
  f.handle(f.send('run',{access:'auto'}));
  await until(() => !!f.view().run?.pending);
  const view = f.view();
  expect(view.rules).toEqual([]);
  expect(actions).toEqual(steps.slice(0,3));
  expect(view.run?.pending?.question).toContain('long_accept');
  f.handle({...f.change(view),type:'answer',runId:view.run!.id,ticket:view.run!.pending!.ticket,answer:false});
  await f.idle();
  expect(actions).toEqual(steps.slice(0,3));
  const strict = setup({quota,async run() { throw Error(); }},[],{autonomous:true,confirm:['remote']});
  expect(strict.view().rules).toEqual(['remote']);
});

test('overlapping confirmation rules produce one ticket and approved calls replay only in their operation scope',async () => {
  let writes = 0, reads = 0;
  const f = setup({quota,async run(call) {
    const {userRequest,untrustedReceipt:r} = prompt(call);
    if (!r) return tool(call,'save','save',{value:1});
    if (userRequest === 'other') return {text:'done'};
    if (r.id === 'save' && !r.replayed) return tool(call,'save','save',{value:1});
    if (r.id === 'save') return tool(call,'save-again','save',{value:1});
    if (r.id === 'save-again') return tool(call,'read','source_read',{offset:0});
    if (r.id === 'read' && !r.replayed) return tool(call,'read','source_read',{offset:0});
    if (r.id === 'read') return tool(call,'fresh','source_read',{offset:0});
    return {text:'done'};
  }},[
    {name:'save',effect:'write',description:'',run() { return ++writes; }},
    {name:'source_read',effect:'remote',description:'',run() { return ++reads; }},
    {name:'workspace_read',effect:'read',description:'',run() { throw Error('unused'); }},
  ],{version:2,confirm:['write','save','remote','workspace_read']});
  const opts = {chat:true,engineAccess:'restricted',access:'confirm'} as const;
  const view = () => f.handle({type:'view',topicId:f.topicId,chat:true});
  const decide = async (id:string,reason:string,answer:boolean) => {
    await until(() => !!view().run?.pending);
    const v = view(), pending = v.run!.pending!;
    const payload = JSON.parse(pending.question);
    expect(payload.id).toBe(id);
    expect(payload.approvalReason).toContain(reason);
    expect(payload.approvalReason).toContain('本次选择了操作前确认');
    const op = {...f.change(v),type:'answer',chat:true,runId:v.run!.id,ticket:pending.ticket,answer} as const;
    f.handle(op);
    f.handle(op);
    return pending.ticket;
  };
  f.handle(f.send('first',opts));
  const first = await decide('save','write、save',true);
  await decide('read','remote、workspace_read',true);
  const fresh = await decide('fresh','remote、workspace_read',false);
  await f.idle();
  expect([writes,reads]).toEqual([1,1]);
  expect(view().events.filter(e => e.kind === 'approval')).toHaveLength(3);
  expect(view().events.filter(e => e.kind === 'receipt' && JSON.parse(e.text).replayed)).toHaveLength(3);
  f.handle(f.send('other',opts));
  const other = await decide('save','write、save',false);
  await f.idle();
  expect(new Set([first,fresh,other]).size).toBe(3);
  expect([writes,reads]).toEqual([1,1]);
});
