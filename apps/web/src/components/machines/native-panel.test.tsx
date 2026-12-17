import { expect, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import type { NativeOperation, NativeView } from '@trine/core';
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
async function render(initial: NativeView, respond: (operation: Exclude<NativeOperation,{type:'view'}>) => Promise<NativeView>, nativeAuto = false) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const page: ReadingState = {drafts:{},offsets:{}};
  let view = initial;
  const queries: NativeOperation[] = [];
  const api = {nativeAuto,nativeChat:!!initial.chat,async native(op: NativeOperation) {
    if (op.type === 'view') queries.push(op);
    if (op.type !== 'view') view = await respond(op);
    return view;
  }} as SuperWorkspace;
  const session = {current:api};
  const show = () => act(async () => root.render(<NativePanel machineId="mock" topicId={view.topicId} page={page}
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
    await ui.enter('原生主控请求','go');
    await act(async () => ui.button('发送').click());
    expect(calls[0]).toMatchObject({type:'send',access:'auto',workers:[]});
    await ui.enter('原生主控请求','draft');
    await ui.remount();
    expect(access().value).toBe('read');
    await ui.enter('原生主控请求','');
    view.run = {...started(),status:'answered',grantChanged:true};
    await ui.remount();
    expect(access().value).toBe('read');
  } finally { await ui.close(); }
});

test('a single native chat keeps project boundaries visible across auto, explicit and resumed turns',async () => {
  const view = state();
  const [a,b] = view.projects = ['Xiami','EU'].map(title => ({id:crypto.randomUUID(),title}));
  const run = {...started(),status:'answered' as const,access:'auto' as const,autoController:true as const,
    engineAccess:'full' as const,workers:['codex' as const,'claude' as const],route:'快速问答'};
  view.chat = {engineAccess:'full'};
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
    expect(ui.host.querySelector('[data-testid=composer]')).not.toBeNull();
    expect(ui.host.textContent).toContain('快速问答');
    expect(ui.host.textContent).toContain('可直接操作本机');
    await ui.enter('原生主控请求','Xiami 环比？');
    await act(async () => ui.button('发送').click());
    expect(sends[0]).toMatchObject({type:'send',chat:true,autoController:true,autoProject:true,
      access:'auto',engineAccess:'full',workers:['codex','claude'],text:'Xiami 环比？'});
    expect((sends[0] as {projectId?:string}).projectId).toBeUndefined();

    await ui.select('项目',b!.id);
    await ui.select('主控引擎','claude');
    await ui.select('本次权限','confirm');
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
