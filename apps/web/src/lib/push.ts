import type { TransportFrame, WebPushAction } from '@trine/core/protocol';
import type { Clock } from './adapters.ts';

export type PushState = Extract<TransportFrame, { type: 'push.state' }>;

/** Requests are bound to one authenticated socket. Never replay a mutation on reconnect. */
export class PushChannel {
  private pending = new Map<string, (state?: PushState) => void>();
  onOpen?: () => void;
  onReset?: () => Promise<void>;

  constructor(private clock: Clock, private uuid: () => string, private send: (frame: TransportFrame) => boolean) {}

  request(action: WebPushAction, version: string | null = null): Promise<PushState> {
    const requestId = this.uuid();
    return new Promise((resolve, reject) => {
      const timeout = this.clock.setTimeout(() => this.pending.get(requestId)?.(), 5000);
      const finish = (state?: PushState) => {
        this.clock.clearTimeout(timeout);
        this.pending.delete(requestId);
        if (!state || state.error) reject(new Error(state?.error ?? '通知服务不可用，请检查连接和服务端版本'));
        else resolve(state);
      };
      this.pending.set(requestId, finish);
      if (!this.send({ type: 'push.request', requestId, action, version })) finish();
    });
  }

  receive(state: PushState) { this.pending.get(state.requestId)?.(state); }
  close() { for (const finish of this.pending.values()) finish(); }
}
