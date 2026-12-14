import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSignKeyPair, signDetached, sodiumReady } from '@trine/core/crypto';
import type { SuperCommand } from '@trine/core/protocol';
import { charge, developmentApi, type Route } from './engine-team.ts';
import { suiteChecks, suiteVersion } from './suite.ts';
import { CheckArchive } from './check-archive.ts';
import { openWitness, provisionWitness } from './witness-store.ts';
import type { Step } from './development.ts';
import { Effects, approvalMessage, settlementMessage, type Authorization } from './effects.ts';
import { stagingFile } from './staging-read.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
test('pinned price versions, aggregate rounding and safe token ceilings', () => {
  const rate = { version: 'r1', maxInputTokens: 4000, maxOutputTokens: 2000,
    inputMicrosPerMillion: 250000, outputMicrosPerMillion: 1500000 };
  const usage = { version: 'r1', inputTokens: 5, outputTokens: 1 };
  expect(charge(rate, usage)).toBe(3);
  for (const bad of [{ inputTokens: 4001 }, { outputTokens: -1 }, { version: 'r2' }, { inputTokens: NaN }])
    expect(() => charge(rate, { ...usage, ...bad })).toThrow();
});

const integration = test.skipIf(process.env.TRINE_TEST_CGROUP !== '1');
for (const mode of ['local', 'metered'] as const)
integration('paired team hands off output, approves one read and independently verifies an export: ' + mode, async () => {
  await sodiumReady();
  using archiveDB = new Database(':memory:');
  using slots = new Database(':memory:');
  using actions = new Database(':memory:');
  const home = mkdtempSync(join(tmpdir(), 'team-'));
  const base = join(home, 'base');
  mkdirSync(base);
  writeFileSync(join(base, 'legacy'), 'old');
  const projectId = randomUUID(), expiresAt = Date.now() + 180000;
  const route = (role: Step, code: string): Route => ({
    observe: () => ({ projectId, role, revision: 1, expiresAt, account: role, engine: role, version: '1',
      configuration: 'isolated', policy: 'no-tools', identity: true, privateHistory: true, privateProcess: true,
      toolsDisabled: true, descendantsDisabled: true, allowedRoot: home, directory: base }),
    execution: { local: { mounts: [], command: ['/usr/bin/python3','-I','-c',
      'import json,sys; request=json.load(sys.stdin); ' + code] } },
  });
  const routes = {
    implementation: route('implementation', 'print("def export(x): return x + 1")'),
    samples: route('samples', 'print("41")'),
    integration: route('integration', 'a=request["artifacts"]; print(a["implementation"].strip()+"\\nassert export("+a["samples"].strip()+")==42")'),
  };
  const review = generateSignKeyPair(), tests = generateSignKeyPair(), reader = generateSignKeyPair();
  const read = 'import base64,json,sys; doc=json.load(sys.stdin); code=base64.b64decode(doc["delivery"]["after"][0]["base64"]); ';
  const suites = {
    review: { program: read + 'import ast; assert ast.parse(code).body; print("pass")',
      sign: async (s: string) => signDetached(s, review.secretKey) },
    tests: { program: read + 'exec(code); assert export(0)==1; print("pass")',
      sign: async (s: string) => signDetached(s, tests.secretKey) },
  };
  const source = JSON.stringify([['compatible','unchanged','legacy']]);
  const program = (role: 'review' | 'tests', signer: string) => ({ version: suiteVersion(suites[role].program),
    signer, required: ['compatible'], implementation: hash(source), load: () => source });
  const archive = new CheckArchive(archiveDB, { review: program('review', review.publicKey),
    tests: program('tests', tests.publicKey) }, true);
  const checks = suiteChecks(archive, attempt => ({
    base, candidate: join(home, attempt), baseCommit: hash('base'), candidateCommit: hash(attempt),
    reviewVersion: archive.methods.review.version, testsVersion: archive.methods.tests.version,
  }), suites);
  let path = '', reads = 0;
  const witness = () => openWitness(slots, provisionWitness(slots));
  using effects = new Database(':memory:');
  const owner = generateSignKeyPair(), meter = generateSignKeyPair();
  const ledger = Effects.open(effects, witness(), owner.publicKey, meter.publicKey, true);
  let signed: Authorization | undefined;
  const sample = '41';
  const usage = { version: 'r1', inputTokens: 10, outputTokens: 1 };
  if (mode === 'metered') routes.samples.execution = { metered: {
    rate: { version: 'r1', inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 2000000,
      maxInputTokens: 1000, maxOutputTokens: 10 },
    ledger, authorize: async intent => signDetached(approvalMessage(intent), owner.secretKey),
    async invoke(body, approval) {
      if (JSON.parse(body).role !== 'samples') throw Error('Unexpected input');
      signed = approval;
      return sample;
    },
    async receipt(attempt) {
      if (attempt !== signed?.intent.attempt) throw Error('Attempt mismatch');
      const output = hash(JSON.stringify(sample));
      return { usage, output, micros: 12,
        signature: signDetached(settlementMessage(signed.intent, output, 12, usage), meter.secretKey) };
    },
  } };
  const manifest = join(home, 'manifest');
  writeFileSync(manifest, 'schema 1');
  const access = stagingFile(manifest,
    { account: 'reader', target: 'preview', change: 'Check schema', impact: 'Read manifest digest' },
    { db: actions, storage: { mode: 'create', witness: witness(), receiptKey: reader.publicKey } },
    async message => { reads++; return signDetached(message, reader.secretKey); });
  const taskWitness = witness();
  const openApi = () => developmentApi(home, () => 1, {
    label: 'Orders', routes, checks, allowGoal: () => true, allowHandoff: () => true,
    policy: { maxTotalMicros: 1100, maxCalls: 4, maxTotalCalls: 12, maxInput: 4000,
      models: [{ id: 'plan', version: 'v1', tier: 'deep', limits: { input: 4000, output: 100, overhead: 100 },
        meter: { countInput: () => 10, maxInputTokens: 4000, maxOutputTokens: 10, inputMicros: 1, outputMicros: 2 },
        run: async ({ body, reportOutputTokens }) => {
          reportOutputTokens!(1);
          const { goal, steps } = JSON.parse(body);
          return { type: 'propose', goal, steps, checks: ['review','tests'] };
        } }] },
    publish(attempt, output) {
      path = join(home, attempt);
      mkdirSync(path);
      writeFileSync(join(path, 'legacy'), 'old');
      writeFileSync(join(path, 'export.py'), output);
    },
    access,
  }, taskWitness);
  let api = openApi();
  const phone = { deviceId: 'phone', pairedAt: 1, signPubKey: 'sign', boxPubKey: 'box' };
  const tablet = { ...phone, deviceId: 'tablet' };
  const head = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: 'req' } as const;
  function device(sender: typeof phone) {
    const liveSession = randomUUID();
    const open = () => {
      const res = api.handle({ ...head, type: 'super.open.request', version: 1, development: mode, liveSession }, sender);
      if (res?.type !== 'super.open.response') throw Error('Open failed');
      return res;
    };
    const { token, epoch } = open();
    const send = (action: SuperCommand['action']) => {
      const res = api.handle({ ...head, type: 'super.command.request', token,
        command: { commandId: randomUUID(), expiresAt, action } }, sender);
      if (res?.type !== 'super.command.response' || !res.result.ok) throw Error('Rejected ' + action.type);
      return res.result.id;
    };
    const task = (id: string, fileReport?: number) => {
      const res = api.handle({ ...head, type: 'super.read.request', token, epoch,
        query: { type: 'task', id, limit: 10, fileReport, totalUsage: true } }, sender);
      if (res?.type === 'super.read.response' && res.view.type === 'task') return res.view;
    };
    return { open, token, send, task };
  }
  try {
    expect(api.handle({ ...head, type: 'super.open.request', version: 1 }, phone)?.type).toBe('super.error');
    const a = device(phone), b = device(tablet);
    a.send({ type: 'configure', expectedRevision: 0, enabled: true });
    const one = a.send({ type: 'conversation.create', title: 'Build' });
    const two = b.send({ type: 'conversation.create', title: 'Review' });
    const id = a.send({ type: 'task.create', goal: 'Extend, do not merge', projectId, environmentRevision: 1,
      conversationId: one, expectedRevision: 1, requireController: true });
    expect(() => a.send({ type: 'conversation.archive', expectedRevision: 1, conversationId: one })).toThrow();
    b.send({ type: 'task.link', taskId: id, conversationId: two });
    const until = async (ready: () => boolean) => {
      const end = Date.now() + 105000;
      while (!ready()) {
        const view = a.task(id);
        if (view?.status === 'waiting' || Date.now() > end) throw Error(view?.reason ?? 'Timed out');
        await Bun.sleep(40);
      }
    };
    await until(() => !!api.actions!.list().length);
    const ticket = b.open().liveActions![0]!.ticket;
    const body = { ...head, type: 'super.action.request', ticket, token: b.token } as const;
    const ready = api.handle(body, tablet);
    if (ready?.type !== 'super.action.response' || !ready.challenge) throw Error('Missing challenge');
    expect(api.handle({ ...body, challenge: ready.challenge, allow: true }, tablet)).toMatchObject({ accepted: true });
    await until(() => a.task(id)?.status === 'verifying');
    expect(reads).toBe(1);
    expect(api.actions!.ledger.receipt(ticket)).toEqual({ result: hash('schema 1'), historical: false });
    const target = () => ({ taskId: id, taskRevision: a.task(id)!.taskRevision, expectedRevision: 1 });
    b.send({ type: 'task.request', ...target() });
    a.send({ type: 'task.decide', ...target(), ticket: b.task(id)!.approval!.ticket, allow: true });
    await until(() => b.task(id)?.status === 'delivered');
    const report = b.task(id, target().taskRevision)!;
    expect(report.fileReport).toMatchObject({ review: { verdict: 'passed' }, tests: { verdict: 'passed' } });
    expect(report.controller?.totalUsage).toMatchObject({ pendingCalls: 0, synthetic: false,
      settledMicros: mode === 'local' ? 12 : 24 });
    if (mode === 'metered') expect(ledger.inspect(signed!.intent.attempt)).toMatchObject({ charge: 12, usage });
    expect(report.conversationIds.sort()).toEqual([one, two].sort());
    a.send({ type: 'conversation.archive', expectedRevision: 1, conversationId: one });
    expect(b.task(id)?.status).toBe('delivered');
    expect(() => a.send({ type: 'message.append', conversationId: one, text: 'obsolete' })).toThrow();
    api.close();
    access.storage.mode = 'reopen';
    api = openApi();
    expect(a.task(id)).toBeUndefined();
    const restored = device(tablet);
    expect(restored.task(id, report.taskRevision)?.fileReport).toEqual(report.fileReport);
    expect(reads).toBe(1);
    if (mode === 'local') writeFileSync(manifest, 'schema 2');
    else actions.exec("UPDATE action_receipts SET result='other'");
    expect(restored.task(id)).toBeUndefined();
  } finally {
    api.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 160000);
