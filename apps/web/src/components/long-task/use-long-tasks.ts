import { useEffect, useEffectEvent, useState } from 'react';
import type { TrineClient } from '@/lib/client.ts';
import { useClient, useTrine } from '@/app/runtime.ts';
import { timelineKey } from '@/lib/storage.ts';

/** 移动端有时恢复同一连接，不能只依赖 WebSocket 重连。 */
export function useTaskForeground(enabled: boolean, refresh: () => void) {
  const onReturn = useEffectEvent(refresh);
  useEffect(() => {
    if (!enabled) return;
    const visible = () => { if (!document.hidden) onReturn(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [enabled]);
}

/** 最近 40 项以外仅拉仍有关联目标的记录，避免整库拉取旧的验收历史。 */
async function syncSummaries(client: TrineClient, machineId: string, disposed: () => boolean) {
  const generation = client.liveGeneration;
  let { next } = await client.longTask(machineId, { action: 'list' });
  while (next !== undefined && !disposed() && client.liveGeneration === generation) {
    const older = await client.longTask(machineId, { action: 'list', before: next, heldOnly: true });
    if (older.next !== undefined && older.next >= next) return;
    next = older.next;
  }
}

/** 外壳在每代连接补拉近期摘要，已打开的旧会话额外补一次本会话的列表。 */
export function useLongTaskSync() {
  const client = useClient();
  const ids = useTrine(s => s.connection.status !== 'open' ? '' : JSON.stringify(
    Object.values(s.machines).filter(m => m.online && m.info?.longTasks).map(m => m.machineId).sort(),
  ));
  const [foreground, setForeground] = useState(0);
  useTaskForeground(!!ids && ids !== '[]', () => setForeground(value => value + 1));
  useEffect(() => {
    if (!client || !ids) return;
    let disposed = false;
    for (const id of JSON.parse(ids) as string[]) void syncSummaries(client, id, () => disposed).catch(() => {});
    return () => { disposed = true; };
  }, [client, ids, foreground]);
}

export function useLatestTask(machineId: string, sessionId: string) {
  return useTrine(s => s.longTasks[timelineKey(machineId, sessionId)]);
}

export function useTaskOnline(machineId: string) {
  return useTrine(s => s.connection.status === 'open' && s.machines[machineId]?.online === true && !!s.machines[machineId]?.info?.longTasks);
}

/** 近期列表只有 40 项，旧会话打开和手机切回前台时向 Agent 核对。 */
export function useSessionTask(machineId: string, sessionId: string, enabled: boolean) {
  const task = useLatestTask(machineId, sessionId);
  const client = useClient();
  const online = useTaskOnline(machineId);
  useEffect(() => {
    if (!client || !enabled || !online || !sessionId) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') {
        void client.longTask(machineId, { action: 'list', sessionId }).catch(() => {});
      }
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [client, enabled, online, machineId, sessionId]);
  return { task: enabled ? task : undefined, online };
}
