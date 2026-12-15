import { useEffect, type ComponentType } from 'react';
import { Link, useRouteError } from 'react-router';
import { Button } from '@/components/ui/button.tsx';

class RouteImportError extends Error {
  constructor(readonly key: string, cause: unknown) {
    super('页面资源加载失败', { cause });
  }
}

export function lazyRoute(name: string, load: () => Promise<ComponentType>) {
  const key = `trine:route-reload:${name}`;
  return async () => {
    const Component = await load().catch(cause => {
      throw new RouteImportError(key, cause);
    });
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Storage may be disabled. The page itself can still render.
    }
    return { Component };
  };
}

// Wait until the router has committed the target URL. Reloading inside import()
// could reopen the list instead, or interrupt a newer navigation.
export function RouteErrorBoundary() {
  const error = useRouteError();
  useEffect(() => {
    if (!(error instanceof RouteImportError) || navigator.onLine === false) return;
    try {
      if (window.sessionStorage.getItem(error.key)) return;
      window.sessionStorage.setItem(error.key, '1');
    } catch {
      // Without a persistent guard, only offer manual recovery.
      return;
    }
    window.location.reload();
  }, [error]);

  return (
    <section role="alert" className="safe-screen mx-auto flex max-w-md min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-lg font-semibold">页面打开失败</h1>
      <p className="text-text-2 text-sm">
        {error instanceof RouteImportError
          ? '页面资源未能加载。请检查网络连接后重新加载。'
          : '页面显示异常，请重新加载或返回会话列表。'}
      </p>
      <div className="flex gap-3">
        <Button variant="outline" asChild><Link to="/">返回会话列表</Link></Button>
        <Button onClick={() => window.location.reload()}>重新加载</Button>
      </div>
    </section>
  );
}
