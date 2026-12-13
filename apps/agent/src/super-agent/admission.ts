import { randomUUID } from 'node:crypto';
import { fingerprint, type Observation } from './environment.ts';
import type { Step } from './development.ts';
import type { IsolatedExecutor } from './store.ts';

// Machine-only observation. The fingerprint covers the effective root, account,
// engine version and configuration. No probe is installed in production.
export interface IsolationEvidence extends Observation {
  revision: number;
  expiresAt: number;
  identity: boolean;
  privateHistory: boolean;
  privateProcess: boolean;
  toolsDisabled: boolean;
  descendantsDisabled: boolean;
}

type Probe = (worker: IsolatedExecutor) => IsolationEvidence | undefined;

function observe(worker: IsolatedExecutor, probe: Probe, now: number) {
  const proof = probe(worker);
  if (!proof || !Number.isSafeInteger(now) || !Number.isSafeInteger(proof.expiresAt) ||
      proof.expiresAt <= now || !Number.isSafeInteger(proof.revision) || proof.revision < 0 || proof.identity !== true ||
      proof.privateHistory !== true || proof.privateProcess !== true ||
      proof.toolsDisabled !== true || proof.descendantsDisabled !== true) return;
  const digest = fingerprint(proof);
  if (!digest) return;
  const { projectId, revision, role, expiresAt } = proof;
  return { projectId, revision, role, fingerprint: digest, expiresAt };
}

// Each store starts empty. A failed probe permanently invalidates that grant,
// even if the observed account later switches back. Renewal creates a new ID.
export class Admissions {
  readonly #grants = new WeakMap<IsolatedExecutor, {
    id: string;
    expiresAt: number;
    valid(project: string, revision: number, role: Step, fingerprint: string): boolean;
  }>();

  constructor(private readonly now: () => number) {}

  revoke(worker: IsolatedExecutor) {
    this.#grants.delete(worker);
  }

  admit(worker: IsolatedExecutor, probe: Probe): boolean {
    this.revoke(worker);
    try {
      const issued = this.now();
      const initial = observe(worker, probe, issued);
      if (!initial) return false;
      const run = worker.run;
      const grant = {
        id: randomUUID(), expiresAt: initial.expiresAt,
        valid: (project: string, revision: number, role: Step, fingerprint: string) => {
          if (this.#grants.get(worker) !== grant) return false;
          try {
            const now = this.now();
            const current = observe(worker, probe, now);
            if (this.#grants.get(worker) !== grant) return false;
            if (current && now >= issued && current.expiresAt === initial.expiresAt &&
                current.projectId === initial.projectId && current.revision === initial.revision &&
                current.fingerprint === initial.fingerprint && worker.run === run) {
              return role === initial.role && project === initial.projectId && revision === initial.revision && fingerprint === initial.fingerprint;
            }
          } catch {
            // Probe errors may contain local identity or path information.
          }
          this.revoke(worker);
          return false;
        },
      };
      this.#grants.set(worker, Object.freeze(grant));
      return true;
    } catch {
      return false;
    }
  }

  bind(worker?: IsolatedExecutor) {
    return worker && this.#grants.get(worker);
  }
}
