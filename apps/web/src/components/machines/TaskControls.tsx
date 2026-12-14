import { useState } from 'react';
import type { SuperCommand } from '@trine/core';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';

type Task = SuperSnapshot['tasks'][number];
const stepLabel = { implementation: '实现', samples: '样本', integration: '集成' };
const stepState = { running: '进行中', succeeded: '已返回', failed: '失败', interrupted: '已中断' };

type Action = SuperCommand['action'];

const verdicts = { passed: '通过', checker_rejected: '签名者否决', item_failed: '检查项失败', unverified: '证据未验证' };
const outcomes = { passed: '通过', failed: '失败', unverified: '未验证' };

function FileReport({ report, development }: { development?: boolean; report: NonNullable<Task['fileReport']> }) {
  return <div className="bg-surface-2 space-y-2 rounded-lg p-3">
    <p>{development ? '未合并 · 下列为签名验收中的文件检查项，套件失败也会阻止交付。' : '仅核对导出文件，不代表已运行项目测试。'}</p>
    {(['review', 'tests'] as const).map(role => {
      const { verdict, items } = report[role];
      return <details key={role}>
        <summary className="cursor-pointer">{role === 'review' ? '审查组' : '测试组'} · {verdicts[verdict]}（{items.length} 项）</summary>
        <ol className="flex flex-wrap gap-2">
          {items.map((item, index) => <li key={index}>#{index + 1} {outcomes[item]}</li>)}
        </ol>
      </details>;
    })}
  </div>;
}

export function TaskControls({ task, revision, busy, send, toggleReport, development }: {
  development?: boolean;
  toggleReport?: () => void;
  task: Task;
  revision: number;
  busy: boolean;
  send: (action: Action) => void;
}) {
  const [dialog, setDialog] = useState<'cancel' | 'retry' | 'revise' | 'pause'>();
  const [goal, setGoal] = useState(task.goal);
  const target = { taskId: task.id, taskRevision: task.taskRevision, expectedRevision: revision };
  const { status, approval, evidence } = task;
  const confirmations = {
    cancel: ['取消任务', '所有关联话题都会停止跟进。已发生的操作无法撤回，取消后不能重试。'],
    retry: ['重新执行', '请先核对上一次尝试已结束。未变化的纯准备步骤可能复用，旧候选和验收结果会失效。'],
    pause: ['暂停任务', '会请求中止执行并丢弃候选及旧审批。执行器退出前不能重试。'],
    revise: ['修订要求', '将请求中止当前工作并使旧候选、审批和验收失效。保存后需手动重新执行。'],
  };
  if (status === 'cancelled') return null;
  if (task.ownership === 'other') return <p>其他设备已接管，等待归还。</p>;
  if (task.ownership === 'mine') return <Button disabled={busy} onClick={() =>
    send({ type: 'task.takeover', ...target, release: true })}>归还控制权（保持等待）</Button>;
  if (status === 'waiting' && task.ownership === 'draining') return <p>等待执行器退出后可接管。</p>;
  return <>
    {task.steps && task.steps.length > 0 && <ol className="text-text-2 flex flex-wrap gap-3">
      {task.steps.map(item => <li key={item.step}>{stepLabel[item.step]} · {stepState[item.status]}</li>)}
    </ol>}
    {toggleReport && (status === 'delivered' || task.reason === 'verification_failed') &&
      <Button variant="outline" disabled={busy} onClick={toggleReport} aria-expanded={task.fileReport !== undefined}>
        {task.fileReport === undefined ? '查看文件检查报告' : '收起文件检查报告'}
      </Button>}
    {toggleReport && task.fileReport === null && <p>当前版本没有可核验的文件检查报告。</p>}
    {toggleReport && task.fileReport ? <FileReport development={development} report={task.fileReport} /> : evidence.review !== undefined && <p>独立审查{evidence.review ? '通过' : '未通过'} · 测试{evidence.tests ? '通过' : '未通过'}</p>}
    {task.previous && <p className="text-text-2">旧版 #{task.previous.revision} 证据已失效 · 审查{task.previous.review ? '通过' : '未通过'} · 测试{task.previous.tests ? '通过' : '未通过'}</p>}
    {status === 'verifying' && !task.checksAvailable && <p>本机未配置独立验收。</p>}
    {status === 'verifying' && task.checksAvailable && (approval && approval.expiresAt > Date.now() ?
      <div className="bg-surface-2 rounded-lg p-3">
        <p>{development ? '仅授权本机独立审查和测试本次候选，不合并。拒绝后保留候选。' : '只允许本机合成审查与测试读取本次要求和候选一次，不写文件。拒绝后保留候选。'}</p>
        <p>有效至 {new Date(approval.expiresAt).toLocaleString()}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {[false, true].map(allow => <Button key={String(allow)} disabled={busy} variant={allow ? 'default' : 'outline'}
            onClick={() => send({ type: 'task.decide', ...target, ticket: approval.ticket, allow })}>
            {allow ? '允许本次验收' : '拒绝'}
          </Button>)}
        </div>
      </div> : <Button disabled={busy} variant="outline" onClick={() => send({ type: 'task.request', ...target })}>
        {approval ? '审批过期，重新申请' : '申请独立验收'}
      </Button>)}
    <div className="flex flex-wrap gap-2">
      {task.ownership === 'free' && status === 'waiting' && task.reason !== 'read_unknown' &&
        <Button disabled={busy} variant="outline" onClick={() =>
          send({ type: 'task.takeover', ...target, release: false })}>接管任务</Button>}
      {status !== 'delivered' && task.reason !== 'deadline_exceeded' && task.reason !== 'read_unknown' && <Button disabled={busy} size="sm" variant="outline"
        onClick={() => setDialog(status === 'waiting' ? 'retry' : 'pause')}>
        {status === 'waiting' ? '重新执行' : '暂停任务'}
      </Button>}
      {task.reason !== 'deadline_exceeded' && task.reason !== 'read_unknown' && <Button disabled={busy} size="sm" variant="outline" onClick={() => setDialog('revise')}>修订要求</Button>}
      {status !== 'delivered' && <Button disabled={busy} size="sm" variant="ghost" onClick={() => setDialog('cancel')}>取消任务</Button>}
    </div>
    {dialog && <ConfirmDialog open onOpenChange={open => { if (!open) setDialog(undefined); }}
      title={confirmations[dialog][0]!} confirmLabel={confirmations[dialog][0]}
      busy={busy} confirmDisabled={dialog === 'revise' && !goal.trim()}
      description={<>{confirmations[dialog][1]}{dialog === 'revise' &&
        <textarea className="border-border rounded-lg border p-2" aria-label="修订要求" maxLength={8192} rows={4}
          value={goal} onChange={e => setGoal(e.target.value)} />}</>}
      onConfirm={() => {
        setDialog(undefined);
        if (dialog === 'revise') send({ type: 'task.revise', ...target, goal: goal.trim() });
        else send({ type: `task.${dialog}`, ...target });
      }} />}
  </>;
}
