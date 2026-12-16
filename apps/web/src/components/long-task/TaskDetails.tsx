import { Archive, Copy, ExternalLink, Pause, Pencil, Play, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router';
import { isLongTaskTerminal, type EngineSummary, type LongTask, type LongTaskSummary } from '@trine/core';
import { useClient } from '@/app/runtime.ts';
import { ConfirmDialog } from '@/components/machines/ConfirmDialog.tsx';
import { PushSetting } from '@/components/PushSetting.tsx';
import { Button } from '@/components/ui/button.tsx';
import { copyText } from '@/lib/clipboard.ts';
import { newerTask } from '@/lib/long-tasks.ts';
import { TaskStatus } from './TaskStatus.tsx';
import { TaskAuthorization } from './TaskAuthorization.tsx';
import { TaskEvidence } from './TaskEvidence.tsx';
import { useTaskForeground, useTaskOnline } from './use-long-tasks.ts';

const confirmations = {
  resume: ['恢复任务', '按下方授权继续执行。请核对上次中断前的改动，避免重复操作。'],
  stop: ['终止任务', '中断执行并清除目标，保留任务历史。无法继续此任务，已有改动不会撤销。'],
  cancel: ['取消任务', '取消后将停止执行并清除目标。历史仍保留，已发生的操作和用量无法撤销。'],
  clear: ['清除目标', '清除会话里的 Codex 目标，保留验收和任务记录。未结束的任务会同时终止。'],
  accept: ['人工验收通过', '请确认你已检查结果并接受交付。此决定将作为人工验收记录，任务随之结束。'],
  archive: ['归档任务', '仍可在历史记录中查看任务与验收证据。归档不会清除会话目标。'],
};
type Action = keyof typeof confirmations | 'pause';

interface Props {
  machineId: string;
  id: string;
  engine?: EngineSummary;
  inSession?: string;
  edit(task: LongTask): void;
  onReview?(task: LongTask): void;
  close(): void;
}

export function TaskDetails({ machineId, id, inSession, engine, edit, onReview, close }: Props) {
  const client = useClient();
  const online = useTaskOnline(machineId);
  const inRouter = useInRouterContext();
  const [task, setTask] = useState<LongTask>();
  const [live, setLive] = useState<LongTaskSummary>();
  const [confirm, setConfirm] = useState<{ action: keyof typeof confirmations; task: LongTask; generation: number }>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const lock = useRef(false);
  useTaskForeground(online, () => setRefresh(v => v + 1));

  // 计量和进展走轻量广播，控制版本变化或重连时再补齐完整验收历史。
  useEffect(() => client?.on('event', (machine, event) => {
    if (machine !== machineId || event.type !== 'longTask.updated' || event.task.id !== id) return;
    setLive(old => newerTask(old, event.task) ? event.task : old);
  }), [client, id, machineId]);

  function receive(incoming: LongTask) {
    setTask(old => newerTask(old, incoming) ? incoming : old);
  }

  useEffect(() => {
    if (!client || !online) return;
    let cancelled = false;
    setLoading(true);
    void client.longTask(machineId, { action: 'get', id }).then(
      result => { if (!cancelled) receive(result.task!); },
      err => { if (!cancelled) setError(err instanceof Error ? err.message : '获取详情失败。'); },
    ).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [client, online, machineId, id, refresh, live?.revision, live?.pendingStop]);

  const latest = live && newerTask(task, live) ? live : task;
  const stale = task?.revision !== latest?.revision;
  const disabled = saving || loading || !online || stale || !!latest?.pendingStop;
  const terminal = latest && isLongTaskTerminal(latest.status);
  const running = latest && ['starting', 'running', 'waiting', 'verifying', 'retrying'].includes(latest.status);
  const canResume = !running && !terminal && !latest?.pendingStop;
  const showCopy = async () => {
    try { await copyText(id); setCopied(true); }
    catch { setError('复制失败，请手动选择任务编号复制。'); }
  };
  function refreshDetails() {
    setError('');
    setRefresh(v => v + 1);
  }
  async function send(action: Action, current: LongTask) {
    if (lock.current || disabled || !client || current.revision !== latest?.revision) return;
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      const response = await client.longTask(machineId, { action, id, revision: current.revision });
      receive(response.task!);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作未确认，请核对任务记录。');
      setRefresh(v => v + 1);
    } finally {
      setConfirm(undefined);
      lock.current = false;
      setSaving(false);
    }
  }
  function ask(action: keyof typeof confirmations) {
    if (task && client && !disabled) setConfirm({ action, task, generation: client.liveGeneration });
  }
  const expired = !!confirm && (!!latest?.pendingStop || confirm.task.revision !== latest?.revision || confirm.generation !== client?.liveGeneration || !online);

  return (
    <div className="min-w-0 space-y-4 text-sm [overflow-wrap:anywhere]" data-testid="task-details">
      <div className="flex items-center gap-2">
        <span className="text-text-3 min-w-0 flex-1 select-all font-mono text-[11px]">{id}</span>
        <Button variant="ghost" size="icon-sm" aria-label="复制任务编号" onClick={() => void showCopy()}><Copy /></Button>
        {copied && <span role="status" className="text-text-3 text-xs">已复制</span>}
        <Button variant="ghost" size="icon-sm" aria-label="刷新长时任务" disabled={!online || loading || saving} onClick={refreshDetails}>
          <RefreshCw className={loading ? 'motion-safe:animate-spin' : ''} />
        </Button>
      </div>
      {error && <p role="alert" className="text-red">{error}</p>}
      {loading && !task && <p role="status" className="text-text-2">正在同步任务和验收记录…</p>}
      {latest && <TaskStatus task={latest} />}
      {task && latest && (
        <>
          {stale && <p className="text-amber text-xs">任务状态已变化，更新详情后可继续操作。</p>}
          <div className="flex flex-wrap items-center gap-2">
            {running && !latest.pendingStop && (
              <Button disabled={disabled} onClick={() => void send('pause', task)} data-testid="task-pause">
                <Pause />暂停任务
              </Button>
            )}
            {latest.status === 'review' && !latest.pendingStop && !task.spec.checks.length && (
              <Button disabled={disabled} onClick={() => ask('accept')}>人工验收通过</Button>
            )}
            {canResume && <>
              <Button variant={latest.status === 'review' ? 'outline' : 'default'}
                disabled={disabled} onClick={() => ask('resume')} data-testid="task-resume">
                <Play />{latest.status === 'review' ? '继续执行' : '恢复任务'}
              </Button>
              <Button variant="outline" disabled={disabled || !engine} onClick={() => edit(task)}>
                <Pencil />修改任务
              </Button>
            </>}
            {inSession === task.sessionId && latest.status === 'waiting' && (
              <Button variant="outline" onClick={close}>返回会话处理</Button>
            )}
            {inRouter && inSession !== task.sessionId && (
              <Button variant="outline" asChild>
                <Link to={`/s/${encodeURIComponent(machineId)}/${encodeURIComponent(task.sessionId)}`} onClick={close}>
                  <ExternalLink />进入会话
                </Link>
              </Button>
            )}
            {terminal && !latest.archivedAt && (
              <Button variant="outline" disabled={disabled} onClick={() => ask('archive')}>
                <Archive />归档任务
              </Button>
            )}
          </div>
          {running && <p className="text-text-3 text-xs">需要修改目标或预算时，请先暂停。可在执行中通过会话输入框追加指令。</p>}
          {!terminal && <PushSetting task scope={[machineId, task.sessionId]} />}
          {terminal && !latest.clearedAt && !latest.pendingStop && (
            <p className="text-text-2 text-xs">如需在本会话启动新任务，请先清除原目标。</p>
          )}
          {onReview && (
            <section className="space-y-1.5">
              <Button variant="outline" disabled={disabled} onClick={() => onReview(task)}>生成复核草稿</Button>
              <p className="text-text-3 text-xs">将目标、报告与验收结论填入 Super Agent 输入框。由你确认后发送。</p>
            </section>
          )}
          <TaskEvidence task={task} />
          <details>
            <summary className="cursor-pointer py-2 font-medium pointer-coarse:min-h-11">目标、授权与预算</summary>
            <TaskAuthorization spec={task.spec} cwd={task.cwd} engine={engine} />
          </details>
          {!latest.clearedAt && (
            <div className="border-border flex flex-wrap gap-2 border-t pt-3">
              {!terminal && <>
                <Button variant="destructive" disabled={disabled} onClick={() => ask('stop')}>终止任务</Button>
                <Button variant="ghost" disabled={disabled} onClick={() => ask('cancel')}>取消任务</Button>
              </>}
              <Button variant="ghost" className="text-red" disabled={disabled} onClick={() => ask('clear')}>清除目标</Button>
            </div>
          )}
        </>
      )}
      {confirm && (
        <ConfirmDialog scrollDescription open onOpenChange={open => { if (!open && !saving) setConfirm(undefined); }}
          title={confirmations[confirm.action][0] + '？'}
          confirmLabel={confirmations[confirm.action][0]}
          busy={saving} confirmDisabled={expired || stale || loading}
          destructive={['stop', 'cancel', 'clear'].includes(confirm.action) ||
            (confirm.action === 'resume' && confirm.task.spec.engineMode === 'full')}
          onConfirm={() => {
            if (confirm.generation !== client?.liveGeneration) {
              setConfirm(undefined);
              setError('连接已变化，请重新核对。');
              setRefresh(value => value + 1);
            } else if (!expired) void send(confirm.action, confirm.task);
          }}
          testId="task-control-confirm" description={
            <>
              <p>{confirmations[confirm.action][1]}</p>
              {confirm.action === 'resume' && <TaskAuthorization spec={confirm.task.spec} cwd={confirm.task.cwd} engine={engine} />}
              {expired && <p role="alert" className="text-amber">连接或任务已变化，请重新核对后操作。</p>}
            </>
          } />
      )}
    </div>
  );
}
