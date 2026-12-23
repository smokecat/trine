import { expect, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import type { SideQuestion } from '@trine/core';
import type { SideChannel } from '@/lib/side-chat.ts';
import type { TimelineEntry } from '@/lib/reducer.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SideChat } = await import('./SideChat.tsx');

test('侧聊固定打开时的上下文，追问记得前文，卸载取消请求并清空草稿', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const turns: SideQuestion[] = [];
  const signals: AbortSignal[] = [];
  const channel: Pick<SideChannel, 'ask'> = {
    async ask(_, question, signal, delta) {
      turns.push(question);
      signals.push(signal);
      if (turns.length === 2) {
        delta('half');
        return new Promise(resolve => signal.addEventListener('abort', () => resolve('late')));
      }
      return 'first answer';
    },
  };
  const message = (id: string): TimelineEntry => ({ kind: 'user', id, text: id, ts: 0, seq: 1, local: false });
  const show = (entries: TimelineEntry[]) => act(() => {
    root.render(<SideChat docked online machineId="machine" sessionId="session" engine="claude"
      channel={channel} sendKey="enter" entries={entries} close={() => root.render(null)} />);
  });
  const click = (label: string) => host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click();
  const input = () => host.querySelector('textarea')!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    show([message('old')]);
    show([message('new')]);
    type('first');
    await act(async () => click('发送侧聊消息'));
    expect(host.textContent).toContain('first answer');
    type('next');
    await act(async () => click('发送侧聊消息'));
    expect(turns[1]?.context).toEqual([{ role: 'user', text: 'old' }]);
    expect(turns[1]?.conversation).toEqual([
      { role: 'user', text: 'first' }, { role: 'assistant', text: 'first answer' },
    ]);
    expect(host.textContent).toContain('half');
    type('never save');
    await act(async () => click('关闭并清空侧边聊天'));
    expect(signals[1]?.aborted).toBe(true);
    show([message('new')]);
    expect(input().value).toBe('');
    expect(host.textContent).not.toContain('first answer');
    expect(host.textContent).not.toContain('late');
    act(() => click('引用主会话'));
    type('fresh');
    await act(async () => click('发送侧聊消息'));
    expect(turns[2]).toMatchObject({ context: [], conversation: [], text: 'fresh' });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
