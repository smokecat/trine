import type { EngineSummary, LongTaskSpec } from '@trine/core';
import { engineModeLabel } from '@/lib/engine-model.ts';
import { ModeHint } from '@/components/sheets/CodexOptions.tsx';
import { checkText, commandHint, tokenHint } from './task-spec.ts';

export function TaskAuthorization({ spec, cwd, engine }: {
  spec: LongTaskSpec; cwd: string; engine: EngineSummary | undefined;
}) {
  return (
    <div className="space-y-2 text-[13px] [overflow-wrap:anywhere]">
      <p className="bg-surface-2 rounded-lg p-2 font-mono text-xs">{cwd}</p>
      <p>
        {spec.model === 'default' ? '跟随配置' : spec.model} · {spec.effort ?? '默认推理'} · {engineModeLabel(engine, spec.engineMode)}
      </p>
      <ModeHint engine={engine} mode={spec.engineMode} />
      <p className="text-text-2 text-xs leading-relaxed">修改将应用到这个会话。结束后不会自动放宽权限，也不会更改普通会话的默认偏好。</p>
      <p className="text-text font-medium">{spec.checks.length ? spec.checks.length + ' 项独立验收' : '人工验收'} · 从首次启动计时，暂停和等待计入期限</p>
      <p>
        {spec.maxMinutes} 分钟 · {spec.tokenBudget.toLocaleString()} Token · 最多重试 {spec.maxRetries} 次
        <br />连续失败 {spec.maxFailures} 次、无进展 {spec.stallMinutes} 分钟或等待 {spec.waitMinutes} 分钟后停止推进
        <br />重启后{spec.autoResume ? '允许自动恢复' : '手动恢复'} · 额度恢复后{spec.resumeQuota ? '允许自动继续' : '手动继续'}
      </p>
      <p className="text-text-2 text-xs leading-relaxed">{tokenHint}</p>
      <p className="text-text font-medium whitespace-pre-wrap">{spec.objective}</p>
      {spec.constraints && <p className="whitespace-pre-wrap">{spec.constraints}</p>}
      {spec.checks.length ? (
        <>
          <p>每轮验收限 {spec.verifySeconds} 秒，按以下顺序执行</p>
          <ol className="space-y-1">
            {spec.checks.map((check, i) => (
              <li key={i} dir="ltr" className="bg-surface-2 rounded-md p-2 font-mono text-xs whitespace-pre-wrap">
                {i + 1}. {checkText(check)}
              </li>
            ))}
          </ol>
          {spec.checks.some(c => c.type === 'command') && <p>{commandHint}</p>}
          <p className="text-amber">失败时会把截断的检查输出发回 Codex。命令可能执行项目内已被修改的代码，请确认来源和副作用。</p>
        </>
      ) : <p>未指定自动验收条件，需要你最后确认结果。</p>}
    </div>
  );
}
