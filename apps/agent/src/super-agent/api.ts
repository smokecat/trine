import { digest } from './native-ledger.ts';
import { pairingOwner } from '../long-task/host.ts';
import { NativeWorkspace, type NativeSetup } from './native-workspace.ts';
import { diagnostic } from './native-controller.ts';
import type { MobileApproval } from './mobile-approval.ts';
import { LiveActions, type ReadAccess } from './live-actions.ts';
import { randomUUID } from 'node:crypto';
import { SuperProjectsSchema, type MachineInfo, type ClientToAgentEvent } from '@trine/core';
import type { EventBody } from '../bridge/types.ts';
import type { Recipient } from '../net/recipients.ts';
import type { Environment, IsolatedExecutor, SuperStore } from './store.ts';

type Request = Extract<ClientToAgentEvent, { type: `super.${string}` }>;
type Response = Extract<EventBody, { type: `super.${string}` }>;

/** 只回请求设备。连接代次由传输层提供，入队后再次检查配对。 */
export class SuperApi {
  readonly #opened = new Map<string, { token: string; generation: number; key: string;
    briefNotice: boolean; session?: string; sender: Recipient; offered: Set<string>;
    challenge?: { id: string; ticket: string; issued: number };
  }>();
  readonly actions?: LiveActions;
  // Only a workspace without executors or external authority can be idle
  // for the ordinary session repair checkpoint.
  readonly notesOnly: boolean = false;
  protected acceptsOrchestration = false;
  protected resource?: (op: import('@trine/core/protocol').ResourceOperation) => import('@trine/core/protocol').ResourceResult;
  protected mobile?: MobileApproval;

  constructor(
    private readonly store: SuperStore,
    private readonly connection: (sender: Recipient) => number | undefined,
    private readonly projects: () => readonly (Environment & { label: string })[] = () => [],
    private readonly executors: ReadonlyMap<string, IsolatedExecutor> = new Map(),
    access?: ReadAccess | LiveActions,
    private readonly development?: 'local' | 'metered',
  ) {
    if (access) this.actions = access instanceof LiveActions ? access :
      new LiveActions(() => store, access, device => this.authority(device));
  }

  private native?: NativeWorkspace;

  installNative(setup: NativeSetup) {
    if (this.native || (!this.notesOnly && !this.capability()?.automaticText))
      throw Error('Incompatible Super Agent registration');
    this.native = new NativeWorkspace(setup, this.store.watermark().epoch, () => this.store.settings().enabled);
  }

  get nativeEnabled() { return this.native?.valid() === true; }
  get nativeBusy() { return this.native?.controller.busy ?? 0; }

  onBriefNotice(send: (deviceId: string, status: 'ready' | 'partial') => void) {
    if (!this.store.briefing) return;
    this.store.briefing.onReport = status => {
      if (!this.store.settings().enabled) return;
      for (const [device, opened] of this.#opened) {
        if (!opened.briefNotice || this.connection(opened.sender) !== opened.generation) continue;
        try { send(device, status); } catch { /* History remains available after reconnect. */ }
      }
    };
  }

  get localPolicy() { return this.store.modelPolicy; }

  signalBriefing(source: 'calendar' | 'todos', event: string, at: number) {
    return this.store.briefing?.signal(source, event, at);
  }

  authority(device: string) {
    const opened = this.#opened.get(device);
    if (opened?.session && this.connection(opened.sender) === opened.generation &&
        this.store.settings().enabled) return opened.token;
  }

  // 仅允许机器提供的展示名。绝不直接序列化环境记录。
  #catalog() {
    const environments = this.projects();
    const summaries = SuperProjectsSchema.parse(environments.map(({ projectId, label, revision, fingerprint }) => {
      const models = this.store.models(fingerprint);
      return { projectId, label, revision, ...(models ? { models } : {}) };
    }));
    return { environments, summaries };
  }

  protected resolveProject(id: string): Environment | undefined {
    return this.#catalog().environments.find(project => project.projectId === id);
  }

  #summaries() {
    try {
      return this.#catalog().summaries;
    } catch {
      // 项目配置损坏也必须允许停用和读取已有工作。
      return [];
    }
  }

  visibleTo(_recipient: Recipient): boolean {
    return true;
  }

  // Both the first announcement and retries use the recipient's current rights.
  capabilityFor(recipient: Recipient, info: NonNullable<MachineInfo['superAgent']>): MachineInfo['superAgent'] {
    return this.visibleTo(recipient) ? info : undefined;
  }

  replayGuard(recipient: Recipient): () => boolean {
    return () => this.visibleTo(recipient);
  }

  capability(): MachineInfo['superAgent'] {
    try {
      return {
        version: 1, enabled: this.store.settings().enabled,
        ...(this.nativeEnabled && { nativeController: true as const,
          ...(this.native?.chat && {nativeChat:true as const,nativeReworkNotice:true as const}),
          ...(this.native?.autonomous && { nativeAuto: true as const }) }),
        ...(this.development && { development: this.development }),
        ...(this.actions && { liveActions: true as const }),
        ...(this.store.modelPolicy && { modelPolicy: true as const }),
        ...(this.store.briefing && { briefing: true as const, briefNotice: true as const }),
        ...(this.development && { ownership: true as const }),
        plannerUsage: true, totalUsage: true, fileReport: true, historyPage: true, taskPage: true,
      } as const;
    } catch {
      return undefined;
    }
  }

  forgetDevice(deviceId: string) {
    const opened = this.#opened.get(deviceId);
    if (opened) this.native?.controller.revoke(pairingOwner(opened.sender));
    this.#opened.delete(deviceId);
  }

  close() {
    this.native?.close();
    this.#opened.clear();
    this.actions?.ledger.close();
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
        if (event.development !== this.development || (this.development && this.actions && !event.liveSession))
          return { type: 'super.error', reqId, reason: 'unavailable' };
        if (!!this.mobile !== !!event.mobileApproval || (this.mobile && !event.liveSession))
          return { type: 'super.error', reqId, reason: 'unavailable' };
        const prior = this.#opened.get(deviceId);
        const session = (this.actions || this.mobile) && event.liveSession;
        const token = prior?.generation === generation && prior.key === key && prior.session === session ? prior.token : randomUUID();
        const settings = this.store.settings();
        const liveActions = settings.enabled && session ? this.actions?.list() : undefined;
        const mobileApproval = settings.enabled && session ? this.mobile?.view() : undefined;
        const response = {
          ...(settings.enabled && event.modelPolicy && this.store.modelPolicy && { modelPolicy: this.store.modelPolicy.view() }),
          ...(settings.enabled && event.watches && this.store.watches && { watches: this.store.watches.view() }),
          ...(settings.enabled && event.briefing && this.store.briefing && { briefing: this.store.briefing.view() }),
          ...(liveActions && { liveActions }),
          ...(mobileApproval && { mobileApproval }),
          type: 'super.open.response', reqId, version: 1, token, ...settings, ...this.store.watermark(),
          ...(settings.enabled ? { projects: this.#summaries() } : {}),
        } as const;
        this.#opened.set(deviceId, { generation, token, key, session, sender: { ...sender },
          briefNotice: !!event.briefing && !!event.briefNotice,
          offered: new Set(mobileApproval ? [mobileApproval.ticket] : liveActions?.map(a => a.ticket)) });
        return response;
      }
      const opened = this.#opened.get(deviceId);
      if (!opened || opened.generation !== generation || opened.token !== event.token || opened.key !== key) {
        return { type: 'super.error', reqId, reason: 'reopen' };
      }
      if (event.type === 'super.native.request') {
        const { epoch, settingsRevision, operation } = event;
        const valid = () => {
          const current = this.#opened.get(deviceId);
          return current?.token === opened.token && current.key === key && this.connection(sender) === generation &&
            this.store.settings().revision === settingsRevision && this.visibleTo(sender);
        };
        if (!this.native || !this.store.settings().enabled || !valid() || epoch !== this.store.watermark().epoch ||
            !this.store.read({ type: 'conversation', id: operation.topicId, limit: 1 }))
          return { type: 'super.error', reqId, reason: 'unavailable' };
        this.store.checkContinuity();
        try {
          const view = this.native.controller.handle(operation, pairingOwner(sender), valid);
          // Avoid repeatedly retaining large unchanged encrypted snapshots on
          // the relay while a paired client is following progress.
          if (operation.type === 'view') {
            const stamp = digest(view);
            return { type: 'super.native.response', reqId, epoch, digest: stamp,
              ...(event.known !== stamp && { view }) };
          }
          return { type: 'super.native.response', reqId, epoch, view };
        } catch (error) {
          return { type: 'super.native.response', reqId, epoch, error: diagnostic(error) };
        }
      }
      if (event.type === 'super.resource.request') {
        const now = Date.now();
        if (!this.resource || !this.store.settings().enabled || event.epoch !== this.store.watermark().epoch ||
            event.expires <= now || event.expires > now + 60000)
          return { type: 'super.error', reqId, reason: 'unavailable' };
        this.store.checkContinuity();
        let result = null;
        try { result = this.resource(event.operation); } catch { /* Never expose filesystem errors. */ }
        return { type: 'super.resource.response', reqId, epoch: event.epoch, result };
      }
      if (event.type === 'super.action.request') {
        const previous = opened.challenge;
        opened.challenge = undefined;
        if (!opened.session || !opened.offered.has(event.ticket) || !this.store.settings().enabled ||
            (this.mobile ? this.mobile.view()?.ticket !== event.ticket : this.actions?.ledger.status(event.ticket) !== 'pending'))
          return { type: 'super.error', reqId, reason: 'unavailable' };
        const now = performance.now();
        if (event.allow === undefined && event.challenge === undefined) {
          const challenge = randomUUID();
          opened.challenge = { id: challenge, ticket: event.ticket, issued: now };
          return { type: 'super.action.response', reqId, challenge };
        }
        const accepted = !!previous && previous.ticket === event.ticket && previous.id === event.challenge &&
          now >= previous.issued && now - previous.issued < 5000 && typeof event.allow === 'boolean' &&
          (this.mobile ? this.mobile.decide(event.ticket, event.allow) :
            this.actions!.ledger.decide(event.ticket, deviceId, event.allow));
        return { type: 'super.action.response', reqId, accepted };
      }
      if (event.type === 'super.read.request') {
        if (!this.store.settings().enabled) return { type: 'super.error', reqId, reason: 'disabled' };
        const head = this.store.watermark();
        if (event.epoch !== head.epoch) return { type: 'super.error', reqId, reason: 'reopen' };
        const live = event.query.type === 'taskPage' && event.query.filter === 'pending' && opened.session
          ? this.actions?.list().filter(action => opened.offered.has(action.ticket)).map(action => action.taskId) : undefined;
        const view = this.store.read(event.query, deviceId, live);
        if (this.development) {
          const tasks = view?.type === 'history' ? view.tasks : view?.type === 'task' ? [view] : [];
          for (const task of tasks) if (task.controller?.totalUsage) task.controller.totalUsage.synthetic = false;
        }
        if (!view) return { type: 'super.error', reqId, reason: 'unavailable' };
        return { type: 'super.read.response', reqId, ...head, view };
      }
      if (event.type === 'super.sync.request') {
        if (!this.store.settings().enabled) return { type: 'super.error', reqId, reason: 'disabled' };
        return { type: 'super.sync.response', reqId, ...this.store.changes(event.epoch, event.after, event.limit) };
      }
      const action = event.command.action;
      // Only a provisioned pilot may consume these routing constraints.
      if (action.type === 'task.create' && (action.source || action.directOnly || ((action.orchestrate || action.inputs || action.replaces) && !this.acceptsOrchestration)))
        return { type: 'super.error', reqId, reason: 'unavailable' };
      if (action.type === 'task.retry' && this.actions?.ledger.uncertain().some(row => row.task === action.taskId))
        return { type: 'super.error', reqId, reason: 'unavailable' };
      if ((action.type === 'conversation.archive' || action.type === 'task.takeover') && !this.development)
        return { type: 'super.error', reqId, reason: 'unavailable' };
      const result = this.store.apply(deviceId, event.command, id => this.resolveProject(id), this.executors);
      if (action.type === 'configure') this.native?.controller.tick();
      return { type: 'super.command.response', reqId, result };
    } catch {
      return { type: 'super.error', reqId, reason: 'unavailable' };
    }
  }
}
