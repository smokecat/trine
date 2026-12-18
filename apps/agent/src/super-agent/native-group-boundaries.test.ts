import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { NativeGroup, NativeOperation } from '@trine/core';
import { fixture, prompt, tool, until } from './native-controller.fixture.ts';

type Control = Extract<NativeOperation,{type:'control'}>;

function setup({confirm = false, lost = false, holdReply = false} = {}) {
  const write = Promise.withResolvers<void>();
  const sibling = Promise.withResolvers<void>();
  const writes: AbortSignal[] = [];
  const peers: AbortSignal[] = [];
  const receipts: {ok:boolean;value?:string;replayed?:boolean}[] = [];
  let attempts = 0;
  const f = fixture({quota:() => 'available',async run(call) {
    call.bind(call.sessionId ?? randomUUID());
    const {userRequest,untrustedReceipt} = prompt(call);
    if (userRequest === 'independent') {
      peers.push(call.signal);
      await sibling.promise;
      return {text:'peer delivered'};
    }
    if (untrustedReceipt) {
      receipts.push(untrustedReceipt);
      if (holdReply) await sibling.promise;
      return {text:untrustedReceipt.ok ? 'saved' : 'manual check needed'};
    }
    // A new model call ID must not let a resumed group repeat the same write.
    return tool(call,'attempt-'+(++attempts),'save',{item:'synthetic'});
  }},[{name:'save',description:'',effect:'write',async run(_,scope) {
    writes.push(scope.signal);
    // The external system already received the write and ignores cancellation.
    await write.promise;
    if (lost) throw Error('private connection details');
    return 'late external response';
  }}],{version:2,parallel:true,confirm:confirm ? ['write'] : []});

  const projectId = f.projects[0]!.id;
  const send = (text:string) => f.send(text,{chat:true,access:'auto',engineAccess:'restricted',projectId});
  const view = () => f.handle({type:'view',topicId:f.topicId,chat:true},'phone');
  const group = (id:string) => view().groups!.find(g => g.id === id)!;
  function start(text:string, owner = 'desktop', valid = () => true) {
    const op = send(text);
    const accepted = f.handle(op,owner,valid);
    const runId = accepted.run!.id;
    const id = accepted.groups!.find(g => g.runId === runId)!.id;
    return {op,id,runId,current:() => group(id)};
  }
  const change = (g:NativeGroup) => ({
    ...f.change(view()),projectId:g.projectId,runId:g.runId,chat:true as const,
  });
  const control = (g:NativeGroup,action:Control['action'],text?:string):Control => ({
    ...change(g),type:'control',groupId:g.id,version:g.version,action,text,
  });
  const apply = (operation:NativeOperation) => f.handle(operation,'phone');
  return {
    f,view,send,start,change,control,apply,writes,peers,write,sibling,receipts,
    get attempts() { return attempts; },
    [Symbol.dispose]() { write.resolve(); sibling.resolve(); f.close(); },
  };
}

for (const stop of ['pause','cancel','disconnect','revoke'] as const) {
  test(stop + ' during a write fences just that group, even if the external receipt arrives late', async () => {
    using h = setup();
    let online = true;
    const first = h.start('store','desktop',() => online);
    await until(() => h.writes.length === 1);
    h.f.handle(first.op);
    const peer = h.start('independent','phone');
    await until(() => h.peers.length === 1);
    const prior = first.current();
    const pause = h.control(prior,'pause');
    if (stop === 'disconnect') { online = false; h.f.tick(); }
    else if (stop === 'revoke') h.f.service.revoke('desktop');
    else {
      const op = stop === 'pause' ? pause : {type:'cancel' as const,...h.change(prior)};
      h.apply(op);
      const version = first.current().version;
      h.apply(op);
      expect(first.current().version).toBe(version);
    }
    expect(h.writes[0]?.aborted).toBeTrue();
    expect(h.peers[0]?.aborted).toBeFalse();
    const status = stop === 'pause' ? 'paused' : stop === 'cancel' ? 'cancelled' : 'blocked';
    expect(first.current()).toMatchObject({status,review:true,draining:true});
    expect(() => h.apply(h.control(first.current(),'reconcile'))).toThrow();
    expect(() => h.apply(h.control(first.current(),'resume'))).toThrow();

    // The sibling can finish while the stopped callback still owns its resources.
    h.sibling.resolve();
    await until(() => peer.current().status === 'answered');
    expect(h.view().events.some(e => e.runId === peer.runId && e.kind === 'reply' && e.text === 'peer delivered')).toBeTrue();
    h.write.resolve();
    await h.f.idle();
    expect(first.current()).toMatchObject({status,review:true});
    expect(first.current().draining).toBeUndefined();
    expect(first.current().verified).toBeUndefined();
    expect(h.view().events.some(e => e.runId === first.runId && e.kind === 'reply')).toBeFalse();
    expect(h.receipts).toEqual([]);
    expect(h.attempts).toBe(1);
    expect(h.writes).toHaveLength(1);
    expect(() => h.apply(h.control(first.current(),'resume'))).toThrow();
    expect(() => h.apply(h.control(first.current(),'replace','different request'))).toThrow();

    const reconcile = h.control(first.current(),'reconcile');
    h.apply(reconcile);
    h.apply(reconcile);
    expect(first.current().status).toBe(status);
    expect(first.current().review).toBeUndefined();
    expect(h.attempts).toBe(1);
    if (stop === 'cancel') {
      expect(() => h.apply(h.control(first.current(),'resume'))).toThrow();
    } else {
      const resume = h.control(first.current(),'resume');
      h.apply(resume);
      h.apply(resume);
      await h.f.idle();
      expect(h.attempts).toBe(2);
      expect(h.receipts[0]?.ok).toBeFalse();
      expect(h.writes).toHaveLength(1);
    }
    expect(peer.current().status).toBe('answered');
  });
}

test('a process crash retires the live run and fences both legacy and chat retries until reconciliation', async () => {
  using h = setup();
  const first = h.start('store');
  await until(() => h.writes.length === 1);
  const before = first.current();
  h.f.crash();
  h.write.resolve();
  await Bun.sleep(0);
  expect(first.current()).toMatchObject({status:'blocked',review:true});
  expect(first.current().draining).toBeUndefined();
  expect(h.attempts).toBe(1);
  h.f.handle(first.op);
  expect(h.attempts).toBe(1);
  for (const chat of [true,undefined] as const) {
    const retry = h.f.send('resume',{projectId:before.projectId,access:'auto',chat,resume:first.runId});
    expect(() => h.f.handle(retry)).toThrow();
  }
  expect(() => h.apply(h.control(first.current(),'resume'))).toThrow();
  expect(() => h.apply(h.control(first.current(),'append','keep going'))).toThrow();
  h.apply(h.control(first.current(),'reconcile'));
  expect(first.current().review).toBeUndefined();
  expect(h.attempts).toBe(1);
  const resume = h.control(first.current(),'resume');
  h.apply(resume);
  await h.f.idle();
  h.apply(resume);
  expect(h.attempts).toBe(2);
  expect(first.current().runId).not.toBe(first.runId);
  expect(h.receipts).toHaveLength(1);
  expect(h.receipts[0]?.ok).toBeFalse();
  expect(h.writes).toHaveLength(1);
});

test('an unclassified exception after write dispatch cannot become a negative receipt or a successful reply', async () => {
  using h = setup({lost:true});
  h.write.resolve();
  const first = h.start('store');
  await h.f.idle();
  expect(first.current()).toMatchObject({status:'blocked',review:true});
  expect(h.receipts).toHaveLength(0);
  expect(JSON.stringify(h.view())).not.toContain('private connection details');
  h.apply(h.control(first.current(),'reconcile'));
  h.apply(h.control(first.current(),'resume'));
  await h.f.idle();
  expect(h.receipts[0]?.ok).toBeFalse();
  expect(h.attempts).toBe(2);
  expect(h.writes).toHaveLength(1);
});

test('a crash after a durable write receipt needs no new write, even if the model reply was lost', async () => {
  using h = setup({holdReply:true});
  h.write.resolve();
  const first = h.start('store');
  await until(() => h.receipts.length === 1);
  h.f.crash();
  h.sibling.resolve();
  await Bun.sleep(0);
  expect(first.current().status).toBe('blocked');
  expect(first.current().review).toBeUndefined();
  expect(h.view().events.some(e => e.kind === 'reply')).toBeFalse();
  h.apply(h.control(first.current(),'resume'));
  await h.f.idle();
  expect(h.attempts).toBe(2);
  expect(h.writes).toHaveLength(1);
  expect(h.receipts[1]).toMatchObject({ok:true,replayed:true});
  expect(h.receipts[1]?.value).toBeUndefined();
  expect(first.current().status).toBe('answered');
});

test('topic, project, group, attempt, version and approval ticket cannot be substituted independently', async () => {
  using h = setup({confirm:true});
  const first = h.start('first request');
  await until(() => !!first.current().pending);
  const second = h.start('second request');
  await until(() => !!second.current().pending);
  const a = first.current(), b = second.current();
  const pause = h.control(a,'pause');
  const otherTopic = randomUUID();
  const otherProject = h.f.projects[1]!.id;
  for (const mutation of [
    {topicId:otherTopic,revision:0}, {projectId:otherProject}, {groupId:b.id},
    {runId:b.runId}, {version:a.version+1},
  ]) expect(() => h.apply({...pause,...mutation})).toThrow();

  const answer = (g:NativeGroup) => ({
    type:'answer' as const,...h.change(g),ticket:g.pending!.ticket,answer:true,
  });
  expect(() => h.apply({...answer(a),ticket:b.pending!.ticket})).toThrow();
  expect(() => h.apply({...answer(a),projectId:otherProject})).toThrow();
  expect(() => h.apply({...h.change(a),type:'cancel',projectId:otherProject})).toThrow();
  expect(first.current().pending?.ticket).toBe(a.pending!.ticket);
  expect(second.current().pending?.ticket).toBe(b.pending!.ticket);
  h.apply(pause);
  expect(() => h.apply({...pause,action:'resume' as const})).toThrow();
  expect(() => h.apply(answer(a))).toThrow();
  expect(h.writes).toHaveLength(0);
  // An unanswered approval never dispatched a write and needs no external review.
  expect(first.current().review).toBeUndefined();
  expect(first.current().status).toBe('paused');
  const decision = answer(b);
  h.apply(decision);
  h.apply(decision);
  await until(() => h.writes.length === 1);
  h.write.resolve();
  await h.f.idle();
  expect(h.writes).toHaveLength(1);
  expect(second.current().status).toBe('answered');
  expect(first.current().status).toBe('paused');
  const stale = {...h.control(first.current(),'resume'),version:a.version};
  expect(() => h.apply(stale)).toThrow();
});

test('a correction that overlaps a native tool restarts a full-access turn and still holds a restricted one', async () => {
  for (const engineAccess of ['full','restricted'] as const) {
    const gate = Promise.withResolvers<void>();
    const prompts: ReturnType<typeof prompt>[] = [];
    const f = fixture({quota:() => 'available',async run(call) {
      prompts.push(prompt(call));
      if (prompts.length > 1) return {text:'inspected first'};
      call.onNativeTool?.('Write');
      await gate.promise;
      return {text:'superseded answer'};
    }},[],{version:2});
    try {
      const sent = f.handle(f.send('write an example',{chat:true,engineAccess,access:'auto'}));
      await until(() => prompts.length === 1);
      const group = sent.groups![0]!;
      f.handle({...f.change(sent),type:'control',chat:true,groupId:group.id,runId:group.runId,
        version:group.version,action:'append',text:'only inspect'});
      gate.resolve();
      await f.idle();
      const view = f.handle({type:'view',topicId:f.topicId,chat:true});
      // The stale reply is never delivered in either mode.
      expect(view.events.some(e => e.kind === 'reply' && e.text === 'superseded answer')).toBeFalse();
      if (engineAccess === 'full') {
        // The owner is not asked to acknowledge anything. The next thread
        // is told that the place may already have changed.
        expect(view.groups?.[0]).toMatchObject({id:group.id,status:'answered',summary:'inspected first'});
        expect(view.groups?.[0]?.review).toBeUndefined();
        expect(prompts).toHaveLength(2);
        expect(prompts[0].priorNativeToolsObserved).toBeUndefined();
        expect(prompts[1]).toMatchObject({priorNativeToolsObserved:true,additions:['only inspect']});
      } else {
        expect(view.groups?.[0]).toMatchObject({id:group.id,status:'blocked',review:true});
        expect(view.events.some(e => e.kind === 'reply')).toBeFalse();
        expect(prompts).toHaveLength(1);
      }
    } finally {
      gate.resolve();
      f.close();
    }
  }
});

test('a correction accepted after approval but before dispatch invalidates the pending write', async () => {
  using h = setup({confirm:true});
  const first = h.start('store');
  await until(() => !!first.current().pending);
  const pending = first.current();
  const approval = {type:'answer' as const,...h.change(pending),ticket:pending.pending!.ticket,answer:true};
  // Both messages arrive before the tool can continue its awaited approval.
  h.apply(approval);
  h.apply(h.control(first.current(),'append','取消该写入'));
  h.write.resolve();
  await h.f.idle();
  h.apply(approval);
  expect(h.attempts).toBe(1);
  expect(h.writes).toHaveLength(0);
  expect(h.receipts[0]?.ok).toBeFalse();
  expect(first.current().review).toBeUndefined();
  expect(first.current().status).toBe('answered');
});
