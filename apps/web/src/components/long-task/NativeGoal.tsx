import { useEffect, useEffectEvent, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { NativeGoalSnapshot } from '@trine/core';
import { useClient } from '@/app/runtime.ts';
import { Button } from '@/components/ui/button.tsx';
import { formatDuration } from '@/lib/format.ts';
import { goalLabels } from '@/lib/long-tasks.ts';
import { useTaskForeground, useTaskOnline } from './use-long-tasks.ts';

interface Inspection {
  machineId: string;
  sessionId: string;
  generation: number;
  request: number;
  native?: NativeGoalSnapshot | null;
  error?: string;
}

/** 只在已有会话打开新任务表单时探测。未能读取不能当作没有目标。 */
export function useNativeGoal(machineId: string, sessionId: string | undefined,
  onRead: (goal: NativeGoalSnapshot | null) => void) {
  const client = useClient();
  const online = useTaskOnline(machineId);
  const generation = client?.liveGeneration;
  const [request, setRequest] = useState(0);
  const [reading, setReading] = useState<Inspection>();
  const deliver = useEffectEvent(onRead);
  const refresh = () => setRequest(n => n + 1);
  useTaskForeground(!!sessionId && online, refresh);
  useEffect(() => {
    if (!client || !sessionId || !online || generation === undefined) {
      setReading(undefined);
      return;
    }
    let disposed = false;
    const scope = { machineId, sessionId, generation, request };
    void client.longTask(machineId, { action: 'inspect', sessionId }).then(({ native }) => {
      if (disposed) return;
      if (generation !== client.liveGeneration) { refresh(); return; }
      if (native === undefined) throw Error('此 Agent 未返回原生目标，请检查版本。');
      setReading({ ...scope, native });
      deliver(native);
    }).catch(cause => {
      if (!disposed) setReading({ ...scope, error: cause instanceof Error && cause.message ? cause.message : '暂时无法读取原生目标。' });
    });
    return () => { disposed = true; };
  }, [client, machineId, sessionId, online, generation, request]);
  const current = reading && reading.machineId === machineId && reading.sessionId === sessionId &&
    reading.generation === generation && reading.request === request ? reading : undefined;
  return {
    native: current?.native,
    ready: !sessionId || (!!client && online && current?.native !== undefined),
    error: current?.error,
    refresh,
  };
}

export function NativeGoalSummary({ goal }: { goal: NativeGoalSnapshot }) {
  return (
    <div className="border-border bg-surface-2 space-y-1.5 rounded-xl border p-3 text-[13px]" data-testid="native-goal">
      <p className="text-text font-medium">已有 Codex 原生目标 · {goalLabels[goal.status]}</p>
      <p className="text-text-2 text-xs leading-relaxed tabular">
        累计运行 {formatDuration(goal.timeUsedSeconds * 1000)} · 已用 {goal.tokensUsed.toLocaleString()} Token
        <br />原生预算 {goal.tokenBudget === null ? '未设置' : goal.tokenBudget.toLocaleString() + ' Token'}
      </p>
      <details>
        <summary className="text-brand-ink cursor-pointer py-2 text-xs pointer-coarse:min-h-11">查看原目标全文</summary>
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap">{goal.objective}</p>
      </details>
      <p className="text-amber text-xs leading-relaxed">
        关联后先暂停，保留已有用量和耗时。核对后点「恢复任务」才会按下方设置执行。其他进程占用时无法接管。
      </p>
    </div>
  );
}

export function NativeGoalReading({ inspection, changed, online }: {
  inspection: ReturnType<typeof useNativeGoal>; changed: boolean; online: boolean;
}) {
  const { native, refresh, ready, error } = inspection;
  if (!online) return <p className="text-amber text-xs">等待连接后核对现有 Codex 目标。</p>;
  if (!ready && !error) return <p className="text-text-2 text-xs" role="status">正在核对原生目标…</p>;
  return (
    <div className="space-y-1">
      {error && <p role="alert" className="text-red text-[13px]">{error} 请检查 Agent 和 Codex 版本后重试。</p>}
      {native && <NativeGoalSummary goal={native} />}
      {changed && (
        <p role="alert" className="text-amber text-xs">
          {native ? '现有目标已变化。' : '原生目标已被清除。'}请核对目标文本、约束和剩余预算再确认。
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1">
        {ready && !native && <span className="text-text-3 text-xs">本会话暂无原生目标</span>}
        <Button variant="ghost" size="sm" data-testid="task-inspect" onClick={refresh}><RefreshCw />重新核对目标</Button>
      </div>
    </div>
  );
}
