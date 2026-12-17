import { useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { useWorkspace, type Props } from './use-workspace.ts';

export function SuperAgentSection(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">Super Agent</h2>
        <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '设置'}
        </Button>
      </div>
      {expanded && <Settings key={props.machineId} {...props} />}
    </section>
  );
}

function Settings(props: Props) {
  const { state, busy, run, error } = useWorkspace(props, true);
  const [confirm, setConfirm] = useState(false);
  if (!props.online) return <p>离线，重新连接后自动同步。</p>;
  const caps = props.client.machine(props.machineId)?.info?.superAgent;
  const subscription = caps?.subscriptionText;
  const automatic = caps?.automaticText;
  const paid = caps?.paidText || subscription;
  return (
    <>
      {caps?.nativeController && <p className="text-text-2 text-sm">
        默认使用原生主控。所有配对设备都能选择主控、查看回执、回答问题和审批操作。
        发送可使用模型额度，并按授权访问项目、SSH 或委派长时任务。
        {caps.nativeChat && '完全访问时，主控和执行者可直接使用机器权限，项目分隔只用于组织上下文。'}
      </p>}
      {automatic && !caps.nativeController && <p className="text-text-2 text-sm">
        {caps.pairedChat === undefined ? '已授权的配对设备' : '本机所有配对设备'}共享话题、任务和开关。发送任务会使用订阅额度，超额可能收费。
        {caps.pairedChat === false && '所有配对设备均可访问已开放的本机资料、提交登记源码和管理自动化。撤销配对可停止访问。'}
        {caps.pairedChat && '此设备可使用对话。访问本机资料、提交登记源码和管理自动化需额外授权。'}</p>}
      {subscription && !automatic && (
        <p className="text-text-2 text-sm">
          仅指定设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}批准，任务和上下文才会发送给
          OpenAI（Codex）和 Google（Gemini）。
          再次批准后，Anthropic（Claude）会收到原文和两份回答。仅返回文字，使用现有订阅，超额可能收费。
        </p>
      )}
      {caps?.paidText && (
        <p className="text-text-2 text-sm">
          仅指定配对设备可用。创建任务后 2 分钟内在{caps?.mobileApproval ? '此设备' : '本机'}
          批准，才会将任务和相关上下文发给 Anthropic。
          每项最多请求一次，按量付费，无金额硬上限。仅返回文字，取消后仍可能计费。
        </p>
      )}
      {caps?.development && (
        <p className="text-text-2 text-sm">
          研发模式 · 所有配对设备共享。创建或重试会并行准备实现和样本，再交给集成引擎。
          {caps.development === 'metered'
            ? '目标和产物可能发往已登记的服务，须在本机逐次授权，按用量计费。'
            : '隔离执行器使用本机资源。'}
        </p>
      )}
      {!paid && !caps?.development && !caps?.nativeController && (
        <p className="text-text-2 text-sm">
          此开关对本机所有配对设备生效。话题、消息和任务保存在机器上，配对设备均可查看。{state?.projects.length ? '创建任务会尝试运行本机测试执行器。' : '尚未配置执行器。'}记录消息不会触发执行。
        </p>
      )}
      <div className="flex items-center gap-2">
        {state && (
          <Button variant="outline" disabled={busy} onClick={() => setConfirm(true)}>
            {state.enabled ? '停用 Super Agent' : '启用 Super Agent'}
          </Button>
        )}
        <Button variant="ghost" disabled={busy} onClick={() => run.current()}>
          {busy ? '同步中…' : '刷新'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-red text-sm">
          {error}
        </p>
      )}
      {state && (
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          destructive={state.enabled}
          title={state.enabled ? '停用 Super Agent？' : '启用 Super Agent？'}
          description={
            state.enabled
              ? '停止派发并请求中止执行，保留已有话题和任务。'
              : caps?.nativeController
                ? '本机所有配对设备均可使用已配置的原生主控与工作台，可能产生费用并访问授权资料。' +
                  (caps.nativeChat ? '完全访问允许引擎直接操作本机。' : '')
              : automatic
                ? caps?.orchestrate ? '主 Agent 按编排设置选择服务，默认带入同话题最近三轮主 Agent 对话片段。任务及相关内容按需发给 OpenAI、Google 和 Anthropic。' : caps?.adaptiveText ? '仅指定设备可发送任务。简单问答交给 OpenAI，协作时还会发送给 Google 和 Anthropic。' : '仅指定设备可发送任务。发送后将自动交给 OpenAI、Google 和 Anthropic。'
                : caps?.mobileApproval
                  ? '此设备可以分两次批准外发，使用三家订阅额度。'
                  : paid
                    ? '仅登记的设备可用。每次外发均需本机批准。'
                    : '本机所有已配对设备都能读取和修改话题与任务。'
          }
          busy={busy}
          confirmLabel={state.enabled ? '停用' : '启用'}
          onConfirm={() => {
            setConfirm(false);
            run.current('', { type: 'configure', expectedRevision: state.revision, enabled: !state.enabled });
          }}
        />
      )}
    </>
  );
}
