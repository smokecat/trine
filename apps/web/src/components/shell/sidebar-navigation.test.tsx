import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter, useLocation } = await import('react-router');
const { Sidebar } = await import('./Sidebar.tsx');
const { store, runtimeState } = await import('@/app/runtime.ts');
let savedState: ReturnType<typeof store.getState>;
let savedRuntime: ReturnType<typeof runtimeState.getState>;
beforeEach(() => {
  savedState = store.getState();
  savedRuntime = runtimeState.getState();
  store.setState({ machines: {}, sessions: {}, capabilities: {} });
  runtimeState.setState({ client: null });
});
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  store.setState(savedState, true);
  runtimeState.setState(savedRuntime, true);
});
function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}
test('sidebar create and cancel preserve the current session and other query parameters', async () => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <MemoryRouter initialEntries={['/s/demo-machine/demo-session?keep=1']}>
      <Location />
      <Sidebar filter={null} onFilterChange={() => {}} />
    </MemoryRouter>,
  ));
  await act(async () => (host!.querySelector('[data-testid="sidebar-new"]') as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe('/s/demo-machine/demo-session?keep=1&new=1');
  const close = document.querySelector('[data-testid="new-session-sheet"] [data-slot="sheet-close"]') as HTMLButtonElement;
  expect(close).not.toBeNull();
  await act(async () => close.click());
  expect(host.querySelector('output')!.textContent).toBe('/s/demo-machine/demo-session?keep=1');
});

test('an older agent that still advertises Super Agent gets no workspace link', async () => {
  // Data from an agent before the removal; the field is stripped on parse but may linger in tests.
  const { emptyMachine } = await import('@/lib/reducer.ts');
  store.setState({ machines: {
    first: { ...emptyMachine('first'), info: { agentVersion: '0.37.0', superAgent: { version: 1, enabled: true } } },
  } as never });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><Sidebar filter={null} onFilterChange={() => {}} /></MemoryRouter>));
  expect(host.textContent).toContain('工作空间'); // the section that used to hold the link
  const hrefs = Array.from(host.querySelectorAll('a'), link => link.getAttribute('href') ?? '');
  expect(hrefs.some(href => href.includes('/super'))).toBe(false);
  expect(host.textContent).not.toContain('Super Agent');
});
