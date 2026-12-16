import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SuperCommand } from '@trine/core';
import { superAgentFactory } from './startup.ts';
import { QuotaRefused, checkAccounts, type SubscriptionHost } from './subscriptions.ts';
import { initializeAutomaticSubscriptions, approveSubscriptions, initializeMobileSubscriptions, initializeSubscriptions, approveTurn, claudeText, initializePilot, openPilotFile, pilotApi, reviewTurns } from './pilot.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

const accounts = { codex: '1'.repeat(64), gemini: '2'.repeat(64), claude: '3'.repeat(64) };
function fixture(subscription = false, repo?: string, host?: SubscriptionHost, reviewed?: true | 'automatic') {
  const root = mkdtempSync(join(tmpdir(), 'pilot-'));
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  const path = join(root, 'witness');
  const sender = { deviceId: 'device', boxPubKey: 'box', signPubKey: 'sign', pairedAt: 1 };
  writeFileSync(join(home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [sender] }));
  const automatic = reviewed === 'automatic';
  if (reviewed === 'automatic') initializeAutomaticSubscriptions(path, home, sender.deviceId, accounts, repo);
  else if (host) initializeMobileSubscriptions(path, home, sender.deviceId, accounts, repo, undefined, { reviewed });
  else if (subscription) initializeSubscriptions(path, home, sender.deviceId, accounts, repo);
  else initializePilot(path, home, sender.deviceId, 'claude-fixture');
  let generation = 1;
  if (subscription) expect(() => pilotApi(home, path, () => generation)).toThrow();
  const connect = () => subscription
    ? superAgentFactory(home, { TRINE_SUPER_SUBSCRIPTIONS: path }, host)!(recipient => {
        const book = JSON.parse(readFileSync(join(home, 'recipients.json'), 'utf8'));
        return book.recipients.some((r: typeof sender) => r.deviceId === recipient.deviceId &&
          r.boxPubKey === recipient.boxPubKey && r.signPubKey === recipient.signPubKey && r.pairedAt === recipient.pairedAt)
          ? generation : undefined;
      })
    : pilotApi(home, path, () => generation);
  let api = connect();
  cleanups.push(() => {
    api.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
  const mode = subscription ? { subscriptionText: true } as const : { paidText: true } as const;
  const hello = { ...base, type: 'super.open.request', version: 1, ...mode, ...(automatic ? { automaticText: true as const, watches: true as const } : host && { mobileApproval: true as const, liveSession: randomUUID() }), ...(repo && { briefing: true as const }) } as const;
  expect(api.visibleTo(sender)).toBe(true);
  expect(api.visibleTo({ ...sender, deviceId: 'other' })).toBe(false);
  expect(api.visibleTo({ ...sender, pairedAt: sender.pairedAt + 1 })).toBe(false);
  expect(api.capability()).toEqual({ enabled: automatic, version: 1, historyPage: true, taskPage: true, ...mode, ...(automatic ? { automaticText: true, unboundChat: true, workflow: true, adaptiveText: true, orchestrate: true, plannerOrder: true, branchRevision: true, matterHistory: true, resources: true, watches: true, ...(host?.withInputs && { inputFiles: true }) } : host && { mobileApproval: true }), ...(repo && { briefing: true, briefNotice: true, briefSource: 'snapshot' }) });
  if (automatic) expect(api.handle({ ...hello, automaticText: undefined }, sender)?.type).toBe('super.error');
  expect(api.handle({ ...hello, paidText: undefined, subscriptionText: undefined }, sender)?.type).toBe('super.error');
  expect(api.handle({ ...hello, paidText: true, subscriptionText: true }, sender)?.type).toBe('super.error');
  expect(api.handle(hello, { ...sender, pairedAt: 2 })).toBeUndefined();
  function open() {
    const response = api.handle(hello, sender);
    if (response?.type !== 'super.open.response') throw Error('open');
    return response;
  }
  let opened = open();
  function command(action: SuperCommand['action'], commandId = randomUUID()) {
    const result = api.handle(
      {
        ...base,
        type: 'super.command.request',
        token: opened.token,
        command: { commandId, action, expiresAt: base.ts + 60000 },
      },
      sender,
    );
    if (result?.type !== 'super.command.response' || !result.result.ok) throw Error('write');
    return result.result.id;
  }
  command({ type: 'configure', enabled: true, expectedRevision: 0 });
  opened = open();
  const conversationId = command({ type: 'conversation.create', title: 'test' });
  const create = (commandId = randomUUID(), goal = automatic ? '交叉验证 synthetic' : '解释 synthetic', directOnly?: true, orchestrate?: true | import('@trine/core').PlannerOrder, replaces?: { taskId: string; attempt: string; branch?: 'branchA' | 'branchB' }, inputs?: import('@trine/core').SuperInputs) =>
    command(
      {
        type: 'task.create',
        goal,
        ...(directOnly && { directOnly }),
        ...(orchestrate && { orchestrate }),
        ...(replaces && { replaces }),
        ...(inputs && { inputs }),
        conversationId,
        projectId: opened.projects![0]!.projectId,
        environmentRevision: 1,
        expectedRevision: 1,
      },
      commandId,
    );
  function messages() {
    return api.handle(
      {
        ...base,
        type: 'super.read.request',
        token: opened.token,
        epoch: opened.epoch,
        query: { type: 'messages', id: conversationId, after: 0, limit: 10 },
      },
      sender,
    );
  }
  return {
    path, home, sender, conversationId, api: () => api,
    previous(label: string, id = conversationId) {
      const response = api.handle({...base, type:'super.read.request',token:opened.token,epoch:opened.epoch,
        query:{type:'matterPlanner',id,projectId:opened.projects![0]!.projectId,environmentRevision:1,label,limit:1}},sender);
      if (response?.type !== 'super.read.response' || response.view.type !== 'matterPlanner') throw Error('planner read');
      return response.view.engine;
    },
    task(id: string, workflow?: true, adaptiveText?: true, orchestrate?: true, plannerOrder?: true) {
      const response = api.handle({ ...base, type: "super.read.request", token: opened.token, epoch: opened.epoch,
        query: { type: "task", id, limit: 10, ...(workflow && { workflow, adaptiveText, orchestrate, plannerOrder, branchRevision: true as const, matterHistory: true as const }) } }, sender);
      if (response?.type !== "super.read.response" || response.view.type !== "task") throw Error("task read");
      return response.view;
    },
    signal: () => api.signalBriefing('todos', randomUUID(), Date.now()),
    create,
    messages, open, command,
    resource(operation: import('@trine/core/protocol').ResourceOperation) {
      const result = api.handle({...base, type:'super.resource.request', token:opened.token, epoch:opened.epoch,
        expires:Date.now()+30000, operation}, sender);
      if (result?.type === 'super.resource.response') return result.result;
    },
    decision(ticket: string, challenge?: string, allow = true, deviceId = sender.deviceId) {
      return api.handle({ ...base, type: 'super.action.request', ticket, token: opened.token,
        ...(challenge && { challenge, allow }) }, { ...sender, deviceId });
    },
    disconnect: () => generation++,
    restart() {
      api.close();
      api = connect();
      opened = open();
    },
  };
}

const yes = async () => true;
const ok = { answer: 'synthetic result', usage: { input_tokens: 12, output_tokens: 5 } };

test('automatic pairings share resources immediately but re-pairing invalidates old access', async () => {
  const f = fixture(true, 'example/app', {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke() { throw Error('unexpected model request'); },
  }, 'automatic');
  const peer = { ...f.sender, deviceId: 'desktop', boxPubKey: 'other', signPubKey: 'other' };
  const pair = (pairedAt: number) => writeFileSync(join(f.home, 'recipients.json'),
    JSON.stringify({ v: 1, recipients: [f.sender, { ...peer, pairedAt }] }));
  pair(1);
  const api = f.api();
  const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
  const open = () => {
    const response = api.handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true,
      automaticText: true, briefing: true, briefNotice: true, watches: true }, peer);
    if (response?.type !== 'super.open.response') throw Error('open');
    return response;
  };
  const caps = api.capabilityFor(peer, api.capability()!);
  expect(caps).toEqual(api.capabilityFor(f.sender, api.capability()!));
  expect(caps).toMatchObject({ pairedChat: false, resources: true, watches: true });
  const full = open();
  expect(full).toHaveProperty('briefing');
  expect(full).toHaveProperty('watches');
  expect(full).toHaveProperty('projectNotes');
  const catalog = { ...base, token:full.token, type:'super.resource.request', epoch:full.epoch,
    expires:Date.now()+30000, operation:{kind:'catalog'} } as const;
  expect(api.handle(catalog,peer)?.type).toBe('super.resource.response');
  const retry = api.replayGuard(peer);
  expect(retry()).toBe(true);
  pair(2);
  expect(retry()).toBe(false);
  expect(api.capabilityFor(peer, api.capability()!)).toBeUndefined();
  expect(api.handle(catalog,peer)).toBeUndefined();
  peer.pairedAt = 2;
  expect(api.handle(catalog,peer)?.type).toBe('super.error');
  expect(api.handle({...catalog,token:open().token},peer)?.type).toBe('super.resource.response');
  f.command({ type:'brief.configure', enabled:true, expectedRevision:1, revision:0 });
  const book = join(f.home, 'recipients.json');
  writeFileSync(book, JSON.stringify({ v:1, recipients:[peer] }));
  expect(f.signal()).toBeTruthy();
  writeFileSync(book, JSON.stringify({ v:1, recipients:[] }));
  expect(f.signal()).toBeUndefined();
});

test('revoked queued work cannot borrow a reader connection or a later pairing', async () => {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(provider) {
      calls.push(provider);
      await gate.promise;
      return 'Answer';
    },
  }, 'automatic');
  const peer = { ...f.sender, deviceId: 'tablet', boxPubKey: 'peer', signPubKey: 'peer' };
  writeFileSync(join(f.home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [f.sender, peer] }));
  const first = f.create(randomUUID(), 'Hello', true);
  try {
    for (let i = 0; i < 100 && !calls.length; i++) await Bun.sleep(20);
    expect(calls).toEqual(['codex']);
    const api = f.api();
    const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
    const open = api.handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true, automaticText: true }, peer);
    if (open?.type !== 'super.open.response') throw Error('peer open');
    const second = api.handle({ ...base, token: open.token, type: 'super.command.request', command: {
      commandId: randomUUID(), expiresAt: Date.now() + 60000, action: {
        type: 'task.create', conversationId: f.task(first).conversationIds[0]!, projectId: open.epoch,
        expectedRevision: open.revision, environmentRevision: 1, goal: 'Other', directOnly: true,
      },
    } }, peer);
    if (second?.type !== 'super.command.response' || !second.result.ok) throw Error('submit');
    const id = second.result.id;
    expect(f.task(id).status).toBe('queued');
    api.forgetDevice(peer.deviceId);
    const repaired = { ...peer, pairedAt: peer.pairedAt + 1 };
    writeFileSync(join(f.home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [f.sender, repaired] }));
    expect(api.handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true,
      automaticText: true }, repaired)?.type).toBe('super.open.response');
    f.open();
    gate.resolve();
    for (let i = 0; i < 100 && f.task(id).status === 'queued'; i++) await Bun.sleep(20);
    expect(f.task(first).reason).toBe('answered');
    expect(f.task(id).reason).toBe('interrupted');
    expect(calls).toEqual(['codex']);
  } finally { gate.resolve(); }
});

test('default notes are isolated from registered history and preserve explicit shutdown', async () => {
  const f = fixture();
  const factory = superAgentFactory(f.home, {});
  const peer = { ...f.sender, deviceId: 'peer' };
  const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
  const hello = { ...base, type: 'super.open.request', version: 1 } as const;
  let api = factory(() => 1);
  try {
    const open = api.handle(hello, peer);
    if (open?.type !== 'super.open.response') throw Error('open');
    expect(open).toMatchObject({ enabled: true, cursor: 0, projects: [] });
    expect(open.epoch).not.toBe(f.open().epoch);
    const submit = (action: SuperCommand['action']) => api.handle({
      ...base, type: 'super.command.request', token: open.token,
      command: { commandId: randomUUID(), expiresAt: Date.now() + 60000, action },
    }, peer);
    const topic = submit({ type: 'conversation.create', title: 'Test' });
    if (topic?.type !== 'super.command.response' || !topic.result.ok) throw Error('topic');
    const conversationId = topic.result.id;
    expect(submit({ type: 'message.append', conversationId, text: 'Local' })).toMatchObject({ result: { ok: true } });
    expect(submit({ type: 'task.create', conversationId, projectId: f.open().projects![0]!.projectId,
      environmentRevision: 1, expectedRevision: 0, goal: 'No dispatch' })).toMatchObject({ result: { ok: false } });
    expect(submit({ type: 'configure', enabled: false, expectedRevision: 0 })).toMatchObject({ result: { ok: true } });
    api.close();
    api = factory(() => 1);
    expect(api.handle(hello, f.sender)).toMatchObject({ enabled: false, revision: 1, epoch: open.epoch });
    expect(f.open().enabled).toBe(true);
  } finally { api.close(); }
});

test('paid text requires a fresh local confirmation, consumes once, and replays only receipts', async () => {
  const f = fixture();
  const command = randomUUID();
  const id = f.create(command);
  expect(f.create(command)).toBe(id);
  let calls = 0;
  const send = claudeText('synthetic', (async (url, options) => {
    calls++;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(String(options!.body));
    expect(Object.keys(body)).toEqual(['model', 'max_tokens', 'messages']);
    expect(body.max_tokens).toBe(1024);
    expect(body.messages[0].content).toContain('解释 synthetic');
    return Response.json({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: ok.answer }],
      usage: ok.usage,
    });
  }) as typeof fetch);
  const replies = await Promise.allSettled([approveTurn(f.path, yes, send), approveTurn(f.path, yes, send)]);
  expect(replies.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(calls).toBe(1);
  await Bun.sleep(250);
  expect(JSON.stringify(f.messages())).toContain(ok.answer);
  f.restart();
  expect(f.create(command)).toBe(id);
  expect(reviewTurns(f.path)).toHaveLength(1);
  expect(JSON.stringify(reviewTurns(f.path))).not.toContain(ok.answer);
});

test('disconnect during approval and local denial both prevent sending', async () => {
  const f = fixture();
  f.create();
  let calls = 0;
  const send = async () => {
    calls++;
    return ok;
  };
  await expect(
    approveTurn(
      f.path,
      async () => {
        f.disconnect();
        return true;
      },
      send,
    ),
  ).rejects.toThrow();
  f.restart();
  f.create();
  expect(await approveTurn(f.path, async () => false, send)).toBeFalse();
  expect(calls).toBe(0);
});

test('ambiguous charge blocks further attempts through restart until reviewed', async () => {
  const f = fixture();
  f.create();
  await expect(
    approveTurn(f.path, yes, async () => {
      throw Error('lost');
    }),
  ).rejects.toThrow();
  f.restart();
  f.create();
  const rows = reviewTurns(f.path) as { id: string; state: string }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.state).toBe('unknown');
  await expect(approveTurn(f.path, yes, async () => ok)).rejects.toThrow();
  reviewTurns(f.path, rows[0]!.id);
  f.restart();
  f.create();
  expect(await approveTurn(f.path, yes, async () => ok)).toBeTrue();
});

test('a stale witness cannot authorize a waiting turn', async () => {
  const f = fixture();
  f.create();
  const { db } = openPilotFile(f.path);
  db.run('UPDATE witnesses SET head=NULL');
  db.close();
  let calls = 0;
  await expect(
    approveTurn(f.path, yes, async () => {
      calls++;
      return ok;
    }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

test('disconnect after dispatch aborts the provider and keeps the uncertainty across restart', async () => {
  const f = fixture();
  f.create();
  let calls = 0;
  await expect(
    approveTurn(f.path, yes, async (_model, _body, signal) => {
      calls++;
      f.disconnect();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return ok;
    }),
  ).rejects.toThrow();
  f.restart();
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'unknown' });
  expect(calls).toBe(1);
  expect(JSON.stringify(f.messages())).not.toContain(ok.answer);
});

function subscriptions() {
  const f = fixture(true);
  const calls: string[] = [];
  const host: SubscriptionHost = {
    async refresh(signal) { signal.throwIfAborted(); },
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', quota: 'available', tools: false, apiFallback: false, overage: false, retries: false }),
    async invoke(provider, fingerprint, body) {
      expect(fingerprint).toBe(accounts[provider]);
      expect(body).toContain('解释 synthetic');
      calls.push(provider);
      if (provider === 'claude') expect(JSON.parse(body).artifacts).toEqual({ implementation: 'codex', samples: 'gemini' });
      return provider;
    },
  };
  f.create();
  return { ...f, host, calls };
}

test('subscription approvals bind both destinations and the exact handoff, never the API sender', async () => {
  const f = subscriptions();
  await expect(approveTurn(f.path, yes, async () => ok)).rejects.toThrow('Wrong approval mode');
  const previews: string[] = [];
  const approve = () => approveSubscriptions(f.path, async p => { previews.push(p); return true; }, f.host);
  const results = await Promise.allSettled([approve(), approve()]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(f.calls).toEqual(['codex','gemini','claude']);
  expect(previews[0]).toContain('OpenAI');
  expect(previews[0]).toContain('Google');
  expect(previews.at(-1)).toContain('Anthropic');
  expect(JSON.parse(JSON.parse(previews.at(-1)!).body).artifacts.samples).toBe('gemini');
  await Bun.sleep(250);
  expect(JSON.stringify(f.messages())).toContain('claude');
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'done', usage: null });
});

for (const failure of ['quota','apiFallback','overage','retries','tools','auth','fingerprint'] as const) {
  test('subscription blocks before any invocation on invalid ' + failure, async () => {
    const f = subscriptions();
    const inspect = f.host.inspect;
    const invalid = { quota: 'exhausted', overage: 'unknown', retries: true, auth: 'api', apiFallback: true, tools: true, fingerprint: '0'.repeat(64) };
    f.host.inspect = provider => ({ ...inspect(provider), [failure]: invalid[failure] });
    await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });
}

for (const stop of ['deny','decline','disconnect','drift','witness'] as const) {
  test('subscription dispatch stops on ' + stop, async () => {
    const f = subscriptions();
    const result = approveSubscriptions(f.path, async preview => {
      if (!preview.includes('Anthropic')) return stop !== 'deny';
      if (stop === 'disconnect') f.disconnect();
      if (stop === 'drift') {
        const inspect = f.host.inspect;
        f.host.inspect = provider => ({ ...inspect(provider), fingerprint: '4'.repeat(64) });
      }
      if (stop === 'witness') {
        const { db } = openPilotFile(f.path);
        db.run('UPDATE witnesses SET head=NULL');
        db.close();
      }
      return stop !== 'decline';
    }, f.host);
    if (stop === 'deny' || stop === 'decline') expect(await result).toBeFalse();
    else await expect(result).rejects.toThrow();
    expect(f.calls).toEqual(stop === 'deny' ? [] : ['codex', 'gemini']);
    expect(reviewTurns(f.path)[0]).toMatchObject({ state: stop === 'deny' ? 'denied' : stop === 'decline' ? 'declined' : 'unknown' });
  });
}

test('subscription disconnect aborts both preparations and blocks replays after restart', async () => {
  const f = subscriptions();
  const stopped: string[] = [];
  f.host.invoke = async (p, _, __, signal) => {
    f.calls.push(p);
    if (f.calls.length === 2) f.disconnect();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    stopped.push(p);
    return 'late';
  };
  await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow();
  expect(stopped.sort()).toEqual(['codex', 'gemini']);
  f.restart();
  f.create();
  await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow();
  expect(reviewTurns(f.path)).toHaveLength(1);
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'unknown' });
  expect(f.calls).toHaveLength(2);
});

test('subscription and paid modes reject each other and mixed registrations', async () => {
  const f = fixture();
  const { host } = subscriptions();
  await expect(approveSubscriptions(f.path, yes, host)).rejects.toThrow('Wrong approval mode');
  for (const key of ['TRINE_SUPER_TEAM','TRINE_SUPER_PILOT']) {
    const factory = superAgentFactory('unused', { TRINE_SUPER_SUBSCRIPTIONS: f.path, [key]: f.path });
    expect(() => factory!(() => 1)).toThrow('Conflicting');
  }
});

test('changing registration after task creation cannot redirect a subscription approval', async () => {
  const f = subscriptions();
  const { db, config } = openPilotFile(f.path);
  db.run('UPDATE config SET value=?', [JSON.stringify({ ...config, accounts: { ...accounts, claude: '9'.repeat(64) } })]);
  db.close();
  const inspect = f.host.inspect;
  f.host.inspect = p => p === 'claude' ? { ...inspect(p), fingerprint: '9'.repeat(64) } : inspect(p);
  await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow('No pending turn');
  expect(f.calls).toEqual([]);
});

test('only explicit subscription registration offers daily sources to the pinned device', () => {
  const f = fixture(true, 'example/app');
  expect(f.open().briefing).toMatchObject({ enabled: false, history: [] });
  f.command({ type: 'brief.configure', enabled: true, expectedRevision: 1, revision: 0 });
  expect(f.open().briefing?.enabled).toBe(true);
  f.command({ type: 'brief.configure', enabled: false, expectedRevision: 1, revision: 1 });
  f.restart();
  expect(f.open().briefing).toMatchObject({ enabled: false, revision: 2 });
});

test('scheduled briefing authority survives disconnect but fails closed on re-pair or unreadable book', () => {
  const f = fixture(true, 'example/app');
  f.command({ type: 'brief.configure', enabled: true, expectedRevision: 1, revision: 0 });
  f.disconnect();
  const book = join(f.home, 'recipients.json');
  writeFileSync(book, 'invalid');
  expect(f.signal()).toBeUndefined();
  writeFileSync(book, JSON.stringify({ v: 1, recipients: [{ ...f.sender, pairedAt: 2 }] }));
  expect(f.signal()).toBeUndefined();
  writeFileSync(book, JSON.stringify({ v: 1, recipients: [f.sender] }));
  expect(f.signal()).toBeTruthy();
});

function mobileTurn(reviewed?: true) {
  const calls: string[] = [];
  const host: SubscriptionHost = {
    async refresh(signal) { signal.throwIfAborted(); },
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', quota: 'available', tools: false, apiFallback: false, overage: false, retries: false }),
    async invoke(provider) { calls.push(provider); return provider; },
  };
  if (reviewed) {
    const inspect = host.inspect;
    host.inspect = provider => ({ ...inspect(provider), retries: true, quota: 'unknown', overage: 'unknown' });
  }
  const f = fixture(true, undefined, host, reviewed);
  f.create();
  async function pending() {
    for (let i = 0; i < 50; i++) {
      const view = f.open().mobileApproval;
      if (view) return view;
      await Bun.sleep(20);
    }
    throw Error('No pending approval');
  }
  function challenge(ticket: string) {
    const reply = f.decision(ticket);
    if (reply?.type !== 'super.action.response' || !reply.challenge) throw Error('No challenge');
    return reply.challenge;
  }
  return { ...f, calls, host, pending, challenge };
}

test('mobile approvals require the original device and separate one-use challenges for both exact previews', async () => {
  const f = mobileTurn();
  const first = await f.pending();
  expect(first.stage).toBe('prepare');
  expect(first.preview).toContain('解释 synthetic');
  expect(f.calls).toEqual([]);
  await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow('Wrong approval channel');
  expect(f.decision(first.ticket, undefined, true, 'other')).toBeUndefined();
  const token = f.challenge(first.ticket);
  expect(f.decision(first.ticket, token)).toMatchObject({ accepted: true });
  expect(f.decision(first.ticket, token)?.type).toBe('super.error');
  const second = await f.pending();
  expect(second.stage).toBe('share');
  expect(JSON.parse(JSON.parse(second.preview).body).artifacts).toEqual({ implementation: 'codex', samples: 'gemini' });
  expect(f.calls).toEqual(['codex','gemini']);
  expect(f.decision(second.ticket, token)).toMatchObject({ accepted: false });
  expect(f.decision(second.ticket, f.challenge(second.ticket))).toMatchObject({ accepted: true });
  await Bun.sleep(350);
  expect(f.calls).toEqual(['codex','gemini','claude']);
  expect(JSON.stringify(f.messages())).toContain('claude');
});

for (const reason of ['disconnect','restart','decline'] as const)
  test('mobile preparation stops on ' + reason, async () => {
    const f = mobileTurn();
    const { ticket } = await f.pending();
    const token = f.challenge(ticket);
    if (reason === 'disconnect') f.disconnect();
    if (reason === 'restart') f.restart();
    const result = f.decision(ticket, token, reason !== 'decline');
    if (reason === 'decline') expect(result).toMatchObject({ accepted: true });
    else expect(result?.type).toBe('super.error');
    await Bun.sleep(250);
    expect(f.calls).toEqual([]);
  });

for (const stage of [2, 3]) {
  test('fresh quota loss after approval blocks dispatch at refresh ' + stage, async () => {
    const f = subscriptions();
    let checks = 0;
    const inspect = f.host.inspect;
    f.host.refresh = async () => { checks++; };
    f.host.inspect = p => ({
      ...inspect(p),
      quota: checks === stage && p === 'claude' ? 'unknown' : 'available',
    });
    await expect(approveSubscriptions(f.path, yes, f.host)).rejects.toThrow('Subscription unavailable');
    expect(checks).toBe(stage);
    expect(f.calls).toEqual(stage === 2 ? [] : ['codex', 'gemini']);
    expect(reviewTurns(f.path)[0]).toMatchObject({ state: stage === 2 ? 'cancelled' : 'unknown' });
  });
}

test('mobile disconnect cancels an outstanding account refresh before dispatch', async () => {
  const f = mobileTurn();
  const { ticket } = await f.pending();
  let started = false;
  let aborted = false;
  f.host.refresh = async signal => {
    started = true;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => {
      aborted = true;
      resolve();
    }, { once: true }));
  };
  expect(f.decision(ticket, f.challenge(ticket))).toMatchObject({ accepted: true });
  await Bun.sleep(20);
  expect(started).toBeTrue();
  f.disconnect();
  await Bun.sleep(250);
  expect(aborted).toBeTrue();
  expect(f.calls).toEqual([]);
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'cancelled' });
});

test('reviewed registration warns on both approvals and never retries at the Trine layer', async () => {
  const f = mobileTurn(true);
  expect(() => checkAccounts(f.host, accounts)).toThrow();
  for (const stage of ['prepare', 'share'] as const) {
    const view = await f.pending();
    expect(view.stage).toBe(stage);
    expect(JSON.parse(view.preview).warning).toContain('额外费用');
    expect(f.decision(view.ticket, f.challenge(view.ticket))).toMatchObject({ accepted: true });
  }
  await Bun.sleep(350);
  expect(f.calls).toEqual(['codex', 'gemini', 'claude']);
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'done' });
});

test('reviewed registration still blocks unsafe settings and post-preview quota loss', async () => {
  const f = mobileTurn(true);
  const first = await f.pending();
  const inspect = f.host.inspect;
  for (const change of [{ auth: 'api' }, { tools: true }, { apiFallback: true }, { overage: true },
    { fingerprint: '0'.repeat(64) }, { retries: undefined }, { quota: 'exhausted' }] as const) {
    f.host.inspect = provider => ({ ...inspect(provider), ...change }) as ReturnType<typeof inspect>;
    expect(() => checkAccounts(f.host, accounts, 'reviewed')).toThrow();
  }
  expect(f.decision(first.ticket, f.challenge(first.ticket))).toMatchObject({ accepted: true });
  await Bun.sleep(250);
  expect(f.calls).toEqual([]);
  expect(reviewTurns(f.path)[0]).toMatchObject({ state: 'cancelled' });
});

for (const outcome of [
  'done', 'unknown billing', 'billing enabled', 'quota loss', 'disconnect',
  'codex refused', 'claude refused', 'both refused', 'ambiguous', 'mixed failure',
] as const) {
  test('automatic subscriptions decide without approval on ' + outcome, async () => {
    const calls: string[] = [];
    let refreshes = 0;
    const host: SubscriptionHost = {
      async refresh() {
        refreshes++;
        if (outcome === 'disconnect') f.disconnect();
      },
      inspect: provider => ({
        fingerprint: accounts[provider], auth: 'subscription', tools: false, apiFallback: false,
        retries: true, overage: outcome === 'unknown billing' ? 'unknown' : outcome === 'billing enabled',
        quota: (outcome === 'quota loss' && refreshes === 2) ||
          (outcome === 'codex refused' && provider === 'codex' && calls.length === 2) ? 'exhausted' : 'unknown',
      }),
      async invoke(provider, _, body) {
        calls.push(provider);
        expect(JSON.parse(body).prompt).toBe('交叉验证 synthetic');
        if (outcome === 'mixed failure' && provider === 'gemini' || outcome === 'ambiguous' && provider === 'claude')
          throw Error('quota exhausted'); // text is not authoritative
        if (outcome === provider + ' refused' || outcome === 'both refused' || outcome === 'mixed failure')
          throw new QuotaRefused();
        return provider;
      },
    };
    const f = fixture(true, undefined, host, 'automatic');
    await expect(approveSubscriptions(f.path, yes, host)).rejects.toThrow('Wrong approval channel');
    const commandId = randomUUID();
    const id = f.create(commandId);
    const complete = outcome === 'done' || outcome === 'unknown billing';
    const partial = ['quota loss', 'codex refused', 'claude refused'].includes(outcome);
    const state = complete || partial ? 'done' : outcome === 'both refused' ? 'exhausted' :
      outcome === 'ambiguous' || outcome === 'mixed failure' ? 'unknown' : 'cancelled';
    for (let i = 0; i < 80; i++) {
      const row = reviewTurns(f.path)[0] as { state: string } | undefined;
      if (row?.state === state) break;
      if (outcome !== 'disconnect') expect(f.open().mobileApproval).toBeUndefined();
      await Bun.sleep(20);
    }
    expect(reviewTurns(f.path)[0]).toMatchObject({ state });
    if (complete) {
      await Bun.sleep(200);
      expect(JSON.stringify(f.messages())).toContain('claude');
      expect(f.create(commandId)).toBe(id);
      expect(refreshes).toBe(2);
    }
    if (partial) {
      await Bun.sleep(200);
      const messages = JSON.stringify(f.messages());
      expect(messages).toContain('未经 Claude 汇总');
      expect(messages).toContain('gemini');
      expect(messages.includes('codex')).toBe(outcome !== 'codex refused');
      expect(messages).not.toContain('quota refused');
    }
    expect(calls).toEqual(complete || outcome === 'claude refused' || outcome === 'ambiguous'
      ? ['codex', 'gemini', 'claude'] : state === 'cancelled' ? [] : ['codex', 'gemini']);
  });
}

for (const disconnect of [false, true]) {
  test('automatic turns expose observed stages and serialize new messages, disconnect=' + disconnect, async () => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const f = fixture(true, undefined, {
      async refresh() {},
      inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
        apiFallback: false, retries: true, overage: false, quota: 'available' }),
      async invoke(provider, _, body, signal, selected) {
        calls.push(provider);
        if (provider === 'codex') selected?.('medium');
        if (provider !== 'claude') await gate.promise;
        signal.throwIfAborted();
        return 'synthetic ' + provider;
      },
    }, 'automatic');
    const first = f.create();
    try {
      for (let i = 0; i < 100 && calls.length < 2; i++) await Bun.sleep(20);
      expect(calls).toEqual(['codex', 'gemini']);
      expect(f.task(first).workflow).toBeUndefined();
      const live = f.task(first, true).workflow!;
      expect(live.steps.map(s => [s.engine, s.status])).toEqual([['codex','running'],['gemini','running']]);
      expect(live.steps[0]?.selection).toBe('medium');
      const second = f.create();
      expect(f.task(second).status).toBe('queued');
      if (disconnect) f.disconnect();
      gate.resolve();
      if (disconnect) {
        await Bun.sleep(600);
        expect(calls).toHaveLength(2);
        return;
      }
      for (let i = 0; i < 150 && f.task(second).status !== 'waiting'; i++) await Bun.sleep(20);
      expect(f.task(second).reason).toBe('answered');
      expect(calls).toEqual(['codex','gemini','claude','codex','gemini','claude']);
      const done = f.task(first, true).workflow!;
      expect(done.attempt).toBe(live.attempt);
      expect(done.steps.map(s => s.role)).toEqual(['answer','alternative','synthesis']);
      expect(done.steps.every(s => s.status === 'returned' && s.ended! >= s.started)).toBe(true);
      expect(f.task(second, true).workflow?.attempt).not.toEqual(live.attempt);
      f.restart();
      expect(f.task(first, true).workflow).toEqual(done);
    } finally { gate.resolve(); }
  });
}

for (const refused of [false, true]) {
  test('simple chat checks and calls only Codex, refusal=' + refused, async () => {
    const calls: string[] = [];
    const f = fixture(true, undefined, {
      async refresh(_, only) { calls.push('refresh ' + only); },
      inspect(provider) {
        if (provider !== 'codex') throw Error('unavailable');
        return { fingerprint: accounts.codex, auth: 'subscription', tools: false,
          apiFallback: false, retries: true, overage: false, quota: 'available' };
      },
      async invoke(provider, _, body, signal, selected) {
        calls.push(provider, body);
        selected?.('low');
        if (refused) throw new QuotaRefused();
        return 'synthetic reply';
      },
    }, 'automatic');
    expect(() => f.create(randomUUID(), '交叉验证结果', true)).toThrow('write');
    const id = f.create(randomUUID(), '你好', true);
    for (let i = 0; i < 150 && ['queued','running'].includes(f.task(id).status); i++) await Bun.sleep(20);
    expect(calls).toEqual(['refresh codex','codex',JSON.stringify({ prompt: '你好' })]);
    expect(f.task(id, true).workflow).toBeUndefined();
    const steps = f.task(id, true, true).workflow!.steps;
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ role: 'direct', engine: 'codex', selection: 'low', status: refused ? 'refused' : 'returned' });
    if (!refused) expect(f.task(id).reason).toBe('answered');
    const target = {conversationId:f.conversationId,expectedRevision:1};
    f.command({...target,type:'watch.prepare',revision:0,plan:{goal:'wait for reply',source:{kind:'tasks',ids:[id]},
      trigger:{mode:'goal',minute:540,rounds:5,until:Date.now()+86400000}}});
    f.command({...target,type:'watch.approve',revision:1,pin:f.open().watches![0]!.draft!.pin});
    f.restart();
    expect(f.open().watches?.[0]?.status).toBe(refused ? 'paused' : 'completed');
    expect(calls).toHaveLength(3);
  });
}

test('orchestrated chat uses only opted-in turns and negotiates planner records', async () => {
  const inputs: { prompt: string; history?: unknown[] }[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(provider, _, body, signal, selected, purpose) {
      const input = JSON.parse(body);
      inputs.push(input);
      if (purpose !== 'planner') return 'reply ' + provider;
      selected?.('low');
      if (input.prompt === 'plan') return JSON.stringify({ mode: 'sequence',
        first: { engine: 'gemini', task: 'draft' }, second: { engine: 'claude', task: 'review' } });
      return JSON.stringify({ mode: 'reply', text: 'hello' });
    },
  }, 'automatic');
  async function send(text: string, managed?: true) {
    const id = f.create(randomUUID(), text, undefined, managed);
    for (let i = 0; i < 180 && ['running','queued'].includes(f.task(id).status); i++) await Bun.sleep(20);
    expect(f.task(id).reason).toBe('answered');
    return id;
  }
  await send('private');
  const first = await send('hi', true);
  expect(inputs[1]?.history).toEqual([]);
  expect(f.task(first, true, true).workflow).toBeUndefined();
  expect(f.task(first, true, true, true).workflow?.steps[0]).toMatchObject({ role: 'planner', selection: 'low' });
  const second = await send('plan', true);
  expect(inputs[2]?.history).toEqual([{ goal: 'hi', status: '已回复', answer: 'hello' }]);
  expect(inputs[3]?.history).toBeUndefined();
  expect(inputs[4]).toMatchObject({ previous: ['reply gemini'] });
  expect(f.task(second, true, true, true).workflow?.steps.map(s => s.engine)).toEqual(['codex','gemini','claude']);
  f.restart();
  await send('follow-up', true);
  expect(inputs.at(-1)?.history).toHaveLength(2);
  const unbound = f.command({ type: 'task.create', conversationId: f.task(first).conversationIds[0]!,
    projectId: f.open().epoch, expectedRevision: 1, environmentRevision: 1, orchestrate: true, goal: 'No project' });
  for (let i = 0; i < 100 && ['running','queued'].includes(f.task(unbound).status); i++) await Bun.sleep(20);
  expect(f.task(unbound).reason).toBe('answered');
  expect(inputs.at(-1)?.history).toEqual([]);
  const other = f.command({ type: 'conversation.create', title: 'another topic' });
  f.command({ type: 'task.link', conversationId: other, taskId: second });
  const id = f.command({ type: 'task.create', conversationId: other, projectId: f.open().projects![0]!.projectId,
    expectedRevision: 1, environmentRevision: 1, orchestrate: true, goal: 'another' });
  for (let i = 0; i < 100 && ['running','queued'].includes(f.task(id).status); i++) await Bun.sleep(20);
  expect(f.task(id).reason).toBe('answered');
  expect(inputs.at(-1)?.history).toEqual([]);
  expect(() => f.create(randomUUID(), '【事项：白屏', undefined, true)).toThrow('write');
  const tagged = await send('【事项：白屏】复现', true);
  expect(f.previous('【事项：白屏】')).toBe('codex');
  expect(f.previous('【事项：白屏】', other)).toBeUndefined();
  expect(f.task(tagged, true, true, true).workflow?.matterTopic).toBe(f.task(first).conversationIds[0]);
  expect(inputs.at(-1)?.history).toEqual([]);
  await send('【事项：销售】提纲', true);
  expect(inputs.at(-1)?.history).toEqual([]);
  f.restart();
  await send('【事项：白屏】继续', true);
  expect(inputs.at(-1)?.history).toEqual([{ goal: '【事项：白屏】复现', status: '已回复', answer: 'hello' }]);
  await send('【事项：白屏】第三', true);
  await send('【事项：白屏】第四', true);
  await send('【事项：白屏】第五', true);
  expect(inputs.at(-1)?.history).toHaveLength(3);
  expect(JSON.stringify(inputs.at(-1))).not.toContain('复现');
  await send('普通消息', true);
  expect(JSON.stringify(inputs.at(-1))).not.toContain('事项');
  expect(() => f.create(randomUUID(), 'conflicting modes', true, true)).toThrow('write');
  expect(() => f.create(randomUUID(), '[trine:develop] example', undefined, true)).toThrow('write');
});

test('ordered planner fallback handles preflight exhaustion, then refusal, without leaking prior local turns', async () => {
  const calls: string[] = [];
  const probes: string[] = [];
  const f = fixture(true, undefined, {
    async refresh(_, targets) { probes.push(String(targets)); },
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: provider === 'gemini' ? 'exhausted' : 'available' }),
    async invoke(provider, _, body, signal, selected, purpose) {
      expect(purpose).toBe('planner');
      calls.push(provider);
      if (provider === 'claude') throw new QuotaRefused();
      if (JSON.parse(body).prompt === 'follow-up') expect(JSON.parse(body).history[0].answer).toBe('hello');
      return JSON.stringify({ mode: 'reply', text: 'hello' });
    },
  }, 'automatic');
  expect(() => f.create(randomUUID(), 'duplicate', undefined, ['claude','claude'])).toThrow();
  expect(() => f.create(randomUUID(), 'empty', undefined, [])).toThrow();
  const id = f.create(randomUUID(), 'hi', undefined, ['gemini','claude','codex']);
  for (let i = 0; i < 120 && ['running','queued'].includes(f.task(id).status); i++) await Bun.sleep(20);
  expect(f.task(id).reason).toBe('answered');
  expect(probes).toEqual(['gemini','claude','codex']);
  expect(calls).toEqual(['claude','codex']);
  expect(f.task(id, true, true, true).workflow).toBeUndefined();
  expect(f.task(id, true, true, true, true).workflow?.steps.map(s => [s.engine,s.role,s.status])).toEqual([
    ['gemini','planner','refused'], ['claude','fallback1','refused'], ['codex','fallback2','returned'],
  ]);
  const next = f.create(randomUUID(), 'follow-up', undefined, true);
  for (let i = 0; i < 100 && ['running','queued'].includes(f.task(next).status); i++) await Bun.sleep(20);
  expect(f.task(next).reason).toBe('answered');
});

for (const failure of ['timeout', 'invalid plan', 'identity', 'all refused']) {
  test('planner order stops safely on ' + failure, async () => {
    const probes: string[] = [];
    const calls: string[] = [];
    const f = fixture(true, undefined, {
      async refresh(_, targets) { probes.push(String(targets)); },
      inspect: provider => ({ fingerprint: failure === 'identity' ? '' : accounts[provider], auth: 'subscription',
        tools: false, apiFallback: false, retries: true, overage: false, quota: 'available' }),
      async invoke(provider) {
        calls.push(provider);
        if (failure === 'timeout') throw Error('timeout');
        if (failure === 'all refused') throw new QuotaRefused();
        return 'not JSON';
      },
    }, 'automatic');
    const id = f.create(randomUUID(), 'hi', undefined, ['claude','gemini']);
    for (let i = 0; i < 120 && ['running','queued'].includes(f.task(id).status); i++) await Bun.sleep(20);
    expect(probes).toEqual(failure === 'all refused' ? ['claude','gemini'] : ['claude']);
    expect(calls).toEqual(failure === 'identity' ? [] : probes);
    if (failure === 'all refused') expect(f.task(id).reason).not.toBe('answered');
  });
}

test('three blocked assignments leave the same conversation available for a follow-up', async () => {
  const gates = new Map(['白屏调查', '销售提纲', '周报', '等候'].map(goal => [goal, Promise.withResolvers<void>()]));
  const running: string[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(_, __, body, signal, selected, purpose) {
      const { prompt } = JSON.parse(body);
      if (purpose === 'planner') return JSON.stringify(gates.has(prompt)
        ? { mode: 'delegate', first: { engine: prompt === '周报' ? 'claude' : 'gemini', task: prompt } }
        : { mode: 'progress' });
      running.push(prompt);
      await gates.get(prompt)!.promise;
      signal.throwIfAborted();
      return '完成 ' + prompt;
    },
  }, 'automatic');
  const send = (text: string) => f.create(randomUUID(), text, undefined, true);
  async function until(check: () => boolean) {
    for (let i = 0; i < 75 && !check(); i++) await Bun.sleep(20);
    expect(check()).toBe(true);
  }
  try {
    const first = send('白屏调查');
    await until(() => running.length === 1);
    const second = send('销售提纲');
    await until(() => running.length === 2);
    const third = send('周报');
    await until(() => running.length === 3);
    const fourth = send('等候');
    const progress = send('进度如何？');
    await until(() => f.task(progress).reason === 'answered');
    expect(running).toHaveLength(3);
    expect(JSON.stringify(f.messages())).toContain('「等候」 · 执行中');
    expect(JSON.stringify(f.messages())).toContain('「销售提纲」 · 执行中');
    gates.get('销售提纲')!.resolve();
    await until(() => f.task(second).reason === 'answered');
    expect(f.task(first).status).toBe('running');
    gates.get('白屏调查')!.resolve();
    await until(() => f.task(first).reason === 'answered');
    gates.get('周报')!.resolve();
    await until(() => f.task(third).reason === 'answered');
    gates.get('等候')!.resolve();
    await until(() => f.task(fourth).reason === 'answered');
    expect(running).toEqual(['白屏调查', '销售提纲', '周报', '等候']);
  } finally {
    for (const gate of gates.values()) gate.resolve();
  }
});

test('replacing a running assignment fences its late reply and dependent review', async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(provider, _, body, signal, selected, purpose) {
      const { prompt } = JSON.parse(body);
      calls.push(provider);
      if (purpose === 'planner') return JSON.stringify(prompt === '白屏调查'
        ? { mode: 'sequence', first: { engine: 'gemini', task: '复现' }, second: { engine: 'claude', task: '核对' } }
        : { mode: 'reply', text: '新结果 ' + prompt });
      started.resolve();
      await gate.promise;
      return '过时结果';
    },
  }, 'automatic');
  try {
    const taskId = f.create(randomUUID(), '白屏调查', undefined, true);
    await started.promise;
    const attempt = f.task(taskId, true, true, true).workflow!.attempt;
    const amend = (id: string) => f.create(randomUUID(), '白屏调查，只在弱网发生', undefined, true, { taskId, attempt: id });
    expect(() => amend(randomUUID())).toThrow();
    const successor = amend(attempt);
    expect(() => amend(attempt)).toThrow();
    for (let i = 0; i < 80 && f.task(successor).reason !== 'answered'; i++) await Bun.sleep(20);
    expect(f.task(successor).reason).toBe('answered');
    gate.resolve();
    await Bun.sleep(350);
    expect(f.task(taskId).reason).toBe('revised');
    expect(calls).toEqual(['codex', 'gemini', 'codex']);
    expect(JSON.stringify(f.messages())).toContain('新结果 白屏调查，只在弱网发生');
    expect(JSON.stringify(f.messages())).not.toContain('过时结果');
    const next = f.create(randomUUID(), '继续', undefined, true);
    for (let i = 0; i < 80 && f.task(next).reason !== 'answered'; i++) await Bun.sleep(20);
    expect(f.task(next).reason).toBe('answered');
  } finally { gate.resolve(); }
});

test('concurrent peers see the same handoff and revocation only stops its own turn', async () => {
  const gate = Promise.withResolvers<void>();
  const running = new Map<string, AbortSignal>();
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(_, __, body, signal, selected, purpose) {
      const { prompt } = JSON.parse(body);
      if (purpose === 'planner') return JSON.stringify({ mode: 'delegate', first: { engine: 'gemini', task: prompt } });
      running.set(prompt, signal);
      await gate.promise;
      signal.throwIfAborted();
      return 'answer ' + prompt;
    },
  }, 'automatic');
  const peer = { ...f.sender, deviceId: 'tablet', boxPubKey: 'peer', signPubKey: 'peer' };
  writeFileSync(join(f.home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [f.sender, peer] }));
  const api = f.api();
  const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
  const open = api.handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true, automaticText: true }, peer);
  if (open?.type !== 'super.open.response') throw Error('peer open');
  try {
    const first = f.create(randomUUID(), 'owner', undefined, true);
    const task = f.task(first);
    const second = api.handle({ ...base, token: open.token, type: 'super.command.request', command: {
      commandId: randomUUID(), expiresAt: Date.now() + 60000, action: {
        type: 'task.create', conversationId: task.conversationIds[0]!, projectId: task.projectId,
        expectedRevision: open.revision, environmentRevision: 1, goal: 'peer', orchestrate: true,
      },
    } }, peer);
    if (second?.type !== 'super.command.response' || !second.result.ok) throw Error('submit');
    for (let i = 0; i < 100 && running.size < 2; i++) await Bun.sleep(20);
    expect([...running.keys()]).toEqual(['owner', 'peer']);
    const view = api.handle({ ...base, token: open.token, type: 'super.read.request', epoch: open.epoch,
      query: { type: 'task', id: first, limit: 10, workflow: true, orchestrate: true } }, peer);
    if (view?.type !== 'super.read.response' || view.view.type !== 'task') throw Error('read');
    expect(view.view.workflow).toEqual(f.task(first, true, true, true).workflow!);
    api.forgetDevice(peer.deviceId);
    for (let i = 0; i < 75 && !running.get('peer')?.aborted; i++) await Bun.sleep(20);
    expect(running.get('peer')?.aborted).toBe(true);
    expect(running.get('owner')?.aborted).toBe(false);
    gate.resolve();
    for (let i = 0; i < 100 && f.task(first).status === 'running'; i++) await Bun.sleep(20);
    expect(f.task(first).reason).toBe('answered');
    expect(JSON.stringify(f.messages())).not.toContain('answer peer');
    const next = f.create(randomUUID(), 'blocked', undefined, true);
    for (let i = 0; i < 50 && ['running','queued'].includes(f.task(next).status); i++) await Bun.sleep(20);
    expect(f.task(next).reason).toBe('execution_failed');
    expect(running.size).toBe(2);
  } finally { gate.resolve(); }
});

test('branch revision reuses returned A and merges only the new B', async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  const merges: string[][] = [];
  const f = fixture(true, undefined, {
    withInputs() { return this; },
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(provider, _, body, signal, selected, purpose) {
      calls.push(provider);
      if (purpose === 'planner') return JSON.stringify({ mode: 'parallel', merge: 'codex',
        first: { engine: 'gemini', task: 'A' }, second: { engine: 'claude', task: 'B' } });
      const { previous, prompt } = JSON.parse(body);
      if (previous) { merges.push(previous); return previous.join('+'); }
      if (provider === 'gemini') return 'A1';
      if (prompt.includes('弱网')) return 'B2';
      started.resolve();
      await gate.promise;
      return 'B1';
    },
  }, 'automatic');
  try {
    const taskId = f.create(randomUUID(), '白屏调查', undefined, true);
    await started.promise;
    await Bun.sleep(10);
    const attempt = f.task(taskId, true, true, true).workflow!.attempt;
    const amend = (branch: 'branchA' | 'branchB', version: string = attempt) =>
      f.create(randomUUID(), '白屏调查\n#A2.3 补充：弱网', undefined, true, { taskId, attempt: version, branch });
    expect(() => amend('branchA')).toThrow();
    expect(() => amend('branchB', randomUUID())).toThrow();
    expect(() => f.create(randomUUID(), '补充', undefined, true, { taskId, attempt, branch: 'branchB' },
      [{ kind: 'text', name: 'synthetic.txt', data: 'synthetic' }])).toThrow();
    expect(() => f.create(randomUUID(), '【事项：销售】补充', undefined, true,
      { taskId, attempt, branch: 'branchB' })).toThrow();
    const next = amend('branchB');
    expect(() => amend('branchB')).toThrow();
    for (let i = 0; i < 100 && f.task(next).reason !== 'answered'; i++) await Bun.sleep(20);
    expect(f.task(next).reason).toBe('answered');
    gate.resolve();
    await Bun.sleep(350);
    f.restart();
    const { db } = openPilotFile(f.path);
    try {
      const rows = db.query<{ branchA: string; branchB: string }, []>(
        'SELECT branchA,branchB FROM parallel_plans ORDER BY rowid'
      ).all();
      expect(rows).toHaveLength(2);
      expect(rows[0]!.branchA).toMatch(/^[a-f0-9]{64}$/);
      expect(rows[0]!.branchA).toBe(rows[1]!.branchA);
      expect(rows[0]!.branchB).not.toBe(rows[1]!.branchB);
    } finally { db.close(); }
    expect(f.task(next, true, true, true).workflow?.mergeEngine).toBe('codex');
    expect(f.task(next, true, true, true).workflow?.reused).toEqual({ taskId, attempt, branch: 'branchA' });
    const peer = { ...f.sender, deviceId: 'tablet', boxPubKey: 'peer', signPubKey: 'peer' };
    writeFileSync(join(f.home, 'recipients.json'), JSON.stringify({ v: 1, recipients: [f.sender, peer] }));
    const base = { dir: 'c2a', ts: Date.now(), seq: 1, reqId: randomUUID() } as const;
    const open = f.api().handle({ ...base, type: 'super.open.request', version: 1, subscriptionText: true, automaticText: true }, peer);
    if (open?.type !== 'super.open.response') throw Error('peer open');
    const read = f.api().handle({ ...base, type: 'super.read.request', token: open.token, epoch: open.epoch,
      query: { type: 'task', id: next, limit: 10, workflow: true, orchestrate: true, branchRevision: true } }, peer);
    if (read?.type !== 'super.read.response' || read.view.type !== 'task') throw Error('peer read');
    expect(read.view.workflow).toEqual(f.task(next, true, true, true).workflow);
    expect(JSON.stringify(read.view.workflow)).not.toContain('A1');
    expect(merges).toEqual([['A1', 'B2']]);
    expect(calls).toEqual(['codex','gemini','claude','claude','codex']);
  } finally {
    gate.resolve();
  }
});

test('attachment-derived branch evidence cannot be reused by a text amendment', async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const f = fixture(true, undefined, {
    withInputs() { return this; },
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(provider, _, body, signal, selected, purpose) {
      if (purpose === 'planner') return JSON.stringify({ mode: 'parallel', merge: 'codex',
        first: { engine: 'gemini', task: 'A' }, second: { engine: 'claude', task: 'B' } });
      if (provider === 'claude') { started.resolve(); await gate.promise; }
      return 'synthetic';
    },
  }, 'automatic');
  try {
    const taskId = f.create(randomUUID(), '分析', undefined, true, undefined,
      [{ kind: 'text', name: 'synthetic.txt', data: 'synthetic' }]);
    await started.promise;
    const workflow = f.task(taskId, true, true, true).workflow!;
    expect(workflow.steps.find(s => s.role === 'branchA')?.status).toBe('returned');
    expect(() => f.create(randomUUID(), '补充', undefined, true,
      { taskId, attempt: workflow.attempt, branch: 'branchB' })).toThrow();
    const stop = {kind:'stop',task:taskId,attempt:workflow.attempt,branch:'branchB'} as const;
    expect(f.resource({...stop,attempt:randomUUID()})).toBeNull();
    expect(f.resource(stop)).toEqual({});
    expect(f.resource(stop)).toBeNull();
    gate.resolve();
    for (let i = 0; i < 100 && f.task(taskId).reason !== 'answered'; i++) await Bun.sleep(20);
    expect(f.task(taskId,true,true,true).workflow?.steps.map(s => s.status)).toEqual(['returned','returned','interrupted']);
    expect(JSON.stringify(f.messages())).toContain('未汇总结果');
    expect(f.task(taskId).reason).toBe('answered');
  } finally { gate.resolve(); }
});

test('project documents persist without a repository, conversation or provider call and require a live pairing', () => {
  let calls = 0;
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({fingerprint:accounts[provider], auth:'subscription', tools:false,
      apiFallback:false, retries:true, overage:false, quota:'available'}),
    async invoke() { calls++; throw Error('unexpected invocation'); },
  }, 'automatic');
  const save = {kind:'save',space:'demo',name:'plan',version:0,text:'offline'} as const;
  expect(f.resource({kind:'catalog'})).toEqual({items:[],notes:[]});
  expect(f.resource(save)).toEqual({version:1,text:'offline'});
  f.restart();
  expect(f.resource({...save,text:'overwrite'})).toBeNull();
  expect(f.resource({kind:'note',space:'demo',name:'plan'})).toEqual({version:1,text:'offline'});
  expect(f.resource({kind:'document',root:f.home,name:'AGENTS.md'})).toBeNull();
  expect(JSON.stringify(f.messages())).not.toContain('offline');
  f.disconnect();
  expect(f.resource({...save,version:1})).toBeUndefined();
  expect(calls).toBe(0);
});

test('automatic watches share reports, deduplicate approval and follow the approving pairing across restart', async () => {
  let calls = 0;
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth:'subscription', tools:false,
      apiFallback:false, retries:true, overage:false, quota:'available' }),
    async invoke() { calls++; return 'unused'; },
  }, 'automatic');
  const peer = { ...f.sender, deviceId:'tablet', boxPubKey:'peer', signPubKey:'peer' };
  writeFileSync(join(f.home,'recipients.json'), JSON.stringify({v:1,recipients:[f.sender,peer]}));
  const base = {dir:'c2a',ts:Date.now(),seq:1,reqId:randomUUID()} as const;
  const hello = {...base,type:'super.open.request',version:1,subscriptionText:true,automaticText:true} as const;
  const old = f.api().handle(hello,peer);
  expect(old).not.toHaveProperty('watches');
  const source = {kind:'checklist',space:'demo',name:'qa'} as const;
  f.resource({kind:'save',space:'demo',name:'qa',version:0,text:'- [ ] review'});
  const target = {conversationId:f.conversationId,expectedRevision:1};
  f.command({...target,type:'watch.prepare',revision:0,plan:{goal:'check',source,trigger:{mode:'change',condition:'any'}}});
  const opened = f.api().handle({...hello,watches:true},peer);
  if (opened?.type !== 'super.open.response') throw Error();
  const action = {...target,type:'watch.approve',revision:1,pin:opened.watches![0]!.draft!.pin} as const;
  const request = {...base,type:'super.command.request',token:opened.token,
    command:{commandId:randomUUID(),expiresAt:Date.now()+60000,action}} as const;
  expect(f.api().handle(request,peer)).toMatchObject({result:{ok:true}});
  expect(f.api().handle(request,peer)).toMatchObject({result:{ok:true}});
  expect(()=>f.command(action)).toThrow();
  f.restart();
  expect(f.open().watches?.[0]).toMatchObject({version:1,rounds:1,status:'sleeping'});
  writeFileSync(join(f.home,'recipients.json'), JSON.stringify({v:1,recipients:[f.sender]}));
  f.restart();
  expect(f.open().watches?.[0]?.status).toBe('paused');
  expect(f.api().handle({...hello,watches:true},peer)).toBeUndefined();
  expect(f.api().handle(request, peer)).toBeUndefined();
  expect(calls).toBe(0);
});

test('automatic planner sends only three bounded excerpts after 10k turns and restart', async () => {
  const bodies: string[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: false, overage: false, quota: 'available' }),
    async invoke(_, __, body) {
      bodies.push(body);
      return JSON.stringify({ mode: 'reply', text: '答'.repeat(1300) });
    },
  }, 'automatic');
  const send = async (prompt: string) => {
    const id = f.create(randomUUID(), prompt, undefined, true);
    for (let i = 0; i < 150 && ['queued', 'running'].includes(f.task(id).status); i++) await Bun.sleep(20);
    expect(f.task(id).reason).toBe('answered');
    return id;
  };
  const question = '【事项：同一事项】' + '问'.repeat(700);
  const first = await send(question);
  await send(question);
  await send(question);
  await send(question);
  // Bulk load unrelated turns between the last relevant reply and a follow-up.
  // Exercise the actual SQLite history window without making 10k fake calls.
  {
    using db = new Database(join(f.home, 'super-agent', 'state.sqlite'));
    db.transaction(() => {
      const insert = db.query(`INSERT INTO tasks(id,goal,projectId,environmentRevision,fingerprint,status,reason)
        SELECT ?,'unrelated',projectId,environmentRevision,fingerprint,'waiting','answered' FROM tasks WHERE id=?`);
      const bind = db.query('INSERT INTO controllers(taskId,topic) VALUES(?,?)');
      for (let i = 0; i < 10000; i++) {
        const id = randomUUID();
        insert.run(id, first);
        bind.run(id, f.conversationId);
      }
    })();
  }
  f.restart();
  await send(question);
  expect(bodies).toHaveLength(5);
  expect(bodies[4]).toBe(bodies[3]!);
  expect(JSON.parse(bodies[4]!).history).toEqual(Array.from({ length: 3 }, () => ({
    goal: question.slice(0, 600), answer: '答'.repeat(1200), status: '已回复',
  })));
});

test('planner resolves a retry, commits once and reports partial success without a remote grant', async () => {
  const prompts: string[] = [];
  const f = fixture(true, undefined, {
    async refresh() {},
    inspect: provider => ({ fingerprint: accounts[provider], auth: 'subscription', tools: false,
      apiFallback: false, retries: true, overage: false, quota: 'available' }),
    async invoke(_, __, body, ___, ____, purpose) {
      expect(purpose).toBe('planner');
      const { prompt, history } = JSON.parse(body);
      prompts.push(prompt);
      if (prompts.length === 1) return JSON.stringify({ mode: 'reply', text: '请确认' });
      expect(history[0].goal).toBe('创建项目 demo 并参考 lab 的任务');
      return JSON.stringify({ mode: 'project', space: 'demo', create: true, host: 'lab' });
    },
  }, 'automatic');
  const send = async (goal: string) => {
    const id = f.create(randomUUID(), goal, undefined, true);
    for (let i = 0; i < 150 && ['running','queued'].includes(f.task(id).status); i++) await Bun.sleep(20);
    expect(f.task(id).reason).toBe('answered');
  };
  await send('创建项目 demo 并参考 lab 的任务');
  expect(f.resource({ kind: 'catalog' })?.notes).toEqual([]);
  await send('再尝试帮我创建一下项目');
  expect(JSON.stringify(f.messages())).toContain('已创建项目空间');
  expect(JSON.stringify(f.messages())).toContain('未授权读取');
  const note = { space: 'demo', name: 'README' };
  expect(f.resource({ kind: 'note', ...note })).toEqual({ version: 1, text: '# demo' });
  f.resource({ kind: 'save', ...note, version: 1, text: 'edited' });
  f.restart();
  await send('再试一次');
  expect(JSON.stringify(f.messages())).toContain('项目空间已存在');
  expect(f.resource({ kind: 'note', ...note })).toEqual({ version: 2, text: 'edited' });
});
