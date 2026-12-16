import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { LONG_TASK_DEFAULTS, LongTaskCommandSchema, LongTaskSpecSchema, type LongTask } from '@trine/core';
import { z } from 'zod';
import { boundedFile, MAX_LINE_BYTES } from './session.ts';
import type { ControlClient } from './client.ts';

export const taskRequest = z.strictObject({
  op: z.literal('task'),
  command: LongTaskCommandSchema,
  cwd: z.string().min(1).max(4096).optional(),
  allowBypass: z.boolean(),
});
export type TaskRequest = z.infer<typeof taskRequest>;
export interface TaskInvocation {
  name: 'task'; request: TaskRequest; watch: 'wait' | 'events' | undefined; timeout: number;
}

export function parseTask(args: readonly string[]): { command: TaskInvocation; home?: string } {
  const [verb, ...rest] = args;
  const watch = verb === 'wait' || verb === 'events' ? verb : undefined;
  const action = watch || verb === 'status' || verb === 'result' ? 'get' : verb;
  const flags = new Map<string, string>();
  const allowed = ['--home', ...(action === 'list' ? ['--session', '--before'] : ['--id']),
    ...(watch ? ['--timeout'] : []),
    ...(action === 'start' ? ['--cwd', '--session'] : []),
    ...(action === 'start' || action === 'edit' ? ['--spec'] : []),
    ...(action === 'get' || action === 'list' || action === 'start' ? [] : ['--revision']),
    ...(['start', 'resume', 'edit'].includes(action ?? '') ? ['--allow-bypass-permissions'] : [])];
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]!;
    if (!allowed.includes(key) || flags.has(key)) throw new Error('未知或重复的 task 参数');
    const value = key === '--allow-bypass-permissions' ? 'yes' : rest[++i];
    if (!value || value.startsWith('--')) throw new Error(key + ' 缺少参数');
    flags.set(key, value);
  }
  const cwd = flags.get('--cwd');
  const sessionId = flags.get('--session');
  const allowBypass = flags.has('--allow-bypass-permissions');
  const timeout = Number(flags.get('--timeout') ?? 0);
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error('--timeout 需要非负秒数');
  const id = flags.get('--id') ?? (action === 'start' ? randomUUID() : undefined);
  let spec;
  if (action === 'start' || action === 'edit') {
    const path = flags.get('--spec');
    if (!path) throw new Error('需要 --spec JSON 文件');
    let raw;
    try { raw = JSON.parse(boundedFile(path)); } catch { throw new Error('无法读取任务 JSON 文件'); }
    const parsed = LongTaskSpecSchema.safeParse({ ...LONG_TASK_DEFAULTS, ...raw });
    if (!parsed.success) throw new Error('无效的任务设置：' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
    spec = parsed.data;
    if (spec.engineMode === 'full' && !allowBypass) throw new Error('完全访问需要 --allow-bypass-permissions');
  }
  if (action === 'start' && !!cwd === !!sessionId) throw new Error('请选择 --cwd 或 --session 之一');
  const command = LongTaskCommandSchema.safeParse({
    action, ...(id && { id }), ...(spec && { spec }),
    ...(cwd ? { sessionId: 'new' } : sessionId ? { sessionId } : {}),
    ...(flags.has('--before') && { before: Number(flags.get('--before')) }),
    ...(flags.has('--revision') && { revision: Number(flags.get('--revision')) }),
  });
  if (!command.success) throw new Error('请检查任务操作、UUID 及 --revision 版本号');
  const request: TaskRequest = { op: 'task', command: command.data, allowBypass, ...(cwd && { cwd: resolve(cwd) }) };
  if (Buffer.byteLength(JSON.stringify(request)) >= MAX_LINE_BYTES) throw new Error('控制消息过长');
  return { command: { name: 'task', request, watch, timeout }, home: flags.get('--home') };
}

export function taskExit(task: LongTask): number | undefined {
  if (task.pendingStop) return 3;
  switch (task.status) {
    case 'passed': case 'accepted': return 0;
    case 'cancelled': case 'stopped': return 4;
    case 'limited': return 5;
    case 'blocked': case 'paused': case 'review': return 3;
    default: return undefined;
  }
}

export async function runTask(invocation: TaskInvocation, client: Pick<ControlClient, 'request'>, print: (s: string) => void) {
  const { request, watch, timeout } = invocation;
  const end = timeout ? Date.now() + timeout * 1000 : Infinity;
  let last = -1;
  for (;;) {
    const response = await client.request(request);
    if (response?.ev !== 'task.result') {
      print(JSON.stringify({ ok: false, error: response?.ev === 'error' ? response.message : '控制连接中断，请按任务 ID 核对' }));
      return 1;
    }
    const result = response.result;
    if (!result.ok || !watch || !result.task) {
      print(JSON.stringify(result));
      return result.ok ? 0 : 1;
    }
    const t = result.task;
    const code = taskExit(t);
    if ((watch === 'events' && last !== t.updatedAt) || code !== undefined) print(JSON.stringify(result));
    if (code !== undefined) return code;
    last = t.updatedAt;
    if (Date.now() >= end) return 124;
    await Bun.sleep(Math.min(1500, end - Date.now()));
  }
}
