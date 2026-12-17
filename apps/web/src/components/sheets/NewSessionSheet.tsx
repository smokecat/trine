/**
 * 新建会话 sheet（原型 `openNewSessSheet`：机器 → 工作目录 → 模型 → 权限模式）。
 *
 * 产品口径「全部有默认值——两击可建」：打开即可点「开始会话」，四个分区
 * 都预填。默认值来源依次是：
 *   机器   — 在线的第一台（在线优先排序），没有在线机器就第一台
 *   目录   — 该机器的 `defaultCwd`（agent 端存），没有就上一次用过的
 *   模型   — 设置页的「新会话默认值」（prefs.defaultModel，初值 opus[1m]）
 *   权限   — 同上（prefs.defaultPermissionMode，初值 bypass）
 *
 * 默认值是用户在设置页明确选的（bypass 在那里已两击确认过），所以这里直接
 * 预选、不再要求确认；在本 sheet 里**改选** bypass 仍走两击确认。
 *
 * cwd 列表是 agent 端数据，打开 sheet 时对在线机器发一次 `cwd.list.request`
 * （不轮询；离线机器不发——评审 C4「离线机器的机器级请求静默无回执」）。
 *
 * 「从任务开始」（扩展 U7，机器有提供 newSession 的扩展时才出现）：选一项预填首条消息，
 * 建好后自动关联。顺序是 建会话 → 关联（等回执，失败只提示）→ 发首条消息 → 跳转，
 * 先关联再发，扩展在这一轮结束时看得到关联。
 */
import { Timer } from 'lucide-react';
import { TaskForm } from '@/components/long-task/TaskForm.tsx';
import { newTaskSpec } from '@/components/long-task/task-spec.ts';
import { LongTaskUnavailable, ModeHint, PersistentHint } from '@/components/sheets/CodexOptions.tsx';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { CLAUDE_ENGINE_ID, type PermissionMode } from '@trine/core';
import { creatableEngines, effortOptions, preferredEffort, ENGINE_DEFAULT_MODEL } from '@/lib/engine-model.ts';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.tsx';
import { Chip, StatusDot } from '@/components/shell/StatusDot.tsx';
import { useClient, useTrine } from '@/app/runtime.ts';
import { cn } from '@/lib/utils.ts';
import { ExtNewSessionPicker, useNewSessionExtensions, type NewSessionStart } from '@/components/ext/ExtNewSessionPicker.tsx';
import { CwdPicker } from './CwdPicker.tsx';
import { ConfirmDialog } from '@/components/machines/ConfirmDialog.tsx';
import { CwdPrepareError, type CwdPrepareResult } from '@/lib/client.ts';
import { copyText } from '@/lib/clipboard.ts';
import { buildCopyCwd } from '@/components/list/session-actions.ts';
import {
  clickEngineMode,
  clickMode,
  engineModeWarning,
  initialEngineMode,
  initialModeState,
  OFFLINE_HINT,
  PERMISSION_MODE_OPTIONS,
  pendingWarning,
  type EngineModePickerState,
  type ModePickerState,
} from './permission-mode.ts';
import { EngineIcon } from '@/components/shell/EngineIcon.tsx';
import type { NewSessionIntent } from './new-session-route.tsx';

/** 分区标题（原型 `.form-row .lbl`） */
/** 复制工作目录：与会话列表同一套 toast 文案 */
const copyCwd = buildCopyCwd(copyText, toast);

/**
 * intent → 本次打开的机器 / 目录。机器不在本设备上：不选机器（`missing`），由界面说明原因，
 * 绝不悄悄换成别的机器；离线机器照选，sheet 自己的离线提示会说明为什么建不了。
 */
export function resolveNewSessionIntent(
  intent: NewSessionIntent,
  machines: Record<string, unknown>,
): { machineId: string; cwd: string; missing: boolean } {
  if (machines[intent.machineId] === undefined) return { machineId: '', cwd: '', missing: true };
  return { machineId: intent.machineId, cwd: intent.cwd, missing: false };
}

function Label({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="text-text-3 mb-1.5 text-[11px] tracking-[0.05em] uppercase">{children}</div>
  );
}

/** intent 指定的机器不在本设备上时的提示（不静默换成别的机器） */
export const INTENT_MISSING_HINT = '指定的机器不在本设备上（可能已移除），请另选一台。';

export function NewSessionSheet({
  open,
  onOpenChange,
  intent = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 一次性预选（plan §3）：每次打开时消费，覆盖上次的机器 / 目录选择 */
  intent?: NewSessionIntent | null;
}): React.JSX.Element {
  const client = useClient();
  const navigate = useNavigate();
  const machines = useTrine((s) => s.machines);
  const sessions = useTrine((s) => s.sessions);
  const knownModels = useTrine((s) => s.prefs.knownModels);
  const defaultModel = useTrine((s) => s.prefs.defaultModel);
  const defaultMode = useTrine((s) => s.prefs.defaultPermissionMode);

  const machineList = useMemo(
    () =>
      Object.values(machines).sort(
        (a, b) => Number(b.online === true) - Number(a.online === true) || (a.name < b.name ? -1 : 1),
      ),
    [machines],
  );

  const [machineId, setMachineId] = useState('');
  const [cwd, setCwd] = useState('');
  const [model, setModel] = useState('');
  /** undefined = 模型默认 */
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [modeSource, setModeSource] = useState('本浏览器的新会话设置');
  const [modeState, setModeState] = useState<ModePickerState>(() => initialModeState(defaultMode));
  const [customModel, setCustomModel] = useState('');
  const [creating, setCreating] = useState(false);
  const [longTask, setLongTask] = useState(false);
  const [cwdRequested, setCwdRequested] = useState<string | null>(null);
  const [start, setStart] = useState<NewSessionStart | null>(null);
  const [prompt, setPrompt] = useState('');
  /** 当前目录的预检结果（cwd-create）；key 对不上当前机器 + 目录 = 过期 */
  const [cwdCheck, setCwdCheck] = useState<{ key: string; result?: CwdPrepareResult; error?: string } | null>(null);
  /** 待确认新建的目录；非 null 时显示确认框 */
  const [confirmCwd, setConfirmCwd] = useState<CwdPrepareResult | null>(null);
  const [engineId, setEngineId] = useState<string | null>(null);
  const [engineMode, setEngineMode] = useState<EngineModePickerState>({ value: undefined, pending: null });
  const defaultEngine = useTrine((s) => s.prefs.defaultEngine);
  const engineDefaults = useTrine((s) => s.prefs.engineDefaults);

  const machine = machines[machineId];
  const engines = creatableEngines(machine?.info);
  // 选的引擎这台机器上没有（换了机器）：退回默认引擎，再退回第一个能用的
  const engine =
    engines.find((e) => e.id === engineId) ??
    engines.find((e) => e.id === defaultEngine) ??
    engines.find((e) => e.id === CLAUDE_ENGINE_ID) ??
    engines[0];
  const engineModes = engine?.modes;
  const taskAvailable = engine?.id === 'codex' && machine?.info?.longTasks === true;
  const taskCanStart = taskAvailable && machine?.info?.longTaskStart !== false;
  const engineDefault = engine === undefined ? undefined : engineDefaults[engine.id];
  const offline = machine !== undefined && machine.online !== true;
  // agent 认识 cwd.prepare.request（能力位，不看版本号）；旧 agent 不预检，新建会话照旧
  const canPrepareCwd = machine?.info?.cwd?.create === true && !offline;
  const cwdKey = `${machineId}\0${cwd.trim()}`;
  const check = cwdCheck?.key === cwdKey ? cwdCheck : null;
  const startExts = useNewSessionExtensions(machineId);
  // 选中后扩展被停用 / 移除（别的设备改了设置）：这一节会消失，选择与预填的文字一并作废，
  // 不能把用户已经看不到的内容发出去
  const startAvailable = start !== null && !offline && startExts.some((e) => e.id === start.ext);
  useEffect(() => {
    if (start !== null && !startAvailable) {
      setStart(null);
      setPrompt('');
    }
  }, [start, startAvailable]);

  // 起点属于某个目录下的数据：换机器 / 换目录就清掉（连同预填的文字）
  const changeStart = (next: NewSessionStart | null): void => {
    setStart(next);
    setPrompt(next?.prompt ?? '');
  };
  const changeCwd = (next: string): void => {
    setCwd(next);
    if (next !== cwd) changeStart(null);
  };

  /** intent 指定、但本设备没有的机器 id；非 null 时不自动选默认机器 */
  const [intentMissing, setIntentMissing] = useState<string | null>(null);

  // 打开时选默认机器（在线优先）
  useEffect(() => {
    if (!open || intentMissing !== null) return;
    if (machineId !== '' && machines[machineId] !== undefined) return;
    const first = machineList[0];
    if (first) setMachineId(first.machineId);
    // intentMissing 清掉（上次无效 intent → 这次普通打开）时要重跑，才会补选默认机器
  }, [open, intentMissing, machineId, machineList, machines]);

  // 换机器 / 打开时：对在线机器拉一次常用目录
  useEffect(() => {
    if (!open || !client || machineId === '' || cwdRequested === machineId) return;
    if (machines[machineId]?.online !== true) return;
    setCwdRequested(machineId);
    client
      .request(machineId, { type: 'cwd.list.request' })
      .catch((err: unknown) => console.info(`[cwd] ${err instanceof Error ? err.message : String(err)}`));
  }, [open, client, machineId, machines, cwdRequested]);

  // 目录一变就预检一次（只读，不新建）：不存在的提前标出来，开始会话时再确认新建
  useEffect(() => {
    const path = cwd.trim();
    if (!open || !client || !canPrepareCwd || path === '') return;
    const key = `${machineId}\0${path}`;
    let cancelled = false;
    client.prepareCwd(machineId, path, false).then(
      (result) => {
        if (!cancelled) setCwdCheck({ key, result });
      },
      (err: unknown) => {
        // 超时、断线不算目录的问题：不标，开始会话时会再查一次
        if (!cancelled && err instanceof CwdPrepareError) setCwdCheck({ key, error: err.message });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, client, canPrepareCwd, machineId, cwd]);

  // 默认目录：机器的 defaultCwd，其次该机器最近一个会话的 cwd
  useEffect(() => {
    if (!open || machineId === '') return;
    const fav = machines[machineId]?.cwd;
    const recent = Object.values(sessions[machineId] ?? {}).sort(
      (a, b) => b.lastActivityAt - a.lastActivityAt,
    )[0];
    const next = fav?.defaultCwd ?? recent?.cwd ?? '';
    setCwd((cur) => (cur === '' ? next : cur));
  }, [open, machineId, machines, sessions]);

  // 消费预选 intent：放在上面两个默认值 effect 之后，同一次提交里后写的覆盖先写的。
  // 只在打开 / intent 变化时跑——machines 刷新不能冲掉用户随后的改选
  const intentMachine = intent?.machineId;
  const intentCwd = intent?.cwd;
  useEffect(() => {
    if (!open) return;
    if (intentMachine === undefined || intentCwd === undefined) {
      setIntentMissing(null);
      return;
    }
    const resolved = resolveNewSessionIntent({ machineId: intentMachine, cwd: intentCwd }, machines);
    setMachineId(resolved.machineId);
    setCwd(resolved.cwd);
    setIntentMissing(resolved.missing ? intentMachine : null);
    setStart(null);
    setPrompt('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, intentMachine, intentCwd]);

  // 每次打开按设置页的默认值预选（上次没建成的选择不留到下次）
  useEffect(() => {
    if (!open) return;
    setEngineId(null);
    setLongTask(false);
    setModel(defaultModel);
    setModeState(initialModeState(defaultMode));
    if (!engineModes) setModeSource('本浏览器的新会话设置');
    setStart(null);
    setPrompt('');
  }, [open, defaultModel, defaultMode]);

  // 引擎一变，模型和权限模式都要换成这个引擎的默认：另一个引擎的模型名在这里没有意义
  const engineKey = engine?.id;
  useEffect(() => {
    if (!open || engineKey === undefined) return;
    if (engineModes === undefined) {
      setModel(defaultModel);
      setModeState(initialModeState(defaultMode));
      setEngineMode({ value: undefined, pending: null });
      setModeSource('本浏览器的新会话设置');
    } else {
      setModel(engineDefault?.model ?? ENGINE_DEFAULT_MODEL);
      const value = initialEngineMode(engineModes, engineDefault?.mode);
      setEngineMode({ value, pending: null });
      setModeSource(!engineDefault?.mode ? '机器引擎目录预选' :
        value === engineDefault.mode ? '本浏览器的引擎偏好' : '已保存档位不可用，按当前目录回退');
    }
    setCustomModel('');
    // 目录内容变化（限额刷新带来的新 machine.info）不算换引擎，不能冲掉用户的选择
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, engineKey, machineId]);

  // 每次打开、换机器 / 引擎 / 模型，都按该引擎保存的默认强度预选；旧 agent 不发。
  useEffect(() => {
    if (!open) return;
    setEffort(preferredEffort(engine, model, engineDefault?.effort));
    // machine.info 刷新不能冲掉本次选择
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, machineId, engineKey, model]);
  const efforts = effortOptions(engine, model);

  const engineModels = engine?.models;
  const usesCatalog = engineModes !== undefined;
  const unsupportedMode = usesCatalog && !engineModes.some(m => m.id === engineMode.value);
  const modelChips = useMemo(() => {
    const labels = new Map<string, string>();
    if (usesCatalog) {
      labels.set(ENGINE_DEFAULT_MODEL, '跟随配置');
      for (const m of engineModels ?? []) labels.set(m.id, m.label);
    } else {
      for (const m of knownModels) labels.set(m, m);
    }
    if (model !== '' && !labels.has(model)) labels.set(model, model);
    return [...labels].map(([id, label]) => ({ id, label }));
  }, [usesCatalog, engineModels, knownModels, model]);

  const create = async (): Promise<void> => {
    // 离线机器直接不做：`client.request()` 对 online === false 立即 reject
    // （机器级帧离线本就被服务端静默丢弃，不存在「排队等上线」这回事）
    if (!client || offline || creating || machineId === '' || cwd.trim() === '' || unsupportedMode) return;
    setCreating(true);
    try {
      let target = cwd.trim();
      if (canPrepareCwd) {
        // 以开始时这一次为准（预检结果可能已过期：别的设备刚建了 / 删了这个目录）
        const result = await client.prepareCwd(machineId, target, false);
        if (result.status === 'missing') {
          setConfirmCwd(result);
          return;
        }
        target = result.path;
      }
      await startSession(target);
    } catch (err) {
      reportCreateError(err);
    } finally {
      setCreating(false);
    }
  };

  /** 确认框里点了「新建并开始」：先建目录，再建会话 */
  const createCwdAndStart = async (): Promise<void> => {
    if (!client || confirmCwd === null || creating || unsupportedMode) return;
    setCreating(true);
    try {
      const result = await client.prepareCwd(machineId, confirmCwd.path, true);
      setConfirmCwd(null);
      await startSession(result.path);
    } catch (err) {
      setConfirmCwd(null);
      reportCreateError(err);
    } finally {
      setCreating(false);
    }
  };

  const reportCreateError = (err: unknown): void => {
    toast.error(err instanceof CwdPrepareError ? '工作目录不可用' : '新建会话失败', {
      description: err instanceof Error ? err.message : String(err),
    });
  };

  /** 目录已就绪后建会话；失败抛给调用方 */
  const startSession = async (target: string): Promise<void> => {
    if (!client) return;
    const meta = await client.createSession(machineId, {
      cwd: target,
      model: model.trim(),
      permissionMode: modeState.value,
      ...(engine === undefined || engine.id === CLAUDE_ENGINE_ID ? {} : { engine: engine.id }),
      ...(engineMode.value === undefined || !usesCatalog ? {} : { engineMode: engineMode.value }),
      ...(effort === undefined || efforts?.efforts.includes(effort) !== true ? {} : { effort }),
    });
    const from = startAvailable ? start : null;
    if (from?.link !== undefined) await linkNewSession(meta.sessionId, from);
    if (from !== null && prompt.trim() !== '') client.sendInput(machineId, meta.sessionId, prompt.trim());
    onOpenChange(false);
    navigate(`/s/${machineId}/${meta.sessionId}`);
  };

  /** 关联失败不挡建会话：会话已经建好，提示用户手动关联 */
  const linkNewSession = async (sessionId: string, from: NewSessionStart): Promise<void> => {
    if (!client || from.link === undefined) return;
    const failed = (reason: string): void => {
      toast.warning('会话已建好，但没能关联', { description: `${from.link!.label}：${reason}。可在会话菜单里手动关联。` });
    };
    try {
      const res = await client.extRequest(
        machineId,
        { type: 'session.links.update', targetSessionId: sessionId, ext: from.ext, add: [from.link] } as never,
        ['session.links.update.response'],
      );
      if (!res.ok) failed(res.error?.message ?? '未知错误');
    } catch (err) {
      failed(err instanceof Error ? err.message : String(err));
    }
  };

  const warning = usesCatalog ? engineModeWarning(engineMode, engineModes ?? []) : pendingWarning(modeState);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[88dvh] overflow-y-auto min-[900px]:mx-auto min-[900px]:max-w-2xl"
        data-testid="new-session-sheet" data-task-scroll={longTask ? '' : undefined}>
        <SheetHeader>
          <SheetTitle>{longTask ? '新建长时任务' : '新建会话'}</SheetTitle>
          <SheetDescription>{longTask ? '在服务器上持续工作，离开页面后仍会运行。' : '全部字段有默认值——两击可建。'}</SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-4 px-4 pb-6">
          {machineList.length === 0 ? (
            <p className="text-text-2 text-sm">还没有配对任何机器。</p>
          ) : (
            <>
              <section>
                <Label>机器</Label>
                <div className="flex flex-wrap gap-1.5">
                  {machineList.map((m) => (
                    <Chip
                      key={m.machineId}
                      data-testid="ns-machine"
                      data-machine-id={m.machineId}
                      selected={machineId === m.machineId}
                      onClick={() => {
                        setMachineId(m.machineId);
                        setLongTask(false);
                        setCwd('');
                        setIntentMissing(null);
                        changeStart(null);
                      }}
                    >
                      <StatusDot tone={m.online === true ? 'on' : 'off'} />
                      {m.name}
                    </Chip>
                  ))}
                </div>
                {offline && (
                  <p data-testid="ns-offline" className="text-amber mt-1.5 text-[11.5px]">
                    {OFFLINE_HINT}
                  </p>
                )}
                {intentMissing !== null && machineId === '' && (
                  <p data-testid="ns-intent-missing" className="text-amber mt-1.5 text-[11.5px]">
                    {INTENT_MISSING_HINT}
                  </p>
                )}
              </section>

              <section>
                <Label>工作目录</Label>
                <CwdPicker
                  favorites={machine?.cwd?.favorites ?? []}
                  defaultCwd={machine?.cwd?.defaultCwd ?? ''}
                  home={machine?.info?.files?.home}
                  value={cwd}
                  onChange={changeCwd}
                  disabled={offline}
                  loading={machine?.cwd === null && !offline}
                  onAdd={(p) => client?.send(machineId, { type: 'cwd.add', path: p })}
                  onRemove={(p) => client?.send(machineId, { type: 'cwd.remove', path: p })}
                  onSetDefault={(p) => client?.send(machineId, { type: 'cwd.setDefault', path: p })}
                  onCopy={(p) => {
                    copyCwd(p).catch(() => {});
                  }}
                  {...(check?.result?.status === 'missing' ? { customNote: '将新建' } : {})}
                />
                {check?.result?.status === 'missing' && (
                  <p data-testid="ns-cwd-missing" className="text-amber mt-1.5 text-[11.5px]">
                    这个目录还不存在，开始会话时会先确认新建。
                  </p>
                )}
                {check?.error !== undefined && (
                  <p data-testid="ns-cwd-error" className="text-red mt-1.5 text-[11.5px]">
                    {check.error}
                  </p>
                )}
              </section>

              {!longTask && !offline && startExts.length > 0 && (
                <section data-testid="ns-start">
                  <Label>{startExts.length === 1 ? (startExts[0]!.contributes.newSession?.title ?? '从扩展开始') : '从扩展开始'}（可选）</Label>
                  <ExtNewSessionPicker
                    machineId={machineId}
                    cwd={cwd.trim()}
                    extensions={startExts}
                    selected={start}
                    onSelect={changeStart}
                  />
                  {start !== null && (
                    <Textarea
                      data-testid="ns-prompt"
                      className="mt-1.5 max-h-48 min-h-20 text-[13px]"
                      placeholder="首条消息（留空则只建会话）"
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                    />
                  )}
                </section>
              )}

              {engines.length > 1 && (
                <section data-testid="ns-engine">
                  <Label>引擎</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {engines.map((e) => (
                      <Chip
                        key={e.id}
                        data-testid="ns-engine-chip"
                        data-engine={e.id}
                        selected={engine?.id === e.id}
                        onClick={() => {
                          if (e.id !== engine?.id) setLongTask(false);
                          setEngineId(e.id);
                        }}
                      >
                        <EngineIcon engineId={e.id} className="size-3" />
                        {e.displayName}
                      </Chip>
                    ))}
                  </div>
                </section>
              )}

              {engine?.id === 'codex' && !taskAvailable && !longTask && <LongTaskUnavailable />}
              {(taskAvailable || longTask) && (
                <div role="group" aria-label="会话类型" className="bg-surface-2 grid grid-cols-2 gap-1 rounded-xl p-1">
                  <Button variant="ghost" aria-pressed={!longTask} className="aria-pressed:bg-surface aria-pressed:text-brand-ink"
                    onClick={() => setLongTask(false)}>普通会话</Button>
                  <Button variant="ghost" aria-pressed={longTask} className="aria-pressed:bg-surface aria-pressed:text-brand-ink"
                    data-testid="ns-long-task" disabled={!taskCanStart} onClick={() => { changeStart(null); setLongTask(true); }}>
                    <Timer />长时任务
                  </Button>
                </div>
              )}
              {taskAvailable && !taskCanStart && !longTask && (
                <p className="text-amber text-xs">当前 Codex 暂不能启动长时任务。请检查版本和连接，历史可从机器详情查看。</p>
              )}
              {longTask ? (
                taskAvailable && engine ? (
                  <TaskForm key={machineId} machineId={machineId} cwd={cwd} engine={engine}
                    initial={newTaskSpec(engine, { model, effort, mode: engineMode.value })}
                    onCancel={() => onOpenChange(false)}
                    onSuccess={task => {
                      onOpenChange(false);
                      navigate(`/s/${machineId}/${task.sessionId}`);
                    }} />
                ) : <p className="text-amber text-sm">这台机器暂时无法启动长时任务，请检查 Agent 和 Codex。</p>
              ) : <>
              <section>
                <Label>模型</Label>
                <div className="flex flex-wrap gap-1.5">
                  {modelChips.map((m) => (
                    <Chip
                      key={m.id}
                      data-testid="ns-model"
                      selected={model === m.id}
                      onClick={() => setModel(m.id)}
                      className="font-mono"
                    >
                      {m.label}
                    </Chip>
                  ))}
                </div>
                <div className="mt-1.5 flex gap-1.5">
                  <Input
                    className="h-8 font-mono text-xs"
                    placeholder="自定义模型名"
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      if (customModel.trim() === '') return;
                      setModel(customModel.trim());
                      setCustomModel('');
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    disabled={customModel.trim() === ''}
                    onClick={() => {
                      setModel(customModel.trim());
                      setCustomModel('');
                    }}
                  >
                    使用
                  </Button>
                </div>
              </section>

              {efforts !== undefined && (
                <section>
                  <Label>推理强度</Label>
                  <div className="flex flex-wrap gap-1.5">
                    <Chip data-testid="ns-effort" selected={effort === undefined} onClick={() => setEffort(undefined)}>
                      默认{efforts.defaultEffort === undefined ? '' : ` (${efforts.defaultEffort})`}
                    </Chip>
                    {efforts.efforts.map((e) => (
                      <Chip key={e} data-testid="ns-effort" selected={effort === e} onClick={() => setEffort(e)} className="font-mono">
                        {e}
                      </Chip>
                    ))}
                  </div>
                </section>
              )}

              <PersistentHint engine={engine} model={model} effort={effort} />
              <section>
                <Label>权限模式</Label>
                <div className="flex flex-wrap gap-1.5">
                  {engineModes?.map((mode) => {
                    const pending = engineMode.pending === mode.id;
                    return (
                      <Chip
                        key={mode.id}
                        data-testid="ns-mode"
                        data-mode={mode.id}
                        data-pending={pending}
                        title={mode.description}
                        selected={engineMode.value === mode.id}
                        onClick={() => {
                          if (clickEngineMode(engineMode, mode.id, engineModes).value !== engineMode.value)
                            setModeSource('本次手动选择');
                          setEngineMode((s) => clickEngineMode(s, mode.id, engineModes));
                        }}
                        className={cn(pending && 'border-red bg-red-soft text-red font-medium')}
                      >
                        {mode.label}
                      </Chip>
                    );
                  })}
                  {engineModes === undefined && PERMISSION_MODE_OPTIONS.map((opt) => {
                    const selected = modeState.value === opt.value;
                    const pending = modeState.pending === opt.value;
                    return (
                      <Chip
                        key={opt.value}
                        data-testid="ns-mode"
                        data-mode={opt.value}
                        data-pending={pending}
                        selected={selected}
                        onClick={() => {
                          if (clickMode(modeState, opt.value).value !== modeState.value)
                            setModeSource('本次手动选择');
                          setModeState((s) => clickMode(s, opt.value));
                        }}
                        className={cn(pending && 'border-red bg-red-soft text-red font-medium')}
                      >
                        {opt.label}
                      </Chip>
                    );
                  })}
                </div>
                <p className="text-text-2 mt-1.5 text-xs" data-testid="ns-mode-source">
                  {unsupportedMode ? '当前目录不支持所选权限，请重新选择。' :
                    modeSource + ' · 创建时用于新会话，已有会话不变。'}
                  {!unsupportedMode && (usesCatalog ? engineMode.value === 'full' : modeState.value === 'bypassPermissions') &&
                    '完全访问生效后可执行命令并读写工作目录外的文件。'}
                </p>
                <ModeHint engine={engine} mode={engineMode.value} />
                {warning !== '' && (
                  <p data-testid="ns-mode-warning" className="text-red mt-1.5 text-[11.5px]">
                    {warning}
                  </p>
                )}
              </section>

              <div className="flex gap-2 pt-1">
                <Button
                  data-testid="ns-create"
                  disabled={offline || creating || machineId === '' || cwd.trim() === '' || unsupportedMode}
                  onClick={() => void create()}
                >
                  {creating ? '创建中…' : '开始会话'}
                </Button>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
              </div>
              </>}
            </>
          )}
        </div>
        <ConfirmDialog
          open={confirmCwd !== null}
          onOpenChange={(next) => {
            if (!next && !creating) setConfirmCwd(null);
          }}
          title="新建工作目录？"
          description={
            <>
              <p>
                这个目录在 {machine?.name ?? '这台机器'} 上还不存在。将新建以下目录，然后在里面开始会话：
              </p>
              <ul data-testid="ns-cwd-confirm-list" className="bg-surface-2 flex flex-col gap-1 rounded-[10px] px-2.5 py-1.5 font-mono text-xs break-all">
                {(confirmCwd?.missing ?? []).map((p) => (
                  <li key={p} className="flex gap-1.5">
                    <span aria-hidden className="text-brand shrink-0">+</span>
                    <span>{p}</span>
                  </li>
                ))}
              </ul>
            </>
          }
          confirmLabel="新建并开始"
          destructive={false}
          busy={creating}
          onConfirm={() => void createCwdAndStart()}
          testId="ns-cwd-confirm"
        />
      </SheetContent>
    </Sheet>
  );
}
