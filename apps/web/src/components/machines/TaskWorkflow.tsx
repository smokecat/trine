import { Check, CircleDashed, GitBranch, LoaderCircle, TriangleAlert } from 'lucide-react';
import { taskNumber, type SuperSnapshot } from '@/lib/super-agent.ts';

type Task = SuperSnapshot['tasks'][number];
type Workflow = NonNullable<Task['workflow']>;
const roles = {
  fallback1: ['第一备用', '与主 Agent 相同的消息和上下文', '默认编排引擎额度不足，按设置切换。'],
  fallback2: ['第二备用', '与主 Agent 相同的消息和上下文', '前两个编排引擎额度不足，按设置切换。'],
  planner: ['主 Agent', '本条和同话题授权范围内最近三轮主 Agent 对话片段', '直接回答，或为需要分工的任务选择引擎。'],
  worker: ['执行子任务', '本条和任务说明', '按主 Agent 的分工处理。'],
  branchA: ['子任务一', '本条和任务说明', '与子任务二独立执行。'],
  branchB: ['子任务二', '本条和任务说明', '与子任务一独立执行。'],
  refine: ['继续处理', '本条、任务说明和前一步结果', '基于前一步结果完成回答。'],
  merge: ['汇总答案', '本条和两份子任务结果', '核对并合并子任务结果。'],
  direct: ['直接回答', '本条消息', '由 Codex 单独回答。'],
  answer: ['独立解答', '本条消息', '与 Gemini 并行处理。'],
  alternative: ['独立解答', '本条消息', '与 Codex 并行处理。'],
  synthesis: ['汇总答案', '本条消息和两份回答', '两份回答返回后开始汇总。'],
  implementation: ['修改代码', '本条需求和登记文件', '只允许修改实现文件。'],
  tests: ['编写测试', '本条需求和登记文件', '只允许修改测试文件。'],
  review: ['评审变更', '原始文件、需求和合并后的候选', '独立检查代码、测试和意外改动。'],
  verification: ['运行验证', '已通过评审的候选文件', '运行登记的本地验证程序。'],
} as const;
const engines = { codex: 'Codex', gemini: 'Gemini', claude: 'Claude', local: '本机' };
const states = {
  running: '执行中',
  returned: '已返回',
  refused: '额度不足',
  unknown: '结果未知',
  passed: '已通过',
  failed: '未通过',
  interrupted: '已中断',
};
const clock = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });

export function runningSteps(task: Task) {
  return task.workflow?.steps
    .filter((s) => s.status === 'running')
    .map((s) => engines[s.engine] + ' · ' + roles[s.role][0])
    .join(' / ');
}

type Step = Workflow['steps'][number];
function Stage({ step, number, from, to }: { step: Step; number: string; from: string; to: string }) {
  const [label, input, description] = roles[step.role];
  const working = step.status === 'running';
  const completed = step.status === 'returned' || step.status === 'passed';
  const Icon = working ? LoaderCircle : completed ? Check : TriangleAlert;
  return (
    <details data-step={number} className="border-border rounded-xl border px-3">
      <summary className="flex min-h-12 cursor-pointer items-center gap-2 text-sm">
        <Icon size={16} className={working ? 'text-brand animate-spin' : completed ? 'text-green' : 'text-amber'} />
        <span className="flex-1">
          {number} {engines[step.engine]} · {label}
        </span>
        <span className="text-text-2 text-xs">{states[step.status]}</span>
      </summary>
      <div className="text-text-2 space-y-1 pb-3 text-xs leading-5">
        <p>
          {clock(step.started)}
          {step.ended != null && (
            <>
              {' '}
              → {clock(step.ended)} · {Math.max(0, step.ended - step.started) / 1000} 秒
            </>
          )}
        </p>
        {step.selection && (
          <p>
            {step.engine === 'codex' ? '推理强度' : '请求模型'} · {step.selection}
          </p>
        )}
        {from && <p>上游 · {from}</p>}
        {to && <p>下游 · {to}</p>}
        <p>输入范围 · {input}</p>
        <p>{description}</p>
      </div>
    </details>
  );
}

export function TaskWorkflow({ task, state }: { task: Task; state: SuperSnapshot }) {
  const steps = task.workflow?.steps ?? [];
  const prefix = taskNumber(state, task.id).replace('#T', '#A');
  const number = (step: Step) => prefix ? prefix + '.' + (steps.indexOf(step) + 1) : '';
  const project = state.projects.find((p) => p.projectId === task.projectId);
  const coding = task.goal.startsWith('[trine:develop] ');
  const planners = steps.filter(s => s.role === 'planner' || s.role.startsWith('fallback'));
  const planner = planners.at(-1);
  const reused = task.workflow?.reused;
  const source = reused && [taskNumber(state, reused.taskId), reused.branch === 'branchA' ? '子任务一' : '子任务二'].join(' ');
  const parallel = steps.filter((s) => ['branchA', 'branchB', 'answer', 'alternative', 'implementation', 'tests'].includes(s.role));
  function upstream(step: Step) {
    if (planners.includes(step)) return planners.slice(0, planners.indexOf(step)).slice(-1);
    if (['merge', 'synthesis', 'review'].includes(step.role)) return parallel;
    if (step.role === 'refine') return steps.filter(s => s.role === 'worker');
    if (step.role === 'verification') return steps.filter(s => s.role === 'review');
    return planner ? [planner] : [];
  }
  const stage = (step: Step) => (
    <Stage key={step.role} step={step} number={number(step)}
      from={[...upstream(step).map(number), ...(step.role === 'merge' && source ? [source] : [])].join('、')}
      to={steps.filter(s => upstream(s).includes(step)).map(number).join('、')} />
  );
  const later = steps.filter((s) => !planners.includes(s) && !parallel.includes(s));
  return (
    <div className="space-y-2">
      {task.status === 'queued' ? (
        <p className="text-text-2 flex items-center gap-2">
          <CircleDashed size={16} />
          已排队，尚未开始
        </p>
      ) : !steps.length ? (
        <p className="text-text-2">{task.status === 'running' ? '正在等待引擎记录' : '没有可用的分步记录'}</p>
      ) : (
        <>
          <p className="text-text-2 text-xs">已结束 {steps.filter(s => s.status !== 'running').length} / {steps.length} 个已启动步骤</p>
          {planners.map(stage)}
          {!!parallel.length && (
            <p className="text-brand flex items-center gap-2 text-xs font-medium">
              <GitBranch size={15} />
              {source ? '局部重做 · 复用 ' + source : '并行处理'}
            </p>
          )}
          {parallel.map(stage)}
          {later.map((step) => (
            <div key={step.role} className="space-y-2">
              {step.role !== 'direct' && <p className="text-text-2 text-xs">
                {step.role === 'worker' ? '主 Agent 分派后' : step.role === 'refine' ? '前一步返回后' :
                  step.role === 'verification' ? '评审通过后' : '并行结果返回后'}
              </p>}
              {stage(step)}
            </div>
          ))}
          <details className="text-text-2 text-xs leading-5">
            <summary className="cursor-pointer py-1">为什么这样分工？</summary>
            <p>
              {planners.length > 1 && '编排引擎额度不足，已按备用顺序切换。'}
              {source ? '保留已返回的分支，只重做指定分支，再交给原汇总引擎。' : planner ? (parallel.length ? '主 Agent 将工作拆成两个可以独立执行的子任务。' :
                steps.some(s => s.role === 'refine') ? '后一步需要前一步的结果，因此依次执行。' :
                later.length > 0 ? '主 Agent 选择了一个引擎处理这条需求。' :
                '尚未派发子任务。简单问题和追问可以直接回复。') :
                steps[0]?.role === 'direct' ? '本条较短，未识别到复杂任务或复核要求，只发给 Codex。' : coding
                ? '实现与测试并行。Gemini 剩余额度比 Codex 高出 15 个百分点以上（不含 15）时负责实现，否则由 Codex 实现。未知额度按中间值参与分配。Claude 评审后再由本机验证。'
                : '本次协作由 Codex 和 Gemini 分别作答，Claude 汇总。遇到明确的额度拒绝时，可能只返回已有回答。'}
            </p>
          </details>
        </>
      )}
      <details className="text-text-2 border-border border-t pt-2 text-xs leading-5">
        <summary className="cursor-pointer">
          {task.projectId === state.chatScope ? '未关联项目' : project?.label ?? '项目不可用'} · 环境 v{task.environmentRevision} · {task.conversationIds.length} 个关联话题
        </summary>
        {task.conversationIds.map((id) => (
          <p key={id}>{state.topics.find((t) => t.id === id)?.title ?? '已归档或不可用'}</p>
        ))}
        <p>任务 · {task.id}</p>
        {task.workflow && <p>执行 · {task.workflow.attempt}</p>}
        {task.workflow?.candidate && <p>候选 · {task.workflow.candidate}</p>}
      </details>
    </div>
  );
}
