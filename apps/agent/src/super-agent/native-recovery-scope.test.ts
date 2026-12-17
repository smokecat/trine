import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { NATIVE_RECOVERY_BLOCKED, NATIVE_REWORK_BLOCKED, NativeViewSchema, type NativeGroup, type NativeOperation } from '@trine/core';
import { NativeController, NativePolicySchema } from './native-controller.ts';
import { codex, prompt, tool, until } from './native-controller.fixture.ts';
import type { NativeEngine, NativeEngineCall } from './native-engine.ts';
import { NativeProjects } from './native-project.ts';
import { NativeToolError } from './native-tool.ts';
import { digest } from './native-ledger.ts';

type Reader = 'both'|'context'|'missing'|'invalid'|'stale'|'revision'|'split'|'badContext'|'badRevision'|'throw'|'throwOnce';
function fixture(reader:Reader = 'both',confirmEdit = false) {
  let db = new Database(':memory:');
  let snapshot:ReturnType<Database['serialize']> | undefined;
  let projects:NativeProjects;
  const topicId = randomUUID();
  const state = {valid:true,calls:0,writes:0,capture:false,reader,afterEdit:undefined as Reader|undefined,
    edits:0,memoryRuns:0,afterMemory:undefined as (() => void)|undefined,readFault:undefined as Error|undefined,
    promptDrift:false,failAfterSave:false,resume:undefined as NativeEngine['run']|undefined,
    inputs:[] as {userRequest:string;untrustedProject?:{revision:number}}[]};
  function open(changed = false) {
    function checkReader() {
      if (!state.readFault) return;
      const error = state.readFault;
      state.readFault = undefined;
      throw error;
    }
    projects = new NativeProjects(db,{},{});
    const tools = projects.tools();
    tools.push({name:'save',description:'',effect:'write',run:() => ++state.writes});
    for (const t of tools.filter(t => ['project_create','project_edit','save','memory_save'].includes(t.name))) {
      const run = t.run;
      t.run = (args,scope) => {
        if (t.name === 'memory_save') state.memoryRuns++;
        if (t.name === 'project_edit') state.edits++;
        const result = run(args,scope);
        if (t.name === 'memory_save') state.afterMemory?.();
        if (t.name === 'project_edit' && state.afterEdit) state.reader = state.afterEdit;
        if (t.name === 'save' && state.failAfterSave) state.reader = 'throwOnce';
        // Real project transaction committed, controller hasn't received its result.
        if (state.capture) snapshot = db.serialize();
        return result;
      };
    }
    return new NativeController(db,{
      policy:NativePolicySchema.parse({version:2,pairedAccess:true,engines:[codex],
        confirm:changed ? ['write'] : confirmEdit ? ['project_edit'] : []}),
      enabled:() => true,tools,projects:() => projects.list(),
      revision:['context','missing'].includes(state.reader) ? undefined : id => {
        checkReader();
        if (state.reader === 'throwOnce') { state.reader = 'both'; throw Error('offline'); }
        if (state.reader === 'throw') throw Error('offline');
        if (state.reader === 'invalid') return 0;
        if (state.reader === 'badRevision') return Number.NaN;
        return state.reader === 'stale' || state.reader === 'split' ? 1 : projects.project(id).revision;
      },
      context:['revision','stale','invalid','missing'].includes(state.reader) ? undefined : (id,text) => {
        checkReader();
        const ctx = projects.context(id,text);
        if (state.reader === 'badContext') return {...ctx,revision:0};
        if (state.promptDrift && text) return {...ctx,revision:ctx.revision+1};
        return ctx;
      },
      engine:{quota:() => 'available',async run(call) {
        const {userRequest:name,untrustedReceipt:r} = prompt(call);
        state.inputs.push(prompt(call));
        state.calls++;
        if (name === 'hold' && state.resume) return state.resume(call);
        if (name === 'quote') return {text:NATIVE_REWORK_BLOCKED+'quoted'};
        if (r || name === 'fill') return {text:'done'};
        if (name === 'remember') return tool(call,'note'+state.calls,'memory_save',
          {kind:'note',title:'marker',text:'saved once',source:'fixture'});
        if (name === 'other') return tool(call,'new','project_create',{title:'other'});
        if (name === 'hold') return tool(call,'wait','ask',{question:'hold?'});
        if (name === 'aliases') return tool(call,'edit','project_edit',{aliases:['changed'],revision:1});
        return tool(call,'call'+state.calls,name,name === 'project_edit' ? {title:'edited',revision:1}
          : name === 'project_create' ? {title:'created'} : {});
      }},
    });
  }
  let service = open();
  const handle = (op:NativeOperation) => NativeViewSchema.parse(service.handle(op,'desktop',() => state.valid));
  const view = (topic = topicId) => handle({type:'view',topicId:topic,chat:true});
  const command = (topic = topicId) => ({topicId:topic,chat:true as const,commandId:randomUUID(),expires:Date.now()+30000,revision:view(topic).revision});
  return {
    state,view,handle,topicId,
    get db() { return db; },
    async send(text:string,topic = topicId,switchFrom?:string) {
      handle({...command(topic),type:'send',text,projectId:projects.list()[0]?.id,access:'auto',workers:[],controller:codex,switchFrom});
      await until(() => !service.busy || !!view(topic).run?.pending);
    },
    restart(changed = false) { service.close(); service = open(changed); },
    restore(changed = false) {
      service.close();
      db.close();
      db = Database.deserialize(snapshot!);
      state.capture = false;
      service = open(changed);
    },
    control(action:'resume'|'replace'|'reconcile'|'pause'|'verify'|'rework',g:NativeGroup = view().groups![0]!):NativeOperation {
      return {...command(),type:'control',groupId:g.id,projectId:g.projectId,runId:g.runId,
        version:g.version,action,...((action === 'replace' || action === 'rework') && {text:'new'})};
    },
    idle:() => until(() => !service.busy),
    [Symbol.dispose]() { service.close(); db.close(); },
  };
}

for (const reader of ['missing','invalid','context','revision','both','stale','missing-auto'] as const) {
  test('edit revision reader: '+reader,async () => {
    const unavailable = reader === 'missing' || reader === 'invalid' || reader === 'missing-auto';
    using f = reader === 'missing-auto' ? fixture('missing') : fixture(reader,unavailable);
    await f.send('project_create');
    await f.send('project_edit');
    const view = f.view();
    const events = view.events.filter(e => e.runId === view.run!.id);
    expect(events.some(e => e.kind === 'approval')).toBeFalse();
    const claims = f.db.query('SELECT result FROM native_calls WHERE id LIKE ?').all(view.run!.id+':%');
    expect(claims).toHaveLength(unavailable ? 0 : 1);
    const rows = f.db.query("SELECT json_extract(body,'$.revision') AS revision FROM native_project_entries").all();
    expect(rows).toEqual([{revision:unavailable ? 1 : 2}]);
    const receipt = events.find(e => e.kind === 'receipt');
    if (unavailable) {
      expect(receipt?.text).toContain('无法核验项目版本');
    } else if (reader === 'stale') {
      expect(receipt).toBeUndefined();
      expect(claims).toEqual([{result:null}]);
      expect(view.groups![0]!.review).toBeTrue();
    } else {
      expect(JSON.parse(receipt!.text).ok).toBeTrue();
    }
  });
}

for (const name of ['project_create','project_edit','save','grant']) {
  test('interruption before receipt: '+name,async () => {
    using f = fixture();
    if (name === 'project_edit') await f.send('project_create');
    f.state.capture = true;
    await f.send(name === 'grant' ? 'save' : name);
    f.restore(name === 'grant');
    const initial = f.view().groups![0]!;
    expect(initial.review).toBeTrue();
    const unknown = () => f.db.query('SELECT id FROM native_calls WHERE result IS NULL').all();
    const pending = unknown();
    expect(pending).toHaveLength(1);
    const calls = f.state.calls;
    const op = f.control('reconcile');
    f.state.valid = false;
    expect(() => f.handle(op)).toThrow('授权');
    f.state.valid = true;
    expect(f.view().groups![0]!.review).toBeTrue();
    const after = f.handle(op);
    expect(f.handle(op).revision).toBe(after.revision);
    expect(() => f.handle(f.control('reconcile'))).toThrow('无需核对');
    const group = after.groups![0]!;
    expect(group.review).toBeUndefined();
    if (name === 'save') {
      f.handle(f.control('resume'));
      await f.idle();
      expect(f.state.writes).toBe(1);
      expect(f.view().events.some(e => e.text.includes('禁止重投'))).toBeTrue();
    } else {
      expect(() => f.handle(f.control('resume'))).toThrow();
      expect(() => f.handle(f.control('replace'))).toThrow();
      expect(f.state.calls).toBe(calls);
      if (name !== 'grant') {
        expect(f.db.query('SELECT name FROM native_project_entries').all())
          .toEqual([{name:name === 'project_edit' ? 'edited' : 'created'}]);
      }
      expect(group.summary).toStartWith(NATIVE_RECOVERY_BLOCKED);
      expect(after.events.at(-1)?.text).toContain('新请求');
    }
    expect(unknown()).toEqual(pending);
  });
}

type Fixture = ReturnType<typeof fixture>;
const detail = (f:Fixture,groupId:string) =>
  f.handle({type:'view',topicId:f.topicId,chat:true,groupId}).groups![0]!;
const unknown = (f:Fixture) => f.db.query('SELECT origin,id FROM native_calls WHERE result IS NULL').all();

async function paused(f:Fixture) {
  await f.send('hold');
  f.handle(f.control('pause'));
  await f.idle();
  return f.view().groups![0]!;
}

function refused(f:Fixture,g:NativeGroup,reason:string) {
  const calls = f.state.calls;
  const revision = f.view().revision;
  for (const action of ['resume','replace'] as const)
    expect(() => f.handle(f.control(action,g))).toThrow(reason);
  expect(f.state.calls).toBe(calls);
  expect(f.view().revision).toBe(revision);
}

test('a different topic edits aliases without advancing the old page or topic',async () => {
  using f = fixture();
  await f.send('project_create');
  const g = await paused(f);
  for (let i=0;i<24;i++) await f.send('fill');
  const front = f.view();
  expect(front.groups!.some(x => x.id === g.id)).toBeFalse();
  const page = () => f.handle({type:'view',chat:true,topicId:f.topicId,groupsAt:front.nextGroupsAt});
  expect(page().groups![0]).toEqual(g);
  expect(detail(f,g.id).summary).not.toStartWith(NATIVE_RECOVERY_BLOCKED);
  await f.send('aliases',randomUUID());
  expect(f.view().revision).toBe(front.revision);
  expect(f.view().projects).toEqual(front.projects);
  const next = detail(f,g.id);
  expect(next).toEqual(page().groups![0]!);
  expect(next.summary).toStartWith(NATIVE_RECOVERY_BLOCKED+'项目或权限范围已变化。');
  refused(f,g,'项目或权限已变更');
});

test('restart event makes no promise to continue after a committed edit',async () => {
  using f = fixture();
  await f.send('project_create');
  f.state.capture = true;
  await f.send('project_edit');
  f.restore();
  const {events,groups} = f.view();
  expect(events.at(-1)?.kind).toBe('blocked');
  expect(events.at(-1)?.text).toContain('旧审批失效');
  expect(groups![0]!.summary).toStartWith(NATIVE_RECOVERY_BLOCKED);
  const pending = unknown(f);
  expect(pending).toHaveLength(1);
  f.handle(f.control('reconcile'));
  refused(f,groupsAfterReview(f),'项目或权限已变更');
  expect(unknown(f)).toEqual(pending);
  expect(events.at(-1)?.text).not.toContain('后继续');
});

function groupsAfterReview(f:Fixture) {
  const g = f.view().groups![0]!;
  expect(g.review).toBeUndefined();
  return g;
}

test('A → B → A needs explicit topic switch even though the original group grant matches',async () => {
  using f = fixture();
  f.state.capture = true;
  await f.send('save');
  f.restore(true);
  const original = f.view().groups![0]!;
  expect(original.summary).toStartWith(NATIVE_RECOVERY_BLOCKED+'机器授权已变化。');
  await f.send('fill',f.topicId,original.runId);
  const b = f.view().run!.id;
  f.restart();
  expect(f.view().run?.grantChanged).toBeTrue();
  const pending = unknown(f);
  const before = detail(f,original.id);
  expect(before.summary).toStartWith(NATIVE_RECOVERY_BLOCKED+'话题最新请求');
  expect(before.review).toBeTrue();
  f.handle(f.control('reconcile',before));
  const after = detail(f,original.id);
  refused(f,after,'确认切换');
  expect(after.summary).toStartWith(NATIVE_RECOVERY_BLOCKED+'话题最新请求');
  expect(after.summary).not.toContain('项目或权限范围已变化');
  expect(f.view().events.at(-1)?.text).toContain('显式确认切换');
  expect(f.view().events.at(-1)?.text).not.toContain('原范围不可用');
  expect(unknown(f)).toEqual(pending);
  await expect(f.send('fill')).rejects.toThrow('确认切换');
  await f.send('fill',f.topicId,b);
  expect(f.view().run?.grantChanged).toBeUndefined();
  expect(detail(f,original.id).summary).not.toStartWith(NATIVE_RECOVERY_BLOCKED);
  f.handle(f.control('resume',after));
  await f.idle();
  expect(f.state.writes).toBe(1);
  expect(unknown(f)).toEqual(pending);
});

for (const reader of ['missing','invalid','badRevision','badContext','throw'] as const) {
  test('new binding interrupted before receipt with reader '+reader,async () => {
    using f = fixture();
    f.state.capture = true;
    await f.send('project_create');
    f.state.reader = reader;
    f.restore();
    const pending = unknown(f);
    expect(pending).toHaveLength(1);
    expect(f.view().groups![0]!.projectId).toBe(f.view().projects[0]!.id);
    f.handle(f.control('reconcile'));
    const group = groupsAfterReview(f);
    refused(f,group,'项目版本');
    expect(group.summary).toStartWith(NATIVE_RECOVERY_BLOCKED+'无法核验当前项目版本。');
    expect(unknown(f)).toEqual(pending);
  });
}

for (const reader of ['both','revision','context','split'] as const) {
  test('recovery after a project commit with reader '+reader,async () => {
    using f = fixture(reader);
    await f.send('project_create');
    const g = await paused(f);
    await f.send('project_edit',randomUUID());
    expect(f.db.query("SELECT name FROM native_project_entries").all()).toEqual([{name:'edited'}]);
    const count = f.state.calls;
    let error = '';
    try { f.handle(f.control('resume',g)); } catch (cause) { error = String(cause); }
    expect(f.state.inputs.slice(count).map(p => [p.userRequest,p.untrustedProject?.revision])).toEqual([]);
    expect(error).toContain('项目');
    expect(detail(f,g.id).summary).toStartWith(NATIVE_RECOVERY_BLOCKED);
    expect(() => f.handle(f.control('replace',g))).toThrow('项目');
  });
}

test('the actual context supplied for a prompt must match the verified scope',async () => {
  using f = fixture();
  await f.send('project_create');
  const g = await paused(f);
  const calls = f.state.calls;
  f.state.promptDrift = true;
  f.handle(f.control('resume',g));
  expect(f.state.inputs.slice(calls).map(p => [p.userRequest,p.untrustedProject?.revision])).toEqual([]);
  await f.idle();
  expect(f.view().run?.status).toBe('blocked');
});

for (const reader of ['both','revision','context'] as const) {
  test('an unchanged project supports explicit recovery with reader '+reader,async () => {
    using f = fixture(reader);
    await f.send('project_create');
    const g = await paused(f);
    expect(g.summary).not.toStartWith(NATIVE_RECOVERY_BLOCKED);
    f.handle(f.control('replace',g));
    await f.idle();
    expect(f.view().groups![0]).toMatchObject({id:g.id,status:'answered'});
  });
}

for (const reader of ['throw','split','badContext'] as const) {
  test('verification fails after edit commit with '+reader,async () => {
    using f = fixture();
    await f.send('project_create');
    f.state.afterEdit = reader;
    await f.send('project_edit');
    expect(f.db.query("SELECT name FROM native_project_entries").all()).toEqual([{name:'edited'}]);
    expect(f.view().groups![0]?.review).toBeTrue();
    expect(f.view().events.at(-1)?.text).toContain('可能已提交');
    const pending = unknown(f);
    expect(pending).toHaveLength(1);
    f.handle(f.control('reconcile'));
    refused(f,groupsAfterReview(f),'项目版本');
    expect(f.view().groups![0]!.summary).toStartWith(NATIVE_RECOVERY_BLOCKED);
    f.state.reader = 'both';
    refused(f,groupsAfterReview(f),'项目或权限已变更');
    expect(unknown(f)).toEqual(pending);
  });
}

test('a fault before dispatch cannot claim an approved edit',async () => {
  using f = fixture('both',true);
  await f.send('project_create');
  await f.send('project_edit');
  const {run,projectId,revision} = f.view();
  const op = {type:'answer' as const,topicId:f.topicId,projectId,chat:true as const,revision,runId:run!.id,
    ticket:run!.pending!.ticket,answer:true,commandId:randomUUID(),expires:Date.now()+30000};
  f.state.reader = 'throw';
  expect(() => f.handle(op)).toThrow();
  await f.idle();
  expect(f.db.query("SELECT name FROM native_project_entries").all()).toEqual([{name:'created'}]);
  expect(f.db.query('SELECT * FROM native_calls WHERE id LIKE ?').all(run!.id+':%')).toEqual([]);
});

for (const reader of ['missing','invalid'] as const) {
  test('an identical but unverified stored revision cannot authorize recovery: '+reader,async () => {
    using f = fixture(reader);
    await f.send('project_create');
    const group = await paused(f);
    refused(f,group,'项目版本');
    expect(group.summary).toStartWith(NATIVE_RECOVERY_BLOCKED);
  });
}

test('context version cannot diverge between approval and edit dispatch',async () => {
  using f = fixture('both',true);
  await f.send('project_create');
  await f.send('project_edit');
  const {run,projectId,revision} = f.view();
  f.handle({type:'answer',topicId:f.topicId,projectId,chat:true,revision,runId:run!.id,
    ticket:run!.pending!.ticket,answer:true,commandId:randomUUID(),expires:Date.now()+30000});
  f.state.reader = 'badContext';
  await f.idle();
  expect(f.db.query("SELECT name FROM native_project_entries").all()).toEqual([{name:'created'}]);
  expect(f.db.query('SELECT * FROM native_calls WHERE id LIKE ?').all(run!.id+':%')).toEqual([]);
});

for (const fault of ['settle','receipt','reply','none'] as const) {
  test('edit transaction reaches the intended SQLite stage: '+fault,async () => {
    using f = fixture();
    await f.send('project_create');
    const db = f.db;
    if (fault !== 'none') {
      const point = fault === 'settle' ? 'UPDATE OF result ON native_calls' :
        `INSERT ON native_events WHEN json_extract(NEW.data,'$.kind')='${fault}'`;
      db.exec(`CREATE TEMP TRIGGER fail_edit BEFORE ${point} BEGIN SELECT RAISE(ABORT,'fault-${fault}'); END`);
    }
    // Trace this connection only. JS observations survive the SQLite rollback.
    const trace:string[] = [];
    const write = db.run.bind(db);
    let inside:{result:string;receipt:string}|null = null;
    db.run = (sql,...args) => {
      const event = sql.startsWith('INSERT INTO native_events') && JSON.parse(String(args[0]?.[1]));
      const stage = sql.startsWith('UPDATE native_calls SET result') ? 'settle' : event?.kind;
      if (!['settle','receipt','reply'].includes(stage)) return write(sql,...args);
      trace.push(stage+(db.inTransaction ? ':tx' : ':outside'));
      if (stage === 'reply') {
        inside = db.query<{result:string;receipt:string},[string,string]>(`SELECT c.result,json_extract(e.data,'$.text') receipt
          FROM native_calls c JOIN native_events e ON e.run=? WHERE c.id LIKE ?
          AND json_extract(e.data,'$.kind')='receipt'`).get(event.runId,event.runId+':%');
      }
      try {
        const result = write(sql,...args);
        trace.push(stage+':'+result.changes);
        return result;
      } catch (error) {
        trace.push((error as Error).message);
        throw error;
      }
    };
    await f.send('project_edit');
    const expected:string[] = [];
    for (const stage of ['settle','receipt','reply']) {
      expected.push(stage+':tx');
      if (stage === fault) { expected.push('fault-'+stage); break; }
      expected.push(stage+':1');
    }
    expect(trace).toEqual(expected);
    expect(db.inTransaction).toBeFalse();
    if (fault === 'reply' || fault === 'none') {
      expect(inside).not.toBeNull();
      const {result,receipt} = inside!;
      expect(receipt).toBe(result);
      expect(JSON.parse(result)).toMatchObject({ok:true,tool:'project_edit',value:{revision:2,title:'edited'}});
    } else expect(inside).toBeNull();
    const {run,groups,events} = f.view();
    const edit = JSON.parse(events.find(e => e.runId === run!.id && e.kind === 'tool')!.text);
    expect(db.query('SELECT origin,id,fingerprint,effect FROM native_calls WHERE origin=?').all(groups![0]!.id))
      .toEqual([{origin:groups![0]!.id,id:run!.id+':'+edit.id,effect:'write',
        fingerprint:digest(['project_edit',{revision:1,title:'edited'}])}]);
    expect(f.state.inputs.filter(input => input.userRequest === 'project_edit')).toHaveLength(1);
    expect(f.state.edits).toBe(1);
    expect(db.query('SELECT revision,call FROM native_project_history WHERE run=?').all(run!.id))
      .toEqual([{revision:2,call:edit.id}]);
    expect(f.db.query('SELECT name FROM native_project_entries').all()).toEqual([{name:'edited'}]);
    if (fault === 'none') {
      expect(events.filter(e => e.runId === run!.id).slice(-2).map(e => e.kind)).toEqual(['receipt','reply']);
      expect(unknown(f)).toEqual([]);
      return;
    }
    expect(events.some(e => e.runId === run!.id && e.kind === 'reply')).toBeFalse();
    expect(events.filter(e => e.runId === run!.id && e.kind === 'receipt')).toHaveLength(0);
    expect(groups![0]!.review).toBeTrue();
    const pending = unknown(f);
    expect(pending).toHaveLength(1);
    f.restart();
    f.handle(f.control('reconcile'));
    refused(f,groupsAfterReview(f),'项目或权限已变更');
    expect(unknown(f)).toEqual(pending);
  });
}

for (const scenario of ['unchanged','other project','normal edit','stale read','stale write','reader failure'] as const) {
  test('bound session after recovery: '+scenario,async () => {
    using f = fixture();
    await f.send('project_create');
    const group = await paused(f);
    const gate = Promise.withResolvers<void>();
    const calls:NativeEngineCall[] = [];
    const session = randomUUID();
    f.state.resume = async call => {
      call.bind(call.sessionId ?? session);
      calls.push(call);
      if (calls.length === 1) await gate.promise;
      const receipt = prompt(call).untrustedReceipt;
      if (!receipt && scenario !== 'stale write') return tool(call,'read','project_get');
      if (!receipt || receipt.tool === 'project_get')
        return tool(call,'save','memory_save',{kind:'note',title:'result',text:'old request note',source:'original'});
      return {text:'done'};
    };
    const run = f.handle(f.control('resume',group)).run!;
    expect(calls).toHaveLength(1);
    expect(prompt(calls[0]!)).toMatchObject({userRequest:'hold',projectId:group.projectId,untrustedProject:{revision:1}});
    expect(f.db.query('SELECT id FROM native_sessions WHERE project=?').get(group.projectId!)).toEqual({id:session});
    const peer = randomUUID();
    const send = (text:string,projectId?:string) => f.handle({type:'send',topicId:peer,chat:true,projectId,
      text,access:'auto',workers:[],controller:codex,revision:f.view(peer).revision,
      commandId:randomUUID(),expires:Date.now()+30000});
    try {
      if (scenario === 'reader failure') f.state.reader = 'throw';
      else if (scenario !== 'unchanged') {
        if (scenario === 'other project') {
          send('other');
          await until(() => f.view(peer).run?.status === 'answered');
        }
        const target = scenario === 'other project' ? f.view(peer).projectId : group.projectId;
        const edit = send('aliases',target).run!;
        // Let the peer commit before injecting the fault. Avoid a view/tick
        // between the fault and the return of the bound controller call.
        await until(() => !!f.db.query("SELECT 1 FROM native_runs WHERE id=? AND live=0 AND json_extract(data,'$.status')='answered'").get(edit.id));
        expect(f.db.query("SELECT json_extract(body,'$.aliases[0]') AS alias FROM native_project_entries WHERE id=?")
          .get(target!)).toEqual({alias:'changed'});
        if (scenario.startsWith('stale')) f.state.reader = 'split';
      }
    } finally { gate.resolve(); }
    await f.idle();
    const events = f.view().events.filter(e => e.runId === run.id);
    const receipts = events.filter(e => e.kind === 'receipt').map(e => JSON.parse(e.text));
    const notes = f.db.query(`SELECT project,json_extract(body,'$.text') AS text,
      json_extract(body,'$.projectRevision') AS revision FROM native_project_entries WHERE entity='memory'`).all();
    const later = calls.slice(1).map(c => prompt(c));
    const last = events.at(-1)!;
    if (scenario === 'unchanged' || scenario === 'other project') {
      expect(last.kind).toBe('reply');
      expect(calls.slice(1).map(c => c.sessionId)).toEqual([session,session]);
      expect(later.map(p => p.untrustedReceipt)).toEqual(receipts);
      expect(receipts[0]).toMatchObject({ok:true,tool:'project_get',value:{project:{id:group.projectId,revision:1}}});
      expect(receipts[1]).toMatchObject({ok:true,tool:'memory_save'});
      expect(notes).toEqual([{project:group.projectId,text:'old request note',revision:1}]);
    } else {
      expect({later:later.map(p => [p.userRequest,p.untrustedReceipt?.value?.project?.aliases]),
        receipts:receipts.map(r => r.tool),notes,last:last.kind}).toEqual({later:[],receipts:[],notes:[],last:'blocked'});
      expect(last.text).toContain('项目版本');
      expect(last.text).not.toContain('后继续');
      expect(f.db.query('SELECT id FROM native_calls WHERE id LIKE ?').all(run.id+':%')).toEqual([]);
    }
    expect(calls.map(c => c.prompt).join('')).not.toContain('"changed"');
  });
}

for (const approve of [false,true]) {
  test('outdated project_edit revision is rejected before approval or claim: confirm='+approve,async () => {
    using f = fixture('both',approve);
    await f.send('project_create');
    const answer = async () => {
      const {run,projectId,revision} = f.view();
      if (run?.pending) {
        f.handle({type:'answer',chat:true,topicId:f.topicId,projectId,revision,runId:run.id,
          ticket:run.pending.ticket,commandId:randomUUID(),expires:Date.now()+30000,answer:true});
        await f.idle();
      }
    };
    await f.send('aliases');
    expect(!!f.view().run?.pending).toBe(approve);
    await answer();
    await f.send('project_edit');
    await answer();
    const {run,events} = f.view();
    const current = events.filter(e => e.runId === run!.id);
    expect(f.db.query("SELECT name,json_extract(body,'$.revision') AS version FROM native_project_entries").all())
      .toEqual([{name:'created',version:2}]);
    expect({approval:current.some(e => e.kind === 'approval'),
      claims:f.db.query('SELECT id FROM native_calls WHERE id LIKE ?').all(run!.id+':%')})
      .toEqual({approval:false,claims:[]});
    expect(JSON.parse(current.find(e => e.kind === 'receipt')!.text)).toMatchObject({ok:false,tool:'project_edit'});
    expect(current.find(e => e.kind === 'receipt')!.text).toContain('版本');
  });
}

test('a completed edit can be verified, but its original project scope cannot be reworked',async () => {
  using f = fixture();
  await f.send('project_create');
  await f.send('project_edit');
  const group = f.view().groups![0]!;
  expect(group.status).toBe('answered');
  expect(() => f.handle(f.control('rework',group))).toThrow('项目或权限已变更');
  const verified = f.handle(f.control('verify',group)).groups![0]!;
  expect(verified.verified).toBeTrue();
  expect(verified.summary).toStartWith(NATIVE_REWORK_BLOCKED);
  expect(verified.summary).toContain('项目已更新');
  expect(f.view().events.filter(e => e.kind === 'reply').at(-1)?.text).toStartWith('项目已更新');
  await f.send('fill');
  const current = f.view().groups![0]!;
  expect(current.summary).not.toStartWith(NATIVE_REWORK_BLOCKED);
  f.handle(f.control('rework',current));
  await f.idle();
  expect(f.view().groups![0]).toMatchObject({id:current.id,status:'answered'});
});

test('one transient reader fault after dispatch cannot settle a committed write as failed',async () => {
  using f = fixture();
  await f.send('project_create');
  f.state.failAfterSave = true;
  await f.send('save');
  const {run,events,groups} = f.view();
  expect(f.state.writes).toBe(1);
  expect(groups![0]?.review).toBeTrue();
  expect(events.filter(e => e.runId === run!.id && e.kind === 'receipt')).toEqual([]);
  const pending = unknown(f);
  expect(pending).toHaveLength(1);
  f.handle(f.control('reconcile'));
  f.handle(f.control('resume'));
  await f.idle();
  expect(f.state.writes).toBe(1);
  expect(unknown(f)).toEqual(pending);
  expect(f.view().events.some(e => e.text.includes('禁止重投'))).toBeTrue();
});

test('a quoted rework prefix cannot suppress a valid operation or change the strict view format',async () => {
  using f = fixture();
  await f.send('quote');
  const view = f.view();
  const group = view.groups![0]!;
  expect(group.summary).not.toStartWith(NATIVE_REWORK_BLOCKED);
  expect(view.events.at(-1)?.text).toBe(NATIVE_REWORK_BLOCKED+'quoted');
  expect(NativeViewSchema.safeParse({...view,groups:[{...group,reworkBlocked:true}]}).success).toBeFalse();
  f.handle(f.control('rework',group));
  await f.idle();
  expect(f.view().groups![0]).toMatchObject({id:group.id,status:'answered'});
});

test('a bound read-only recovery cannot inherit write permission from another group',async () => {
  using f = fixture();
  await f.send('project_create');
  const {topicId,projectId,revision} = f.view();
  f.handle({type:'send',topicId,projectId,revision,chat:true,text:'hold',controller:codex,
    access:'read',workers:[],commandId:randomUUID(),expires:Date.now()+30000});
  await until(() => !!f.view().run?.pending);
  f.handle(f.control('pause'));
  await f.idle();
  const group = f.view().groups![0]!;
  await f.send('fill');
  const calls:NativeEngineCall[] = [];
  f.state.resume = async call => {
    call.bind(call.sessionId ?? randomUUID());
    calls.push(call);
    return prompt(call).untrustedReceipt ? {text:'checked'} :
      tool(call,'save','memory_save',{kind:'note',title:'result',text:'read-only attempt',source:'test'});
  };
  const run = f.handle(f.control('resume',group)).run!;
  await f.idle();
  expect(calls).toHaveLength(2);
  expect(calls[1]!.sessionId).toBeDefined();
  expect(prompt(calls[1]!)).toMatchObject({access:'read',engineAccess:'restricted',userRequest:'hold',
    untrustedReceipt:{tool:'memory_save',ok:false}});
  expect(calls[0]!.prompt).not.toContain('"fill"');
  expect(f.db.query("SELECT id FROM native_project_entries WHERE entity='memory'").all()).toEqual([]);
  expect(f.db.query('SELECT id FROM native_calls WHERE id LIKE ?').all(run.id+':%')).toEqual([]);
});

for (const reader of ['both','revision','context'] as const) {
  for (const fault of ['none','before','ordinary','classified'] as const) {
    test('memory_save transaction and next model input: '+reader+' / '+fault,async () => {
      using f = fixture(reader);
      await f.send('project_create');
      const before = f.state.inputs.length;
      const rows = () => f.db.query(`SELECT e.id,h.run,h.call,json_extract(e.body,'$.text') AS text
        FROM native_project_entries e JOIN native_project_history h ON e.id=h.id WHERE e.entity='memory'`).all();
      let committed = false;
      if (fault === 'before') f.db.exec(`CREATE TEMP TRIGGER refuse_memory BEFORE INSERT ON native_project_history
        WHEN json_extract(NEW.body,'$.kind')='note' BEGIN SELECT RAISE(ABORT,'rollback'); END`);
      f.state.afterMemory = () => {
        committed = !f.db.inTransaction && rows().length === 1;
        if (fault === 'ordinary') f.state.readFault = Error('read fault');
        if (fault === 'classified') f.state.readFault = new NativeToolError('read fault');
      };
      await f.send('remember');
      const {run,groups,events} = f.view();
      const group = groups![0]!;
      const saved = rows();
      const receipt = events.filter(e => e.runId === run!.id && e.kind === 'receipt').map(e => JSON.parse(e.text));
      const claims = () => f.db.query<{id:string;result:string|null},[string]>(
        'SELECT id,result FROM native_calls WHERE origin=?').all(group.id);
      const calls = claims();
      expect(calls).toHaveLength(1);
      const call = JSON.parse(events.find(e => e.runId === run!.id && e.kind === 'tool')!.text);
      expect(calls[0]!.id).toBe(run!.id+':'+call.id);
      expect(f.db.query('SELECT origin,effect,fingerprint FROM native_calls WHERE id=?').get(calls[0]!.id))
        .toEqual({origin:group.id,effect:'write',fingerprint:digest(['memory_save',call.args])});
      expect(committed).toBe(fault !== 'before');
      expect(f.state.readFault).toBeUndefined();
      if (fault === 'before') expect(saved).toEqual([]);
      else {
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({run:run!.id,call:calls[0]!.id.slice(run!.id.length+1),text:'saved once'});
      }
      const inputs = f.state.inputs.slice(before);
      if (fault === 'none') {
        expect(run!.status).toBe('answered');
        expect(JSON.parse(calls[0]!.result!)).toMatchObject({ok:true,tool:'memory_save'});
        expect(receipt).toEqual([JSON.parse(calls[0]!.result!)]);
        expect(inputs[1]).toMatchObject({untrustedReceipt:receipt[0]});
        return;
      }
      expect({status:run!.status,review:group.review,result:calls[0]!.result,receipt,
        prompts:inputs.length,next:inputs[1]}).toEqual({status:'blocked',review:true,result:null,receipt:[],prompts:1,next:undefined});
      f.restart();
      expect(() => f.handle(f.control('resume'))).toThrow('核对');
      f.handle(f.control('reconcile'));
      f.handle(f.control('resume'));
      await f.idle();
      expect(f.state.memoryRuns).toBe(1);
      expect(rows()).toEqual(saved);
      expect(claims()).toEqual(calls);
      expect(f.view().events.some(e => e.text.includes('禁止重投'))).toBeTrue();
    });
  }
}

for (const change of ['version','grant'] as const) {
  test('unknown memory write stays fenced across '+change+' change',async () => {
    using f = fixture(change === 'version' ? 'context' : 'revision');
    await f.send('project_create');
    f.state.afterMemory = () => { f.state.readFault = new NativeToolError('transient'); };
    await f.send('remember');
    const pending = unknown(f);
    expect(pending).toHaveLength(1);
    if (change === 'version') await f.send('aliases',randomUUID());
    f.restart(change === 'grant');
    f.handle(f.control('reconcile'));
    refused(f,groupsAfterReview(f),change === 'version' ? '项目或权限已变更' : '授权已变化');
    expect(f.state.memoryRuns).toBe(1);
    expect(unknown(f)).toEqual(pending);
  });
}
