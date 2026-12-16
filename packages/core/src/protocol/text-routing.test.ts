import { expect, test } from 'bun:test';
import { matterLabel, textRoute } from './text-routing.ts';

test('short chat stays local to one provider, collaboration depends on the goal', () => {
  for (const question of ['你好', '并行回答是固定的吗？', '什么是交叉验证？', '什么是架构？', 'Translate this', '简单解释一下', 'a'.repeat(900)])
    expect(textRoute(question)).toBe('direct');
  for (const question of ['请并行回答', '交叉验证一下', 'Please cross-check this'])
    expect(textRoute(question)).toBe('requested');
  for (const question of ['分析两种方案的利弊', '先写计划，再评估', 'Debug this', '[trine:develop] fix'])
    expect(textRoute(question)).toBe('complex');
  expect(textRoute('a'.repeat(901))).toBe('long');
});

test('matter labels are explicit, bounded and only at the start of the request', () => {
  expect(matterLabel('  【事项：白屏】继续')).toBe('【事项：白屏】');
  for (const text of ['引用【事项：销售】', '【事项：】', '【事项：A\nB】', '【事项：' + 'x'.repeat(49) + '】'])
    expect(matterLabel(text)).toBe('');
});
