import type { Sendable } from './registry.ts';

interface Write {
  payload: string;
  /** 在 drain 前可能发生撤回或过期。 */
  eligible?: () => boolean;
  accepted?: () => void;
}

const MAX_PENDING = 4096;
const MAX_BYTES = 8 * 1024 * 1024;

/** 每条 socket 独立。send 返回 true 也可能只是进入本地队列。 */
export class SocketWriter {
  private queue: Write[] = [];
  private bytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  closed = false;

  constructor(private readonly ws: Sendable, private readonly timeoutMs = 30_000) {}

  get paused(): boolean {
    return this.timer !== undefined;
  }

  send(item: Write): boolean {
    if (this.closed) return false;
    if (!this.paused) return this.write(item);
    this.bytes += Buffer.byteLength(item.payload);
    if (this.bytes > MAX_BYTES || this.queue.length >= MAX_PENDING) return this.fail();
    this.queue.push(item);
    return true;
  }

  drain(): void {
    if (!this.paused) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.queue.length && !this.paused && !this.closed) {
      const item = this.queue.shift()!;
      this.bytes -= Buffer.byteLength(item.payload);
      this.write(item);
    }
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = [];
  }

  private write(item: Write): boolean {
    try {
      if (item.eligible && !item.eligible()) return true;
      const result = this.ws.send(item.payload);
      if (result === 0) return this.fail();
      // Bun 的 -1 已接收本帧，drain 从下一帧继续。旧 void 替身视为成功。
      if (result === -1) {
        this.timer = setTimeout(() => this.fail(), this.timeoutMs);
        this.timer.unref();
      }
      item.accepted?.();
      return true;
    } catch {
      return this.fail();
    }
  }

  private fail(): false {
    this.stop();
    try {
      this.ws.close(1011, 'write failed or stalled');
    } catch {
      // 即使 close 失败也不再允许写入。
    }
    return false;
  }
}
