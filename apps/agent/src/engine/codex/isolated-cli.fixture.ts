/** 仅供手工启用的集成测试。真实 CLI、临时 git 项目、无账号环境、本机 Responses 流。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { spawnCodexAppServer, type SpawnAppServer } from './app-server.ts';

type Reply = string | { question: string } | { goal: 'complete' | 'blocked' } | { command: string; escalate?: boolean };
export type SyntheticRequest = { index: number; body: unknown; cwd: string };

function stream(index: number, reply: Reply): Response {
  const id = `response_${index}`;
  const events: unknown[] = [{ type: 'response.created', response: { id, status: 'in_progress' } }];
  if (typeof reply === 'string') {
    const message = { type: 'message', id: `msg_${index}`, role: 'assistant' };
    events.push(
      { type: 'response.output_item.added', item: { ...message, content: [] } },
      { type: 'response.output_text.delta', item_id: message.id, delta: reply },
      { type: 'response.output_item.done', item: { ...message, content: [{ type: 'output_text', text: reply }] } },
    );
  } else {
    const call = {
      type: 'function_call', id: `function_${index}`, call_id: `call_${index}`,
      ...('question' in reply ? { namespace: 'message_user', name: 'request_user_input' }
        : 'goal' in reply ? { namespace: 'goals', name: 'update_goal' } : { name: 'exec_command' }),
    };
    const args = 'question' in reply ? {
      questions: [{ header: 'Choice', id: 'selection', question: reply.question, options: [
        { label: 'A', description: 'First' }, { label: 'B', description: 'Second' },
      ] }],
    } : 'goal' in reply ? { status: reply.goal } : {
      cmd: reply.command,
      ...(reply.escalate && { sandbox_permissions: 'require_escalated', justification: 'Allow this synthetic check?' }),
    };
    events.push(
      { type: 'response.output_item.added', item: { ...call, arguments: '' } },
      { type: 'response.output_item.done', item: { ...call, arguments: JSON.stringify(args) } },
    );
  }
  const usage = { input_tokens: 40, output_tokens: 10, total_tokens: 50 };
  events.push({ type: 'response.completed', response: { id, status: 'completed', usage } });
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

/** 脚本只允许启动隔离的 stdio 进程和查询版本，禁止更新、本机 daemon 等有副作用的操作。 */
function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function createIsolatedCodex(
  bin: string, respond: (request: SyntheticRequest) => Reply | Promise<Reply>,
  serverArgs: readonly string[] = [],
) {
  if (!isAbsolute(bin)) throw new Error('Set an absolute path to a Codex binary');
  const root = mkdtempSync(join(tmpdir(), 'trine-isolated-'));
  const cwd = join(root, 'project');
  const wrapper = join(root, 'codex');
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: join(root, 'home'), CODEX_HOME: join(root, 'cli'), TMPDIR: join(root, 'tmp'),
    SHELL: '/bin/sh', TERM: 'xterm', GIT_CONFIG_NOSYSTEM: '1',
  };
  const shutdown = Promise.withResolvers<undefined>();
  let closed = false;
  let index = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/responses') return new Response('', { status: 404 });
      const n = ++index;
      if (n > 200) return new Response('synthetic request limit', { status: 400 });
      const body: unknown = await request.json();
      const reply = await Promise.race([
        respond({ index: n, body, cwd }),
        shutdown.promise,
      ]);
      return reply === undefined ? new Response('', { status: 503 }) : stream(n, reply);
    },
  });
  const running = new Set<() => void>();
  const exits = new Set<Promise<void>>();
  const close = async () => {
    closed = true;
    shutdown.resolve(undefined);
    for (const stop of running) stop();
    await server.stop(true);
    await Promise.all(exits);
    rmSync(root, { recursive: true, force: true });
  };
  try {
    for (const dir of [cwd, env.HOME, env.CODEX_HOME, env.TMPDIR]) mkdirSync(dir, { mode: 0o700 });
    const git = Bun.spawnSync(['git', 'init', '--quiet'], { cwd, env });
    if (git.exitCode !== 0) throw new Error('Cannot initialize temporary Git repository');
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), `model_provider = "synthetic"
model = "gpt-6.3-astra"
shell_environment_policy.inherit = "none"
check_for_update_on_startup = false
[model_providers.synthetic]
name = "loopback"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`, { mode: 0o600 });
    const vars = Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(' ');
    writeFileSync(wrapper, `#!/bin/sh
[ "$#" = 1 ] || exit 64
case "$1" in app-server|--version) ;; *) exit 64 ;; esac
cd ${quote(cwd)} || exit 1
exec /usr/bin/env -i ${vars} ${quote(bin)} "$1" ${serverArgs.map(quote).join(' ')}
`, { mode: 0o700 });
    const start = spawnCodexAppServer(wrapper);
    const spawn: SpawnAppServer = (handlers) => {
      if (closed) throw new Error('Isolated fixture already closed');
      const { promise, resolve } = Promise.withResolvers<void>();
      const transport = start({
        onLine: handlers.onLine,
        onExit() {
          running.delete(transport.kill);
          exits.delete(promise);
          resolve();
          handlers.onExit();
        },
      });
      exits.add(promise);
      running.add(transport.kill);
      return transport;
    };
    return { cwd, wrapper, spawn, close };
  } catch (err) {
    await close();
    throw err;
  }
}
