import { useEffect, useRef, useState } from 'react';
import { copyText } from '@/lib/clipboard.ts';
import { legacyHistoryText, type AssistantEntry, type UserEntry } from '@/lib/reducer.ts';

type Entry = UserEntry | AssistantEntry;
export type LoadHistoryText = (entry: Entry) => Promise<void>;

export function incompleteText(entry: Entry): boolean {
  return entry.historyText ? entry.text.length < entry.historyText.total : legacyHistoryText(entry);
}

export function HistoryText({ entry, load }: { entry: Entry; load: LoadHistoryText | undefined }) {
  if (!entry.historyText && !(load && legacyHistoryText(entry))) return null;
  if (!incompleteText(entry)) return <FullTextActions entry={entry} />;
  return <ContinueText entry={entry} load={load} />;
}

function ContinueText({ entry, load }: { entry: Entry; load: LoadHistoryText | undefined }) {
  const footer = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    // Observe the whole message. The footer can be many screens below its beginning.
    const row = footer.current?.closest('li');
    if (!row || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(records => setVisible(!!records.at(-1)?.isIntersecting));
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || !load) return;
    let active = true;
    setError('');
    void load(entry).catch(err => {
      if (active) setError(err instanceof Error ? err.message : '加载失败');
    });
    return () => { active = false; };
  }, [visible, load, entry, retry]);

  return (
    <div ref={footer} className="text-text-3 py-1 text-xs" role="status">
      {!load ? '等待连接支持分段加载的 Agent' : error ? (
        <>{error} <button type="button" className="text-brand-ink underline" onClick={() => setRetry(n => n + 1)}>重试</button></>
      ) : <>正在加载正文… {entry.historyText && Math.floor(entry.text.length * 100 / entry.historyText.total) + '%'}</>}
    </div>
  );
}

function FullTextActions({ entry }: { entry: Entry }) {
  const [label, setLabel] = useState('复制全文');
  const download = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([entry.text], { type: 'text/plain;charset=utf-8' }));
    link.download = entry.kind === 'assistant' ? 'reply.md' : 'message.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    <div className="text-text-2 flex gap-4 py-1 text-xs">
      <button type="button" onClick={() => void copyText(entry.text).then(
        () => setLabel('已复制'), () => setLabel('复制失败，重试'),
      )}>{label}</button>
      <button type="button" onClick={download}>导出全文</button>
    </div>
  );
}
