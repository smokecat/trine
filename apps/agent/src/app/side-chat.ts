import {
  SIDE_ANSWER_LIMIT, SIDE_TURN_MS, type SideQuestion, type SideReply, type SideRequest,
} from '@trine/core';

export type SideRunner = (
  question: SideQuestion, abort: AbortController, delta: (text: string) => void,
) => Promise<string>;

interface Ticket {
  id: string;
  deviceId: string;
  token: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  abort?: AbortController;
  keepSeq: number;
}

/** Holds a one-use challenge or an active call, never a resumable conversation. */
export class SideChats {
  readonly #tickets = new Map<string, Ticket>();

  constructor(
    private readonly send: (deviceId: string, body: SideReply) => boolean,
    private readonly run: SideRunner,
    private readonly now = Date.now,
  ) {}

  get busy(): number {
    let n = 0;
    for (const t of this.#tickets.values()) if (t.abort) n++;
    return n;
  }

  receive(deviceId: string, request: SideRequest): void {
    const { id } = request;
    if (request.type === 'side.hello') {
      if (this.#tickets.size >= 32) {
        this.send(deviceId, { type: 'side.error', id, message: '临时请求过多，请稍后重试。' });
        return;
      }
      const token = crypto.randomUUID();
      const timer = setTimeout(() => this.#tickets.delete(token), 15_000);
      timer.unref();
      this.#tickets.set(token, { token, deviceId, id, deadline: this.now() + 15_000, timer, keepSeq: 0 });
      this.send(deviceId, { type: 'side.ready', id, token });
      return;
    }
    const t = this.#tickets.get(request.token);
    if (!t || t.deviceId !== deviceId || t.id !== id) return;
    if (request.type === 'side.cancel' || this.now() >= t.deadline) return this.#finish(t);
    if (request.type === 'side.keep') {
      if (t.abort && request.seq > t.keepSeq) {
        t.keepSeq = request.seq;
        this.#arm(t);
      }
      return;
    }
    if (t.abort) return; // Already consumed, including while starting the engine.
    if (this.busy >= 3) {
      this.#finish(t);
      this.send(deviceId, { type: 'side.error', id, message: '正在回答其他侧聊，请稍后重试。' });
      return;
    }
    t.abort = new AbortController();
    t.deadline = this.now() + SIDE_TURN_MS;
    this.#arm(t);
    void this.#answer(t, request.question, t.abort);
  }

  // A lost close (tab crash, roaming phone) must also stop the provider call.
  #arm(t: Ticket): void {
    clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      this.#finish(t);
      this.send(t.deviceId, { type: 'side.error', id: t.id, message: '侧聊连接中断或回答超时，请重试。' });
    }, Math.min(30_000, t.deadline - this.now()));
    t.timer.unref();
  }

  async #answer(t: Ticket, question: SideQuestion, abort: AbortController): Promise<void> {
    const { id, deviceId } = t;
    let seq = 0;
    let size = 0;
    let pending = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const text = await this.run(question, abort, chunk => {
        if (abort.signal.aborted || !chunk) return;
        size += chunk.length;
        if (size > SIDE_ANSWER_LIMIT) {
          this.#finish(t);
          this.send(deviceId, { type: 'side.error', id, message: '回答太长，请缩小问题范围后重试。' });
          return;
        }
        pending += chunk;
        timer ??= setTimeout(() => {
          timer = undefined;
          if (!abort.signal.aborted && !this.send(deviceId, { type: 'side.delta', id, seq: ++seq, text: pending })) {
            this.#finish(t);
          }
          pending = '';
        }, 80);
      });
      if (abort.signal.aborted) return;
      if (!text.trim() || text.length > SIDE_ANSWER_LIMIT) throw new Error();
      this.send(deviceId, { type: 'side.done', id, text });
    } catch {
      // SDK errors can include the input. Never log or forward them.
      if (!abort.signal.aborted) this.send(deviceId, {
        type: 'side.error', id, message: '侧聊未能完成。请检查原会话、引擎版本和登录状态后重试。',
      });
    } finally {
      clearTimeout(timer);
      this.#finish(t);
    }
  }

  #finish(t: Ticket): void {
    this.#tickets.delete(t.token);
    clearTimeout(t.timer);
    t.abort?.abort();
  }

  clear(deviceId?: string): void {
    for (const t of this.#tickets.values()) if (!deviceId || deviceId === t.deviceId) this.#finish(t);
  }
}
