import { useState } from 'react';
import type { NativeGroup } from '@trine/core';
import { Button } from '@/components/ui/button.tsx';
import { structured } from './NativeTimeline.tsx';

// Mount by ticket so a new question never inherits the previous reply.
export function NativeQuestion({pending,busy,answer}: {
  pending: NonNullable<NativeGroup['pending']>;
  busy: boolean;
  answer(value: boolean | string): void;
}) {
  const [reply,setReply] = useState('');
  const label = pending.kind === 'approval' ? '请求授权' : '主控提问';
  return <section className="nc-question" aria-label={label}>
    <strong>{label} · {new Date(pending.expires).toLocaleTimeString()} 前有效</strong>
    <pre>{pending.kind === 'approval' ? structured(pending.question) : pending.question}</pre>
    {pending.kind === 'question' ? <>
      <textarea aria-label="答复主控" rows={2} maxLength={8192} value={reply} onChange={e => setReply(e.target.value)}/>
      <Button disabled={busy || !reply.trim()} onClick={() => answer(reply)}>提交答复</Button>
    </> : <div className="flex flex-wrap gap-3">
      <Button variant="outline" disabled={busy} onClick={() => answer(false)}>拒绝</Button>
      <Button disabled={busy} onClick={() => answer(true)}>批准本次操作</Button>
    </div>}
  </section>;
}
