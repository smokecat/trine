// Standalone offline command. It must never fall through to normal agent startup.
import { sodiumReady } from '@trine/core/crypto';
import { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { digest, reconcile } from './super-agent/reconcile.ts';

const hash = z.hash('sha256');
const action = z.enum(['reviewed','stop-followup']);
const record = z.strictObject({
  attempt:hash, revision:hash, previous:hash, action, source:z.literal('local-owner'), at:z.int().positive(),
});
const observation = z.strictObject({
  attempt:hash, result:z.enum(['unknown','observed','conflict']), evidence:hash,
});
const args = z.tuple([z.string().min(1),z.uuid(),z.union([hash,z.literal('-')]),z.string().min(1)])
  .rest(z.string());

function inspect(path: string, directory = false) {
  const s = lstatSync(path);
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1) ||
      s.uid !== process.getuid?.() || (s.mode & 0o077)) throw Error('Private files required');
  return s.size;
}

function optional(path: string, limit: number) {
  try {
    if (inspect(path) > limit) throw Error('Oversized evidence');
    return JSON.parse(readFileSync(path,'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function review(input: string[]) {
  const [root,slot,pin,history,...decision] = args.parse(input);
  inspect(root,true);
  inspect(history,true);
  const handles: Database[] = [];
  function snapshot(name: string) {
    const path = join(root,name);
    if (inspect(path) > 256 * 1024 * 1024) throw Error('Oversized snapshot');
    for (const suffix of ['-wal','-shm','-journal']) {
      if (lstatSync(path + suffix,{throwIfNoEntry:false})) throw Error('Require standalone snapshot');
    }
    const db = Database.deserialize(readFileSync(path),true);
    handles.push(db);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if (db.query('PRAGMA quick_check').values()[0]?.[0] !== 'ok') throw Error('Damaged snapshot');
    return db;
  }
  try {
    const data = optional(join(root,'observations.json'), 1024 * 1024);
    const observations = new Map<string,z.infer<typeof observation>>();
    for (const item of z.array(observation).parse(data === undefined ? [] : data)) {
      if (observations.has(item.attempt)) throw Error('Ambiguous observation');
      observations.set(item.attempt,item);
    }
    const result = reconcile(snapshot('relay.sqlite'), snapshot('receiver.sqlite'), snapshot('witness.sqlite'),
      slot,pin === '-' ? undefined : pin,observations,optional(join(root,'senders.json'),32 * 1024 * 1024));
    const entries: z.infer<typeof record>[] = [];
    let previous = digest('recovery-reviews-v1');
    for (;;) {
      const raw = optional(join(history,previous + '.json'),4096);
      if (raw === undefined) break;
      const item = record.parse(raw);
      if (item.previous !== previous || entries.length >= 100000) throw Error('Invalid review chain');
      entries.push(item);
      previous = digest(item);
    }
    if (readdirSync(history).length !== entries.length) throw Error('Incomplete review history');
    const revision = digest([result.revision,previous]);
    const attempts = result.reports.flatMap(r => r.attempts);
    const ids = new Set(attempts.map(item => item.attempt));
    if ([...observations.keys()].some(id => !ids.has(id)))
      throw Error('Unmatched observation');
    if (decision.length) {
      const [id,expected,choice] = z.tuple([hash,hash,action]).parse(decision);
      if (expected !== revision || !attempts.some(a => a.attempt === id)) throw Error('Stale or unknown attempt');
      const item = record.parse({attempt:id,revision:result.revision,previous,action:choice,
        source:'local-owner',at:Date.now()});
      // Concurrent reviewers compete for the same slot. Partial records block further writes.
      const fd = openSync(join(history,previous + '.json'),'wx',0o600);
      try { writeFileSync(fd,JSON.stringify(item)); fsyncSync(fd); } finally { closeSync(fd); }
      const directory = openSync(history,'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
      return {held:true,recorded:item};
    }
    const latest = new Map(entries.map(item => [item.attempt,item]));
    const followup = attempts.map(({attempt}) => {
      const last = latest.get(attempt);
      return {attempt,status:last?.revision === result.revision ? last.action : 'open'};
    });
    return {...result, revision, followup, history:entries};
  } finally {
    for (const db of handles) db.close();
  }
}

if (import.meta.main) {
  try { await sodiumReady(); console.log(JSON.stringify(review(process.argv.slice(2)))); }
  catch {
    console.error('Recovery held. Check private snapshots, witness slot, review history and revision.');
    process.exitCode = 1;
  }
}
