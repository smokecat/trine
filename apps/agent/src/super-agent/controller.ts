import { amount, quote, sameMeter, type Meter, type Quote } from './metering.ts';
import { z } from 'zod';
import { assemble, inputCeiling, capacity, type Entry, type Match, type Limits, type Preset, type Request, type Scope, type Segment, type Source } from './context.ts';

export type Tier = 'fast' | 'standard' | 'deep';
type Execution = { inputs?: import('@trine/core').SuperInputs; orchestrate?: true | import('@trine/core').PlannerOrder; taskId: string; attemptId: string };
interface Model {
  id: string; // immutable local alias for one verified version and tier
  version: string;
  tier: Tier;
  limits: Limits;
  meter?: Meter;
  run(input: { execution?: Execution; body: string; signal: AbortSignal; maxOutputTokens?: number; reportOutputTokens?: (tokens: number) => void }): Promise<unknown>;
}

export interface Policy {
  replaceable?(task: string, attempt: string, branch?: 'branchA' | 'branchB'): boolean;
  enqueue?(dispatch: (valid: boolean) => Promise<void>): void;
  replyOnly?: true;
  omitHistory?: true;
  models: readonly Model[];
  preset?: Preset;
  memory?: boolean;
  retrieval?: boolean;
  summarize?(scope: Readonly<Scope>, goal: string): Pick<Source, 'id' | 'sourceRevision'> | undefined;
  recall?(scope: Readonly<Scope>, goal: string): readonly Source[];
  maxPlannerMicros?: number;
  maxTotalMicros?: number;
  maxCalls: number;
  maxTotalCalls: number;
  timeoutMs?: number;
  maxConcurrent?: number;
  maxInput: number;
  defaultModel?: string;
}

export type Reply = { type: 'answer' | 'clarify'; text: string };
export type Block = 'model_unavailable' | 'budget_exhausted' | 'needs_clarification' | 'execution_failed';
export type Reservation = { model: string; version: string; tier: Tier; used: number; budget: number; reason: 'initial' | 'pinned' | 'requested' | 'invalid_plan' | 'summary' };

interface Decision {
  execution?: Execution;
  policy(): Policy | undefined;
  pin?: string;
  request: Request;
  segment?: Segment;
  recent: Entry[];
  related?: Match[];
  signal: AbortSignal;
  valid(): boolean;
  remainingMicros(): number | undefined;
  reserve(row: Reservation, maxCalls: number, sources: (Entry & { sourceRevision?: number })[],
    charge?: Quote): boolean | ((outputTokens: number, settledMicros: number) => void);
}

const result = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('answer'), text: z.string().trim().min(1).max(8192) }),
  z.strictObject({ type: z.literal('clarify'), text: z.string().trim().min(1).max(8192) }),
  z.strictObject({ type: z.literal('escalate') }),
  z.strictObject({ type: z.literal('propose'), goal: z.string(), steps: z.array(z.string()),
    checks: z.tuple([z.literal('review'), z.literal('tests')]) }),
]);

// Hints affect effort only. Only an explicit task command can start work.
function initial({ goal, steps }: Request): Tier {
  if (steps.length > 1 || /深度|架构|跨项目|多环境|兼容旧|重规划|\b(architecture|deep analysis|cross-project|replan)\b/i.test(goal)) return 'deep';
  if (/^(解释|改写|什么是|explain\b|rewrite\b|what is\b)/i.test(goal)) return 'fast';
  return 'standard';
}

const rank = { fast: 0, standard: 1, deep: 2 };

function stillAllowed(d: Decision, model: Model, used: number) {
  const after = d.policy();
  return after && after.maxInput >= used && after.models.some(m => m.id === model.id &&
    m.version === model.version && m.tier === model.tier && m.run === model.run &&
    sameMeter(m.meter, model.meter) && capacity(m.limits) >= used) && d.valid();
}

async function invoke(d: Decision, model: Model, body: string, budget: number, reason: Reservation['reason'],
  calls: number, sources: Parameters<Decision['reserve']>[2], remaining?: number): Promise<{ error: Block } | { value: unknown }> {
  const used = Buffer.byteLength(body);
  const { meter } = model;
  const charge = quote(body, meter, remaining);
  if (charge === false) return { error: 'budget_exhausted' };
  const settle = d.reserve({ model: model.id, version: model.version, tier: model.tier, used, budget, reason },
    calls, sources, charge);
  if (!settle) return { error: 'budget_exhausted' };
  let output: number | undefined;
  const reportOutputTokens = (tokens: number) => {
    output = output === undefined && amount(tokens) ? tokens : NaN;
  };
  const value = await model.run({ ...(d.execution && { execution: d.execution }), body, signal: d.signal, ...(meter ? { maxOutputTokens: meter.maxOutputTokens, reportOutputTokens } : {}) });
  d.signal.throwIfAborted();
  if (!stillAllowed(d, model, used)) return { error: 'model_unavailable' };
  // Missing usage retains the full reservation. Never read pricing or usage from model text.
  if (meter && charge && output !== undefined) {
    if (!amount(output) || output > meter.maxOutputTokens) return { error: 'budget_exhausted' };
    if (typeof settle === 'function') settle(output, charge.inputTokens * meter.inputMicros + output * meter.outputMicros);
  }
  return { value };
}

export async function decide(d: Decision): Promise<Block | Reply | null> {
  const policy = d.policy();
  if (!policy) return 'model_unavailable';
  const { maxCalls, maxInput, preset = 'balanced', defaultModel } = policy;
  const models = policy.models.map(m => ({ ...m, limits: { ...m.limits }, meter: m.meter && { ...m.meter } }));
  let summary = d.segment?.cached;
  let tier: Tier = policy.replyOnly ? 'standard' : initial(d.request);
  let escalation: 'requested' | 'invalid_plan' | undefined;
  decision: for (;;) {
    d.signal.throwIfAborted();
    const live = d.policy();
    if (!live || !d.valid()) return 'model_unavailable';
    const calls = Math.min(maxCalls, live.maxCalls);
    const input = Math.min(maxInput, live.maxInput);
    if (![calls, input].every(n => Number.isSafeInteger(n) && n > 0)) return 'budget_exhausted';
    const candidates = models.filter(m => d.pin ? m.id === d.pin : m.tier === tier);
    if (!candidates.length) return 'model_unavailable';
    if (d.pin && rank[candidates[0]!.tier] < rank[tier]) return 'needs_clarification';
    candidates.sort((a, b) => Number(b.id === defaultModel) - Number(a.id === defaultModel));
    let failure: Block = 'model_unavailable';
    for (const model of candidates) {
      const current = live.models.find(m => m.id === model.id);
      if (!current || current.version !== model.version || current.tier !== model.tier || current.run !== model.run) continue;
      const available = Math.min(input, capacity(model.limits), capacity(current.limits));
      const { segment } = d;
      const { meter } = model;
      if (meter && ![meter.inputMicros, meter.outputMicros].every(amount)) {
        failure = 'budget_exhausted';
        continue;
      }
      if (!sameMeter(meter, current.meter)) continue;
      const remaining = d.remainingMicros();
      if ([live.maxPlannerMicros, live.maxTotalMicros].some(cap => cap !== undefined &&
          (!amount(cap) || remaining === undefined || remaining > cap))) {
        return 'budget_exhausted';
      }
      const fits = (body: string) => quote(body, meter, remaining) !== false;
      if (segment && !summary) {
        const body = JSON.stringify({ type: 'summarize', originals: segment.originals });
        const used = Buffer.byteLength(body);
        const budget = inputCeiling(model.tier, preset, available);
        if (!Number.isSafeInteger(budget) || used > budget || !fits(body)) {
          failure = 'budget_exhausted';
          continue;
        }
        const call = await invoke(d, model, body, budget, 'summary', calls, segment.originals, remaining);
        if ('error' in call) return call.error;
        const { value } = call;
        summary = segment.save(value);
        if (!summary) return 'needs_clarification';
        continue decision;
      }
      const packet = assemble({ ...d.request, summary, escalation }, d.recent, model.tier, preset, available, d.related, fits);
      if (!packet) {
        failure = 'budget_exhausted';
        continue;
      }
      const sources = [...(segment?.originals ?? []), ...(d.request.references ?? []), ...packet.related, ...packet.history];
      const call = await invoke(d, model, packet.body, packet.budget, escalation ?? (d.pin ? 'pinned' : 'initial'),
        calls, sources, remaining);
      if ('error' in call) return call.error;
      const value = result.safeParse(call.value).data;
      if (value?.type === 'answer' || value?.type === 'clarify') return value;
      // The only admissible plan is the machine's prebound sequence. No
      // model-provided arguments, tools or permission changes reach workers.
      if (model.tier !== 'fast' && value?.type === 'propose' && value.goal === d.request.goal &&
          JSON.stringify(value.steps) === JSON.stringify(d.request.steps)) return null;
      if (d.pin || model.tier === 'deep' || escalation) return 'needs_clarification';
      escalation = value?.type === 'escalate' ? 'requested' : 'invalid_plan';
      tier = 'deep';
      continue decision;
    }
    return failure;
  }
}
