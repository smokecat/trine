/**
 * 时间线顶部的历史回看行：四种状态各自的渲染与按钮回调，且确实挂在时间线最顶部。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
import type { TimelineEntry } from '@/lib/reducer.ts';
import type { HistoryHeadState } from './Messages.tsx';
import { Timeline, type TimelineHandlers } from './Timeline.tsx';

// react-dom 在模块初始化时探测 canUseDOM / `oninput` 支持：必须在 dom-test-env 之后
// 动态 import，否则同进程里后跑的测试文件拿到的是没有 DOM 时初始化的 react-dom
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');

const handlers: TimelineHandlers = {
  onUserAction: () => {},
  onRespondPermission: () => {},
  onResumeAt: () => {},
  onStop: () => {},
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function draw(state: HistoryHeadState, calls: string[], entries: TimelineEntry[], sessionKey = 'm/s') {
  act(() =>
    root!.render(
      <Timeline
        sessionKey={sessionKey}
        entries={entries}
        syncing={undefined}
        deviceId={null}
        now={0}
        runningToolId={null}
        runningElapsedMs={0}
        handlers={handlers}
        records={[{ id: 'r', at: 10, ext: 'tasks', extName: 'Tasks', kind: 'linked', label: '旧记录' }]}
        historyHead={{ state, onLoadMore: () => calls.push('more'), onRetry: () => calls.push('retry') }}
      />,
    ),
  );
}

function render(state: HistoryHeadState, calls: string[], entries: TimelineEntry[] = []): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  draw(state, calls, entries);
  return host;
}

function messages(count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'user', id: `msg-${i}`, text: `消息 #${i}。`, local: false, seq: i, ts: i + 1,
  }));
}

describe('HistoryHead', () => {
  test('先展开本地窗口，再一次性显示远端新页，短会话也不用二次点击', () => {
    const rows = messages(280);
    const calls: string[] = [];
    const el = render({ kind: 'more' }, calls, rows.slice(100));
    const more = () => act(() => el.querySelector<HTMLButtonElement>('[data-testid="history-more"]')!.click());
    const count = () => el.querySelectorAll('[data-testid="entry-user"]').length;
    expect(count()).toBe(60);
    expect(el.textContent).toContain('消息 #279。');
    more();
    expect(count()).toBe(160);
    more();
    expect(count()).toBe(180);
    expect(calls).toEqual([]);
    more();
    expect(calls).toEqual(['more']);
    draw({ kind: 'none' }, calls, rows);
    expect(count()).toBe(280);
    expect(el.querySelector('[data-testid="history-more"]')).toBeNull();

    draw({ kind: 'more' }, calls, rows.slice(275), 'm/short');
    more();
    draw({ kind: 'none' }, calls, rows.slice(175), 'm/short');
    expect(count()).toBe(105);
    expect(calls).toEqual(['more', 'more']);
  });

  test('往上读时追加消息保持位置，前插补偿高度，切会话恢复贴底和初始窗口', () => {
    const rows = messages(125);
    const calls: string[] = [];
    const el = render({ kind: 'none' }, calls, rows.slice(0, 120));
    const list = el.querySelector<HTMLOListElement>('ol')!;
    Object.defineProperty(list, 'scrollHeight', { get: () => list.querySelectorAll('[data-testid="entry-user"]').length * 100 });
    list.scrollTop = 75;
    act(() => { list.dispatchEvent(new Event('scroll')); });
    draw({ kind: 'none' }, calls, rows);
    expect(list.dataset.following).toBe('false');
    expect(list.textContent).toContain('消息 #60。');
    expect(list.textContent).toContain('消息 #124。');
    expect(list.scrollTop).toBe(75);
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="history-more"]')!.click());
    expect(list.scrollTop).toBe(6075);
    draw({ kind: 'none' }, calls, rows, 'm/other');
    expect(el.querySelector('ol')!.dataset.following).toBe('true');
    expect(el.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(60);
  });

  test('阅读最新页时后台回放完成，旧记录仍按需挂载', () => {
    const rows = messages(260);
    const calls: string[] = [];
    const el = render({ kind: 'loading' }, calls, rows.slice(200));
    const list = el.querySelector<HTMLOListElement>('ol')!;
    Object.defineProperty(list, 'scrollHeight', { value: 1500 });
    list.scrollTop = 110;
    act(() => { list.dispatchEvent(new Event('scroll')); });
    draw({ kind: 'more' }, calls, rows);
    expect(list.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(60);
    expect(list.scrollTop).toBe(110);
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="history-more"]')!.click());
    expect(list.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(160);
    expect(calls).toEqual([]);
  });

  test('窗口之外保留待授权和可操作的消息，扩展记录等展开后显示', () => {
    const el = render({ kind: 'loading' }, [], [
      { kind: 'permission', id: 'perm', toolName: 'Write', input: {}, state: 'pending', requestedAt: 1, seq: 1, ts: 1 },
      { kind: 'user', id: 'local', text: '未发出', local: true, status: 'failed', seq: 0, ts: 2 },
      ...messages(120),
    ]);
    expect(el.querySelector('[data-testid="perm-allow"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="user-action-retry"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="history-loading"]')).not.toBeNull();
    expect(el.textContent).not.toContain('旧记录');
    act(() => el.querySelector<HTMLButtonElement>('[data-testid="history-more"]')!.click());
    expect(el.textContent).toContain('旧记录');
    expect(el.querySelectorAll('[data-testid="entry-permission"]')).toHaveLength(1);
  });

  test('more：「加载更早」在时间线最顶部，点击回调', () => {
    const calls: string[] = [];
    const entries: TimelineEntry[] = [
      { kind: 'user', id: 'u1', text: '老消息', local: false, seq: 0, ts: 1 },
    ];
    const el = render({ kind: 'more' }, calls, entries);
    const list = el.querySelector('[data-testid="timeline"]')!;
    expect(list.firstElementChild?.querySelector('[data-testid="history-more"]')).not.toBeNull();
    act(() => (el.querySelector('[data-testid="history-more"]') as HTMLButtonElement).click());
    expect(calls).toEqual(['more']);
  });

  test('loading / error（带重试） / none', () => {
    const calls: string[] = [];
    let el = render({ kind: 'loading' }, calls);
    expect(el.querySelector('[data-testid="history-loading"]')?.textContent).toContain('正在加载本机历史');
    act(() => root?.unmount());
    host?.remove();

    el = render({ kind: 'error', message: '请求超时' }, calls);
    const err = el.querySelector('[data-testid="history-error"]')!;
    expect(err.textContent).toContain('请求超时');
    act(() => (err.querySelector('button') as HTMLButtonElement).click());
    expect(calls).toEqual(['retry']);
    act(() => root?.unmount());
    host?.remove();

    el = render({ kind: 'none' }, calls);
    expect(el.querySelector('[data-testid^="history-"]')).toBeNull();
  });
});

describe('消息目录', () => {
  const trigger = () => host!.querySelector<HTMLButtonElement>('button[aria-label="消息目录"]');
  const panel = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="消息目录"]');
  const click = async (button: HTMLButtonElement) => { await act(async () => button.click()); };

  test('短会话隐藏，只收录已发送的消息，按对话顺序保留同文、附件和多行消息', async () => {
    const rows: TimelineEntry[] = [
      { kind: 'user', local: true, status: 'confirmed', text: '继续', id: 'first', ts: 40, seq: 1 },
      { kind: 'user', local: true, status: 'recalled', text: '撤回', id: 'recalled', ts: 40, seq: 0 },
      { kind: 'user', local: true, status: 'queued', text: '排队', id: 'queued', ts: 40, seq: 0 },
      { kind: 'assistant', id: 'reply', text: '回复', ts: 40, seq: 2, done: true, thinking: false },
    ];
    const el = render({ kind: 'none' }, [], rows);
    expect(trigger()).toBeNull();
    draw({ kind: 'none' }, [], [
      ...rows,
      { kind: 'user', local: false, text: '继续', id: 'second', ts: 40, seq: 3 },
      { kind: 'user', local: false, text: '', id: 'file', ts: 10, seq: 4,
        attachments: [{ kind: 'file', name: '路线.txt', mime: 'text/plain', size: 12 }] },
      { kind: 'user', local: false, text: '  看看\n  路线', id: 'last', ts: 10, seq: 5 },
    ]);
    await click(trigger()!);
    const buttons = [...panel()!.querySelectorAll('button')];
    expect(buttons.map(b => b.title)).toEqual(['继续', '继续', '路线.txt', '看看 路线']);
    expect(buttons.at(-1)?.getAttribute('aria-current')).toBe('location');
    await click(buttons[1]!);
    expect(document.activeElement === el.querySelectorAll('[data-testid="entry-user"]')[3]).toBe(true);
    expect(panel()).toBeNull();
  });

  test('悬停不抢焦点，不增加首屏条目，选取窗口外消息后固定阅读位置，切会话清理', async () => {
    const rows = messages(120);
    const el = render({ kind: 'more' }, [], rows);
    const list = el.querySelector('ol')!;
    Object.defineProperty(list, 'scrollHeight', { get: () => list.querySelectorAll('[data-testid="entry-user"]').length * 100 });
    const more = el.querySelector<HTMLButtonElement>('[data-testid="history-more"]')!;
    more.focus();
    await act(async () => {
      trigger()!.dispatchEvent(new window.PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    });
    expect(document.activeElement === more).toBe(true);
    expect(list.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(60);
    expect(panel()!.querySelectorAll('button[title]')).toHaveLength(120);
    await click(panel()!.querySelector<HTMLButtonElement>('button[title="消息 #24。"]')!);
    expect(list.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(96);
    expect(document.activeElement?.textContent).toContain('消息 #24。');
    expect(list.dataset.following).toBe('false');
    const top = list.scrollTop;
    draw({ kind: 'more' }, [], messages(131));
    expect(list.scrollTop).toBe(top);
    expect(list.textContent).toContain('消息 #24。');
    await click(trigger()!);
    expect(panel()!.querySelector('[aria-current]')?.textContent).toContain('消息 #24。');
    draw({ kind: 'none' }, [], rows, 'other');
    expect(panel()).toBeNull();
    expect(el.querySelector('ol')!.dataset.following).toBe('true');
  });

  test('滚动跟踪当前轮，前插历史不改变选中消息，键盘可选中上一轮并跳转', async () => {
    const rows = messages(90);
    const el = render({ kind: 'more' }, [], rows.slice(20));
    const list = el.querySelector('ol')!;
    Object.defineProperty(list, 'scrollHeight', { value: 6000 });
    const users = list.querySelectorAll<HTMLElement>('[data-testid="entry-user"]');
    users.forEach((user, i) => {
      user.getBoundingClientRect = () => new DOMRect(0, i * 100 - list.scrollTop, 150, 50);
    });
    list.scrollTop = 780;
    act(() => { list.dispatchEvent(new Event('scroll')); });
    await click(trigger()!);
    draw({ kind: 'none' }, [], rows);
    const current = panel()!.querySelector<HTMLButtonElement>('[aria-current]')!;
    expect(current.title).toBe('消息 #38。');
    act(() => { current.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
    const previous = document.activeElement as HTMLButtonElement;
    expect(previous.title).toBe('消息 #37。');
    await click(previous);
    expect(list.scrollTop).toBe(684);
    expect(document.activeElement === users[7]).toBe(true);
  });

  test('从目录向机器翻页、重试，新增的早期消息可以直接跳转', async () => {
    const calls: string[] = [];
    const rows = messages(180);
    const el = render({ kind: 'more' }, calls, rows.slice(100));
    await click(trigger()!);
    expect(calls).toEqual([]);
    const load = () => panel()!.querySelector('button')!;
    await click(load());
    draw({ kind: 'loading' }, calls, rows.slice(100));
    expect(load().disabled).toBe(true);
    draw({ kind: 'error', message: '超时' }, calls, rows.slice(100));
    await click(load());
    expect(calls).toEqual(['more', 'retry']);
    draw({ kind: 'none' }, calls, rows);
    expect(el.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(60);
    expect(document.activeElement === panel()).toBe(true);
    act(() => { panel()!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const first = document.activeElement as HTMLButtonElement;
    expect(first.title).toBe('消息 #0。');
    await click(first);
    expect(document.activeElement?.textContent).toContain('消息 #0。');
    expect(el.querySelectorAll('[data-testid="entry-user"]')).toHaveLength(180);
  });
});
