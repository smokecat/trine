import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeViewSchema, type NativeOperation, type NativeView } from '@trine/core';
import { NativeController, NativePolicySchema, type NativePolicy } from './native-controller.ts';
import type { NativeEngine, NativeEngineCall } from './native-engine.ts';
import type { NativeTool } from './native-tool.ts';

export const codex = {engine:'codex',model:'synthetic',effort:'high'} as const;
export function prompt(call: NativeEngineCall) {
  return JSON.parse(call.prompt.split('\n').at(-1)!);
}
export function tool(call: NativeEngineCall, id: string, tool: string, args: unknown = {}) {
  return {text:JSON.stringify({trine:{challenge:prompt(call).challenge,id,tool,args}})};
}
export async function until(test: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await Bun.sleep(5);
  }
  throw Error('Timed out waiting for controller');
}

type Send = Extract<NativeOperation,{type:'send'}>;
export function fixture(engine: NativeEngine, tools: NativeTool[] = [], policy: Partial<NativePolicy> = {}) {
  const home = mkdtempSync(join(tmpdir(),'native-turn-'));
  const file = join(home,'fixture.sqlite');
  const topicId = randomUUID();
  const projects = [{id:randomUUID(),title:'Synthetic'}, {id:randomUUID(),title:'Example'}];
  let now = 1000000;
  let enabled = true;
  const options = {
    policy:NativePolicySchema.parse({version:1,pairedAccess:true,engines:[codex],...policy}),
    engine,tools,projects:() => projects,revision:() => 1,enabled:() => enabled,now:() => now,
  };
  let db = new Database(file);
  let service = new NativeController(db,options);
  const handle = (op: NativeOperation, owner = 'desktop', valid = () => true) =>
    NativeViewSchema.parse(service.handle(op,owner,valid));
  const view = (projectId?: string, topic: string = topicId) => handle({type:'view',topicId:topic,projectId},'phone');
  const change = (view: NativeView) => ({
    topicId:view.topicId,projectId:view.projectId,revision:view.revision,commandId:randomUUID(),expires:now+30000,
  });
  const send = (text: string, fields: Partial<Send> = {}): Send => ({
    ...change(view(fields.projectId,fields.topicId)),type:'send',text,controller:codex,access:'confirm',workers:[],...fields,
  });
  return {
    topicId,projects,handle,view,send,change,get service() { return service; },
    tick(delta = 0) { now += delta; service.tick(); },
    setEnabled(value: boolean) { enabled = value; service.tick(); },
    get db() { return db; },
    crash() {
      // Restore exactly the committed pages from before the graceful close.
      const pages = db.serialize();
      service.close();
      db.close();
      db = Database.deserialize(pages);
      service = new NativeController(db,options);
    },
    restart() { service.close(); db.close(); db = new Database(file); service = new NativeController(db,options); },
    async idle() { await until(() => !service.busy); },
    close() { service.close(); db.close(); rmSync(home,{recursive:true}); },
  };
}
