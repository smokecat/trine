import { useState } from 'react';
import { ResourceNameSchema, type WatchPlan, type SuperCommand } from '@trine/core';
import { taskNumber, type SuperSnapshot } from '../../lib/super-agent.ts';

const field = 'w-full min-w-0 rounded border border-border bg-surface px-2 py-1';
const button = 'rounded border border-border px-2 py-1 hover:bg-surface disabled:opacity-50';
const stamp = (at: number) => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Singapore' });
const statuses = { sleeping: '等待唤醒', completed: '已达标', paused: '已暂停', stopped: '已停止', idle: '未启用' };
const conditions = { any: '任意变化', blocked: '待处理或未勾完', complete: '全部完成' };
const causes = { start: '首次', daily: '定时', event: '变化', deadline: '到期', retry: '重试', access: '范围核对' };

function describe({ source, trigger: t }: WatchPlan, state: SuperSnapshot) {
  const scope =
    source.kind === 'tasks'
      ? source.ids.map((id) => taskNumber(state, id) || id).join('、')
      : source.space + '/' + source.name;
  const time = t.mode !== 'change' && new Date(t.minute * 60000).toISOString().slice(11, 16);
  return (
    scope +
    ' · ' +
    (t.mode === 'change'
      ? '事件 · ' + conditions[t.condition]
      : t.mode === 'daily'
        ? `每天 ${time} · ${t.always ? '每期交付' : '变化时交付'}`
        : `变化时及每天 ${time} · 至多 ${t.rounds} 轮 · 截至 ${stamp(t.until)}`)
  );
}

export default function WatchPanel({
  state,
  busy,
  send,
  select,
}: {
  state: SuperSnapshot;
  busy: boolean;
  send(action: SuperCommand['action']): void;
  select(id: string): void;
}) {
  const id = state.selected ?? '';
  const watch = state.watches?.find((w) => w.conversationId === id);
  const target = { conversationId: id, expectedRevision: state.revision, revision: watch?.revision ?? 0 };
  const [mode, setMode] = useState('daily');
  const [tasks, setTasks] = useState(!!state.tasks.length);
  const [error, setError] = useState('');
  const prepare = (plan: WatchPlan) => send({ type: 'watch.prepare', ...target, plan });
  const control = (operation: 'stop' | 'pause' | 'remove' | 'discard') =>
    send({ type: 'watch.control', ...target, operation });
  const draft = watch?.draft;
  const active = watch?.active;
  return (
    <section className="my-3 space-y-3 text-sm [overflow-wrap:anywhere]">
      <h3 className="font-medium">主动任务 · 新加坡时间</h3>
      <p className="text-text-2">
        每个话题一条，整台机器最多 12 条。仅本机读取，结果同步给获准设备。离线也会检查，不调用模型。
      </p>
      {state.watches
        ?.filter((w) => w.conversationId !== id)
        .map((w) => (
          <button className={button} key={w.conversationId} disabled={busy} onClick={() => select(w.conversationId)}>
            {state.topics.find((t) => t.id === w.conversationId)?.short} {w.active?.plan.goal ?? w.draft?.plan.goal} ·{' '}
            {statuses[w.status]}
          </button>
        ))}
      {!id ? (
        <p>先选择或创建话题，再设置主动任务。</p>
      ) : (
        <>
          <strong>{state.topics.find((t) => t.id === id)?.title}</strong>
          {watch && (
            <div className="space-y-2 rounded-xl border border-border p-3">
              {active && (
                <>
                  <p>
                    v{watch.version} · {active.plan.goal} · {statuses[watch.status]} · {watch.rounds} 轮
                  </p>
                  <p>{describe(active.plan, state)}</p>
                  {watch.next && (active.plan.trigger.mode !== 'goal' || watch.next < active.plan.trigger.until) && (
                    <p>下次定时 {stamp(watch.next)}</p>
                  )}
                  {watch.reason && <p>{watch.reason}</p>}
                  <div className="flex flex-wrap gap-2">
                    {watch.status === 'sleeping' && (
                      <button disabled={busy} className={button} onClick={() => control('pause')}>
                        暂停
                      </button>
                    )}
                    {['sleeping', 'paused'].includes(watch.status) && (
                      <button disabled={busy} className={button} onClick={() => control('stop')}>
                        停止
                      </button>
                    )}
                    {watch.status !== 'sleeping' && (
                      <button disabled={busy} className={button} onClick={() => prepare(active.plan)}>
                        重新试跑
                      </button>
                    )}
                    {watch.previous && (
                      <button className={button} disabled={busy} onClick={() => prepare(watch.previous!)}>
                        试跑上一版
                      </button>
                    )}
                  </div>
                  {watch.history.map((row, i) => (
                    <p key={i} className="text-xs">
                      {stamp(row.at)} · v{row.version} · {causes[row.cause]}
                      {row.silent && ' · 静默'}
                      <br />
                      {row.summary}
                    </p>
                  ))}
                </>
              )}
              {draft && (
                <div className="space-y-2">
                  <strong>
                    待确认 v{watch.version + 1} · {draft.plan.goal}
                  </strong>
                  <p>{describe(draft.plan, state)}</p>
                  <p role="status">{draft.trial}</p>
                  <details>
                    <summary>查看程序和范围</summary>
                    <pre className="whitespace-pre-wrap break-all text-xs">
                      watch-v1 · 本机报告{'\n'}
                      {JSON.stringify(draft.plan, null, 2)}
                      {'\n'}
                      {draft.pin}
                    </pre>
                  </details>
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => send({ type: 'watch.approve', ...target, pin: draft.pin })}
                  >
                    {active ? '确认替换并重计轮次' : '确认启用'}
                  </button>{' '}
                  <button className={button} disabled={busy} onClick={() => control('discard')}>
                    丢弃试跑
                  </button>
                </div>
              )}
              {watch.status !== 'sleeping' && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('移除本话题的主动任务及其报告？')) control('remove');
                  }}
                >
                  移除规则
                </button>
              )}
            </div>
          )}
          <details open={!watch}>
            <summary className="cursor-pointer">{watch ? '设置新版本' : '添加规则'}</summary>
            <form
              className="mt-2 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const value = (key: string) => String(form.get(key) ?? '').trim();
                const minute = Date.parse('2000-01-01T' + value('time') + 'Z') / 60000 - Date.UTC(2000, 0, 1) / 60000;
                const ids = form.getAll('task').map(String);
                const [space, name, ...rest] = value('note').split('/');
                if (
                  tasks
                    ? !ids.length || ids.length > 8
                    : !ResourceNameSchema.safeParse(space).success ||
                      !ResourceNameSchema.safeParse(name).success ||
                      rest.length
                ) {
                  setError(tasks ? '请选择 1 至 8 项任务' : '请填写项目名和文档名，以 / 分隔');
                  return;
                }
                if (!value('goal')) {
                  setError('请填写目标');
                  return;
                }
                setError('');
                prepare({
                  goal: value('goal'),
                  source: tasks ? { kind: 'tasks', ids } : { kind: 'checklist', space: space!, name: name! },
                  trigger:
                    mode === 'daily'
                      ? { mode, minute, always: form.has('always') }
                      : mode === 'change'
                        ? { mode, condition: value('filter') as keyof typeof conditions }
                        : {
                            mode: 'goal',
                            minute,
                            rounds: Number(value('rounds')),
                            until: Date.now() + Number(value('days')) * 86400000,
                          },
                });
              }}
            >
              <input
                className={field}
                name="goal"
                aria-label="目标"
                required
                maxLength={120}
                placeholder="目标，例如跟进弱网验收"
              />
              <select
                aria-label="检查来源"
                className={field}
                value={tasks ? 'tasks' : 'note'}
                onChange={(e) => setTasks(e.target.value === 'tasks')}
              >
                <option value="tasks">本话题任务</option>
                <option value="note">项目文档清单</option>
              </select>
              {tasks ? (
                <div className="max-h-48 overflow-auto">
                  {!state.tasks.length && '当前话题暂无任务'}
                  {state.tasks.map((t) => (
                    <label className="block" key={t.id}>
                      <input type="checkbox" name="task" value={t.id} /> {taskNumber(state, t.id)} {t.goal.slice(0, 64)}
                    </label>
                  ))}
                </div>
              ) : (
                <>
                  <input name="note" className={field} aria-label="项目文档" required placeholder="项目名/文档名" />
                  <p>请先保存项目文档。读取以 - [ ] 或 - [x] 开头的清单行。增删、改名或重排条目后须重新确认。</p>
                </>
              )}
              {tasks && (
                <p>以直答、执行者回复或汇总返回为准。仅主控回复、部分结果与研发任务须人工核对。不会判断内容正确性。</p>
              )}
              <select className={field} aria-label="触发方式" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="daily">每日定时</option>
                <option value="change">事件与条件</option>
                <option value="goal">持续跟进</option>
              </select>
              {mode !== 'change' && (
                <label className="block">
                  每日检查时间
                  <input type="time" name="time" className={field} required defaultValue="09:00" />
                </label>
              )}
              {mode === 'daily' ? (
                <label>
                  <input name="always" type="checkbox" /> 无变化也交付
                </label>
              ) : mode === 'change' ? (
                <label>
                  首次和变化时检查，符合条件才交付
                  <select name="filter" className={field}>
                    {Object.entries(conditions).map(([key, value]) => (
                      <option key={key} value={key}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <>
                  <label className="block">
                    最多轮数
                    <input className={field} type="number" min="1" max="100" required defaultValue="10" name="rounds" />
                  </label>
                  <label className="block">
                    跟进天数
                    <input className={field} type="number" min="1" max="365" required defaultValue="7" name="days" />
                  </label>
                  <p>
                    首次、变化及定时检查。全部{tasks ? '收齐回复' : '勾选'}
                    即结束，需人工处理、连续三轮无进展或轮次用尽时暂停。
                  </p>
                </>
              )}
              {error && <p role="alert">{error}</p>}
              <div>
                <button disabled={busy} className={button}>
                  生成并试跑
                </button>
              </div>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
