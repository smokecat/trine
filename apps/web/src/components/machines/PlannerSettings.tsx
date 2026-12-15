import type { PlannerOrder } from '@trine/core/protocol';

export const plannerLabels = { codex: 'Codex low', gemini: 'Gemini Neon low', claude: 'Claude Haiku' };
const engines = Object.keys(plannerLabels) as PlannerOrder;
const labels = ['默认编排引擎', '第一备用', '第二备用'];

export function PlannerSettings({ order, change }: { order: PlannerOrder; change: (order: PlannerOrder) => void }) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 font-medium">主 Agent 设置</legend>
      {labels.slice(0, order.length + 1).map((label, index) => (
        <label key={label} className="flex items-center justify-between gap-2">
          {label}
          <select className="bg-surface-2 border-border min-w-0 rounded-lg border px-2 py-2"
            value={order[index] ?? ''}
            onChange={event => {
              const value = event.target.value;
              const next = engines.find(engine => engine === value);
              const prefix = order.slice(0, index);
              change(next ? [...prefix, next, ...order.slice(index + 1).filter(p => p !== next)] : prefix);
            }}>
            {index > 0 && <option value="">关闭</option>}
            {engines.filter(p => !order.slice(0, index).includes(p)).map(p => (
              <option key={p} value={p}>{plannerLabels[p]}</option>
            ))}
          </select>
        </label>
      ))}
      <p className="text-text-2 text-xs leading-5">
        在此设备上按机器保存。仅主 Agent 明确额度不足时依次切换，超时或断线不重发。子任务独立选用引擎。
      </p>
    </fieldset>
  );
}
