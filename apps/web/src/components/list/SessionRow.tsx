/**
 * 会话卡（原型 `.sess`：三行 r1/r2/r3）。列表页与 PC 侧栏共用同一个组件，
 * 靠 `variant` 切紧凑（原型 `.desk-side .sess{padding:9px 11px}`）。
 *
 * r1：状态 pill（空闲且后台在跑时为「后台 N」）+ 驻留· 标题 · 相对时间
 * r2：lastEvent 单行摘要（等待批准 ✋ amber、运行中 🔧）
 * r3：机器名 · cwd 尾段 · 成本
 *
 * 紧凑变体省掉 r3 的成本（侧栏 300px 放不下且不是导航信息），机器名在
 * 「全部」过滤时才显示——选定了机器时每行都印同一个名字是噪音。
 *
 * ## stretched-link 结构（session-list-v2 §4.4，评审 M6）
 *
 * 容器 div（relative，承担描边/底色）里放两个**兄弟**：铺满卡片的 NavLink
 * 与右上角 absolute 的「⋯」菜单槽。按钮绝不能嵌进 `<a>`：那是非法的交互
 * 内容嵌套（读屏把整卡读成一个链接），而且 Radix 菜单项虽然渲染在 portal
 * 里，React 合成事件仍沿**组件树**冒泡——嵌在 NavLink 里就会冒到它的
 * onClick 触发导航。做成兄弟后，菜单事件冒泡到的是没有任何处理器的容器。
 *
 * 右键菜单（SessionRowContextMenu）以 Trigger asChild 包住容器：其余 DOM 属性
 * （ref、onContextMenu、长按用的 pointer 事件）原样落到容器 div 上。
 *
 * ## 多选
 *
 * `selected` 只管样式；点击怎么解释（Ctrl/Cmd/Shift 点、选择模式下的普通点）由
 * SessionList 的 `onLinkClick` 决定——它 preventDefault 就不导航。
 */
import { useLatestTask } from '@/components/long-task/use-long-tasks.ts';
import { taskLabels } from '@/lib/long-tasks.ts';
import { NavLink } from 'react-router';
import { BlocksIcon, CheckIcon, PinIcon } from 'lucide-react';
import type { SessionMeta } from '@trine/core';
import { CLAUDE_ENGINE_ID } from '@trine/core';
import { bgTakesOverPill, StatePill } from '@/components/shell/StatusDot.tsx';
import { EngineIcon, engineColorClass } from '@/components/shell/EngineIcon.tsx';
import { formatCost, formatRelativeTime, truncate } from '@/lib/format.ts';
import { cn } from '@/lib/utils.ts';
import { lastEventPrefix, sessionTitle, shortCwd } from './sorting.ts';

export function SessionRow({
  machineId,
  machineName,
  meta,
  variant = 'full',
  showMachine = true,
  showCost = true,
  engineTag,
  active = false,
  now,
  menu,
  linkState,
  selected = false,
  onLinkClick,
  className,
  ...domProps
}: Omit<React.ComponentProps<'div'>, 'children' | 'onClick'> & {
  machineId: string;
  machineName: string;
  meta: SessionMeta;
  variant?: 'full' | 'compact';
  /** 「全部」过滤下才有意义 */
  showMachine?: boolean;
  /** 显示费用：引擎不回报费用时为 false（D12：不显示没有的数字） */
  showCost?: boolean;
  /** 引擎短名；机器上只有一个引擎时不给 */
  engineTag?: string | undefined;
  /** PC 侧栏：当前打开的会话高亮 */
  active?: boolean;
  /** 注入「现在」便于测试与统一刷新节拍 */
  now?: number;
  /** 右上角「⋯」菜单（由 SessionList 给；不给就不占位） */
  menu?: React.ReactNode;
  /** 跳转时带的 location.state（归档视图带 `{from:'/archived'}`，聊天页据此决定返回到哪） */
  linkState?: { from: string };
  /** 多选中被选中 */
  selected?: boolean;
  /** 卡片链接的点击（多选用；preventDefault 即不导航） */
  onLinkClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}): React.JSX.Element {
  const task = useLatestTask(machineId, meta.sessionId);
  const compact = variant === 'compact';
  const attn = meta.state === 'waiting_permission';
  const prefix = lastEventPrefix(meta.state);

  return (
    <div
      {...domProps}
      data-testid="session-row"
      data-session-id={meta.sessionId}
      data-state={meta.state}
      data-archived={meta.archived === true || undefined}
      data-selected={selected || undefined}
      aria-selected={selected || undefined}
      className={cn(
        'border-border bg-surface hover:border-border-strong relative rounded-xl border transition-colors',
        // 等待批准：amber 描边 + 软底（原型 .sess.attn）
        attn && 'border-amber-border bg-amber-soft',
        active && 'border-brand-border bg-brand-soft',
        selected && 'border-brand bg-brand-soft ring-brand/40 ring-2',
        className,
      )}
    >
      <NavLink
        to={`/s/${machineId}/${meta.sessionId}`}
        {...(linkState === undefined ? {} : { state: linkState })}
        data-testid="session-row-link"
        {...(onLinkClick === undefined ? {} : { onClick: onLinkClick })}
        className={cn(
          'focus-visible:ring-ring/50 block rounded-[14px] outline-none focus-visible:ring-3',
          compact ? 'px-2.5 py-2' : 'px-3.5 py-3',
          // 给右上角「⋯」让位，免得盖住相对时间
          menu !== undefined && (compact ? 'pr-8' : 'pr-9'),
        )}
      >
        <div className={cn('flex items-center gap-2', compact ? 'mb-0.5' : 'mb-1')}>
          {selected && (
            <CheckIcon aria-label="已选中" className="text-brand-ink size-3.5 shrink-0" data-testid="session-row-check" />
          )}
          {/* 主回合空闲但后台任务在跑（agent ≥ 0.7.0 的 bgRunning）：pill 换成「后台 N」 */}
          <StatePill state={meta.state} waitingFor={meta.waitingFor} bgRunning={meta.bgRunning} />
          {/* 空闲但子进程还在（agent ≥ 0.10.0 的 live）：占一个名额；后台任务在跑时 pill 已表达 */}
          {meta.live === true &&
            meta.state !== 'running' &&
            meta.state !== 'waiting_permission' &&
            !bgTakesOverPill(meta.state, meta.bgRunning) && (
              <span
                data-testid="live-badge"
                title="子进程还在，占一个活跃名额；空闲超时、归档或名额不够时回收"
                className="text-text-3 shrink-0 text-[11px]"
              >
                驻留
              </span>
            )}
          <span className={cn('min-w-0 flex-1 truncate font-semibold', compact ? 'text-sm' : 'text-[14px]')}>
            {sessionTitle(meta)}
          </span>
          {meta.pinnedAt !== undefined && (
            <PinIcon aria-label="已置顶" data-testid="session-row-pinned" className="text-text-3 size-3 shrink-0" />
          )}
          <span className="text-text-3 tabular shrink-0 text-[11.5px]">
            {formatRelativeTime(meta.lastActivityAt, now)}
          </span>
        </div>

        <div
          className={cn(
            'flex items-baseline gap-1.5 truncate text-[12.5px]',
            attn ? 'text-amber' : 'text-text-2',
          )}
        >
          {task && !task.archivedAt && (
            <span data-testid="session-long-task" className={cn('shrink-0 text-[11.5px]', task.pendingStop ? 'text-red' : 'text-brand-ink')}>
              长时 · {task.pendingStop ? '停止未确认' : taskLabels[task.status]}
            </span>
          )}
          {prefix !== '' && <span aria-hidden>{prefix}</span>}
          <span className="min-w-0 flex-1 truncate">
            {meta.lastEvent === undefined || meta.lastEvent === ''
              ? '—'
              : truncate(meta.lastEvent, compact ? 44 : 80)}
          </span>
        </div>

        <div className={cn('flex items-center gap-2', compact ? 'mt-1' : 'mt-1.5')}>
          <span className="text-text-3 min-w-0 flex-1 truncate font-mono text-[11px]">
            {engineTag === undefined ? '' : (
              <span data-testid="session-engine" data-engine={meta.engine ?? CLAUDE_ENGINE_ID} className="text-text-2">
                <span className={engineColorClass(meta.engine ?? CLAUDE_ENGINE_ID)}>
                  <EngineIcon engineId={meta.engine} className="mr-0.5 inline size-3 align-[-2px]" />
                  {engineTag}
                </span>{' '}
                ·{' '}
              </span>
            )}
            {showMachine ? `${machineName} · ` : ''}
            {shortCwd(meta.cwd)}
          </span>
          {meta.links !== undefined && meta.links.length > 0 && (
            <span
              data-testid="session-row-links"
              title={`关联：${meta.links.map((l) => l.label).join('、')}`}
              className="text-text-2 flex max-w-[55%] min-w-0 shrink items-center gap-1 text-[11px]"
            >
              <BlocksIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{meta.links[0]!.label}</span>
              {meta.links.length > 1 && <span className="text-text-3 shrink-0">+{meta.links.length - 1}</span>}
            </span>
          )}
          {!compact && showCost && (
            <span className="text-text-3 tabular shrink-0 font-mono text-[11px]">
              {formatCost(meta.costUsd)}
            </span>
          )}
        </div>
      </NavLink>
      {menu !== undefined && (
        <div className={cn('absolute z-10', compact ? 'top-1 right-1' : 'top-2 right-1.5')}>{menu}</div>
      )}
    </div>
  );
}
