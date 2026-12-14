import type { SuperCommand } from '@trine/core';
import type { SuperSnapshot } from '@/lib/super-agent.ts';
import { Button } from '@/components/ui/button.tsx';

type Change = Extract<SuperCommand['action'], { type: 'policy.change' }>;
const tiers = { fast: '快速', standard: '标准', deep: '深度' };
const scenes = { answer: '问答', planning: '规划', evidence: '证据核对' };

export function PolicyPanel({
  policy: p,
  busy,
  send,
  expectedRevision,
}: {
  policy: NonNullable<SuperSnapshot['modelPolicy']>;
  busy: boolean;
  expectedRevision: number;
  send(action: Change): void;
}) {
  function change(option: Change['option']) {
    if (
      option === 'automatic' &&
      !window.confirm(
        p.trial
          ? '允许从本机授权的低风险新任务中按 5% 分组试用，并在证据达标时自动采用？'
          : '允许在本机授权范围内证据达标时自动采用？',
      )
    )
      return;
    if (option === 'clear' && !window.confirm('关闭分析并清除所有可选样本和统计？已有任务与策略将保留。')) return;
    send({ type: 'policy.change', revision: p.revision, option, expectedRevision });
  }
  return (
    <details className="border-border rounded-xl border p-3 text-sm">
      <summary>
        本机主控策略 · {scenes[p.scene]} · v{p.revision}
      </summary>
      <div className="my-2 flex flex-wrap gap-2">
        <label>
          用量偏好{' '}
          <select
            className="bg-surface border-border rounded border p-2"
            disabled={busy}
            value={p.preset}
            onChange={(e) => change(e.target.value as typeof p.preset)}
          >
            <option value="conservative">保守</option>
            <option value="balanced">平衡</option>
            <option value="aggressive">激进</option>
          </select>
        </label>
        <label>
          新模型{' '}
          <select
            className="bg-surface border-border rounded border p-2"
            disabled={busy}
            value={p.mode}
            onChange={(e) => change(e.target.value as typeof p.mode)}
          >
            <option value="manual">手动</option>
            <option value="recommend">仅推荐</option>
            <option disabled={!p.automaticAllowed} value="automatic">
              允许自动采用
            </option>
          </select>
        </label>
      </div>
      {p.trial && (
        <p>
          本机允许的试用上限为 {p.trial.maxTasks} 个任务，每项主控最多 {p.trial.maxPlannerMicros}{' '}
          微美元。需同时开启分析和自动采用。
        </p>
      )}
      {p.analytics && p.calls >= 30 && p.expanded * 4 >= p.calls && (
        <p>近期至少四分之一的调用需要扩容。建议核对必读资料，再决定是否调整偏好。</p>
      )}
      {p.models.map((m) => (
        <p key={m.id} className="break-all">
          {tiers[m.tier]} · {m.id} / {m.version} · {m.available ? m.ceiling + ' 字节上限' : '不可用'}
        </p>
      ))}
      <p>
        基线 {p.baseline}（{p.baselineSamples}）· 候选 {p.candidate}（{p.candidateSamples}）
      </p>
      {p.comparison?.map((arm, i) => arm && <p key={i}>
        {i ? '候选' : '基线'}通过 {arm.passed}/{i ? p.candidateSamples : p.baselineSamples} ·
        费用中位数 {arm.medianMicros} 微美元 · 延迟中位数 {arm.medianLatency} 毫秒
      </p>)}
      <p>
        {p.blocked
          ? '候选已隔离'
          : p.adopted
            ? '已采用候选'
            : p.recommended
              ? '推荐候选，质量区间通过且费用和延迟中位数未增加'
              : '维持基线'}{' '}
        · 固定选择优先
      </p>
      <div className="my-2 flex flex-wrap gap-2">
        {p.recommended && !p.adopted && (
          <Button disabled={busy || p.frozen} onClick={() => change('adopt')}>
            采用推荐
          </Button>
        )}
        {p.adopted && (
          <Button disabled={busy} onClick={() => change('rollback')}>
            回滚并冻结
          </Button>
        )}
        <Button variant="outline" disabled={busy} onClick={() => change(p.frozen ? 'resume' : 'freeze')}>
          {p.frozen ? '解除冻结' : '冻结切换'}
        </Button>
      </div>
      <p>
        本机分析仅统计开启后的用量与可比较结果，不采集原文。近 7 天 {p.calls} 次调用，输入 {p.used} 字节，扩容{' '}
        {p.expanded} 次。本次进程丢失 {p.lost} 条。
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={() => change(p.analytics ? 'disable' : 'enable')}>
          {p.analytics ? '关闭本机分析' : '开启本机分析'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => change('clear')}>
          清除分析
        </Button>
      </div>
    </details>
  );
}
