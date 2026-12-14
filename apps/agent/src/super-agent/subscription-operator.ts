import { createInterface } from 'node:readline/promises';
import { approveSubscriptions } from './pilot.ts';
import type { SubscriptionHost } from './subscriptions.ts';

// Called by a trusted host executable. Never import an adapter named by a client.
export function approveAtTerminal(path: string, host: SubscriptionHost) {
  let stage = 0;
  return approveSubscriptions(path, async (preview, signal) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('TTY required');
    signal.throwIfAborted();
    const tty = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const [target, word] = stage++ === 0
        ? ['OpenAI 和 Google', 'SEND'] as const
        : ['Anthropic（包括两份准备结果）', 'SHARE'] as const;
      const answer = await tty.question(
        preview + '\n以上内容将发送到 ' + target + '，消耗订阅额度，可能产生额外费用。\n请输入 ' +
        word + ' 确认，其他输入取消 > ', { signal },
      );
      return answer === word;
    } finally {
      tty.close();
    }
  }, host);
}
