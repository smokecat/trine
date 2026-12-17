/**
 * 连续工具调用的默认折叠组：把密集的过程记录收成一行摘要，点击按需展开为完整工具卡列表。
 *
 * 组内只包含已结束且无错误的工具调用（运行中 / 失败工具由 tool-groups.ts 留在外层原位），
 * 因此本组件不吃 1s tick，用 `memo` 挡在高频计时重渲染之外。
 */
import { memo, useMemo } from 'react';
import type { BgTask } from '@trine/core';
import { formatDuration } from '@/lib/format.ts';
import type { ToolEntry } from '@/lib/reducer.ts';
import { isSubagentTool } from '@/lib/tool-tree.ts';
import { cn } from '@/lib/utils.ts';
import { ToolCard } from './ToolCard.tsx';
import { summarizeToolGroup } from './tool-groups.ts';

export const ToolGroup = memo(function ToolGroup({
  entries,
  open,
  onToggleGroup,
  onLoadChildren,
  onLoadDetails,
  historyUnknown,
  detailsUnknown,
  tasksByTool,
  bgStale,
  onEntryRender,
}: {
  entries: readonly ToolEntry[];
  open: boolean;
  onToggleGroup: (entries: readonly ToolEntry[]) => void;
  onLoadChildren: ((toolUseId: string) => Promise<void>) | undefined;
  onLoadDetails: ((toolUseId: string) => Promise<{ found: boolean }>) | undefined;
  historyUnknown: boolean;
  detailsUnknown: boolean;
  tasksByTool: ReadonlyMap<string, BgTask>;
  bgStale: boolean;
  onEntryRender?: ((entryId: string) => void) | undefined;
}): React.JSX.Element {
  const summary = useMemo(() => summarizeToolGroup(entries), [entries]);
  const statusText =
    summary.warnCount > 0
      ? `⚠ ${summary.warnCount} 警告${summary.totalDurationMs === undefined ? '' : ` · ${formatDuration(summary.totalDurationMs)}`}`
      : summary.totalDurationMs === undefined
        ? '✓'
        : `✓ ${formatDuration(summary.totalDurationMs)}`;

  return (
    <li
      data-testid="tool-group"
      data-count={entries.length}
      data-open={String(open)}
      data-warn-count={summary.warnCount}
      className="border-border bg-surface-2 overflow-hidden rounded-xl border text-[13px]"
    >
      <button
        type="button"
        data-testid="tool-group-toggle"
        aria-expanded={open}
        title={summary.timeRangeTitle}
        className="hover:text-text flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors"
        onClick={() => onToggleGroup(entries)}
      >
        <span aria-hidden className="text-text-3 w-[18px] shrink-0 text-center text-[12px]">
          {open ? '▾' : '▸'}
        </span>
        <span data-testid="tool-group-count" className="text-text-2 shrink-0 font-medium">
          {summary.count} 次工具调用
        </span>
        <span
          data-testid="tool-group-summary"
          className="text-text-3 min-w-[4rem] flex-1 truncate font-mono text-[12px]"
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
          {statusText}
        </span>
      </button>
      {open && (
        <ol data-testid="tool-group-items" className="border-border flex flex-col gap-1.5 border-t px-2 py-2">
          {entries.map((entry) => {
            onEntryRender?.(`tool:${entry.id}`);
            const bgTask = isSubagentTool(entry.toolName) ? tasksByTool.get(entry.id) : undefined;
            return (
              <ToolCard
                key={entry.id}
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
