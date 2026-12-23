/**
 * 普通会话连续工具调用的默认折叠、展开、实时更新、错误保留、历史前插与按需详情加载渲染测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { TimelineEntry, ToolEntry } from '@/lib/reducer.ts';

await import('@/lib/dom-test-env.ts');
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
type Root = ReturnType<typeof createRoot>;
const { Timeline } = await import('./Timeline.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const $ = (el: ParentNode, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);
const $$ = (el: ParentNode, id: string): HTMLElement[] => Array.from(el.querySelectorAll(`[data-testid="${id}"]`));
const click = (el: HTMLElement | null): void => {
  if (el === null) throw new Error('元素不存在');
  act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
};

const T0 = new Date(2026, 9, 20, 14, 0, 0).getTime();

const tool = (id: string, over: Partial<ToolEntry> = {}): ToolEntry => ({
  kind: 'tool',
  id,
  toolName: 'Read',
  argSummary: `src/${id}.ts`,
  status: 'ok',
  durationMs: 120,
  resultSummary: '✓ 10 行 · 120ms',
  seq: 1,
  ts: T0,
  ...over,
});

const baseHandlers = {
  onUserAction: () => {},
  onRespondPermission: () => {},
  onResumeAt: () => {},
  onStop: () => {},
};

function mountTimeline(props: Parameters<typeof Timeline>[0]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const render = (next: Parameters<typeof Timeline>[0]) => {
    act(() => root?.render(<Timeline {...next} />));
  };
  render(props);
  return { host, render };
}

describe('Timeline · 连续工具调用默认折叠与实时更新', () => {
  test('交替的思考和工具只占一行，展开保序，最后的思考和随后的正文保持外露', () => {
    const thought = (id: string) => ({
      kind: 'assistant', id, thinking: true, done: false, text: '', ts: T0, seq: 1,
    }) as const;
    const entries = [
      thought('a'), tool('a'), thought('b'), tool('b', { toolName: 'Write' }),
      thought('c'), tool('c', { toolName: 'Bash' }), tool('d', { toolName: 'Bash', status: 'warn' }),
      thought('tail'),
    ];
    const props = {
      syncing: undefined, deviceId: null, now: T0, runningToolId: null, runningElapsedMs: 0, handlers: baseHandlers,
    };
    const { host: el, render } = mountTimeline({ ...props, entries });
    expect($$(el, 'tool-group')).toHaveLength(1);
    expect($(el, 'tool-group-count')?.textContent).toBe('3 次思考 · 4 次工具调用');
    expect($(el, 'tool-group-summary')?.textContent).toBe('Bash ×2 · Read · Write');
    expect($(el, 'tool-group-status')?.textContent).toBe('⚠ 1 警告 · 480ms');
    expect($$(el, 'entry-thinking')).toHaveLength(1);
    expect($$(el, 'entry-tool')).toHaveLength(0);
    click($(el, 'tool-group-toggle'));
    expect(Array.from($(el, 'tool-group-items')!.children, e => e.getAttribute('data-tool') ?? e.getAttribute('data-testid')))
      .toEqual(['entry-thinking', 'Read', 'entry-thinking', 'Write', 'entry-thinking', 'Bash', 'Bash']);
    const updated: TimelineEntry[] = entries.slice();
    updated[0] = { ...thought('a'), text: '先看文件', thinking: false };
    updated[7] = { ...thought('tail'), text: '已经完成', thinking: false, done: true };
    render({ ...props, entries: updated });
    expect($$(el, 'entry-assistant').map(e => e.textContent?.slice(0, 4))).toEqual(['先看文件', '已经完成']);
    expect($(el, 'tool-group-toggle')?.getAttribute('aria-expanded')).toBe('true');
    expect($(el, 'tool-group-count')?.textContent).toBe('2 次思考 · 4 次工具调用');
  });

  test('20 条连续已完成工具默认收成 1 个折叠组，不挂载内部卡片；点击展开/收起保持顺序', () => {
    const entries: TimelineEntry[] = [
      { kind: 'user', id: 'u1', text: '帮我查一下', local: false, seq: 1, ts: T0 },
      ...Array.from({ length: 20 }, (_, i) =>
        tool(`t-${i}`, { toolName: i % 2 === 0 ? 'Read' : 'Grep', seq: 2 + i, ts: T0 + (i + 1) * 1000 }),
      ),
      { kind: 'assistant', id: 'a1', text: '查完了', done: true, thinking: false, seq: 22, ts: T0 + 25_000 },
    ];
    const { host: el } = mountTimeline({
      entries,
      syncing: undefined,
      deviceId: 'web-1',
      now: T0 + 30_000,
      runningToolId: null,
      runningElapsedMs: 0,
      handlers: baseHandlers,
    });

    // 默认折叠：1 个组，0 张展开的 entry-tool
    expect($$(el, 'tool-group')).toHaveLength(1);
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('false');
    expect($(el, 'tool-group-count')?.textContent).toBe('20 次工具调用');
    expect($(el, 'tool-group-summary')?.textContent).toBe('Read ×10 · Grep ×10');
    expect($$(el, 'entry-tool')).toHaveLength(0);

    // 顶层顺序：user → tool-group → assistant
    const topOrder = Array.from(el.querySelectorAll('[data-testid="timeline"] > li'))
      .map((li) => li.getAttribute('data-testid'))
      .filter((id) => id !== 'time-divider');
    expect(topOrder).toEqual(['entry-user', 'tool-group', 'entry-assistant']);

    // 点击展开：20 张工具卡按原顺序出现
    click($(el, 'tool-group-toggle'));
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('true');
    const cards = $$(el, 'entry-tool');
    expect(cards).toHaveLength(20);
    expect(cards[0]?.textContent).toContain('src/t-0.ts');
    expect(cards[19]?.textContent).toContain('src/t-19.ts');

    // 再次点击收起
    click($(el, 'tool-group-toggle'));
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('false');
    expect($$(el, 'entry-tool')).toHaveLength(0);
  });

  test('实时运行中工具与失败工具保持外露；展开态在实时追加新完成工具和前插历史后均保持展开，切会话重置', () => {
    const initial: TimelineEntry[] = [
      tool('t1', { seq: 1, ts: T0 + 1_000 }),
      tool('t2', { seq: 2, ts: T0 + 2_000 }),
      tool('t3', { toolName: 'Bash', argSummary: 'bun test', status: undefined, resultSummary: undefined, seq: 3, ts: T0 + 3_000 }),
    ];
    const baseProps = {
      sessionKey: 'm1/s1',
      syncing: undefined,
      deviceId: 'web-1',
      now: T0 + 5_000,
      runningToolId: 't3',
      runningElapsedMs: 2_000,
      handlers: baseHandlers,
    };
    const { host: el, render } = mountTimeline({ ...baseProps, entries: initial });

    // t1,t2 收起，t3 运行中留在外层且显示耗时
    expect($$(el, 'tool-group')).toHaveLength(1);
    expect($(el, 'tool-group')?.getAttribute('data-count')).toBe('2');
    expect($$(el, 'entry-tool')).toHaveLength(1);
    expect($$(el, 'entry-tool')[0]?.textContent).toContain('bun test');
    expect($$(el, 'entry-tool')[0]?.textContent).toContain('2s');

    // 用户手动展开 t1,t2
    click($(el, 'tool-group-toggle'));
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('true');

    // 实时更新：t3 完成（ok），新来一个失败的 t4（error）
    const afterLive: TimelineEntry[] = [
      initial[0]!,
      initial[1]!,
      tool('t3', { toolName: 'Bash', argSummary: 'bun test', status: 'ok', seq: 3, ts: T0 + 3_000 }),
      tool('t4', { toolName: 'Bash', argSummary: 'fail cmd', status: 'error', resultSummary: '✗ exit 1', seq: 4, ts: T0 + 4_000 }),
    ];
    render({ ...baseProps, entries: afterLive, runningToolId: null, runningElapsedMs: 0 });
    // t3 并入同一组且保持展开；t4 失败留在外层可见
    expect($(el, 'tool-group')?.getAttribute('data-count')).toBe('3');
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('true');
    const topIds = Array.from(el.querySelectorAll('[data-testid="timeline"] > li'))
      .map((li) => li.getAttribute('data-testid'))
      .filter((id) => id !== 'time-divider');
    expect(topIds).toEqual(['tool-group', 'entry-tool']);
    expect(el.querySelector('[data-testid="timeline"] > [data-testid="entry-tool"]')?.getAttribute('data-status')).toBe('error');

    // 前插更早的历史工具 t0（并入同一组）：之前展开的组仍保持展开
    const afterPrepend: TimelineEntry[] = [
      tool('t0', { seq: 0, ts: T0 + 500 }),
      ...afterLive,
    ];
    render({ ...baseProps, entries: afterPrepend, runningToolId: null, runningElapsedMs: 0 });
    expect($(el, 'tool-group')?.getAttribute('data-count')).toBe('4');
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('true');

    // 切换到另一个会话：展开态重置回默认收起
    render({ ...baseProps, sessionKey: 'm1/s2', entries: afterPrepend, runningToolId: null, runningElapsedMs: 0 });
    expect($(el, 'tool-group')?.getAttribute('data-open')).toBe('false');
  });

  test('1s tick 不穿透已折叠或已展开的完成工具组（仅重渲染运行中工具）', () => {
    const entries: TimelineEntry[] = [
      ...Array.from({ length: 40 }, (_, i) => tool(`t-${i}`, { seq: i + 1, ts: T0 + i * 100 })),
      tool('running', { toolName: 'Bash', status: undefined, resultSummary: undefined, seq: 50, ts: T0 + 5_000 }),
    ];
    let rendered = new Map<string, number>();
    const onEntryRender = (id: string) => rendered.set(id, (rendered.get(id) ?? 0) + 1);
    const baseProps = {
      entries,
      syncing: undefined,
      deviceId: 'web-1',
      runningToolId: 'running',
      handlers: baseHandlers,
      onEntryRender,
    };
    const { host: el, render } = mountTimeline({ ...baseProps, now: T0 + 6_000, runningElapsedMs: 1_000 });
    // 折叠态首帧：只画 running，40 条折叠工具未挂载
    expect([...rendered.keys()]).toEqual(['tool:running']);

    // 展开工具组
    rendered = new Map();
    click($(el, 'tool-group-toggle'));
    expect(rendered.size).toBe(40);

    // 下一秒 tick：即使组已展开，40 条完成工具也不应重渲染
    rendered = new Map();
    render({ ...baseProps, now: T0 + 7_000, runningElapsedMs: 2_000 });
    expect([...rendered.keys()]).toEqual(['tool:running']);
  });
});

describe('Timeline · 紧凑历史工具详情按需加载', () => {
  test('展开时一次只取缺少的卡头，失败可重试，单卡详情和重开互不影响', async () => {
    const calls: string[][] = [];
    const compact = (id: string) => tool(id, {
      seq: 0, argSummary: '', resultSummary: undefined, summaryOmitted: true, detailsOmitted: true,
    });
    const props = {
      syncing: undefined, deviceId: null, now: T0, runningToolId: null, runningElapsedMs: 0, historyDetails: true,
      handlers: {
        ...baseHandlers,
        onLoadToolSummaries: async (ids: readonly string[]) => {
          calls.push([...ids]);
          if (calls.length === 1) throw new Error('机器离线');
        },
        onLoadToolDetail: async (id: string) => { calls.push([id]); return { found: true }; },
      },
    };
    const entries = [compact('a'), tool('live'), compact('b')];
    const { host: el, render } = mountTimeline({ ...props, entries });
    expect(calls).toEqual([]);
    await act(async () => $(el, 'tool-group-toggle')!.click());
    expect(calls).toEqual([['a', 'b']]);
    expect($(el, 'tool-summaries')?.textContent).toContain('机器离线');
    render({ ...props, entries: [...entries, tool('c')] });
    expect(calls).toHaveLength(1);
    // 补发期间预览先收到 a，剩余项已经在本批里，不能自动重发。手动重试只取 b。
    render({ ...props, entries: [tool('a'), tool('live'), compact('b')] });
    expect(calls).toHaveLength(1);
    await act(async () => $(el, 'tool-summaries')!.querySelector('button')!.click());
    expect(calls).toEqual([['a', 'b'], ['b']]);
    render({ ...props, entries: [tool('a', { detailsOmitted: true }), tool('live'), tool('b')] });
    expect($(el, 'tool-summaries')).toBeNull();
    click($(el, 'tool-group-toggle'));
    click($(el, 'tool-group-toggle'));
    expect(calls).toHaveLength(2);
    await act(async () => $(el, 'tool-header')!.click());
    expect(calls[2]).toEqual(['a']);
    // 加载更多、时间标记、错误或扩展记录都可能拆组，单独露出的卡头也能补回。
    render({ ...props, entries: [compact('d'), tool('failed', { status: 'error' })], historyDetails: null });
    expect(calls).toHaveLength(3);
    render({ ...props, entries: [compact('d'), tool('failed', { status: 'error' })] });
    expect(calls[3]).toEqual(['d']);
  });

  test('旧 Agent 能从已有紧凑卡片触发客户端的普通历史回退',async () => {
    const calls:string[] = [];
    const {host:el} = mountTimeline({
      entries:[tool('cached',{detailsOmitted:true,seq:0})],syncing:undefined,deviceId:'web-1',now:T0,
      runningToolId:null,runningElapsedMs:0,historyDetails:false,
      handlers:{...baseHandlers,onLoadToolDetail:async id => { calls.push(id); return {found:false}; }},
    });
    await act(async () => { $(el,'tool-header')!.click(); });
    expect(calls).toEqual(['cached']);
  });
  test('点击紧凑工具卡触发按需拉取，加载中 → 失败重试 → 成功后显示完整参数与输出预览', async () => {
    const calls: string[] = [];
    let attempt = 0;
    let currentEntries: TimelineEntry[] = [
      tool('h1', { toolName: 'Bash', argSummary: 'bun test', detailsOmitted: true, seq: 0, ts: T0 + 1_000 }),
      tool('h2', { toolName: 'Read', argSummary: 'src/a.ts', detailsOmitted: true, seq: 0, ts: T0 + 2_000 }),
    ];
    let rerender!: () => void;
    const onLoadToolDetail = async (toolUseId: string): Promise<{ found: boolean }> => {
      calls.push(toolUseId);
      attempt += 1;
      if (attempt === 1) throw new Error('机器离线');
      currentEntries = currentEntries.map((e) =>
        e.kind === 'tool' && e.id === toolUseId
          ? { ...e, detailsOmitted: undefined, argDetail: 'bun test --verbose\necho done', outputPreview: 'all 10 tests passed' }
          : e,
      );
      rerender();
      return { found: true };
    };
    const handlers = { ...baseHandlers, onLoadToolDetail };
    const { host: el, render } = mountTimeline({
      entries: currentEntries,
      syncing: undefined,
      deviceId: 'web-1',
      now: T0 + 5_000,
      runningToolId: null,
      runningElapsedMs: 0,
      historyDetails: true,
      handlers,
    });
    rerender = () =>
      render({
        entries: currentEntries,
        syncing: undefined,
        deviceId: 'web-1',
        now: T0 + 5_000,
        runningToolId: null,
        runningElapsedMs: 0,
        historyDetails: true,
        handlers,
      });

    // 先展开工具组：此时还不应发任何工具详情请求
    click($(el, 'tool-group-toggle'));
    expect(calls).toEqual([]);

    // 展开第一张工具卡：触发第 1 次拉取（失败）
    const headers = $$(el, 'tool-header');
    expect((headers[0] as HTMLButtonElement).disabled).toBe(false);
    click(headers[0]!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual(['h1']);
    expect($(el, 'tool-details-error')?.textContent).toContain('机器离线');

    // 点重试：成功并渲染 argDetail + outputPreview
    click($(el, 'tool-details-error')!.querySelector('button'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual(['h1', 'h1']);
    expect($(el, 'tool-details-error')).toBeNull();
    expect($(el, 'tool-args-text')?.textContent).toBe('bun test --verbose\necho done');
    expect(el.textContent).toContain('all 10 tests passed');
  });

  test('详情不存在（found: false）时给出温和提示且不反复拉取；historyDetails=null 提示正在获取 agent 信息', async () => {
    const calls: string[] = [];
    let entries: TimelineEntry[] = [
      tool('gone', { toolName: 'Bash', argSummary: 'ls', detailsOmitted: true, seq: 0, ts: T0 }),
    ];
    let rerender!: () => void;
    const handlers = {
      ...baseHandlers,
      onLoadToolDetail: async (id: string) => {
        calls.push(id);
        entries = entries.map((e) => (e.kind === 'tool' && e.id === id ? { ...e, detailsOmitted: undefined } : e));
        rerender();
        return { found: false };
      },
    };
    const { host: el, render } = mountTimeline({
      entries,
      syncing: undefined,
      deviceId: 'web-1',
      now: T0,
      runningToolId: null,
      runningElapsedMs: 0,
      historyDetails: null,
      handlers,
    });
    rerender = () =>
      render({
        entries,
        syncing: undefined,
        deviceId: 'web-1',
        now: T0,
        runningToolId: null,
        runningElapsedMs: 0,
        historyDetails: true,
        handlers,
      });

    // machine.info 未到：不发请求、显示等待提示
    click($(el, 'tool-header'));
    expect(calls).toEqual([]);
    expect($(el, 'tool-details-unavailable')?.textContent).toContain('正在获取 agent 信息');

    // 收起后启用能力再展开：请求返回 found: false → 显示未找到
    click($(el, 'tool-header'));
    rerender();
    click($(el, 'tool-header'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual(['gone']);
    expect($(el, 'tool-details-empty')?.textContent).toContain('没有找到该工具的详情记录');
  });
});
