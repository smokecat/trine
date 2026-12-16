import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AgentConfig } from '../app/config.ts';
import type { Router } from '../app/router.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { NativeDelegation } from './native-delegation.ts';
import { NativeEngineHost, type NativeEngine } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';
import { digest } from './native-ledger.ts';

export interface NativeSetup {
  config: AgentConfig;
  machine: string;
  router: Pick<Router,'tasks'|'nativeTask'|'nativeAuthorized'>;
  available: () => boolean;
  engine?: NativeEngine;
}

function readGrant(path: string) {
  if (!isAbsolute(path)) throw Error('Expected absolute grant path');
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 65536 || file.uid !== process.getuid?.() || file.mode & 0o077)
      throw Error('Expected private grant file');
    return readFileSync(fd,'utf8');
  } finally { closeSync(fd); }
}

function storage(home: string, machine: string, epoch: string) {
  const dir = join(realpathSync(home),'super-native');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error('Private directory required');
  const path = join(dir,digest([machine,epoch]) + '.sqlite');
  const fd = openSync(path,constants.O_NOFOLLOW | constants.O_RDWR | constants.O_CREAT,0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077 || file.nlink !== 1)
      throw Error('Private database required');
  } finally { closeSync(fd); }
  const db = new Database(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  return db;
}

/** Extra capabilities are a separate machine grant. Legacy stores, settings
 * and registration files are neither upgraded nor reused as authority. */
export class NativeWorkspace {
  readonly controller: NativeController;
  readonly valid: () => boolean;
  private readonly db: Database;
  private closed = false;

  constructor(setup: NativeSetup, epoch: string, enabled: () => boolean) {
    const {config,router,machine} = setup;
    const grant = config.nativeController;
    if (!grant) throw Error('Missing grant');
    const original = readGrant(grant.path);
    const policy = NativePolicySchema.parse(JSON.parse(original));
    const allowed = (engine: string) => grant.engines.includes(engine);
    if (!config.codexEnabled || !allowed('codex')) delete policy.longTasks;
    this.valid = () => {
      try { return !this.closed && readGrant(grant.path) === original; }
      catch { return false; }
    };
    const active = () => this.valid() && enabled();
    const db = this.db = storage(config.home,machine,epoch);
    try {
      const projects = new NativeProjects(db,policy.roots,policy.ssh,{home:config.home});
      const engine = setup.engine ?? new NativeEngineHost({
        home:config.home,
        codexBin:allowed('codex') ? Bun.which(config.codexBin ?? 'codex') ?? undefined : undefined,
        claudeBin:allowed('claude') ? Bun.which(config.claudeBin ?? 'claude') ?? undefined : undefined,
        geminiBin:allowed('gemini') ? Bun.which(config.geminiBin ?? 'agy') ?? undefined : undefined,
      });
      const delegation = new NativeDelegation(db,projects,{
        enabled:() => !!policy.longTasks && active(),
        available:setup.available,
        read:id => router.tasks?.read(id),
        command:(...args) => router.nativeTask(...args),
        maxMinutes:policy.longTasks?.maxMinutes ?? 0,
        tokenBudget:policy.longTasks?.tokenBudget ?? 0,
      });
      this.controller = new NativeController(db,{
        policy,engine,enabled:active,projects:() => projects.list(),
        library:(project,query) => projects.library(project,query),
        tasks:(topic,project) => delegation.list(topic,project),
        tools:[...projects.tools(),...(policy.longTasks ? delegation.tools() : [])],
        unavailableTools:policy.longTasks ? [] : delegation.tools().map(tool => tool.name),
      });
      router.nativeAuthorized = owner => delegation.authorized(owner);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.controller.close();
    this.db.close();
  }
}
