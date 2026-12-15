import type { MachineInfo, SuperCommand } from '@trine/core';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';

const time = (at: number) => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Singapore' });
const labels = { pending: '待处理', reading: '正在读取', ready: '有更新', partial: '资料不完整', silent: '无变化', cancelled: '已取消' };

export function BriefingPanel({ source, subscription, rule, busy, send, expectedRevision }: {
  source?: NonNullable<MachineInfo['superAgent']>['briefSource'];
  subscription?: boolean;
  rule: NonNullable<SuperSnapshot['briefing']>; busy: boolean; expectedRevision: number;
  send(action: SuperCommand['action']): void;
}) {
  const github = '查询 GitHub 上已登记公开仓库最近更新的 10 个开放议题或拉取请求';
  const scope = !subscription ? '读取本机日历和待办' :
    source === 'github' ? '仅' + github :
    source === 'google' ? github + '，并向 Google 查询主日历日程数及已授权的 Gmail 未读数（如有）' :
    source === 'snapshot' ? github + '，并从本机快照读取日程数及可选的未读数' :
    github + '，并按机器登记读取本机快照或 Google 日程数及可选的未读数';
  const latest = rule.history[0];
  return <details className="border-border rounded-xl border p-3 text-sm">
    <summary className="cursor-pointer">工作日晨报 · {rule.enabled ? '已订阅' : '已暂停'}
      <span role="status">{latest && latest.status !== 'silent' && ' · ' + labels[latest.status]}</span>
    </summary>
    <p>周一至周五 09:00（新加坡时间）。漏跑只补最近 12 小时内的一期，无变化时静默。</p>
    <p>订阅后，机器会定期{scope}。手机离线时也会运行。</p>
    {rule.next && <p>下次定时 {time(rule.next)}</p>}
    <Button disabled={busy} variant="outline" onClick={() => {
      if (rule.enabled || window.confirm('允许本机定期' + scope + '并生成晨报？'))
        send({ type: 'brief.configure', enabled: !rule.enabled, revision: rule.revision, expectedRevision });
    }}>{rule.enabled ? '暂停后续晨报' : '订阅晨报'}</Button>
    {rule.history.map(row => <details key={row.id} className="my-2 break-words">
      <summary>{time(row.at)} · {labels[row.status]}</summary>
      {row.summary && <p>{row.summary}</p>}
      {['partial','ready','silent'].includes(row.status) && <>
        {source !== 'github' && <p>日历 · {row.calendar ?? '读取失败'}</p>}
        <p>{subscription ? 'GitHub' : '待办'} · {row.todos ?? '读取失败'}</p>
        {row.status === 'partial' && <p>{row.retry ? '重试时间 ' + time(row.retry) : '未完成综合，已停止重试'}</p>}
      </>}
      {row.status === 'ready' && <Button disabled={busy} variant="outline" onClick={() =>
        send({ type: 'conversation.create', title: '晨报 ' + time(row.at), brief: row.id })}>引用本期新建话题</Button>}
      {(row.status === 'pending' || row.retry !== null) && <Button disabled={busy} variant="outline"
        onClick={() => send({ type: 'brief.cancel', id: row.id, expectedRevision })}>取消本期</Button>}
    </details>)}
  </details>;
}
