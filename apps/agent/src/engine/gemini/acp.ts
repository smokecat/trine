/**
 * `agy acp`（Antigravity CLI）的 stdio 客户端（Agent Client Protocol：JSON-RPC 2.0，换行分隔）。
 *
 * 惰性启动：第一次 call 才拉起进程并 initialize（实测约 0.3 秒）；没有会话持有、也没有请求在途时，
 * 空闲一段时间自动退出，下次 call 再起。进程只归 trine-agent 所有。
 *
 * 与 Codex 的 app-server 客户端不同：`session/prompt` 要挂到整轮结束（含后台任务）才应答，所以超时
 * 按调用给，可以不设。这一层不解释业务字段，只负责收发。
 */
import { statSync } from 'node:fs';

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
/** 启动失败后这么久内不重试 */
const DEFAULT_START_RETRY_MS = 60_000;
/** ACP 协议版本（agy 1.5 回 1） */
export const ACP_PROTOCOL_VERSION = 1;

export interface AcpTransport {
  send(line: string): void;
  kill(): void;
}

export interface AcpHandlers {
  onLine(line: string): void;
  onExit(): void;
}

export type SpawnAcp = (handlers: AcpHandlers) => AcpTransport;

export class AcpError extends Error {
  constructor(
    message: string,
    /** JSON-RPC 错误码；进程退出 / 超时等本地错误没有 */
    readonly code?: number,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

/**
 * agy 主进程起不了 worker，因为它自己的可执行文件已被换掉（agy 自更新把旧文件改名成 `agy.<n>.old` 再删除；
 * 实测 1.5.22：`Failed to start a Antigravity process for the session: starting worker: fork/exec
 * /…/agy.<n>.old: no such file or directory`）。这个主进程以后每个新会话都会这样失败，只能换新进程
 */
export function isBinaryGone(err: unknown): boolean {
  return err instanceof Error && /fork\/exec [^\n]*: no such file or directory/.test(err.message);
}

/**
 * trine 拉起的 agy 不自更新（实测 1.5.22：只认 `true`，`1` 无效）：交互模式（配额探测）启动时会在后台
 * 替换可执行文件，弄坏正在跑的 `agy acp`。更新统一走 trine 的 `agy update`（之后会主动换进程）
 */
export function agyEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...extra };
}

/** 可执行文件的指纹（设备、inode、大小、修改时间）：变了说明被替换过；读不到是 undefined */
export function fileStamp(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** 会让 agy 主进程起新 worker 的方法：发之前先看可执行文件换没换 */
const WORKER_METHODS = new Set(['session/new', 'session/resume', 'session/load']);

export interface AcpCallOptions {
  /** 超时（毫秒）；null = 不设（session/prompt） */
  timeoutMs?: number | null;
}

export interface AcpClientOptions {
  spawn: SpawnAcp;
  clientVersion: string;
  /** 声明支持 ACP form elicitation（用于 agy 的 ask_question 交互提问）；只读进程不声明 */
  elicitation?: boolean;
  callTimeoutMs?: number;
  initTimeoutMs?: number;
  idleMs?: number;
  startRetryMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** 对端发来的请求（审批、读写文件等）。返回 false = 不处理，这里回 -32601 */
  onServerRequest?: (
    id: unknown,
    method: string,
    params: Record<string, unknown>,
    reply: (result: unknown) => void,
    fail: (code: number, message: string) => void,
  ) => boolean;
  /** 进程退出（不含空闲退出和 dispose）：进程里加载的会话都没了 */
  onExit?: () => void;
  /** agy 可执行文件的指纹（见 fileStamp）：和拉起时不同就把进程标成旧版 */
  binaryStamp?: () => string | undefined;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 真实进程：`agy acp --process-per-session [...extra]`。
 *
 * 每个会话一个 worker：agy 进程内会缓存会话，同一进程 close 再 load 读到的是旧内容（实测 1.5.18），
 * 别处（终端里的 agy）改过的会话续接时就会拿旧状态往下写。按会话分 worker，关掉就丢掉缓存。
 * 按字节流切行：chunk 边界可能落在一行（甚至一个多字节字符）中间。
 */
export function spawnGeminiAcp(
  bin: string,
  extra: readonly string[] = [],
  profile?: { cwd: string; env: Record<string, string> },
): SpawnAcp {
  return (handlers) => {
    const proc = Bun.spawn([bin, 'acp', '--process-per-session', ...extra], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env: profile?.env ?? agyEnv(),
      ...(profile && { cwd: profile.cwd }),
    });
    void (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      const reader = proc.stdout.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          handlers.onLine(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
      }
    })()
      .catch(() => {})
      .finally(() => handlers.onExit());
    return {
      send: (line) => {
        void proc.stdin.write(line);
        void proc.stdin.flush();
      },
      kill: () => proc.kill(),
    };
  };
}

export class AcpClient {
  readonly #options: AcpClientOptions;
  readonly #callTimeoutMs: number;
  readonly #initTimeoutMs: number;
  readonly #idleMs: number;
  readonly #startRetryMs: number;
  readonly #now: () => number;
  readonly #pending = new Map<number, PendingCall>();
  #transport: AcpTransport | undefined;
  #ready: Promise<void> | undefined;
  #nextId = 1;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #inFlight = 0;
  #holds = 0;
  #startFailedAt: number | undefined;
  #startError: Error | undefined;
  #agentVersion: string | undefined;
  #disposed = false;
  /** 进程跑的是被换掉的旧版（agy 已更新）：没有请求在途时换新进程 */
  #stale = false;
  /** 拉起当前进程时可执行文件的指纹 */
  #spawnStamp: string | undefined;

  constructor(options: AcpClientOptions) {
    this.#options = options;
    this.#callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.#startRetryMs = options.startRetryMs ?? DEFAULT_START_RETRY_MS;
    this.#now = options.now ?? Date.now;
  }

  /** initialize 回的 agentInfo.version；还没握手过是 undefined */
  get agentVersion(): string | undefined {
    return this.#agentVersion;
  }

  get running(): boolean {
    return this.#transport !== undefined;
  }

  async call(method: string, params: unknown, options: AcpCallOptions = {}): Promise<unknown> {
    if (this.#disposed) throw new AcpError('Gemini ACP 客户端已关闭');
    // 要起新 worker 而 agy 已被替换：旧进程必然起不来，没有请求在途就先换新进程
    if (WORKER_METHODS.has(method) && this.#binaryChanged()) {
      if (!this.#stale) this.#options.log?.('[gemini] agy 可执行文件已更新，换新进程');
      this.#stale = true;
      this.retireStale();
    }
    this.#inFlight += 1;
    this.#clearIdle();
    try {
      await this.#ensureReady();
      return await this.#request(method, params, options.timeoutMs === undefined ? this.#callTimeoutMs : options.timeoutMs);
    } catch (err) {
      if (isBinaryGone(err) && !this.#stale && this.#transport !== undefined) {
        this.#stale = true;
        this.#options.log?.('[gemini] agy 可执行文件已被替换（多半是自更新），当前进程起不了新会话，空闲后换新进程');
      }
      throw err;
    } finally {
      this.#inFlight -= 1;
      if (this.#inFlight === 0) {
        // 晚一拍再换：让刚应答的调用方先收尾（结束这一轮、或自己调 retireStale 重试）
        if (this.#stale) setTimeout(() => this.retireStale(), 0);
        else if (this.#holds === 0) this.#armIdle();
      }
    }
  }

  /** 发通知（session/cancel）；进程没在运行就什么都不做（没有可取消的东西） */
  notify(method: string, params: unknown): void {
    try {
      this.#transport?.send(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // 进程可能刚退出
    }
  }

  /** 有加载中的会话时持有：空闲退出会把它们一起带走 */
  hold(): void {
    this.#holds += 1;
    this.#clearIdle();
  }

  release(): void {
    this.#holds = Math.max(0, this.#holds - 1);
    if (this.#holds === 0 && this.#inFlight === 0) this.#armIdle();
  }

  /**
   * agy update 后用：进程标成旧版，没有请求在途就立刻换（加载着的空闲会话按进程退出处理，
   * 下一条消息自动续接），否则等在途请求都结束再换
   */
  recycle(): void {
    if (this.#transport === undefined) return;
    this.#stale = true;
    this.retireStale();
  }

  /** 旧版进程在没有请求在途时换掉，返回是否换了（没在跑或本来就不旧也算 false） */
  retireStale(): boolean {
    if (!this.#stale || this.#transport === undefined || this.#inFlight > 0 || this.#disposed) return false;
    this.#options.log?.('[gemini] 换掉旧版 agy 进程，下次调用起新版');
    this.#stop(new AcpError('Gemini 进程已更新'));
    this.#options.onExit?.();
    return true;
  }

  /** 立即换掉进程（机器页「重启 Gemini」：换登录后旧进程不重新读）。加载着的会话按进程退出处理 */
  restart(): void {
    this.#startFailedAt = undefined;
    this.#startError = undefined;
    if (this.#transport === undefined) return;
    this.#clearIdle();
    this.#stop(new AcpError('Gemini 进程已重启'));
    this.#options.onExit?.();
  }

  dispose(): void {
    this.#disposed = true;
    this.#stop(new AcpError('Gemini ACP 客户端已关闭'));
  }

  #ensureReady(): Promise<void> {
    if (this.#ready !== undefined) return this.#ready;
    if (
      this.#startFailedAt !== undefined &&
      this.#startError !== undefined &&
      this.#now() - this.#startFailedAt < this.#startRetryMs
    ) {
      return Promise.reject(this.#startError);
    }
    const ready = this.#start().catch((err: unknown) => {
      const error = err instanceof Error ? err : new AcpError(String(err));
      this.#startFailedAt = this.#now();
      this.#startError = error;
      this.#stop(error);
      throw error;
    });
    this.#ready = ready;
    return ready;
  }

  #binaryChanged(): boolean {
    if (this.#transport === undefined || this.#options.binaryStamp === undefined) return false;
    const now = this.#options.binaryStamp();
    return now !== undefined && this.#spawnStamp !== undefined && now !== this.#spawnStamp;
  }

  async #start(): Promise<void> {
    this.#spawnStamp = this.#options.binaryStamp?.();
    const transport = this.#options.spawn({
      onLine: (line) => {
        if (this.#transport === transport) this.#onLine(line);
      },
      onExit: () => {
        if (this.#transport !== transport) return;
        this.#options.log?.('[gemini] ACP 进程已退出');
        this.#stop(new AcpError('Gemini 进程已退出'));
        this.#options.onExit?.();
      },
    });
    this.#transport = transport;
    const result = await this.#request(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // 不代读写文件、不提供终端：Gemini 自己在本机执行，权限由审批把关；活跃进程声明 form elicitation 以接 ask_question
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(this.#options.elicitation === true ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: { name: 'trine', title: 'trine', version: this.#options.clientVersion },
      },
      this.#initTimeoutMs,
    );
    const info = isRecord(result) ? result['agentInfo'] : undefined;
    if (isRecord(info) && typeof info['version'] === 'string') this.#agentVersion = info['version'].slice(0, 64);
    this.#startFailedAt = undefined;
    this.#startError = undefined;
  }

  #request(method: string, params: unknown, timeoutMs: number | null): Promise<unknown> {
    const transport = this.#transport;
    if (transport === undefined) return Promise.reject(new AcpError('Gemini 进程没有运行'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new AcpError(`${method} 超时`));
            }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        transport.send(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        this.#pending.delete(id);
        reject(new AcpError(`写入 Gemini 进程失败：${String(err)}`));
      }
    });
  }

  #onLine(line: string): void {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#options.log?.('[gemini] ACP 输出了无法解析的行，已忽略');
      return;
    }
    if (!isRecord(message)) return;
    const id = message['id'];
    if (typeof message['method'] === 'string') {
      const params = isRecord(message['params']) ? message['params'] : {};
      if (id === undefined || id === null) {
        this.#options.onNotification?.(message['method'], params);
        return;
      }
      const transport = this.#transport;
      const live = (): boolean => this.#transport === transport;
      const fail = (code: number, msg: string): void => {
        if (live()) transport?.send(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: msg } })}\n`);
      };
      const handled = this.#options.onServerRequest?.(
        id,
        message['method'],
        params,
        (result) => {
          if (live()) transport?.send(`${JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null })}\n`);
        },
        fail,
      );
      if (handled !== true) fail(-32601, 'not supported by this client');
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const error = message['error'];
    if (isRecord(error)) {
      pending.reject(
        new AcpError(
          typeof error['message'] === 'string' ? error['message'] : 'Gemini 返回错误',
          typeof error['code'] === 'number' ? error['code'] : undefined,
        ),
      );
    } else {
      pending.resolve(message['result']);
    }
  }

  #stop(reason: Error): void {
    this.#clearIdle();
    this.#stale = false;
    const transport = this.#transport;
    this.#transport = undefined;
    this.#ready = undefined;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.#pending.clear();
    try {
      transport?.kill();
    } catch {
      // 进程可能已经退出
    }
  }

  #armIdle(): void {
    this.#clearIdle();
    if (this.#transport === undefined || this.#disposed) return;
    this.#idleTimer = setTimeout(() => {
      if (this.#inFlight === 0 && this.#holds === 0) this.#stop(new AcpError('Gemini 进程空闲退出'));
    }, this.#idleMs);
    this.#idleTimer.unref?.();
  }

  #clearIdle(): void {
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }
}
