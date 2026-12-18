import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AgentConfig } from '../app/config.ts';
import type { Router } from '../app/router.ts';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { NativeDelegation } from './native-delegation.ts';
import { NativeEngineHost, type NativeEngine } from './native-engine.ts';
import { NativeLogins, loginPaths, type CliAccounts, type RefreshLogin } from './native-login.ts';
import type { HostEnvironment } from './native-engine-profile.ts';
import type { InternalSessions } from './internal-sessions.ts';
import { NativeProjects } from './native-project.ts';
import { digest } from './native-ledger.ts';

export interface NativeSetup {
  config: AgentConfig;
  machine: string;
  router: Pick<Router,'tasks'|'nativeTask'|'nativeAuthorized'>;
  available: () => boolean;
  engine?: NativeEngine;
  /** The service account's real environment. Only the production assembly sets it. */
  host?: HostEnvironment;
  /** Shared with the ordinary session surfaces, which hide every recorded thread. */
  internalSessions?: InternalSessions;
  subscriptions?: Required<CliAccounts>;
  refreshLogin?: RefreshLogin;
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
  readonly autonomous: boolean;
  readonly chat: boolean;
  readonly valid: () => boolean;
  private readonly db: Database;
  private closed = false;

  constructor(setup: NativeSetup, epoch: string, enabled: () => boolean) {
    const {config,router,machine} = setup;
    const grant = config.nativeController;
    if (!grant) throw Error('Missing grant');
    const original = readGrant(grant.path);
    const input = JSON.parse(original);
    // Resolve before hashing the grant so an account change retires old
    // continuation handles, including after an agent restart.
    const reuse = input?.cliAccounts === 'subscriptions';
    const policy = NativePolicySchema.parse(reuse ? {...input,cliAccounts:undefined} : input);
    this.autonomous = policy.autonomous === true;
    this.chat = policy.version === 2;
    if (reuse) {
      const accounts = setup.subscriptions;
      if (!accounts) throw Error('Missing CLI subscription registration');
      policy.cliAccounts = Object.fromEntries(policy.engines.map(({engine}) => [engine,accounts[engine]]));
    } else if (policy.cliAccounts && setup.subscriptions) {
      for (const {engine} of policy.engines) {
        const pin = policy.cliAccounts[engine];
        if (pin && pin !== setup.subscriptions[engine]) throw Error('Conflicting CLI account');
      }
    }
    const allowed = (engine: string) => grant.engines.includes(engine);
    if (!config.codexEnabled || !allowed('codex')) delete policy.longTasks;
    this.valid = () => {
      try { return !this.closed && readGrant(grant.path) === original; }
      catch { return false; }
    };
    const active = () => this.valid() && enabled();
    const db = this.db = storage(config.home,machine,epoch);
    try {
      // Machine paths exist only under a full-access grant. Narrowing the
      // grant later makes every project bound to one unavailable again.
      const projects = new NativeProjects(db,policy.roots,policy.ssh,{home:config.home,feeds:policy.feeds,
        host:policy.engineAccess === 'full' ? {home:setup.host?.home,protect:[grant.path]} : undefined});
      // Without an injected host the engines stay below the Trine home.
      const host = setup.host && policy.workdir ? {...setup.host,workdir:policy.workdir} : setup.host;
      const engine = setup.engine ?? new NativeEngineHost({
        home:config.home,host,internalSessions:setup.internalSessions,
        logins:policy.cliAccounts && new NativeLogins(policy.cliAccounts,
          host && loginPaths(host.env,host.home),setup.refreshLogin),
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
        labels:() => projects.labels(),context:(project,text) => projects.context(project,text),
        library:(project,query) => projects.library(project,query),
        revision:id => projects.project(id).revision,
        directory:id => projects.cwd(id),
        tasks:(topic,project,chat) => delegation.list(topic,project,chat),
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
