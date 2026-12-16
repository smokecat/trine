import { CircleCheck, ChevronRight, Clock3, TriangleAlert } from 'lucide-react';
import type { LongTaskSummary, LongTaskStatus } from '@trine/core';
import { formatDateTime, formatDuration, formatRelativeTime } from '@/lib/format.ts';
import { goalLabels, taskLabels } from '@/lib/long-tasks.ts';
import { cn } from '@/lib/utils.ts';

export function needsAttention(status: LongTaskStatus) {
  return ['blocked', 'limited', 'review', 'waiting'].includes(status);
}

export function TaskBadge({ task }: { task: LongTaskSummary }) {
  const caution = needsAttention(task.status);
  const success = task.status === 'passed' || task.status === 'accepted';
  const Icon = task.pendingStop || caution ? TriangleAlert : success ? CircleCheck : Clock3;
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11.5px] font-medium',
      task.pendingStop ? 'bg-red-soft text-red' : caution ? 'bg-amber-soft text-amber' :
        success ? 'bg-green-soft text-green' : 'bg-brand-soft text-brand-ink')}>
      <Icon className="size-3.5" aria-hidden />
      {task.pendingStop ? '停止未确认' : taskLabels[task.status]}
    </span>
  );
}

export function TaskStrip({ task, open, offline }: { task: LongTaskSummary; open(): void; offline: boolean }) {
  return (
    <button type="button" onClick={open} data-testid="task-strip"
      className="bg-surface border-border hover:bg-surface-2 flex min-h-11 w-full shrink-0 items-center gap-2 border-b px-3 py-1.5 text-left text-xs transition-colors min-[900px]:px-5">
      <span className="text-text-2 shrink-0 font-medium">长时任务</span>
      <TaskBadge task={task} />
      <span className="text-text-2 min-w-0 flex-1 truncate">
        {offline && '上次同步 · '}
        {needsAttention(task.status) || task.pendingStop ? task.reason : task.progress || task.title}
      </span>
      <span className="text-text-3 hidden tabular min-[600px]:inline">
        {task.turns} 轮 · {formatDuration(task.timeUsedSeconds * 1000)}
      </span>
      <ChevronRight className="text-text-3 size-4 shrink-0" aria-hidden />
    </button>
  );
}

export function TaskStatus({ task }: { task: LongTaskSummary }) {
  return (
    <section className="bg-surface-2 min-w-0 space-y-2.5 rounded-xl p-3 text-[13px]" aria-label="当前进度">
      <div className="flex flex-wrap items-center gap-2">
        <TaskBadge task={task} />
        <span className="text-text-3 text-xs">
          {task.goalStatus && 'Codex 目标' + goalLabels[task.goalStatus]}
          {task.clearedAt && '目标已清除'}{task.archivedAt && ' · 已归档'}
        </span>
      </div>
      {!!task.pendingStop && (
        <p role="alert" className="text-red font-medium">
          {task.pendingStop === 'pause' ? '暂停' : '终止'}尚未确认，底层可能仍在运行。请勿重复启动，等待 Agent 核对。
        </p>
      )}
      <h3 className="line-clamp-3 font-medium">{task.title}</h3>
      {task.reason && <p role="status" className={needsAttention(task.status) ? 'text-amber' : 'text-text-2'}>{task.reason}</p>}
      {task.progress && <p className="text-text-2 max-h-32 overflow-y-auto whitespace-pre-wrap">{task.progress}</p>}
      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div><dt className="text-text-3">累计运行</dt><dd className="mt-1 font-medium tabular">{formatDuration(task.timeUsedSeconds * 1000)}</dd></div>
        <div><dt className="text-text-3">执行轮次</dt><dd className="mt-1 font-medium tabular">{task.turns} 轮</dd></div>
        <div><dt className="text-text-3">重试 / 连败</dt><dd className="mt-1 font-medium tabular">{task.retries} / {task.failures}</dd></div>
      </dl>
      <div>
        <div className="flex flex-wrap justify-between gap-x-2 text-xs">
          <span className="text-text-3">Codex 原生目标 Token 消耗</span>
          <span className={cn('tabular', task.tokensUsed >= task.tokenBudget && 'text-amber')}>
            {task.tokensUsed.toLocaleString()} / {task.tokenBudget.toLocaleString()}
          </span>
        </div>
        <div role="progressbar" aria-label="Token 预算使用率" aria-valuetext={`已用 ${task.tokensUsed}，预算 ${task.tokenBudget}`}
          aria-valuenow={Math.min(100, Math.round(100 * task.tokensUsed / task.tokenBudget))}
          className="bg-border mt-1.5 h-1.5 overflow-hidden rounded-full">
          <div className={cn('h-full rounded-full', task.tokensUsed >= task.tokenBudget ? 'bg-amber' : 'bg-brand')}
            style={{ width: Math.min(100, 100 * task.tokensUsed / task.tokenBudget) + '%' }} />
        </div>
      </div>
      <p className="text-text-3 text-xs leading-relaxed">会话和账号总用量可能更高，达到预算后仍可能产生收尾用量。</p>
      <p className="text-text-3 text-xs leading-relaxed tabular">
        进展更新于 {formatRelativeTime(task.lastProgressAt)} · 截止 {formatDateTime(task.deadline)}
        {task.retryAt && <><br />预计 {formatDateTime(task.retryAt)} 重试</>}
      </p>
    </section>
  );
}
