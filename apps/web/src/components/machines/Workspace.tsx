import { TaskSheet } from '@/components/long-task/TaskSheet.tsx';
import { reviewDraft } from '@/components/long-task/task-spec.ts';
import { TopicTask } from '@/components/long-task/TopicTask.tsx';
import { projectRequest } from './project-request.ts';
import { Markdown } from '@/components/chat/Markdown.tsx';
import { lazy, Suspense } from 'react';
import { plannerLabels, PlannerSettings } from './PlannerSettings.tsx';
import { matterLabel, textRoute, type PlannerOrder } from '@trine/core/protocol';
import { runningSteps, TaskWorkflow } from './TaskWorkflow.tsx';
import { prepareInputs } from './super-inputs.ts';
import { AttachmentStrip } from '../composer/AttachmentStrip.tsx';
import { SnippetPicker } from '../composer/SnippetPicker.tsx';
import { insertSnippet } from '../composer/snippet-model.ts';
import { ArrowUp, Flag, ImagePlus, Paperclip, MessageSquareQuote, Plus, X, FolderGit2 } from 'lucide-react';
import { deliveries, ProjectResults } from './ProjectResults.tsx';
import { suggestProject, taskNumber } from '../../lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { WorkspaceFrame, type Panel } from './WorkspaceFrame.tsx';
import { useState, useRef, useLayoutEffect } from 'react';
import { WorkspaceDetail, statusLabel, reasonLabel, tiers } from './WorkspaceDetail.tsx';
import { useWorkspace, type Props, type Action } from './use-workspace.ts';

const ResourcePanel = lazy(() => import('./ResourcePanel.tsx'));

export function Workspace({
  client,
  machineId,
  online,
  enabled,
  standalone,
  name,
  width,
  back,
}: Props & { standalone?: boolean; name?: string; width?: number | null; back?(): void }) {
  const workspace = useWorkspace({ client, machineId, online, enabled }, false, !!standalone);
  const {
    page,
    reader,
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
  } = workspace;
  const [delegation, setDelegation] = useState<{
    scope: string; objective: string; page: 'new' | 'history' | { id: string };
  }>();
  const taskScope = JSON.stringify([machineId, page.generation, state?.selected]);
  useLayoutEffect(() => setDelegation(undefined), [taskScope]);
  const [creation, setCreation] = useState<{ key: string; message: string }>();
  const [creating, setCreating] = useState(false);
  const [tab, setTab] = useState('编排');
  const [pins, setPins] = useState<Record<string, PlannerOrder[number]>>({});
  const [checked, setChecked] = useState<{ key: string; engine?: PlannerOrder[number] }>();
  const [localOnly, setLocalOnly] = useState(false);
  const [defaults, setDefaults] = useState(() => client.prefs?.plannerDefaults ?? {});
  const [snippets, setSnippets] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState(false);
  const [stepTarget, setStepTarget] = useState<string>();
  const [location, setLocation] = useState<{ task: string; topic: string }>();
  useLayoutEffect(() => {
    if (stepTarget && panel === '任务详情') {
      const nodes = reader.current?.closest('.sa')?.querySelectorAll<HTMLDetailsElement>('.sa-detail details[data-step]');
      const step = Array.from(nodes ?? []).find(node => node.dataset.step === stepTarget);
      if (step) {
        step.open = true;
        step.scrollIntoView?.({ block: 'nearest' });
      }
      setStepTarget(undefined);
    }
    const pending = location;
    if (!pending || pending.topic !== state?.selected || references) return;
    const node = Array.from(reader.current?.querySelectorAll<HTMLElement>('[data-task]') ?? [])
      .find(el => el.dataset.task === pending.task);
    if (!node) return;
    setLocation(undefined);
    node.scrollIntoView?.({ block: 'center' });
    node.focus({ preventScroll: true });
  });
  if (!online)
    return (
      <div className="p-4">
        {back && <Button onClick={back}>返回会话</Button>}
        <p className="text-text-2 text-sm">离线，重新连接后自动同步。草稿保留在本页。</p>
      </div>
    );
  const caps = client.machine(machineId)?.info?.superAgent;
  const subscription = caps?.subscriptionText;
  const automatic = caps?.automaticText;
  const paid = caps?.paidText || subscription;
  const approval = state?.mobileApproval;
  const watch = state?.watches?.find(w => w.conversationId === state.selected);
  const latest = watch?.history[0];
  const report = latest && !latest.silent && latest.version === watch?.version ? latest : undefined;
  const id = state?.selected ?? '';
  const key = id || page.selected || '';
  const draft = drafts[key] ?? '';
  // 只给有完整权限的订阅工作台。模型回复仅能预填，所有权限由人重新确认。
  const canDelegate = !!(automatic && subscription && !caps?.pairedChat && !develop && client.machine(machineId)?.info?.longTasks);
  const canStartTask = canDelegate && client.machine(machineId)?.info?.longTaskStart !== false;
  function delegate(objective: string, page: 'new' | 'history' | { id: string } = 'new') {
    setSnippets(false);
    setOptions(false);
    setDelegation({ scope: taskScope, objective, page });
  }
  const intent = !develop && automatic ? projectRequest(draft) : undefined;
  async function createSpace(space: string, rest: string) {
    const session = workspace.session.current;
    if (!session || creating) return;
    setCreating(true);
    setCreation(undefined);
    try {
      const catalog = await session.resource({kind:'catalog'});
      const existing = catalog.notes?.some(note => note.startsWith(space + '/'));
      if (!existing) {
        const result = await session.resource({kind:'save', space, name:'README', version:0, text:'# ' + space});
        if (result.version !== 1) throw Error('Missing project receipt');
      }
      if (workspace.session.current !== session) return;
      setDrafts(old => old[key] === draft ? { ...old, [key]: rest } : old);
      setCreation({key, message: (existing ? '项目空间已存在，保留原文档' : '已创建项目空间') + ' · ' + space +
        (rest || files.length ? '。剩余要求和附件未发送。' : '')});
    } catch {
      if (workspace.session.current === session)
        setCreation({key, message:'创建结果未确认，草稿已保留。请在项目管理中核对 README。'});
    } finally { setCreating(false); }
  }
  const files = inputs[key] ?? [];
  const canAttach = !!(automatic && caps?.inputFiles && !develop && state?.projects.length);
  async function addFiles(list: FileList | File[]) {
    if (!list.length || !canAttach || preparing || busy) return;
    setPreparing(true);
    setDraftError('');
    try {
      const next = await prepareInputs(files, Array.from(list), client.prefs?.attachMaxCount ?? 4);
      setInputs(old => ({ ...old, [key]: next }));
      setOptions(false);
    } catch (error) {
      setDraftError(error instanceof Error ? error.message : '附件读取失败');
    } finally { setPreparing(false); }
  }
  function insert(text: string) {
    const el = composer.current;
    const next = insertSnippet(draft, el ? { start: el.selectionStart, end: el.selectionEnd } : null, text);
    if (next.text.length > 8192) return setDraftError('插入后超过 8192 字符，请先缩短消息');
    setDrafts(old => ({ ...old, [key]: next.text }));
    setDraftError('');
    setSnippets(false);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(next.caret, next.caret); });
  }
  const suggested =
    !project && automatic && state?.projects.length === 1
      ? state.projects[0]
      : !paid && !project && state
        ? suggestProject(state.projects, draft)
        : undefined;
  const target = suggested ?? state?.projects.find((p) => p.projectId + '/' + p.revision === project);
  const unbound = !project && state?.chatScope;
  const source = state?.sourceProject;
  const adaptive = automatic && caps?.adaptiveText;
  const prefKey = 'machine/' + machineId;
  const saved = caps?.plannerOrder ? defaults[prefKey] : undefined;
  const defaultOrder: PlannerOrder = saved?.order ?? ['codex'];
  const scope = JSON.stringify([machineId, page.generation, id, unbound || target?.projectId, target?.revision]);
  const pin = id && caps?.plannerOrder ? pins[scope] : undefined;

  const singleTurn = caps?.plannerOrder ? !!saved?.singleTurn : localOnly;
  function savePlanner(order: PlannerOrder, singleTurn: boolean, followMatter = saved?.followMatter) {
    if (!caps?.plannerOrder) return setLocalOnly(singleTurn);
    const plannerDefaults = { ...client.prefs?.plannerDefaults, [prefKey]: { order, singleTurn, ...(followMatter && { followMatter }) } };
    client.updatePrefs({ plannerDefaults });
    setDefaults(plannerDefaults);
  }
  const managed = automatic && caps?.orchestrate && !singleTurn;
  const amendment = automatic && !develop && draft.trim().match(/^(#T[1-9]\d*|#A[1-9]\d*\.[1-9]\d*)\s+补充[：:]\s*([\s\S]*)$/);
  const reference = amendment ? amendment[1]!.split('.') : [];
  const prior = amendment && state?.tasks.find(t => taskNumber(state, t.id) === reference[0]!.replace('#A', '#T'));
  const label = managed && !develop && caps?.matterHistory && matterLabel(prior ? prior.goal : draft);
  const previous = label && state && saved?.followMatter && !pin
    ? previousPlanner(state, label, unbound || target?.projectId, target?.revision) : undefined;
  // A named matter may prefer a configured engine. Never add recipients.
  const plannerKey = JSON.stringify([scope,label]);
  const known = !pin && saved?.followMatter && checked?.key === plannerKey ? checked.engine : previous;
  const sticky = known && defaultOrder.includes(known) ? known : undefined;
  const order: PlannerOrder = pin ? [pin] : sticky
    ? [sticky, ...defaultOrder.filter(engine => engine !== sticky)] : defaultOrder;
  const route = !managed && adaptive && draft.trim() ? textRoute(draft) : undefined;
  const running = state?.tasks.find(t => t.status === 'running');
  const branchDraft = managed && !develop && /^#A[1-9]\d*\.[1-9]\d*\s+补充[：:]/.test(draft.trim());
  const disclosure = (
    <p className="text-text-2 text-xs leading-relaxed">
      {branchDraft ? <>沿用原分工，只向指定执行者和原汇总引擎发送本条及所需交接内容。最多两次模型调用。</> : managed ? <>
        {order.map(p => plannerLabels[p]).join(' → ')} 按此顺序尝试，接手的引擎可读取本条及同话题{state?.chatScope && '同项目范围内'}{caps?.matterHistory && '同事项的'}最近三轮主 Agent 对话片段。
        按需将本条、分工和相关内容发送给 OpenAI、Google 或 Anthropic，后续步骤还会收到前一步结果。
        每条最多发起 {3 + order.length} 次模型调用。
      </> : <>
      {adaptive && '本机按本条内容选择引擎。'}
      {route === 'direct' ? '本条只发给 OpenAI（Codex）。' :
        (adaptive && !route ? '简单问答只发给 OpenAI（Codex）。协作时，' : '') +
        'OpenAI 和 Google 会收到本次任务正文，Anthropic 会收到正文和两份回答。'}
      不附带历史消息或晨报。</>}
      使用订阅额度，CLI
      可能重试。无法核实超额设置时仍会发送，可能产生额外费用。
      条件不满足时直接阻止，不再弹出审批。
    </p>
  );
  const byTask = new Map(state?.tasks.map(t => [t.id, t]));
  const reports = deliveries(state);
  const cards = new Set(source?.candidates.map(c => reports.get(c.candidate)?.cursor));
  const visibleMessages = state?.messages.filter(m => {
    if (!source || !m.reply || m.reply.invalid) return true;
    const goal = byTask.get(m.reply.taskId)?.goal;
    return !goal?.startsWith('[trine:accept]') && !goal?.startsWith('[trine:recover]');
  }) ?? [];
  const visibleCursors = new Set(visibleMessages.map((m) => m.cursor));
  function local(candidate: string, operation: 'recover' | 'accept') {
    if (id && target && source && state)
      run.current(id, {
        type: 'task.create',
        conversationId: id,
        projectId: target.projectId,
        environmentRevision: target.revision,
        expectedRevision: state.revision,
        goal: candidate,
        source: { pin: source.pin, operation },
      });
  }

  if (!state?.enabled)
    return (
      <div className="space-y-3 p-3">
        {back && <Button onClick={back}>返回会话</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => run.current()}>
          {busy ? '同步中…' : '刷新'}
        </Button>
        {error && (
          <p role="alert" className="text-red text-sm">
            {error}
          </p>
        )}
        {standalone && state && !state.enabled && <p>已停用 Super Agent。</p>}
      </div>
    );

  function openPanel(value?: Panel, index = 0, status: typeof filter = value === panel ? filter : '') {
    const center = value === '任务中心' || value === '待我处理';
    centerPage.current = center ? { index, filter: value === '待我处理' ? 'pending' : status } : undefined;
    setOptions(false);
    setFilter(status);
    if (value === '任务详情') setTab('编排');
    show(value);
    if (center) run.current();
  }
  function details(task: string) {
    setTaskId(task);
    openPanel('任务详情');
    if (state?.history) run.current(id, undefined, undefined, { ...state.history.position, locate: task });
  }
  // Creation and reply cursors share one machine event stream. Never pair
  // replies by list position, as simultaneous tasks may finish out of order.
  const lookup = !develop && managed && draft.trim().match(/^#(T|A)([1-9]\d*)(?:\.([1-9]\d*))?(?:\s*进度(?:如何)?[？?]?)?$/);
  const step = prior && reference[1] ? prior.workflow?.steps[Number(reference[1]) - 1] : undefined;
  const branch = step?.status === 'running' && (step.role === 'branchA' || step.role === 'branchB') ? step.role : undefined;
  const amended = prior && amendment ? prior.goal + '\n' + draft.trim() : '';
  const timeline = [
    ...visibleMessages.filter((m) => !references || m.context).map((message) => ({ cursor: message.cursor, message })),
    ...state.tasks.flatMap((task) => {
      if (references || (source && /^\[trine:(accept|recover)\]/.test(task.goal) && task.reason === 'answered'))
        return [];
      const created = state.activity?.get(task.id)?.find((event) => event.kind === 'task.create');
      return [{ cursor: created?.cursor ?? 0, task }];
    }),
  ].sort((a, b) => a.cursor - b.cursor);
  const results = (history: boolean, cursor?: number) => (
    <ProjectResults
      history={history}
      cursor={cursor}
      results={reports}
      state={state}
      disabled={busy || !target}
      expanded={reportRequest?.candidate}
      panel={
        <div ref={reportPanel} role="region" aria-label="修改详情" className="bg-surface-2 min-w-0 rounded-lg p-3">
          {reportText ? (
            <pre className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{reportText}</pre>
          ) : (
            <p role="status">
              {!reportId || reportPending
                ? '正在读取修改详情…'
                : reportTask?.reason
                  ? reasonLabel[reportTask.reason]
                  : '未能读取详情，请刷新后重试。'}
            </p>
          )}
        </div>
      }
      toggle={(candidate, text) => {
        if (reportRequest?.candidate === candidate) setReportRequest(undefined);
        else if (text) setReportRequest({ candidate, text });
        else local(candidate, 'recover');
      }}
      accept={(candidate) => local(candidate, 'accept')}
      revise={(goal) => {
        const prefix = goal + '\n\n补充要求：';
        const value = draft.startsWith(prefix) ? draft : prefix + draft;
        if (value.length > 8000) {
          setDraftError('合并原要求后会超过 8000 字，请先缩短草稿。当前草稿已保留。');
          composer.current?.focus();
          return;
        }
        setDrafts({ ...drafts, [id]: value });
        setDraftError('');
        setRevising(id);
        setDevelop(true);
        setOptions(false);
        composer.current?.focus();
        composer.current?.scrollIntoView?.({ block: 'center' });
      }}
    />
  );
  return (
    <WorkspaceFrame
      automatic={!!automatic}
      longTasks={canDelegate ? () => delegate('', 'history') : undefined}
      state={state}
      page={page}
      busy={busy}
      name={name}
      width={width}
      resize={(sidebarWidth) => client.updatePrefs({ sidebarWidth })}
      back={back}
      panel={panel}
      show={openPanel}
      select={(value) => run.current(value)}
      refresh={() => run.current()}
      topics={topicBefore => run.current(id, undefined, undefined, { ...state.history?.position, topicBefore })}
      detail={
        <WorkspaceDetail
          locate={(task, topic) => {
            setLocation({ task, topic });
            setReferences(false);
            openPanel();
            if (state.history) run.current(topic, undefined, undefined, { locate: task });
            else if (topic !== id) run.current(topic);
          }}
          workspace={workspace}
          state={state}
          caps={caps}
          tab={tab}
          setTab={setTab}
          openPanel={openPanel}
        />
      }
    >
      {canDelegate && delegation?.scope === taskScope && (
        <TaskSheet machineId={machineId} initialPage={delegation.page} objective={delegation.objective}
          topicId={id || undefined} close={() => setDelegation(undefined)}
          onReview={task => {
            const text = reviewDraft(task);
            const combined = draft ? draft + '\n\n' + text : text;
            setDelegation(undefined);
            if (busy || preparing || files.length || combined.length > 8192) {
              setDraftError('话题中有附件、请求在途或合并后超长。原草稿已保留，请处理后再生成复核草稿。');
              return;
            }
            setDraftError('');
            setDrafts(old => ({ ...old, [key]: combined }));
            composer.current?.focus();
          }} />
      )}
      <div
        ref={reader}
        key={id}
        onScroll={(e) => {
          const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
          if (clientHeight && scrollHeight - scrollTop - clientHeight < 2) {
            delete page.offsets[id];
            if (page.anchors) delete page.anchors[id];
            return;
          }
          const previous = page.offsets[id];
          page.offsets[id] = scrollTop;
          if (!state.history || !clientHeight) return;
          const top = e.currentTarget.getBoundingClientRect().top;
          const row = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-cursor]'))
            .find(node => node.getBoundingClientRect().bottom > top);
          if (row) (page.anchors ??= {})[id] = {
            cursor: Number(row.dataset.cursor), offset: row.getBoundingClientRect().top - top,
          };
          if (!busy && scrollTop === 0 && previous && state.history.before) {
            run.current(id, undefined, undefined, { ...state.history.position, locate: undefined, before: state.history.before });
          }
        }}
        className="min-h-0 flex-1 overflow-auto px-4 py-5"
      >
        <div className="mx-auto max-w-3xl space-y-4 [overflow-wrap:anywhere]">
          {watch && (report || watch.draft) && <button className="text-brand text-left text-sm" onClick={() => openPanel('自动化')}>
            主动任务 · {watch.draft ? '试跑待确认' : watch.active?.plan.goal + ' · ' + report?.summary + (watch.status === 'paused' ? '（已暂停）' : watch.status === 'stopped' ? '（已停止）' : '')}
          </button>}
          {approval && (
            <section key={approval.ticket} className="border-border rounded-xl border p-3 text-sm">
              <h3 className="font-medium">
                {approval.stage === 'prepare' ? '首次审批 · OpenAI 和 Google' : '交接审批 · Anthropic'}
              </h3>
              <p>
                {approval.stage === 'prepare'
                  ? '核对两份请求。批准后将并行发送，消耗订阅额度。'
                  : '两份准备请求已发送。请核对将要转交的原文和两份回答。'}
                超额可能收费。
              </p>
              <pre dir="ltr" className="my-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
                {approval.preview}
              </pre>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => run.current(id, { type: 'live.decide', ticket: approval.ticket, allow: false })}
                >
                  拒绝
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        approval.stage === 'prepare' ? '确认发送给 OpenAI 和 Google？' : '确认转交给 Anthropic？',
                      )
                    )
                      run.current(id, { type: 'live.decide', ticket: approval.ticket, allow: true });
                  }}
                >
                  {approval.stage === 'prepare' ? '批准发送' : '批准转交'}
                </Button>
              </div>
            </section>
          )}

          {!id && (
            <div className="mt-[12vh] space-y-2 text-center">
              <img src="/icon.svg" width="44" alt="" className="mx-auto mb-4" />
              <h2 className="text-2xl font-semibold">今天想做什么？</h2>
            </div>
          )}
          {id && (
            <>
              {caps?.development && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('归档当前话题？话题会从列表隐藏，关联任务仍可从其他话题查看。'))
                      run.current(id, {
                        type: 'conversation.archive',
                        conversationId: id,
                        expectedRevision: state.revision,
                      });
                  }}
                >
                  归档话题
                </Button>
              )}
              {references && (
                <button className="text-brand" onClick={() => setReferences(false)}>
                  已筛选项目记忆 · 显示全部消息
                </button>
              )}
              {state.history?.before && (
                <button className="text-brand" disabled={busy} onClick={() =>
                  run.current(id, undefined, undefined, { ...state.history?.position, locate: undefined, before: state.history?.before })}>
                  查看更早记录
                </button>
              )}
              {state.history?.position.before && (
                <button className="text-brand ml-3" disabled={busy} onClick={() =>
                  run.current(id, undefined, undefined, { topicBefore: state.history?.position.topicBefore })}>
                  回到最新
                </button>
              )}
              {timeline.map((item, index) => {
                if ('task' in item) {
                  const { task } = item;
                  return (
                    <button
                      key={task.id}
                      data-task={task.id}
                      data-cursor={item.cursor}
                      className="bg-surface-2 ml-auto block max-w-[90%] rounded-2xl px-4 py-3 text-left whitespace-pre-wrap"
                      onClick={() => {
                        details(task.id);
                      }}
                    >
                      {task.goal.startsWith('[trine:accept]')
                        ? '记录确认'
                        : task.goal.startsWith('[trine:recover]')
                          ? '读取修改'
                          : task.goal.replace(/^\[trine:develop\] /, '')}
                      {task.inputNames?.map((name, index) => (
                        <span key={index} className="text-text-2 mt-1 flex items-center gap-1 text-xs">
                          <Paperclip size={13} /><span className="truncate">{name}</span>
                        </span>
                      ))}
                      <span className="text-brand mt-1 block text-xs">
                        {task.conversationIds.length > 1 && '关联任务 · '}
                        {task.reason === 'answered' ? '已回复' : runningSteps(task) || statusLabel[task.status]} ·
                        {taskNumber(state, task.id)} 查看详情
                      </span>
                      {task.reason && task.reason !== 'answered' && (
                        <span className="text-text-2 text-xs">{reasonLabel[task.reason]}</span>
                      )}
                    </button>
                  );
                }
                const m = item.message;
                const previous = timeline[index - 1];
                const replyTo = m.reply?.taskId;
                const origin = replyTo ? byTask.get(replyTo) : undefined;
                const separated = replyTo && (!previous || !('task' in previous) || previous.task.id !== replyTo);
                return (
                  <div key={m.cursor} data-cursor={m.cursor} className="space-y-3">
                    {separated && replyTo && !origin && state.history && (
                      <button disabled={busy} className="text-brand text-xs" onClick={() => details(replyTo)}>查看原任务</button>
                    )}
                    {separated && replyTo && origin && (
                      <button className="text-text-2 border-brand block max-w-full truncate border-l-2 pl-2 text-left text-xs"
                        onClick={() => { details(replyTo); }}>
                        回复 · {origin.goal.replace(/^\[trine:develop\] /, '')}
                      </button>
                    )}
                    <div
                      className={
                        m.reply
                          ? 'min-w-0 leading-7'
                          : 'bg-surface-2 ml-auto max-w-[90%] rounded-2xl p-3 whitespace-pre-wrap'
                      }
                    >
                      {m.context && (
                        <span className="text-text-2">
                          [主控参考 ·{' '}
                          {state.projects.find((p) => p.projectId === m.context?.projectId)?.label ?? '项目不可用'} v
                          {m.context.environmentRevision} · 来源 #{m.cursor} r{m.context.sourceRevision}]{' '}
                        </span>
                      )}
                      {m.reply?.invalid && <p className="text-amber">这条回复的依据已失效，请重新核对。</p>}
                      {cards.has(m.cursor) ? results(false, m.cursor) : m.reply ? (
                        <Markdown text={m.text} streaming={false} restricted />
                      ) : m.text}
                      {origin?.workflow && !m.reply?.invalid && (
                        <details className="mt-2 text-sm whitespace-normal">
                          <summary className="text-text-2 cursor-pointer py-1">
                            查看过程 · {taskNumber(state, origin.id)} · {origin.workflow.steps.length} 步
                          </summary>
                          <TaskWorkflow state={state} task={origin} />
                        </details>
                      )}
                      {canStartTask && m.reply && !m.reply.invalid && !!m.text.trim() && !cards.has(m.cursor) && (
                        <Button size="sm" variant="ghost" className="text-text-2 mt-1" disabled={busy}
                          onClick={() => delegate(m.text)}><Flag />按此回复委派长时任务</Button>
                      )}
                      {m.context && !m.context.withdrawn && !caps?.pairedChat && (
                        <ReferenceControls
                          key={m.context.sourceRevision}
                          text={m.text}
                          copyOnly={automatic}
                          busy={busy}
                          send={(action) => run.current(id, action)}
                          source={{
                            conversationId: id,
                            source: m.cursor,
                            sourceRevision: m.context.sourceRevision,
                            expectedRevision: state.revision,
                          }}
                        />
                      )}
                    </div>
                  </div>
                );
              })}

              {state.history?.position.before && (
                <button className="text-brand" disabled={busy} onClick={() => {
                  const stack = page.newer?.[id];
                  const before = stack?.at(-1);
                  run.current(id, undefined, undefined, { ...state.history?.position, locate: undefined, before });
                }}>查看较新记录</button>
              )}
              {source && options && state.messages.some((m) => !visibleCursors.has(m.cursor)) && (
                <details>
                  <summary>技术记录</summary>
                  {source &&
                    state.messages
                      .filter((m) => !visibleCursors.has(m.cursor))
                      .map((m) => (
                        <pre key={m.cursor} className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">
                          {m.text}
                        </pre>
                      ))}
                </details>
              )}
            </>
          )}
        </div>
      </div>
      <div
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
        onDrop={e => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          if (canAttach) void addFiles(e.dataTransfer.files);
          else setDraftError('当前模式不支持附件');
        }}
        className="border-border bg-surface mx-auto mb-2 flex max-h-[46%] w-[calc(100%-1.5rem)] max-w-3xl shrink-0 flex-col gap-2 overflow-y-auto rounded-2xl border p-3 shadow-sm">
        {canDelegate && id && (
          <TopicTask machineId={machineId} topicId={id} open={id => delegate('', { id })} />
        )}
        {caps?.pairedChat && !develop && (
          <details className="text-text-2 text-sm">
            <summary className="cursor-pointer">项目管理 · 仅聊天权限</summary>
            <p>发送创建请求后，在有完整权限的设备打开同一话题即可创建。此设备无法读写项目文档。</p>
          </details>
        )}
        {caps?.resources && state?.enabled && workspace.session.current && !develop &&
          <Suspense fallback={null}><ResourcePanel key={machineId + '/' + page.generation + '/' + key} session={workspace.session.current}
            state={state} draft={draft}
            attach={canAttach && !busy && !preparing ? file => void addFiles([file]) : undefined} /></Suspense>}
        {subscription && !automatic && (
          <p className="text-text-2 text-sm">
            仅指定设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}批准，任务和上下文才会发送给
            OpenAI（Codex）和 Google（Gemini）。
            再次批准后，Anthropic（Claude）会收到原文和两份回答。仅返回文字，使用现有订阅，超额可能收费。
          </p>
        )}
        {caps?.paidText && (
          <p className="text-text-2 text-sm">
            仅指定配对设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}
            批准，才会将任务和相关上下文发给 Anthropic。
            每项最多请求一次，按量付费，无金额硬上限。仅返回文字，取消后仍可能计费。
          </p>
        )}
        {caps?.development && (
          <p className="text-text-2 text-sm">
            研发模式 · 所有配对设备共享。创建或重试会并行准备实现和样本，再交给集成引擎。
            {caps.development === 'metered'
              ? '目标和产物可能发往已登记的服务，须在本机逐次授权，按用量计费。'
              : '隔离执行器使用本机资源。'}
          </p>
        )}

        {!paid && !caps?.development && <span className="text-text-2 text-xs">配对设备共享 · {state.projects.length ? '仅合成执行器' : '仅记录消息，不调用模型'}</span>}
        {revising && revising === id && develop && <p>会从原项目重新生成，请保留所有要求。</p>}
        {draftError && (
          <p role="alert" className="text-red text-sm">
            {draftError}
          </p>
        )}

        {intent && <p className="text-text-2 text-xs">{caps?.resources
          ? '发送即创建本机项目空间「' + intent.space + '」，授权设备共享。仅保存 README 标题，后续要求留在输入框。'
          : '发送仅记录创建请求到共享话题，需有完整权限的设备创建项目。'}</p>}
        {creation?.key === key && <p role="status" className="text-sm">{creation.message}</p>}
        {canAttach && <input hidden multiple type="file" ref={picker} aria-label="选择附件" onChange={e => {
          if (e.target.files) void addFiles(e.target.files);
          e.target.value = '';
        }} />}
        {preparing && <p role="status" className="text-text-2 text-xs">正在读取附件…</p>}
        {!!files.length && <>
          <AttachmentStrip drafts={files} className="shrink-0" onRetry={() => {}} onRemove={item => {
            if (!preparing) setInputs(old => ({ ...old, [key]: files.filter(f => f.id !== item) }));
          }} />
          <p className="text-text-2 text-xs">{canAttach
            ? '附件会发给本条实际调用的引擎，包括备用和子任务。图片压缩为静态 JPEG。'
            : '此模式不支持附件，请先移除。'}</p>
        </>}
        {snippets && <SnippetPicker className="static mx-0 mb-0 shrink-0 max-h-48" snippets={client.prefs?.promptSnippets ?? []} onInsert={insert} />}
        <textarea
          onPaste={e => {
            if (!e.clipboardData.files.length || !canAttach) return;
            e.preventDefault();
            void addFiles(e.clipboardData.files);
          }}
          ref={composer}
          className="min-h-8 max-h-32 resize-none text-base outline-none [field-sizing:content]"
          aria-label="话题消息"
          rows={1}
          maxLength={8192}
          value={draft}
          placeholder={develop ? '描述修改要求…' : '发消息…'}
          onKeyDown={(e) => {
            if (
              e.key !== 'Enter' ||
              e.shiftKey ||
              e.nativeEvent.isComposing ||
              e.keyCode === 229 ||
              window.innerWidth < 900
            )
              return;
            if (develop) return;
            e.preventDefault();
            if (!e.repeat) send.current?.click();
          }}
          onChange={(e) => {
            setDraftError('');
            setCreation(undefined);
            const value = e.target.value;
            // Topic creation can be acknowledged before the first task.
            const key = id || page.selected || '';
            setDrafts((old) => ({ ...old, [key]: value }));
          }}
        />

        <div className="flex flex-wrap items-center gap-2">
          {!!state.projects.length && (
            <button
              type="button"
              aria-label={develop ? '移除项目文件' : '更多操作'}
              aria-expanded={options}
              className="hover:bg-surface-2 flex size-10 shrink-0 items-center justify-center rounded-full"
              onClick={() => {
                if (develop) setDevelop(false);
                else { setSnippets(false); setOptions(!options); }
              }}
            >
              {options || develop ? <X size={19} /> : <Plus size={20} />}
            </button>
          )}
          {automatic && <>
            {canStartTask && (
              <button type="button" className="text-text-2 flex size-9 items-center justify-center"
                aria-label="委派长时任务" title="委派长时任务" disabled={busy || preparing || !!files.length}
                onClick={() => delegate(draft)}><Flag size={18} /></button>
            )}
            {canAttach && <button type="button" className="text-text-2 flex size-9 items-center justify-center"
              aria-label="添加图片或文件" disabled={busy || preparing} onClick={() => {
                if (picker.current) { picker.current.accept = ''; picker.current.click(); }
              }}><Paperclip size={18} /></button>}
            <button type="button" className="text-text-2 flex size-9 items-center justify-center"
              aria-label="常用 prompt" aria-expanded={snippets} onPointerDown={e => e.preventDefault()}
              onClick={() => { setOptions(false); setSnippets(!snippets); }}><MessageSquareQuote size={18} /></button>
          </>}
          {target && (
            <button
              type="button"
              className="text-text-2 flex min-w-0 flex-1 items-center gap-1.5 text-xs"
              onClick={() => {
                if (develop) setDevelop(false);
                else setOptions(!options);
              }}
            >
              <FolderGit2 size={15} className="shrink-0" />
              <span className="truncate">
                {unbound && !develop ? '未关联项目' : target.label}
                {develop && ' · 已选项目文件'}
              </span>
            </button>
          )}
          {(!develop || !source) && (
            <Button
              ref={send}
              className={automatic ? 'ml-auto size-10 rounded-full' : 'ml-auto'}
              aria-label={automatic ? '发送' : undefined}
              disabled={
                busy ||
                creating || preparing || (!draft.trim() && !files.length) || (!!files.length && !canAttach) ||
                (state.projects.length > 0 && (!target || (!!model && !target.models?.some((m) => m.id === model))))
              }
              onClick={() => {
                setOptions(false);
                setSnippets(false);
                if (intent) {
                  setDraftError('');
                  if (caps?.resources) void createSpace(intent.space, intent.rest);
                  else if (files.length) setDraftError('仅聊天设备无法保存项目附件，请先移除附件。');
                  else run.current(id, {type:'message.append', conversationId:id, text:draft.trim()}, undefined, undefined,
                    next => setCreation({key:next.selected ?? '', message:'已记录请求。请在有完整权限的设备上打开本话题创建项目。'}));
                  return;
                }
                if (managed && !develop && draft.trimStart().startsWith('【事项：') && !label) {
                  setDraftError(caps?.matterHistory ? '请使用完整的事项标记，名称限 1 至 48 字，例如【事项：白屏】。' : '请先升级主机以使用事项历史。');
                  return;
                }
                if (lookup && state.history) {
                  const number = Number(lookup[2]);
                  if (!Number.isSafeInteger(number)) return setDraftError('本话题中没有这个编号。');
                  run.current(id, undefined, undefined, { ...state.history.position, locate: number }, next => {
                    const task = next.tasks.find(t => taskNumber(next, t.id) === '#T' + number);
                    const step = lookup[3] ? task?.workflow?.steps[Number(lookup[3]) - 1] : undefined;
                    if (!task || (lookup[1] === 'A' ? !step : !!lookup[3])) {
                      setDraftError('本话题中没有这个编号。');
                      return;
                    }
                    setStepTarget(step ? '#A' + number + '.' + lookup[3] : undefined);
                    setTaskId(task.id);
                    openPanel('任务详情');
                  });
                  return;
                }
                if (lookup) {
                  const task = state.tasks.find(t => taskNumber(state, t.id) === '#T' + lookup[2]);
                  const step = lookup[3] ? task?.workflow?.steps[Number(lookup[3]) - 1] : undefined;
                  if (!task || (lookup[1] === 'A' ? !step : !!lookup[3])) {
                    setDraftError('本话题中没有这个编号。');
                    return;
                  }
                  setStepTarget(step ? '#A' + lookup[2] + '.' + lookup[3] : undefined);
                  setTaskId(task.id);
                  openPanel('任务详情');
                  return;
                }
                if (automatic && !develop && !amendment && /^#[TA]\d.*?\s+补充[：:]/.test(draft.trim())) {
                  setDraftError('请使用单个任务编号，例如 #T2 补充：仅在弱网下复现。');
                  return;
                }
                if (amendment && !prior && state.history) {
                  const number = Number(reference[0]!.slice(2));
                  if (!Number.isSafeInteger(number)) return setDraftError('本话题中没有这个编号。');
                  run.current(id, undefined, undefined, { ...state.history.position, locate: number }, next => {
                    const found = next.tasks.find(t => taskNumber(next,t.id) === '#T' + number);
                    setDraftError(found?.status === 'running' ? '已找到更早的在途任务，请核对后发送补充。' : '本话题中没有这个在途任务。');
                  });
                  return;
                }
                if (reference[1] && (!caps?.branchRevision || !branch || !prior || !prior.workflow?.mergeEngine || prior.inputNames?.length || files.length ||
                    !(prior.workflow?.reused || prior.workflow?.steps.some(s =>
                      s.role === (branch === 'branchA' ? 'branchB' : 'branchA') && s.status === 'returned')))) {
                  setDraftError('只能补充仍在执行的并行分支，另一支须已返回，且两次请求都不能有附件。');
                  return;
                }
                if (amendment && (!prior || !managed || prior.status !== 'running' || !prior.workflow ||
                    !prior.workflow.steps.some(s => s.status === 'running' && ['branchA','branchB','worker','refine','merge'].includes(s.role)) ||
                    prior.projectId !== (unbound || target?.projectId) || !amendment[2] || amended.length > 8192 ||
                    (draft.match(/#[TA]\d+/g)?.length ?? 0) !== 1)) {
                  setDraftError('请确认只补充一个本话题、同项目的在途主 Agent 子任务，并检查补充内容和总长度。');
                  return;
                }
                if (!state.projects.length)
                  run.current(id, { type: 'message.append', conversationId: id, text: draft.trim() });
                else if (target) {
                  const turn: Extract<Action, { type: 'task.create' }> = {
                    type: 'task.create',
                    conversationId: id,
                    projectId: unbound || target.projectId,
                    ...(model ? { model } : target.models ? { requireController: true } : {}),
                    environmentRevision: target.revision,
                    expectedRevision: state.revision,
                    ...(prior && prior.workflow && { replaces: { taskId: prior.id, attempt: prior.workflow.attempt, ...(branch && { branch }) } }),
                    goal: amended || draft.trim() || '请分析所附内容。',
                    ...(files.length && { inputs: files.map(f => f.input) }),
                    ...(managed && { orchestrate: caps?.plannerOrder ? order : true as const }),
                    ...(route === 'direct' && { directOnly: true as const }),
                  };
                  // Never query an unsent draft while typing. Check the label only
                  // on submit if the matching planner may be outside this page.
                  if (id && label && saved?.followMatter && !pin && defaultOrder.length > 1 &&
                      (state.history?.before || state.history?.position.before)) {
                    run.current(id, { type:'checked.turn', turn, label, order:defaultOrder,
                      changed: engine => setChecked({ key:plannerKey, engine }) });
                  } else run.current(id, turn);
                }
              }}
            >
              {!state.projects.length ? (
                '记录消息'
              ) : automatic ? (
                <>
                  <ArrowUp size={19} />
                  <span className="sr-only">发送</span>
                </>
              ) : (
                '创建任务'
              )}
            </Button>
          )}
        </div>
        {automatic && !develop && (
          <div className="text-text-2 text-xs leading-5">
            <button className="text-brand" onClick={() => setOptions(!options)}>
              {branchDraft ? '沿用原分工' : managed ? (sticky && !pin ? '沿用主 Agent · ' : '主 Agent · ') + order.map(p => plannerLabels[p]).join(' → ') : route === 'direct' ? 'Codex · 单引擎' : adaptive && !route ? '自动选择引擎' : 'Codex + Gemini → Claude'}
            </button>
            {branchDraft ? ' · 最多两次调用 · 可能额外收费' : managed ? ' · 最近 3 轮 · 可能额外收费' : ' · 仅本条 · 可能额外收费'}
          </div>
        )}
        {lookup && <p className="text-text-2 text-xs">查看本话题内的任务进度，不调用模型。</p>}
        {amendment && <p className="text-amber text-xs">
          {reference[1] ? (prior && prior.workflow?.mergeEngine && branch && step ?
            '只重做 ' + amendment[1] + '（' + step.engine + '），复用另一支的结果，交给 ' + prior.workflow.mergeEngine + ' 汇总。' :
            '请选择可重做的在途并行分支。') :
            '将合并原要求，重新派发 ' + amendment[1] + '。原附件不会重发。'}旧结果不再交付，已发起的调用仍可能计费。
        </p>}
        {automatic && !develop && state.tasks.some((t) => t.status === 'running' || t.status === 'queued') && (
          <p className="text-text-2 text-xs">
            {managed && running && (
              <button className="text-brand mr-2" onClick={() => { details(running.id); }}>
                {runningSteps(running) || '执行中'} · 查看进度
              </button>
            )}
            {managed && caps?.branchRevision && running?.workflow?.mergeEngine ?
              '用 #A步骤号 补充：新要求 只重做在途分支，另一支须已返回。' : managed ? '可继续追问。用 #T编号 补充：新要求 调整在途任务。' : caps?.workflow ? '可继续发送，新消息将排队。' : '可继续输入。旧版主机忙时可能拒绝新任务。'}
          </p>
        )}
        {develop && state.sourceProject && (
          <div className="flex w-full flex-col gap-2 text-sm">
            <p>
              {target?.label} · v{target?.revision} · 需求和以下文件会发给 Codex、Gemini 和 Claude。Claude
              还会收到修改供评审。原项目不变。
            </p>
            <p className="break-all">{state.sourceProject.files.join(' · ')}</p>
            <p className="text-text-2 text-xs leading-relaxed">
              将自动发送，不再审批。使用订阅额度，可能重试。无法核实超额设置时仍会发送，可能产生额外费用。不附带历史消息或晨报。
            </p>
            <Button
              disabled={busy || !target || !draft.trim() || draft.trim().length > 8000}
              onClick={() =>
                target &&
                state.sourceProject &&
                run.current(id, {
                  type: 'task.create',
                  conversationId: id,
                  projectId: target.projectId,
                  environmentRevision: target.revision,
                  expectedRevision: state.revision,
                  goal: draft.trim(),
                  source: { pin: state.sourceProject.pin, operation: 'develop' },
                })
              }
            >
              发送源码并开始修改
            </Button>
            {draft.trim().length > 8000 && <p role="alert">请将需求缩短到 8000 字以内。</p>}
          </div>
        )}

        {!!state.projects.length && !develop && (
          <div hidden={!options && !!target} className="border-border space-y-3 border-t pt-3 text-sm">
            {canAttach && <div className="space-y-2">
              <div className="flex gap-2">
                <Button variant="outline" disabled={busy || preparing} onClick={() => {
                  if (picker.current) { picker.current.accept = 'image/png,image/jpeg,image/webp,image/gif'; picker.current.click(); }
                }}><ImagePlus size={16} />图片</Button>
                <Button variant="outline" disabled={busy || preparing} onClick={() => {
                  if (picker.current) { picker.current.accept = ''; picker.current.click(); }
                }}><Paperclip size={16} />文件</Button>
              </div>
              <p className="text-text-2 text-xs">可粘贴或拖入图片和 UTF-8 文本、代码、CSV。最多 4 个，文本合计 16384 字符。</p>
            </div>}
            {source && (
              <Button
                variant="outline"
                disabled={busy || preparing || !!files.length}
                onClick={() => {
                  setOptions(false);
                  setDevelop(true);
                }}
              >
                附上项目文件并请求修改
              </Button>
            )}
            {automatic && caps?.orchestrate && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={singleTurn} onChange={e => savePlanner(defaultOrder, e.target.checked)} />
                仅发送本条，使用本地规则
              </label>
            )}
            {managed && caps?.plannerOrder && (
              <>
                {caps.matterHistory && <>
                  <p>消息开头加「【事项：白屏】」可单独接续。每次使用相同标记，只参考该事项的历史。无标记时只参考无标记的历史。</p>
                  {!pin && defaultOrder.length > 1 && <label className="flex items-center gap-2">
                    <input type="checkbox" checked={!!saved?.followMatter}
                      onChange={event => savePlanner(defaultOrder, false, event.target.checked)} />
                    同事项优先沿用上次主控，允许已配置的备用引擎先收到消息
                  </label>}
                </>}
                {!!id && <label className="flex flex-wrap items-center gap-2">
                  当前话题与项目
                  <select className="bg-surface-2 rounded-lg px-2 py-2" value={pin ?? ''}
                    onChange={event => {
                      const next = { ...pins };
                      const value = event.target.value;
                      if (value === 'codex' || value === 'gemini' || value === 'claude') next[scope] = value;
                      else delete next[scope];
                      setPins(next);
                    }}>
                    <option value="">跟随机器设置</option>
                    {Object.entries(plannerLabels).map(([engine, label]) =>
                      <option key={engine} value={engine}>固定 {label}</option>)}
                  </select>
                </label>}
                {pin ? <p>本页内固定主 Agent，额度不足时停止。子任务仍可使用其他引擎。</p>
                  : <PlannerSettings order={defaultOrder} change={next => savePlanner(next, false)} />}
              </>
            )}
            {automatic && disclosure}
            {automatic && !!state.projectNotes?.length && (
              <details className="text-sm">
                <summary className="cursor-pointer">项目记忆 · 最近 {state.projectNotes.length} 条</summary>
                <p className="text-text-2">跨话题可见。加入草稿会复制当前版本，之后的更正或撤回不会更改副本。</p>
                {state.projectNotes.map((note) => (
                  <div key={note.cursor} className="border-border border-b py-2">
                    <p className="text-text-2 break-words">
                      {state.topics.find((t) => t.id === note.conversationId)?.title ?? '来源话题'} · #{note.cursor} r
                      {note.sourceRevision}
                    </p>
                    <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words">{note.text}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || draft.length + (draft ? 1 : 0) + note.text.length > 8192}
                      onClick={() =>
                        setDrafts((old) => ({ ...old, [id]: draft ? draft + '\n' + note.text : note.text }))
                      }
                    >
                      加入草稿
                    </Button>
                  </div>
                ))}
              </details>
            )}
            {id && visibleMessages.some((m) => m.context) && (
              <label className="text-sm">
                <input type="checkbox" checked={references} onChange={(e) => setReferences(e.target.checked)} />{' '}
                仅查看本话题的项目记忆及来源版本
              </label>
            )}

            {id && source && (
              <details className="space-y-3">
                <summary>查看项目交付记录</summary>
                {results(true)}
              </details>
            )}
            {target && (
              <p className="text-text-2">
                {unbound ? '执行配置' : '关联项目'} · {target.label} · 环境 v{target.revision}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy || preparing || !!files.length || !draft.trim()}
                onClick={() => run.current(id, { type: 'message.append', conversationId: id, text: draft.trim() })}
              >
                记录消息
              </Button>
              <select
                aria-label="任务项目"
                className="bg-surface border-border max-w-full rounded-lg border px-2"
                value={state.chatScope ? project : target ? target.projectId + '/' + target.revision : ''}
                disabled={busy}
                onChange={(e) => {
                  setProject(e.target.value);
                  setModel('');
                }}
              >
                <option value="">{state.chatScope ? '未关联项目' : '选择项目'}</option>
                {state.projects.map((p) => (
                  <option key={p.projectId} value={p.projectId + '/' + p.revision}>
                    {p.label} · v{p.revision}
                  </option>
                ))}
              </select>
              {target?.models && !caps?.pairedChat && (
                <Button
                  variant="outline"
                  disabled={busy || preparing || !!files.length || !draft.trim()}
                  onClick={() =>
                    run.current(id, {
                      type: 'message.append',
                      conversationId: id,
                      text: draft.trim(),
                      context: {
                        projectId: target.projectId,
                        environmentRevision: target.revision,
                        expectedRevision: state.revision,
                      },
                    })
                  }
                >
                  {automatic ? '保存为跨话题项目记忆' : '记录为本话题的项目主控参考'}
                </Button>
              )}
              {target && (target.models || model) && (
                <select
                  aria-label="任务主控"
                  value={model}
                  disabled={busy}
                  className="bg-surface border-border max-w-full rounded-lg border px-2"
                  onChange={(e) => setModel(e.target.value)}
                >
                  <option value="">自动选择主控</option>
                  {model && !target.models?.some((m) => m.id === model) && (
                    <option disabled value={model}>
                      {model} 已下架
                    </option>
                  )}
                  {target.models?.map((m) => (
                    <option key={m.id} value={m.id}>
                      {tiers[m.tier]} · {m.id}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        )}
      </div>
    </WorkspaceFrame>
  );
}

function ReferenceControls({
  text,
  busy,
  source,
  send,
  copyOnly,
}: {
  copyOnly?: boolean;
  text: string;
  busy: boolean;
  send(action: Action): void;
  source: Omit<Extract<Action, { type: 'message.withdraw' }>, 'type'>;
}) {
  const [mode, setMode] = useState<'correct' | 'withdraw'>();
  const [value, setValue] = useState(text);
  if (!mode)
    return (
      <span className="ml-2 inline-flex gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode('correct')}>
          更正
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode('withdraw')}>
          撤回
        </Button>
      </span>
    );
  return (
    <div className="mt-2 flex flex-col gap-2">
      {mode === 'correct' && (
        <textarea
          className="bg-surface rounded-lg p-2"
          aria-label="更正主控参考"
          maxLength={8192}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <p>{copyOnly ? '已复制到草稿或已发送的内容不会随之更改。' : '引用此版本的任务将暂停，候选和验收结果将失效。'}</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy || (mode === 'correct' && (!value.trim() || value.trim() === text))}
          onClick={() =>
            send(
              mode === 'correct'
                ? { type: 'message.correct', ...source, text: value.trim() }
                : { type: 'message.withdraw', ...source },
            )
          }
        >
          {mode === 'correct' ? '确认更正' : '确认撤回'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setMode(undefined);
            setValue(text);
          }}
        >
          取消
        </Button>
      </div>
    </div>
  );
}

function previousPlanner(state: import('../../lib/super-agent.ts').SuperSnapshot,
  label: string, project: string | undefined, revision: number | undefined) {
  let latest = 0;
  let engine: PlannerOrder[number] | undefined;
  for (const task of state.tasks) {
    if (!task.workflow?.matterTopic || task.workflow.matterTopic !== state.selected ||
        task.projectId !== project || task.environmentRevision !== revision ||
        task.status === 'cancelled' || task.reason === 'revised' || matterLabel(task.goal) !== label) continue;
    const step = task.workflow.steps.find(s =>
      ['planner', 'fallback1', 'fallback2'].includes(s.role) && s.status === 'returned');
    const cursor = state.activity?.get(task.id)?.find(e => e.kind === 'task.create')?.cursor;
    if (step && step.engine !== 'local' && cursor && cursor > latest) {
      latest = cursor;
      engine = step.engine;
    }
  }
  return engine;
}
