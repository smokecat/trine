/**
 * MachineDetailView 页头在线状态点读屏文案回归测试：
 * 页头右侧的 StatusDot 本身 aria-hidden，包装层必须向读屏暴露在线/离线/状态未知语义并附 title。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter, Route, Routes } = await import('react-router');
const { MachineDetailView } = await import('./MachineDetailView.tsx');
const { runtimeState, store } = await import('@/app/runtime.ts');

let savedState: ReturnType<typeof store.getState>;
let savedRuntime: ReturnType<typeof runtimeState.getState>;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function renderDetail(online: boolean | null): HTMLDivElement {
  store.setState({
    paired: true,
    machines: {
      m1: {
        machineId: 'm1',
        name: 'demo-box',
        online,
        lastSeenAt: 1,
        lastError: null,
        parkedCount: 0,
        info: null,
        stats: null,
        statsHistory: [],
        cwd: null,
      },
    },
    sessions: {},
  });
  runtimeState.setState({ phase: 'ready', error: null, client: null, persistent: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={['/machines/m1']}>
        <Routes>
          <Route path="/machines/:machineId" element={<MachineDetailView />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return host;
}

beforeEach(() => {
  savedState = store.getState();
  savedRuntime = runtimeState.getState();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  store.setState(savedState, true);
  runtimeState.setState(savedRuntime, true);
});

describe('MachineDetailView · 页头状态点读屏文案', () => {
  test.each([
    [true, '在线'],
    [false, '离线'],
    [null, '状态未知'],
  ] as const)('online=%s 时暴露读屏文案「%s」与 title，且视觉点本身保持 aria-hidden', (online, expected) => {
    const el = renderDetail(online);
    const indicator = el.querySelector('[data-testid="detail-online-indicator"]')!;
    expect(indicator).not.toBeNull();
    expect(indicator.getAttribute('title')).toBe(expected);
    expect(indicator.querySelector('.sr-only')?.textContent).toBe(expected);
    expect(indicator.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });
});
