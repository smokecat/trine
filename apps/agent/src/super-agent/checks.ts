// Only machine-injected synthetic, read-only checks. Neither the executor nor a
// paired device may supply verdicts or choose the callbacks.
export interface Candidate {
  goal: string;
  output: string;
  attemptId: string;
  signal: AbortSignal;
}

export interface Checks {
  review(candidate: Readonly<Candidate>): Promise<boolean>;
  tests(candidate: Readonly<Candidate>): Promise<boolean>;
}

export async function verify(checks: Checks, candidate: Candidate) {
  const input = Object.freeze(candidate);
  const run = async (check: Checks['review']) => {
    try {
      return !input.signal.aborted && await check(input) === true;
    } catch {
      return false;
    }
  };
  const [review, tests] = await Promise.all([run(checks.review), run(checks.tests)]);
  return { review, tests };
}
