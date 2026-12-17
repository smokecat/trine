/**
 * 用量组件的渲染：会话头部 ctx / 5h / 1w、机器的 5h / 1w + 重置时间；没数据不渲染。
 * PlanUsageStrip / 刷新按钮依赖运行时（store + client），不在这里挂。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { EngineUsageLines, MachineUsageRows, PlanUsageLine, PlanUsageStrip, SessionUsage, sessionModelWindows } = await import('./PlanUsage.tsx');
const { runtimeState, store } = await import('@/app/runtime.ts');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(node: React.ReactNode): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

/** 按空白拆分 class tokens，避免 `.toContain()` 子串碰撞（如 `min-h-11` 误匹配带前缀的变体） */
function classTokens(el: Element): Set<string> {
  return new Set((el.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean));
}

function assertNarrowUsageButtonClasses(el: Element): void {
  const tokens = classTokens(el);
  expect(tokens.has('max-[899px]:min-h-9')).toBe(true);
  expect(tokens.has('max-[899px]:min-w-11')).toBe(true);
  expect(tokens.has('max-[899px]:items-center')).toBe(true);
  expect(tokens.has('max-[899px]:justify-center')).toBe(true);
  expect(tokens.has('max-[899px]:px-1.5')).toBe(true);
  // 不得存在无视口限制的 coarse-pointer 或无断点前缀的 min-h-*（避免撑高 ≥900px 触控桌面页头与侧栏）
  expect([...tokens].filter((t) => t.includes('pointer:coarse') || t.includes('pointer-coarse'))).toEqual([]);
  expect([...tokens].filter((t) => /^min-h-/.test(t))).toEqual([]);
}

function assertNarrowUsageGroupClasses(el: Element): void {
  const tokens = classTokens(el);
  expect(tokens.has('items-baseline')).toBe(true);
  expect(tokens.has('max-[899px]:items-center')).toBe(true);
  expect(tokens.has('max-[899px]:gap-x-1.5')).toBe(true);
  expect(tokens.has('max-[899px]:gap-y-1')).toBe(true);
}

function assertNoNarrowUsageGroupClasses(el: Element): void {
  const tokens = classTokens(el);
  expect(tokens.has('items-baseline')).toBe(true);
  expect(tokens.has('max-[899px]:items-center')).toBe(false);
  expect(tokens.has('max-[899px]:gap-x-1.5')).toBe(false);
  expect(tokens.has('max-[899px]:gap-y-1')).toBe(false);
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const now = new Date(2026, 9, 20, 13, 0).getTime();
const rateLimits = {
  fiveHour: { percent: 62, resetsAt: new Date(2026, 9, 20, 14, 39).getTime() },
  sevenDay: { percent: 96, resetsAt: new Date(2026, 9, 26, 3, 59).getTime() },
  updatedAt: now,
};

describe('SessionUsage', () => {
  test('ctx / 5h / 1w 百分比，不带重置时间；窄屏可换行且桌面保持不收缩，静态 ctx 不加按钮热区', () => {
    const el = render(
      <SessionUsage context={{ usedTokens: 50_000, maxTokens: 200_000, percent: 25, at: now }} rateLimits={rateLimits} now={now} />,
    );
    expect(el.textContent).toBe('ctx 25%5h62%1w96%');
    const ctxSpan = el.querySelector('[data-testid="session-context"]')!;
    expect(ctxSpan.tagName).toBe('SPAN');
    expect(ctxSpan.getAttribute('title')).toBe('上下文 50k / 200k tokens · 取于 刚刚');
    expect(classTokens(ctxSpan).has('max-[899px]:min-h-9')).toBe(false);
    expect(classTokens(ctxSpan).has('max-[899px]:min-w-11')).toBe(false);
    expect(el.querySelector('.text-red')?.textContent).toBe('96%');
    const usageEl = el.querySelector('[data-testid="session-usage"]')!;
    const usageTokens = classTokens(usageEl);
    expect(usageTokens.has('flex-wrap')).toBe(true);
    expect(usageTokens.has('min-[900px]:shrink-0')).toBe(true);
    assertNarrowUsageGroupClasses(usageEl);
  });

  test('只有限额没有 context 也显示；都没有不渲染', () => {
    expect(render(<SessionUsage context={undefined} rateLimits={rateLimits} now={now} />).textContent).toBe('5h62%1w96%');
    act(() => root?.unmount());
    expect(render(<SessionUsage context={undefined} rateLimits={undefined} now={now} />).innerHTML).toBe('');
  });
});

describe('PlanUsageLine', () => {
  test('带重置时间；重置时间已过显示「已重置」', () => {
    const el = render(<PlanUsageLine rateLimits={rateLimits} now={now} />);
    expect(el.textContent).toBe('5h62%14:39 重置1w96%周一 03:59 重置');
    act(() => root?.unmount());
    const later = render(<PlanUsageLine rateLimits={rateLimits} now={new Date(2026, 9, 20, 15, 0).getTime()} />);
    expect(later.textContent).toContain('5h—已重置');
  });

  test('没有数据不渲染', () => {
    expect(render(<PlanUsageLine rateLimits={undefined} now={now} />).innerHTML).toBe('');
  });
});

describe('SessionUsage · 手动刷新 ctx', () => {
  test('给了 onRefreshContext：ctx 是按钮，没有值显示「—」；点击转圈，完成后恢复', async () => {
    let release!: () => void;
    let calls = 0;
    const el = render(
      <SessionUsage
        context={undefined}
        rateLimits={undefined}
        now={now}
        onRefreshContext={() => {
          calls += 1;
          return new Promise<void>((r) => (release = r));
        }}
      />,
    );
    const button = el.querySelector('button[data-testid="session-context"]') as HTMLButtonElement;
    expect(button.textContent).toBe('ctx —');
    expect(button.title).toContain('点击刷新');
    expect(button.getAttribute('aria-label')).toBe(button.title);
    assertNarrowUsageButtonClasses(button);
    act(() => button.click());
    expect(calls).toBe(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.textContent).toBe('ctx …');
    await act(async () => release());
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-busy')).toBeNull();
  });

  test('不能刷新时 ctx 不是按钮', () => {
    const el = render(
      <SessionUsage context={{ usedTokens: 1, maxTokens: 10, percent: 10, at: now }} rateLimits={undefined} now={now} />,
    );
    expect(el.querySelector('button')).toBeNull();
    expect(el.querySelector('[data-testid="session-context"]')?.getAttribute('title')).toContain('取于 刚刚');
  });
});

describe('限额窗口：悬停提示与点击切换', () => {
  test('会话头部：5h / 1w 有详细提示，点击在百分比和倒计时之间切换', () => {
    const el = render(<SessionUsage context={undefined} rateLimits={rateLimits} now={now} />);
    const [five] = Array.from(el.querySelectorAll('button[data-testid="usage-window-value"]')) as HTMLButtonElement[];
    expect(five!.title).toBe('5h 已用 62% · 14:39 重置（还有 1 小时 39 分） · 数据更新于 刚刚 · 点击切换百分比 / 剩余时间');
    expect(five!.getAttribute('aria-label')).toBe(five!.title);
    expect(five!.getAttribute('aria-pressed')).toBe('false');
    assertNarrowUsageButtonClasses(five!);
    expect(five!.textContent).toBe('5h62%');
    act(() => five!.click());
    expect(five!.getAttribute('aria-pressed')).toBe('true');
    expect(five!.textContent).toBe('5h1h39m');
    act(() => five!.click());
    expect(five!.getAttribute('aria-pressed')).toBe('false');
    expect(five!.textContent).toBe('5h62%');
  });

  test('全局：可切换；interactive=false（机器卡）不是按钮但仍有提示', () => {
    const el = render(<PlanUsageLine rateLimits={rateLimits} now={now} />);
    const buttons = el.querySelectorAll('button[data-testid="usage-window-value"]');
    expect(buttons).toHaveLength(2);
    act(() => (buttons[1] as HTMLButtonElement).click());
    expect(buttons[1]!.textContent).toBe('1w5d14h周一 03:59 重置');
    act(() => root?.unmount());
    const card = render(<PlanUsageLine rateLimits={rateLimits} now={now} interactive={false} />);
    expect(card.querySelector('button')).toBeNull();
    const cardWindow = card.querySelector('[data-testid="usage-window-value"]')!;
    expect(cardWindow.getAttribute('title')).toContain('5h 已用 62%');
    expect(classTokens(cardWindow).has('max-[899px]:min-h-9')).toBe(false);
    expect(classTokens(cardWindow).has('max-[899px]:min-w-11')).toBe(false);
  });

  test('没有重置时间的窗口点了也只显示百分比', () => {
    const el = render(<SessionUsage context={undefined} rateLimits={{ sevenDay: { percent: 16 }, updatedAt: now }} now={now} />);
    const button = el.querySelector('button[data-testid="usage-window-value"]') as HTMLButtonElement;
    act(() => button.click());
    expect(button.textContent).toBe('1w16%');
  });
});

describe('按模型的周限额（Fable）', () => {
  const withFable = { ...rateLimits, models: [{ name: 'Fable', percent: 40, resetsAt: new Date(2026, 9, 26, 3, 59).getTime() }] };

  test('PlanUsageLine 在 1w 后面显示，悬停写明是周限额', () => {
    const el = render(<PlanUsageLine rateLimits={withFable} now={now} />);
    expect(el.textContent).toBe('5h62%14:39 重置1w96%周一 03:59 重置Fable40%周一 03:59 重置');
    const values = el.querySelectorAll('[data-testid="usage-window-value"]');
    expect(values[2]!.getAttribute('title')).toContain('Fable 周限额 已用 40%');
  });

  test('只有按模型的窗口也渲染', () => {
    expect(render(<PlanUsageLine rateLimits={{ models: [{ name: 'Fable', percent: 3 }], updatedAt: now }} now={now} />).textContent).toBe('Fable3%');
  });

  test('会话头部只在会话用这个模型时显示', () => {
    expect(render(<SessionUsage context={undefined} rateLimits={withFable} model="claude-fable-5" now={now} />).textContent).toBe('5h62%1w96%Fable40%');
    act(() => root?.unmount());
    expect(render(<SessionUsage context={undefined} rateLimits={withFable} model="claude-opus-5-5" now={now} />).textContent).toBe('5h62%1w96%');
    expect(sessionModelWindows(withFable.models, undefined)).toEqual([]);
    expect(sessionModelWindows(withFable.models, 'fable')).toHaveLength(1);
  });
});

describe('MachineUsageRows', () => {
  const codex = {
    id: 'codex',
    displayName: 'Codex',
    available: true,
    capabilities: {},
    rateLimits: { windows: [{ id: 'w', durationMins: 10080, percent: 5 }], updatedAt: now },
  };
  const claude = { id: 'claude', displayName: 'Claude Code', available: true, capabilities: {} };

  test('每个引擎一行，行首图标 + 名字（含 Gemini 四色图标）', () => {
    const gemini = {
      id: 'gemini',
      displayName: 'Gemini',
      available: true,
      capabilities: {},
      rateLimits: {
        windows: [
          { id: 'gemini-5h', durationMins: 300, percent: 3 },
          { id: 'gemini-weekly', durationMins: 10_080, percent: 2 },
        ],
        updatedAt: now,
      },
    };
    const el = render(<MachineUsageRows info={{ agentVersion: '0.32.0', rateLimits, engines: [claude, codex, gemini] }} now={now} />);
    const rows = Array.from(el.querySelectorAll('[data-testid="usage-row"]')) as HTMLElement[];
    expect(rows.map((r) => r.dataset['engine'])).toEqual(['claude', 'codex', 'gemini']);
    expect(rows[0]!.querySelector('[data-testid="usage-engine-label"]')!.textContent).toBe('Claude');
    expect(rows[0]!.querySelector('[data-engine-icon="claude"]')).not.toBeNull();
    expect(rows[1]!.querySelector('[data-testid="usage-engine-label"]')!.textContent).toBe('Codex');
    expect(rows[1]!.querySelector('[data-engine-icon="codex"]')).not.toBeNull();
    expect(rows[1]!.querySelector('[data-testid="engine-usage"]')!.textContent).toBe('1w5%');
    expect(rows[2]!.querySelector('[data-testid="usage-engine-label"]')!.textContent).toBe('Gemini');
    const geminiSvg = rows[2]!.querySelector('[data-engine-icon="gemini"]');
    expect(geminiSvg).not.toBeNull();
    expect(geminiSvg!.querySelectorAll('linearGradient')).toHaveLength(3);
    expect(rows[2]!.querySelector('[data-testid="engine-usage"]')!.textContent).toBe('5h3%1w2%');
  });

  test('Claude 还没有数据但支持刷新：给提示行；都没有不渲染', () => {
    const el = render(<MachineUsageRows info={{ agentVersion: '0.25.0', engines: [claude] }} now={now} />);
    expect(el.textContent).toBe('Claude暂无数据，会话活动后更新');
    const hint = el.querySelector('span.text-text-3')!;
    expect(classTokens(hint).has('max-[899px]:min-h-9')).toBe(true);
    expect(classTokens(hint).has('max-[899px]:items-center')).toBe(true);
    act(() => root?.unmount());
    expect(render(<MachineUsageRows info={{ agentVersion: '0.11.0', engines: [claude] }} now={now} />).innerHTML).toBe('');
  });

  test('窄屏对齐与行距覆盖实际元素：PlanUsageLine / EngineUsageLines / MachineUsageRows / PlanUsageStrip', () => {
    // 1) PlanUsageLine：interactive=true 对齐 36×44 窄屏按钮；interactive=false（机器卡）保持纯基线
    const interactiveLine = render(<PlanUsageLine rateLimits={rateLimits} now={now} interactive />);
    assertNarrowUsageGroupClasses(interactiveLine.querySelector('[data-testid="plan-usage"]')!);
    for (const btn of interactiveLine.querySelectorAll('button[data-testid="usage-window-value"]')) {
      assertNarrowUsageButtonClasses(btn);
    }
    act(() => root?.unmount());
    host?.remove();

    const staticLine = render(<PlanUsageLine rateLimits={rateLimits} now={now} interactive={false} />);
    assertNoNarrowUsageGroupClasses(staticLine.querySelector('[data-testid="plan-usage"]')!);
    act(() => root?.unmount());
    host?.remove();

    // 2) EngineUsageLines：外层与单引擎内层容器在 interactive=true 时同步对齐，interactive=false 保持不变
    const engineInteractive = render(<EngineUsageLines info={{ engines: [codex] }} now={now} interactive />);
    assertNarrowUsageGroupClasses(engineInteractive.querySelector('[data-testid="engine-usage"]')!);
    assertNarrowUsageGroupClasses(engineInteractive.querySelector('[data-engine="codex"]')!);
    assertNarrowUsageButtonClasses(engineInteractive.querySelector('button[data-testid="usage-window-value"]')!);
    act(() => root?.unmount());
    host?.remove();

    const engineStatic = render(<EngineUsageLines info={{ engines: [codex] }} now={now} interactive={false} />);
    assertNoNarrowUsageGroupClasses(engineStatic.querySelector('[data-testid="engine-usage"]')!);
    assertNoNarrowUsageGroupClasses(engineStatic.querySelector('[data-engine="codex"]')!);
    act(() => root?.unmount());
    host?.remove();

    // 3) MachineUsageRows：网格容器、左侧全名标签与右侧按钮容器在 <900px 对齐，≥900px 维持原 items-baseline
    const rowsEl = render(<MachineUsageRows info={{ agentVersion: '0.32.0', rateLimits, engines: [claude, codex] }} now={now} />);
    const gridTokens = classTokens(rowsEl.querySelector('[data-testid="machine-usage-rows"]')!);
    expect(gridTokens.has('items-baseline')).toBe(true);
    expect(gridTokens.has('max-[899px]:items-start')).toBe(true);
    for (const label of rowsEl.querySelectorAll('[data-testid="usage-engine-label"]')) {
      const lt = classTokens(label);
      expect(lt.has('self-start')).toBe(true);
      expect(lt.has('max-[899px]:min-h-9')).toBe(true);
      expect(lt.has('max-[899px]:items-center')).toBe(true);
    }
    assertNarrowUsageGroupClasses(rowsEl.querySelector('[data-testid="plan-usage"]')!);
    assertNarrowUsageGroupClasses(rowsEl.querySelector('[data-testid="engine-usage"]')!);
    for (const btn of rowsEl.querySelectorAll('button[data-testid="usage-window-value"]')) {
      assertNarrowUsageButtonClasses(btn);
    }
    act(() => root?.unmount());
    host?.remove();

    // 4) PlanUsageStrip：行内多引擎换行容器带 max-[899px]:gap-y-1，不影响 ≥900px 侧栏
    const savedState = store.getState();
    const savedRuntime = runtimeState.getState();
    try {
      store.setState({
        machines: {
          m1: {
            machineId: 'm1',
            name: 'alpha-box',
            online: true,
            lastSeenAt: now,
            lastError: null,
            parkedCount: 0,
            stats: null,
            statsHistory: [],
            cwd: null,
            info: {
              name: 'alpha-box',
              agentVersion: '0.36.0',
              claudeVersion: '2.1.0',
              platform: 'linux',
              osVersion: '6.12',
              activeSessionCount: 1,
              rateLimits,
              engines: [claude, codex],
            },
          },
          m2: {
            machineId: 'm2',
            name: 'beta-box',
            online: true,
            lastSeenAt: now,
            lastError: null,
            parkedCount: 0,
            stats: null,
            statsHistory: [],
            cwd: null,
            info: {
              name: 'beta-box',
              agentVersion: '0.36.0',
              claudeVersion: '2.1.0',
              platform: 'linux',
              osVersion: '6.12',
              activeSessionCount: 1,
              rateLimits: { fiveHour: { percent: 18 }, updatedAt: now },
              engines: [claude],
            },
          },
        },
      });
      runtimeState.setState({ client: null });
      const strip = render(<PlanUsageStrip filter={null} now={now} />);
      const stripRoot = strip.querySelector('[data-testid="plan-usage-strip"]')!;
      const stripTokens = classTokens(stripRoot);
      expect(stripTokens.has('gap-0.5')).toBe(true);
      expect(stripTokens.has('max-[899px]:gap-1')).toBe(true);
      const rows = strip.querySelectorAll('[data-machine-id]');
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain('alpha-box');
      expect(rows[1]!.textContent).toContain('beta-box');
      const rowWrap = strip.querySelector('[data-machine-id="m1"] > div')!;
      expect(classTokens(rowWrap).has('max-[899px]:gap-y-1')).toBe(true);
      assertNarrowUsageGroupClasses(strip.querySelector('[data-machine-id="m1"] [data-testid="plan-usage"]')!);
      assertNarrowUsageGroupClasses(strip.querySelector('[data-machine-id="m1"] [data-testid="engine-usage"]')!);
      expect(strip.querySelectorAll('button[data-testid="usage-window-value"]').length).toBe(4);
    } finally {
      act(() => root?.unmount());
      host?.remove();
      root = null;
      host = null;
      store.setState(savedState, true);
      runtimeState.setState(savedRuntime, true);
    }
  });
});
