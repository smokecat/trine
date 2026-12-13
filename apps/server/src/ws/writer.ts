import type { Sendable } from './registry.ts';

interface Write {
  payload: string;
  /** 在 drain 前可能发生撤回或过期。 */
  eligible?: () => boolean;
  accepted?: () => void;
}

interface Replay {
  seqs: Float64Array;
  offset: number;
  read: (seq: number) => string;
}

function cost(item: Write | Replay): number {
  return 'seqs' in item ? item.seqs.byteLength : Buffer.byteLength(item.payload);
}

const MAX_PENDING = 4096;
const MAX_BYTES = 8 * 1024 * 1024;

/** 每条 socket 独立。send 返回 true 也可能只是进入本地队列。 */
export class SocketWriter {
  private queue: (Write | Replay)[] = [];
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
    return this.enqueue(item);
  }

  /** 仅在背压期间使用。按请求时已留存的序号回读，后续 live 仍在 done 后。 */
  deferReplay(seqs: Float64Array, read: Replay['read']): boolean {
    if (this.closed || !this.paused || !seqs.length) return false;
    return this.enqueue({ seqs, offset: 0, read });
  }

  private enqueue(item: Write | Replay): boolean {
    this.bytes += cost(item);
    if (this.bytes > MAX_BYTES || this.queue.length >= MAX_PENDING) return this.fail();
    this.queue.push(item);
    return true;
  }

  drain(): void {
    if (!this.paused) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.queue.length && !this.paused && !this.closed) {
      const item = this.queue[0]!;
      if ('seqs' in item) {
        try {
          if (!this.write({ payload: item.read(item.seqs[item.offset++]!) })) return;
        } catch {
          this.fail();
          return;
        }
        if (item.offset < item.seqs.length) continue;
      } else if (!this.write(item)) return;
      this.bytes -= cost(item);
      this.queue.shift();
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
