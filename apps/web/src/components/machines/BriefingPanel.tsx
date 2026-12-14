import type { SuperCommand } from '@trine/core';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';

const time = (at: number) => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Singapore' });
const labels = { pending: '待处理', reading: '正在读取', ready: '有更新', partial: '资料不完整', silent: '无变化', cancelled: '已取消' };

export function BriefingPanel({ subscription, rule, busy, send, expectedRevision }: {
  subscription?: boolean;
  rule: NonNullable<SuperSnapshot['briefing']>; busy: boolean; expectedRevision: number;
  send(action: SuperCommand['action']): void;
}) {
  const latest = rule.history[0];
  return <details className="border-border rounded-xl border p-3 text-sm">
    <summary className="cursor-pointer">工作日晨报 · {rule.enabled ? '已订阅' : '已暂停'}
      <span role="status">{latest && latest.status !== 'silent' && ' · ' + labels[latest.status]}</span>
    </summary>
    <p>周一至周五 09:00（Asia/Singapore）及本机来源事件。只读个人日历和待办，资料在本机综合，仅配对端可见。漏跑只补最近 12 小时内的一期，无变化时静默。</p>
    {subscription && <p>订阅后，机器会向 GitHub 查询登记的公开仓库，读取最近更新的 10 个开放议题或拉取请求。根据本机登记，晨报会读取本机快照，或向 Google 查询主日历日程数和可选的 Gmail 收件箱未读数。缺失或过期会标为读取失败。</p>}
    {rule.next && <p>下次定时 {time(rule.next)}</p>}
    <Button disabled={busy} variant="outline" onClick={() => {
      if (rule.enabled || window.confirm('允许本机定期读取日历和待办并向配对设备展示晨报？'))
        send({ type: 'brief.configure', enabled: !rule.enabled, revision: rule.revision, expectedRevision });
    }}>{rule.enabled ? '暂停后续晨报' : '订阅晨报'}</Button>
    {rule.history.map(row => <details key={row.id} className="my-2 break-words">
      <summary>{time(row.at)} · {labels[row.status]}</summary>
      {row.summary && <p>{row.summary}</p>}
      {['partial','ready','silent'].includes(row.status) && <>
        <p>日历 · {row.calendar ?? '读取失败'}</p><p>待办 · {row.todos ?? '读取失败'}</p>
        {row.status === 'partial' && <p>{row.retry ? '重试时间 ' + time(row.retry) : '未完成综合，已停止重试'}</p>}
      </>}
      {row.status === 'ready' && <Button disabled={busy} variant="outline" onClick={() =>
        send({ type: 'conversation.create', title: '晨报 ' + time(row.at), brief: row.id })}>引用本期新建话题</Button>}
      {(row.status === 'pending' || row.retry !== null) && <Button disabled={busy} variant="outline"
        onClick={() => send({ type: 'brief.cancel', id: row.id, expectedRevision })}>取消本期</Button>}
    </details>)}
  </details>;
}
