import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClientToAgentEventSchema, type NativeOperation } from '@trine/core';
import { generateKeyPair, openJson, sodiumReady } from '@trine/core/crypto';
import { loadAgentConfig } from '@trine/agent/src/app/config.ts';
import { superAgentFactory } from '@trine/agent/src/super-agent/startup.ts';
import { MemoryDocStore, MemoryKv } from './adapters.ts';
import { TrineClient } from './client.ts';
import { ensureIdentity } from './identity.ts';
import { KV_PEER } from './storage.ts';
import { SuperWorkspace } from './super-agent.ts';
import { FakeClock, FakeSocketFactory, flushMicrotasks, sealA2c, type A2cBody } from './test-utils.ts';

test.each([1,2])('grant v%i: paired clients share state, approve one mutation and recover it without queued writes',async version => {
  await sodiumReady();
  const agent = generateKeyPair();
  const home = mkdtempSync(join(tmpdir(),'synthetic-paired-'));
  const path = join(home,'grant.json');
  const config = loadAgentConfig(['--server','http://localhost','--home',home],{TRINE_SUPER_NATIVE:path});
  const controller = {engine:'codex',model:'synthetic'} as const;
  const api = superAgentFactory(home,{})(() => 1);
  const clients: TrineClient[] = [];
  try {
    writeFileSync(path,JSON.stringify({version,pairedAccess:true,engines:[controller]}),{mode:0o600});
    let modelCalls = 0;
    api.installNative({
      config,machine:'synthetic',available:() => false,
      router:{async nativeTask() { throw Error('unexpected delegation'); }},
      engine:{quota:() => 'unknown',async run(call) {
        call.bind(call.sessionId ?? crypto.randomUUID());
        const {challenge,untrustedReceipt} = JSON.parse(call.prompt.split('\n').at(-1)!);
        modelCalls++;
        return {text:untrustedReceipt ? 'Created ' + untrustedReceipt.value.title :
          JSON.stringify({trine:{challenge,id:'p',tool:'project_create',args:{title:'Orbit'}}})};
      }},
    });
    async function device(tag: string) {
      const kv = new MemoryKv();
      const identity = ensureIdentity(kv,() => tag);
      const sender = {deviceId:identity.deviceId,boxPubKey:identity.box.publicKey,signPubKey:identity.sign.publicKey,pairedAt:1};
      const sockets = new FakeSocketFactory();
      const clock = new FakeClock();
      kv.set(KV_PEER,JSON.stringify({v:1,serverUrl:'http://localhost',machines:{
        synthetic:{agentBoxPubKey:agent.publicKey,pairedAt:1,outSeq:{},inCursors:{},sessions:{}},
      }}));
      const client = await TrineClient.create({
        kv,docs:new MemoryDocStore(),clock,createSocket:sockets.create,uuid:() => crypto.randomUUID(),
        fetchImpl:(async (input: unknown) => String(input).includes('/auth/challenge')
          ? Response.json({challenge:'c',expiresAt:1}) : Response.json({token:'synthetic',expiresAt:9e15})) as typeof fetch,
      });
      clients.push(client);
      client.start();
      await flushMicrotasks(12);
      const socket = sockets.last;
      socket.emitOpen();
      socket.emitMessage({type:'sync.done',machineId:'synthetic',upTo:0});
      socket.emitMessage({type:'machine.status',machineId:'synthetic',online:true,lastSeenAt:1});
      let seq = 0, index = 0;
      const publish = (body:A2cBody) => socket.emitMessage(sealA2c(body,++seq,
        {agentSecretKey:agent.secretKey,clientPublicKey:sender.boxPubKey},'synthetic',sender.deviceId));
      const capabilities = {...api.capability()!};
      if (tag === 'b') delete capabilities.nativeReworkNotice; // legacy machine snapshot
      publish({type:'machine.info',info:{name:'Synthetic',platform:'test',osVersion:'1',agentVersion:'1',
        claudeVersion:'1',activeSessionCount:0,superAgent:capabilities}});
      const ws = new SuperWorkspace(client,'synthetic');
      async function exchange<T>(promise: Promise<T>) {
        let done = false;
        const result = promise.finally(() => { done = true; });
        for (let n = 0; !done && n < 20; n++) {
          await flushMicrotasks(12);
          while (index < socket.sentFrames.length) {
            const frame = socket.sentFrames[index++]!;
            if (frame.type !== 'relay') continue;
            expect(JSON.stringify(frame)).not.toContain('Orbit');
            const event = ClientToAgentEventSchema.parse(openJson(frame,sender.boxPubKey,agent.secretKey));
            if (!event.type.startsWith('super.')) continue;
            const response = api.handle(event as Parameters<typeof api.handle>[0],sender);
            if (!response) throw Error('No authenticated reply');
            publish(response);
          }
        }
        if (!done) throw Error('No matching reply');
        return result;
      }
      return {exchange,ws,socket};
    }
    const a = await device('a'), b = await device('b');
    await a.exchange(a.ws.refresh());
    const topicId = (await a.exchange(a.ws.command({type:'conversation.create',title:'Example'})))!;
    await b.exchange(b.ws.refresh(topicId));
    expect(a.ws.nativeChat).toBe(version === 2);
    expect(a.ws.nativeReworkNotice).toBe(version === 2);
    expect(b.ws.nativeReworkNotice).toBeFalse();
    const chat = a.ws.nativeChat ? {chat:true as const} : {};
    const send: NativeOperation = {type:'send',topicId,revision:0,commandId:crypto.randomUUID(),expires:Date.now()+30000,
      ...chat,...(chat.chat && {autoProject:true,autoController:true,engineAccess:'restricted'}),
      text:'Create Orbit',workers:[],access:'confirm',controller};
    const first = await a.exchange(a.ws.native(send));
    const view = {type:'view',topicId,...(chat.chat ? chat : {latest:true as const})} as const;
    if (chat.chat) {
      expect(first.chat?.engineAccess).toBe('full');
      expect(first.run?.engineAccess).toBe('restricted');
    }
    const other = await b.exchange(b.ws.native(view));
    expect(other.run?.id).toBe(first.run?.id);
    expect(other.run?.pending?.question).toContain('Orbit');
    await b.exchange(b.ws.native({type:'answer',topicId,...chat,revision:other.revision,commandId:crypto.randomUUID(),
      expires:Date.now()+30000,runId:other.run!.id,ticket:other.run!.pending!.ticket,answer:true}));
    await flushMicrotasks(20);
    const result = await a.exchange(a.ws.native(send));
    expect(result.projectId).toBeDefined();
    expect(result.events.at(-1)?.text).toBe('Created Orbit');
    expect(result.projects).toHaveLength(1);
    const lookup = {type:'view',topicId,...chat,lookup:send.commandId} as const;
    const status = await a.exchange(a.ws.native(lookup));
    expect(status.delivery).toMatchObject({commandId:send.commandId,runId:first.run!.id,projectId:result.projectId});
    expect((await b.exchange(b.ws.native(lookup))).delivery?.runId).toBeUndefined();
    expect(modelCalls).toBe(2);
    const cached = await b.exchange(b.ws.native(view));
    expect(cached).toEqual(result);
    expect(await b.exchange(b.ws.native(view))).toBe(cached);
    const latest = b.socket.sentFrames.filter(f => f.type === 'relay').at(-1)!;
    expect(openJson(latest,clients[1]!.publicKeys.box,agent.secretKey))
      .toMatchObject({known:expect.stringMatching(/^[a-f0-9]{64}$/)});
    const inspection = await b.exchange(b.ws.native({type:'view',topicId,...chat,projectId:result.projectId,
      library:{tasksAt:0,notesAt:0,query:'synthetic'}}));
    expect(inspection.library).toMatchObject({title:'Orbit',revision:1,tasks:[],notes:[]});
    expect(modelCalls).toBe(2);
    a.socket.emitClose();
    const before = a.socket.sentFrames.length;
    await expect(a.ws.native(send)).rejects.toThrow();
    expect(a.socket.sentFrames.length).toBe(before);
  } finally {
    for (const client of clients) client.stop();
    api.close();
    rmSync(home,{recursive:true});
  }
});
