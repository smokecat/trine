import { expect, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import type { TrineClient } from '@/lib/client.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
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
  let enabled = true;
  let opens = 0;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const client = {
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled } } }),
    async request(machine: string, body: { type: string; command?: { action: unknown } }) {
      switch (body.type) {
        case 'super.open.request':
          opens++;
          return { type: 'super.open.response', token, epoch, enabled, revision: 3, cursor: 2,
            projects: [{ projectId, label: 'Demo', revision: 7 }] };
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
          const { query } = body as { type: string; query: { type: string } };
          if (query.type === 'task') return { type: 'super.read.response', epoch, view: {
            type: 'task', id: taskId, goal: 'Example', projectId, environmentRevision: 7,
            status: 'waiting', reason: 'executor_unavailable', evidence: { candidate: false, independent: false },
            conversationIds: [id],
          } };
          return { type: 'super.read.response', epoch, view: {
            type: query.type, id, taskIds: [taskId], messages: [{ cursor: 2, text: machine + ' message' }],
          } };
        }
        default: throw Error('unexpected request');
      }
    },
  } as unknown as TrineClient;
  async function render(machineId: string, online = true) {
    await act(async () => root.render(<SuperAgentSection machineId={machineId} client={client} online={online} enabled={enabled} />));
  }
  try {
    await render('first');
    expect(opens).toBe(0);
    await act(async () => host.querySelector('button')!.click());
    expect(opens).toBe(1);
    await render('second');
    expect(host.textContent).toContain('second message');
    expect(host.textContent).toContain('本机没有通过验证的执行器');
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="任务项目"]')!;
    const input = host.querySelector('textarea')!;
    act(() => {
      select.value = projectId + '/7';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'New task');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '创建任务')!.click());
    expect(submitted).toEqual({ type: 'task.create', conversationId: id, projectId,
      goal: 'New task', environmentRevision: 7, expectedRevision: 3 });
    await act(async () => release());
    expect(host.textContent).not.toContain('first message');
    await render('second', false);
    expect(host.textContent).not.toContain('second message');
    await render('second');
    expect(host.textContent).toContain('second message');
    enabled = false;
    await render('second');
    expect(host.textContent).not.toContain('second message');
    expect(host.textContent).toContain('启用 Super Agent');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
