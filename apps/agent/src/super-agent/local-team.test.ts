import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, readdirSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSignKeyPair, sodiumReady } from '@trine/core/crypto';
import type { SuperCommand } from '@trine/core';
import { CheckArchive } from './check-archive.ts';
import { detachedProgram, evaluateDetached } from './detached-check.ts';
import { registerTeam } from './local-team.ts';
import { superAgentFactory } from './startup.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const linux = test.skipIf(process.platform !== 'linux');
const runtime = test.skipIf(process.env.TRINE_TEST_CGROUP !== '1');
const fakeCLI = `#!/usr/bin/python3 -I
import json,os,sys,urllib.request
if "ANTHROPIC_BASE_URL" in os.environ:
    url=os.environ["ANTHROPIC_BASE_URL"]+"/v1/messages"
elif "GOOGLE_GEMINI_BASE_URL" in os.environ:
    url=os.environ["GOOGLE_GEMINI_BASE_URL"]+"/v1beta/models/fixture:streamGenerateContent"
else:
    url=next(a for a in sys.argv if "base_url" in a).split('base_url="')[1].split('"')[0]+"/responses"
with urllib.request.urlopen(url,b"{}") as response:
    assert response.read()
def send(**v): print(json.dumps(v), flush=True)
if sys.argv[0].endswith("claude"):
    req=json.load(sys.stdin)
    assert req["artifacts"]=={"implementation":"def export(x): return x + 1","samples":"41"}
    send(type="result",subtype="success",is_error=False,num_turns=1,result="def export(x): return x + 1\\nassert export(41)==42")
    sys.exit()
for line in sys.stdin:
    q=json.loads(line)
    if "id" not in q: continue
    method=q["method"]
    if method=="session/prompt":
        send(method="session/update",params={"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"41"}}})
    send(id=q["id"],result={"thread":{"id":"t"},"turn":{"id":"u"},"sessionId":"s","stopReason":"end_turn"})
    if method=="turn/start":
        send(method="item/completed",params={"threadId":"t","turnId":"u","item":{"type":"agentMessage","text":"def export(x): return x + 1"}})
        send(method="turn/completed",params={"threadId":"t","turn":{"id":"u","status":"completed"}})
`;

async function fixture(withSource = false) {
  await sodiumReady();
  const root = mkdtempSync(join(tmpdir(), 'team-'));
  roots.push(root);
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const home = dir('agent'),
    directory = dir('project'),
    admin = dir('admin');
  const path = join(admin, 'registration');
  const file = (name: string, body: string, mode = 0o600) => {
    const target = join(admin, name);
    writeFileSync(target, body, { mode });
    return target;
  };
  function git(...args: string[]) {
    const proc = Bun.spawnSync(['/usr/bin/git', ...args], {
      cwd: directory,
      env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1', PATH: '/usr/bin' },
    });
    expect(proc.exitCode).toBe(0);
  }
  git('init', '-b', 'main', '--template=');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.signingkey', 'fixture');
  git('remote', 'add', 'origin', 'git@example.invalid:fixture/test.git');
  git('commit', '--allow-empty', '-m', 'base');
  const bins = {
    codex: file('codex', fakeCLI, 0o700),
    agy: file('agy', fakeCLI, 0o700),
    claude: file('claude', withSource ? fakeCLI.replace('req=json.load(sys.stdin)',
      'req=json.load(sys.stdin); assert req["source"]=={"path":"export.py","text":"def export(x): return x"}') : fakeCLI, 0o700),
  };
  const provider = file(
    'provider.py',
    `import hashlib,json,sys
from http.server import BaseHTTPRequestHandler, HTTPServer
role=sys.argv[1]
result={"implementation":"def export(x): return x + 1","samples":"41","integration":"def export(x): return x + 1\\nassert export(41)==42"}[role]
events={
    "implementation":[
        dict(type="response.output_text.delta",delta=result),
        dict(type="response.completed",response=dict(model="gpt-5.4",status="completed",output=[
            dict(type="message",role="assistant",content=[dict(type="output_text",text=result)])]))],
    "samples":[dict(candidates=[dict(finishReason="STOP",content=dict(role="model",parts=[dict(text=result)]))])],
    "integration":[
        dict(type="message_start",message=dict(model="claude-sonnet-4-6",content=[])),
        dict(type="content_block_delta",delta=dict(type="text_delta",text=result)),
        dict(type="message_delta",delta=dict(stop_reason="end_turn")),
        dict(type="message_stop")],
}[role]
class Reply(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.end_headers()
        for event in events:
            self.wfile.write(("data: "+json.dumps(event)+"\\n\\n").encode())
        print(hashlib.sha256(result.encode()).hexdigest(),flush=True)
with HTTPServer(("127.0.0.1",0), Reply) as server:
    print(server.server_port,flush=True)
    server.serve_forever()`,
  );
  const read =
    'import json,base64,sys; files=json.load(sys.stdin)["delivery"]["after"]; data=base64.b64decode(files[0]["base64"]); ';
  const config = {
    format: 'offline-team-v1',
    projectId: randomUUID(),
    revision: 1,
    label: 'Demo',
    expiresAt: Date.now() + 240000,
    directory,
    profile: file('profile', 'local'),
    provider,
    review: file('review', read + 'assert files[0]["path"]=="candidate.txt"; print("pass")'),
    tests: file(
      'tests',
      read + 'assert data.strip()==b"def export(x): return x + 1\\nassert export(41)==42"; print("pass")',
    ),
    codex: { binary: bins.codex, version: 'fixture', model: 'gpt-5.4' },
    agy: { binary: bins.agy, version: 'fixture', model: 'default' },
    claude: { binary: bins.claude, version: 'fixture', model: 'claude-sonnet-4-6' },
    isolation: 'private-tool-free-no-descendants',
    transfer: 'goal-to-both-and-results-to-integration',
  };
  const manifest = file('manifest', JSON.stringify(config));
  const inspect = () => registerTeam(home, path, manifest);
  const init = (pin: string) => registerTeam(home, path, manifest, pin);
  const connect = () => superAgentFactory(home, { TRINE_SUPER_TEAM: path })!(() => 1);
  return { config, manifest, path, home, inspect, init, connect, git };
}

linux('offline registration requires explicit approval, refuses drift and never replaces a witness', async () => {
  const f = await fixture();
  const notes = superAgentFactory(f.home, {})(() => 1);
  expect(notes.notesOnly).toBe(true);
  notes.close();
  expect(() => superAgentFactory(f.home, { TRINE_SUPER_TEAM: f.path, TRINE_SUPER_PILOT: f.path })!(() => 1)).toThrow();
  expect(f.connect).toThrow();
  const pin = f.inspect();
  expect(existsSync(f.path)).toBe(false);
  writeFileSync(f.config.profile, 'changed');
  expect(() => f.init(pin)).toThrow();
  writeFileSync(f.config.profile, 'local');
  f.init(pin);
  expect(() => f.init(pin)).toThrow();
  const api = f.connect();
  expect(api.capability()).toMatchObject({ enabled: false, development: 'local' });
  api.close();
  chmodSync(f.path, 0o644);
  expect(f.connect).toThrow();
  chmodSync(f.path, 0o600);
  const script = readFileSync(f.config.tests);
  writeFileSync(f.config.tests, 'print("pass")');
  expect(f.connect).toThrow();
  writeFileSync(f.config.tests, script);
  f.git('commit', '--allow-empty', '-m', 'new');
  expect(f.connect).toThrow();
  rmSync(f.path);
  expect(f.connect).toThrow();
  expect(f.inspect).toThrow();
});

linux('reject unregistered fields, expired approval and storage inside the project', async () => {
  const f = await fixture();
  for (const patch of [
    { url: 'https://example.invalid' },
    { expiresAt: 1 },
    { directory: f.home },
    { isolation: 'unverified' },
  ]) {
    writeFileSync(f.manifest, JSON.stringify({ ...f.config, ...patch }));
    expect(f.inspect).toThrow();
  }
});

const original = 'def export(x): return x';
const sourceFile = { path: 'export.py', sha256: createHash('sha256').update(original).digest('hex') };

linux('source registration rejects path selection, changed bytes and links', async () => {
  const f = await fixture();
  const file = join(f.config.directory, sourceFile.path);
  writeFileSync(file, original, { mode: 0o600 });
  for (const path of ['../export.py', '.git', 'other.py', 'sub/export.py', 'candidate.txt']) {
    writeFileSync(f.manifest, JSON.stringify({ ...f.config, sourceFile: { ...sourceFile, path } }));
    expect(f.inspect).toThrow();
  }
  writeFileSync(f.manifest, JSON.stringify({ ...f.config, sourceFile }));
  const pin = f.inspect();
  writeFileSync(file, 'changed');
  expect(() => f.init(pin)).toThrow();
  writeFileSync(file, original);
  const other = join(f.config.directory, 'other.py');
  linkSync(file, other);
  expect(f.inspect).toThrow();
  rmSync(file);
  symlinkSync(other, file);
  expect(f.inspect).toThrow();
  rmSync(file);
  writeFileSync(file, original, { mode: 0o600 });
  f.init(f.inspect());
  writeFileSync(file, 'changed');
  expect(f.connect).toThrow();
});

linux('checker restart preserves its key and refuses both live and stale sockets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'checker-'));
  roots.push(root);
  const key = join(root, 'key'), socket = join(root, 'socket'), program = join(root, 'program');
  writeFileSync(program, 'print("pass")', { mode: 0o600 });
  const cli = [process.execPath, join(import.meta.dir, 'team-checker.ts')];
  const init = [...cli, 'init', 'review', key];
  const serve = [...cli, 'serve', 'review', key, socket, 'a'.repeat(64), program];
  const run = (args: string[]) => Bun.spawnSync(args, { timeout: 3000 }).exitCode;
  expect(run(init)).toBe(0);
  const original = lstatSync(key);
  expect(original.mode & 0o777).toBe(0o600);
  expect(run(init)).toBe(1);
  const cycle = async (signal: 'SIGKILL' | 'SIGTERM') => {
    const proc = Bun.spawn(serve, { stdout: 'pipe', timeout: 5000 });
    try {
      const data = await proc.stdout.getReader().read();
      expect(new TextDecoder().decode(data.value).trim()).toBe('ready');
      const endpoint = lstatSync(socket);
      expect(endpoint.isSocket()).toBe(true);
      expect(endpoint.mode & 0o777).toBe(0o660);
      expect(run(serve)).toBe(1);
      expect(lstatSync(socket).ino).toBe(endpoint.ino);
    } finally {
      proc.kill(signal);
      await proc.exited;
    }
  };
  await cycle('SIGKILL');
  const stale = lstatSync(socket);
  expect(stale.isSocket()).toBe(true);
  expect(run(serve)).toBe(1);
  expect(lstatSync(socket).ino).toBe(stale.ino);
  rmSync(socket);
  await cycle('SIGTERM');
  expect(existsSync(socket)).toBe(false);
  expect(lstatSync(key).ino).toBe(original.ino);
}, 20000);

// Hold the real signed response in the tests checker process. The review
// checker can finish independently, leaving exactly one durable verdict.
const interruptions = ['independent crash', 'independent pause', 'independent cancel', 'independent restart'];
const holdResponse = `
import { ServerResponse } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (...args) {
  if (this.statusCode === 200 && JSON.parse(args[0]).passed) {
    writeFileSync(import.meta.dir + '/signed', '');
    const deadline = Date.now() + 15000;
    while (!existsSync(import.meta.dir + '/release')) {
      if (Date.now() >= deadline) throw Error('Response was never released');
      Bun.sleepSync(10);
    }
  }
  const result = end.apply(this, args);
  writeFileSync(import.meta.dir + '/responded', '');
  return result;
};
`;

async function independent(f: Awaited<ReturnType<typeof fixture>>, scenario: string) {
  const admin = join(f.path, '..');
  const cli = join(import.meta.dir, 'team-checker.ts');
  const init = (role: string) => {
    const key = join(admin, role + '.key');
    const proc = Bun.spawnSync([process.execPath, cli, 'init', role, key]);
    expect(proc.exitCode).toBe(0);
    return { uid: process.getuid!(), publicKey: proc.stdout.toString().trim(), socket: join(admin, role + '.sock') };
  };
  const review = init('review'), tests = init('tests');
  const write = (checkers: unknown) => writeFileSync(f.manifest, JSON.stringify({ ...f.config, checkers }));
  write({ review, tests: { ...tests, publicKey: review.publicKey } });
  expect(f.inspect).toThrow();
  write({ review, tests: { ...tests, socket: review.socket } });
  expect(f.inspect).toThrow();
  write({ review, tests });
  const inspected = f.inspect();
  write({ review, tests: { ...tests, socket: tests.socket + '.moved' } });
  expect(() => f.init(inspected)).toThrow();
  write({ review, tests });
  f.init(inspected);
  expect(readFileSync(f.path).includes('secretKey')).toBe(false);
  const pin = readFileSync(join(f.home, 'offline-team', 'base', 'project'), 'utf8');
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  const release = () => writeFileSync(join(admin, 'release'), '');
  async function stop() {
    if (interruptions.includes(scenario)) release();
    for (const proc of processes.splice(0)) {
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
    }
  }
  try {
    for (const role of ['review', 'tests'] as const) {
      if (role === 'tests' && scenario === 'independent unavailable') continue;
      const key = join(admin, role + '.key');
      if (role === 'tests' && scenario === 'independent wrong key') {
        rmSync(key);
        init(role);
      }
      const hold = role === 'tests' && interruptions.includes(scenario);
      const preload = join(admin, 'hold.ts');
      if (hold) writeFileSync(preload, holdResponse);
      const proc = Bun.spawn([process.execPath, ...(hold ? ['--preload', preload] : []), cli, 'serve', role, key, join(admin, role + '.sock'),
        pin, f.config[role]], { stdout: 'pipe', stderr: 'inherit', timeout: 125000 });
      processes.push(proc);
      const data = await proc.stdout.getReader().read();
      expect(new TextDecoder().decode(data.value).trim()).toBe('ready');
    }
    return {
      stop,
      signed: join(admin, 'signed'),
      async crashTests() {
        const tests = processes[1];
        if (!tests) throw Error('Missing tests checker');
        tests.kill('SIGKILL');
        await tests.exited;
        expect(tests.signalCode).toBe('SIGKILL');
      },
      async respond() {
        release();
        const deadline = Date.now() + 5000;
        while (!existsSync(join(admin, 'responded'))) {
          if (Date.now() >= deadline) throw Error('Checker did not attempt a late reply');
          await Bun.sleep(20);
        }
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// Keep the expected answer and its digest intact in each rejected stream.
const rejectedStreams = {
  'codex tool': 'if role=="implementation": events.insert(-1,dict(type="response.output_item.added",item=dict(type="function_call")))',
  'agy tool': 'if role=="samples": events[0]["candidates"][0]["content"]["parts"].append(dict(functionCall=dict(name="fixture")))',
  'claude tool': 'if role=="integration": events.insert(-2,dict(type="content_block_start",content_block=dict(type="tool_use")))',
  'wrong model': 'if role=="implementation": events[-1]["response"]["model"]="other"',
  'truncated stream': 'if role=="integration": events.pop()',
  'oversized response': 'if role=="samples": events[0]["padding"]="x"*1048576',
};
for (const scenario of [
  'delivery', 'source delivery', 'source drift', 'source pair', 'source incomplete', 'provider mismatch', 'engine changed', 'detached witness', 'repeat generation',
  'independent delivery', 'independent wrong key', 'independent unavailable',
  ...interruptions, ...Object.keys(rejectedStreams),
])
  runtime(
    'offline team ' + scenario + ' via the CLI factory',
    async () => {
      const source = scenario.startsWith('source ');
      const f = await fixture(source);
      const target = join(f.config.directory, sourceFile.path);
      if (source) {
        writeFileSync(target, original, { mode: 0o600 });
        f.git('add', sourceFile.path);
        f.git('commit', '-m', 'source');
        writeFileSync(f.manifest, JSON.stringify({ ...f.config, sourceFile }));
        const read = 'import json,base64,sys,ast; d=json.load(sys.stdin)["delivery"]; ' +
          'get=lambda k:base64.b64decode(next(f["base64"] for f in d[k] if f["path"]=="export.py")); ' +
          'assert get("before")==b"def export(x): return x"; tree=ast.parse(get("after")); ';
        writeFileSync(f.config.review, read + 'assert tree.body[0].name=="export"; print("pass")');
        writeFileSync(f.config.tests, read + 'assert ast.unparse(tree.body[0].body[0])=="return x + 1"; print("pass")');
      }
      const multi = scenario === 'source pair' || scenario === 'source incomplete';
      const second = join(f.config.directory, 'usage.py');
      if (multi) {
        const text = 'assert export(41)==41';
        writeFileSync(second, text, { mode: 0o600 });
        f.git('add', 'usage.py');
        f.git('commit', '-m', 'second source');
        const other = { path: 'usage.py', sha256: createHash('sha256').update(text).digest('hex') };
        for (const extra of [{ sourceFiles: [sourceFile, sourceFile] }, { sourceFiles: [sourceFile, other], sourceFile }]) {
          writeFileSync(f.manifest, JSON.stringify({ ...f.config, ...extra }));
          expect(f.inspect).toThrow();
        }
        writeFileSync(f.manifest, JSON.stringify({ ...f.config, sourceFiles: [sourceFile, other] }));
        const result = JSON.stringify(scenario === 'source pair'
          ? ['def export(x): return x + 1', 'assert export(41)==42'] : ['missing second file']);
        const literal = JSON.stringify(result);
        const expected = JSON.stringify({ files: [{ path: 'export.py', text: original }, { path: 'usage.py', text }] });
        writeFileSync(f.config.claude.binary, fakeCLI.replace('req=json.load(sys.stdin)',
          'req=json.load(sys.stdin); assert req["source"]==' + expected)
          .replace(/result="def export.*"/, 'result=' + literal));
        writeFileSync(f.config.provider, readFileSync(f.config.provider, 'utf8')
          .replace(/"integration":"def export.*"/, '"integration":' + literal));
        const verify = 'import json,base64,sys; d=json.load(sys.stdin)["delivery"]; ' +
          'get=lambda k:{f["path"]:base64.b64decode(f["base64"]) for f in d[k]}; ';
        writeFileSync(f.config.tests, verify + 'assert get("before")["usage.py"]==b"assert export(41)==41"; ' +
          'assert get("after")["usage.py"]==b"assert export(41)==42"; print("pass")');
      }
      if (Object.hasOwn(rejectedStreams, scenario)) {
        const change = rejectedStreams[scenario as keyof typeof rejectedStreams];
        const provider = readFileSync(f.config.provider, 'utf8');
        writeFileSync(f.config.provider, provider.replace('class Reply', change + '\nclass Reply'));
      }
      if (scenario === 'repeat generation') {
        const cli = fakeCLI.replace('def send', 'with urllib.request.urlopen(url,b"{}") as response: response.read()\ndef send');
        writeFileSync(f.config.codex.binary, cli);
      }
      if (scenario === 'provider mismatch') {
        writeFileSync(
          f.config.provider,
          readFileSync(f.config.provider, 'utf8').replace('result.encode()', 'b"wrong"'),
        );
      }
      const checkers = scenario.startsWith('independent') ? await independent(f, scenario) : undefined;
      const stop = checkers?.stop;
      if (!stop) f.init(f.inspect());
      let api = f.connect();
      const sender = { deviceId: 'phone', signPubKey: 'sign', boxPubKey: 'box', pairedAt: 1 };
      const head = { dir: 'c2a', seq: 1, ts: Date.now(), reqId: randomUUID() } as const;
      function open() {
        const reply = api.handle({ ...head, type: 'super.open.request', version: 1, development: 'local' }, sender);
        if (reply?.type !== 'super.open.response') throw Error('Failed to open');
        return reply;
      }
      let session = open();
      function send(action: SuperCommand['action']) {
        const res = api.handle(
          {
            ...head,
            type: 'super.command.request',
            token: session.token,
            command: { commandId: randomUUID(), expiresAt: Date.now() + 60000, action },
          },
          sender,
        );
        if (res?.type !== 'super.command.response' || !res.result.ok) throw Error('Rejected ' + action.type);
        return res.result.id;
      }
      try {
        send({ type: 'configure', enabled: true, expectedRevision: 0 });
        session = open();
        expect(session.projects?.[0]?.label).toBe('Demo');
        const conversationId = send({ type: 'conversation.create', title: 'Build' });
        if (scenario === 'detached witness') {
          rmSync(f.path);
          expect(() => send({ type: 'conversation.create', title: 'Unavailable' })).toThrow();
          return;
        }
        if (scenario === 'engine changed') writeFileSync(f.config.codex.binary, 'changed');
        const createTask = () => send({
          type: 'task.create',
          conversationId,
          goal: 'Extend, do not merge',
          expectedRevision: 1,
          projectId: f.config.projectId,
          environmentRevision: 1,
          requireController: true,
        });
        let id = createTask();
        function task(fileReport?: number) {
          const r = api.handle(
            {
              ...head,
              type: 'super.read.request',
              token: session.token,
              epoch: session.epoch,
              query: { type: 'task', id, limit: 10, fileReport },
            },
            sender,
          );
          if (r?.type !== 'super.read.response' || r.view.type !== 'task') throw Error('Missing task');
          return r.view;
        }
        const until = async (status: string) => {
          const end = Date.now() + 100000;
          for (;;) {
            const view = task();
            if (view.status === status) return view;
            if (view.status === 'waiting' || Date.now() > end) throw Error(JSON.stringify([view.reason, view.steps]));
            await Bun.sleep(100);
          }
        };
        if (scenario === 'source drift') {
          const ready = await until('verifying');
          writeFileSync(target, 'changed');
          const request = () => send({ type: 'task.request', taskId: id, expectedRevision: 1, taskRevision: ready.taskRevision });
          expect(request).toThrow('Rejected task.request');
          expect(task().approval).toBeUndefined();
          expect(task().status).not.toBe('delivered');
          return;
        }
        if (scenario === 'source incomplete' || (!stop && scenario !== 'delivery' && !source)) {
          const failed = await until('waiting');
          expect(failed.evidence.candidate).toBe(false);
          expect(failed.reason).toBe(scenario === 'engine changed' ? 'environment_changed' : 'execution_failed');
          return;
        }
        async function approve() {
          const ready = await until('verifying');
          const target = { taskId: id, expectedRevision: 1, taskRevision: ready.taskRevision };
          send({ ...target, type: 'task.request' });
          if (scenario === 'independent pause') {
            const pending = task();
            const denied = { type: 'task.decide', ...target, ticket: pending.approval!.ticket } as const;
            send({ ...denied, allow: false, taskRevision: pending.taskRevision });
            expect(task().approval).toBeUndefined();
            expect(task().reason).toBe('denied');
            send({ ...target, type: 'task.request', taskRevision: task().taskRevision });
            expect(() => send({ ...denied, allow: true, taskRevision: task().taskRevision })).toThrow();
          }
          const pending = task();
          const ticket = pending.approval!.ticket;
          send({
            ...target,
            type: 'task.decide',
            allow: true,
            taskRevision: pending.taskRevision,
            ticket,
          });
          return ticket;
        }
        const ticket = await approve();
        if (checkers && interruptions.includes(scenario)) {
          using archive = new Database(join(f.home, 'offline-team', 'checks.sqlite'), { readonly: true });
          const rows = () => archive.query('SELECT attempt, role, passed FROM verdicts').all();
          const deadline = Date.now() + 12000;
          while (!existsSync(checkers.signed) || !rows().length) {
            if (Date.now() >= deadline) throw Error('Missing signed response or review');
            await Bun.sleep(20);
          }
          const partial = rows();
          expect(partial).toEqual([{ attempt: expect.any(String), role: 'review', passed: 1 }]);
          const checking = task();
          expect(checking.status).toBe('checking');
          expect(checking.approval).toBeUndefined();
          const target = () => ({ taskId: id, expectedRevision: 1, taskRevision: task().taskRevision });
          const crash = scenario === 'independent crash';
          const restart = scenario === 'independent restart';
          const cancel = scenario === 'independent cancel';
          if (crash) {
            await checkers.crashTests();
            await until('waiting');
          } else if (restart) {
            api.close();
            api = f.connect();
            session = open();
          } else {
            send({ type: cancel ? 'task.cancel' : 'task.pause', ...target() });
          }
          const interrupted = task();
          expect(interrupted.status).toBe(cancel ? 'cancelled' : 'waiting');
          expect(interrupted.reason).toBe(crash ? 'verification_failed' : restart ? 'interrupted' : cancel ? null : 'paused');
          expect(interrupted.evidence.independent).toBe(false);
          const view = task(interrupted.taskRevision);
          if (crash) {
            expect(view.fileReport).toMatchObject({
              review: { verdict: 'passed' }, tests: { verdict: 'unverified' },
            });
          } else expect(view.fileReport).toBeNull();
          if (!crash) await checkers.respond();
          await checkers.stop();
          expect(rows()).toEqual(partial);
          expect(task(interrupted.taskRevision)).toEqual(view);
          api.close();
          api = f.connect();
          session = open();
          expect(task(interrupted.taskRevision)).toEqual(view);
          expect(() => send({ type: 'task.decide', ...target(), ticket, allow: true })).toThrow();
          expect(rows()).toEqual(partial);
          return;
        }
        if (stop && scenario !== 'independent delivery') {
          expect((await until('waiting')).reason).toBe('verification_failed');
          return;
        }
        const done = await until('delivered');
        if (source) {
          const root = join(f.home, 'offline-team');
          const dirs = readdirSync(root).filter(name => /^[a-f0-9-]{36}$/.test(name));
          expect(dirs).toHaveLength(1);
          if (multi) {
            expect(readFileSync(join(root, dirs[0]!, 'usage.py'), 'utf8')).toBe('assert export(41)==42');
            expect(readFileSync(second, 'utf8')).toBe('assert export(41)==41');
          }
          expect(readFileSync(target, 'utf8')).toBe(original);
          expect(readFileSync(join(root, dirs[0]!, sourceFile.path), 'utf8')).toContain('return x + 1');
          f.git('diff', '--exit-code', 'HEAD');
        }
        const firstId = id;
        if (stop) {
          id = createTask();
          await approve();
          await until('delivered');
        }
        await stop?.();
        expect(done.steps?.map((s) => s.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
        api.close();
        if (stop) {
          // Identical inputs and outputs, distinct tasks and approvals.
          using archive = new Database(join(f.home, 'offline-team', 'checks.sqlite'));
          expect(archive.run(`UPDATE verdicts SET signature=(
            SELECT signature FROM verdicts WHERE role='review' ORDER BY rowid LIMIT 1)
            WHERE rowid=(SELECT max(rowid) FROM verdicts WHERE role='review')`).changes).toBe(1);
        }
        api = f.connect();
        session = open();
        if (stop) {
          expect(task()).toMatchObject({ status: 'waiting', reason: 'verification_failed' });
          id = firstId;
        }
        expect(task(done.taskRevision).fileReport).toMatchObject({
          review: { verdict: 'passed' },
          tests: { verdict: 'passed' },
        });
        expect(existsSync(join(f.config.directory, 'candidate.txt'))).toBe(false);
        send({ type: 'configure', enabled: false, expectedRevision: 1 });
        expect(open().enabled).toBe(false);
      } finally {
        await stop?.();
        api.close();
      }
    },
    135000,
  );

runtime('detached checker binds the snapshot even with a reused context and refuses caller verdicts', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  const review = generateSignKeyPair(), tests = generateSignKeyPair();
  const program = 'print("pass")';
  const archive = new CheckArchive(db, {
    review: detachedProgram(program, review.publicKey),
    tests: detachedProgram('print("fail")', tests.publicKey),
  }, true);
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const pin = hash('team');
  const context = { attempt: randomUUID(), candidate: hash('candidate'), binding: hash('approval') };
  const reviewVersion = archive.methods.review.version, testsVersion = archive.methods.tests.version;
  const input = { context, pin, role: 'review', reviewVersion, testsVersion, text: 'original' };
  const run = (data: unknown) => evaluateDetached('review', pin, program, review, data, new AbortController().signal);
  for (const patch of [{ role: 'tests' }, { pin: hash('other') }, { reviewVersion: testsVersion },
    { passed: true }, { program: 'print("pass")' }]) {
    await expect(run({ ...input, ...patch })).rejects.toThrow();
  }
  const verdict = await run(input);
  const file = (path: string, text: string) => ({
    path, mode: 0o600, sha256: hash(text), base64: Buffer.from(text).toString('base64'),
  });
  const marker = file('project', pin);
  const snapshot = (text: string) => ({
    baseCommit: pin, candidateCommit: hash(context.attempt), reviewVersion, testsVersion,
    before: [marker], after: [file('candidate.txt', text), marker],
  });
  expect(() => archive.record(context, 'review', snapshot('replacement'), verdict)).toThrow();
  expect(() => archive.record(context, 'tests', snapshot(input.text), verdict)).toThrow();
  expect(archive.record(context, 'review', snapshot(input.text), verdict)).toBe(true);
  expect(() => archive.record(context, 'review', snapshot(input.text), verdict)).toThrow();
}, 15000);
