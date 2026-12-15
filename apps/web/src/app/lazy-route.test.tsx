import { expect, spyOn, test } from 'bun:test';

await import('@/lib/dom-test-env.ts');
const { act, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { createMemoryRouter, RouterProvider } = await import('react-router');
const { lazyRoute, RouteErrorBoundary } = await import('./lazy-route.tsx');

test('failed route imports reload once until a successful import and offer a way back', async () => {
  const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
  const host = document.createElement('div');
  const root = createRoot(host);
  const makeRouter = (fail: boolean) => createMemoryRouter([{
    path: '/',
    ErrorBoundary: RouteErrorBoundary,
    children: [
      { index: true, element: <p>列表</p> },
      { path: 'chat', lazy: lazyRoute('test-chat', async () => {
        if (fail) throw new TypeError('Importing a module script failed.');
        return () => <p>聊天</p>;
      }) },
    ],
  }]);
  try {
    for (const [fail, count] of [[true, 1], [true, 1], [false, 1], [true, 2]] as const) {
      const router = makeRouter(fail);
      await act(async () => {
        root.render(<StrictMode><RouterProvider router={router} /></StrictMode>);
      });
      await act(async () => { await router.navigate('/chat'); });
      expect(reload).toHaveBeenCalledTimes(count);
      if (fail) {
        expect(host.textContent).toContain('重新加载');
        expect(host.querySelector('a')?.getAttribute('href')).toBe('/');
      } else {
        expect(host.textContent).toBe('聊天');
      }
      await act(async () => { root.render(null); });
      router.dispose();
    }
  } finally {
    act(() => root.unmount());
    window.sessionStorage.removeItem('trine:route-reload:test-chat');
    reload.mockRestore();
  }
});
