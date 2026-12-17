import { expect, jest, test } from 'bun:test';
import '@/lib/dom-test-env.ts';
import { Database } from 'bun:sqlite';
import { ClientToAgentEventSchema, type NativeOperation } from '@trine/core';
import { generateKeyPair, openJson, sodiumReady } from '@trine/core/crypto';
import { diagnostic, NativeController, NativePolicySchema } from '@trine/agent/src/super-agent/native-controller.ts';
import { digest } from '@trine/agent/src/super-agent/native-ledger.ts';
import { MemoryDocStore, MemoryKv, systemClock } from '@/lib/adapters.ts';
import { TrineClient } from '@/lib/client.ts';
import { ensureIdentity } from '@/lib/identity.ts';
import { KV_PEER } from '@/lib/storage.ts';
import { SuperWorkspace } from '@/lib/super-agent.ts';
import { FakeSocketFactory, flushMicrotasks, sealA2c, type A2cBody } from '@/lib/test-utils.ts';

const {act} = await import('react');
const {createRoot} = await import('react-dom/client');
const {default:NativePanel} = await import('./NativePanel.tsx');

const model = {engine:'codex',model:'synthetic'} as const;
const uuid = () => crypto.randomUUID();
const tick = (ms:number) => act(async () => { jest.advanceTimersByTime(ms); });

async function click(button:HTMLElement) {
  expect(button.closest('[aria-hidden=true],details:not([open]) > :not(summary)')).toBeNull();
  await act(async () => button.click());
}

function resume() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')).find(b => b.textContent === '继续')!;
}

// Simulate negotiation and the engine. Snapshot the real controller's reply
// when the request arrives, then deliver it separately through a fake socket.
function setup() {
  jest.useFakeTimers();
  const original = Object.getOwnPropertyDescriptor(document,'visibilityState');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const db = new Database(':memory:');
  let calls = 0, filling = false, allowed = true;
  const controller = new NativeController(db,{
    policy:NativePolicySchema.parse({version:2,pairedAccess:true,engines:[model],engineAccess:'restricted'}),
    projects:() => [],tools:[],enabled:() => allowed,
    engine:{quota:() => 'available',async run(call) {
      if (filling) return {text:'done'};
      calls++;
      return {text:await call.ask('synthetic question')};
    }},
  });
  let client:TrineClient | undefined;
  async function mount(older:boolean) {
    const topicId = uuid(), token = uuid(), epoch = uuid();
    const command = () => ({topicId,chat:true as const,commandId:uuid(),expires:Date.now()+30000});
    const peer = (op:NativeOperation) => controller.handle(op,'peer',() => true);
    const initial = peer({...command(),type:'send',revision:0,controller:model,access:'read',workers:[],text:'target'});
    const groupId = initial.groups![0]!.id;
    const view = () => peer({type:'view',topicId,chat:true,groupId});
    function control(action:'pause'|'resume') {
      const {groups,revision} = view();
      const {id,runId,version} = groups!.find(g => g.title === 'target')!;
      return peer({...command(),type:'control',action,groupId:id,runId,version,revision});
    }
    control('pause');
    await flushMicrotasks(12);
    expect(view().groups![0]).toMatchObject({status:'paused',version:2});
    if (older) {
      filling = true;
      for (let i = 0; i < 24; i++) {
        peer({...command(),type:'send',revision:view().revision,controller:model,access:'read',workers:[],text:'other '+i});
        await flushMicrotasks(12);
      }
      filling = false;
    }
    const agent = generateKeyPair(), sockets = new FakeSocketFactory(), kv = new MemoryKv();
    const identity = ensureIdentity(kv,uuid);
    const machine = 'synthetic';
    kv.set(KV_PEER,JSON.stringify({v:1,serverUrl:'http://localhost',machines:{
      [machine]:{agentBoxPubKey:agent.publicKey,pairedAt:1,outSeq:{},inCursors:{},sessions:{}},
    }}));
    const device = client = await TrineClient.create({
      kv,docs:new MemoryDocStore(),clock:systemClock,createSocket:sockets.create,uuid,
      fetchImpl:(async (input:unknown) => Response.json(String(input).includes('/auth/challenge')
        ? {challenge:'test',expiresAt:1} : {token:'test',expiresAt:9e15})) as typeof fetch,
    });
    device.start();
    await flushMicrotasks(12);
    const socket = sockets.last;
    socket.emitOpen();
    let seq = 0, index = 0;
    const synced = () => socket.emitMessage({type:'sync.done',machineId:machine,upTo:seq});
    synced();
    socket.emitMessage({type:'machine.status',machineId:machine,online:true,lastSeenAt:1});
    const publish = (body:A2cBody) => socket.emitMessage(sealA2c(body,++seq,
      {agentSecretKey:agent.secretKey,clientPublicKey:identity.box.publicKey},machine,identity.deviceId,Date.now()));
    publish({type:'machine.info',info:{name:'Test',platform:'test',osVersion:'1',agentVersion:'1',
      claudeVersion:'1',activeSessionCount:0,superAgent:{version:1,enabled:true,nativeController:true,nativeChat:true}}});
    const api = new SuperWorkspace(device,machine);
    const reads:NativeOperation[] = [], writes:NativeOperation[] = [], errors:string[] = [];
    const replies:A2cBody[] = [];
    function pump() {
      const frames = socket.sentFrames;
      while (index < frames.length) {
        const frame = frames[index++]!;
        if (frame.type === 'sync.request') synced();
        if (frame.type !== 'relay') continue;
        const e = ClientToAgentEventSchema.parse(openJson(frame,identity.box.publicKey,agent.secretKey));
        if (e.type === 'super.open.request') {
          publish({type:'super.open.response',reqId:e.reqId,version:1,enabled:true,token,epoch,revision:1,cursor:0});
          continue;
        }
        if (e.type !== 'super.native.request') throw Error('Unexpected request '+e.type);
        expect([e.epoch,e.token,e.settingsRevision]).toEqual([epoch,token,1]);
        const {operation,reqId} = e;
        const base = {type:'super.native.response' as const,reqId,epoch};
        if (operation.type !== 'view') writes.push(operation);
        else reads.push(operation);
        try {
          const next = controller.handle(operation,identity.deviceId,() => true);
          const stamp = operation.type === 'view' ? digest(next) : undefined;
          replies.push({...base,digest:stamp,...(!stamp || stamp !== e.known ? {view:next} : {})});
        } catch (cause) {
          const error = diagnostic(cause);
          errors.push(error);
          replies.push({...base,error});
        }
      }
    }
    async function deliver(index = 0) {
      pump();
      const [body] = replies.splice(index,1);
      if (!body) throw Error('Missing reply');
      await act(async () => publish(body));
      pump();
    }
    async function visibility(value:DocumentVisibilityState) {
      Object.defineProperty(document,'visibilityState',{value,configurable:true});
      device.setHidden(value === 'hidden');
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      pump();
    }
    const opened = api.refresh();
    pump();
    await opened;
    await act(async () => root.render(<NativePanel machineId={machine} topicId={topicId}
      session={{current:api}} page={{drafts:{},offsets:{}}} busy={false} create={() => {}}/>));
    pump();
    async function open() {
      const groups = host.querySelector<HTMLDetailsElement>('.nc-groups')!;
      if (!groups.open) await click(groups.querySelector('summary')!);
      expect(groups.open).toBeTrue();
      const find = (label:string) => Array.from(groups.querySelectorAll('button')).find(b => b.textContent?.includes(label));
      if (older && !find('target')) {
        await click(find('更早任务组')!);
        await deliver();
      }
      await click(find('target')!);
      pump();
    }
    return {open,control,view,visibility,pump,deliver,replies,reads,writes,errors,host,
      allow(value:boolean) { allowed = value; },get calls() {return calls;}};
  }
  async function close() {
    await act(async () => root.unmount());
    host.remove();
    client?.stop();
    controller.close();
    await flushMicrotasks(12);
    db.close();
    if (original) Object.defineProperty(document,'visibilityState',original);
    else Reflect.deleteProperty(document,'visibilityState');
    jest.useRealTimers();
  }
  return {mount,close};
}

async function exercise(run:(h:Awaited<ReturnType<ReturnType<typeof setup>['mount']>>) => Promise<void>,older = false) {
  await sodiumReady();
  const fixture = setup();
  try { await run(await fixture.mount(older)); } finally { await fixture.close(); }
}

test('a page captured before hiding cannot authorize resume after returning',() => exercise(async h => {
  await h.deliver();
  await h.open();
  expect(resume().disabled).toBeFalse();
  await tick(4000);
  h.pump();
  expect(h.replies).toHaveLength(1);
  expect(resume().disabled).toBeTrue();
  await h.visibility('hidden');
  h.control('resume');
  h.control('pause');
  await h.visibility('visible');
  await h.deliver();
  await tick(180);
  const enabled = !resume().disabled;
  await click(resume());
  h.pump();
  if (h.writes.length) await h.deliver();
  expect({enabled,writes:h.writes.length,errors:h.errors,calls:h.calls,
    unknown:document.body.textContent!.includes('控制回执未确认')})
    .toEqual({enabled:false,writes:0,errors:[],calls:2,unknown:false});
  await h.deliver();
  const latest = h.view().groups![0]!;
  expect(latest.version).toBe(4);
  expect(resume().disabled).toBeFalse();
  await click(resume());
  await h.deliver();
  expect(h.writes).toHaveLength(1);
  expect(h.writes[0]).toMatchObject({type:'control',action:'resume',runId:latest.runId,version:4});
  expect(h.calls).toBe(3);
  expect(h.errors).toEqual([]);
  expect(h.view().groups![0]!.status).toBe('waiting');
}));

test('initial page from a previous foreground cannot open a four-second action window',() => exercise(async h => {
  await h.visibility('hidden');
  h.control('resume');
  h.control('pause');
  await h.visibility('visible');
  await h.deliver();
  if (h.host.querySelector('.nc-groups')) await h.open();
  const enabled = () => resume()?.disabled === false;
  const first = enabled();
  await tick(3999);
  const last = enabled();
  await tick(1);
  expect([first,last,enabled()]).toEqual([false,false,false]);
  await h.deliver();
  if (!resume()) await h.open();
  expect(resume().disabled).toBeFalse();
  expect(document.querySelector('.nc-detail')?.textContent).toContain('版本 4');
  expect(h.writes).toEqual([]);
}));

test('repeated foreground events coalesce behind one slow off-page read',() => exercise(async h => {
  await h.deliver();
  await h.open();
  expect(h.replies).toHaveLength(1);
  for (let i = 0; i < 5; i++) {
    await h.visibility('hidden');
    await tick(900);
    await h.visibility('visible');
    // Keep detail replies outstanding, but let any new front page through.
    const last = h.reads.at(-1);
    if (last?.type === 'view' && !last.groupId) await h.deliver(h.replies.length-1);
    await tick(900);
  }
  h.pump();
  expect(h.replies).toHaveLength(1);
  expect(h.reads).toHaveLength(3); // front, older list, one detail
  await h.deliver();
  expect(resume()?.disabled).not.toBeFalse();
  await h.deliver();
  expect(resume()?.disabled).not.toBeFalse();
  await h.deliver();
  expect(h.reads).toHaveLength(5);
  expect(resume().disabled).toBeFalse();
  await tick(3999);
  expect(resume().disabled).toBeFalse();
  await tick(1);
  expect(resume().disabled).toBeTrue();
  expect(h.writes).toEqual([]);
},true));

for (const older of [false,true]) {
  test((older ? 'detail' : 'page')+' timeout drains a foreground recheck, late replies cannot undo a retry',() => exercise(async h => {
    await h.deliver();
    await h.open();
    if (older) await h.deliver();
    expect(resume().disabled).toBeFalse();
    await tick(4000);
    h.pump();
    if (older) await h.deliver();
    await h.visibility('hidden');
    h.control('resume');
    h.control('pause');
    await h.visibility('visible');
    await tick(9999);
    h.pump();
    expect(h.replies).toHaveLength(1);
    expect(resume().disabled).toBeTrue();
    await tick(1);
    h.pump();
    expect(h.replies).toHaveLength(2); // timed-out reply and fresh page
    await h.deliver();
    expect(resume().disabled).toBeTrue();
    if (older) await h.deliver();
    // Also lose the fresh response. Only a successful subsequent read
    // can release the lock, including when the page is a digest hit.
    await tick(10000);
    expect(document.body.textContent).toContain('读取失败');
    expect(resume().disabled).toBeTrue();
    await click(resume());
    await tick(4000);
    await h.deliver(1);
    if (older) await h.deliver(1);
    expect(resume().disabled).toBeFalse();
    await h.deliver();
    expect(document.querySelector('.nc-detail')?.textContent).toContain('版本 4');
    expect(h.writes).toEqual([]);
  },older));
}

test('manual refresh after closing the sheet replaces a slow detail without clicking through the overlay',() => exercise(async h => {
  await h.deliver();
  await h.open();
  await h.deliver();
  expect(resume().disabled).toBeFalse();
  await tick(4000);
  await h.deliver();
  expect(resume().disabled).toBeTrue();
  h.control('resume');
  h.control('pause');
  await flushMicrotasks(12);
  const refresh = h.host.querySelector<HTMLButtonElement>('[aria-label=刷新主控]')!;
  expect(refresh.closest('[aria-hidden=true]')).not.toBeNull();
  await click(document.querySelector('[role=dialog] [data-slot=sheet-close]')!);
  expect(document.querySelector('[role=dialog]')).toBeNull();
  await click(refresh);
  await h.open();
  expect(resume()?.disabled).not.toBeFalse();
  await h.deliver(1);
  await h.deliver(1);
  await h.deliver(); // old detail, after the reopened sheet has fresh data
  expect(document.querySelector('.nc-detail')?.textContent).toContain('版本 4');
  expect(resume().disabled).toBeFalse();
  await click(resume());
  await h.deliver();
  expect(h.writes).toHaveLength(1);
  expect(h.writes[0]).toMatchObject({type:'control',action:'resume',version:4});
  expect(h.errors).toEqual([]);
},true));

test('a foreground read denied by the controller keeps actions locked through late delivery',() => exercise(async h => {
  await h.deliver();
  await h.open();
  await tick(4000);
  h.pump();
  await h.visibility('hidden');
  await h.deliver();
  await tick(8000);
  expect(h.reads).toHaveLength(2);
  h.allow(false);
  await h.visibility('visible');
  await h.deliver();
  expect(h.errors).toEqual(['主控授权已失效']);
  expect(document.body.textContent).toContain('话题读取失败');
  expect(resume().disabled).toBeTrue();
  await click(resume());
  h.allow(true);
  await tick(4000);
  await h.deliver();
  expect(resume().disabled).toBeFalse();
  expect(h.writes).toEqual([]);
}));

test('foreground during a lost mutation waits for the post, checks its receipt and never repeats it',() => exercise(async h => {
  await h.deliver();
  await h.open();
  await click(resume());
  h.pump();
  expect(h.calls).toBe(2);
  await h.visibility('hidden');
  await h.visibility('visible');
  await tick(9999);
  h.pump();
  expect(h.reads).toHaveLength(1);
  expect(resume().disabled).toBeTrue();
  await tick(1);
  h.pump();
  expect(document.body.textContent).toContain('控制回执未确认');
  expect(h.reads).toHaveLength(3); // initial page, receipt and foreground page
  expect(h.reads).toContainEqual(expect.objectContaining({lookup:(h.writes[0] as {commandId:string}).commandId}));
  await h.deliver(); // expired mutation reply
  expect(document.body.textContent).toContain('控制回执未确认');
  await h.deliver();
  await h.deliver();
  expect(document.body.textContent).toContain('已查到回执');
  await tick(4000);
  await h.deliver();
  expect(h.writes).toHaveLength(1);
  expect(h.calls).toBe(2);
  expect(h.errors).toEqual([]);
}));
