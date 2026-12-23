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
      [KEY]: { ...emptyTimeline(), state: meta.state },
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
  test('手机标题保留状态和权限，详情展示完整目录与可交互用量，转到设置只打开一张面板', async () => {
    installControllableMatchMedia(false);
    const el = renderChat();
    const head = el.querySelector('[data-testid="app-head"]')!;
    expect(head.querySelector('a[aria-label="返回"]')).not.toBeNull();
    expect(head.querySelector('[data-testid="session-head-menu"]')).not.toBeNull();
    expect(head.querySelector('[data-testid="app-head-subhead"]')).toBeNull();
    expect(head.querySelector('[data-testid="session-usage"]')).toBeNull();
    expect(head.textContent).not.toContain('prod-singapore-worker-01');
    expect(head.textContent).not.toContain('opus[1m]');
    const trigger = head.querySelector<HTMLButtonElement>('h1 [data-testid="session-details-trigger"]')!;
    expect(trigger.textContent).toContain(sessionMeta.title);
    expect(trigger.textContent).toContain('查看会话详情');
    expect(trigger.textContent).toContain('运行中');
    expect(trigger.textContent).toContain('default');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(classTokens(trigger).has('min-h-11')).toBe(true);
    expect(document.querySelector('[data-testid="session-details"]')).toBeNull();

    act(() => trigger.click());
    const details = document.querySelector('[data-testid="session-details"]')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(details.id);
    expect(details.getAttribute('role')).toBe('dialog');
    expect(details.getAttribute('data-side')).toBe('bottom');
    expect(details.textContent).toContain(sessionMeta.title);
    expect(details.textContent).toContain('prod-singapore-worker-01');
    expect(details.textContent).toContain('在线');
    expect(details.textContent).toContain(LONG_SPACELESS_DIR);
    expect(details.textContent).toContain('opus[1m]');
    const usage = details.querySelector('[data-testid="session-usage"]')!;
    expect(usage.textContent).toContain('ctx 42%');
    expect(usage.textContent).toContain('5h62%');
    expect(usage.textContent).toContain('1w88%');
    const fiveHourBtn = usage.querySelector<HTMLButtonElement>('button[data-testid="usage-window-value"]')!;
    expect(fiveHourBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => fiveHourBtn.click());
    expect(fiveHourBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fiveHourBtn.querySelector('[data-testid="window-countdown"]')).not.toBeNull();

    act(() => details.querySelector<HTMLButtonElement>('[data-testid="session-meta"]')!.click());
    await act(() => new Promise<void>((r) => setTimeout(r, 0)));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-testid="session-details"]')).toBeNull();
    expect(document.querySelector('[data-testid="session-settings"]')).not.toBeNull();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  test('离线只读会话可查看长标题、目录和模型，关闭后焦点回到标题', async () => {
    installControllableMatchMedia(false);
    const title = 'long-title-'.repeat(32);
    const model = 'very-long-unbroken-readonly-model-identifier-v2';
    seedSession({
      online: false,
      info: {
        engines: [
          { id: 'readonly-eng', displayName: 'Viewer', available: true, capabilities: { interactive: false } },
        ],
      },
      meta: { title, engine: 'readonly-eng', model, effort: 'high' },
    });
    const el = renderChat();
    const trigger = el.querySelector<HTMLButtonElement>('[data-testid="session-details-trigger"]')!;
    expect(trigger.textContent).toContain('离线');
    expect(trigger.textContent).toContain('仅查看');
    expect(trigger.querySelector('.truncate')?.textContent).toBe(title);
    act(() => trigger.click());
    const details = document.querySelector('[data-testid="session-details"]')!;
    expect(details.textContent).toContain('Viewer（仅查看）');
    expect(details.textContent).toContain('离线');
    expect(details.textContent).toContain(title);
    expect(details.textContent).toContain(model);
    expect(details.textContent).toContain('high');
    expect(details.textContent).toContain(LONG_SPACELESS_DIR);
    expect(details.querySelector('[data-testid="session-meta"]')).toBeNull();
    const scroll = details.querySelector('.overflow-y-auto')!;
    expect(classTokens(scroll).has('[overflow-wrap:anywhere]')).toBe(true);
    act(() => details.querySelector<HTMLButtonElement>('button[aria-label="关闭会话详情"]')!.click());
    await act(() => new Promise<void>((r) => setTimeout(r, 0)));
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[data-testid="session-details"]')).toBeNull();
  });

  test('多引擎会话优先展示待审批状态和引擎权限，不把兼容字段当作实际权限', () => {
    installControllableMatchMedia(false);
    seedSession({
      info: {
        engines: [
          { id: 'claude', displayName: 'Claude Code', available: true, capabilities: { interactive: true } },
          {
            id: 'codex', displayName: 'Codex', available: true, capabilities: { interactive: true },
            modes: [{ id: 'full', label: '完全访问', dangerous: true }],
            rateLimits: { windows: [{ id: 'w1', durationMins: 300, percent: 30 }], updatedAt: now },
          },
        ],
      },
      meta: { engine: 'codex', model: 'default', engineMode: 'full', state: 'waiting_permission', waitingFor: 'plan' },
    });
    const el = renderChat();
    const trigger = el.querySelector<HTMLButtonElement>('[data-testid="session-details-trigger"]')!;
    expect(trigger.textContent).toContain('完全访问');
    expect(trigger.textContent).toContain('等待批准计划');
    act(() => trigger.click());
    const details = document.querySelector('[data-testid="session-details"]')!;
    expect(details.querySelector('[data-engine-icon="codex"]')).not.toBeNull();
    expect(details.textContent).toContain('Codex');
    expect(details.textContent).toContain('默认模型');
    expect(details.textContent).toContain('完全访问');
    expect(details.textContent).toContain('5h30%');
    expect(details.textContent).not.toContain('5h62%');
    act(() => store.setState({ sessions: { [MACHINE_ID]: { [SESSION_ID]: { ...sessionMeta, engine: 'codex' } } } }));
    expect(trigger.textContent).toContain('权限未知');
    expect(details.textContent).not.toContain('default');
    expect(details.textContent).not.toContain('完全访问');
  });

  test('跨 900px 动态切换并在卸载后清理 matchMedia 监听', () => {
    const mq = installControllableMatchMedia(false);
    const el = renderChat();

    expect(mq.listenerCount()).toBeGreaterThan(0);
    const trigger = el.querySelector<HTMLButtonElement>('[data-testid="session-details-trigger"]')!;
    act(() => trigger.click());
    expect(document.querySelector('[data-testid="session-details"]')).not.toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).not.toBeNull();

    // 切到桌面端（≥900px）
    act(() => mq.setDesktop(true));
    expect(el.querySelector('[data-testid="session-details-trigger"]')).toBeNull();
    expect(document.querySelector('[data-testid="session-details"]')).toBeNull();
    expect(el.querySelector('[data-testid="app-head-subhead"]')).toBeNull();
    expect(el.querySelector('a[aria-label="返回"]')).toBeNull();
    const head = el.querySelector('[data-testid="app-head"]')!;
    expect(head.querySelector('[data-testid="state-pill"]')?.textContent).toContain('运行中');
    expect(head.querySelector('[data-testid="session-machine-chip"]')?.textContent).toContain('prod-singapore-worker-01');
    expect(head.querySelector('[data-testid="session-meta"]')?.textContent).toContain('…/superlongunbrokenprojectdirectorynamewithoutanyspaces0123456789');
    expect(head.querySelector('[data-testid="session-usage"]')?.textContent).toContain('ctx 42%');

    // 切回移动端（<900px）
    act(() => mq.setDesktop(false));
    expect(el.querySelector('[data-testid="session-details-trigger"]')?.getAttribute('aria-expanded')).toBe('false');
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
