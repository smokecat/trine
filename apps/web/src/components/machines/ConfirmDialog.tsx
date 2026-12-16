/**
 * 破坏性操作的二次确认对话框。
 *
 * 用受控 Dialog 而不是 `window.confirm`：`confirm` 在移动端 Safari 里是系统
 * 弹窗、样式不可控，而且没法写多行说明——「从本设备移除」这类操作的关键信息
 * （「agent 侧仍保留配对记录」）正是要用说明文字讲清楚的。
 *
 * 设置页的两个重置也用它，所以放在 machines/ 里但不绑定机器语义。
 */
import { useRef } from 'react';
import { Button } from '@/components/ui/button.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog.tsx';

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = true,
  busy = false,
  confirmDisabled = false,
  scrollDescription = false,
  onConfirm,
  testId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  confirmDisabled?: boolean;
  /** 长篇授权说明独立滚动，标题和操作一直留在屏幕内。 */
  scrollDescription?: boolean;
  onConfirm: () => void;
  testId?: string;
}): React.JSX.Element {
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={testId}
        className={scrollDescription
          ? 'max-h-[90dvh] max-w-[calc(100vw-2rem)] grid-rows-[minmax(0,1fr)_auto] overflow-hidden sm:max-w-lg [overflow-wrap:anywhere]'
          : 'max-w-[min(28rem,calc(100vw-2rem))]'}
        onOpenAutoFocus={() => {
          // Controlled dialogs have no Radix Trigger to restore focus to.
          returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocus.current?.isConnected) {
            event.preventDefault();
            returnFocus.current.focus({ preventScroll: true });
          }
        }}
      >
        <DialogHeader className={scrollDescription ? 'min-h-0 min-w-0' : undefined}>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription asChild>
            <div tabIndex={scrollDescription ? 0 : undefined} className={scrollDescription
              ? 'text-text-2 min-h-0 space-y-2 overflow-y-auto overscroll-contain pr-1 text-sm'
              : 'text-text-2 flex flex-col gap-1.5 text-sm'}>{description}</div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className={scrollDescription ? 'flex-row justify-end' : undefined}>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            data-testid={testId === undefined ? undefined : `${testId}-confirm`}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {busy ? '处理中…' : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
