/**
 * 应用运行时：把 lib/ 与 store/ 接到浏览器上。
 *
 * - 浏览器适配器（localStorage / IndexedDB / navigator.locks / BroadcastChannel / WebSocket）；
 * - 单主标签选举：**只有主标签页**创建并 start `TrineClient`；从页只显示
 *   「已在另一标签页运行 / 在此接管」，接管成功后再创建自己的 client
 *   （重新从存储加载，拿到旧主落盘的最新状态）。建/拆的代际保护与错误面
 *   在 lifecycle.ts（可在 bun test 里验）；
 * - visibilitychange 回前台 → 立刻重连；beforeunload → 把去抖中的落盘做掉。
 *
 * 运行时状态单独一个小 store（booting / ready / error + 当前 client），
 * 与协议层镜像 store 分开——client 会随主从切换被替换，UI 不该缓存它。
 */
import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { systemClock } from '../lib/adapters.ts';
import {
  browserChannel,
  browserDocStore,
  browserKv,
  browserLocks,
  browserSocketFactory,
} from '../lib/adapters.browser.ts';
import type { TrineClient } from '../lib/client.ts';
import { LeaderElector } from '../lib/leader.ts';
import { ClientLifecycle } from './lifecycle.ts';
import { bindClient, bindLeader, createTrineStore, type TrineStore } from '../store/index.ts';

export interface RuntimeState {
  phase: 'booting' | 'ready' | 'error';
  error: string | null;
  /** 主标签页才有；从页为 null */
  client: TrineClient | null;
  /** 存储是否持久（隐私模式下 localStorage 不可用 → 退回内存，刷新即失忆） */
  persistent: boolean;
}

export const store: TrineStore = createTrineStore();
export const runtimeState = createStore<RuntimeState>()(() => ({
  phase: 'booting',
  error: null,
  client: null,
  persistent: true,
}));

let elector: LeaderElector | null = null;
let booted = false;

export async function boot(): Promise<void> {
  if (booted) return;
  booted = true;
  // Web Launch Handler：manifest 声明 handle_links: preferred 后，PWA 以 URL
  // 启动（浮窗/通知深链走 chrome --app-id <url>）时 Chromium 把链接投递给
  // launchQueue 而不再自动导航——没人消费就只剩「聚焦窗口」，深链丢失。
  // 在这里消费：导航到目标路径（整页加载即可，boot 本来就在最早执行）。
  const launchQueue = (window as { launchQueue?: { setConsumer: (c: (p: { targetURL?: string }) => void) => void } }).launchQueue;
  if (launchQueue !== undefined) {
    launchQueue.setConsumer((params) => {
      try {
        const url = params.targetURL;
        if (url === undefined) return;
        const target = new URL(url, location.href);
        if (target.origin !== location.origin) return;
        const path = target.pathname + target.search + target.hash;
        // 冷启动时 Chromium 也会把启动 URL 投给 launchQueue，此时页面已在这个 URL 上；
        // 目标与当前一致就不导航，省一次多余的整页重载（review #6）。
        if (path !== location.pathname + location.search + location.hash) location.assign(path);
      } catch {
        // 畸形 URL：忽略，保持当前页
      }
    });
  }
  try {
    const { kv, persistent } = browserKv();
    const docs = browserDocStore();
    runtimeState.setState({ persistent });

    // 生命周期接线（代际号保证任何时刻最多一个 client；create 抛错进错误态）
    const lifecycle = new ClientLifecycle({
      // **动态 import**：协议层静态引入 `@trine/core/crypto`，后者又静态引入
      // libsodium——一个 730KB（gzip 240KB）的 asm.js/wasm 单文件。静态引用
      // 会把它钉进 entry 的必下集合，手机上首屏要先下完它才开始画。
      //
      // 客户端本来就是在 effect 里异步起的（App.tsx 的 `void boot()`），
      // 第一帧不需要它，改成按需拉正合语义：外壳先出来，密码学随 client 到位。
      createClient: async () => {
        const { TrineClient } = await import('../lib/client.ts');
        return TrineClient.create({
          kv,
          docs,
          createSocket: browserSocketFactory,
          clock: systemClock,
          log: (line) => console.info(line),
        });
      },
      onClient: (client) => {
        runtimeState.setState({ client });
        // Web Push 启动/重连重报：本地开关开着就把当前订阅重报一遍（幂等收敛漂移）。
        // 不能直接在 onClient 里报——lifecycle 是先 onClient 后 start()，这时连接
        // 还没 open，send 直接回落 false，两次上报都会静默失败。挂到连接的 open
        // 上：首次连上和每次重连各报一次，endpoint 轮换 / 服务端库重建 / 离线改
        // 过静音这些漂移都能收敛。fire-and-forget——推送是旁路，拖不得启动
        const resync = (): void => {
          void import('../lib/push.ts')
            .then((m) => m.resyncPushOnBoot(client))
            .catch(() => { /* 推送是旁路，失败不值得打扰 */ });
        };
        if (client.connection.status === 'open') resync();
        const offConnection = client.on('connection', (snapshot) => {
          if (snapshot.status === 'open') resync();
        });
        const unbind = bindClient(store, client);
        return () => {
          offConnection();
          unbind();
        };
      },
      onClientGone: () => runtimeState.setState({ client: null }),
      onError: (message) => runtimeState.setState({ phase: 'error', error: message, client: null }),
    });

    elector = new LeaderElector({
      locks: browserLocks(),
      channel: browserChannel('trine'),
      clock: systemClock,
      log: (line) => console.info(line),
      onChange: (snapshot) => {
        store.setState({ leader: snapshot });
        lifecycle.onLeaderChange(snapshot);
      },
    });
    bindLeader(store, elector);
    elector.start();

    document.addEventListener('visibilitychange', () => {
      const client = runtimeState.getState().client;
      if (document.visibilityState === 'visible') client?.wake();
      // 前后台状态也报给中转：锁屏/切后台时不该做在线抑制
      if (client) {
        void import('../lib/push.ts').then((m) => m.syncPushVisibility(client));
      }
    });
    // beforeunload 在移动端后台被杀时不触发，pagehide 更可靠；两个都挂，flush 幂等
    const flush = (): void => runtimeState.getState().client?.flushSaves();
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    runtimeState.setState({ phase: 'ready' });
  } catch (err) {
    runtimeState.setState({ phase: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** 「在此接管」 */
export function takeOver(): void {
  elector?.takeOver();
}

export function useRuntime(): RuntimeState {
  return useStore(runtimeState);
}

export function useClient(): TrineClient | null {
  return useStore(runtimeState, (s) => s.client);
}

export function useTrine<T>(selector: (state: import('../store/types.ts').TrineState) => T): T {
  return useStore(store, selector);
}
