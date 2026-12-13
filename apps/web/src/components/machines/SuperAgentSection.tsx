import { useEffect, useRef, useState } from 'react';
import type { SuperCommand } from '@trine/core';
import type { TrineClient } from '@/lib/client.ts';
import { SuperWorkspace, type SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface Props {
  machineId: string;
  client: TrineClient;
  online: boolean;
  enabled: boolean;
}

const statusLabel = { queued: '排队中', running: '执行中', verifying: '待验收', waiting: '等待处理' };
const reasonLabel = {
  disabled: '已停用', interrupted: '执行中断', environment_changed: '环境已变化', execution_failed: '执行失败',
  executor_unavailable: '本机没有通过验证的执行器',
};

export function SuperAgentSection(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">Super Agent</h2>
        <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : props.enabled ? '查看话题' : '设置'}
        </Button>
      </div>
      {expanded && <Workspace key={props.machineId} {...props} />}
    </section>
  );
}

type Action = SuperCommand['action'];
type Run = (selected?: string, action?: Action) => void;

function Workspace({ client, machineId, online, enabled }: Props) {
  const [state, setState] = useState<SuperSnapshot>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [title, setTitle] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [project, setProject] = useState('');
  const selected = useRef<string | undefined>(undefined);
  const run = useRef<Run>(() => {});

  useEffect(() => {
    setState(undefined);
    setProject('');
    if (!enabled) {
      setTitle('');
      setDrafts({});
    }
    setConfirm(false);
    setError('');
    if (!online) return;
    const workspace = new SuperWorkspace(client, machineId);
    let disposed = false;
    let pending = false;
    async function refresh(id = selected.current, action?: Action) {
      if (disposed || pending) return;
      pending = true;
      setBusy(true);
      try {
        if (action) {
          const result = await workspace.command(action);
          if (disposed) return;
          if (action.type === 'conversation.create') {
            id = result;
            setProject('');
            setTitle('');
          } else if (action.type === 'message.append' || action.type === 'task.create') {
            setDrafts(old => ({ ...old, [action.conversationId]: '' }));
          }
        }
        const next = await workspace.refresh(id);
        if (disposed) return;
        selected.current = next.selected;
        setState(next);
        setError('');
      } catch (err) {
        if (!disposed) {
          setState(undefined);
          setError(err instanceof Error ? err.message : '同步失败，请刷新');
        }
      } finally {
        pending = false;
        if (!disposed) setBusy(false);
      }
    }
    run.current = refresh;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !document.activeElement?.matches('input, textarea, select')) {
        void refresh();
      }
    }, 15000);
    return () => {
      disposed = true;
      workspace.close();
      clearInterval(timer);
      run.current = () => {};
    };
  }, [client, machineId, online, enabled]);

  if (!online) return <p className="text-text-2 text-sm">离线，重新连接后自动同步。</p>;
  const id = state?.selected;
  const draft = id ? drafts[id] ?? '' : '';
  const target = state?.projects.find(p => p.projectId + '/' + p.revision === project);
  return (
    <>
      <p className="text-text-2 text-sm">
        此开关对本机所有配对设备生效。话题、消息和任务保存在机器上，配对设备均可查看。创建任务会尝试运行本机测试执行器。记录消息不会触发执行。
      </p>
      <div className="flex items-center gap-2">
        {state && <Button variant="outline" disabled={busy} onClick={() => setConfirm(true)}>
          {state.enabled ? '停用 Super Agent' : '启用 Super Agent'}
        </Button>}
        <Button variant="ghost" disabled={busy} onClick={() => run.current()}>{busy ? '同步中…' : '刷新'}</Button>
      </div>
      {error && <p role="alert" className="text-red text-sm">{error}</p>}
      {state && <ConfirmDialog open={confirm} onOpenChange={setConfirm} destructive={state.enabled}
        title={state.enabled ? '停用 Super Agent？' : '启用 Super Agent？'}
        description={state.enabled ? '停止派发并请求中止执行，保留已有话题和任务。' : '本机所有已配对设备都能读取和修改话题与任务。'}
        busy={busy} confirmLabel={state.enabled ? '停用' : '启用'} onConfirm={() => {
          setConfirm(false);
          run.current(id, { type: 'configure', expectedRevision: state.revision, enabled: !state.enabled });
        }} />}
      {state?.enabled && <>
        <form className="flex gap-2" onSubmit={e => {
          e.preventDefault();
          if (title.trim()) run.current(id, { type: 'conversation.create', title: title.trim() });
        }}>
          <Input aria-label="话题名称" placeholder="话题名称" maxLength={120} value={title}
            disabled={busy} onChange={e => setTitle(e.target.value)} />
          <Button disabled={busy || !title.trim()}>新建话题</Button>
        </form>
        {id && <>
          <select aria-label="当前话题" className="bg-surface border-border w-full rounded-lg border p-2" value={id}
            disabled={busy} onChange={e => { setProject(''); run.current(e.target.value); }}>
            {state.topics.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
          <div className="bg-surface-2 max-h-72 overflow-auto rounded-xl p-3 text-sm">
            {state.messages.length === 0 && <p className="text-text-2">还没有消息</p>}
            {state.messages.map(m => <p className="mb-2 whitespace-pre-wrap break-words" key={m.cursor}>{m.text}</p>)}
          </div>
          {state.tasks.map(task => (
            <article key={task.id} className="border-border flex flex-col gap-2 rounded-xl border p-3 text-sm">
              <h3 className="font-medium break-words">{task.goal}</h3>
              <p>{statusLabel[task.status]}{task.reason && ' · ' + reasonLabel[task.reason]}</p>
              <p className="text-text-2">{task.evidence.candidate ? '已有候选结果' : '暂无候选结果'} · 缺少独立验收证据</p>
              <p className="text-text-2">关联 {task.conversationIds.length} 个话题 · {state.projects.find(p => p.projectId === task.projectId)?.label ?? '项目不可用'} · 环境版本 {task.environmentRevision}</p>
              <select aria-label="关联到其他话题" className="bg-surface border-border rounded-lg border p-2" value=""
                disabled={busy} onChange={e => run.current(id, { type: 'task.link', taskId: task.id, conversationId: e.target.value })}>
                <option value="" disabled>关联到其他话题…</option>
                {state.topics.filter(t => !task.conversationIds.includes(t.id)).map(t =>
                  <option key={t.id} value={t.id}>{t.title}</option>)}
              </select>
            </article>
          ))}
          <textarea className="bg-surface border-border rounded-lg border p-3 text-sm" aria-label="话题消息" rows={3}
            maxLength={8192} value={draft} placeholder="记录消息或描述任务" disabled={busy}
            onChange={e => setDrafts({ ...drafts, [id]: e.target.value })} />
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || !draft.trim()} onClick={() =>
              run.current(id, { type: 'message.append', conversationId: id, text: draft.trim() })}>记录消息</Button>
            {state.projects.length > 0 && <>
              <select aria-label="任务项目" className="bg-surface border-border max-w-full rounded-lg border px-2" value={target ? project : ''}
                disabled={busy} onChange={e => setProject(e.target.value)}>
                <option value="">选择项目</option>
                {state.projects.map(p => <option key={p.projectId} value={p.projectId + '/' + p.revision}>{p.label} · v{p.revision}</option>)}
              </select>
              <Button variant="outline" disabled={busy || !target || !draft.trim()} onClick={() => target &&
                run.current(id, { type: 'task.create', conversationId: id, projectId: target.projectId,
                  environmentRevision: target.revision, expectedRevision: state.revision, goal: draft.trim() })}>创建任务</Button>
            </>}
          </div>
        </>}
      </>}
    </>
  );
}
