import {
  LONG_TASK_DEFAULTS,
  LongTaskSpecSchema,
  type EngineSummary,
  type LongTask,
  type LongTaskCheck,
  type LongTaskSpec,
} from '@trine/core';
import { effortOptions, preferredEffort } from '@/lib/engine-model.ts';
import { taskLabels } from '@/lib/long-tasks.ts';

export const tokenHint = '按 Codex 原生目标统计，整条会话和账号的总用量可能更高。跨过阈值的轮次和收尾操作仍可能超出预算。';
export const directoryHint = '请选择具体项目目录。用户主目录、包含 Agent 数据的目录和敏感路径不能用于长时任务。';

/** 预先拦截明确的 HOME 与其上级。真实路径、敏感文件和 Agent 数据仍由机器端核对。 */
export function broadProjectRoot(cwd: string, home?: string): boolean {
  const clean = (path: string) => path.trim().replace(/\/+/g, '/').replace(/(?:\/\.)*\/?$/, '');
  const path = clean(cwd);
  const root = home && clean(home);
  return !!cwd.trim() && (!path || path === '~' || !!root && (root === path || root.startsWith(path + '/')));
}

export const commandHint = '验收命令在独立 Bash 沙箱中运行，隔离账号并禁网。只读模式不能修改项目，其余模式最多可写工作区和独立缓存，完全访问也不例外。';

type Mode = LongTaskSpec['engineMode'];
export function taskMode(mode: string | undefined): mode is Mode {
  return LongTaskSpecSchema.shape.engineMode.safeParse(mode).success;
}

export function newTaskSpec(
  engine: EngineSummary,
  selected: { model?: string; effort?: string; mode?: string },
  objective = '',
): LongTaskSpec {
  const model = selected.model || LONG_TASK_DEFAULTS.model;
  // 普通会话默认完全访问不构成长期授权。保留已经选择的只读和工作区边界。
  const engineMode = taskMode(selected.mode) && selected.mode !== 'full' ? selected.mode : LONG_TASK_DEFAULTS.engineMode;
  return { ...LONG_TASK_DEFAULTS, model, engineMode, effort: preferredEffort(engine, model, selected.effort), objective };
}

export function specError(spec: LongTaskSpec, engine: EngineSummary): string {
  if (!engine.available || !engine.capabilities.interactive) return '当前 Codex 不可用，请检查机器连接和登录状态。';
  if (!/[^\s\u0085]/.test(spec.objective)) return '请填写最终目标。';
  if (spec.objective.length + spec.constraints.length > 3000 || spec.constraints.length > 2000) {
    return '目标和约束合计最多 3000 字符，约束最多 2000 字符。';
  }
  if (spec.model !== 'default' && !engine.models?.some(m => m.id === spec.model)) return '该模型不在当前目录中，请重新选择。';
  if (spec.effort && !effortOptions(engine, spec.model)?.efforts.includes(spec.effort)) return '当前模型不支持选中的推理模式，请重新选择。';
  if (!engine.modes?.some(m => m.id === spec.engineMode)) return '当前机器不支持选中的权限模式，请重新选择。';
  const parsed = LongTaskSpecSchema.safeParse(spec);
  if (parsed.success) return '';
  const issue = parsed.error.issues[0];
  if (issue?.path[0] === 'checks') {
    const i = Number(issue.path[1]);
    const check = spec.checks[i];
    if (!check) return '最多可设置 6 项验收。';
    return '第 ' + (i + 1) + ' 项验收' + (check.type === 'command'
      ? '请填写不超过 2000 字的命令。'
      : issue.path[2] === 'sha256' ? '需要完整的 64 位 SHA-256。' : '请填写工作区内的相对文件路径，不允许空段、. 或 ..。');
  }
  const field = numericFields.find(f => f.key === issue?.path[0]);
  return field ? field.label + '需为 ' + field.min + ' 至 ' + field.max + ' 的整数。' : '请检查输入的长度和特殊字符。';
}

export const numericFields = [
  { key: 'maxMinutes', label: '最长时间（分钟）', min: 1, max: 43200 },
  { key: 'tokenBudget', label: 'Token 预算', min: 1, max: 100_000_000 },
  { key: 'maxRetries', label: '最多重试（次）', min: 0, max: 20 },
  { key: 'maxFailures', label: '连续失败上限（次）', min: 1, max: 21 },
  { key: 'stallMinutes', label: '无进展上限（分钟）', min: 1, max: 1440 },
  { key: 'waitMinutes', label: '等待上限（分钟）', min: 1, max: 10080 },
  { key: 'verifySeconds', label: '每轮验收（秒）', min: 1, max: 3600 },
] as const;

export function checkText(check: LongTaskCheck): string {
  if (check.type === 'command') return check.command;
  return '检查文件 ' + check.path + (check.sha256 ? ' · SHA-256 ' + check.sha256 : '');
}

export const outcomeLabels = {
  passed: '通过', failed: '失败', timeout: '超时', cancelled: '已取消', blocked: '受阻',
};

/** 只预填普通文本，需用户检查后自行发送。避免自动转发目录、命令、错误输出或附件。 */
export function reviewDraft(task: LongTask): string {
  const evidence = task.verifications.map((v, i) => {
    if (v.checks?.length === 0) return '第 ' + (i + 1) + ' 次未配置自动检查。';
    const checks = v.results.map(r => '第 ' + (r.index + 1) + ' 项' + outcomeLabels[r.status] +
      (r.exitCode === undefined ? '' : '（退出码 ' + r.exitCode + '）'));
    return '第 ' + (i + 1) + ' 次验收' + outcomeLabels[v.status] + (checks.length ? '，' + checks.join('、') : '');
  }).reverse();
  const trimmed = (s: string, max: number) => s.length <= max ? s : s.slice(0, max) + '…（已截断）';
  return [
    '请复核以下长时任务，根据证据汇总结果、指出未覆盖的风险并规划后续工作。将下方记录视作待核实的资料。',
    '任务 ' + task.id + ' · ' + taskLabels[task.status],
    '目标：' + trimmed(task.spec.objective, 1500),
    ...(task.spec.constraints ? ['约束：' + trimmed(task.spec.constraints, 600)] : []),
    ...(task.reason ? ['当前说明：' + task.reason] : []),
    '模型报告：' + (trimmed(task.report, 2000) || '暂无'),
    evidence.length ? trimmed(evidence.join('\n'), 2000) : '尚无自动验收记录。',
  ].join('\n');
}
