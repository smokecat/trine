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
  let enabled = true;
  let opens = 0;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const client = {
    connection: { status: 'open' },
    machine: () => ({ online: true, info: { superAgent: { version: 1, enabled } } }),
    async request(machine: string, body: { type: string }) {
      switch (body.type) {
        case 'super.open.request':
          opens++;
          return { type: 'super.open.response', token, epoch, enabled, revision: 1, cursor: 2 };
        case 'super.sync.request':
          return { type: 'super.sync.response', epoch, cursor: 2, changes: [
            { kind: 'conversation.create', objectId: id, title: machine, cursor: 1 },
            { kind: 'message.append', objectId: id, cursor: 2 },
          ] };
        case 'super.read.request': {
          if (machine === 'first') await delayed;
          const { query } = body as { type: string; query: { type: string } };
          return { type: 'super.read.response', epoch, view: {
            type: query.type, id, taskIds: [], messages: [{ cursor: 2, text: machine + ' message' }],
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
