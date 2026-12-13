type LaunchQueue = { setConsumer: (consume: (params: { targetURL?: string }) => void) => void };

/** The browser supplies an absolute URL. Never forward a network-path reference to the router. */
export function launchPath(target: unknown, current: URL): string | undefined {
  if (typeof target !== 'string' || !/^https?:\/\/[^/]/i.test(target) || /[\\\s]/.test(target)) return;
  try {
    const url = new URL(target);
    if (url.origin !== current.origin || url.username || url.password || url.pathname.startsWith('//')) return;
    const path = url.pathname + url.search + url.hash;
    if (path === current.pathname + current.search + current.hash) return;
    // URL accepts malformed percent escapes. Route parameters must be valid UTF-8.
    decodeURIComponent(path);
    return path;
  } catch {
    return;
  }
}

export function consumeLaunches(
  host: { location: { href: string }; launchQueue?: LaunchQueue },
  navigate: (path: string) => void,
): void {
  host.launchQueue?.setConsumer(({ targetURL }) => {
    const path = launchPath(targetURL, new URL(host.location.href));
    if (path) navigate(path);
  });
}
