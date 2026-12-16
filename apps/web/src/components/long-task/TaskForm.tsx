import { useEffect, useRef, useState } from 'react';
import { Flag } from 'lucide-react';
import { taskThreadMode, type EngineSummary, type LongTask, type LongTaskSpec, type NativeGoalSnapshot } from '@trine/core';
import { useClient, useTrine } from '@/app/runtime.ts';
import { ConfirmDialog } from '@/components/machines/ConfirmDialog.tsx';
import { PushSetting } from '@/components/PushSetting.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { TaskExecution, TaskLimits } from './TaskOptions.tsx';
import { useTaskKeyboard } from './use-task-keyboard.ts';
import { TaskChecks } from './TaskChecks.tsx';
import { TaskAuthorization } from './TaskAuthorization.tsx';
import { useLatestTask, useTaskOnline } from './use-long-tasks.ts';
import { NativeGoalReading, NativeGoalSummary, useNativeGoal } from './NativeGoal.tsx';
import { broadProjectRoot, commandHint, directoryHint, specError } from './task-spec.ts';

interface Props {
  machineId: string;
  engine: EngineSummary;
  initial: LongTaskSpec;
  cwd: string;
  sessionId?: string;
  topicId?: string;
  edit?: LongTask;
  onSuccess(task: LongTask): void;
  onCancel(): void;
}

interface Preview {
  source: string;
  path: string;
  missing: string[];
  generation: number;
  native?: NativeGoalSnapshot | null;
}

export function TaskForm({ machineId, engine, initial, cwd, sessionId, topicId, edit, onSuccess, onCancel }: Props) {
  const form = useTaskKeyboard();
  const client = useClient();
  const machine = useTrine(s => s.machines[machineId]);
  const online = useTaskOnline(machineId);
  const unavailable = !edit && machine?.info?.longTaskStart === false;
  const latest = useLatestTask(machineId, edit?.sessionId ?? '');
  const outdated = !!edit && !!latest && (latest.id !== edit.id || latest.revision !== edit.revision || !!latest.pendingStop);
  const [spec, setSpec] = useState(initial);
  const home = machine?.info?.files?.home;
  const blockedPath = !edit && broadProjectRoot(cwd, home);
  const touched = useRef({ objective: !!initial.objective, tokenBudget: false });
  const lastStamp = useRef<string | null | undefined>(undefined);
  const [changed, setChanged] = useState(false);
  const inspectSession = !edit && !unavailable ? sessionId : undefined;
  const inspection = useNativeGoal(machineId, inspectSession, goal => {
    const stamp = goal?.stamp ?? null;
    if (lastStamp.current !== undefined && lastStamp.current !== stamp) setChanged(true);
    lastStamp.current = stamp;
    // 回前台核对原目标时保留用户已编辑的内容。不静默截断外部创建的长目标。
    setSpec(current => ({
      ...current,
      objective: touched.current.objective ? current.objective : goal?.objective ?? initial.objective,
      tokenBudget: touched.current.tokenBudget ? current.tokenBudget : goal?.tokenBudget ?? initial.tokenBudget,
    }));
  });
  const { native } = inspection;
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const [id] = useState(() => edit?.id ?? crypto.randomUUID());
  const lock = useRef(false);
  const mounted = useRef(false);
  // 建会话与启动是两条独立请求。即使后者没有回执也保留原会话和 ID。
  const created = useRef<{ path: string; session: string } | null>(null);
  const submitted = useRef(false);
  const currentDir = useRef(cwd);
  currentDir.current = cwd;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function update(changes: Partial<LongTaskSpec>) {
    if (changes.objective !== undefined) touched.current.objective = true;
    if (changes.tokenBudget !== undefined) touched.current.tokenBudget = true;
    setSpec(previous => ({ ...previous, ...changes }));
    setError('');
  }

  const invalid = specError(spec, engine);
  const staleGoal = !inspection.ready || (!!preview && preview.native?.stamp !== native?.stamp);
  async function run(confirm: boolean) {
    if (!client || !online || unavailable || outdated || blockedPath || staleGoal || lock.current || pending || !cwd.trim()) return;
    if (invalid) return setError(invalid);
    lock.current = true;
    setError('');
    setBusy(true);
    try {
      const generation = client.liveGeneration;
      function checkContext() {
        if (!mounted.current || currentDir.current !== cwd || generation !== client?.liveGeneration) {
          throw new Error('连接或工作目录已变化，请重新核对。');
        }
      }
      if (!confirm) {
        const check = !sessionId && !edit && machine?.info?.cwd?.create
          ? await client.prepareCwd(machineId, cwd.trim(), false) : undefined;
        checkContext();
        const path = check?.path ?? (sessionId || edit ? cwd : cwd.trim());
        if (!edit && broadProjectRoot(path, home)) throw new Error(directoryHint);
        setPreview({ source: cwd, path, missing: check?.missing ?? [], generation, native });
        return;
      }
      if (!preview || preview.source !== cwd || preview.generation !== generation) throw new Error('连接已变化，请重新确认。');
      if (edit) {
        const response = await client.longTask(machineId, { action: 'edit', id, revision: edit.revision, spec });
        if (mounted.current) onSuccess(response.task!);
        return;
      }
      if (submitted.current) {
        // 上次回执丢失时只读核对。仍有歧义也只能使用同一个 ID，不能新起一次。
        const existing = await client.longTask(machineId, { action: 'get', id }).catch(() => undefined);
        checkContext();
        if (existing?.task) {
          onSuccess(existing.task);
          return;
        }
      }
      let target = sessionId ?? created.current?.session;
      if (created.current && created.current.path !== preview.path) {
        throw new Error('原会话已建立，请进入该会话核对任务后再更换目录。');
      }
      if (!target) {
        if (preview.missing.length) {
          const result = await client.prepareCwd(machineId, preview.path, true);
          checkContext();
          if (result.path !== preview.path) throw new Error('目录发生变化，请重新核对。');
        }
        const meta = await client.createSession(machineId, {
          engine: 'codex', model: spec.model, cwd: preview.path, engineMode: taskThreadMode(spec.engineMode),
          permissionMode: 'default', ...(spec.effort && { effort: spec.effort }),
        });
        target = meta.sessionId;
        client.closeSession(machineId, target);
        checkContext();
        if (meta.engine !== 'codex' || meta.cwd !== preview.path) throw new Error('会话目录或引擎有变化，请进入会话核对。');
        created.current = { path: preview.path, session: target };
      }
      submitted.current = true;
      const response = await client.longTask(machineId, {
        action: 'start', id, sessionId: target, spec, expectedCwd: preview.path, ...(topicId && { topicId }),
        ...(preview.native && { adopt: preview.native.stamp }),
      });
      if (mounted.current) onSuccess(response.task!);
    } catch (cause) {
      if (mounted.current && inspectSession && confirm && submitted.current) inspection.refresh();
      setError(cause instanceof Error ? cause.message : '操作失败，请检查连接和任务记录。');
    } finally {
      lock.current = false;
      setBusy(false);
      if (confirm) setPreview(undefined);
    }
  }

  const startLabel = edit ? '保存修改' : native ? '关联原生目标并暂停' : '启动长时任务';
  const confirmLabel = edit ? '保存修改' : preview?.native ? '关联原生目标并暂停' : '启动长时任务';
  return (
    <section ref={form} className="min-w-0 space-y-4 text-sm [overflow-wrap:anywhere]" data-testid="task-form">
      <div className="bg-brand-soft text-brand-ink flex items-start gap-2 rounded-xl p-3 text-xs leading-relaxed">
        <Flag className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        {edit ? '修改后保持暂停，恢复时按新设置执行。截止时间从首次启动计算，已用额度仍会计入预算。'
          : native ? '核对现有目标和约束，可编辑恢复时使用的内容。关联本身不会启动新轮次。'
          : 'Codex 将围绕目标持续工作，Agent 负责独立验收和失败重试。可在会话中追加指令、暂停或终止。'}
      </div>
      {!edit && (
        <p className={blockedPath ? 'text-amber text-xs' : 'text-text-3 text-xs'} role={blockedPath ? 'alert' : undefined}>
          {directoryHint}
        </p>
      )}
      {inspectSession && <NativeGoalReading inspection={inspection} changed={changed} online={online} />}
      <fieldset disabled={busy} className="min-w-0 space-y-5">
        <label className="block font-medium">
          最终目标
          <Textarea value={spec.objective} className="mt-1.5 max-h-64 min-h-24 font-normal" aria-required="true"
            placeholder="描述交付物、完成标准，以及希望 Codex 如何验证和修复。"
            data-testid="task-objective" onChange={event => update({ objective: event.target.value })} />
        </label>
        {spec.objective.length > 3000 && (
          <p className="text-amber text-xs" role="alert">目标超过可用长度。已保留完整原文，请手动精简到 3000 字符以内，并为约束留出空间。</p>
        )}
        <label className="block font-medium">
          约束条件（可选）
          <Textarea value={spec.constraints} className="mt-1.5 max-h-40 min-h-16 font-normal"
            placeholder="例如，只修改指定模块，遇到需对外发布的步骤先暂停。"
            data-testid="task-constraints" onChange={event => update({ constraints: event.target.value })} />
          <span className="text-text-3 mt-1 flex flex-wrap justify-between gap-x-2 text-xs leading-relaxed font-normal">
            <span>给模型的指令，实际可用权限由下方设置决定。</span>
            <span className={spec.constraints.length > 2000 || spec.constraints.length + spec.objective.length > 3000 ? 'text-red' : ''}>
              约束 {spec.constraints.length} / 2000 · 合计 {spec.objective.length + spec.constraints.length} / 3000
            </span>
          </span>
        </label>
        <TaskExecution spec={spec} engine={engine} update={update} pending={pending} setPending={setPending} />
        <TaskChecks checks={spec.checks} update={checks => update({ checks })} />
        {spec.checks.some(check => check.type === 'command') && (
          <p className="text-text-2 text-xs leading-relaxed">
            {commandHint}遇到命令或管道失败会中止。
          </p>
        )}
        <TaskLimits spec={spec} update={update} />
        <PushSetting task scope={sessionId ? [machineId, sessionId] : undefined} />
        {native && native.tokensUsed >= spec.tokenBudget && (
          <p className="text-amber text-xs">已有目标用量已达到所选 Token 预算。恢复前需要调整预算。</p>
        )}
      </fieldset>
      <div className="space-y-2">
        {!online && <p className="text-amber text-xs" role="status">离线中，恢复连接后可提交。操作不会排队。</p>}
        {unavailable && <p className="text-amber text-xs" role="alert">当前 Codex 暂不能启动长时任务。请检查版本和连接。</p>}
        {outdated && <p className="text-amber text-xs" role="alert">任务已在其他位置更新。请取消编辑，核对新状态再修改。</p>}
        {blockedPath && <p className="text-amber text-xs">当前目录范围过大，请先改为具体项目目录。</p>}
        {!cwd.trim() && <p className="text-amber text-xs">请先选择工作目录。</p>}
        {!!error && (
          <p className="text-red text-[13px]" role="alert">
            {error}
            {submitted.current && <> 请先核对任务，重试会沿用同一个编号。<br />{id}</>}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button data-testid="task-submit" disabled={busy || unavailable || outdated || blockedPath || staleGoal || !online || !cwd.trim() || !!pending}
            onClick={() => void run(false)}>{busy ? '处理中…' : startLabel}</Button>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
        </div>
      </div>
      <ConfirmDialog scrollDescription open={!!preview} onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}
        title={edit ? '确认修改长时任务？' : preview?.native ? '关联原生目标并暂停？' : '授权并启动长时任务？'}
        testId="task-confirm" confirmLabel={confirmLabel} busy={busy}
        destructive={spec.engineMode === 'full'}
        confirmDisabled={!online || unavailable || outdated || blockedPath || staleGoal || !!invalid ||
          preview?.source !== cwd || preview?.generation !== client?.liveGeneration}
        onConfirm={() => void run(true)}
        description={
          <>
            <p>{machine?.name} · Codex</p>
            {staleGoal && <p className="text-amber">原生目标正在更新或已变化，请返回重新核对。</p>}
            {blockedPath && <p className="text-amber">{directoryHint}</p>}
            {unavailable && <p className="text-amber">当前 Codex 暂不能启动长时任务。</p>}
            {outdated && <p className="text-amber">任务已变化，请返回核对。</p>}
            {(!online || preview?.source !== cwd || preview?.generation !== client?.liveGeneration) && <p className="text-amber">连接或目录已变化，请返回重新核对。</p>}
            {preview?.native && <NativeGoalSummary goal={preview.native} />}
            {!!preview?.missing.length && (
              <p className="text-amber break-all">将新建以下目录<br />{preview.missing.join('、')}</p>
            )}
            <TaskAuthorization spec={spec} cwd={preview?.path ?? cwd} engine={engine} />
            <p>{edit || preview?.native ? '恢复后' : '确认后'}可持续使用模型额度。锁屏通知需在本设备的设置中开启。</p>
          </>
        } />
    </section>
  );
}
