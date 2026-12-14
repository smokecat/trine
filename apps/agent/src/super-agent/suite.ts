import { createHash } from 'node:crypto';
import type { CheckArchive } from './check-archive.ts';
import { checkMessage } from './check-archive.ts';
import type { Role } from './check-program.ts';
import type { Candidate, Checks } from './checks.ts';
import { isolatedCheck } from './linux-turn.ts';
import type { CallBudget } from './metering.ts';

export type Suite = Readonly<{
  // Machine-owned source. An exact "pass" line and exit 0 are required.
  program: string;
  sign(message: string): Promise<string>;
}>;

export function suiteVersion(program: string) {
  return 'python-isolated-v1-' + createHash('sha256').update(program).digest('hex');
}

// The pinned method binds the script digest and the deterministic file
// assertions. The detached signature covers both the candidate and verdict.
export function suiteChecks(archive: CheckArchive, delivery: NonNullable<Checks['delivery']>,
  suites: Readonly<Record<Role, Suite>>) {
  function checker(role: Role) {
    const { program, sign } = suites[role];
    const method = archive.methods[role];
    if (suiteVersion(program) !== method.version) throw Error('Suite version mismatch');
    return async (candidate: Readonly<Candidate>, budget?: CallBudget) => {
      const { context, delivery, signal } = candidate;
      if (!context || !delivery) throw Error('Missing delivery');
      const results = archive.evaluate(role, delivery);
      const reply = await isolatedCheck(program, JSON.stringify({ role, delivery }), signal);
      if (reply !== 'pass\n' && reply !== 'fail\n') throw Error('Invalid suite output');
      const passed = results.every(([, ok]) => ok) && reply === 'pass\n';
      signal.throwIfAborted();
      const signature = await sign(checkMessage(context, role, method, passed, results));
      budget?.reportMicros(0);
      return { passed, signature };
    };
  }
  return { archive, delivery, review: checker('review'), tests: checker('tests'), maxMicros: { review: 0, tests: 0 } };
}
