import { useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import type { LongTaskSummary } from '@trine/core';
import { useClient, useTrine } from '@/app/runtime.ts';
import { timelineKey } from '@/lib/storage.ts';
import { TaskBadge } from './TaskStatus.tsx';
import { useTaskOnline } from './use-long-tasks.ts';

/** 只跟踪本话题最近的独立任务。完整记录仍可按话题分页查询。 */
export function TopicTask({ machineId, topicId, open }: {
  machineId: string; topicId: string; open(id: string): void;
}) {
  const online = useTaskOnline(machineId);
  const client = useClient();
  const tasks = useTrine(s => s.longTasks);
  useEffect(() => {
    if (!client || !online) return;
    void client.longTask(machineId, { action: 'list', topicId }).catch(() => {});
  }, [client, online, machineId, topicId]);
  let latest: LongTaskSummary | undefined;
  for (const [key, task] of Object.entries(tasks)) {
    if (task.topicId !== topicId || task.archivedAt || key !== timelineKey(machineId, task.sessionId)) continue;
    if (!latest || task.createdAt > latest.createdAt) latest = task;
  }
  if (!latest) return null;
  const task = latest;
  return (
    <button type="button" className="bg-surface-2 flex min-h-11 items-center gap-2 rounded-xl px-2 text-xs"
      onClick={() => open(task.id)}>
      <span className="shrink-0">长时任务</span>
      <TaskBadge task={task} />
      <span className="text-text-2 min-w-0 flex-1 truncate text-left">{task.title}</span>
      <ChevronRight className="size-4 shrink-0" />
    </button>
  );
}
