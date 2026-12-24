import { expect, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import { appendHistoryText, emptyTimeline, mergeHistory, type AssistantEntry } from '@/lib/reducer.ts';
import { HistoryText } from './HistoryText.tsx';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');

test('长消息可见才续读，失败可重试，离线暂停，完成后可复制与导出', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const original = globalThis.IntersectionObserver;
  let show = (_visible: boolean) => {};
  globalThis.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      show = visible => callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  try {
    const offsets: number[] = [];
    const load = async (entry: { text: string }) => {
      offsets.push(entry.text.length);
      if (offsets.length === 1) throw new Error('读取失败');
    };
    const draw = (text: string, online = true) => act(async () => {
      const entry: AssistantEntry = { kind: 'assistant', id: 'a', seq: 0, ts: 1, thinking: false, done: true,
        text, historyText: { total: 6, version: 'a'.repeat(64) } };
      root.render(<li><HistoryText entry={entry} load={online ? load : undefined} /></li>);
    });
    await draw('ab');
    expect(offsets).toEqual([]);
    await act(async () => show(true));
    expect(host.textContent).toContain('重试');
    await act(async () => host.querySelector('button')!.click());
    await draw('abcd', false);
    expect(offsets).toEqual([2, 2]);
    await draw('abcd');
    expect(offsets).toEqual([2, 2, 4]);
    expect(host.textContent).not.toContain('复制全文');
    await draw('abcdef');
    expect(host.textContent).toContain('复制全文');
    expect(host.textContent).toContain('导出全文');
  } finally {
    act(() => root.unmount());
    globalThis.IntersectionObserver = original;
  }
});

test('旧缓存恢复后保留续读进度，重复与乱序段无效', () => {
  const text = 'x'.repeat(8192);
  const row = { kind: 'assistant', id: 'a', ts: 1 } as const;
  const page = { items: [{ ...row, text: text + '\n\n…（已截断，原文共 8450 字）' }], hasMore: true, nextBefore: 'a' };
  const tl = mergeHistory(emptyTimeline(), page);
  const historyText = { version: 'b'.repeat(64), total: 8450 };
  const chunk = { ...row, ...historyText, offset: 0, text };
  const head = appendHistoryText(tl, chunk);
  expect(head.entries[0]).toMatchObject({ text, historyText });
  const part = { ...chunk, offset: 8192, text: 'z' };
  expect(appendHistoryText(head, { ...part, version: 'c'.repeat(64) })).toBe(head);
  expect(appendHistoryText(head, { ...part, offset: 8193 })).toBe(head);
  const next = appendHistoryText(head, part);
  expect(appendHistoryText(next, part)).toBe(next);
  const refreshed = mergeHistory(next, { ...page, items: [{ ...row, text, historyText }] }, {});
  expect(refreshed.entries[0]).toHaveProperty('text', text + 'z');
  expect(refreshed.history).toEqual(tl.history);
});
