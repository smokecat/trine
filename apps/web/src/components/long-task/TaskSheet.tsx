import { useEffect, useState } from 'react';
import { History, Plus } from 'lucide-react';
import type { LongTask, SessionMeta } from '@trine/core';
import { useClient, useTrine } from '@/app/runtime.ts';
import { Button } from '@/components/ui/button.tsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.tsx';
import { CwdPicker } from '@/components/sheets/CwdPicker.tsx';
import { newTaskSpec } from './task-spec.ts';
import { TaskForm } from './TaskForm.tsx';
import { TaskHistory } from './TaskHistory.tsx';
import { TaskDetails } from './TaskDetails.tsx';
import { useLatestTask, useTaskOnline } from './use-long-tasks.ts';

type Page = 'new' | 'history' | { id: string } | { edit: LongTask };

interface Props {
  machineId: string;
  session?: SessionMeta;
  topicId?: string;
  objective?: string;
  initialPage?: Page;
  onReview?(task: LongTask): void;
  close(): void;
}

export function TaskSheet({ machineId, session, topicId, objective, initialPage, onReview, close }: Props) {
  const client = useClient();
  const machine = useTrine(s => s.machines[machineId]);
  const defaults = useTrine(s => s.prefs.engineDefaults.codex);
  const online = useTaskOnline(machineId);
  const engine = machine?.info?.engines?.find(e => e.id === 'codex');
  const startUnavailable = machine?.info?.longTaskStart === false || !engine?.available || !!session?.archived;
  const latest = useLatestTask(machineId, session?.sessionId ?? '');
  const [page, setPage] = useState<Page>(() => initialPage ?? (latest ? { id: latest.id } : startUnavailable ? 'history' : 'new'));
  const [dir, setDir] = useState<string>();
  const cwd = session?.cwd ?? dir ?? machine?.cwd?.defaultCwd ?? '';
  const creating = page === 'new';
  const edit = typeof page === 'object' && 'edit' in page ? page.edit : undefined;
  const detail = typeof page === 'object' && 'id' in page ? page.id : undefined;
  const held = session && latest && !latest.clearedAt ? latest : undefined;
  const canStart = !startUnavailable && !edit && !creating && !held;
  const open = (id: string) => setPage({ id });
  const context = session ? '当前会话' : onReview ? 'Super Agent · 独立 Codex 会话' : 'Codex';
  const title = edit ? '修改长时任务' : creating ? '新建长时任务' : detail ? '长时任务' : '长时任务历史';

  // 另一台设备刚开始目标，或本次启动广播早于回执时，直接核对已经占用会话的任务。
  useEffect(() => {
    if (creating && held) setPage({ id: held.id });
  }, [creating, held?.id]);

  useEffect(() => {
    if (!client || !online || session || !creating) return;
    void client.request(machineId, { type: 'cwd.list.request' }).catch(() => {});
  }, [client, online, machineId, session, creating]);

  return (
    <Sheet open onOpenChange={value => { if (!value) close(); }}>
      <SheetContent side="bottom" data-testid="task-sheet"
        className="max-h-[88dvh] gap-0 rounded-t-2xl min-[900px]:mx-auto min-[900px]:max-w-2xl">
        <SheetHeader className="border-border shrink-0 border-b py-3 pr-14">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription className="truncate text-xs">{machine?.name} · {context}</SheetDescription>
        </SheetHeader>
        <div data-task-scroll="" className="min-h-0 min-w-0 space-y-4 overflow-y-auto px-4 pt-3 pb-6 [overflow-wrap:anywhere]"
          key={detail ?? (edit ? 'edit-' + edit.id : String(page))}>
          {!online && <p role="status" className="text-amber text-xs">已断线，重新连接后同步最新状态。当前操作不会排队。</p>}
          {online && startUnavailable && page === 'history' && (
            <p className="text-amber text-xs">{session?.archived ? '请先取消归档再新建长时任务。'
              : '当前 Codex 暂不能启动长时任务，仍可查看历史和处理现有任务。'}</p>
          )}
          {(page !== 'history' || canStart) && (
            <div className="flex flex-wrap gap-2">
              {page !== 'history' && <Button variant="ghost" size="sm" onClick={() => setPage('history')}><History />任务历史</Button>}
              {canStart && <Button variant="outline" size="sm" onClick={() => setPage('new')}><Plus />新建长时任务</Button>}
            </div>
          )}
          {page === 'history' && (
            <TaskHistory machineId={machineId} sessionId={session?.sessionId} topicId={topicId} open={open} />
          )}
          {detail && (
            <TaskDetails machineId={machineId} id={detail} inSession={session?.sessionId} engine={engine}
              edit={task => setPage({ edit: task })} onReview={onReview} close={close} />
          )}
          {((creating && !held) || edit) && (
            !engine ? <p className="text-amber">这台机器没有可用的 Codex。</p> : <>
              <section className="space-y-1.5">
                <h3 className="font-medium">工作目录</h3>
                {edit || session ? (
                  <p className="text-text-2 font-mono text-xs">{edit?.cwd ?? cwd}</p>
                ) : (
                  <CwdPicker value={cwd} onChange={setDir} home={machine?.info?.files?.home}
                    favorites={machine?.cwd?.favorites ?? []} defaultCwd={machine?.cwd?.defaultCwd ?? ''}
                    disabled={!online} loading={!machine?.cwd && online}
                    onAdd={path => client?.send(machineId, { type: 'cwd.add', path })}
                    onRemove={path => client?.send(machineId, { type: 'cwd.remove', path })}
                    onSetDefault={path => client?.send(machineId, { type: 'cwd.setDefault', path })} />
                )}
              </section>
              {!!onReview && creating && (
                <p className="text-text-2 text-xs leading-relaxed">
                  在独立的普通 Codex 会话执行。仅使用本页确认的目标、约束、目录和权限，不附带话题历史或附件。结果可带回话题复核。
                </p>
              )}
              <TaskForm machineId={machineId} cwd={edit?.cwd ?? cwd} engine={engine}
                sessionId={session?.sessionId} topicId={topicId}
                initial={edit?.spec ?? newTaskSpec(engine, session ? {
                  model: session.model, effort: session.effort, mode: session.engineMode,
                } : defaults ?? {}, objective)}
                edit={edit} onSuccess={task => open(task.id)} onCancel={() => edit ? open(edit.id) : close()} />
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function TaskHistoryButton({ machineId }: { machineId: string }) {
  const [show, setShow] = useState(false);
  return (
    <>
      <Button variant="outline" className="w-fit" onClick={() => setShow(true)}><History />长时任务与验收记录</Button>
      {show && <TaskSheet machineId={machineId} initialPage="history" close={() => setShow(false)} />}
    </>
  );
}
