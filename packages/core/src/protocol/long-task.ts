import { z } from 'zod';

const count = z.number().int().nonnegative();
const bounded = (max: number) => z.string().min(1).max(max).regex(/^[^\0]+$/);
const id = z.string().uuid();
const sid = bounded(128);
const mode = z.enum(['read-only', 'workspace', 'workspace-auto-review', 'workspace-unattended', 'full']);

export const LongTaskCheckSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('command'), command: bounded(2000).refine(s => !!s.trim()) }),
  z.strictObject({
    type: z.literal('file'),
    path: bounded(512).refine(s => !s.startsWith('/') && !s.split(/[\\/]/).some(p => !p || p === '.' || p === '..')),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  }),
]);
export type LongTaskCheck = z.infer<typeof LongTaskCheckSchema>;

// No defaults on the wire. Each start/edit carries the full authorization.
export const LongTaskSpecSchema = z.strictObject({
  objective: bounded(3000).refine(s => !!s.trim()),
  constraints: z.string().max(2000).regex(/^[^\0]*$/),
  model: bounded(160),
  effort: bounded(64).optional(),
  engineMode: mode,
  maxMinutes: count.min(1).max(43200),
  tokenBudget: count.min(1).max(100_000_000),
  maxRetries: count.max(20),
  maxFailures: count.min(1).max(21),
  stallMinutes: count.min(1).max(1440),
  waitMinutes: count.min(1).max(10080),
  verifySeconds: count.min(1).max(3600),
  autoResume: z.boolean(),
  resumeQuota: z.boolean(),
  checks: z.array(LongTaskCheckSchema).max(6),
}).refine(s => s.objective.length + s.constraints.length <= 3000, {
  path: ['objective'], message: '目标和约束合计不得超过 3000 字符',
});
export type LongTaskSpec = z.infer<typeof LongTaskSpecSchema>;

/** Thread creation precedes task authorization. Never grant automatic
 * escalation or full access to the ordinary thread left by a dropped start. */
export function taskThreadMode(mode: LongTaskSpec['engineMode']) {
  return mode === 'full' || mode === 'workspace-auto-review' ? 'workspace' : mode;
}

export const LONG_TASK_DEFAULTS: LongTaskSpec = {
  objective: '', constraints: '', model: 'default', engineMode: 'workspace-unattended',
  maxMinutes: 480, tokenBudget: 300_000, maxRetries: 3, maxFailures: 3,
  stallMinutes: 30, waitMinutes: 60, verifySeconds: 300,
  autoResume: false, resumeQuota: false, checks: [],
};

const outcome = z.enum(['passed', 'failed', 'timeout', 'cancelled', 'blocked']);
export const LongTaskVerificationSchema = z.object({
  checks: z.array(LongTaskCheckSchema).max(6).optional(),
  status: outcome, startedAt: count, finishedAt: count,
  results: z.array(z.object({
    index: count, status: outcome, exitCode: z.number().int().optional(),
    output: z.string().max(4096), durationMs: count,
  })).max(6),
  changes: z.string().max(8192).optional(),
});
export type LongTaskVerification = z.infer<typeof LongTaskVerificationSchema>;
export const LongTaskStatusSchema = z.enum([
  'starting', 'running', 'waiting', 'retrying', 'verifying', 'review', 'paused', 'blocked', 'limited',
  'passed', 'accepted', 'cancelled', 'stopped',
]);
export type LongTaskStatus = z.infer<typeof LongTaskStatusSchema>;
export function isLongTaskTerminal(status: LongTaskStatus): boolean {
  return ['passed', 'accepted', 'cancelled', 'stopped'].includes(status);
}

const nativeStatus = z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
const goalStamp = z.string().regex(/^[a-f0-9]{64}$/);
export const NativeGoalSnapshotSchema = z.object({
  stamp: goalStamp, objective: bounded(8000), status: nativeStatus,
  tokensUsed: count, tokenBudget: count.nullable(), timeUsedSeconds: count,
});
export type NativeGoalSnapshot = z.infer<typeof NativeGoalSnapshotSchema>;

export const LongTaskSummarySchema = z.object({
  id, sessionId: sid, topicId: sid.optional(), title: z.string().max(120),
  status: LongTaskStatusSchema, revision: count,
  goalStatus: nativeStatus.optional(),
  createdAt: count, updatedAt: count, deadline: count, lastProgressAt: count,
  pendingStop: z.enum(['clear', 'pause']).optional(),
  archivedAt: count.optional(), clearedAt: count.optional(), retryAt: count.optional(),
  tokensUsed: count, tokenBudget: count, timeUsedSeconds: count, turns: count,
  retries: count, failures: count, reason: z.string().max(500), progress: z.string().max(500),
});
export type LongTaskSummary = z.infer<typeof LongTaskSummarySchema>;
export const LongTaskSchema = LongTaskSummarySchema.extend({
  cwd: bounded(4096), spec: LongTaskSpecSchema, report: z.string().max(12000),
  history: z.array(z.object({ at: count, status: LongTaskStatusSchema, message: z.string().max(500) })).max(100),
  verifications: z.array(LongTaskVerificationSchema).max(22),
});
export type LongTask = z.infer<typeof LongTaskSchema>;

export const LongTaskCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), sessionId: sid.optional(), topicId: sid.optional(),
    before: count.optional(), heldOnly: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('get'), id }),
  z.strictObject({ action: z.literal('inspect'), sessionId: sid }),
  z.strictObject({ action: z.literal('start'), id, sessionId: sid, expectedCwd: bounded(4096).optional(),
    topicId: sid.optional(), spec: LongTaskSpecSchema, adopt: goalStamp.optional() }),
  z.strictObject({ action: z.literal('edit'), id, revision: count, spec: LongTaskSpecSchema }),
  z.strictObject({ action: z.enum(['pause', 'resume', 'stop', 'cancel', 'clear', 'accept', 'archive']), id, revision: count }),
]);
export type LongTaskCommand = z.infer<typeof LongTaskCommandSchema>;
export const LongTaskResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), task: LongTaskSchema.optional(), tasks: z.array(LongTaskSummarySchema).max(40).optional(),
    next: count.optional(), native: NativeGoalSnapshotSchema.nullable().optional() }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type LongTaskResult = z.infer<typeof LongTaskResultSchema>;
