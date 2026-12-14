import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { CLAUDE_EFFORT_LEVELS } from '@trine/core';
import { defaultProjectsDir, projectDirName } from './subagent-history.ts';

const MAX_BYTES = 4 * 1024 * 1024;
type Hint = { plan?: true; effort?: string };
type Row = Record<string, unknown>;

/** Walk only the ancestry of the last primary message. Never follow a sidechain or an incomplete branch. */
function hints(text: string, sessionId: string, cwd: string): Hint {
  const rows = new Map<string, Row>();
  let leaf: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row: Row = JSON.parse(line);
    if (row.isSidechain === true || typeof row.uuid !== 'string') continue;
    if (rows.has(row.uuid)) return {};
    rows.set(row.uuid, row);
    if (row.type === 'user' || row.type === 'assistant') leaf = row.uuid;
  }
  const hint: Hint = {};
  let modeSeen = false;
  let effortSeen = false;
  while (leaf !== undefined) {
    const row = rows.get(leaf);
    if (!row || row.sessionId !== sessionId || row.cwd !== cwd || row.isSidechain !== false) return {};
    rows.delete(leaf);
    if (!modeSeen && row.type === 'user' && Object.hasOwn(row, 'permissionMode')) {
      modeSeen = true;
      if (row.permissionMode === 'plan') hint.plan = true;
    }
    if (!effortSeen && row.type === 'assistant' && Object.hasOwn(row, 'effort')) {
      effortSeen = true;
      const effort = CLAUDE_EFFORT_LEVELS.find(value => value === row.effort);
      if (effort) hint.effort = effort;
    }
    if (row.parentUuid === null) return hint;
    if (typeof row.parentUuid !== 'string') return {};
    leaf = row.parentUuid;
  }
  return {};
}

export async function resumePreferences(sessionId: string, cwd: string, projects = defaultProjectsDir()): Promise<Hint> {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || !cwd) return {};
  try {
    const path = join(projects, projectDirName(cwd), sessionId + '.jsonl');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size > MAX_BYTES) return {};
      const bytes = Buffer.alloc(before.size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== before.size || before.ctimeMs !== (await file.stat()).ctimeMs) return {};
      return hints(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)), sessionId, cwd);
    } finally {
      await file.close();
    }
  } catch {
    return {};
  }
}
