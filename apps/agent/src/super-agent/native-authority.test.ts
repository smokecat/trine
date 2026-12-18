import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_RECOVERY_BLOCKED, NativeViewSchema, type NativeGroup, type NativeOperation } from '@trine/core';
import { NativeController, NativePolicySchema, authorityDigest } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngine, NativeEngineCall } from './native-engine.ts';
import { digest } from './native-ledger.ts';
import { NativeToolError, type NativeTool } from './native-tool.ts';

type Options = ConstructorParameters<typeof NativeController>[1];
type Send = Extract<NativeOperation,{type:'send'}>;
type Action = Extract<NativeOperation,{type:'control'}>['action'];

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

const claude = {engine:'claude',model:'synthetic'} as const;
const parse = (policy: object) => NativePolicySchema.parse({version:2,pairedAccess:true,engines:[codex],...policy});

// One ledger file, reopened with a different grant like an agent restart.
function harness(run: NativeEngine['run']) {
  const home = mkdtempSync(join(tmpdir(),'native-authority-'));
  const file = join(home,'ledger.sqlite');
  const topicId = randomUUID();
  const projects = [{id:randomUUID(),title:'Synthetic'},{id:randomUUID(),title:'Example'}];
  const now = 1_000_000;
  let db: Database | undefined, service: NativeController | undefined;
  const close = () => { service?.close(); db?.close(); service = db = undefined; };
  cleanup.push(() => { close(); rmSync(home,{recursive:true}); });
  const open = (policy: object = {}, extra: Partial<Options> = {}) => {
    close();
    db = new Database(file);
    service = new NativeController(db,{policy:parse(policy),engine:{quota:() => 'available',run},
      tools:[],projects:() => projects,revision:() => 1,enabled:() => true,now:() => now,...extra});
  };
  const handle = (op: NativeOperation) => NativeViewSchema.parse(service!.handle(op,'desktop',() => true));
  const view = () => handle({type:'view',topicId,chat:true});
  const change = () => ({topicId,revision:view().revision,commandId:randomUUID(),expires:now+30000});
  const send = (text: string, fields: Partial<Send> = {}) => handle({...change(),type:'send',chat:true,text,
    controller:codex,access:'auto',engineAccess:'full',workers:[],...fields});
  const control = (group: NativeGroup, action: Action, text?: string) => handle({...change(),type:'control',chat:true,
    projectId:group.projectId,runId:group.runId,groupId:group.id,version:group.version,action,text});
  return {
    topicId,projects,open,handle,view,send,control,
    get db() { return db!; },
    idle: () => until(() => !service!.busy),
  };
}

// A group as 0.37 left it: stopped after a native tool, held for an
// acknowledgement, in a ledger that has never heard of authorities.
async function legacy() {
  const prompts: ReturnType<typeof prompt>[] = [];
  const h = harness(async call => {
    const input = prompt(call);
    prompts.push(input);
    if (input.userRequest === 'long job' && !input.priorAttempt) {
      call.onNativeTool?.('Bash');
      throw Error('synthetic engine failure');
    }
    return {text:'reply to '+input.userRequest};
  });
  const original = {roots:{repo:'/srv/synthetic'},ssh:{box:'/srv/remote'}};
  h.open(original);
  h.send('first question');
  await h.idle();
  h.send('long job');
  await h.idle();
  const row = h.db.query<{id:string;data:string},[]>('SELECT id,data FROM native_runs ORDER BY seq DESC LIMIT 1').get()!;
  const data = JSON.parse(row.data);
  expect(data).toMatchObject({status:'blocked',engineAccess:'full'});
  Object.assign(data.group,{review:true,nativePending:1});
  h.db.run('UPDATE native_runs SET data=? WHERE id=?',[JSON.stringify(data),row.id]);
  h.db.run('DELETE FROM native_grant_authorities');
  return {...h,original,prompts,blocked:row.id};
}

const trimmed = {workdir:'/srv/work',routes:{fast:codex},callLimit:80,tokenBudget:500000,maxMinutes:45};

test('an upgraded, then trimmed grant keeps history, the input mode and a held group usable', async () => {
  const h = await legacy();
  // Step one of the rollout: the new version loads the old file once.
  h.open(h.original);
  expect(h.view().run?.grantChanged).toBeUndefined();
  // Step two: directory lists go, a working area and other tuning arrive.
  h.open(trimmed);
  const view = h.view();
  expect(view.run).toMatchObject({id:h.blocked,engineAccess:'full'});
  expect(view.run?.grantChanged).toBeUndefined();
  const group = view.groups!.find(g => g.runId === h.blocked)!;
  expect(group.status).toBe('blocked');
  expect(group.review).toBeUndefined();
  expect(group.summary.startsWith(NATIVE_RECOVERY_BLOCKED)).toBeFalse();
  // No acknowledgement step: continue directly.
  h.control(group,'resume');
  await h.idle();
  const resumed = h.prompts.at(-1)!;
  expect(resumed.priorAttempt).toEqual({nativeToolsObserved:true});
  expect(resumed.priorNativeToolsObserved).toBeTrue();
  expect(resumed.untrustedHistory.resume).toMatchObject({request:'long job',interrupted:'blocked'});
  expect(resumed.untrustedHistory.recent).toMatchObject([{request:'first question',reply:'reply to first question'}]);
  expect(h.view().groups!.find(g => g.id === group.id)).toMatchObject({status:'answered',summary:'reply to long job'});
  // A new request needs no switch confirmation and still recalls the topic.
  h.send('follow up');
  await h.idle();
  expect(h.prompts.at(-1)!.untrustedHistory.recent.map((t: {request:string}) => t.request))
    .toEqual(['first question','long job']);
});

test('the compatibility acknowledgement still clears a hold written by an earlier version', async () => {
  const h = await legacy();
  h.open(h.original);
  const group = h.view().groups!.find(g => g.runId === h.blocked)!;
  h.control(group,'reconcile');
  const after = h.view().groups!.find(g => g.id === group.id)!;
  expect(after).toMatchObject({status:'blocked',version:group.version+1});
  expect(() => h.control(after,'reconcile')).toThrow('无需核对');
});

test('a held full-access group can be replaced or cancelled without acknowledging it first', async () => {
  for (const action of ['replace','cancel'] as const) {
    const h = await legacy();
    h.open(h.original);
    h.open(trimmed);
    const group = h.view().groups!.find(g => g.runId === h.blocked)!;
    if (action === 'cancel') {
      h.handle({type:'cancel',chat:true,topicId:h.topicId,projectId:group.projectId,runId:group.runId,
        revision:h.view().revision,commandId:randomUUID(),expires:1_030_000});
      expect(h.view().groups!.find(g => g.id === group.id)?.status).toBe('cancelled');
    } else {
      h.control(group,'replace','another job');
      await h.idle();
      expect(h.prompts.at(-1)).toMatchObject({userRequest:'another job',priorAttempt:{nativeToolsObserved:true}});
      expect(h.view().groups!.find(g => g.id === group.id)?.status).toBe('answered');
    }
  }
});

test('a real tightening still cuts recall and direct continuation', async () => {
  const tighter = [{confirm:['write']},{engineAccess:'restricted'},{autonomous:false},{cliAccounts:{codex:'a'.repeat(64)}}];
  for (const change of tighter) {
    const h = await legacy();
    h.open(h.original);
    h.open({...trimmed,...change});
    const view = h.view();
    expect(view.run?.grantChanged).toBeTrue();
    const group = view.groups!.find(g => g.runId === h.blocked)!;
    expect(group.summary.startsWith(NATIVE_RECOVERY_BLOCKED)).toBeTrue();
    expect(() => h.control(group,'resume')).toThrow('授权已变化');
    const engineAccess = 'engineAccess' in change ? 'restricted' : 'full';
    expect(() => h.send('new request',{engineAccess})).toThrow('机器授权已变化');
    const before = h.prompts.length;
    h.send('new request',{engineAccess,switchFrom:h.blocked});
    await h.idle();
    expect(h.prompts).toHaveLength(before+1);
    expect(h.prompts.at(-1)!.untrustedHistory).toEqual({});
  }
});

test('a restricted turn on a full-access machine stays tied to the exact grant', async () => {
  const prompts: ReturnType<typeof prompt>[] = [];
  const h = harness(async call => {
    const input = prompt(call);
    prompts.push(input);
    return {text:'reply to '+input.userRequest};
  });
  const original = {roots:{repo:'/srv/synthetic'},ssh:{box:'/srv/remote'}};
  h.open(original);
  h.send('restricted question',{engineAccess:'restricted'});
  await h.idle();
  // Dropping the directory lists changes what a restricted turn may reach.
  h.open(trimmed);
  const view = h.view();
  expect(view.run).toMatchObject({engineAccess:'restricted',grantChanged:true});
  expect(() => h.send('next',{engineAccess:'restricted'})).toThrow('机器授权已变化');
  expect(() => h.send('next')).toThrow('机器授权已变化');
  h.send('next',{switchFrom:view.run!.id});
  await h.idle();
  expect(prompts.at(-1)!.untrustedHistory).toEqual({});
  // The full-access turn that followed is recognised across the next edit.
  h.open({...trimmed,callLimit:90});
  expect(h.view().run?.grantChanged).toBeUndefined();
  h.send('after');
  await h.idle();
  expect(prompts.at(-1)!.untrustedHistory.recent.map((t: {request:string}) => t.request)).toEqual(['next']);
});

test('a grant this version never loaded is not recognised later', async () => {
  const h = await legacy();
  // The first step was skipped, so nothing ties the old hash to an authority.
  h.open(trimmed);
  expect(h.view().run?.grantChanged).toBeTrue();
  const group = h.view().groups!.find(g => g.runId === h.blocked)!;
  expect(() => h.control(group,'resume')).toThrow('授权已变化');
});

test('authority ignores what full access already covers and nothing else', () => {
  const base = parse({roots:{repo:'/srv/synthetic'},ssh:{box:'/srv/remote'}});
  const same = [trimmed,{roots:{other:'/srv/other'}},{parallel:true,engines:[codex,claude]},
    {longTasks:{tokenBudget:1000,maxMinutes:10}}];
  for (const policy of same) {
    expect(digest(parse(policy))).not.toBe(digest(base));
    expect(authorityDigest(parse(policy))).toBe(authorityDigest(base));
  }
  for (const policy of [{confirm:['write']},{confirm:['read','write']},{autonomous:false},
    {cliAccounts:{codex:'b'.repeat(64)}},{engineAccess:'restricted'}])
    expect(authorityDigest(parse(policy))).not.toBe(authorityDigest(base));
  expect(authorityDigest(parse({confirm:['write','read']}))).toBe(authorityDigest(parse({confirm:['read','write']})));
  // A restricted grant is its directory lists, so every field counts.
  const narrow = parse({engineAccess:'restricted',roots:{repo:'/srv/synthetic'}});
  expect(authorityDigest(narrow)).toBe(digest(narrow));
  expect(authorityDigest(parse({engineAccess:'restricted'}))).not.toBe(authorityDigest(narrow));
  // The working area is optional and absent from an existing grant's hash.
  expect('workdir' in parse({})).toBeFalse();
  expect(() => parse({roots:{'host.local':'/srv/synthetic'}})).toThrow();
  expect(() => parse({workdir:'relative/path'})).toThrow();
});

test('a full-access turn runs in the project directory or in its own group directory', async () => {
  const calls: NativeEngineCall[] = [];
  const lookups: string[] = [];
  const h = harness(async call => {
    calls.push(call);
    const input = prompt(call);
    if (input.assignment) return {text:'report'};
    if (input.userRequest === 'delegate' && !input.untrustedWorkers.reports.length)
      return tool(call,'x','collaborate',{jobs:[{role:'execute',engine:'claude',prompt:'part'}]});
    return {text:'done'};
  });
  const [bound,missing] = h.projects.map(p => p.id);
  h.open({parallel:true,engines:[codex,claude]},{directory:id => {
    lookups.push(id);
    if (id === missing) throw new NativeToolError('项目目录已变更，请核对绑定');
    return '/srv/synthetic/app';
  }});
  const group = (runId: string) => h.view().groups!.find(g => g.runId === runId)!;

  const a = h.send('one').run!.id, b = h.send('two').run!.id;
  await h.idle();
  expect(calls.map(c => c.cwd)).toEqual([undefined,undefined]);
  expect(calls.map(c => c.workDir).sort()).toEqual(['groups/'+group(a).id,'groups/'+group(b).id].sort());
  expect(calls[0]!.prompt).toContain('为本组准备的独立工作目录');
  expect(calls[0]!.prompt).toContain('直接使用原生工具');
  expect(calls[0]!.prompt).toContain('trine-agent restart');

  calls.length = 0;
  const c = h.send('delegate',{workers:['claude']}).run!.id;
  await h.idle();
  const job = group(c).jobs[0]!;
  expect(calls.find(x => prompt(x).assignment)).toMatchObject({access:'full',workDir:'groups/'+group(c).id+'/'+job.id});

  calls.length = 0;
  h.send('in project',{projectId:bound});
  await h.idle();
  expect(calls[0]).toMatchObject({cwd:'/srv/synthetic/app'});
  expect(calls[0]!.workDir).toBeUndefined();
  expect(calls[0]!.prompt).toContain('本轮项目的工作区 /srv/synthetic/app');

  // A bound directory that moved starts nothing anywhere else.
  calls.length = 0;
  const d = h.send('moved',{projectId:missing}).run!.id;
  await h.idle();
  expect(calls).toEqual([]);
  expect(h.handle({type:'view',topicId:h.topicId,chat:true,groupId:group(d).id}).groups![0])
    .toMatchObject({status:'blocked',summary:'项目目录已变更，请核对绑定'});

  // A request narrowed to restricted access never looks at the machine.
  calls.length = lookups.length = 0;
  h.send('narrow',{projectId:bound,engineAccess:'restricted'});
  await h.idle();
  expect(lookups).toEqual([]);
  expect(calls[0]!.cwd).toBeUndefined();
  expect(calls[0]!.workDir).toBeUndefined();
  expect(calls[0]!.prompt).not.toContain('直接使用原生工具');
});

test('readers with nothing to read are not offered to a full-access turn', async () => {
  const ran: string[] = [];
  const names = ['project_get','workspace_list','workspace_read','ssh_read','source_read'];
  const tools: NativeTool[] = names.map(name => ({name,description:'',effect:'read',run() { ran.push(name); return 'ok'; }}));
  let request: string | undefined;
  const offered: string[][] = [];
  const receipts: {ok:boolean;value?:string}[] = [];
  const h = harness(async call => {
    const input = prompt(call);
    if (input.untrustedReceipt) { receipts.push(input.untrustedReceipt); return {text:'done'}; }
    offered.push(input.tools.map((t: {name:string}) => t.name));
    return request ? tool(call,'x',request) : {text:'done'};
  });
  const [fed,other] = h.projects.map(p => p.id);
  const show = async (fields: Partial<Send> = {}) => {
    h.send('look',fields);
    await h.idle();
    return offered.at(-1)!.filter(name => names.includes(name));
  };

  // A confirmation rule may still name a reader that is hidden this turn.
  h.open({confirm:['ssh_read']},{tools});
  expect(await show()).toEqual(['project_get']);
  expect(await show({engineAccess:'restricted'})).toEqual(names);
  request = 'workspace_read';
  await show();
  expect(receipts.at(-1)).toMatchObject({ok:false,value:'工具不存在，请从可用能力中选择'});
  expect(ran).toEqual([]);
  request = undefined;

  h.open({roots:{repo:'/srv/synthetic'}},{tools});
  expect(await show({switchFrom:h.view().run!.id})).toEqual(['project_get','workspace_list','workspace_read']);
  h.open({ssh:{box:'/srv/remote'}},{tools});
  expect(await show()).toEqual(['project_get','workspace_list','ssh_read']);

  h.open({roots:{repo:'/srv/synthetic'},feeds:[{projectId:fed,name:'report',identity:'synthetic',
    location:{kind:'local',alias:'repo',path:''}}]},{tools});
  expect(await show({projectId:fed})).toEqual(['project_get','workspace_list','workspace_read','source_read']);
  expect(await show({projectId:other})).toEqual(['project_get','workspace_list','workspace_read']);
});
