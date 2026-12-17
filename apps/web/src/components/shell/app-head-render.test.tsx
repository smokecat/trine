/**
 * AppHead 响应式排版与跨 900px 动态切换回归测试：
 * - 桌面端（≥900px）：保留单行紧凑结构，meta 位于标题下方；
 * - 移动端（<900px）复合 JSX meta + back + right：meta 移至全宽第二行且不被 truncate 裁切；
 * - 移动端纯文本 meta（如机器详情页 machineId + StatusDot）、无 back（列表页）与无 right（归档页）：不额外拆行；
 * - 跨 900px 动态 resize 时通过 matchMedia change 事件实时切换布局；
 * - 支持显式 subhead 次级通栏槽位。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter } = await import('react-router');
const { AppHead } = await import('./AppHead.tsx');

let savedMatchMedia: typeof globalThis.matchMedia | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function installControllableMatchMedia(initialDesktop: boolean): { setDesktop: (desktop: boolean) => void } {
  let desktop = initialDesktop;
  const listeners = new Set<() => void>();
  const fn = ((query: string) => ({
    get matches() {
      return query === '(min-width: 900px)' ? desktop : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, cb: () => void) => {
      if (query === '(min-width: 900px)') listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: () => void) => {
      listeners.delete(cb);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof globalThis.matchMedia;
  globalThis.matchMedia = fn;
  window.matchMedia = fn;
  return {
    setDesktop(next: boolean) {
      desktop = next;
      for (const cb of [...listeners]) cb();
    },
  };
}

function render(node: React.ReactNode): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter>{node}</MemoryRouter>));
  return host;
}

function classTokens(el: Element): Set<string> {
  return new Set((el.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean));
}

beforeEach(() => {
  savedMatchMedia = globalThis.matchMedia;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  if (savedMatchMedia !== undefined) {
    globalThis.matchMedia = savedMatchMedia;
    window.matchMedia = savedMatchMedia;
  }
});

describe('AppHead · 桌面与窄屏排版', () => {
  test('桌面端保留单行结构、不显示默认返回按钮，且标题使用 h1 并带完整 title 提示', () => {
    installControllableMatchMedia(true);
    const el = render(
      <AppHead
        back="/"
        title="修复顶栏截断"
        meta={<span data-testid="meta-inner">…/trine · opus · default ▾</span>}
        right={<div data-testid="right-slot">actions</div>}
      />,
    );
    const head = el.querySelector('[data-testid="app-head"]')!;
    const heading = el.querySelector('[data-testid="app-head-title"]')!;
    expect(heading.tagName).toBe('H1');
    expect(heading.textContent).toBe('修复顶栏截断');
    expect(heading.getAttribute('title')).toBe('修复顶栏截断');
    expect(head.hasAttribute('data-stacked-meta')).toBe(false);
    expect(el.querySelector('[data-testid="app-head-meta"]')).toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).toBeNull();
    expect(el.querySelector('[data-testid="meta-inner"]')).not.toBeNull();
  });

  test('移动端含返回键、右侧操作与复合元信息时，元信息排到全宽第二行且不被 truncate 裁切', () => {
    installControllableMatchMedia(false);
    const el = render(
      <AppHead
        back="/"
        title="修复移动端会话顶部信息截断问题"
        meta={
          <span className="flex min-w-0 items-baseline gap-2.5">
            <button type="button" data-testid="session-meta">
              …/trine · Codex · gpt-5.4 · high ▾
            </button>
            <span data-testid="session-usage">ctx 42% 5h 62% 1w 96%</span>
          </span>
        }
        right={<div data-testid="right-slot">state + machine + menu</div>}
      />,
    );
    const head = el.querySelector('[data-testid="app-head"]')!;
    const metaRow = el.querySelector('[data-testid="app-head-meta"]')!;
    expect(head.hasAttribute('data-stacked-meta')).toBe(true);
    const backLink = el.querySelector('a[aria-label="返回"]')!;
    expect(backLink).not.toBeNull();
    expect(backLink.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(metaRow).not.toBeNull();
    const metaTokens = classTokens(metaRow);
    expect(metaTokens.has('truncate')).toBe(false);
    expect(metaTokens.has('[&>*]:flex-wrap')).toBe(true);
    expect(metaRow.querySelector('[data-testid="session-meta"]')).not.toBeNull();
    expect(metaRow.querySelector('[data-testid="session-usage"]')).not.toBeNull();
  });

  test('移动端机器详情（纯文本 meta + 状态点）、列表页（无 back）与归档页（无 right）保持紧凑单行，且纯文本 meta 保留完整 title 提示', () => {
    installControllableMatchMedia(false);
    const machineDetailHead = render(
      <AppHead back="/machines" backOnDesktop title="vultr-sg" meta="m_0123456789abcdef" right={<span data-testid="dot" />} />,
    );
    expect(machineDetailHead.querySelector('[data-testid="app-head"]')?.hasAttribute('data-stacked-meta')).toBe(false);
    expect(machineDetailHead.querySelector('[data-testid="app-head-meta"]')).toBeNull();
    const titleEl = machineDetailHead.querySelector('[data-testid="app-head-title"]')!;
    expect(titleEl.tagName).toBe('H1');
    expect(titleEl.getAttribute('title')).toBe('vultr-sg');
    expect(titleEl.nextElementSibling?.getAttribute('title')).toBe('m_0123456789abcdef');

    act(() => root?.unmount());
    host?.remove();

    const listHead = render(<AppHead title="会话" meta={<span>活跃会话 2/10</span>} right={<div>icons</div>} />);
    expect(listHead.querySelector('[data-testid="app-head-meta"]')).toBeNull();

    act(() => root?.unmount());
    host?.remove();

    const archivedHead = render(<AppHead back="/" title="已归档" meta="12 个会话" />);
    expect(archivedHead.querySelector('[data-testid="app-head-meta"]')).toBeNull();
  });

  test('跨 900px 动态切换时实时在移动双行与桌面单行之间切换', () => {
    const mq = installControllableMatchMedia(false);
    const el = render(
      <AppHead
        back="/"
        title="动态缩放测试"
        meta={<span data-testid="meta-inner">meta</span>}
        right={<div data-testid="right-slot">right</div>}
      />,
    );
    expect(el.querySelector('a[aria-label="返回"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="app-head-meta"]')).not.toBeNull();

    act(() => mq.setDesktop(true));
    expect(el.querySelector('a[aria-label="返回"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-head-meta"]')).toBeNull();
    expect(el.querySelector('[data-testid="meta-inner"]')).not.toBeNull();

    act(() => mq.setDesktop(false));
    expect(el.querySelector('a[aria-label="返回"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="app-head-meta"]')).not.toBeNull();
  });

  test('显式传入 subhead 时在主行下方渲染次级通栏', () => {
    installControllableMatchMedia(false);
    const el = render(
      <AppHead
        back="/"
        title="会话标题"
        right={<button type="button">⋯</button>}
        subhead={<div data-testid="custom-subhead">状态 · 机器 · 用量</div>}
      />,
    );
    expect(el.querySelector('[data-testid="app-head-meta"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-head-subhead"] [data-testid="custom-subhead"]')).not.toBeNull();
  });

  test('非字符串 title 与非纯文本内联 meta 不误挂 title 属性', () => {
    installControllableMatchMedia(true);
    const el = render(
      <AppHead
        back="/"
        title={<span data-testid="custom-title">自定义节点标题</span>}
        meta={<span data-testid="custom-meta">复合节点 meta</span>}
      />,
    );
    const heading = el.querySelector('[data-testid="app-head-title"]')!;
    expect(heading.tagName).toBe('H1');
    expect(heading.getAttribute('title')).toBeNull();
    expect(heading.querySelector('[data-testid="custom-title"]')?.textContent).toBe('自定义节点标题');
    const metaWrapper = heading.nextElementSibling!;
    expect(metaWrapper.getAttribute('title')).toBeNull();
    expect(metaWrapper.querySelector('[data-testid="custom-meta"]')?.textContent).toBe('复合节点 meta');
  });
});
