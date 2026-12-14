import type { Limits } from './context.ts';
import { capacity } from './context.ts';
import type { Policy } from './controller.ts';
import { amount } from './metering.ts';

type Model = Policy['models'][number];
export interface Discovery {
  id: string;
  version?: string;
  compatible: boolean;
  // Verified token limits, independent of the planner byte ceiling.
  tokens?: Limits;
}

// One machine-owned feed per qualified scope. Adapters can publish passive
// updates instead of opening a native session to enumerate models.
export class ModelCatalog {
  #seen = new Map<string, Discovery>();
  #observedAt = -Infinity;
  #retry = 0;
  constructor(private readonly now = Date.now) {}

  refresh(read: () => readonly Discovery[], manual = false) {
    if (!manual && (this.now() < this.#retry || this.fresh())) return false;
    try {
      this.publish(read());
      return true;
    } catch {
      this.#retry = this.now() + 60000;
      return false;
    }
  }

  publish(rows: readonly Discovery[]) {
    const next = new Map<string, Discovery>();
    if (rows.length > 100) throw Error('Catalog too large');
    for (const row of rows) {
      if (
        !/^[a-zA-Z0-9._-]{1,48}$/.test(row.id) ||
        next.has(row.id) ||
        (row.version !== undefined && !/^[a-zA-Z0-9._-]{1,48}$/.test(row.version))
      )
        throw Error('Invalid catalog');
      next.set(row.id, {
        id: row.id,
        version: row.version,
        compatible: row.compatible === true,
        tokens: row.tokens && { ...row.tokens },
      });
    }
    this.#seen = next;
    this.#observedAt = this.now();
    this.#retry = 0;
  }

  revoke() {
    this.#seen.clear();
    this.#observedAt = -Infinity;
    this.#retry = 0;
  }

  private fresh() {
    const age = this.now() - this.#observedAt;
    return age >= 0 && age < 86400000;
  }

  list() {
    return [...this.#seen.values()].map(({ id, version }) => ({ id, version: version ?? null, fresh: this.fresh() }));
  }

  observe = (model: Model) => {
    const row = this.#seen.get(model.id);
    if (!this.fresh() || !row?.version) return;
    const tokens = row.tokens && capacity(row.tokens);
    const fits =
      !model.meter ||
      (tokens !== undefined &&
        amount(tokens) &&
        tokens >= model.meter.maxInputTokens &&
        row.tokens!.output >= model.meter.maxOutputTokens);
    return { version: row.version, observedAt: this.#observedAt, compatible: row.compatible && fits };
  };
}
