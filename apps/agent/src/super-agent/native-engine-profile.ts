import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { CliLogin } from './native-login.ts';
import type { NativeEngineAccess, NativeEngineId } from './native-engine.ts';
import { NativeToolError } from './native-tool.ts';

/** The account environment a full-access engine runs in. Only the production
 * assembly passes the real one. Every other caller gets a simulated host
 * inside the Trine home, so a test can never reach the developer's CLI homes. */
export interface HostEnvironment {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Default working area for work that is not bound to a project directory. */
  workdir?: string;
}

// Keep delegation and Goal lifecycle in Trine. Full access enables native
// command, file and network tools. On the host it also loads the user's own
// AGENTS.md, skills, hooks, apps and plugins. Automatic memories stay off so
// controller prompts never enter the user's global memory.
const codexOptions = (full: boolean, host = false) => [
  '--enable', 'default_mode_request_user_input',
  ...['multi_agent', 'multi_agent_v2', 'goals', ...(host ? [] : ['hooks', 'apps', 'plugins']), 'memories',
    'code_mode', 'code_mode_host', 'sleep_tool', ...(full ? [] : ['shell_tool', 'unified_exec',
      'image_generation', 'view_image', 'computer_use', 'in_app_browser', 'browser_use'])].flatMap(name => ['--disable', name]),
  ...(full ? [] : ['-c', 'web_search="disabled"']), '-c', 'check_for_update_on_startup=false',
  ...(host ? [] : ['-c', 'project_doc_max_bytes=0', '-c', 'project_root_markers=[]']),
];

const unsafe = '主控专用目录配置不匹配，请检查权限、工具和登录配置';

function privateDir(parent: string, name: string) {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700, recursive: true });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new NativeToolError(unsafe);
  return path;
}

function checkConfig(path: string, expected?: unknown) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (expected === undefined) {
    if (stat) throw new NativeToolError(unsafe);
    return;
  }
  const required = JSON.stringify(expected);
  if (!stat) writeFileSync(path, required, { flag: 'wx', mode: 0o600 });
  else if (!stat.isFile() || stat.size > 32_768 ||
    JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))) !== required) throw new NativeToolError(unsafe);
}

// agy creates an empty mcp_config.json on its own. Both forms declare no server.
function checkNoServers(path: string) {
  const required = '{"mcpServers":{}}';
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return writeFileSync(path, required, { flag: 'wx', mode: 0o600 });
  if (!stat.isFile() || stat.size > 32_768) throw new NativeToolError(unsafe);
  if (!stat.size) return;
  let current: string;
  try { current = JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { throw new NativeToolError(unsafe); }
  if (current !== required) throw new NativeToolError(unsafe);
}

const accountEnv = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
const workName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}){0,2}$/;

/**
 * Full access runs as the owner: the real HOME, CLI login and renewal, SSH
 * configuration, global rules, skills and MCP servers. It writes no login
 * file and no engine configuration. Without an injected host everything
 * resolves below `<trine home>/host`.
 */
export function hostNativeProfile(root: string, engine: NativeEngineId, bin: string, options: {
  host?: HostEnvironment;
  /** A bound project directory, already authorized by the caller. */
  cwd?: string;
  /** Stable relative name below the default working area. */
  workDir?: string;
  scope?: string;
  /** A registered CLI account. Credentials from the environment could bypass it. */
  pinned?: boolean;
} = {}) {
  const trineHome = realpathSync(root);
  const tmpDir = privateDir(privateDir(trineHome, 'super-native'), 'tmp');
  const { host } = options;
  const env: Record<string, string> = {};
  let home: string;
  if (host) {
    try { home = realpathSync(host.home); }
    catch { throw new NativeToolError('宿主目录不可用，请检查服务账号的 HOME'); }
    // userInfo() ignores a HOME override, so a test with a temporary HOME still passes.
    if (process.env.NODE_ENV === 'test' && home === realpathSync(userInfo().homedir))
      throw new NativeToolError('测试不得使用真实的用户目录');
    for (const [key, value] of Object.entries(host.env)) {
      // Control variables and secrets of this agent never reach an engine.
      if (typeof value === 'string' && !key.startsWith('TRINE_')) env[key] = value;
    }
  } else {
    // A simulated host inherits no outer home, configuration directory,
    // credential or agent socket. Only what locating a binary needs.
    home = privateDir(trineHome, 'host');
    Object.assign(env, { TERM: 'dumb', SHELL: '/bin/sh', LANG: 'C.UTF-8' });
    if (process.env.PATH) env.PATH = process.env.PATH;
  }
  if (options.pinned) for (const key of accountEnv) delete env[key];
  env.HOME = home;
  // A controller can run `trine-agent status` against its own instance.
  env.TRINE_HOME = trineHome;
  env.PATH = [...new Set([dirname(resolve(bin)), ...(env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter(isAbsolute)])].join(':');
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  env.DISABLE_AUTOUPDATER = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  let cwd: string;
  if (options.cwd !== undefined) {
    // Never fall back to another directory for a bound project.
    try {
      if (!isAbsolute(options.cwd)) throw Error();
      cwd = realpathSync(options.cwd);
      if (!lstatSync(cwd).isDirectory()) throw Error();
    } catch { throw new NativeToolError('项目目录不可用，未启动引擎，请核对项目的工作区绑定'); }
  } else {
    const base = host?.workdir ?? join(home, '.local', 'share', 'trine-super', 'workspace');
    const name = options.workDir !== undefined && workName.test(options.workDir) ? options.workDir
      : join('scopes', createHash('sha256').update(options.scope ?? '').digest('hex').slice(0, 32));
    try {
      if (!isAbsolute(base)) throw Error();
      mkdirSync(join(base, name), { recursive: true, mode: 0o700 });
      cwd = realpathSync(join(base, name));
    } catch { throw new NativeToolError('默认工作目录不可用，请检查主控的 workdir 设置'); }
  }
  return { cwd, env, full: true, host: true, tmpDir, engine };
}

/** A full process must never reuse restricted settings, history or the agy deny hook. */
export function nativeProfile(root: string, engine: NativeEngineId, bin: string, scope?: string, pin?: string,
    access: NativeEngineAccess = 'restricted') {
  const full = access === 'full';
  const base = privateDir(privateDir(realpathSync(root), 'super-native'), 'engines');
  const name = engine + (full ? '-full' : '');
  const home = pin ? privateDir(privateDir(base, name + '-cli'),
    createHash('sha256').update(JSON.stringify([pin,scope])).digest('hex')) : privateDir(base,name);
  const work = privateDir(home, 'work');
  const cwd = privateDir(work, createHash('sha256').update(scope ?? '').digest('hex'));
  const env: Record<string, string> = {
    HOME: home, PATH: [...new Set([dirname(resolve(bin)), '/usr/local/bin', '/usr/bin', '/bin',
      ...(full ? (process.env.PATH ?? '').split(':').filter(isAbsolute) : [])])].join(':'),
    TERM: 'dumb', SHELL: '/bin/sh', LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1',
    TMPDIR: privateDir(home, 'tmp'),
  };
  if (engine === 'codex') {
    const config = privateDir(home, '.codex');
    if (pin) checkConfig(join(config, 'auth.json'));
    checkConfig(join(config, 'config.toml'));
    checkConfig(join(config, 'AGENTS.md'));
    checkConfig(join(config, 'AGENTS.override.md'));
    checkConfig(join(work, '.codex'));
    checkConfig(join(cwd, '.codex'));
    env.CODEX_HOME = config;
  } else if (engine === 'claude') {
    env.CLAUDE_CONFIG_DIR = privateDir(home, '.claude');
    if (pin) checkConfig(join(env.CLAUDE_CONFIG_DIR, '.credentials.json'));
    env.DISABLE_AUTOUPDATER = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    env.CLAUDE_CODE_MAX_RETRIES = '0';
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  } else {
    const gemini = privateDir(home, '.gemini');
    const config = privateDir(gemini, 'config');
    const cli = privateDir(gemini, 'antigravity-cli');
    checkNoServers(join(config, 'mcp_config.json'));
    checkConfig(join(gemini, 'GEMINI.md'));
    checkConfig(join(work, '.agents'));
    checkConfig(join(cwd, '.agents'));
    const deny = ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'unsandboxed', 'mcp'];
    checkConfig(join(cli, 'settings.json'), full ? undefined : { permissions: { deny: deny.map(name => name + '(*)') } });
    const command = `printf '%s\\n' '{"decision":"deny","reason":"Use the Trine controller tools"}'`;
    checkConfig(join(config, 'hooks.json'), full ? undefined : {
      gate: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] },
    });
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  return { cwd, env, full, host: false, tmpDir: env.TMPDIR!, engine };
}

export type NativeProfile = ReturnType<typeof nativeProfile> | ReturnType<typeof hostNativeProfile>;


// agy reads a local token profile. Each scope has its own generated HOME.
// Disable Secret Service lookup and never give the worker a refresh token.
export function installAgyLogin(env: Record<string,string>, login: Extract<CliLogin,{engine:'gemini'}>) {
  env.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
  const file = join(env.HOME!,'.gemini','antigravity-cli','antigravity-oauth-token');
  const bytes = JSON.stringify({auth_method:'consumer',id_token_email:login.email,
    token:{access_token:login.token,token_type:'Bearer',expiry:new Date(login.expires).toISOString()}});
  try {
    writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  } catch {
    throw new NativeToolError('agy 临时登录文件冲突，请检查主控是否仍在运行或有上次中断的文件');
  }
  return () => {
    try { rmSync(file,{force:true}); }
    catch { throw new NativeToolError('未能清理 agy 临时登录文件，请检查主控目录权限'); }
  };
}

// Recent Codex models can declare tools inside the model catalog even when
// their corresponding CLI features are disabled. Derive this private catalog
// from the installed executable offline, preserving model and effort metadata.
export async function nativeCodexCatalog(bin: string, profile: Pick<NativeProfile, 'cwd'|'env'|'full'|'host'|'tmpDir'>,
    signal: AbortSignal) {
  const { cwd, env, full, host, tmpDir } = profile;
  const unavailable = new NativeToolError('无法建立 Codex 专用模型目录，请检查 CLI 版本和专用配置');
  let encoded: string;
  try {
    signal.throwIfAborted();
    const child = Bun.spawn([bin, 'debug', 'models', '--bundled'], {
      cwd, env, signal, stdin: 'ignore', stderr: 'ignore', stdout: 'pipe',
      timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0 || output.length > 16 * 1024 * 1024) throw unavailable;
    const catalog = JSON.parse(output);
    if (!Array.isArray(catalog?.models) || !catalog.models.length) throw unavailable;
    for (const model of catalog.models) {
      if (typeof model?.slug !== 'string' || !model.slug) throw unavailable;
      model.multi_agent_version = 'disabled';
      model.experimental_supported_tools = [];
      if (!full) Object.assign(model, {
        shell_type: 'disabled', apply_patch_tool_type: null, node_repl_disabled: true,
        supports_search_tool: false,
      });
      delete model.tool_mode;
    }
    encoded = JSON.stringify(catalog);
  } catch { throw unavailable; }
  signal.throwIfAborted();
  // A service environment often has no TMPDIR. Use the verified private directory.
  let dir: string;
  try { dir = mkdtempSync(join(tmpDir, 'model-catalog-')); }
  catch { throw unavailable; }
  const path = join(dir, 'models.json');
  const close = () => rmSync(dir, { recursive: true, force: true });
  try {
    writeFileSync(path, encoded, { flag: 'wx', mode: 0o600 });
    return { args: [...codexOptions(full, host), '-c', 'model_catalog_json=' + JSON.stringify(path)], close };
  } catch {
    close();
    throw unavailable;
  }
}
