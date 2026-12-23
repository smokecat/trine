/**
 * 普通会话时间线里连续工具调用的分组与摘要（纯函数，零 React/DOM 依赖）。
 *
 * ## 分组边界与保真原则
 *
 * - 已结束、无错误的工具和空思考占位一起计入分组门槛。末尾正在思考的占位保持外露。
 * - **运行中**的工具（`status === undefined`、运行中的子 agent、或还有子工具在跑）绝不收起，留在原位显示实时状态与计时。
 * - **失败**的工具（`status === 'error'` 或子 agent 状态 `failed`）绝不收起，留在原位便于第一时间排查。
 * - 用户消息、助手正文、权限/提问/计划卡、运行状态提示、完成卡、错误卡天然分段，不打乱消息顺序。
 * - 时间分隔线（`TimeDivider`）或扩展记录卡（`ExtRecord`）落在组中间时在此切开，保证日期/时间/记录归属不错位。
 */
import type { BgTask, ExtRecord } from '@trine/core';
import { formatClockSeconds, formatDuration } from '@/lib/format.ts';
import type { AssistantEntry, TimelineEntry, ToolEntry } from '@/lib/reducer.ts';
import { claudeSubagentView } from '@/lib/subagent-view.ts';
import type { TimeMarker } from '@/lib/time-markers.ts';
import { isSubagentTool } from '@/lib/tool-tree.ts';

/** 单条记录不加折叠外壳 */
export const MIN_TOOL_GROUP_SIZE = 2;

/** 折叠摘要里最多列出几种工具名，超出后用「等 N 类」收尾 */
const MAX_BREAKDOWN_KINDS = 3;

export type GroupEntry = ToolEntry | AssistantEntry;

export type TimelineBlock =
  | { kind: 'entry'; index: number; entry: TimelineEntry }
  | { kind: 'tool_group'; startIndex: number; entries: GroupEntry[]; indices: number[] };

export interface ToolGroupSummary {
  count: number;
  thinkingCount: number;
  warnCount: number;
  breakdown: string;
  totalDurationMs: number | undefined;
  durationText: string | undefined;
  timeRangeTitle: string | undefined;
  hasOmittedDetails: boolean;
}

/**
 * 一条条目是否允许放进「默认收起的过程记录组」：
 * 必须是已结束且未失败的工具调用，且没有正在运行的子 agent 或子工具。
 */
export function isCollapsibleTool(
  entry: TimelineEntry,
  bgTask: BgTask | undefined,
  bgStale: boolean,
  tasksByTool?: ReadonlyMap<string, BgTask>,
): entry is ToolEntry {
  if (entry.kind !== 'tool') return false;
  if (entry.childrenTruncated || entry.hiddenFailure) return false;
  if (entry.status === undefined || entry.status === 'error') return false;
  // A successful parent can contain failed siblings or active grandchildren.
  if (entry.children?.some(child => !isCollapsibleTool(child, tasksByTool?.get(child.id), bgStale, tasksByTool)))
    return false;
  if (isSubagentTool(entry.toolName)) {
    const view = claudeSubagentView(entry, bgTask, bgStale);
    if (view?.state === 'running' || view?.state === 'failed') return false;
  }
  if (entry.subagent?.state === 'running' || entry.subagent?.state === 'pending' || entry.subagent?.state === 'failed') return false;
  return true;
}

/**
 * 把扁平时间线切分成渲染块：连续 ≥ MIN_TOOL_GROUP_SIZE 条过程记录合并为 `tool_group`，
 * 其余条目保持原位原序。组内的 `TimeDivider` 与 `ExtRecord` 也会在出现处切开分组。
 */
export function groupTimelineEntries(
  entries: readonly TimelineEntry[],
  options: {
    markers?: readonly (TimeMarker | undefined)[];
    beforeRecords?: ReadonlyMap<number, readonly ExtRecord[]>;
    tasksByTool?: ReadonlyMap<string, BgTask>;
    bgStale?: boolean;
  } = {},
): TimelineBlock[] {
  const { markers, beforeRecords, tasksByTool, bgStale = false } = options;
  const blocks: TimelineBlock[] = [];
  let bufEntries: GroupEntry[] = [];
  let bufIndices: number[] = [];

  const flush = (): void => {
    if (bufEntries.length === 0) return;
    if (bufEntries.length >= MIN_TOOL_GROUP_SIZE) {
      blocks.push({
        kind: 'tool_group',
        startIndex: bufIndices[0]!,
        entries: bufEntries,
        indices: bufIndices,
      });
    } else {
      blocks.push({ kind: 'entry', index: bufIndices[0]!, entry: bufEntries[0]! });
    }
    bufEntries = [];
    bufIndices = [];
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const bgTask = entry.kind === 'tool' && isSubagentTool(entry.toolName) ? tasksByTool?.get(entry.id) : undefined;
    // thinking.start 可能一直等不到同 id 的正文。只折叠已被后续活动接替的空占位，
    // 首个 delta 到达后这条记录会重新成为分组边界。
    const thinking = entry.kind === 'assistant' && entry.thinking && entry.text === '' &&
      entry.command === undefined && i < entries.length - 1;
    if (!thinking && !isCollapsibleTool(entry, bgTask, bgStale, tasksByTool)) {
      flush();
      blocks.push({ kind: 'entry', index: i, entry });
      continue;
    }
    // 组中间夹了日期/间隔分隔线或扩展记录：先收掉前面的组，让分隔线/记录落在准确位置
    const hasBreakBefore =
      bufEntries.length > 0 &&
      (markers?.[i] !== undefined || (beforeRecords?.get(i)?.length ?? 0) > 0);
    if (hasBreakBefore) flush();
    bufEntries.push(entry);
    bufIndices.push(i);
  }
  flush();
  return blocks;
}

/** 折叠态的一行汇总：工具次数、常见工具分布、警告数、总耗时与起止时间提示 */
export function summarizeToolGroup(entries: readonly GroupEntry[]): ToolGroupSummary {
  const counts = new Map<string, number>();
  let thinkingCount = 0;
  let warnCount = 0;
  let durationSum = 0;
  let hasDuration = false;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;
  let hasOmittedDetails = false;

  for (const e of entries) {
    if (e.ts > 0) {
      if (e.ts < minTs) minTs = e.ts;
      if (e.ts > maxTs) maxTs = e.ts;
    }
    if (e.kind === 'assistant') {
      thinkingCount++;
      continue;
    }
    counts.set(e.toolName, (counts.get(e.toolName) ?? 0) + 1);
    if (e.status === 'warn') warnCount += 1;
    if (e.durationMs !== undefined) {
      durationSum += e.durationMs;
      hasDuration = true;
    }
    if (e.detailsOmitted === true) hasOmittedDetails = true;
  }

  // 按次数降序（同次保持首次出现顺序），列出前几类
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted
    .slice(0, MAX_BREAKDOWN_KINDS)
    .map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  if (sorted.length > MAX_BREAKDOWN_KINDS) top.push(`等 ${sorted.length} 类`);

  const totalDurationMs = hasDuration ? durationSum : undefined;
  const durationText = !hasDuration ? undefined : durationSum < 1000 ? `${durationSum}ms` : formatDuration(durationSum);
  const timeParts: string[] = [];
  if (Number.isFinite(minTs) && maxTs > 0) {
    const start = formatClockSeconds(minTs);
    const end = formatClockSeconds(maxTs);
    timeParts.push(start === end ? start : `${start} – ${end}`);
  }
  if (durationText !== undefined) timeParts.push(`${thinkingCount ? '工具' : ''}累计耗时 ${durationText}`);

  return {
    count: entries.length - thinkingCount,
    thinkingCount,
    warnCount,
    breakdown: top.join(' · '),
    totalDurationMs,
    durationText,
    timeRangeTitle: timeParts.length > 0 ? timeParts.join(' · ') : undefined,
    hasOmittedDetails,
  };
}
