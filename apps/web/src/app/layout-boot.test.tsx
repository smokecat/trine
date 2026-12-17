/**
 * 桌面首次加载不闪移动端外壳的回归测试：
 * 启动期 client（libsodium + IndexedDB）仍在异步加载（client === null）时，
 * 只要同步 Kv 已有配对信息，桌面端就应直接渲染侧栏外壳，而不是落入 `.mobile-shell`。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
import { MemoryKv } from '@/lib/adapters.ts';
import { defaultPrefs, KV_PEER, savePrefs, type Prefs } from '@/lib/storage.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter, Route, Routes } = await import('react-router');
const { Layout } = await import('./Layout.tsx');
const { SessionListView } = await import('@/views/SessionListView.tsx');
const { hydrateStoreFromKv } = await import('@/store/index.ts');
const { runtimeState, store } = await import('./runtime.ts');

let savedState: ReturnType<typeof store.getState>;
let savedRuntime: ReturnType<typeof runtimeState.getState>;
let savedMatchMedia: typeof globalThis.matchMedia | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function installMatchMedia(desktop: boolean): void {
  const fn = ((query: string) => ({
    matches: query === '(min-width: 900px)' ? desktop : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof globalThis.matchMedia;
  globalThis.matchMedia = fn;
  window.matchMedia = fn;
}

function pairedKv(prefs?: Partial<Prefs>): MemoryKv {
  const kv = new MemoryKv();
  kv.set(
    KV_PEER,
    JSON.stringify({
      v: 1,
      serverUrl: 'https://relay.example',
      machines: { mbp: { agentBoxPubKey: 'pk', pairedAt: 1, outSeq: {}, inCursors: {}, sessions: {} } },
    }),
  );
  if (prefs !== undefined) {
    savePrefs(kv, { ...defaultPrefs(), ...prefs });
  }
  return kv;
}

function renderLayout(initialPath: string): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<Layout />}>
            <Route index element={<SessionListView />} />
            <Route path="s/:machineId/:sessionId" element={<div data-testid="chat-stub">chat</div>} />
            <Route path="pair" element={<div data-testid="pair-stub">pair</div>} />
          </Route>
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
  store.setState({
    paired: false,
    serverUrl: null,
    machines: {},
    sessions: {},
    capabilities: {},
    leader: { state: 'idle', instanceId: '', mode: 'locks' },
  });
  runtimeState.setState({ phase: 'ready', error: null, client: null, persistent: true });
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

describe('Layout · 桌面首次加载布局稳定性', () => {
  test('桌面已配对且 client 尚未就绪：直接渲染桌面侧栏，不闪出 mobile-shell（/ 与 /s/...）', () => {
    installMatchMedia(true);
    hydrateStoreFromKv(store, pairedKv({ sidebarCollapsed: true }));

    const home = renderLayout('/');
    expect(home.querySelector('[data-testid="sidebar"]')).not.toBeNull();
    expect(home.querySelector('[data-testid="sidebar"]')?.hasAttribute('data-collapsed')).toBe(true);
    expect(home.querySelector('.mobile-shell')).toBeNull();
    expect(home.textContent).not.toContain('还没有配对任何机器');

    act(() => root?.unmount());
    host?.remove();

    const chat = renderLayout('/s/mbp/s1');
    expect(chat.querySelector('[data-testid="sidebar"]')).not.toBeNull();
    expect(chat.querySelector('[data-testid="chat-stub"]')).not.toBeNull();
    expect(chat.querySelector('.mobile-shell')).toBeNull();
  });

  test('桌面未配对或 /pair 路由：保留独占居中外壳，不强行渲染空侧栏', () => {
    installMatchMedia(true);
    hydrateStoreFromKv(store, new MemoryKv());

    const unpaired = renderLayout('/');
    expect(unpaired.querySelector('[data-testid="sidebar"]')).toBeNull();
    expect(unpaired.querySelector('.mobile-shell')).not.toBeNull();

    act(() => root?.unmount());
    host?.remove();

    hydrateStoreFromKv(store, pairedKv());
    const pair = renderLayout('/pair');
    expect(pair.querySelector('[data-testid="sidebar"]')).toBeNull();
    expect(pair.querySelector('[data-testid="pair-stub"]')).not.toBeNull();
    expect(pair.querySelector('.mobile-shell')).not.toBeNull();
  });

  test('移动端已配对且 client 尚未就绪：保留 mobile-shell 与列表外壳，不闪出未配对引导', () => {
    installMatchMedia(false);
    hydrateStoreFromKv(store, pairedKv());

    const mobile = renderLayout('/');
    expect(mobile.querySelector('[data-testid="sidebar"]')).toBeNull();
    expect(mobile.querySelector('.mobile-shell')).not.toBeNull();
    expect(mobile.querySelector('[data-testid="app-head"]')?.textContent).toContain('会话');
    expect(mobile.textContent).not.toContain('还没有配对任何机器');
  });
});
