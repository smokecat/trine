import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { ActionPreviewSchema, type ActionPreview } from '@trine/core/protocol';
import type { ActionStorage } from './action-ledger.ts';
import { SyntheticActions, type ActionChallenge, type ActionReceipt, type ActionScope } from './synthetic-actions.ts';
import type { SuperStore } from './store.ts';

export type ReadTarget = Readonly<Pick<ActionPreview, 'account' | 'target' | 'change' | 'impact'> & {
  version: string;
}>;
export interface ReadAccess {
  db: Database;
  storage: ActionStorage & { receiptKey: string };
  // Trusted local catalog. The browser and worker cannot nominate resources.
  observe(): ReadTarget | undefined;
  read(scope: ActionScope, challenge: ActionChallenge): Promise<ActionReceipt>;
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// The only elevated operation is a single configured pre-release read.
// Bind the displayed impact and exact candidate bytes to that request.
export class LiveActions {
  readonly #pending = new Map<string, ActionPreview>();
  readonly ledger: SyntheticActions;

  constructor(private readonly store: SuperStore, private readonly access: ReadAccess,
    authority: (device: string) => string | undefined) {
    const read = access.read.bind(access);
    this.ledger = new SyntheticActions(access.db, access.storage, authority, async (scope, challenge) => {
      if (!challenge || scope.action !== 'staging.read') return false;
      return read(scope, challenge);
    });
  }

  list() {
    return [...this.#pending.values()].filter(item => this.ledger.status(item.ticket) === 'pending').slice(0, 32);
  }

  async request(workerId: string, candidate: string, signal: AbortSignal) {
    const target = this.access.observe();
    if (!target?.version || !candidate || /[\ud800-\udfff]/u.test(candidate)) return false;
    const { account, change, impact, version, target: name } = target;
    const digest = hash(candidate);
    const probe = (): ActionScope | undefined => {
      const step = this.store.integrationStep(workerId);
      const current = this.access.observe();
      if (!step || !current || current.version !== version || current.account !== account ||
          current.target !== name || current.change !== change || current.impact !== impact) return;
      return { ...step, account: hash(account), change: digest, action: 'staging.read',
        permissions: hash(JSON.stringify([change, impact])), target: hash(name), resourceVersion: hash(version) };
    };
    const request = this.ledger.request(probe, signal);
    if (!request) return false;
    const { ticket, expires, scope } = request;
    try {
      const preview = ActionPreviewSchema.parse({ ticket, expires, taskId: scope.taskId, candidate: digest,
        action: scope.action, account, target: name, change, impact });
      this.#pending.set(ticket, Object.freeze(preview));
      return await request.decision && await this.ledger.run(ticket);
    } finally {
      this.#pending.delete(ticket);
      if (this.ledger.status(ticket) === 'pending') this.ledger.revoke(ticket);
    }
  }
}
