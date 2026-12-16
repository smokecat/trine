import type { ClientToAgentEvent, LongTaskStatus, LongTaskSummary } from '@trine/core';
import { timelineKey } from './storage.ts';

/** 只传用户发送当下看到的任务和授权版本，重试时不能取代为最新版本。 */
export type TaskBinding = NonNullable<Extract<ClientToAgentEvent, { type: 'input.send' }>['task']>;

export function sameTaskBinding(a?: TaskBinding, b?: TaskBinding): boolean {
  return a?.id === b?.id && a?.revision === b?.revision;
}

export const taskLabels: Record<LongTaskStatus, string> = {
  starting: '启动中', running: '执行中', waiting: '等待处理', retrying: '等待重试', verifying: '验收中',
  review: '待人工验收', paused: '已暂停', blocked: '需介入', limited: '已达上限',
  passed: '验收通过', accepted: '人工通过', cancelled: '已取消', stopped: '已终止',
};

export const goalLabels = {
  active: '执行中', paused: '已暂停', blocked: '受阻',
  usageLimited: '额度不足', budgetLimited: '达到预算', complete: '已报告完成',
};

export function newerTask(current: LongTaskSummary | undefined, next: LongTaskSummary): boolean {
  if (!current) return true;
  if (current.id !== next.id) return next.createdAt > current.createdAt;
  return next.revision > current.revision || (next.revision === current.revision && next.updatedAt > current.updatedAt);
}

/** 迟到的列表、历史分页和重放不能覆盖当前任务。不同机器的同名会话互不影响。 */
export function latestBySession(
  previous: Record<string, LongTaskSummary>,
  machineId: string,
  tasks: LongTaskSummary[],
): Record<string, LongTaskSummary> {
  let next = previous;
  for (const task of tasks) {
    const key = timelineKey(machineId, task.sessionId);
    if (!newerTask(next[key], task)) continue;
    if (next === previous) next = { ...previous };
    next[key] = task;
  }
  return next;
}
