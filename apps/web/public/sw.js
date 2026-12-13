// Notifications only. Deliberately no fetch handler or application cache.
function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function show(data) {
  if (!data || typeof data.device !== 'string' || typeof data.machineId !== 'string') return;
  const open = indexedDB.open('trine');
  open.onupgradeneeded = () => open.transaction.abort();
  const db = await read(open);
  try {
    const docs = db.transaction('docs').objectStore('docs');
    const [device, machine] = await Promise.all([
      read(docs.get('web-push-device')), read(docs.get('machine:' + data.machineId)),
    ]);
    if (device !== data.device) return;
    const session = machine?.sessions?.[data.sessionId];
    const title = session?.sessionId === data.sessionId && session?.title;
    const path = [data.machineId, data.sessionId].every(id => typeof id === 'string' && id && id !== '.' && id !== '..')
      ? '/s/' + encodeURIComponent(data.machineId) + '/' + encodeURIComponent(data.sessionId) : '/';
    await self.registration.showNotification(title || data.title, {
      body: data.body, tag: data.tag, data: { path }, icon: '/icon-192.png',
    });
  } finally { db.close(); }
}

self.addEventListener('push', event => {
  if (event.data) event.waitUntil(show(event.data.json()));
});

async function openSession(path) {
  if (typeof path !== 'string' || !/^\/s\/[^/?#\\]+\/[^/?#\\]+$/.test(path)) path = '/';
  const url = new URL(path, self.location.origin);
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find(client => new URL(client.url).origin === url.origin);
  if (existing) {
    try {
      await existing.focus();
      existing.postMessage({ type: 'push.navigate', targetURL: url.href });
      return;
    } catch { /* The tab may have closed while focus was pending. */ }
  }
  await self.clients.openWindow(url.href);
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(openSession(event.notification.data?.path));
});
