/**
 * SettingsView 标题层级回归测试：
 * AppHead 改为渲染页面级 `<h1>` 后，设置页不得再出现第二个 `<h1>`（原正文「偏好设置」
 * 降为 `<h2>`），保持单 `h1` 且层级连续（无跳级）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter } = await import('react-router');
const { SettingsView } = await import('./SettingsView.tsx');
const { runtimeState, store } = await import('@/app/runtime.ts');

let savedState: ReturnType<typeof store.getState>;
let savedRuntime: ReturnType<typeof runtimeState.getState>;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  savedState = store.getState();
  savedRuntime = runtimeState.getState();
  store.setState({ machines: {}, sessions: {}, capabilities: {} });
  runtimeState.setState({ phase: 'ready', error: null, client: null, persistent: true });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  store.setState(savedState, true);
  runtimeState.setState(savedRuntime, true);
});

describe('SettingsView · 标题层级', () => {
  test('整页只有 AppHead 一个 h1，正文「偏好设置」与各分区均为 h2 且无跳级', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={['/settings']}>
          <SettingsView />
        </MemoryRouter>,
      );
    });

    const h1s = Array.from(host.querySelectorAll('h1'));
    expect(h1s).toHaveLength(1);
    expect(h1s[0]!.getAttribute('data-testid')).toBe('app-head-title');
    expect(h1s[0]!.textContent).toBe('设置');

    const h2Texts = Array.from(host.querySelectorAll('h2'), (el) => el.textContent?.trim());
    expect(h2Texts).toContain('偏好设置');
    expect(h2Texts).toContain('新会话默认值');
    expect(h2Texts).toContain('外观与输入');
    expect(h2Texts).toContain('附件与扩展');
    expect(h2Texts).toContain('设备与连接');

    // 检查所有可见标题层级连续，不出现从 h1 直接跳 h3 等情况
    const levels = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'), (el) => Number(el.tagName[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i]! - levels[i - 1]!).toBeLessThanOrEqual(1);
    }
  });

  test('已配对多引擎机器时：依然仅有一个 h1，引擎默认 h3 与机器列表 h2 层级连续无跳级', () => {
    store.setState({
      paired: true,
      machines: {
        m1: {
          machineId: 'm1',
          name: 'demo-box',
          online: true,
          lastSeenAt: 1,
          lastError: null,
          parkedCount: 0,
          stats: null,
          statsHistory: [],
          cwd: null,
          info: {
            name: 'demo-box',
            agentVersion: '0.36.0',
            claudeVersion: '2.1.0',
            platform: 'linux',
            osVersion: '6.12',
            activeSessionCount: 1,
            engines: [
              { id: 'claude', displayName: 'Claude Code', available: true, capabilities: { interactive: true } },
              {
                id: 'codex',
                displayName: 'Codex',
                available: true,
                capabilities: { interactive: true },
                models: [{ id: 'gpt-5', label: 'GPT-5' }],
                modes: [{ id: 'auto', label: 'Auto' }],
              },
            ],
          },
        },
      },
      sessions: {},
      capabilities: {},
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={['/settings']}>
          <SettingsView />
        </MemoryRouter>,
      );
    });

    const h1s = Array.from(host.querySelectorAll('h1'));
    expect(h1s).toHaveLength(1);
    expect(h1s[0]!.textContent).toBe('设置');

    const h3Texts = Array.from(host.querySelectorAll('h3'), (el) => el.textContent?.trim());
    expect(h3Texts).toContain('默认引擎');
    expect(h3Texts.some((t) => t?.includes('Codex'))).toBe(true);
    expect(host.textContent).toContain('demo-box');

    const levels = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'), (el) => Number(el.tagName[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i]! - levels[i - 1]!).toBeLessThanOrEqual(1);
    }
  });
});
