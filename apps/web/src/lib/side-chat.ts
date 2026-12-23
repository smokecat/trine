import {
  SIDE_ANSWER_LIMIT, SIDE_CONTEXT_LIMIT, SIDE_HISTORY_ITEMS, SIDE_TURN_MS,
  SideQuestionSchema, type SideLine, type SideQuestion, type SideReply, type SideRequest,
} from '@trine/core/protocol';
import type { Clock } from './adapters.ts';
import type { TimelineEntry } from './reducer.ts';

/** A text-only snapshot. Walk backwards without copying a long tool timeline. */
export function recentText(entries: readonly (TimelineEntry | SideLine)[]): SideLine[] {
  const lines: SideLine[] = [];
  let left = SIDE_CONTEXT_LIMIT;
  for (let i = entries.length - 1; i >= 0 && left > 0 && lines.length < SIDE_HISTORY_ITEMS; i--) {
    const entry = entries[i]!;
    if (!('role' in entry)) {
      if (entry.kind === 'user') {
        if ((entry.local || entry.status !== undefined) && entry.status !== 'confirmed') continue;
      } else if (entry.kind !== 'assistant' || !entry.done || entry.command !== undefined) continue;
    }
    let text = entry.text.slice(-left);
    if (/^[\uDC00-\uDFFF]/.test(text)) text = text.slice(1);
    if (!text.trim()) continue;
    lines.push({ role: 'role' in entry ? entry.role : entry.kind, text });
    left -= text.length;
  }
  return lines.reverse();
}

const disconnected = '侧聊连接已断开，恢复后可重试。';

interface PendingTurn {
  machineId: string;
  receive(reply: SideReply): void;
  disconnect(): void;
}

/** No persistent outbox, replay, draft store or timeline on this channel. */
export class SideChannel {
  readonly #pending = new Map<string, PendingTurn>();

  constructor(
    private readonly clock: Clock,
    private readonly uuid: () => string,
    private readonly send: (machineId: string, body: SideRequest) => boolean,
  ) {}

  ask(machineId: string, input: SideQuestion, signal: AbortSignal, delta: (text: string) => void): Promise<string> {
    const checked = SideQuestionSchema.safeParse(input);
    if (!checked.success) return Promise.reject(new Error('问题或上下文过长，请缩短后再试。'));
    if (signal.aborted) return Promise.reject(new Error('已停止'));
    const id = this.uuid();
    return new Promise((resolve, reject) => {
      let token: string | undefined;
      let seq = 0;
      let keepSeq = 0;
      let received = 0;
      let timer: unknown;
      let heartbeat: unknown;
      const finish = (error: string | null, text = '') => {
        if (!this.#pending.delete(id)) return;
        this.clock.clearTimeout(timer);
        if (heartbeat !== undefined) this.clock.clearTimeout(heartbeat);
        signal.removeEventListener('abort', cancel);
        if (error) reject(new Error(error));
        else resolve(text);
      };
      const stop = (reason: string) => {
        finish(reason);
        if (token) this.send(machineId, { type: 'side.cancel', id, token });
      };
      const cancel = () => stop('已停止');
      const keep = () => {
        if (!token || !this.#pending.has(id)) return;
        if (!this.send(machineId, { type: 'side.keep', id, token, seq: ++keepSeq })) return finish(disconnected);
        heartbeat = this.clock.setTimeout(keep, 10_000);
      };
      this.#pending.set(id, {
        machineId,
        disconnect: () => finish(disconnected),
        receive: reply => {
          if (reply.type === 'side.error') return finish(reply.message);
          if (reply.type === 'side.ready') {
            if (token) return;
            token = reply.token;
            this.clock.clearTimeout(timer);
            timer = this.clock.setTimeout(() => stop('回答超时，请重试。'), SIDE_TURN_MS + 5_000);
            heartbeat = this.clock.setTimeout(keep, 10_000);
            if (!this.send(machineId, { type: 'side.ask', id, token, question: checked.data })) finish(disconnected);
            return;
          }
          if (!token) return;
          if (reply.type === 'side.done') return finish(null, reply.text);
          // Missing or duplicated progress never corrupts the authoritative final answer.
          if (reply.seq !== seq + 1 || received + reply.text.length > SIDE_ANSWER_LIMIT) return;
          seq = reply.seq;
          received += reply.text.length;
          delta(reply.text);
        },
      });
      signal.addEventListener('abort', cancel, { once: true });
      timer = this.clock.setTimeout(() => finish('未连接到侧聊，请检查中转服务和 agent 版本。'), 12_000);
      if (!this.send(machineId, { type: 'side.hello', id })) finish(disconnected);
    });
  }

  receive(machineId: string, reply: SideReply): void {
    const turn = this.#pending.get(reply.id);
    if (turn?.machineId === machineId) turn.receive(reply);
  }

  close(machineId?: string): void {
    for (const t of this.#pending.values()) if (!machineId || machineId === t.machineId) t.disconnect();
  }
}
