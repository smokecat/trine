import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { PermissionModeSchema } from '@trine/core';
export const MAX_LINE_BYTES = 64 * 1024;

export const INPUT_LIMIT = 32 * 1024;
const text = z.string().refine(t => Buffer.byteLength(t) <= INPUT_LIMIT).transform(t => t.trimEnd()).pipe(z.string().min(1));
const id = z.string().min(1).max(128).regex(/^[^\x00-\x1f]+$/);
export const sessionSend = z.object({
  op: z.literal('session.send'), sessionId: id, text, allowBypass: z.boolean(),
}).strict();
export const sessionNew = z.object({
  op: z.literal('session.new'), cwd: z.string().min(1).max(4096), text,
  engine: z.enum(['claude', 'codex', 'gemini']), permissionMode: PermissionModeSchema,
  allowBypass: z.boolean(), model: id.optional(),
}).strict();
export type SessionRequest = z.infer<typeof sessionSend> | z.infer<typeof sessionNew>;
export type SessionReceipt = { sessionId: string; clientMsgId: string; queued: boolean };

export function boundedFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > INPUT_LIMIT) throw new Error('仅接受不超过 32 KiB 的普通文件');
    const buffer = Buffer.alloc(INPUT_LIMIT + 1);
    let used = 0;
    while (used <= INPUT_LIMIT) {
      const n = readSync(fd, buffer, used, buffer.length - used, null);
      if (n === 0) break;
      used += n;
    }
    if (used > INPUT_LIMIT) throw new Error('输入超过 32 KiB');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used));
  } finally { closeSync(fd); }
}

export function parseSession(args: readonly string[]) {
  const verb = args[0];
  if (verb !== 'new' && verb !== 'send') throw new Error('请使用 session new 或 session send');
  const flags = new Map<string,string>();
  const allowed = ['--home', '--allow-bypass-permissions', '--text-file',
    ...(verb === 'new' ? ['--prompt', '--cwd', '--model', '--engine', '--permission-mode'] : ['--id', '--text'])];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const name = arg.startsWith('--home=') ? '--home' : arg;
    if (!allowed.includes(name) || flags.has(name)) throw new Error('未知或重复的 session 参数');
    const value = name === '--allow-bypass-permissions' ? 'yes' : arg !== name ? arg.slice(7) : args[++i];
    if (!value) throw new Error(`${name} 需要一个值`);
    flags.set(name, value);
  }
  const inline = flags.get(verb === 'new' ? '--prompt' : '--text');
  const file = flags.get('--text-file');
  if ((inline === undefined) === (file === undefined)) throw new Error('请提供一项消息文本或 --text-file');
  const input = file ? boundedFile(file) : inline;
  const allowBypass = flags.has('--allow-bypass-permissions');
  const cwd = flags.get('--cwd');
  const parsed = verb === 'new' ? sessionNew.safeParse({
    op: 'session.new', cwd: cwd ? resolve(cwd) : undefined, text: input, allowBypass,
    engine: flags.get('--engine') ?? 'claude', model: flags.get('--model'),
    permissionMode: flags.get('--permission-mode') ?? 'default',
  }) : sessionSend.safeParse({ op: 'session.send', sessionId: flags.get('--id'), text: input, allowBypass });
  if (!parsed.success) throw new Error('检查会话 ID、目录、引擎、权限和消息（非空，最多 32 KiB）');
  const request = parsed.data;
  if (request.op === 'session.new' && request.permissionMode === 'bypassPermissions' && !allowBypass)
    throw new Error('完全访问需要 --allow-bypass-permissions');
  if (Buffer.byteLength(JSON.stringify(request)) >= MAX_LINE_BYTES) throw new Error('控制消息编码后过长');
  return { request, home: flags.get('--home') };
}
