import { randomUUID } from 'node:crypto';
import { SuperProjectsSchema, type ClientToAgentEvent } from '@trine/core';
import type { EventBody } from '../bridge/types.ts';
import type { Recipient } from '../net/recipients.ts';
import type { Environment, IsolatedExecutor, SuperStore } from './store.ts';

type Request = Extract<ClientToAgentEvent, { type: `super.${string}` }>;
type Response = Extract<EventBody, { type: `super.${string}` }>;

/** 只回请求设备。连接代次由传输层提供，入队后再次检查配对。 */
export class SuperApi {
  readonly #opened = new Map<string, { token: string; generation: number; key: string }>();

  constructor(
    private readonly store: SuperStore,
    private readonly connection: (sender: Recipient) => number | undefined,
    private readonly projects: () => readonly (Environment & { label: string })[] = () => [],
    private readonly executors: ReadonlyMap<string, IsolatedExecutor> = new Map(),
  ) {}

  // 仅允许机器提供的展示名。绝不直接序列化环境记录。
  #catalog() {
    const environments = this.projects();
    const summaries = SuperProjectsSchema.parse(environments.map(({ projectId, label, revision, fingerprint }) => {
      const models = this.store.models(fingerprint);
      return { projectId, label, revision, ...(models ? { models } : {}) };
    }));
    return { environments, summaries };
  }

  #summaries() {
    try {
      return this.#catalog().summaries;
    } catch {
      // 项目配置损坏也必须允许停用和读取已有工作。
      return [];
    }
  }

  capability(): {version:1; enabled:boolean; plannerUsage?:true; totalUsage?:true; paidText?:true} | undefined {
    try {
      return { version: 1, plannerUsage: true, totalUsage: true, enabled: this.store.settings().enabled } as const;
    } catch {
      return undefined;
    }
  }

  forgetDevice(deviceId: string) {
    this.#opened.delete(deviceId);
  }

  close() {
    this.#opened.clear();
    this.store.close();
  }

  handle(event: Request, sender: Recipient): Response | undefined {
    const { reqId } = event;
    const { deviceId, boxPubKey, signPubKey, pairedAt } = sender;
    // A device can be paired again with the same encryption key.
    const key = JSON.stringify([boxPubKey, signPubKey, pairedAt]);
    try {
      const generation = this.connection(sender);
      if (generation === undefined) return;
      if (event.type === 'super.open.request') {
        const prior = this.#opened.get(deviceId);
        const token = prior?.generation === generation && prior.key === key ? prior.token : randomUUID();
        const settings = this.store.settings();
        const response = {
          type: 'super.open.response', reqId, version: 1, token, ...settings, ...this.store.watermark(),
          ...(settings.enabled ? { projects: this.#summaries() } : {}),
        } as const;
        this.#opened.set(deviceId, { generation, token, key });
        return response;
      }
      const opened = this.#opened.get(deviceId);
      if (!opened || opened.generation !== generation || opened.token !== event.token || opened.key !== key) {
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
      const result = this.store.apply(deviceId, event.command, id =>
        this.#catalog().environments.find(project => project.projectId === id), this.executors);
      return { type: 'super.command.response', reqId, result };
    } catch {
      return { type: 'super.error', reqId, reason: 'unavailable' };
    }
  }
}
