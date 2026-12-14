import { createHash, randomUUID } from 'node:crypto';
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

// Only trusted local policy sees this descriptor. No worker text or credentials.
export type GoalDispatch = Readonly<{
  taskId: string;
  attemptId: string;
  workerId: string;
  role: Exclude<Step, 'integration'>;
  projectId: string;
  environmentRevision: number;
  source: string;
  destination: string;
  goalSha256: string;
  bytes: number;
}>;

// For a handoff the direction reverses and bytes measures the artifact.
export type Handoff = GoalDispatch & Readonly<{ sha256: string }>;
// Only for tool-free deterministic preparations. This projection is the
// complete input the worker receives, including every mutable dependency.
export type PureInput = (goal: string) => string;
type AllowGoal = (request: GoalDispatch) => boolean;
type AllowHandoff = (request: Handoff) => boolean;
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
  const boundary = createHash('sha256').update(JSON.stringify([proof.engine, proof.account])).digest('hex');
  return { projectId, revision, role, fingerprint: digest, expiresAt, boundary };
}

// Each store starts empty. A failed probe permanently invalidates that grant,
// even if the observed account later switches back. Renewal creates a new ID.
export class Admissions {
  readonly #grants = new WeakMap<IsolatedExecutor, {
    id: string;
    boundary: string;
    allowHandoff?: AllowHandoff;
    allowGoal?: AllowGoal;
    pureInput?: PureInput;
    expiresAt: number;
    valid(project: string, revision: number, role: Step, fingerprint: string): boolean;
  }>();

  constructor(private readonly now: () => number) {}

  revoke(worker: IsolatedExecutor) {
    this.#grants.delete(worker);
  }

  admit(worker: IsolatedExecutor, probe: Probe, allowHandoff?: AllowHandoff, allowGoal?: AllowGoal, pureInput?: PureInput): boolean {
    this.revoke(worker);
    try {
      const issued = this.now();
      const initial = observe(worker, probe, issued);
      if (!initial || (pureInput !== undefined && (initial.role === 'integration' || typeof pureInput !== 'function')) ||
          (allowHandoff !== undefined && typeof allowHandoff !== 'function') ||
          (allowGoal !== undefined && typeof allowGoal !== 'function')) return false;
      const run = worker.run;
      const grant = {
        id: randomUUID(), expiresAt: initial.expiresAt, boundary: initial.boundary, allowHandoff, allowGoal, pureInput,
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
