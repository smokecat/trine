import { develop, validOutput, type Step } from './development.ts';
import type { Accounts } from './pilot.ts';
import type { IsolatedExecutor } from './store.ts';

type Provider = keyof Accounts;
const providers = { implementation: 'codex', samples: 'gemini', integration: 'claude' } as const;

// The trusted local operator owns the native transports. No executable paths,
// credentials or provider selections are accepted from the paired client.
export interface SubscriptionHost {
  // Refresh read-only account evidence without blocking the agent loop.
  // Never start inference here. inspect() reads the latest evidence synchronously.
  refresh(signal: AbortSignal): Promise<void>;
  inspect(provider: Provider): {
    fingerprint: string;
    auth: 'subscription' | 'unknown' | 'api';
    quota: 'available' | 'exhausted' | 'unknown';
    tools: boolean;
    apiFallback: boolean;
    overage: boolean | 'unknown';
    retries: boolean | 'unknown';
  };
  // Must atomically check the pinned identity and limits at invocation time.
  invoke(provider: Provider, fingerprint: string, body: string, signal: AbortSignal): Promise<string>;
}

export type Dispatch = 'strict' | 'reviewed' | 'automatic';

// Only new paired-device registrations may accept uncertain native CLI behavior.
// The preview covers the worst case even if evidence changes while awaiting approval.
export function checkAccounts(host: SubscriptionHost, accounts: Accounts, mode: Dispatch = 'strict') {
  const relaxed = mode === 'reviewed' || mode === 'automatic';
  for (const provider of Object.values(providers)) {
    const view = host.inspect(provider);
    const quotaOK = view.quota === 'available' || (relaxed && view.quota === 'unknown');
    const retryOK = view.retries === false || (relaxed && (view.retries === true || view.retries === 'unknown'));
    const billingOK = view.overage === false || (mode === 'reviewed' && view.overage === 'unknown');
    if (view.fingerprint !== accounts[provider] || view.auth !== 'subscription' ||
        view.tools !== false || view.apiFallback !== false || !quotaOK || !retryOK || !billingOK)
      throw Error('Subscription unavailable');
  }
}

export function preparation(prompt: string) {
  return {
    codex: JSON.stringify({ role: 'implementation', prompt }),
    gemini: JSON.stringify({ role: 'samples', prompt }),
  };
}

export async function collaborate(
  host: SubscriptionHost, accounts: Accounts, prompt: string, signal: AbortSignal,
  active: () => boolean, handoff: (body: string) => Promise<boolean>, mode: Dispatch = 'strict',
) {
  const inputs = preparation(prompt);
  let declined = false;
  const worker = (step: Step): IsolatedExecutor => ({
    inspect: () => undefined,
    async run({ signal: stop, artifacts }) {
      const provider = providers[step];
      const verify = () => {
        stop.throwIfAborted();
        if (!active()) throw Error('Subscription turn expired');
        checkAccounts(host, accounts, mode);
      };
      verify();
      let body: string;
      if (provider === 'claude') {
        if (!artifacts) throw Error('Missing preparations');
        body = JSON.stringify({ role: 'integration', prompt, artifacts });
        if (!await handoff(body)) {
          declined = true;
          throw Error('Handoff declined');
        }
        verify();
      } else {
        body = inputs[provider];
      }
      const answer = await host.invoke(provider, accounts[provider], body, stop);
      verify();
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
