import { expect, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import type { TrineClient } from '@/lib/client.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Workspace } = await import('./Workspace.tsx');
const { SuperAgentSection } = await import('./SuperAgentSection.tsx');

test('Super Agent panel opens on demand, discards late reads and clears details on disable', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const epoch = crypto.randomUUID();
  const token = crypto.randomUUID();
  const id = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  let submitted: unknown;
  const saves: unknown[] = [];
  let permits = 0;
  let matchingReport = false;
  let olderReport = false;
  const report = ['独立测试和 Claude 评审通过。原仓未修改，未合并。', '已修复加法。', '候选 ' + '2'.repeat(64),
    '工作树 ' + crypto.randomUUID(), '', 'diff --git a/demo b/demo'].join('\n');
  const liveTicket = 'action:' + crypto.randomUUID();
  const challenge = crypto.randomUUID();
  let enabled = true;
  let opens = 0;
  let taskRevision = 4;
  let fileReport = true;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const client = {
    connection: { status: 'open' },
    machine: (name: string) => ({ online: true, info: { superAgent: { version: 1, enabled, subscriptionText: name === 'subscription' || name === 'auto' || undefined, automaticText: name === 'auto' || undefined, orchestrate: name === 'auto' || undefined, resources: name === 'auto' || undefined, workflow: name === 'auto' || undefined,
      ...(name === 'desktop' && { automaticText: true, subscriptionText: true, pairedChat: true }), ...(name === 'dev' && { development: 'local', liveActions: true }), plannerUsage: name.startsWith('meter') || undefined, totalUsage: name === 'total' || undefined, fileReport: name === 'files' && fileReport || undefined } } }),
    async request(machine: string, body: { type: string; command?: { action: unknown } }) {
      switch (body.type) {
        case 'super.resource.request': {
          const op = (body as unknown as {operation: {kind:string; text?:string}}).operation;
          if (op.kind === 'save') saves.push(op);
          return {type:'super.resource.response', epoch, result: op.kind === 'save' ? {version:1,text:op.text} : {notes:[]}};
        }
        case 'super.action.request':
          expect(body).toMatchObject({ token, ticket: liveTicket });
          if (!('allow' in body)) return { type: 'super.action.response', challenge };
          expect(body).toMatchObject({ challenge, allow: true });
          permits++;
          return { type: 'super.action.response', accepted: true };
        case 'super.open.request':
          if (machine === 'dev') expect(body).toMatchObject({ development: 'local', liveSession: expect.any(String) });
          opens++;
          return { type: 'super.open.response', token, epoch, enabled, revision: 3, cursor: 2,
            ...(machine === 'auto' && { sourceProject: { pin: '1'.repeat(64), files: ['src/calc.py'],
              candidates: olderReport ? [] : [{ candidate: '2'.repeat(64), phase: 'delivered' }] }, projectNotes: [{ conversationId: id, cursor: 2, sourceRevision: 1, text: 'Synthetic reference' }] }),
            ...(machine === 'dev' && { liveActions: permits ? [] : [{ ticket: liveTicket, taskId,
              action: 'staging.read', candidate: '5'.repeat(64), expires: Date.now()+60000, account: 'Reader',
              target: 'Preview', change: 'Schema', impact: 'One read' }] }),
            projects: [{ projectId, label: 'Demo', revision: 7, models: [{ id: 'alpha', tier: 'deep' }] }] };
        case 'super.command.request':
          submitted = body.command?.action;
          return { type: 'super.command.response', result: { ok: true, id: taskId, cursor: 3 } };
        case 'super.sync.request':
          return { type: 'super.sync.response', epoch, cursor: 2, changes: [
            { kind: 'conversation.create', objectId: id, title: machine, cursor: 1 },
            { kind: 'message.append', objectId: id, cursor: 2 },
          ] };
        case 'super.read.request': {
          if (machine === 'first') await delayed;
          const { query } = body as { type: string; query: { type: string; fileReport?: number } };
          if (machine === 'second') expect(query).not.toHaveProperty('plannerUsage');
          if (query.type === 'task' && machine.startsWith('meter')) expect(query).toHaveProperty('plannerUsage', true);
          if (query.type === 'task' && machine === 'total') {
            expect(query).toHaveProperty('totalUsage', true);
            expect(query).not.toHaveProperty('plannerUsage');
          } else expect(query).not.toHaveProperty('totalUsage');
          const files = machine === 'files';
          if (!files || !fileReport || query.type !== 'task') expect(query).not.toHaveProperty('fileReport');
          const pending = machine === 'meter-pending';
          if (query.type === 'task') return { type: 'super.read.response', epoch, view: {
            type: 'task', id: taskId, goal: matchingReport ? '[trine:develop] Fix add' : 'Example', projectId, environmentRevision: 7,
            status: 'waiting', reason: 'executor_unavailable', evidence: { candidate: false, independent: false },
            taskRevision,
            ...(matchingReport && { workflow: { attempt: taskId, candidate: '2'.repeat(64),
              steps: [{ role: 'verification', status: 'passed', engine: 'local', started: 1, ended: 2 }] } }),
            ...(files && { reason: 'verification_failed', evidence: { candidate: true, independent: false, review: false, tests: false } }),
            ...(query.fileReport === taskRevision && { fileReport: { scope: 'file-check-v1',
              review: { verdict: 'checker_rejected', items: ['passed'] },
              tests: { verdict: 'unverified', items: ['unverified'] } } }),
            conversationIds: [id],
            controller: { calls: 1, last: { tier: 'deep', model: 'alpha', reason: 'initial', used: 23, budget: 1000 },
              totalCalls: 3,
              totalUsage: machine === 'total' ? { synthetic: true, pendingCalls: 1, pendingMicros: 7,
                settledMicros: null, unmeteredCalls: 1, initialLimitMicros: 30 } : undefined,
              usage: machine.startsWith('meter') ? {
                synthetic: true, pendingCalls: pending ? 1 : 0, pendingMicros: pending ? 8 : 0,
                settledMicros: 0, unmeteredCalls: 0, initialLimitMicros: 8,
                last: { inputTokens: 12, reservedMicros: 8, settlement: pending ? null : { outputTokens: 0, micros: 0 } },
              } : undefined },
          } };
          return { type: 'super.read.response', epoch, view: {
            type: query.type, id, taskIds: [taskId], messages: [{ cursor: 2, text: matchingReport ? report : machine + ' message',
              ...(machine === 'auto' && { reply: { taskId, type: 'answer' } }),
              context: { projectId, environmentRevision: 7, sourceRevision: 4, withdrawn: false } }],
          } };
        }
        default: throw Error('unexpected request');
      }
    },
  } as unknown as TrineClient;
  async function render(machineId: string, online = true) {
    await act(async () => root.render(<Workspace key={machineId} machineId={machineId} client={client} online={online} enabled={enabled} />));
  }
  try {
    await act(async () => root.render(<SuperAgentSection machineId="first" client={client} online enabled />));
    expect(opens).toBe(0);
    await render("first");
    expect(opens).toBe(1);
    await render('second');
    expect(host.textContent).toContain('second message');
    expect(host.textContent).toContain('本机没有通过验证的执行器');
    const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!;
    act(() => button('撤回').click());
    expect(submitted).toBeUndefined();
    await act(async () => button('确认撤回').click());
    expect(submitted).toEqual({ type: 'message.withdraw', conversationId: id, source: 2, sourceRevision: 4, expectedRevision: 3 });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="任务项目"]')!;
    const input = host.querySelector('textarea')!;
    act(() => {
      select.value = projectId + '/7';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'New task');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const model = host.querySelector<HTMLSelectElement>('select[aria-label="任务主控"]')!;
    act(() => {
      model.value = 'alpha';
      model.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '创建任务')!.click());
    expect(submitted).toEqual({ type: 'task.create', conversationId: id, projectId,
      goal: 'New task', model: 'alpha', environmentRevision: 7, expectedRevision: 3 });
    await act(async () => release());
    expect(host.textContent).not.toContain('first message');
    await render('dev');
    expect(host.textContent).toContain('申请读取预发布资源');
    expect(host.textContent).toContain('One read');
    await act(async () => button('允许一次').click());
    expect(permits).toBe(1);
    expect(host.textContent).not.toContain('申请读取预发布资源');
    await render('second', false);
    expect(host.textContent).not.toContain('second message');
    await render('second');
    expect(host.textContent).toContain('second message');
    expect(host.textContent).toContain('主控 token 用量和费用未知');
    expect(host.textContent).toContain('23/1000 字节');
    await render('meter-pending');
    expect(host.textContent).toContain('仍预留 8 微美元');
    expect(host.textContent).toContain('输出未知');
    expect(host.textContent).not.toContain('已结算 0');
    await render('meter-settled');
    expect(host.textContent).toContain('模拟主控费用');
    expect(host.textContent).toContain('已结算 0 微美元');
    expect(host.textContent).toContain('输出 0 token');
    expect(host.textContent).not.toContain('仍预留');
    expect(host.textContent).not.toContain('模拟任务总费用');
    await render('total');
    expect(host.textContent).toContain('模拟任务总费用（已含主控、执行和验收）');
    expect(host.textContent).toContain('已结算 未知');
    expect(host.textContent).toContain('仍预留 7 微美元');
    expect(host.textContent).toContain('另有 1 次费用未知');
    expect(host.textContent).toContain('创建时上限 30 微美元');
    await render('second');
    expect(host.textContent).not.toContain('模拟任务总费用');
    expect(host.textContent).not.toContain('查看文件检查报告');
    await render('files');
    const show = () => act(async () => button('查看文件检查报告').click());
    expect(host.textContent).not.toContain('签名者否决');
    await show();
    expect(host.textContent).toContain('审查组 · 签名者否决');
    expect(host.textContent).toContain('测试组 · 证据未验证');
    expect(host.textContent).toContain('#1 未验证');
    expect(host.textContent).not.toContain('测试未通过');
    taskRevision++;
    await act(async () => button('刷新').click());
    expect(host.textContent).not.toContain('签名者否决');
    await show();
    fileReport = false;
    await act(async () => button('刷新').click());
    expect(host.textContent).not.toContain('签名者否决');
    fileReport = true;
    await render('files');
    await show();
    await render('files', false);
    expect(host.textContent).not.toContain('签名者否决');
    await render('files');
    await show();
    enabled = false;
    await render('files');
    expect(host.textContent).not.toContain('签名者否决');
    enabled = true;
    await render('desktop');
    expect(host.textContent).toContain('项目管理 · 仅聊天权限');
    const limited = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="话题消息"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(limited, '创建项目：demo');
      limited.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
    expect(submitted).toMatchObject({type:'task.create', conversationId:id, goal:'创建项目：demo'});
    expect(saves).toEqual([]);
    await render('auto');
    expect(host.textContent).toContain('Synthetic reference');
    const composer = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="话题消息"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, '创建一个super agent项目：demo。 检查任务');
      composer.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
    expect(saves).toEqual([]);
    expect(submitted).toMatchObject({ type: 'task.create', orchestrate: true, goal: '创建一个super agent项目：demo。 检查任务' });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, '');
      composer.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await act(async () => button('加入草稿').click());
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="话题消息"]')?.value).toBe('Synthetic reference');
    expect(host.textContent).not.toContain('src/calc.py');
    expect(host.querySelector('main > .overflow-auto')?.textContent).not.toContain('项目修改 1');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click());
    const panel = () => host.querySelector('[aria-label="修改详情"]');
    expect(panel()).toBeNull();
    await act(async () => button('查看修改详情').click());
    expect(submitted).toMatchObject({ type: 'task.create', source: { operation: 'recover' }, goal: '2'.repeat(64) });
    expect(panel()?.textContent).toContain('auto message');
    expect(button('收起详情').getAttribute('aria-expanded')).toBe('true');
    const reportCommand = submitted;
    await act(async () => button('收起详情').click());
    expect(panel()).toBeNull();
    expect(submitted).toBe(reportCommand);
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="话题消息"]')?.value).toBe('Synthetic reference');
    await act(async () => button('确认完成').click());
    expect(submitted).toMatchObject({ type: 'task.create', source: { pin: '1'.repeat(64), operation: 'accept' }, goal: '2'.repeat(64) });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click());
    await act(async () => button("附上项目文件并请求修改").click());
    expect(host.textContent).toContain("src/calc.py");
    await act(async () => button("发送源码并开始修改").click());
    expect(submitted).toMatchObject({ type: 'task.create', source: { pin: '1'.repeat(64), operation: 'develop' }, goal: 'Synthetic reference' });
    const lastCommand = submitted;
    await render('auto', false);
    matchingReport = true;
    await render('auto');
    expect(button('继续修改').closest('article')?.textContent).toContain('已修复加法。');
    const process = Array.from(host.querySelectorAll('summary')).find(s => s.textContent?.includes('查看过程'))!;
    await act(async () => process.click());
    expect(process.parentElement?.textContent).toContain('运行验证');
    await act(async () => button('查看修改详情').click());
    expect(panel()?.textContent).toContain('diff --git');
    await act(async () => button('加入草稿').click());
    await act(async () => button('继续修改').click());
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="话题消息"]')?.value)
      .toBe('Fix add\n\n补充要求：Synthetic reference');
    expect(submitted).toBe(lastCommand);
    olderReport = true;
    await act(async () => button('刷新').click());
    expect(host.querySelector('main > .overflow-auto')?.textContent).toContain('diff --git');
    expect(button('确认完成')).toBeUndefined();
    matchingReport = false;
    enabled = false;
    expect(host.textContent).toContain('不附带历史消息或晨报');
    expect(host.textContent).not.toContain('再次批准');
    await act(async () => root.render(<SuperAgentSection machineId="subscription" client={client} online enabled={false} />));
    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).toContain('启用 Super Agent');
    expect(host.textContent).toContain('OpenAI（Codex）和 Google（Gemini）');
    expect(host.textContent).toContain('Anthropic（Claude）');
    expect(host.textContent).not.toContain('所有配对设备');
    await act(async () => root.render(<SuperAgentSection machineId="desktop" client={client} online enabled={false} />));
    expect(host.textContent).toContain('启用 Super Agent');
    expect(host.textContent).toContain('本机所有配对设备');
    expect(host.textContent).toContain('需额外授权');
    await render('second');
    expect(host.textContent).not.toContain('second message');
    expect(host.querySelector("textarea")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

for (const historyPage of [true, undefined]) test('standalone reading state follows machine, topic and settings generation across navigation, history=' + !!historyPage, async () => {

  const { ReadingContext } = await import('./SuperNavigation.tsx');
  const pages = new Map<string, import('./SuperNavigation.tsx').ReadingState>();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let revision = 1;
  let incoming = false;
  const client = {
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, historyPage } } }),
    async request(machine: string, body: { type: string; query: { id: string; type: string; before?: number; topic?: string | null } }) {
      switch (body.type) {
        case 'super.open.request':
          return { type: 'super.open.response', token: 'token', epoch: machine, enabled: true, revision, cursor: incoming ? 3 : 2 };
        case 'super.sync.request':
          const changes = ['a', 'b'].map((id, i) =>
            ({ kind: 'conversation.create', title: id, objectId: id, cursor: i + 1 }));
          if (incoming) changes.push({ kind: 'message.append', title: '', objectId: 'a', cursor: 3 });
          return { type: 'super.sync.response', epoch: machine, cursor: changes.length, changes };
        case 'super.read.request':
          if (body.query.type === 'history') {
            const { topic, before } = body.query;
            const cursor = incoming ? 3 : 2;
            const selected = topic === null ? undefined : topic ?? 'b';
            return { type: 'super.read.response', epoch: machine, cursor, view: {
              type: 'history', id: machine, selected, cursor, tasks: [], activity: [],
              topics: [{ id:'b', title:'b', cursor:2 }, { id:'a', title:'a', cursor:1 }],
              before: selected === 'a' && !before ? 2 : undefined,
              messages: before ? [{cursor:1,text:'Earlier message'}] :
                incoming && selected === 'a' ? [{cursor:3,text:'## Reply from A\n\n**bold**\n\n|a|b|\n|---|---|\n|1|2|',reply:{taskId:'demo',type:'answer'}}] : [],
            } };
          }
          if (body.query.type === 'messages') return { type: 'super.read.response', epoch: machine, view: {
            type: 'messages', id: 'a', messages: [{ cursor: 3, text: '## Reply from A\n\n**bold**\n\n|a|b|\n|---|---|\n|1|2|', reply: { taskId: 'demo', type: 'answer' } }],
          } };
          return { type: 'super.read.response', epoch: machine, view: {
            type: 'conversation', id: body.query.id, taskIds: [],
          } };
      }
    },
  } as unknown as TrineClient;
  const render = async (machineId: string, online = true) => {
    await act(async () => root.render(<ReadingContext value={pages}>{machineId &&
      <Workspace key={machineId} machineId={machineId} client={client} enabled online={online} standalone />}
    </ReadingContext>));
  };
  function write(value: string) {
    const input = host.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  try {
    await render('one');
    write('topic b');
    await act(async () => {
      const select = host.querySelector(".sa-nav button:last-child span")!.parentElement!;
      select.click();
    });
    expect(host.querySelector('textarea')!.value).toBe('');
    write('topic a');
    function readerPosition(value: number) {
      const reader = host.querySelector<HTMLDivElement>('.overflow-auto')!;
      reader.scrollTop = value;
      reader.dispatchEvent(new Event('scroll'));
    }
    readerPosition(42);
    await render('');
    await render('two');
    expect(host.querySelector('textarea')!.value).toBe('');
    write('other machine');
    await render('one');
    expect(host.querySelector(".sa-nav button[aria-pressed=true] span")!.textContent).toBe("a");
    expect(host.querySelector('textarea')!.value).toBe('topic a');
    expect(host.querySelector('.overflow-auto')!.scrollTop).toBe(42);
    await render('one', false);
    expect(host.querySelector('textarea')).toBeNull();
    incoming = true;
    await render('one');
    expect(host.textContent).toContain('Reply from A');
    expect(host.querySelector('[data-cursor="3"] h2')?.textContent).toContain('Reply from A');
    expect(host.querySelector('[data-cursor="3"] [data-streamdown="strong"]')?.textContent).toBe('bold');
    expect(host.querySelector('[data-cursor="3"] td')?.textContent).toBe('1');
    expect(host.textContent).toContain('#S1');
    expect(host.querySelector('.overflow-auto')!.scrollTop).toBe(42);
    expect(host.querySelector('textarea')!.value).toBe('topic a');
    if (historyPage) {
      const earlier = Array.from(host.querySelectorAll('button')).find(b=>b.textContent === '查看更早记录');
      await act(async () => earlier!.click());
      expect(host.textContent).toContain('Earlier message');
      readerPosition(67);
      await render('one', false);
      await render('one');
      expect(host.textContent).toContain('Earlier message');
      expect(host.querySelector('textarea')!.value).toBe('topic a');
      expect(host.querySelector('.overflow-auto')!.scrollTop).toBe(67);
      const latest = Array.from(host.querySelectorAll('button')).find(b=>b.textContent === '回到最新');
      await act(async () => latest!.click());
      expect(host.textContent).toContain('Reply from A');
    }
    revision += 2;
    await render('');
    await render('one');
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(host.querySelector('.overflow-auto')!.scrollTop).toBe(0);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('briefing and policy panels send revision-bound actions, never render source markup', async () => {
  const { BriefingPanel } = await import('./BriefingPanel.tsx');
  const { PolicyPanel } = await import('./PolicyPanel.tsx');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const actions: unknown[] = [];
  const send = (action: unknown) => { actions.push(action); };
  const id = crypto.randomUUID();
  await act(async () => root.render(<>
    <BriefingPanel busy={false} expectedRevision={4} send={send} rule={{ enabled:true, revision:3,next:12345,
      history:[{ id, at:123, status:'ready', retry:null,summary:'summary',calendar:'<img src="test">',todos:'todo' }] }} />
    <PolicyPanel busy={false} expectedRevision={4} send={send} policy={{
      revision:5,preset:'balanced',mode:'recommend',scene:'planning',analytics:false,frozen:false,
      blocked:false,recommended:false,adopted:false,automaticAllowed:false,baseline:'a',candidate:'b',
      baselineSamples:0,candidateSamples:0,calls:0,used:0,expanded:0,lost:0,models:[],
    }} />
  </>));
  expect(host.querySelector('img')).toBeNull();
  expect(host.textContent).toContain('<img');
  for (const label of ['暂停后续晨报','引用本期新建话题','开启本机分析']) {
    await act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!.click());
  }
  expect(actions[0]).toEqual({ type:'brief.configure',revision:3,expectedRevision:4,enabled:false });
  expect(actions[1]).toMatchObject({ type:'conversation.create',brief:id });
  const confirm = window.confirm;
  let prompt = '';
  try {
    window.confirm = text => { prompt = text ?? ''; return false; };
    await act(async () => root.render(<BriefingPanel source="github" subscription busy={false}
      expectedRevision={4} send={send} rule={{ enabled:false, revision:3, next:null, history:[] }} />));
    await act(async () => host.querySelector("button")!.click());
    for (const text of [host.textContent, prompt]) {
      expect(text).toContain('仅查询 GitHub');
      expect(text).not.toMatch(/日历|邮件|Google|待办/);
    }
    expect(actions).toHaveLength(3);
  } finally { window.confirm = confirm; }
  expect(actions[2]).toEqual({ type:'policy.change',revision:5,expectedRevision:4,option:'enable' });
  await act(async () => root.unmount());
  host.remove();
});

test('mobile previews render as inert text and require a separate decision at each stage', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const original = window.confirm;
  const epoch = crypto.randomUUID(), token = crypto.randomUUID();
  const tickets = ['prepare', 'share'].map(stage => ({
    ticket: 'subscription:' + crypto.randomUUID(), stage, preview: '<img src="invalid">' + stage,
  }));
  const decisions: boolean[] = [];
  const challenge = crypto.randomUUID();
  const client = {
    connection: { status: 'open' }, liveGeneration: 1,
    machine: () => ({ online: true, info: { superAgent: {
      version: 1, enabled: true, subscriptionText: true, mobileApproval: true,
    } } }),
    async request(_: string, body: { type: string; challenge?: string; allow?: boolean }) {
      if (body.type === 'super.open.request') {
        expect(body).toMatchObject({ mobileApproval: true, liveSession: expect.any(String) });
        return { type: 'super.open.response', token, epoch, enabled: true, revision: 1, cursor: 0,
          mobileApproval: tickets[decisions.length] };
      }
      expect(body).toMatchObject({ type: 'super.action.request', ticket: tickets[decisions.length]!.ticket });
      if (body.allow === undefined) return { type: 'super.action.response', challenge };
      expect(body.challenge).toBe(challenge);
      decisions.push(body.allow);
      return { type: 'super.action.response', accepted: true };
    },
  } as unknown as TrineClient;
  const click = async (text: string) => act(async () => {
    Array.from(host.querySelectorAll('button')).find(b => b.textContent === text)!.click();
  });
  try {
    await act(async () => root.render(<Workspace machineId="synthetic" client={client} online enabled />));
    expect(host.querySelector('pre')?.textContent).toBe(tickets[0]!.preview);
    expect(host.querySelector("img:not([src='/icon.svg'])")).toBeNull();
    window.confirm = () => false;
    await click('批准发送');
    expect(decisions).toEqual([]);
    window.confirm = () => true;
    await click('批准发送');
    expect(host.querySelector('pre')?.textContent).toBe(tickets[1]!.preview);
    await click('拒绝');
    expect(decisions).toEqual([true, false]);
    expect(host.querySelector('pre')).toBeNull();
  } finally {
    window.confirm = original;
    await act(async () => root.unmount());
    host.remove();
  }
});

test('first send binds the new topic before dispatch, and a lost response never triggers a new send on reconnect', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const actions: import('@trine/core').SuperCommand['action'][] = [];
  const id = crypto.randomUUID();
  let created = false;
  const gate = Promise.withResolvers<void>();
  const client = {
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, subscriptionText: true, automaticText: true, adaptiveText: true } } }),
    async request(_: string, body: { type: string; command: import('@trine/core').SuperCommand }) {
      switch (body.type) {
        case 'super.open.request':
          return { type: 'super.open.response', token: 'demo', epoch: 'test', enabled: true, revision: 1, cursor: Number(created),
            projects: [{ projectId: 'demo', label: 'example', revision: 1 }],
            sourceProject: { files: ['sample.py'], candidates: [], pin: 'a'.repeat(64) } };
        case 'super.sync.request':
          return { type: 'super.sync.response', epoch: 'test', cursor: 1,
            changes: [{ kind: 'conversation.create', objectId: id, title: 'Example task', cursor: 1 }] };
        case 'super.read.request':
          return { type: 'super.read.response', epoch: 'test', view: { type: 'conversation', id, taskIds: [] } };
        case 'super.command.request':
          actions.push(body.command.action);
          if (actions.length === 2) throw Error('missing response');
          if (actions.length === 4) await gate.promise;
          created = true;
          return { type: 'super.command.response', result: { ok: true, id } };
      }
    },
  } as unknown as TrineClient;
  const render = async (online: boolean) => act(async () => root.render(
    <Workspace machineId="demo" client={client} online={online} enabled standalone />));
  const submit = async () => act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '发送')!.click());
  try {
    await render(true);
    const input = host.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Example\ntask');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain("Codex · 单引擎");
    const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const enter = async (options: KeyboardEventInit = {}) => act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options }));
    });
    try {
      Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
      await enter();
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
      await enter({ shiftKey: true });
      await enter({ isComposing: true });
      expect(actions).toHaveLength(0);
      await enter();
    } finally {
      if (width) Object.defineProperty(window, 'innerWidth', width);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
    expect(actions[0]).toEqual({ type: 'conversation.create', title: 'Example task' });
    expect(actions[1]).toEqual({ type: 'task.create', conversationId: id, projectId: 'demo',
      environmentRevision: 1, expectedRevision: 1, directOnly: true, goal: 'Example\ntask' });
    await render(false);
    await render(true);
    expect(actions).toHaveLength(2);
    expect(host.querySelector('textarea')!.value).toBe('Example\ntask');
    await submit();
    expect(actions[2]).toEqual(actions[1]!);
    const composer = host.querySelector('textarea')!;
    expect(composer.value).toBe('');
    function edit(value: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, value);
        composer.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    edit('交叉验证两种方案');
    expect(host.textContent).toContain('Codex + Gemini → Claude');
    edit('Submitted');
    await submit();
    expect(actions).toHaveLength(4);
    expect(composer.readOnly || composer.disabled).toBe(false);
    edit('Draft during receipt');
    await act(async () => gate.resolve());
    expect(composer.value).toBe('Draft during receipt');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('task center pages unique task IDs from events without reading unrelated messages', async () => {
  const { SuperWorkspace } = await import('../../lib/super-agent.ts');
  const changes = Array.from({ length: 11 }, (_, i) => ({
    kind: 'task.create', objectId: String(i), cursor: i + 1, at: i + 1,
  }));
  changes.push({ kind: 'task.link', objectId: '0', cursor: 12, at: 22 });
  let taskPage = false;
  const read: string[] = [];
  const client = {
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, taskPage } } }),
    async request(_: string, body: { type: string; query: import('@trine/core').SuperQuery }) {
      if (body.type === 'super.open.request') return { type: 'super.open.response', token: 'token', epoch: 'test',
        enabled: true, revision: 1, cursor: changes.length };
      if (body.type === 'super.sync.request') return { type: 'super.sync.response', epoch: 'test', changes, cursor: changes.length };
      if (body.query.type === 'taskPage') {
        expect(body.query).toEqual({ type: 'taskPage', id: 'test', filter: 'pending', limit: 10, offset: 0 });
        return { type: 'super.read.response', epoch: 'test', view: {
          type: 'taskPage', id: 'test', total: 1, taskIds: ['0'],
        } };
      }
      expect(body.query.type).toBe('task');
      read.push(body.query.id);
      return { type: 'super.read.response', epoch: 'test', view: { ...body.query, conversationIds: ['a', 'b'] } };
    },
  } as unknown as TrineClient;
  const workspace = new SuperWorkspace(client, 'demo');
  try {
    expect((await workspace.refresh('')).tasks).toEqual([]);
    expect(read).toHaveLength(0);
    const first = await workspace.refresh('', undefined, 0, 'pending');
    expect(first.center?.total).toBe(11);
    expect(first.center?.tasks).toHaveLength(10);
    expect(first.activity?.get('0')?.map(event => event.at)).toEqual([1, 22]);
    const second = await workspace.refresh('', undefined, 1);
    expect(second.center?.tasks.map(task => task.id)).toEqual(['0']);
    expect(read).toHaveLength(11);
    taskPage = true;
    const filtered = await workspace.refresh('', undefined, 0, 'pending');
    expect(filtered.center?.total).toBe(1);
    expect(filtered.center?.tasks.map(task => task.id)).toEqual(['0']);
    expect(read).toHaveLength(11);
  } finally {
    workspace.close();
  }
});

test('task numbers open observed handoffs locally and amendments bind the exact attempt', async () => {
  const { ReadingContext } = await import('./SuperNavigation.tsx');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const [epoch, topic, taskId, attempt] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string,string,string,string];
  const pages = new Map([['demo', { selected: topic, drafts: {}, offsets: {} }]]);
  const actions: import('@trine/core').SuperCommand['action'][] = [];
  const client = {
    updatePrefs() {},
    prefs: { plannerDefaults: { 'machine/demo': { order: ['codex','claude'], singleTurn: false } } },
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled: true, subscriptionText: true,
      automaticText: true, workflow: true, orchestrate: true, plannerOrder: true, branchRevision: true, matterHistory: true, unboundChat: true } } }),
    async request(_: string, body: { type: string; query: { type: string }; command: import('@trine/core').SuperCommand }) {
      switch (body.type) {
        case 'super.open.request':
          return { type: 'super.open.response', token: 'demo', epoch, enabled: true, revision: 1, cursor: 2,
            projects: [{ projectId: 'demo', label: 'example', revision: 1 }] };
        case 'super.sync.request':
          return { type: 'super.sync.response', epoch, cursor: 2, changes: [
            { kind: 'conversation.create', objectId: topic, title: 'Example', cursor: 1 },
            { kind: 'task.create', objectId: taskId, cursor: 2 },
          ] };
        case 'super.read.request':
          return { type: 'super.read.response', epoch, view: body.query.type === 'conversation'
            ? { type: 'conversation', id: topic, taskIds: [taskId] }
            : { type: 'task', id: taskId, conversationIds: [topic], projectId: epoch, environmentRevision: 1,
              goal: '【事项：白屏】调查', status: 'running', workflow: { matterTopic: topic, attempt, mergeEngine: 'codex', steps: [
                { role: 'planner', engine: 'claude', status: 'returned', started: 1, ended: 2 },
                { role: 'branchA', engine: 'gemini', status: 'running', started: 3 },
                { role: 'branchB', engine: 'claude', status: 'returned', started: 3, ended: 4 },
              ] } } };
        case 'super.command.request':
          actions.push(body.command.action);
          return { type: 'super.command.response', result: { ok: true, id: crypto.randomUUID() } };
      }
    },
  } as unknown as TrineClient;
  try {
    await act(async () => root.render(<ReadingContext value={pages}>
      <Workspace machineId="demo" client={client} online enabled standalone />
    </ReadingContext>));
    const input = host.querySelector('textarea')!;
    const send = async (text: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    };
    await send('#A2.2 进度如何？');
    expect(host.querySelector<HTMLDetailsElement>('.sa-detail [data-step="#A2.2"]')?.open).toBe(true);
    expect(host.textContent).toContain('上游 · #A2.1');
    await send('#A2.3 补充：弱网');
    expect(input.value).toBe('#A2.3 补充：弱网');
    await send('#T9 补充：弱网');
    expect(input.value).toBe('#T9 补充：弱网');
    await send('#T2 补充：#T3 弱网');
    expect(actions).toHaveLength(0);
    await send('#T2 补充：弱网');
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: 'task.create', projectId: epoch, conversationId: topic,
      replaces: { taskId, attempt }, goal: '【事项：白屏】调查\n#T2 补充：弱网', orchestrate: ['codex','claude'] });
    await send('#A2.2 补充：弱网');
    expect(actions[1]).toMatchObject({ replaces: { taskId, attempt, branch: 'branchA' } });
    act(() => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('主 Agent · Codex low'))!.click());
    act(() => [...host.querySelectorAll('label')].find(l => l.textContent?.includes('同事项优先'))!.querySelector('input')!.click());
    await send('【事项：销售】起草');
    await send('【事项：白屏】继续');
    expect(actions[2]).toMatchObject({ orchestrate: ['codex','claude'] });
    expect(actions[3]).toMatchObject({ orchestrate: ['claude','codex'] });
    await send('【事项：白屏');
    expect(actions).toHaveLength(4);
    expect(input.value).toBe('【事项：白屏');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('watch approval is explicit and binds the displayed topic, scope digest and revisions', async () => {
  const { default: WatchPanel } = await import('./WatchPanel.tsx');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const actions: unknown[] = [];
  const conversationId = crypto.randomUUID();
  const pin = '9'.repeat(64);
  try {
    await act(async () => root.render(<WatchPanel busy={false} send={action => actions.push(action)}
      select={() => {}} state={{revision:8,selected:conversationId,enabled:true,projects:[],topics:[],messages:[],tasks:[],
        watches:[{conversationId,status:'idle',history:[],revision:3,version:0,rounds:0,draft:{
          pin, trial:'test passed',plan:{goal:'<img src="demo">',source:{kind:'checklist',space:'demo',name:'qa'},
            trigger:{mode:'daily',minute:540,always:true}}}}]}}/>));
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('demo/qa');
    expect(host.textContent).toContain('09:00');
    expect(actions).toHaveLength(0);
    await act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '确认启用')!.click());
    expect(actions).toEqual([{type:'watch.approve',conversationId,expectedRevision:8,revision:3,pin}]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test('native first, with the subscription switch hidden and long task history reachable',async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const epoch = crypto.randomUUID();
  const token = crypto.randomUUID();
  const client = {
    connection:{status:'open'},
    machine:(id:string) => ({online:true,info:{longTasks:true,superAgent:{
      version:1,enabled:true,nativeController:true,historyPage:true,...(id === 'chat' && {nativeChat:true}),
      ...(id === 'both' && {automaticText:true,subscriptionText:true,pairedChat:false}),
    }}}),
    async request(_:string, body:{type:string;query?:{type:string}}) {
      if (body.type === 'super.open.request') return {type:'super.open.response',token,epoch,enabled:true,
        revision:1,cursor:0,projects:[]};
      if (body.query?.type === 'taskPage') return {type:'super.read.response',epoch,cursor:0,
        view:{type:'taskPage',id:epoch,total:0,taskIds:[]}};
      if (body.type === 'super.read.request') return {type:'super.read.response',epoch,cursor:0,
        view:{type:'history',id:epoch,cursor:0,tasks:[],activity:[],topics:[],messages:[]}};
      throw Error('unexpected operation');
    },
  } as unknown as TrineClient;
  async function render(machineId:string) {
    await act(async () => root.render(<Workspace key={machineId} machineId={machineId} client={client} enabled online standalone />));
  }
  try {
    await render('both');
    await act(async () => { await import('./NativePanel.tsx'); });
    expect(host.textContent).toContain('开启原生主控话题');
    expect(host.querySelector('[aria-label="话题模式"]')).toBeNull();
    expect(host.textContent).not.toContain('原工作台');
    expect(host.textContent).toContain('长时任务');
    await render('local');
    expect(host.textContent).toContain('开启原生主控话题');
    expect(host.textContent).toContain('原工作台');
    expect(host.querySelector('.sa-detail')).not.toBeNull();
    await render('chat');
    expect(host.querySelector('.sa-detail')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="打开任务中心"]')!.click());
    expect(host.querySelector('.sa-detail.shown')).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
