import { z } from 'zod';

export const PlannerOrderSchema = z.array(z.enum(['codex', 'gemini', 'claude'])).min(1).max(3)
  .refine(order => new Set(order).size === order.length);
export type PlannerOrder = z.infer<typeof PlannerOrderSchema>;

const inputName = z.string().trim().min(1).max(160).regex(/^[^/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u);
export const SuperInputsSchema = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ name: inputName, kind: z.literal('text'), data: z.string().min(1).max(16384).regex(/^[^\0]*$/) }),
  z.strictObject({ name: inputName, kind: z.literal('image'),
    data: z.string().max(327680).startsWith('/9j/').refine(s =>
      s.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(s) && atob(s).endsWith('\xff\xd9')) }),
])).min(1).max(4).refine(items => items.reduce((n, item) => n + item.data.length, 0) <= 327680 &&
  items.reduce((n, item) => n + (item.kind === 'text' ? item.data.length : 0), 0) <= 16384);
export type SuperInputs = z.infer<typeof SuperInputsSchema>;

const id = z.uuid();
const revision = z.int().nonnegative();
const text = z.string().trim().min(1).max(8192);

const model = z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/);
const tier = z.enum(['fast', 'standard', 'deep']);
export const SuperProjectsSchema = z.array(z.strictObject({
  projectId: id, label: text.max(120), revision,
  models: z.array(z.strictObject({ id: model, tier })).max(12).optional(),
})).max(100).refine(items => new Set(items.map(item => item.projectId)).size === items.length);
export type SuperProject = z.infer<typeof SuperProjectsSchema>[number];

// 设备只引用 agent 已认可的项目版本。运行目录、账号、引擎配置由机器解析。
const projectScope = { projectId: id, environmentRevision: revision };
const source = { conversationId: id, source: z.int().positive(), sourceRevision: z.int().positive(), expectedRevision: revision };
const target = { taskId: id, taskRevision: revision, expectedRevision: revision };
export const ResourceNameSchema = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,79}$/u);
const trigger = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('daily'), minute: z.int().min(0).max(1439), always: z.boolean() }),
  z.strictObject({ mode: z.literal('change'), condition: z.enum(['any','blocked','complete']) }),
  z.strictObject({ mode: z.literal('goal'), minute: z.int().min(0).max(1439),
    rounds: z.int().min(1).max(100), until: z.int().positive().max(8640000000000000) }),
]);
export const WatchPlanSchema = z.strictObject({
  goal: text.max(120), trigger,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('tasks'), ids: z.array(id).min(1).max(8).refine(ids => new Set(ids).size === ids.length) }),
    z.strictObject({ kind: z.literal('checklist'), space: ResourceNameSchema, name: ResourceNameSchema }),
  ]),
});
export type WatchPlan = z.infer<typeof WatchPlanSchema>;
const pin = z.string().regex(/^[a-f0-9]{64}$/);
const program = z.strictObject({ plan: WatchPlanSchema, pin, trial: text.max(256) });
export const WatchSchema = z.strictObject({
  conversationId: id, revision, version: revision,
  draft: program.optional(), previous: WatchPlanSchema.optional(), active: program.optional(),
  status: z.enum(['idle','sleeping','paused','completed','stopped']),
  reason: text.max(120).optional(), rounds: revision, next: revision.optional(),
  history: z.array(z.strictObject({ at: revision, version: revision, summary: text.max(256),
    cause: z.enum(['start','event','daily','deadline','retry','access']), silent: z.boolean() })).max(6),
});
export type Watch = z.infer<typeof WatchSchema>;
const watchTarget = { conversationId: id, revision, expectedRevision: revision };

export const SuperCommandSchema = z.strictObject({
  commandId: id,
  expiresAt: z.int().positive(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('configure'), enabled: z.boolean(), expectedRevision: revision }),
    z.strictObject({ type: z.literal('conversation.archive'), conversationId: id, expectedRevision: revision }),
    z.strictObject({ type: z.literal('conversation.create'), title: text.max(120), brief: id.optional() }),
    z.strictObject({ type: z.literal('policy.change'), revision, expectedRevision: revision,
      option: z.enum(['manual','recommend','automatic','enable','disable','clear','freeze','resume','adopt','rollback',
        'balanced','conservative','aggressive']) }),
    z.strictObject({ type: z.literal('watch.prepare'), ...watchTarget, plan: WatchPlanSchema }),
    z.strictObject({ type: z.literal('watch.approve'), ...watchTarget, pin }),
    z.strictObject({ type: z.literal('watch.control'), ...watchTarget, operation: z.enum(['stop','pause','discard','remove']) }),
    z.strictObject({ type: z.literal('brief.configure'), enabled: z.boolean(), revision, expectedRevision: revision }),
    z.strictObject({ type: z.literal('brief.cancel'), id, expectedRevision: revision }),
    z.strictObject({ type: z.literal('task.takeover'), ...target, release: z.boolean() }),
    z.strictObject({ type: z.literal('message.correct'), ...source, text }),
    z.strictObject({ type: z.literal('message.withdraw'), ...source }),
    z.strictObject({ type: z.literal('message.append'), conversationId: id, text,
      context: z.strictObject({ ...projectScope, expectedRevision: revision }).optional() }),
    z.strictObject({
      type: z.literal('task.create'),
      conversationId: id,
      projectId: id,
      environmentRevision: revision,
      expectedRevision: revision.optional(),
      source: z.strictObject({ pin: z.string().regex(/^[a-f0-9]{64}$/),
        operation: z.enum(['develop', 'accept', 'recover']) }).optional(),
      replaces: z.strictObject({ taskId: id, attempt: id, branch: z.enum(['branchA','branchB']).optional() }).optional(),
      goal: text, inputs: SuperInputsSchema.optional(), directOnly: z.literal(true).optional(), orchestrate: z.union([z.literal(true), PlannerOrderSchema]).optional(), model: model.optional(), requireController: z.literal(true).optional(),
    }),
    z.strictObject({ type: z.literal('task.pause'), ...target }),
    z.strictObject({ type: z.literal('task.cancel'), ...target }),
    z.strictObject({ type: z.literal('task.retry'), ...target }),
    z.strictObject({ type: z.literal('task.revise'), ...target, goal: text }),
    z.strictObject({ type: z.literal('task.request'), ...target }),
    z.strictObject({ type: z.literal('task.decide'), ...target, ticket: id, allow: z.boolean() }),
    z.strictObject({ type: z.literal('task.link'), conversationId: id, taskId: id }),
  ]),
});
export type SuperCommand = z.infer<typeof SuperCommandSchema>;

export const SuperResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), id: z.union([id, z.literal('settings')]), cursor: revision }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(['expired', 'disabled', 'conflict', 'unavailable']) }),
]);
export type SuperResult = z.infer<typeof SuperResultSchema>;

export const SuperChangeSchema = z.strictObject({
  cursor: revision,
  kind: z.enum(['configure', 'conversation.create', 'conversation.archive', 'message.append', 'message.correct', 'message.withdraw', 'message.invalidate', 'task.create', 'task.link', 'task.running', 'task.waiting', 'task.verifying',
    'task.pause', 'task.cancel', 'task.retry', 'task.revise', 'task.request', 'task.decide', 'task.delivered', 'task.step']),
  objectId: z.union([id, z.literal('settings')]),
  title: text.max(120).optional(),
  at: revision,
});
export type SuperChange = z.infer<typeof SuperChangeSchema>;

const taskStatus = z.enum(['queued', 'running', 'waiting', 'verifying', 'checking', 'cancelled', 'delivered']);
const links = { id, afterId: id.optional(), limit: z.int().min(1).max(100) };
const taskOptions = { workflow: z.literal(true).optional(), adaptiveText: z.literal(true).optional(), orchestrate: z.literal(true).optional(), plannerOrder: z.literal(true).optional(), branchRevision: z.literal(true).optional(), matterHistory: z.literal(true).optional(), inputFiles: z.literal(true).optional(), ownership: z.literal(true).optional(), plannerUsage: z.literal(true).optional(), totalUsage: z.literal(true).optional() };
export const SuperQuerySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('conversation'), ...links }),
  z.strictObject({ type: z.literal('task'), ...links, ...taskOptions, fileReport: revision.optional() }),
  z.strictObject({ type: z.literal('history'), id, expectedRevision: revision, topic: id.nullable().optional(),
    before: revision.optional(), topicBefore: revision.optional(), activeBefore: revision.optional(),
    locate: z.union([id, revision]).optional(), limit: z.int().min(1).max(60),
    ...taskOptions }),
  z.strictObject({ type: z.literal('matterPlanner'), id, ...projectScope, label: text.max(104), limit: z.literal(1) }),
  z.strictObject({ type: z.literal('activity'), id, after: revision, limit: z.int().min(1).max(100) }),
  z.strictObject({ type: z.literal('messages'), id, replyTo: id.optional(), after: revision, limit: z.int().min(1).max(10) }),
  z.strictObject({ type: z.literal('taskPage'), id, offset: revision, limit: z.int().min(1).max(100),
    filter: z.union([taskStatus, z.literal('pending'), z.literal('all')]) }),
]);
export type SuperQuery = z.infer<typeof SuperQuerySchema>;

const fileRole = z.strictObject({
  verdict: z.enum(['passed', 'item_failed', 'checker_rejected', 'unverified']),
  items: z.array(z.enum(['passed', 'failed', 'unverified'])).min(1).max(128),
}).refine(({ verdict, items }) => {
  if (verdict === 'unverified') return items.every(item => item === 'unverified');
  if (items.includes('unverified')) return false;
  return items.includes('failed') === (verdict === 'item_failed');
});

const usageTotals = {
  synthetic: z.boolean(),
  settledMicros: revision.nullable(), pendingMicros: revision.nullable(),
  pendingCalls: revision, unmeteredCalls: revision,
  initialLimitMicros: revision.nullable(),
};

const taskView = z.strictObject({
    type: z.literal('task'), id, goal: text, projectId: id, environmentRevision: revision,
    taskRevision: revision,
    inputNames: z.array(inputName).min(1).max(4).optional(),
    workflow: z.strictObject({
      attempt: id,
      matterTopic: id.optional(),
      mergeEngine: z.enum(['codex','gemini','claude']).optional(),
      reused: z.strictObject({ taskId: id, attempt: id, branch: z.enum(['branchA','branchB']) }).optional(),
      candidate: z.hash('sha256').optional(),
      steps: z.array(z.strictObject({
        role: z.enum(['planner','fallback1','fallback2','worker','branchA','branchB','refine','merge','direct','answer','alternative','synthesis','implementation','tests','review','verification']),
        engine: z.enum(['codex','gemini','claude','local']),
        selection: z.enum(['low','medium','gemini-4-neon-low','gemini-4-neon-medium','haiku','sonnet']).optional(),
        started: revision, ended: revision.optional(),
        status: z.enum(['running','returned','refused','unknown','passed','failed','interrupted']),
      })).max(6),
    }).optional(),
    fileReport: z.strictObject({ scope: z.literal('file-check-v1'), review: fileRole, tests: fileRole }).nullable().optional(),
    controller: z.strictObject({
      totalUsage: z.strictObject(usageTotals).optional(),
      usage: z.strictObject({
        ...usageTotals,
        last: z.strictObject({
          inputTokens: revision, reservedMicros: revision,
          settlement: z.strictObject({ outputTokens: revision, micros: revision }).nullable(),
        }).nullable(),
      }).optional(),
      pin: model.optional(), calls: revision, totalCalls: revision.optional(),
      deadline: revision.optional(), maxConcurrent: revision.optional(),
      last: z.strictObject({ model, version: model.optional(), tier, used: revision, budget: revision,
        reason: z.enum(['initial', 'pinned', 'requested', 'invalid_plan', 'summary']) }).optional(),
    }).optional(),
    ownership: z.enum(['mine','other','free','draining']).optional(), checksAvailable: z.boolean(),
    steps: z.array(z.strictObject({
      step: z.enum(['implementation', 'samples', 'integration']),
      status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
    })).max(3).optional(),
    previous: z.strictObject({ revision, review: z.boolean(), tests: z.boolean() }).optional(),
    approval: z.strictObject({ ticket: id, expiresAt: revision }).optional(),
    status: taskStatus,
    reason: z.enum(['disabled', 'read_denied', 'read_expired', 'read_unknown', 'interrupted', 'environment_changed', 'execution_failed', 'executor_unavailable',
      'deadline_exceeded', 'concurrency_limit', 'budget_exhausted', 'model_unavailable', 'answered', 'needs_clarification', 'paused', 'reference_changed', 'revised', 'denied', 'verification_failed']).nullable(),
    evidence: z.strictObject({ candidate: z.boolean(), independent: z.boolean(),
      review: z.boolean().optional(), tests: z.boolean().optional() }),
    conversationIds: z.array(id).max(100),
  });
const historyTopic = z.strictObject({ id, title: text.max(120), cursor: revision });
const messageView = z.strictObject({
    type: z.literal('messages'), id,
    messages: z.array(z.strictObject({ cursor: revision, at: revision, text,
      context: z.strictObject({ ...projectScope, sourceRevision: z.int().positive(), withdrawn: z.boolean() }).optional(),
      reply: z.strictObject({ taskId: id, type: z.enum(['answer', 'clarify']), invalid: z.boolean() }).optional(),
    })).max(10),
  });

export const SuperViewSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('conversation'), id, title: text.max(120), taskIds: z.array(id).max(100),
  }),
  taskView,
  messageView,
  z.strictObject({ type: z.literal('history'), id, cursor: revision, selected: id.optional(),
    topics: z.array(historyTopic).max(51),
    moreTopics: revision.optional(), before: revision.optional(), moreActive: revision.optional(),
    tasks: z.array(taskView).max(66), messages: z.array(messageView.shape.messages.element).max(60),
    activity: z.array(SuperChangeSchema).max(660) }),
  z.strictObject({ type: z.literal('matterPlanner'), id, engine: z.enum(['codex','claude','gemini']).optional() }),
  z.strictObject({ type: z.literal('activity'), id, topic: historyTopic.optional(), changes: z.array(SuperChangeSchema).max(100) }),
  z.strictObject({ type: z.literal('taskPage'), id, total: revision, taskIds: z.array(id).max(100) }),
]);
export type SuperView = z.infer<typeof SuperViewSchema>;

const label = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u);
export const ActionPreviewSchema = z.strictObject({
  taskId: id, ticket: z.string().regex(/^action:[0-9a-f-]{36}$/), expires: revision,
  action: z.enum(['synthetic.commit', 'staging.read']), account: label, target: label,
  change: label, impact: label, candidate: z.hash('sha256'),
});
export type ActionPreview = z.infer<typeof ActionPreviewSchema>;
