import { expect, test } from 'bun:test';
import { AgentToClientEventSchema, ClientToAgentEventSchema, InputSendSchema } from './events.ts';
import { LONG_TASK_DEFAULTS, LongTaskCommandSchema, taskThreadMode } from './long-task.ts';

const id = '14d50c4c-d4ec-40fa-a0db-443956bf3d61';
const spec = { ...LONG_TASK_DEFAULTS, objective: 'Verify sample' };
const command = { action: 'start', id, spec, sessionId: 'session' } as const;
test('a task cannot leave elevated permissions before its authorization is recorded', () => {
  expect(taskThreadMode('full')).toBe('workspace');
  expect(taskThreadMode('workspace-auto-review')).toBe('workspace');
  for (const mode of ['read-only', 'workspace', 'workspace-unattended'] as const)
    expect(taskThreadMode(mode)).toBe(mode);
});

test('task input has a dedicated discriminator and requires an exact binding', () => {
  const event = { ts: 1, seq: 1, dir: 'c2a', type: 'longTask.input', clientMsgId: 'm', text: 'Extra',
    sessionId: 's', task: { id, revision: 1 } } as const;
  expect(ClientToAgentEventSchema.parse(event)).toEqual(event);
  expect(InputSendSchema.safeParse(event).success).toBe(false);
  for (const overrides of [{ task: undefined }, { task: { id } }, { sessionId: undefined },
    { text: '' }, { type: 'input.send' }, { type: 'run.stop' }])
    expect(ClientToAgentEventSchema.safeParse({ ...event, ...overrides }).success).toBe(false);
});

test('task commands bind machine scope, direction and full policy', () => {
  const event = { ts: 1, seq: 1, dir: 'c2a', type: 'longTask.request', reqId: 'req', command } as const;
  expect(ClientToAgentEventSchema.parse(event)).toEqual(event);
  expect(ClientToAgentEventSchema.safeParse({ ...event, sessionId: 'session' }).success).toBe(false);
  expect(AgentToClientEventSchema.safeParse(event).success).toBe(false);
  for (const overrides of [
    { tokenBudget: 0 }, { maxRetries: 21 }, { engineMode: 'unknown' }, { objective: ' ' },
    { autoResume: undefined }, { approvalPolicy: 'never' },
    { checks: [{ type: 'file', path: '../outside' }] }, { checks: [{ type: 'command', command: ' ' }] },
  ]) expect(LongTaskCommandSchema.safeParse({ ...command, spec: { ...spec, ...overrides } }).success).toBe(false);
  expect(LongTaskCommandSchema.safeParse({ action: 'resume', id }).success).toBe(false);
  expect(LongTaskCommandSchema.safeParse({ action: 'accept', id, revision: 1, spec }).success).toBe(false);
});
