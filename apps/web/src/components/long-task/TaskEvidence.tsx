import type { LongTask } from '@trine/core';
import { formatDateTime, formatDuration } from '@/lib/format.ts';
import { taskLabels } from '@/lib/long-tasks.ts';
import { checkText, outcomeLabels } from './task-spec.ts';

function EvidenceText({ value }: { value: string }) {
  return <pre dir="auto" className="bg-surface-2 max-h-64 overflow-auto rounded-lg p-2.5 text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</pre>;
}

export function TaskEvidence({ task }: { task: LongTask }) {
  const records = task.verifications;
  return (
    <>
      <section aria-label="验收记录" className="space-y-2">
        <h3 className="font-medium">验收记录 · {records.length}</h3>
        {!records.length && <p className="text-text-3 text-xs">暂无验收证据。Codex 报告完成后由 Agent 单独核实。</p>}
        {records.map((v, i) => {
          const manual = v.checks?.length === 0;
          return (
            <details className="border-border rounded-xl border px-3" key={v.startedAt + '-' + i}
              open={i === records.length - 1}>
              <summary className="cursor-pointer py-2.5 text-[13px] pointer-coarse:min-h-11">
                第 {i + 1} 次 · {manual ? '未设置自动检查' : outcomeLabels[v.status]}
                <span className="text-text-3 ml-1.5 text-xs tabular">{formatDateTime(v.finishedAt)}</span>
              </summary>
              <div className="space-y-3 pb-3 text-xs">
                {v.results.map(item => {
                  const check = v.checks?.[item.index];
                  return (
                    <div key={item.index} className="space-y-1.5">
                      <p className="text-text-2">
                        <span className={item.status === 'passed' ? 'text-green' : 'text-amber'}>
                          第 {item.index + 1} 项 · {outcomeLabels[item.status]}
                        </span>
                        {item.exitCode !== undefined && ' · 退出码 ' + item.exitCode} · {formatDuration(item.durationMs)}
                      </p>
                      {check && <p className="font-mono whitespace-pre-wrap">{checkText(check)}</p>}
                      {item.output && <EvidenceText value={item.output} />}
                    </div>
                  );
                })}
                {v.changes && <div className="space-y-1.5"><h4 className="font-medium">变更摘要</h4><EvidenceText value={v.changes} /></div>}
                {!v.changes && !v.results.length && <p className="text-text-3">本次未返回检查明细或变更摘要。</p>}
              </div>
            </details>
          );
        }).reverse()}
      </section>
      {task.report && (
        <section aria-label="模型报告" className="space-y-2">
          <h3 className="font-medium">Codex 报告</h3>
          <p className="text-text-2 max-h-80 overflow-y-auto text-[13px] leading-relaxed whitespace-pre-wrap">{task.report}</p>
        </section>
      )}
      <details>
        <summary className="cursor-pointer py-2 font-medium pointer-coarse:min-h-11">执行历史 · {task.history.length}</summary>
        <ol className="space-y-2 border-l border-border pl-3 text-xs">
          {task.history.map((event, i) => (
            <li className="space-y-0.5" key={i}>
              <span className="text-text-3 tabular">{formatDateTime(event.at)} · {taskLabels[event.status]}</span>
              <p>{event.message}</p>
            </li>
          )).reverse()}
        </ol>
      </details>
    </>
  );
}
