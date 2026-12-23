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
