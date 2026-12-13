import { z } from 'zod';

const id = z.uuid();
const revision = z.int().nonnegative();
const text = z.string().trim().min(1).max(8192);

export const SuperProjectsSchema = z.array(z.strictObject({
  projectId: id, label: text.max(120), revision,
})).max(100).refine(items => new Set(items.map(item => item.projectId)).size === items.length);
export type SuperProject = z.infer<typeof SuperProjectsSchema>[number];

// 设备只引用 agent 已认可的项目版本。运行目录、账号、引擎配置由机器解析。
export const SuperCommandSchema = z.strictObject({
  commandId: id,
  expiresAt: z.int().positive(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('configure'), enabled: z.boolean(), expectedRevision: revision }),
    z.strictObject({ type: z.literal('conversation.create'), title: text.max(120) }),
    z.strictObject({ type: z.literal('message.append'), conversationId: id, text }),
    z.strictObject({
      type: z.literal('task.create'),
      conversationId: id,
      projectId: id,
      environmentRevision: revision,
      expectedRevision: revision.optional(),
      goal: text,
    }),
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
  kind: z.enum(['configure', 'conversation.create', 'message.append', 'task.create', 'task.link', 'task.running', 'task.waiting', 'task.verifying']),
  objectId: z.union([id, z.literal('settings')]),
  title: text.max(120).optional(),
  at: revision,
});
export type SuperChange = z.infer<typeof SuperChangeSchema>;

const links = { id, afterId: id.optional(), limit: z.int().min(1).max(100) };
export const SuperQuerySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('conversation'), ...links }),
  z.strictObject({ type: z.literal('task'), ...links }),
  z.strictObject({ type: z.literal('messages'), id, after: revision, limit: z.int().min(1).max(10) }),
]);
export type SuperQuery = z.infer<typeof SuperQuerySchema>;

export const SuperViewSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('conversation'), id, title: text.max(120), taskIds: z.array(id).max(100),
  }),
  z.strictObject({
    type: z.literal('task'), id, goal: text, projectId: id, environmentRevision: revision,
      expectedRevision: revision.optional(),
    status: z.enum(['queued', 'running', 'waiting', 'verifying']),
    reason: z.enum(['disabled', 'interrupted', 'environment_changed', 'execution_failed', 'executor_unavailable']).nullable(),
    evidence: z.strictObject({ candidate: z.boolean(), independent: z.literal(false) }),
    conversationIds: z.array(id).max(100),
  }),
  z.strictObject({
    type: z.literal('messages'), id,
    messages: z.array(z.strictObject({ cursor: revision, at: revision, text })).max(10),
  }),
]);
export type SuperView = z.infer<typeof SuperViewSchema>;
