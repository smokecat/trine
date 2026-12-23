import { z } from 'zod';

// Each turn is independent. Only the browser keeps the two bounded text histories.
export const SIDE_CONTEXT_LIMIT = 24_000;
export const SIDE_MESSAGE_LIMIT = 8_000;
export const SIDE_ANSWER_LIMIT = 32_000;
export const SIDE_HISTORY_ITEMS = 40;
export const SIDE_TURN_MS = 180_000;

const id = z.string().uuid();
const line = z.object({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(SIDE_CONTEXT_LIMIT) });
export type SideLine = z.infer<typeof line>;
const history = z.array(line).max(SIDE_HISTORY_ITEMS)
  .refine(lines => lines.reduce((n, item) => n + item.text.length, 0) <= SIDE_CONTEXT_LIMIT);

export const SideQuestionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  engine: z.enum(['claude', 'codex']),
  context: history,
  conversation: history,
  text: z.string().trim().min(1).max(SIDE_MESSAGE_LIMIT),
});
export type SideQuestion = z.infer<typeof SideQuestionSchema>;

// Fresh, single-use agent challenge per paid request. There are no persistent
// counters on this channel. Replaying a hello can never start a model call.
export const SideRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('side.hello'), id }),
  z.object({ type: z.literal('side.ask'), id, token: id, question: SideQuestionSchema }),
  z.object({ type: z.literal('side.keep'), id, token: id, seq: z.number().int().positive() }),
  z.object({ type: z.literal('side.cancel'), id, token: id }),
]);
export type SideRequest = z.infer<typeof SideRequestSchema>;

export const SideReplySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('side.ready'), id, token: id }),
  z.object({ type: z.literal('side.delta'), id, seq: z.number().int().positive(), text: z.string().max(SIDE_ANSWER_LIMIT) }),
  z.object({ type: z.literal('side.done'), id, text: z.string().min(1).max(SIDE_ANSWER_LIMIT) }),
  z.object({ type: z.literal('side.error'), id, message: z.string().min(1).max(200) }),
]);
export type SideReply = z.infer<typeof SideReplySchema>;
