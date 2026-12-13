/** 只供离线人工核对。主文件原子发布代次和摘要，旧备份随即失效。
 * 摘要仅检测错配和损坏，无法防止两文件一起回滚或本机篡改。 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AgentStateFile } from './state.ts';

const Stamp = z.object({ generation: z.string().uuid(), digest: z.string().length(64) });
const Header = z.object({ v: z.literal(1), machineId: z.string().min(1), recovery: Stamp });
const Preference = z.object({
  sessionId: z.string().min(1),
  engine: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
}).strict();
const Snapshot = z.object({
  v: z.literal(1), machineId: z.string().min(1), generation: z.string().uuid(),
  preferences: z.array(Preference),
}).strict();

function digest(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

type Config = Pick<AgentStateFile, 'machineId' | 'sessions' | 'rewinds'>;

export function snapshot(data: Config, generation: string = randomUUID()) {
  const preferences = Object.entries(data.sessions)
    .filter(([id]) => !Object.hasOwn(data.rewinds ?? {}, id))
    .map(([sessionId, { engine, model, effort }]) => ({
      sessionId, engine: engine ?? 'claude', model, effort,
    }));
  const payload = JSON.stringify({ v: 1, machineId: data.machineId, generation, preferences });
  return { stamp: { generation, digest: digest(payload) }, payload };
}

export async function readJsonFile(path: string): Promise<unknown> {
  const bytes = await readFile(path);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function currentSnapshot(data: Config, raw: unknown) {
  const header = Header.safeParse(raw);
  if (!header.success) return undefined;
  const { generation, digest } = header.data.recovery;
  const result = snapshot(data, generation);
  return result.stamp.digest === digest ? result : undefined;
}

export async function readMatchingPreferences(path: string, machineId: string, raw: unknown) {
  const header = Header.parse(raw);
  const payload = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path + '.preferences'));
  const backup = Snapshot.parse(JSON.parse(payload));
  if (header.machineId !== machineId || backup.machineId !== machineId ||
      header.recovery.generation !== backup.generation || header.recovery.digest !== digest(payload)) {
    throw new Error('配置备份与当前身份或代次不匹配');
  }
  return backup.preferences;
}
