import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { NativeOperationSchema, type NativeOperation } from '@trine/core';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, until } from './native-controller.fixture.ts';
import type { NativeEngineCall } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';
import type { NativeScope } from './native-tool.ts';

type Send = Extract<NativeOperation,{type:'send'}>;
const manual = {autoProject:undefined};

const labels = {A:['红豆','mi','Xiami','共同'],B:['白云','小米云','mi-pro','Xiami Lab','共同','EU']};
const compact = {A:['mi','红豆','Xiaomi'],B:['EU','小米云','mi-pro']};

async function setup(aliases = labels, autoController?:true) {
  const db = new Database(':memory:');
  const topicId = randomUUID(), projects = new NativeProjects(db,{},{});
  const tools = projects.tools(), calls:NativeEngineCall[] = [];
  function write(name:string, args:unknown, projectId?:string) {
    const scope:NativeScope = {topicId,owner:'paired',runId:randomUUID(),callId:name,
      projectId,readOnly:false,signal:new AbortController().signal,guard() {},bind(id) { scope.projectId=id; }};
    tools.find(t => t.name === name)!.run(args,scope);
    return scope.projectId!;
  }
  const A = write('project_create',{title:'小米',aliases:aliases.A});
  const B = write('project_create',{title:'青松',aliases:aliases.B});
  const save = (id:string,text:string) =>
    write('memory_save',{kind:'decision',title:text,text,source:'synthetic'},id);
  save(A,'MEM_A');
  save(B,'MEM_B');
  const open = (confirm:string[] = []) => new NativeController(db,{
    policy:NativePolicySchema.parse({version:2,pairedAccess:true,engines:[codex],confirm}),
    enabled:() => true,tools,projects:() => projects.list(),labels:() => projects.labels(),
    revision:id => projects.project(id).revision,context:(id,q) => projects.context(id,q),
    engine:{quota:() => 'available',async run(call) {
      calls.push(call);
      call.bind(randomUUID());
      return {text:'done'};
    }},
  });
  let service = open();
  async function send(text:string,fields:Partial<Send> = {}) {
    const before = calls.length;
    const {revision,run} = service.handle({type:'view',topicId,chat:true},'paired',() => true);
    const view = service.handle(NativeOperationSchema.parse({type:'send',topicId,chat:true,autoProject:true,
      controller:codex,autoController,workers:[],access:'read',engineAccess:'restricted',text,revision,switchFrom:run?.id,
      commandId:randomUUID(),expires:Date.now()+30000,...fields}),'paired',() => true);
    await until(() => !service.busy);
    expect(calls).toHaveLength(before+1);
    const call = calls[before]!;
    expect(call.sessionId).toBeUndefined();
    expect(prompt(call).projectId).toBe(view.projectId);
    expect(call.access).toBe(fields.engineAccess ?? 'restricted');
    expect(prompt(call).userRequest).toBe(text);
    return call;
  }
  await send('HIST_A',{...manual,projectId:A});
  await send('HIST_B',{...manual,projectId:B});
  return {
    A,B,calls,send,
    edit() { write('project_edit',{revision:1,title:'新青松'},B); save(B,'MEM_NEW'); },
    tighten(rule = 'read') { service.close(); service = open([rule]); },
    [Symbol.dispose]() { service.close(); db.close(); },
  };
}

function markers(call:NativeEngineCall) {
  return [...new Set(call.prompt.match(/(?:MEM|HIST)_\w+/g))].sort();
}

const cases = {
  none:['小米粥和白云有什么关系','红豆沙配青松茶','吃小米粥看白云','小米手机怎么重启',
    '小米项目经理的职责','我买了mi手机','mi粥怎么煮','这段mi是什么意思','小米粥和mi粉',
    '解释 mi-band 的用法','foo-mi','mi_2','admin','前缀Xiami后缀','请解释小米',
    '刚才的数据的类型怎么定义','上次任务的英文怎么说','这个项目的经理怎么面试','上一轮的问题的语法对吗',
    '继续介绍历史','那什么是 DNS？',
    '我买了 mi 手机','mi 是什么单位','请解释 mi','miandmi','mi_band','émi',
    'mi‑band','mi－band', // Non-breaking and fullwidth hyphens.
    '刚才的数据的英文怎么说','这个项目的英文单词怎么拼',
    'this project’s name in English',"this project's spelling in French",
    '请帮我看下小米粥怎么煮','小米粥和青松茶怎么做','小米项目经理怎么面试'],
  A:['小米','回到红豆','小米的进展如何？','请帮我看看小米项目','小米项目怎么样了？',
    '关于小米项目，帮我总结一下','我想了解红豆项目的进度','帮我查一下小米最近的进展',
    '看看小米','小米项目现在有什么风险？','小米，进展如何？','切换到ＭＩ','mi项目的进度',
    '请用 Codex，只读查看mi的进度','Xiami现在用户数据是多少','小米项目：白云为什么是白色的',
    '小米项目和红豆项目','小米项目：解释 mi-band',
    '项目：小米','帮我看下小米项目','帮我看一下红豆这个项目最近的进展','请问小米这个项目进度如何',
    '小米项目进度如何，有什么风险','我想知道小米项目的进展','小米项目的最新进展',
    'MI','mi 用户数据','请只读核对 MI 的报表','回到 mi，检查进度',
    '小米项目和mi-band','小米项目、青松茶好喝吗'],
  B:['小米云','请查看小米云项目的进展','回到小米云','MI-PRO','Xiami Lab 用户数据',
    '青松项目：查小米粥怎么煮','白云项目：分析 mi-band','刚才的数据来自哪里？','那上月呢',
    '请用 Codex，只读核对一下刚才的口径','上一轮提到的那个项目呢','该项目还有哪些风险','继续',
    '青松项目：mi 是什么单位','小米粥和青松项目','刚才的数据和青松项目相比呢',
    'EU 合成商机','eu feishu待办单香港组有哪些商机','刚才的数据的来源是什么',
    '上次任务的结果呢','该项目的最新进展如何',"this project's status"],
  ambiguous:['共同项目','比较小米项目和白云项目','小米和青松的进度','对比 mi 和青松项目',
    '小米项目：对比青松项目','小米云和小米的进展','Xiami Lab 与 Xiami',
    '小米，青松进度','小米项目和青松项目对比','小米和青松项目哪个风险更高','小米项目和青松项目有什么区别',
    '比较小米和青松','mi 和 青松项目','对比 mi 和 EU 的报表','小米项目、青松项目','小米项目：也请看看青松项目'],
};
function checkRoutes(name:string, inputs:typeof cases, aliases = labels, autoController?:true) {
  for (const key of Object.keys(inputs) as (keyof typeof cases)[]) {
    for (const text of inputs[key]) test(name+' '+key+' / '+text,async () => {
      using f = await setup(aliases,autoController);
      if (key === 'ambiguous') {
        // Include the actual engine input markers in a failed ambiguity check.
        const result = await f.send(text).then(call => ({
          project:f.A === prompt(call).projectId ? 'A' : f.B === prompt(call).projectId ? 'B' : undefined,
          markers:markers(call),
        }), (error:Error) => error.message);
        expect(result).toEqual(expect.stringContaining('多个项目'));
        expect(f.calls).toHaveLength(2);
        return;
      }
      const call = await f.send(text);
      const input = prompt(call);
      expect(markers(call)).toEqual(key === 'none' ? [] : ['HIST_'+key,'MEM_'+key]);
      expect(input.projectId).toBe(key === 'none' ? undefined : f[key]);
      if (key === 'none') {
        expect(input.untrustedProject).toBeUndefined();
        expect(input.untrustedHistory).toEqual({});
        expect(input.previousActions).toEqual([]);
      } else {
        expect(input.untrustedProject.memory).toMatchObject([{text:'MEM_'+key}]);
        expect(input.untrustedHistory.recent).toMatchObject([{request:'HIST_'+key,reply:'done'}]);
      }
    });
  }
}
checkRoutes('chat project',cases);

const comparisons = ['foo-mi项目和青松项目的进度','青松项目和foo-mi项目的进度'];
const boundaries = {
  none:['mi 手机怎么清除用户数据？','mi 手机如何恢复已删除的用户数据','mi 手机上怎么添加待办',
    'mi 是什么单位？我在读一份汽车报表','mi 手机销量如何','小米手机怎么清除用户数据？',
    '我买了 mi 手机','mi 是什么单位','请解释 mi','小米手机怎么重启','夏mi天','mi-band',
    '小米项目经理和青松项目经理的区别','小米项目管理和青松项目管理的区别','mi 手机备份报表'],
  A:['请切换到小米项目并检查进度','小米项目本周进展如何','请介绍一下小米项目','mi项目的进度',
    '小米项目和红豆项目进度分别如何','小米项目和青松茶有什么区别','小米项目：手机销量如何'],
  B:['mi 手机怎么查青松项目的报表','mi 是什么单位？再查一下青松项目的报表',
    '请查一下 EU 项目现在有哪些风险','请查一下 EU 项目现在有哪些商机',
    '请用 Codex，eu feishu待办单香港组有哪些商机','EU feishu 待办单香港组有哪些商机',
    'EU 合成商机','小米云','MI-PRO','青松项目和小米粥有什么关系','请查看 mi-pro 项目的进度'],
  ambiguous:[...comparisons,'小米项目和青松项目进度分别如何','小米项目和青松项目进度对比','小米项目与青松项目区别在哪？',
    '小米项目以及青松项目的进度','请对比小米项目和青松项目的进度','小米项目和青松项目谁的进度更快？',
    '青松项目和小米项目谁的进度更快？','青松项目以及小米项目的进度','我想对比小米项目和青松项目的进度',
    '小米项目进展如何？青松项目呢？','小米项目和青松项目都怎么样了','小米项目和青松项目哪个风险更高',
    '那青松项目与小米项目进度对比呢？','红豆项目与 EU 项目区别在哪？','小米项目、青松项目进展分别怎样',
    '请帮忙对比小米项目和青松项目的进度','如何比较小米项目与青松项目的风险','小米项目 vs 青松项目谁更快',
    '小米项目和青松的进度对比','小米项目；青松项目进展如何','请介绍一下小米项目，再介绍一下青松项目'],
};
checkRoutes('auto',boundaries,labels,true);
checkRoutes('compact',boundaries,compact,true);
checkRoutes('registered comparison',{none:[],A:['foo-mi项目的进度'],B:[],ambiguous:comparisons},
  {...labels,A:[...labels.A,'foo-mi']},true);

test('buying a device named like a project leaves the turn and continuation unbound',async () => {
  using f = await setup(labels,true);
  expect(markers(await f.send('回到小米',{...manual,projectId:f.A}))).toEqual(['HIST_A','MEM_A']);
  const text = '我买了 mi-pro 手机';
  const device = await f.send(text);
  const next = await f.send('继续');
  expect([device,next].map(markers)).toEqual([[],[]]);
  for (const call of [device,next]) {
    expect(prompt(call).projectId).toBeUndefined();
    expect(prompt(call).untrustedProject).toBeUndefined();
  }
  expect(prompt(next).untrustedHistory.recent[0].request).toBe(text);
  const project = await f.send('mi-pro项目的进度');
  expect(markers(project)).toEqual(['HIST_B','MEM_B']);
  expect(project.prompt).not.toContain(text);
  expect(markers(await f.send('继续'))).toEqual(['HIST_B','MEM_B']);
});

checkRoutes('follow-up',{
  none:['请解释一下 continue','请解释同比','请解释环比','请解释一下同比','请解释一下环比','请解释同比是什么意思'],
  A:['请解释一下小米项目的进度'],
  B:['那这个项目呢','刚才的数据是怎么计算的','刚才的数据是怎么算的','那上月呢','同比','环比呢','continue',
    '请解释一下刚才的数据是怎么计算的','请用 Codex，只读核对一下刚才的口径'],
  ambiguous:['刚才的小米项目和青松项目进度分别如何'],
},labels,true);

checkRoutes('engine alias',{
  none:['请用 Codex，解释一下 HTTP 缓存','使用 Codex: 解释 HTTP 缓存','主控：Codex，解释一下 HTTP 缓存',
    'use Codex explain HTTP caching','请用 Codex'],
  A:['Codex 项目的进度','请用 Codex，查看 Codex 项目的进度','回到Codex'],
  B:['请用 Codex，只读核对一下刚才的口径','请用Codex，只读核对一下刚才的口径',
    '请用 Codex，只读查看青松项目的进度','请用 Codex 青松项目本周进展如何'],
  ambiguous:['请用 Codex，比较 Codex 项目与青松项目的进度'],
},{...labels,A:[...labels.A,'Codex']},true);

test('unbound device question and continuation stay outside later project history',async () => {
  using f = await setup(compact,true);
  const text = 'mi 手机怎么清除用户数据？';
  const device = await f.send(text);
  const next = await f.send('继续');
  const project = await f.send('Xiaomi 项目的进度');
  expect([device,next,project].map(markers)).toEqual([[],[],['HIST_A','MEM_A']]);
  expect(prompt(next).untrustedHistory.recent[0].request).toBe(text);
  expect(project.prompt).not.toContain(text);
});

test('explicit switch leaves unbound history behind, then persists on a follow-up',async () => {
  using f = await setup(compact,true);
  await f.send('HIST_UNBOUND',manual);
  const selected = await f.send('请切换到小米项目并检查进度');
  const next = await f.send('那上月呢');
  expect([selected,next].map(markers)).toEqual([['HIST_A','MEM_A'],['HIST_A','MEM_A']]);
});

for (const [rule,expected] of [['history_search',['MEM_B']],['project_get',['HIST_NEW']],
  ['memory_search',['HIST_NEW']],['read',[]]] as const) {
  test('automatic recall respects '+rule+' after a grant change',async () => {
    using f = await setup(compact,true);
    f.tighten(rule);
    expect(markers(await f.send('继续'))).toEqual([]);
    await f.send('HIST_NEW',{...manual,projectId:f.B});
    const call = await f.send('该项目还有哪些风险');
    expect(prompt(call).projectId).toBe(f.B);
    expect(markers(call)).toEqual([...expected]);
  });
}

test('manual choice and unbinding bypass automatic ambiguity and inheritance',async () => {
  using f = await setup();
  expect(markers(await f.send('小米和青松的进度',{...manual,projectId:f.A}))).toEqual(['HIST_A','MEM_A']);
  expect(markers(await f.send('回到红豆',manual))).toEqual([]);
  expect(markers(await f.send('继续'))).toEqual([]);
});

test('follow-ups respect access, project revision and replacement confirmation rules',async () => {
  using f = await setup();
  await f.send('HIST_FULL',{...manual,projectId:f.B,engineAccess:'full',access:'auto'});
  const reduced = await f.send('该项目进度如何');
  expect(reduced.access).toBe('restricted');
  expect(markers(reduced)).toEqual(['HIST_B','MEM_B']);
  f.edit();
  expect(markers(await f.send('该项目进度如何'))).toEqual(['MEM_NEW']);
  f.tighten();
  expect(prompt(await f.send('继续')).projectId).toBeUndefined();
  await f.send('HIST_LOCKED',{...manual,projectId:f.B});
  const locked = await f.send('刚才的数据呢');
  expect(prompt(locked).projectId).toBe(f.B);
  expect(markers(locked)).toEqual([]);
});
