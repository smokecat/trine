import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { LongTaskSummary } from '@trine/core';
import { useClient } from '@/app/runtime.ts';
import { Button } from '@/components/ui/button.tsx';
import { formatDateTime } from '@/lib/format.ts';
import { newerTask } from '@/lib/long-tasks.ts';
import { TaskBadge } from './TaskStatus.tsx';
import { useTaskForeground, useTaskOnline } from './use-long-tasks.ts';

function merge(current: LongTaskSummary[], incoming: LongTaskSummary[]) {
  const map = new Map(current.map(t => [t.id, t]));
  for (const item of incoming) if (newerTask(map.get(item.id), item)) map.set(item.id, item);
  return Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);
}

export function TaskHistory({ machineId, sessionId, topicId, open }: {
  machineId: string; sessionId?: string; topicId?: string; open(id: string): void;
}) {
  const client = useClient();
  const online = useTaskOnline(machineId);
  const [page, setPage] = useState<{ before?: number }>({});
  const [items, setItems] = useState<LongTaskSummary[]>([]);
  const [next, setNext] = useState<number>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useTaskForeground(online, () => setPage({}));

  useEffect(() => {
    if (!online) setPage({});
  }, [online]);
  useEffect(() => client?.on('event', (machine, event) => {
    if (machine !== machineId || event.type !== 'longTask.updated') return;
    const { task } = event;
    if (sessionId && sessionId !== task.sessionId) return;
    if (topicId && topicId !== task.topicId) return;
    setItems(current => merge(current, [task]));
  }), [client, machineId, sessionId, topicId]);

  useEffect(() => {
    if (!client || !online) return;
    setBusy(true);
    setError('');
    let cancelled = false;
    void client.longTask(machineId, { action: 'list', sessionId, topicId, ...page }).then(
      response => {
        if (cancelled) return;
        setItems(current => merge(current, response.tasks ?? []));
        setNext(response.next);
      },
      cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : '无法获取任务历史。'); },
    ).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [client, machineId, sessionId, topicId, online, page]);

  return (
    <section aria-label="任务历史" className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{sessionId ? '本会话' : topicId ? '当前话题' : '本机全部会话'} · 含归档</h3>
        <Button variant="ghost" size="sm" disabled={!online || busy} onClick={() => setPage({})}>刷新列表</Button>
      </div>
      {error && <p className="text-red" role="alert">{error}</p>}
      {!busy && !error && online && !items.length && <p className="text-text-2">还没有长时任务。启动后，可在这里查看进度和验收结果。</p>}
      {items.map(task => (
        <button type="button" key={task.id} onClick={() => open(task.id)}
          className="border-border hover:bg-surface-2 block w-full min-w-0 space-y-2 rounded-xl border p-3 text-left text-[13px]">
          <span className="flex items-center gap-2">
            <TaskBadge task={task} />
            <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
            <ChevronRight className="text-text-3 size-4 shrink-0" />
          </span>
          <span className="text-text-2 block truncate">{task.reason || task.progress}</span>
          <span className="text-text-3 block text-xs tabular">
            {task.archivedAt && '已归档 · '}{formatDateTime(task.createdAt)} · {task.turns} 轮 · {task.tokensUsed.toLocaleString()} Token
          </span>
        </button>
      ))}
      {busy && online && <p role="status" className="text-text-2">正在读取任务…</p>}
      {next !== undefined && <Button variant="outline" disabled={!online || busy} onClick={() => setPage({ before: next })}>查看更早任务</Button>}
    </section>
  );
}
