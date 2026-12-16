import { useEffect } from 'react';
import { useClient, useTrine } from '@/app/runtime.ts';
import { timelineKey } from '@/lib/storage.ts';

/** 外壳在每代连接补拉近期摘要，已打开的旧会话额外补一次本会话的列表。 */
export function useLongTaskSync() {
  const client = useClient();
  const ids = useTrine(s => s.connection.status !== 'open' ? '' : JSON.stringify(
    Object.values(s.machines).filter(m => m.online && m.info?.longTasks).map(m => m.machineId).sort(),
  ));
  useEffect(() => {
    if (!client || !ids) return;
    for (const id of JSON.parse(ids) as string[]) void client.longTask(id, { action: 'list' }).catch(() => {});
  }, [client, ids]);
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
