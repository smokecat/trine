import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeViewSchema, type NativeOperation } from '@trine/core';
import { loadAgentConfig } from '../app/config.ts';
import { NativeWorkspace } from './native-workspace.ts';
import { codex, fixture, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngineCall } from './native-engine.ts';

const engines = [codex,{engine:'claude',model:'synthetic'}, {engine:'gemini',model:'synthetic'}] as const;
const chat = {chat:true,autoController:true,autoProject:true,engineAccess:'full',access:'auto'} as const;
const quota = () => 'available' as const;

test('one chat returns to the original metric after changing project, engine, context window and process',async () => {
  const dir = mkdtempSync(join(tmpdir(),'native-chat-'));
  const home = join(dir,'home'), root = join(dir,'reports'), path = join(dir,'grant');
  mkdirSync(home);
  mkdirSync(root);
  const config = loadAgentConfig(['--server','http://localhost','--home',home],{TRINE_SUPER_NATIVE:path});
  const topicId = randomUUID();
  const calls: NativeEngineCall[] = [];
  const sources = [
    {name:'dashboard',identity:'demo-reader',description:'演示用户统计'},
    {name:'feishu',identity:'team-reader',description:'演示商机报表'},
  ];
  const routes = {fast:{...engines[2],model:'quick',effort:'low'},deep:{...codex,model:'reason',effort:'high'}};
  const open = (feeds?: unknown) => {
    writeFileSync(path,JSON.stringify({version:2,pairedAccess:true,engines,routes,roots:{demo:root},feeds}),{mode:0o600});
    return new NativeWorkspace({config,machine:'test',available:() => false,router:{async nativeTask() { throw Error(); }},
      engine:{quota,async run(call) {
        calls.push(call);
        call.bind(call.sessionId ?? randomUUID());
        const {userRequest:text,untrustedReceipt:r,untrustedProject:p} = prompt(call);
        if (text.startsWith('create ')) {
          const first = text.endsWith('one');
          if (!r) return tool(call,'new','project_create',{title:first ? 'Xiami' : 'Example Union',
            aliases:first ? ['虾米'] : ['EU'],sources:[sources[first ? 0 : 1]]});
          if (r.tool === 'project_create') return tool(call,'memo','memory_save',{kind:'decision',
            title:'定义',text:first ? '仅统计去重活跃用户' : '仅香港组商机',source:'demo'});
          return {text:r.ok ? 'ok' : 'failed'};
        }
        if (text.startsWith('fill')) return {text:'x'.repeat(3000)};
        if (!r) return tool(call,'read','source_read',{name:p.sources[0].name,identity:p.sources[0].identity});
        return {text:r.ok ? '本次按自然月核算 '+r.value.untrustedMaterial.text : r.value};
      }}},'epoch',() => true);
  };
  let workspace = open();
  const handle = (op: NativeOperation) => NativeViewSchema.parse(workspace.controller.handle(op,'desktop',() => true));
  const view = () => handle({type:'view',topicId,chat:true});
  const send = async (text:string,fields:Partial<Extract<NativeOperation,{type:'send'}>> = {}) => {
    const latest = view();
    handle({type:'send',topicId,revision:latest.revision,controller:codex,workers:[],text,...chat,...fields,
      commandId:randomUUID(),expires:Date.now()+30000,switchFrom:latest.run?.id});
    await until(() => !workspace.controller.busy);
    const v = view();
    expect(v.run?.status).toBe('answered');
    return v;
  };
  try {
    const one = (await send('create one',{autoProject:undefined})).projectId!;
    const two = (await send('create two',{autoProject:undefined})).projectId!;
    expect(one).toBeTruthy();
    expect(two).not.toBe(one);
    workspace.close();
    const feeds = sources.map(({name,identity},i) => ({projectId:i ? two : one,name,identity,
      location:{kind:'local',alias:'demo',path:name}}));
    workspace = open(feeds);
    writeFileSync(join(root,'dashboard'),'sample=120');
    writeFileSync(join(root,'feishu'),'HK-sample');
    const x = await send('xiami现在用户数据是多少');
    expect(x.projectId).toBe(one);
    expect(x.run?.controller).toEqual(routes.fast);
    expect(x.events.at(-1)?.text).toContain('sample=120');
    expect(calls.at(-2)?.prompt).toContain('仅统计去重活跃用户');
    const eu = await send('eu feishu待办单香港组有哪些商机');
    expect(eu.projectId).toBe(two);
    expect(eu.events.at(-1)?.text).toContain('HK-sample');
    expect(eu.events.some(e => e.projectId === one && e.text.includes('sample=120'))).toBeTrue();
    expect(calls.at(-2)?.prompt).not.toMatch(/demo-reader|去重活跃|sample=120/);
    expect(calls.at(-2)?.prompt).toContain('仅香港组商机');
    for (let i=0; i<27; i++) await send('fill '+i,{autoProject:undefined,projectId:one});
    workspace.close();
    workspace = open(feeds);
    writeFileSync(join(root,'dashboard'),'sample=132');
    const back = await send('分析 Xiami 用户数据环比变化，深入核验计算依据');
    expect(back.projectId).toBe(one);
    expect(back.run?.controller).toEqual(routes.deep);
    expect(back.events.at(-1)?.text).toContain('sample=132');
    const call = calls.at(-2)!;
    expect(call.sessionId).toBeUndefined();
    expect(call.prompt).not.toMatch(/HK-sample|team-reader|仅香港组/);
    expect(call.prompt).toContain('按自然月核算 sample=120');
    expect(prompt(call).untrustedHistory.compacted).toBeTrue();
    expect(JSON.stringify(prompt(call).untrustedHistory).length).toBeLessThanOrEqual(12000);
    expect(calls.every(c => c.access === 'full')).toBeTrue();
    const manual = await send('回到虾米',{autoController:undefined,controller:{engine:'claude',model:'chosen',effort:'medium'},
      access:'read',engineAccess:'restricted'});
    expect(manual.projectId).toBe(one);
    expect(calls.at(-1)).toMatchObject({engine:'claude',model:'chosen',effort:'medium',access:'restricted'});
    expect(calls.at(-2)?.prompt).not.toContain('sample=132');
  } finally {
    workspace.close();
    rmSync(dir,{recursive:true});
  }
});

test('legacy and read-only requests cannot accidentally start a full engine', async () => {
  const calls:NativeEngineCall[] = [];
  const f = fixture({quota,async run(c) { calls.push(c); return {text:'ok'}; }});
  try {
    expect(() => f.handle(f.send('try',chat))).toThrow('完全访问');
    f.handle(f.send('old',{access:'auto'}));
    await f.idle();
    expect(calls[0]?.access).toBe('restricted');
    expect(() => f.handle(f.send('try',{...chat,access:'read'}))).toThrow();
    expect(calls).toHaveLength(1);
  } finally { f.close(); }
});

test('Auto checks quota, honours an explicit engine and refuses ambiguous projects before disclosure',async () => {
  const calls:NativeEngineCall[] = [];
  const f = fixture({quota:id => id === 'gemini' ? 'exhausted' : 'unknown',
    async run(call) { calls.push(call); return {text:'done'}; }},[],{version:2,engines:[...engines]});
  try {
    expect(() => f.handle(f.send('Example 与 Synthetic',chat))).toThrow('多个项目');
    expect(() => f.handle(f.send('请用 Gemini 核对',chat))).toThrow('不可用');
    const v = f.handle(f.send('Example',chat));
    expect(v.projectId).toBe(f.projects[1]!.id);
    expect(v.run?.controller).toEqual({engine:'claude',model:'synthetic',effort:'low'});
    await f.idle();
    expect(f.handle(f.send('那上月呢',chat)).projectId).toBe(v.projectId);
    await f.idle();
    expect(f.handle(f.send('用 Codex 回答',chat)).run?.controller).toEqual(codex);
    await f.idle();
    expect(calls).toHaveLength(3);
  } finally { f.close(); }
});

test('a machine ceiling, confirmation mode and read-only mode each fence native tools', async () => {
  for (const engineAccess of ['full','restricted'] as const) {
    const f = fixture({quota,async run() { throw Error(); }},[],{version:2,engineAccess});
    try {
      for (const access of ['read','confirm'] as const)
        expect(() => f.handle(f.send('try',{...chat,access}))).toThrow('完全访问');
      if (engineAccess === 'restricted') expect(() => f.handle(f.send('try',chat))).toThrow('完全访问');
      expect(f.view().revision).toBe(0);
    } finally { f.close(); }
  }
});
