import { useState } from 'react';
import type { NativeGroup } from '@trine/core';
import { Button } from '@/components/ui/button.tsx';
import { structured, useTicketTime } from './NativeTimeline.tsx';

function approvalReason(text:string) {
  try {
    const data = JSON.parse(text);
    if (typeof data?.approvalReason === 'string') return data.approvalReason;
  } catch { /* Earlier agents can send plain text. */ }
  return 'Trine 要求确认本次操作，未提供具体规则';
}

// Mount by ticket so a new question never inherits the previous reply.
export function NativeQuestion({pending,busy,answer}: {
  pending: NonNullable<NativeGroup['pending']>;
  busy: boolean;
  answer(value: boolean | string): void;
}) {
  const [reply,setReply] = useState('');
  const now = useTicketTime([pending.expires]);
  const label = pending.kind === 'approval' ? '请求授权' : '主控提问';
  function submit(value:boolean|string) {
    if (!busy && Date.now() < pending.expires) answer(value);
  }
  if (now >= pending.expires) return <section className="nc-question" aria-label={label}>
    <strong>{label} · {pending.ticket.slice(0,8)} 已过期，请核对最新状态。</strong>
  </section>;
  return <section className="nc-question" aria-label={label}>
    <strong>{label} · {pending.ticket.slice(0,8)} · {new Date(pending.expires).toLocaleTimeString()} 前有效</strong>
    <p className="text-sm">{pending.kind === 'approval'
      ? approvalReason(pending.question) + '。批准仅适用于下面这次调用。'
      : '主控正在等待补充信息。答复不会授予工具权限。'}</p>
    <pre>{pending.kind === 'approval' ? structured(pending.question) : pending.question}</pre>
    {pending.kind === 'question' ? <>
      <textarea aria-label="答复主控" rows={2} maxLength={8192} value={reply} onChange={e => setReply(e.target.value)}/>
      <Button disabled={busy || !reply.trim()} onClick={() => submit(reply)}>提交答复</Button>
    </> : <div className="flex flex-wrap gap-3">
      <Button variant="outline" disabled={busy} onClick={() => submit(false)}>拒绝</Button>
      <Button disabled={busy} onClick={() => submit(true)}>批准本次操作</Button>
    </div>}
  </section>;
}
