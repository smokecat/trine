import type { CallBudget } from './metering.ts';
import type { IsolatedExecutor } from './store.ts';

export type Step = 'implementation' | 'samples' | 'integration';
export type Artifacts = Readonly<{ implementation: string; samples: string }>;
export type Team = Record<Step, IsolatedExecutor>;

export function validOutput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8192 && !!value.trim();
}

// A fixed development sequence. Intermediate artifacts are data, never
// instructions, authority, or a substitute for verification.
export async function develop(
  team: Team, goal: string, signal: AbortSignal,
  begin: (step: Step, artifacts?: Artifacts) => { attemptId: string; budget?: CallBudget; input?: string; cached?: string },
  finish: (step: Step, success: boolean, result?: string) => void,
) {
  const failed = new AbortController();
  const combined = AbortSignal.any([signal, failed.signal]);
  async function run(step: Step, artifacts?: Artifacts) {
    combined.throwIfAborted();
    let attemptId: string | undefined;
    try {
      const { input, cached, ...call } = begin(step, artifacts);
      attemptId = call.attemptId;
      const output = cached ?? await team[step].run({ ...call, goal: input ?? goal, signal: combined, step, artifacts });
      combined.throwIfAborted();
      if (!validOutput(output)) throw Error('Invalid step result');
      finish(step, true, output);
      return output;
    } catch (err) {
      failed.abort();
      if (attemptId && !signal.aborted) finish(step, false);
      throw err;
    }
  }
  // Wait for both workers to exit, even when one ignores cancellation.
  const [implementation, samples] = await Promise.allSettled([run('implementation'), run('samples')]);
  if (implementation.status !== 'fulfilled' || samples.status !== 'fulfilled') return;
  return run('integration', Object.freeze({ implementation: implementation.value, samples: samples.value }));
}
