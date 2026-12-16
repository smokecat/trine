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

test('Super Agent links follow machine filters and include enabled workspaces in All', async () => {
  const { SuperLink } = await import('../machines/SuperNavigation.tsx');
  const machine = (id: string, enabled?: boolean) => ({
    machineId: id, name: id, info: enabled === undefined ? {} : { superAgent: { version: 1, enabled, subscriptionText: true, automaticText: true, pairedChat: id === 'second' } },
  });
  store.setState({ machines: {
    first: machine('first', true), second: machine('second'), paused: machine('paused', false),
  } as never });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const links = async (filter: string | null) => {
    await act(async () => root!.render(<MemoryRouter><SuperLink filter={filter} /></MemoryRouter>));
    return Array.from(host!.querySelectorAll('a'), link => link.getAttribute('href'));
  };
  expect(await links(null)).toEqual(['/machines/first/super']);
  expect(await links('second')).toEqual([]);
  expect(await links('paused')).toEqual([]);
  expect(await links('missing')).toEqual([]);
  await act(async () => store.setState({ machines: {
    first: machine('first', true), second: machine('second', true),
  } as never }));
  expect(await links(null)).toEqual(['/machines/first/super', '/machines/second/super']);
  expect(await links('second')).toEqual(['/machines/second/super']);
});
