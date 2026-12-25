import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { TableOfContentsIcon } from 'lucide-react';
import { Button } from '@/components/ui/button.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.tsx';
import { formatClock } from '@/lib/format.ts';
import type { UserEntry } from '@/lib/reducer.ts';
import { cn } from '@/lib/utils.ts';
import type { HistoryHead } from './Messages.tsx';

type OutlineProps = {
  turns: readonly UserEntry[];
  active: number;
  onJump: (entry: UserEntry) => void;
  history?: ComponentProps<typeof HistoryHead>;
  headerSlot?: HTMLElement | null;
};

/** 未挂载的轮次都在窗口之前。二分找越过阅读线的最后一条，避免滚动时遍历长会话。 */
export function readingTurn(
  list: HTMLElement,
  turns: readonly UserEntry[],
  bubbles: ReadonlyMap<string, HTMLElement>,
): string | undefined {
  const line = list.getBoundingClientRect().top + 40;
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const node = bubbles.get(turns[mid]!.id);
    if (node && node.getBoundingClientRect().top > line) high = mid;
    else low = mid + 1;
  }
  return turns[Math.max(0, low - 1)]?.id;
}

// 列表只在浮窗挂载时生成。流式回复期间，收起状态只更新左侧刻度。
function TurnList({ turns, active, onJump }: OutlineProps) {
  return (
    <>
      {turns.map((entry, i) => {
        const text = entry.text.trimStart().slice(0, 180).replace(/\s+/g, ' ') || entry.attachments?.[0]?.name || '空消息';
        return (
          <button type="button" key={entry.id} aria-current={active === i ? 'location' : undefined}
            title={text} onClick={() => onJump(entry)}
            className={cn(
              'flex min-h-9 w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors focus-visible:-outline-offset-2 pointer-coarse:min-h-11',
              active === i ? 'bg-brand-soft text-brand-ink font-semibold' : 'text-text-2 hover:bg-surface-2 hover:text-text',
            )}>
            <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">{text}</span>
            {entry.ts > 0 && <span className="tabular text-text-3 text-[11px] font-normal">{formatClock(entry.ts)}</span>}
          </button>
        );
      })}
    </>
  );
}

export function TimelineOutline({ turns, active, onJump, headerSlot, history }: OutlineProps) {
  const [mode, setMode] = useState<'hover' | 'open' | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(timer.current);
  useEffect(() => cancelClose, []);
  // 触发器和弹层是两个独立的 DOM 子树，留出横移时间。
  const leave = () => {
    cancelClose();
    if (mode === 'hover') timer.current = setTimeout(() => setMode(null), 160);
  };
  const locate = (focus: boolean) => {
    const list = panel.current;
    const current = list?.querySelector<HTMLButtonElement>('[aria-current]') ?? list?.querySelector('button');
    if (!list || !current) return;
    if (focus) current.focus({ preventScroll: true });
    // Radix 定位后才有可用高度。只在打开时居中，翻页时保持目录的阅读位置。
    requestAnimationFrame(() => {
      list.scrollTop = current.offsetTop - (list.clientHeight - current.offsetHeight) / 2;
    });
  };

  // 折叠时最多画 11 根刻度，长会话按相对位置标出当前轮。
  const count = Math.min(11, Math.max(2, turns.length));
  const mark = Math.round(active * (count - 1) / Math.max(1, turns.length - 1));
  const trigger = (
    <PopoverTrigger asChild onPointerLeave={leave}
      onPointerEnter={e => {
        cancelClose();
        if (mode || e.pointerType !== 'mouse' || e.buttons) return;
        returnFocus.current = false;
        setMode('hover');
      }}
      onClick={e => {
        if (mode !== 'hover') return;
        e.preventDefault();
        cancelClose();
        returnFocus.current = true;
        setMode('open');
        locate(true);
      }}>
      {headerSlot ? (
        <Button variant="ghost" size="icon" className="text-text-2 size-11" aria-label="消息目录">
          <TableOfContentsIcon aria-hidden className="size-[18px]" />
        </Button>
      ) : (
        <button type="button" aria-label="消息目录"
          className="absolute top-1/2 left-0 flex max-h-full min-h-11 w-[clamp(24px,(100%_-_var(--chat-max,960px))/2,48px)] -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg px-1.5 focus-visible:-outline-offset-2">
          <span aria-hidden className="flex w-full max-w-6 flex-col gap-2">
            {Array.from({ length: count }, (_, i) => (
              <span key={i} className={cn('h-0.5 rounded-full transition-all',
                i === mark ? 'bg-brand w-full' : Math.abs(i - mark) === 1 ? 'bg-text-3/50 w-3/4' : 'bg-text-3/30 w-1/2')} />
            ))}
          </span>
        </button>
      )}
    </PopoverTrigger>
  );

  return (
    <Popover open={mode !== null} onOpenChange={open => {
      cancelClose();
      if (open) returnFocus.current = true;
      setMode(open ? 'open' : null);
    }}>
      {headerSlot ? createPortal(trigger, headerSlot) : trigger}
      <PopoverContent ref={panel} aria-label="消息目录" side={headerSlot ? 'bottom' : 'right'}
        align={headerSlot ? 'end' : 'center'} sideOffset={2} collisionPadding={8}
        className="border-border relative max-h-[min(23rem,var(--radix-popover-content-available-height,60dvh))] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-card ring-0 [overflow-anchor:none]"
        onPointerEnter={cancelClose} onPointerLeave={leave}
        onOpenAutoFocus={e => { e.preventDefault(); locate(mode === 'open'); }}
        onCloseAutoFocus={e => { if (!returnFocus.current) e.preventDefault(); }}
        onKeyDown={e => {
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
          const i = buttons.indexOf(e.target as HTMLButtonElement);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : i + (e.key === 'ArrowUp' ? -1 : 1);
          buttons[next]?.focus();
        }}
      >
        {history && history.state.kind !== 'none' && (
          <button type="button"
            className="text-brand-ink hover:bg-surface-2 w-full cursor-pointer rounded-lg px-2 py-2 text-xs pointer-coarse:min-h-11"
            disabled={history.state.kind === 'loading'}
            onClick={() => {
              // 翻到最早一页后按钮会消失，焦点留在浮窗内供方向键继续选取。
              panel.current?.focus({ preventScroll: true });
              if (history.state.kind === 'error') history.onRetry();
              else history.onLoadMore();
            }}>
            {history.state.kind === 'loading' ? '正在加载…' : history.state.kind === 'error' ? '加载失败，重试' : '加载更早的消息'}
          </button>
        )}
        <TurnList turns={turns} active={active} onJump={entry => {
          returnFocus.current = false;
          setMode(null);
          onJump(entry);
        }} />
      </PopoverContent>
    </Popover>
  );
}
