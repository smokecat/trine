import { useEffect, useRef } from 'react';
import { toast } from 'sonner';

/** Scroll within the task sheet, keeping the chat beneath it still. */
export function useTaskKeyboard() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const form = ref.current;
    const scroll = form?.closest<HTMLElement>('[data-task-scroll]');
    const viewport = window.visualViewport;
    if (!form || !scroll || !viewport || !window.matchMedia('(pointer: coarse)').matches) return;

    let frame = 0;
    let cramped: { field: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined;
    const cancelDismiss = () => {
      if (cramped) clearTimeout(cramped.timer);
      cramped = undefined;
    };
    const available = () => {
      const box = scroll.getBoundingClientRect();
      const top = Math.max(0, box.top);
      const height = Math.floor(Math.min(box.bottom, viewport.height) - top);
      return { top, height };
    };
    let limited: HTMLTextAreaElement | undefined;
    const restore = () => {
      if (!limited) return;
      limited.style.removeProperty('max-height');
      limited.style.removeProperty('min-height');
      limited = undefined;
    };
    const reveal = () => {
      frame = 0;
      const input = document.activeElement;
      if (input !== cramped?.field) cancelDismiss();
      if (limited !== input) restore();
      if (!(input instanceof HTMLElement) || !form.contains(input) || !input.matches('textarea, input:not([type="checkbox"])')) return;
      if (Math.abs(viewport.scale - 1) > 0.01) {
        cancelDismiss();
        return restore();
      }

      // With the Safari tab bar and keyboard both visible in landscape,
      // even a single line may not fit. Wait out transient rotation sizes.
      const box = available();
      if (box.height < 44) {
        const landscape = () => window.matchMedia('(orientation: landscape)').matches;
        if (!cramped && landscape()) {
          const timer = setTimeout(() => {
            cramped = undefined;
            if (document.hidden || document.activeElement !== input || !landscape() ||
                available().height >= 44 || Math.abs(viewport.scale - 1) > 0.01) return;
            input.blur();
            toast.info('横屏空间不足，已收起键盘。可转为竖屏继续输入。', { id: 'task-keyboard-space' });
          }, 450);
          cramped = { field: input, timer };
        }
        return restore();
      }
      cancelDismiss();

      // In Safari a fixed sheet can extend behind the keyboard toolbar.
      // Its client rectangles already reflect the visual viewport pan.
      const margin = Math.min(12, Math.floor((box.height - 44) / 2));
      const top = box.top + margin;
      const room = box.height - 2 * margin;
      if (limited && limited.style.maxHeight !== room + 'px') restore();
      let field = input.getBoundingClientRect();
      if (field.height > room && input instanceof HTMLTextAreaElement) {
        // Let the textarea scroll its own caret even under a fixed sheet header.
        limited = input;
        if (parseFloat(getComputedStyle(input).minHeight) > room) input.style.minHeight = room + 'px';
        input.style.maxHeight = room + 'px';
        field = input.getBoundingClientRect();
      }
      if (field.top < top || field.bottom > top + room) {
        scroll.scrollTop += field.top - top - Math.max(0, (room - field.height) / 2);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(reveal); };
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    resize?.observe(form);
    resize?.observe(scroll);
    form.addEventListener('focusin', schedule);
    form.addEventListener('focusout', schedule);
    form.addEventListener('input', schedule);
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    return () => {
      resize?.disconnect();
      cancelAnimationFrame(frame);
      cancelDismiss();
      restore();
      form.removeEventListener('focusin', schedule);
      form.removeEventListener('focusout', schedule);
      form.removeEventListener('input', schedule);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
    };
  }, []);
  return ref;
}
