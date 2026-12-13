import { z } from 'zod';

const id = z.uuid();
const revision = z.int().nonnegative();
const text = z.string().trim().min(1).max(8192);

// 设备只引用 agent 已认可的项目版本。运行目录、账号、引擎配置由机器解析。
export const SuperCommandSchema = z.strictObject({
  commandId: id,
  expiresAt: z.int().positive(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('configure'), enabled: z.boolean(), expectedRevision: revision }),
    z.strictObject({ type: z.literal('conversation.create'), title: text.max(120) }),
    z.strictObject({
      type: z.literal('task.create'),
      conversationId: id,
      projectId: id,
      environmentRevision: revision,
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
  kind: z.enum(['configure', 'conversation.create', 'task.create', 'task.link', 'task.running', 'task.waiting', 'task.verifying']),
  objectId: z.union([id, z.literal('settings')]),
  at: revision,
});
export type SuperChange = z.infer<typeof SuperChangeSchema>;
