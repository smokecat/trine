import { useState } from 'react';
import type { EngineSummary, LongTaskSpec } from '@trine/core';
import { Chip } from '@/components/shell/StatusDot.tsx';
import { ModeHint, PersistentHint } from '@/components/sheets/CodexOptions.tsx';
import { clickEngineMode, engineModeWarning } from '@/components/sheets/permission-mode.ts';
import { Input } from '@/components/ui/input.tsx';
import { effortOptions, preferredEffort } from '@/lib/engine-model.ts';
import { cn } from '@/lib/utils.ts';
import { numericFields, taskMode, tokenHint } from './task-spec.ts';

type Props = {
  spec: LongTaskSpec;
  update(changes: Partial<LongTaskSpec>): void;
};

const chip = 'max-w-full whitespace-normal break-all pointer-coarse:min-h-11';

export function TaskExecution({ engine, spec, update, pending, setPending }: Props & {
  engine: EngineSummary;
  pending: string | null;
  setPending(value: string | null): void;
}) {
  const levels = effortOptions(engine, spec.model);
  const modes = engine.modes?.filter(m => taskMode(m.id)) ?? [];
  const modeState = { value: spec.engineMode, pending };
  return (
    <section className="space-y-3" aria-label="执行设置">
      <div>
        <h3 className="mb-1.5 font-medium">模型</h3>
        <div className="flex flex-wrap gap-1.5">
          {[{ id: 'default', label: '跟随配置' }, ...(engine.models ?? [])].map(m => (
            <Chip key={m.id} selected={m.id === spec.model} aria-pressed={m.id === spec.model} className={chip}
              onClick={() => update({ model: m.id, effort: preferredEffort(engine, m.id, spec.effort) })}>
              {m.label}
            </Chip>
          ))}
        </div>
      </div>
      <div>
        {levels && <>
          <h3 className="mb-1.5 font-medium">推理强度</h3>
          <div className="flex flex-wrap gap-1.5">
            <Chip className={chip} selected={!spec.effort} aria-pressed={!spec.effort}
              onClick={() => update({ effort: undefined })}>默认{levels.defaultEffort && ' · ' + levels.defaultEffort}</Chip>
            {levels.efforts.map(e => (
              <Chip key={e} className={chip} selected={e === spec.effort} aria-pressed={e === spec.effort}
                onClick={() => update({ effort: e })}>{e}</Chip>
            ))}
          </div>
        </>}
        <PersistentHint engine={engine} model={spec.model} effort={spec.effort} />
      </div>
      <div>
        <h3 className="mb-1.5 font-medium">执行权限</h3>
        <div className="flex flex-wrap gap-1.5">
          {modes.map(mode => (
            <Chip key={mode.id} selected={mode.id === spec.engineMode} aria-pressed={mode.id === spec.engineMode}
              className={cn(chip, pending === mode.id && 'border-red bg-red-soft text-red')}
              data-mode={mode.id} onClick={() => {
                const next = clickEngineMode(modeState, mode.id, modes);
                setPending(next.pending);
                if (taskMode(next.value)) update({ engineMode: next.value });
              }}>
              {mode.label}
            </Chip>
          ))}
        </div>
        {pending
          ? <p role="alert" className="text-red mt-1.5 text-xs">{engineModeWarning(modeState, modes)}</p>
          : <ModeHint engine={engine} mode={spec.engineMode} />}
      </div>
    </section>
  );
}

export function TaskLimits({ spec, update }: Props) {
  const [advanced, setAdvanced] = useState(false);
  function numberField({ key, label, min, max }: (typeof numericFields)[number]) {
    const value = spec[key];
    const invalid = !Number.isSafeInteger(value) || value < min || value > max;
    return (
      <label key={key} className="text-text-2 min-w-0 text-xs">
        {label}
        <Input type="number" inputMode="numeric" className="mt-1 tabular" min={min} max={max}
          aria-invalid={invalid} value={Number.isNaN(value) ? '' : value}
          onChange={e => update({ [key]: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
        {invalid && <span className="text-red">请输入 {min}–{max} 的整数</span>}
      </label>
    );
  }
  return (
    <section className="space-y-2" aria-label="运行预算">
      <h3 className="font-medium">运行预算</h3>
      <div className="grid grid-cols-2 gap-3">{numericFields.slice(0, 2).map(numberField)}</div>
      <p className="text-text-3 text-xs leading-relaxed">
        离开页面后继续执行，耗用模型额度。{tokenHint}
      </p>
      <details className="min-w-0" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
        <summary className="text-brand-ink cursor-pointer py-2 text-xs pointer-coarse:min-h-11">
          重试、超时与恢复 · 最多重试 {Number.isNaN(spec.maxRetries) ? '—' : spec.maxRetries} 次
        </summary>
        <div className="grid grid-cols-2 gap-3 pb-2">{numericFields.slice(2).map(numberField)}</div>
        <p className="text-text-3 text-xs leading-relaxed">遇到可恢复错误或验收失败时重试。达到连续失败上限后等待处理。</p>
      </details>
      {(['autoResume', 'resumeQuota'] as const).map(key => (
        <label key={key} className="text-text-2 flex min-h-8 cursor-pointer items-center gap-2 text-[13px] pointer-coarse:min-h-11">
          <input type="checkbox" className="accent-brand size-4 shrink-0" checked={spec[key]}
            onChange={event => update({ [key]: event.target.checked })} />
          {key === 'autoResume' ? '允许 Agent 或 Codex 重启后自动恢复' : '允许额度恢复后自动继续'}
        </label>
      ))}
    </section>
  );
}
