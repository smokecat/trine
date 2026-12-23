/**
 * 连续工具调用的默认折叠组：把密集的过程记录收成一行摘要，点击按需展开为完整工具卡列表。
 *
 * 组内只包含空思考占位和已结束且无错误的工具调用（运行中 / 失败工具留在外层原位），
 * 因此本组件不吃 1s tick，用 `memo` 挡在高频计时重渲染之外。
 */
import { memo, useEffect, useMemo, useState } from 'react';
import type { BgTask } from '@trine/core';
import { isSubagentTool } from '@/lib/tool-tree.ts';
import { cn } from '@/lib/utils.ts';
import { AssistantMessage } from './Messages.tsx';
import { ToolCard } from './ToolCard.tsx';
import { type GroupEntry, summarizeToolGroup } from './tool-groups.ts';

export type LoadToolSummaries = (ids: readonly string[]) => Promise<void>;

/** 只在卡头可见时挂载。同样的 id 在流式更新、计时或详情回填时不会反复发请求。 */
export function ToolSummaryLoader({ ids, load }: { ids: string[]; load: LoadToolSummaries | undefined }) {
  const [error, setError] = useState<string>();
  const [batch, setBatch] = useState(() => new Set(ids));
  // 预览和正式回放可能分批补齐同一组。缺口缩小时仍等原请求，出现新工具才发起下一批。
  useEffect(() => {
    if (ids.some(id => !batch.has(id))) setBatch(new Set(ids));
  }, [ids, batch]);
  useEffect(() => {
    if (!load) return;
    let current = true;
    setError(undefined);
    void load([...batch]).catch((err: unknown) => {
      if (current) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { current = false; };
  }, [batch, load]);
  return (
    <li role="status" data-testid="tool-summaries" className="text-text-3 px-2 text-xs">
      {!load ? '正在获取 Agent 信息…' : error === undefined ? '正在加载工具摘要…' : (
        <span className="text-amber">
          {error}
          <button type="button" className="ml-2 underline pointer-coarse:min-h-11" onClick={() => setBatch(new Set(ids))}>
            重试
          </button>
        </span>
      )}
    </li>
  );
}

export const ToolGroup = memo(function ToolGroup({
  entries,
  open,
  onToggleGroup,
  onLoadChildren,
  onLoadDetails,
  onLoadSummaries,
  historyUnknown,
  detailsUnknown,
  tasksByTool,
  bgStale,
  onEntryRender,
}: {
  entries: readonly GroupEntry[];
  open: boolean;
  onToggleGroup: (entries: readonly GroupEntry[]) => void;
  onLoadChildren: ((toolUseId: string) => Promise<void>) | undefined;
  onLoadDetails: ((toolUseId: string) => Promise<{ found: boolean }>) | undefined;
  onLoadSummaries: LoadToolSummaries | undefined;
  historyUnknown: boolean;
  detailsUnknown: boolean;
  tasksByTool: ReadonlyMap<string, BgTask>;
  bgStale: boolean;
  onEntryRender?: ((entryId: string) => void) | undefined;
}): React.JSX.Element {
  const summary = useMemo(() => summarizeToolGroup(entries), [entries]);
  const missing = open ? entries.flatMap(e => e.kind === 'tool' && e.summaryOmitted ? [e.id] : []) : [];
  const statusText = summary.warnCount > 0
    ? `⚠ ${summary.warnCount} 警告${summary.durationText ? ` · ${summary.durationText}` : ''}`
    : `✓${summary.durationText ? ` ${summary.durationText}` : ''}`;

  return (
    <li
      data-testid="tool-group"
      data-count={summary.count}
      data-thinking-count={summary.thinkingCount}
      data-open={String(open)}
      data-warn-count={summary.warnCount}
      className="border-border bg-surface-2 overflow-hidden rounded-xl border text-[13px]"
    >
      <button
        type="button"
        data-testid="tool-group-toggle"
        aria-expanded={open}
        title={summary.timeRangeTitle}
        className="hover:text-text flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors pointer-coarse:min-h-11"
        onClick={() => onToggleGroup(entries)}
      >
        <span aria-hidden className="text-text-3 w-[18px] shrink-0 text-center text-[12px]">
          {open ? '▾' : '▸'}
        </span>
        <span data-testid="tool-group-count" className="text-text-2 font-medium">
          {summary.thinkingCount > 0 && `${summary.thinkingCount} 次思考`}
          {summary.thinkingCount > 0 && summary.count > 0 && ' · '}
          {summary.count > 0 && `${summary.count} 次工具调用`}
        </span>
        <span
          data-testid="tool-group-summary"
          className="text-text-3 min-w-0 flex-1 truncate font-mono text-[12px]"
          title={summary.breakdown}
        >
          {summary.breakdown}
        </span>
        <span
          data-testid="tool-group-status"
          title={summary.timeRangeTitle}
          className={cn(
            'tabular shrink-0 font-mono text-[12px]',
            summary.warnCount > 0 ? 'text-amber' : 'text-green',
          )}
        >
          {summary.count > 0 && statusText}
        </span>
      </button>
      {open && (
        <ol data-testid="tool-group-items" className="border-border flex flex-col gap-1.5 border-t px-2 py-2">
          {missing.length > 0 && <ToolSummaryLoader ids={missing} load={onLoadSummaries} />}
          {entries.map((entry) => {
            const key = `${entry.kind}:${entry.id}`;
            onEntryRender?.(key);
            if (entry.kind === 'assistant') return <AssistantMessage key={key} entry={entry} />;
            const bgTask = isSubagentTool(entry.toolName) ? tasksByTool.get(entry.id) : undefined;
            return (
              <ToolCard
                key={key}
                entry={entry}
                runningElapsedMs={null}
                onLoadChildren={onLoadChildren}
                onLoadDetails={onLoadDetails}
                historyUnknown={historyUnknown}
                detailsUnknown={detailsUnknown}
                bgTask={bgTask}
                bgStale={bgTask === undefined ? false : bgStale}
                now={0}
              />
            );
          })}
        </ol>
      )}
    </li>
  );
});
