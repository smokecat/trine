import type { EngineSummary } from '@trine/core';
import { effortOptions } from '@/lib/engine-model.ts';
import { cn } from '@/lib/utils.ts';

interface Options {
  engine: EngineSummary | undefined;
  model: string | undefined;
  effort: string | undefined;
}

/** 按本机模型目录提示。推理强度与独立任务开关是两个选择。 */
export function PersistentHint({ engine, model, effort }: Options) {
  if (engine?.id !== 'codex') return null;
  const levels = effortOptions(engine, model);
  const supported = levels?.efforts.includes('persistent') === true;
  const active = (effort ?? levels?.defaultEffort) === 'persistent';
  const message = supported
    ? 'Persistent 让 Codex 在一轮中持续推进，可能显著增加耗时和用量。跨轮运行需另设长时任务。'
    : '当前模型目录未提供 Persistent。可换用支持该选项的模型，或使用普通推理。';
  return (
    <p className={cn('mt-1.5 text-xs leading-relaxed', active ? 'text-amber' : 'text-text-3')} data-testid="persistent-hint">
      {message}
    </p>
  );
}

/** 触屏无法查看 title 提示，显式展示当前选项的权限边界。 */
export function ModeHint({ engine, mode }: { engine: EngineSummary | undefined; mode: string | undefined }) {
  if (engine?.id !== 'codex') return null;
  const current = engine.modes?.find((item) => item.id === mode);
  return (
    <p className={cn('mt-1.5 text-xs leading-relaxed', current?.dangerous ? 'text-amber' : 'text-text-2')}>
      {current?.description ?? (current ? current.label : '当前权限配置未识别，请明确选择后再开始。')}
    </p>
  );
}

export function LongTaskUnavailable() {
  return <p className="text-text-3 text-xs leading-relaxed">这台机器尚不支持长时任务。请检查 Trine Agent 和 Codex 版本。</p>;
}
