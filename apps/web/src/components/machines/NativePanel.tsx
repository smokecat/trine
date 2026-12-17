import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowUp, CircleStop, FolderGit2, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { NativeModel, type NativeOperation, type NativeEvent, type NativeView, type LongTaskStatus } from '@trine/core';
import { taskLabels } from '@/lib/long-tasks.ts';
import type { SuperWorkspace } from '@/lib/super-agent.ts';
import { TaskSheet } from '@/components/long-task/TaskSheet.tsx';
import { Button } from '@/components/ui/button.tsx';
import { EngineIcon } from '@/components/shell/EngineIcon.tsx';
import type { ReadingState } from './SuperNavigation.tsx';
import { NativeLibrary } from './NativeLibrary.tsx';
import './native-panel.css';

interface Props {
  session: RefObject<SuperWorkspace | null>;
  machineId: string;
  topicId: string;
  page: ReadingState;
  busy: boolean;
  create(title: string): void;
}
type Engine = NativeModel['engine'];
type Send = Extract<NativeOperation,{type:'send'}>;
const names = {codex:'Codex',claude:'Claude Code',gemini:'Antigravity'};
const quotas = {unknown:'额度未知',available:'可用',unavailable:'不可用',exhausted:'额度已用尽'};
const statuses = {running:'执行中',waiting:'等待答复',answered:'已回复',blocked:'需要核对',cancelled:'已取消'};
const labels = {
  request:'你的请求',progress:'进度',question:'主控提问',approval:'请求授权',answer:'你的答复',
  tool:'工具请求',receipt:'工具回执',reply:'主控回复',blocked:'需要核对',cancelled:'已取消',usage:'用量',
};
const rules: Record<string,string> = {read:'读取',write:'写入',remote:'远程读取',delegate:'委派'};

function structured(text: string) {
  try { return JSON.stringify(JSON.parse(text),null,2); } catch { return text; }
}

function Entry({event}: {event: NativeEvent}) {
  const {kind,text,engine,at} = event;
  const meta = <span>{labels[kind]}{kind === 'request' && ' · ' + event.runId.slice(0,8)} · {names[engine]} · {new Date(at).toLocaleTimeString()}</span>;
  if (kind === 'usage') return <small>{meta} · {event.tokens ?? '未知'} Token · {
    event.costUsd === undefined ? '费用未知' : '$' + event.costUsd.toFixed(4)}</small>;
  if (kind === 'progress') return <small>{meta} · {text}</small>;
  if (kind === 'receipt' || kind === 'tool' || kind === 'approval') {
    let title = '';
    try {
      const data = JSON.parse(text);
      title = [data.tool ?? data.call?.tool, data.ok === false ? '失败' : data.ok ? '已返回' : '',
        data.replayed && '已去重'].filter(Boolean).join(' · ');
    } catch { /* Keep the unmodified evidence visible. */ }
    return <details><summary>{meta} · {title}</summary><pre>{structured(text)}</pre></details>;
  }
  return <article data-kind={kind}><small>{meta}</small><div>{text}</div></article>;
}

export default function NativePanel(props: Props) {
  const [title,setTitle] = useState('');
  if (!props.topicId) return <div className="nc nc-new">
    <FolderGit2 aria-hidden />
    <h2>开启原生主控话题</h2>
    <p>话题在配对设备间共享。创建后选择项目和引擎，发送时才调用模型。</p>
    <label>话题名称<input value={title} maxLength={120} onChange={e => setTitle(e.target.value)} /></label>
    <Button disabled={props.busy || !title.trim()} onClick={() => props.create(title.trim())}>创建话题</Button>
  </div>;
  return <Topic {...props}/>;
}

function Topic({session,topicId,machineId,page}: Props) {
  const [view,setView] = useState<NativeView>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [before,setBefore] = useState<number>();
  const [library,showLibrary] = useState<string>();
  const [task,setTask] = useState<string>();
  const [project,select] = useState<string>();
  const [request,setRequest] = useState(0);
  const sequence = useRef(0);
  const posting = useRef(false);
  const alive = useRef(true);
  const latest = useRef<NativeView | undefined>(undefined);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; sequence.current++; };
  },[]);

  useEffect(() => {
    let disposed = false, reading = false;
    async function read() {
      const api = session.current;
      if (!api || posting.current || disposed || reading) return;
      reading = true;
      const seq = ++sequence.current;
      try {
        const run = latest.current?.run;
        // Follow a project created by this run. Never jump a deliberate
        // project selection because a peer started an unrelated request.
        const follow = project === undefined || (project === '' && (run?.status === 'running' || run?.status === 'waiting'));
        const checking = page.nativeDrafts?.[JSON.stringify([topicId,project || undefined])]?.checking;
        const next = await api.native({type:'view',topicId,before,...(checking && {lookup:checking.commandId}),
          ...(follow ? {latest:true} : {projectId:project || undefined})});
        if (disposed || seq !== sequence.current) return;
        if (project === '' && next.projectId && next.run?.id !== run?.id) {
          // A different run won the race. Read the deliberately unbound
          // scope again instead of switching the target of a draft.
          latest.current = undefined;
          setRequest(n => n+1);
          return;
        }
        latest.current = next;
        setView(next);
        setError('');
        if (project === undefined || (project === '' && next.projectId)) select(next.projectId ?? '');
      } catch (cause) {
        if (!disposed && seq === sequence.current) setError(cause instanceof Error ? cause.message : '读取失败');
      } finally { reading = false; }
    }
    void read();
    const poll = () => { if (document.visibilityState !== 'hidden') void read(); };
    const timer = setInterval(poll,latest.current?.run?.status === 'running' ? 1500 : 4000);
    document.addEventListener('visibilitychange',poll);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange',poll);
    };
  },[session,topicId,project,request,before,view?.run?.status,page]);

  async function submit(operation: NativeOperation) {
    const api = session.current;
    if (!api || posting.current) return false;
    posting.current = true;
    sequence.current++;
    setBusy(true);
    setError('');
    try {
      const next = await api.native(operation);
      if (!alive.current) return false;
      latest.current = next;
      setView(next);
      setBefore(undefined);
      return true;
    } catch (cause) {
      if (alive.current) setError((cause instanceof Error ? cause.message : '回执未确认') + '。请刷新核对，勿重复提交。');
      return false;
    } finally {
      posting.current = false;
      if (alive.current) setBusy(false);
    }
  }

  const reader = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = reader.current;
    if (el && follow.current) el.scrollTop = before ? 0 : el.scrollHeight;
  },[view?.events.at(-1)?.seq,view?.projectId,before]);

  const run = view?.run;
  const active = run?.status === 'running' || run?.status === 'waiting';
  return <section className="nc" aria-label="原生主控">
    <div className="nc-bar">
      <label>项目
        <select value={view?.projectId ?? ''} disabled={!view || active || busy} onChange={e => {
          sequence.current++;
          latest.current = undefined;
          setView(undefined);
          setBefore(undefined);
          follow.current = true;
          select(e.target.value);
        }}>
          <option value="">未绑定 · 可新建</option>
          {view?.projects.map(p => <option value={p.id} key={p.id}>{p.title}</option>)}
        </select>
      </label>
      {view?.projectId && <Button variant="outline" onClick={() => showLibrary(view.projectId)}>项目资料</Button>}
      <Button variant="ghost" aria-label="刷新主控" disabled={busy} onClick={() => setRequest(n => n+1)}><RefreshCw/></Button>
    </div>
    {error && <p role="alert" className="text-red">{error}</p>}
    {!view && !error && <p role="status">同步话题与项目…</p>}
    {view && <>
      <div className="nc-reader" ref={reader} onScroll={e => {
        const {scrollHeight,scrollTop,clientHeight} = e.currentTarget;
        follow.current = scrollHeight - scrollTop - clientHeight < 36;
      }}>
        <div className="nc-flow">
          {view.more && <Button variant="outline" onClick={() => {follow.current = true; setBefore(view.events[0]?.seq);}}>更早记录</Button>}
          {before && <Button variant="outline" onClick={() => {follow.current = true; setBefore(undefined);}}>回到最新</Button>}
          {!view.events.length && <article><h2>直接向原生主控发送请求</h2>
            <p>可让主控登记任务、探索已授权工作区、保存项目记忆。这里使用独立会话，原工作台的消息不会自动发给模型。</p>
          </article>}
          {view.events.map(event => <Entry key={event.seq} event={event}/>)}
          {view.tasks.map(t => <article key={t.id} className="nc-task">
            <strong>长时任务 · {t.status === 'unconfirmed' ? '尚未确认' : taskLabels[t.status as LongTaskStatus]}</strong>
            <p>登记任务 {t.taskId.slice(0,8)} · 版本 {t.taskRevision} · 执行 {t.id.slice(0,8)}</p>
            {!!t.deadline && <small>{t.tokensUsed} / {t.tokenBudget} Token · 截止 {new Date(t.deadline).toLocaleString()}</small>}
            <p>{t.reason}</p>
            <Button variant="outline" onClick={() => setTask(t.id)}>核对进度与恢复操作</Button>
          </article>)}
        </div>
      </div>
      {library && session.current && <NativeLibrary api={session.current} topicId={topicId} projectId={library} close={() => showLibrary(undefined)}/>}
      {task && <TaskSheet machineId={machineId} topicId={topicId} initialPage={{id:task}} close={() => setTask(undefined)}/>}
      {before ? <Button onClick={() => {follow.current = true; setBefore(undefined);}}>回到最新记录后操作</Button> :
        <Composer key={view.projectId ?? ''} page={page} view={view} busy={busy} autonomous={!!session.current?.nativeAuto}
          post={op => { follow.current = true; return submit(op); }}/>}
    </>}
  </section>;
}

function Composer({view,page,busy,post,autonomous}: {
  autonomous: boolean;
  view: NativeView;
  page: ReadingState;
  busy: boolean;
  post(op: NativeOperation): Promise<boolean>;
}) {
  const {run,topicId,projectId,revision,engines} = view;
  const key = JSON.stringify([topicId,projectId]);
  // Preserve the draft's intended destination across navigation. A remote
  // change must never turn a recovery into an unrelated fresh request.
  type Draft = NonNullable<ReadingState['nativeDrafts']>[string];
  const [form,setForm] = useState<Draft>(() => page.nativeDrafts?.[key] ?? {
    text:'',controller:run?.controller ?? engines[0]!,resume:'',baseRun:run?.id,
  });
  const {text:draft,controller:selected,resume:continueId} = form;
  const [reply,setReply] = useState('');
  const [workers,setWorkers] = useState<Engine[]>([]);
  const [access,setAccess] = useState<Send['access']>(() =>
    autonomous && !page.nativeDrafts?.[key] && !run?.grantChanged ? 'auto' : 'read');
  const [ack,acknowledge] = useState('');
  const pending = run?.pending;
  useEffect(() => { setReply(''); },[pending?.ticket]);
  const active = run?.status === 'running' || run?.status === 'waiting';
  const change = () => ({topicId,projectId,revision,commandId:crypto.randomUUID(),expires:Date.now()+30000});
  const {engine,model,effort} = selected;
  const primary = {engine,model,...(effort && {effort})};
  const quota = engines.find(e => e.engine === engine)?.quota ?? 'unavailable';
  const switching = run && (run.grantChanged || run.controller.engine !== engine || run.controller.model !== model ||
    run.controller.effort !== effort || JSON.stringify(workers) !== JSON.stringify(run.workers));
  const token = JSON.stringify([run?.id,revision,engine,model,effort,access,workers,continueId]);
  const staleRecovery = !!continueId && continueId !== run?.id;
  const changed = !!draft && form.baseRun !== run?.id;
  const delivery = form.checking && view.delivery?.commandId === form.checking.commandId ? view.delivery : undefined;
  const enabled = !form.checking && !busy && !active && !staleRecovery && !changed && draft.trim() && NativeModel.safeParse(primary).success &&
    !['exhausted','unavailable'].includes(quota) && (!switching || ack === token);
  function edit(patch: Partial<typeof form>) {
    const next = {...form,...(!draft && !continueId && {baseRun:run?.id}),...patch};
    if (next.text || next.resume || next.checking) (page.nativeDrafts ??= {})[key] = next;
    else if (page.nativeDrafts) delete page.nativeDrafts[key];
    setForm(next);
  }
  const setSelected = (controller: NativeModel) => edit({controller});
  const update = (text: string) => edit({text});
  async function send() {
    if (!enabled) return;
    const command = change();
    // Retain the id before the first async boundary, including navigation
    // during dispatch. Polls can look up the receipt without resubmission.
    const checking = {commandId:command.commandId,expires:command.expires};
    edit({checking});
    const ok = await post({...command,type:'send',controller:primary,access,workers,text:draft,
      ...(switching && {switchFrom:run.id}),...(continueId && {resume:continueId})});
    const latest = page.nativeDrafts?.[key];
    if (ok && latest?.checking === checking) {
      edit({...latest,checking:undefined,resume:'',text:latest.text === draft ? '' : latest.text});
    }
  }
  function answer(value: boolean|string) {
    if (run && pending) void post({...change(),type:'answer',runId:run.id,ticket:pending.ticket,answer:value});
  }
  return <div className="nc-bottom">
    {run && <div role="status" className="nc-state">
      <strong>{statuses[run.status]}</strong>
      <span>{names[run.controller.engine]} · {run.calls}/{view.callLimit} 次 · {run.tokens.toLocaleString()} Token
        {!!run.unmetered && '（部分未知）'} · {run.calls === run.unpriced ? '费用未知' : '$' + run.costUsd.toFixed(4) + (run.unpriced ? '（部分）' : '')}</span>
      {active && <Button variant="outline" disabled={busy} onClick={() => void post({...change(),type:'cancel',runId:run.id})}>
        <CircleStop/>停止主控</Button>}
    </div>}
    {pending && <section className="nc-question" aria-label={labels[pending.kind]}>
      <strong>{labels[pending.kind]} · {new Date(pending.expires).toLocaleTimeString()} 前有效</strong>
      <pre>{pending.kind === 'approval' ? structured(pending.question) : pending.question}</pre>
      {pending.kind === 'question' ? <>
        <textarea aria-label="答复主控" rows={2} maxLength={8192} value={reply} onChange={e => setReply(e.target.value)}/>
        <Button disabled={busy || !reply.trim()} onClick={() => answer(reply)}>提交答复</Button>
      </> : <div className="flex flex-wrap gap-3">
        <Button variant="outline" disabled={busy} onClick={() => answer(false)}>拒绝</Button>
        <Button disabled={busy} onClick={() => answer(true)}>批准本次操作</Button>
      </div>}
    </section>}
    {!active && <>
      <details className="nc-options">
        <summary><SlidersHorizontal size={16}/><EngineIcon engineId={engine}/>{names[engine]} · {model} {effort} · {quotas[quota]}</summary>
        <div className="nc-fields">
          <label>主控引擎<select value={engine} onChange={e => {
            const next = engines.find(m => m.engine === e.target.value)!;
            setSelected({engine:next.engine,model:next.model,effort:next.effort});
          }}>
            {!engines.some(m => m.engine === engine) && <option value={engine}>{names[engine]} · 不可用</option>}
            {engines.map(m => <option key={m.engine} value={m.engine}>{names[m.engine]} · {quotas[m.quota]}</option>)}
          </select></label>
          <label>模型<input maxLength={160} value={model} onChange={e => setSelected({engine,effort,model:e.target.value})}/></label>
          <label>推理强度<input maxLength={64} list="nc-efforts" value={effort ?? ''} placeholder="跟随引擎"
            onChange={e => setSelected({engine,model,effort:e.target.value || undefined})}/></label>
          <datalist id="nc-efforts">{['low','medium','high','xhigh','max'].map(e => <option key={e}>{e}</option>)}</datalist>
        </div>
        {!NativeModel.safeParse(primary).success && <p role="alert">请检查模型标识和推理强度。</p>}
        <p>{engine === 'gemini' ? 'Antigravity 使用 ACP 计划模式，原生提问可在这里回答，费用和 Token 可能未知。'
          : engine === 'claude' ? 'Claude Code 使用受限 SDK，可报告美元成本。实际档位可能受账号设置影响。'
          : 'Codex 使用只读会话。长时任务通过另一条授权单独执行。'}</p>
        {view.parallel && <fieldset><legend>允许主控按需派发独立分析与审查</legend>
          {engines.map(m => <label key={m.engine}>
            <input type="checkbox" checked={workers.includes(m.engine)} onChange={e => setWorkers(e.target.checked ?
              [...workers,m.engine] : workers.filter(v => v !== m.engine))}/>
            {names[m.engine]} · {m.model} · {quotas[m.quota]}
          </label>)}
          <p>选中的引擎可收到主控编写的任务和相关材料，结果将返回主控。每次派工单独消耗额度。</p>
        </fieldset>}
        <p>授权本地目录 {view.roots.join('、') || '无'} · SSH {view.ssh.join('、') || '无'}</p>
        <p>机器要求确认 {view.rules.map(r => rules[r] ?? r).join('、') || '无'}。人工验收始终需要确认。</p>
        <p>每次请求上限 {view.callLimit} 次模型调用，已知用量达到 {view.tokenBudget.toLocaleString()} Token 后停止追加调用。实际费用可能更高。</p>
      </details>
      {switching && <label className="nc-choice">
        <input type="checkbox" checked={ack === token} onChange={e => acknowledge(e.target.checked ? token : '')}/>
        已核对上次动作、委派与披露范围。同意切换至 {names[engine]}，新会话只继承动作名称和状态，仍能按本次授权查询项目资料。
      </label>}
      {!busy && form.checking && <div role="alert">
        <p>{delivery?.runId
          ? '机器已受理，请勿重复提交。请核对运行 ' + delivery.runId.slice(0,8) + ' · ' +
            (view.projects.find(p => p.id === delivery.projectId)?.title ?? '未绑定项目')
          : delivery && delivery.checkedAt >= form.checking.expires
            ? '原请求已过期，机器未查到受理记录。请核对操作后再发送。'
            : '正在核对发送结果，请勿重复提交。重新连接后可刷新。'}</p>
        {delivery && (delivery.runId || delivery.checkedAt >= form.checking.expires) && <Button variant="outline"
          onClick={() => {
            edit({checking:undefined});
            setAccess('read');
            acknowledge('');
          }}>已核对受理记录，保留草稿</Button>}
      </div>}
      {!form.checking && (changed || staleRecovery) && <div role="alert">
        <p>{staleRecovery ? '接续目标已被后续请求取代。请检查回执和已执行的操作，新请求不会沿用原接续记录。'
          : '起草后话题有新请求，请核对最新记录及发送范围。'}</p>
        <Button variant="outline" onClick={() => {
          edit({baseRun:run?.id,resume:''});
          setAccess('read');
          acknowledge('');
        }}>{staleRecovery ? '改为新请求并重置为只读' : '已核对最新记录，重置为只读'}</Button>
      </div>}
      {!form.checking && !changed && !staleRecovery && run && ['cancelled','blocked'].includes(run.status) && <label className="nc-choice">
        <input type="checkbox" checked={continueId === run.id} onChange={e => edit({resume:e.target.checked ? run.id : ''})}/>
        从这次中断接续，复用已提交操作的记录
      </label>}
    </>}
    {!draft && !!page.drafts[topicId] && <Button variant="outline" disabled={busy || page.drafts[topicId]!.length > 32768}
      onClick={() => update(page.drafts[topicId]!)}>复制原工作台草稿</Button>}
    <div className="nc-input">
      <textarea rows={2} value={draft} maxLength={32768} aria-label="原生主控请求" placeholder={active ? '可先写下下一条请求' : '向主控描述目标和约束…'}
        onChange={e => update(e.target.value)} onKeyDown={e => {
          if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send();
          }
        }}/>
      {!active && <div className="nc-actions">
        <select aria-label="本次权限" value={access} onChange={e => setAccess(e.target.value as Send['access'])}>
          <option value="read">只读</option>
          <option value="confirm">写入、SSH 与委派前确认</option>
          <option value="auto">授权范围内自主执行</option>
        </select>
        <Button disabled={!enabled} onClick={() => void send()}><ArrowUp/>{continueId && continueId === run?.id ? '接续' : '发送'}</Button>
      </div>}
    </div>
    {!active && <small>请求和工具回执会发送至 {names[engine]}，可能产生费用。配对设备共享记录。
      {access === 'read' ? '只读可探索已授权工作区，禁止写入和委派。' : <>
        {workers.length ? '可派发至 ' + workers.map(e => names[e]).join('、') + '。' : ''}
        {view.delegation && '长时任务可另行调用普通 Codex 账号，发送登记目标、约束和检查，关闭页面后仍可运行。'}
      </>}
    </small>}
  </div>;
}
