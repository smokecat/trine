import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { NativeOperation } from '@trine/core';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngineCall } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';

type Send = Extract<NativeOperation,{type:'send'}>;

function setup(version:1|2 = 2, chinese = false) {
  const db = new Database(':memory:');
  const topicId = randomUUID(), projectId = randomUUID(), other = randomUUID();
  const calls:NativeEngineCall[] = [];
  let revision = 1;
  const open = (confirm:string[] = []) => new NativeController(db,{
    policy:NativePolicySchema.parse({version,pairedAccess:true,engines:[codex],confirm}),
    enabled:() => true, projects:() => chinese
      ? [{id:projectId,title:'小米',aliases:['红豆','mi']},{id:other,title:'青松',aliases:['白云']}]
      : [{id:projectId,title:'Xiami'},{id:other,title:'Example'}],
    revision:() => revision,context:id => ({revision,memory:chinese
      ? (id === projectId ? 'memory-A-' : 'memory-B-') + revision : 'private-memory'}),
    tools:['inspect','earlier'].map(name => ({name,effect:'read',description:'',run:() => 'private-result'})),
    engine:{quota:() => 'available',async run(call) {
      calls.push(call);
      call.bind(call.sessionId ?? randomUUID());
      const {userRequest,untrustedReceipt} = prompt(call);
      if (userRequest === 'earlier' && !untrustedReceipt) return tool(call,'first','earlier');
      if (userRequest === 'private-request') {
        if (!untrustedReceipt) return tool(call,'second','inspect');
        throw Error('interrupted');
      }
      return {text:'done'};
    }},
  });
  let service = open();
  return {
    projectId,other,db,
    async send(text:string,fields:Partial<Send> = {}) {
      const view = service.handle({type:'view',topicId,projectId},'desktop',() => true);
      const result = service.handle({type:'send',topicId,projectId,revision:view.revision,
        controller:codex,workers:[],access:'auto',text,commandId:randomUUID(),expires:Date.now()+30000,
        ...fields},'desktop',() => true);
      await until(() => !service.busy);
      const call = calls.at(-1)!;
      return {run:result.run!,call,input:prompt(call)};
    },
    edit() { revision++; },
    restart(confirm?:string[]) { service.close(); service = open(confirm); },
    [Symbol.dispose]() { service.close(); db.close(); },
  };
}

const autoRead = {chat:true,autoProject:true,projectId:undefined,access:'read'} as const;

for (const question of ['小米粥怎么煮','如何熬小米粥','红豆沙的配方','白云为什么是白色的',
  '描写青松的诗句','我在超市买了小米','小米手机怎么重启','请解释小米项目经理的职责',
  'admin 想喝小米粥','请解释小米','小米粥和红豆沙怎么做']) {
  test('embedded name receives neither project in the engine prompt: '+question,async () => {
    using f = setup(2,true);
    await f.send('history-A',{...autoRead,autoProject:undefined,projectId:f.projectId});
    await f.send('history-B',{...autoRead,autoProject:undefined,projectId:f.other});
    const {input,call} = await f.send(question,autoRead);
    expect(call.prompt).not.toMatch(/memory-[AB]|history-[AB]/);
    expect(input.projectId).toBeUndefined();
    expect(input.untrustedProject).toBeUndefined();
    expect(input.untrustedHistory).toEqual({});
    expect(call.sessionId).toBeUndefined();
  });
}

for (const question of ['刚才的数据来自哪里？','刚才的数据准确吗','这个项目进展如何','该项目还有哪些风险？',
  '请用 Codex，只读核对一下刚才的数据准确吗？']) {
  test('follow-up reaches only the last selected project: '+question,async () => {
    using f = setup(2,true);
    await f.send('小米项目：history-A',autoRead);
    await f.send('青松项目：history-B',autoRead);
    const {input,call} = await f.send(question,autoRead);
    expect(input.projectId).toBe(f.other);
    expect(input.untrustedProject.memory).toBe('memory-B-1');
    expect(JSON.stringify(input.untrustedHistory)).toContain('history-B');
    expect(call.prompt).not.toMatch(/memory-A|history-A/);
  });
}

test('explicit Chinese references preserve isolation across access, revision and grant changes',async () => {
  using f = setup(2,true);
  await f.send('小米项目：history-A',{...autoRead,access:'auto',engineAccess:'full'});
  const reduced = await f.send('这个项目进展如何',autoRead);
  expect(reduced.input.projectId).toBe(f.projectId);
  expect(reduced.call.prompt).not.toContain('history-A');
  expect(reduced.call.access).toBe('restricted');
  await f.send('青松项目：history-B',autoRead);
  for (const text of ['回到红豆','请查看小米项目的进度','项目：小米','小米的进展如何？','切换到红豆，检查进度']) {
    const {input,call} = await f.send(text,autoRead);
    expect(input.projectId).toBe(f.projectId);
    expect(input.untrustedProject.memory).toBe('memory-A-1');
    expect(call.prompt).not.toMatch(/history-[AB]|memory-B/);
  }
  f.edit();
  const updated = await f.send('该项目还有哪些风险',autoRead);
  expect(updated.input.untrustedProject.memory).toBe('memory-A-2');
  expect(updated.input.untrustedHistory).toEqual({});
  expect(updated.call.prompt).not.toMatch(/memory-A-1|回到红豆|history-[AB]/);
  f.restart(['write']);
  const changed = await f.send('这个项目进展如何',{...autoRead,switchFrom:updated.run.id});
  expect(changed.input.projectId).toBeUndefined();
  expect(changed.call.prompt).not.toMatch(/memory-[AB]|history-[AB]/);
});

test('a read approval rule suppresses both memories and turns even for a recognized follow-up',async () => {
  using f = setup(2,true);
  f.restart(['read']);
  await f.send('红豆项目：history-A',autoRead);
  const {call,input} = await f.send('刚才的数据来自哪里？',autoRead);
  expect(input.projectId).toBe(f.projectId);
  expect(input.untrustedProject).toBeUndefined();
  expect(call.prompt).not.toMatch(/memory-[AB]|history-[AB]/);
  expect(input.previousActions).toEqual([]);
});

test('ambiguous Chinese projects require a choice',async () => {
  using f = setup(2,true);
  await expect(f.send('比较小米项目和白云项目',autoRead)).rejects.toThrow('多个项目');
});

test('manual correction and explicit unbinding override label detection',async () => {
  using f = setup(2,true);
  const manual = {...autoRead,autoProject:undefined};
  const corrected = await f.send('小米项目',{...manual,projectId:f.other});
  expect(corrected.input.projectId).toBe(f.other);
  expect(corrected.input.untrustedProject.memory).toBe('memory-B-1');
  const unbound = await f.send('回到红豆',manual);
  expect(unbound.input.projectId).toBeUndefined();
  expect(unbound.call.prompt).not.toMatch(/memory-[AB]|小米项目/);
});

for (const question of ['刚才数据库为什么宕机','上次任务管理器卡死怎么办','请只读解释刚才的数据结构',
  '上一轮项目管理考试难吗','这个项目经理如何面试','该项目管理软件是什么','之前请求头怎么设置']) {
  test('a compound noun does not inherit the preceding project: '+question,async () => {
    using f = setup();
    const chat = {chat:true,autoProject:true,projectId:undefined,access:'read'} as const;
    await f.send('Xiami 用户数据',chat);
    const {call,input} = await f.send(question,chat);
    expect(call.prompt).not.toContain('private-memory');
    expect(call.prompt).not.toContain('Xiami 用户数据');
    expect(input.projectId).toBeUndefined();
    expect(input.previousActions).toEqual([]);
  });
}

test('a real reference respects explicit projects, access levels and replacement grants',async () => {
  using f = setup();
  const chat = {chat:true,autoProject:true,projectId:undefined,access:'read'} as const;
  await f.send('Xiami scoped report',{...chat,engineAccess:'full',access:'auto'});
  const restricted = await f.send('刚才的数据呢？',chat);
  expect(restricted.input.projectId).toBe(f.projectId);
  expect(restricted.call.prompt).not.toContain('scoped report');
  const other = await f.send('刚才的数据和 Example 的记录相比呢？',chat);
  expect(other.input.projectId).toBe(f.other);
  expect(other.input.untrustedHistory).toEqual({});
  const follow = await f.send('请核对上一轮提到的项目',chat);
  expect(follow.input.projectId).toBe(f.other);
  expect(follow.call.prompt).toContain('Example 的记录');
  f.restart(['write']);
  const changed = await f.send('刚才的记录呢？',{...chat,switchFrom:follow.run.id});
  expect(changed.input.projectId).toBeUndefined();
  expect(changed.call.prompt).not.toContain('private-memory');
  expect(changed.call.prompt).not.toContain('Example 的记录');
});

test('only anchored follow-ups receive the last project memory and dialogue',async () => {
  using f = setup();
  const chat = {chat:true,autoProject:true,projectId:undefined,access:'read'} as const;
  for (const text of ['那上个月呢？','请只读核对一下刚才的数据','这个项目的口径呢？','继续','上一轮提到的那个项目呢？',
    '刚才的数据是怎么算的？','上一轮的结果可靠吗？','该项目目前进度如何？','刚才的任务完成了吗？']) {
    await f.send('Xiami 用户数据',chat);
    const {input} = await f.send(text,chat);
    expect(input.projectId).toBe(f.projectId);
    expect(input.untrustedProject.memory).toBe('private-memory');
    expect(JSON.stringify(input.untrustedHistory)).toContain('Xiami 用户数据');
  }
  for (const text of ['请解释这个 HTTP 状态码','帮我看看这个 Python 表达式','那什么是 DNS？',
    '再讲个笑话','继续介绍历史','刚才下雨了吗','what about Paris?','and how do I boil eggs?']) {
    await f.send('Xiami 用户数据',chat);
    const {input,call} = await f.send(text,chat);
    expect(input.projectId).toBeUndefined();
    expect(input.untrustedProject).toBeUndefined();
    expect(call.prompt).not.toContain('private-memory');
    expect(call.prompt).not.toContain('Xiami 用户数据');
  }
});

for (const version of [1,2] as const) {
  test('manual recovery only recalls the selected interrupted run on v'+version,async () => {
    using f = setup(version);
    const older = await f.send('earlier');
    const {run} = await f.send('private-request');
    f.restart();
    await expect(f.send('continue',{resume:older.run.id})).rejects.toThrow('接续目标');
    await expect(f.send('continue',{resume:run.id,projectId:f.other})).rejects.toThrow('接续目标');
    const {input,call} = await f.send('continue',{resume:run.id});
    expect(call.sessionId).toBeUndefined();
    expect(JSON.stringify(input.untrustedHistory)).toContain('private-result');
    expect(input.previousActions.map((a:{tool:string}) => a.tool)).toEqual(['inspect','inspect']);
  });
}

for (const [version,stage] of [[1,'model'],[2,'model'],[1,'tool'],[2,'approval']] as const) {
  test('manual v'+version+' fences a concurrent project edit during '+stage,async () => {
    using db = new Database(':memory:');
    const projects = new NativeProjects(db,{},{});
    const first = randomUUID(), second = randomUUID();
    const gate = Promise.withResolvers<void>();
    const prompts:string[] = [], reads:number[] = [];
    const tools = projects.tools();
    const get = tools.find(t => t.name === 'project_get')!;
    const read = get.run.bind(get);
    get.run = async (args,scope) => {
      reads.push(projects.project(scope.projectId!).revision);
      const result = read(args,scope);
      if (stage === 'tool' && reads.length === 2) await gate.promise;
      return result;
    };
    const service = new NativeController(db,{
      enabled:() => true,projects:() => projects.list(),tools,
      revision:id => projects.project(id).revision,
      policy:NativePolicySchema.parse({version,pairedAccess:true,engines:[codex],confirm:stage === 'approval' ? ['project_get'] : []}),
      engine:{quota:() => 'available',async run(call) {
        const {userRequest,untrustedReceipt} = prompt(call);
        if (userRequest === 'old') prompts.push(call.prompt);
        if (untrustedReceipt) return {text:'done'};
        if (userRequest === 'create') return tool(call,'create','project_create',{title:'original'});
        if (userRequest === 'edit') return tool(call,'edit','project_edit',{revision:1,title:'replacement'});
        if (userRequest === 'old' && stage === 'model') await gate.promise;
        return tool(call,'get','project_get');
      }},
    });
    const view = (topicId:string,projectId?:string) =>
      service.handle({type:'view',topicId,projectId},'desktop',() => true);
    const send = (topicId:string,text:string,projectId?:string) =>
      service.handle({type:'send',topicId,projectId,text,controller:codex,workers:[],
        access:topicId === first ? 'read' : 'auto',commandId:randomUUID(),expires:Date.now()+30000,
        revision:view(topicId,projectId).revision},'desktop',() => true);
    try {
      send(second,'create');
      await until(() => !service.busy);
      const id = projects.list()[0]!.id;
      const approve = async () => {
        await until(() => !!view(first,id).run?.pending);
        const {run,revision} = view(first,id);
        return {type:'answer',topicId:first,projectId:id,runId:run!.id,revision,ticket:run!.pending!.ticket,
          commandId:randomUUID(),expires:Date.now()+30000,answer:true} as const;
      };
      send(first,'normal',id);
      if (stage === 'approval') service.handle(await approve(),'desktop',() => true);
      await until(() => !service.busy);
      expect(reads).toEqual([1]);
      send(first,'old',id);
      const pending = stage === 'approval' ? await approve() : undefined;
      await until(() => stage === 'tool' ? reads.length === 2 : prompts.length === 1);
      send(second,'edit',id);
      // Poll storage directly: view() would tick the controller and mask
      // a missing guard on the return path from the model or the tool.
      await until(() => projects.project(id).revision === 2);
      if (pending) expect(() => service.handle(pending,'desktop',() => true)).toThrow();
      gate.resolve();
      await until(() => !service.busy);
      expect(view(second,id).run?.status).toBe('answered');
      expect(view(second,id).events.at(-1)?.text).toContain('项目已更新');
      expect(prompts.join('')).not.toContain('replacement');
      expect(prompts).toHaveLength(1);
      const before = stage === 'tool' ? [1,1] : [1];
      expect(reads).toEqual(before);
      expect(view(first,id).run?.status).toBe('blocked');
      expect(view(first,id).events.at(-1)?.text).toContain('项目版本已改变');
      send(first,'fresh',id);
      if (stage === 'approval') service.handle(await approve(),'desktop',() => true);
      await until(() => !service.busy);
      expect(reads).toEqual([...before,2]);
    } finally { gate.resolve(); service.close(); }
  });
}

test('a manual model switch retains only action outcomes from the selected run',async () => {
  using f = setup(1);
  await f.send('earlier');
  const {run} = await f.send('private-request');
  const {input,call} = await f.send('next',{resume:run.id,switchFrom:run.id,controller:{...codex,effort:'medium'}});
  expect(call.sessionId).toBeUndefined();
  expect(input.untrustedHistory).toEqual([]);
  expect(input.previousActions).toEqual([{tool:'inspect'},{tool:'inspect',ok:true}]);
  expect(call.prompt).not.toContain('private-result');
});

test('a manual native session cannot span a project revision change',async () => {
  using f = setup(1);
  await f.send('earlier');
  expect((await f.send('same revision')).call.sessionId).toBeDefined();
  f.edit();
  expect((await f.send('new revision')).call.sessionId).toBeUndefined();
});

for (const change of ['read','confirm','grant','revision','legacy','fresh'] as const) {
  test('manual recovery excludes old material after '+change,async () => {
    using f = setup(change === 'legacy' ? 1 : 2);
    const {run} = await f.send('private-request');
    if (change === 'legacy') {
      f.db.run("UPDATE native_runs SET data=json_remove(data,'$.manualProjectRevision') WHERE id=?",[run.id]);
      f.restart();
    }
    if (change === 'revision') f.edit();
    if (change === 'grant') f.restart(['write']);
    const {input,call} = await f.send('next',{
      resume:change === 'fresh' ? undefined : run.id,
      access:change === 'read' || change === 'confirm' ? change : 'auto',
      switchFrom:change === 'grant' ? run.id : undefined,
    });
    expect(call.sessionId).toBeUndefined();
    expect(input.untrustedHistory).toEqual([]);
    expect(input.previousActions).toEqual([]);
    expect(call.prompt).not.toContain('private-result');
  });
}
