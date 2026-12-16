import { Markdown } from '@/components/chat/Markdown.tsx';
import { lazy, Suspense } from 'react';
import { TaskWorkflow } from './TaskWorkflow.tsx';
import { PolicyPanel } from './PolicyPanel.tsx';
import { BriefingPanel } from './BriefingPanel.tsx';
import { TaskControls } from './TaskControls.tsx';
import { Button } from '@/components/ui/button.tsx';
import type { MachineInfo } from '@trine/core';
import { taskNumber, taskPageSize, type CenterFilter, type SuperSnapshot } from '@/lib/super-agent.ts';
import type { useWorkspace } from './use-workspace.ts';
import type { Panel } from './WorkspaceFrame.tsx';
const WatchPanel = lazy(() => import('./WatchPanel.tsx'));
type Controller = NonNullable<SuperSnapshot['tasks'][number]['controller']>;

function micros(value: number | null) {
  return value === null ? '未知' : value + ' 微美元';
}

function CostSummary({ usage, calls }: { usage: NonNullable<Controller['totalUsage']>; calls: number }) {
  const { pendingCalls, unmeteredCalls, initialLimitMicros } = usage;
  return (
    <p>
      {calls > pendingCalls + unmeteredCalls ? <>已结算 {micros(usage.settledMicros)}</> : '尚无结算记录'}
      {pendingCalls > 0 && (
        <>
          {' '}
          · 仍预留 {micros(usage.pendingMicros)}（{pendingCalls} 次未结算）
        </>
      )}
      {unmeteredCalls > 0 && <> · 另有 {unmeteredCalls} 次费用未知</>}
      {initialLimitMicros !== null && <> · 创建时上限 {micros(initialLimitMicros)}</>}
    </p>
  );
}

function TaskUsage({ controller: { totalUsage, totalCalls, usage, calls } }: { controller: Controller }) {
  const last = usage?.last;
  return (
    <div className="text-text-2 break-words">
      {totalUsage && totalCalls !== undefined && (
        <>
          <p>{totalUsage.synthetic ? '模拟任务总费用' : '任务计量汇总'}（已含主控、执行和验收）</p>
          <CostSummary usage={totalUsage} calls={totalCalls} />
        </>
      )}
      {calls > 0 &&
        (!usage || usage.unmeteredCalls === calls ? (
          <p>主控 token 用量和费用未知</p>
        ) : (
          <>
            <p>模拟主控费用（含摘要和重试，不含执行和验收）</p>
            <CostSummary usage={usage} calls={calls} />
            <p>
              {last ? (
                <>
                  上次输入 {last.inputTokens} token ·{' '}
                  {last.settlement ? (
                    <>
                      输出 {last.settlement.outputTokens} token · 预留 {micros(last.reservedMicros)}，实际结算{' '}
                      {micros(last.settlement.micros)}
                    </>
                  ) : (
                    <>输出未知 · 预留 {micros(last.reservedMicros)}，未结算</>
                  )}
                </>
              ) : (
                '上次 token 用量和费用未知'
              )}
            </p>
          </>
        ))}
    </div>
  );
}

export const statusLabel = {
  checking: '验收中',
  delivered: '验收通过 · 未合并',
  cancelled: '已取消',
  queued: '排队中',
  running: '执行中',
  verifying: '待验收',
  waiting: '等待处理',
};
export const tiers = { fast: '快速', standard: '标准', deep: '深度' };
const routes = {
  summary: '封段摘要',
  initial: '自动',
  pinned: '固定',
  requested: '主控请求升档',
  invalid_plan: '计划未通过，升档',
};
export const reasonLabel = {
  read_denied: '已拒绝预发布读取，重新执行需再次申请',
  read_expired: '读取授权过期或环境已变更，请核对后重新执行',
  read_unknown: '读取结果未知，已阻止重试，请在本机核对回执',
  deadline_exceeded: '已超过任务截止时间，请新建任务',
  concurrency_limit: '并发名额不足，请稍后重试或检查环境上限',
  reference_changed: '主控参考已变更，请复核后重新执行',
  budget_exhausted: '调用次数、输入或费用额度不足',
  model_unavailable: '主控不可用或上下文已变化',
  answered: '主控已在原话题回答，未执行任务',
  needs_clarification: '计划未确认，请查看原话题并核对要求和主控档位',
  denied: '已拒绝验收',
  paused: '已请求暂停',
  revised: '要求已修订',
  verification_failed: '验收未通过',
  disabled: '已停用',
  interrupted: '执行中断',
  environment_changed: '环境已变化，请核对项目和账号后新建任务',
  execution_failed: '执行失败',
  executor_unavailable: '本机没有通过验证的执行器',
};

export function WorkspaceDetail({
  locate,
  workspace,
  state,
  caps,
  tab,
  setTab,
  openPanel,
}: {
  locate(task: string, topic: string): void;
  workspace: ReturnType<typeof useWorkspace>;
  state: SuperSnapshot;
  caps: MachineInfo['superAgent'];
  tab: string;
  setTab(value: string): void;
  openPanel(value?: Panel, index?: number, filter?: CenterFilter): void;
}) {
  const { busy, run, panel, filter, taskId } = workspace;
  const id = state.selected ?? '';
  const subscription = caps?.subscriptionText;
  const automatic = caps?.automaticText;
  const paid = caps?.paidText || subscription;
  const approval = state.mobileApproval;
  const center = panel === '任务中心' || panel === '待我处理' ? state.center : undefined;
  const tasks = (center?.tasks ?? state.tasks).filter((task) => {
    if (panel === '在途任务' || (!panel && automatic)) return ['running','queued','checking','verifying'].includes(task.status);
    if (panel === '任务详情') return task.id === taskId;
    if (panel === '待我处理')
      return (
        !!task.approval ||
        state.liveActions?.some((item) => item.taskId === task.id) ||
        task.status === 'verifying' ||
        (task.status === 'waiting' && task.reason !== 'answered' && task.reason !== 'revised')
      );
    return !filter || task.status === filter;
  });
  return panel === '自动化' ? (
    <>
      {state.watches && <Suspense fallback={<p>正在读取规则…</p>}>
        <WatchPanel key={id} state={state} busy={busy} select={topic => run.current(topic)} send={action => run.current(id,action)} />
      </Suspense>}
      {state.briefing && (
        <BriefingPanel
          source={caps?.briefSource}
          subscription={!!subscription}
          rule={state.briefing}
          busy={busy}
          expectedRevision={state.revision}
          send={(action) => run.current(id, action)}
        />
      )}
    </>
  ) : panel === '模型设置' ? (
    <>
      {state.modelPolicy && (
        <PolicyPanel
          policy={state.modelPolicy}
          busy={busy}
          expectedRevision={state.revision}
          send={(action) => run.current(id, action)}
        />
      )}
    </>
  ) : (
    <>
      {center ? (
        <>
          <p className="text-text-2">
            全部话题 · {caps?.taskPage && (filter || panel === '待我处理') ? '匹配' : '共'} {center.total} 项 · 第 {center.page + 1} 页
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={busy || !center.page} onClick={() => openPanel(panel, center.page - 1)}>
              上一页
            </Button>
            <Button
              variant="outline"
              disabled={busy || (center.page + 1) * taskPageSize >= center.total}
              onClick={() => openPanel(panel, center.page + 1)}
            >
              下一页
            </Button>
            {panel === '任务中心' && (
              <select
                disabled={busy}
                aria-label={caps?.taskPage ? '筛选全部话题状态' : '筛选本页状态'}
                className="bg-surface"
                value={filter}
                onChange={(e) => openPanel(panel, caps?.taskPage ? 0 : center.page, e.target.value as CenterFilter)}
              >
                <option value="">{caps?.taskPage ? '全部状态' : '本页全部状态'}</option>
                {Object.entries(statusLabel).map(([key, value]) => (
                  <option key={key} value={key}>
                    {value}
                  </option>
                ))}
              </select>
            )}
          </div>
        </>
      ) : (
        <p className="text-text-2">当前话题 · {tasks.length} 项</p>
      )}
      {center && panel === '待我处理' && !caps?.taskPage && <p>旧版主机仅筛选本页，请翻页查看其他待办。</p>}
      {panel === '待我处理' && approval && <Button onClick={() => openPanel()}>返回对话核对外发审批</Button>}
      {panel === '在途任务' && state.history?.moreActive &&
        <Button disabled={busy} onClick={() => run.current(id, undefined, undefined,
          { ...state.history?.position, activeBefore: state.history?.moreActive })}>更早在途任务</Button>}
      {panel === '在途任务' && state.history?.position.activeBefore &&
        <Button disabled={busy} onClick={() => run.current(id, undefined, undefined,
          { ...state.history?.position, activeBefore: undefined })}>最近在途任务</Button>}
      {!tasks.length && <p>没有匹配的任务。</p>}
      {tasks
        .slice()
        .sort((a, b) => {
          if (!automatic || panel) return 0;
          return Number(b.status === 'running') - Number(a.status === 'running');
        })
        .map((task) => (
          <article key={task.id} className="border-border flex flex-col gap-2 rounded-xl border p-3 text-sm">
            <h3 className="font-medium break-words">{taskNumber(state, task.id)} {task.goal.replace(/^\[trine:develop\] /, '')}</h3>
            {!center && id && <button className="text-brand self-start" onClick={() => locate(task.id, id)}>定位到对话</button>}
            {center &&
              state.topics
                .filter((topic) => task.conversationIds.includes(topic.id))
                .map((topic) => (
                  <Button
                    key={topic.id}
                    variant="outline"
                    disabled={busy}
                    className="min-w-0"
                    onClick={() => {
                      locate(task.id, topic.id);
                    }}
                  >
                    <span className="truncate">查看话题 · {topic.title}</span>
                  </Button>
                ))}
            {panel === '任务详情' && (
              <div className="bg-surface-2 flex gap-1 rounded-xl p-1">
                {['编排', '活动', '产物'].map((label) => (
                  <button
                    key={label}
                    className="flex-1 rounded-lg py-2 aria-pressed:bg-surface aria-pressed:text-brand"
                    aria-pressed={label === tab}
                    onClick={() => setTab(label)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {panel === '任务详情' && tab === '活动' ? (
              <TaskActivity state={state} taskId={task.id} expanded />
            ) : panel === '任务详情' && tab === '产物' ? (
              <TaskArtifacts state={state} taskId={task.id} />
            ) : (
              <>
                {panel !== '任务详情' && !automatic && <TaskActivity state={state} taskId={task.id} />}
                {automatic && !center && <TaskWorkflow state={state} task={task} />}
                {subscription && !automatic && (
                  <p className="text-text-2">每项最多三个引擎各调用一次，交接需单独批准。</p>
                )}
                {!subscription && task.controller && (
                  <p className="text-text-2 break-words">
                    {paid ? '文本请求' : '主控'}
                    {task.controller.pin ? '固定为 ' + task.controller.pin : '自动选择'} · {paid ? '已预留' : '已调用'}{' '}
                    {task.controller.calls} 次
                    {task.controller.totalCalls !== undefined && <> · 含执行和验收共 {task.controller.totalCalls} 次</>}
                    {task.controller.maxConcurrent !== undefined && (
                      <> · 创建时并发上限 {task.controller.maxConcurrent}</>
                    )}
                    {task.controller.deadline !== undefined && (
                      <> · 截止于 {new Date(task.controller.deadline).toLocaleString()}</>
                    )}
                    {task.controller.last && (
                      <>
                        {' '}
                        · 上次{tiers[task.controller.last.tier]}档 {task.controller.last.model}（
                        {task.controller.last.version ?? '版本未知'}） （{routes[task.controller.last.reason]}）· 输入{' '}
                        {task.controller.last.used}/{task.controller.last.budget} 字节
                      </>
                    )}
                  </p>
                )}
                {!paid && task.controller && <TaskUsage controller={task.controller} />}
                {(!automatic || center || task.status !== 'queued') && (
                  <p>
                    {task.reason === 'answered' ? '已回复' : statusLabel[task.status]}
                    {task.reason && task.reason !== 'answered' && ' · ' + reasonLabel[task.reason]}
                  </p>
                )}
                {!paid && (
                  <p className="text-text-2">
                    {task.evidence.candidate ? '已有候选结果' : '暂无候选结果'}
                    {!task.evidence.independent && task.status !== 'cancelled' && ' · 尚无通过的验收报告'}
                  </p>
                )}
                {(!automatic || center) && (
                  <p className="text-text-2">
                    关联 {task.conversationIds.length} 个话题 ·{' '}
                    {task.projectId === state.chatScope ? '未关联项目' : state.projects.find((p) => p.projectId === task.projectId)?.label ?? '项目不可用'} · 环境版本{' '}
                    {task.environmentRevision}
                  </p>
                )}
                {paid && (task.status === 'running' || (caps?.workflow && task.status === 'queued')) && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('请求取消此任务？已发送的数据无法收回，仍可能计费。'))
                        run.current(id, {
                          type: 'task.cancel',
                          taskId: task.id,
                          taskRevision: task.taskRevision,
                          expectedRevision: state.revision,
                        });
                    }}
                  >
                    {task.status === 'queued' ? '取消排队' : '请求取消任务'}
                  </Button>
                )}
                {!paid &&
                  state.liveActions
                    ?.filter((item) => item.taskId === task.id)
                    .map((item) => (
                      <div key={item.ticket} className="my-2 space-y-2 rounded-lg border p-3 break-words">
                        <strong>{item.action === 'staging.read' ? '申请读取预发布资源' : '模拟提交审批'}</strong>
                        <p>
                          账号 {item.account} · 目标 {item.target}
                        </p>
                        <p>变更 {item.change}</p>
                        <p>影响 {item.impact}</p>
                        <p className="break-all text-xs">候选 SHA-256 {item.candidate}</p>
                        <p>仅限此次 · {new Date(item.expires).toLocaleTimeString()} 失效</p>
                        <div className="flex flex-wrap gap-2">
                          {[false, true].map((allow) => (
                            <Button
                              key={String(allow)}
                              variant="outline"
                              disabled={busy || Date.now() >= item.expires}
                              onClick={() => run.current(id, { type: 'live.decide', ticket: item.ticket, allow })}
                            >
                              {allow ? '允许一次' : '拒绝'}
                            </Button>
                          ))}
                        </div>
                      </div>
                    ))}
                {!paid && !center && (
                  <TaskControls
                    key={task.taskRevision}
                    task={task}
                    development={!!caps?.development}
                    revision={state.revision}
                    busy={busy}
                    toggleReport={
                      caps?.fileReport
                        ? () =>
                            run.current(
                              id,
                              undefined,
                              task.fileReport === undefined ? { id: task.id, taskRevision: task.taskRevision } : null,
                            )
                        : undefined
                    }
                    send={(action) => run.current(id, action)}
                  />
                )}
                {center && !id && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => run.current('', { type: 'task.link', conversationId: '', taskId: task.id })}
                  >
                    在新对话引用 · 不执行
                  </Button>
                )}
                {(!automatic || !!panel) && (
                  <select
                    aria-label="关联到其他话题"
                    className="bg-surface border-border rounded-lg border p-2"
                    value=""
                    disabled={busy}
                    onChange={(e) =>
                      run.current(id, { type: 'task.link', taskId: task.id, conversationId: e.target.value })
                    }
                  >
                    <option value="" disabled>
                      关联到其他话题…
                    </option>
                    {state.topics
                      .filter((t) => !task.conversationIds.includes(t.id))
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title}
                        </option>
                      ))}
                  </select>
                )}
              </>
            )}
          </article>
        ))}
    </>
  );
}
const activityLabels: Record<string, string> = {
  'task.create': '创建任务',
  'task.link': '关联话题',
  'task.running': '开始执行',
  'task.waiting': '等待处理',
  'task.verifying': '等待验收',
  'task.pause': '暂停或接管请求',
  'task.cancel': '取消请求',
  'task.retry': '重试',
  'task.revise': '修订要求',
  'task.request': '请求授权',
  'task.decide': '记录决策',
  'task.delivered': '交付',
  'task.step': '步骤更新',
};

function TaskArtifacts({ state, taskId }: { state: SuperSnapshot; taskId: string }) {
  const outputs = (state.artifacts ?? state.messages).filter((m) => m.reply?.taskId === taskId);
  if (!outputs.length) return <p>当前话题暂无此任务的回复。关联话题不会复制原对话的内容。</p>;
  return (
    <>
      {outputs.map((message) => (
        <div key={message.cursor}>
          <p className="text-text-2">
            {message.reply?.invalid ? '依据已失效' : '本话题回复'} · #{message.cursor}
          </p>
          <Markdown text={message.text} streaming={false} restricted />
        </div>
      ))}
    </>
  );
}

function TaskActivity({ state, taskId, expanded }: { state: SuperSnapshot; taskId: string; expanded?: boolean }) {
  const events = state.activity?.get(taskId);
  if (!events?.length) return expanded ? <p>暂无活动记录。</p> : null;
  return (
    <details open={expanded} className="text-text-2">
      <summary>活动 · {events.length}</summary>
      {events.map((event) => (
        <p key={event.cursor}>
          {new Date(event.at).toLocaleString()} · {activityLabels[event.kind] ?? event.kind}
        </p>
      ))}
    </details>
  );
}
