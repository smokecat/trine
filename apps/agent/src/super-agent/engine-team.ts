import { createHash } from 'node:crypto';
import type { GoalDispatch, Handoff, IsolationEvidence, PureInput } from './admission.ts';
import { SuperApi } from './api.ts';
import type { Checks } from './checks.ts';
import type { Policy } from './controller.ts';
import type { Witness } from './continuity.ts';
import { validOutput, type Step } from './development.ts';
import type { Authorization, Effects, Settlement, Usage } from './effects.ts';
import { fingerprint } from './environment.ts';
import { isolatedTurn, type Fixture } from './linux-turn.ts';
import { LiveActions, type ReadAccess } from './live-actions.ts';
import { amount } from './metering.ts';
import { SuperStore, type Environment, type IsolatedExecutor } from './store.ts';

type Role = Exclude<Step, 'integration'>;
export type Price = Readonly<{ version: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number;
  maxInputTokens: number; maxOutputTokens: number }>;

// Integer microdollars, rounded up once per call. Unsupported billing categories
// must be rejected by the trusted meter instead of being treated as free.
export function charge(rate: Price, usage: Usage) {
  const { inputTokens, outputTokens } = usage;
  if (!rate.version || rate.version !== usage.version || !inputTokens ||
      ![inputTokens, outputTokens, rate.inputMicrosPerMillion, rate.outputMicrosPerMillion,
        rate.maxInputTokens, rate.maxOutputTokens].every(amount) ||
      inputTokens > rate.maxInputTokens || outputTokens > rate.maxOutputTokens) throw Error('Invalid usage');
  const total = BigInt(inputTokens) * BigInt(rate.inputMicrosPerMillion) +
    BigInt(outputTokens) * BigInt(rate.outputMicrosPerMillion);
  const micros = Number((total + 999999n) / 1000000n);
  if (!amount(micros)) throw Error('Invalid charge');
  return micros;
}

interface Metered {
  rate: Price;
  ledger: Effects;
  authorize: Parameters<Effects['run']>[3];
  // Independent trusted adapter enforces token limits before billing and
  // supplies a separately signed settlement for the exact invocation.
  invoke(body: string, approval: Authorization, limits: Price, signal: AbortSignal): Promise<string>;
  receipt(attempt: string): Promise<Settlement & { usage: Usage }>;
}

export interface Route {
  observe(): IsolationEvidence;
  execution: { local: Fixture } | { metered: Metered };
}

export interface DevelopmentProject {
  label: string;
  routes: Record<Step, Route>;
  policy: Policy;
  checks: Required<Pick<Checks, 'review' | 'tests' | 'archive' | 'delivery'>> & Checks;
  allowGoal(input: GoalDispatch): boolean;
  allowHandoff(input: Handoff): boolean;
  pureInput?: Partial<Record<Role, PureInput>>;
  // Emit the private candidate export before the store snapshots it.
  publish(attempt: string, output: string): void;
  experiment?: import('./model-policy.ts').Experiment;
  briefing?: import('./briefing.ts').BriefSources;
  access?: ReadAccess;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('Development route unavailable');
}

// Machine composition root for AppDeps.createSuperAgent. No client-supplied
// models, process commands, credentials, paths or dynamic plugin loading.
export function developmentApi(home: string, connection: ConstructorParameters<typeof SuperApi>[1],
  project: DevelopmentProject, witness: Witness) {
  requireValid(witness && project.checks.archive && typeof project.checks.delivery === 'function' &&
    project.checks.review !== project.checks.tests && typeof project.allowGoal === 'function' &&
    typeof project.allowHandoff === 'function');
  const roles = ['implementation', 'samples', 'integration'] as const;
  const snapshot = (role: Step) => {
    const route = project.routes[role];
    const proof = route.observe();
    const execution = route.execution;
    const config = 'local' in execution ? ['local', execution.local.command, execution.local.mounts] :
      ['metered', execution.metered.rate];
    return { ...proof, configuration: hash(JSON.stringify([proof.configuration, config])) };
  };
  const pins = roles.map(role => snapshot(role));
  const { projectId, revision } = pins[2]!;
  const ids = pins.map((proof, i) => {
    const id = fingerprint(proof);
    requireValid(id && proof.role === roles[i] && proof.projectId === projectId && proof.revision === revision);
    return id;
  });
  requireValid(new Set(ids).size === 3 && project.policy.models.length && !project.policy.replyOnly);
  const env = Object.freeze({ projectId, revision, label: project.label, fingerprint: ids[2]!,
    preparation: Object.freeze({ implementation: ids[0]!, samples: ids[1]! }) });
  const mode = roles.some(role => 'metered' in project.routes[role].execution) ? 'metered' : 'local';
  if (mode === 'metered') requireValid(project.policy.maxTotalMicros !== undefined && amount(project.policy.maxTotalMicros));
  const registry = new Map<string, IsolatedExecutor>();
  // Reopen the action witness first so store recovery can revalidate prior
  // deliveries before the first paired device is allowed to connect.
  let api: SuperApi;
  const actions = project.access && new LiveActions(() => store, project.access, device => api.authority(device));
  const checks = actions ? { ...project.checks, readEvidence: actions.evidence.bind(actions) } : project.checks;
  const store: SuperStore = new SuperStore(home, Date.now, new Map([[env.fingerprint, checks]]),
    new Map([[env.fingerprint, project.policy]]), undefined, witness);
  try {
    api = new SuperApi(store, connection, () => [env], registry, actions, mode);
    const publish = project.publish.bind(project);
    for (const [index, role] of roles.entries()) {
      const id = ids[index]!;
      const execution = project.routes[role].execution;
      const local = 'local' in execution ? structuredClone(execution.local) : undefined;
      const service = 'metered' in execution ? execution.metered : undefined;
      const rate = service && Object.freeze({ ...service.rate });
      const maxMicros = rate ? charge(rate, { version: rate.version,
        inputTokens: rate.maxInputTokens, outputTokens: rate.maxOutputTokens }) : 0;
      const inspect = (): Environment | undefined => {
        const current = snapshot(role);
        if (fingerprint(current) === id && current.projectId === projectId && current.revision === revision)
          return { projectId, revision, fingerprint: id };
      };
      const worker: IsolatedExecutor = {
        inspect, maxMicros,
        async run(request) {
          const { attemptId, step, signal, budget, goal, artifacts } = request;
          requireValid(step === role && !!artifacts === (role === 'integration') && budget?.maxMicros === maxMicros);
          const body = JSON.stringify({ role, goal, artifacts });
          const current = () => {
            signal.throwIfAborted();
            requireValid(inspect() && store.admissions.bind(worker)?.valid(projectId, revision, role, id));
          };
          requireValid(validOutput(body));
          current();
          let output: string;
          if (local) {
            output = await isolatedTurn(local, body, signal);
            budget.reportMicros(0);
          } else {
            requireValid(service && rate);
            output = await service.ledger.run({ ...request, goal: body }, id, role,
              intent => service.authorize(intent), approval => {
                current();
                return service.invoke(body, approval, rate, signal);
              }, async attempt => {
                const settlement = await service.receipt(attempt);
                requireValid(settlement.micros === charge(rate, settlement.usage));
                return settlement;
              });
          }
          current();
          if (role === 'integration') {
            const active = store.integrationStep(attemptId);
            requireValid(active && validOutput(output) && !/[\ud800-\udfff]/u.test(output));
            if (api.actions) requireValid(await api.actions.request(attemptId, output, signal));
            current();
            requireValid(store.integrationStep(attemptId)?.attemptId === active.attemptId);
            publish(active.attemptId, output);
          }
          return output;
        },
      };
      requireValid(store.admissions.admit(worker, () => snapshot(role), project.allowHandoff, project.allowGoal,
        role === 'integration' ? undefined : project.pureInput?.[role]));
      registry.set(id, worker);
    }
    if (project.experiment) store.installPolicy(env.fingerprint, project.experiment);
    if (project.briefing) store.installBriefing(project.briefing);
    return api;
  } catch (error) {
    store.close();
    throw error;
  }
}
