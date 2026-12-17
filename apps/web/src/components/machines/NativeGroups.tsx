import { useEffect, useEffectEvent, type RefObject, useState } from 'react';
import type { NativeGroup, NativeModel, NativeOperation, NativeView } from '@trine/core';
import { NATIVE_RECOVERY_BLOCKED, NATIVE_REWORK_BLOCKED } from '@trine/core';
import type { SuperWorkspace } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { NativeQuestion } from './NativeQuestion.tsx';
import { accessLabels, engineNames, useTicketTime } from './NativeTimeline.tsx';
import type { ReadingState } from './SuperNavigation.tsx';

type Action = Extract<NativeOperation,{type:'control'}>['action'];
type Instruction = 'append' | 'replace' | 'rework';
const actions = {
  pause:'暂停', resume:'继续', append:'追加指令', replace:'替换任务', rework:'要求返工',
  verify:'确认已核验', reconcile:'核对在途操作', cancel:'取消任务',
};
const confirmations = {
  cancel:'只停止本组的后续执行。已提交的操作无法撤回，独立 Codex 长时任务需另外停止。',
  replace:'将按新指令替换本组任务。先核对已执行的操作，避免重复写入。',
  verify:'请先检查完整原始回执和外部操作结果。确认后记录人工核验，独立长时任务仍需按原流程验收。',
  reconcile:'请先在对应系统核对可能已经提交的写入和外部操作。确认后仅解除本组的待核对状态，后续操作仍可能产生费用。',
};
const status = {running:'执行中',waiting:'待答复',paused:'已暂停',blocked:'受阻',answered:'已回复',cancelled:'已取消'};
const roles = {analysis:'分析',review:'审查',execute:'执行'};
const jobState = {running:'执行中',reported:'已回报',unknown:'结果未知',failed:'失败'};

interface Props {
  view: NativeView;
  page: ReadingState;
  busy: boolean;
  readState?: 'pending'|'failed';
  error?: string;
  api: SuperWorkspace;
  post(operation: NativeOperation): Promise<NativeView | undefined>;
}

function model(m: NativeModel) {
  return [engineNames[m.engine],m.model,m.effort].filter(Boolean).join(' · ');
}
function state(group: NativeGroup,now:number) {
  return group.draining ? '等待执行者退出' : group.status === 'waiting' && group.pending ?
    group.pending.expires <= now ? '已过期' : group.pending.kind === 'approval' ? '待授权' : '待答复'
    : group.review ? '需核对' : recoveryBlocked(group) ? '无法继续' : group.verified ? '已人工核验' : status[group.status];
}
const recoveryBlocked = (g:NativeGroup) =>
  (g.status === 'blocked' || g.status === 'paused') && g.summary.startsWith(NATIVE_RECOVERY_BLOCKED);
const active = (group: NativeGroup) => group.status === 'running' || group.status === 'waiting';

export function NativeGroups(props: Props & {
  selected?:string;
  stale:boolean;
  setReadingDetail(pending:boolean):void;
  opener:RefObject<HTMLButtonElement|null>;
  openGroup(id:string,button:HTMLButtonElement):void;
  closeGroup():void;
}) {
  const {view,api,selected,opener,setReadingDetail} = props;
  const [past,setPast] = useState<{stack:number[];groups:NativeGroup[];next?:number}>();
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [lookup,setLookup] = useState<{group:NativeGroup;view:NativeView}>();
  const [detailError,setDetailError] = useState('');
  const latest = view.groups ?? [];
  const pinned = latest.filter(g => active(g) || g.draining);
  const find = (id:string) => latest.find(g => g.id === id);
  const list = past ? [...pinned,...past.groups.filter(g => !pinned.some(p => p.id === g.id))
    .map(g => find(g.id) ?? g)] : latest;
  const next = past ? past.next : view.nextGroupsAt;
  const inFlight = pinned.length;
  const now = useTicketTime([...list.map(g => g.pending?.expires),lookup?.group.pending?.expires]);
  const attention = list.filter(g => (g.status === 'waiting' && g.pending && g.pending.expires > now && !g.draining) ||
    g.review || g.status === 'blocked').length;
  const project = (g: NativeGroup) => view.projects.find(p => p.id === g.projectId)?.title ?? '未绑定项目';
  const onLatestPage = selected && find(selected);
  const older = onLatestPage ? undefined : selected;
  const group = onLatestPage || (lookup && lookup.group.id === selected ? lookup.group : undefined);
  const unconfirmed = props.stale || !!props.readState || !!(older && (detailError || lookup?.view !== view));
  async function navigate(stack:number[]) {
    setError('');
    const groupsAt = stack.at(-1);
    if (groupsAt === undefined) return setPast(undefined);
    setLoading(true);
    try {
      const page = await api.native({type:'view',topicId:view.topicId,chat:true,groupsAt});
      setPast({stack,groups:page.groups ?? [],next:page.nextGroupsAt});
    } catch { setError('无法读取更早任务，请重新连接。'); }
    finally { setLoading(false); }
  }

  // Project edits in another topic can leave both revision and titles
  // unchanged. Recheck an open older group by ID on each new snapshot.
  // Visibility changes invalidate the result without retiring the pending
  // request early. The panel waits for its finally before rechecking.
  const stale = useEffectEvent(() => props.stale);
  useEffect(() => {
    if (!older || props.readState || stale()) return;
    let disposed = false;
    setReadingDetail(true);
    void api.native({type:'view',topicId:view.topicId,chat:true,groupId:older}).then(result => {
      if (disposed || stale()) return;
      const match = result.groups?.find(g => g.id === older);
      if (!match || result.topicId !== view.topicId || result.revision < view.revision)
        throw Error('No current corresponding group');
      setDetailError('');
      setLookup({group:match,view});
      setPast(page => page && {...page,groups:page.groups.map(g => g.id === older ? match : g)});
    }).catch(() => { if (!disposed) setDetailError('任务详情读取失败，等待刷新。'); })
      .finally(() => { if (!disposed) setReadingDetail(false); });
    return () => { disposed = true; setReadingDetail(false); };
  },[api,older,view,props.readState,setReadingDetail]);
  useEffect(() => {
    setLookup(undefined);
    setDetailError('');
  },[selected]);
  if (!list.length && !selected) return null;
  return <>
    <details className="nc-groups">
      <summary className="text-text-2 text-xs">
        {inFlight ? '任务组 · '+inFlight+' 在途' : '对话与任务详情'}{attention > 0 && <strong className="text-amber"> · {attention} 待处理</strong>}
        {view.run && <> · 最近 {engineNames[view.run.controller.engine]} {view.run.controller.model} {view.run.controller.effort}</>}
      </summary>
      <div className="grid min-w-0 gap-2 pt-1">
        {list.map(g => <button className="border-border hover:bg-surface-2 grid min-h-11 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 rounded-lg border px-3 py-2 text-left"
          key={g.id} onClick={e => props.openGroup(g.id,e.currentTarget)}>
          <span className="truncate">{g.title}</span>
          <strong className="text-brand-ink text-xs">{state(g,now)}</strong>
          <span className="text-text-2 truncate text-xs">{project(g)} · {g.id.slice(0,8)} · {model(g.controller)}</span>
          {!!g.jobs.length && <span className="text-text-2 text-xs">{g.jobs.filter(j => j.status === 'reported').length}/{g.jobs.length} 回报</span>}
        </button>)}
        {error && <p role="alert">{error}</p>}
        {(past || next !== undefined) && <div className="flex flex-wrap gap-2">
          {past && <Button disabled={loading} variant="outline" onClick={() => void navigate(past.stack.slice(0,-1))}>较新任务组</Button>}
          {next !== undefined && <Button disabled={loading} variant="outline"
            onClick={() => void navigate([...(past?.stack ?? []),next])}>更早任务组</Button>}
          {past && <Button disabled={loading} variant="outline" onClick={() => void navigate([])}>最近任务组</Button>}
        </div>}
      </div>
    </details>
    {selected && <Sheet open onOpenChange={open => { if (!open) props.closeGroup(); }}>
      <SheetContent side="bottom" className="max-h-[90dvh] gap-0 rounded-t-2xl min-[900px]:mx-auto min-[900px]:max-w-2xl"
        onCloseAutoFocus={e => { if (opener.current?.isConnected) { e.preventDefault(); opener.current.focus(); } }}>
        <SheetHeader className="shrink-0 pr-14">
          <SheetTitle className="truncate">任务详情 · {group?.title ?? selected.slice(0,8)}</SheetTitle>
          <SheetDescription className="truncate">
            {group ? project(group) + ' · ' + group.id.slice(0,8) + ' · ' + (unconfirmed ? '待核对' : state(group,now)) : '正在核对任务组…'}
          </SheetDescription>
        </SheetHeader>
        {props.readState === 'failed' ? <p role="alert">话题读取失败，等待刷新。</p> :
          older && detailError && <p className="text-red px-4 pb-4" role="alert">{detailError}</p>}
        {group && <Detail key={selected} {...props} unconfirmed={unconfirmed} group={group}/>}
      </SheetContent>
    </Sheet>}
  </>;
}

type Draft = NonNullable<ReadingState['nativeControls']>[string];

function Detail({group,page,api,busy,post,view,error,unconfirmed}: Props & {group: NativeGroup;unconfirmed:boolean}) {
  const {id,version,runId,projectId} = group;
  const pending = group.status === 'waiting' && !group.draining ? group.pending : undefined;
  const {topicId,revision} = view;
  const key = JSON.stringify([topicId,id]);
  const [draft,setDraft] = useState<Draft>(() => page.nativeControls?.[key] ?? {text:'',runId,version});
  const [confirm,ask] = useState<{action:keyof typeof confirmations;version:number;runId:string}>();
  const [delivery,setDelivery] = useState<NativeView['delivery']>();
  const checking = draft.checking;
  const latest = view.run?.id === runId ? view.run : undefined;
  const disabled = unconfirmed || busy || !!checking || !!group.draining;
  const running = active(group);
  const hold = group.review && !running;
  const suspended = group.status === 'paused' || group.status === 'blocked';
  const blocked = recoveryBlocked(group) || (group.status === 'answered' &&
    api.nativeReworkNotice && group.summary.startsWith(NATIVE_REWORK_BLOCKED));
  const instruction: Instruction | undefined = hold || blocked ? undefined : group.status === 'running' ? 'append'
    : suspended ? 'replace' : group.status === 'answered' ? 'rework' : undefined;
  const stale = !!draft.text && (draft.runId !== runId || draft.version !== version || draft.action !== instruction);
  function edit(next: Draft) {
    if (next.text || next.checking) (page.nativeControls ??= {})[key] = next;
    else if (page.nativeControls) delete page.nativeControls[key];
    setDraft(next);
  }

  // Check only this command. A failed mutation must never be retried by a
  // timer or by reopening a sheet, even if other groups are progressing.
  useEffect(() => {
    if (!checking || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function lookup(commandId:string,expires:number) {
      try {
        const result = await api.native({type:'view',chat:true,topicId,lookup:commandId});
        if (disposed) return;
        const receipt = result.delivery;
        if (receipt?.commandId === commandId) {
          setDelivery(receipt);
          if (receipt.runId || receipt.checkedAt >= expires) return;
        }
      } catch { /* Keep the command locked until its outcome can be checked. */ }
      if (!disposed) timer = setTimeout(() => void lookup(commandId,expires),3000);
    }
    void lookup(checking.commandId,checking.expires);
    return () => { disposed = true; clearTimeout(timer); };
  },[api,checking,topicId,busy]);

  async function submit(action: Action | 'cancel' | 'answer',answer?: string|boolean) {
    if (disabled || (blocked && (action === 'replace' || action === 'resume' || action === 'rework'))) return;
    const command = {chat:true as const,topicId,projectId,revision,runId,commandId:crypto.randomUUID(),expires:Date.now()+30000};
    const text = action === instruction ? draft.text : undefined;
    const op: NativeOperation = action === 'answer' ? {...command,type:'answer',ticket:pending!.ticket,answer:answer!}
      : action === 'cancel' ? {...command,type:'cancel'}
      : {...command,type:'control',groupId:id,version,action,...(text && {text})};
    setDelivery(undefined);
    const check = {commandId:command.commandId,expires:command.expires};
    edit({...draft,checking:check});
    const next = await post(op);
    if (next && page.nativeControls?.[key]?.checking === check) {
      edit({...draft,text:text ? '' : draft.text,checking:undefined});
    }
  }

  function request(action: keyof typeof confirmations) { ask({action,version,runId}); }
  return <div className="nc-detail min-h-0 space-y-3 overflow-y-auto px-4 pb-6 text-sm [overflow-wrap:anywhere]">
    <div className="text-text-2 space-y-1 text-xs">
      <p>运行 {runId.slice(0,8)} · 版本 {version} · {new Date(group.updatedAt).toLocaleString()}</p>
      <p>主控 {model(group.controller)} · 原生配置 {group.engineAccess === 'full' ? '完全访问' : '受限'} · Trine {accessLabels[group.access]}</p>
      {latest?.route && <p>{latest.route}</p>}
      <p>{group.calls} 次调用 · {group.tokens.toLocaleString()} Token
        {latest && <> {!!latest.unmetered && '（部分未知）'} · {latest.calls === latest.unpriced ? '费用未知' : '$' + latest.costUsd.toFixed(4) + (latest.unpriced ? '（部分）' : '')}</>}</p>
      <p>可委派给 {group.workers.map(e => engineNames[e]).join('、') || '无'}。{!blocked && '继续、替换和返工沿用本组权限，可能产生费用。'}</p>
    </div>
    {group.summary && !pending && <article className="bg-surface-2 rounded-xl p-3">
      <strong>{group.status === 'blocked' ? '中断记录' : '最近摘要'}</strong>
      <p className="whitespace-pre-wrap">{group.summary}</p>
    </article>}
    {group.jobs.map(j => <details key={j.id} className="border-border rounded-xl border px-3 py-2">
      <summary className="cursor-pointer">{roles[j.role]} · {model(j.model)} · {jobState[j.status]} · {j.engineAccess === 'full' ? '完全访问' : '受限'}</summary>
      <p className="text-text-2 text-xs">{j.id.slice(0,8)} · {j.engineAccess === group.engineAccess ? '与本组原生权限一致' : '派发时收紧权限'}</p>
      <p className="whitespace-pre-wrap">{j.summary}</p>
    </details>)}
    {checking && !busy && <div role="alert">
      {error && <p className="text-red">{error}</p>}
      <p>{delivery?.runId ? '已查到回执，请核对运行 ' + delivery.runId.slice(0,8) + '，勿重复操作。'
        : delivery && delivery.checkedAt >= checking.expires ? '已过期，未查到本人受理记录。请核对实际执行结果。'
        : '控制回执未确认，正在查询。请勿重复操作。'}</p>
      {delivery && (delivery.runId || delivery.checkedAt >= checking.expires) &&
        <Button variant="outline" onClick={() => edit({...draft,checking:undefined})}>已核对，保留草稿</Button>}
    </div>}
    {group.draining ? <p role="status">等待在途调用退出。停止无法撤销已提交的操作。</p> :
      hold ? <div className="space-y-2">
        <p className="text-amber">存在结果未知的操作。请核对原始回执和实际状态。核对不会重试操作或恢复已变化的范围。</p>
        <Button variant="outline" disabled={disabled} onClick={() => request('reconcile')}>{actions.reconcile}</Button>
      </div> :
      <>
        {pending && <NativeQuestion key={pending.ticket} pending={pending} busy={disabled}
          answer={value => void submit('answer',value)}/>}
        {(instruction || !!draft.text) && <div className="space-y-2">
          <label className="block">{instruction ? actions[instruction] : '保留的指令草稿'}
            <textarea aria-label="本组指令" value={draft.text} disabled={busy || !!checking || stale || !instruction} rows={3} maxLength={8192}
              onChange={e => edit({text:e.target.value,runId,version,action:instruction})}/>
          </label>
          {stale ? <div role="alert">
            <p>起草后本组状态已变化。请核对目标与操作后继续。</p>
            {instruction && <Button variant="outline" disabled={disabled} onClick={() => edit({...draft,runId,version,action:instruction})}>
              将草稿用于{actions[instruction]}</Button>}
          </div> : instruction && <Button disabled={disabled || !draft.text.trim()} onClick={() =>
            instruction === 'replace' ? request('replace') : void submit(instruction)}>{actions[instruction]}</Button>}
        </div>}
        <div className="flex flex-wrap gap-2">
          {running && <Button variant="outline" disabled={disabled} onClick={() => void submit('pause')}>{actions.pause}</Button>}
          {suspended && !blocked && <Button variant="outline" disabled={disabled} onClick={() => void submit('resume')}>{actions.resume}</Button>}
          {group.status === 'answered' && !group.verified &&
            <Button variant="outline" disabled={disabled} onClick={() => request('verify')}>{actions.verify}</Button>}
          {(running || suspended) && <Button variant="ghost" className="text-red" disabled={disabled} onClick={() => request('cancel')}>{actions.cancel}</Button>}
        </div>
      </>}
    {confirm && !(blocked && confirm.action === 'replace') && <ConfirmDialog open onOpenChange={open => { if (!open) ask(undefined); }}
      title={actions[confirm.action] + ' · ' + id.slice(0,8)} description={confirmations[confirm.action]}
      destructive={confirm.action === 'cancel' || confirm.action === 'replace'} confirmLabel={actions[confirm.action]}
      confirmDisabled={disabled || confirm.runId !== runId || confirm.version !== version}
      onConfirm={() => { ask(undefined); void submit(confirm.action); }}/>}
  </div>;
}
