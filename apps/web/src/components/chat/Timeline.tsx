/**
 * 时间线：判别式渲染 + 自动跟随底部。
 *
 * ## 判别式渲染（NOTES.chat 第 1 条）
 *
 * `TimelineEntry` 是 zod 判别联合，这里 switch 到底——TS 会保证漏了哪种
 * kind 就编译不过。每种条目一个独立组件，**不共享一条 markdown 管道**。
 *
 * ## 自动跟随
 *
 * 默认贴着底部走（流式回复要一直能看见新字）；用户一旦上滑就停止跟随并
 * 给一个「↓ 回到底部」——远程场景里翻历史时被强行拽回底部比不跟随更烦。
 * 判据是「距底部 <80px 即视为在底部」，避免亚像素与惯性滚动的抖动。
 *
 * 先渲染最近的消息。用户往回读时固定起点，先展开本地条目，再向 agent 翻页。
 */
import { Fragment, memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ArrowDownIcon } from 'lucide-react';
import type { BgTask, ExtRecord } from '@trine/core';
import { placeRecords, recordText } from '@/lib/ext-model.ts';
import { bgTasksByToolUseId, claudeSubagentView, codexAgentName, subagentTicking } from '@/lib/subagent-view.ts';
import { isSubagentTool } from '@/lib/tool-tree.ts';
import {
  HISTORY_INITIAL_LIMIT, HISTORY_OLDER_LIMIT, isPendingEntry, rewindTargetId,
  type TimelineEntry, type ToolEntry, type UserEntry,
} from '@/lib/reducer.ts';
import { formatDayLabel } from '@/lib/format.ts';
import { timeMarkers } from '@/lib/time-markers.ts';
import { cn } from '@/lib/utils.ts';
import type { LoadHistoryText } from './HistoryText.tsx';
import { AssistantMessage, HistoryHead, SyncingRow, SystemNote, TimeDivider, UserMessage } from './Messages.tsx';
import { readingTurn, TimelineOutline } from './TimelineOutline.tsx';
import { PermissionCard, type PermissionDecision } from './PermissionCard.tsx';
import { ToolCard } from './ToolCard.tsx';
import { type LoadToolSummaries, ToolGroup, ToolSummaryLoader } from './ToolGroup.tsx';
import { type GroupEntry, groupTimelineEntries } from './tool-groups.ts';
import { AskQuestionCard } from './AskQuestionCard.tsx';
import { isAskQuestionRequest } from './ask-question-model.ts';
import { PlanCard } from './PlanCard.tsx';
import { isPlanRequest } from './plan-model.ts';
import { DoneCard, FatalCard } from './RunCards.tsx';
import type { UserEntryAction } from './entry-status.ts';
import type { RunStateEntry } from './entry-kinds.ts';

/** 距底部多近算「在底部」 */
const FOLLOW_THRESHOLD_PX = 80;

/** 需要处理的卡片始终保留，即使后续有大量工具调用。 */
function needsAction(entry: TimelineEntry): boolean {
  return (entry.kind === 'permission' && entry.state === 'pending') || isPendingEntry(entry, true) ||
    (entry.kind === 'error' && entry.level === 'fatal' && entry.errorKind === 'quota' && entry.retryAt !== undefined);
}

const groupKey = (entry: GroupEntry) => `${entry.kind}:${entry.id}`;

/**
 * run.state 迁移的一行说明；running/idle 不进时间线（pill 已经在头部了）。
 *
 * 例外：`running` 带 `detail` 是**自发轮**的开始标记（协议 RunStateSchema）——
 * 后台任务完成后 CLI 自己开的一轮，没有用户消息在前面，不标出来的话那段回复
 * 看着像是凭空长在上一轮完成卡后面。
 */
export function runStateNote(entry: RunStateEntry): { text: string; tone: 'muted' | 'amber'; testId: string } | null {
  switch (entry.state) {
    case 'stopped':
      return { text: `⊘ 已停止${entry.detail ? ` · ${entry.detail}` : ''} —— 已产出内容保留，可继续发消息`, tone: 'muted', testId: 'entry-run-state' };
    case 'error':
      return { text: `⚠ 会话出错${entry.detail ? ` · ${entry.detail}` : ''}`, tone: 'amber', testId: 'entry-run-state' };
    case 'running':
      return entry.detail === undefined || entry.detail === ''
        ? null
        : { text: `⟳ ${entry.detail}，继续运行`, tone: 'muted', testId: 'entry-run-trigger' };
    default:
      return null;
  }
}

export interface TimelineHandlers {
  onLoadText?: LoadHistoryText | undefined;
  onUserAction: (action: UserEntryAction, entry: UserEntry) => void;
  onRespondPermission: (requestId: string, decision: PermissionDecision) => void;
  onResumeAt: (at: number) => void;
  onStop: () => void;
  /** 拉子 agent 过程并挂到父工具卡（subagent.history.request）；不给 = 不支持回看 */
  onLoadSubagentHistory?: (toolUseId: string) => Promise<void>;
  /** 按需拉取紧凑历史工具详情（session.history.detail.request）；不给 = 不支持按需详情 */
  onLoadToolDetail?: (toolUseId: string) => Promise<{ found: boolean }>;
  /** 展开折叠组或单卡因分隔线露出时，批量补回工具卡头。 */
  onLoadToolSummaries?: LoadToolSummaries;
  /** 加载用户消息的第 index 个附件，返回明文 URL；不给 = 附件点不开 */
  onOpenAttachment?: (entry: UserEntry, index: number) => Promise<string>;
  /** 已在本机的附件明文 URL */
  attachmentUrl?: (blobId: string | undefined) => string | undefined;
}

/**
 * 工具条目 id → 参数摘要（含任意深度的子条目）：子 agent 权限卡的来源标注用。
 * 父卡的 argSummary 就是 Agent/Task 的 description（agent 的 summarize.ts）。
 */
export function toolLabels(entries: readonly TimelineEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (tools: readonly ToolEntry[]): void => {
    for (const t of tools) {
      // Codex 子 agent 卡：有昵称 / 角色就用它（手测反馈），并按子 thread id 也能查到
      const name = t.toolName === 'SubAgent' && t.subagent !== undefined && (t.subagent.nickname ?? t.subagent.agentType) !== undefined ? codexAgentName(t.subagent) : undefined;
      out.set(t.id, name ?? t.argSummary);
      if (name !== undefined && t.subagent?.agentId !== undefined) out.set(`agent:${t.subagent.agentId}`, name);
      if (t.children !== undefined) walk(t.children);
    }
  };
  walk(entries.filter((e): e is ToolEntry => e.kind === 'tool'));
  return out;
}

/**
 * 权限条目的来源标注：主线程 undefined；子 agent 的给父卡描述（找不到父卡 ''）；Codex 子 thread
 * 对不上派生卡时给 thread 短 id（「来自子 agent：…1234abcd」）
 */
export function subagentSourceOf(entry: TimelineEntry, labels: ReadonlyMap<string, string>): string | undefined {
  if (entry.kind !== 'permission') return undefined;
  const short =
    entry.subagentId === undefined ? undefined : (labels.get(`agent:${entry.subagentId}`) ?? `子 thread …${entry.subagentId.slice(-8)}`);
  if (entry.parentToolUseId === undefined) return short;
  return labels.get(entry.parentToolUseId) ?? short ?? '';
}

export function Timeline(props: ComponentProps<typeof TimelineWindow>): React.JSX.Element {
  // 路由切会话不卸载 ChatView。阅读起点、贴底状态、滚动锚点和工具组都只属于当前会话。
  return <TimelineWindow key={props.sessionKey} {...props} />;
}

function TimelineWindow({
  entries: all,
  syncing,
  deviceId,
  now,
  runningToolId,
  runningElapsedMs,
  handlers,
  extra,
  outlineSlot,
  historyHead,
  onEntryRender,
  planOptions = true,
  subagentHistory = false,
  historyDetails = false,
  onRewind,
  records,
  recordsHideOlder = false,
  bgTasks,
  bgStale = false,
  engineName,
}: {
  entries: TimelineEntry[];
  /** 会话标识：切换会话时重置工具组展开态 */
  sessionKey?: string | undefined;
  /** 会话引擎短名（给提问卡头部用，如 Claude / Gemini）；primitive，不打穿 memo */
  engineName?: string | undefined;
  /** 后台任务快照：子 agent 卡据此显示「后台运行中 · 计时」（toolUseId 关联） */
  bgTasks?: readonly BgTask[] | undefined;
  /** 快照已陈旧（reducer `bgTasksStale`）：运行中按状态未知 */
  bgStale?: boolean;
  syncing: 'normal' | 'backfill' | undefined;
  deviceId: string | null;
  /** 由 ChatView 的 1s tick 驱动，供权限卡「已等待 N 秒」计时 */
  now: number;
  /**
   * 心跳里正在跑的那个工具的 toolUseId（没有就 null）。
   *
   * 刻意拆成**两个 primitive prop** 而不是一个 `{toolUseId, elapsedMs}` 对象
   * （评审 N4）：对象字面量每次渲染都是新引用，传给每一个 `Entry` 会把
   * `memo` 的浅比较全部打穿——恰恰在「有工具在跑」（每秒 tick）这个
   * m4 想优化的场景里，500 条时间线每秒整表重画。拆开之后只有 toolUseId
   * 对得上的那一条拿到会变的 `runningElapsedMs`，其余条目拿到常量。
   */
  runningToolId: string | null;
  /** 上面那个工具的本地插值耗时；`runningToolId` 为 null 时无意义 */
  runningElapsedMs: number;
  handlers: TimelineHandlers;
  /** 追加在末尾的本地卡片（/status /mcp 信息卡） */
  extra?: React.ReactNode;
  /** 窄屏 / 触屏在页头放目录按钮，避免遮住正文。 */
  outlineSlot?: HTMLElement | null;
  /** 本地条目全部展开后接着向 agent 翻页 */
  historyHead?: ComponentProps<typeof HistoryHead>;
  /** 测试钩子：每个 `Entry` 真的重渲染一次就调一次（见 timeline-render.test.tsx） */
  onEntryRender?: (entryId: string) => void;
  /** agent 是否支持计划卡的附言 / 切模式（≥ 0.6.0，见 PlanCard）；缺省支持 */
  planOptions?: boolean;
  /** agent 是否支持子 agent 过程回看（≥ 0.8.0）；null = 还不知道（machine.info 未到）；缺省不支持 */
  subagentHistory?: boolean | null;
  /** agent 是否支持紧凑历史工具详情按需加载；null = machine.info 未到；缺省不支持 */
  historyDetails?: boolean | null;
  /**
   * 回退到某条用户消息之前（agent ≥ 0.9.0）。不给 = 现在不能回退（会话忙 / 离线 /
   * 版本过旧），用户消息上不出入口。引用要稳定，否则会打穿 Entry 的 memo。
   */
  onRewind?: ((entry: UserEntry) => void) | undefined;
  /** 扩展的时间线记录卡（单独存，这里按时间插进条目之间） */
  records?: readonly ExtRecord[];
  /** 更早的历史还没加载：早于最早条目的记录先不显示 */
  recordsHideOlder?: boolean;
}): React.JSX.Element {
  const scrollRef = useRef<HTMLOListElement>(null);
  const [following, setFollowing] = useState(true);
  // 上翻后按消息固定阅读起点。尾部追加不会挤掉正在读的内容，预览换成完整时间线时也不会
  // 一次挂载全部旧消息。只有主动向 agent 翻页才解除窗口限制，直接展示前插的整页。
  const [readFrom, setReadFrom] = useState<TimelineEntry | 'all'>();
  const start = useMemo(() => {
    const latest = Math.max(0, all.length - HISTORY_INITIAL_LIMIT);
    if (!readFrom) return latest;
    if (readFrom === 'all') return 0;
    const index = all.findIndex(e => e.kind === readFrom.kind && (e.id === readFrom.id ||
      (e.kind === 'user' && readFrom.kind === 'user' && e.uuid !== undefined && e.uuid === readFrom.uuid)));
    return index < 0 ? latest : Math.min(index, latest);
  }, [all, readFrom]);
  const entries = useMemo(
    () => start === 0 ? all : all.filter((entry, i) => i >= start || needsAction(entry)),
    [all, start],
  );
  const localMore = entries.length < all.length;
  const turns = useMemo(() => all.filter((e): e is UserEntry =>
    e.kind === 'user' && (e.status === undefined || e.status === 'confirmed')), [all]);
  // 最近一页可能全是工具，仍需从目录继续向前查找。
  const showOutline = turns.length >= 2 || (localMore && turns.length > 0) ||
    (all.length > 0 && historyHead && historyHead.state.kind !== 'none');
  const bubbles = useRef(new Map<string, HTMLLIElement>());
  const [activeId, setActiveId] = useState<string>();
  const pendingJump = useRef<UserEntry | null>(null);
  const jumpedTop = useRef<number | null>(null);
  const loadOlder = () => {
    setFollowing(false);
    setReadFrom(localMore ? all[Math.max(0, start - HISTORY_OLDER_LIMIT)] : 'all');
    if (!localMore) historyHead?.onLoadMore();
  };
  // 日期分隔 / 长间隔的时间标记（只依赖 entries，tick 不会重算）
  const markers = useMemo(() => timeMarkers(entries), [entries]);
  const placed = useMemo(() => {
    if (!records?.length) return undefined;
    // 额外保留的审批卡可能比窗口早，仍按连续窗口的起点筛选扩展记录。
    const visible = localMore ? records.filter(r => r.at >= all[start]!.ts) : records;
    return placeRecords(entries, visible, recordsHideOlder);
  }, [all, start, localMore, entries, records, recordsHideOlder]);
  const labels = useMemo(
    () =>
      entries.some((e) => e.kind === 'permission' && (e.parentToolUseId !== undefined || e.subagentId !== undefined))
        ? toolLabels(all)
        : new Map<string, string>(),
    [all, entries],
  );
  const tasksByTool = useMemo(() => bgTasksByToolUseId(bgTasks), [bgTasks]);
  const loadChildren = subagentHistory === true ? handlers.onLoadSubagentHistory : undefined;
  const historyUnknown = subagentHistory === null;
  // A downgraded agent can still return inline details via ordinary history.
  const loadDetails = historyDetails === null ? undefined : handlers.onLoadToolDetail;
  const loadSummaries = historyDetails === null ? undefined : handlers.onLoadToolSummaries;
  const detailsUnknown = historyDetails === null;
  const blocks = useMemo(
    () =>
      groupTimelineEntries(entries, {
        markers,
        beforeRecords: placed?.before,
        tasksByTool,
        bgStale,
      }),
    [entries, markers, placed, tasksByTool, bgStale],
  );
  // 记录用户手动展开的工具组锚点，优先选不会变成正文的工具。
  // 实时追加新工具或前插更早历史合并进同一组时，只要锚点仍在组内就保持展开。
  const [expandedAnchors, setExpandedAnchors] = useState<ReadonlySet<string>>(() => new Set());
  const toggleToolGroup = useCallback((groupEntries: readonly GroupEntry[]) => {
    setExpandedAnchors((prev) => {
      const next = new Set(prev);
      const isOpen = groupEntries.some((e) => prev.has(groupKey(e)));
      if (isOpen) {
        for (const e of groupEntries) next.delete(groupKey(e));
      } else if (groupEntries[0] !== undefined) {
        next.add(groupKey(groupEntries.find(e => e.kind === 'tool') ?? groupEntries[0]));
      }
      return next;
    });
  }, []);

  const isAtBottom = useCallback((el: HTMLElement): boolean => {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (el === null) return;
    jumpedTop.current = null;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setFollowing(true);
  }, []);

  function showTurn(entry: UserEntry) {
    const el = scrollRef.current;
    const bubble = bubbles.current.get(entry.id);
    if (!el || !bubble) return;
    el.scrollTop += bubble.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
    // 最后几轮可能同时在一屏内。保留点选的轮次，直到下一次主动滚动。
    jumpedTop.current = el.scrollTop;
    setActiveId(entry.id);
    setFollowing(entry.id === turns.at(-1)?.id && isAtBottom(el));
    bubble.focus({ preventScroll: true });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      bubble.animate?.([{ boxShadow: '0 0 0 3px var(--accent-border)' }, { boxShadow: 'none' }], 1200);
    }
  }

  function jumpToTurn(entry: UserEntry) {
    if (bubbles.current.has(entry.id)) {
      if (!readFrom) setReadFrom(first);
      showTurn(entry);
      return;
    }
    // 目录包含本地窗口外的消息。先挂载到目标，再在同一帧内定位。
    pendingJump.current = entry;
    setFollowing(false);
    setReadFrom(entry);
  }

  // 内容变了就贴底——用 layout effect，避免先画在半路再跳
  useLayoutEffect(() => {
    if (!following) return;
    const el = scrollRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  });

  // 前插保位：「加载更早」把历史插到开头时，用户正停在上面翻看（不在跟随），
  // 视口不能被新内容顶走——按内容增高量把 scrollTop 补回去。判据是首条目的
  // key 变了（前插）；尾部追加不动首条目，不会误触发。浏览器原生的 scroll
  // anchoring 会与这里重复补偿，所以列表上关掉了 overflow-anchor。
  const anchorRef = useRef<{ firstKey: string | undefined; height: number }>({ firstKey: undefined, height: 0 });
  const first = all[start];
  const firstKey = first === undefined ? undefined : `${first.kind}:${first.id}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const prev = anchorRef.current;
    if (pendingJump.current) {
      showTurn(pendingJump.current);
      pendingJump.current = null;
    } else if (!following && prev.firstKey !== undefined && firstKey !== prev.firstKey) {
      el.scrollTop += el.scrollHeight - prev.height;
    }
    anchorRef.current = { firstKey, height: el.scrollHeight };
  });

  const onResize = useEffectEvent((el: HTMLOListElement) => {
    if (following) el.scrollTop = el.scrollHeight;
    else if (jumpedTop.current === null) setActiveId(readingTurn(el, turns, bubbles.current));
  });

  // 流式期间 entries 引用不变但内容在长，尺寸变化也要跟
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => onResize(el));
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [entries.length, firstKey]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/*
        `[&>*]:shrink-0` 不能省：滚动容器是 flex 列，子项默认可收缩；带
        `overflow-hidden` 的卡片（ToolCard / PermissionCard）的 min-height:auto
        会退化成 0，内容一超出一屏就被压成只剩边框的一条线——权限卡的按钮
        跟着消失，手机上根本无从批准。
      */}
      <ol
        ref={scrollRef}
        data-testid="timeline"
        data-following={String(following)}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3.5 min-[900px]:px-[max(1.5rem,calc((100%_-_var(--chat-max,960px))/2))] min-[900px]:py-6 [overflow-anchor:none] [&>*]:shrink-0"
        onScroll={(e) => {
          if (jumpedTop.current === e.currentTarget.scrollTop) return;
          jumpedTop.current = null;
          const atBottom = isAtBottom(e.currentTarget);
          if (!atBottom && !readFrom) setReadFrom(first);
          if (!atBottom) setActiveId(readingTurn(e.currentTarget, turns, bubbles.current));
          setFollowing((prev) => (prev === atBottom ? prev : atBottom));
        }}
      >
        {localMore && <HistoryHead state={{ kind: 'more' }} onLoadMore={loadOlder} onRetry={loadOlder} />}
        {historyHead && (!localMore || historyHead.state.kind !== 'more') && (
          <HistoryHead {...historyHead} onLoadMore={loadOlder} />
        )}
        {syncing !== undefined && <SyncingRow mode={syncing} />}
        {blocks.map((block) => {
          if (block.kind === 'tool_group') {
            const marker = markers[block.startIndex];
            const open = block.entries.some((e) => expandedAnchors.has(groupKey(e)));
            return (
              <Fragment key={`tool-group:${groupKey(block.entries[0]!)}`}>
                {placed?.before.get(block.startIndex)?.map((r) => <ExtRecordNote key={`rec:${r.id}`} record={r} />)}
                {marker !== undefined && (
                  <TimeDivider
                    at={marker.at}
                    day={marker.kind === 'day' ? formatDayLabel(marker.at, now) : undefined}
                  />
                )}
                <ToolGroup
                  entries={block.entries}
                  open={open}
                  onToggleGroup={toggleToolGroup}
                  onLoadSummaries={loadSummaries}
                  onLoadChildren={loadChildren}
                  onLoadDetails={loadDetails}
                  historyUnknown={historyUnknown}
                  detailsUnknown={detailsUnknown}
                  tasksByTool={tasksByTool}
                  bgStale={bgStale}
                  onEntryRender={onEntryRender}
                />
              </Fragment>
            );
          }
          const i = block.index;
          const entry = entries[i]!;
          const marker = markers[i];
          // 子 agent 卡：对应的后台任务（对象引用随快照整份替换，memo 只在快照变了时打穿）
          const bgTask = entry.kind === 'tool' && isSubagentTool(entry.toolName) ? tasksByTool.get(entry.id) : undefined;
          const ticking = entry.kind === 'tool' && subagentTicking(claudeSubagentView(entry, bgTask, bgStale), entry);
          return (
            <Fragment key={`${entry.kind}:${entry.id}`}>
              {/* 记录比这条条目早：排在它的时间分隔线之前，日期归属才对 */}
              {placed?.before.get(i)?.map((r) => <ExtRecordNote key={`rec:${r.id}`} record={r} />)}
              {marker !== undefined && (
                <TimeDivider
                  at={marker.at}
                  // 日期标签依赖「今天」，用父级 now 算；divider 本身 memo，文字不变就不重画
                  day={marker.kind === 'day' ? formatDayLabel(marker.at, now) : undefined}
                />
              )}
              {entry.kind === 'tool' && entry.summaryOmitted && (
                <ToolSummaryLoader ids={[entry.id]} load={loadSummaries} />
              )}
              <Entry
                entry={entry}
                bubbles={bubbles}
                deviceId={deviceId}
                planOptions={planOptions}
                engineName={engineName}
                // 每秒的 tick 只喂给**真的按秒走字**的两种条目（评审 m4）：
                // pending 的权限卡（「已等待 N 秒」）与撤回中的用户消息。
                // 其余条目拿到的是常量 0，`memo` 得以把它们挡在重渲染之外
                // ——否则 500 条时间线每秒整表重画。
                now={needsTick(entry) || ticking ? now : 0}
                bgTask={bgTask}
                bgStale={bgTask === undefined ? false : bgStale}
                // 只有正在跑的那个工具条目才拿会变的耗时（评审 N4）；
                // 其余条目恒拿 -1，`memo` 得以把它们挡在重渲染之外
                runningElapsedMs={
                  entry.kind === 'tool' && entry.status === undefined && entry.id === runningToolId
                    ? runningElapsedMs
                    : -1
                }
                handlers={handlers}
                onEntryRender={onEntryRender}
                subagentSource={subagentSourceOf(entry, labels)}
                onLoadChildren={loadChildren}
                onLoadDetails={loadDetails}
                historyUnknown={historyUnknown}
                detailsUnknown={detailsUnknown}
                onRewind={entry.kind === 'user' && rewindTargetId(entry) !== undefined ? onRewind : undefined}
              />
            </Fragment>
          );
        })}
        {placed?.tail.map((r) => <ExtRecordNote key={`rec:${r.id}`} record={r} />)}
        {extra}
      </ol>
      {showOutline && (
        <TimelineOutline
          turns={turns}
          active={following ? turns.length - 1 : Math.max(0, turns.findIndex(t => t.id === activeId))}
          onJump={jumpToTurn}
          headerSlot={outlineSlot}
          history={historyHead}
        />
      )}
      {!following && (
        <button
          type="button"
          data-testid="jump-to-bottom"
          className={cn(
            'border-border-strong bg-surface text-text-2 absolute right-3.5 bottom-3 flex items-center gap-1',
            'rounded-full border px-3 py-1.5 text-[12px] shadow-[var(--shadow-card)]',
          )}
          onClick={() => scrollToBottom('smooth')}
        >
          <ArrowDownIcon className="size-3.5" />
          回到底部
        </button>
      )}
    </div>
  );
}

/** 扩展的时间线记录卡（如「任务 · 已关联 plugin-architecture」）：宿主文案，扩展给的文字当纯文本 */
const ExtRecordNote = memo(function ExtRecordNote({ record }: { record: ExtRecord }): React.JSX.Element {
  return (
    <SystemNote testId="entry-ext-record">
      <span title={new Date(record.at).toLocaleString()}>
        <span className="text-text-2">{record.extName}</span> · {recordText(record)}
      </span>
    </SystemNote>
  );
});

/** 这条目是否需要每秒的 tick（决定它要不要跟着计时器重渲染） */
function needsTick(entry: TimelineEntry): boolean {
  if (entry.kind === 'permission') return entry.state === 'pending';
  if (entry.kind === 'user') return entry.recallingAt !== undefined;
  return false;
}

const Entry = memo(function Entry({
  entry,
  bubbles,
  deviceId,
  now,
  runningElapsedMs,
  handlers,
  onEntryRender,
  planOptions,
  engineName,
  subagentSource,
  onLoadChildren,
  onLoadDetails,
  historyUnknown,
  detailsUnknown,
  onRewind,
  bgTask,
  bgStale,
}: {
  entry: TimelineEntry;
  bubbles: React.RefObject<Map<string, HTMLLIElement>>;
  /** 子 agent 卡对应的后台任务（见 Timeline）；其余条目 undefined */
  bgTask: BgTask | undefined;
  bgStale: boolean;
  deviceId: string | null;
  planOptions: boolean;
  engineName: string | undefined;
  /** 子 agent 发起的权限类卡片的来源（见 subagentSourceOf）；primitive，不打穿 memo */
  subagentSource: string | undefined;
  /** 子 agent 过程回看；引用来自 memo 过的 handlers，稳定 */
  onLoadChildren: ((toolUseId: string) => Promise<void>) | undefined;
  /** 紧凑历史工具详情按需拉取；引用来自 memo 过的 handlers，稳定 */
  onLoadDetails: ((toolUseId: string) => Promise<{ found: boolean }>) | undefined;
  historyUnknown: boolean;
  detailsUnknown: boolean;
  /** 只有能回退的用户条目才拿到它（其余 undefined，不打穿 memo） */
  onRewind: ((entry: UserEntry) => void) | undefined;
  now: number;
  /** 这一条正在跑时的插值耗时；`-1` = 不是当前运行的工具（评审 N4） */
  runningElapsedMs: number;
  handlers: TimelineHandlers;
  onEntryRender?: (entryId: string) => void;
}): React.JSX.Element | null {
  onEntryRender?.(`${entry.kind}:${entry.id}`);
  switch (entry.kind) {
    case 'user':
      return (
        <UserMessage
          ref={node => {
            if (node) bubbles.current.set(entry.id, node);
            else bubbles.current.delete(entry.id);
          }}
          entry={entry}
          loadText={handlers.onLoadText}
          now={now}
          onAction={handlers.onUserAction}
          onRewind={onRewind}
          onOpenAttachment={handlers.onOpenAttachment}
          attachmentUrl={handlers.attachmentUrl}
        />
      );
    case 'assistant':
      return <AssistantMessage entry={entry} loadText={handlers.onLoadText} />;
    case 'tool':
      // 运行中工具的耗时只在它就是心跳里那个 currentTool 时才给
      // （toolUseId 的匹配在上游 map 里做，这里 -1 即「不是它」）
      return (
        <ToolCard
          entry={entry}
          runningElapsedMs={runningElapsedMs < 0 ? null : runningElapsedMs}
          onLoadChildren={onLoadChildren}
          onLoadDetails={onLoadDetails}
          historyUnknown={historyUnknown}
          detailsUnknown={detailsUnknown}
          bgTask={bgTask}
          bgStale={bgStale}
          now={now}
        />
      );
    case 'permission':
      // AskUserQuestion / ExitPlanMode 也走权限通道；input 解析得通才画专用卡，
      // 否则回落普通权限卡（至少能看全参数、能拒绝）
      if (isPlanRequest(entry.toolName, entry.input)) {
        return (
          <PlanCard
            entry={entry}
            deviceId={deviceId}
            now={now}
            supportsOptions={planOptions}
            onRespond={(decision) => handlers.onRespondPermission(entry.id, decision)}
            subagentSource={subagentSource}
          />
        );
      }
      if (isAskQuestionRequest(entry.toolName, entry.input)) {
        return (
          <AskQuestionCard
            entry={entry}
            deviceId={deviceId}
            now={now}
            onRespond={(decision) => handlers.onRespondPermission(entry.id, decision)}
            subagentSource={subagentSource}
            engineName={engineName}
          />
        );
      }
      return (
        <PermissionCard
          entry={entry}
          deviceId={deviceId}
          now={now}
          onRespond={(decision) => handlers.onRespondPermission(entry.id, decision)}
          subagentSource={subagentSource}
        />
      );
    case 'run_state': {
      const note = runStateNote(entry);
      return note === null ? null : (
        <SystemNote tone={note.tone} testId={note.testId}>
          {note.text}
        </SystemNote>
      );
    }
    case 'run_done':
      return <DoneCard entry={entry} />;
    case 'error':
      return entry.level === 'fatal' ? (
        <FatalCard entry={entry} onResumeAt={handlers.onResumeAt} onStop={handlers.onStop} />
      ) : (
        // 瞬时错误只留一行痕迹——agent 已经在自动 resume 了
        <SystemNote testId="entry-transient">
          <span aria-hidden>⚡ </span>
          已自动恢复（第 {entry.attempt ?? '?'} 次）：{entry.message}
        </SystemNote>
      );
  }
});
