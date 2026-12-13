import { randomUUID } from 'node:crypto';
import type { ClientToAgentEvent } from '@trine/core';
import type { EventBody } from '../bridge/types.ts';
import type { Recipient } from '../net/recipients.ts';
import type { Environment, SuperStore } from './store.ts';

type Request = Extract<ClientToAgentEvent, { type: `super.${string}` }>;
type Response = Extract<EventBody, { type: `super.${string}` }>;

/** 只回请求设备。连接代次由传输层提供，入队后再次检查配对。 */
export class SuperApi {
  readonly #opened = new Map<string, { token: string; generation: number; key: string }>();

  constructor(
    private readonly store: SuperStore,
    private readonly connection: (sender: Recipient) => number | undefined,
    private readonly environment: (projectId: string) => Environment | undefined,
  ) {}

  forgetDevice(deviceId: string) {
    this.#opened.delete(deviceId);
  }

  close() {
    this.#opened.clear();
    this.store.close();
  }

  handle(event: Request, sender: Recipient): Response | undefined {
    const { reqId } = event;
    const { deviceId, boxPubKey } = sender;
    try {
      const generation = this.connection(sender);
      if (generation === undefined) return;
      if (event.type === 'super.open.request') {
        const prior = this.#opened.get(deviceId);
        const token = prior?.generation === generation && prior.key === boxPubKey ? prior.token : randomUUID();
        const response = {
          type: 'super.open.response', reqId, version: 1, token, ...this.store.settings(), ...this.store.watermark(),
        } as const;
        this.#opened.set(deviceId, { generation, token, key: boxPubKey });
        return response;
      }
      const opened = this.#opened.get(deviceId);
      if (!opened || opened.generation !== generation || opened.token !== event.token || opened.key !== boxPubKey) {
        return { type: 'super.error', reqId, reason: 'reopen' };
      }
      if (event.type === 'super.read.request') {
        if (!this.store.settings().enabled) return { type: 'super.error', reqId, reason: 'disabled' };
        const head = this.store.watermark();
        if (event.epoch !== head.epoch) return { type: 'super.error', reqId, reason: 'reopen' };
        const view = this.store.read(event.query);
        if (!view) return { type: 'super.error', reqId, reason: 'unavailable' };
        return { type: 'super.read.response', reqId, ...head, view };
      }
      if (event.type === 'super.sync.request') {
        if (!this.store.settings().enabled) return { type: 'super.error', reqId, reason: 'disabled' };
        return { type: 'super.sync.response', reqId, ...this.store.changes(event.epoch, event.after, event.limit) };
      }
      return { type: 'super.command.response', reqId, result: this.store.apply(deviceId, event.command, this.environment) };
    } catch {
      return { type: 'super.error', reqId, reason: 'unavailable' };
    }
  }
}
