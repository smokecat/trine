import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { NativeEvent, NativeGroup, NativeView } from '@trine/core';
import { NATIVE_REWORK_BLOCKED } from '@trine/core';
import { NativeToolError } from './native-tool.ts';

export type Run = NonNullable<NativeView['run']> & {
  topicId: string;
  projectId?: string;
  owner: string;
  grant: string;
  historyScope?: string;
  manualProjectRevision?: number;
  group?: Pick<NativeGroup,'version'|'title'|'summary'|'jobs'|'updatedAt'|'verified'|'review'> & {
    paused?:true;
    nativePending:number;
    additions:string[];
  };
  sessionId?: string;
  deadline: number;
  /** Preserve the operation namespace on explicit recovery. */
  origin: string;
};

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  })).digest('hex');
}

/** SQL condition on a run's JSON: it holds this grant, or it ran with full
 * access under a grant recorded with the same authority. A run narrowed to
 * restricted access depended on the directory lists of its exact grant. */
export function sameAuthority(data:string, grant:string) {
  const column = `json_extract(${data},'$.grant')`;
  return `(${column}=${grant} OR (json_extract(${data},'$.engineAccess')='full' AND ${column} IN (
    SELECT a.grant FROM native_grant_authorities a
    JOIN native_grant_authorities b ON b.authority=a.authority WHERE b.grant=${grant})))`;
}

type Data = { data: string };
export function clip(text: string, limit = 32768) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/** One writer per agent home. Durable intent precedes dispatch. Restart never
 * guesses that an external effect failed or replays a missing model response. */
export class NativeLedger {
  constructor(readonly db: Database, private now: () => number) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_runs (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, topic TEXT NOT NULL,
        project TEXT NOT NULL, live INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_groups (
        id TEXT PRIMARY KEY, topic TEXT NOT NULL, run TEXT UNIQUE NOT NULL REFERENCES native_runs(id)
      );
      CREATE INDEX IF NOT EXISTS native_groups_topic ON native_groups(topic);
      CREATE INDEX IF NOT EXISTS native_scope ON native_runs(topic,project,seq);
      CREATE TABLE IF NOT EXISTS native_events (
        seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES native_runs(id), data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS native_by_run ON native_events(run,seq);
      CREATE TABLE IF NOT EXISTS native_commands (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, run TEXT NOT NULL REFERENCES native_runs(id)
      );
      CREATE TABLE IF NOT EXISTS native_command_authors (
        command TEXT PRIMARY KEY REFERENCES native_commands(id), owner TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_decisions (
        ticket TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES native_runs(id),
        kind TEXT NOT NULL, approver TEXT NOT NULL, questionDigest TEXT NOT NULL,
        command TEXT NOT NULL REFERENCES native_commands(id), at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_calls (
        origin TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        effect TEXT NOT NULL, result TEXT, PRIMARY KEY(origin,id)
      );
      CREATE TABLE IF NOT EXISTS native_sessions (
        engine TEXT NOT NULL, id TEXT NOT NULL, topic TEXT NOT NULL, project TEXT NOT NULL,
        PRIMARY KEY(engine,id)
      );
      CREATE TABLE IF NOT EXISTS native_retired_sessions (
        engine TEXT NOT NULL, id TEXT NOT NULL, run TEXT NOT NULL REFERENCES native_runs(id),
        PRIMARY KEY(engine,id), FOREIGN KEY(engine,id) REFERENCES native_sessions(engine,id)
      );
      CREATE TABLE IF NOT EXISTS native_grant_authorities (
        grant TEXT PRIMARY KEY, authority TEXT NOT NULL
      );
    `);
    db.transaction(() => {
      // Each chat group owns its own writer. Legacy sessions still require
      // one writer per topic, including while any chat writer is draining.
      db.exec(`DROP INDEX IF EXISTS native_busy;
        CREATE UNIQUE INDEX IF NOT EXISTS native_manual_busy ON native_runs(topic)
        WHERE live=1 AND json_extract(data,'$.group') IS NULL`);
      for (const row of db.query<Data, []>('SELECT data FROM native_runs WHERE live=1').all()) {
        const run: Run = JSON.parse(row.data);
        run.status = 'blocked';
        delete run.pending;
        delete run.sessionId;
        this.interrupted(run);
        this.event(run, 'blocked', '主控进程中断。旧审批失效，请核对工具回执、长任务和当前可用操作。');
      }
    })();
  }

  /** Record that a grant file carries this authority and return every grant
   * that carried the same one. A grant is a hash, so only a policy that was
   * loaded by this version at least once can be recognised later. */
  authorize(grant:string, authority:string) {
    this.db.run(`INSERT INTO native_grant_authorities VALUES(?,?)
      ON CONFLICT(grant) DO UPDATE SET authority=excluded.authority`,[grant,authority]);
    return new Set(this.db.query<{grant:string},[string]>(
      'SELECT grant FROM native_grant_authorities WHERE authority=?').all(authority).map(row => row.grant));
  }

  private unsettled(run:Run) {
    return !!this.db.query(`SELECT 1 FROM native_calls WHERE origin=?
      AND id LIKE ? AND effect IN ('write','delegate') AND result IS NULL LIMIT 1`).get(run.origin,run.id+':%');
  }

  /** What an interrupted attempt may have left behind. The next attempt is
   * told to look first. Nothing here blocks the owner from continuing. */
  leftovers(run:Run) {
    const nativeTools = !!run.group?.nativePending || !!this.db.query(`SELECT 1 FROM native_events WHERE run=?
      AND json_extract(data,'$.kind')='progress' AND substr(json_extract(data,'$.text'),1,7)='原生工具已启动' LIMIT 1`).get(run.id);
    const workers = (run.group?.jobs ?? []).filter(job => job.status === 'unknown').length;
    const calls = this.unsettled(run);
    return nativeTools || workers || calls ? {
      ...(nativeTools && {nativeToolsObserved:true as const}),
      ...(workers && {unconfirmedWorkers:workers}),
      ...(calls && {unconfirmedTrineCalls:true as const}),
    } : undefined;
  }

  interrupted(run:Run) {
    const group = run.group;
    if (!group) return;
    group.version++;
    // A full-access attempt runs as the owner, who can inspect and continue
    // without a separate acknowledgement. Its leftovers go to the next prompt.
    if (run.engineAccess !== 'full' && (group.nativePending || this.unsettled(run)))
      group.review = true;
    for (const job of group.jobs) if (job.status === 'running') {
      job.status = 'unknown';
      job.summary = '已发出停止请求，结果未确认';
    }
  }

  byId(id:string) {
    const row = this.db.query<Data,[string]>('SELECT data FROM native_runs WHERE id=?').get(id);
    return row && JSON.parse(row.data) as Run;
  }

  group(topic:string, id:string) {
    const row = this.db.query<Data,[string,string]>(`SELECT r.data FROM native_groups g JOIN native_runs r
      ON g.run=r.id WHERE g.topic=? AND g.id=?`).get(topic,id);
    return row && JSON.parse(row.data) as Run;
  }

  groups(topic:string, draining:(id:string) => boolean, before = 0, id?:string,
    recoveryNotice?:(run:Run) => string | undefined) {
    // A new attempt replaces g.run without moving the original cursor.
    // Pin live work to page one, then walk the creation order.
    const rows = this.db.query<Data & {cursor:number},(string|number|null)[]>(
      `SELECT r.data,g.rowid AS cursor FROM native_groups g JOIN native_runs r ON g.run=r.id
       WHERE g.topic=? AND (? IS NULL OR g.id=?) AND (?=0 OR g.rowid<?)
       ORDER BY (?=0 AND r.live) DESC, g.rowid DESC LIMIT 25`
    ).all(topic,id ?? null,id ?? null,before,before,before);
    const groups = rows.slice(0,24).map((row):NativeGroup => {
      const run:Run = JSON.parse(row.data);
      const {projectId,controller,access,workers,pending,calls,tokens} = run;
      const {title,version,summary,jobs,review,verified,paused,updatedAt} = run.group!;
      const notice = run.status === 'blocked' || run.status === 'answered' ? recoveryNotice?.(run) : undefined;
      // A model reply can itself start with the reserved display prefix.
      // Keep the original event intact and quote it only in the group view.
      const quote = run.status === 'answered' && summary.startsWith(NATIVE_REWORK_BLOCKED);
      return {id:run.origin,runId:run.id,projectId,controller,access,workers,pending,calls,tokens,
        engineAccess:run.engineAccess ?? 'restricted',status:paused ? 'paused' : run.status,
        title,version,summary:clip((notice ? notice+'\n' : quote ? '答复：' : '')+summary,1024),
        // Also releases a full-access group that an earlier version left on hold.
        jobs,review:run.engineAccess === 'full' ? undefined : review,verified,updatedAt,
        ...(draining(run.id) && {draining:true as const})};
    });
    return {groups,...(rows.length > 24 && {nextGroupsAt:rows[23]!.cursor})};
  }

  request(id:string) {
    const row = this.db.query<Data,[string]>(`SELECT data FROM native_events WHERE run=?
      AND json_extract(data,'$.kind')='request' ORDER BY seq LIMIT 1`).get(id);
    if (!row) throw new NativeToolError('原始请求不可用');
    return (JSON.parse(row.data) as NativeEvent).text;
  }

  requestSince(topic:string, revision:number) {
    return !!this.db.query(`SELECT 1 FROM native_events e JOIN native_runs r ON r.id=e.run
      WHERE e.seq>? AND r.topic=? AND json_extract(e.data,'$.kind')='request' LIMIT 1`).get(revision,topic);
  }

  save(run: Run) {
    this.db.run(`INSERT INTO native_runs(id,topic,project,live,data) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET project=excluded.project,live=excluded.live,data=excluded.data`,
      [run.id,run.topicId,run.projectId ?? '',Number(run.status === 'running' || run.status === 'waiting'),JSON.stringify(run)]);
  }

  claimWorker(run: Run, engine: string, id: string) {
    if (!id || !this.db.run('INSERT OR IGNORE INTO native_sessions VALUES(?,?,?,?)',
        [engine,id,run.topicId,run.projectId ?? '']).changes)
      throw new NativeToolError('独立分析必须使用全新会话');
  }

  resumable(run: Run) {
    if (!run.sessionId) return false;
    return !!this.db.query(`SELECT 1 FROM native_sessions s
      WHERE s.engine=? AND s.id=? AND s.topic=? AND s.project=?
      AND NOT EXISTS (SELECT 1 FROM native_retired_sessions r WHERE r.engine=s.engine AND r.id=s.id)`)
      .get(run.controller.engine,run.sessionId,run.topicId,run.projectId ?? '');
  }

  bindSession(run: Run, id: string) {
    if (!id || (run.sessionId && run.sessionId !== id)) throw new NativeToolError('原生会话身份不匹配');
    const args: [string,string] = [run.controller.engine,id];
    if (!run.sessionId) {
      if (this.db.query('SELECT 1 FROM native_sessions WHERE engine=? AND id=?').get(...args))
        throw new NativeToolError('会话已被占用，已阻止重复绑定');
      this.db.run('INSERT INTO native_sessions VALUES(?,?,?,?)',[...args,run.topicId,run.projectId ?? '']);
      run.sessionId = id;
      this.save(run);
    } else if (!this.resumable(run)) throw new NativeToolError('会话范围已变化');
  }

  bindProject(run: Run, id: string) {
    if (run.projectId) throw new NativeToolError('话题已绑定项目');
    // This run moves to the new project. The previous unbound run may
    // still point to the same thread, which now contains the new request.
    // Retire it in the project transaction while keeping its audit trail.
    if (run.sessionId) this.db.run('INSERT INTO native_retired_sessions VALUES(?,?,?)',
      [run.controller.engine,run.sessionId,run.id]);
    delete run.sessionId;
    run.projectId = id;
    this.save(run);
  }

  last(topic: string, project?: string, latest = false) {
    const row = latest
      ? this.db.query<Data,[string]>('SELECT data FROM native_runs WHERE topic=? ORDER BY seq DESC LIMIT 1').get(topic)
      : this.db.query<Data,[string,string]>('SELECT data FROM native_runs WHERE topic=? AND project=? ORDER BY seq DESC LIMIT 1').get(topic,project ?? '');
    return row ? JSON.parse(row.data) as Run : undefined;
  }

  delivery(commandId: string, topic: string, owner: string) {
    const row = this.db.query<Data & {author:string|null},[string,string]>(
      `SELECT r.data,a.owner AS author FROM native_commands c JOIN native_runs r ON r.id=c.run
       LEFT JOIN native_command_authors a ON a.command=c.id WHERE c.id=? AND r.topic=?`)
      .get(commandId,topic);
    const run = row && JSON.parse(row.data) as Run;
    return {commandId,checkedAt:this.now(),...(run && (row?.author ?? run.owner) === owner && {runId:run.id,projectId:run.projectId})};
  }

  replay(id: string, hash: string) {
    const row = this.db.query<{ digest:string; data:string },[string]>(
      'SELECT c.digest,r.data FROM native_commands c JOIN native_runs r ON r.id=c.run WHERE c.id=?').get(id);
    if (!row) return;
    if (row.digest !== hash) throw new NativeToolError('请求编号已用于其他操作');
    return JSON.parse(row.data) as Run;
  }

  command(id: string, hash: string, run: Run, author = run.owner) {
    this.db.run('INSERT INTO native_commands VALUES(?,?,?)', [id,hash,run.id]);
    if (author !== run.owner) this.db.run('INSERT INTO native_command_authors VALUES(?,?)',[id,author]);
  }

  decision(run: Run, pending: NonNullable<Run['pending']>, approver: string, command: string) {
    this.db.run('INSERT INTO native_decisions VALUES (?,?,?,?,?,?,?)',
      [pending.ticket,run.id,pending.kind,approver,digest(pending.question),command,this.now()]);
  }

  event(run: Run, kind: NativeEvent['kind'], text: string, detail: Partial<Pick<NativeEvent,'engine'|'tokens'|'costUsd'>> = {}) {
    this.db.transaction(() => {
      if (run.group) {
        run.group.updatedAt = this.now();
        if (kind !== 'usage' && !(run.status === 'answered' && kind === 'progress'))
          run.group.summary = clip(text,1024);
      }
      this.save(run);
      if (kind === 'request' && run.group) {
        this.db.run(`INSERT INTO native_groups VALUES(?,?,?)
          ON CONFLICT(id) DO UPDATE SET run=excluded.run`,[run.origin,run.topicId,run.id]);
      }
      this.db.run('INSERT INTO native_events(run,data) VALUES(?,?)',[run.id, JSON.stringify({
        at:this.now(),runId:run.id,engine:run.controller.engine,kind,text:clip(text,65536),...detail,
      })]);
    })();
  }

  revision(topic: string) {
    return this.db.query<{ n:number },[string]>(`SELECT coalesce(max(e.seq),0) n FROM native_events e
      JOIN native_runs r ON r.id=e.run WHERE r.topic=?`).get(topic)!.n;
  }

  // A topic-wide device view must never double as a model's action history.
  page(topic: string, project?: string, options: {
    before?: number;
    chat?: boolean;
    scope?: Pick<Run,'historyScope'|'grant'>;
  } = {}) {
    const {before = Number.MAX_SAFE_INTEGER,chat,scope} = options;
    const rows = this.db.query<Data & { seq:number; project:string },[string,string|null,string,number,string|null,string|null]>(`SELECT e.seq,e.data,r.project
      FROM native_events e JOIN native_runs r ON r.id=e.run
      WHERE r.topic=? AND (? IS NULL OR r.project=?) AND e.seq<?
        AND (?5 IS NULL OR (json_extract(r.data,'$.historyScope')=?5 AND ${sameAuthority('r.data','?6')}))
      ORDER BY e.seq DESC LIMIT 101`)
      .all(topic,chat && !scope ? null : '',project ?? '',before,scope?.historyScope ?? null,scope?.grant ?? null);
    const events: NativeEvent[] = [];
    let bytes = 0;
    for (const row of rows) {
      bytes += Buffer.byteLength(row.data);
      if ((events.length && bytes > 180000) || events.length >= 100) break;
      events.push({seq:row.seq,...(chat && row.project && {projectId:row.project}),...JSON.parse(row.data)});
    }
    return { events:events.reverse(), more:rows.length > events.length };
  }

  previous(run: Run, id: string, fingerprint: string, effect: string) {
    const row = this.db.query<{ fingerprint:string; result:string|null },[string,string]>(
      'SELECT fingerprint,result FROM native_calls WHERE origin=? AND id=?').get(run.origin,run.id + ':' + id);
    if (row && row.fingerprint !== fingerprint) throw new NativeToolError('调用编号冲突，请核对回执');
    if (effect === 'write' || effect === 'delegate') {
      const prior = this.db.query<{id:string;result:string|null},[string,string]>(
        'SELECT id,result FROM native_calls WHERE origin=? AND fingerprint=? LIMIT 1').get(run.origin,fingerprint);
      if (prior) {
        if (prior.result === null) throw new NativeToolError('操作结果未确认，请先查询实际状态，禁止重投');
        return {result:prior.result,sameRun:prior.id.startsWith(run.id + ':')};
      }
    }
    if (row?.result) return {result:row.result,sameRun:true};
  }

  claim(run: Run, id: string, fingerprint: string, effect: string) {
    this.db.run('INSERT INTO native_calls VALUES(?,?,?,?,NULL)',[run.origin,run.id + ':' + id,fingerprint,effect]);
  }

  settle(run: Run, id: string, result: string) {
    this.db.run('UPDATE native_calls SET result=? WHERE origin=? AND id=? AND result IS NULL',[result,run.origin,run.id + ':' + id]);
  }
}
