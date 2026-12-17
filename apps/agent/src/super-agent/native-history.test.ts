import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { NativeLedger, type Run } from './native-ledger.ts';
import { nativeHistory } from './native-history.ts';

function fixture() {
  const db = new Database(':memory:');
  const ledger = new NativeLedger(db,() => 1000);
  const scope = {
    topicId:randomUUID(),projectId:randomUUID(),historyScope:'identity-1',grant:'grant-1',
  };
  function run(fields: Partial<Run> = {}): Run {
    const id = randomUUID();
    return {
      ...scope,id,origin:id,owner:'desktop',controller:{engine:'codex',model:'synthetic'},
      status:'answered',workers:[],access:'read',deadline:3000,
      calls:1,tokens:20,costUsd:0,unpriced:0,unmetered:0,...fields,
    };
  }
  function turn(request: string, reply: string, fields?: Partial<Run>) {
    const source = run(fields);
    ledger.event(source,'request',request);
    ledger.event(source,'reply',reply);
    return source;
  }
  return {db,ledger,turn,run,[Symbol.dispose]() { db.close(); }};
}

test('recall survives ten thousand turns, cross-engine handoff and a cold ledger', () => {
  using f = fixture();
  const original = f.turn('xiami现在用户数据是多少', '按最近 30 天活跃的独立账号计，合成样本为 120。');
  f.db.transaction(() => {
    for (let i = 0; i < 10000; i++) f.turn('Task ' + i,'Example');
  })();
  const current = f.run({owner:'phone',controller:{engine:'claude',model:'synthetic'}});
  const history = nativeHistory(f.db,current,'Ｘｉａｍｉ用户环比');
  expect(history.compacted).toBeTrue();
  expect(history.related).toEqual([{
    runId:original.id,at:1000,engine:'codex',request:'xiami现在用户数据是多少',reply:'按最近 30 天活跃的独立账号计，合成样本为 120。',
  }]);
  expect(history.recent?.length).toBe(12);
  expect(history.recent?.at(-1)?.request).toBe('Task 9999');
  const restored = Database.deserialize(f.db.serialize());
  try {
    new NativeLedger(restored,Date.now);
    expect(nativeHistory(restored,current,'Xiami用户环比')).toEqual(history);
    // Early completion must release the dedicated SQLite statement.
    const hits = nativeHistory(restored,current,'example',{searchOnly:true});
    expect(hits.related?.map(t => t.request)).toEqual(['Task 9999','Task 9998','Task 9997','Task 9996']);
    expect(hits.recent).toBeUndefined();
    expect(nativeHistory(restored,current,'examples',{searchOnly:true})).toEqual({});
  } finally { restored.close(); }
},15000);

test('history requires an exact current topic, project, grant and identity with no legacy fallback', () => {
  using f = fixture();
  const source = f.turn('report','visible');
  for (const fields of [
    {topicId:randomUUID()},{projectId:randomUUID()},{projectId:undefined},
    {historyScope:undefined},{historyScope:'identity-2'},{grant:'grant-2'},
  ]) f.turn('report','hidden',fields);
  const active = f.run();
  expect(nativeHistory(f.db,active,'report').recent?.map(t => t.runId)).toEqual([source.id]);
  expect(nativeHistory(f.db,active,'report',{searchOnly:true}).related?.map(t => t.runId)).toEqual([source.id]);
  expect(nativeHistory(f.db,f.run({historyScope:undefined}),'report')).toEqual({});
  expect(nativeHistory(f.db,source,'report',{searchOnly:true})).toEqual({});
});

test('only explicit recovery can recall an interruption, without conveying tool authority', () => {
  using f = fixture();
  const current = f.run();
  const blocked = f.run({status:'blocked'});
  const pending = f.run({status:'waiting'});
  f.ledger.event(blocked,'request','Use the agreed period');
  f.ledger.event(blocked,'question','Which period?');
  f.ledger.event(blocked,'answer','A week');
  for (const kind of ['tool','approval','answer','receipt','progress'] as const)
    f.ledger.event(blocked,kind,'private payload');
  f.ledger.event(blocked,'blocked','Check the last write');
  f.ledger.event(pending,'request','In flight');
  expect(nativeHistory(f.db,current,'period')).toEqual({});
  expect(nativeHistory(f.db,current,'period',{resume:pending.id})).toEqual({});
  expect(nativeHistory(f.db,f.run({historyScope:'new'}),'period',{resume:blocked.id})).toEqual({});
  expect(nativeHistory(f.db,current,'period',{resume:blocked.id})).toEqual({resume:{
    runId:blocked.id,engine:'codex',at:1000,request:'Use the agreed period',
    clarification:{question:'Which period?',answer:'A week'},interrupted:'blocked',reason:'Check the last write',
  }});
});

test('serialized limits include JSON escaping and excerpts keep relevant text beyond the first page', () => {
  using f = fixture();
  const long = '📎"\n\t'.repeat(3500);
  const match = f.turn('compare',long + '去重口径为独立用户' + long);
  for (let i = 0; i < 8; i++) f.turn('recent ' + i,long);
  const current = f.run();
  for (const limit of [18,100,500,1600,4096,12000]) {
    const history = nativeHistory(f.db,current,'去重口径',{limit});
    const text = JSON.stringify(history);
    expect(text.length).toBeLessThanOrEqual(limit);
    expect(text).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    if (limit >= 1600) {
      expect(history.compacted).toBeTrue();
      expect(history.related?.[0]?.runId).toBe(match.id);
      expect(history.related?.[0]?.reply).toContain('去重口径为独立用户');
      expect(history.recent?.at(-1)?.request).toBe('recent 7');
    }
  }
  expect(nativeHistory(f.db,current,'去重口径',{searchOnly:true,limit:100000}).related?.[0]?.reply)
    .toBe(long + '去重口径为独立用户' + long);
});
