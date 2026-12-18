import { useEffect, useState } from 'react';
import type { NativeLibraryQuery, NativeView } from '@trine/core';
import type { SuperWorkspace } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.tsx';

const taskLabels = {registered:'已登记',blocked:'受阻',done:'标记完成',cancelled:'已取消'};
const kinds = {source:'资料',decision:'决策',note:'笔记',evidence:'证据',todo:'待办'};

export function NativeLibrary({api,topicId,projectId,close}: {
  api: SuperWorkspace;
  topicId: string;
  projectId: string;
  close(): void;
}) {
  const [query,setQuery] = useState<NativeLibraryQuery>({tasksAt:0,notesAt:0});
  const [text,setText] = useState('');
  const [data,setData] = useState<NativeView['library']>();
  const [error,setError] = useState('');
  useEffect(() => {
    let current = true;
    setError('');
    setData(undefined);
    void api.native({type:'view',topicId,projectId,library:query,...(api.nativeChat && {chat:true})}).then(view => {
      if (!current) return;
      if (view.library) setData(view.library);
      else setError('未收到项目资料，请重试。');
    }).catch(() => { if (current) setError('资料暂不可用，请检查授权与连接。'); });
    return () => { current = false; };
  },[query,api,topicId,projectId]);

  function tasks(tasksAt: number) {
    setQuery({...query,tasksAt,taskId:undefined,notesAt:0});
  }
  return <Sheet open onOpenChange={open => { if (!open) close(); }}>
    <SheetContent side="bottom" className="max-h-[88dvh] gap-0 rounded-t-2xl min-[900px]:mx-auto min-[900px]:max-w-2xl">
      <SheetHeader className="shrink-0 pr-14">
        <SheetTitle className="truncate">项目资料 · {data?.title ?? '读取中'}</SheetTitle>
        <SheetDescription>仅查询机器上的记录。项目任务状态与长时任务验收分开记录。</SheetDescription>
      </SheetHeader>
      <div className="nc-library min-h-0 space-y-3 overflow-y-auto px-4 pb-6 text-sm [overflow-wrap:anywhere]">
        {error && <div role="alert">{error} <Button variant="outline" onClick={() => setQuery({...query})}>重试</Button></div>}
        {data && <>
          <p>{data.repository ?? '未关联仓库'} · 版本 {data.revision}</p>
          <p>项目 ID · <code className="select-all">{projectId}</code></p>
          {!!data.aliases?.length && <p>项目别名 · {data.aliases.join('、')}</p>}
          {!!data.sources?.length && <>
            <h3 className="font-semibold">数据源与身份</h3>
            {data.sources.map((source,i) => <article key={i} className="bg-surface-2 rounded-xl p-3">
              <strong>{source.name}</strong> · {source.identity}
              <p className="whitespace-pre-wrap">{source.description}</p>
            </article>)}
          </>}
          {data.workspace && (data.workspace.kind === 'local' && data.workspace.alias === 'host.local'
            ? <p>本机路径 · /{data.workspace.path}</p>
            : <p>{data.workspace.kind === 'ssh' ? 'SSH' : '本地'} · {data.workspace.alias} / {data.workspace.path}</p>)}
          <h3 className="font-semibold">项目任务</h3>
          {data.tasks.map(t => <button key={t.id} aria-pressed={t.id === query.taskId}
            className="border-border aria-pressed:bg-surface-2 block min-h-11 w-full rounded-lg border px-3 py-2 text-left"
            onClick={() => setQuery({...query,taskId:t.id === query.taskId ? undefined : t.id,notesAt:0})}>
            {t.title} · {taskLabels[t.status]} · {t.topicId === topicId ? '本话题' : '其他话题'} · 版本 {t.revision}
            <small className="text-text-2 block">{t.id}</small>
          </button>)}
          {!data.tasks.length && <p>还没有登记任务。</p>}
          <div className="flex flex-wrap gap-2">
            {query.tasksAt > 0 && <Button variant="outline" onClick={() => tasks(query.tasksAt-25)}>上一页任务</Button>}
            {data.nextTask !== undefined && <Button variant="outline" onClick={() => tasks(data.nextTask!)}>下一页任务</Button>}
          </div>
          {data.detail && <section className="bg-surface-2 space-y-2 rounded-xl p-3">
            <p className="whitespace-pre-wrap">{data.detail.objective}</p>
            {data.detail.progress && <p>进度 · {data.detail.progress}</p>}
            {data.detail.source && <p>来源 · {data.detail.source}</p>}
            <Button variant="outline" onClick={() => tasks(query.tasksAt)}>查看整个项目</Button>
          </section>}
          <h3 className="font-semibold">{query.taskId ? '该任务的记忆' : '项目记忆'}</h3>
          <form className="flex gap-2" onSubmit={e => {
            e.preventDefault();
            setQuery({...query,notesAt:0,query:text.trim() || undefined});
          }}>
            <input className="border-input min-h-11 min-w-0 flex-1 rounded-lg border px-3 text-base"
              aria-label="检索记忆" placeholder="标题、内容或来源" value={text} maxLength={200} onChange={e => setText(e.target.value)}/>
            <Button type="submit">搜索</Button>
          </form>
          {!data.notes.length && <p>没有匹配记录。</p>}
          {data.notes.map(n => <article key={n.id} className="bg-surface-2 space-y-2 rounded-xl p-3">
            <strong>{kinds[n.kind]} · {n.title} {n.status === 'done' && '· 已完成'}</strong>
            {(n.taskChanged || n.projectChanged) && <p className="text-amber">来源任务或项目已修改，请核对记录。</p>}
            <p className="whitespace-pre-wrap">{n.text}</p>
            <small>来源 · {n.source} · 版本 {n.revision}{n.taskId && ' · 任务 ' + n.taskId}</small>
          </article>)}
          <div className="flex flex-wrap gap-2">
            {query.notesAt > 0 && <Button variant="outline" onClick={() => setQuery({...query,notesAt:query.notesAt-2})}>上一页记忆</Button>}
            {data.nextNote !== undefined && <Button variant="outline" onClick={() => setQuery({...query,notesAt:data.nextNote!})}>下一页记忆</Button>}
          </div>
        </>}
      </div>
    </SheetContent>
  </Sheet>;
}
