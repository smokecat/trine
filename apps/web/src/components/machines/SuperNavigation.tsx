import { createContext, useEffect, useMemo, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { useClient, useTrine } from '@/app/runtime.ts';

export interface ReadingState {
  generation?: string;
  selected?: string;
  title: string;
  drafts: Record<string, string>;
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
  const links = Object.values(machines).filter(machine => {
    const capability = machine.info?.superAgent;
    return (filter === null || machine.machineId === filter) && capability?.version === 1 && capability.enabled;
  }).map(machine => (
    <NavLink key={machine.machineId} to={`/machines/${encodeURIComponent(machine.machineId)}/super`}
      className="text-brand hover:bg-surface-2 mx-3 block shrink-0 truncate rounded-lg px-2 py-3 text-sm font-medium aria-[current=page]:bg-surface-2">
      Super Agent · {machine.name}
    </NavLink>
  ));
  if (links.length < 2) return links[0] ?? null;
  return <nav aria-label="Super Agent" className="flex shrink-0 overflow-x-auto">{links}</nav>;
}
