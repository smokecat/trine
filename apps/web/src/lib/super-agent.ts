import type { NativeOperation, NativeView, AgentToClientEvent, SuperCommand, SuperProject, SuperQuery, SuperView } from '@trine/core';
import { RequestTimeoutError, type TrineClient } from './client.ts';
import type { OutboundBody } from './outbox.ts';

type Body = Extract<OutboundBody, { type: `super.${string}` }>;
type WithoutRequestId<T> = T extends Body ? Omit<T, 'reqId'> : never;
type Open = Extract<AgentToClientEvent, { type: 'super.open.response' }>;
type Task = Extract<SuperView, { type: 'task' }>;
type Change = Extract<AgentToClientEvent, { type: 'super.sync.response' }>['changes'][number];
export type CenterFilter = Extract<SuperQuery, { type: 'taskPage' }>['filter'] | '';
export const taskPageSize = 10;
type Message = Extract<SuperView, { type: 'messages' }>['messages'][number];

export type FileTarget = Pick<Task, 'id' | 'taskRevision'>;

type History = Extract<SuperView, { type: 'history' }>;
export type HistoryPosition = { before?: number; topicBefore?: number; activeBefore?: number; locate?: string | number };

export interface SuperSnapshot {
  history?: Pick<History,'moreTopics'|'moreActive'|'before'> & { position: HistoryPosition };
  modelPolicy?: Open['modelPolicy'];
  watches?: Open['watches'];
  briefing?: Open['briefing'];
  liveActions?: Open['liveActions'];
  mobileApproval?: Open['mobileApproval'];
  chatScope?: string;
  sourceProject?: Open['sourceProject'];
  projectNotes?: Open['projectNotes'];
  enabled: boolean;
  revision: number;
  projects: SuperProject[];
  topics: { id: string; title: string; short: string }[];
  selected?: string;
  artifacts?: Message[];
  messages: Message[];
  tasks: Task[];
  activity?: ReadonlyMap<string, readonly Change[]>;
  center?: { page: number; total: number; tasks: Task[] };
}

// Creation cursors are unique within the agent store epoch and survive
// pagination, restarts and archival. Commands always use the original UUID.
export function taskNumber(state: SuperSnapshot, id: string) {
  const created = state.activity?.get(id)?.find(event => event.kind === 'task.create');
  return created ? '#T' + created.cursor : '';
}

// 每个展开的机器面板独占一个实例。详情、令牌和游标不写入普通会话的持久化快照。
export class SuperWorkspace {
  #closed = false;
  #opened?: Open;
  #native?: {key:string; digest:string; view:NativeView};
  #liveSession?: string;
  #liveGeneration?: number;
  #cursor = 0;
  #detail?: { cursor: number; id: string; topic: string; changes: Change[]; artifacts: Message[] };
  #history?: { key: string; view: History };
  #topics = new Map<string, SuperSnapshot['topics'][number]>();
  #messages = new Map<string, Message[]>();
  #latestMessage = new Map<string, number>();
  #links = new Map<string, string[]>();
  #activity = new Map<string, Change[]>();
  #tasks = new Map<string, Task>();

  constructor(private readonly client: TrineClient, private readonly machineId: string) {}

  #clear() {
    this.#opened = undefined;
    this.#native = undefined;
    this.#cursor = 0;
    this.#history = undefined;
    this.#detail = undefined;
    this.#topics.clear();
    this.#messages.clear();
    this.#latestMessage.clear();
    this.#links.clear();
    this.#activity.clear();
    this.#tasks.clear();
  }

  get generation() {
    return this.#opened ? this.#opened.epoch + "/" + this.#opened.revision : undefined;
  }

  close() {
    this.#closed = true;
    this.#clear();
  }

  #check() {
    const machine = this.client.machine(this.machineId);
    if (this.#closed || this.client.connection.status !== 'open' || !machine?.online ||
        machine.info?.superAgent?.version !== 1) {
      this.#clear();
      throw Error('当前机器无法使用 Super Agent');
    }
  }

  async #send(body: WithoutRequestId<Body>) {
    this.#check();
    const generation = this.client.liveGeneration;
    const reply = await this.client.request<Body>(this.machineId, body);
    if (generation !== this.client.liveGeneration) throw Error('连接已变更，请刷新');
    this.#check();
    if (reply.type === 'super.error') {
      this.#clear();
      throw Error(reply.reason === 'disabled' ? '此机器已停用 Super Agent' : '请刷新以重新连接');
    }
    return reply;
  }

  get nativeAuto() {
    return this.client.machine(this.machineId)?.info?.superAgent?.nativeAuto === true;
  }

  get nativeChat() {
    return this.client.machine(this.machineId)?.info?.superAgent?.nativeChat === true;
  }

  get nativeReworkNotice() {
    return this.client.machine(this.machineId)?.info?.superAgent?.nativeReworkNotice === true;
  }

  async native(operation: NativeOperation): Promise<NativeView> {
    const opened = this.#opened;
    if (!opened?.enabled || this.client.liveGeneration !== this.#liveGeneration ||
        !this.client.machine(this.machineId)?.info?.superAgent?.nativeController) throw Error('请重新连接原生主控');
    const {token,epoch,revision} = opened;
    const key = JSON.stringify([token,epoch,revision,operation]);
    const cached = operation.type === 'view' && this.#native?.key === key ? this.#native : undefined;
    const reply = await this.#send({
      type:'super.native.request',token,epoch,settingsRevision:revision,operation,...(cached && {known:cached.digest}),
    });
    if (reply.type !== 'super.native.response' || reply.epoch !== epoch ||
        token !== this.#opened?.token || this.#opened.revision !== revision) throw Error('主控连接已变化，请刷新核对');
    if (!reply.view && !reply.error && cached && reply.digest === cached.digest) return cached.view;
    if (!reply.view || reply.error) throw Error(reply.error || '未收到主控回执');
    if (reply.view.topicId !== operation.topicId || (operation.chat && !reply.view.chat) ||
        (operation.type === 'view' && operation.chat && operation.library && reply.view.library?.projectId !== operation.projectId) ||
        (operation.type === 'view' && !operation.chat && !operation.latest && reply.view.projectId !== operation.projectId))
      throw Error('主控回执范围不符');
    if (operation.type === 'view' && reply.digest) this.#native = {key,digest:reply.digest,view:reply.view};
    return reply.view;
  }

  async resource(operation: import('@trine/core/protocol').ResourceOperation) {
    const opened = this.#opened;
    if (!opened?.enabled || this.client.liveGeneration !== this.#liveGeneration) throw Error('请重新连接');
    const {token, epoch} = opened;
    const reply = await this.#send({type:'super.resource.request',token,epoch,operation,expires:Date.now()+30000});
    if (reply.type !== 'super.resource.response' || !reply.result || reply.epoch !== epoch ||
        this.#opened?.token !== token) throw Error('资料不可用或版本已变化，请重新读取');
    return reply.result;
  }

  async decide(ticket: string, allow: boolean) {
    const open = this.#opened;
    const mobile = open?.mobileApproval?.ticket === ticket;
    const current = () => this.#opened === open && this.client.liveGeneration === this.#liveGeneration &&
      this.client.machine(this.machineId)?.info?.superAgent?.[mobile ? 'mobileApproval' : 'liveActions'] === true;
    if (!open || (!mobile && !open.liveActions?.some(a => a.ticket === ticket)) || !current()) throw Error('操作已失效，请刷新');
    const body = { type: 'super.action.request', token: open.token, ticket } as const;
    const ready = await this.#send(body);
    if (!current() || ready.type !== 'super.action.response' || !ready.challenge) throw Error('审批连接已变更');
    const reply = await this.#send({ ...body, challenge: ready.challenge, allow });
    if (reply.type !== 'super.action.response' || !reply.accepted) throw Error('审批已过期或已处理，请刷新');
  }

  async previousPlanner(id: string, projectId: string, environmentRevision: number, label: string) {
    const open = this.#opened;
    if (!open?.enabled || this.#liveGeneration !== this.client.liveGeneration) throw Error('请重新连接');
    const view = await this.#read(open, { type: 'matterPlanner', id, projectId, environmentRevision, label, limit: 1 });
    if (view.type !== 'matterPlanner' || this.#opened !== open) throw Error('请重新读取主控');
    return view.engine;
  }

  async command(action: SuperCommand['action']) {
    const opened = this.#opened;
    if (!opened || (!opened.enabled && action.type !== 'configure')) throw Error('请先刷新机器状态');
    const command = { commandId: crypto.randomUUID(), expiresAt: Date.now() + 60000, action };
    const send = () => this.#send({ type: 'super.command.request', token: opened.token, command });
    // 丢回执时只换传输请求 ID。不能跨代际向新库重新提交旧操作。
    const reply = await send().catch(err => {
      if (err instanceof RequestTimeoutError && this.#opened === opened) return send();
      throw err;
    });
    if (reply.type !== 'super.command.response') throw Error('未收到命令回执');
    if (!reply.result.ok) {
      this.#clear();
      throw Error(reply.result.reason === 'conflict' ? '其他设备已修改设置、参考或任务，请刷新' : '操作未生效，请刷新');
    }
    if (action.type === 'configure') this.#clear();
    return reply.result.id;
  }

  async #read(open: Open, query: SuperQuery) {
    const { token, epoch } = open;
    if (query.type === 'task' || query.type === 'history') {
      const caps = this.client.machine(this.machineId)?.info?.superAgent;
      if (caps?.workflow && caps.automaticText) query = { ...query, workflow: true, ...(caps.adaptiveText && { adaptiveText: true as const }), ...(caps.orchestrate && { orchestrate: true as const }), ...(caps.matterHistory && { matterHistory: true as const }), ...(caps.branchRevision && { branchRevision: true as const }), ...(caps.plannerOrder && { plannerOrder: true as const }) };
      if (caps?.inputFiles && caps.automaticText) query = { ...query, inputFiles: true };
      if (caps?.ownership) query = { ...query, ownership: true };
      if (caps?.plannerUsage) query = { ...query, plannerUsage: true };
      if (caps?.totalUsage) query = { ...query, totalUsage: true };
    }
    const reply = await this.#send({ type: 'super.read.request', token, epoch, query });
    if (reply.type !== 'super.read.response' || reply.epoch !== epoch ||
        reply.view.type !== query.type || reply.view.id !== query.id) throw Error('详情与请求不符');
    if (reply.view.type === 'task' && reply.view.workflow && (query.type !== 'task' || !query.workflow))
      throw Error('未协商任务过程');
    if (reply.view.type === 'task' && reply.view.fileReport !== undefined &&
        (query.type !== 'task' || query.fileReport !== reply.view.taskRevision)) throw Error('文件报告与请求不符');
    if (reply.view.type === 'history') {
      if (query.type !== 'history' || reply.view.cursor !== reply.cursor || reply.cursor < open.cursor ||
          reply.view.tasks.some(task => task.fileReport !== undefined || (task.workflow && !query.workflow)))
        throw Error('历史页与请求不符');
    }
    return reply.view;
  }

  async #relations(open: Open, type: 'task' | 'conversation', id: string, revision?: number) {
    const ids: string[] = [];
    let first: Task | undefined;
    for (;;) {
      const view = await this.#read(open, {
        type, id, afterId: ids.at(-1), limit: 100,
        ...(revision !== undefined && !first && { fileReport: revision }),
      });
      if (view.type === 'task') {
        first ??= view;
        if (first.taskRevision !== view.taskRevision) throw Error('任务已更新，请刷新');
      }
      if (view.type !== 'conversation' && view.type !== 'task') throw Error('关联数据无效');
      const page = view.type === 'task' ? view.conversationIds : view.taskIds;
      for (const next of page) {
        if (next <= (ids.at(-1) ?? '')) throw Error('关联分页无效');
        ids.push(next);
      }
      if (page.length < 100) {
        if (first) this.#tasks.set(id, { ...first, conversationIds: ids });
        else this.#links.set(id, ids);
        return;
      }
    }
  }

  async #loadActivity(open: Open, id: string, topics?: SuperSnapshot['topics']) {
    const changes: Change[] = [];
    for (;;) {
      const after = changes.at(-1)?.cursor ?? 0;
      const view = await this.#read(open, { type: 'activity', id, after, limit: 100 });
      if (view.type !== 'activity') throw Error('活动页无效');
      const topic = view.topic;
      if (topic && topics && !topics.some(t => t.id === topic.id)) {
        topics.push({ id: topic.id, title: topic.title, short: '#S' + topic.cursor });
      }
      for (const item of view.changes) {
        if (item.objectId !== id || item.cursor <= (changes.at(-1)?.cursor ?? 0)) throw Error('活动顺序无效');
        changes.push(item);
      }
      if (view.changes.length < 100) break;
    }
    return changes;
  }

  async #taskDetail(open: Open, topic: string, id: string, cursor: number) {
    const cached = this.#detail;
    if (cached?.id === id && cached.topic === topic && cached.cursor === cursor) return cached;
    const changes = await this.#loadActivity(open, id);
    const artifacts: Message[] = [];
    for (;;) {
      const after = artifacts.at(-1)?.cursor ?? 0;
      const view = await this.#read(open, { type: 'messages', id: topic, replyTo: id, after, limit: 10 });
      if (view.type !== 'messages') throw Error('任务回复无效');
      for (const message of view.messages) {
        if (message.reply?.taskId !== id || message.cursor <= (artifacts.at(-1)?.cursor ?? 0)) throw Error('任务回复顺序无效');
        artifacts.push(message);
      }
      if (view.messages.length < 10) break;
    }
    return this.#detail = { id, topic, cursor, changes, artifacts };
  }

  async #window(open: Open, selected: string | undefined, position: HistoryPosition) {
    const query = { type: 'history', id: open.epoch, expectedRevision: open.revision, topic: selected === '' ? null : selected, limit: 60, ...position } as const;
    const key = JSON.stringify(query);
    const cached = this.#history;
    const development = this.client.machine(this.machineId)?.info?.superAgent?.development;
    if (cached && cached.key === key && !cached.view.tasks.some(task =>
        task.status === 'running' || task.ownership === 'draining' || (development && task.status === 'delivered'))) {
      if (open.cursor === cached.view.cursor) return cached.view;
      // Small changes outside this window don't require retransmitting it.
      if (open.cursor > cached.view.cursor && open.cursor - cached.view.cursor <= 100) {
        const delta = await this.#send({ type:'super.sync.request', token:open.token, epoch:open.epoch,
          after:cached.view.cursor, limit:100 });
        if (delta.type === 'super.sync.response' && !delta.reset && delta.epoch === open.epoch &&
            delta.cursor === open.cursor && delta.changes.at(-1)?.cursor === delta.cursor &&
            delta.changes.every(change => change.kind.startsWith('message.') && change.objectId !== cached.view.selected)) {
          cached.view = { ...cached.view, cursor: delta.cursor };
          return cached.view;
        }
      }
    }
    const view = await this.#read(open, query);
    if (view.type !== 'history') throw Error('历史页无效');
    this.#history = { key, view };
    if (position.locate === undefined) this.#detail = undefined;
    return view;
  }

  async refresh(selected?: string, target?: FileTarget, centerPage?: number, filter: CenterFilter = '', position: HistoryPosition = {}, navigate = false): Promise<SuperSnapshot> {
    const caps = this.client.machine(this.machineId)?.info?.superAgent;
    const paidText = caps?.paidText;
    const subscriptionText = caps?.subscriptionText;
    if (subscriptionText && (paidText || caps.development)) throw Error('文本模式冲突');
    if (!caps?.fileReport || paidText || subscriptionText) target = undefined;
    if (this.#liveGeneration !== this.client.liveGeneration) {
      // Invalidate the old panel before awaiting the new connection's token.
      this.#clear();
      this.#liveGeneration = this.client.liveGeneration;
      this.#liveSession = undefined;
    }
    const automaticText = caps?.automaticText;
    if (automaticText && (!subscriptionText || caps?.mobileApproval)) throw Error('自动派发模式冲突');
    const mobileApproval = subscriptionText && caps?.mobileApproval;
    const liveSession = mobileApproval || (caps?.liveActions && !paidText && !subscriptionText) ? this.#liveSession ??= crypto.randomUUID() : undefined;
    // A page turn can reuse the current connection's grant. The agent checks
    // both the token and the settings revision before reading the window.
    const reuse = navigate && position.before !== undefined && position.before === this.#history?.view.before && caps?.historyPage && this.#opened?.enabled && this.#history &&
      this.#history.view.selected === selected && !target && centerPage === undefined;
    const open = reuse ? { ...this.#opened!, cursor: this.#history!.view.cursor } :
      await this.#send({ type: 'super.open.request', version: 1, ...(caps?.modelPolicy && { modelPolicy: true }), ...(caps?.watches && { watches: true }), ...(caps?.briefing && { briefing: true }), ...(caps?.briefNotice && { briefNotice: true }), ...(caps?.development && { development: caps.development }), ...(liveSession && { liveSession }), ...(automaticText && { automaticText }), ...(mobileApproval && { mobileApproval }), ...(paidText ? { paidText } : {}), ...(subscriptionText && { subscriptionText }) });
    if (open.type !== 'super.open.response') throw Error('协商失败');
    const { enabled, revision, epoch, token } = open;
    if (!enabled || this.#opened?.epoch !== epoch || this.#opened.token !== token ||
        this.#opened.revision !== revision || Math.max(this.#cursor, this.#history?.view.cursor ?? 0) > open.cursor) {
      this.#clear();
      target = undefined;
    }
    this.#opened = open;
    const snapshot: SuperSnapshot = { ...(automaticText && enabled && { projectNotes: open.projectNotes, sourceProject: open.sourceProject }), ...(mobileApproval && { mobileApproval: open.mobileApproval }), modelPolicy: open.modelPolicy, briefing: open.briefing, watches: open.watches, ...(liveSession && { liveActions: open.liveActions }), enabled, revision, projects: open.projects ?? [], topics: [], messages: [], tasks: [] };
    if (!enabled) return snapshot;
    if (automaticText && caps?.unboundChat) snapshot.chatScope = epoch;

    if (caps?.historyPage) {
      const view = await this.#window(open, selected, position);
      const { before, moreTopics, moreActive } = view;
      snapshot.history = { before, moreTopics, moreActive, position };
      snapshot.topics = view.topics.map(({id,title,cursor}) => ({id,title,short:'#S'+cursor}));
      snapshot.selected = view.selected;
      snapshot.messages = view.messages;
      snapshot.tasks = [...view.tasks];
      const activity = new Map<string, Change[]>();
      for (const change of view.activity) {
        const rows = activity.get(change.objectId) ?? [];
        rows.push(change);
        activity.set(change.objectId, rows);
      }
      snapshot.activity = activity;
      if (centerPage !== undefined) {
        const page = await this.#read(open, { type:'taskPage', id:epoch, filter:filter || 'all',
          offset:centerPage*taskPageSize, limit:taskPageSize });
        if (page.type !== 'taskPage') throw Error('任务页无效');
        const tasks: Task[] = [];
        for (const id of page.taskIds) {
          await this.#relations(open,'task',id);
          tasks.push(this.#tasks.get(id)!);
          this.#tasks.delete(id);
          activity.set(id, await this.#loadActivity(open, id, snapshot.topics));
        }
        snapshot.center = { page:centerPage, total:page.total, tasks };
      }
      for (const [index, task] of snapshot.tasks.entries()) {
        const focused = position.locate !== undefined &&
          (position.locate === task.id || position.locate === activity.get(task.id)?.[0]?.cursor);
        if (focused && view.selected) {
          const detail = await this.#taskDetail(open, view.selected, task.id, view.cursor);
          activity.set(task.id, detail.changes);
          snapshot.artifacts = detail.artifacts;
        }
        if (target?.id === task.id || (focused && task.conversationIds.length === 100)) {
          await this.#relations(open,'task',task.id,target?.id === task.id ? target.taskRevision : undefined);
          snapshot.tasks[index] = this.#tasks.get(task.id)!;
          this.#tasks.delete(task.id);
        }
      }
      return snapshot;
    }

    // 只按变更页推进游标。详情可能已看见下一轮的变更。
    while (this.#cursor < open.cursor) {
      const page = await this.#send({ type: 'super.sync.request', token, epoch, after: this.#cursor, limit: 100 });
      if (page.type !== 'super.sync.response' || page.epoch !== epoch || page.reset ||
          page.cursor <= this.#cursor || page.changes.at(-1)?.cursor !== page.cursor) {
        this.#clear();
        throw Error('同步进度已重置，请刷新');
      }
      for (const change of page.changes) {
        const { kind, objectId, title, cursor } = change;
        if (kind.startsWith('task.')) {
          const history = this.#activity.get(objectId) ?? [];
          history.push(change);
          this.#activity.set(objectId, history);
        }
        if (kind === 'message.correct' || kind === 'message.withdraw' || kind === 'message.invalidate') this.#messages.delete(objectId);
        if (kind === 'message.append') this.#latestMessage.set(objectId, cursor);
        if (kind === 'conversation.archive') {
          this.#topics.delete(objectId);
          this.#messages.delete(objectId);
          this.#links.delete(objectId);
        }
        if (kind === 'conversation.create') this.#topics.set(objectId, { id: objectId, title: title ?? objectId, short: '#S' + cursor });
        if (kind === 'task.create' || kind === 'task.link') this.#links.clear();
        if (kind.startsWith('task.')) this.#tasks.delete(objectId);
      }
      this.#cursor = page.cursor;
    }
    snapshot.topics = Array.from(this.#topics.values()).reverse();
    // Step updates do not change the task revision used for actions.
    if (caps?.workflow) {
      for (const [id, task] of this.#tasks) if (task.status === 'running') this.#tasks.delete(id);
    }
    // A task may be linked to several topics. The event log indexes each ID
    // once, without loading unrelated conversation bodies or project files.
    snapshot.activity = this.#activity;
    if (centerPage !== undefined) {
      const start = centerPage * taskPageSize;
      let ids: string[];
      let total = this.#activity.size;
      if (filter && caps?.taskPage) {
        const view = await this.#read(open, { type: 'taskPage', id: epoch, filter, offset: start, limit: taskPageSize });
        if (view.type !== 'taskPage') throw Error('任务页无效');
        total = view.total;
        ids = view.taskIds;
      } else {
        ids = Array.from(this.#activity.keys()).reverse().slice(start, start + taskPageSize);
      }
      const tasks: Task[] = [];
      for (const taskId of ids) {
        if (!this.#tasks.has(taskId)) await this.#relations(open, 'task', taskId);
        const task = this.#tasks.get(taskId)!;
        tasks.push(task);
        if (task.ownership === 'draining') this.#tasks.delete(taskId);
      }
      snapshot.center = { page: centerPage, total, tasks };
    }
    const id = selected === '' ? undefined : selected && this.#topics.has(selected) ? selected : snapshot.topics[0]?.id;
    if (!id) return snapshot;
    snapshot.selected = id;
    if (!this.#links.has(id)) await this.#relations(open, 'conversation', id);
    for (const taskId of this.#links.get(id)!) {
      const revision = target?.id === taskId ? target.taskRevision : undefined;
      if (revision !== undefined || !this.#tasks.has(taskId) || (caps?.development && this.#tasks.get(taskId)?.status === 'delivered')) await this.#relations(open, 'task', taskId, revision);
      const task = this.#tasks.get(taskId)!;
      snapshot.tasks.push(task);
      // Archive and file changes need not advance the event cursor.
      if (task.ownership === 'draining' || task.fileReport !== undefined) this.#tasks.delete(taskId);
    }
    const messages = this.#messages.get(id) ?? [];
    const latest = this.#latestMessage.get(id) ?? 0;
    while ((messages.at(-1)?.cursor ?? 0) < latest) {
      const view = await this.#read(open, { type: 'messages', id, after: messages.at(-1)?.cursor ?? 0, limit: 10 });
      if (view.type !== 'messages') throw Error('消息页无效');
      for (const message of view.messages) {
        if (message.cursor <= (messages.at(-1)?.cursor ?? 0)) throw Error('消息分页无效');
        messages.push(message);
      }
      if (!view.messages.length) throw Error('消息索引与详情不符');
    }
    this.#messages.set(id, messages);
    snapshot.messages = messages.slice();
    return snapshot;
  }
}

// A suggestion only. The command still carries an explicitly displayed revision.
export function suggestProject(projects: SuperProject[], text: string) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const matches = projects.filter(p => {
    const key = p.label.normalize('NFKC').toLowerCase();
    const index = normalized.indexOf(key);
    return index >= 0 && !/[a-z0-9_-]/.test(normalized[index - 1] ?? '') &&
      !/[a-z0-9_-]/.test(normalized[index + key.length] ?? '');
  });
  return matches.length === 1 ? matches[0] : undefined;
}
