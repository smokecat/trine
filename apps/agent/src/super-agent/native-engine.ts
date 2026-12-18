import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { NativeEngineAccess as NativeEngineAccessSchema } from '@trine/core';
import { z } from 'zod';
import { ClaudeSession } from '../bridge/session.ts';
import type { EventBody } from '../bridge/types.ts';
import type { EngineSession } from '../engine/types.ts';
import { claudeEffort } from '../engine/claude.ts';
import { CodexSession } from '../engine/codex/session.ts';
import { CodexEngine, rateWindows } from '../engine/codex/engine.ts';
import { spawnCodexAppServer, type SpawnAppServer } from '../engine/codex/app-server.ts';
import { GeminiEngine } from '../engine/gemini/engine.ts';
import { spawnGeminiAcp, type SpawnAcp } from '../engine/gemini/acp.ts';
import type { NativeLogins } from './native-login.ts';
import { hostNativeProfile, installAgyLogin, nativeCodexCatalog, nativeProfile, type HostEnvironment } from './native-engine-profile.ts';
import type { InternalSessions } from './internal-sessions.ts';
import { NativeToolError } from './native-tool.ts';

export type NativeEngineId = 'codex' | 'claude' | 'gemini';
export type NativeEngineAccess = z.infer<typeof NativeEngineAccessSchema>;
export type NativeQuota = 'available' | 'unknown' | 'exhausted' | 'unavailable';

export interface NativeEngineCall {
  engine: NativeEngineId;
  /** Effective host authority, resolved by the dispatcher. Omission keeps legacy restrictions. */
  access?: NativeEngineAccess;
  /** Observed activity only. A tool may already have acted when this event arrives. */
  onNativeTool?: (name: string) => void;
  model: string;
  effort?: string;
  sessionId?: string;
  /** Stable for a controller topic/project, unique for each independent worker. */
  scope?: string;
  /** Full access only. The bound project directory, authorized by the dispatcher. */
  cwd?: string;
  /** Full access only. Stable relative directory for work without a project directory. */
  workDir?: string;
  prompt: string;
  signal: AbortSignal;
  bind: (id: string) => void;
  progress: (message: string) => void;
  ask: (question: string) => Promise<string>;
}

export interface NativeEngineResult {
  text: string;
  tokens?: number;
  costUsd?: number;
}

export interface NativeEngine {
  run(call: NativeEngineCall): Promise<NativeEngineResult>;
  quota(engine: NativeEngineId): NativeQuota;
  close?(): void;
}

export interface NativeEngineOptions {
  home: string;
  /** The real account environment for full access. Omitted: a simulated host below `home`. */
  host?: HostEnvironment;
  /** Every thread is recorded here before its first prompt can reach disk. */
  internalSessions?: Pick<InternalSessions,'add'>;
  logins?: NativeLogins;
  codexBin?: string;
  geminiBin?: string;
  claudeBin?: string;
  // Transport injection keeps tests off real accounts without mocking session behavior.
  spawnCodex?: SpawnAppServer;
  spawnGemini?: SpawnAcp;
  queryClaude?: typeof query;
}

type RateWindow = { percent: number; resetsAt?: number };
// Recent CLIs report bundled plugins even in safe mode. Reject an external
// plugin that uses a similar name, including one with a local manifest path.
const bundledPlugin = z.object({
  name: z.string().regex(/^cc-plugin-[a-z0-9-]+$/),
  path: z.literal('builtin'), source: z.string(),
}).refine(p => p.source === p.name + '@builtin');
const delegationTools = ['Agent', 'Task', 'TeamCreate', 'CronCreate', 'Workflow', 'Monitor', 'ScheduleWakeup', 'SendMessage'];
const count = z.number().int().nonnegative();
const tokenSnapshot = z.object({
  last: z.object({ totalTokens: count }),
  total: z.object({ totalTokens: count }),
});
const codexForm = z.object({
  questions: z.array(z.object({
    id: z.string().min(1), header: z.string(), question: z.string().min(1),
    isSecret: z.literal(false),
    options: z.array(z.object({ label: z.string(), description: z.string() })).nullable(),
  })).min(1),
});
const form = z.object({
  questions: z.array(z.object({
    question: z.string().min(1), multiSelect: z.boolean(),
    options: z.array(z.object({ label: z.string() })),
  })).min(1),
});

const interrupted = '原生主控已停止，本轮结果未确认';
const failed = '原生主控未返回完整结果，请核对登录、模型、推理强度和会话状态';

/**
 * One native process per call. The private thread is the continuation handle.
 * It never enters SessionManager or a session broadcast. A restricted call
 * uses a generated CLI home. A full-access call runs on the host as the owner,
 * with the real CLI home, login, rules, skills and MCP servers, and its thread
 * is hidden from ordinary session surfaces through the internal session index.
 * Trine tools require a successful terminal receipt. A full-access CLI can
 * already have made local and external changes before returning or failing.
 */
export class NativeEngineHost implements NativeEngine {
  readonly #closed = new AbortController();
  readonly #active = new Set<string>();
  readonly #rates = new Map<NativeEngineId, Map<string, RateWindow & { at: number }>>();

  constructor(private readonly options: NativeEngineOptions) {}

  close() {
    this.#closed.abort();
  }

  #note(engine: NativeEngineId, key: string, window: RateWindow) {
    const rates = this.#rates.get(engine) ?? new Map();
    rates.set(key, { ...window, at: Date.now() });
    this.#rates.set(engine, rates);
  }

  quota(engine: NativeEngineId): NativeQuota {
    if (this.#closed.signal.aborted || !this.options[`${engine}Bin`]) return 'unavailable';
    let known = false;
    const now = Date.now();
    for (const w of this.#rates.get(engine)?.values() ?? []) {
      if (w.resetsAt !== undefined && w.resetsAt <= now) continue;
      const recent = now - w.at < 60_000;
      if (w.percent >= 100 && (recent || w.resetsAt !== undefined)) return 'exhausted';
      if (recent) known = true;
    }
    return known ? 'available' : 'unknown';
  }

  #check(engine: NativeEngineId, signal: AbortSignal) {
    if (signal.aborted) throw new NativeToolError(interrupted);
    const quota = this.quota(engine);
    if (quota === 'exhausted') throw new NativeToolError('主控额度已耗尽，请等待重置或核对后切换引擎');
    if (quota === 'unavailable') throw new NativeToolError('主控引擎不可用，请检查本机授权和安装');
  }

  async run(call: NativeEngineCall): Promise<NativeEngineResult> {
    const { engine, prompt, model, effort } = call;
    const full = call.access === 'full';
    const permissionMode = full ? 'bypassPermissions' as const : 'plan' as const;
    const signal = AbortSignal.any([call.signal, this.#closed.signal]);
    this.#check(engine, signal);
    const bin = this.options[`${engine}Bin`]!;
    const completion = Promise.withResolvers<NativeEngineResult>();
    // Engine startup can still be pending when cancellation wins.
    void completion.promise.catch(() => {});
    let native: CodexEngine | GeminiEngine | undefined;
    let session: EngineSession | undefined;
    let catalog: Awaited<ReturnType<typeof nativeCodexCatalog>> | undefined;
    let lock: string | undefined;
    let releaseLogin: (() => void) | undefined;
    let verifyLogin: (() => void) | undefined;
    let done = false;
    let text = '';
    let tokens: number | undefined;
    let total = -1;
    let responding: string | undefined;
    let announced = false;
    let transient = 0;
    const observed = new Set<string>();
    const fail = (message: string) => {
      if (done) return;
      done = true;
      completion.reject(new NativeToolError(message));
    };
    const beforePrompt = () => {
      if (done || signal.aborted) throw new NativeToolError(interrupted);
      try { verifyLogin?.(); }
      catch (error) {
        fail(error instanceof NativeToolError ? error.message : interrupted);
        throw error;
      }
    };
    const stop = () => {
      fail(interrupted);
      void session?.stop().catch(() => {});
      native?.dispose();
    };
    signal.addEventListener('abort', stop, { once: true });
    const answer = async (requestId: string, input: unknown) => {
      if (session instanceof CodexSession) {
        const { questions } = codexForm.parse(input);
        if (new Set(questions.map(q => q.id)).size !== questions.length) return fail(failed);
        const answers: Record<string, { answers: string[] }> = Object.create(null);
        for (const q of questions) {
          if (done || responding !== requestId || signal.aborted) return;
          const options = q.options?.map(o => [o.label, o.description].filter(Boolean).join(' — ')) ?? [];
          const question = [q.header, q.question, ...options].filter(Boolean).join('\n');
          answers[q.id] = { answers: [await call.ask(question)] };
        }
        if (done || responding !== requestId || signal.aborted) return;
        responding = undefined;
        beforePrompt();
        if (!session.respondUserInput(requestId, answers)) fail('原生提问已过期，请核对后继续');
        return;
      }
      const parsed = form.parse(input);
      const answers: Record<string, string> = Object.create(null);
      for (const q of parsed.questions) {
        if (done || responding !== requestId || signal.aborted) return;
        const suffix = q.multiSelect ? '（多选，用英文逗号和空格分隔）' : '';
        answers[q.question] = await call.ask([q.question + suffix, ...q.options.map(o => o.label)].join('\n'));
      }
      if (done || responding !== requestId || signal.aborted) return;
      responding = undefined;
      beforePrompt();
      if (!session?.respondPermission({ requestId, verdict: 'allow', updatedInput: { ...parsed, answers } }))
        fail('原生提问已过期，请核对后继续');
    };
    const emit = (event: EventBody) => {
      if (done || signal.aborted) return;
      try {
        switch (event.type) {
          case 'assistant.delta':
          case 'thinking.start':
            if (!announced) call.progress('正在生成回复');
            announced = true;
            break;
          case 'assistant.done':
            if (engine !== 'claude') text = event.text;
            break;
          case 'tool.start':
            // A pre-tool message is interim prose. Never dispatch it as a
            // Trine operation when the native turn ends without a final reply.
            text = '';
            if (engine === 'gemini' && event.toolName === 'AskUserQuestion') break;
            if (!full) return fail('检测到主控以外的原生工具调用，请核对隔离设置与执行结果');
            if (!observed.has(event.toolUseId)) {
              observed.add(event.toolUseId);
              call.onNativeTool?.(/^[A-Za-z0-9_.:-]{1,80}$/.test(event.toolName) ? event.toolName : 'native');
            }
            break;
          case 'permission.request':
            // No native permission request, including an MCP form, grants tool authority.
            if (!responding && (
              ((engine === 'gemini' || (engine === 'claude' && full)) &&
                event.toolName === 'AskUserQuestion' && !event.options) ||
              (engine === 'codex' && event.toolName === 'CodexUserInput' && !event.options?.length)
            )) {
              responding = event.requestId;
              void answer(event.requestId, event.input).catch(() => fail('原生提问未完成'));
            } else {
              session?.respondPermission({ requestId: event.requestId, verdict: 'deny' });
              // On the host a user hook or MCP server can ask. The model takes another route.
              if (!full) fail('已拒绝主控以外的工具权限申请');
            }
            break;
          case 'permission.invalidated':
            if (responding === event.requestId) fail('原生提问已失效');
            break;
          case 'error.fatal':
            if (event.kind === 'quota') this.#note(engine, 'rejected', { percent: 100, resetsAt: event.retryAt });
            fail(event.kind === 'quota' ? '主控额度不足，请稍后重试' :
              event.kind === 'auth' ? (verifyLogin ? '普通 CLI 订阅登录失效，请在本机续期' :
                full ? '本机 CLI 未登录或登录已过期，请在本机重新登录' : '主控专用账户未登录或已过期') : failed);
            break;
          case 'error.transient':
            // With the user's own configuration a retry or a failing MCP
            // server is routine. The terminal result still decides the turn.
            if (full) {
              transient++;
              if (transient <= 5) call.progress('引擎报告临时错误，继续等待结果');
              break;
            }
            fail(failed);
            break;
          case 'input.cancelled':
            fail(failed);
            break;
          case 'run.state':
            if (event.state === 'stopped') fail(interrupted);
            break;
          case 'run.done':
            if (responding || !text.trim()) return fail(failed);
            done = true;
            completion.resolve({
              text,
              ...(tokens === undefined ? {} : { tokens }),
              ...(event.costUnknown ? {} : { costUsd: event.costUsd }),
            });
        }
      } catch {
        fail(failed);
      }
    };

    try {
      const lease = this.options.logins && await this.options.logins.acquire(engine,signal,full);
      const login = lease?.login;
      verifyLogin = lease?.verify;
      this.#check(engine,signal);
      // Full access uses the host login as it is and never copies a token.
      const profile = full
        ? hostNativeProfile(this.options.home, engine, bin, { host: this.options.host, cwd: call.cwd,
          // Only an engine whose own account is registered loses outer credentials.
          workDir: call.workDir, scope: call.scope, pinned: !!login })
        : nativeProfile(this.options.home, engine, bin, call.scope, login?.pin, 'restricted');
      if (!full && login?.engine === 'claude') profile.env.CLAUDE_CODE_OAUTH_TOKEN = login.token;
      if (!full && login?.engine === 'gemini') releaseLogin = installAgyLogin(profile.env,login);
      const args = { cwd: profile.cwd, beforePrompt, model, effort, emit, permissionMode,
        resume: call.sessionId !== undefined, log: () => {} };
      let id = call.sessionId;
      if (engine === 'codex') {
        if (!this.options.spawnCodex) catalog = await nativeCodexCatalog(bin, profile, signal);
        this.#check(engine, signal);
        const codex = new CodexEngine({
          captureStartupSettings: true,
          clientOptions: { experimentalApi: !!login },
          spawn: this.options.spawnCodex ?? spawnCodexAppServer(bin, { ...profile, args: catalog!.args }),
          onChange: () => {
            for (const w of codex.summary().rateLimits?.windows ?? []) this.#note(engine, w.id, w);
          },
        });
        native = codex;
        if (login?.engine === 'codex') {
          verifyLogin?.();
          try {
            if (!full) {
              const result = await codex.call('account/login/start', {
                type:'chatgptAuthTokens', accessToken:login.token, chatgptAccountId:login.account,
              });
              z.object({type:z.literal('chatgptAuthTokens')}).parse(result);
            }
            await codex.ensureModelCatalog();
            const limits = await codex.call('account/rateLimits/read',null);
            const usage = z.object({accountId:z.literal(login.account),
              ordinaryUsageAllowed:z.boolean().nullish()}).parse(limits);
            if (usage.ordinaryUsageAllowed === false) this.#note(engine,'rejected',{percent:100});
            for (const w of rateWindows(limits)) this.#note(engine,w.id,w);
          } catch {
            throw new NativeToolError('无法核对 Codex 普通 CLI 登录，请检查账号、网络和 CLI 版本');
          }
        } else await codex.refresh();
        this.#check(engine, signal);
        if (!codex.summary().available) throw new NativeToolError('Codex 主控未就绪，请核对登录和 CLI 配置');
        const metadata = codex.effortsOf(model);
        if (!metadata) throw new NativeToolError('所选模型不在 Codex 专用目录中，未发送请求');
        if (effort && !metadata.efforts.includes(effort))
          throw new NativeToolError('Codex 模型未声明支持所选推理强度，请调整设置');
        const engineMode = full ? 'full' : 'read-only';
        id ??= (await codex.startThread({ ...args, engineMode })).threadId;
        session = codex.createSession({ ...args, sessionId: id, engineMode, strictSettings: true,
          onTokenUsage: raw => {
            const snapshot = tokenSnapshot.safeParse(raw);
            if (!snapshot.success || snapshot.data.total.totalTokens <= total) return;
            total = snapshot.data.total.totalTokens;
            tokens = (tokens ?? 0) + snapshot.data.last.totalTokens;
          },
        });
      } else if (engine === 'gemini') {
        const flags = ['--disable-telemetry'];
        if (full) flags.push('--dangerously-skip-permissions');
        const spawn = this.options.spawnGemini ?? spawnGeminiAcp(bin, flags, profile);
        const gemini = new GeminiEngine({ captureStartupSettings: true, spawn: full ? { full: spawn } : { main: spawn } });
        native = gemini;
        const engineMode = full ? 'full' : 'plan';
        const fresh = id ? undefined : await gemini.startThread({ ...args, engineMode, strictSettings: true });
        id ??= fresh!.threadId;
        session = gemini.createSession({
          ...args, model: fresh?.model ?? model, initialEffort: fresh?.initialEffort,
          sessionId: id, engineMode, strictSettings: true,
        });
      } else {
        id ??= randomUUID();
        const start = this.options.queryClaude ?? query;
        let requested: ReturnType<typeof claudeEffort>;
        try { requested = claudeEffort(effort); }
        catch { throw new NativeToolError('Claude 不支持该推理强度，请调整设置'); }
        const models = new Set([model]);
        let selected: string | undefined;
        let applied: string | null | undefined;
        const observeEffort = (level: string | null | undefined) => {
          if (level === undefined) return;
          if ((requested && requested !== level) || (applied !== undefined && applied !== level))
            fail('Claude 实际推理强度与请求不符，已拒绝使用该回复');
          applied = level;
        };
        session = new ClaudeSession({
          ...args,
          sessionId: id, pathToClaudeCodeExecutable: bin, effort: requested,
          beforePrompt: async q => {
            if (!requested && model === 'default') return beforePrompt();
            const catalog = await q.supportedModels().catch(() => []);
            const entry = catalog.find(m => m.value === model || m.resolvedModel === model);
            if (entry?.resolvedModel) models.add(entry.resolvedModel);
            if (requested && (!entry?.supportedEffortLevels?.includes(requested) || entry.supportsEffort === false)) {
              fail('Claude 无法确认所选模型支持该强度，请指定模型或调整推理强度');
              throw new Error('Unsupported effort');
            }
            beforePrompt();
          },
          // The complete environment is replaced at this boundary. The session
          // options would otherwise merge the agent's own process environment.
          queryFn: ({ prompt, options }) => start({ prompt, options: {
            ...options, model: model === 'default' ? undefined : model, env: profile.env,
            // Background delegation would end the turn before its result exists.
            // Parallel work is dispatched through collaborate.
            ...(full ? { tools: { type: 'preset', preset: 'claude_code' }, disallowedTools: delegationTools,
              settingSources: ['user', 'project', 'local'] }
              : { tools: [], plugins: [], strictMcpConfig: true, settingSources: [],
                extraArgs: { 'disable-slash-commands': null, 'safe-mode': null, restricted: null } }),
            allowDangerouslySkipPermissions: full, enableFileCheckpointing: false,
            hooks: { Stop: [{ hooks: [async input => {
              if (input.permission_mode && input.permission_mode !== permissionMode) fail(failed);
              observeEffort(input.effort?.level);
              return {};
            }] }] },
          } }),
          onSettings: message => {
            if (message.session_id !== id || (message.permissionMode !== undefined && message.permissionMode !== permissionMode))
              return fail(failed);
            if (message.subtype !== 'init') return;
            if (message.cwd !== profile.cwd || message.permissionMode !== permissionMode ||
                (full ? !message.tools?.includes('Bash') || message.tools.some(name => delegationTools.includes(name))
                  : message.tools?.length !== 0 || message.mcp_servers?.length !== 0 ||
                    message.plugins?.some(p => !bundledPlugin.safeParse(p).success)) ||
                !message.model ||
                (selected && selected !== message.model) || (model !== 'default' && !models.has(message.model)))
              return fail(failed);
            selected = message.model;
            observeEffort(message.effort);
          },
          onResult: result => {
            if ((full && !selected) || result.subtype !== 'success' || result.is_error !== false || result.stop_reason !== 'end_turn' ||
                result.session_id !== id || typeof result.result !== 'string' ||
                // A user's own deny rule can fire on the host without voiding the reply.
                (!full && result.permission_denials?.length !== 0))
              return fail(failed);
            if (requested && !applied) {
              try { call.progress('Claude 未回报实际推理强度，无法核实是否降档'); }
              catch { return fail(failed); }
            }
            text = result.result;
            const u = result.usage;
            if (!u) return;
            const n = u.input_tokens + u.output_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
            if (Number.isSafeInteger(n) && n >= 0) tokens = n;
          },
          onRateLimits: patch => {
            if (patch.fiveHour) this.#note(engine, 'fiveHour', patch.fiveHour);
            if (patch.sevenDay) this.#note(engine, 'sevenDay', patch.sevenDay);
          },
        });
      }
      this.#check(engine, signal);
      const key = engine + ':' + id;
      if (this.#active.has(key)) throw new NativeToolError('主控会话正在执行其他请求');
      lock = key;
      this.#active.add(key);
      verifyLogin?.();
      // Index first, ledger second, prompt last: a crash in between can only
      // hide a thread that never received a message.
      try { this.options.internalSessions?.add(engine, id); }
      catch { throw new NativeToolError('无法登记内部会话，未发送请求，请检查主控存储目录'); }
      call.bind(id);
      this.#check(engine, signal);
      // The prompt can contain tool receipts or model-generated worker instructions.
      // Never give an internal message Claude's human-input origin.
      const message = engine === 'claude' ? { content: prompt, attachments: [], cliId: randomUUID() } : undefined;
      if (session.send(randomUUID(), prompt, message).duplicate) throw new NativeToolError('拒绝重复执行主控请求');
      const result = await completion.promise;
      if (signal.aborted) throw new NativeToolError(interrupted);
      verifyLogin?.();
      return result;
    } catch (error) {
      if (signal.aborted) throw new NativeToolError(interrupted);
      throw error instanceof NativeToolError ? error : new NativeToolError(failed);
    } finally {
      done = true;
      signal.removeEventListener('abort', stop);
      // On success, give the native writer time to release the thread before
      // the next controller turn tries to resume it on a fresh connection.
      const closing = session?.close().catch(() => {});
      if (closing && native && !signal.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([closing, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500); })]);
        clearTimeout(timer);
      }
      try {
        native?.dispose();
        await closing;
      } finally {
        if (lock) this.#active.delete(lock);
        releaseLogin?.();
        catalog?.close();
      }
    }
  }
}
