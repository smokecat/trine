import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { NativeGroup, NativeOperation } from '@trine/core';
import { codex, fixture, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngineCall, NativeEngine } from './native-engine.ts';

type Action = Extract<NativeOperation,{type:'control'}>['action'];
const chat = {chat:true,access:'auto',engineAccess:'full'} as const;
const engines = [codex,{engine:'claude',model:'synthetic'},{engine:'gemini',model:'synthetic'}] as const;

function setup(run: NativeEngine['run'],callLimit = 60) {
  const f = fixture({quota:() => 'available',run},[],{version:2,engines:[...engines],parallel:true,callLimit});
  const view = () => f.handle({type:'view',chat:true,topicId:f.topicId});
  const current = (id:string) => view().groups!.find(g => g.id === id)!;
  const control = (g:NativeGroup,action:Action,text?:string) => ({
    ...f.change(view()),type:'control' as const,chat:true as const,runId:g.runId,groupId:g.id,
    version:g.version,action,text,
  });
  const send = (text:string,opts:Partial<Extract<NativeOperation,{type:'send'}>> = {}) => {
    const request = f.send(text,{...chat,workers:['claude','gemini'],...opts});
    const start = f.handle(request);
    const id = start.groups!.find(g => g.runId === start.run!.id)!.id;
    return {id,request,current:() => current(id)};
  };
  return {f,view,control,send,[Symbol.dispose]() { f.close(); }};
}

test('independent reports wake the correct controller without polling, with budget and permission inheritance',async () => {
  const slow = Promise.withResolvers<void>(), fast = Promise.withResolvers<void>();
  const workers:NativeEngineCall[] = [], prompts:NativeEngineCall[] = [];
  let received = 0;
  using h = setup(async call => {
    call.bind(call.sessionId ?? randomUUID());
    const input = prompt(call);
    if (input.assignment) {
      workers.push(call);
      await (call.engine === 'claude' ? slow : fast).promise;
      return {text:'evidence-'+call.engine,tokens:5};
    }
    if (input.userRequest === 'independent') return {text:'peer complete'};
    prompts.push(call);
    if (prompts.length === 1) return tool(call,'batch','collaborate',{jobs:[
      {role:'execute',engine:'claude',model:'worker',effort:'high',prompt:'apply change'},
      {role:'review',engineAccess:'restricted',prompt:'check sample'},
    ]});
    received = input.untrustedWorkers.reports.length;
    return {text:received === 2 ? 'both checked' : 'provisional',tokens:10};
  });
  const g = h.send('private controller request');
  await until(() => workers.length === 2);
  expect(workers[0]).toMatchObject({engine:'claude',model:'worker',effort:'high',access:'full'});
  expect(workers[1]).toMatchObject({engine:'gemini',access:'restricted'});
  expect(workers[1]?.prompt).not.toMatch(/private controller|apply change/);
  expect(workers[0]?.scope).not.toBe(workers[1]?.scope);
  const peer = h.send('independent');
  await until(() => peer.current().status === 'answered');
  expect(g.current().status).toBe('running');
  fast.resolve();
  await until(() => received === 1);
  expect(g.current().jobs.map(j => j.status)).toEqual(['running','reported']);
  expect(g.current().status).toBe('running');
  expect(h.view().events.some(e => e.kind === 'reply' && e.text === 'provisional')).toBeFalse();
  const add = h.control(g.current(),'append','check one more condition');
  h.f.handle(add);
  h.f.handle(add);
  await until(() => prompts.some(c => prompt(c).additions.includes('check one more condition')));
  expect(prompt(prompts.at(-1)!).additions).toHaveLength(1);
  slow.resolve();
  await h.f.idle();
  expect(received).toBe(2);
  expect(prompt(prompts.at(-1)!).untrustedWorkers.reports.every((r:{earlierInstructions:boolean}) => r.earlierInstructions)).toBeTrue();
  expect(g.current()).toMatchObject({status:'answered',summary:'both checked',tokens:40,calls:6});
  expect(g.current().verified).toBeUndefined();
  const verify = h.control(g.current(),'verify');
  h.f.handle(verify);
  h.f.handle(verify);
  expect(g.current()).toMatchObject({verified:true,summary:'both checked'});
  expect(peer.current().verified).toBeUndefined();
  const before = g.current();
  h.f.handle(h.control(before,'rework','provide another comparison'));
  await h.f.idle();
  expect(g.current().runId).not.toBe(before.runId);
  expect(g.current().verified).toBeUndefined();
  expect(prompt(prompts.at(-1)!).additions.join('')).toContain('another comparison');
  expect(() => h.f.handle({...verify,commandId:randomUUID()})).toThrow();
  expect(workers).toHaveLength(2);
});

test('append while planning prevents dispatch of a stale proposal and leaves a peer plan intact',async () => {
  const gate = Promise.withResolvers<void>();
  let workers = 0;
  using h = setup(async call => {
    const p = prompt(call);
    if (p.assignment) { workers++; return {text:'oops'}; }
    if (p.userRequest === 'other') return {text:'other delivered'};
    if (p.additions.length) return {text:p.additions[0]};
    await gate.promise;
    return tool(call,'x','collaborate',{jobs:[{role:'execute',prompt:'old'}]});
  });
  const a = h.send('working');
  const b = h.send('other');
  h.f.handle(h.control(a.current(),'append','new scope'));
  gate.resolve();
  await h.f.idle();
  expect(workers).toBe(0);
  expect(a.current().summary).toBe('new scope');
  expect(b.current().summary).toBe('other delivered');
});

test('cancelled full worker must drain before replacement, which needs no acknowledgement, a late result is inert',async () => {
  const gate = Promise.withResolvers<void>();
  const workers:NativeEngineCall[] = [];
  let replacement: ReturnType<typeof prompt> | undefined;
  using h = setup(async call => {
    if (prompt(call).assignment) { workers.push(call); await gate.promise; return {text:'late evidence'}; }
    if (prompt(call).userRequest === 'replace me')
      return tool(call,'x','collaborate',{jobs:[{role:'execute',engine:'claude',prompt:'run'}]});
    if (prompt(call).userRequest === 'other') replacement = prompt(call);
    return {text:'new version'};
  });
  const a = h.send('replace me');
  await until(() => workers.length === 1);
  h.f.handle(h.control(a.current(),'pause'));
  expect(workers[0]?.signal.aborted).toBeTrue();
  expect(a.current()).toMatchObject({draining:true,status:'paused'});
  expect(a.current().review).toBeUndefined();
  // Still stopping: the old executor has not returned yet.
  expect(() => h.f.handle(h.control(a.current(),'replace','other'))).toThrow();
  const b = h.send('peer');
  await until(() => b.current().status === 'answered');
  gate.resolve();
  await h.f.idle();
  expect(JSON.stringify(h.view())).not.toContain('late evidence');
  expect(a.current().jobs[0]?.status).toBe('unknown');
  expect(() => h.f.handle(h.control(a.current(),'reconcile'))).toThrow('无需核对');
  const replace = h.control(a.current(),'replace','other');
  h.f.handle(replace);
  h.f.handle(replace);
  await h.f.idle();
  expect(a.current()).toMatchObject({status:'answered',summary:'new version'});
  expect(workers).toHaveLength(1);
  // The replacement is told what the stopped attempt may have left behind.
  expect(replacement?.priorAttempt).toEqual({unconfirmedWorkers:1});
});

test('a lost worker wakes its controller with a diagnostic, marked unknown under full access',async () => {
  for (const engineAccess of ['full','restricted'] as const) {
    let reports = 0;
    using h = setup(async call => {
      const p = prompt(call);
      if (p.assignment) throw Error('private details');
      if (p.untrustedWorkers.reports.length) { reports++; return {text:'unavailable'}; }
      return tool(call,'x','collaborate',{jobs:[{role:'execute',prompt:'check'}]});
    });
    const a = h.send('work',{engineAccess});
    await h.f.idle();
    expect(JSON.stringify(h.view())).not.toContain('private details');
    // Neither mode stops the group: the controller decides what to do next.
    expect(a.current().status).toBe('answered');
    expect(reports).toBe(1);
    const job = a.current().jobs[0]!;
    if (engineAccess === 'full') {
      // It may have written before it was lost.
      expect(job.status).toBe('unknown');
      expect(job.summary).toContain('请核对现场');
      expect(a.current().review).toBeUndefined();
    } else {
      expect(job.status).toBe('failed');
      expect(job.summary).not.toContain('请核对现场');
    }
  }
});

test('one lost full-access executor leaves its siblings running',async () => {
  const gate = Promise.withResolvers<void>();
  let seen: {jobId:string;text?:string;error?:string}[] = [];
  using h = setup(async call => {
    const p = prompt(call);
    if (p.assignment === 'breaks') throw Error('private details');
    if (p.assignment === 'works') { await gate.promise; return {text:'sibling evidence'}; }
    if (p.untrustedWorkers.reports.length === 2) { seen = p.untrustedWorkers.reports; return {text:'both seen'}; }
    if (p.untrustedWorkers.reports.length) return {text:'waiting'};
    return tool(call,'x','collaborate',{jobs:['breaks','works'].map(value => ({role:'execute',engine:'claude',prompt:value}))});
  });
  const a = h.send('work');
  await until(() => a.current().jobs.some(j => j.status === 'unknown'));
  expect(a.current().status).toBe('running');
  gate.resolve();
  await h.f.idle();
  expect(a.current()).toMatchObject({status:'answered',summary:'both seen'});
  expect(a.current().jobs.map(j => j.status).sort()).toEqual(['reported','unknown']);
  expect(seen.some(r => r.text === 'sibling evidence')).toBeTrue();
  expect(seen.some(r => r.error?.includes('请核对现场'))).toBeTrue();
});

test('recovering an old group prioritizes that exact reply, with stable paging and command attribution',async () => {
  const prompts:NativeEngineCall[] = [];
  using h = setup(async call => {
    prompts.push(call);
    return {text:prompts.length === 1 ? 'original evidence' : 'unrelated result'};
  });
  const first = h.send('1');
  await h.f.idle();
  for (let i=0;i<25;i++) {
    h.send('other request '+i);
    await h.f.idle();
  }
  const page1 = h.view();
  expect(page1.groups).toHaveLength(24);
  const single = {type:'view' as const,topicId:h.f.topicId,chat:true as const,groupId:first.id};
  expect(h.f.handle({...single,topicId:randomUUID()}).groups).toEqual([]);
  const page2 = h.f.handle({type:'view',topicId:h.f.topicId,chat:true,groupsAt:page1.nextGroupsAt});
  expect(page2.groups).toHaveLength(2);
  expect(page2.groups?.at(-1)?.id).toBe(first.id);
  const prior = h.f.handle(single).groups![0]!;
  const verify = h.control(prior,'verify');
  h.f.handle(verify,'phone');
  expect(h.f.handle({...single,lookup:verify.commandId},'phone').delivery?.runId).toBe(prior.runId);
  expect(h.f.handle({...single,lookup:verify.commandId},'desktop').delivery?.runId).toBeUndefined();
  const rework = h.control(h.f.handle(single).groups![0]!,'rework','repair the original report');
  h.f.handle(rework);
  await h.f.idle();
  expect(prompt(prompts.at(-1)!).untrustedHistory.resume.reply).toBe('original evidence');
  expect(h.f.handle(single).groups![0]?.verified).toBeUndefined();
});

test('full-access workers interrupted by restart cannot complete the old run or redispatch by command replay',async () => {
  const late = Promise.withResolvers<void>();
  let starts = 0;
  let resumed: ReturnType<typeof prompt> | undefined;
  using h = setup(async call => {
    const p = prompt(call);
    if (p.assignment) {
      starts++;
      await late.promise;
      return {text:'discard this report'};
    }
    if (p.priorAttempt) { resumed = p; return {text:'looked at the place first'}; }
    return tool(call,'execute','collaborate',{jobs:[{engine:'claude',role:'execute',prompt:'do work'}]});
  });
  const group = h.send('start work');
  await until(() => starts === 1);
  h.f.crash();
  h.f.handle(group.request);
  late.resolve();
  await Bun.sleep(0);
  expect(group.current().status).toBe('blocked');
  expect(group.current().review).toBeUndefined();
  expect(group.current().jobs[0]?.status).toBe('unknown');
  expect(JSON.stringify(h.view())).not.toContain('discard this report');
  expect(starts).toBe(1);
  // The owner continues without an acknowledgement step. The new attempt
  // learns that an executor of the old one never reported.
  h.f.handle(h.control(group.current(),'resume'));
  await h.f.idle();
  expect(group.current()).toMatchObject({status:'answered',summary:'looked at the place first'});
  expect(resumed?.priorAttempt).toEqual({unconfirmedWorkers:1});
  expect(starts).toBe(1);
});

test('a batch cannot raise the request ceiling or expand the worker list',async () => {
  const workerCalls: NativeEngineCall[] = [];
  using h = setup(async call => {
    const p = prompt(call);
    if (p.assignment) { workerCalls.push(call); return {text:'wrong'}; }
    if (p.untrustedReceipt) return {text:String(p.untrustedReceipt.ok)};
    return tool(call,'x','collaborate',{jobs:[{engine:'claude',role:'execute',prompt:'ok'},
      {engine:p.userRequest === 'unknown' ? 'gemini' : 'claude',role:'execute',prompt:'untrusted',
        ...(p.userRequest === 'escalate' && {engineAccess:'full'})}]});
  });
  for (const text of ['unknown','escalate']) {
    const a = h.send(text,{engineAccess:'restricted',workers:['claude']});
    await h.f.idle();
    expect(a.current().summary).toBe('false');
  }
  expect(workerCalls).toEqual([]);
});

test('the final permitted controller invocation waits for all pending reports',async () => {
  const gate = Promise.withResolvers<void>();
  using h = setup(async call => {
    const p = prompt(call);
    if (p.assignment) {
      if (p.assignment === 'slow') await gate.promise;
      return {text:p.assignment};
    }
    if (p.untrustedWorkers.reports.length) return {text:String(p.untrustedWorkers.reports.length)};
    return tool(call,'two','collaborate',{jobs:['slow','fast'].map(value => ({role:'review',prompt:value}))});
  },4);
  const group = h.send('pair');
  await until(() => group.current().jobs.some(j => j.status === 'reported'));
  expect(group.current().calls).toBe(3);
  gate.resolve();
  await h.f.idle();
  expect(group.current()).toMatchObject({calls:4,status:'answered',summary:'2'});
});

test('a worker can consume the token budget during approval and prevent the pending write',async () => {
  const gate = Promise.withResolvers<void>();
  let writes = 0;
  const f = fixture({quota:() => 'available',async run(call) {
    const p = prompt(call);
    if (p.assignment) {
      if (p.assignment === 'slow') await gate.promise;
      return {text:'result',tokens:p.assignment === 'slow' ? 100 : 1};
    }
    if (p.untrustedWorkers.reports.length) return tool(call,'write','save');
    return tool(call,'both','collaborate',{jobs:['slow','fast'].map(value => ({role:'review',prompt:value}))});
  }},[{name:'save',description:'',effect:'write',run() { return ++writes; }}],
  {version:2,engines:[...engines],parallel:true,tokenBudget:10,confirm:['write']});
  try {
    const view = () => f.handle({type:'view',topicId:f.topicId,chat:true});
    f.handle(f.send('inspect',{...chat,workers:['claude']}));
    await until(() => !!view().run?.pending);
    const pending = view();
    gate.resolve();
    await until(() => view().run!.tokens > 10);
    f.handle({...f.change(pending),chat:true,type:'answer',runId:pending.run!.id,ticket:pending.run!.pending!.ticket,answer:true});
    await f.idle();
    expect(writes).toBe(0);
    expect(view().run?.status).toBe('blocked');
  } finally { f.close(); }
});
