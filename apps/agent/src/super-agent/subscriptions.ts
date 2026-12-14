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

export function checkAccounts(host: SubscriptionHost, accounts: Accounts) {
  for (const provider of Object.values(providers)) {
    const view = host.inspect(provider);
    if (view.fingerprint !== accounts[provider] || view.auth !== 'subscription' ||
        view.quota !== 'available' || view.tools !== false || view.apiFallback !== false ||
        view.overage !== false || view.retries !== false)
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
  active: () => boolean, handoff: (body: string) => Promise<boolean>,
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
        checkAccounts(host, accounts);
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
