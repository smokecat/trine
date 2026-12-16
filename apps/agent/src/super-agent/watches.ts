import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { WatchPlanSchema, WatchSchema, type Watch, type WatchPlan, type SuperCommand } from '@trine/core';

type Command = Extract<SuperCommand['action'], { type: `watch.${string}` }>;
type Runtime = {
  device?: string;
  grant?: string;
  mark?: string;
  baseline?: string;
  best: number;
  stalled: number;
  failures: number;
  retry?: number;
  started?: boolean;
};
type Row = { view: string; runtime: string };
type Evidence = {
  baseline: string;
  mark: string;
  done: number;
  progress: number;
  total: number;
  blocked: boolean;
  summary: string;
};
type Report = Watch['history'][number];
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const day = 86400000;
function nextSlot(now: number, minute: number) {
  const offset = (minute - 480) * 60000;
  return (Math.floor((now - offset) / day) + 1) * day + offset;
}

// watch-v1 is a closed, declarative program. The interpreter has just two
// read operations and a local report sink. No callbacks supplied by clients.
function condition(plan: WatchPlan, e: Evidence) {
  const t = plan.trigger;
  if (t.mode !== 'change' || t.condition === 'any') return true;
  return t.condition === 'blocked' ? e.blocked : e.done === e.total;
}
function compile(topic: string, plan: WatchPlan, sample: Evidence) {
  const pass = condition(plan, { ...sample, done: sample.total, blocked: false });
  const fail = condition(plan, { ...sample, done: 0, blocked: true });
  const filter = plan.trigger.mode === 'change' ? plan.trigger.condition : 'any';
  if (pass !== (filter !== 'blocked') || fail !== (filter !== 'complete')) throw Error('Failed trial');
  return {
    plan,
    pin: hash(['watch-v1', topic, WatchPlanSchema.parse(plan), sample.baseline, 'local-report']),
    trial: sample.summary + ' · 条件' + (condition(plan, sample) ? '匹配' : '未匹配') + ' · 正反例通过',
  };
}

export class Watches {
  constructor(
    private db: Database,
    private now: () => number,
    private note: (space: string, name: string) => { version?: number; text?: string },
    private grant: (device: string) => string | undefined,
    private steps: (task: string, attempt: string) => { role: string; status: string }[] = () => [],
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS watches(topic TEXT PRIMARY KEY, view TEXT NOT NULL, runtime TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS watch_revisions(topic TEXT PRIMARY KEY, revision INTEGER NOT NULL)`);
  }
  view() {
    return this.db
      .query<{ view: string }, []>('SELECT view FROM watches ORDER BY rowid DESC')
      .all()
      .map((row) => WatchSchema.parse(JSON.parse(row.view)));
  }
  private save(w: Watch, run: Runtime) {
    this.db.run('INSERT OR REPLACE INTO watches VALUES(?,?,?)', [
      w.conversationId,
      JSON.stringify(WatchSchema.parse(w)),
      JSON.stringify(run),
    ]);
  }
  private read(topic: string, source: WatchPlan['source']): Evidence {
    if (source.kind === 'checklist') {
      const { version, text } = this.note(source.space, source.name);
      if (!version || !text) throw Error('Missing document');
      const items = [...text.matchAll(/^[ \t]*[-*] \[([ xX])\][ \t]+(\S[^\r\n]*)/gm)];
      if (!items.length) throw Error('Missing checklist');
      const checks = items.map((item) => item[1] !== ' ');
      const done = checks.filter(Boolean).length;
      return {
        baseline: hash(items.map((item) => item[2]!.trim())),
        mark: hash(checks),
        done,
        progress: done,
        total: checks.length,
        blocked: done < checks.length,
        summary: `清单 v${version} · 已勾选 ${done}/${checks.length}`,
      };
    }
    const rows = source.ids.map((id) => {
      const task = this.db
        .query<{ status: string; reason: string | null; attemptId: string | null }, [string, string]>(
          'SELECT status,reason,attemptId FROM tasks JOIN links ON tasks.id=links.taskId WHERE conversationId=? AND tasks.id=?',
        )
        .get(topic, id);
      if (!task) throw Error('Missing task');
      const steps = task.attemptId ? this.steps(id, task.attemptId) : [];
      // A text turn ends in waiting/answered even when only a partial answer
      // came back. Require a final step and never infer success from prose.
      const returned =
        task.reason === 'answered' &&
        steps.some(
          (s) => ['direct', 'worker', 'refine', 'merge', 'synthesis'].includes(s.role) && s.status === 'returned',
        ) &&
        !steps.some((s) => ['unknown', 'interrupted', 'failed', 'running'].includes(s.status));
      return { ...task, steps, returned };
    });
    const done = rows.filter((t) => t.status === 'delivered' || t.returned).length;
    const blocked = rows.filter((t) => !t.returned && ['waiting', 'cancelled', 'verifying'].includes(t.status)).length;
    const finished = rows.reduce(
      (n, t) => n + t.steps.filter((s) => s.status === 'returned' || s.status === 'passed').length,
      0,
    );
    return {
      baseline: hash(source.ids),
      mark: hash(rows),
      done,
      progress: done + finished,
      total: rows.length,
      blocked: !!blocked,
      summary: `已收齐回复或交付 ${done}/${rows.length} · 完成步骤 ${finished} · 待核对或已取消 ${blocked}`,
    };
  }

  // Called inside the command receipt transaction. Editing never interrupts
  // the last approved program. Activation repeats the trial against live scope.
  change(device: string, action: Command) {
    const { conversationId: topic } = action;
    const row = this.db.query<Row, [string]>('SELECT * FROM watches WHERE topic=?').get(topic);
    const w: Watch = row
      ? WatchSchema.parse(JSON.parse(row.view))
      : { conversationId: topic, revision: 0, version: 0, status: 'idle', rounds: 0, history: [] };
    if (w.revision !== action.revision || (!row && this.view().length >= 12)) return false;
    let run: Runtime = row ? JSON.parse(row.runtime) : { best: -1, stalled: 0, failures: 0 };
    if (action.type === 'watch.control') {
      if (!row) return false;
      if (action.operation === 'remove') {
        if (w.status === 'sleeping') return false;
        this.db.run('DELETE FROM watches WHERE topic=?', [topic]);
        return true;
      }
      if (action.operation === 'discard') {
        if (!w.draft) return false;
        delete w.draft;
      } else {
        if (w.status !== 'sleeping' && !(w.status === 'paused' && action.operation === 'stop')) return false;
        w.status = action.operation === 'stop' ? 'stopped' : 'paused';
        delete w.next;
        w.reason = '手动操作';
      }
    } else {
      const plan = action.type === 'watch.prepare' ? action.plan : w.draft?.plan;
      const now = this.now();
      if (!plan || (plan.trigger.mode === 'goal' && plan.trigger.until <= now)) return false;
      const evidence = this.read(topic, plan.source);
      const program = compile(topic, plan, evidence);
      if (action.type === 'watch.prepare') w.draft = program;
      else {
        const grant = this.grant(device);
        if (!grant || action.pin !== program.pin || action.pin !== w.draft?.pin) return false;
        if (w.active && w.active.pin !== program.pin) w.previous = w.active.plan;
        w.active = program;
        delete w.draft;
        delete w.reason;
        delete w.next;
        w.version++;
        w.rounds = 0;
        w.status = 'sleeping';
        run = { device, grant, baseline: evidence.baseline, best: -1, stalled: 0, failures: 0 };
        if (plan.trigger.mode !== 'change') w.next = nextSlot(now, plan.trigger.minute);
        if (plan.trigger.mode === 'daily') run.started = true;
      }
    }
    // Do not recycle a confirmation revision when a topic's rule is removed.
    w.revision = this.db
      .query<{ revision: number }, [string]>(
        `INSERT INTO watch_revisions VALUES(?,1)
      ON CONFLICT(topic) DO UPDATE SET revision=revision+1 RETURNING revision`,
      )
      .get(topic)!.revision;
    this.save(w, run);
    return true;
  }

  tick() {
    this.db
      .transaction(() => {
        const now = this.now();
        for (const row of this.db
          .query<Row, []>("SELECT * FROM watches WHERE json_extract(view,'$.status')='sleeping'")
          .all()) {
          const w = WatchSchema.parse(JSON.parse(row.view));
          const run: Runtime = JSON.parse(row.runtime);
          const program = w.active!;
          const t = program.plan.trigger;
          const report = (cause: Report['cause'], summary: string, silent = false) => {
            w.history.unshift({ at: now, version: w.version, summary, cause, silent });
            w.history.length = Math.min(6, w.history.length);
          };
          const finish = (status: Watch['status'], reason: string) => {
            w.status = status;
            w.reason = reason;
            delete w.next;
          };
          let authorized = false;
          try {
            authorized = !!run.grant && this.grant(run.device!) === run.grant;
          } catch {
            /* Fail closed. */
          }
          if (!authorized) {
            finish('paused', '授权已变化，请重新确认');
            report('access', w.reason!);
          } else if (t.mode === 'goal' && now >= t.until) {
            finish('stopped', '跟进期限已到');
            report('deadline', w.reason!);
          } else {
            const due = w.next !== undefined && now >= w.next;
            if (run.retry && now < run.retry) continue;
            if (!run.retry && t.mode === 'daily' && !due) continue;
            if (due && t.mode !== 'change') {
              w.next = nextSlot(now, t.minute);
              if (t.mode === 'daily' && now - (w.next - day) >= day / 2 && !run.retry) {
                this.save(w, run);
                continue;
              }
            }
            let e: Evidence;
            try {
              e = this.read(w.conversationId, program.plan.source);
            } catch {
              run.failures++;
              if (run.failures >= 3) finish('paused', '读取失败，请核对来源');
              else run.retry = now + run.failures * 60000;
              report('retry', w.reason ?? '读取失败，稍后重试');
              this.save(w, run);
              continue;
            }
            if (run.baseline !== e.baseline || compile(w.conversationId, program.plan, e).pin !== program.pin) {
              finish('paused', '检查范围或程序已变化，请重新试跑');
              report('access', w.reason!);
            } else {
              const changed = run.mark !== e.mark;
              if (run.started && !due && !changed && !run.retry) continue;
              const cause = run.retry ? 'retry' : due ? 'daily' : run.started ? 'event' : 'start';
              const silent =
                !condition(program.plan, e) || (!run.retry && !changed && !(t.mode === 'daily' && t.always));
              run.started = true;
              run.mark = e.mark;
              run.failures = 0;
              delete run.retry;
              w.rounds++;
              if (t.mode === 'goal') {
                run.stalled = e.progress > run.best ? 0 : run.stalled + 1;
                run.best = Math.max(run.best, e.progress);
                if (e.done === e.total) finish('completed', '验收条件已满足');
                else if (program.plan.source.kind === 'tasks' && e.blocked) finish('paused', '任务需人工核对');
                else if (w.rounds >= t.rounds) finish('paused', '轮次用尽');
                else if (run.stalled >= 3) finish('paused', '连续三轮无进展');
              }
              report(cause, e.summary + (w.reason ? ' · ' + w.reason : ''), silent && !w.reason);
            }
          }
          this.save(w, run);
        }
      })
      .immediate();
  }
}
