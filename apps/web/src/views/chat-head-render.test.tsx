/**
 * ChatView 头部在窄屏与桌面端的信息层次、超长无空格 token 折行、触控热区、读屏语义、
 * 扩展失败态及跨 900px 动态切换与卸载清理回归测试。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
import type { MachineInfo, SessionMeta } from '@trine/core';
import { emptyTimeline } from '@/lib/reducer.ts';
import { timelineKey } from '@/lib/storage.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter, Route, Routes } = await import('react-router');
const { ChatView } = await import('./ChatView.tsx');
const { ExtHeadEntry } = await import('@/components/ext/ExtPanel.tsx');
const { runtimeState, store } = await import('@/app/runtime.ts');

let savedState: ReturnType<typeof store.getState>;
let savedRuntime: ReturnType<typeof runtimeState.getState>;
let savedMatchMedia: typeof globalThis.matchMedia | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function classTokens(el: Element): Set<string> {
  return new Set((el.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean));
}

function installControllableMatchMedia(initialDesktop: boolean): {
  setDesktop: (desktop: boolean) => void;
  listenerCount: () => number;
} {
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
    listenerCount: () => listeners.size,
  };
}

const now = Date.now();
const MACHINE_ID = 'm-demo';
const SESSION_ID = 's-demo-01';
const KEY = timelineKey(MACHINE_ID, SESSION_ID);
const LONG_SPACELESS_DIR = '/home/demo/workspace/superlongunbrokenprojectdirectorynamewithoutanyspaces0123456789';

const machineInfo: MachineInfo = {
  name: 'prod-singapore-worker-01',
  agentVersion: '0.36.0',
  claudeVersion: '2.1.0',
  platform: 'linux',
  osVersion: '6.12',
  activeSessionCount: 1,
  rateLimits: {
    fiveHour: { percent: 62, resetsAt: now + 3_600_000 },
    sevenDay: { percent: 88, resetsAt: now + 86_400_000 },
    updatedAt: now,
  },
};

const sessionMeta: SessionMeta = {
  sessionId: SESSION_ID,
  title: '优化窄屏会话顶部信息层次与操作可达性',
  state: 'running',
  lastActivityAt: now,
  cwd: LONG_SPACELESS_DIR,
  model: 'opus[1m]',
  permissionMode: 'default',
  costUsd: 0.12,
  context: { usedTokens: 84_000, maxTokens: 200_000, percent: 42, at: now },
};

function seedSession(overrides?: { info?: Partial<MachineInfo>; meta?: Partial<SessionMeta>; online?: boolean }): void {
  const info: MachineInfo = { ...machineInfo, ...overrides?.info };
  const meta: SessionMeta = { ...sessionMeta, ...overrides?.meta };
  store.setState({
    paired: true,
    machines: {
      [MACHINE_ID]: {
        machineId: MACHINE_ID,
        name: 'prod-singapore-worker-01',
        online: overrides?.online ?? true,
        lastSeenAt: now,
        lastError: null,
        parkedCount: 0,
        info,
        stats: null,
        statsHistory: [],
        cwd: { favorites: [LONG_SPACELESS_DIR], defaultCwd: LONG_SPACELESS_DIR },
      },
    },
    sessions: { [MACHINE_ID]: { [SESSION_ID]: meta } },
    timelines: {
      [KEY]: { ...emptyTimeline(), state: 'running' },
    },
  });
  runtimeState.setState({
    phase: 'ready',
    error: null,
    persistent: true,
    client: null,
  });
}

function renderChat(): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={[`/s/${MACHINE_ID}/${SESSION_ID}`]}>
        <Routes>
          <Route path="/s/:machineId/:sessionId" element={<ChatView />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return host;
}

beforeEach(() => {
  savedState = store.getState();
  savedRuntime = runtimeState.getState();
  savedMatchMedia = globalThis.matchMedia;
  seedSession();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  store.setState(savedState, true);
  runtimeState.setState(savedRuntime, true);
  if (savedMatchMedia !== undefined) {
    globalThis.matchMedia = savedMatchMedia;
    window.matchMedia = savedMatchMedia;
  }
});

describe('ChatView · 移动端与桌面端顶栏信息层次、触控与读屏', () => {
  test('移动端：主行让位，subhead 支持超长无空格 token 折行与窄屏用量热区（无全局 coarse-pointer 撑高）', () => {
    installControllableMatchMedia(false);
    const el = renderChat();

    const head = el.querySelector('[data-testid="app-head"]')!;
    const subhead = el.querySelector('[data-testid="session-mobile-subhead"]')!;
    expect(subhead).not.toBeNull();
    expect(subhead.getAttribute('role')).toBe('group');
    expect(subhead.getAttribute('aria-label')).toBe('会话状态与配置');
    expect(el.querySelector('[data-testid="app-head-meta"]')).toBeNull();

    // 第一行只含返回键、标题（h1）与轻量操作，不包含状态 pill 或机器 chip
    const primaryRow = head.firstElementChild!;
    expect(primaryRow.querySelector('a[aria-label="返回"]')).not.toBeNull();
    expect(primaryRow.querySelector('h1[data-testid="app-head-title"]')?.textContent).toBe(sessionMeta.title);
    expect(primaryRow.querySelector('[data-testid="session-head-menu"]')).not.toBeNull();
    expect(primaryRow.querySelector('[data-testid="state-pill"]')).toBeNull();
    expect(primaryRow.querySelector('[data-testid="session-machine-chip"]')).toBeNull();

    // 第二层通栏：状态、机器（完整名上限 + 读屏在线态）、超长无空格 token 可收缩折行元信息与用量
    const pill = subhead.querySelector('[data-testid="state-pill"]')!;
    const machineChip = subhead.querySelector('[data-testid="session-machine-chip"]')!;
    const metaBtn = subhead.querySelector('[data-testid="session-meta"]') as HTMLButtonElement;
    const metaInner = metaBtn.firstElementChild as HTMLSpanElement;
    const usage = subhead.querySelector('[data-testid="session-usage"]')!;
    expect(pill.textContent).toContain('运行中');
    expect(machineChip.getAttribute('title')).toBe('prod-singapore-worker-01（在线）');
    expect(classTokens(machineChip).has('max-w-full')).toBe(true);
    expect(machineChip.querySelector('.sr-only')?.textContent).toBe('（在线）');

    // 超长无空格路径在按钮及内层 flex 子元素上都具备 min-w-0 / max-w-full / [overflow-wrap:anywhere]
    expect(metaBtn.textContent).toContain('…/superlongunbrokenprojectdirectorynamewithoutanyspaces0123456789');
    expect(metaBtn.textContent).toContain('opus[1m]');
    const metaTokens = classTokens(metaBtn);
    expect(metaTokens.has('truncate')).toBe(false);
    expect(metaTokens.has('-mx-1.5')).toBe(false);
    expect(metaTokens.has('min-w-0')).toBe(true);
    expect(metaTokens.has('max-w-full')).toBe(true);
    expect(metaTokens.has('whitespace-normal')).toBe(true);
    expect(metaTokens.has('[overflow-wrap:anywhere]')).toBe(true);
    expect(metaTokens.has('min-h-9')).toBe(true);
    expect(metaTokens.has('[@media(pointer:coarse)]:min-h-11')).toBe(true);
    const metaInnerTokens = classTokens(metaInner);
    expect(metaInnerTokens.has('min-w-0')).toBe(true);
    expect(metaInnerTokens.has('max-w-full')).toBe(true);
    expect(metaInnerTokens.has('[overflow-wrap:anywhere]')).toBe(true);
    expect(metaBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(metaBtn.getAttribute('aria-label')).toContain('打开会话设置');

    // 用量按钮采用严格限定 <900px 的 36×44 热区，不含无视口限制的 coarse-pointer 规则
    expect(usage.textContent).toContain('ctx 42%');
    expect(usage.textContent).toContain('5h62%');
    expect(usage.textContent).toContain('1w88%');
    const fiveHourBtn = usage.querySelector('button[data-testid="usage-window-value"]') as HTMLButtonElement;
    const fiveTokens = classTokens(fiveHourBtn);
    expect(fiveTokens.has('max-[899px]:min-h-9')).toBe(true);
    expect(fiveTokens.has('max-[899px]:min-w-11')).toBe(true);
    expect(fiveTokens.has('max-[899px]:items-center')).toBe(true);
    expect(fiveTokens.has('max-[899px]:justify-center')).toBe(true);
    expect([...fiveTokens].filter((t) => t.includes('pointer:coarse') || t.includes('pointer-coarse'))).toEqual([]);
    expect([...fiveTokens].filter((t) => /^min-h-/.test(t))).toEqual([]);
    expect(fiveHourBtn.getAttribute('aria-label')).toContain('点击切换百分比 / 剩余时间');
    expect(fiveHourBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => fiveHourBtn.click());
    expect(fiveHourBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fiveHourBtn.querySelector('[data-testid="window-countdown"]')).not.toBeNull();

    // 点击 session-meta 可打开会话设置面板
    act(() => metaBtn.click());
    expect(document.body.textContent).toContain('会话设置');
  });

  test('只读会话在移动端禁用设置按钮但超长元信息可换行可读，且读屏标注只读与离线', () => {
    installControllableMatchMedia(false);
    seedSession({
      online: false,
      info: {
        engines: [
          { id: 'readonly-eng', displayName: 'Viewer', available: true, capabilities: { interactive: false } },
        ],
      },
      meta: { engine: 'readonly-eng', model: 'very-long-unbroken-readonly-model-identifier-v2', effort: 'high' },
    });
    const el = renderChat();
    const metaBtn = el.querySelector('[data-testid="session-meta"]') as HTMLButtonElement;
    const machineChip = el.querySelector('[data-testid="session-machine-chip"]')!;
    expect(metaBtn.disabled).toBe(true);
    expect(classTokens(metaBtn).has('[overflow-wrap:anywhere]')).toBe(true);
    expect(classTokens(metaBtn).has('truncate')).toBe(false);
    expect(metaBtn.getAttribute('aria-haspopup')).toBeNull();
    expect(metaBtn.getAttribute('aria-label')).toContain('（只读）');
    expect(machineChip.querySelector('.sr-only')?.textContent).toBe('（离线）');
  });

  test('跨 900px 动态切换并在卸载后清理 matchMedia 监听', () => {
    const mq = installControllableMatchMedia(false);
    const el = renderChat();

    expect(mq.listenerCount()).toBeGreaterThan(0);
    expect(el.querySelector('[data-testid="session-mobile-subhead"]')).not.toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).not.toBeNull();

    // 切到桌面端（≥900px）
    act(() => mq.setDesktop(true));
    expect(el.querySelector('[data-testid="session-mobile-subhead"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-head-subhead"]')).toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).toBeNull();
    const head = el.querySelector('[data-testid="app-head"]')!;
    expect(head.querySelector('[data-testid="state-pill"]')?.textContent).toContain('运行中');
    expect(head.querySelector('[data-testid="session-machine-chip"]')?.textContent).toContain('prod-singapore-worker-01');
    expect(head.querySelector('[data-testid="session-meta"]')?.textContent).toContain('…/superlongunbrokenprojectdirectorynamewithoutanyspaces0123456789');
    expect(head.querySelector('[data-testid="session-usage"]')?.textContent).toContain('ctx 42%');

    // 切回移动端（<900px）
    act(() => mq.setDesktop(false));
    expect(el.querySelector('[data-testid="session-mobile-subhead"]')).not.toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).not.toBeNull();

    // 卸载后所有 900px 监听均已移除，后续 change 事件不报错也不残留订阅
    act(() => root?.unmount());
    root = null;
    expect(mq.listenerCount()).toBe(0);
    expect(() => mq.setDesktop(true)).not.toThrow();
  });

  test('ExtHeadEntry：与 900px 断点对齐、44×44 触控热区，并覆盖徽章成功与失败态读屏文案', async () => {
    installControllableMatchMedia(false);
    const extInfo: MachineInfo = {
      ...machineInfo,
      extensions: { api: 1, rev: 'r1', count: 1 },
    };
    const renderExtWithBadge = async (badgeResult: Record<string, unknown>): Promise<HTMLButtonElement> => {
      const listeners: ((machineId: string, event: unknown) => void)[] = [];
      const fakeClient = {
        extSend: () => {},
        extRequest: async (_m: string, body: Record<string, unknown>) => {
          if (body['type'] === 'ext.catalog.request') {
            return {
              rev: 'r1',
              items: [
                {
                  id: 'tasks',
                  name: 'Tasks',
                  version: '1',
                  apiVersion: 1,
                  contributes: { sessionPanel: { title: '任务' }, sessionBadge: true },
                  capabilities: ['invoke'],
                  enabled: true,
                  policy: { trust: 'full', capabilities: {} },
                  status: 'ok',
                },
              ],
            };
          }
          const res = {
            type: 'ext.read.response',
            reqId: 'r1',
            ext: 'tasks',
            op: 'badge',
            point: 'sessionBadge',
            targetSessionId: SESSION_ID,
            rev: 1,
            ...badgeResult,
          };
          for (const l of listeners) l(MACHINE_ID, { ts: 1, seq: 1, dir: 'a2c', ...res });
          return res;
        },
        on: (name: string, fn: (machineId: string, event: unknown) => void) => {
          if (name === 'event') listeners.push(fn);
          return () => {};
        },
        send: () => {},
      };
      store.setState({
        machines: {
          [MACHINE_ID]: {
            ...store.getState().machines[MACHINE_ID]!,
            info: extInfo,
          },
        },
      });
      runtimeState.setState({ client: fakeClient as never });

      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      act(() => {
        root!.render(
          <ExtHeadEntry
            machineId={MACHINE_ID}
            sessionId={SESSION_ID}
            meta={{ ...sessionMeta, links: [{ ext: 'tasks', ref: 't1', label: '一个非常长的任务关联标题', at: now }] }}
            onOpen={() => {}}
          />,
        );
      });
      await act(() => new Promise<void>((r) => setTimeout(r, 0)));
      await act(() => new Promise<void>((r) => setTimeout(r, 0)));
      return host.querySelector('[data-testid="ext-head-entry"]') as HTMLButtonElement;
    };

    // 1) 成功态：徽章文本进 aria-label，标签与徽章在 <900px（含 640–899px）保持隐藏
    const okBtn = await renderExtWithBadge({ ok: true, badge: { text: '进行中', tone: 'brand' } });
    expect(okBtn).not.toBeNull();
    const okBtnTokens = classTokens(okBtn);
    expect(okBtnTokens.has('max-[899px]:min-h-11')).toBe(true);
    expect(okBtnTokens.has('max-[899px]:min-w-11')).toBe(true);
    expect(okBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(okBtn.getAttribute('aria-label')).toBe('扩展：一个非常长的任务关联标题 · 进行中');
    const spans = Array.from(okBtn.querySelectorAll('span'));
    const labelSpan = spans.find((s) => s.textContent === '一个非常长的任务关联标题')!;
    const dotSpan = spans.find((s) => classTokens(s).has('bg-brand'))!;
    const badgeSpan = spans.find((s) => s.textContent === '进行中')!;
    expect(classTokens(labelSpan).has('min-[900px]:inline')).toBe(true);
    expect(classTokens(labelSpan).has('sm:inline')).toBe(false);
    expect(classTokens(dotSpan).has('min-[900px]:hidden')).toBe(true);
    expect(classTokens(dotSpan).has('sm:hidden')).toBe(false);
    expect(classTokens(badgeSpan).has('min-[900px]:inline-flex')).toBe(true);
    expect(classTokens(badgeSpan).has('sm:inline-flex')).toBe(false);

    act(() => root?.unmount());
    host?.remove();

    // 2) 失败态：显示隐藏于读屏的 `!` 视觉提示，并在 aria-label 播报失败原因
    const errBtn = await renderExtWithBadge({ ok: false, error: { code: 'timeout', message: '扩展超时' } });
    expect(errBtn).not.toBeNull();
    expect(errBtn.getAttribute('aria-label')).toBe('扩展：一个非常长的任务关联标题 · 状态加载失败：扩展超时');
    const bang = Array.from(errBtn.querySelectorAll('span')).find((s) => s.textContent === '!')!;
    expect(bang.getAttribute('aria-hidden')).toBe('true');
    expect(bang.getAttribute('title')).toBe('扩展超时');
  });
});
