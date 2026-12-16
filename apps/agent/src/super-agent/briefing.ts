import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

type Source = 'calendar' | 'todos';
type Read = (signal: AbortSignal) => Promise<{ version: string; text: string }>;
export interface BriefSources {
  calendar: Read;
  todos: Read;
  // Local, tool-free and unmetered. Never pass a planner or executor here.
  summarize(input: Readonly<Record<Source, string>>, tier: 'fast' | 'standard', signal: AbortSignal): Promise<string>;
}
type Period = {
  id: string; at: number; status: 'pending' | 'reading' | 'ready' | 'partial' | 'silent' | 'cancelled';
  calendar: string | null; todos: string | null; summary: string | null; retry: number | null;
};
type Rule = { revision: number; enabled: number; since: number; mark: string | null };
const hour = 3600000;
const day = hour * 24;
// The fixed Asia/Singapore template has one weekday slot at 01:00 UTC.
function slot(now: number, direction: 1 | -1) {
  let at = Math.floor((now - hour) / day) * day + hour;
  if (direction === 1) at += day;
  while ([0, 6].includes(new Date(at).getUTCDay())) at += direction * day;
  return at;
}

async function bounded<T>(call: (signal: AbortSignal) => Promise<T>, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15000)]);
  signal.throwIfAborted();
  return Promise.race([call(signal), new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(Error('Interrupted')), { once: true }))]);
}

export class Briefing {
  private active?: AbortController;
  private activeId?: string;
  onReport?: (status: 'ready' | 'partial') => void;
  constructor(private db: Database, private now: () => number, private sources: BriefSources,
    private available: () => boolean) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS brief_rule(singleton INTEGER PRIMARY KEY,revision INTEGER,enabled INTEGER,since INTEGER,mark TEXT);
      INSERT OR IGNORE INTO brief_rule VALUES(1,0,0,0,NULL);
      CREATE TABLE IF NOT EXISTS brief_tasks(id TEXT PRIMARY KEY,at INTEGER,slot INTEGER UNIQUE,status TEXT,
        calendar TEXT,todos TEXT,summary TEXT,retry INTEGER,attempt INTEGER DEFAULT 0,lease TEXT);
      CREATE TABLE IF NOT EXISTS brief_cache(task TEXT, source TEXT, version TEXT, body TEXT, at INTEGER,
        PRIMARY KEY(task,source));
      CREATE TABLE IF NOT EXISTS brief_signals(source TEXT,event TEXT,task TEXT REFERENCES brief_tasks,PRIMARY KEY(source,event));
    `);
  }
  private rule() { return this.db.query<Rule, []>('SELECT * FROM brief_rule').get()!; }
  view() {
    const { revision, enabled } = this.rule();
    const history = this.db.query<Period, []>(`SELECT id,at,status,calendar,todos,summary,retry
      FROM brief_tasks ORDER BY at DESC,rowid DESC LIMIT 8`).all();
    return { revision, enabled: !!enabled, next: enabled ? slot(this.now(), 1) : null, history };
  }
  configure(revision: number, enabled: boolean) {
    return this.db.transaction(() => {
      if (!this.db.run('UPDATE brief_rule SET revision=revision+1,enabled=?,since=?,mark=NULL WHERE revision=?',
        [Number(enabled), this.now(), revision]).changes) return false;
      this.db.run(`UPDATE brief_tasks SET status='cancelled',retry=NULL,lease=NULL
        WHERE status IN ('pending','reading') OR retry IS NOT NULL`);
      return true;
    }).immediate();
  }
  cancel(id: string) {
    return !!this.db.run(`UPDATE brief_tasks SET status='cancelled',retry=NULL,lease=NULL
      WHERE id=? AND (status IN ('reading','pending') OR (status='partial' AND retry IS NOT NULL))`, [id]).changes;
  }
  stop(id?: string) {
    if (id === undefined || id === this.activeId) this.active?.abort();
  }
  // Only the trusted polling adapter supplies IDs. Ignore external bodies.
  signal(source: Source, event: string, at: number) {
    return this.db.transaction(() => {
      const rule = this.rule();
      if (!this.available() || !rule.enabled || !['calendar','todos'].includes(source) ||
          !/^[\w.-]{1,96}$/.test(event) || !Number.isSafeInteger(at) || at < rule.since ||
          at > this.now() || at < this.now() - 300000) return;
      const prior = this.db.query<{task:string}, [string,string]>('SELECT task FROM brief_signals WHERE source=? AND event=?').get(source,event);
      if (prior) return prior.task;
      const pending = this.db.query<{id:string}, []>("SELECT id FROM brief_tasks WHERE status='pending' AND slot IS NULL").get();
      const id = pending?.id ?? randomUUID();
      if (!pending) this.db.run("INSERT INTO brief_tasks(id,at,status) VALUES(?,?,'pending')", [id, this.now()]);
      this.db.run('INSERT INTO brief_signals VALUES(?,?,?)', [source,event,id]);
      return id;
    }).immediate();
  }
  private claim() {
    const now = this.now(), at = slot(now, -1);
    const rule = this.rule();
    this.db.run('DELETE FROM brief_cache WHERE at<=? OR task IN (SELECT id FROM brief_tasks WHERE retry IS NULL)', [now-300000]);
    if (!rule.enabled) return;
    if (at > rule.since && now - at < 12 * hour)
      this.db.run("INSERT OR IGNORE INTO brief_tasks(id,at,slot,status) VALUES(?,?,?,'pending')", [randomUUID(),at,at]);
    this.db.run("UPDATE brief_tasks SET status='cancelled',retry=NULL,lease=NULL WHERE at<=? AND retry IS NOT NULL", [now - 12*hour]);
    this.db.run("UPDATE brief_tasks SET status='cancelled' WHERE status='pending' AND at<=?", [now - 12*hour]);
    if (this.db.query("SELECT 1 FROM brief_tasks WHERE status='reading' AND retry>?").get(now)) return;
    return this.db.query<{id:string;lease:string;attempt:number},[string,number,number]>(`
      UPDATE brief_tasks SET status='reading',lease=?,retry=?,attempt=attempt+1
      WHERE id=(SELECT id FROM brief_tasks WHERE status='pending' OR retry<=? ORDER BY at LIMIT 1)
      RETURNING id,lease,attempt`).get(randomUUID(),now+60000,now);
  }
  async tick() {
    if (this.active || !this.available()) return;
    const job = this.db.transaction(() => this.claim()).immediate();
    if (!job) return;
    this.activeId = job.id;
    const control = this.active = new AbortController();
    // Keep successful evidence only for short retries of the same period.
    const read = async (key: Source) => {
      const cached = this.db.query<{version:string;text:string;at:number},[string,string]>(
        'SELECT version,body AS text,at FROM brief_cache WHERE task=? AND source=?').get(job.id,key);
      if (cached && cached.at <= this.now() && this.now() - cached.at < 300000) return cached;
      try {
        const data = await bounded(signal => this.sources[key](signal), control.signal);
        if (typeof data.version === 'string' && data.version && data.version.length <= 256 &&
            typeof data.text === 'string' && data.text.length <= 1024) return { version: data.version, text: data.text, at: this.now() };
      } catch { /* Missing is distinct from an empty, successful response. */ }
    };
    const valid = () => !control.signal.aborted && this.available() &&
      this.db.query("SELECT 1 FROM brief_tasks WHERE lease=? AND retry>?").get(job.lease,this.now());
    try {
      const [a,b] = await Promise.all([read('calendar'),read('todos')]);
      if (!valid()) return;
      const mark = createHash('sha256').update(JSON.stringify([a,b].map(item => item && ({version:item.version,text:item.text})))).digest('hex');
      const silent = !!a && !!b && this.rule().mark === mark;
      let summary: string | null = null;
      if (a && b && !silent) {
        try {
          const input = Object.freeze({ calendar: a.text, todos: b.text });
          const result = await bounded(signal => this.sources.summarize(input,
            a.text.length + b.text.length > 512 ? 'standard' : 'fast', signal), control.signal);
          if (typeof result === 'string' && result.trim() && result.length <= 1024) summary = result;
        } catch { /* Keep source evidence on synthesis failure. */ }
      }
      if (control.signal.aborted) return;
      const report = this.db.transaction(() => {
        if (!valid()) return;
        const status = silent ? 'silent' : summary ? 'ready' : 'partial';
        const retry = status === 'partial' && job.attempt < 3 ? this.now() + job.attempt * 60000 : null;
        this.db.run('UPDATE brief_tasks SET status=?,calendar=?,todos=?,summary=?,retry=?,lease=NULL WHERE lease=?',
          [status,a?.text ?? null,b?.text ?? null,summary,retry,job.lease]);
        this.db.run('DELETE FROM brief_cache WHERE task=?', [job.id]);
        if (retry) for (const [key, item] of [['calendar',a],['todos',b]] as const) {
          if (item) this.db.run('INSERT INTO brief_cache VALUES(?,?,?,?,?)', [job.id,key,item.version,item.text,item.at]);
        }
        // A terminal outage breaks continuity. Announce the next complete report
        // even if the source counts match the last pre-outage period.
        if (status === 'partial' && retry === null) this.db.run('UPDATE brief_rule SET mark=NULL');
        if (summary) this.db.run('UPDATE brief_rule SET mark=?', [mark]);
        if (status === 'ready' || (status === 'partial' && retry === null)) return status;
      }).immediate();
      if (report) this.onReport?.(report);
    } finally {
      this.active = undefined;
      this.activeId = undefined;
    }
  }
}
