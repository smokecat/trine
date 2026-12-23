import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpIcon, MessageCircleDashedIcon, SquareIcon, XIcon } from 'lucide-react';
import { SIDE_MESSAGE_LIMIT, type SideLine, type SideQuestion } from '@trine/core';
import { isSendKey, TOUCH_QUERY, type SendKey } from '@/components/composer/composer-keys.ts';
import { useMediaQuery } from '@/components/shell/use-media-query.ts';
import { Button } from '@/components/ui/button.tsx';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { recentText, type SideChannel } from '@/lib/side-chat.ts';
import type { TimelineEntry } from '@/lib/reducer.ts';
import { Markdown } from './Markdown.tsx';

interface Props {
  machineId: string;
  sessionId: string;
  engine: SideQuestion['engine'];
  channel: Pick<SideChannel, 'ask'>;
  entries: TimelineEntry[];
  docked: boolean;
  online: boolean;
  sendKey: SendKey;
  close: () => void;
}

/** Mount once per opening, keyed by the parent. Keep all data above the
 * responsive shell so rotation or opening a workspace does not erase a draft. */
export function SideChat({ machineId, sessionId, engine, channel, entries, docked, online, sendKey, close }: Props) {
  const [snapshot] = useState(() => recentText(entries));
  const [include, setInclude] = useState(snapshot.length > 0);
  const [lines, setLines] = useState<SideLine[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<{ question: string; partial: string }>();
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const touch = useMediaQuery(TOUCH_QUERY);

  useLayoutEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const leave = () => { active.current?.abort(); close(); };
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, [close]);
  useEffect(() => {
    if (!docked) return;
    const frame = requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [docked]);
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [lines, pending, error, docked]);

  const stop = () => {
    active.current?.abort();
    active.current = null;
    if (pending) setDraft(value => value || pending.question);
    setPending(undefined);
    input.current?.focus();
  };
  const submit = async () => {
    const text = draft.trim();
    if (!text || active.current || !online) return;
    const abort = new AbortController();
    active.current = abort;
    follow.current = true;
    setError('');
    setDraft('');
    setPending({ question: text, partial: '' });
    input.current?.focus();
    try {
      const answer = await channel.ask(machineId, {
        sessionId, engine, text, context: include ? snapshot : [], conversation: recentText(lines),
      }, abort.signal, chunk => {
        if (!abort.signal.aborted) setPending(p => p && { ...p, partial: p.partial + chunk });
      });
      if (!abort.signal.aborted) setLines(prev => [...prev, { role: 'user', text }, { role: 'assistant', text: answer }]);
    } catch (err) {
      if (abort.signal.aborted) return;
      setError(err instanceof Error ? err.message : '发送失败，请重试。');
      setDraft(value => value || text);
    } finally {
      if (active.current === abort) {
        active.current = null;
        setPending(undefined);
      }
    }
  };

  const bubble = (text: string, key: number) => (
    <div key={key} className="bg-user-bubble max-w-[88%] self-end rounded-[14px] rounded-br-[4px] px-3 py-2 wrap-anywhere whitespace-pre-wrap">
      {text}
    </div>
  );
  const empty = !lines.length && !pending;
  const body = (
    <div data-testid="side-chat" className="bg-surface text-text flex min-h-0 min-w-0 flex-1 flex-col text-sm"
      onDragOver={e => { e.preventDefault(); e.stopPropagation(); }}
      onDragEnter={e => { e.preventDefault(); e.stopPropagation(); }}
      onDrop={e => { e.preventDefault(); e.stopPropagation(); }}>
      <div className="border-border flex shrink-0 items-center gap-2 border-b py-2 pr-2 pl-4 min-[900px]:min-h-[74px] min-[900px]:pr-3">
        <MessageCircleDashedIcon className="text-brand size-5" aria-hidden />
        <div className="flex-1">
          <h2 className="mb-0.5 text-[15px] font-semibold">侧边聊天</h2>
          <div className="text-text-2 text-xs">
            {engine === 'claude' ? 'Claude' : 'Codex'} · 关闭即清空
            {!empty && include && ' · 已引用 ' + snapshot.length + ' 条消息'}
          </div>
        </div>
        <Button size="icon" variant="ghost" aria-label="关闭并清空侧边聊天" title="关闭并清空" onClick={close}>
          <XIcon />
        </Button>
      </div>
      <div ref={log} role="log" aria-label="侧聊记录" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4"
        onScroll={e => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}>
        {empty && (
          <div className="m-auto flex w-full max-w-xs flex-col items-center py-2 text-center">
            <div className="bg-brand-soft text-brand-ink mb-3 rounded-xl p-3"><MessageCircleDashedIcon className="size-6" /></div>
            <p className="text-base font-semibold">单独问个问题</p>
            <p className="text-text-2 mt-1 text-[13px] leading-6">可以连续追问，不会打断主会话。这里只做文字问答，每次提问会消耗模型额度。</p>
            {snapshot.length > 0 ? (
              <label className="border-border bg-surface-2 mt-5 flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-4 py-3 text-left">
                <span>引用主会话<span className="text-text-2 mt-1 block text-xs">打开侧聊时的最近 {snapshot.length} 条文字消息</span></span>
                <Switch checked={include} onCheckedChange={setInclude} aria-label="引用主会话" />
              </label>
            ) : (
              <p className="text-text-3 mt-4 text-xs">打开时没有可引用的文字消息</p>
            )}
          </div>
        )}
        {lines.map((line, i) => line.role === 'user' ? bubble(line.text, i)
          : <Markdown key={i} restricted streaming={false} text={line.text} />)}
        {pending && <>
          {bubble(pending.question, lines.length)}
          {pending.partial ? <Markdown restricted streaming text={pending.partial} />
            : <span className="text-text-2 text-[13px]" role="status">正在回答…</span>}
        </>}
      </div>
      <div className="safe-bottom shrink-0">
        {(!online || error) && <p role="alert" className="text-amber px-4 pb-1 text-xs">{online ? error : '侧聊仅在线可用，恢复连接后可继续。'}</p>}
        <div className="border-input focus-within:border-brand mx-3 mb-3 flex items-end gap-2 rounded-xl border p-2">
          <Textarea value={draft} ref={input} rows={1} maxLength={SIDE_MESSAGE_LIMIT} autoComplete="off"
            aria-label="侧聊消息" placeholder={lines.length ? '继续追问…' : '输入侧聊问题…'}
            className="max-h-[min(calc(var(--app-viewport-height,100dvh)*0.24),10rem)] min-h-9 min-w-0 flex-1 resize-none rounded-none border-none px-1 py-1.5 focus-visible:ring-0 dark:bg-transparent"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (!isSendKey(e.nativeEvent, sendKey, touch)) return;
              e.preventDefault();
              void submit();
            }} />
          {pending ? (
            <Button size="icon" variant="secondary" aria-label="停止侧聊回答" onClick={stop}><SquareIcon className="fill-current" /></Button>
          ) : (
            <Button size="icon" aria-label="发送侧聊消息" disabled={!online || !draft.trim()} onClick={() => void submit()}><ArrowUpIcon /></Button>
          )}
        </div>
      </div>
    </div>
  );
  if (docked) return (
    <aside aria-label="侧边聊天" className="border-border flex w-[38%] max-w-[32rem] min-w-[22rem] flex-col border-l"
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) close(); }}>
      {body}
    </aside>
  );
  return (
    <Sheet open onOpenChange={open => { if (!open) close(); }}>
      <SheetContent side="right" showCloseButton={false}
        className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[28rem]"
        onOpenAutoFocus={e => { e.preventDefault(); input.current?.focus(); }}>
        <SheetTitle className="sr-only">侧边聊天</SheetTitle>
        <SheetDescription className="sr-only">关闭后清空侧聊，主会话保持不变。</SheetDescription>
        {body}
      </SheetContent>
    </Sheet>
  );
}
