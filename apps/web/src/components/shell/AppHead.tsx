/**
 * 页头——原型 `.app-head`：返回 · 标题 · 元信息行 · 右侧槽位。
 *
 * 「各视图自带页头」是方案定的（移动端双栈导航没有全局 tab bar，返回按钮
 * 属于视图自己）。本组件只提供统一的排版与返回行为，内容全由视图给：
 *
 * ```tsx
 * <AppHead
 *   back="/"                        // 给了才显示返回箭头；PC 上自动隐藏
 *   title={meta.title}
 *   meta={<button …>~/repo · opus · default ▾</button>}   // 元信息行槽位
 *   right={<ChipLabel>…</ChipLabel>}
 * />
 * ```
 *
 * `back` 在 PC（≥900px）默认不显示——侧栏常驻，没有「回到列表」这回事。
 * 视图若确实需要（比如机器详情回机器列表），传 `backOnDesktop`。
 */
import { NavLink } from 'react-router';
import { ChevronLeftIcon } from 'lucide-react';
import { cn } from '@/lib/utils.ts';
import { useIsDesktop } from './use-media-query.ts';

export function AppHead({
  back,
  backOnDesktop = false,
  backLabel = '返回',
  title,
  meta,
  right,
  subhead,
  className,
}: {
  back?: string;
  backOnDesktop?: boolean;
  backLabel?: string;
  title: React.ReactNode;
  /** 元信息行（原型 .t2）：cwd · model · mode ▾ 之类 */
  meta?: React.ReactNode;
  /** 右侧槽位：机器 chip、更多菜单 */
  right?: React.ReactNode;
  /** 次级通栏槽位：排在主行下方，窄屏不被右侧操作挤压 */
  subhead?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  const isDesktop = useIsDesktop();
  const showBack = back !== undefined && (backOnDesktop || !isDesktop);
  const plainMeta = typeof meta === 'string' || typeof meta === 'number';
  // 移动端同时存在返回键、右侧操作簇与复合交互型元信息（非纯文本）时，把元信息放到下方通栏，
  // 避免挤压裁切；像机器详情这类纯文本 meta + 小状态点保持单行紧凑。
  const stackMeta = !isDesktop && !plainMeta && meta !== undefined && right !== undefined && back !== undefined && subhead === undefined;
  const hasSecondRow = stackMeta || subhead !== undefined;

  return (
    <header
      data-testid="app-head"
      data-stacked-meta={stackMeta || undefined}
      className={cn(
        'border-border bg-surface flex shrink-0 border-b px-3.5 pt-3 pb-2.5 min-[900px]:px-6 min-[900px]:py-4',
        hasSecondRow ? 'flex-col gap-1.5' : 'items-center gap-2.5',
        className,
      )}
    >
      <div className={hasSecondRow ? 'flex min-w-0 items-center gap-2.5' : 'contents'}>
        {showBack && (
          <NavLink
            to={back}
            aria-label={backLabel}
            className="text-text-2 hover:text-text -ml-1 flex size-11 shrink-0 items-center justify-center rounded-lg transition-colors"
          >
            <ChevronLeftIcon className="size-5" aria-hidden />
          </NavLink>
        )}
        <div className="min-w-0 flex-1">
          <h1
            data-testid="app-head-title"
            title={typeof title === 'string' ? title : undefined}
            className="truncate text-[15px] font-semibold"
          >
            {title}
          </h1>
          {meta !== undefined && !stackMeta && (
            <div title={plainMeta ? String(meta) : undefined} className="text-text-2 truncate font-mono text-[11.5px]">
              {meta}
            </div>
          )}
        </div>
        {right}
      </div>
      {stackMeta && (
        <div
          data-testid="app-head-meta"
          className="text-text-2 min-w-0 font-mono text-[11.5px] [&>*]:flex-wrap [&>*]:gap-y-1"
        >
          {meta}
        </div>
      )}
      {subhead !== undefined && (
        <div data-testid="app-head-subhead" className="min-w-0">
          {subhead}
        </div>
      )}
    </header>
  );
}
