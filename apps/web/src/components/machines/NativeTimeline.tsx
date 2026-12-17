import { Fragment, useEffect, useReducer } from 'react';
import type { NativeEvent, NativeView } from '@trine/core';
import { AssistantMessage, TimeDivider, UserMessage } from '@/components/chat/Messages.tsx';
import { EngineIcon } from '@/components/shell/EngineIcon.tsx';
import { formatDayLabel } from '@/lib/format.ts';
import { timeMarkers } from '@/lib/time-markers.ts';

export const engineNames = {codex:'Codex',claude:'Claude Code',gemini:'Antigravity'};
const labels = {
  request:'你的请求',progress:'进度',question:'主控提问',approval:'审批记录',answer:'你的答复',
  tool:'工具请求',receipt:'工具回执',reply:'主控回复',blocked:'需要核对',cancelled:'已取消',usage:'用量',
};

export const accessLabels = {auto:'自主执行',read:'只读',confirm:'操作前确认'};

// Expiration must update the timeline, group badges and open question even
// if polling stalls. Schedule only the next deadline in each view.
export function useTicketTime(deadlines:(number|undefined)[]) {
  const [tick,refresh] = useReducer((n:number) => n+1,0);
  const now = Date.now();
  const next = Math.min(...deadlines.filter((at):at is number => at !== undefined && at > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(refresh,Math.max(0,next-Date.now()));
    return () => clearTimeout(timer);
  },[next,tick]);
  return now;
}

export function structured(text: string) {
  try { return JSON.stringify(JSON.parse(text),null,2); } catch { return text; }
}

function Evidence({event}: {event: NativeEvent}) {
  const {kind,text,engine,at} = event;
  const meta = <span>{labels[kind]} · {engineNames[engine]} · {new Date(at).toLocaleTimeString()}</span>;
  if (kind === 'usage') return <p>{meta} · {event.tokens ?? '未知'} Token · {
    event.costUsd === undefined ? '费用未知' : '$' + event.costUsd.toFixed(4)}</p>;
  if (kind === 'progress') return <p>{meta} · {text}</p>;
  let title = '';
  try {
    const data = JSON.parse(text);
    title = [data.tool ?? data.call?.tool, data.ok === false ? '失败' : data.ok ? '已返回' : '',
      data.replayed && '已去重'].filter(Boolean).join(' · ');
  } catch { /* Preserve the original evidence even when parsing fails. */ }
  return <details><summary>{meta} · {title}</summary><pre>{structured(text)}</pre></details>;
}

function compact(event: NativeEvent) {
  return ['progress','usage','tool','receipt'].includes(event.kind);
}

// Consecutive receipts belong to one run. Interleaved runs, questions and
// approvals break the fold so a new request can never hide a required action.
function rows(events: NativeEvent[]) {
  const result: NativeEvent[][] = [];
  for (const event of events) {
    const prev = result.at(-1);
    if (prev && compact(event) && compact(prev[0]!) && prev[0]!.runId === event.runId) prev.push(event);
    else result.push([event]);
  }
  return result;
}

export function NativeTimeline({view,openGroup}: {
  view: NativeView;
  openGroup?(id:string,button:HTMLButtonElement):void;
}) {
  const grouped = rows(view.events);
  const latest = new Map(grouped.map(group => [group[0]!.runId,group]));
  const markers = timeMarkers(grouped.map(([first]) => ({ts:first!.at})));
  const now = useTicketTime(view.groups?.map(g => g.pending?.expires) ?? []);
  const projects = new Map(view.projects.map(p => [p.id,p.title]));
  return <ol className="flex min-w-0 flex-col gap-3" aria-label="会话记录">
    {grouped.map((group,index) => {
      const event = group[0]!;
      const {kind,at,text,seq,runId,engine,projectId} = event;
      const marker = markers[index];
      const work = view.groups?.find(g => g.runId === runId);
      // Only the exact attempt has authoritative permissions. Never infer
      // earlier runs from the composer or a replacement in the same group.
      const run = work ?? (view.run?.id === runId ? view.run : undefined);
      const progress = view.chat && group.filter(e => e.kind === 'progress').at(-1);
      const controls = openGroup && work && latest.get(runId) === group && <button className="text-brand-ink text-xs"
        onClick={e => openGroup(work.id,e.currentTarget)}>查看与操作</button>;
      const entry = {id:String(seq),seq,text,ts:at};
      const scope = projectId ? projects.get(projectId) ?? projectId.slice(0,8) : '未绑定项目';
      return <Fragment key={seq}>
        {marker && <TimeDivider at={marker.at} day={marker.kind === 'day' ? formatDayLabel(marker.at,now) : undefined}/>}
        {kind === 'request' || kind === 'answer' ?
          <UserMessage entry={{...entry,kind:'user',local:false}} now={now} onAction={() => {}}/> :
        kind === 'reply' ?
          <AssistantMessage entry={{...entry,kind:'assistant',done:true,thinking:false}}/> :
        compact(event) ?
          <li className="text-text-2 text-xs">
            <details className="nc-evidence">
              <summary>
                {progress && <span className="line-clamp-2">进度 · {progress.text}</span>}
                执行记录 · {runId.slice(0,8)} · {group.length} 条</summary>
              {group.map(row => <Evidence key={row.seq} event={row}/>)}
            </details>
            {work?.status === 'running' && controls}
          </li> :
          <li className="nc-notice">
            <small>{labels[kind]} · {engineNames[engine]} · {runId.slice(0,8)}</small>
            <p className="text-xs">本轮原生配置 · {run?.engineAccess === 'full' ? '完全访问' : run?.engineAccess === 'restricted' ? '受限' : '未知'}
              {' · Trine ' + (run ? accessLabels[run.access] : '未知')}</p>
            <pre>{kind === 'approval' ? structured(text) : text}</pre>
            {kind === 'approval' || kind === 'question' ?
              work?.status === 'waiting' && work.pending?.kind === kind && work.pending.question === text &&
                work.pending.expires > now && !work.draining && controls
              : controls}
          </li>}
        {(kind === 'request' || (kind === 'reply' && view.chat)) &&
          <li className="text-text-2 flex min-w-0 items-center gap-1.5 text-xs">
            <EngineIcon engineId={engine}/>{engineNames[engine]}
            {view.chat && <span className="min-w-0 truncate" title={scope}>· {scope}</span>}
            <span className="shrink-0">· {runId.slice(0,8)}</span>
            {kind === 'reply' && !!work?.jobs.length && controls}
          </li>}
      </Fragment>;
    })}
  </ol>;
}
