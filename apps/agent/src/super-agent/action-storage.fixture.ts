import type { ActionStorage } from './action-ledger.ts';

// Independent volatile slot for tests that do not restart the process.
export function freshActionStorage(): ActionStorage {
  let head: string | null = null;
  return { mode: 'create', witness: {
    current: () => head,
    compareAndSwap(previous, next) {
      if (previous !== head || next === head) return false;
      head = next;
      return true;
    },
  } };
}
