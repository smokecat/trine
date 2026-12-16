import { ResourceNameSchema } from '@trine/core/protocol';
import { projectRequest } from './project-request.ts';
import { useState } from 'react';
import type { ResourceOperation, ResourceResult } from '@trine/core/protocol';
import { taskNumber, type SuperSnapshot, type SuperWorkspace } from '../../lib/super-agent.ts';

type Preview = { name: string; text: string; version?: number; space?: string; origin?: string; original?: string };
const field = 'min-w-0 w-full rounded border border-border bg-surface px-2 py-1';
const action = 'rounded border border-border px-2 py-1 break-all hover:bg-surface disabled:opacity-50';

export default function ResourcePanel({ session, state, draft, attach }: {
  session: Pick<SuperWorkspace,'resource'>; state: SuperSnapshot; draft: string; attach?: (file: File) => void;
}) {
  const [project, setProject] = useState('');
  const [catalog, setCatalog] = useState<ResourceResult>();
  const [root, setRoot] = useState('');
  const [index, setIndex] = useState<ResourceResult>();
  const [path, setPath] = useState('');
  const [note, setNote] = useState('');
  const [preview, show] = useState<Preview>();
  const dirty = !!preview?.space && preview.text !== preview.original;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function request(op: ResourceOperation, creating = false) {
    if (dirty && !['save','stop','catalog'].includes(op.kind)) {
      setMessage('请先保存项目文档或撤销修改。');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const result = await session.resource(op);
      if (op.kind === 'catalog') {
        setCatalog(result);
        const found = result.items?.filter(item => draft.includes(item));
        if (!root && found?.length === 1) setRoot(found[0]!);
      } else if (op.kind === 'stop') {
        setMessage('已请求停止。待调用结束后丢弃该分支结果，仍可能计费。');
      } else if (op.kind === 'note' || op.kind === 'save') {
        show({space:op.space, name:op.name, text:result.text!, original:result.text, version:result.version});
        if (op.kind === 'save') {
          if (creating) {
            setNote(op.space + '/' + op.name);
            setProject(op.space);
            setMessage('已创建项目空间 ' + op.space + '。剩余要求和附件未发送。');
          } else setMessage('已保存版本 ' + result.version);
          setCatalog(old => ({...old,notes:[...new Set([...(old?.notes ?? []),op.space+'/'+op.name])]}));
        }
      } else {
        if (op.kind === 'index') setIndex(result);
        show(result.text === undefined ? undefined : {
          name:op.kind === 'index' ? op.root.split('/').pop()! : op.name, text:result.text, origin:result.identity,
        });
      }
    } catch {
      setMessage(creating ? '创建未确认，请先打开该项目的 README 核对。已有版本不会被覆盖。' : op.kind === 'save' ? '保存未确认，请保留草稿并重新核对版本。' : '无法读取或操作已失效，请核对授权、路径和任务状态。');
    } finally { setBusy(false); }
  }
  const [space, name, ...rest] = note.split('/');
  const selected = project.trim();
  const spaces = [...new Set(catalog?.notes?.map(n => n.split('/')[0]!))];
  const suggested = [
    ...state.tasks.filter(t => t.conversationIds.includes(state.selected!)).map(t => t.goal),
    ...state.messages.filter(m => !m.reply && !m.context).map(m => m.text),
  ].map(text => projectRequest(text)?.space).find(name => name && !spaces.includes(name));
  const documents = catalog?.notes?.filter(n => n.startsWith(selected + '/')) ?? [];
  return <details className="min-w-0 text-sm" onToggle={e => {
    if (e.currentTarget.open && !busy) void request({kind:'catalog'});
  }}>
    <summary className="cursor-pointer text-text-2">项目管理 · 本机接续与项目空间</summary>
    <fieldset disabled={busy} className="mt-2 grid min-w-0 gap-2">
        <select className={field} value={spaces.includes(selected) ? selected : ''} aria-label="项目空间"
          onChange={e => setProject(e.target.value)}>
          <option value="">新建或选择项目空间</option>
          {spaces.map(item => <option key={item}>{item}</option>)}
        </select>
        <input className={field} aria-label="项目空间名称" placeholder="项目名，例如 demo" value={project}
          onChange={e => setProject(e.target.value)} />
        {suggested && !project &&
          <button className={action} disabled={dirty} onClick={() => void request({
            kind:'save', space:suggested, name:'README', version:0, text:'# ' + suggested,
          }, true)}>创建话题中提到的项目空间 · {suggested}</button>}
      <p className="text-text-2">项目文档在本机明文保存，授权设备共享。不会注册代码仓库、访问远程机器或自动关联执行环境。</p>
      {dirty && <p>请先保存或撤销文档修改。</p>}
      {documents.length ? <div className="flex flex-wrap gap-2">
        {documents.map(item => <button key={item} className={action} disabled={dirty} onClick={() => {
          setNote(item);
          void request({kind:'note', space:selected, name:item.split('/')[1]!});
        }}>打开 {item.split('/')[1]}</button>)}
        <button className={action} disabled={dirty} onClick={() => setNote(selected + '/')}>新建文档</button>
      </div> : <>
        {selected && !ResourceNameSchema.safeParse(selected).success && <p>项目名限 1–80 个字母、汉字、数字、下划线、短横线或非首位的点。</p>}
        <button className={action} disabled={dirty || !ResourceNameSchema.safeParse(selected).success}
          onClick={() => void request({kind:'save',space:selected,name:'README',version:0,text:'# ' + selected}, true)}>
          创建项目空间 · README
        </button>
      </>}
      {message && <p role="status">{message}</p>}
      {state.tasks.flatMap(task => task.workflow?.steps.map(step => {
        const branch = step.role;
        if (task.status !== 'running' || step.status !== 'running' ||
            (branch !== 'branchA' && branch !== 'branchB')) return null;
        return <button className={action} key={task.id + branch} onClick={() => void request({
          kind:'stop',task:task.id,attempt:task.workflow!.attempt,branch,
        })}>停止 {taskNumber(state,task.id)} 的 {branch === 'branchA' ? 'A' : 'B'} 分支，保留另一支</button>;
      }) ?? [])}
      {!!catalog?.items?.length && <>
        <select className={field} disabled={dirty} aria-label="授权路径" value={root} onChange={e => {
          setRoot(e.target.value); setIndex(undefined); show(undefined); setPath('');
        }}>
          <option value="">选择 Agent 上的授权路径</option>
          {catalog.items.map(item => <option key={item}>{item}</option>)}
        </select>
        {root && <>
          <button className={action} onClick={() => void request({kind:'index',root})}>查看说明与技能索引</button>
          {index?.items?.map(item => <button key={item} className={action}
            onClick={() => void request({kind:'document',root,name:item})}>{item}</button>)}
          <input className={field} aria-label="任务名或相对路径" placeholder="任务名或相对路径，例如 docs/plan.md"
            value={path} onChange={e => setPath(e.target.value)} />
          <button className={action} disabled={!path} onClick={() => void request({
            kind:path.endsWith('.md') ? 'document' : 'handoff',root,name:path,
          })}>只读预览</button>
        </>}
      </>}
      <div className="flex gap-1">
        <input className={field} aria-label="项目和文档" placeholder="项目名/文档名" list="space-notes"
          value={note} onChange={e => setNote(e.target.value)} />
        <datalist id="space-notes">{catalog?.notes?.map(n => <option key={n}>{n}</option>)}</datalist>
        <button className={action + ' shrink-0'} disabled={!space || !name || !!rest.length}
          onClick={() => space && name && void request({kind:'note',space,name})}>打开或新建</button>
      </div>
      {preview && <>
        <p className="text-text-2">预览不会调用模型。发送附件会向本轮所有参与引擎共享内容，后续回答可能引用。</p>
        <p className="break-all">{preview.space ? preview.space + '/' + preview.name + ' · 版本 ' + preview.version :
          root + ' · ' + preview.name}</p>
        {preview.space ? <>
          <textarea className={field} rows={5} aria-label="项目文档正文" value={preview.text} maxLength={16384}
            onChange={e => show({...preview,text:e.target.value})}/>
          <button className={action} disabled={!dirty || !preview.text.trim()} onClick={() => void request({
            kind:'save',space:preview.space!, name:preview.name, text:preview.text,version:preview.version!,
          })}>保存到本机项目空间（授权设备共享）</button>
          {dirty && <button className={action} onClick={() => show({...preview,text:preview.original!})}>撤销修改</button>}
        </> : <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{preview.text}</pre>}
        {attach && <button className={action} disabled={!preview.text.trim()} onClick={() => {
          const source = preview.space ? preview.space + '-v' + preview.version + (dirty ? '-draft' : '') : preview.origin;
          const label = source + '-' + preview.name.replaceAll('/','-');
          attach(new File([preview.text],label.slice(0,150) + '.txt',{type:'text/plain'}));
        }}>加入本轮附件，发送时交给本轮引擎</button>}
      </>}
      {preview?.space && !dirty && state.messages.some(m => m.reply && !m.reply.invalid) &&
        <select aria-label="从回答载入草稿" className={field} value="" onChange={e => {
          const item = state.messages.find(m => String(m.cursor) === e.target.value);
          if (item) show({...preview,text:item.text});
        }}>
          <option value="">从当前话题的回答载入草稿</option>
          {state.messages.filter(m => m.reply && !m.reply.invalid).map(m =>
            <option key={m.cursor} value={m.cursor}>{taskNumber(state,m.reply!.taskId)} {m.text.slice(0,32)}</option>)}
        </select>}
    </fieldset>
  </details>;
}
