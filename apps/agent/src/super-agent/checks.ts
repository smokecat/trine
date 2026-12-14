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
  readEvidence?: (task: string, worker: string, output: string) => string | undefined;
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
      checks.archive?.validate();
      const check = checks[role];
      const result = await check(input, budgets[role]);
      if (input.signal.aborted || !valid()) return false;
      if (checks.archive) {
        // A malformed signature does not undo a completed, metered call.
        const settled = finish(role);
        if (!input.context || !input.delivery || typeof result !== 'object' || !result) return false;
        return checks.archive.record(input.context, role, input.delivery, result) && settled;
      }
      return typeof result === 'boolean' && finish(role) && result;
    } catch {
      return false;
    }
  };
  const [review, tests] = await Promise.all([run('review'), run('tests')]);
  return { review, tests };
}
