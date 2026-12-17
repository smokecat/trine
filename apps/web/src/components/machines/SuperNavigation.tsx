import { createContext, useEffect, useMemo, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router';
import { useClient, useTrine } from '@/app/runtime.ts';

export interface ReadingState {
  generation?: string;
  selected?: string;
  search?: string;
  railDismissed?: boolean;
  inputs?: Record<string, import('./super-inputs.ts').InputDraft[]>;
  drafts: Record<string, string>;
  nativeDrafts?: Record<string, {
    text: string;
    controller: import('@trine/core').NativeModel;
    autoController?: boolean;
    workers?: import('@trine/core').NativeModel['engine'][];
    target?: string;
    resume: string;
    baseRun?: string;
    checking?: {commandId: string; expires: number};
  }>;
  nativeControls?: Record<string, {
    runId: string;
    version: number;
    text: string;
    action?: 'append' | 'replace' | 'rework';
    checking?: {commandId: string; expires: number};
  }>;
  positions?: Record<string, import('@/lib/super-agent.ts').HistoryPosition>;
  newer?: Record<string, number[]>;
  anchors?: Record<string, { cursor: number; offset: number }>;
  offsets: Record<string, number>;
}

export const ReadingContext = createContext<Map<string, ReadingState> | null>(null);

// Only the shell retains unsent input and reading positions between routes.
export function SuperNavigation({ children }: { children: ReactNode }) {
  const client = useClient();
  const machines = useTrine(s => s.machines);
  const pages = useMemo(() => new Map<string, ReadingState>(), [client]);
  useEffect(() => {
    for (const id of pages.keys()) {
      const capability = machines[id]?.info?.superAgent;
      if (!machines[id] || (machines[id].info && !capability?.enabled)) pages.delete(id);
    }
  }, [machines, pages]);
  return <ReadingContext value={pages}>{children}</ReadingContext>;
}

export function SuperLink({ filter }: { filter: string | null }) {
  const machines = useTrine(s => s.machines);
  const location = useLocation();
  const links = Object.values(machines).filter(machine => {
    const capability = machine.info?.superAgent;
    return (filter === null || machine.machineId === filter) && capability?.version === 1 && capability.enabled;
  }).map(machine => (
    <NavLink state={{ from: location.pathname }} key={machine.machineId} to={`/machines/${encodeURIComponent(machine.machineId)}/super`}
      className="text-text-2 hover:bg-surface min-w-0 flex-1 truncate rounded-lg px-2 py-2 text-center">
      Super Agent · {machine.name}
    </NavLink>
  ));
  if (!links.length) return null;
  return <nav aria-label="工作模式" className="bg-surface-2 mx-3 flex shrink-0 items-center rounded-xl p-1 text-sm font-medium">
    <span className="bg-surface text-brand rounded-lg px-4 py-2 shadow-sm">会话</span>
    <div className="flex min-w-0 flex-1 overflow-x-auto [&>a]:min-w-32">{links}</div>
  </nav>;
}
