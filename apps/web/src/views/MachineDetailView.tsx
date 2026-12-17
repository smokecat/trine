/**
 * 机器详情（原型「机器」屏的展开态，方案 §5「机器」）：
 * 信息 → 改名 → 引擎（版本、限额、更新；只有 Claude 时只显示它的更新，agent >= 0.4.0）→ 会话 → 高级（重置游标）→ 从本设备移除。
 *
 * 三个动作的语义边界要写在界面上，否则用户会误解：
 * - **改名**走 `machine.rename`，是 agent 端的名字，其它设备也会变（乐观更新）；
 * - **重置本机所有会话游标**是「服务端序号被重置」后的恢复手段（方案 §4.3
 *   游标倒退探测的手动版），会清掉本地时间线重新同步；
 * - **从本设备移除**只删本地（agent 未实现 `machine.unpair`，方案 §0 行 k），
 *   必须明说 agent 侧仍保留配对记录，否则用户以为已经解绑了。
 */
import { SuperLink } from '@/components/machines/SuperNavigation.tsx';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { CLAUDE_ENGINE_ID } from '@trine/core';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Separator } from '@/components/ui/separator.tsx';
import { AppHead } from '@/components/shell/AppHead.tsx';
import { StatusDot } from '@/components/shell/StatusDot.tsx';
import { ConfirmDialog } from '@/components/machines/ConfirmDialog.tsx';
import { AgentRestartSection } from '@/components/machines/AgentRestartSection.tsx';
import { autoUpdateProps, EngineCards } from '@/components/machines/EngineCards.tsx';
import { EngineUpdateSection } from '@/components/machines/EngineUpdateSection.tsx';
import { claudeLatestView, engineUpdateHints, supportsClaudeUpdate } from '@/components/machines/claude-update.ts';
import { supportsAgentRestart } from '@/components/machines/agent-restart.ts';
import {
  machineHeartbeatLine,
  machinePlatformLine,
  machineTone,
  machineVersionLine,
  parkedWarnLine,
} from '@/components/machines/machine-text.ts';
import { SessionList } from '@/components/list/SessionList.tsx';
import { countActiveSessions, countLiveSessions, liveSessionsLine } from '@/components/list/sorting.ts';
import { countArchived, DEFAULT_LIST_QUERY, type ListQuery } from '@/components/list/filtering.ts';
import { useNow } from '@/components/list/use-session-refresh.ts';
import { MachineUsageRows, PlanUsageRefreshButton } from '@/components/usage/PlanUsage.tsx';
import { enginesOf, enginesWithLimits, hasMultipleEngines } from '@/lib/engine-model.ts';
import { supportsUsageRefresh } from '@/components/usage/usage-model.ts';
import { useSessionActions } from '@/components/list/use-session-actions.ts';
import { useListGroupBy, useListShowTemp } from '@/components/list/use-list-query.ts';
import { NewSessionSheetRoute, useNewSessionSheet } from '@/components/sheets/new-session-route.tsx';
import { useIsDesktop } from '@/components/shell/use-media-query.ts';
import { useClient, useTrine } from '@/app/runtime.ts';
import { SuperAgentSection } from '@/components/machines/SuperAgentSection.tsx';
import { TaskHistoryButton } from '@/components/long-task/TaskSheet.tsx';
import { MachineStatsSection } from '@/components/machines/MachineStats.tsx';
import { TrustedDirsSection } from '@/components/files/TrustedDirsSection.tsx';
import { DETAIL_STATS_INTERVAL_MS, supportsMachineStats } from '@/components/machines/stats-model.ts';
import { useListStatsInterval, useMachineStatsWatch } from '@/components/machines/use-machine-stats.ts';

export function MachineDetailView(): React.JSX.Element {
  const { machineId = '' } = useParams();
  const client = useClient();
  const navigate = useNavigate();
  const machine = useTrine((s) => s.machines[machineId]);
  const connected = useTrine(s => s.connection.status === 'open');
  const machines = useTrine((s) => s.machines);
  const sessions = useTrine((s) => s.sessions);
  const now = useNow();
  const sessionActions = useSessionActions();
  const [name, setName] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [busy, setBusy] = useState(false);
  // 稳定引用：SessionList 内 useMemo 以 query 为依赖，每次渲染新建对象会让它失效（评审 minor 7）。
  // 放在早退之前（hooks 规则）
  const [showTemp, setShowTemp] = useListShowTemp();
  // 跟列表页同一个分组偏好：按工作空间分组时组头有「+」、置顶的空目录也在（plan §2 / §3）
  const [groupBy] = useListGroupBy();
  const listQuery: ListQuery = useMemo(
    () => ({ ...DEFAULT_LIST_QUERY, machine: machineId, groupBy, showTemp }),
    [machineId, groupBy, showTemp],
  );
  const isDesktop = useIsDesktop();
  const [, , openNewSessionIn] = useNewSessionSheet();
  // 资源数据：详情页打开时 5 秒一次；设置里关了自动刷新就只在打开时取一次
  const statsOff = useListStatsInterval() === null;
  const statsInterval = statsOff ? null : DETAIL_STATS_INTERVAL_MS;
  useMachineStatsWatch([machineId], statsInterval);
  const statsReady = machine?.online === true && supportsMachineStats(machine.info);
  useEffect(() => {
    if (statsOff && statsReady && client !== null) void client.requestMachineStats(machineId).catch(() => undefined);
  }, [statsOff, statsReady, client, machineId]);

  if (!machine) {
    return (
      <>
        <AppHead back="/machines" backOnDesktop title="机器" />
        <p className="text-text-3 p-10 text-center text-sm">
          没有这台机器（可能已从本设备移除）。
        </p>
      </>
    );
  }

  const draft = name ?? machine.name;
  const platform = machinePlatformLine(machine.info);
  const warn = parkedWarnLine(machine.parkedCount);
  const activeCount = countActiveSessions(sessions[machine.machineId]);
  const live = liveSessionsLine(countLiveSessions(sessions[machine.machineId]), machine.info?.maxSessions);
  // 计数与列表都不含已归档（session-list-v2 §4.5，评审 M4）；归档数单独标出
  const archivedCount = countArchived(sessions, machine.machineId);
  const totalCount = Object.keys(sessions[machine.machineId] ?? {}).length - archivedCount;

  const onlineLabel = machine.online === true ? '在线' : machine.online === false ? '离线' : '状态未知';

  return (
    <>
      <AppHead
        back="/machines"
        backOnDesktop
        title={machine.name}
        meta={machine.machineId}
        right={
          <span data-testid="detail-online-indicator" className="inline-flex shrink-0 items-center" title={onlineLabel}>
            <StatusDot tone={machineTone(machine.online)} />
            <span className="sr-only">{onlineLabel}</span>
          </span>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-4 text-sm">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <dt className="text-text-3">状态</dt>
          <dd className="tabular" data-testid="detail-heartbeat">
            {machineHeartbeatLine(machine.online, machine.lastSeenAt, now)}
          </dd>
          <dt className="text-text-3">平台</dt>
          <dd className="font-mono text-xs">{platform === '' ? '未知' : platform}</dd>
          <dt className="text-text-3">版本</dt>
          <dd className="font-mono text-xs" data-testid="detail-versions">
            {machineVersionLine(machine.info)}
            {engineUpdateHints(machine.info).map((hint) => (
              <span key={hint} className="text-amber" data-testid="detail-engine-update-hint">
                {' · '}
                {hint}
              </span>
            ))}
          </dd>
          <dt className="text-text-3">会话</dt>
          <dd>
            {totalCount} 个
            {activeCount > 0 && <span className="text-brand-ink"> · {activeCount} 个活跃</span>}
            {archivedCount > 0 && <span className="text-text-3"> · 另有 {archivedCount} 个已归档</span>}
          </dd>
          {live !== '' && (
            <>
              <dt className="text-text-3">活跃会话</dt>
              <dd className="tabular" data-testid="detail-live">
                {live.replace('活跃会话 ', '')}
              </dd>
            </>
          )}
          {(machine.info?.rateLimits !== undefined || supportsUsageRefresh(machine.info) || enginesWithLimits(machine.info).length > 0) && (
            <>
              <dt className="text-text-3">用量</dt>
              {/* 每个引擎一行（图标 + 名字一列），刷新按钮在整块右上 */}
              <dd className="flex min-w-0 items-start gap-2" data-testid="detail-usage">
                <MachineUsageRows info={machine.info} now={now} className="min-w-0 flex-1" />
                <PlanUsageRefreshButton machine={machine} />
              </dd>
            </>
          )}
          {warn !== '' && (
            <>
              <dt className="text-text-3">排队</dt>
              <dd className="text-amber">📮 {warn}</dd>
            </>
          )}
          {machine.cwd && (
            <>
              <dt className="text-text-3">默认目录</dt>
              <dd className="font-mono text-xs break-all">{machine.cwd.defaultCwd || '—'}</dd>
            </>
          )}
        </dl>

        <MachineStatsSection machine={machine} now={now} intervalMs={statsInterval} />
        {machine.info?.longTasks && <TaskHistoryButton machineId={machineId} />}
        {client && machine.info?.superAgent?.version === 1 && <>
          <Separator />
          <SuperLink filter={machineId} />
          <SuperAgentSection key={machineId} machineId={machineId} client={client}
            online={connected && machine.online === true} enabled={machine.info.superAgent.enabled} />
        </>}

        {machine.lastError && (
          <div className="border-red bg-red-soft text-red rounded-[12px] border px-3 py-2 text-xs">
            ⚠ 机器级错误（{machine.lastError.kind}）：{machine.lastError.message}
          </div>
        )}

        <Separator />

        <section className="flex flex-col gap-2">
          <h2 className="font-medium">改名</h2>
          <p className="text-text-3 text-xs">
            会同步到 agent（machine.rename），其它客户端设备也会看到新名字。
          </p>
          <div className="flex gap-2">
            <Input
              data-testid="rename-input"
              value={draft}
              onChange={(e) => setName(e.target.value)}
              className="font-mono"
            />
            <Button
              data-testid="rename-save"
              disabled={draft.trim() === '' || draft.trim() === machine.name}
              onClick={() => {
                client?.renameMachine(machine.machineId, draft.trim());
                setName(null);
                toast.success(`已改名为 ${draft.trim()}`);
              }}
            >
              保存
            </Button>
          </div>
        </section>

        {hasMultipleEngines(machine.info) && (
          <>
            <Separator />
            <EngineCards
              engines={enginesOf(machine.info)}
              machineId={machine.machineId}
              machineName={machine.name}
              online={machine.online}
              info={machine.info}
              client={client}
              now={now}
            />
          </>
        )}

        {client && !hasMultipleEngines(machine.info) && supportsClaudeUpdate(machine.info) && (
          <>
            <Separator />
            <EngineUpdateSection
              machineName={machine.name}
              online={machine.online}
              version={machine.info?.claudeVersion}
              update={() => client.updateClaude(machine.machineId)}
              latest={claudeLatestView(machine.info)}
              check={() => client.checkClaude(machine.machineId)}
              autoUpdate={autoUpdateProps(client, machine.machineId, machine.info?.engines?.find((e) => e.id === CLAUDE_ENGINE_ID))}
              now={now}
            />
          </>
        )}

        {client && supportsAgentRestart(machine.info) && machine.info?.restart && (
          <>
            <Separator />
            <AgentRestartSection
              machineName={machine.name}
              online={machine.online}
              restart={machine.info.restart}
              request={(action) => client.restartAgent(machine.machineId, action)}
            />
          </>
        )}

        {machine.info?.files?.roots !== undefined && (
          <>
            <Separator />
            <TrustedDirsSection machineId={machine.machineId} online={machine.online === true} roots={machine.info.files.roots} />
          </>
        )}

        <Separator />

        <section className="flex flex-col gap-2">
          <h2 className="font-medium">这台机器上的会话</h2>
          <SessionList
            sessions={sessions}
            machines={machines}
            query={listQuery}
            actions={sessionActions}
            onShowTemp={setShowTemp}
            onNewSessionIn={openNewSessionIn}
            variant="compact"
            now={now}
          />
          {/* PC 的新建 sheet 挂在侧栏；移动端没有侧栏，这一页自己挂 */}
          {!isDesktop && <NewSessionSheetRoute />}
        </section>

        <Separator />

        <section className="flex flex-col gap-2">
          <h2 className="font-medium">高级</h2>
          <p className="text-text-3 text-xs">
            服务端库被删/重建后，旧游标会把新消息当成重放丢弃（症状：agent
            在线、连接正常，但回复一条都不显示）。重置后会清空本地时间线并重新同步。
          </p>
          <Button
            variant="outline"
            className="w-fit"
            data-testid="reset-cursors"
            onClick={() => setConfirmReset(true)}
          >
            重置本机所有会话游标
          </Button>
        </section>

        <Separator />

        <section className="border-red/40 flex flex-col gap-2 rounded-[14px] border p-3">
          <h2 className="text-red font-medium">从本设备移除</h2>
          <p className="text-text-3 text-xs">
            只清除<strong>本设备</strong>的本地记录（密钥、时间线、游标）。
            agent 侧仍保留配对记录——要彻底解绑需要在那台机器上操作。
          </p>
          <Button
            variant="destructive"
            className="w-fit"
            data-testid="forget-machine"
            onClick={() => setConfirmForget(true)}
          >
            从本设备移除…
          </Button>
        </section>
      </div>

      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        testId="confirm-reset-cursors"
        title={`重置 ${machine.name} 的全部游标？`}
        description={
          <>
            <p>本机器级事件流与它名下每个会话的同步游标都会归零，本地时间线清空后重新拉取。</p>
            <p>服务端留存窗口有限（每子流 2000 帧），更早的历史拉不回来。</p>
          </>
        }
        confirmLabel="重置并重新同步"
        onConfirm={() => {
          // 交给 lib 一次做完：它能看到 peer.sessions ∪ 已加载时间线 ∪ 打开的
          // 会话的并集，而 store 里的 `sessions` 在这个按钮的适用场景下可能不全
          const count = client?.resetMachineCursors(machine.machineId) ?? 0;
          setConfirmReset(false);
          toast.success(`已重置 ${count} 条流的游标，正在重新同步`);
        }}
      />

      <ConfirmDialog
        open={confirmForget}
        onOpenChange={setConfirmForget}
        testId="confirm-forget"
        busy={busy}
        title={`从本设备移除 ${machine.name}？`}
        description={
          <>
            <p>本设备保存的密钥、全部会话历史与同步游标会被删除，且无法恢复。</p>
            <p>
              <strong>agent 侧仍保留配对记录</strong>
              ——要重新使用这台机器，在它上面重新出配对码再扫一次即可。
            </p>
          </>
        }
        confirmLabel="移除"
        onConfirm={() => {
          setBusy(true);
          void client
            ?.forgetMachine(machine.machineId)
            .then(() => {
              toast.success(`已从本设备移除 ${machine.name}`);
              navigate('/machines');
            })
            .finally(() => {
              setBusy(false);
              setConfirmForget(false);
            });
        }}
      />
    </>
  );
}
