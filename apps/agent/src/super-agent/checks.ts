import type { CheckArchive, CheckContext, Verdict } from './check-archive.ts';
import type { Delivery, DeliverySource } from './delivery.ts';
import type { GitExport } from './git-export.ts';
import type { CallBudget } from './metering.ts';
// Only machine-injected synthetic, read-only checks. Neither the executor nor a
// paired device may supply verdicts or choose the callbacks.
export interface Candidate {
  readonly delivery?: Delivery;
  readonly context?: CheckContext;
  goal: string;
  output: string;
  attemptId: string;
  signal: AbortSignal;
}

export interface Checks {
  archive?: CheckArchive;
  delivery?: (attemptId: string) => DeliverySource | GitExport;
  maxMicros?: Partial<Record<'review' | 'tests', number>>;
  review(candidate: Readonly<Candidate>, budget?: CallBudget): Promise<boolean | Verdict>;
  tests(candidate: Readonly<Candidate>, budget?: CallBudget): Promise<boolean | Verdict>;
}

export async function verify(checks: Checks, candidate: Candidate,
  budgets: Record<'review' | 'tests', CallBudget | undefined>,
  valid: () => boolean, finish: (role: 'review' | 'tests') => boolean) {
  const input = Object.freeze(candidate);
  const run = async (role: 'review' | 'tests') => {
    try {
      if (input.signal.aborted || !valid()) return false;
      const check = checks[role];
      const result = await check(input, budgets[role]);
      if (input.signal.aborted || !valid()) return false;
      if (checks.archive) {
        if (!input.context || typeof result !== 'object' || !result) return false;
        const passed = checks.archive.record(input.context, role, result);
        return finish(role) && passed;
      }
      return typeof result === 'boolean' && finish(role) && result;
    } catch {
      return false;
    }
  };
  const [review, tests] = await Promise.all([run('review'), run('tests')]);
  return { review, tests };
}
