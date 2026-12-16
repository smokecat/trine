import { resources } from './resources.ts';
import { TextCapacity } from './text-capacity.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { matterLabel, PlannerOrderSchema, textRoute } from '@trine/core/protocol';
import type { SuperView } from '@trine/core';
import { orchestrate, planningInput, type History, type Branch, type ParallelRun } from './orchestrator.ts';
import type { Trace, Targets, Provider } from './subscriptions.ts';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { RecipientBookSchema, type Recipient } from '../net/recipients.ts';
import { QuotaRefused, checkAccounts, collaborate, directAnswer, preparation, type SubscriptionHost } from './subscriptions.ts';
import { dailySources, repository } from './daily-sources.ts';
import { pinGoogleGrant } from './google-counts.ts';
import { projectSchema, pinProject, baseline, type Project } from './project-worktrees.ts';
import { projectPrefix, runProject, projectResult, createProjectLedger } from './online-project.ts';
import { nativeHost, nativeAccounts } from './native-subscriptions.ts';
import { MobileApproval } from './mobile-approval.ts';
import { SuperApi } from './api.ts';
import { SuperStore } from './store.ts';
import type { Policy } from './controller.ts';
import { openWitness, provisionWitness } from './witness-store.ts';

type Step = NonNullable<Extract<SuperView, { type: 'task' }>['workflow']>['steps'][number];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const identity = (r: Recipient) => hash(JSON.stringify([r.deviceId, r.boxPubKey, r.signPubKey, r.pairedAt]));
const modelName = z.string().regex(/^claude-[a-z0-9.-]{1,40}$/);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const accountsSchema = z.strictObject({ codex: fingerprint, gemini: fingerprint, claude: fingerprint });
export type Accounts = z.infer<typeof accountsSchema>;
const subscriptionModel = 'subscriptions-v1';
const configSchema = z.strictObject({
  slot: z.uuid(),
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.union([modelName, z.literal(subscriptionModel)]),
  accounts: accountsSchema.optional(),
  dailyRepo: repository.optional(),
  googlePin: fingerprint.optional(),
  mobileApproval: z.literal(true).optional(),
  reviewed: z.literal(true).optional(),
  automaticText: z.literal(true).optional(),
  native: z.literal(true).optional(),
  project: projectSchema.optional(),
  githubOnly: z.literal(true).optional(),
  home: z.string(),
}).refine(c => !c.project || c.automaticText)
  .refine(c => !c.native || c.automaticText)
  .refine(c => !c.automaticText || (!!c.accounts && !c.reviewed && !c.mobileApproval))
  .refine(c => (!c.reviewed || !!c.mobileApproval) && (!c.githubOnly || (!!c.dailyRepo && !c.googlePin)))
  .refine(c => (c.model === subscriptionModel) === !!c.accounts && (!c.googlePin || !!c.dailyRepo) && (!(c.dailyRepo || c.mobileApproval) || !!c.accounts));

// The legacy pilot keeps its original digest. A subscription approval also
// commits to the owner, witness slot, agent home and all three account pins.
function turnDigest(config: z.infer<typeof configSchema>, prompt: string) {
  return hash(config.accounts ? JSON.stringify([config, prompt]) : prompt);
}

function privatePath(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (
    realpathSync.native(path) !== path ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw Error('Private local path required');
}

// This file lives outside the agent backup. Never automatically provision on startup.
export function initializePilot(path: string, home: string, device: string, model: string) {
  register(path, home, device, modelName.parse(model));
}

export function initializeSubscriptions(path: string, home: string, device: string, accounts: Accounts, dailyRepo?: string, google?: true) {
  register(path, home, device, subscriptionModel, accountsSchema.parse(accounts), repository.optional().parse(dailyRepo), undefined, google);
}

type MobileOptions = { reviewed?: true; githubOnly?: true };
export function initializeMobileSubscriptions(path: string, home: string, device: string, accounts: Accounts, dailyRepo?: string, google?: true, options?: MobileOptions) {
  register(path, home, device, subscriptionModel, accountsSchema.parse(accounts), repository.optional().parse(dailyRepo), true, google, options);
}

// A new registration is required. Never silently upgrade a manual pairing.
export function initializeAutomaticSubscriptions(path: string, home: string, device: string, accounts: Accounts,
  dailyRepo?: string, google?: true, options?: Pick<MobileOptions, 'githubOnly'>) {
  register(path, home, device, subscriptionModel, accountsSchema.parse(accounts), repository.optional().parse(dailyRepo),
    undefined, google, options, true);
}

export async function initializeNativeSubscriptions(path: string, home: string, device: string, dailyRepo?: string, manifest?: string,
  host = nativeHost(), source: 'github' | 'snapshot' | 'google' = 'github') {
  if (source !== 'github' && (!dailyRepo || !['google', 'snapshot'].includes(source))) throw Error('Invalid briefing source');
  let project: Project | undefined;
  if (manifest) {
    privatePath(manifest, false);
    if (lstatSync(manifest).size > 65536) throw Error('Invalid project');
    project = pinProject(JSON.parse(readFileSync(manifest, 'utf8')));
  }
  const accounts = await nativeAccounts(host, AbortSignal.timeout(30000));
  register(path, home, device, subscriptionModel, accountsSchema.parse(accounts), repository.optional().parse(dailyRepo),
    undefined, source === 'google' ? true : undefined, dailyRepo && source === 'github' ? { githubOnly: true } : {}, true, true, project);
}

function register(path: string, home: string, device: string, model: string, accounts?: Accounts, dailyRepo?: string, mobileApproval?: true, google?: true, options?: MobileOptions, automaticText?: true, native?: true, project?: Project) {
  const { reviewed, githubOnly } = z.strictObject({ reviewed: z.literal(true).optional(), githubOnly: z.literal(true).optional() }).parse(options ?? {});
  if (automaticText && reviewed) throw Error('Conflicting approval policies');
  if (githubOnly && (!dailyRepo || google)) throw Error('Invalid GitHub-only registration');
  privatePath(dirname(path), true);
  if (google && !dailyRepo) throw Error('Missing briefing repository');
  const googlePin = google ? pinGoogleGrant(path + '.google.json') : undefined;
  const book = RecipientBookSchema.parse(JSON.parse(readFileSync(join(home, 'recipients.json'), 'utf8')));
  const owners = book.recipients.filter((r) => r.deviceId === device);
  if (
    owners.length !== 1 ||
    realpathSync.native(home) !== home ||
    dirname(path) === home ||
    dirname(path).startsWith(home + '/')
  )
    throw Error('Invalid pilot configuration');
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = new Database(path);
  try {
    const slot = provisionWitness(db);
    if (project) createProjectLedger(db);
    db.exec(`CREATE TABLE config(value TEXT NOT NULL);
      CREATE TABLE turns(id TEXT PRIMARY KEY, digest TEXT NOT NULL, prompt TEXT, expires INTEGER NOT NULL,
        state TEXT NOT NULL, answer TEXT, usage TEXT);`);
    db.run('INSERT INTO config VALUES(?)', [
      JSON.stringify({ slot, owner: identity(owners[0]!), model, home, accounts, dailyRepo, mobileApproval, googlePin, reviewed, githubOnly, automaticText, native, project }),
    ]);
  } finally {
    db.close();
  }
}

export function openPilotFile(path: string) {
  privatePath(dirname(path), true);
  privatePath(path, false);
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    const row = db.query<{ value: string }, []>('SELECT value FROM config').get();
    const config = configSchema.parse(JSON.parse(row!.value));
    return { db, config };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Grants are kept in the private registration, outside the agent backup.
// Changing the set must not change the project fingerprint or old turn digests.
const peersTable = 'CREATE TABLE IF NOT EXISTS workspace_peers(device TEXT PRIMARY KEY, pin TEXT NOT NULL, grantId TEXT NOT NULL)';

export async function workspaceAccess(path: string, device: string, grant: boolean,
  confirm: (pin: string) => Promise<boolean>) {
  const { db, config } = openPilotFile(path);
  try {
    if (!config.automaticText) throw Error('Automatic subscription registration required');
    db.exec(peersTable);
    if (!grant) {
      if (!db.run('DELETE FROM workspace_peers WHERE device=?', [device]).changes)
        throw Error('No additional grant');
      return;
    }
    const book = RecipientBookSchema.parse(JSON.parse(readFileSync(join(config.home, 'recipients.json'), 'utf8')));
    const matches = book.recipients.filter(r => r.deviceId === device);
    if (matches.length !== 1) throw Error('Unique pairing required');
    const pin = identity(matches[0]!);
    if (pin === config.owner || !await confirm(pin)) throw Error('Grant cancelled');
    db.run('INSERT OR REPLACE INTO workspace_peers VALUES (?,?,?)', [device, pin, randomUUID()]);
  } finally {
    db.close();
  }
}

type Turn = {
  id: string;
  prompt: string;
  digest: string;
  expires: number;
  state: string;
  answer: string | null;
};
const active = "state IN ('waiting','approved','ready','sending','handoff','released','unknown')";
const getTurn = (db: Database, id: string) =>
  db.query<Turn, [string]>('SELECT * FROM turns WHERE id=?').get(id);

function cancel(db: Database, id: string, project?: Project) {
  // Never infer completion from the presence of a patch. Only a durable
  // post-review phase proves that there is no outstanding remote request.
  if (project && db.run(`UPDATE turns SET state='cancelled',prompt=NULL
      WHERE id=? AND state='sending' AND EXISTS (
        SELECT 1 FROM project_runs WHERE id=turns.id AND phase IN
        ('reviewed','delivered','accepted','rejected','failed','invalid','conflict'))`, [id]).changes) return;
  db.run(
    `UPDATE turns SET state=CASE WHEN state IN ('sending','handoff','released') THEN 'unknown' ELSE 'cancelled' END,
    prompt=NULL WHERE id=? AND state IN ('waiting','approved','ready','sending','handoff','released')`,
    [id],
  );
}

export function pilotApi(home: string, path: string, connection: ConstructorParameters<typeof SuperApi>[1], subscriptions = false, host?: SubscriptionHost, usage?: Parameters<typeof nativeHost>[0], resourceConfig?: string) {
  const { db, config } = openPilotFile(path);
  try {
    if (subscriptions !== !!config.accounts || home !== config.home) throw Error('Wrong pilot home');
    if (config.native) host ??= nativeHost(usage);
    if (!!host !== !!(config.mobileApproval || config.automaticText)) throw Error('Wrong approval channel');
    const mobile = config.mobileApproval ? new MobileApproval() : undefined;
    const witness = openWitness(db, config.slot);
    if (config.automaticText) db.exec(`CREATE TABLE IF NOT EXISTS workflow_steps(
      task TEXT, attempt TEXT, turn TEXT, role TEXT, engine TEXT, started INTEGER, ended INTEGER, status TEXT, selection TEXT,
      PRIMARY KEY(task,attempt,role));
      CREATE TABLE IF NOT EXISTS parallel_plans(
        task TEXT, attempt TEXT, decision TEXT NOT NULL, branchA TEXT, branchB TEXT,
        PRIMARY KEY(task,attempt));
      CREATE TABLE IF NOT EXISTS input_names(task TEXT PRIMARY KEY, names TEXT NOT NULL)`);
    const project = {
      projectId: config.slot,
      revision: 1,
      fingerprint: hash(JSON.stringify(config)),
      label: config.project?.label ?? (config.automaticText ? '按需协作' : subscriptions ? '订阅协作 · Codex + Gemini → Claude' : 'Claude 文本 · 逐次本机批准 · 按量付费'),
    };
    let closed = false;
    if (config.automaticText) db.exec(peersTable);
    const access = (sender: Recipient) => {
      const pin = identity(sender);
      if (pin === config.owner) return pin;
      if (!config.automaticText) return;
      try {
        return db.query<{ grantId: string }, [string, string]>(
          'SELECT grantId FROM workspace_peers WHERE device=? AND pin=?'
        ).get(sender.deviceId, pin)?.grantId ?? 'chat:' + pin;
      } catch { return; }
    };
    // The transport validates the current pairing (keys and pairedAt). The
    // operator database grants additional access to machine-local resources.
    const chatOnly = (grant: string) => grant.startsWith('chat:');
    const openedGrants = new Map<string, string>();
    // Async work inherits the submitting pairing, including across turns
    // waiting for another device's work. Reads never replace this authority.
    type Submission = { device: string; valid: () => boolean; topic?: string; reuse?: ParallelRun['reuse'] };
    const submission = new AsyncLocalStorage<Submission>();
    const turns = new Map<string, string>();
    // Only managed text can overlap. All other operations form exclusive
    // FIFO barriers, including project acceptance and legacy single turns.
    // Four active model groups plus one parked worker request.
    const capacity = config.automaticText ? 5 : 1;
    const textCapacity = new TextCapacity();
    const queue: { owner: Submission; dispatch: (valid: boolean) => Promise<void> }[] = [];
    // One foreground decision per conversation. Release it as soon as
    // a worker is requested, or after committing a direct reply to history.
    const planning = new Map<string, Submission>();
    let occupied = 0;
    function pump() {
      while (!closed && queue.length) {
        let index = 0;
        while (index < queue.length) {
          const topic = queue[index]!.owner.topic;
          if (!topic || !planning.has(topic)) break;
          index++;
        }
        if (index === queue.length) return;
        const { owner, dispatch } = queue[index]!;
        const slots = owner.topic ? 1 : capacity;
        if (occupied + slots > capacity) return;
        queue.splice(index, 1);
        if (owner.topic) planning.set(owner.topic, owner);
        occupied += slots;
        submission.run(owner, async () => {
          try {
            await dispatch(owner.valid());
          } finally {
            if (owner.topic && planning.get(owner.topic) === owner) planning.delete(owner.topic);
            occupied -= slots;
            queueMicrotask(pump);
          }
        }).catch(() => {});
      }
    }
    // Keep plaintext only until the turn settles. A queued revision takes
    // its own snapshot while the store still holds the replacement lock.
    type Evidence = { decision: Parameters<ParallelRun['save']>[0] } & Partial<Record<Branch, string>>;
    const library = config.automaticText && resources(db, resourceConfig
      ? z.strictObject({ registration:z.literal(path), roots:z.array(z.string().startsWith('/')).max(64) })
          .parse(JSON.parse(resourceConfig)).roots : []);
    const stops = new Map<string, Set<Branch>>();
    const evidence = new Map<string, Evidence>();
    const policy: Policy = {
      enqueue: config.automaticText ? dispatch => {
        queue.push({ owner: submission.getStore()!, dispatch });
        queueMicrotask(pump);
      } : undefined,
      replaceable: config.automaticText ? (task, attempt, branch) => {
        if (!branch) return !!db.query(
          "SELECT 1 FROM workflow_steps WHERE task=? AND attempt=? AND role IN ('worker','branchA','branchB','refine','merge') AND status='running'"
        ).get(task, attempt);
        const owner = submission.getStore();
        const saved = evidence.get(attempt);
        const other = branch === 'branchA' ? 'branchB' : 'branchA';
        const output = saved?.[other];
        if (!owner || !saved || !output || !db.query(
          "SELECT 1 FROM workflow_steps WHERE task=? AND attempt=? AND role=? AND status='running' AND NOT EXISTS (SELECT 1 FROM turns WHERE state='unknown')"
        ).get(task, attempt, branch)) return false;
        owner.reuse = { branch: other, output, decision: saved.decision };
        return true;
      } : undefined,
      replyOnly: true,
      omitHistory: config.automaticText,
      maxCalls: 1,
      maxTotalCalls: 1,
      maxInput: 16384,
      maxConcurrent: capacity,
      timeoutMs: subscriptions ? 300000 : 180000,
      models: [
        {
          id: config.model,
          version: config.model,
          tier: 'standard',
          limits: { input: 16384, output: 1024, overhead: 0 },
          async run({ body, signal, execution }) {
            const valid = submission.getStore()?.valid;
            if (!valid?.() || (turns.size && !execution?.orchestrate)) throw Error('Unavailable');
            if (config.automaticText) {
              // Send only the explicitly submitted goal, never the context packet.
              body = z.object({ goal: z.string().trim().min(1) }).parse(JSON.parse(body)).goal;
            }
            if (config.project && body.startsWith('[trine:')) {
              const local = /^\[trine:(accept|recover)\] ([a-f0-9]{64})$/.exec(body);
              if (local) {
                const text = await projectResult(db, path, config.project, local[2]!, local[1] === 'accept', signal);
                if (!valid()) throw Error('Session ended');
                return { type: 'answer', text };
              }
              if (!body.startsWith(projectPrefix)) throw Error('Invalid source operation');
              baseline(config.project);
            }
            const inputs = execution?.inputs;
            const turnHost = inputs ? host?.withInputs?.(inputs) : host?.fork?.() ?? host;
            if (inputs && (!turnHost || !config.automaticText || body.startsWith('[trine:'))) throw Error('Unsupported inputs');
            const revision = execution?.orchestrate && store.branchRevision(execution.taskId);
            const reuse = revision ? submission.getStore()?.reuse : undefined;
            if (revision && (!reuse || inputs)) throw Error('Missing branch evidence');
            // Attachment-bearing assignments never enter the reusable evidence store.
            const parallel: ParallelRun | undefined = execution?.orchestrate ? {
              stopped: branch => !!stops.get(execution.attemptId)?.has(branch),
              reuse,
              save(decision) {
                stops.set(execution.attemptId, new Set());
                if (inputs) return;
                const job = ({ engine, task }: typeof decision.first) => ({ engine, digest: hash(task) });
                const plan = { ...decision, first: job(decision.first), second: job(decision.second) };
                evidence.set(execution.attemptId, { decision, ...(reuse && { [reuse.branch]: reuse.output }) });
                db.run('INSERT INTO parallel_plans VALUES(?,?,?,?,?)', [
                  execution.taskId, execution.attemptId, JSON.stringify(plan),
                  reuse?.branch === 'branchA' ? hash(reuse.output) : null,
                  reuse?.branch === 'branchB' ? hash(reuse.output) : null,
                ]);
              },
              returned(branch, output) {
                if (closed || signal.aborted || !valid()) return;
                const saved = evidence.get(execution.attemptId);
                if (!saved) return;
                saved[branch] = output;
                db.run(`UPDATE parallel_plans SET ${branch}=? WHERE task=? AND attempt=?`,
                  [hash(output), execution.taskId, execution.attemptId]);
              },
            } : undefined;
            const history: History | undefined = execution?.orchestrate && config.automaticText
              ? store.previousTurns(execution.taskId).filter(t => store.branchRevision(t.id) || db.query(
                  "SELECT 1 FROM workflow_steps WHERE task=? AND role IN ('planner','fallback1','fallback2') AND status='returned'"
                ).get(t.id)).slice(0, 3).reverse().map(t => ({
                  goal: t.goal, answer: t.answer,
                  status: t.answer ? '已回复' : t.status === 'running' ? '执行中' : t.status === 'queued' ? '排队中' : '未取得有效回复',
                }))
              : undefined;
            const id = randomUUID();
            const expires = Date.now() + 120000;
            db.transaction(() => {
              const pending = db.query<{ id: string; state: string }, []>('SELECT id,state FROM turns WHERE ' + active).all();
              if (pending.some(t => t.state === 'unknown' || !turns.has(t.id) || !execution?.orchestrate)) throw Error('Review outstanding turn');
              if (inputs) db.run('INSERT INTO input_names VALUES(?,?)', [execution!.taskId, JSON.stringify(inputs.map(i => i.name))]);
              db.run("INSERT INTO turns VALUES(?,?,?,?,'waiting',NULL,NULL)", [id, turnDigest(config, body), body, expires]);
            }).immediate();
            turns.set(id, submission.getStore()!.device);
            const lifetime = new AbortController();
            if (turnHost) {
              let stage = 0;
              const blocked = () => !closed && (!!db.query("SELECT 1 FROM turns WHERE state='unknown'").get() ||
                (!!execution?.orchestrate && store.task(execution.taskId)?.reason === 'revised'));
              const activeTurn = () => !closed && turns.has(id) && !signal.aborted && valid();
              const confirm: Confirm = mobile
                ? (preview, abort) => mobile.request(stage++ ? 'share' : 'prepare', preview, AbortSignal.any([signal, abort]), activeTurn)
                : async (_, abort) => !!config.automaticText && !abort.aborted && activeTurn();
              const trace: Trace | undefined = execution && config.automaticText ? (role, engine, status, selection) => {
                if (closed || !turns.has(id)) return;
                const { taskId, attemptId } = execution;
                if (selection) {
                  db.run("UPDATE workflow_steps SET selection=? WHERE task=? AND attempt=? AND turn=? AND role=? AND status='running'",
                    [selection, taskId, attemptId, id, role]);
                } else if (status === 'running') {
                  db.run('INSERT INTO workflow_steps VALUES(?,?,?,?,?,?,NULL,?,NULL)',
                    [taskId, attemptId, id, role, engine, Date.now(), status]);
                } else {
                  db.run("UPDATE workflow_steps SET ended=?,status=? WHERE task=? AND attempt=? AND turn=? AND role=? AND status='running'",
                    [Date.now(), status === 'returned' && stops.get(attemptId)?.has(role as Branch) ? 'interrupted' : status,
                    taskId, attemptId, id, role]);
                }
              } : undefined;
              const owner = submission.getStore()!;
              const delegated = () => {
                if (owner.topic && planning.get(owner.topic) === owner) {
                  planning.delete(owner.topic);
                  queueMicrotask(pump);
                }
              };
              const order = Array.isArray(execution?.orchestrate) ? execution.orchestrate : undefined;
              void approve(path, confirm, { host: turnHost, trace, history, order, parallel, textCapacity, delegated, blocked, mobile: config.mobileApproval, automatic: config.automaticText, id, lifetime: lifetime.signal }).finally(() => textCapacity.release(id)).catch(() => {
                if (!closed && turns.has(id)) cancel(db, id, config.project);
              });
            }
            const stop = () => {
              if (!closed) cancel(db, id, config.project);
            };
            signal.addEventListener('abort', stop, { once: true });
            try {
              while (!closed && !signal.aborted && valid()) {
                const turn = getTurn(db, id);
                if (!turn) break;
                if (turn.state === 'done') {
                  db.run('UPDATE turns SET answer=NULL WHERE id=?', [id]);
                  return { type: 'answer', text: turn.answer };
                }
                if (turn.state === 'approved' && Date.now() < expires) {
                  // Check freshness again before releasing the one-use permission.
                  store.checkContinuity();
                  if (db.query("SELECT 1 FROM turns WHERE state='unknown'").get()) break;
                  db.run("UPDATE turns SET state='ready' WHERE id=? AND state='approved'", [id]);
                } else if (subscriptions && turn.state === 'handoff') {
                  store.checkContinuity();
                  db.run("UPDATE turns SET state='released' WHERE id=? AND state='handoff'", [id]);
                } else if (
                  !['sending', 'released'].includes(turn.state) &&
                  (!['waiting', 'ready'].includes(turn.state) || Date.now() >= expires)
                )
                  break;
                await Bun.sleep(100);
              }
              throw Error('Pilot stopped');
            } finally {
              signal.removeEventListener('abort', stop);
              stop();
              lifetime.abort();
              mobile?.cancel();
              if (execution) stops.delete(execution.attemptId);
              if (execution) evidence.delete(execution.attemptId);
              turns.delete(id);
            }
          },
        },
      ],
    };
    const store = new SuperStore(
      home,
      Date.now,
      new Map(),
      new Map([[project.fingerprint, policy]]),
      undefined,
      witness, undefined, config.automaticText ? 'automatic' : undefined,
    );
    try {
      if (library) store.installWatches((space, name) => library({ kind: 'note', space, name }), device => {
        const book = RecipientBookSchema.parse(JSON.parse(readFileSync(join(home, 'recipients.json'), 'utf8')));
        const sender = book.recipients.find(r => r.deviceId === device);
        const grant = sender && access(sender);
        return grant && !chatOnly(grant) ? grant : undefined;
      }, (task, attempt) => db.query<{ role:string; status:string },[string,string]>(
        'SELECT role,status FROM workflow_steps WHERE task=? AND attempt=? ORDER BY rowid'
      ).all(task, attempt));
      if (config.dailyRepo) {
        store.installBriefing(dailySources(config.dailyRepo, config.githubOnly ? undefined : async signal => {
          if (config.googlePin) {
            signal.throwIfAborted();
            const child = Bun.spawn([process.execPath, join(import.meta.dir, 'google-counts.ts'),
              path + '.google.json', config.googlePin], {
              env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', cwd: import.meta.dir,
            });
            const stop = () => child.kill();
            signal.addEventListener('abort', stop, { once: true });
            try {
              const raw = await new Response(child.stdout).text();
              if (await child.exited !== 0 || raw.length > 1024) throw Error('Collector unavailable');
              signal.throwIfAborted();
              return JSON.parse(raw);
            } finally {
              signal.removeEventListener('abort', stop);
              if (child.exitCode === null) child.kill();
            }
          }
          const file = path + '.daily.json';
          privatePath(file, false);
          if (lstatSync(file).size > 1024) throw Error('Invalid daily snapshot');
          return JSON.parse(readFileSync(file, 'utf8'));
        }), () => {
          // Scheduled reads outlive connections, but never the registered pairing.
          try {
            const book = RecipientBookSchema.parse(JSON.parse(readFileSync(join(home, 'recipients.json'), 'utf8')));
            return book.recipients.some(r => identity(r) === config.owner);
          } catch { return false; }
        });
      }
      for (const row of db
        .query<{ id: string }, []>('SELECT id FROM turns WHERE ' + active + " AND state!='unknown'")
        .all())
        cancel(db, row.id, config.project);
      db.run("UPDATE turns SET answer=NULL WHERE state='done' AND answer IS NOT NULL");
    } catch (error) {
      store.close();
      throw error;
    }
    // A private execution scope reuses the registered policy without binding
    // a chat to the source project. Never advertise it as a second project.
    const chat = config.automaticText ? { ...project, projectId: store.watermark().epoch } : undefined;
    let accessTimer: ReturnType<typeof setInterval> | undefined;
    class Pilot extends SuperApi {
      override onAccessChange = (broadcast: () => void) => {
        if (!config.automaticText) return;
        // The operator writes grants over a separate SQLite connection.
        // Only announcements wait for this poll. Reads and dispatch check live.
        const grants = () => JSON.stringify(db.query('SELECT device,grantId FROM workspace_peers ORDER BY device').values());
        let previous = grants();
        accessTimer = setInterval(() => {
          try {
            const next = grants();
            if (previous !== next) {
              broadcast();
              previous = next;
            }
          } catch { /* Retry on the next tick. */ }
        }, 2000);
        accessTimer.unref();
      };
      protected override resolveProject(id: string) {
        return chat?.projectId === id ? chat : super.resolveProject(id);
      }
      protected override resource: SuperApi['resource'] = library ? op => {
        if (op.kind !== 'stop') return library(op);
        const {task,attempt,branch} = op;
        const pending = stops.get(attempt);
        const current = store.task(task);
        if (!pending || pending.size || current?.attemptId !== attempt || current.status !== 'running' ||
            !db.query("SELECT 1 FROM workflow_steps WHERE task=? AND attempt=? AND role=? AND status='running'")
              .get(task,attempt,branch)) throw Error('Stale branch');
        pending.add(branch);
        return {};
      } : undefined;
      protected override mobile = mobile;
      protected override acceptsOrchestration = !!config.automaticText;
      override visibleTo(recipient: Recipient) {
        return !closed && connection(recipient) !== undefined && !!access(recipient);
      }
      override capabilityFor(recipient: Recipient, info: Parameters<SuperApi['capabilityFor']>[1]) {
        if (closed || connection(recipient) === undefined) return;
        const grant = access(recipient);
        if (!grant) return;
        if (!chatOnly(grant)) return config.automaticText ? { ...info, pairedChat: false } : info;
        const { resources, watches, briefing, briefSource, briefNotice, ...chat } = info;
        return { ...chat, pairedChat: true as const };
      }
      override replayGuard(recipient: Recipient) {
        const grant = openedGrants.get(recipient.deviceId);
        return () => !closed && grant !== undefined && connection(recipient) !== undefined &&
          grant === access(recipient);
      }
      override capability() {
        const info = super.capability();
        const briefSource: 'github' | 'google' | 'snapshot' =
          config.githubOnly ? 'github' : config.googlePin ? 'google' : 'snapshot';
        return info && ({ version: 1, enabled: info.enabled, historyPage: true, taskPage: true, ...(config.automaticText && { automaticText: true as const, unboundChat: true as const, workflow: true as const, adaptiveText: true as const, orchestrate: true as const, plannerOrder: true as const, branchRevision: true as const, matterHistory: true as const, resources: true as const, watches: true as const, ...(host?.withInputs && { inputFiles: true as const }) }), ...(mobile && { mobileApproval: true as const }), ...(info.briefing && { briefing: info.briefing, briefNotice: info.briefNotice, briefSource }), ...(subscriptions ? { subscriptionText: true as const } : { paidText: true as const }) } as const);
      }
      override handle(event: Parameters<SuperApi['handle']>[0], sender: Recipient) {
        const generation = connection(sender);
        if (closed || generation === undefined) return;
        const grant = access(sender);
        if (!grant) return;
        // Neither a role change nor re-pairing upgrades an old session token.
        if (openedGrants.get(sender.deviceId) !== grant) {
          super.forgetDevice(sender.deviceId);
          openedGrants.set(sender.deviceId, grant);
        }
        const limited = chatOnly(grant);
        if (limited) {
          if (event.type === 'super.open.request') {
            event = { ...event, briefing: undefined, briefNotice: undefined, watches: undefined };
          }
          if (event.type === 'super.command.request') {
            const action = event.command.action;
            const allowed = action.type === 'configure' || action.type === 'task.link' ||
              action.type === 'task.cancel' || action.type === 'task.pause' ||
              (action.type === 'conversation.create' && !action.brief) ||
              (action.type === 'message.append' && !action.context) ||
              (action.type === 'task.create' && !action.source);
            if (!allowed) return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          }
          if (event.type === 'super.resource.request' && event.operation.kind !== 'stop')
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
        }
        const valid = () => !closed && generation === connection(sender) && grant === access(sender);
        if (
          (event.type === 'super.open.request' && (event.automaticText !== config.automaticText || (subscriptions ? !event.subscriptionText || event.paidText : !event.paidText || event.subscriptionText))) ||
          (event.type === 'super.read.request' && event.query.type === 'task' && event.query.fileReport !== undefined) ||
          (event.type === 'super.command.request' &&
            ['task.retry', 'task.revise'].includes(event.command.action.type))
        )
          return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
        if (event.type === 'super.command.request' && event.command.action.type === 'task.create') {
          const { source, directOnly, ...action } = event.command.action;
          if (action.inputs && (!config.automaticText || !host?.withInputs || source || action.goal.trimStart().startsWith('[trine:')))
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          if (action.orchestrate !== undefined && action.orchestrate !== true && !PlannerOrderSchema.safeParse(action.orchestrate).success)
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          if (action.orchestrate && action.goal.trimStart().startsWith('【事项：') && !matterLabel(action.goal))
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          if (action.orchestrate && (!config.automaticText || source || directOnly || action.goal.trimStart().startsWith('[trine:')))
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          // A stale draft preview must never authorize additional recipients.
          if (directOnly && (source || !config.automaticText || textRoute(action.goal) !== 'direct'))
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          if (directOnly) event = { ...event, command: { ...event.command, action } };
          if (source) {
            if (!config.project || source.pin !== project.fingerprint || action.projectId !== project.projectId ||
                action.goal.length > 8000 || (source.operation !== 'develop' && !/^[0-9a-f]{64}$/.test(action.goal)))
              return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
            const goal = '[trine:' + source.operation + '] ' + action.goal;
            event = { ...event, command: { ...event.command, action: { ...action, goal } } };
          } else if (config.project && action.goal.trimStart().startsWith('[trine:')) {
            return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
          }
        }
        const result = submission.run({ device: sender.deviceId, valid,
          topic: event.type === 'super.command.request' && event.command.action.type === 'task.create' &&
            event.command.action.orchestrate ? event.command.action.conversationId : undefined }, () => super.handle(event, sender));
        if (config.automaticText && event.type === 'super.read.request' && event.query.type === 'matterPlanner' &&
            result?.type === 'super.read.response' && result.view.type === 'matterPlanner') {
          result.view.engine = store.previousPlanner(event.query, (task, attempt) => db.query<{engine: Provider},[string,string]>(
            `SELECT engine FROM workflow_steps WHERE task=? AND attempt=? AND role IN ('planner','fallback1','fallback2')
              AND status='returned' AND engine!='local' ORDER BY rowid LIMIT 1`
          ).get(task, attempt)?.engine);
        }
        if (config.automaticText && event.type === 'super.read.request' &&
            (event.query.type === 'task' || event.query.type === 'history') && result?.type === 'super.read.response') {
          const tasks = result.view.type === 'history' ? result.view.tasks : result.view.type === 'task' ? [result.view] : [];
          for (const view of tasks) {
            if (event.query.inputFiles) {
              const row = db.query<{ names: string }, [string]>('SELECT names FROM input_names WHERE task=?').get(view.id);
              if (row) view.inputNames = JSON.parse(row.names);
            }
            if (event.query.workflow) {
              const task = store.task(view.id);
              const attempt = task?.attemptId;
              if (attempt) {
                const rows = db.query<Step & { turn: string }, [string,string]>(
                  'SELECT turn,role,engine,started,ended,status,selection FROM workflow_steps WHERE task=? AND attempt=? ORDER BY rowid'
                ).all(view.id, attempt);
                const first = rows[0];
                if (first && (first.role !== 'direct' || event.query.adaptiveText) &&
                    (first.role !== 'planner' || event.query.orchestrate) &&
                    (event.query.plannerOrder || !rows.some(row => row.role.startsWith('fallback')))) {
                  const candidate = config.project && db.query<{candidate:string|null},[string]>(
                    'SELECT candidate FROM project_runs WHERE id=?').get(first.turn)?.candidate;
                  const source = event.query.branchRevision && store.branchRevision(view.id);
                  const plan = event.query.branchRevision && db.query<{ engine: Provider }, [string,string]>(
                    "SELECT json_extract(decision, '$.merge') AS engine FROM parallel_plans WHERE task=? AND attempt=?"
                  ).get(view.id, attempt);
                  const matterTopic = event.query.matterHistory && store.matterTopic(view.id);
                  view.workflow = { attempt,
                    ...(matterTopic && { matterTopic }),
                    ...(plan && { mergeEngine: plan.engine }),
                    ...(source && { reused: { ...source, branch: source.branch === 'branchA' ? 'branchB' : 'branchA' } }),
                    ...(candidate && { candidate }),
                    steps: rows.map(({turn, ended, selection, ...step}) => ({
                      ...step, ...(selection && { selection }), ...(ended != null && { ended }),
                      status: step.status === 'running' && task.status !== 'running' ? 'interrupted' : step.status,
                    })) };
                }
              }
            }
          }
        }
        if (config.automaticText && !limited && result?.type === 'super.open.response' && result.enabled) {
          try {
            return { ...result, ...(config.project && { sourceProject: { pin: project.fingerprint,
              files: [...new Set([...config.project.implementation, ...config.project.tests])],
              candidates: db.query<{ candidate: string; phase: 'reviewed' | 'delivered' | 'accepted' }, []>(
                "SELECT candidate,phase FROM project_runs WHERE phase IN ('reviewed','delivered','accepted') ORDER BY rowid DESC LIMIT 5"
              ).all(),
            } }), projectNotes: store.projectNotes(project) };
          } catch {
            // Keep workspace shutdown available if the optional note read fails.
            return result;
          }
        }
        return result;
      }
      override forgetDevice(deviceId: string) {
        openedGrants.delete(deviceId);
        for (const [id, device] of turns) if (device === deviceId) {
          mobile?.cancel();
          cancel(db, id, config.project);
        }
        super.forgetDevice(deviceId);
      }
      override close() {
        if (closed) return;
        try {
          clearInterval(accessTimer);
          mobile?.cancel();
          super.close();
        } finally {
          closed = true;
          db.close();
        }
      }
    }
    return new Pilot(
      store,
      sender => !closed && openedGrants.has(sender.deviceId) && openedGrants.get(sender.deviceId) === access(sender)
        ? connection(sender) : undefined,
      () => [project],
    );
  } catch (error) {
    db.close();
    throw error;
  }
}

type Usage = { input_tokens: number; output_tokens: number };
type Send = (model: string, prompt: string, signal: AbortSignal) => Promise<{ answer: string; usage: Usage }>;

// Only the operator process holds the dedicated API credential.
export function claudeText(key: string, request: typeof fetch = fetch): Send {
  if (!key.trim() || process.env.TRINE_RECOVERY_HOLD !== undefined)
    throw Error('Dedicated credential required');
  return async (model, prompt, signal) => {
    const response = await request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': key },
      body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!response.ok) throw Error('Provider error');
    const message = z
      .object({
        stop_reason: z.literal('end_turn'),
        content: z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1),
        usage: z.object({
          input_tokens: z.int().nonnegative(),
          output_tokens: z.int().nonnegative().max(1024),
        }),
      })
      .parse(await response.json());
    const answer = z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .parse(message.content.map((c) => c.text).join('\n'));
    return { answer, usage: message.usage };
  };
}

type Confirm = (preview: string, signal: AbortSignal) => Promise<boolean>;

export function approveTurn(path: string, confirm: (preview: string) => Promise<boolean>, send: Send) {
  return approve(path, confirm, { send });
}

export function approveSubscriptions(path: string, confirm: Confirm, host: SubscriptionHost) {
  return approve(path, confirm, { host });
}

function display(value: unknown) {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16),
  );
}

class HandoffBlocked extends Error {}

async function approve(path: string, confirm: Confirm, mode: { host: SubscriptionHost; blocked?: () => boolean; mobile?: true; automatic?: true; id?: string; lifetime?: AbortSignal; trace?: Trace; textCapacity?: TextCapacity; delegated?: () => void; parallel?: ParallelRun; history?: History; order?: Provider[] } | { send: Send }) {
  const { db, config } = openPilotFile(path);
  try {
    const { accounts } = config;
    if (!!accounts !== ('host' in mode)) throw Error('Wrong approval mode');
    if ('host' in mode && (mode.mobile !== config.mobileApproval || mode.automatic !== config.automaticText)) throw Error('Wrong approval channel');
    if (accounts && 'host' in mode) {
      if (process.env.TRINE_RECOVERY_HOLD !== undefined) throw Error('Recovery hold');
    }
    const turn = 'host' in mode && mode.id ? getTurn(db, mode.id)
      : db.query<Turn, []>("SELECT * FROM turns WHERE state='waiting'").get();
    if (!turn || turn.state !== 'waiting' || ('host' in mode && (mode.mobile || mode.automatic) && turn.id !== mode.id) || turn.expires <= Date.now() || turnDigest(config, turn.prompt) !== turn.digest)
      throw Error('No pending turn');
    const { id, prompt, digest, expires } = turn;
    const deadline = AbortSignal.timeout(Math.max(0, expires - Date.now()));
    const beforeDispatch = 'host' in mode && mode.lifetime ? AbortSignal.any([deadline, mode.lifetime]) : deadline;
    const dispatch = config.automaticText ? 'automatic' : config.reviewed ? 'reviewed' : 'strict';
    const history = 'host' in mode ? mode.history : undefined;
    const order = 'host' in mode ? mode.order : undefined;
    const reuse = 'host' in mode && mode.parallel?.reuse;
    const primary = reuse ? (reuse.branch === 'branchA' ? reuse.decision.second : reuse.decision.first).engine
      : order?.[0] ?? 'codex';
    const direct = !history && config.automaticText && !prompt.startsWith(projectPrefix) && textRoute(prompt) === 'direct' ? JSON.stringify({ prompt }) : undefined;
    async function refresh(signal: AbortSignal, targets: Targets | undefined = history ? primary : direct ? 'codex' : undefined) {
      if (!accounts || !('host' in mode)) return;
      signal.throwIfAborted();
      await mode.host.refresh(signal, targets);
      signal.throwIfAborted();
      if (process.env.TRINE_RECOVERY_HOLD !== undefined) throw Error('Recovery hold');
      try {
        checkAccounts(mode.host, accounts, dispatch, targets);
      } catch (error) {
        // Only defer primary quota exhaustion to the planner. All other
        // evidence failures must stop before claiming the turn.
        if (!history || signal !== beforeDispatch || !(error instanceof QuotaRefused)) throw error;
      }
    }
    if (accounts && !config.automaticText) {
      await refresh(beforeDispatch);
      if (getTurn(db, id)?.state !== 'waiting' || Date.now() >= expires) throw Error('Approval obsolete');
    }
    const risk = config.reviewed ? {
      warning: '逐次确认模式：额度或超额设置可能未知，CLI 可能自动重试并产生额外费用。仅在接受这些风险时批准。',
    } : undefined;
    const preview = reuse ? { id, recipients: [primary], prompt, reused: reuse.branch }
      : history ? { id, recipients: order ?? [primary], inputs: { [primary]: planningInput(prompt, history) } }
      : direct ? { id, recipients: ['OpenAI'], inputs: { codex: direct } } : accounts
      ? { ...risk, id, accounts, recipients: ['OpenAI', 'Google'], inputs: preparation(prompt) }
      : { id, model: config.model, max_tokens: 1024, prompt };
    const allowed = await confirm(display(preview), beforeDispatch);
    if (!allowed) {
      db.run("UPDATE turns SET state='denied',prompt=NULL WHERE id=? AND state='waiting'", [id]);
      return false;
    }
    // Recheck before claiming the turn. A failed read here cannot have sent
    // anything, so it must not strand the ledger in the unknown state.
    if (accounts) {
      try {
        await refresh(beforeDispatch);
      } catch (error) {
        db.run("UPDATE turns SET state='cancelled',prompt=NULL WHERE id=? AND state='waiting'", [id]);
        throw error;
      }
    }
    if (
      !db.run(
        `UPDATE turns SET state='approved' WHERE id=? AND state='waiting'
      AND prompt=? AND digest=? AND expires=? AND expires>?`,
        [id, prompt, digest, expires, Date.now()],
      ).changes
    )
      throw Error('Approval obsolete');
    while (Date.now() < expires && getTurn(db, id)?.state === 'approved') await Bun.sleep(50);
    if (
      Date.now() >= expires ||
      !db.run(
        `UPDATE turns SET state='sending',prompt=NULL WHERE id=? AND state='ready'
      AND digest=? AND prompt=? AND expires=? AND expires>?
      AND NOT EXISTS (SELECT 1 FROM turns WHERE state='unknown')`,
        [id, digest, prompt, expires, Date.now()],
      ).changes
    )
      throw Error('Permission expired');
    // Once claimed, never retry even on timeout or an unreadable response.
    const controller = new AbortController();
    const monitor = setInterval(() => {
      try {
        const state = getTurn(db, id)?.state;
        if (state === 'sending' || state === 'handoff' || state === 'released') return;
      } catch {}
      controller.abort();
    }, 100);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.project ? 245000 : accounts ? 165000 : 45000)]);
      let answer: string;
      let usage: Usage | null = null;
      if ('host' in mode && accounts) {
        const active = () => process.env.TRINE_RECOVERY_HOLD === undefined &&
          getTurn(db, id)?.state === 'sending';
        const handoff = async (body: string, targets?: readonly Provider[]) => {
          if (mode.blocked?.()) throw new HandoffBlocked();
          const allow = await confirm(display({ ...risk, id, accounts, recipient: targets ?? 'Anthropic', body }), signal);
          signal.throwIfAborted();
          if (!allow) return false;
          await refresh(signal, targets);
          if (mode.blocked?.()) throw new HandoffBlocked();
          // Recheck the live pairing and store witness in the agent process.
          if (!db.run("UPDATE turns SET state='handoff' WHERE id=? AND state='sending'", [id]).changes)
            throw Error('Handoff cancelled');
          while (getTurn(db, id)?.state === 'handoff') {
            signal.throwIfAborted();
            await Bun.sleep(50);
          }
          signal.throwIfAborted();
          if (!db.run("UPDATE turns SET state='sending' WHERE id=? AND state='released'", [id]).changes)
            throw Error('Handoff expired');
          if (mode.blocked?.()) throw new HandoffBlocked();
          return true;
        };
        const result = config.project && prompt.startsWith(projectPrefix)
          ? await runProject({ db, path, id, project: config.project, goal: prompt.slice(projectPrefix.length),
            signal, active, handoff, host: mode.host, accounts, trace: mode.trace })
          : history ? await orchestrate(mode.host, accounts, prompt, history, signal, active, handoff, mode.trace, order, mode.parallel,
              async (targets, planner) => {
                if (!planner) mode.delegated?.();
                await mode.textCapacity?.reserve(id, targets, planner, signal, () => {
                  if (mode.blocked?.()) throw new HandoffBlocked();
                  return active();
                });
                if (mode.blocked?.()) throw new HandoffBlocked();
              })
          : direct ? await directAnswer(mode.host, accounts, direct, signal, active, mode.trace)
          : await collaborate(mode.host, accounts, prompt, signal, active, handoff, dispatch, mode.trace);
        if (result === undefined) {
          if (!db.run("UPDATE turns SET state='declined' WHERE id=? AND state='sending'", [id]).changes)
            throw Error('Turn stopped');
          return false;
        }
        answer = result;
      } else if ('send' in mode) {
        ({ answer, usage } = await mode.send(config.model, prompt, signal));
      } else throw Error('Wrong mode');
      signal.throwIfAborted();
      if (
        !db.run("UPDATE turns SET state='done',answer=?,usage=? WHERE id=? AND state='sending'", [
          answer,
          usage && JSON.stringify(usage),
          id,
        ]).changes
      )
        throw Error('Late result');
      return true;
    } catch (error) {
      if (error instanceof HandoffBlocked) {
        db.run("UPDATE turns SET state='cancelled' WHERE id=? AND state='sending'", [id]);
        return false;
      }
      if (config.automaticText && error instanceof QuotaRefused) {
        db.run("UPDATE turns SET state='exhausted' WHERE id=? AND state='sending'", [id]);
      }
      throw error;
    } finally {
      clearInterval(monitor);
      db.run("UPDATE turns SET state='unknown' WHERE id=? AND state IN ('sending','handoff','released')", [id]);
    }
  } finally {
    db.close();
  }
}

export function reviewTurns(path: string, resolved?: string) {
  const { db } = openPilotFile(path);
  try {
    if (
      resolved &&
      !db.run("UPDATE turns SET state='reviewed' WHERE id=? AND state='unknown'", [resolved]).changes
    )
      throw Error('Not awaiting review');
    return db.query('SELECT id,digest,expires,state,usage FROM turns ORDER BY rowid DESC LIMIT 20').all();
  } finally {
    db.close();
  }
}
