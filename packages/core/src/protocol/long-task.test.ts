import { expect, test } from 'bun:test';
import { AgentToClientEventSchema, ClientToAgentEventSchema } from './events.ts';
import { LONG_TASK_DEFAULTS, LongTaskCommandSchema } from './long-task.ts';

const id = '14d50c4c-d4ec-40fa-a0db-443956bf3d61';
const spec = { ...LONG_TASK_DEFAULTS, objective: 'Verify sample' };
const command = { action: 'start', id, spec, sessionId: 'session' } as const;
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
