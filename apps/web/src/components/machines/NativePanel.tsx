import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { FolderGit2, RefreshCw } from 'lucide-react';
import type { NativeOperation, NativeView, LongTaskStatus } from '@trine/core';
import { taskLabels } from '@/lib/long-tasks.ts';
import type { SuperWorkspace } from '@/lib/super-agent.ts';
import { TaskSheet } from '@/components/long-task/TaskSheet.tsx';
import { Button } from '@/components/ui/button.tsx';
import { NativeTimeline } from './NativeTimeline.tsx';
import { NativeGroups } from './NativeGroups.tsx';
import { NativeComposer, draftKey, type InputSettings } from './NativeComposer.tsx';
import type { ReadingState } from './SuperNavigation.tsx';
import { NativeLibrary } from './NativeLibrary.tsx';
import './native-panel.css';

interface Props extends InputSettings {
  session: RefObject<SuperWorkspace | null>;
  machineId: string;
  topicId: string;
  page: ReadingState;
  busy: boolean;
  create(title: string): void;
}
export default function NativePanel(props: Props) {
  const [title,setTitle] = useState('');
  if (!props.topicId) return <div className="nc nc-new">
    <FolderGit2 aria-hidden />
    <h2>开启原生主控话题</h2>
    <p>话题在配对设备间共享。发送第一条消息时才调用模型。</p>
    <form className="grid gap-4" onSubmit={e => { e.preventDefault(); if (!props.busy) props.create(title.trim() || '新对话'); }}>
      <label>话题名称<input placeholder="新对话" value={title} maxLength={120} onChange={e => setTitle(e.target.value)} /></label>
      <Button type="submit" disabled={props.busy}>创建话题</Button>
    </form>
  </div>;
  return <Topic {...props}/>;
}

function Topic({session,topicId,machineId,page,sendKey,snippets}: Props) {
  const [view,setView] = useState<NativeView>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [before,setBefore] = useState<number>();
  const [library,showLibrary] = useState<string>();
  const [task,setTask] = useState<string>();
  const [project,select] = useState<string>();
  // The destination only affects the next send. It must never follow
  // another device's project or hide a draft on automatic project changes.
  const [target,setTarget] = useState(() => page.nativeDrafts?.[draftKey(topicId,true)]?.target ?? 'auto');
  const chat = session.current?.nativeChat;
  const [request,setRequest] = useState(0);
  const sequence = useRef(0);
  const posting = useRef(false);
  const alive = useRef(true);
  const latest = useRef<NativeView | undefined>(undefined);
  const running = view?.run?.status === 'running' || view?.groups?.some(g => g.draining || g.status === 'running');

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
        const checking = page.nativeDrafts?.[draftKey(topicId,!!chat,project || undefined)]?.checking;
        const next = await api.native({type:'view',topicId,before,...(checking && {lookup:checking.commandId}),
          ...(chat ? {chat:true} : follow ? {latest:true} : {projectId:project || undefined})});
        if (disposed || seq !== sequence.current) return;
        if (!chat && project === '' && next.projectId && next.run?.id !== run?.id) {
          // A different run won the race. Read the deliberately unbound
          // scope again instead of switching the target of a draft.
          latest.current = undefined;
          setRequest(n => n+1);
          return;
        }
        latest.current = next;
        setView(next);
        setError('');
        if (!chat && (project === undefined || (project === '' && next.projectId))) select(next.projectId ?? '');
      } catch (cause) {
        if (!disposed && seq === sequence.current) setError(cause instanceof Error ? cause.message : '读取失败');
      } finally { reading = false; }
    }
    void read();
    const poll = () => { if (document.visibilityState !== 'hidden') void read(); };
    const timer = setInterval(poll,running ? 1500 : 4000);
    document.addEventListener('visibilitychange',poll);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange',poll);
    };
  },[session,topicId,chat,project,request,before,running,page]);

  async function submit(operation: NativeOperation) {
    const api = session.current;
    if (!api || posting.current) return undefined;
    posting.current = true;
    sequence.current++;
    setBusy(true);
    setError('');
    try {
      const next = await api.native(operation);
      if (!alive.current) return undefined;
      latest.current = next;
      setView(next);
      setBefore(undefined);
      return next;
    } catch (cause) {
      if (alive.current) setError((cause instanceof Error ? cause.message : '回执未确认') + '。请刷新核对，勿重复提交。');
      return undefined;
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
  const destination = chat ? target : view?.projectId ?? '';
  const libraryProject = destination === 'auto' ? view?.projectId : destination;
  const active = run?.status === 'running' || run?.status === 'waiting';
  return <section className="nc" aria-label="原生主控">
    <div className="nc-bar">
      <label>项目
        <select aria-label="项目" value={destination} disabled={!view || (!chat && active) || busy} onChange={e => {
          if (chat) {
            const draft = page.nativeDrafts?.[draftKey(topicId,true)];
            if (draft) page.nativeDrafts![draftKey(topicId,true)] = {...draft,target:e.target.value};
            setTarget(e.target.value);
            return;
          }
          sequence.current++;
          latest.current = undefined;
          setView(undefined);
          setBefore(undefined);
          follow.current = true;
          select(e.target.value);
        }}>
          {chat && <option value="auto">自动识别</option>}
          <option value="">未绑定 · 可新建</option>
          {destination && destination !== 'auto' && !view?.projects.some(p => p.id === destination) &&
            <option value={destination}>项目不可用</option>}
          {view?.projects.map(p => <option value={p.id} key={p.id}>{p.title}</option>)}
        </select>
      </label>
      {libraryProject && <Button variant="outline" onClick={() => showLibrary(libraryProject)}>
        {destination === 'auto' ? '上次项目资料' : '项目资料'}
      </Button>}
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
            <p>{chat ? '消息中写出项目名或别名即可切换，也可在上方指定项目。让主控登记项目、数据源与身份时，无需关联仓库。'
              : '可让主控登记任务、探索已授权工作区、保存项目记忆。这里使用独立会话，原工作台的消息不会自动发给模型。'}</p>
          </article>}
          <NativeTimeline view={view}/>
          {view.tasks.map(t => <article key={t.id} className="nc-task">
            <strong>长时任务 · {t.status === 'unconfirmed' ? '尚未确认' : taskLabels[t.status as LongTaskStatus]}</strong>
            {t.projectId && <p>{view.projects.find(p => p.id === t.projectId)?.title ?? t.projectId}</p>}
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
        <NativeComposer key={draftKey(topicId,!!chat,view.projectId)} page={page} view={view} target={target}
          groups={view.groups && session.current && <NativeGroups page={page} view={view} api={session.current} busy={busy}
            error={error} post={submit}/>}
          busy={busy} autonomous={!!session.current?.nativeAuto} sendKey={sendKey} snippets={snippets}
          post={op => { follow.current = true; return submit(op); }}/>}
    </>}
  </section>;
}
