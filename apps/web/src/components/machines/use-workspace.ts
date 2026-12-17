import { ReadingContext, type ReadingState } from './SuperNavigation.tsx';
import { useContext, useLayoutEffect, useEffect, useRef, useState } from 'react';
import type { PlannerOrder, SuperCommand } from '@trine/core';
import type { TrineClient } from '@/lib/client.ts';
import { SuperWorkspace, type CenterFilter, type FileTarget, type HistoryPosition, type SuperSnapshot } from '@/lib/super-agent.ts';
import type { Panel } from './WorkspaceFrame.tsx';
export interface Props {
  machineId: string;
  client: TrineClient;
  online: boolean;
  enabled: boolean;
}

type CheckedTurn = { type: 'checked.turn'; turn: Extract<SuperCommand['action'], {type:'task.create'}>;
  label: string; order: PlannerOrder; changed(engine?: PlannerOrder[number]): void };
export type Action = SuperCommand['action'] | CheckedTurn | { type: 'live.decide'; ticket: string; allow: boolean };
type Run = (selected?: string, action?: Action, report?: FileTarget | null, position?: HistoryPosition, loaded?: (next: SuperSnapshot) => void) => void;

export function useWorkspace({ client, machineId, online, enabled }: Props, settings: boolean, standalone = true) {
  const pages = useContext(ReadingContext);
  // Reopen on a grant change even if the machine switch stayed on.
  const pairedChat = client.machine(machineId)?.info?.superAgent?.pairedChat;
  const [page] = useState<ReadingState>(() => (!settings && pages?.get(machineId)) || { drafts: {}, offsets: {} });
  const session = useRef<SuperWorkspace | null>(null);
  const reader = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<SuperSnapshot>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [develop, setDevelop] = useState(false);
  const [panel, show] = useState<Panel>();
  const centerPage = useRef<{ index: number; filter: CenterFilter } | undefined>(undefined);
  const [filter, setFilter] = useState<CenterFilter>('');
  const [taskId, setTaskId] = useState('');
  const send = useRef<HTMLButtonElement>(null);
  const [inputs, setInputs] = useState<NonNullable<ReadingState['inputs']>>(page.inputs ?? {});
  useLayoutEffect(() => { page.inputs = inputs; }, [page, inputs]);
  const [drafts, setDrafts] = useState(page.drafts);
  const [model, setModel] = useState('');
  const [project, setProject] = useState('');
  const [reportRequest, setReportRequest] = useState<{ candidate: string; taskId?: string; text?: string }>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [draftError, setDraftError] = useState('');
  const [revising, setRevising] = useState('');
  const reportPanel = useRef<HTMLDivElement>(null);
  const [references, setReferences] = useState(false);
  const resumeChat = client.machine(machineId)?.info?.superAgent?.nativeChat;
  const selected = useRef(page.selected ?? ((standalone && !resumeChat) || settings ? '' : undefined));
  const run = useRef<Run>(() => {});

  useLayoutEffect(() => {
    page.drafts = drafts;
  }, [page, drafts]);

  useLayoutEffect(() => {
    const container = reader.current;
    if (!container || !state?.selected) return;
    const anchor = page.anchors?.[state.selected];
    const row = anchor && container.querySelector<HTMLElement>(`[data-cursor="${anchor.cursor}"]`);
    if (anchor && row) {
      container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    } else {
      container.scrollTop = page.offsets[state.selected] ?? container.scrollHeight;
    }
  }, [page, state?.selected, state?.history?.position.before, state?.messages.at(-1)?.cursor, state?.tasks.length]);

  const reportId = reportRequest?.taskId;
  const reportText =
    reportRequest?.text ?? (reportId && state?.messages.find((m) => m.reply?.taskId === reportId)?.text);
  const reportTask = reportId ? state?.tasks.find((t) => t.id === reportId) : undefined;
  const reportPending =
    !!reportId &&
    !reportText &&
    (!reportTask ||
      reportTask.status === 'queued' ||
      reportTask.status === 'running' ||
      reportTask.reason === 'answered');

  useEffect(() => {
    const processing = state?.tasks.some((t) => t.status === 'queued' || t.status === 'running');
    if ((!reportPending && !processing) || busy || !online || !state?.enabled) return;
    // Read the existing task again. Never resubmit the recovery command.
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') run.current();
    }, 1400);
    return () => clearTimeout(timer);
  }, [reportPending, busy, online, state]);

  useLayoutEffect(() => {
    reportPanel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [reportRequest?.candidate, reportText]);

  useEffect(() => {
    setReportRequest(undefined);
    function reset() {
      setDraftError('');
      setRevising('');
      if (!settings || !enabled) pages?.delete(machineId);
      page.offsets = {};
      page.nativeDrafts = {};
      page.nativeControls = {};
      page.positions = {};
      page.anchors = {};
      page.newer = {};
      page.generation = undefined;
      page.selected = selected.current = undefined;
      setReportRequest(undefined);
      setFilter('');
      setDevelop(false);
      centerPage.current = undefined;
      show(undefined);
      setDrafts({});
      setInputs({});
    }
    setState(undefined);
    setDevelop(false);
    setProject('');
    setModel('');
    if (!enabled) reset();
    setError('');
    if (!online) return;
    const workspace = new SuperWorkspace(client, machineId);
    session.current = workspace;
    let disposed = false;
    let pending = false;
    let target: FileTarget | undefined;
    async function refresh(id = selected.current, action?: Action, report?: FileTarget | null, position?: HistoryPosition, loaded?: (next: SuperSnapshot) => void) {
      if (disposed || pending) return;
      const original = page.drafts[id ?? ''] ?? '';
      pending = true;
      setBusy(true);
      try {
        if (action?.type === 'checked.turn') {
          const { turn, order, label, changed } = action;
          const engine = await workspace.previousPlanner(turn.conversationId, turn.projectId, turn.environmentRevision, label);
          if (disposed) return;
          const preferred = engine && order.includes(engine) ? engine : undefined;
          if (Array.isArray(turn.orchestrate) && (preferred ?? order[0]) !== turn.orchestrate[0]) {
            changed(preferred);
            setDraftError('更早记录中的主控与当前顺序不同，已更新下方顺序。请核对后发送。');
            return;
          }
          action = turn;
        }
        if (action?.type === 'live.decide') {
          await workspace.decide(action.ticket, action.allow);
        } else if (action) {
          // Move the draft as soon as creation is acknowledged. A failed second
          // command must not cause another topic to be created on retry.
          if (
            (action.type === 'message.append' || action.type === 'task.create' || action.type === 'task.link') &&
            !action.conversationId
          ) {
            const text =
              action.type === 'message.append'
                ? action.text
                : action.type === 'task.link'
                  ? '关联任务 ' + action.taskId.slice(0, 8)
                  : action.goal;
            const title = Array.from(text.replace(/\s+/g, ' ')).slice(0, 48).join('');
            const created = await workspace.command({ type: 'conversation.create', title });
            if (!created) throw Error('未收到话题编号，请刷新核对');
            page.selected = selected.current = id = created;
            page.drafts = { ...page.drafts, [created]: page.drafts[''] ?? '', '': '' };
            if (disposed) return;
            setDrafts(page.drafts);
            setInputs(old => ({ ...old, [created]: old[''] ?? [], '': [] }));
            action = { ...action, conversationId: created };
          }
          const reading =
            action.type === 'task.create' && action.source?.operation === 'recover' ? action.goal : undefined;
          if (reading) setReportRequest({ candidate: reading });
          const result = await workspace.command(action);
          if (disposed) return;
          if (reading) setReportRequest({ candidate: reading, taskId: result });
          if (action.type === 'task.link') {
            setFilter('');
            centerPage.current = undefined;
            show(undefined);
          }
          if (action.type === 'conversation.create') {
            id = result;
            setProject('');
            setModel('');
            setFilter('');
            setDevelop(false);
            centerPage.current = undefined;
            show(undefined);
          } else if (action.type === 'message.append' || action.type === 'task.create') {
            if (action.type === 'task.create') setModel('');
            if (action.type !== 'task.create' || !action.source || action.source.operation === 'develop') {
              setDraftError('');
              setRevising('');
              setDevelop(false);
              const sent = action.conversationId;
              delete page.offsets[sent];
              if (page.anchors) delete page.anchors[sent];
              if (page.positions) delete page.positions[sent];
              if (page.newer) delete page.newer[sent];
              if (action.type === 'task.create' && action.inputs) {
                const attached = action.inputs;
                setInputs(old => ({ ...old, [sent]: (old[sent] ?? []).filter(d => !attached.includes(d.input)) }));
              }
              // A refresh or receipt must never erase a newer edit.
              setDrafts((old) => old[sent] === original ? { ...old, [sent]: '' } : old);
            }
          }
        }
        if (report !== undefined) target = report ?? undefined;
        const previous = page.positions?.[id ?? ''];
        const next = await workspace.refresh(id, target, centerPage.current?.index, centerPage.current?.filter, position ?? previous, !!position && !action);
        if (disposed) return;
        if (next.selected && next.history && position) {
          if (position.before !== previous?.before) {
            const stack = (page.newer ??= {})[next.selected] ??= [];
            if (!position.before) stack.length = 0;
            else if (position.before === stack.at(-1)) stack.pop();
            else if (previous?.before) stack.push(previous.before);
            delete page.offsets[next.selected];
            if (page.anchors) delete page.anchors[next.selected];
          }
          (page.positions ??= {})[next.selected] = position;
        }
        if (!next.tasks.some((task) => task.fileReport !== undefined)) target = undefined;
        if (!next.enabled || (page.generation && page.generation !== workspace.generation)) reset();
        if (next.enabled) {
          page.generation = workspace.generation;
          if (!settings) pages?.set(machineId, page);
        }
        if (selected.current !== (next.selected ?? '')) {
          setDevelop(false);
          setDraftError('');
          setRevising('');
          setReportRequest(undefined);
          setReferences(false);
          setProject('');
          setModel('');
        }
        page.selected = selected.current = next.selected ?? '';
        setState(next);
        loaded?.(next);
        setError('');
      } catch (err) {
        if (!disposed) {
          target = undefined;
          setReportRequest(undefined);
          setState(undefined);
          const reason = err instanceof Error ? err.message : '同步失败，请刷新';
          setError(action ? reason + '。请刷新核对话题和任务记录，避免重复提交。' : reason);
        }
      } finally {
        pending = false;
        if (!disposed) setBusy(false);
      }
    }
    run.current = refresh;
    void refresh();
    // Keep the remote timeline current while the local composer has focus.
    const sync = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = setInterval(sync, settings ? 15000 : 5000);
    document.addEventListener('visibilitychange', sync);
    return () => {
      disposed = true;
      session.current = null;
      workspace.close();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
      run.current = () => {};
    };
  }, [client, machineId, online, enabled, pairedChat, page, pages, settings]);

  return {
    page,
    session, reader,
    state,
    error,
    busy,
    develop,
    setDevelop,
    panel,
    show,
    centerPage,
    filter,
    setFilter,
    taskId,
    setTaskId,
    send,
    inputs, setInputs,
    drafts,
    setDrafts,
    model,
    setModel,
    project,
    setProject,
    reportRequest,
    setReportRequest,
    composer,
    draftError,
    setDraftError,
    revising,
    setRevising,
    reportPanel,
    references,
    setReferences,
    run,
    reportId,
    reportText,
    reportTask,
    reportPending,
  };
}
