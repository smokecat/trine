import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CliLogin } from './native-login.ts';
import type { NativeEngineId } from './native-engine.ts';
import { NativeToolError } from './native-tool.ts';

// These are app-server startup options, so user-level plugins, tools and goals
// cannot take action on behalf of the dispatcher. They do not sandbox a CLI.
const codexOptions = [
  '--enable', 'default_mode_request_user_input',
  ...['shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'goals', 'hooks',
    'apps', 'plugins', 'memories', 'image_generation', 'view_image', 'computer_use',
    'in_app_browser', 'browser_use', 'code_mode', 'code_mode_host', 'sleep_tool'].flatMap(name => ['--disable', name]),
  '-c', 'web_search="disabled"', '-c', 'check_for_update_on_startup=false',
  '-c', 'project_doc_max_bytes=0', '-c', 'project_root_markers=[]',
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

/** Never mix dedicated profiles, ordinary CLI state or different account bindings. */
export function nativeProfile(root: string, engine: NativeEngineId, bin: string, scope?: string, pin?: string) {
  const base = privateDir(privateDir(realpathSync(root), 'super-native'), 'engines');
  const home = pin ? privateDir(privateDir(base, engine + '-cli'),
    createHash('sha256').update(JSON.stringify([pin,scope])).digest('hex')) : privateDir(base,engine);
  const work = privateDir(home, 'work');
  const cwd = privateDir(work, createHash('sha256').update(scope ?? '').digest('hex'));
  const env: Record<string, string> = {
    HOME: home, PATH: dirname(resolve(bin)) + ':/usr/local/bin:/usr/bin:/bin',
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
    checkConfig(join(config, 'mcp_config.json'));
    checkConfig(join(gemini, 'GEMINI.md'));
    checkConfig(join(work, '.agents'));
    checkConfig(join(cwd, '.agents'));
    const deny = ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'unsandboxed', 'mcp'];
    checkConfig(join(cli, 'settings.json'), { permissions: { deny: deny.map(name => name + '(*)') } });
    const command = `printf '%s\\n' '{"decision":"deny","reason":"Use the Trine controller tools"}'`;
    checkConfig(join(config, 'hooks.json'), {
      gate: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] },
    });
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  return { cwd, env };
}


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
export async function restrictedCodex(bin: string, profile: ReturnType<typeof nativeProfile>, signal: AbortSignal) {
  const { cwd, env } = profile;
  const unavailable = new NativeToolError('无法建立 Codex 受限模型目录，请检查 CLI 版本和专用配置');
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
      Object.assign(model, {
        multi_agent_version: 'disabled', experimental_supported_tools: [],
        shell_type: 'disabled', apply_patch_tool_type: null, node_repl_disabled: true,
        supports_search_tool: false,
      });
      delete model.tool_mode;
    }
    encoded = JSON.stringify(catalog);
  } catch { throw unavailable; }
  signal.throwIfAborted();
  const dir = mkdtempSync(join(env.TMPDIR!, 'model-catalog-'));
  const path = join(dir, 'models.json');
  const close = () => rmSync(dir, { recursive: true, force: true });
  try {
    writeFileSync(path, encoded, { flag: 'wx', mode: 0o600 });
    return { args: [...codexOptions, '-c', 'model_catalog_json=' + JSON.stringify(path)], close };
  } catch {
    close();
    throw unavailable;
  }
}
