import type { Provider } from './subscriptions.ts';

// Each registration pins one account per provider. Reserve both branches
// together before release so two groups cannot deadlock on opposite accounts.
export class TextCapacity {
  readonly #leases = new Map<string, { planner: boolean; providers: readonly Provider[] }>();

  release(id: string) {
    this.#leases.delete(id);
  }

  async reserve(id: string, providers: readonly Provider[], planner: boolean, signal: AbortSignal, active: () => boolean) {
    this.release(id);
    for (;;) {
      signal.throwIfAborted();
      if (!active()) throw Error('Expired dispatch');
      const peers = [...this.#leases.values()].filter(lease => lease.planner === planner);
      if (this.#leases.size < 4 && (planner || peers.length < 3) && providers.every(provider =>
        peers.filter(lease => lease.providers.includes(provider)).length < (planner ? 1 : 2))) {
        this.#leases.set(id, { providers, planner });
        return;
      }
      await Bun.sleep(50);
    }
  }
}
