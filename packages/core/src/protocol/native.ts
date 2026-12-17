import { z } from 'zod';

const id = z.uuid();
const count = z.int().nonnegative();
export const NativeProvider = z.enum(['codex', 'claude', 'gemini']);
export const NativeModel = z.strictObject({
  engine: NativeProvider,
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]{0,159}$/),
  effort: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
});
export type NativeModel = z.infer<typeof NativeModel>;
export const NativeEngineAccess = z.enum(['full','restricted']);
export const NativeProjectInfo = z.strictObject({
  aliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  sources: z.array(z.strictObject({
    name: z.string().trim().min(1).max(120),
    identity: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(512),
  })).max(12).optional(),
});
const libraryQuery = z.strictObject({
  tasksAt: count, notesAt: count, query: z.string().max(200).optional(), taskId: id.optional(),
});
export type NativeLibraryQuery = z.infer<typeof libraryQuery>;
const library = z.strictObject({
  projectId:id.optional(),
  ...NativeProjectInfo.shape,
  title: z.string().max(512), revision: count,
  repository: z.string().max(512).nullable(),
  workspace: z.strictObject({kind:z.enum(['ssh','local']),alias:z.string().max(128),path:z.string().max(2048)}).nullable(),
  tasks: z.array(z.strictObject({
    id,topicId:id,title:z.string().max(120),revision:count,
    status:z.enum(['registered','blocked','done','cancelled']),
  })).max(25),
  nextTask: count.optional(),
  detail:z.strictObject({
    id, objective:z.string().max(3000), progress:z.string().max(2000).optional(), source:z.string().max(512).optional(),
  }).optional(),
  notes:z.array(z.strictObject({
    id,title:z.string().max(120),kind:z.enum(['source','decision','todo','evidence','note']),
    text:z.string().max(5000),source:z.string().max(512),revision:count,taskId:id.optional(),
    projectChanged:z.boolean(),taskChanged:z.boolean(),status:z.enum(['active','done','withdrawn']),
  })).max(2),
  nextNote:count.optional(),
});
const scope = { topicId: id, projectId: id.optional(), chat: z.literal(true).optional() };
const access = z.enum(['read', 'confirm', 'auto']);
const change = { ...scope, revision: count, commandId: id, expires: count };
const pending = z.strictObject({ ticket:id, question:z.string().max(65536), expires:count,
  kind:z.enum(['question','approval']) });
const job = z.strictObject({
  id, role:z.enum(['analysis','review','execute']), model:NativeModel, engineAccess:NativeEngineAccess,
  status:z.enum(['running','reported','failed','unknown']), summary:z.string().max(512),
});
const group = z.strictObject({
  id,runId:id,projectId:id.optional(),version:count,title:z.string().max(160),
  status:z.enum(['running','waiting','paused','blocked','answered','cancelled']),
  controller:NativeModel,engineAccess:NativeEngineAccess,access,workers:z.array(NativeProvider).max(3),
  pending:pending.optional(),review:z.literal(true).optional(),draining:z.literal(true).optional(),
  verified:z.literal(true).optional(),jobs:z.array(job).max(8),summary:z.string().max(1024),
  calls:count,tokens:count,updatedAt:count,
});
export type NativeGroup = z.infer<typeof group>;
// Older clients strictly validate group keys. These summary prefixes are
// display hints for blocked/paused and answered groups, never authorization.
export const NATIVE_RECOVERY_BLOCKED = '本组无法继续或替换。';
export const NATIVE_REWORK_BLOCKED = '本组无法返工。';
export const NativeOperationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('view'), ...scope, latest: z.literal(true).optional(), before: count.optional(),
    library: libraryQuery.optional(), lookup: id.optional(),groupsAt:count.optional(),groupId:id.optional() }),
  z.strictObject({ type: z.literal('send'), ...change, text: z.string().min(1).max(32768).refine(s => !!s.trim()),
    controller: NativeModel, access, workers: z.array(NativeProvider).max(3),
    autoProject: z.literal(true).optional(), autoController: z.literal(true).optional(),
    engineAccess: NativeEngineAccess.optional(),
    // A switch explicitly acknowledges the previous run and its receipts.
    switchFrom: id.optional(), resume: id.optional() }),
  z.strictObject({ type: z.literal('cancel'), ...change, runId: id }),
  z.strictObject({type:z.literal('control'), ...change,chat:z.literal(true),groupId:id,runId:id,version:count,
    action:z.enum(['pause','resume','append','replace','rework','verify','reconcile']),
    text:z.string().trim().min(1).max(8192).optional(),
  }).refine(op => ['append','replace','rework'].includes(op.action) === !!op.text),
  z.strictObject({ type: z.literal('answer'), ...change, runId: id, ticket: id,
    answer: z.union([z.boolean(), z.string().min(1).max(8192)]) }),
]);
export type NativeOperation = z.infer<typeof NativeOperationSchema>;

const engineInfo = NativeModel.extend({
  quota: z.enum(['available', 'unknown', 'exhausted', 'unavailable']),
});
const event = z.strictObject({
  projectId: id.optional(),
  seq: count, at: count, runId: id, engine: NativeProvider,
  kind: z.enum(['request', 'progress', 'question', 'approval', 'answer', 'tool', 'receipt', 'reply', 'blocked', 'cancelled', 'usage']),
  text: z.string().max(65536), tokens: count.optional(), costUsd: z.number().nonnegative().optional(),
});
export const NativeViewSchema = z.strictObject({
  topicId:id, projectId:id.optional(), revision: count, library: library.optional(),
  chat:z.strictObject({engineAccess:NativeEngineAccess}).optional(),
  groups:z.array(group).max(24).optional(),
  nextGroupsAt:count.optional(),
  delivery: z.strictObject({
    commandId: id, checkedAt: count, runId: id.optional(), projectId: id.optional(),
  }).optional(),
  engines: z.array(engineInfo).max(3),
  projects: z.array(z.strictObject({ id, title: z.string().max(512) })).max(1000),
  rules: z.array(z.string().max(128)).max(100),
  roots: z.array(z.string().max(128)).max(100),
  ssh: z.array(z.string().max(128)).max(100),
  delegation: z.boolean(), parallel: z.boolean(), callLimit: count, tokenBudget: count,
  run: z.strictObject({
    id, grantChanged: z.literal(true).optional(), status: z.enum(['running', 'waiting', 'answered', 'blocked', 'cancelled']),
    controller: NativeModel, access, workers: z.array(NativeProvider).max(3),
    autoController:z.literal(true).optional(), engineAccess:NativeEngineAccess.optional(), route:z.string().max(240).optional(),
    calls: count, tokens: count, costUsd: z.number().nonnegative(), unpriced: count, unmetered: count,
    pending:pending.optional(),
  }).optional(),
  events: z.array(event).max(100), more: z.boolean(),
  tasks: z.array(z.strictObject({
    projectId:id.optional(),
    taskId: id, taskRevision: count, id, sessionId: z.string().max(128).optional(),
    status: z.string().max(64), revision: count, reason: z.string().max(1024),
    tokensUsed: count, tokenBudget: count, deadline: count,
  })).max(100),
});
export type NativeView = z.infer<typeof NativeViewSchema>;
export type NativeEvent = NativeView['events'][number];
