/** One offline repair of in-place damage after a quiet stop. Never a rollback or a startup fallback. */
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { agentPaths } from './config.ts';
import { readIdentity } from '../net/identity.ts';
import { AgentStateFileSchema, writeAtomic, type AgentState, type AgentStateFile } from './state.ts';
import { currentSnapshot, readJsonFile, snapshot } from './preferences.ts';
import { SessionFlagsFileSchema } from './session-flags.ts';

type Paths = ReturnType<typeof agentPaths>;
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('无法确认停机状态或损坏原件');
}

function missing(err: unknown) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  return null;
}

async function privateFile(path: string) {
  const stat = await lstat(path, { bigint: true });
  check(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o077n) === 0n);
  if (process.getuid) check(stat.uid === BigInt(process.getuid()));
  return stat;
}

// Bind the copy to this installation and the original inode. Recopying even an identical
// checkpoint changes its ctime. This cannot detect a rollback of an entire filesystem.
async function seal(paths: Paths, payload: Buffer) {
  const main = await privateFile(paths.state);
  const copy = await privateFile(paths.state + '.repair');
  const dependencies = await Promise.all([paths.identity, paths.recipients, paths.sessions].map(async path => {
    const data = await readFile(path).catch(missing);
    return data && hash(data);
  }));
  check(await lstat(paths.restartMarker).catch(missing) === null);
  return hash(JSON.stringify([
    await realpath(paths.state), String(main.dev), String(main.ino), String(main.birthtimeNs),
    String(copy.ino), String(copy.ctimeNs), hash(payload), ...dependencies,
  ]));
}

export async function discardRepair(path: string) {
  await unlink(path + '.repair').catch(missing);
  await unlink(path + '.repair.seal').catch(missing);
}

function restrict(data: AgentStateFile) {
  for (const session of Object.values(data.sessions)) {
    const plan = session.permissionMode === 'plan' || session.engineMode === 'plan';
    switch (session.engine) {
      case undefined:
        delete session.engineMode;
        session.permissionMode = plan ? 'plan' : 'default';
        break;
      case 'gemini':
        session.engineMode = session.permissionMode = plan ? 'plan' : 'default';
        break;
      case 'codex':
        session.permissionMode = 'plan';
        session.engineMode = 'read-only';
        break;
      default: throw new Error('未知引擎');
    }
  }
}

export async function checkpoint(home: string, state: AgentState) {
  const paths = agentPaths(home);
  const raw = await readJsonFile(paths.state);
  const data = AgentStateFileSchema.parse(raw);
  check(state.matchesDisk(data));
  const original = currentSnapshot(data, raw);
  check(original && (await readIdentity(paths.identity))?.machineId === data.machineId);
  const flags = await readFile(paths.sessions).catch(missing);
  if (flags !== null) {
    for (const id of Object.keys(SessionFlagsFileSchema.parse(JSON.parse(flags.toString('utf8'))).deleted)) {
      check(!Object.hasOwn(data.sessions, id));
    }
  }
  restrict(data);
  const payload = Buffer.from(JSON.stringify({ ...data, recovery: original.stamp }));
  await writeAtomic(paths.state + '.repair', payload, true);
  await writeAtomic(paths.state + '.repair.seal', await seal(paths, payload), true);
}

function damaged(bytes: Buffer, data: AgentStateFile, stamp: ReturnType<typeof snapshot>['stamp']) {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return true;
  }
  if (raw && typeof raw === 'object') {
    if ('v' in raw && raw.v !== 1) return false;
    if ('machineId' in raw && raw.machineId !== data.machineId) return false;
    if ('recovery' in raw && !isDeepStrictEqual(raw.recovery, stamp)) return false;
    // Do not replace a readable but different cursor map, even if another field broke.
    for (const key of ['inCursors', 'outSeq'] as const) {
      const parsed = AgentStateFileSchema.shape[key].safeParse(Reflect.get(raw, key));
      if (parsed.success && !isDeepStrictEqual(parsed.data, data[key])) return false;
    }
  }
  return !AgentStateFileSchema.safeParse(raw).success;
}

/** Called under the same exclusive instance lock as normal startup. No network or engine access. */
export async function repairState(home: string, confirm: (count: number) => Promise<boolean>) {
  const paths = agentPaths(home);
  const path = paths.state;
  const copy = path + '.repair';
  const proof = copy + '.seal';
  await privateFile(copy);
  await privateFile(proof);
  const payload = await readFile(copy);
  const digest = await seal(paths, payload);
  check(await readFile(proof, 'utf8') === digest);
  const decoded: unknown = JSON.parse(payload.toString('utf8'));
  const data = AgentStateFileSchema.parse(decoded);
  const original = currentSnapshot(data, decoded);
  check(original);
  check((await readIdentity(paths.identity))?.machineId === data.machineId);
  check(Object.keys(data.inCursors).every(key => key.indexOf('\0') > 0));
  restrict(data);
  const raw = await readFile(path);
  check(damaged(raw, data, original.stamp));
  if (!await confirm(Object.keys(data.sessions).length)) return false;

  const archive = path + '.corrupt-' + hash(raw);
  try {
    await writeAtomic(archive, raw, true);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    await privateFile(archive);
    check((await readFile(archive)).equals(raw));
  }
  check(await seal(paths, await readFile(copy)) === digest && (await readFile(path)).equals(raw));
  check(await readFile(proof, 'utf8') === digest);
  const backup = snapshot(data);
  // Publication replaces the damaged inode, so even a crash before cleanup invalidates the seal.
  await writeAtomic(path, JSON.stringify({ ...data, recovery: backup.stamp }, null, 2));
  await discardRepair(path).catch(() => {});
  // As on normal writes, load() rebuilds an absent or mismatched preference copy.
  await writeAtomic(path + '.preferences', backup.payload).catch(() => {});
  return true;
}
