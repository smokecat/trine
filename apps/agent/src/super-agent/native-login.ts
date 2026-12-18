import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { NativeEngineId } from './native-engine.ts';
import { NativeToolError } from './native-tool.ts';

export type CliAccounts = Partial<Record<NativeEngineId, string>>;
export type RefreshLogin = (engine: NativeEngineId) => Promise<unknown>;
const field = z.string().min(1).max(32768).regex(/^[!-~]+$/);
const codex = z.object({
  auth_mode: z.literal('chatgpt'), OPENAI_API_KEY: z.null().optional(),
  tokens: z.object({ access_token: field, account_id: field, login_owner_id: field.nullish() }),
});
// The CLI keeps other top-level entries here, such as MCP server logins.
const claude = z.object({ claudeAiOauth: z.object({
  subscriptionType: z.enum(['max','pro']), accountUuid: field, organizationUuid: field,
  expiresAt: z.int().positive(), accessToken: field,
}) });
const gemini = z.object({
  auth_method: z.literal('consumer'), id_token_email: z.email(),
  token: z.object({ access_token: field, expiry: z.iso.datetime({offset:true}) }),
});

export function loginPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  return {
    codex: join(env.CODEX_HOME || join(home,'.codex'), 'auth.json'),
    claude: join(env.CLAUDE_CONFIG_DIR || join(home,'.claude'), '.credentials.json'),
    gemini: join(home,'.gemini','antigravity-cli','antigravity-oauth-token'),
  };
}

// Same identity tuple and JSON encoding as subscription-turn.py. Only the
// digest belongs in an operator grant. Never cache or forward refresh tokens.
function pin(...parts: string[]) {
  const json = JSON.stringify(parts).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4,'0'));
  return createHash('sha256').update(json).digest('hex');
}

function read(path: string): unknown {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.size > 131072 || file.uid !== process.getuid?.() ||
        file.mode & 0o077) throw Error();
    return JSON.parse(readFileSync(fd,'utf8'));
  } finally { closeSync(fd); }
}

function snapshot(engine: NativeEngineId, path: string) {
  if (engine === 'gemini' && process.platform !== 'linux')
    throw new NativeToolError('agy 复用文件登录仅支持 Linux，请使用专用账号');
  try {
    const raw = read(path);
    if (engine === 'codex') {
      const {tokens:t} = codex.parse(raw);
      // Expiry is a refresh hint. The server checks the account separately.
      const claims = JSON.parse(Buffer.from(t.access_token.split('.')[1]!, 'base64url').toString());
      const account = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
      if (account && account !== t.account_id) throw Error();
      return {engine, pin:pin(engine,t.account_id,t.login_owner_id ?? t.account_id), account:t.account_id,
        token:t.access_token, expires:z.int().positive().parse(claims.exp)*1000};
    }
    if (engine === 'claude') {
      const a = claude.parse(raw).claudeAiOauth;
      return {engine, pin:pin(engine,a.accountUuid,a.organizationUuid), token:a.accessToken, expires:a.expiresAt};
    }
    const g = gemini.parse(raw);
    return {engine, pin:pin(engine,g.id_token_email.toLowerCase()), email:g.id_token_email,
      token:g.token.access_token, expires:Date.parse(g.token.expiry)};
  } catch {
    throw new NativeToolError(engine + ' 无法读取普通 CLI 订阅登录，请核对登录方式、文件权限和服务账号');
  }
}

export function cliAccountPin(engine: NativeEngineId, path: string) {
  return snapshot(engine,path).pin;
}

export class NativeLogins {
  readonly #refreshing = new Map<NativeEngineId, Promise<unknown>>();

  constructor(private accounts: CliAccounts, private paths = loginPaths(), private refresh?: RefreshLogin) {}

  private checked(engine: NativeEngineId) {
    const value = snapshot(engine,this.paths[engine]);
    if (value.pin !== this.accounts[engine])
      throw new NativeToolError(engine + ' 普通 CLI 账号与授权不符，请恢复原账号或重新登记');
    return value;
  }

  /**
   * `host` is a full-access engine that runs on the real login and renews it
   * itself. The token here is then only an account proof: an expired snapshot
   * neither blocks the start nor invalidates a finished long turn.
   */
  async acquire(engine: NativeEngineId, signal: AbortSignal, host = false) {
    if (!this.accounts[engine]) return;
    signal.throwIfAborted();
    let login = this.checked(engine);
    if (login.expires <= Date.now() + 30000 && this.refresh) {
      // The ordinary CLI remains the only refresh-token writer. Waiting
      // callers independently re-read and verify the result after rotation.
      let pending = this.#refreshing.get(engine);
      if (!pending) {
        pending = Promise.resolve().then(() => this.refresh!(engine)).catch(() => {})
          .finally(() => this.#refreshing.delete(engine));
        this.#refreshing.set(engine,pending);
      }
      await pending;
      signal.throwIfAborted();
      login = this.checked(engine);
    }
    // The account can change while a turn runs. Its token may legitimately rotate.
    const verifyIdentity = () => {
      signal.throwIfAborted();
      this.checked(engine);
    };
    if (host) return {login,verify:verifyIdentity,verifyIdentity};
    if (!(login.expires > Date.now() + 30000))
      throw new NativeToolError(engine + ' 普通 CLI 登录已过期，请在本机续期后重试');
    const verify = () => {
      signal.throwIfAborted();
      if (this.checked(engine).expires <= Date.now() || login.expires <= Date.now())
        throw new NativeToolError(engine + ' 普通 CLI 登录已过期，请在本机续期后重试');
    };
    return {login,verify,verifyIdentity};
  }
}

export type CliLogin = ReturnType<typeof snapshot>;
