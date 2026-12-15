import { ProjectResults } from './ProjectResults.tsx';
import { PolicyPanel } from './PolicyPanel.tsx';
import { BriefingPanel } from './BriefingPanel.tsx';
import { suggestProject } from '../../lib/super-agent.ts';
import { ReadingContext, type ReadingState } from './SuperNavigation.tsx';
import { TaskControls } from './TaskControls.tsx';
import { useContext, useLayoutEffect, useEffect, useRef, useState } from 'react';
import type { SuperCommand } from '@trine/core';
import type { TrineClient } from '@/lib/client.ts';
import { SuperWorkspace, type FileTarget, type SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';

type Controller = NonNullable<SuperSnapshot['tasks'][number]['controller']>;

function micros(value: number | null) {
  return value === null ? '未知' : value + ' 微美元';
}

function CostSummary({ usage, calls }: { usage: NonNullable<Controller['totalUsage']>; calls: number }) {
  const { pendingCalls, unmeteredCalls, initialLimitMicros } = usage;
  return (
    <p>{calls > pendingCalls + unmeteredCalls ? <>已结算 {micros(usage.settledMicros)}</> : '尚无结算记录'}
      {pendingCalls > 0 && <> · 仍预留 {micros(usage.pendingMicros)}（{pendingCalls} 次未结算）</>}
      {unmeteredCalls > 0 && <> · 另有 {unmeteredCalls} 次费用未知</>}
      {initialLimitMicros !== null && <> · 创建时上限 {micros(initialLimitMicros)}</>}
    </p>
  );
}

function TaskUsage({ controller: { totalUsage, totalCalls, usage, calls } }: { controller: Controller }) {
  const last = usage?.last;
  return <div className="text-text-2 break-words">
    {totalUsage && totalCalls !== undefined && <>
      <p>{totalUsage.synthetic ? '模拟任务总费用' : '任务计量汇总'}（已含主控、执行和验收）</p>
      <CostSummary usage={totalUsage} calls={totalCalls} />
    </>}
    {calls > 0 && (!usage || usage.unmeteredCalls === calls ? <p>主控 token 用量和费用未知</p> : <>
      <p>模拟主控费用（含摘要和重试，不含执行和验收）</p>
      <CostSummary usage={usage} calls={calls} />
      <p>{last ? <>上次输入 {last.inputTokens} token · {last.settlement
        ? <>输出 {last.settlement.outputTokens} token · 预留 {micros(last.reservedMicros)}，实际结算 {micros(last.settlement.micros)}</>
        : <>输出未知 · 预留 {micros(last.reservedMicros)}，未结算</>}</> : '上次 token 用量和费用未知'}</p>
    </>)}
  </div>;
}

interface Props {
  machineId: string;
  client: TrineClient;
  online: boolean;
  enabled: boolean;
}

const statusLabel = { checking: '验收中', delivered: '验收通过 · 未合并', cancelled: '已取消', queued: '排队中', running: '执行中', verifying: '待验收', waiting: '等待处理' };
const tiers = { fast: '快速', standard: '标准', deep: '深度' };
const routes = { summary: '封段摘要', initial: '自动', pinned: '固定', requested: '主控请求升档', invalid_plan: '计划未通过，升档' };
const reasonLabel = {
  read_denied: '已拒绝预发布读取，重新执行需再次申请',
  read_expired: '读取授权过期或环境已变更，请核对后重新执行',
  read_unknown: '读取结果未知，已阻止重试，请在本机核对回执',
  deadline_exceeded: '已超过任务截止时间，请新建任务',
  concurrency_limit: '并发名额不足，请稍后重试或检查环境上限',
  reference_changed: '主控参考已变更，请复核后重新执行',
  budget_exhausted: '调用次数、输入或费用额度不足', model_unavailable: '主控不可用或上下文已变化',
  answered: '主控已在原话题回答，未执行任务',
  needs_clarification: '计划未确认，请查看原话题并核对要求和主控档位',
  denied: '已拒绝验收', paused: '已请求暂停', revised: '要求已修订', verification_failed: '验收未通过',
  disabled: '已停用', interrupted: '执行中断', environment_changed: '环境已变化，请核对项目和账号后新建任务', execution_failed: '执行失败',
  executor_unavailable: '本机没有通过验证的执行器',
};

export function SuperAgentSection(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">Super Agent</h2>
        <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : props.enabled ? '查看话题' : '设置'}
        </Button>
      </div>
      {expanded && <Workspace key={props.machineId} {...props} />}
    </section>
  );
}

type Action = SuperCommand['action'] | { type: 'live.decide'; ticket: string; allow: boolean };
type Run = (selected?: string, action?: Action, report?: FileTarget | null) => void;

export function Workspace({ client, machineId, online, enabled, standalone }: Props & { standalone?: boolean }) {
  const pages = useContext(ReadingContext);
  const [page] = useState<ReadingState>(() => pages?.get(machineId) ?? { title: '', drafts: {}, offsets: {} });
  const reader = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<SuperSnapshot>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [title, setTitle] = useState(page.title);
  const [drafts, setDrafts] = useState(page.drafts);
  const [model, setModel] = useState('');
  const [project, setProject] = useState('');
  const [reportRequest, setReportRequest] = useState<{ candidate: string; taskId?: string; text?: string }>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [draftError, setDraftError] = useState('');
  const [revising, setRevising] = useState('');
  const reportPanel = useRef<HTMLDivElement>(null);
  const [references, setReferences] = useState(false);
  const selected = useRef(page.selected);
  const run = useRef<Run>(() => {});

  useLayoutEffect(() => {
    page.title = title;
    page.drafts = drafts;
  }, [page, title, drafts]);

  useLayoutEffect(() => {
    if (reader.current && state?.selected) reader.current.scrollTop = page.offsets[state.selected] ?? 0;
  }, [page, state?.selected]);

  const reportId = reportRequest?.taskId;
  const reportText = reportRequest?.text ?? (reportId && state?.messages.find(m => m.reply?.taskId === reportId)?.text);
  const reportTask = reportId ? state?.tasks.find(t => t.id === reportId) : undefined;
  const reportPending = !!reportId && !reportText &&
    (!reportTask || reportTask.status === 'queued' || reportTask.status === 'running' || reportTask.reason === 'answered');

  useEffect(() => {
    const processing = state?.sourceProject && state.tasks.some(t => t.status === 'queued' || t.status === 'running');
    if ((!reportPending && !processing) || busy || !online || !state?.enabled) return;
    // Read the existing task again. Never resubmit the recovery command.
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') run.current();
    }, 2500);
    return () => clearTimeout(timer);
  }, [reportPending, busy, online, state]);

  useLayoutEffect(() => {
    reportPanel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [reportRequest?.candidate, reportText]);

  useEffect(() => {
    setReportRequest(undefined);
    function reset() {
      setDraftError(''); setRevising('');
      pages?.delete(machineId);
      page.offsets = {};
      page.generation = undefined;
      page.selected = selected.current = undefined;
      setReportRequest(undefined);
      setTitle('');
      setDrafts({});
    }
    setState(undefined);
    setProject(''); setModel('');
    if (!enabled) reset();
    setConfirm(false);
    setError('');
    if (!online) return;
    const workspace = new SuperWorkspace(client, machineId);
    let disposed = false;
    let pending = false;
    let target: FileTarget | undefined;
    async function refresh(id = selected.current, action?: Action, report?: FileTarget | null) {
      if (disposed || pending) return;
      pending = true;
      setBusy(true);
      try {
        if (action?.type === 'live.decide') {
          await workspace.decide(action.ticket, action.allow);
        } else if (action) {
          const reading = action.type === 'task.create' && action.source?.operation === 'recover';
          if (reading) setReportRequest({ candidate: action.goal });
          const result = await workspace.command(action);
          if (disposed) return;
          if (reading) setReportRequest({ candidate: action.goal, taskId: result });
          if (action.type === 'conversation.create') {
            id = result;
            setProject(''); setModel('');
            setTitle('');
          } else if (action.type === 'message.append' || action.type === 'task.create') {
            if (action.type === 'task.create') setModel('');
            if (action.type !== 'task.create' || !action.source || action.source.operation === 'develop') {
              setDraftError(''); setRevising('');
              setDrafts(old => ({ ...old, [action.conversationId]: '' }));
            }
          }
        }
        if (report !== undefined) target = report ?? undefined;
        const next = await workspace.refresh(id, target);
        if (!next.tasks.some(task => task.fileReport !== undefined)) target = undefined;
        if (disposed) return;
        if (!next.enabled || (page.generation && page.generation !== workspace.generation)) reset();
        if (next.enabled) {
          page.generation = workspace.generation;
          pages?.set(machineId, page);
        }
        if (selected.current !== next.selected) { setDraftError(''); setRevising(''); setReportRequest(undefined); setReferences(false); setProject(''); setModel(''); }
        page.selected = selected.current = next.selected;
        setState(next);
        setError('');
      } catch (err) {
        if (!disposed) {
          target = undefined;
          setReportRequest(undefined);
          setState(undefined);
          setError(err instanceof Error ? err.message : '同步失败，请刷新');
        }
      } finally {
        pending = false;
        if (!disposed) setBusy(false);
      }
    }
    run.current = refresh;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !document.activeElement?.matches('input, textarea, select')) {
        void refresh();
      }
    }, 15000);
    return () => {
      disposed = true;
      workspace.close();
      clearInterval(timer);
      run.current = () => {};
    };
  }, [client, machineId, online, enabled, page, pages]);

  if (!online) return <p className="text-text-2 text-sm">离线，重新连接后自动同步。</p>;
  const caps = client.machine(machineId)?.info?.superAgent;
  const subscription = caps?.subscriptionText;
  const automatic = caps?.automaticText;
  const paid = caps?.paidText || subscription;
  const approval = state?.mobileApproval;
  const id = state?.selected;
  const draft = id ? drafts[id] ?? '' : '';
  const suggested = !project && state?.sourceProject && state.projects.length === 1 ? state.projects[0]
    : !paid && !project && state ? suggestProject(state.projects, draft) : undefined;
  const target = suggested ?? state?.projects.find(p => p.projectId + '/' + p.revision === project);
  const source = state?.sourceProject;
  const disclosure = <p className="text-text-2 text-sm">
        发送任务后，OpenAI 和 Google 会收到本次任务正文，Anthropic 会收到正文和两份回答。使用订阅额度，CLI 可能重试。无法核实超额设置时仍会发送，可能产生额外费用。
        不附带历史消息或晨报。条件不满足时直接阻止，不再弹出审批。
      </p>;
  const goals = new Map(state?.tasks.map(t => [t.id, t.goal]));
  const visibleMessages = state?.messages.filter(m => {
    if (!source || !m.reply) return true;
    const goal = goals.get(m.reply.taskId);
    if (goal?.startsWith('[trine:develop] ')) return !m.text.startsWith('独立测试和 Claude 评审通过。') &&
      !m.text.startsWith('本地验证中断，未交付。');
    return !goal?.startsWith('[trine:');
  }) ?? [];
  const visibleCursors = new Set(visibleMessages.map(m => m.cursor));
  const TopicForm = source && id ? 'details' : 'div';
  const Secondary = source ? 'details' : 'div';
  function local(candidate: string, operation: 'recover' | 'accept') {
    if (id && target && source && state) run.current(id, { type: 'task.create',
      conversationId: id, projectId: target.projectId, environmentRevision: target.revision,
      expectedRevision: state.revision, goal: candidate, source: { pin: source.pin, operation } });
  }
  return (
    <>
      {automatic && !source && disclosure}
      {subscription && !automatic && <p className="text-text-2 text-sm">
        仅指定设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}批准，任务和上下文才会发送给 OpenAI（Codex）和 Google（Gemini）。
        再次批准后，Anthropic（Claude）会收到原文和两份回答。仅返回文字，使用现有订阅，超额可能收费。
      </p>}
      {caps?.paidText && <p className="text-text-2 text-sm">
        仅指定配对设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}批准，才会将任务和相关上下文发给 Anthropic。
        每项最多请求一次，按量付费，无金额硬上限。仅返回文字，取消后仍可能计费。
      </p>}
      {caps?.development && <p className="text-text-2 text-sm">
        研发模式 · 所有配对设备共享。创建或重试会并行准备实现和样本，再交给集成引擎。
        {caps.development === 'metered' ? '目标和产物可能发往已登记的服务，须在本机逐次授权，按用量计费。' : '隔离执行器使用本机资源。'}
      </p>}
      {!paid && !caps?.development && !standalone && <p className="text-text-2 text-sm">
        此开关对本机所有配对设备生效。话题、消息和任务保存在机器上，配对设备均可查看。创建任务会尝试运行本机测试执行器。记录消息不会触发执行。
      </p>}
      <div className="flex items-center gap-2">
        {!paid && !caps?.development && standalone && <span className="text-text-2 flex-1 text-xs">配对设备共享 · 仅合成执行器</span>}
        {!standalone && state && <Button variant="outline" disabled={busy} onClick={() => setConfirm(true)}>
          {state.enabled ? '停用 Super Agent' : '启用 Super Agent'}
        </Button>}
        <Button variant="ghost" disabled={busy} onClick={() => run.current()}>{busy ? '同步中…' : '刷新'}</Button>
      </div>
      {error && <p role="alert" className="text-red text-sm">{error}</p>}
      {state && <ConfirmDialog open={confirm} onOpenChange={setConfirm} destructive={state.enabled}
        title={state.enabled ? '停用 Super Agent？' : '启用 Super Agent？'}
        description={state.enabled ? '停止派发并请求中止执行，保留已有话题和任务。' : automatic ? '仅指定设备可发送任务。发送后将自动交给 OpenAI、Google 和 Anthropic。' : caps?.mobileApproval ? '此设备可以分两次批准外发，使用三家订阅额度。' : paid ? '仅登记的设备可用。每次外发均需本机批准。' : '本机所有已配对设备都能读取和修改话题与任务。'}
        busy={busy} confirmLabel={state.enabled ? '停用' : '启用'} onConfirm={() => {
          setConfirm(false);
          run.current(id, { type: 'configure', expectedRevision: state.revision, enabled: !state.enabled });
        }} />}
      {state?.enabled && <>
        {approval && <section key={approval.ticket} className="border-border rounded-xl border p-3 text-sm">
          <h3 className="font-medium">{approval.stage === 'prepare' ? '首次审批 · OpenAI 和 Google' : '交接审批 · Anthropic'}</h3>
          <p>{approval.stage === 'prepare' ? '核对两份请求。批准后将并行发送，消耗订阅额度。' :
            '两份准备请求已发送。请核对将要转交的原文和两份回答。'}超额可能收费。</p>
          <pre dir="ltr" className="my-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{approval.preview}</pre>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy} onClick={() =>
              run.current(id, { type: 'live.decide', ticket: approval.ticket, allow: false })}>拒绝</Button>
            <Button disabled={busy} onClick={() => {
              if (window.confirm(approval.stage === 'prepare' ? '确认发送给 OpenAI 和 Google？' : '确认转交给 Anthropic？'))
                run.current(id, { type: 'live.decide', ticket: approval.ticket, allow: true });
            }}>{approval.stage === 'prepare' ? '批准发送' : '批准转交'}</Button>
          </div>
        </section>}
        {(state.modelPolicy || state.briefing) && <Secondary className={source ? 'text-text-2 space-y-2 text-sm' : 'contents'}>
          {source && <summary className="cursor-pointer">模型与晨报设置</summary>}
        {state.modelPolicy && <PolicyPanel policy={state.modelPolicy} busy={busy} expectedRevision={state.revision}
          send={action => run.current(id, action)} />}
        {state.briefing && <BriefingPanel source={caps?.briefSource} subscription={!!subscription} rule={state.briefing} busy={busy} expectedRevision={state.revision}
          send={action => run.current(id, action)} />}
        </Secondary>}
        {source && !id && <div className="space-y-2">
          <h2 className="text-lg font-semibold">想让 Super Agent 改什么？</h2>
          <p className="text-text-2 text-sm">先给话题起个名字，再写下要求。你可以查看修改和测试结果，原项目保持不变。</p>
        </div>}
        <TopicForm className={source && id ? 'text-sm' : 'contents'} key={id}>
          {source && id && <summary className="cursor-pointer">＋ 新建话题</summary>}
        <form className="flex gap-2" onSubmit={e => {
          e.preventDefault();
          if (title.trim()) run.current(id, { type: 'conversation.create', title: title.trim() });
        }}>
          <Input aria-label="话题名称" placeholder="话题名称" maxLength={120} value={title}
            disabled={busy} onChange={e => setTitle(e.target.value)} />
          <Button disabled={busy || !title.trim()}>新建话题</Button>
        </form>
        </TopicForm>
        {id && <>
          <select aria-label="当前话题" className="bg-surface border-border w-full rounded-lg border p-2" value={id}
            disabled={busy} onChange={e => { setProject(''); setModel(''); run.current(e.target.value); }}>
            {state.topics.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
          {caps?.development && <Button variant="outline" disabled={busy}
            onClick={() => { if (window.confirm('归档当前话题？话题会从列表隐藏，关联任务仍可从其他话题查看。'))
              run.current(id, { type: 'conversation.archive', conversationId: id, expectedRevision: state.revision }); }}>
            归档话题</Button>}
          {automatic && !!state.projectNotes?.length && <details className="text-sm">
            <summary className="cursor-pointer">项目记忆 · 最近 {state.projectNotes.length} 条</summary>
            <p className="text-text-2">跨话题可见。加入草稿会复制当前版本，之后的更正或撤回不会更改副本。</p>
            {state.projectNotes.map(note => <div key={note.cursor} className="border-border border-b py-2">
              <p className="text-text-2 break-words">
                {state.topics.find(t => t.id === note.conversationId)?.title ?? '来源话题'} · #{note.cursor} r{note.sourceRevision}
              </p>
              <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words">{note.text}</p>
              <Button size="sm" variant="outline" disabled={busy || draft.length + (draft ? 1 : 0) + note.text.length > 8192}
                onClick={() => setDrafts(old => ({ ...old, [id]: draft ? draft + '\n' + note.text : note.text }))}>
                加入草稿
              </Button>
            </div>)}
          </details>}
          {source && <>
            {state.tasks.filter(task => task.status === 'queued' || task.status === 'running' ||
              ((task.status === 'cancelled' || task.status === 'waiting') && task.reason !== 'answered')).map(task =>
              <p key={task.id} role="status" className="bg-surface-2 rounded-xl p-3 text-sm break-words">
                {task.goal.startsWith('[trine:accept]') ? '记录确认' : task.goal.startsWith('[trine:recover]') ? '读取修改' :
                  task.goal.replace(/^\[trine:develop\] /, '')} · {statusLabel[task.status]}
                {task.reason && ' · ' + reasonLabel[task.reason]}
              </p>)}
            <ProjectResults state={state} disabled={busy || !target} expanded={reportRequest?.candidate}
              panel={<div ref={reportPanel} role="region" aria-label="修改详情" className="bg-surface-2 min-w-0 rounded-lg p-3">
                {reportText ? <pre className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{reportText}</pre> :
                  <p role="status">{!reportId || reportPending ? '正在读取修改详情…' :
                    reportTask?.reason ? reasonLabel[reportTask.reason] : '未能读取详情，请刷新后重试。'}</p>}
              </div>}
              toggle={(candidate, text) => {
                if (reportRequest?.candidate === candidate) setReportRequest(undefined);
                else if (text) setReportRequest({ candidate, text });
                else local(candidate, 'recover');
              }}
              accept={candidate => local(candidate, 'accept')}
              revise={goal => {
                const prefix = goal + '\n\n补充要求：';
                const value = draft.startsWith(prefix) ? draft : prefix + draft;
                if (value.length > 8000) {
                  setDraftError('合并原要求后会超过 8000 字，请先缩短草稿。当前草稿已保留。');
                  composer.current?.focus();
                  return;
                }
                setDrafts({ ...drafts, [id]: value });
                setDraftError(''); setRevising(id);
                composer.current?.focus();
                composer.current?.scrollIntoView?.({ block: 'center' });
              }} />
          </>}
          {(!source || visibleMessages.length > 0) && <>
          {visibleMessages.some(m => m.context) && <label className="text-sm"><input type="checkbox" checked={references}
            onChange={e => setReferences(e.target.checked)} /> 仅查看本话题的项目记忆及来源版本</label>}
          <div ref={reader} key={id} onScroll={e => { page.offsets[id] = e.currentTarget.scrollTop; }}
            className="bg-surface-2 max-h-72 shrink-0 overflow-auto rounded-xl p-3 text-sm">
            {visibleMessages.length === 0 && <p className="text-text-2">还没有消息</p>}
            {visibleMessages.filter(m => !references || m.context).map(m => <div className="mb-2 whitespace-pre-wrap break-words" key={m.cursor}>
              {m.context && <span className="text-text-2">[主控参考 · {state.projects.find(p => p.projectId === m.context?.projectId)?.label ?? '项目不可用'} v{m.context.environmentRevision} · 来源 #{m.cursor} r{m.context.sourceRevision}] </span>}
              {m.reply && <span className="text-text-2">[主控{m.reply.type === 'answer' ? '回答' : '提问'} · {
                goals.get(m.reply.taskId)?.replace(/^\[trine:develop\] /, '').slice(0, 48) ?? '关联任务'}] </span>}
              {m.text}
              {m.context && !m.context.withdrawn && <ReferenceControls key={m.context.sourceRevision}
                text={m.text} copyOnly={automatic} busy={busy} send={action => run.current(id, action)}
                source={{ conversationId: id, source: m.cursor, sourceRevision: m.context.sourceRevision, expectedRevision: state.revision }} />}
            </div>)}
          </div>
          </>}
          <Secondary className={source ? 'space-y-2 text-sm' : 'contents'}>
          {source && <summary className="text-text-2 cursor-pointer">任务记录与技术信息（{state.tasks.length}）</summary>}
          {source && state.messages.filter(m => !visibleCursors.has(m.cursor)).map(m =>
            <pre key={m.cursor} className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{m.text}</pre>)}
          {state.tasks.map(task => (
            <article key={task.id} className="border-border flex flex-col gap-2 rounded-xl border p-3 text-sm">
              <h3 className="font-medium break-words">{task.goal}</h3>
              {subscription && !automatic && <p className="text-text-2">每项最多三个引擎各调用一次，交接需单独批准。</p>}
              {!subscription && task.controller && <p className="text-text-2 break-words">
                {paid ? '文本请求' : '主控'}{task.controller.pin ? '固定为 ' + task.controller.pin : '自动选择'} · {paid ? '已预留' : '已调用'} {task.controller.calls} 次
                {task.controller.totalCalls !== undefined && <> · 含执行和验收共 {task.controller.totalCalls} 次</>}
                {task.controller.maxConcurrent !== undefined && <> · 创建时并发上限 {task.controller.maxConcurrent}</>}
                {task.controller.deadline !== undefined && <> · 截止于 {new Date(task.controller.deadline).toLocaleString()}</>}
                {task.controller.last && <> · 上次{tiers[task.controller.last.tier]}档 {task.controller.last.model}（{task.controller.last.version ?? '版本未知'}）
                  （{routes[task.controller.last.reason]}）· 输入 {task.controller.last.used}/{task.controller.last.budget} 字节</>}
              </p>}
              {!paid && task.controller && <TaskUsage controller={task.controller} />}
              <p>{statusLabel[task.status]}{task.reason && ' · ' + reasonLabel[task.reason]}</p>
              {!paid && <p className="text-text-2">{task.evidence.candidate ? '已有候选结果' : '暂无候选结果'}{!task.evidence.independent && task.status !== 'cancelled' && ' · 尚无通过的验收报告'}</p>}
              <p className="text-text-2">关联 {task.conversationIds.length} 个话题 · {state.projects.find(p => p.projectId === task.projectId)?.label ?? '项目不可用'} · 环境版本 {task.environmentRevision}</p>
              {paid && task.status === 'running' && <Button variant="outline" disabled={busy}
                onClick={() => run.current(id, { type: 'task.cancel', taskId: task.id,
                  taskRevision: task.taskRevision, expectedRevision: state.revision })}>取消文本请求</Button>}
              {!paid && state.liveActions?.filter(item => item.taskId === task.id).map(item =>
                <div key={item.ticket} className="my-2 space-y-2 rounded-lg border p-3 break-words">
                  <strong>{item.action === 'staging.read' ? '申请读取预发布资源' : '模拟提交审批'}</strong>
                  <p>账号 {item.account} · 目标 {item.target}</p>
                  <p>变更 {item.change}</p><p>影响 {item.impact}</p>
                  <p className="break-all text-xs">候选 SHA-256 {item.candidate}</p>
                  <p>仅限此次 · {new Date(item.expires).toLocaleTimeString()} 失效</p>
                  <div className="flex flex-wrap gap-2">
                    {[false, true].map(allow => <Button key={String(allow)} variant="outline"
                      disabled={busy || Date.now() >= item.expires}
                      onClick={() => run.current(id, { type: 'live.decide', ticket: item.ticket, allow })}>
                      {allow ? '允许一次' : '拒绝'}</Button>)}
                  </div>
                </div>)}
              {!paid && <TaskControls key={task.taskRevision} task={task} development={!!caps?.development} revision={state.revision} busy={busy}
                toggleReport={caps?.fileReport ? () => run.current(id, undefined, task.fileReport === undefined
                  ? { id: task.id, taskRevision: task.taskRevision } : null) : undefined}
                send={action => run.current(id, action)} />}
              <select aria-label="关联到其他话题" className="bg-surface border-border rounded-lg border p-2" value=""
                disabled={busy} onChange={e => run.current(id, { type: 'task.link', taskId: task.id, conversationId: e.target.value })}>
                <option value="" disabled>关联到其他话题…</option>
                {state.topics.filter(t => !task.conversationIds.includes(t.id)).map(t =>
                  <option key={t.id} value={t.id}>{t.title}</option>)}
              </select>
            </article>
          ))}
          </Secondary>
          <div className={standalone ? 'bg-surface flex min-w-0 shrink-0 flex-col gap-2 rounded-xl p-3' : 'contents'}>
          {source && <label className="font-medium" htmlFor="source-goal">{revising === id ? '补充修改要求' : '描述你的需求'}</label>}
          {revising === id && <p className="text-text-2 text-sm">会从原项目重新生成，不会接着上一版改。请保留所有要求，检查后再发送。</p>}
          {draftError && <p role="alert" className="text-red text-sm">{draftError}</p>}
          <textarea ref={composer} id={source ? 'source-goal' : undefined} className="bg-surface border-border rounded-lg border p-3 text-base sm:text-sm" aria-label="话题消息" rows={3}
            maxLength={8192} value={draft} placeholder={source ? '例如：修复加法结果错误，并补上测试' : '记录消息或描述任务'} disabled={busy && !source} readOnly={busy && !!source}
            onChange={e => { setDraftError(''); setDrafts({ ...drafts, [id]: e.target.value }); }} />
              {state.sourceProject && <div className="flex w-full flex-col gap-2 text-sm">
                <p>{target?.label} · v{target?.revision} · 需求和以下文件会发给 Codex、Gemini 和 Claude。Claude 还会收到修改供评审。原项目不变。</p>
                <p className="break-all">{state.sourceProject.files.join(' · ')}</p>
                <p className="text-text-2 text-xs leading-relaxed">将自动发送，不再审批。使用订阅额度，可能重试。无法核实超额设置时仍会发送，可能产生额外费用。不附带历史消息或晨报。</p>
                <Button disabled={busy || !target || !draft.trim() || draft.trim().length > 8000}
                  onClick={() => target && state.sourceProject && run.current(id, { type: 'task.create',
                    conversationId: id, projectId: target.projectId, environmentRevision: target.revision,
                    expectedRevision: state.revision, goal: draft.trim(), source: { pin: state.sourceProject.pin, operation: 'develop' } })}>
                  发送源码并开始修改
                </Button>
                {draft.trim().length > 8000 && <p role="alert">请将需求缩短到 8000 字以内。</p>}
              </div>}
          <Secondary className={source ? 'space-y-2 text-sm' : 'contents'}>
            {source && <summary className="text-text-2 cursor-pointer">仅提问或保存文字</summary>}
            {source && disclosure}
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || !draft.trim()} onClick={() =>
              run.current(id, { type: 'message.append', conversationId: id, text: draft.trim() })}>记录消息</Button>
            {state.projects.length > 0 && <>
              {suggested && <span>匹配到 {suggested.label} · v{suggested.revision}，创建前请核对</span>}
              <select aria-label="任务项目" className="bg-surface border-border max-w-full rounded-lg border px-2" value={target ? target.projectId + '/' + target.revision : ''}
                disabled={busy} onChange={e => { setProject(e.target.value); setModel(''); }}>
                <option value="">选择项目</option>
                {state.projects.map(p => <option key={p.projectId} value={p.projectId + '/' + p.revision}>{p.label} · v{p.revision}</option>)}
              </select>
              {target?.models && <Button variant="outline" disabled={busy || !draft.trim()} onClick={() =>
                run.current(id, { type: 'message.append', conversationId: id, text: draft.trim(),
                  context: { projectId: target.projectId, environmentRevision: target.revision, expectedRevision: state.revision } })}>
                {automatic ? '保存为跨话题项目记忆' : '记录为本话题的项目主控参考'}
              </Button>}
              {target && (target.models || model) && <select aria-label="任务主控" value={model} disabled={busy}
                className="bg-surface border-border max-w-full rounded-lg border px-2" onChange={e => setModel(e.target.value)}>
                <option value="">自动选择主控</option>
                {model && !target.models?.some(m => m.id === model) && <option disabled value={model}>{model} 已下架</option>}
                {target.models?.map(m => <option key={m.id} value={m.id}>{tiers[m.tier]} · {m.id}</option>)}
              </select>}
              <Button variant="outline" disabled={busy || !target || !draft.trim() || (!!model && !target.models?.some(m => m.id === model))} onClick={() => target &&
                run.current(id, { type: 'task.create', conversationId: id, projectId: target.projectId,
                  ...(model ? { model } : target.models ? { requireController: true } : {}), environmentRevision: target.revision, expectedRevision: state.revision, goal: draft.trim() })}>{source ? '仅发送文字给三个引擎' : automatic ? '发送给三个引擎' : '创建任务'}</Button>
            </>}
          </div>
          </Secondary>
          </div>
        </>}
      </>}
    </>
  );
}

function ReferenceControls({ text, busy, source, send, copyOnly }: {
  copyOnly?: boolean;
  text: string; busy: boolean; send(action: Action): void;
  source: Omit<Extract<Action, { type: 'message.withdraw' }>, 'type'>;
}) {
  const [mode, setMode] = useState<'correct' | 'withdraw'>();
  const [value, setValue] = useState(text);
  if (!mode) return <span className="ml-2 inline-flex gap-2">
    <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode('correct')}>更正</Button>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode('withdraw')}>撤回</Button>
  </span>;
  return <div className="mt-2 flex flex-col gap-2">
    {mode === 'correct' && <textarea className="bg-surface rounded-lg p-2" aria-label="更正主控参考"
      maxLength={8192} value={value} disabled={busy} onChange={e => setValue(e.target.value)} />}
    <p>{copyOnly ? '已复制到草稿或已发送的内容不会随之更改。' : '引用此版本的任务将暂停，候选和验收结果将失效。'}</p>
    <div className="flex gap-2">
      <Button size="sm" disabled={busy || (mode === 'correct' && (!value.trim() || value.trim() === text))}
        onClick={() => send(mode === 'correct' ? { type: 'message.correct', ...source, text: value.trim() }
          : { type: 'message.withdraw', ...source })}>{mode === 'correct' ? '确认更正' : '确认撤回'}</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => { setMode(undefined); setValue(text); }}>取消</Button>
    </div>
  </div>;
}
