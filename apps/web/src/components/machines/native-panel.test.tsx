import { expect, jest, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import { NATIVE_RECOVERY_BLOCKED, NATIVE_REWORK_BLOCKED } from '@trine/core';
import type { NativeGroup, NativeOperation, NativeView } from '@trine/core';
import type { SuperWorkspace } from '@/lib/super-agent.ts';
import type { ReadingState } from './SuperNavigation.tsx';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: NativePanel } = await import('./NativePanel.tsx');

const codex = {engine:'codex',model:'synthetic',effort:'high'} as const;
const claude = {engine:'claude',model:'synthetic',effort:'medium'} as const;
function state(): NativeView {
  return {
    topicId:crypto.randomUUID(),revision:0,engines:[{...codex,quota:'unknown'},{...claude,quota:'available'}],
    projects:[{id:crypto.randomUUID(),title:'A'.repeat(200)}],rules:['remote'],roots:['workspace'],ssh:['lab'],
    delegation:true,parallel:true,tokenBudget:10000,callLimit:12,events:[],more:false,tasks:[],
  };
}
function started(): NonNullable<NativeView['run']> {
  return {id:crypto.randomUUID(),controller:codex,status:'running',access:'read',workers:[],
    calls:1,tokens:0,costUsd:0,unpriced:1,unmetered:1};
}
async function render(initial: NativeView, respond: (operation: Exclude<NativeOperation,{type:'view'}>) => Promise<NativeView>,
  nativeAuto = false, read?: (op:Extract<NativeOperation,{type:'view'}>) => NativeView | Promise<NativeView>,
  nativeReworkNotice = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const page: ReadingState = {drafts:{},offsets:{}};
  let view = initial;
  const queries: NativeOperation[] = [];
  const api = {nativeAuto,nativeChat:!!initial.chat,...(nativeReworkNotice && {nativeReworkNotice}),async native(op: NativeOperation) {
    if (op.type === 'view') {
      queries.push(op);
      if (read) return read(op);
    }
    if (op.type !== 'view') view = await respond(op);
    return view;
  }} as SuperWorkspace;
  const session = {current:api};
  // Workspace keys the panel by machine, generation and selected topic.
  const show = (topicId = view.topicId) => act(async () => root.render(<NativePanel key={topicId} machineId="mock" topicId={topicId} page={page}
    busy={false} session={session} create={() => {}}/>));
  await show();
  return {
    host,
    page,
    queries,
    show,
    async remount() {
      await act(async () => root.render(null));
      await show();
    },
    button(label: string) {
      const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent === label || b.getAttribute('aria-label') === label);
      if (!button) throw Error('Missing ' + label);
      return button;
    },
    async enter(label: string,text: string) {
      const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="' + label + '"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,text);
        field.dispatchEvent(new Event('input',{bubbles:true}));
      });
    },
    async select(label: string,value: string) {
      const field = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
      await act(async () => {
        field.value = value;
        field.dispatchEvent(new Event('change',{bubbles:true}));
      });
    },
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

test('expired or already handled tickets never offer an approval action',async () => {
  for (const status of ['waiting','answered'] as const) {
    const view = state();
    view.run = {...started(),status,pending:{kind:'approval',question:'example',ticket:crypto.randomUUID(),
      expires:Date.now() + (status === 'waiting' ? -1 : 30000)}};
    const ui = await render(view,async () => view);
    try {
      expect(ui.host.textContent).not.toContain('批准本次操作');
      if (status === 'waiting') expect(ui.host.textContent).toContain('已过期');
    } finally { await ui.close(); }
  }
});

test('an open approval loses its buttons at expiry without waiting for a poll',async () => {
  const view = state(), calls:NativeOperation[] = [];
  view.run = {...started(),status:'waiting',pending:{kind:'approval',question:'example',
    ticket:crypto.randomUUID(),expires:Date.now()+250}};
  const ui = await render(view,async op => { calls.push(op); return view; });
  try {
    expect(ui.host.textContent).toContain('批准本次操作');
    await act(async () => { await Bun.sleep(300); });
    expect(ui.host.textContent).toContain('已过期');
    expect(ui.host.textContent).not.toContain('批准本次操作');
    expect(calls).toHaveLength(0);
  } finally { await ui.close(); }
});

test('grant changes while mounted invalidate a previous permission selection',async () => {
  const view = state();
  view.chat = {engineAccess:'full'};
  const ui = await render(view,async () => ({...view,revision:1,run:{...started(),status:'answered',grantChanged:true}}),true);
  try {
    await ui.select('本次权限','confirm');
    await ui.enter('原生主控请求','synthetic');
    await act(async () => ui.button('发送').click());
    expect(ui.host.querySelector<HTMLSelectElement>('[aria-label="本次权限"]')!.value).toBe('read');
    expect(ui.host.textContent).toContain('机器授权已变化，重置为只读');
    await ui.select('本次权限','confirm');
    expect(ui.host.textContent).toContain('手动选择');
  } finally { await ui.close(); }
});

test('native UI sends unchanged text in read-only mode, preserves later edits and shows peer confirmation and cancellation',async () => {
  const view = state();
  const gate = Promise.withResolvers<NativeView>();
  const calls: NativeOperation[] = [];
  const run = started();
  const pending = {ticket:crypto.randomUUID(),expires:Date.now()+20000,kind:'approval' as const,question:'<img src="bad"> synthetic'};
  const ui = await render(view,async op => {
    calls.push(op);
    if (op.type === 'send') return gate.promise;
    if (op.type === 'answer') return {...view,revision:5,run};
    return {...view,revision:6,run:{...run,status:'cancelled'}};
  });
  try {
    const text = '#T5.2 进度如何？\n[trine:accept]  ';
    await ui.enter('原生主控请求',text);
    await act(async () => ui.button('发送').click());
    expect(calls[0]).toMatchObject({type:'send',text,workers:[],access:'read',controller:codex});
    await ui.enter('原生主控请求','later');
    await act(async () => gate.resolve({...view,revision:4,run:{...run,pending,status:'waiting'}}));
    expect(ui.host.textContent).toContain(pending.question);
    expect(ui.host.querySelector('img')).toBeNull();
    expect(ui.host.querySelector('textarea')?.value).toBe('later');
    await act(async () => ui.button('批准本次操作').click());
    expect(calls[1]).toMatchObject({type:'answer',answer:true,ticket:pending.ticket,runId:run.id,revision:4});
    await act(async () => ui.button('停止主控').click());
    expect(calls[2]).toMatchObject({type:'cancel',runId:run.id,revision:5});
    expect(ui.host.textContent).toContain('已取消');
  } finally { await ui.close(); }
});

test('switching controller requires a visible acknowledgment and an unavailable receipt preserves the draft',async () => {
  const view = state();
  const run = started();
  view.run = {...run,status:'blocked'};
  view.events = [{seq:1,engine:'codex',kind:'blocked',runId:run.id,at:1000,text:'核对委派'}];
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); throw Error('通信中断'); });
  try {
    await ui.enter('原生主控请求','again');
    const select = ui.host.querySelector<HTMLSelectElement>('.nc-fields select')!;
    await act(async () => {
      select.value = 'claude';
      select.dispatchEvent(new Event('change',{bubbles:true}));
    });
    expect(ui.button('发送').disabled).toBeTrue();
    expect(ui.host.textContent).toContain('披露范围');
    await act(async () => ui.host.querySelector<HTMLInputElement>('.nc-choice input')!.click());
    await act(async () => ui.button('发送').click());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({controller:claude,switchFrom:run.id,access:'read'});
    expect(ui.host.textContent).toContain('通信中断');
    expect(ui.host.querySelector('textarea')?.value).toBe('again');
  } finally { await ui.close(); }
});

test('native question responses and long-task status are separate from model text',async () => {
  const view = state();
  const pending = {ticket:crypto.randomUUID(),expires:Date.now()+20000,kind:'question' as const,question:'哪个仓库？'};
  view.run = {...started(),status:'waiting',pending};
  view.tasks = [{id:crypto.randomUUID(),taskId:crypto.randomUUID(),taskRevision:1,revision:2,status:'blocked',
    tokensUsed:500,tokenBudget:10000,deadline:10000,reason:'工作目录已变化'}];
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return {...view,run:started()}; });
  try {
    expect(ui.host.textContent).toContain('工作目录已变化');
    expect(ui.host.textContent).toContain('需介入');
    expect(ui.button('提交答复').disabled).toBeTrue();
    await ui.enter('答复主控','synthetic');
    await act(async () => ui.button('提交答复').click());
    expect(calls[0]).toMatchObject({type:'answer',answer:'synthetic',ticket:pending.ticket});
  } finally { await ui.close(); }
});

test('copying a legacy draft requires a click, preserves the original and pins the controller through a peer switch',async () => {
  const view = state();
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return view; });
  try {
    ui.page.drafts[view.topicId] = '  synthetic draft  ';
    await ui.show();
    expect(ui.host.querySelector('textarea')?.value).toBe('');
    await act(async () => ui.button('复制原工作台草稿').click());
    expect(ui.host.querySelector('textarea')?.value).toBe(ui.page.drafts[view.topicId]);
    view.run = {...started(),controller:claude,status:'answered'};
    view.revision++;
    await ui.show();
    expect(ui.button('发送').disabled).toBeTrue();
    await ui.remount();
    expect(ui.host.querySelector<HTMLSelectElement>('.nc-fields select')?.value).toBe('codex');
    expect(ui.host.querySelector('textarea')?.value).toBe(ui.page.drafts[view.topicId]);
    expect(ui.button('发送').disabled).toBeTrue();
    await act(async () => ui.button('已核对最新记录，重置为只读').click());
    expect(ui.button('发送').disabled).toBeTrue();
    expect(ui.page.drafts[view.topicId]).toBe('  synthetic draft  ');
    expect(calls).toHaveLength(0);
  } finally { await ui.close(); }
});

test('a peer advancing the same controller cannot turn a recovery into a fresh request',async () => {
  const view = state();
  view.run = {...started(),status:'blocked'};
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return view; });
  try {
    await ui.enter('原生主控请求','Continue after checking the prior effect');
    await act(async () => ui.host.querySelector<HTMLInputElement>('.nc-choice input')!.click());
    expect(ui.button('接续').disabled).toBeFalse();
    const mode = ui.host.querySelector<HTMLSelectElement>('[aria-label="本次权限"]')!;
    await act(async () => {
      mode.value = 'auto';
      mode.dispatchEvent(new Event('change',{bubbles:true}));
    });
    view.run = {...started(),status:'answered'};
    view.revision++;
    await ui.show();
    expect(ui.button('发送').disabled).toBeTrue();
    await ui.remount();
    expect(ui.button('发送').disabled).toBeTrue();
    expect(ui.host.textContent).toContain('接续目标已被后续请求取代');
    expect(calls).toHaveLength(0);
    await act(async () => ui.button('改为新请求并重置为只读').click());
    await act(async () => ui.button('发送').click());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({type:'send',access:'read',revision:view.revision});
    expect(calls[0]).not.toHaveProperty('resume');
  } finally { await ui.close(); }
});

test('an ambiguous send remains guarded through polling, unmount and receipt lookup',async () => {
  const view = state();
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); throw Error('lost receipt'); });
  try {
    await ui.enter('原生主控请求','Create a project');
    await act(async () => ui.button('发送').click());
    await ui.remount();
    expect(ui.button('发送').disabled).toBeTrue();
    expect(ui.host.textContent).toContain('请勿重复提交');
    const send = calls[0];
    if (send?.type !== 'send') throw Error('Missing original command');
    view.delivery = {commandId:send.commandId,checkedAt:Date.now(),runId:crypto.randomUUID(),projectId:view.projects[0]!.id};
    await ui.show();
    expect(ui.host.textContent).toContain('机器已受理');
    expect(ui.button('发送').disabled).toBeTrue();
    await act(async () => ui.button('已核对受理记录，保留草稿').click());
    expect(ui.button('发送').disabled).toBeFalse();
    expect(calls).toHaveLength(1);
  } finally { await ui.close(); }
});

test('machine opt-in preselects autonomous requests, restored drafts and changed grants stay read-only',async () => {
  const view = state();
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return view; },true);
  const access = () => ui.host.querySelector<HTMLSelectElement>('select[aria-label="本次权限"]')!;
  try {
    expect(access().value).toBe('auto');
    expect(ui.host.textContent).toContain('机器授权预选');
    await ui.enter('原生主控请求','go');
    await act(async () => ui.button('发送').click());
    expect(calls[0]).toMatchObject({type:'send',access:'auto',workers:[]});
    await ui.enter('原生主控请求','draft');
    await ui.remount();
    expect(access().value).toBe('read');
    expect(ui.host.textContent).toContain('恢复草稿，重置为只读');
    await ui.enter('原生主控请求','');
    view.run = {...started(),status:'answered',grantChanged:true};
    await ui.remount();
    expect(access().value).toBe('read');
    expect(ui.host.textContent).toContain('机器授权已变化，重置为只读');
  } finally { await ui.close(); }
});

test('a single native chat keeps project boundaries visible across auto, explicit and resumed turns',async () => {
  const view = state();
  const [a,b] = view.projects = ['Xiami','EU'].map(title => ({id:crypto.randomUUID(),title}));
  const run = {...started(),status:'answered' as const,access:'auto' as const,autoController:true as const,
    engineAccess:'full' as const,workers:['codex' as const,'claude' as const],route:'快速问答'};
  view.chat = {engineAccess:'full'};
  view.tasks = [{id:crypto.randomUUID(),taskId:crypto.randomUUID(),taskRevision:1,revision:2,status:'blocked',
    tokensUsed:500,tokenBudget:10000,deadline:10000,reason:'需要确认'}];
  view.projectId = b!.id;
  view.run = run;
  const first = crypto.randomUUID();
  view.events = [
    {seq:1,at:1000,runId:first,projectId:a!.id,kind:'request',text:'*Xiami* 现在用户数据是多少',engine:'claude'},
    {seq:2,at:1001,runId:first,projectId:a!.id,kind:'progress',text:'读取中',engine:'claude'},
    {seq:3,at:1002,runId:first,projectId:a!.id,kind:'receipt',text:'synthetic',engine:'claude'},
    {seq:4,at:1003,runId:first,projectId:a!.id,kind:'reply',text:'**42**',engine:'claude'},
    {seq:5,at:1004,runId:run.id,projectId:b!.id,kind:'request',text:'eu feishu 待办单香港组有哪些商机',engine:'codex'},
  ];
  const sends: NativeOperation[] = [];
  const ui = await render(view,async op => {
    sends.push(op);
    return {...view,projectId:a!.id,revision:1,run:{...run,id:crypto.randomUUID(),status:'blocked'}};
  },true);
  try {
    expect(ui.queries[0]).toMatchObject({type:'view',chat:true,topicId:view.topicId});
    expect(ui.host.querySelector('[data-testid=entry-user]')?.textContent).toContain('*Xiami*');
    expect(ui.host.querySelector('[data-testid=entry-assistant] [data-streamdown=strong]')?.textContent).toBe('42');
    expect(ui.host.querySelector('[data-testid=time-divider]')).not.toBeNull();
    expect(ui.host.querySelector('.nc-evidence summary')?.textContent).toContain('2 条');
    expect(ui.host.querySelector('.nc-evidence summary')?.textContent).toContain('读取中');
    expect(ui.host.querySelector('.nc-evidence summary')?.textContent).not.toContain('synthetic');
    expect(ui.host.querySelector<HTMLDetailsElement>('.nc-bar details')?.open).toBeFalse();
    const tasks = ui.host.querySelector<HTMLDetailsElement>('.nc-flow > details')!;
    expect(tasks.open).toBeFalse();
    expect(tasks.querySelector('summary')?.textContent).toContain('1 待处理');
    expect(tasks.querySelector('button')?.textContent).toBe('核对进度与恢复操作');
    expect(ui.host.querySelector('[data-testid=composer]')).not.toBeNull();
    expect(ui.host.textContent).toContain('快速问答');
    expect(ui.host.textContent).toContain('沿用运行 '+run.id.slice(0,8));
    expect(ui.host.textContent).toContain('可直接操作本机');
    await ui.enter('原生主控请求','Xiami 环比？');
    await act(async () => ui.button('发送').click());
    expect(sends[0]).toMatchObject({type:'send',chat:true,autoController:true,autoProject:true,
      access:'auto',engineAccess:'full',workers:['codex','claude'],text:'Xiami 环比？'});
    expect((sends[0] as {projectId?:string}).projectId).toBeUndefined();
    expect(ui.host.querySelector('[data-testid=native-permission-source]')?.textContent).not.toContain(run.id.slice(0,8));

    await ui.select('项目',b!.id);
    await ui.select('主控引擎','claude');
    await ui.select('本次权限','confirm');
    expect(ui.host.textContent).toContain('手动选择');
    expect(ui.host.textContent).toContain('在途任务保持原权限');
    await ui.enter('原生主控请求','指定项目和模型');
    await act(async () => ui.button('发送').click());
    expect(sends[1]).toMatchObject({type:'send',projectId:b!.id,controller:claude,chat:true,access:'confirm',
      engineAccess:'restricted'});
    expect(sends[1]).not.toHaveProperty('autoProject');
    expect(sends[1]).not.toHaveProperty('autoController');

    await ui.select('本次权限','read');
    await ui.enter('原生主控请求','接续上次中断');
    await act(async () => ui.host.querySelector<HTMLInputElement>('.nc-choice input')!.click());
    await act(async () => ui.button('接续').click());
    expect(sends[2]).toMatchObject({type:'send',chat:true,projectId:a!.id,access:'read',
      engineAccess:'restricted',workers:[],resume:expect.any(String)});
  } finally { await ui.close(); }
});

test('a restricted registration cannot select full access and a draft retains its target through navigation',async () => {
  const view = state();
  view.chat = {engineAccess:'restricted'};
  const projectId = view.projects[0]!.id;
  const sends: NativeOperation[] = [];
  const ui = await render(view,async op => { sends.push(op); return view; },true);
  try {
    expect(ui.host.querySelector('option[value=full]')).toBeNull();
    await ui.enter('原生主控请求','原文保留  ');
    await ui.select('项目',projectId);
    await ui.remount();
    expect(ui.host.querySelector<HTMLSelectElement>('select[aria-label=项目]')?.value).toBe(projectId);
    expect(ui.host.querySelector<HTMLSelectElement>('select[aria-label=本次权限]')?.value).toBe('read');
    const input = ui.host.querySelector<HTMLTextAreaElement>('[data-testid=composer]')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})); });
    expect(sends).toHaveLength(0);
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true})); });
    expect(sends[0]).toMatchObject({projectId,text:'原文保留  ',engineAccess:'restricted',access:'read',workers:[]});
  } finally { await ui.close(); }
});

function parallel() {
  const view = state();
  view.chat = {engineAccess:'full'};
  view.run = {...started(),autoController:true,access:'auto',engineAccess:'full'};
  const group = (title:string):NativeGroup => ({
    id:crypto.randomUUID(),runId:crypto.randomUUID(),version:4,title,summary:'Synthetic summary',status:'running',
    controller:codex,engineAccess:'full',access:'auto',workers:['claude'],calls:3,tokens:100,updatedAt:3000,
    jobs:[{id:crypto.randomUUID(),role:'execute',model:claude,engineAccess:'restricted',status:'running',summary:'synthetic result'}],
  });
  const a = group('工作甲'), b = group('工作乙');
  view.groups = [a,b];
  a.projectId = view.projects[0]!.id;
  b.runId = view.run.id;
  return {view,a,b};
}

type Panel = Awaited<ReturnType<typeof render>>;

async function expandGroups(ui:Panel) {
  const groups = ui.host.querySelector<HTMLDetailsElement>('.nc-groups')!;
  expect(groups.closest('[aria-hidden=true]')).toBeNull();
  if (!groups.open) await act(async () => groups.querySelector('summary')!.click());
  expect(groups.open).toBeTrue();
}

async function olderPage(ui:Panel) {
  await expandGroups(ui);
  await act(async () => ui.button('更早任务组').click());
}

async function closeGroup() {
  const close = document.querySelector<HTMLButtonElement>('[role=dialog] [data-slot=sheet-close]')!;
  expect(close.closest('[aria-hidden=true]')).toBeNull();
  await act(async () => close.click());
}

async function manualRefresh(ui:Panel,group:NativeGroup) {
  await closeGroup();
  const refresh = ui.button('刷新主控');
  expect(refresh.closest('[aria-hidden=true]')).toBeNull();
  await act(async () => refresh.click());
  await openGroup(ui,group);
}

async function openGroup(ui:Panel,group:NativeGroup) {
  await expandGroups(ui);
  const button = Array.from(ui.host.querySelectorAll<HTMLButtonElement>('.nc-groups button'))
    .find(el => el.textContent?.includes(group.title))!;
  await act(async () => button.click());
}

function action(label:string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'))
    .filter(el => el.textContent === label).at(-1);
}
async function click(label:string) {
  const button = action(label);
  if (!button) throw Error('Missing action ' + label);
  await act(async () => button.click());
}
async function instruction(text:string) {
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,text);
    field.dispatchEvent(new Event('input',{bubbles:true}));
  });
}

test('parallel groups keep the ordinary send path and bind controls to one exact version and project',async () => {
  const {view,a,b} = parallel();
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => {
    calls.push(op);
    if (op.type === 'control') {
      a.version++;
      if (op.action === 'pause') a.status = 'paused';
      if (op.action === 'replace') { a.runId = crypto.randomUUID(); a.status = 'running'; }
    }
    return {...view};
  },true);
  try {
    expect(ui.host.querySelector('.nc-groups summary')?.textContent).toContain('2 在途');
    await ui.enter('原生主控请求','新请求');
    await act(async () => ui.button('发送').click());
    expect(calls[0]).toMatchObject({type:'send',chat:true,text:'新请求'});
    await ui.enter('原生主控请求','独立草稿');
    await openGroup(ui,a);
    const original = a.runId;
    expect(document.querySelector('.nc-detail')?.textContent).toContain('synthetic result');
    await instruction('仅处理甲');
    await click('追加指令');
    expect(calls[1]).toMatchObject({type:'control',action:'append',groupId:a.id,runId:original,version:4,
      text:'仅处理甲',projectId:a.projectId});
    await click('暂停');
    expect(calls[2]).toMatchObject({type:'control',action:'pause',groupId:a.id,runId:original,version:5});
    expect(action('继续')).toBeDefined();
    await instruction('改成只查昨天');
    await click('替换任务');
    expect(calls).toHaveLength(3);
    await click('替换任务');
    expect(calls[3]).toMatchObject({type:'control',action:'replace',groupId:a.id,runId:original,version:6,text:'改成只查昨天'});
    await click('取消任务');
    await click('取消任务');
    expect(calls[4]).toMatchObject({type:'cancel',runId:a.runId,projectId:a.projectId});
    expect(JSON.stringify(calls)).not.toContain(b.runId);
    expect(ui.host.querySelector<HTMLTextAreaElement>('[data-testid=composer]')?.value).toBe('独立草稿');
  } finally { await ui.close(); }
});

test('approval history and group labels expire together even without another view',async () => {
  const {view,a} = parallel();
  a.status = 'waiting';
  a.pending = {ticket:crypto.randomUUID(),kind:'approval',question:'example',expires:Date.now()+500};
  view.events = [{seq:1,at:1000,runId:a.runId,engine:'codex',kind:'approval',text:a.pending.question}];
  const ui = await render(view,async () => view);
  try {
    expect(ui.host.textContent).toContain('待授权');
    expect(ui.host.querySelector('.nc-notice button')).not.toBeNull();
    await act(async () => { await Bun.sleep(550); });
    expect(ui.host.textContent).not.toContain('待授权');
    expect(ui.host.querySelector('.nc-notice button')).toBeNull();
    await openGroup(ui,a);
    expect(action('批准本次操作')).toBeUndefined();
  } finally { await ui.close(); }
});

test('changed scope leaves cancellation but no resume or replacement after reconciliation',async () => {
  const {view,a} = parallel();
  a.status = 'blocked';
  a.review = true;
  const ui = await render(view,async op => {
    if (op.type === 'control' && op.action === 'reconcile') {
      delete a.review;
      a.summary = NATIVE_RECOVERY_BLOCKED+'项目或授权范围已变化。';
    }
    return {...view};
  },true);
  try {
    await openGroup(ui,a);
    await click('核对在途操作');
    await click('核对在途操作');
    expect(!!action('继续')).toBeFalse();
    expect(!!action('替换任务')).toBeFalse();
    expect(!!action('取消任务')).toBeTrue();
  } finally { await ui.close(); }
});

test('a waiting group accepts only its own approval, draining and uncertain effects fence restarts',async () => {
  const {view,a} = parallel();
  const ticket = crypto.randomUUID();
  a.status = 'waiting';
  a.pending = {ticket,kind:'approval',question:JSON.stringify({approvalReason:'机器确认规则 write',args:{text:'<img src="invalid"> synthetic'}}),expires:Date.now()+30000};
  view.events = [{seq:1,at:1000,runId:a.runId,projectId:a.projectId,engine:'codex',kind:'approval',text:a.pending.question}];
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => {
    calls.push(op);
    if (op.type === 'answer') {
      delete a.pending;
      a.status = 'blocked';
      a.draining = true;
      a.review = true;
    }
    if (op.type === 'control' && op.action === 'reconcile') delete a.review;
    return {...view};
  },true);
  try {
    await ui.select('本次权限','read');
    expect(ui.host.querySelector('.nc-notice')?.textContent).toContain('本轮原生配置 · 完全访问 · Trine 自主执行');
    await act(async () => ui.button('查看与操作').click());
    expect(document.querySelector('.nc-question strong')?.textContent).toContain(ticket.slice(0,8));
    expect(document.querySelector('.nc-detail img')).toBeNull();
    expect(document.querySelector('.nc-question p')?.textContent).toContain('机器确认规则 write');
    expect(action('追加指令')).toBeUndefined();
    await click('批准本次操作');
    expect(calls[0]).toMatchObject({type:'answer',answer:true,runId:a.runId,projectId:a.projectId,ticket});
    expect(action('继续')).toBeUndefined();
    expect(action('核对在途操作')).toBeUndefined();
    delete a.draining;
    await ui.show();
    expect(action('继续')).toBeUndefined();
    await click('核对在途操作');
    await click('核对在途操作');
    expect(calls[1]).toMatchObject({action:'reconcile',groupId:a.id});
    await click('继续');
    expect(calls[2]).toMatchObject({action:'resume',groupId:a.id});
  } finally { await ui.close(); }
});

test('reviewing one delivered group requires explicit confirmation and never retargets stale rework',async () => {
  const {view,a} = parallel();
  a.status = 'answered';
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return {...view}; },true);
  try {
    await openGroup(ui,a);
    await click('确认已核验');
    expect(document.body.textContent).toContain('完整原始回执');
    expect(calls).toHaveLength(0);
    await click('确认已核验');
    expect(calls[0]).toMatchObject({action:'verify',groupId:a.id});
    await instruction('请复查');
    a.runId = crypto.randomUUID();
    a.version++;
    await ui.show();
    expect(action('要求返工')).toBeUndefined();
    await click('将草稿用于要求返工');
    await click('要求返工');
    expect(calls[1]).toMatchObject({action:'rework',groupId:a.id,runId:a.runId,text:'请复查'});
  } finally { await ui.close(); }
});

test('lost control receipts lock only the intended group and survive navigation without automatic replay',async () => {
  const {view,a,b} = parallel();
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => {
    calls.push(op);
    view.delivery = {commandId:op.commandId,checkedAt:Date.now(),runId:a.runId};
    throw Error('lost control receipt');
  },true);
  try {
    await openGroup(ui,a);
    await instruction('仅追加一次');
    await click('追加指令');
    expect(action('追加指令')?.disabled).toBeTrue();
    expect(document.body.textContent).toContain('已查到回执');
    await ui.remount();
    await openGroup(ui,b);
    expect(action('暂停')?.disabled).toBeFalse();
    await ui.remount();
    await openGroup(ui,a);
    expect(action('追加指令')?.disabled).toBeTrue();
    expect(ui.queries.at(-1)).toMatchObject({lookup:view.delivery!.commandId,chat:true});
    await click('已核对，保留草稿');
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('仅追加一次');
    expect(calls).toHaveLength(1);
  } finally { await ui.close(); }
});

test('older group pages keep live groups visible and load a fresh snapshot by identity before manual review',async () => {
  const {view,a,b} = parallel();
  view.nextGroupsAt = 51;
  const older: NativeGroup = {...b,id:crypto.randomUUID(),runId:crypto.randomUUID(),title:'历史工作',status:'answered'};
  const calls: NativeOperation[] = [];
  const ui = await render(view,async op => {
    calls.push(op);
    older.verified = true;
    view.revision++;
    return {...view};
  },true,op => op.groupsAt === 51 ? {...view,groups:[a,older],nextGroupsAt:undefined} :
    op.groupId === older.id ? {...view,groups:[{...older,version:6,summary:'最新结果'}]} : view);
  try {
    await olderPage(ui);
    expect(ui.host.querySelectorAll('.nc-groups button').length).toBe(5);
    expect(ui.host.textContent).toContain(a.title);
    expect(ui.host.textContent).toContain(b.title);
    await openGroup(ui,older);
    expect(document.querySelector('.nc-detail')?.textContent).toContain('最新结果');
    await click('确认已核验');
    await click('确认已核验');
    expect(calls[0]).toMatchObject({type:'control',action:'verify',groupId:older.id,runId:older.runId,version:6});
    expect(document.body.textContent).toContain('已人工核验');
    expect(action('确认已核验')).toBeUndefined();
  } finally { await ui.close(); }
});

test('the recovery prefix is exact, anchored and reserved for paused or blocked groups',async () => {
  expect(NATIVE_RECOVERY_BLOCKED).toBe('本组无法继续或替换。');
  const {view,a} = parallel();
  a.status = 'paused';
  a.summary = NATIVE_RECOVERY_BLOCKED+'话题最新请求的授权不同，请显式确认切换。';
  view.run!.grantChanged = true;
  const ui = await render(view,async () => { throw Error('unexpected send'); });
  try {
    await openGroup(ui,a);
    expect(action('继续')).toBeUndefined();
    expect(action('替换任务')).toBeUndefined();
    expect(action('取消任务')).toBeDefined();
    expect(document.querySelector('.nc-detail')?.textContent).toContain('显式确认切换');
    delete view.run!.grantChanged;
    for (const summary of ['引用：'+NATIVE_RECOVERY_BLOCKED,'本组无法继续或替换','本组无法继续或替换!']) {
      a.summary = summary;
      await ui.show();
      expect(action('继续')?.disabled).toBeFalse();
      expect(action('替换任务')).toBeDefined();
    }
    a.status = 'answered';
    a.summary = NATIVE_RECOVERY_BLOCKED;
    await ui.show();
    expect(action('要求返工')).toBeDefined();
    expect(NATIVE_REWORK_BLOCKED).toBe('本组无法返工。');
    a.summary = '引用：'+NATIVE_REWORK_BLOCKED;
    await ui.show();
    expect(action('要求返工')).toBeDefined();
  } finally { await ui.close(); }
});

for (const scenario of ['edit','detail error','page error','race','cached retry']) {
  test('open older group across same-revision refresh: '+scenario,async () => {
    const {view,a} = parallel();
    view.nextGroupsAt = 51;
    const older:NativeGroup = {...a,id:crypto.randomUUID(),runId:crypto.randomUUID(),title:'旧任务',status:'paused'};
    const blocked = {...older,summary:NATIVE_RECOVERY_BLOCKED+'项目或权限范围已变化。'};
    const stale = Promise.withResolvers<NativeView>();
    const calls: NativeOperation[] = [];
    let phase = 'initial';
    const ui = await render(view,async op => { calls.push(op); return view; },true,op => {
      if (op.groupsAt) return {...view,groups:[older],nextGroupsAt:undefined};
      if (!op.groupId) {
        if (phase === 'page error') throw Error('读取失败');
        return scenario === 'cached retry' ? view : {...view};
      }
      if (op.groupId !== older.id) throw Error('wrong group');
      if (phase === 'detail error' || phase === 'cached retry') throw Error('offline');
      if (phase === 'race') return stale.promise;
      return {...view,groups:[phase === 'initial' ? older : blocked]};
    });
    try {
      await olderPage(ui);
      await openGroup(ui,older);
      expect(action('继续')?.disabled).toBeFalse();
      await instruction('保留旧草稿');
      expect(action('替换任务')?.disabled).toBeFalse();
      if (scenario === 'edit') await click('替换任务');
      if (scenario !== 'edit') {
        phase = scenario;
        await returnToPanel();
        expect(action('继续')?.disabled).not.toBeFalse();
        expect(action('替换任务')?.disabled).not.toBeFalse();
        if (scenario !== 'race') expect(document.body.textContent).toContain('读取失败');
      }
      phase = 'edit';
      await returnToPanel();
      if (scenario === 'race') await act(async () => stale.resolve({...view,groups:[older]}));
      expect(document.querySelector('.nc-detail')?.textContent).toContain(blocked.summary);
      expect(action('继续')).toBeUndefined();
      expect(action('替换任务')).toBeUndefined();
      expect(action('取消任务')?.disabled).toBeFalse();
      expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('保留旧草稿');
      expect(calls).toHaveLength(0);
    } finally { await ui.close(); }
  });
}

for (const older of [false,true]) {
  test('a pending front page refresh locks an open '+(older ? 'older' : 'current')+' detail through a late response',async () => {
    const {view,a,b} = parallel();
    a.status = 'paused';
    if (older) {
      view.groups = [b];
      view.nextGroupsAt = 51;
    }
    const page = Promise.withResolvers<NativeView>();
    let phase = 'initial';
    const calls:NativeOperation[] = [];
    const ui = await render(view,async op => { calls.push(op); return view; },true,op => {
      const group = phase === 'edit' ? {...a,summary:NATIVE_RECOVERY_BLOCKED+'项目或权限范围已变化。'} : a;
      if (op.groupsAt || op.groupId) return {...view,groups:[group]};
      if (phase === 'pending') return page.promise;
      return older ? view : {...view,groups:[group,b]};
    });
    try {
      if (older) await olderPage(ui);
      await openGroup(ui,a);
      await instruction('draft');
      expect(action('继续')?.disabled).toBeFalse();
      await click('替换任务');
      phase = 'pending';
      await returnToPanel();
      expect(action('继续')?.disabled).toBeTrue();
      expect(action('替换任务')?.disabled).toBeTrue();
      phase = 'edit';
      await returnToPanel();
      await act(async () => page.resolve(view));
      expect(action('继续')).toBeUndefined();
      expect(action('替换任务')).toBeUndefined();
      expect(action('取消任务')?.disabled).toBeFalse();
      expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('draft');
      expect(calls).toEqual([]);
    } finally { await ui.close(); }
  });
}

test('a completed edit keeps verification and the rework draft when rework becomes unavailable',async () => {
  const {view,a} = parallel();
  a.status = 'answered';
  const calls:NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return {...view}; });
  try {
    await openGroup(ui,a);
    await instruction('retained');
    expect(action('要求返工')?.disabled).toBeFalse();
    a.summary = NATIVE_REWORK_BLOCKED+'项目或权限范围已变化。\n项目已更新。';
    await ui.show();
    expect(!!action('要求返工')).toBeFalse();
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('retained');
    expect(action('确认已核验')?.disabled).toBeFalse();
    await click('确认已核验');
    await click('确认已核验');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({action:'verify',groupId:a.id});
  } finally { await ui.close(); }
});

async function returnToPanel(whileHidden?:()=>Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(document,'visibilityState');
  async function visibility(value:DocumentVisibilityState) {
    Object.defineProperty(document,'visibilityState',{configurable:true,value});
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  }
  try {
    await visibility('hidden');
    await whileHidden?.();
    await visibility('visible');
  } finally {
    if (original) Object.defineProperty(document,'visibilityState',original);
    else Reflect.deleteProperty(document,'visibilityState');
  }
}

async function advance(ms:number) {
  await act(async () => { jest.advanceTimersByTime(ms); });
}

function pollingTest(name:string,run:()=>Promise<void>) {
  test(name,async () => {
    jest.useFakeTimers();
    try { await run(); } finally { jest.useRealTimers(); }
  });
}

for (const [name,delays] of [
  ['fast',[40,40,40,40,40]],
  ['near interval',[1488,1488,1488,1488,1488]],
  ['mixed',[40,1800,1488,2980,600]],
] as const) {
  pollingTest('automatic page and detail reads leave time to resume: '+name,async () => {
    const {view,a,b} = parallel();
    a.status = 'paused';
    const front = {...view,groups:[b],nextGroupsAt:51};
    const calls:NativeOperation[] = [];
    const starts:number[] = [];
    const enabled:boolean[] = [];
    let ready = false, detailDelay = 0;
    const ui = await render(front,async op => {
      calls.push(op);
      return {...front};
    },true,async op => {
      if (!ready) return op.groupsAt || op.groupId ? view : front;
      if (op.lookup) return front;
      if (!op.groupId) {
        detailDelay = (delays[starts.length] ?? 1488)/2;
        starts.push(Date.now());
        await new Promise(resolve => setTimeout(resolve,detailDelay));
        return front;
      }
      // The read after a successful action returns immediately.
      if (detailDelay) await new Promise(resolve => setTimeout(resolve,detailDelay));
      detailDelay = 0;
      return {...front,groups:[{...a,version:a.version+starts.length}]};
    });
    try {
      await olderPage(ui);
      await openGroup(ui,a);
      ready = true;
      for (const [i,delay] of delays.entries()) {
        // The old fixed interval can already have started the next page
        // during the 180 ms between seeing the button and clicking it.
        for (let n = 0; starts.length === i && n < 20; n++)
          await act(async () => { jest.advanceTimersToNextTimer(); });
        expect(starts).toHaveLength(i+1);
        expect(action('继续')?.disabled).toBeTrue();
        await advance(starts[i]!+delay/2-Date.now());
        expect(action('继续')?.disabled).toBeTrue();
        await advance(delay/2);
        expect(action('继续')?.disabled).toBeFalse();
        await advance(180);
        enabled.push(!action('继续')!.disabled);
        await click('继续');
      }
      expect({enabled,writes:calls.length}).toEqual({enabled:delays.map(() => true),writes:delays.length});
      calls.forEach((op,i) => expect(op).toMatchObject({type:'control',action:'resume',topicId:view.topicId,
        groupId:a.id,runId:a.runId,version:a.version+i+1,projectId:a.projectId}));
    } finally { await ui.close(); }
  });
}

pollingTest('a slow front page leaves a full interval, then posting and an unknown receipt prevent replay',async () => {
  const {view,a} = parallel();
  const gate = Promise.withResolvers<NativeView>();
  const writes:NativeOperation[] = [];
  let pages = 0;
  const ui = await render(view,async op => { writes.push(op); return gate.promise; },true,async op => {
    if (!op.lookup && ++pages === 2) await new Promise(resolve => setTimeout(resolve,1488));
    return view;
  });
  try {
    await openGroup(ui,a);
    await instruction('once');
    await advance(1500);
    expect(action('追加指令')?.disabled).toBeTrue();
    await advance(1488);
    await advance(1499);
    expect(pages).toBe(2);
    expect(action('追加指令')?.disabled).toBeFalse();
    await click('追加指令');
    await advance(6000);
    expect(ui.button('刷新主控').disabled).toBeTrue();
    expect(pages).toBe(2);
    await click('追加指令');
    await act(async () => gate.reject(Error('lost receipt')));
    await advance(1500);
    await advance(1500);
    expect(pages).toBe(4);
    expect(action('追加指令')?.disabled).toBeTrue();
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('once');
    expect(writes).toHaveLength(1);
  } finally { await ui.close(); }
});

pollingTest('a waiting ticket expires during a stalled read and stays expired through idle polls',async () => {
  const {view,a} = parallel();
  a.status = 'waiting';
  a.pending = {ticket:crypto.randomUUID(),kind:'approval',question:'example',expires:Date.now()+4500};
  view.run = {...view.run!,id:a.runId,status:'waiting',pending:a.pending};
  view.groups = [a];
  const gate = Promise.withResolvers<NativeView>();
  const calls:NativeOperation[] = [];
  let pages = 0;
  const ui = await render(view,async op => { calls.push(op); return view; },true,() => ++pages === 2 ? gate.promise : view);
  try {
    await openGroup(ui,a);
    expect(action('批准本次操作')?.disabled).toBeFalse();
    await advance(3999);
    expect(ui.queries).toHaveLength(1);
    await advance(1);
    expect(action('批准本次操作')?.disabled).toBeTrue();
    await click('批准本次操作');
    await advance(500);
    expect(action('批准本次操作')).toBeUndefined();
    await act(async () => gate.resolve(view));
    await advance(4000);
    expect(ui.queries).toHaveLength(3);
    expect(action('批准本次操作')).toBeUndefined();
    expect(calls).toEqual([]);
  } finally { await ui.close(); }
});

for (const target of ['page','detail']) {
  pollingTest('a '+target+' timeout retries, a hung read waits for manual refresh and late results stay fenced',async () => {
    const {view,a,b} = parallel();
    a.status = 'paused';
    const front = {...view,groups:[b],nextGroupsAt:51};
    const late = Promise.withResolvers<NativeView>();
    const calls:NativeOperation[] = [];
    let reads = 0;
    const ui = await render(front,async op => { calls.push(op); return view; },true,op => {
      if (op.groupsAt) return view;
      if ((op.groupId ? 'detail' : 'page') === target) {
        reads++;
        if (reads === 2) return new Promise((_,reject) => setTimeout(() => reject(Error('timeout')),10000));
        if (reads === 4) return late.promise;
      }
      return op.groupId ? {...view,groups:[{...a,version:reads >= 5 ? reads+1 : 4}]} : front;
    });
    try {
      await olderPage(ui);
      await openGroup(ui,a);
      await instruction('keep');
      await advance(1500);
      await advance(10000);
      expect(reads).toBe(2);
      expect(document.body.textContent).toContain('读取失败');
      expect(action('继续')?.disabled).toBeTrue();
      await click('继续');
      await advance(1500);
      expect(action('继续')?.disabled).toBeFalse();
      await click('替换任务');
      await advance(1500);
      await advance(30000);
      expect(reads).toBe(4);
      expect(action('替换任务')?.disabled).toBeTrue();
      await click('取消');
      await manualRefresh(ui,a);
      await act(async () => late.resolve(view));
      expect(document.querySelector('.nc-detail')?.textContent).toContain('版本 6');
      expect(action('替换任务')).toBeUndefined();
      expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('keep');
      await click('将草稿用于替换任务');
      await click('替换任务');
      await advance(1500);
      expect(reads).toBe(6);
      expect(action('替换任务')?.disabled).toBeTrue();
      await click('替换任务');
      expect(calls).toEqual([]);
    } finally { await ui.close(); }
  });
}

pollingTest('foreground bursts during successive slow reads keep one request and leave the full running interval',async () => {
  const {view,a,b} = parallel();
  a.status = 'paused';
  const front = {...view,groups:[b],nextGroupsAt:51};
  let hold = false, active = 0, peak = 0;
  const gates:ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const ui = await render(front,async () => { throw Error('unexpected write'); },true,async op => {
    if (hold) {
      const gate = Promise.withResolvers<void>();
      gates.push(gate);
      peak = Math.max(peak,++active);
      await gate.promise;
      active--;
    }
    return op.groupId || op.groupsAt ? view : front;
  });
  try {
    await olderPage(ui);
    await openGroup(ui,a);
    hold = true;
    await advance(1500);
    for (let i = 0; i < 3; i++) {
      await act(async () => gates[2*i]!.resolve()); // page, then slow detail
      for (let n = 0; n < 3; n++) {
        await returnToPanel();
        await advance(2000);
      }
      expect(gates).toHaveLength(2*i+2);
      expect(action('继续')?.disabled).toBeTrue();
      await act(async () => gates[2*i+1]!.resolve());
      expect(action('继续')?.disabled).toBeTrue();
    }
    await advance(30000); // no transport deadline in this injected Promise
    expect(gates).toHaveLength(7);
    await act(async () => gates[6]!.resolve());
    expect(action('继续')?.disabled).toBeTrue();
    await act(async () => gates[7]!.resolve());
    await advance(1499);
    expect(action('继续')?.disabled).toBeFalse();
    await advance(1);
    expect(action('继续')?.disabled).toBeTrue();
    expect(peak).toBe(1);
    expect(gates).toHaveLength(9);
  } finally { await ui.close(); }
});

pollingTest('foreground rechecks off-page identity and revision before unlocking, a topic switch retires the poll',async () => {
  const {view,a,b} = parallel(), other = parallel();
  a.status = 'paused';
  const front = {...view,revision:9,groups:[b],nextGroupsAt:51};
  const current = {...front,groups:[a]};
  const late = Promise.withResolvers<NativeView>();
  const results = [current,{...current,topicId:other.view.topicId},{...current,revision:8},front,current,late.promise];
  const calls:NativeOperation[] = [];
  let pages = 0;
  const ui = await render(front,async op => { calls.push(op); return front; },true,op => {
    if (op.topicId === other.view.topicId) return other.view;
    if (op.groupsAt) return current;
    if (op.groupId) return results.shift()!;
    pages++;
    return front;
  });
  try {
    await olderPage(ui);
    await openGroup(ui,a);
    await returnToPanel(async () => {
      await advance(6000);
      expect(pages).toBe(1);
    });
    for (let i = 0; i < 3; i++) {
      expect(action('继续')?.disabled).toBeTrue();
      await click('继续');
      await advance(1500);
    }
    expect(action('继续')?.disabled).toBeFalse();
    await advance(1499);
    expect(pages).toBe(5);
    await advance(1);
    expect(action('继续')?.disabled).toBeTrue();
    await ui.show(other.view.topicId);
    await openGroup(ui,other.a);
    await act(async () => late.resolve(current));
    await advance(1500);
    expect(pages).toBe(6);
    expect(ui.queries.at(-1)?.topicId).toBe(other.view.topicId);
    expect(action('继续')).toBeUndefined();
    expect(action('暂停')?.disabled).toBeFalse();
    expect(calls).toEqual([]);
  } finally {
    await ui.close();
  }
});

test('slow older detail completes across repeated 1500ms polls and recovers to fast cached reads',async () => {
  const {view,a} = parallel();
  view.nextGroupsAt = 51;
  const old:NativeGroup = {...a,id:crypto.randomUUID(),runId:crypto.randomUUID(),title:'早分页',status:'paused'};
  let speed:'initial'|'slow'|'fast' = 'initial';
  let returned = 0;
  const calls:NativeOperation[] = [];
  const ui = await render(view,async op => { calls.push(op); return view; },true,async op => {
    if (op.groupsAt) return {...view,groups:[old]};
    if (op.groupId) {
      if (op.groupId !== old.id) throw Error('wrong group');
      if (speed === 'slow') {
        await Bun.sleep(950);
        return {...view,groups:[{...old,summary:NATIVE_RECOVERY_BLOCKED+'更新 '+(++returned)}]};
      }
      return {...view,groups:[{...old,summary:speed}]};
    }
    if (speed === 'slow') await Bun.sleep(850);
    return view; // same reference as a digest cache hit
  });
  async function waitFor(condition:()=>boolean,ms:number) {
    const end = Date.now()+ms;
    while (!condition() && Date.now()<end) await act(async () => { await Bun.sleep(40); });
  }
  const detail = () => document.querySelector('.nc-detail')?.textContent ?? '';
  try {
    await olderPage(ui);
    await openGroup(ui,old);
    await instruction('slow draft');
    speed = 'slow';
    await returnToPanel();
    expect(action('继续')?.disabled).toBeTrue();
    await waitFor(() => returned >= 2,6200);
    expect(returned).toBeGreaterThanOrEqual(2);
    expect(detail()).toContain('更新 2');
    expect(action('取消任务')?.disabled).toBeFalse();
    expect(!!action('继续')).toBeFalse();
    speed = 'fast';
    await waitFor(() => detail().includes('fast'),2500);
    expect(detail()).toContain('fast');
    expect(action('继续')?.disabled).toBeFalse();
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('slow draft');
    expect(ui.host.textContent).toContain('早分页');
    expect(calls).toEqual([]);
  } finally { await ui.close(); }
},12000);

test('off-page reads cannot retarget a different group, newer version or remount',async () => {
  const {view,a,b} = parallel();
  view.nextGroupsAt = 51;
  const old = [a,b].map(g => ({...g,id:crypto.randomUUID(),runId:crypto.randomUUID(),
    title:'old '+g.title,status:'paused' as const}));
  const pending = [0,1,2].map(() => Promise.withResolvers<NativeView>());
  let n = 0;
  const ui = await render(view,async () => { throw Error('unexpected dispatch'); },true,op => {
    if (op.groupsAt) return {...view,groups:old};
    if (!op.groupId) return view;
    if (op.groupId === old[0]!.id) return pending[n++]!.promise;
    return {...view,groups:[old[1]!]};
  });
  try {
    await olderPage(ui);
    await openGroup(ui,old[0]!);
    await closeGroup();
    await openGroup(ui,old[1]!);
    await instruction('second draft');
    await act(async () => pending[0]!.resolve({...view,groups:[old[0]!]}));
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(old[1]!.title);
    await closeGroup();
    await openGroup(ui,old[0]!);
    view.revision++;
    await manualRefresh(ui,old[0]!);
    await act(async () => pending[1]!.resolve({...view,revision:0,groups:[old[0]!]}));
    expect(!!action('继续')).toBeFalse();
    await ui.remount();
    await act(async () => pending[2]!.resolve({...view,groups:[old[0]!]}));
    expect(document.querySelector('.nc-detail')).toBeNull();
    expect(ui.host.textContent).not.toContain(old[0]!.title);
    await olderPage(ui);
    await openGroup(ui,old[1]!);
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=本组指令]')?.value).toBe('second draft');
    expect(n).toBe(3);
  } finally { await ui.close(); }
});

for (const capable of [false,true]) {
  test('rework of literal model replies with '+(capable ? 'escaped' : 'legacy')+' summaries',async () => {
    const {view,a} = parallel();
    a.status = 'answered';
    const calls:NativeOperation[] = [];
    const ui = await render(view,async op => { calls.push(op); return {...view}; },true,undefined,capable);
    try {
      await openGroup(ui,a);
      for (const reply of ['引用：'+NATIVE_REWORK_BLOCKED,' '+NATIVE_REWORK_BLOCKED,'本组无法返工!',
        NATIVE_RECOVERY_BLOCKED,NATIVE_REWORK_BLOCKED+'示例']) {
        a.summary = capable && reply.startsWith(NATIVE_REWORK_BLOCKED) ? '答复：'+reply : reply;
        await ui.show();
        expect(!!action('要求返工')).toBeTrue();
      }
      await instruction('new review');
      await click('要求返工');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({type:'control',action:'rework',groupId:a.id,runId:a.runId});
    } finally { await ui.close(); }
  });
}
