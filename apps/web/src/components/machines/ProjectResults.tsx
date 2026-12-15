import { CircleCheck, FileCode2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';

const develop = '[trine:develop] ';
// Only use the agent's report envelope to label cards. The action target and
// allowed operations always come from sourceProject, never from model text.
const header = /^独立测试和 Claude 评审通过。原仓未修改，未合并。\n([\s\S]{1,500})\n候选 ([a-f0-9]{64})\n工作树 [a-f0-9-]{36}\n\n/;
const interrupted = /^本地验证中断，未交付。可恢复候选 ([a-f0-9]{64})$/;

type Delivery = { goal: string; summary?: string; text?: string; cursor: number };

export function deliveries(state?: SuperSnapshot) {
  const results = new Map<string, Delivery>();
  if (!state?.sourceProject) return results;
  const tasks = new Map(state.tasks.map(t => [t.id, t]));
  for (const { reply, text, cursor } of state.messages) {
    if (reply?.type !== 'answer' || reply.invalid) continue;
    const task = tasks.get(reply.taskId);
    if (!task?.goal.startsWith(develop)) continue;
    const match = header.exec(text);
    const candidate = match?.[2] ?? interrupted.exec(text)?.[1];
    if (candidate && (!task.workflow || task.workflow.candidate === candidate)) results.set(candidate, {
      cursor, goal: task.goal.slice(develop.length), summary: match?.[1], text: match ? text : undefined,
    });
  }
  return results;
}

export function ProjectResults({ state, cursor, results, disabled, expanded, panel, toggle, accept, revise, history }: {
  state: SuperSnapshot;
  cursor?: number;
  results: Map<string, Delivery>;
  history?: boolean;
  disabled: boolean;
  expanded?: string;
  panel: ReactNode;
  toggle: (candidate: string, text?: string) => void;
  accept: (candidate: string) => void;
  revise: (goal: string) => void;
}) {
  const candidates = state.sourceProject!.candidates;
  const current = candidates.filter(c => results.get(c.candidate)?.cursor === cursor);
  const others = candidates.filter(c => !results.has(c.candidate));
  function card({ candidate, phase }: typeof candidates[number], index: number) {
    const result = results.get(candidate);
    const open = expanded === candidate;
    const resume = phase === 'reviewed';
    const accepted = phase === 'accepted';
    return <article key={candidate} className="border-border bg-surface space-y-3 rounded-2xl border p-4 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span role="status" className="bg-brand-soft text-brand-ink rounded-full px-2 py-1 text-xs font-medium">
          {resume ? '验证中断' : accepted ? '已确认完成' : '已交付'}
        </span>
        {!resume && <span className="text-green flex items-center gap-1 text-xs"><CircleCheck size={15} />测试和评审通过</span>}
      </div>
      <h3 className="whitespace-pre-wrap text-base font-semibold">{result?.goal ?? '项目修改 ' + (index + 1)}</h3>
      {result?.summary && <p className="whitespace-pre-wrap leading-relaxed">{result.summary}</p>}
      <p className="text-text-2 text-xs leading-relaxed">
        {resume ? '请恢复本地验证，通过后才能确认。' : accepted ? '已记录你的确认。原项目未改动，代码未合并或发布。' :
          '原项目未修改，未合并或发布。可选确认只记录你的认可。'}
      </p>
      {!resume && !accepted && <div className="flex flex-wrap gap-2">
        <Button className="h-11 flex-1" variant="ghost" disabled={disabled} onClick={() => accept(candidate)}>确认完成</Button>
        {result && <Button className="h-11 flex-1" variant="outline" disabled={disabled}
          onClick={() => revise(result.goal)}>继续修改</Button>}
      </div>}
      <Button variant={resume ? 'outline' : 'ghost'} className="h-10 w-full" disabled={disabled}
        aria-expanded={open} onClick={() => toggle(candidate, result?.text)}>
        <FileCode2 />{open ? '收起详情' : resume ? '恢复验证' : '查看修改详情'}
      </Button>
      {open && panel}
    </article>;
  }
  if (!history) return <>{current.map(card)}</>;
  return <>
    <p className="text-text-2">项目最近五份交付中未关联到本话题的记录。请先核对修改详情。</p>
    {!others.length && <p>没有其他交付。</p>}
    {others.map(card)}
  </>;
}
