import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LONG_TASK_DEFAULTS, LongTaskCommandSchema, LongTaskSpecSchema, type LongTask } from '@trine/core';
import { z } from 'zod';
import { boundedFile, MAX_LINE_BYTES } from './session.ts';
import type { ControlClient } from './client.ts';

export const taskRequest = z.strictObject({
  op: z.literal('task'),
  command: LongTaskCommandSchema,
  cwd: z.string().min(1).max(4096).optional(),
  allowBypass: z.boolean(),
  nonce: z.string().uuid().optional(),
});
export type TaskRequest = z.infer<typeof taskRequest>;
export interface TaskInvocation {
  name: 'task'; request: TaskRequest; watch: 'wait' | 'events' | undefined; timeout: number;
}

// A process able to reach control.sock from a restricted workspace must not
// be able to change criteria or grant itself a broader execution policy. For
// writes also require one-use proof of write access to the private agent home.
function marker(home: string, request: TaskRequest) {
  const canonical = JSON.stringify(taskRequest.parse(request));
  return join(home, '.task-' + createHash('sha256').update(canonical).digest('hex'));
}
function readOnly(request: TaskRequest) {
  return ['get', 'list', 'inspect'].includes(request.command.action);
}
export function consumeTaskAuthorization(home: string, request: TaskRequest) {
  if (readOnly(request)) return true;
  if (!request.nonce) return false;
  try {
    const path = marker(home, request);
    const stat = lstatSync(path);
    const age = Date.now() - stat.mtimeMs;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 || age < -1000 || age > 30000) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

export async function withTaskAuthorization<T>(home: string, request: TaskRequest, send: (req: TaskRequest) => Promise<T>) {
  if (readOnly(request)) return send(request);
  const authorized = { ...request, nonce: randomUUID() };
  const path = marker(home, authorized);
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  try { return await send(authorized); }
  finally {
    try { unlinkSync(path); } catch { /* consumed by the daemon */ }
  }
}

export function parseTask(args: readonly string[]): { command: TaskInvocation; home?: string } {
  const [verb, ...rest] = args;
  const watch = verb === 'wait' || verb === 'events' ? verb : undefined;
  const action = watch || verb === 'status' || verb === 'result' ? 'get' : verb;
  const flags = new Map<string, string>();
  const allowed = ['--home', ...(action === 'list' ? ['--session', '--before'] : action === 'inspect' ? ['--session'] : ['--id']),
    ...(watch ? ['--timeout'] : []),
    ...(action === 'start' ? ['--cwd', '--session', '--adopt'] : []),
    ...(action === 'start' || action === 'edit' ? ['--spec'] : []),
    ...(action === 'get' || action === 'list' || action === 'start' || action === 'inspect' ? [] : ['--revision']),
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
    // Editing must not silently drop an existing check or reset a budget.
    const parsed = LongTaskSpecSchema.safeParse(action === 'edit' ? raw : { ...LONG_TASK_DEFAULTS, ...raw });
    if (!parsed.success) throw new Error('无效的任务设置：' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
    spec = parsed.data;
    if (spec.engineMode === 'full' && !allowBypass) throw new Error('完全访问需要 --allow-bypass-permissions');
  }
  if (action === 'start' && !!cwd === !!sessionId) throw new Error('请选择 --cwd 或 --session 之一');
  if (flags.has('--adopt') && !sessionId) throw new Error('--adopt 仅用于已核对的现有会话');
  const command = LongTaskCommandSchema.safeParse({
    action, ...(id && { id }), ...(spec && { spec }),
    ...(cwd ? { sessionId: 'new' } : sessionId ? { sessionId } : {}),
    ...(flags.has('--before') && { before: Number(flags.get('--before')) }),
    ...(flags.has('--revision') && { revision: Number(flags.get('--revision')) }),
    ...(flags.has('--adopt') && { adopt: flags.get('--adopt') }),
  });
  if (!command.success) throw new Error('请检查任务操作、UUID 及 --revision 版本号');
  const request: TaskRequest = { op: 'task', command: command.data, allowBypass, ...(cwd && { cwd: resolve(cwd) }) };
  if (Buffer.byteLength(JSON.stringify(request)) + 64 >= MAX_LINE_BYTES) throw new Error('控制消息过长');
  return { command: { name: 'task', request, watch, timeout }, home: flags.get('--home') };
}

export function taskExit(task: LongTask): number | undefined {
  if (task.pendingStop) return task.reason.startsWith('停止未确认') ? 3 : undefined;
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
  let last = -1, disconnectedAt = 0;
  for (;;) {
    if (Date.now() >= end) return 124;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      client.request(request),
      new Promise<null>(done => {
        timer = setTimeout(() => done(null), Math.min(end - Date.now(), watch ? 30000 : 120000));
      }),
    ]).finally(() => clearTimeout(timer));
    if (watch && !response) {
      disconnectedAt ||= Date.now();
      if (Date.now() >= end) return 124;
      if (Date.now() - disconnectedAt < 60000) {
        await Bun.sleep(Math.min(1000, end - Date.now()));
        continue;
      }
    }
    disconnectedAt = 0;
    if (response?.ev !== 'task.result') {
      print(JSON.stringify({ ok: false, ...('id' in request.command && { id: request.command.id }),
        error: response?.ev === 'error' ? response.message : '控制连接中断，请核对 Agent 和任务 ID' }));
      return 1;
    }
    const result = response.result;
    if (!result.ok || !watch || !result.task) {
      print(JSON.stringify(!result.ok && request.command.action === 'start' ? { ...result, id: request.command.id } : result));
      return result.ok ? 0 : 1;
    }
    const t = result.task;
    const code = taskExit(t);
    if ((watch === 'events' && last !== t.updatedAt) || code !== undefined) print(JSON.stringify(result));
    if (code !== undefined) return code;
    last = t.updatedAt;
    if (Date.now() >= end) return 124;
    await Bun.sleep(Math.max(0, Math.min(1500, end - Date.now())));
  }
}
