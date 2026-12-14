import { randomUUID } from 'node:crypto';

export class MobileApproval {
  #pending?: {
    view: { ticket: string; preview: string; stage: 'prepare' | 'share' };
    valid: () => boolean;
    finish: (allow: boolean) => void;
  };

  request(stage: 'prepare' | 'share', preview: string, signal: AbortSignal, active: () => boolean) {
    signal.throwIfAborted();
    if (this.#pending || !active() || preview.length > 131072)
      throw Error('Mobile approval unavailable');
    return new Promise<boolean>(resolve => {
      const ticket = 'subscription:' + randomUUID();
      const finish = (allow: boolean) => {
        if (this.#pending?.view.ticket !== ticket) return;
        this.#pending = undefined;
        signal.removeEventListener('abort', cancel);
        resolve(allow);
      };
      const cancel = () => finish(false);
      this.#pending = {
        view: { ticket, preview, stage },
        valid: () => !signal.aborted && active(),
        finish,
      };
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  view() { return this.#pending?.valid() ? this.#pending.view : undefined; }

  decide(ticket: string, allow: boolean) {
    const pending = this.#pending;
    if (!pending || pending.view.ticket !== ticket || !pending.valid()) return false;
    pending.finish(allow);
    return true;
  }

  cancel() { this.#pending?.finish(false); }
}
