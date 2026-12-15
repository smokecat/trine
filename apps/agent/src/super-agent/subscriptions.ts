import { develop, validOutput, type Step } from './development.ts';
import type { Accounts } from './pilot.ts';
import type { IsolatedExecutor } from './store.ts';

export type Provider = keyof Accounts;
export type Targets = Provider | readonly Provider[];
export type Selection = 'low' | 'medium' | 'gemini-4-neon-low' | 'gemini-4-neon-medium' | 'haiku' | 'sonnet';
export type Trace = (role: 'planner' | 'fallback1' | 'fallback2' | 'worker' | 'branchA' | 'branchB' | 'refine' | 'merge' | 'direct' | 'answer' | 'alternative' | 'synthesis' | 'implementation' | 'tests' | 'review' | 'verification',
  engine: Provider | 'local', status: 'running' | 'returned' | 'refused' | 'unknown' | 'passed' | 'failed' | 'interrupted', selection?: Selection) => void;

export async function observe(trace: Trace | undefined, role: Parameters<Trace>[0], engine: Provider,
  invoke: (selected: (value: Selection) => void) => Promise<string>) {
  trace?.(role, engine, 'running');
  try {
    const output = await invoke(value => trace?.(role, engine, 'running', value));
    trace?.(role, engine, 'returned');
    return output;
  } catch (err) {
    trace?.(role, engine, err instanceof QuotaRefused ? 'refused' : 'unknown');
    throw err;
  }
}
const providers = { implementation: 'codex', samples: 'gemini', integration: 'claude' } as const;

// Only for a definitive provider quota refusal. Never infer from model text,
// timeouts, generic HTTP 429s or an unreadable response.
export class QuotaRefused extends Error {
  constructor() { super('Subscription unavailable: quota exhausted'); }
}

// The trusted local operator owns the native transports. No executable paths,
// credentials or provider selections are accepted from the paired client.
export interface SubscriptionHost {
  fork?(): SubscriptionHost;
  withInputs?(inputs: import('@trine/core').SuperInputs): SubscriptionHost;
  // Refresh read-only account evidence without blocking the agent loop.
  // Never start inference here. inspect() reads the latest evidence synchronously.
  refresh(signal: AbortSignal, only?: Targets): Promise<void>;
  inspect(provider: Provider): {
    fingerprint: string;
    auth: 'subscription' | 'unknown' | 'api';
    quota: 'available' | 'exhausted' | 'unknown';
    remaining?: number;
    tools: boolean;
    apiFallback: boolean;
    overage: boolean | 'unknown';
    retries: boolean | 'unknown';
  };
  // Must atomically check the pinned identity and limits at invocation time.
  invoke(provider: Provider, fingerprint: string, body: string, signal: AbortSignal, selected?: (value: Selection) => void, purpose?: 'planner'): Promise<string>;
}

export type Dispatch = 'strict' | 'reviewed' | 'automatic';

// Only new paired-device registrations may accept uncertain native CLI behavior.
// The preview covers the worst case even if evidence changes while awaiting approval.
export function checkAccounts(host: SubscriptionHost, accounts: Accounts, mode: Dispatch = 'strict', only?: Targets) {
  if (checkForExhaustion(host, accounts, mode, only)) throw new QuotaRefused();
}

// Validate all other evidence even if an earlier provider ran out of quota.
// Exhaustion prevents a new invocation but does not invalidate a received answer.
function checkForExhaustion(host: SubscriptionHost, accounts: Accounts, mode: Dispatch, only?: Targets) {
  const relaxed = mode === 'reviewed' || mode === 'automatic';
  let exhausted = false;
  for (const provider of only ? typeof only === 'string' ? [only] : only : Object.values(providers)) {
    const view = host.inspect(provider);
    if (view.quota === 'exhausted') exhausted = true;
    else if (view.quota !== 'available' && !(relaxed && view.quota === 'unknown')) throw Error('Subscription unavailable');
    const retryOK = view.retries === false || (relaxed && (view.retries === true || view.retries === 'unknown'));
    const billingOK = view.overage === false || (relaxed && view.overage === 'unknown');
    if (view.fingerprint !== accounts[provider] || view.auth !== 'subscription' ||
        view.tools !== false || view.apiFallback !== false || !retryOK || !billingOK)
      throw Error('Subscription unavailable');
  }
  return exhausted;
}

export function preparation(prompt: string) {
  return {
    codex: JSON.stringify({ role: 'implementation', prompt }),
    gemini: JSON.stringify({ role: 'samples', prompt }),
  };
}

export async function collaborate(
  host: SubscriptionHost, accounts: Accounts, prompt: string, signal: AbortSignal,
  active: () => boolean, handoff: (body: string) => Promise<boolean>, mode: Dispatch = 'strict', trace?: Trace,
) {
  const inputs = preparation(prompt);
  let declined = false;
  const refused = new Set<Provider>();
  function partial(artifacts: { implementation: string; samples: string }) {
    signal.throwIfAborted();
    if (!active()) throw Error('Subscription turn expired');
    const parts = [];
    if (!refused.has('codex')) parts.push('Codex\n' + artifacts.implementation);
    if (!refused.has('gemini')) parts.push('Gemini\n' + artifacts.samples);
    if (!parts.length) throw new QuotaRefused();
    const text = ['订阅额度耗尽，以下回答未经 Claude 汇总。', ...parts].join('\n\n');
    if (text.length <= 8192) return text;
    return text.slice(0, 8170).replace(/[\uD800-\uDBFF]$/, '') + '\n（内容已截断）';
  }
  const worker = (step: Step): IsolatedExecutor => ({
    inspect: () => undefined,
    async run({ signal: stop, artifacts }) {
      const provider = providers[step];
      const checkForQuotaLoss = () => {
        stop.throwIfAborted();
        if (!active()) throw Error('Subscription turn expired');
        return checkForExhaustion(host, accounts, mode);
      };
      const exhausted = checkForQuotaLoss();
      if (exhausted) {
        if (mode === 'automatic' && artifacts) return partial(artifacts);
        throw new QuotaRefused();
      }
      let body: string;
      if (provider === 'claude') {
        if (!artifacts) throw Error('Missing preparations');
        body = JSON.stringify({ role: 'integration', prompt, artifacts });
        // A refused preparation is never forwarded. Wait for the other
        // worker to finish, so any ambiguous failure still blocks the turn.
        if (refused.size) return partial(artifacts);
        try {
          if (!await handoff(body)) {
            declined = true;
            throw Error('Handoff declined');
          }
        } catch (error) {
          if (mode === 'automatic' && error instanceof QuotaRefused) return partial(artifacts);
          throw error;
        }
        if (checkForQuotaLoss()) {
          if (mode === 'automatic') return partial(artifacts);
          throw new QuotaRefused();
        }
      } else {
        body = inputs[provider];
      }
      let answer: string;
      try {
        answer = await observe(trace, provider === 'codex' ? 'answer' : provider === 'gemini' ? 'alternative' : 'synthesis',
          provider, selected => host.invoke(provider, accounts[provider], body, stop, selected));
      } catch (error) {
        if (mode !== 'automatic' || !(error instanceof QuotaRefused)) throw error;
        checkForQuotaLoss();
        if (artifacts) return partial(artifacts);
        refused.add(provider);
        return 'quota refused'; // internal only, tracked by provider, never by text
      }
      if (checkForQuotaLoss() && mode !== 'automatic') throw new QuotaRefused();
      if (!validOutput(answer)) throw Error('Invalid subscription result');
      return answer;
    },
  });
  try {
    const answer = await develop({
      implementation: worker('implementation'), samples: worker('samples'), integration: worker('integration'),
    }, prompt, signal, () => ({ attemptId: crypto.randomUUID() }), () => {});
    if (!answer) throw Error('Subscription preparation failed');
    return answer;
  } catch (error) {
    if (declined) return;
    throw error;
  }
}

export async function directAnswer(host: SubscriptionHost, accounts: Accounts, body: string,
  signal: AbortSignal, active: () => boolean, trace?: Trace) {
  signal.throwIfAborted();
  if (!active()) throw Error('Subscription turn expired');
  checkAccounts(host, accounts, 'automatic', 'codex');
  const answer = await observe(trace, 'direct', 'codex',
    selected => host.invoke('codex', accounts.codex, body, signal, selected));
  signal.throwIfAborted();
  if (!active() || !validOutput(answer)) throw Error('Invalid subscription result');
  checkForExhaustion(host, accounts, 'automatic', 'codex');
  return answer;
}
